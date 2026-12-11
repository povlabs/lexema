// `pnpm run load:english-meanings` — write the committed snapshot of the
// filled English meanings (english-meanings/english-meanings.jsonl, #933;
// src/englishMeaning/meaningSnapshot.ts) into a local D1.
//
//   pnpm run load:english-meanings [--out <dir>] [--plan-only]
//
// It writes only the local D1 under `SEED_STATE` (default
// `.data/seed-state`): with `SEED_REMOTE` set it refuses before it reads or
// writes anything, as `meanings:ingest`, `meanings:copy` and `meanings:batch`
// do. The command itself writes only a local D1. Production gets the
// snapshot from the dictionary deploy, which plans a `load:english-meanings`
// declaration (src/update/declaration.ts) with the same planner
// (`planEnglishMeanings`) after its upgrade step.
// The rows the D1 does not hold yet go into one SQL file under `--out`
// (default `.data/english-meanings`), as INSERTs each within D1's statement
// limit (`rowInsertStatements`), run by one `wrangler d1 execute --file`:
// one transaction, so nothing is stored if any statement fails. A key already
// held keeps its row; one that differs from the snapshot is kept and named.
// The rows are then read back and compared with the snapshot, column by
// column. `--plan-only` prints the counts as JSON, keeps the SQL file under
// `--out`, and writes nothing to the database. A stored `english_meaning`
// unlike schema.sql's sends the write to `pnpm run update:upgrade` first.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { finish, flags, isMain, usageError, type CommandResult } from "../commandLine.js";
import { LocalSeedTarget, webWrangler, type Wrangler } from "../import/seedTarget.js";
import { dictionaryFile } from "../lookup/localDictionary.js";
import { upgradeFirst, upgradeNeededForWrites } from "../update/master.js";
import { ENGLISH_MEANING_TABLES } from "../update/masterUpgrade.js";
import { PLAN_ONLY, planOnlyFlag } from "../update/planOnly.js";
import { masterReaderOf } from "../update/updateCli.js";
import { keyOfRow, mismatchesAfterWrite, planEnglishMeanings, rewrittenRows } from "./loadEnglishMeanings.js";
import { offlineWrangler } from "./meaningIngestCli.js";
import { readMeaningSnapshot, snapshotCounts } from "./meaningSnapshot.js";
import { MEANING_COLUMNS, MEANING_TABLE, type MeaningRow } from "./meaningStore.js";

const COMMAND = "load:english-meanings";
const USAGE = `usage: pnpm run ${COMMAND} [--out <dir>] [${PLAN_ONLY}]`;

/** schema.sql, whose `english_meaning` definition the write preflight compares the stored table with. */
const SCHEMA = resolve("src/db/schema.sql");

/** How many names a refusal or a mismatch lists. */
const LISTED = 20;

export interface Environment {
  env: NodeJS.ProcessEnv;
  wrangler: Wrangler;
  now: () => Date;
  log: (line: string) => void;
  /** The snapshot's rows, instead of the committed file's (tests). */
  rows?: readonly MeaningRow[];
}

const defaults: Environment = {
  env: process.env,
  wrangler: webWrangler,
  now: () => new Date(),
  log: (line) => process.stderr.write(`${line}\n`),
};

/** The local dictionary: its state directory, refusing a remote one. */
function stateOf(env: NodeJS.ProcessEnv): string {
  if (env.SEED_REMOTE !== undefined) throw new Error(`${COMMAND} writes only a local D1; unset SEED_REMOTE`);
  return resolve(env.SEED_STATE ?? ".data/seed-state");
}

/** Every row `english_meaning` holds, by key, read from the local D1 file read-only; none when the table is absent. */
async function heldRows(state: string): Promise<Map<string, MeaningRow>> {
  const raw = new DatabaseSync(await dictionaryFile(state), { readOnly: true });
  try {
    const hasTable = raw.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MEANING_TABLE) !== undefined;
    if (!hasTable) return new Map();
    // `*`, not the 11 columns: an older table lacks some, and reads them as null.
    const rows = raw.prepare(`SELECT * FROM ${MEANING_TABLE}`).all() as Record<string, unknown>[];
    return new Map(
      rows.map((row) => {
        const read = Object.fromEntries(MEANING_COLUMNS.map((column) => [column, row[column] ?? null])) as unknown as MeaningRow;
        return [keyOfRow(read), read];
      }),
    );
  } finally {
    raw.close();
  }
}

