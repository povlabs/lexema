// The ingest step's second suite (ADR 0038, #933): the four findings of
// review round 5 (PR #938), each with the test the review asked for, beside
// the first suite's own cases (test/englishMeaningIngest.test.ts, which
// stays as it was):
//
// * the writer keeps the accepted English byte for byte — proven through the
//   real local Wrangler, whose SQL-file transport strips a
//   `BEGIN TRANSACTION;` from inside a quoted string, which the stub the
//   first suite runs cannot imitate — and text no writer can carry, a lone
//   surrogate or a NUL, is refused with its line before any SQL is made;
// * a plan line that offers the agent anything but a list of string
//   candidates authorizes no pick at all;
// * generatedAt is compared at the precision it was written with;
// * two writes with one clock never share an output file, and the success
//   line counts the rows the write itself inserted;
// * a key another run stores between the planning reads and the INSERT
//   itself is skipped, never credited to this write (round 6's finding);
// * every wrangler the ingest starts runs with its metrics off, whatever
//   the caller's environment says (round 6's finding), and so does its first
//   real subprocess on a cold Miniflare cache, which fetches no `Request.cf`
//   metadata (round 7's finding).
//
// Read over the development fixture, seeded the way `pnpm run seed:dev`
// seeds D1, against local D1s whose one file sits where `dictionaryFile`
// reads it. The real-Wrangler test keeps an isolated persist directory, so
// it reads and writes no other run's state.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { planIngest, readAnswers, readPlan, type AnswerRow } from "../src/englishMeaning/meaningIngest.js";
import { main as ingestMain, OFFLINE_WRANGLER_ENV, type Environment } from "../src/englishMeaning/meaningIngestCli.js";
import { type CopySense } from "../src/englishMeaning/meaningCopy.js";
import type { MeaningSense } from "../src/englishMeaning/englishMeaning.js";
import { readMeaningPages, type MeaningPage } from "../src/englishMeaning/meaningPages.js";
import { PROMPT_VERSION } from "../src/englishMeaning/meaningRequest.js";
import { type MeaningRow } from "../src/englishMeaning/meaningStore.js";
import { seedSql } from "../src/import/seedSql.js";
import { LocalSeedTarget, webWrangler, type Wrangler } from "../src/import/seedTarget.js";
import { fromNodeSqlite } from "../src/lookup/database.js";
import { dictionaryFile } from "../src/lookup/localDictionary.js";
import { dictionaryTables } from "../src/lookup/served.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-ingest-test";
const NOW = new Date("2026-12-03T12:00:00.000Z");
const MODEL = "opencode-go/glm-5.3";
const RUN = "ses_runner";

let dir: string;
let sqlite: DatabaseSync;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-ingest2-"));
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
});

