// The committed snapshot of the filled English meanings (#933, ticket
// lexema-933-meanings-loader): `english-meanings/english-meanings.jsonl`, one
// `english_meaning` row per line, its 11 columns in schema order, JSON null
// where the row has none, ordered by headword then definition hash, ending in
// a newline. The reader refuses any file `snapshotText` would not write, and
// a row unlike the table cannot be made.

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ENWIKTIONARY_EXTRACT } from "../src/englishMeaning/enwiktionaryExtract.js";
import { pageUrlOf, RULE_VERSION } from "../src/englishMeaning/enwiktionaryMeaning.js";
import { PROMPT_VERSION } from "../src/englishMeaning/meaningRequest.js";
import { compareMeaningRows, meaningRow, parseSnapshot, readMeaningSnapshot, snapshotCounts, snapshotText } from "../src/englishMeaning/meaningSnapshot.js";
import { MEANING_COLUMNS, type MeaningRow } from "../src/englishMeaning/meaningStore.js";

const MODELS = new Set(["opencode-go/glm-5.3", "grok-bot/fallback"]);
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

let rows: MeaningRow[];

before(async () => {
  rows = await readMeaningSnapshot();
});

const copied = (headword: string, sha = SHA_A): Record<string, unknown> => ({
  headword,
  definition_sha256: sha,
  english: "a copied gloss",
  origin: "copied",
  model: null,
  prompt_version: null,
  generated_at: "2026-12-08T10:00:00.000Z",
  batch_id: null,
  rule_version: RULE_VERSION,
  extract_sha256: ENWIKTIONARY_EXTRACT.sha256,
  source_url: pageUrlOf(headword),
});

const generated = (headword: string, origin: "picked" | "written", sha = SHA_B): Record<string, unknown> => ({
  headword,
  definition_sha256: sha,
  english: "a written meaning",
  origin,
  model: "grok-bot/fallback",
  prompt_version: PROMPT_VERSION,
  generated_at: "2026-12-08T11:00:00.000Z",
  batch_id: "ses_test",
  rule_version: null,
  extract_sha256: null,
  source_url: null,
});

test("T-S1 the committed snapshot parses and is byte for byte what snapshotText writes for its rows", async () => {
  assert.deepEqual(snapshotCounts(rows), { rows: 57259, copied: 16657, picked: 16555, written: 24047, headwords: 40685, keys: 57259 });
  const text = snapshotText(rows);
  assert.ok(text.endsWith("}\n"));
  assert.deepEqual(parseSnapshot(text), rows);
  for (const row of rows.slice(0, 50)) assert.deepEqual(Object.keys(row), [...MEANING_COLUMNS]);
});

test("T-S2 every copied row is credited to its own headword's en.wiktionary page with rule enwiktionary-meaning/v2 and the pinned extract, and has no model, prompt or batch", () => {
  const all = rows.filter((row) => row.origin === "copied");
  assert.equal(all.length, 16657);
  for (const row of all) {
    assert.equal(row.source_url, pageUrlOf(row.headword), row.headword);
    assert.equal(row.rule_version, RULE_VERSION);
    assert.equal(row.extract_sha256, ENWIKTIONARY_EXTRACT.sha256);
    assert.equal(row.model, null);
    assert.equal(row.prompt_version, null);
    assert.equal(row.batch_id, null);
  }
});

