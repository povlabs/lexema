// The committed snapshot of the filled English meanings (#933):
// `english-meanings/english-meanings.jsonl`, one `english_meaning` row per
// line, its 11 columns in schema.sql's order (`MEANING_COLUMNS`), JSON null
// where the row has none, ordered by headword then definition hash as
// SQLite's `ORDER BY headword, definition_sha256` orders them, and ending in
// a newline. `pnpm run load:english-meanings` writes a local D1 from it
// (src/englishMeaning/loadEnglishMeaningsCli.ts). Each copied row carries its
// en.wiktionary credit (ADR 0038, rule 7) and each picked or written row its
// model, prompt version, time and batch (ADR 0035, rule 7); the reader
// refuses any file `snapshotText` would not write, as names' does
// (src/names/nameSnapshot.ts).

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pageUrlOf } from "./enwiktionaryMeaning.js";
import { MEANING_COLUMNS, type MeaningRow } from "./meaningStore.js";

/** Where the snapshot is committed, from the repository root. */
export const ENGLISH_MEANING_SNAPSHOT_PATH = "english-meanings/english-meanings.jsonl";

const SHA256 = /^[0-9a-f]{64}$/;
const GENERATED_AT = /^\d{4}-\d{2}-\d{2}T.*Z$/;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * A row of `english_meaning`, refused unless it is one the table's CHECKs
 * accept: a plain object with exactly the 11 columns, a copied row with its
 * rule, extract and own headword's page and no model, prompt or batch, a
 * picked or written row with its model, prompt and batch and no copied-only
 * column. Each refusal names the field.
 */
export function meaningRow(spec: unknown): MeaningRow {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec) || Object.getPrototypeOf(spec) !== Object.prototype) {
    throw new Error("a meaning row must be a JSON object");
  }
  const value = spec as Record<string, unknown>;
  const keys = Object.keys(value);
  const missing = MEANING_COLUMNS.filter((column) => !Object.hasOwn(value, column));
  if (missing.length > 0) throw new Error(`a meaning row lacks ${missing.join(", ")}`);
  const extra = keys.filter((key) => !(MEANING_COLUMNS as readonly string[]).includes(key));
  if (extra.length > 0) throw new Error(`a meaning row has an unknown field ${extra.join(", ")}`);
  const { headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id, rule_version, extract_sha256, source_url } = value;
  if (!nonEmpty(headword)) throw new Error("headword must be a non-empty string");
  if (typeof definition_sha256 !== "string" || !SHA256.test(definition_sha256)) throw new Error(`definition_sha256 of "${headword}" must be 64 lower-case hex digits`);
  if (!nonEmpty(english) || english.trim() !== english) throw new Error(`english of "${headword}" must be non-empty and trimmed`);
  if (typeof generated_at !== "string" || !GENERATED_AT.test(generated_at)) throw new Error(`generated_at of "${headword}" must be an ISO time in UTC, ending Z`);
  if (origin === "copied") {
    for (const [name, field] of [["model", model], ["prompt_version", prompt_version], ["batch_id", batch_id]] as const) {
      if (field !== null) throw new Error(`${name} of the copied meaning of "${headword}" must be null`);
    }
    if (!nonEmpty(rule_version)) throw new Error(`rule_version of the copied meaning of "${headword}" must be a non-empty string`);
    if (typeof extract_sha256 !== "string" || !SHA256.test(extract_sha256)) throw new Error(`extract_sha256 of the copied meaning of "${headword}" must be 64 lower-case hex digits`);
    if (source_url !== pageUrlOf(headword)) throw new Error(`source_url of the copied meaning of "${headword}" must be its own page ${pageUrlOf(headword)}, got ${JSON.stringify(source_url)}`);
    return { headword, definition_sha256, english, origin, model: null, prompt_version: null, generated_at, batch_id: null, rule_version, extract_sha256, source_url };
  }
  if (origin === "picked" || origin === "written") {
    for (const [name, field] of [["model", model], ["prompt_version", prompt_version], ["batch_id", batch_id]] as const) {
      if (!nonEmpty(field)) throw new Error(`${name} of the ${origin} meaning of "${headword}" must be a non-empty string`);
    }
    for (const [name, field] of [["rule_version", rule_version], ["extract_sha256", extract_sha256], ["source_url", source_url]] as const) {
      if (field !== null) throw new Error(`${name} of the ${origin} meaning of "${headword}" must be null`);
    }
    return {
      headword,
      definition_sha256,
      english,
      origin,
      model: model as string,
      prompt_version: prompt_version as string,
      generated_at,
      batch_id: batch_id as string,
      rule_version: null,
      extract_sha256: null,
      source_url: null,
    };
  }
  throw new Error(`origin of "${headword}" must be picked, written or copied, got ${JSON.stringify(origin)}`);
}