after(async () => {
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

async function pagesOf(...words: string[]): Promise<MeaningPage[]> {
  const db = fromNodeSqlite(sqlite);
  return readMeaningPages(db, RELEASE, await dictionaryTables(db), words);
}

/** A copy-plan sense of `sense`, left to the agent with `candidates` from the extract. */
const agentSense = (sense: MeaningSense, candidates: readonly string[]): CopySense => ({
  headword: sense.headword,
  recordId: sense.recordId,
  pos: sense.pos,
  definitionIndex: sense.definitionIndex,
  definition: sense.definition.text,
  definitionSha256: sense.definition.sha256,
  need: "agent",
  tier: "none",
  candidates,
});

/** One answers row for `sense`'s key, every field valid unless `over` changes one. */
const answerRow = (sense: MeaningSense, over: Partial<AnswerRow> = {}): AnswerRow => ({
  headword: sense.headword,
  definitionSha256: sense.definition.sha256,
  origin: "picked",
  english: "salt",
  model: MODEL,
  promptVersion: PROMPT_VERSION,
  generatedAt: "2026-12-03T11:00:00.000Z",
  runId: RUN,
  ...over,
});

/** The answers file's text: one JSON line a row, as the runner keeps it. */
const answersText = (rows: readonly AnswerRow[]): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

/** The answers rows ingested against `plan` over `pages`, with nothing held and `now` as the time. */
const ingestOfRows = (rows: readonly AnswerRow[], plan: readonly CopySense[], pages: readonly MeaningPage[], now: Date = NOW) =>
  planIngest(readAnswers(answersText(rows)), plan, pages, new Map<string, MeaningRow>(), now);

/** A local D1 of the seeded fixture under a fresh state directory `name`. */
async function stubState(name: string): Promise<{ d1: LocalD1; state: string }> {
  const state = join(dir, name);
  const objectDir = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
  await mkdir(objectDir, { recursive: true });
  return { d1: localD1(objectDir, sqlite), state };
}

test("an answer whose text the writer cannot carry unchanged is refused with its line, and its valid sibling is still stored", async () => {
  const [sale] = await pagesOf("sale");
  const good = answerRow(sale.senses[0]);
  // The file carries each defect escaped, as JSON does: the line reads as
  // text, and the text is what no writer can store as it was accepted.
  const cases: [string, string][] = [
    [JSON.stringify({ ...good, origin: "written", english: "salt \ud800 pepper" }), "the answer's english on line 1 has a lone surrogate the local writer cannot carry unchanged"],
    [JSON.stringify({ ...good, origin: "written", english: "salt\u0000 of the earth" }), "the answer's english on line 2 has a NUL the local writer cannot carry unchanged"],
    [JSON.stringify({ ...good, runId: "ses_\ud800" }), "the answer's runId on line 3 has a lone surrogate the local writer cannot carry unchanged"],
  ];
  const mixed = readAnswers(`${cases.map(([line]) => line).join("\n")}\n${JSON.stringify(good)}\n`);
  assert.equal(mixed.length, cases.length + 1);
  for (const [at, [, reason]] of cases.entries()) {
    assert.ok(mixed[at].kind === "refused", `line ${at + 1} is refused`);
    assert.equal(mixed[at].reason, reason);
  }
  // The valid sibling still reads as an answer and is stored: only the text
  // that cannot be carried is refused, never the run around it.
  assert.ok(mixed[3].kind === "row", "the good line reads as a row");
  const ingest = planIngest(mixed, [agentSense(sale.senses[0], ["salt"])], [sale], new Map<string, MeaningRow>(), NOW);
  assert.deepEqual(ingest.outcomes.map((outcome) => outcome.kind), ["refused", "refused", "refused", "stored"]);
  assert.equal(ingest.stored.length, 1);
});

test("a plan line whose agent sense offers no list of string candidates is an error with its line, and no pick of it is stored", async () => {
  const [sale] = await pagesOf("sale");
  const [first] = sale.senses;
  const agent = { headword: first.headword, recordId: first.recordId, pos: first.pos, definitionIndex: first.definitionIndex, definition: first.definition.text, definitionSha256: first.definition.sha256, need: "agent", tier: "none" };
  const notAList = "the plan's line 1 is an agent sense whose candidates are not a list of strings";
  // Candidates a string, a missing array, an array with a non-string member.
  assert.throws(() => readPlan(`${JSON.stringify({ ...agent, candidates: "salt" })}\n`), { message: notAList });
  assert.throws(() => readPlan(`${JSON.stringify(agent)}\n`), { message: notAList });
  assert.throws(() => readPlan(`${JSON.stringify({ ...agent, candidates: ["salt", 5] })}\n`), { message: notAList });
  // The line the error names is the malformed one, and a sense another need
  // answers still reads with no candidates at all.
  const source = { headword: first.headword, recordId: first.recordId, pos: first.pos, definitionIndex: first.definitionIndex, definition: first.definition.text, definitionSha256: first.definition.sha256, need: "source" };
  assert.throws(() => readPlan(`${JSON.stringify(source)}\n${JSON.stringify({ ...agent, candidates: "salt" })}\n`), {
    message: "the plan's line 2 is an agent sense whose candidates are not a list of strings",
  });
  assert.equal(readPlan(`${JSON.stringify(source)}\n`).length, 1);
  assert.equal(readPlan(`${JSON.stringify({ ...agent, candidates: ["salt"] })}\n`).length, 1);

  // No pick of "s" can be stored from such a plan, the review's case: a
  // candidates string once iterated as its characters, so every letter of
  // "salt" became a candidate and a pick of "s" was stored from a plan that
  // offered none. The write refuses the plan before it reads the dictionary
  // or stores a row.
  const { d1, state } = await stubState("plan-shape-state");
  const answersFile = join(dir, "plan-shape-answers.jsonl");
  const planFile = join(dir, "plan-shape-plan.jsonl");
  await writeFile(answersFile, answersText([answerRow(first, { english: "s" })]));
  await writeFile(planFile, `${JSON.stringify({ ...agent, candidates: "salt" })}\n`);
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  const before = d1.sha256();
  await assert.rejects(ingestMain(["write", "--answers", answersFile, "--plan", planFile], environment), { message: notAList });
  assert.equal(d1.sha256(), before, "nothing was written");
});

test("generatedAt is compared at the precision it was written with: no rounding of the fraction", async () => {
  const [sale] = await pagesOf("sale");
  const plan = [agentSense(sale.senses[0], ["salt"])];
  const later = (at: string) => `the answer's generatedAt "${at}" is later than now`;
  const notTime = (at: string) => `the answer's generatedAt "${at}" is not an ISO-8601 UTC time ending Z`;
  // With now at 12:00:00.000Z exactly: a fraction past now is later than it,
  // however far beyond milliseconds it runs, and the last instants before
  // now are stored, however close their fraction runs to the next second.
  const boundaries: [string, string][] = [
    ["2026-12-03T12:00:00.0004Z", later("2026-12-03T12:00:00.0004Z")],
    ["2026-12-03T12:00:00.0000001Z", later("2026-12-03T12:00:00.0000001Z")],
    ["2026-12-03T12:00:01.000Z", later("2026-12-03T12:00:01.000Z")],
    ["2026-12-03T12:00:00.000Z", "stored"],
    ["2026-12-03T12:00Z", "stored"],
    ["2026-12-03T11:59:59.9999Z", "stored"],
    ["2026-12-03T11:00:00.9999Z", "stored"],
    ["2026-02-30T11:00:00.9999Z", notTime("2026-02-30T11:00:00.9999Z")],
  ];
  for (const [at, expected] of boundaries) {
    const ingest = ingestOfRows([answerRow(sale.senses[0], { generatedAt: at })], plan, [sale]);
    const [outcome] = ingest.outcomes;
    if (expected === "stored") {
      assert.deepEqual(outcome.kind, "stored", `${at} is at or before now`);
    } else {
      assert.ok(outcome.kind === "refused", `${at} is refused`);
      assert.equal(outcome.reason, expected);
    }
  }
  // A now that falls inside the second the answer names: the fraction's
  // digits decide against now's own sub-second milliseconds.
  const halfPast = new Date("2026-12-03T12:00:00.500Z");
  const within: [string, boolean][] = [
    ["2026-12-03T12:00:00.4Z", true],
    ["2026-12-03T12:00:00.500Z", true],
    ["2026-12-03T12:00:00.5000001Z", false],
    ["2026-12-03T12:00:00.9Z", false],
  ];
  for (const [at, stored] of within) {
    const ingest = ingestOfRows([answerRow(sale.senses[0], { generatedAt: at })], plan, [sale], halfPast);
    const [outcome] = ingest.outcomes;
    if (stored) assert.deepEqual(outcome.kind, "stored", `${at} is before now at 12:00:00.500Z`);
    else {
      assert.ok(outcome.kind === "refused", `${at} is refused at now 12:00:00.500Z`);
      assert.equal(outcome.reason, later(at));
    }
  }
});

test("two writes with one clock and one output directory never share an SQL file, and each stores its own rows", async () => {
  const [sale] = await pagesOf("sale");
  const [sottovento] = await pagesOf("sottovento");
  const { d1, state } = await stubState("one-clock-state");
  const saleAnswers = join(dir, "one-clock-sale.jsonl");
  const windwardAnswers = join(dir, "one-clock-windward.jsonl");
  const salePlan = join(dir, "one-clock-sale-plan.jsonl");
  const windwardPlan = join(dir, "one-clock-windward-plan.jsonl");
  await writeFile(saleAnswers, answersText([answerRow(sale.senses[0])]));
  await writeFile(windwardAnswers, answersText([answerRow(sottovento.senses[0], { origin: "written", english: "windward" })]));
  await writeFile(salePlan, `${JSON.stringify(agentSense(sale.senses[0], []))}\n`);
  await writeFile(windwardPlan, `${JSON.stringify(agentSense(sottovento.senses[0], ["downwind"]))}\n`);
  // One fixed clock, one output directory, two different invocations.
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  const outDir = join(dir, "one-clock-out");
  const first = await ingestMain(["write", "--answers", saleAnswers, "--plan", salePlan, "--out", outDir], environment);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /wrote 1 meaning\(s\) to english_meaning/);
  const second = await ingestMain(["write", "--answers", windwardAnswers, "--plan", windwardPlan, "--out", outDir], environment);
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /wrote 1 meaning\(s\) to english_meaning/);
  // Two files, each invocation's own: the stamp both share names when, and
  // each file's name says which invocation made it.
  const kept = (await readdir(outDir)).filter((name) => name.startsWith("ingested-") && name.endsWith(".sql"));
  assert.equal(kept.length, 2, "two invocations never share an SQL file");
  const written = await Promise.all(kept.sort().map((name) => readFile(join(outDir, name), "utf8")));
  assert.ok(written.every((sql) => sql.includes("INSERT INTO english_meaning")));
  assert.notEqual(written[0], written[1], "each file holds its own invocation's rows");
  // And each stored its own row.
  const read = d1.open();
  try {
    const salt = read.prepare("SELECT english FROM english_meaning WHERE headword = 'sale'").get() as { english: string } | undefined;
    assert.ok(salt !== undefined, "the sale write's row is stored");
    assert.equal(salt.english, "salt");
    const windward = read.prepare("SELECT english FROM english_meaning WHERE headword = 'sottovento'").get() as { english: string } | undefined;
    assert.ok(windward !== undefined, "the sottovento write's row is stored");
    assert.equal(windward.english, "windward");
  } finally {
    read.close();
  }
});

