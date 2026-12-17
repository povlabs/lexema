// `pnpm run load:english-meanings` (#933, ticket lexema-933-meanings-loader):
// the committed snapshot of the filled English meanings
// (english-meanings/english-meanings.jsonl) written into a local D1 only. A
// remote D1 is refused before anything is read or written; the write is one
// SQL file of INSERTs each within `MAX_STATEMENT_BYTES`, run by one
// `wrangler d1 execute --file` as one transaction; a key already held keeps
// its row; the rows read back as the snapshot, column by column.
//
// Read over the development fixture, seeded the way `pnpm run seed:dev` seeds
// D1, against stub local D1s (test/localD1.ts) and, for the claim only the
// real writer can prove, the real local Wrangler in an isolated persist
// directory.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { main, type Environment } from "../src/englishMeaning/loadEnglishMeaningsCli.js";
import { OFFLINE_WRANGLER_ENV } from "../src/englishMeaning/meaningIngestCli.js";
import { meaningRow, readMeaningSnapshot, snapshotCounts } from "../src/englishMeaning/meaningSnapshot.js";
import { MEANING_COLUMNS, rowInsertStatements, type MeaningRow } from "../src/englishMeaning/meaningStore.js";
import { seedSql } from "../src/import/seedSql.js";
import { LocalSeedTarget, webWrangler, type Wrangler } from "../src/import/seedTarget.js";
import { dictionaryFile } from "../src/lookup/localDictionary.js";
import { MAX_STATEMENT_BYTES } from "../src/update/apply.js";
import { DECLARED_COMMANDS, parseDeclaration } from "../src/update/declaration.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-loadmeanings-test";
const NOW = new Date("2026-12-09T12:00:00.000Z");
const TAIL = "\nON CONFLICT (headword, definition_sha256) DO NOTHING;\n";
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
let snapshot: MeaningRow[];
/** The shared full load: a stub local D1, its state, its `--out`, and the first run's answer. */
let full: { d1: LocalD1; state: string; out: string; first: { out: string; status: 0 | 1 }; firstSha: string };

const savedOffline = new Map<string, string | undefined>();

/** A stub local D1 of the seeded fixture under a fresh state directory `name`. */
async function stubState(name: string): Promise<{ d1: LocalD1; state: string }> {
  const state = join(dir, name);
  const objectDir = join(state, "v3", "d1", "miniflare-D1DatabaseObject");
  await mkdir(objectDir, { recursive: true });
  return { d1: localD1(objectDir, sqlite), state };
}

const environmentOf = (state: string, wrangler: Wrangler, rows?: readonly MeaningRow[]): Environment => ({
  env: { SEED_STATE: state },
  wrangler,
  now: () => NOW,
  log: () => {},
  ...(rows === undefined ? {} : { rows }),
});

const fileCalls = (d1: LocalD1): string[][] => d1.calls.filter((call) => call[0] === "--file");

const keyOf = (row: { headword: string; definition_sha256: string }): string => `${row.headword}\u0000${row.definition_sha256}`;

/** Every `english_meaning` row of `db` by key, closing it. */
function storedRows(db: DatabaseSync): Map<string, MeaningRow> {
  try {
    const rows = db.prepare(`SELECT ${MEANING_COLUMNS.join(", ")} FROM english_meaning`).all() as unknown as MeaningRow[];
    return new Map(rows.map((row) => [keyOf(row), { ...row }]));
  } finally {
    db.close();
  }
}

async function sqlFiles(out: string): Promise<string[]> {
  return existsSync(out) ? (await readdir(out)).filter((entry) => entry.endsWith(".sql")) : [];
}

before(async () => {
  for (const [name, value] of Object.entries(OFFLINE_WRANGLER_ENV)) {
    savedOffline.set(name, process.env[name]);
    process.env[name] = value;
  }
  dir = await mkdtemp(join(tmpdir(), "lexema-loadmeanings-"));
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
  snapshot = await readMeaningSnapshot();

  // One shared load of the whole committed snapshot (the CLI reads it itself).
  const { d1, state } = await stubState("full-state");
  const db = d1.open();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM english_meaning").get() as { n: number }).n, 0, "the seeded fixture holds no meaning");
  db.close();
  const out = join(dir, "full-out");
  const first = await main(["--out", out], environmentOf(state, d1.wrangler));
  full = { d1, state, out, first, firstSha: d1.sha256() };
});

