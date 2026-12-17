// The ingest step of English meanings (ADR 0038, #933): the answers of the
// free-subscription runner (T3 `opencode` threads, which live outside the
// repo) are validated row by row against the copy plan and the local
// dictionary, then stored in `english_meaning` with their provenance. No
// model is called and no SDK is imported. Read over the development fixture,
// seeded the way `pnpm run seed:dev` seeds D1, against a local D1 whose one
// file sits where `dictionaryFile` reads it.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { readAnswers, planIngest, type AnswerRow } from "../src/englishMeaning/meaningIngest.js";
import { main as ingestMain, type Environment } from "../src/englishMeaning/meaningIngestCli.js";
import { planCopy, type CopySense } from "../src/englishMeaning/meaningCopy.js";
import type { MeaningSense } from "../src/englishMeaning/englishMeaning.js";
import { readMeaningPages, type MeaningPage } from "../src/englishMeaning/meaningPages.js";
import { PROMPT_VERSION } from "../src/englishMeaning/meaningRequest.js";
import { byKey, type MeaningRow } from "../src/englishMeaning/meaningStore.js";
import { ENWIKTIONARY_EXTRACT } from "../src/englishMeaning/enwiktionaryExtract.js";
import { entryKey, type EnglishSense } from "../src/englishMeaning/enwiktionaryMeaning.js";
import { seedSql } from "../src/import/seedSql.js";
import { fromNodeSqlite } from "../src/lookup/database.js";
import { dictionaryTables } from "../src/lookup/served.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-ingest-test";
const NOW = new Date("2026-12-03T12:00:00.000Z");
const MODEL = "opencode-go/glm-5.3";
const RUN = "ses_runner";

/** The `english_meaning` #936 made, before #933's copied provenance columns. */
const OLD_ENGLISH_MEANING = `CREATE TABLE english_meaning (
  headword          TEXT NOT NULL CHECK (headword <> ''),
  definition_sha256 TEXT NOT NULL CHECK (length(definition_sha256) = 64 AND definition_sha256 NOT GLOB '*[^0-9a-f]*'),
  english           TEXT NOT NULL CHECK (english <> '' AND trim(english) = english),
  origin            TEXT NOT NULL CHECK (origin IN ('picked', 'written')),
  model             TEXT NOT NULL CHECK (model <> ''),
  prompt_version    TEXT NOT NULL CHECK (prompt_version <> ''),
  generated_at      TEXT NOT NULL CHECK (generated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'),
  batch_id          TEXT NOT NULL CHECK (batch_id <> ''),
  PRIMARY KEY (headword, definition_sha256)
) STRICT;`;

let dir: string;
let sqlite: DatabaseSync;
/** The state directory a real Wrangler leaves, whose one SQLite file is the dictionary. */
let state: string;
let d1: LocalD1;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-ingest-"));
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
  state = join(dir, "seed-state");
  await mkdir(join(state, "v3", "d1", "miniflare-D1DatabaseObject"), { recursive: true });
  d1 = localD1(join(state, "v3", "d1", "miniflare-D1DatabaseObject"), sqlite);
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
const answersText = (rows: readonly (AnswerRow | string)[]): string =>
  rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n";

/** The answers rows ingested against `plan` over `pages`, with nothing held and NOW as the time. */
const ingestOfRows = (rows: readonly (AnswerRow | string)[], plan: readonly CopySense[], pages: readonly MeaningPage[]) =>
  planIngest(readAnswers(answersText(rows)), plan, pages, new Map<string, MeaningRow>(), NOW);

/** The one reason a single answers row is refused by. */
const refusedBy = (row: AnswerRow, plan: readonly CopySense[], pages: readonly MeaningPage[], held: readonly MeaningRow[] = []): string => {
  const ingest = planIngest(readAnswers(answersText([row])), plan, pages, byKey(held), NOW);
  assert.equal(ingest.stored.length, 0, "a refused row is stored as nothing");
  assert.equal(ingest.outcomes.length, 1);
  assert.ok(ingest.outcomes[0].kind === "refused", "the row is refused");
  return ingest.outcomes[0].reason;
};