test("T-S3 every picked or written row keeps its model, prompt version english-meaning/v3, generation time and batch, and no copied-only column", () => {
  const all = rows.filter((row) => row.origin !== "copied");
  assert.equal(all.length, 16555 + 24047);
  for (const row of all) {
    assert.ok(MODELS.has(row.model as string), `${row.headword}: model ${row.model}`);
    assert.equal(row.prompt_version, PROMPT_VERSION);
    assert.match(row.generated_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
    assert.ok(typeof row.batch_id === "string" && row.batch_id !== "", `${row.headword}: batch`);
    assert.equal(row.rule_version, null);
    assert.equal(row.extract_sha256, null);
    assert.equal(row.source_url, null);
  }
});

test("T-S4 the reader refuses a file snapshotText would not write", () => {
  const sample = [meaningRow(copied("casa")), meaningRow(generated("casa", "written")), meaningRow(generated("città", "picked"))];
  const good = snapshotText(sample);
  assert.deepEqual(parseSnapshot(good), sample);
  const lines = good.slice(0, -1).split("\n");
  const first = JSON.parse(lines[0] as string) as Record<string, unknown>;
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(first).reverse()));
  const { source_url: _dropped, ...missing } = first;
  const cases: Record<string, string> = {
    "no final newline": good.slice(0, -1),
    "a trailing blank line": `${good}\n`,
    CRLF: good.replaceAll("\n", "\r\n"),
    "keys reordered": [reordered, ...lines.slice(1)].join("\n") + "\n",
    "a missing key": [JSON.stringify(missing), ...lines.slice(1)].join("\n") + "\n",
    "an extra key": [JSON.stringify({ ...first, extra: null }), ...lines.slice(1)].join("\n") + "\n",
    "spaced JSON": [JSON.stringify(first, null, 1).replaceAll("\n", ""), ...lines.slice(1)].join("\n") + "\n",
    "\\u-escaped non-ASCII": good.replace("città", "citt\\u00e0"),
    "two rows swapped": [lines[1], lines[0], lines[2]].join("\n") + "\n",
    "one line repeated": [lines[0], lines[0], lines[1], lines[2]].join("\n") + "\n",
  };
  for (const [name, text] of Object.entries(cases)) {
    assert.notEqual(text, good, name);
    assert.throws(() => parseSnapshot(text), /line \d+|not in snapshot order/, name);
  }
});

test("T-S5 a row unlike the table cannot be made", () => {
  assert.doesNotThrow(() => meaningRow(copied("casa")));
  assert.doesNotThrow(() => meaningRow(generated("casa", "picked")));
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["a bad origin", { ...generated("casa", "written"), origin: "guessed" }, /origin/],
    ["an upper-case sha", { ...copied("casa"), definition_sha256: "A".repeat(64) }, /definition_sha256/],
    ["a 63-character sha", { ...copied("casa"), definition_sha256: "a".repeat(63) }, /definition_sha256/],
    ["English with an outer space", { ...copied("casa"), english: " house" }, /english/],
    ["generated_at without Z", { ...copied("casa"), generated_at: "2026-12-08T10:00:00.000" }, /generated_at/],
    ["a copied row with model", { ...copied("casa"), model: "grok-bot/fallback" }, /model/],
    ["a copied row credited to another word", { ...copied("casa"), source_url: pageUrlOf("cane") }, /source_url/],
    ["a picked row with null batch_id", { ...generated("casa", "picked"), batch_id: null }, /batch_id/],
    ["a written row with source_url", { ...generated("casa", "written"), source_url: pageUrlOf("casa") }, /source_url/],
  ];
  for (const [name, spec, field] of cases) assert.throws(() => meaningRow(spec), field, name);
});

test("T-S6 rows are ordered by headword bytes then definition hash, as SQLite's ORDER BY orders them", () => {
  const words = ["zucca", "città", "citta", "Città", "ćevapčići", "Ábaco", "abaco", "è", "e", "città"];
  const specs = words.flatMap((word, at) => [copied(word, (at % 2 === 0 ? "c" : "1").repeat(64)), generated(word, "written", (at % 2 === 0 ? "0" : "f").repeat(64))]);
  const unique = new Map(specs.map((spec) => [`${spec.headword}\u0000${spec.definition_sha256}`, spec]));
  const made = [...unique.values()].map((spec) => meaningRow(spec));
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (headword TEXT NOT NULL, definition_sha256 TEXT NOT NULL)");
  for (const row of made) db.prepare("INSERT INTO t VALUES (?, ?)").run(row.headword, row.definition_sha256);
  const sqliteOrder = (db.prepare("SELECT headword, definition_sha256 FROM t ORDER BY headword, definition_sha256").all() as { headword: string; definition_sha256: string }[]).map(
    ({ headword, definition_sha256 }) => `${headword} ${definition_sha256}`,
  );
  db.close();
  assert.deepEqual([...made].sort(compareMeaningRows).map((row) => `${row.headword} ${row.definition_sha256}`), sqliteOrder);
  const written = parseSnapshot(snapshotText([...made].reverse()));
  assert.deepEqual(written.map((row) => `${row.headword} ${row.definition_sha256}`), sqliteOrder);
  // A repeated key is an error, never dropped.
  assert.throws(() => snapshotText([made[0] as MeaningRow, made[0] as MeaningRow]), /twice/);
});