/** Whether `a` comes before `b`: by the UTF-8 bytes of the headword, then the definition hash, SQLite's BINARY order. */
export const compareMeaningRows = (a: MeaningRow, b: MeaningRow): number =>
  Buffer.compare(Buffer.from(a.headword, "utf8"), Buffer.from(b.headword, "utf8")) || Buffer.compare(Buffer.from(a.definition_sha256), Buffer.from(b.definition_sha256));

/** The snapshot's text: one JSON object per row, columns in schema order, sorted, ending in a newline. A key held twice is an error. */
export function snapshotText(rows: readonly MeaningRow[]): string {
  const sorted = [...rows].sort(compareMeaningRows);
  for (let at = 1; at < sorted.length; at += 1) {
    const [previous, row] = [sorted[at - 1] as MeaningRow, sorted[at] as MeaningRow];
    if (previous.headword === row.headword && previous.definition_sha256 === row.definition_sha256) {
      throw new Error(`the meaning of "${row.headword}" (${row.definition_sha256}) is held twice`);
    }
  }
  return sorted.map((row) => `${JSON.stringify(Object.fromEntries(MEANING_COLUMNS.map((column) => [column, row[column] ?? null])))}\n`).join("");
}

/** The rows of a snapshot's text, refused unless it is exactly what `snapshotText` writes for them. */
export function parseSnapshot(text: string): MeaningRow[] {
  const rows = text
    .split("\n")
    .filter((line, index, lines) => line !== "" || index !== lines.length - 1)
    .map((line, index) => {
      try {
        return meaningRow(JSON.parse(line));
      } catch (error) {
        throw new Error(`${ENGLISH_MEANING_SNAPSHOT_PATH} line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  let written: string;
  try {
    written = snapshotText(rows);
  } catch (error) {
    throw new Error(`${ENGLISH_MEANING_SNAPSHOT_PATH} is not in snapshot order: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (written !== text) throw new Error(`${ENGLISH_MEANING_SNAPSHOT_PATH} is not in snapshot order, holds a key twice, or is not written as snapshotText writes it`);
  return rows;
}

/** The committed snapshot's rows, read from `root`. */
export async function readMeaningSnapshot(root: string = process.cwd()): Promise<MeaningRow[]> {
  return parseSnapshot(await readFile(resolve(root, ENGLISH_MEANING_SNAPSHOT_PATH), "utf8"));
}

/** What a snapshot holds: rows, by origin, distinct headwords and distinct keys. */
export function snapshotCounts(rows: readonly MeaningRow[]): { rows: number; copied: number; picked: number; written: number; headwords: number; keys: number } {
  return {
    rows: rows.length,
    copied: rows.filter((row) => row.origin === "copied").length,
    picked: rows.filter((row) => row.origin === "picked").length,
    written: rows.filter((row) => row.origin === "written").length,
    headwords: new Set(rows.map((row) => row.headword)).size,
    keys: new Set(rows.map((row) => `${row.headword}\u0000${row.definition_sha256}`)).size,
  };
}
