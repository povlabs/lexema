// Bounded writes of English meanings (#933, ticket lexema-933-batched-writes):
// `meanings:ingest write` and `meanings:copy write` store a fill-scale write
// in one run. D1 refuses a statement over 100 KB (SQLITE_TOOBIG), and one
// INSERT for every row of a fill is about 21 MB, so each write's one SQL file
// holds several INSERTs, each at most `MAX_STATEMENT_BYTES`
// (src/update/apply.ts), run as one `wrangler d1 execute --file`: one
// transaction, so a failed statement keeps none of the file's rows. The
// ingest's success line sums the rows every statement returned; the copy's
// shared-key guard is untouched, as the split runs after the whole plan.
//
// Read over the development fixture, seeded the way `pnpm run seed:dev` seeds
// D1, against stub local D1s (test/localD1.ts) and, for the claims only the
// real writer can prove, the real local Wrangler in isolated persist
// directories.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { MAX_ENGLISH, type MeaningSense } from "../src/englishMeaning/englishMeaning.js";
import { ENWIKTIONARY_EXTRACT, type ExtractPin } from "../src/englishMeaning/enwiktionaryExtract.js";
import { pageUrlOf } from "../src/englishMeaning/enwiktionaryMeaning.js";
import { type CopySense } from "../src/englishMeaning/meaningCopy.js";
import { main as copyMain, type Environment as CopyEnvironment } from "../src/englishMeaning/meaningCopyCli.js";
import { type AnswerRow } from "../src/englishMeaning/meaningIngest.js";
import { main as ingestMain, OFFLINE_WRANGLER_ENV, type Environment } from "../src/englishMeaning/meaningIngestCli.js";
import { readMeaningPages, type MeaningPage } from "../src/englishMeaning/meaningPages.js";
import { PROMPT_VERSION } from "../src/englishMeaning/meaningRequest.js";
// Namespace imports: a name this change adds reads as missing in one test, not as a broken file.
import * as store from "../src/englishMeaning/meaningStore.js";
import * as apply from "../src/update/apply.js";
import { seedSql } from "../src/import/seedSql.js";
import { LocalSeedTarget, webWrangler, WranglerFailed, type Wrangler } from "../src/import/seedTarget.js";
import { fromNodeSqlite } from "../src/lookup/database.js";
import { dictionaryFile } from "../src/lookup/localDictionary.js";
import { dictionaryTables } from "../src/lookup/served.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-bounded-test";
const NOW = new Date("2026-12-08T12:00:00.000Z");
const MODEL = "grok-bot/fallback";
const RUN = "ses_bounded";
/** D1's statement limit: SQLITE_TOOBIG above it. */
const D1_LIMIT = 100_000;
const INGEST_TAIL = "\nON CONFLICT (headword, definition_sha256) DO NOTHING RETURNING headword, definition_sha256;\n";
const COPY_TAIL = "\nON CONFLICT (headword, definition_sha256) DO NOTHING;\n";

let dir: string;
let sqlite: DatabaseSync;
/** Every non-form-of sense of the fixture's served headwords, one per storage key, in page order. */
let senses: MeaningSense[];
/** Every page of the fixture's served headwords. */
let pages: MeaningPage[];

const bound = (): number => {
  const max = (apply as { MAX_STATEMENT_BYTES?: number }).MAX_STATEMENT_BYTES;
  assert.equal(typeof max, "number", "src/update/apply.ts exports MAX_STATEMENT_BYTES");
  return max as number;
};

const savedOffline = new Map<string, string | undefined>();