after(async () => {
  for (const [name, value] of savedOffline) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

test("T-L1 load:english-meanings into a local D1 with an empty english_meaning stores the committed snapshot: 57,259 rows, copied 16,657, picked 16,555, written 24,047, 40,685 headwords, no key twice", () => {
  assert.equal(full.first.status, 0, full.first.out);
  assert.match(full.first.out, /^written: 57259$/m);
  assert.match(full.first.out, /^already held, same: 0$/m);
  assert.match(full.first.out, /^already held, different \(kept\): 0$/m);
  const db = full.d1.open();
  try {
    const counts = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT headword) AS headwords, SUM(origin = 'copied') AS copied, SUM(origin = 'picked') AS picked, SUM(origin = 'written') AS written FROM english_meaning").get();
    assert.deepEqual({ ...counts }, { n: 57259, headwords: 40685, copied: 16657, picked: 16555, written: 24047 });
    const duplicates = db.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM english_meaning GROUP BY headword, definition_sha256 HAVING COUNT(*) > 1)").get() as { n: number };
    assert.equal(duplicates.n, 0);
    // AC5 and AC6 on the stored table.
    const badCopied = db
      .prepare("SELECT COUNT(*) AS n FROM english_meaning WHERE origin = 'copied' AND (model IS NOT NULL OR prompt_version IS NOT NULL OR batch_id IS NOT NULL OR rule_version IS NULL OR extract_sha256 IS NULL OR source_url IS NULL)")
      .get() as { n: number };
    assert.equal(badCopied.n, 0);
    const badGenerated = db
      .prepare("SELECT COUNT(*) AS n FROM english_meaning WHERE origin <> 'copied' AND (model IS NULL OR prompt_version IS NULL OR generated_at IS NULL OR batch_id IS NULL OR rule_version IS NOT NULL OR extract_sha256 IS NOT NULL OR source_url IS NOT NULL)")
      .get() as { n: number };
    assert.equal(badGenerated.n, 0);
  } finally {
    db.close();
  }
  const stored = storedRows(full.d1.open());
  for (const row of snapshot.filter((row) => row.origin === "copied").slice(0, 2000)) assert.equal(stored.get(keyOf(row))?.source_url, row.source_url);
});

test("T-L2 a second load writes nothing, makes no --file call, leaves the database file's SHA-256 unchanged, and every row reads back as the snapshot, column by column", async () => {
  const filesBefore = fileCalls(full.d1).length;
  const again = await main(["--out", full.out], environmentOf(full.state, full.d1.wrangler));
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /^written: 0$/m);
  assert.match(again.out, /^already held, same: 57259$/m);
  assert.equal(fileCalls(full.d1).length, filesBefore, "no --file call");
  assert.equal(full.d1.sha256(), full.firstSha, "the second load changed nothing");
  assert.equal((await sqlFiles(full.out)).length, 1, "no second SQL file");
  const stored = storedRows(full.d1.open());
  assert.equal(stored.size, snapshot.length);
  for (const row of snapshot) assert.deepEqual(stored.get(keyOf(row)), { ...row }, row.headword);
});

test("T-L3 every statement the load emits is at most 65,536 bytes, ends ON CONFLICT (headword, definition_sha256) DO NOTHING, and they are the one SQL file the one wrangler call runs", async () => {
  assert.equal(MAX_STATEMENT_BYTES, 65_536);
  const files = await sqlFiles(full.out);
  assert.equal(files.length, 1, JSON.stringify(files));
  const sql = await readFile(join(full.out, files[0] as string), "utf8");
  const statements = rowInsertStatements(snapshot);
  assert.equal(sql, statements.join(""));
  assert.ok(statements.length > 1);
  for (const [at, statement] of statements.entries()) {
    assert.ok(Buffer.byteLength(statement) <= MAX_STATEMENT_BYTES, `statement ${at + 1} is ${Buffer.byteLength(statement)} bytes`);
    assert.ok(statement.startsWith("INSERT INTO english_meaning ("), `statement ${at + 1}`);
    assert.ok(statement.endsWith(TAIL), `statement ${at + 1} ends with its own tail`);
  }
  // The first load's one --file call ran this file; the second load made none.
  const calls = fileCalls(full.d1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[1], join(full.out, files[0] as string));
});

test("T-L4 --plan-only prints the counts as JSON and leaves the database unchanged", async () => {
  const { d1, state } = await stubState("plan-state");
  const before = d1.sha256();
  const out = join(dir, "plan-out");
  const answer = await main(["--plan-only", "--out", out], environmentOf(state, d1.wrangler, snapshot));
  assert.equal(answer.status, 0, answer.out);
  const plan = JSON.parse(answer.out) as Record<string, unknown>;
  assert.equal(plan.command, "load:english-meanings");
  assert.equal(plan.planOnly, true);
  assert.deepEqual(plan.snapshot, snapshotCounts(snapshot));
  assert.equal(plan.toWrite, 57259);
  assert.equal(plan.heldSame, 0);
  assert.equal(plan.heldDifferent, 0);
  assert.equal(plan.statements, rowInsertStatements(snapshot).length);
  assert.ok((plan.maxStatementBytes as number) <= MAX_STATEMENT_BYTES);
  assert.equal(typeof plan.sql, "string");
  assert.equal(await readFile(plan.sql as string, "utf8"), rowInsertStatements(snapshot).join(""));
  assert.equal(fileCalls(d1).length, 0, "no --file call");
  assert.equal(d1.sha256(), before, "the database is unchanged");
});

