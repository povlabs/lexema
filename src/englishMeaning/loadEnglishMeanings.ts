// What `pnpm run load:english-meanings` writes (#933): the rows of the
// committed snapshot (src/englishMeaning/meaningSnapshot.ts) a local D1 does
// not hold yet. A key the D1 already holds keeps its row, whether or not it
// reads as the snapshot's: a meaning is replaced only by deleting it
// (`insertStatements`), so a held row that differs is kept and named.

import { keyText } from "./englishMeaning.js";
import { MEANING_COLUMNS, rowInsertStatements, type MeaningRow } from "./meaningStore.js";

/** The plan of one load: the rows to write, those already held as the snapshot has them, those held differently, and the SQL. */
export interface EnglishMeaningsPlan {
  readonly toWrite: readonly MeaningRow[];
  readonly heldSame: readonly MeaningRow[];
  readonly heldDifferent: readonly MeaningRow[];
  /** The INSERTs writing `toWrite`, each within `MAX_STATEMENT_BYTES`. */
  readonly statements: readonly string[];
  /** The one SQL file's text: `statements` joined. */
  readonly sql: string;
}

/** The key of a row, as `byKey` keys the table's rows. */
export const keyOfRow = (row: Pick<MeaningRow, "headword" | "definition_sha256">): string => keyText({ headword: row.headword, definitionSha256: row.definition_sha256 });

/** Whether two rows agree in all 11 columns. */
export const sameRow = (a: MeaningRow, b: MeaningRow): boolean => MEANING_COLUMNS.every((column) => (a[column] ?? null) === (b[column] ?? null));

/** The load of `snapshot` over the rows the D1 already holds, by key. */
export function planEnglishMeanings(held: ReadonlyMap<string, MeaningRow>, snapshot: readonly MeaningRow[]): EnglishMeaningsPlan {
  const toWrite: MeaningRow[] = [];
  const heldSame: MeaningRow[] = [];
  const heldDifferent: MeaningRow[] = [];
  for (const row of snapshot) {
    const stored = held.get(keyOfRow(row));
    if (stored === undefined) toWrite.push(row);
    else if (sameRow(stored, row)) heldSame.push(row);
    else heldDifferent.push(row);
  }
  const statements = toWrite.length === 0 ? [] : rowInsertStatements(toWrite);
  return { toWrite, heldSame, heldDifferent, statements, sql: statements.join("") };
}

/**
 * The rows whose text the local D1 file writer would rewrite before running
 * it: Wrangler strips a `BEGIN TRANSACTION;` anywhere in a `--file`'s text,
 * inside a quoted string too, and a NUL breaks its SQL parsing
 * (`blobInsertStatements` in src/englishMeaning/meaningStore.ts). The loader
 * writes `literal()` text, not hex blobs, so it refuses such a row instead.
 */
export function rewrittenRows(rows: readonly MeaningRow[]): MeaningRow[] {
  return rows.filter((row) => MEANING_COLUMNS.some((column) => {
    const value = row[column];
    return typeof value === "string" && (value.includes("\u0000") || /BEGIN TRANSACTION/i.test(value));
  }));
}

/** The keys of the snapshot rows that do not read back as the snapshot, after a write; `heldDifferent` rows are not compared. */
export function mismatchesAfterWrite(stored: ReadonlyMap<string, MeaningRow>, snapshot: readonly MeaningRow[], heldDifferent: readonly MeaningRow[]): string[] {
  const kept = new Set(heldDifferent.map(keyOfRow));
  return snapshot.filter((row) => {
    if (kept.has(keyOfRow(row))) return false;
    const read = stored.get(keyOfRow(row));
    return read === undefined || !sameRow(read, row);
  }).map((row) => `${row.headword} (${row.definition_sha256})`);
}