test("the success line counts the rows the write itself inserted: a row another run stored before the write is skipped, not counted", async () => {
  const [sale] = await pagesOf("sale");
  const plan = [agentSense(sale.senses[0], []), agentSense(sale.senses[1], [])];
  const { d1, state } = await stubState("raced-state");
  const answersFile = join(dir, "raced-answers.jsonl");
  const planFile = join(dir, "raced-plan.jsonl");
  // Two valid answers, so two rows are planned; neither key is held when the
  // run reads the dictionary.
  await writeFile(answersFile, answersText([answerRow(sale.senses[0]), answerRow(sale.senses[1], { origin: "written", english: "briny" })]));
  await writeFile(planFile, `${plan.map((sense) => JSON.stringify(sense)).join("\n")}\n`);
  // The other invocation's write lands between the read that planned this
  // write and the write itself: it is now() that the ingest consults after
  // the pages and held meanings are read, and only once.
  let raced = false;
  const environment: Environment = {
    env: { SEED_STATE: state },
    wrangler: d1.wrangler,
    now: () => {
      if (!raced) {
        raced = true;
        const db = d1.open();
        try {
          db.exec(
            `INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) ` +
              `VALUES ('sale', '${sale.senses[0].definition.sha256}', 'salt', 'picked', 'other-run', '${PROMPT_VERSION}', '2026-12-03T11:00:00.000Z', 'ses_other')`,
          );
        } finally {
          db.close();
        }
      }
      return NOW;
    },
    log: () => {},
  };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, "raced-out")], environment);
  assert.equal(written.status, 0, written.out);
  assert.match(written.out, /answers: 2 line\(s\): 2 stored, 0 held, 0 duplicate, 0 conflict, 0 refused/);
  // Planned two, inserted one: the other run's row won the ON CONFLICT, and
  // the count says so instead of claiming both.
  assert.ok(written.out.includes("wrote 1 meaning(s) to english_meaning, skipped 1 as already stored at write time"));
  // The other run's row survives as it wrote it, and this run's one row is stored with its own provenance.
  const read = d1.open();
  try {
    const rows = read.prepare("SELECT definition_sha256, english, model FROM english_meaning WHERE headword = 'sale' ORDER BY definition_sha256").all() as unknown as {
      definition_sha256: string;
      english: string;
      model: string;
    }[];
    assert.equal(rows.length, 2);
    const bySha = new Map(rows.map((row) => [row.definition_sha256, row]));
    const otherRun = bySha.get(sale.senses[0].definition.sha256);
    assert.ok(otherRun !== undefined, "the other run's row survives as it wrote it");
    assert.deepEqual([otherRun.english, otherRun.model], ["salt", "other-run"]);
    const ours = bySha.get(sale.senses[1].definition.sha256);
    assert.ok(ours !== undefined, "this run's own row is stored");
    assert.deepEqual([ours.english, ours.model], ["briny", MODEL]);
  } finally {
    read.close();
  }
});

