// `pnpm run meanings:copy` — copy English meanings from the pinned English
// Wiktionary extract by rule `enwiktionary-meaning/v2` (ADR 0038, #933). No
// model is called: a copy is the rule's, and every other sense is left to the
// pipeline agent with the extract's candidates, as the plan prints.
//
//   pnpm run meanings:copy plan <word>... | --all [--extract <file>] [--out <dir>]
//   pnpm run meanings:copy write <word>... | --all [--extract <file>] [--out <dir>]
//
// `plan` reads the senses, tiers them and prints the counts, writing nothing
// to the dictionary; with `--out` it also keeps every sense's plan as
// `copy-plan.jsonl` there. `write` does the same, then stores each copied
// meaning in `english_meaning` in one transaction, one SQL file of INSERTs
// each under D1's statement limit. A key already held keeps
// its row, a key two or more copied-or-agent senses share is never copied
// (src/englishMeaning/meaningCopy.ts), and a stored `english_meaning` unlike
// schema.sql's sends `write` to `pnpm run update:upgrade` first (#937). Both
// read the extract only from its pinned archive
// (`ENWIKTIONARY_EXTRACT`), from the source cache unless `--extract` names a
// copy, and both read and write only the local D1 under `SEED_STATE`
// (default `.data/seed-state`); a remote D1 is refused.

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
import { keyText } from "./englishMeaning.js";
import { ENWIKTIONARY_EXTRACT, extractArchive, extractRecords, type ExtractPin } from "./enwiktionaryExtract.js";
import { addRecord, entryKey, RULE_VERSION, type EnglishSense } from "./enwiktionaryMeaning.js";
import { countsOf, planCopy, type CopyPlan, type CopySense } from "./meaningCopy.js";
import { readMeaningPages } from "./meaningPages.js";
import { byKey, insertStatements, MEANING_TABLE, type MeaningRow } from "./meaningStore.js";

const USAGE = [
  "usage: pnpm run meanings:copy plan <word>... | --all [--extract <file>] [--out <dir>]",
  "       pnpm run meanings:copy write <word>... | --all [--extract <file>] [--out <dir>]",
].join("\n");

/** schema.sql, whose `english_meaning` definition the write preflight compares the stored table with. */
const SCHEMA = resolve("src/db/schema.sql");

/** How many headwords one read of the dictionary takes. */
const PAGE_CHUNK = 500;

export interface Environment {
  env: NodeJS.ProcessEnv;
  wrangler: Wrangler;
  pin: ExtractPin;
  now: () => Date;
  log: (line: string) => void;
}

const defaults: Environment = {
  env: process.env,
  wrangler: webWrangler,
  pin: ENWIKTIONARY_EXTRACT,
  now: () => new Date(),
  log: (line) => process.stderr.write(`${line}\n`),
};

function stateOf(env: NodeJS.ProcessEnv): string {
  if (env.SEED_REMOTE !== undefined) throw new Error("meanings:copy writes only a local D1; unset SEED_REMOTE");
  return resolve(env.SEED_STATE ?? ".data/seed-state");
}

/** The extract's real senses by word and part of speech, for `words` only, or every word when none are named. */
export async function readEnglish(path: string, pin: ExtractPin, words: ReadonlySet<string> | undefined): Promise<Map<string, EnglishSense[]>> {
  const english = new Map<string, EnglishSense[]>();
  for await (const record of extractRecords(path, pin)) {
    if (words !== undefined && !words.has((record as { word?: string }).word ?? "")) continue;
    addRecord(english, record);
  }
  return english;
}

/** Every served headword of the master, in order. */
const SERVED_WORDS_SQL = "SELECT DISTINCT word FROM served_record WHERE master_release_id = ? ORDER BY word";

async function planOver(environment: Environment, words: readonly string[] | "all", extract: string | undefined): Promise<{ plan: CopyPlan; releaseId: string; missing: string[] }> {
  const path = await extractArchive(environment.pin, extract === undefined ? {} : { given: extract });
  const raw = new DatabaseSync(await dictionaryFile(stateOf(environment.env)), { readOnly: true });
  try {
    const releaseId = masterOf(raw, undefined);
    const db = fromNodeSqlite(raw);
    const hides = await dictionaryTables(db);
    const list = words === "all" ? (raw.prepare(SERVED_WORDS_SQL).all(releaseId) as { word: string }[]).map(({ word }) => word) : words;
    environment.log(`reading the extract for ${words === "all" ? "every word" : `${list.length} word(s)`}`);
    const english = await readEnglish(path, environment.pin, words === "all" ? undefined : new Set(list));
    const hasTable = raw.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MEANING_TABLE) !== undefined;
    const held = byKey(hasTable ? (raw.prepare(`SELECT * FROM ${MEANING_TABLE}`).all() as unknown as MeaningRow[]) : []);
    const generatedAt = environment.now().toISOString();
    const plan: CopyPlan = { senses: [], copied: [] };
    const missing: string[] = [];
    for (let at = 0; at < list.length; at += PAGE_CHUNK) {
      const pages = await readMeaningPages(db, releaseId, hides, list.slice(at, at + PAGE_CHUNK));
      for (const page of pages) if (page.senses.length === 0 && page.formOf.length === 0) missing.push(page.page.headword);
      const part = planCopy(pages, english, held, environment.pin, generatedAt);
      plan.senses.push(...part.senses);
      plan.copied.push(...part.copied);
      if ((at / PAGE_CHUNK) % 40 === 0) environment.log(`read ${Math.min(at + PAGE_CHUNK, list.length)} of ${list.length} headwords`);
    }
    return { plan, releaseId, missing };
  } finally {
    raw.close();
  }
}

