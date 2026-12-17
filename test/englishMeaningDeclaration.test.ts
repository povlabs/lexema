// `load:english-meanings` as a declared command (#933 step 2, ticket
// lexema-933-meanings-declaration): the dictionary deploy plans the committed
// snapshot of English meanings (english-meanings/english-meanings.jsonl) with
// step 1's planner, after its upgrade step, and the pull request plan check
// shows the split. Read over the development fixture, seeded the way
// `pnpm run seed:dev` seeds D1, against local D1 files (test/localD1.ts) and a
// local Git remote. No network, no credential, no Wrangler process.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { patternLimitRefusal } from "../src/db/d1Command.js";
import { D1Batch, QUERY_API_LIMIT } from "../src/deploy/d1Batch.js";
import { main as deployMain } from "../src/deploy/deployCli.js";
import { DEPLOY_STEPS, deployDictionary, deploySummary, type DeployStep } from "../src/deploy/dictionaryDeploy.js";
import { gitIn, PRODUCTION_BRANCH } from "../src/deploy/pending.js";
import { planWrite, readyChange } from "../src/deploy/writePlan.js";
import { planEnglishMeanings } from "../src/englishMeaning/loadEnglishMeanings.js";
import { readMeaningSnapshot, snapshotCounts } from "../src/englishMeaning/meaningSnapshot.js";
import { MEANING_COLUMNS, type MeaningRow } from "../src/englishMeaning/meaningStore.js";
import { seedSql } from "../src/import/seedSql.js";
import { MAX_STATEMENT_BYTES } from "../src/update/apply.js";
import { parseChange } from "../src/update/declaration.js";
import { changedUpgrade, planUpgrade, upgradeShortfall } from "../src/update/master.js";
import { PlanCounts } from "../src/update/planCounts.js";
import { masterReaderOf } from "../src/update/updateCli.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-declaremeanings-test";
const APPLIED_AT = "2026-12-09T12:00:00.000Z";
const TAIL = "\nON CONFLICT (headword, definition_sha256) DO NOTHING;\n";
const CHANGE = parseChange("test", JSON.stringify({ command: "load:english-meanings", inputs: {} }));
const WRITTEN_COUNTS = { records: { added: 0, changed: 0, removed: 0 }, written: { english_meaning: 57259 }, deleted: {} };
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
let schema: string;
let snapshot: MeaningRow[];
/** The one declaration file that names the command, as the repository holds it. */
let declarationFile: { name: string; text: string };
/** The plan over a dictionary without the table, read once: T-D1's and the baseline T-D2 to T-D5 compare with. */
let absent: { d1: LocalD1; before: string; plan: Awaited<ReturnType<typeof planWrite>> };

let counter = 0;

/** A local D1 of the seeded fixture whose `english_meaning` is `table`: schema.sql's, none, or `ddl`'s. */
async function d1With(table: "as-schema" | "absent" | { ddl: string }): Promise<LocalD1> {
  const where = join(dir, `d1-${counter++}`);
  await mkdir(where, { recursive: true });
  const d1 = localD1(where, sqlite);
  if (table !== "as-schema") {
    const db = d1.open();
    try {
      db.exec("DROP TABLE english_meaning");
      if (table !== "absent") db.exec(table.ddl);
    } finally {
      db.close();
    }
  }
  return d1;
}