test("T-L5 with SEED_REMOTE set, load:english-meanings refuses before reading or writing anything, plan-only or not", async () => {
  for (const args of [[], ["--plan-only"]]) {
    const calls: string[][] = [];
    const wrangler: Wrangler = (wranglerArgs) => {
      calls.push([...wranglerArgs]);
      return "";
    };
    const out = join(dir, `remote-out-${args.length}`);
    const environment: Environment = { env: { SEED_REMOTE: "lexema-dictionary" }, wrangler, now: () => NOW, log: () => {} };
    await assert.rejects(main([...args, "--out", out], environment), /load:english-meanings writes only a local D1; unset SEED_REMOTE/);
    assert.equal(calls.length, 0, "no wrangler call");
    assert.equal(existsSync(out), false, "no --out directory");
  }
});

test("T-L6 load:english-meanings is a declared command with no inputs, exactly one change declaration names it with written.english_meaning 57259, and the CLI still refuses SEED_REMOTE", async () => {
  assert.ok((DECLARED_COMMANDS as readonly string[]).includes("load:english-meanings"));
  const expected = { records: { added: 0, changed: 0, removed: 0 }, written: { english_meaning: 57259 }, deleted: {} };
  const parsed = parseDeclaration("dictionary-changes/x.json", JSON.stringify({ command: "load:english-meanings", inputs: {}, expected }));
  assert.equal(parsed.command, "load:english-meanings");
  assert.deepEqual(parsed.inputs, {});
  assert.throws(
    () => parseDeclaration("dictionary-changes/x.json", JSON.stringify({ command: "load:english-meanings", inputs: { archive: "it-0c432803" }, expected })),
    /inputs of load:english-meanings/,
  );
  const naming: { name: string; command: string; expected: unknown }[] = [];
  for (const name of (await readdir("dictionary-changes")).filter((entry) => entry.endsWith(".json"))) {
    const text = await readFile(join("dictionary-changes", name), "utf8");
    const { command } = JSON.parse(text) as { command?: unknown };
    if (command === "load:english-meanings") naming.push({ name, command, expected: parseDeclaration(`dictionary-changes/${name}`, text).expected.toJSON() });
  }
  assert.equal(naming.length, 1, JSON.stringify(naming.map(({ name }) => name)));
  assert.deepEqual(naming[0]?.expected, expected);
  const scripts = (JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts["load:english-meanings"], "tsx src/englishMeaning/loadEnglishMeaningsCli.ts");
  const calls: string[][] = [];
  const wrangler: Wrangler = (wranglerArgs) => {
    calls.push([...wranglerArgs]);
    return "";
  };
  const environment: Environment = { env: { SEED_REMOTE: "lexema-dictionary" }, wrangler, now: () => NOW, log: () => {} };
  await assert.rejects(main([], environment), /load:english-meanings writes only a local D1; unset SEED_REMOTE/);
  assert.equal(calls.length, 0, "no wrangler call");
});

test("T-L7 a held row that differs from the snapshot is kept and named, and the other rows are written", async () => {
  const { d1, state } = await stubState("held-state");
  const slice = [...snapshot.slice(0, 20), ...snapshot.filter((row) => row.origin === "copied").slice(0, 5)];
  const unique = [...new Map(slice.map((row) => [keyOf(row), row])).values()];
  const held = unique.find((row) => row.origin !== "copied") as MeaningRow;
  const db = d1.open();
  db.prepare(
    "INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id) VALUES (?, ?, 'another meaning', 'written', 'other-run', 'english-meaning/v3', '2026-12-01T10:00:00.000Z', 'ses_other')",
  ).run(held.headword, held.definition_sha256);
  db.close();
  const out = join(dir, "held-out");
  const answer = await main(["--out", out], environmentOf(state, d1.wrangler, unique));
  assert.equal(answer.status, 0, answer.out);
  assert.match(answer.out, new RegExp(`^written: ${unique.length - 1}$`, "m"));
  assert.match(answer.out, /^already held, different \(kept\): 1$/m);
  assert.ok(answer.out.includes(held.headword) && answer.out.includes(held.definition_sha256), answer.out);
  const stored = storedRows(d1.open());
  assert.equal(stored.get(keyOf(held))?.english, "another meaning", "the held row is kept");
  assert.equal(stored.get(keyOf(held))?.batch_id, "ses_other");
  for (const row of unique) if (row !== held) assert.deepEqual(stored.get(keyOf(row)), { ...row });
});

