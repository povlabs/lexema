// How English meanings are stored (#933): the `english_meaning` table of
// src/db/schema.sql, one row per headword and definition hash. It is written
// only here and read back only here; nothing writes `translations` or any
// imported row.

import { literal } from "../import/seedSql.js";
import { inRuns, MAX_STATEMENT_BYTES } from "../update/apply.js";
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

/** The 11 columns of `english_meaning`, in schema.sql's order: the order every INSERT here and the committed snapshot (src/englishMeaning/meaningSnapshot.ts) write them in. */
export const MEANING_COLUMNS = ["headword", "definition_sha256", "english", "origin", "model", "prompt_version", "generated_at", "batch_id", "rule_version", "extract_sha256", "source_url"] as const;

const isCopied = (stored: StoredMeaning | CopiedMeaning): stored is CopiedMeaning => "ruleVersion" in stored;

const valuesOf = (stored: StoredMeaning | CopiedMeaning): (string | null)[] =>
  isCopied(stored)
    ? [stored.key.headword, stored.key.definitionSha256, stored.english, "copied", null, null, stored.generatedAt, null, stored.ruleVersion, stored.extractSha256, stored.sourceUrl]
    : [stored.key.headword, stored.key.definitionSha256, stored.meaning.english, stored.meaning.origin, stored.model, stored.promptVersion, stored.generatedAt, stored.batchId, null, null, null];

const COLUMNS = MEANING_COLUMNS;

const HEAD = `INSERT INTO ${MEANING_TABLE} (${COLUMNS.join(", ")}) VALUES\n  `;

/** The tail of every plain INSERT here: a key already held keeps its row. */
const KEEP_HELD_TAIL = "\nON CONFLICT (headword, definition_sha256) DO NOTHING;\n";

/**
 * `tuples` as INSERT statements of at most `MAX_STATEMENT_BYTES` each, the
 * bound src/update/apply.ts keeps under D1's 100 KB statement limit
 * (SQLITE_TOOBIG): each statement is rendered as one INSERT always was, its
 * own `tail` included. A single tuple too big for a statement of its own is
 * refused, naming its key, before any statement is returned.
 */
function boundedStatements(tuples: readonly { key: MeaningKey; tuple: string }[], tail: string): string[] {
  const room = MAX_STATEMENT_BYTES - Buffer.byteLength(HEAD) - Buffer.byteLength(tail);
  // A run of n tuples is rendered `(t1),\n  (t2)…`: n tuples, 2n parentheses
  // and n−1 separators of `,\n  ` (4 bytes), so 6n − 4 bytes besides the
  // tuples. `inRuns` counts from 2 and charges 6 a tuple, n·6 + 2, which is
  // exactly 6 more than the rendered run. Adding 6 to its budget makes the
  // split follow the rendered bytes exactly: a statement that fits the bound
  // is never split. The check after rendering still refuses a statement over it.
  return inRuns(tuples, room + 6, ({ tuple }) => Buffer.byteLength(tuple) + 6).map((run) => {
    const statement = `${HEAD}(${run.map(({ tuple }) => tuple).join("),\n  (")})${tail}`;
    if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES) {
      // Only a tuple standing alone can overflow: `inRuns` lets one exceed the room.
      const [{ key }] = run;
      throw new Error(`the meaning of "${key.headword}" (${key.definitionSha256}) is too big for one INSERT of at most ${MAX_STATEMENT_BYTES} bytes`);
    }
    return statement;
  });
}

/**
 * One transaction's SQL writing `meanings`, as INSERT statements each within
 * `MAX_STATEMENT_BYTES`, for one SQL file a single `wrangler d1 execute
 * --file` runs as one transaction. A copied meaning is credited to its own
 * headword's page (`pageUrlOf`), so another word's URL is refused before
 * any statement is made, whichever statement its row would fall in. A key
 * already held keeps its row: collecting a batch twice writes nothing the
 * second time, and a meaning is replaced only by deleting it, never by a
 * later run.
 */
