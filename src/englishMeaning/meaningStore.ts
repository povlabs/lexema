// How English meanings are stored (#933): the `english_meaning` table of
// src/db/schema.sql, one row per headword and definition hash. It is written
// only here and read back only here; nothing writes `translations` or any
// imported row.

import { literal } from "../import/seedSql.js";
import { pageUrlOf } from "./enwiktionaryMeaning.js";
import { keyText, type GeneratedMeaning, type MeaningKey } from "./englishMeaning.js";

export const MEANING_TABLE = "english_meaning";

/** A meaning a model made, with the provenance its row carries (ADR 0035, rule 7). */
export interface StoredMeaning {
  readonly key: MeaningKey;
  readonly meaning: GeneratedMeaning;
  readonly model: string;
  readonly promptVersion: string;
  /** ISO-8601 in UTC: `2026-11-16T17:40:00.000Z`. */
  readonly generatedAt: string;
  readonly batchId: string;
}

/**
 * A meaning copied from the pinned English Wiktionary extract by a named rule
 * (ADR 0038): no model and no prompt, but the rule version, the extract's
 * SHA-256 and the en.wiktionary page it came from.
 */
export interface CopiedMeaning {
  readonly key: MeaningKey;
  readonly english: string;
  readonly ruleVersion: string;
  readonly extractSha256: string;
  readonly sourceUrl: string;
  /** ISO-8601 in UTC. */
  readonly generatedAt: string;
}

/** A row as the table returns it. */
export type MeaningRow = {
  headword: string;
  definition_sha256: string;
  english: string;
  generated_at: string;
} & (
  | { origin: "picked" | "written"; model: string; prompt_version: string; batch_id: string; rule_version?: null; extract_sha256?: null; source_url?: null }
  | { origin: "copied"; model: null; prompt_version: null; batch_id: null; rule_version: string; extract_sha256: string; source_url: string }
);

const COLUMNS = ["headword", "definition_sha256", "english", "origin", "model", "prompt_version", "generated_at", "batch_id", "rule_version", "extract_sha256", "source_url"] as const;

const isCopied = (stored: StoredMeaning | CopiedMeaning): stored is CopiedMeaning => "ruleVersion" in stored;

const valuesOf = (stored: StoredMeaning | CopiedMeaning): (string | null)[] =>
  isCopied(stored)
    ? [stored.key.headword, stored.key.definitionSha256, stored.english, "copied", null, null, stored.generatedAt, null, stored.ruleVersion, stored.extractSha256, stored.sourceUrl]
    : [stored.key.headword, stored.key.definitionSha256, stored.meaning.english, stored.meaning.origin, stored.model, stored.promptVersion, stored.generatedAt, stored.batchId, null, null, null];

/**
 * One transaction's SQL writing `meanings`. A copied meaning is credited to
 * its own headword's page (`pageUrlOf`), so another word's URL is refused
 * before anything is written. A key already held keeps its row: collecting a
 * batch twice writes nothing the second time, and a meaning is replaced only
 * by deleting it, never by a later run.
 */
export function insertSql(meanings: readonly (StoredMeaning | CopiedMeaning)[]): string {
  if (meanings.length === 0) return "";
  const rows = meanings.map((stored) => {
    if (isCopied(stored) && stored.sourceUrl !== pageUrlOf(stored.key.headword)) {
      throw new Error(`a copied meaning of "${stored.key.headword}" is credited to another page: ${stored.sourceUrl}`);
    }
    return valuesOf(stored).map((value) => literal(value)).join(", ");
  });
  return `INSERT INTO ${MEANING_TABLE} (${COLUMNS.join(", ")}) VALUES\n  (${rows.join("),\n  (")})\nON CONFLICT (headword, definition_sha256) DO NOTHING;\n`;
}

/**
 * A string as the UTF-8 bytes the local D1 writer stores exactly: a hex
 * blob, whose digits no SQL reader rewrites.
 */
const blobOf = (text: string): string => `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;

/**
 * One transaction's SQL writing the ingest's `meanings` through the local D1
 * file writer, whose transport reads the file as SQL text before running it:
 * Wrangler strips a `BEGIN TRANSACTION;` it finds anywhere in that text —
 * inside a quoted string as much as outside it — and a NUL breaks its SQL
 * parsing on the whole statement. Every string here is its bytes as a hex
 * blob instead, so what D1 stores is the text the ingest accepted, byte for
 * byte. The ingest refuses text that cannot be carried at all
 * (src/englishMeaning/meaningIngest.ts), so every blob decodes as written.
 * The `RETURNING` clause makes the statement answer the rows this INSERT
 * itself stored, on the connection that ran it: the only count a writer may
 * claim, when another run can win a key between the read that planned the
 * write and the INSERT itself. `insertSql` keeps its own callers: this
 * writer's path is the ingest's.
 */
export function blobInsertSql(meanings: readonly StoredMeaning[]): string {
  if (meanings.length === 0) return "";
  const rows = meanings.map((stored) => valuesOf(stored).map((value) => (value === null ? "NULL" : blobOf(value))).join(", "));
  return `INSERT INTO ${MEANING_TABLE} (${COLUMNS.join(", ")}) VALUES\n  (${rows.join("),\n  (")})\nON CONFLICT (headword, definition_sha256) DO NOTHING RETURNING headword, definition_sha256;\n`;
}

/** The SELECT for the rows of `headwords`. */
export const rowsOfHeadwordsSql = (headwords: readonly string[]): string =>
  `SELECT ${COLUMNS.join(", ")} FROM ${MEANING_TABLE} WHERE headword IN (SELECT value FROM json_each(${literal(JSON.stringify([...headwords]))})) ORDER BY headword, definition_sha256`;

/** The rows by key, for finding the senses that already have a meaning. */
export const byKey = (rows: readonly MeaningRow[]): Map<string, MeaningRow> =>
  new Map(rows.map((row) => [keyText({ headword: row.headword, definitionSha256: row.definition_sha256 }), row]));