/** One real sense of the extract, as `enwiktionaryMeaning` reads it. */
const extractSense = (gloss: string): EnglishSense => ({ gloss, corroborators: [] });

/** The extract's senses by word and part of speech, as `readEnglish` keys them. */
const extractOf = (entries: Record<string, EnglishSense[]>): Map<string, EnglishSense[]> =>
  new Map(Object.entries(entries).map(([key, senses]) => {
    const [word, pos] = key.split(" ");
    return [entryKey(word, pos), senses];
  }));

test("an answers line that is not an object with every field a non-empty string is refused (rule 1)", async () => {
  const [sale] = await pagesOf("sale");
  const good = answerRow(sale.senses[0]);
  // One defect a line: not JSON, not an object, a field missing, a field not a string, a field empty.
  const cases: [string, string][] = [
    ["{oops", "the answer is not JSON"],
    ['["sale"]', "the answer is not an object"],
    [JSON.stringify({ ...good, model: undefined }), "the answer names no model"],
    [JSON.stringify({ ...good, english: 5 }), "the answer's english is not a string"],
    [JSON.stringify({ ...good, runId: "" }), "the answer's runId is empty"],
  ];
  const answers = readAnswers(cases.map(([line]) => line).join("\n") + "\n");
  assert.equal(answers.length, cases.length);
  for (const [at, [line, reason]] of cases.entries()) {
    const answer = answers[at];
    assert.ok(answer.kind === "refused", `line ${at + 1} (${line}) is refused`);
    assert.equal(answer.reason, reason);
  }
  // A trailing newline ends the file, not a line, so a good line after them reads as a row.
  const mixed = readAnswers(`${cases.map(([line]) => line).join("\n")}\n${JSON.stringify(good)}\n`);
  assert.equal(mixed.length, cases.length + 1);
  assert.ok(mixed.at(-1)?.kind === "row", "the good line reads as a row");
});

test("an origin other than picked or written is refused, and a copied row is never made (rule 2)", async () => {
  const [sale] = await pagesOf("sale");
  const plan = sale.senses.map((sense) => agentSense(sense, ["wit"]));
  const ingest = ingestOfRows([answerRow(sale.senses[0], { origin: "copied" }), answerRow(sale.senses[1], { origin: "guessed" })], plan, [sale]);
  assert.equal(ingest.stored.length, 0);
  const [copied, guessed] = ingest.outcomes;
  assert.ok(copied.kind === "refused");
  assert.equal(copied.reason, 'the origin "copied" is neither picked nor written');
  assert.ok(guessed.kind === "refused");
  assert.equal(guessed.reason, 'the origin "guessed" is neither picked nor written');
});

test("the English is one short line, already trimmed, within the cap and non-empty (rule 3)", async () => {
  const [sale] = await pagesOf("sale");
  const plan = sale.senses.map((sense) => agentSense(sense, []));
  const cases: [Partial<AnswerRow>, string][] = [
    [{ english: " salt" }, "the English is not one short line"],
    [{ english: "salt\nand pepper" }, "the English is not one short line"],
    [{ english: "a".repeat(121) }, "the English is not one short line"],
    [{ english: " " }, "the reply gives no English"],
  ];
  const ingest = ingestOfRows(cases.map(([over]) => answerRow(sale.senses[0], over)), plan, [sale]);
  assert.equal(ingest.stored.length, 0);
  for (const [at, [, reason]] of cases.entries()) {
    const outcome = ingest.outcomes[at];
    assert.ok(outcome.kind === "refused", `case ${at} is refused`);
    assert.equal(outcome.reason, reason);
  }
});