test("a key another run stores between the planning reads and the INSERT itself is skipped, never credited", async () => {
  const [sale] = await pagesOf("sale");
  const plan = [agentSense(sale.senses[0], [])];
  const { d1, state } = await stubState("interleaved-state");
  const answersFile = join(dir, "interleaved-answers.jsonl");
  const planFile = join(dir, "interleaved-plan.jsonl");
  await writeFile(answersFile, answersText([answerRow(sale.senses[0])]));
  await writeFile(planFile, `${JSON.stringify(plan[0])}\n`);
  // The other invocation's write lands after every read this one made and
  // immediately before its INSERT: the hook fires when the ingest hands its
  // SQL file to Wrangler, the last step before the statement runs, and
  // commits the same planned key from a second connection.
  const wrangler: Wrangler = (args, capture) => {
    if (args.includes("--file")) {
      const db = d1.open();
      try {
        db.exec(
          `INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) ` +
            `VALUES ('sale', '${sale.senses[0].definition.sha256}', 'salt', 'picked', 'other-run', '${PROMPT_VERSION}', '2026-12-03T11:00:00.000Z', 'ses_other')`,
        );
      } finally {
        db.close();
      }
    }
    return d1.wrangler(args, capture);
  };
  const environment: Environment = { env: { SEED_STATE: state }, wrangler, now: () => NOW, log: () => {} };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, "interleaved-out")], environment);
  assert.equal(written.status, 0, written.out);
  assert.match(written.out, /answers: 1 line\(s\): 1 stored, 0 held, 0 duplicate, 0 conflict, 0 refused/);
  // Planned one, inserted none: the other run's row won the ON CONFLICT once
  // every read was done, and the success line says so instead of claiming it.
  assert.ok(written.out.includes("wrote 0 meaning(s) to english_meaning, skipped 1 as already stored at write time"));
  // The other run's row survives as it wrote it: this write stored nothing.
  const read = d1.open();
  try {
    const rows = read.prepare("SELECT english, model, batch_id FROM english_meaning WHERE headword = 'sale'").all() as unknown as {
      english: string;
      model: string;
      batch_id: string;
    }[];
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].english, rows[0].model, rows[0].batch_id], ["salt", "other-run", "ses_other"]);
  } finally {
    read.close();
  }
});