/** The counts of a plan, one line each. */
export function planLines(plan: CopyPlan, releaseId: string, pin: ExtractPin, missing: readonly string[]): string[] {
  const counts = countsOf(plan);
  const lacking = plan.senses.filter((sense) => sense.need === "copied" || sense.need === "agent");
  const headwords = new Set(plan.senses.map((sense) => sense.headword));
  const lackingHeadwords = new Set(lacking.map((sense) => sense.headword));
  const groups = new Set(lacking.map((sense) => entryKey(sense.headword, sense.pos)));
  // The senses the shared-key guard moved to the agent (#937): their headword
  // and definition hash name the key, and their one candidate is the text the
  // key would have copied, so the line can count the keys whose copies agreed.
  const moved = plan.senses.filter((sense): sense is CopySense & { need: "agent"; notCopied: "shared storage key" } => sense.need === "agent" && sense.notCopied === "shared storage key");
  const textsOfKey = new Map<string, { senses: number; texts: Set<string> }>();
  for (const sense of moved) {
    const key = keyText({ headword: sense.headword, definitionSha256: sense.definitionSha256 });
    const held = textsOfKey.get(key) ?? { senses: 0, texts: new Set<string>() };
    held.senses += 1;
    held.texts.add(sense.candidates[0] ?? "");
    textsOfKey.set(key, held);
  }
  const identical = [...textsOfKey.values()].filter(({ senses, texts }) => senses > 1 && texts.size === 1).length;
  return [
    `master ${releaseId}, rule ${RULE_VERSION}, extract ${pin.sha256} (built ${pin.builtOn} from ${pin.dump})`,
    `headwords with a non-form-of sense: ${headwords.size}; lacking English on at least one: ${lackingHeadwords.size}`,
    `non-form-of senses: ${plan.senses.length}; with source English: ${counts["need:source"] ?? 0}; held: ${counts["need:held"] ?? 0}`,
    `senses lacking English: ${lacking.length}, in ${groups.size} word-and-POS group(s)`,
    ...Object.entries(counts)
      .filter(([name]) => name.startsWith("tier:"))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => `  ${name}: ${count}`),
    `copied rows: ${plan.copied.length} (from ${counts["need:copied"] ?? 0} senses); left to the agent: ${counts["need:agent"] ?? 0}`,
    `shared storage key(s): ${textsOfKey.size} key(s) with ${moved.length} sense(s) sent to the agent instead of a copy; ${identical} would have had identical copied text`,
    ...(missing.length === 0 ? [] : [`words with no served record: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ` and ${missing.length - 20} more` : ""}`]),
  ];
}

async function keep(out: string | undefined, plan: CopyPlan): Promise<string[]> {
  if (out === undefined) return [];
  await mkdir(out, { recursive: true });
  const file = join(out, "copy-plan.jsonl");
  await writeFile(file, plan.senses.map((sense) => JSON.stringify(sense)).join("\n") + "\n");
  return [`plan kept in ${file}`];
}

export async function main(args: readonly string[], environment: Environment = defaults): Promise<CommandResult> {
  const [command, ...rest] = args;
  if (command !== "plan" && command !== "write") return usageError(command === undefined ? "name a command" : `unknown command ${command}`, USAGE);
  const firstFlag = rest.findIndex((arg) => arg.startsWith("--") && arg !== "--all");
  const named = firstFlag === -1 ? rest : rest.slice(0, firstFlag);
  const options = flags(firstFlag === -1 ? [] : rest.slice(firstFlag), ["extract", "out"]);
  if (typeof options === "string") return usageError(options, USAGE);
  const words = named.length === 1 && named[0] === "--all" ? "all" : named;
  if (words !== "all" && (words.length === 0 || words.includes("--all"))) return usageError("name the words, or --all", USAGE);
  const out = options.get("out") === undefined ? undefined : resolve(options.get("out") as string);

  const state = stateOf(environment.env);
  if (command === "write") {
    // The preflight also refuses a table whose stored definition is not
    // schema.sql's, an old #936 layout the insert would fail on: `update:upgrade` rebuilds it (#937).
    const target = new LocalSeedTarget(environment.wrangler, state);
    const needed = upgradeNeededForWrites(masterReaderOf(target), ENGLISH_MEANING_TABLES, await readFile(SCHEMA, "utf8"));
    if (needed.length > 0) return { out: upgradeFirst(target.dictionary, needed), status: 1 };
  }
  const { plan, releaseId, missing } = await planOver(environment, words, options.get("extract"));
  const lines = [...planLines(plan, releaseId, environment.pin, missing), ...(await keep(out, plan))];
  if (command === "plan" || plan.copied.length === 0) return { out: lines.join("\n"), status: 0 };

  const target = new LocalSeedTarget(environment.wrangler, state);
  const dir = out ?? resolve(".data/english-meanings");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `copied-${environment.now().toISOString().replaceAll(":", "")}.sql`);
  // The whole plan's copies, split only now into INSERTs each under D1's
  // statement limit: one file, one transaction, so if any row fails, D1
  // keeps none of them.
  await writeFile(file, insertStatements(plan.copied).join(""));
  target.execute(["--file", file], false);
  return { out: [...lines, `wrote ${plan.copied.length} copied meaning(s) to ${MEANING_TABLE}`].join("\n"), status: 0 };
}

if (isMain(import.meta.url)) finish(await main(process.argv.slice(2)));