test("the key must be the plan's agent key and still a sense on the local page; a key already held is skipped (rule 4)", async () => {
  const [sale] = await pagesOf("sale");
  const [first] = sale.senses;
  const label = `sale (${first.definition.sha256})`;
  // A key the plan never mentions.
  const unknown = "a".repeat(64);
  assert.equal(refusedBy(answerRow(first, { definitionSha256: unknown }), [], [sale]), `the key sale (${unknown}) is not in the plan`);
  // A key the plan answers another way: source, held or copied.
  const source: CopySense = { headword: first.headword, recordId: first.recordId, pos: first.pos, definitionIndex: first.definitionIndex, definition: first.definition.text, definitionSha256: first.definition.sha256, need: "source" };
  const heldPlan: CopySense = { ...source, need: "held", origin: "picked" };
  const copied: CopySense = { ...source, need: "copied", tier: "A", english: "salt", sourceUrl: "https://en.wiktionary.org/wiki/sale#Italian" };
  for (const sense of [source, heldPlan, copied]) {
    assert.equal(refusedBy(answerRow(first), [sense], [sale]), `the key ${label} is ${sense.need} in the plan, not the agent's`);
  }
  // A key the plan sent to the agent but the local page no longer holds.
  assert.equal(refusedBy(answerRow(first), [agentSense(first, [])], []), `the key ${label} is not a sense on the local page`);
  // A key already in english_meaning is skipped as held, twice over, and never overwritten.
  const held: MeaningRow = {
    headword: first.headword,
    definition_sha256: first.definition.sha256,
    english: "seasoning",
    origin: "picked",
    model: "old",
    prompt_version: "old",
    generated_at: "2026-11-16T00:00:00.000Z",
    batch_id: "msgbatch_old",
  };
  const ingest = planIngest(readAnswers(answersText([answerRow(first), answerRow(first)])), [agentSense(first, [])], [sale], byKey([held]), NOW);
  assert.deepEqual(ingest.outcomes.map((outcome) => outcome.kind), ["held", "held"]);
  assert.equal(ingest.stored.length, 0);
});

test("a pick is one of the page's unplaced English or the plan's extract candidates; written English that is one is a pick (rule 5)", async () => {
  const [sale] = await pagesOf("sale");
  // The plan offers `wit` as the extract's candidate; the page lists `salt` and `smelling-salts` unplaced.
  const plan = sale.senses.map((sense) => agentSense(sense, ["wit"]));
  const ingest = ingestOfRows(
    [
      answerRow(sale.senses[0]), // the page's `salt`
      answerRow(sale.senses[1]), // the same candidate, another key
      answerRow(sale.senses[2], { english: "wit" }), // the plan's extract candidate
      answerRow(sale.senses[3], { english: "sodium chloride" }), // no candidate at all
      answerRow(sale.senses[4], { origin: "written", english: "salt" }), // written that is a candidate: a pick
    ],
    plan,
    [sale],
  );
  assert.deepEqual(ingest.outcomes.map((outcome) => outcome.kind), ["stored", "stored", "stored", "refused", "stored"]);
  assert.deepEqual(
    ingest.stored.map((row) => [row.key.headword, row.key.definitionSha256, row.meaning.origin, row.meaning.english]),
    [sale.senses[0], sale.senses[1], sale.senses[2], sale.senses[4]].map((sense) => ["sale", sense.definition.sha256, "picked", sense === sale.senses[4] ? "salt" : sense === sale.senses[2] ? "wit" : "salt"]),
  );
  assert.ok(ingest.outcomes[3].kind === "refused");
  assert.equal(ingest.outcomes[3].reason, '"sodium chloride" is not one of the page\'s candidates');
});

