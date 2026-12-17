// `pnpm run meanings:ingest` — store the answers of the free-subscription
// runner (ADR 0038, #933): T3 `opencode` threads that run outside the repo,
// on free subscriptions, and answer the senses a copy plan left to the
// agent. The runner is not this command's; only its answers are. No model is
// called, nothing reaches a network, and no Anthropic SDK is imported: the
// Message Batches path (src/englishMeaning/meaningBatchCli.ts) stays beside
// this command, unused.
//
//   pnpm run meanings:ingest plan --answers <file> --plan <copy-plan.jsonl> [--out <dir>]
//   pnpm run meanings:ingest write --answers <file> --plan <copy-plan.jsonl> [--out <dir>]
//
// Both validate every answers row (src/englishMeaning/meaningIngest.ts)
// against the plan and the pages of the local dictionary, and print the
// counts and each refused row. `plan` writes nothing; `write` then stores
// the valid rows in `english_meaning` in one transaction, keeping the SQL
// under `--out` (default `.data/english-meanings`), as `meanings:copy write`
// keeps its own: each invocation a file it alone created, every string in it
// a hex blob the writer cannot rewrite, and the success line counting the
// rows the write's own INSERT returned, so a key another run wins between
// the read that planned the write and the INSERT is skipped, never credited.
// The file holds as many INSERTs as keep each under D1's statement limit,
// all run by one `wrangler d1 execute --file`, one transaction: a key already
// held keeps its row, and nothing at all is stored if any statement fails.
// Both read and write only the
// local D1 under `SEED_STATE` (default `.data/seed-state`); a remote D1 is
// refused, and a stored `english_meaning` unlike schema.sql's sends `write`
// to `pnpm run update:upgrade` first (#937).

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { finish, flags, isMain, usageError, type CommandResult } from "../commandLine.js";
import { LocalSeedTarget, webWrangler, type Wrangler } from "../import/seedTarget.js";
import { fromNodeSqlite } from "../lookup/database.js";
import { dictionaryFile, masterOf } from "../lookup/localDictionary.js";
import { dictionaryTables } from "../lookup/served.js";
import { upgradeFirst, upgradeNeededForWrites } from "../update/master.js";
import { ENGLISH_MEANING_TABLES } from "../update/masterUpgrade.js";
import { masterReaderOf } from "../update/updateCli.js";
import { ingestLines, planIngest, readAnswers, readPlan } from "./meaningIngest.js";
import { readMeaningPages, type MeaningPage } from "./meaningPages.js";
import { blobInsertStatements, byKey, MEANING_TABLE, rowsOfHeadwordsSql, type MeaningRow } from "./meaningStore.js";

const USAGE = [
  "usage: pnpm run meanings:ingest plan --answers <file> --plan <copy-plan.jsonl> [--out <dir>]",
  "       pnpm run meanings:ingest write --answers <file> --plan <copy-plan.jsonl> [--out <dir>]",
].join("\n");

/** schema.sql, whose `english_meaning` definition the write preflight compares the stored table with. */
const SCHEMA = resolve("src/db/schema.sql");

/** How many headwords one read of the dictionary takes. */
const PAGE_CHUNK = 500;

export interface Environment {
  env: NodeJS.ProcessEnv;
  wrangler: Wrangler;
  now: () => Date;
  log: (line: string) => void;
}

const defaults: Environment = {
  env: process.env,
  wrangler: webWrangler,
  now: () => new Date(),
  log: (line) => process.stderr.write(`${line}\n`),
};

/** The local dictionary: its state directory, refusing a remote one. */
function stateOf(env: NodeJS.ProcessEnv): string {
  if (env.SEED_REMOTE !== undefined) throw new Error("meanings:ingest writes only a local D1; unset SEED_REMOTE");
  return resolve(env.SEED_STATE ?? ".data/seed-state");
}

/** The re-read pages of `headwords`, the meanings `english_meaning` already holds for them, and the master both were read from. */
async function readDictionary(state: string, headwords: readonly string[]): Promise<{ pages: MeaningPage[]; held: Map<string, MeaningRow>; releaseId: string }> {
  const raw = new DatabaseSync(await dictionaryFile(state), { readOnly: true });
  try {
    const releaseId = masterOf(raw, undefined);
    const db = fromNodeSqlite(raw);
    const hides = await dictionaryTables(db);
    const pages: MeaningPage[] = [];
    for (let at = 0; at < headwords.length; at += PAGE_CHUNK) {
      pages.push(...(await readMeaningPages(db, releaseId, hides, headwords.slice(at, at + PAGE_CHUNK))));
    }
    const hasTable = raw.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MEANING_TABLE) !== undefined;
    const rows: MeaningRow[] = [];
    if (hasTable) {
      for (let at = 0; at < headwords.length; at += PAGE_CHUNK) {
        rows.push(...(raw.prepare(rowsOfHeadwordsSql(headwords.slice(at, at + PAGE_CHUNK))).all() as unknown as MeaningRow[]));
      }
    }
    return { pages, held: byKey(rows), releaseId };
  } finally {
    raw.close();
  }
}

/**
 * The settings that keep a local wrangler run off the network: Wrangler's
 * metrics (`WRANGLER_SEND_METRICS=false`, as the other wrangler spawners send
 * it: src/db/productionD1.ts, src/readerReport/reportIssuesCli.ts) and
 * Miniflare's `Request.cf` metadata fetch (`CLOUDFLARE_CF_FETCH_ENABLED=false`),
 * which a local D1 run makes on its own when its cache holds no `cf.json`
 * (a cold cache), whatever the metrics setting says.
 */