test("every wrangler the ingest starts runs with its metrics off, whatever the caller's environment says", async () => {
  const [sale] = await pagesOf("sale");
  // Two callers: one whose environment holds no opt-out at all, one whose own
  // says true. Every wrangler call must observe false either way, and the
  // caller's own value must survive the ingest.
  for (const [name, value] of [["absent", undefined], ["true", "true"]] as [string, string | undefined][]) {
    const { d1, state } = await stubState(`metrics-${name}-state`);
    const answersFile = join(dir, `metrics-${name}-answers.jsonl`);
    const planFile = join(dir, `metrics-${name}-plan.jsonl`);
    await writeFile(answersFile, answersText([answerRow(sale.senses[0])]));
    await writeFile(planFile, `${JSON.stringify(agentSense(sale.senses[0], []))}\n`);
    const observed: (string | undefined)[] = [];
    const wrangler: Wrangler = (args, capture) => {
      observed.push(process.env.WRANGLER_SEND_METRICS);
      return d1.wrangler(args, capture);
    };
    const saved = process.env.WRANGLER_SEND_METRICS;
    if (value === undefined) delete process.env.WRANGLER_SEND_METRICS;
    else process.env.WRANGLER_SEND_METRICS = value;
    try {
      const environment: Environment = { env: { SEED_STATE: state }, wrangler, now: () => NOW, log: () => {} };
      const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, `metrics-${name}-out`)], environment);
      assert.equal(written.status, 0, written.out);
      assert.ok(observed.length > 0, "the ingest started wrangler");
      assert.ok(observed.every((seen) => seen === "false"), `every wrangler call observes false, not ${JSON.stringify(observed)}`);
      assert.equal(process.env.WRANGLER_SEND_METRICS, value, "the caller's own value survives the ingest");
    } finally {
      if (saved === undefined) delete process.env.WRANGLER_SEND_METRICS;
      else process.env.WRANGLER_SEND_METRICS = saved;
    }
  }
});