export function insertStatements(meanings: readonly (StoredMeaning | CopiedMeaning)[]): string[] {
  const tuples = meanings.map((stored) => {
    if (isCopied(stored) && stored.sourceUrl !== pageUrlOf(stored.key.headword)) {
      throw new Error(`a copied meaning of "${stored.key.headword}" is credited to another page: ${stored.sourceUrl}`);
    }
    return { key: stored.key, tuple: valuesOf(stored).map((value) => literal(value)).join(", ") };
  });
  return boundedStatements(tuples, KEEP_HELD_TAIL);
}

/**
 * `insertStatements` for rows as the table holds them (`MeaningRow`), the
 * rows the committed snapshot carries (`pnpm run load:english-meanings`):
 * the same statements, each within `MAX_STATEMENT_BYTES`, the same
 * `ON CONFLICT … DO NOTHING` tail, and the same refusal of a copied row
 * credited to another word's page. On the same copied rows its output is
 * `insertStatements`' byte for byte.
 */
export function rowInsertStatements(rows: readonly MeaningRow[]): string[] {
  const tuples = rows.map((row) => {
    if (row.origin === "copied" && row.source_url !== pageUrlOf(row.headword)) {
      throw new Error(`a copied meaning of "${row.headword}" is credited to another page: ${row.source_url}`);
    }
    return {
      key: { headword: row.headword, definitionSha256: row.definition_sha256 },
      tuple: MEANING_COLUMNS.map((column) => literal(row[column] ?? null)).join(", "),
    };
  });
  return boundedStatements(tuples, KEEP_HELD_TAIL);
}

/** `insertStatements` as the text of one SQL file: one statement, byte for byte as before, while the rows fit one. */
export function insertSql(meanings: readonly (StoredMeaning | CopiedMeaning)[]): string {
  return insertStatements(meanings).join("");
}

/**
 * A string as the UTF-8 bytes the local D1 writer stores exactly: a hex
 * blob, whose digits no SQL reader rewrites.
 */
const blobOf = (text: string): string => `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;

/**
 * One transaction's SQL writing the ingest's `meanings` through the local D1
 * file writer, as INSERT statements each within `MAX_STATEMENT_BYTES`, all
 * in the one SQL file a single `wrangler d1 execute --file` runs as one
 * transaction. That writer's transport reads the file as SQL text before
 * running it: Wrangler strips a `BEGIN TRANSACTION;` it finds anywhere in
 * that text — inside a quoted string as much as outside it — and a NUL
 * breaks its SQL parsing on the whole statement. Every string here is its
 * bytes as a hex blob instead, so what D1 stores is the text the ingest
 * accepted, byte for byte. The ingest refuses text that cannot be carried at
 * all (src/englishMeaning/meaningIngest.ts), so every blob decodes as
 * written. Every statement's `RETURNING` clause makes it answer the rows it
 * itself stored, on the connection that ran it: the only count a writer may
 * claim, when another run can win a key between the read that planned the
 * write and the INSERT itself. `insertStatements` keeps its own callers:
 * this writer's path is the ingest's.
 */
export function blobInsertStatements(meanings: readonly StoredMeaning[]): string[] {
  const tuples = meanings.map((stored) => ({ key: stored.key, tuple: valuesOf(stored).map((value) => (value === null ? "NULL" : blobOf(value))).join(", ") }));
  return boundedStatements(tuples, "\nON CONFLICT (headword, definition_sha256) DO NOTHING RETURNING headword, definition_sha256;\n");
}

/** The SELECT for the rows of `headwords`. */
export const rowsOfHeadwordsSql = (headwords: readonly string[]): string =>
  `SELECT ${COLUMNS.join(", ")} FROM ${MEANING_TABLE} WHERE headword IN (SELECT value FROM json_each(${literal(JSON.stringify([...headwords]))})) ORDER BY headword, definition_sha256`;

/** The rows by key, for finding the senses that already have a meaning. */
export const byKey = (rows: readonly MeaningRow[]): Map<string, MeaningRow> =>
  new Map(rows.map((row) => [keyText({ headword: row.headword, definitionSha256: row.definition_sha256 }), row]));