test("a stale prompt version, a generatedAt that is not ISO-8601 UTC or lies in the future, an empty model or runId are refused (rule 6)", async () => {
  const [sale] = await pagesOf("sale");
  const plan = [agentSense(sale.senses[0], ["salt"])];
  const cases: [Partial<AnswerRow>, string][] = [
    [{ promptVersion: "english-meaning/v2" }, `the answer's prompt version "english-meaning/v2" is not the current ${PROMPT_VERSION}`],
    [{ generatedAt: "2026-12-03 11:00:00" }, 'the answer\'s generatedAt "2026-12-03 11:00:00" is not an ISO-8601 UTC time ending Z'],
    [{ generatedAt: "2026-12-03T11:00:00+01:00" }, 'the answer\'s generatedAt "2026-12-03T11:00:00+01:00" is not an ISO-8601 UTC time ending Z'],
    [{ generatedAt: "2026-13-01T00:00:00Z" }, 'the answer\'s generatedAt "2026-13-01T00:00:00Z" is not an ISO-8601 UTC time ending Z'],
    [{ generatedAt: "2026-02-30T00:00:00Z" }, 'the answer\'s generatedAt "2026-02-30T00:00:00Z" is not an ISO-8601 UTC time ending Z'],
    [{ generatedAt: "2026-12-03T12:00:00.001Z" }, 'the answer\'s generatedAt "2026-12-03T12:00:00.001Z" is later than now'],
    [{ model: "" }, "the answer's model is empty"],
    [{ runId: "" }, "the answer's runId is empty"],
  ];
  const ingest = ingestOfRows(cases.map(([over]) => answerRow(sale.senses[0], over)), plan, [sale]);
  assert.equal(ingest.stored.length, 0);
  for (const [at, [, reason]] of cases.entries()) {
    const outcome = ingest.outcomes[at];
    assert.ok(outcome.kind === "refused", `case ${at} is refused`);
    assert.equal(outcome.reason, reason);
  }
  // A row made exactly at `now` is taken.
  const taken = ingestOfRows([answerRow(sale.senses[0], { generatedAt: "2026-12-03T12:00:00.000Z" })], plan, [sale]);
  assert.deepEqual(taken.outcomes.map((outcome) => outcome.kind), ["stored"]);
});

test("the first valid answer of a key is the one row: a later answer for it is duplicate or conflict (rule 7)", async () => {
  const [sottovento] = await pagesOf("sottovento");
  // sottovento's adjective and adverb each gloss `leeward`: two senses, one key.
  const [adj, adverb] = sottovento.senses;
  assert.equal(adj.definition.sha256, adverb.definition.sha256);
  const plan = sottovento.senses.map((sense) => agentSense(sense, ["downwind"]));
  const ingest = ingestOfRows(
    [
      answerRow(adj, { origin: "copied" }), // refused, so never the key's row
      answerRow(adj, { origin: "written", english: "windward" }), // the first valid answer
      answerRow(adverb, { origin: "written", english: "windward" }), // the same text: duplicate
      answerRow(adverb, { origin: "written", english: "leeward" }), // different text: conflict
    ],
    plan,
    [sottovento],
  );
  assert.deepEqual(ingest.outcomes.map((outcome) => outcome.kind), ["refused", "stored", "duplicate", "conflict"]);
  assert.deepEqual(ingest.stored.map((row) => [row.key.headword, row.key.definitionSha256, row.meaning.origin, row.meaning.english]), [
    ["sottovento", adj.definition.sha256, "written", "windward"],
  ]);
});

test("the row the ingest stores carries the answer's model, prompt version, generation time and run as its batch id", async () => {
  const [sale] = await pagesOf("sale");
  const plan = [agentSense(sale.senses[0], ["salt"])];
  // No candidate fits `briny`, so it stays the model's own written English.
  const ingest = ingestOfRows([answerRow(sale.senses[0], { origin: "written", english: "briny" })], plan, [sale]);
  assert.deepEqual(ingest.outcomes.map((outcome) => outcome.kind), ["stored"]);
  const [stored] = ingest.stored;
  assert.equal(stored.key.headword, "sale");
  assert.equal(stored.key.definitionSha256, sale.senses[0].definition.sha256);
  assert.equal(stored.meaning.origin, "written");
  assert.equal(stored.meaning.english, "briny");
  assert.equal(stored.model, MODEL);
  assert.equal(stored.promptVersion, PROMPT_VERSION);
  assert.equal(stored.generatedAt, "2026-12-03T11:00:00.000Z");
  assert.equal(stored.batchId, RUN);
});