export const OFFLINE_WRANGLER_ENV = { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" } as const;

/**
 * Every wrangler call this ingest makes, made to run offline with the
 * settings above. They are set around each call, because `webWrangler`'s
 * child inherits the process environment as it spawns
 * (src/import/seedTarget.ts), and restored once the call ends, so whatever
 * the caller's environment says, every subprocess observes `false` and the
 * caller's own values survive.
 */
export function offlineWrangler(wrangler: Wrangler): Wrangler {
  return (args, capture) => {
    const saved = Object.keys(OFFLINE_WRANGLER_ENV).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, OFFLINE_WRANGLER_ENV);
    try {
      return wrangler(args, capture);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
}

/**
 * How many rows the write's own INSERTs stored: the rows its `statements`
 * returned, which wrangler's `--json` answers as one `{ results }` a
 * statement in the file (`blobInsertStatements`), summed. Each INSERT answers
 * on the connection that ran it, so only the write's own rows are counted. An
 * answer unlike that — another number of entries than statements, an entry
 * with no `results`, or more rows than were planned — is an error, never a
 * guess: the write may already have happened, and no one else's rows may be
 * claimed for it.
 */
function insertedCount(answer: string, statements: number, planned: number): number {
  let entries: unknown;
  try {
    entries = JSON.parse(answer);
  } catch {
    throw new Error(`wrangler's answer to the write's SQL file is not JSON: ${JSON.stringify(answer.slice(0, 400))}`);
  }
  const results = Array.isArray(entries) ? entries.map((entry) => (entry as { results?: unknown } | null)?.results) : [];
  if (!Array.isArray(entries) || entries.length !== statements || !results.every((rows) => Array.isArray(rows))) {
    throw new Error(`wrangler's answer to the write's SQL file is not its ${statements} INSERTs' returned rows: ${JSON.stringify(answer.slice(0, 400))}`);
  }
  const inserted = (results as unknown[][]).reduce((sum, rows) => sum + rows.length, 0);
  if (inserted > planned) {
    throw new Error(`wrangler's answer to the write's SQL file returns ${inserted} rows, more than the ${planned} planned: ${JSON.stringify(answer.slice(0, 400))}`);
  }
  return inserted;
}

/**
 * Write `sql` to a file only this invocation owns, created exclusively: the
 * stamp names when, a random suffix makes two invocations that share a clock
 * never share a file, and the `wx` flag never replaces a file another run
 * made or a Wrangler process is reading. The file's path is returned.
 */
async function writeOwnSql(dir: string, stamp: string, sql: string): Promise<string> {
  for (;;) {
    const file = join(dir, `ingested-${stamp}-${randomBytes(4).toString("hex")}.sql`);
    try {
      await writeFile(file, sql, { flag: "wx" });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export async function main(args: readonly string[], environment: Environment = defaults): Promise<CommandResult> {
  const [command, ...rest] = args;
  if (command !== "plan" && command !== "write") return usageError(command === undefined ? "name a command" : `unknown command ${command}`, USAGE);
  const options = flags(rest, ["answers", "plan", "out"]);
  if (typeof options === "string") return usageError(options, USAGE);
  if (options.get("answers") === undefined) return usageError("name the answers file with --answers", USAGE);
  if (options.get("plan") === undefined) return usageError("name the copy plan with --plan", USAGE);
  const out = options.get("out") === undefined ? undefined : resolve(options.get("out") as string);

  const state = stateOf(environment.env);
  // Every wrangler this command starts runs offline (no metrics, no `Request.cf`
  // fetch), whatever the caller's environment says.
  const wrangler = offlineWrangler(environment.wrangler);
  if (command === "write") {
    // The preflight also refuses a table whose stored definition is not
    // schema.sql's, an old #936 layout the insert would fail on: `update:upgrade` rebuilds it (#937).
    const target = new LocalSeedTarget(wrangler, state);
    const needed = upgradeNeededForWrites(masterReaderOf(target), ENGLISH_MEANING_TABLES, await readFile(SCHEMA, "utf8"));
    if (needed.length > 0) return { out: upgradeFirst(target.dictionary, needed), status: 1 };
  }

  const answers = readAnswers(await readFile(resolve(options.get("answers") as string), "utf8"));
  const plan = readPlan(await readFile(resolve(options.get("plan") as string), "utf8"));
  const headwords = [...new Set(answers.flatMap((answer) => (answer.kind === "row" ? [answer.row.headword] : [])))];
  environment.log(`reading the pages of ${headwords.length} answered headword(s)`);
  const { pages, held, releaseId } = await readDictionary(state, headwords);
  const ingest = planIngest(answers, plan, pages, held, environment.now());
  const lines = ingestLines(ingest, releaseId);
  if (command === "plan" || ingest.stored.length === 0) return { out: lines.join("\n"), status: 0 };

  const target = new LocalSeedTarget(wrangler, state);
  const dir = out ?? resolve(".data/english-meanings");
  await mkdir(dir, { recursive: true });
  // One file this invocation alone owns, its bounded INSERTs one transaction:
  // if any row fails, D1 keeps none of them, and no other run's Wrangler
  // reads this file.
  const statements = blobInsertStatements(ingest.stored);
  const file = await writeOwnSql(dir, environment.now().toISOString().replaceAll(":", ""), statements.join(""));
  // What this write itself inserted: each INSERT answers the rows it stored,
  // on the connection that ran it, so a run that wins a key between the read
  // that planned the write and the INSERTs is skipped, not credited.
  const inserted = insertedCount(target.execute(["--file", file, "--json"], true), statements.length, ingest.stored.length);
  const skipped = ingest.stored.length - inserted;
  return { out: [...lines, `wrote ${inserted} meaning(s) to ${MEANING_TABLE}${skipped > 0 ? `, skipped ${skipped} as already stored at write time` : ""}`].join("\n"), status: 0 };
}

if (isMain(import.meta.url)) finish(await main(process.argv.slice(2)));