/** `sql` run on `d1` as one transaction, as the deploy's batch is. */
function execute(d1: LocalD1, sql: string): void {
  const db = d1.open();
  try {
    db.exec("BEGIN");
    db.exec(sql);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** The `english_meaning` rows `d1` holds, by key. */
function stored(d1: LocalD1): Map<string, MeaningRow> {
  const db = d1.open();
  try {
    const rows = db.prepare(`SELECT ${MEANING_COLUMNS.join(", ")} FROM english_meaning`).all() as unknown as MeaningRow[];
    return new Map(rows.map((row) => [`${row.headword}\u0000${row.definition_sha256}`, { ...row }]));
  } finally {
    db.close();
  }
}

const planOn = (d1: LocalD1): ReturnType<typeof planWrite> => planWrite(readyChange(CHANGE, null), masterReaderOf(d1.target), APPLIED_AT);

/** The calls that write: an import, or a query-API batch. Reads carry --json first. */
const writes = (d1: LocalD1): string[][] => d1.calls.filter((call) => call[0] === "--file" || call[0].startsWith("--command="));

/** Git with a fixed author and no signing, so a commit never depends on the machine's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A local remote and a clone of it, `production` at the first commit; `commit` adds the repository's declaration on `main`. */
async function repository(): Promise<{ work: string; origin: string; base: string; commitDeclaration(): Promise<string> }> {
  const where = await mkdtemp(join(dir, "repo-"));
  const origin = join(where, "origin.git");
  const work = join(where, "work");
  git(where, "init", "--bare", "--initial-branch=main", origin);
  git(where, "clone", origin, work);
  git(work, "checkout", "-B", "main");
  const commit = async (files: Record<string, string>): Promise<string> => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), text);
    }
    git(work, "add", "--all");
    git(work, "commit", "--allow-empty", "-m", "change");
    git(work, "push", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  };
  const base = await commit({ "dictionary-changes/README.md": "# Change declarations\n" });
  git(work, "push", "origin", `${base}:refs/heads/${PRODUCTION_BRANCH}`);
  return { work, origin, base, commitDeclaration: () => commit({ [`dictionary-changes/${declarationFile.name}`]: declarationFile.text }) };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-declaremeanings-"));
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
  schema = await readFile("src/db/schema.sql", "utf8");
  snapshot = await readMeaningSnapshot();

  const named: { name: string; text: string }[] = [];
  for (const name of (await readdir("dictionary-changes")).filter((entry) => entry.endsWith(".json"))) {
    const text = await readFile(join("dictionary-changes", name), "utf8");
    if ((JSON.parse(text) as { command?: unknown }).command === "load:english-meanings") named.push({ name, text });
  }
  assert.equal(named.length, 1, "exactly one declaration names load:english-meanings");
  declarationFile = named[0] as { name: string; text: string };

  const d1 = await d1With("absent");
  const sha = d1.sha256();
  absent = { d1, before: sha, plan: await planOn(d1) };
});

