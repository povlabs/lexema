// What `pnpm run load:english-meanings` writes (#933): the rows of the
// committed snapshot (src/englishMeaning/meaningSnapshot.ts) a local D1 does
// not hold yet. A key the D1 already holds keeps its row, whether or not it
// reads as the snapshot's: a meaning is replaced only by deleting it
// (`insertStatements`), so a held row that differs is kept and named.

import { literal } from "../import/seedSql.js";
import { select, upgradeNeededForWrites, type MasterReader } from "../update/master.js";
import { ENGLISH_MEANING_TABLES } from "../update/masterUpgrade.js";
import { PlanCounts } from "../update/planCounts.js";
import { keyText } from "./englishMeaning.js";
import { MAX_STATEMENT_BYTES } from "../update/apply.js";
import { snapshotCounts } from "./meaningSnapshot.js";
import { MEANING_COLUMNS, MEANING_TABLE, rowInsertStatements, type MeaningRow } from "./meaningStore.js";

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

/** How many rows one read of `english_meaning` returns: each read is a Wrangler run, and a page this size is about 0.8 MB of JSON. */
const HELD_PAGE = 2_000;

/** Whether `reader`'s dictionary has the table `english_meaning`. */
const hasMeaningTable = (reader: MasterReader): boolean =>
  select<{ name: string }>(reader, `SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ${literal(MEANING_TABLE)}`).length > 0;

/**
 * The rows `english_meaning` holds, by key, read a page at a time in key order;
 * none when the dictionary has no such table yet (as `load:names` reads
 * `name_entry`). It reads `*`, so an older table's missing columns read as null.
 */
export function heldMeaningRows(reader: MasterReader): Map<string, MeaningRow> {
  const held = new Map<string, MeaningRow>();
  if (!hasMeaningTable(reader)) return held;
  let after: MeaningRow | undefined;
  for (;;) {
    const where = after === undefined
      ? ""
      : ` WHERE headword > ${literal(after.headword)} OR (headword = ${literal(after.headword)} AND definition_sha256 > ${literal(after.definition_sha256)})`;
    const page = select<Record<string, unknown>>(reader, `SELECT * FROM ${MEANING_TABLE}${where} ORDER BY headword, definition_sha256 LIMIT ${HELD_PAGE}`);
    for (const stored of page) {
      const row = Object.fromEntries(MEANING_COLUMNS.map((column) => [column, stored[column] ?? null])) as unknown as MeaningRow;
      held.set(keyOfRow(row), row);
      after = row;
    }
    if (page.length < HELD_PAGE) return held;
  }
}

/** How the dictionary's `english_meaning` stands against schema.sql before the deploy's upgrade step runs. */
export type MeaningTableState = "absent" | "as-schema" | "differs";

/** Whether the dictionary lacks `english_meaning`, holds it as `schema` defines it, or holds another definition of it. */
export function meaningTableState(reader: MasterReader, schema: string): MeaningTableState {
  if (!hasMeaningTable(reader)) return "absent";
  return upgradeNeededForWrites(reader, ENGLISH_MEANING_TABLES, schema).length === 0 ? "as-schema" : "differs";
}

/** The counts of `plan`: its rows written into `english_meaning`, nothing deleted, since a held key keeps its row. */
export const meaningPlanCounts = (plan: EnglishMeaningsPlan): PlanCounts =>
  new PlanCounts({ added: 0, changed: 0, removed: 0 }, { english_meaning: plan.toWrite.length }, {});

/** How many held keys the listing names. */
const LISTED_KEYS = 20;

/**
 * A summary of `plan` for the pull request plan check (a line per row would be
 * tens of thousands): the table's state, the snapshot, the split of what is
 * written by origin, what is held and the statements. `held` is how many rows
 * the dictionary holds in all.
 */
export function meaningListing(snapshot: readonly MeaningRow[], plan: EnglishMeaningsPlan, state: MeaningTableState, held: number = plan.heldSame.length + plan.heldDifferent.length): string[] {
  const counts = snapshotCounts(snapshot);
  const byOrigin = (origin: MeaningRow["origin"]): number => plan.toWrite.filter((row) => row.origin === origin).length;
  const stateLine = {
    absent: `${MEANING_TABLE} in the dictionary: absent; the deploy's upgrade step creates it before this plan`,
    "as-schema": `${MEANING_TABLE} in the dictionary: as schema.sql, holding ${held} row(s); the upgrade step leaves it`,
    differs: `${MEANING_TABLE} in the dictionary: differs from schema.sql; the deploy's upgrade step rebuilds it keeping its ${held} row(s)`,
  }[state];
  const largest = Math.max(0, ...plan.statements.map((statement) => Buffer.byteLength(statement)));
  return [
    stateLine,
    `snapshot english-meanings/english-meanings.jsonl: ${counts.rows} rows, ${counts.keys} distinct (headword, definition_sha256) keys, ${counts.rows - counts.keys} duplicate keys, ${counts.headwords} headwords`,
    `to write: ${plan.toWrite.length} = copied ${byOrigin("copied")} + picked ${byOrigin("picked")} + written ${byOrigin("written")}`,
    `already held, same: ${plan.heldSame.length}`,
    `already held, different (kept, not overwritten): ${plan.heldDifferent.length}${plan.heldDifferent.length === 0 ? "" : `: ${plan.heldDifferent.slice(0, LISTED_KEYS).map((row) => `${row.headword} (${row.definition_sha256})`).join(", ")}${plan.heldDifferent.length > LISTED_KEYS ? ` and ${plan.heldDifferent.length - LISTED_KEYS} more` : ""}`}`,
    `statements: ${plan.statements.length}, largest ${largest} bytes (limit ${MAX_STATEMENT_BYTES}), each ending ON CONFLICT (headword, definition_sha256) DO NOTHING`,
  ];
}