/** One row of `english_meaning`, as the local D1 returns it. */
interface StoredRow {
  headword: string;
  definition_sha256: string;
  english: string;
  origin: string;
  model: string;
  prompt_version: string;
  generated_at: string;
  batch_id: string;
}

test("meanings:ingest write stores the valid answers in one transaction, and the rows read back with their provenance", async () => {
  // The plan `meanings:copy plan --out` keeps: sale's five senses all go to the agent, offered `salt` by the extract.
  const pages = await pagesOf("sale");
  const sale = pages[0];
  const plan = planCopy(pages, extractOf({ "sale noun": [extractSense("salt")] }), new Map<string, MeaningRow>(), ENWIKTIONARY_EXTRACT, "2026-12-03T10:00:00.000Z");
  assert.ok(plan.senses.length >= 5);
  assert.ok(plan.senses.every((sense) => sense.need === "agent"));
  const planFile = join(dir, "copy-plan.jsonl");
  await writeFile(planFile, plan.senses.map((sense) => JSON.stringify(sense)).join("\n") + "\n");

  // One key already held: the runner answered it again, and the held row must survive.
  const heldSha = sale.senses[2].definition.sha256;
  const seed = d1.open();
  seed.exec(`INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) VALUES ('sale', '${heldSha}', 'seasoning', 'picked', 'old', 'old', '2026-11-16T00:00:00.000Z', 'msgbatch_old')`);
  seed.close();

  const answersFile = join(dir, "answers.jsonl");
  await writeFile(answersFile, answersText([
    answerRow(sale.senses[0]), // stored: the page's `salt`
    answerRow(sale.senses[1], { origin: "written", english: "briny" }), // stored: no candidate fits
    answerRow(sale.senses[2]), // held: the key's row stays
    answerRow(sale.senses[3], { origin: "copied" }), // refused
    answerRow(sale.senses[4], { english: "smelling-salts" }), // stored: the page's other unplaced English
  ]));

  const outDir = join(dir, "ingest-out");
  const environment: Environment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  const written = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", outDir], environment);
  assert.equal(written.status, 0, written.out);
  assert.ok(written.out.startsWith(`master ${RELEASE}, prompt ${PROMPT_VERSION}\n`));
  assert.match(written.out, /answers: 5 line\(s\): 3 stored, 1 held, 0 duplicate, 0 conflict, 1 refused/);
  assert.ok(written.out.includes("refused by reason:"));
  assert.ok(written.out.includes(`  the origin "copied" is neither picked nor written: 1`));
  assert.ok(written.out.includes(`refused line 4 (sale ${sale.senses[3].definition.sha256}): the origin "copied" is neither picked nor written`));
  assert.match(written.out, /wrote 3 meaning\(s\) to english_meaning/);

  // The SQL file the write kept, one transaction's worth.
  const kept = (await readdir(outDir)).filter((name) => name.startsWith("ingested-") && name.endsWith(".sql"));
  assert.equal(kept.length, 1);
  assert.ok((await readFile(join(outDir, kept[0] as string), "utf8")).includes("INSERT INTO english_meaning"));

  // Read back: three new rows with the answer's provenance, and the held row as it was.
  const after = d1.open();
  try {
    const rows = after
      .prepare("SELECT headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id FROM english_meaning WHERE headword = 'sale' ORDER BY definition_sha256")
      .all() as unknown as StoredRow[];
    assert.equal(rows.length, 4);
    const bySha = new Map(rows.map((row) => [row.definition_sha256, row]));
    for (const sense of [sale.senses[0], sale.senses[1], sale.senses[4]]) {
      const row = bySha.get(sense.definition.sha256);
      assert.ok(row !== undefined, `"${sense.definition.text}" has a row`);
      assert.equal(row.english, sense === sale.senses[1] ? "briny" : sense === sale.senses[4] ? "smelling-salts" : "salt");
      assert.equal(row.origin, sense === sale.senses[1] ? "written" : "picked");
      assert.equal(row.model, MODEL);
      assert.equal(row.prompt_version, PROMPT_VERSION);
      assert.equal(row.generated_at, "2026-12-03T11:00:00.000Z");
      assert.equal(row.batch_id, RUN);
    }
    const heldRow = bySha.get(heldSha);
    assert.ok(heldRow !== undefined);
    assert.deepEqual([heldRow.english, heldRow.model, heldRow.prompt_version, heldRow.batch_id], ["seasoning", "old", "old", "msgbatch_old"]);
  } finally {
    after.close();
  }

  // Collected twice: every answered key is held now, so the second write stores nothing and changes nothing.
  const before = d1.sha256();
  const again = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", outDir], environment);
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /answers: 5 line\(s\): 0 stored, 4 held, 0 duplicate, 0 conflict, 1 refused/);
  assert.equal(d1.sha256(), before, "the second write changed nothing");
});