before(async () => {
  // Every real Wrangler here runs offline (no metrics, no `Request.cf` fetch).
  for (const [name, value] of Object.entries(OFFLINE_WRANGLER_ENV)) {
    savedOffline.set(name, process.env[name]);
    process.env[name] = value;
  }
  dir = await mkdtemp(join(tmpdir(), "lexema-bounded-"));
  const archive = join(dir, "dev-seed.jsonl.gz");
  await writeFile(archive, gzipSync(await readFile("fixtures/dev-seed.jsonl")));
  const { parts } = await seedSql({
    input: archive,
    outputDir: join(dir, "sql"),
    schema: "src/db/schema.sql",
    releaseId: RELEASE,
    archiveR2Key: `releases/${RELEASE}.jsonl.gz`,
    license: "CC-BY-SA-4.0",
    onRejection: (rejection) => {
      throw new Error(`fixture line rejected: ${JSON.stringify(rejection)}`);
    },
  });
  sqlite = new DatabaseSync(":memory:");
  for (const part of parts) sqlite.exec(await readFile(part, "utf8"));
  const words = (sqlite.prepare("SELECT DISTINCT word FROM served_record WHERE master_release_id = ? ORDER BY word").all(RELEASE) as { word: string }[]).map(({ word }) => word);
  const db = fromNodeSqlite(sqlite);
  pages = await readMeaningPages(db, RELEASE, await dictionaryTables(db), words);
  const seen = new Set<string>();
  senses = pages.flatMap((page) => page.senses).filter((sense) => {
    const key = `${sense.headword}\u0000${sense.definition.sha256}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
});

after(async () => {
  for (const [name, value] of savedOffline) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

/** A copy-plan sense of `sense`, left to the agent with no candidates. */
const agentSense = (sense: MeaningSense): CopySense => ({
  headword: sense.headword,
  recordId: sense.recordId,
  pos: sense.pos,
  definitionIndex: sense.definitionIndex,
  definition: sense.definition.text,
  definitionSha256: sense.definition.sha256,
  need: "agent",
  tier: "none",
  candidates: [],
});

/** A written English of exactly `MAX_ENGLISH` characters, its own for the `at`th row. */
const englishOf = (at: number): string => `meaning number ${at} `.padEnd(MAX_ENGLISH, "x");

/** One written answers row for `sense`. */
const answerRow = (sense: MeaningSense, at: number): AnswerRow => ({
  headword: sense.headword,
  definitionSha256: sense.definition.sha256,
  origin: "written",
  english: englishOf(at),
  model: MODEL,
  promptVersion: PROMPT_VERSION,
  generatedAt: "2026-12-08T11:00:00.000Z",
  runId: RUN,
});

/** The answers and plan files of a fill over `chosen`, under `name`. */
async function fillFiles(name: string, chosen: readonly MeaningSense[]): Promise<{ answersFile: string; planFile: string }> {
  const answersFile = join(dir, `${name}-answers.jsonl`);
  const planFile = join(dir, `${name}-plan.jsonl`);
  await writeFile(answersFile, chosen.map((sense, at) => JSON.stringify(answerRow(sense, at))).join("\n") + "\n");
  // The plan sends every sense of the chosen keys to the agent, the shared ones included.
  const keys = new Set(chosen.map((sense) => `${sense.headword}\u0000${sense.definition.sha256}`));
  const planned = pages.flatMap((page) => page.senses).filter((sense) => keys.has(`${sense.headword}\u0000${sense.definition.sha256}`));
  await writeFile(planFile, planned.map((sense) => JSON.stringify(agentSense(sense))).join("\n") + "\n");
  return { answersFile, planFile };
}

/** A stub local D1 of the seeded fixture under a fresh state directory `name`. */
async function stubState(name: string): Promise<{ d1: LocalD1; state: string }> {
  const state = join(dir, name);
  const objectDir = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
  await mkdir(objectDir, { recursive: true });
  return { d1: localD1(objectDir, sqlite), state };
}

/** A real local Wrangler state under `name` whose one SQLite file is the seeded fixture, and that file. */
async function realState(name: string): Promise<{ state: string; file: string }> {
  const state = join(dir, name);
  // One harmless read first, so Wrangler creates the SQLite file where it keys it.
  new LocalSeedTarget(webWrangler, state).execute(["--json", "--command=SELECT 1"], true);
  const objectDir = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
  const [created] = (await readdir(objectDir)).filter((entry) => entry.endsWith(".sqlite") && entry !== "metadata.sqlite");
  assert.ok(created !== undefined, "Wrangler created its local D1 file");
  const file = join(objectDir, created);
  await rm(`${file}-wal`, { force: true });
  await rm(`${file}-shm`, { force: true });
  await rm(file);
  sqlite.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  return { state, file };
}

/** The statements of a kept SQL file, each with its own `;\n`; they join back to the file. */
function statementsOf(sql: string): string[] {
  const statements = sql.match(/INSERT INTO english_meaning [\s\S]*?;\n(?=INSERT INTO english_meaning |$)/g) ?? [];
  assert.equal(statements.join(""), sql, "the file is INSERT statements only");
  return statements;
}

/** The one SQL file a write kept in `out` whose name starts with `prefix`. */
async function keptSql(out: string, prefix: string): Promise<string> {
  const kept = (await readdir(out)).filter((entry) => entry.startsWith(prefix) && entry.endsWith(".sql"));
  assert.equal(kept.length, 1, `one ${prefix}*.sql file per invocation, not ${JSON.stringify(kept)}`);
  return readFile(join(out, kept[0] as string), "utf8");
}

/** The file's statements, after the precondition every scale test needs: over D1's limit as one, several statements, each within the bound and ending `tail`. */
function assertBounded(sql: string, tail: string): string[] {
  assert.ok(Buffer.byteLength(sql) > D1_LIMIT, `the write is over ${D1_LIMIT} bytes (${Buffer.byteLength(sql)}): one statement would be refused`);
  const statements = statementsOf(sql);
  assert.ok(statements.length >= 2, `the write is several statements, not ${statements.length}`);
  for (const [at, statement] of statements.entries()) {
    const size = Buffer.byteLength(statement);
    assert.ok(size <= bound(), `statement ${at + 1} is ${size} bytes, over ${bound()}`);
    assert.ok(size < D1_LIMIT, `statement ${at + 1} is under D1's limit`);
    assert.ok(statement.endsWith(tail), `statement ${at + 1} ends with its own tail`);
  }
  return statements;
}

/** The number of `english_meaning` rows in `db`, closing it. */
function countRows(db: DatabaseSync, where = ""): number {
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM english_meaning ${where}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** The key's hex, as the ingest's hex-blob SQL carries the headword. */
const hexOf = (text: string): string => Buffer.from(text, "utf8").toString("hex");

/** A row of another run for `sense`, committed straight into `db`. */
function otherRun(db: DatabaseSync, sense: MeaningSense): void {
  db.prepare(
    "INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) VALUES (?, ?, 'other', 'written', 'other-run', ?, '2026-12-08T10:00:00.000Z', 'ses_other')",
  ).run(sense.headword, sense.definition.sha256, PROMPT_VERSION);
}

// ---- meanings:ingest write ----

test("T1 the ingest writes a fill-scale answers file as bounded INSERTs in one SQL file and stores every planned row", async () => {
  const { d1, state } = await stubState("t1-state");
  const { answersFile, planFile } = await fillFiles("t1", senses);
  const out = join(dir, "t1-out");
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", out], environment);
  assert.equal(written.status, 0, written.out);
  const stored = senses.length;
  assert.match(written.out, new RegExp(`answers: ${stored} line\\(s\\): ${stored} stored, 0 held, 0 duplicate, 0 conflict, 0 refused`));
  assert.ok(written.out.includes(`wrote ${stored} meaning(s) to english_meaning`), written.out);
  assert.ok(!written.out.includes("skipped"), "nothing was skipped");
  assertBounded(await keptSql(out, "ingested-"), INGEST_TAIL);
  assert.equal(d1.calls.filter((call) => call.includes("--file")).length, 1, "one --file call");
  assert.equal(countRows(d1.open()), stored);
});

test("T2 the ingest count stays exact when another run wins keys in more than one statement", async () => {
  const { d1, state } = await stubState("t2-state");
  const { answersFile, planFile } = await fillFiles("t2", senses);
  const out = join(dir, "t2-out");
  const first = senses[0];
  const last = senses[senses.length - 1];
  // The other run commits a key of the first statement and one of the last,
  // after every planning read, just before the file reaches Wrangler.
  const wrangler: Wrangler = (args, capture) => {
    if (args.includes("--file")) {
      const db = d1.open();
      try {
        otherRun(db, first);
        otherRun(db, last);
      } finally {
        db.close();
      }
    }
    return d1.wrangler(args, capture);
  };
  const environment: Environment = { env: { SEED_STATE: state }, wrangler, now: () => NOW, log: () => {} };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", out], environment);
  assert.equal(written.status, 0, written.out);
  const statements = assertBounded(await keptSql(out, "ingested-"), INGEST_TAIL);
  assert.ok(statements[0].includes(hexOf(first.definition.sha256)), "the first key is in the first statement");
  assert.ok(statements[statements.length - 1].includes(hexOf(last.definition.sha256)), "the last key is in the last statement");
  assert.ok(written.out.includes(`wrote ${senses.length - 2} meaning(s) to english_meaning, skipped 2 as already stored at write time`), written.out);
  const db = d1.open();
  try {
    const others = db.prepare("SELECT headword, definition_sha256 FROM english_meaning WHERE batch_id = 'ses_other' ORDER BY headword").all() as { headword: string; definition_sha256: string }[];
    assert.equal(others.length, 2, "the other run's rows survive as it wrote them");
  } finally {
    db.close();
  }
  assert.equal(countRows(d1.open()), senses.length);
});

test("T3 an answer that does not match the file's statements is an error, never a guess", async () => {
  const shapes: [string, (entries: { results?: unknown[] }[]) => unknown][] = [
    ["one entry fewer than the statements", (entries) => entries.slice(0, -1)],
    ["one entry more than the statements", (entries) => [...entries, { results: [] }]],
    ["an entry with no results", (entries) => entries.map((entry, at) => (at === 0 ? { success: true } : entry))],
  ];
  for (const [name, reshape] of shapes) {
    const { d1, state } = await stubState(`t3-${name.replaceAll(" ", "-")}-state`);
    const { answersFile, planFile } = await fillFiles(`t3-${name.replaceAll(" ", "-")}`, senses);
    const wrangler: Wrangler = (args, capture) => {
      const answer = d1.wrangler(args, capture);
      if (!args.includes("--file")) return answer;
      const entries = JSON.parse(answer) as { results?: unknown[] }[];
      assert.ok(entries.length >= 2, "the real answer has one entry a statement");
      return JSON.stringify(reshape(entries));
    };
    const environment: Environment = { env: { SEED_STATE: state }, wrangler, now: () => NOW, log: () => {} };
    await assert.rejects(
      ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, `t3-${name.replaceAll(" ", "-")}-out`)], environment),
      /wrangler's answer to the write's SQL file is not its \d+ INSERTs' returned rows/,
      name,
    );
  }
});

