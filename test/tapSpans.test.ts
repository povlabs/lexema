// /v1/tap's span resolution (lexema-tap-p1): one `lookupBatch` call reads the
// spans around the tapped word and every word of its tagger sentence; the
// longest span Lexema has wins. Over the committed dev fixture, seeded as
// `pnpm run seed:dev` seeds it.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { seedSql } from "../src/import/seedSql.js";
import { lookupBatch } from "../src/lookup/batch.js";
import { fromNodeSqlite, type LookupDatabase } from "../src/lookup/database.js";
import { italianTagger } from "../src/tagger/italian.js";
import { Passage } from "../src/tap/sentence.js";
import { readSpan, windowsAround } from "../src/tap/spans.js";

const RELEASE = "it-tap-spans-test";
let dir: string;
let sqlite: DatabaseSync;
let db: LookupDatabase;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-tap-spans-"));
  const lines = [await readFile("fixtures/dev-seed.jsonl", "utf8"), await readFile("fixtures/andata.jsonl", "utf8")].join("\n").replace(/\n+/g, "\n");
  const archive = join(dir, "fixture.jsonl.gz");
  await writeFile(archive, gzipSync(Buffer.from(lines, "utf8")));
  const { parts } = await seedSql({ input: archive, outputDir: join(dir, "sql"), schema: "src/db/schema.sql", releaseId: RELEASE, license: "CC-BY-SA-4.0" });
  sqlite = new DatabaseSync(":memory:");
  for (const part of parts) sqlite.exec(await readFile(part, "utf8"));
  db = fromNodeSqlite(sqlite);
});

after(async () => {
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

/** The span and tag of a tap on `word` in `sentence`, with how many batch calls it made. */
async function tap(sentence: string, word: string) {
  const passage = Passage.of(sentence);
  const tapped = passage.words.find((each) => each.text === word);
  assert.ok(tapped, word);
  let calls = 0;
  const reading = await readSpan({
    db,
    releaseId: RELEASE,
    passage,
    sentence,
    tapped,
    tagger: italianTagger,
    clock: () => 0,
    batch: (input) => {
      calls++;
      return lookupBatch(input);
    },
  });
  return { ...reading, calls };
}

test("a multi-word headword the tapped word sits in is the span: albero a camme", async () => {
  const sentence = "Il motore ha un albero a camme nuovo.";
  for (const word of ["albero", "camme"]) {
    const { span, calls } = await tap(sentence, word);
    assert.deepEqual(span, { text: "albero a camme", start: sentence.indexOf("albero"), end: sentence.indexOf("camme") + 5, key: "albero a camme", words: 3 });
    assert.equal(calls, 1);
  }
});

test("an essere agreement the source does not spell is the span: sono andata", async () => {
  const sentence = "Ieri sono andata al mare.";
  const { span, calls } = await tap(sentence, "andata");
  assert.deepEqual([span.text, span.start, span.end, span.words], ["sono andata", 5, 16, 2]);
  assert.equal(calls, 1);
});

test("a word in no headword span is its own span", async () => {
  const sentence = "La casa è grande.";
  const { span, calls } = await tap(sentence, "casa");
  assert.deepEqual(span, { text: "casa", start: 3, end: 7, key: "casa", words: 1 });
  assert.equal(calls, 1);
});

test("an article and one word is never the span, though Lexema finds it", async () => {
  const { span } = await tap("Metti il sale nella pasta.", "sale");
  assert.equal(span.text, "sale");
});

test("the one batch reads the spans, the word and every word of its tagger sentence, and the word gets the tagger's tag", async () => {
  const { tag, queries } = await tap("Lui sale le scale.", "sale");
  assert.deepEqual(tag, { kind: "tagged", tag: "VERB" });
  // sale, 'lui sale', 'lui sale le', 'lui sale le scale', 'sale le', 'sale le scale', lui, le, scale
  assert.equal(queries, 9);
  const noun = await tap("Metti il sale nella pasta.", "sale");
  assert.deepEqual(noun.tag, { kind: "tagged", tag: "NOUN" });
});

test("a word that is several tagger tokens has no tag of its own, as in lisvo", async () => {
  const { tag } = await tap("Una storia della nonna.", "della");
  assert.deepEqual(tag, { kind: "split" });
});

test("spans stay inside the tapped word's sentence and run 2 to MAX_PHRASE_WORDS words, longest first", () => {
  const passage = Passage.of("Vado via. Torno domani sera.");
  const tapped = passage.words.find((word) => word.text === "domani");
  assert.ok(tapped);
  assert.deepEqual(windowsAround(passage, tapped).map((window) => window.key), ["torno domani sera", "torno domani", "domani sera"]);
});