test("a remote D1 is refused: the ingest reads and writes only the local one", async () => {
  const environment: Environment = { env: { SEED_REMOTE: "lexema-dictionary" }, wrangler: d1.wrangler, now: () => NOW, log: () => {} };
  await assert.rejects(ingestMain(["plan", "--answers", "nowhere.jsonl", "--plan", "nowhere.jsonl"], environment), /meanings:ingest writes only a local D1; unset SEED_REMOTE/);
});

test("meanings:ingest write refuses a dictionary whose english_meaning is not schema.sql's, and writes nothing (#937)", async () => {
  const oldState = join(dir, "old-state");
  await mkdir(join(oldState, "v3", "d1", "miniflare-D1DatabaseObject"), { recursive: true });
  const old = localD1(join(oldState, "v3", "d1", "miniflare-D1DatabaseObject"), sqlite);
  const db = old.open();
  db.exec(`DROP TABLE english_meaning; ${OLD_ENGLISH_MEANING}`);
  db.close();

  // A one-answer file and plan, both valid: the refusal is the table's, not the answers'.
  const [sale] = await pagesOf("sale");
  const answersFile = join(dir, "old-answers.jsonl");
  const planFile = join(dir, "old-plan.jsonl");
  await writeFile(answersFile, answersText([answerRow(sale.senses[0])]));
  await writeFile(planFile, `${JSON.stringify(agentSense(sale.senses[0], ["salt"]))}\n`);
  const environment: Environment = { env: { SEED_STATE: oldState }, wrangler: old.wrangler, now: () => NOW, log: () => {} };
  const before = old.sha256();
  const refused = await ingestMain(["write", "--answers", answersFile, "--plan", planFile, "--out", join(dir, "old-out")], environment);
  assert.deepEqual(refused, { out: "lexema needs pnpm run update:upgrade first, for english_meaning. Nothing was written.", status: 1 });
  assert.equal(old.sha256(), before, "nothing was written");
});

test("the ingest imports no Anthropic SDK and names no API key", async () => {
  for (const file of ["src/englishMeaning/meaningIngest.ts", "src/englishMeaning/meaningIngestCli.ts"]) {
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes("@anthropic-ai/sdk"), `${file} imports the Anthropic SDK`);
    assert.ok(!text.includes("ANTHROPIC_API_KEY"), `${file} names the API key`);
    assert.ok(!text.includes("api.anthropic.com"), `${file} calls the API by hand`);
  }
});