/** Write `sql` to a file only this invocation owns, created exclusively, and return its path. */
async function writeOwnSql(dir: string, prefix: string, stamp: string, sql: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  for (;;) {
    const file = join(dir, `${prefix}-${stamp}-${randomBytes(4).toString("hex")}.sql`);
    try {
      await writeFile(file, sql, { flag: "wx" });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

const named = (rows: readonly MeaningRow[]): string =>
  `${rows.slice(0, LISTED).map((row) => `${row.headword} (${row.definition_sha256})`).join(", ")}${rows.length > LISTED ? ` and ${rows.length - LISTED} more` : ""}`;

export async function main(args: readonly string[], environment: Environment = defaults): Promise<CommandResult> {
  // First, before reading the snapshot, calling wrangler or making `--out`: a remote D1 is refused.
  const state = stateOf(environment.env);
  const { planOnly, rest } = planOnlyFlag(args);
  const options = flags(rest, ["out"]);
  if (typeof options === "string") return usageError(options, USAGE);
  const out = resolve(options.get("out") ?? ".data/english-meanings");
  // Every wrangler this command starts runs offline (no metrics, no `Request.cf` fetch).
  const wrangler = offlineWrangler(environment.wrangler);

  const snapshot = environment.rows ?? (await readMeaningSnapshot());
  const counts = snapshotCounts(snapshot);
  const rewritten = rewrittenRows(snapshot);
  if (rewritten.length > 0) {
    return { out: `${rewritten.length} snapshot row(s) hold a NUL or BEGIN TRANSACTION, which the local D1 file writer would rewrite: ${named(rewritten)}. Nothing was written.`, status: 1 };
  }

  const target = new LocalSeedTarget(wrangler, state);
  if (!planOnly) {
    // The preflight refuses a table whose stored definition is not schema.sql's: `update:upgrade` rebuilds it (#937).
    const needed = upgradeNeededForWrites(masterReaderOf(target), ENGLISH_MEANING_TABLES, await readFile(SCHEMA, "utf8"));
    if (needed.length > 0) return { out: upgradeFirst(target.dictionary, needed), status: 1 };
  }

  environment.log(`planning ${counts.rows} snapshot meaning(s) for the local D1 under ${state}`);
  const plan = planEnglishMeanings(await heldRows(state), snapshot);
  const stamp = environment.now().toISOString().replaceAll(":", "");
  const maxStatementBytes = Math.max(0, ...plan.statements.map((statement) => Buffer.byteLength(statement)));

  if (planOnly) {
    const file = plan.sql === "" ? null : await writeOwnSql(out, "plan-english-meanings", stamp, plan.sql);
    return {
      out: JSON.stringify({
        command: COMMAND,
        planOnly: true,
        snapshot: counts,
        toWrite: plan.toWrite.length,
        heldSame: plan.heldSame.length,
        heldDifferent: plan.heldDifferent.length,
        statements: plan.statements.length,
        maxStatementBytes,
        sql: file,
      }),
      status: 0,
    };
  }

  const lines = [
    `snapshot: ${counts.rows} row(s), copied ${counts.copied}, picked ${counts.picked}, written ${counts.written}, ${counts.headwords} headword(s)`,
    `written: ${plan.toWrite.length}`,
    `already held, same: ${plan.heldSame.length}`,
    `already held, different (kept): ${plan.heldDifferent.length}`,
    ...(plan.heldDifferent.length === 0 ? [] : [`  kept: ${named(plan.heldDifferent)}`]),
  ];
  if (plan.toWrite.length === 0) return { out: [`nothing to write in ${target.dictionary}`, ...lines].join("\n"), status: 0 };

  // One file this invocation alone owns, its bounded INSERTs one transaction:
  // if any statement fails, D1 keeps none of them.
  const file = await writeOwnSql(out, "english-meanings", stamp, plan.sql);
  environment.log(`writing ${plan.toWrite.length} meaning(s) as one transaction, ${plan.statements.length} statement(s) of at most ${maxStatementBytes} bytes: ${file}`);
  try {
    target.execute(["--file", file], false);
  } catch (error: unknown) {
    return { out: `the load did not run to its end, so D1 kept ${MEANING_TABLE} as it was (${error instanceof Error ? error.message : String(error)})`, status: 1 };
  }
  const mismatches = mismatchesAfterWrite(await heldRows(state), snapshot, plan.heldDifferent);
  if (mismatches.length > 0) {
    return { out: `the load ran, but ${mismatches.length} meaning(s) do not read back as the snapshot: ${mismatches.slice(0, LISTED).join(", ")}`, status: 1 };
  }
  return { out: lines.join("\n"), status: 0 };
}

if (isMain(import.meta.url)) finish(await main(process.argv.slice(2)));