after(async () => {
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

test("T-D1 planWrite of the load:english-meanings declaration on a master without english_meaning counts 57,259 written and nothing deleted, and lists copied 16,657, picked 16,555, written 24,047 and 0 duplicate keys", () => {
  const { d1, plan } = absent;
  assert.deepEqual(plan.run.counts.toJSON(), WRITTEN_COUNTS);
  assert.deepEqual(plan.run.counts.limitBreaches(plan.run.dictionaryRecords), []);
  const listing = plan.listing ?? assert.fail("the plan lists no summary");
  assert.match(listing[0] ?? "", /^english_meaning in the dictionary: absent; the deploy's upgrade step creates it before this plan$/);
  assert.equal(listing[1], "snapshot english-meanings/english-meanings.jsonl: 57259 rows, 57259 distinct (headword, definition_sha256) keys, 0 duplicate keys, " + `${snapshotCounts(snapshot).headwords} headwords`);
  assert.equal(listing[2], "to write: 57259 = copied 16657 + picked 16555 + written 24047");
  assert.equal(listing[3], "already held, same: 0");
  assert.equal(listing[4], "already held, different (kept, not overwritten): 0");
  assert.match(listing[5] ?? "", /^statements: \d+, largest \d+ bytes \(limit 65536\), each ending ON CONFLICT \(headword, definition_sha256\) DO NOTHING$/);
  assert.equal(listing.length, 6);
  assert.notEqual(plan.sql, "");
  // The plan read the dictionary and nothing else: every call was a read, and the file is as it was.
  assert.deepEqual(writes(d1), []);
  assert.ok(d1.calls.length > 0 && d1.calls.every((call) => call[0] === "--json"), JSON.stringify(d1.calls.map((call) => call[0])));
  assert.equal(d1.sha256(), absent.before);
});

test("T-D2 after the upgrade creates english_meaning as schema.sql defines it, the plan is the same; its SQL stores the snapshot, reads back clean, and a second plan writes nothing", async () => {
  const d1 = await d1With("absent");
  const reader = masterReaderOf(d1.target);
  const upgrade = planUpgrade(reader, schema);
  assert.deepEqual(upgrade.missing, ["english_meaning"]);
  assert.deepEqual(upgrade.changed, []);
  assert.notEqual(upgrade.sql, "");
  execute(d1, upgrade.sql);
  assert.deepEqual(upgradeShortfall(reader, schema, upgrade), []);
  assert.deepEqual(changedUpgrade(reader, schema), []);
  assert.equal(planUpgrade(reader, schema).sql, "");

  const plan = await planOn(d1);
  assert.deepEqual(plan.run.counts.toJSON(), WRITTEN_COUNTS);
  assert.equal(plan.sql, absent.plan.sql, "the plan after the upgrade is the plan before it");
  assert.match(plan.listing?.[0] ?? "", /^english_meaning in the dictionary: as schema\.sql, holding 0 row\(s\); the upgrade step leaves it$/);

  execute(d1, plan.sql);
  const held = stored(d1);
  assert.equal(held.size, 57259);
  assert.deepEqual(plan.readBack(masterReaderOf(d1.target)), []);
  for (const row of snapshot) assert.deepEqual(held.get(`${row.headword}\u0000${row.definition_sha256}`), row, row.headword);

  const again = await planOn(d1);
  assert.deepEqual(again.run.counts.toJSON(), PlanCounts.NONE.toJSON());
  assert.equal(again.sql, "");
  assert.match(again.listing?.[2] ?? "", /^to write: 0 = copied 0 \+ picked 0 \+ written 0$/);
  assert.equal(again.listing?.[3], "already held, same: 57259");
  assert.deepEqual(again.readBack(masterReaderOf(d1.target)), []);
});

test("T-D3 a held row that differs from the snapshot is kept, counted out and listed, and the read-back passes", async () => {
  const d1 = await d1With("as-schema");
  const [first] = snapshot;
  assert.ok(first !== undefined);
  const db = d1.open();
  try {
    db.prepare(`INSERT INTO english_meaning (${MEANING_COLUMNS.join(", ")}) VALUES (${MEANING_COLUMNS.map(() => "?").join(", ")})`).run(...MEANING_COLUMNS.map((column) => (column === "english" ? `${first.english} (hand edit)` : (first[column] ?? null))));
  } finally {
    db.close();
  }
  const plan = await planOn(d1);
  assert.deepEqual(plan.run.counts.toJSON(), { ...WRITTEN_COUNTS, written: { english_meaning: 57258 } });
  assert.equal(plan.listing?.[3], "already held, same: 0");
  assert.equal(plan.listing?.[4], `already held, different (kept, not overwritten): 1: ${first.headword} (${first.definition_sha256})`);

  execute(d1, plan.sql);
  const held = stored(d1);
  assert.equal(held.size, 57259);
  assert.equal(held.get(`${first.headword}\u0000${first.definition_sha256}`)?.english, `${first.english} (hand edit)`, "the held row is kept");
  assert.deepEqual(plan.readBack(masterReaderOf(d1.target)), []);
});

test("T-D4 with an older english_meaning (no copied origin or provenance columns) holding a written row, the plan before the upgrade and after its rebuild count the same, and the listing says the table differs and is rebuilt keeping its rows", async () => {
  const d1 = await d1With({ ddl: OLD_ENGLISH_MEANING });
  const row = snapshot.find(({ origin }) => origin === "written") ?? assert.fail("the snapshot holds no written row");
  const db = d1.open();
  try {
    db.prepare("INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.headword, row.definition_sha256, row.english, row.origin, row.model, row.prompt_version, row.generated_at, row.batch_id);
  } finally {
    db.close();
  }
  const reader = masterReaderOf(d1.target);

  const before = await planOn(d1);
  assert.deepEqual(before.run.counts.toJSON(), { ...WRITTEN_COUNTS, written: { english_meaning: 57258 } });
  assert.match(before.listing?.[0] ?? "", /^english_meaning in the dictionary: differs from schema\.sql; the deploy's upgrade step rebuilds it keeping its 1 row\(s\)$/);
  assert.equal(before.listing?.[3], "already held, same: 1");

  const upgrade = planUpgrade(reader, schema);
  assert.deepEqual(upgrade.changed, ["english_meaning"]);
  assert.deepEqual(upgrade.kept.map(({ name, rows }) => ({ name, rows })), [{ name: "english_meaning", rows: 1 }]);
  execute(d1, upgrade.sql);
  assert.deepEqual(upgradeShortfall(reader, schema, upgrade), []);
  assert.equal(stored(d1).size, 1, "the rebuild kept the row");

  const after = await planOn(d1);
  assert.deepEqual(after.run.counts.toJSON(), before.run.counts.toJSON());
  assert.equal(after.sql, before.sql);
  assert.match(after.listing?.[0] ?? "", /^english_meaning in the dictionary: as schema\.sql, holding 1 row\(s\); the upgrade step leaves it$/);
});

test("T-D5 the plan's SQL over the full snapshot is statements of at most 65,536 bytes, each ending ON CONFLICT (headword, definition_sha256) DO NOTHING, holds no NUL or BEGIN TRANSACTION, and D1Batch.of accepts it on the import route", () => {
  const { sql } = absent.plan;
  const { statements } = planEnglishMeanings(new Map(), snapshot);
  assert.ok(statements.length > 1);
  assert.equal(statements.join(""), sql);
  for (const statement of statements) {
    assert.ok(Buffer.byteLength(statement) <= MAX_STATEMENT_BYTES, `${Buffer.byteLength(statement)} bytes`);
    assert.ok(statement.endsWith(TAIL), statement.slice(-80));
  }
  assert.ok(!sql.includes("\u0000"), "no NUL");
  assert.ok(!/BEGIN\s+TRANSACTION/i.test(sql), "no BEGIN TRANSACTION");
  // The deploy runs the SQL through D1Batch, which holds it to D1's LIKE and GLOB pattern limit
  // over the raw text, string literals included (src/db/d1PatternLimit.ts).
  assert.equal(patternLimitRefusal(sql), undefined);
  const batch = D1Batch.of(sql);
  assert.equal(batch.route, "file");
  assert.ok(batch.bytes > QUERY_API_LIMIT);
});

test("T-D6 the dictionary deploy creates english_meaning, applies the declaration and goes green, with the bookmark taken before the first write", async () => {
  const d1 = await d1With("absent");
  const { work, origin, commitDeclaration } = await repository();
  const head = await commitDeclaration();
  const steps: DeployStep[] = [];
  const bookmarks: number[] = [];
  const outcome = await deployDictionary({
    git: gitIn(work),
    head,
    target: d1.target,
    reader: masterReaderOf(d1.target),
    bookmark: () => {
      bookmarks.push(writes(d1).length);
      return `bookmark-${bookmarks.length}`;
    },
    fetcher: async () => assert.fail("load:english-meanings fetches no file"),
    workDir: join(dir, `run-${counter++}`),
    words: [],
    onStep: (step) => steps.push(step),
  });

  assert.equal(outcome.kind, "green", deploySummary(outcome, "lexema-dictionary"));
  assert.deepEqual(steps, [...DEPLOY_STEPS]);
  assert.ok(steps.indexOf("bookmark") < steps.indexOf("upgrade") && steps.indexOf("upgrade") < steps.indexOf("apply"), steps.join(", "));
  assert.deepEqual(bookmarks, [0], "one bookmark, taken before any write");
  assert.equal(writes(d1).length, 2, "the upgrade, then the declaration");
  assert.equal(stored(d1).size, 57259);
  assert.equal(git(origin, "rev-parse", `refs/heads/${PRODUCTION_BRANCH}`), head);
  if (outcome.kind === "green") {
    assert.deepEqual(outcome.upgraded.added, ["english_meaning"]);
    assert.deepEqual(outcome.changes.map(({ file, command, ran, counts }) => [file, command, ran, counts.toJSON()]), [[`dictionary-changes/${declarationFile.name}`, "load:english-meanings", true, WRITTEN_COUNTS]]);
  }
});

test("T-D7 the pull request plan check on a branch adding the declaration is green and prints the listing", async () => {
  const d1 = await d1With("absent");
  const { work, base, commitDeclaration } = await repository();
  await commitDeclaration();
  const sha = d1.sha256();
  const result = await deployMain(["--plan-only", "--added-since", base], { SEED_STATE: d1.persistTo, RUNNER_TEMP: dir }, d1.wrangler, gitIn(work));

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Dictionary plan check: green/);
  assert.match(result.out, /The plan's counts match `expected`\./);
  assert.match(result.out, /to write: 57259 = copied 16657 \+ picked 16555 \+ written 24047/);
  assert.match(result.out, /0 duplicate keys/);
  assert.match(result.out, /english_meaning in the dictionary: absent/);
  assert.deepEqual(writes(d1), []);
  assert.equal(d1.sha256(), sha);
});