test("T-L8 a value the local D1 file writer would rewrite (a NUL, or BEGIN TRANSACTION) is refused before any SQL file is written", async () => {
  const base = snapshot.find((row) => row.origin === "written") as MeaningRow;
  for (const [name, english] of [
    ["nul", "a\u0000b"],
    ["begin", "then begin transaction; again"],
  ] as const) {
    const { d1, state } = await stubState(`refused-${name}`);
    const before = d1.sha256();
    const bad = meaningRow({ ...base, english });
    const out = join(dir, `refused-${name}-out`);
    for (const args of [[], ["--plan-only"]]) {
      const answer = await main([...args, "--out", out], environmentOf(state, d1.wrangler, [bad]));
      assert.equal(answer.status, 1, answer.out);
      assert.ok(answer.out.includes(bad.headword), answer.out);
      assert.deepEqual(await sqlFiles(out), [], "no SQL file");
      assert.equal(fileCalls(d1).length, 0, "no --file call");
      assert.equal(d1.sha256(), before, "nothing was written");
    }
  }
});

test("T-L9 an english_meaning unlike schema.sql's sends the load to update:upgrade first and writes nothing", async () => {
  const { d1, state } = await stubState("old-state");
  const db = d1.open();
  db.exec(`DROP TABLE english_meaning; ${OLD_ENGLISH_MEANING}`);
  db.close();
  const before = d1.sha256();
  const out = join(dir, "old-out");
  const refused = await main(["--out", out], environmentOf(state, d1.wrangler, snapshot.slice(0, 10)));
  assert.deepEqual(refused, { out: "lexema needs pnpm run update:upgrade first, for english_meaning. Nothing was written.", status: 1 });
  assert.equal(d1.sha256(), before, "nothing was written");
  assert.deepEqual(await sqlFiles(out), []);
  assert.equal(fileCalls(d1).length, 0);
});

test("T-L10 the real local Wrangler loads a multi-statement slice of the snapshot and reads it back identical, twice", async () => {
  const state = join(dir, "real-state");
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

  const slice = [...snapshot.slice(0, 200), ...snapshot.filter((row) => row.origin === "copied").slice(0, 100), ...snapshot.filter((row) => row.origin === "picked").slice(0, 100)];
  const unique = [...new Map(slice.map((row) => [keyOf(row), row])).values()];
  assert.deepEqual(new Set(unique.map((row) => row.origin)), new Set(["copied", "picked", "written"]));
  const sql = rowInsertStatements(unique).join("");
  assert.ok(Buffer.byteLength(sql) > MAX_STATEMENT_BYTES, `the slice is over one statement (${Buffer.byteLength(sql)} bytes)`);
  assert.ok(rowInsertStatements(unique).length >= 2);

  const out = join(dir, "real-out");
  const first = await main(["--out", out], environmentOf(state, webWrangler, unique));
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, new RegExp(`^written: ${unique.length}$`, "m"));
  assert.equal(await dictionaryFile(state), file);
  let stored = storedRows(new DatabaseSync(file, { readOnly: true }));
  assert.equal(stored.size, unique.length);
  for (const row of unique) assert.deepEqual(stored.get(keyOf(row)), { ...row }, row.headword);

  const second = await main(["--out", out], environmentOf(state, webWrangler, unique));
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /^written: 0$/m);
  assert.match(second.out, new RegExp(`^already held, same: ${unique.length}$`, "m"));
  assert.equal((await sqlFiles(out)).length, 1);
  stored = storedRows(new DatabaseSync(file, { readOnly: true }));
  assert.equal(stored.size, unique.length);
  for (const row of unique) assert.deepEqual(stored.get(keyOf(row)), { ...row }, row.headword);
});

test("T-S9 rowInsertStatements equals insertStatements byte for byte on the same copied rows, and refuses a copied row credited to another page", async () => {
  const { insertStatements } = await import("../src/englishMeaning/meaningStore.js");
  const rows = snapshot.filter((row) => row.origin === "copied").slice(0, 600);
  const copiedMeanings = rows.map((row) => ({
    key: { headword: row.headword, definitionSha256: row.definition_sha256 },
    english: row.english,
    ruleVersion: row.rule_version as string,
    extractSha256: row.extract_sha256 as string,
    sourceUrl: row.source_url as string,
    generatedAt: row.generated_at,
  }));
  const expected = insertStatements(copiedMeanings);
  assert.ok(expected.length >= 2, "the comparison spans several statements");
  assert.deepEqual(rowInsertStatements(rows), expected);
  const other = rows[1] as MeaningRow;
  const stolen = { ...(rows[0] as MeaningRow), source_url: other.source_url } as MeaningRow;
  assert.throws(() => rowInsertStatements([...rows.slice(2), stolen]), /credited to another page/);
});