test("T4 a failing later statement leaves no ingested row", async () => {
  const { d1, state } = await stubState("t4-state");
  const { answersFile, planFile } = await fillFiles("t4", senses);
  const last = senses[senses.length - 1];
  const db = d1.open();
  db.exec(
    `CREATE TRIGGER forced_failure BEFORE INSERT ON english_meaning WHEN NEW.definition_sha256 = '${last.definition.sha256}' AND NEW.headword = '${last.headword.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT, 'forced'); END`,
  );
  db.close();
  const out = join(dir, "t4-out");
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  await assert.rejects(ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", out], environment), /forced/);
  assertBounded(await keptSql(out, "ingested-"), INGEST_TAIL);
  assert.equal(countRows(d1.open()), 0, "the earlier statements' rows were rolled back with the failed one");
});

/** The first senses whose rows, as the ingest writes them, are just over D1's limit: a real-Wrangler run stays short. */
const overLimit = (): MeaningSense[] => senses.slice(0, 200);

test("T5 the real local Wrangler writes a fill-scale ingest and answers one result set per statement", async () => {
  const { state, file } = await realState("t5-real-state");
  const chosen = overLimit();
  const { answersFile, planFile } = await fillFiles("t5", chosen);
  const out = join(dir, "t5-out");
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: webWrangler, now: () => NOW, log: () => {} };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", out], environment);
  assert.equal(written.status, 0, written.out);
  assert.ok(written.out.includes(`wrote ${chosen.length} meaning(s) to english_meaning`), written.out);
  assert.ok(!written.out.includes("skipped"), "nothing was skipped");
  assertBounded(await keptSql(out, "ingested-"), INGEST_TAIL);
  assert.equal(await dictionaryFile(state), file);
  assert.equal(countRows(new DatabaseSync(file)), chosen.length);
});