test("the write keeps the accepted English byte for byte through the real local D1 writer", async () => {
  // The real Wrangler, in an isolated persist directory: the finding lived
  // in its SQL-file transport, which rewrites quoted text before running
  // it, so only the writer itself can prove the fix.
  const real = join(dir, "real-wrangler-state");
  // One harmless read first, so Wrangler creates the SQLite file where it
  // keys it; the seeded fixture then lands at that path, and no stale WAL
  // from the creating run survives beside it.
  new LocalSeedTarget(webWrangler, real).execute(["--json", "--command=SELECT 1"], true);
  const objectDir = join(real, "v3", "d1", "miniflare-D1DatabaseObject");
  const [created] = (await readdir(objectDir)).filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  assert.ok(created !== undefined, "Wrangler created its local D1 file");
  const file = join(objectDir, created);
  await rm(`${file}-wal`, { force: true });
  await rm(`${file}-shm`, { force: true });
  await rm(file);
  sqlite.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);

  const [sale] = await pagesOf("sale");
  // The text Wrangler's transport rewrites when it is quoted SQL: a
  // `BEGIN TRANSACTION;` inside the English, which its trimmer strips from
  // quoted strings, once leaving `before  after` in the stored row.
  const marker = "before BEGIN TRANSACTION; after";
  const planFile = join(dir, "real-copy-plan.jsonl");
  await writeFile(planFile, `${sale.senses.map((sense) => JSON.stringify(agentSense(sense, []))).join("\n")}\n`);
  const answersFile = join(dir, "real-answers.jsonl");
  await writeFile(
    answersFile,
    answersText([
      answerRow(sale.senses[0], { origin: "written", english: marker }), // stored, byte for byte
      answerRow(sale.senses[1], { origin: "written", english: "salt \ud800 pepper" }), // refused with its line
      answerRow(sale.senses[2], { origin: "written", english: "salt\u0000 of the earth" }), // refused with its line
      answerRow(sale.senses[3]), // the valid sibling, still stored
    ]),
  );

  // Keep the real run from sending Wrangler metrics while the test owns the environment.
  const sentMetrics = process.env.WRANGLER_SEND_METRICS;
  process.env.WRANGLER_SEND_METRICS = "false";
  try {
    const environment: Environment = { env: { SEED_STATE: real }, wrangler: webWrangler, now: () => NOW, log: () => {} };
    const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, "real-out")], environment);
    assert.equal(written.status, 0, written.out);
    assert.match(written.out, /answers: 4 line\(s\): 2 stored, 0 held, 0 duplicate, 0 conflict, 2 refused/);
    assert.ok(written.out.includes("refused line 2: the answer's english on line 2 has a lone surrogate the local writer cannot carry unchanged"));
    assert.ok(written.out.includes("refused line 3: the answer's english on line 3 has a NUL the local writer cannot carry unchanged"));
    assert.match(written.out, /wrote 2 meaning\(s\) to english_meaning/);

    // The SQL file the write kept carries no quoted text at all: the marker
    // travels as bytes, never as SQL a transport could rewrite.
    const outDir = join(dir, "real-out");
    const kept = (await readdir(outDir)).filter((name) => name.startsWith("ingested-") && name.endsWith(".sql"));
    assert.equal(kept.length, 1);
    const sql = await readFile(join(outDir, kept[0] as string), "utf8");
    assert.ok(sql.includes("INSERT INTO english_meaning"));
    assert.ok(!sql.includes(marker), "the accepted text never appears as SQL text");
  } finally {
    if (sentMetrics === undefined) delete process.env.WRANGLER_SEND_METRICS;
    else process.env.WRANGLER_SEND_METRICS = sentMetrics;
  }

  // Read back from the file the real writer left, and compare exact text:
  // the marker whole, the sibling stored, nothing of the refused rows.
  const stored = new DatabaseSync(await dictionaryFile(real));
  try {
    const rows = stored
      .prepare("SELECT definition_sha256, english, origin FROM english_meaning WHERE headword = 'sale' ORDER BY definition_sha256")
      .all() as unknown as { definition_sha256: string; english: string; origin: string }[];
    assert.equal(rows.length, 2);
    const bySha = new Map(rows.map((row) => [row.definition_sha256, row]));
    const markerRow = bySha.get(sale.senses[0].definition.sha256);
    assert.ok(markerRow !== undefined, "the marker's row is stored");
    assert.equal(markerRow.english, marker);
    assert.equal(markerRow.origin, "written");
    const sibling = bySha.get(sale.senses[3].definition.sha256);
    assert.ok(sibling !== undefined, "the valid sibling's row is stored");
    assert.equal(sibling.english, "salt");
    assert.equal(sibling.origin, "picked");
  } finally {
    stored.close();
  }
});