// ---- meanings:copy write ----

/** An extract of `lines`, gzipped at `path`, and the pin of exactly those bytes. */
async function pinnedExtract(path: string, lines: unknown[]): Promise<ExtractPin> {
  const bytes = Buffer.from(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const gz = gzipSync(bytes);
  await writeFile(path, gz);
  return {
    ...ENWIKTIONARY_EXTRACT,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    records: lines.length,
    archive: { path: "source/test.jsonl.gz", sha256: createHash("sha256").update(gz).digest("hex"), bytes: gz.length },
  };
}

/** A gloss of 110 or so characters for one word and POS: a copy the rule takes as it is. */
const glossOf = (word: string, pos: string): string => `${word} as ${pos} in a gloss long enough to fill most of a row`.padEnd(110, "y");

/**
 * An extract with one gloss for every word-and-POS group of the fixture
 * that has one sense (tier A: a copy), sottovento's adj and adv glossed
 * alike, and the copy environment over it.
 */
async function copyExtract(name: string, state: string, wrangler: Wrangler): Promise<{ extract: string; environment: CopyEnvironment; words: string[] }> {
  const groups = new Map<string, { word: string; pos: string; count: number }>();
  for (const sense of pages.flatMap((page) => page.senses)) {
    const key = `${sense.headword}\u0000${sense.pos}`;
    const group = groups.get(key) ?? { word: sense.headword, pos: sense.pos, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  const single = [...groups.values()].filter((group) => group.count === 1);
  assert.ok(single.some((group) => group.word === "sottovento" && group.pos === "adj"));
  assert.ok(single.some((group) => group.word === "sottovento" && group.pos === "adv"));
  const lines = single.map(({ word, pos }) => ({
    word,
    pos,
    lang_code: "it",
    senses: [{ glosses: [word === "sottovento" ? "leeward" : glossOf(word, pos)] }],
  }));
  const extract = join(dir, `${name}-extract.jsonl.gz`);
  const pin = await pinnedExtract(extract, lines);
  const environment: CopyEnvironment = { env: { SEED_STATE: state }, wrangler, pin, now: () => NOW, log: () => {} };
  return { extract, environment, words: [...new Set(single.map(({ word }) => word))] };
}

test("T6 the copy writes a fill-scale plan as bounded INSERTs in one SQL file and stores exactly the copied rows; T7 splitting moves no sense between copied and agent", async () => {
  const { d1, state } = await stubState("t6-state");
  const { extract, environment, words } = await copyExtract("t6", state, d1.wrangler);
  const out = join(dir, "t6-out");
  const written = await copyMain(["write", ...words, "--extract", extract, "--out", out], environment);
  assert.equal(written.status, 0, written.out);
  const copiedLine = written.out.split("\n").find((line) => line.startsWith("copied rows: "));
  assert.ok(copiedLine !== undefined, written.out);
  const copied = Number(/^copied rows: (\d+)/.exec(copiedLine)?.[1]);
  assert.ok(copied > 0);
  assert.ok(written.out.includes(`wrote ${copied} copied meaning(s) to english_meaning`), written.out);
  const sql = await keptSql(out, "copied-");
  assert.ok(!/;\nINSERT INTO english_meaning /.test(glossOf("x", "y")), "the test's glosses cannot fake a statement boundary");
  assertBounded(sql, COPY_TAIL);
  assert.equal(d1.calls.filter((call) => call.includes("--file")).length, 1, "one --file call");

  // The stored rows are exactly the kept plan's copied senses, each credited to its own page.
  const plan = (await readFile(join(out, "copy-plan.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as CopySense & { notCopied?: string });
  const planned = new Set(plan.filter((sense) => sense.need === "copied").map((sense) => `${sense.headword}\u0000${sense.definitionSha256}`));
  const db = d1.open();
  try {
    const rows = db.prepare("SELECT headword, definition_sha256, origin, source_url FROM english_meaning").all() as {
      headword: string;
      definition_sha256: string;
      origin: string;
      source_url: string;
    }[];
    assert.equal(rows.length, copied);
    assert.ok(rows.every((row) => row.origin === "copied"));
    assert.deepEqual(new Set(rows.map((row) => `${row.headword}\u0000${row.definition_sha256}`)), planned);
    for (const row of rows) assert.equal(row.source_url, pageUrlOf(row.headword));
    // T7: sottovento's two senses share one key, so both stay the agent's and no row of it is stored.
    const sottovento = plan.filter((sense) => sense.headword === "sottovento");
    assert.deepEqual(
      sottovento.map((sense) => [sense.pos, sense.need, sense.notCopied]),
      [
        ["adj", "agent", "shared storage key"],
        ["adv", "agent", "shared storage key"],
      ],
    );
    assert.ok(!rows.some((row) => row.headword === "sottovento"));
  } finally {
    db.close();
  }
});

test("T8 a failing later statement leaves no row, through the real local Wrangler, for an ingest and for a copy", async () => {
  // The ingest.
  {
    const { state, file } = await realState("t8-ingest-state");
    const chosen = overLimit();
    const last = chosen[chosen.length - 1];
    const db = new DatabaseSync(file);
    db.exec(
      `CREATE TRIGGER forced_failure BEFORE INSERT ON english_meaning WHEN NEW.definition_sha256 = '${last.definition.sha256}' BEGIN SELECT RAISE(ABORT, 'forced'); END`,
    );
    db.close();
    const { answersFile, planFile } = await fillFiles("t8-ingest", chosen);
    const out = join(dir, "t8-ingest-out");
    const environment: Environment = { env: { SEED_STATE: state }, wrangler: webWrangler, now: () => NOW, log: () => {} };
    await assert.rejects(ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", out], environment), /forced/);
    assertBounded(await keptSql(out, "ingested-"), INGEST_TAIL);
    assert.equal(countRows(new DatabaseSync(file)), 0, "the ingest's earlier statements were rolled back");
  }
  // The copy.
  {
    const { state, file } = await realState("t8-copy-state");
    const { extract, environment, words } = await copyExtract("t8-copy", state, webWrangler);
    // The last copied row, as the plan orders it, is the one the trigger refuses.
    const planned = await copyMain(["plan", ...words, "--extract", extract, "--out", join(dir, "t8-copy-plan")], environment);
    assert.equal(planned.status, 0, planned.out);
    const copiedSenses = (await readFile(join(dir, "t8-copy-plan", "copy-plan.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as CopySense)
      .filter((sense) => sense.need === "copied");
    const last = copiedSenses[copiedSenses.length - 1].headword;
    const db = new DatabaseSync(file);
    db.exec(`CREATE TRIGGER forced_failure BEFORE INSERT ON english_meaning WHEN NEW.headword = '${last.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT, 'forced'); END`);
    db.close();
    const out = join(dir, "t8-copy-out");
    // The copy's run does not capture Wrangler's output (the trigger's "forced" goes to the terminal): its failure is the file's.
    await assert.rejects(copyMain(["write", ...words, "--extract", extract, "--out", out], environment), (error) => error instanceof WranglerFailed && error.message.includes("--file"));
    const sql = await keptSql(out, "copied-");
    const statements = assertBounded(sql, COPY_TAIL);
    assert.ok(statements[statements.length - 1].includes(`'${last}'`), "the failing row is in the last statement");
    assert.equal(countRows(new DatabaseSync(file)), 0, "the copy's earlier statements were rolled back");
  }
});

// ---- the statement builders ----

/** A copied meaning of `headword` with a valid credit unless `url` says otherwise. */
const copiedMeaning = (headword: string, at: number, url = pageUrlOf(headword)): store.CopiedMeaning => ({
  key: { headword, definitionSha256: createHash("sha256").update(`${headword} ${at}`).digest("hex") },
  english: englishOf(at),
  ruleVersion: "enwiktionary-meaning/v2",
  extractSha256: "f".repeat(64),
  sourceUrl: url,
  generatedAt: "2026-12-08T11:00:00.000Z",
});

type Builders = {
  insertStatements?: (meanings: readonly (store.StoredMeaning | store.CopiedMeaning)[]) => string[];
  blobInsertStatements?: (meanings: readonly store.StoredMeaning[]) => string[];
};
const builders = store as typeof store & Builders;

test("T9 the statement builders: a bad credit in a later statement is refused, no rows give no statements, a small insert is unchanged, and one row over the bound is refused", () => {
  assert.equal(typeof builders.insertStatements, "function", "meaningStore exports insertStatements");
  assert.equal(typeof builders.blobInsertStatements, "function", "meaningStore exports blobInsertStatements");
  const insertStatements = builders.insertStatements as NonNullable<Builders["insertStatements"]>;
  const blobInsertStatements = builders.blobInsertStatements as NonNullable<Builders["blobInsertStatements"]>;

  // A row credited to another page, at position 1,000: past the first statement, still refused before anything is returned.
  const many = Array.from({ length: 1_000 }, (_, at) => copiedMeaning(`parola${at}`, at));
  many[999] = copiedMeaning("parola999", 999, pageUrlOf("altra"));
  assert.ok(insertStatements(many.slice(0, 999)).length >= 2, "the valid rows alone make several statements");
  assert.throws(() => insertStatements(many), { message: `a copied meaning of "parola999" is credited to another page: ${pageUrlOf("altra")}` });
  assert.throws(() => store.insertSql(many), { message: `a copied meaning of "parola999" is credited to another page: ${pageUrlOf("altra")}` });

  assert.deepEqual(insertStatements([]), []);
  assert.deepEqual(blobInsertStatements([]), []);
  assert.equal(store.insertSql([]), "");

  // A small insert is the one statement it always was, byte for byte.
  const one = copiedMeaning("studente", 1);
  assert.equal(
    store.insertSql([one]),
    "INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id, rule_version, extract_sha256, source_url) VALUES\n" +
      `  ('studente', '${one.key.definitionSha256}', '${one.english}', 'copied', NULL, NULL, '2026-12-08T11:00:00.000Z', NULL, 'enwiktionary-meaning/v2', '${"f".repeat(64)}', 'https://en.wiktionary.org/wiki/studente#Italian')\n` +
      "ON CONFLICT (headword, definition_sha256) DO NOTHING;\n",
  );
  assert.deepEqual(insertStatements([one]), [store.insertSql([one])]);
  // Every statement of a large insert is within the bound and carries its own tail.
  const large = insertStatements(many.slice(0, 999));
  assert.equal(large.join(""), store.insertSql(many.slice(0, 999)));
  for (const statement of large) {
    assert.ok(Buffer.byteLength(statement) <= bound());
    assert.ok(statement.endsWith(COPY_TAIL));
  }

  // One row bigger than the bound is refused, naming its key, never sent to D1 to fail there.
  const huge = { ...copiedMeaning("enorme", 2), english: "z".repeat(bound()) };
  assert.throws(() => insertStatements([huge]), /enorme/);
  const hugeStored: store.StoredMeaning = {
    key: huge.key,
    meaning: { origin: "written", english: "z".repeat(bound()) } as store.StoredMeaning["meaning"],
    model: MODEL,
    promptVersion: PROMPT_VERSION,
    generatedAt: "2026-12-08T11:00:00.000Z",
    batchId: RUN,
  };
  assert.throws(() => blobInsertStatements([hugeStored]), /enorme/);
});

// ---- finding 1 (review round 1): the byte budget is exact at the bound ----

const HEAD = `INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id, rule_version, extract_sha256, source_url) VALUES\n  `;

/**
 * Rows whose one INSERT, rendered as one INSERT always was, is exactly
 * `target` bytes: full rows of `word`, then one more row whose English is
 * padded a character at a time. `step` is the bytes one more character adds
 * (copy literals 1, ingest hex blobs 2), so an odd target can be out of
 * reach; the helper then takes the largest size up to it. The reference is
 * rendered by the test itself, independently of the builders.
 */
function rowsOfBytes<Row>(make: (at: number, english: string) => Row, render: (rows: readonly Row[]) => string, target: number, step: number): { rows: Row[]; bytes: number } {
  const rows: Row[] = [];
  while (Buffer.byteLength(render([...rows, make(rows.length, "word")])) <= target) rows.push(make(rows.length, "word"));
  assert.ok(rows.length > 0, "one row fits");
  let pad = 0;
  const padded = (): Row[] => [...rows.slice(0, -1), make(rows.length - 1, "word" + "z".repeat(pad))];
  while (Buffer.byteLength(render([...rows.slice(0, -1), make(rows.length - 1, "word" + "z".repeat(pad + 1))])) <= target) pad += 1;
  const bytes = Buffer.byteLength(render(padded()));
  assert.ok(bytes <= target && bytes > target - step, `built ${bytes} bytes for a target of ${target}`);
  return { rows: padded(), bytes };
}

/** The copy's one INSERT as it always was. */
const copyOneInsert = (rows: readonly store.CopiedMeaning[]): string => {
  const tuples = rows.map((row) =>
    [row.key.headword, row.key.definitionSha256, row.english, "copied", null, null, row.generatedAt, null, row.ruleVersion, row.extractSha256, row.sourceUrl]
      .map((value) => (value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`))
      .join(", "),
  );
  return `${HEAD}(${tuples.join("),\n  (")})${COPY_TAIL}`;
};

/** The ingest's one INSERT as it always was, every string a hex blob. */
const ingestOneInsert = (rows: readonly store.StoredMeaning[]): string => {
  const blob = (text: string): string => `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
  const tuples = rows.map(
    (row) =>
      [row.key.headword, row.key.definitionSha256, row.meaning.english, row.meaning.origin, row.model, row.promptVersion, row.generatedAt, row.batchId].map(blob).join(", ") +
      ", NULL, NULL, NULL",
  );
  return `${HEAD}(${tuples.join("),\n  (")})${INGEST_TAIL}`;
};

/** The row tuples of the statements of a file, each between its `(` and `)`, in order. */
const tuplesIn = (sql: string, tail: string): string[] =>
  (sql.match(/INSERT INTO english_meaning [\s\S]*?;\n(?=INSERT INTO english_meaning |$)/g) ?? [sql]).flatMap((statement) => {
    assert.ok(statement.startsWith(HEAD) && statement.endsWith(tail));
    return statement.slice(HEAD.length + 1, statement.length - tail.length - 1).split("),\n  (");
  });

/** A written meaning of `parola<at>` for the ingest builder. */
const storedRow = (at: number, english: string): store.StoredMeaning => ({
  key: { headword: `parola${at}`, definitionSha256: createHash("sha256").update(`k${at}`).digest("hex") },
  meaning: { origin: "written", english } as store.StoredMeaning["meaning"],
  model: MODEL,
  promptVersion: PROMPT_VERSION,
  generatedAt: "2026-12-08T11:00:00.000Z",
  batchId: RUN,
});

/** A copied meaning of `parola<at>` for the copy builder. */
const copiedRow = (at: number, english: string): store.CopiedMeaning => ({ ...copiedMeaning(`parola${at}`, at), english });

test("T10 the copy builder splits exactly at the bound: below and at 65,536 bytes one INSERT byte-identical to the original, above it two", () => {
  const insertStatements = builders.insertStatements as NonNullable<Builders["insertStatements"]>;
  const limit = bound();
  assert.equal(limit, 65_536);
  for (const target of [limit - 1, limit, limit + 1]) {
    const { rows, bytes } = rowsOfBytes(copiedRow, copyOneInsert, target, 1);
    assert.equal(bytes, target);
    const reference = copyOneInsert(rows);
    const statements = insertStatements(rows);
    if (target <= limit) {
      assert.equal(statements.length, 1, `a copy INSERT of ${bytes} bytes fits one statement`);
      assert.equal(statements[0], reference, `byte-identical to the original one INSERT at ${bytes} bytes`);
      assert.equal(store.insertSql(rows), reference, `insertSql byte-identical at ${bytes} bytes`);
    } else {
      assert.equal(statements.length, 2, `a copy INSERT of ${bytes} bytes is two statements`);
      for (const statement of statements) assert.ok(Buffer.byteLength(statement) <= limit, `every statement within ${limit} bytes`);
      assert.deepEqual(tuplesIn(statements.join(""), COPY_TAIL), tuplesIn(reference, COPY_TAIL), "the same rows, in order");
    }
  }
});

test("T11 the ingest builder splits exactly at the bound: below and at 65,536 bytes one INSERT byte-identical to the original, above it two", () => {
  const blobInsertStatements = builders.blobInsertStatements as NonNullable<Builders["blobInsertStatements"]>;
  const limit = bound();
  assert.equal(limit, 65_536);
  // Hex blobs grow by two bytes a character, so 65,535 and 65,537 are out of reach: 65,534 is just below, 65,538 just above.
  const seen = new Set<number>();
  for (const target of [limit - 1, limit, limit + 2]) {
    const { rows, bytes } = rowsOfBytes(storedRow, ingestOneInsert, target, 2);
    if (seen.has(bytes)) continue;
    seen.add(bytes);
    const reference = ingestOneInsert(rows);
    const statements = blobInsertStatements(rows);
    if (bytes <= limit) {
      assert.equal(statements.length, 1, `an ingest INSERT of ${bytes} bytes fits one statement`);
      assert.equal(statements[0], reference, `byte-identical to the original one INSERT at ${bytes} bytes`);
    } else {
      assert.equal(statements.length, 2, `an ingest INSERT of ${bytes} bytes is two statements`);
      for (const statement of statements) assert.ok(Buffer.byteLength(statement) <= limit, `every statement within ${limit} bytes`);
      assert.deepEqual(tuplesIn(statements.join(""), INGEST_TAIL), tuplesIn(reference, INGEST_TAIL), "the same rows, in order");
    }
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), [limit - 2, limit, limit + 2]);
});