// The suite's own offline settings, set once before any test starts, so no
// real Wrangler a test's setup starts (the real-writer test's first SELECT)
// runs under a caller that sends metrics or fetches `Request.cf`. The tests
// of the ingest's own settings below unset them for the call they check.
const savedOffline = new Map<string, string | undefined>();
before(() => {
  for (const [name, value] of Object.entries(OFFLINE_WRANGLER_ENV)) {
    savedOffline.set(name, process.env[name]);
    process.env[name] = value;
  }
});
after(() => {
  for (const [name, value] of savedOffline) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Runs `body` with the offline settings (and NODE_ENV) set to `values`, `undefined` meaning absent, and puts them back. */
async function withEnv(values: Record<string, string | undefined>, body: () => Promise<void>): Promise<void> {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    await body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("every wrangler the ingest starts runs with the Request.cf fetch off too, whatever the caller's environment says", async () => {
  const [sale] = await pagesOf("sale");
  for (const [name, caller] of [["absent", undefined], ["true", "true"]] as [string, string | undefined][]) {
    const { d1, state } = await stubState(`cf-${name}-state`);
    const answersFile = join(dir, `cf-${name}-answers.jsonl`);
    const planFile = join(dir, `cf-${name}-plan.jsonl`);
    await writeFile(answersFile, answersText([answerRow(sale.senses[0])]));
    await writeFile(planFile, `${JSON.stringify(agentSense(sale.senses[0], []))}\n`);
    const observed: string[] = [];
    const wrangler: Wrangler = (args, capture) => {
      observed.push(`${process.env.WRANGLER_SEND_METRICS}/${process.env.CLOUDFLARE_CF_FETCH_ENABLED}`);
      return d1.wrangler(args, capture);
    };
    await withEnv({ WRANGLER_SEND_METRICS: caller, CLOUDFLARE_CF_FETCH_ENABLED: caller }, async () => {
      const environment: Environment = { env: { SEED_STATE: state }, wrangler, now: () => NOW, log: () => {} };
      const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, `cf-${name}-out`)], environment);
      assert.equal(written.status, 0, written.out);
      assert.ok(observed.length > 0, "the ingest started wrangler");
      assert.ok(observed.every((seen) => seen === "false/false"), `every wrangler call observes false/false, not ${JSON.stringify(observed)}`);
      assert.equal(process.env.WRANGLER_SEND_METRICS, caller, "the caller's own metrics value survives the ingest");
      assert.equal(process.env.CLOUDFLARE_CF_FETCH_ENABLED, caller, "the caller's own fetch value survives the ingest");
    });
  }
});

test("the first real wrangler of an ingest under a caller with no opt-outs, on a cold Miniflare cache, fetches no Request.cf metadata", async () => {
  // The real Wrangler, local D1, an empty Miniflare cache directory: a run
  // that fetched `Request.cf` would leave a `cf.json` in it. The caller sets
  // no opt-out at all, and NODE_ENV is not `test` (which would skip the fetch).
  const cache = join(dir, "cold-miniflare-cache");
  await mkdir(cache, { recursive: true });
  const state = join(dir, "cold-state");
  await withEnv(
    { WRANGLER_SEND_METRICS: undefined, CLOUDFLARE_CF_FETCH_ENABLED: undefined, NODE_ENV: undefined, MINIFLARE_CACHE_DIR: cache },
    async () => {
      // The write's first act is the preflight read through real Wrangler;
      // the files after it are never reached, as the state holds no dictionary.
      const environment: Environment = { env: { SEED_STATE: state }, wrangler: webWrangler, now: () => NOW, log: () => {} };
      await ingestMain(["write", "--answers", join(dir, "none-answers.jsonl"), "--plan", join(dir, "none-plan.jsonl")], environment).catch(() => undefined);
    },
  );
  assert.ok(existsSync(join(state, "v3", "d1")), "the real Wrangler ran against the state");
  assert.deepEqual(await readdir(cache), [], "no Request.cf cache was written: nothing was fetched");
});
