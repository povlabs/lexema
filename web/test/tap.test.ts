// `POST /v1/tap` through the API handler (lexema-tap-p1): one call, one sense in
// its sentence, deterministic bytes, a `server-timing` header and a log line
// with no reader text. Over the committed dev fixture.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { createKey } from "../../src/api/keys.js";
import { seedSql } from "../../src/import/seedSql.js";
import type { AppTables } from "../../src/db/app/database.js";
import type { LookupDatabase } from "../../src/lookup/database.js";
import { freshAppDatabase, readOnlyDictionary } from "../../test/databases.js";
import { handleApi } from "@/worker/api/handler.ts";
import { TestMetering } from "./metering.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const RELEASE = "it-tap-test";
const NOW = Date.parse("2026-09-27T12:00:20Z");

let dir: string;
let dictionarySqlite: DatabaseSync;
let dictionary: LookupDatabase;
let sqlite: DatabaseSync;
let db: AppTables;
const metering = new TestMetering();

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-tap-"));
  const archive = join(dir, "dev-seed.jsonl.gz");
  await writeFile(archive, gzipSync(await readFile(join(REPO, "fixtures/dev-seed.jsonl"))));
  const { parts } = await seedSql({
    input: archive,
    outputDir: join(dir, "sql"),
    schema: join(REPO, "src/db/schema.sql"),
    releaseId: RELEASE,
    archiveR2Key: `releases/${RELEASE}.jsonl.gz`,
    license: "CC-BY-SA-4.0",
    onRejection: (rejection) => {
      throw new Error(`fixture line rejected: ${JSON.stringify(rejection)}`);
    },
  });
  dictionarySqlite = new DatabaseSync(":memory:");
  for (const part of parts) dictionarySqlite.exec(await readFile(part, "utf8"));
  dictionary = readOnlyDictionary(dictionarySqlite);
  ({ sqlite, appDb: db } = freshAppDatabase());
});

after(async () => {
  sqlite.close();
  dictionarySqlite.close();
  await rm(dir, { recursive: true, force: true });
});

const newKey = async (perMinuteLimit = 60) => createKey(db, { label: "tap", perMinuteLimit }, NOW);

const post = (key: string, body: unknown, method = "POST"): Promise<Response> =>
  handleApi(
    new Request("https://api.lexema.fyi/v1/tap", {
      method,
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    { db: dictionary, appDb: db, releaseId: RELEASE, now: NOW, metering },
  );

const callsOf = (keyId: number): number =>
  (sqlite.prepare("SELECT COALESCE(SUM(calls), 0) AS calls FROM api_key_usage WHERE key_id = ?").get(keyId) as { calls: number }).calls;

const tap = (sentence: string, word: string, extra: Record<string, unknown> = {}) => ({ sentence, offset: sentence.indexOf(word), source: "it", gloss: "it", ...extra });

type Json = any;

test("sale: tagged VERB in 'Lui sale le scale' it picks salire's form; tagged NOUN it picks the salt", async () => {
  const { key } = await newKey();
  const verb: Json = await (await post(key, tap("Lui sale le scale.", "sale"))).json();
  assert.equal(verb.ranker, "r0-1");
  assert.equal(verb.release_id, RELEASE);
  assert.deepEqual(verb.span, { text: "sale", start: 4, end: 8, headword: null });
  assert.deepEqual([verb.pick.lemma, verb.pick.pos, verb.pick.form_of?.via], ["salire", "verb", "form_of"]);
  assert.deepEqual(verb.pick.form_of.grammar, [{ mood: "indicativo", tense: "presente", person: "lui, lei" }]);
  const noun: Json = await (await post(key, tap("Metti il sale nella pasta.", "sale"))).json();
  assert.deepEqual([noun.pick.lemma, noun.pick.pos, noun.pick.form_of], ["sale", "noun", null]);
  assert.ok(noun.alternates.every((alternate: Json) => alternate.pos === "noun"));
});

test("a pick names its sense, the definition's SHA-256, and the Italian gloss as the source wrote it", async () => {
  const { key } = await newKey();
  const body: Json = await (await post(key, tap("Metti il sale nella pasta.", "sale"))).json();
  const { pick } = body;
  assert.equal(pick.sense_id, `${pick.entry_id}#0`);
  assert.equal(pick.definition_sha256, createHash("sha256").update(pick.definition, "utf8").digest("hex"));
  assert.deepEqual(pick.gloss, { lang: "it", text: pick.definition, origin: "source" });
  assert.ok(pick.confidence >= 0 && pick.confidence <= 1);
  assert.ok(["single", "high", "mid", "low"].includes(pick.band));
  assert.ok(body.alternates.length <= 3);
  for (const alternate of body.alternates) assert.deepEqual(Object.keys(alternate).sort(), Object.keys(pick).filter((name) => name !== "confidence" && name !== "band").sort());
});

test("a multi-word headword is the span and names its headword: vado via is andare via", async () => {
  const { key } = await newKey();
  const sentence = "Adesso vado via.";
  const body: Json = await (await post(key, tap(sentence, "via"))).json();
  assert.deepEqual(body.span, { text: "vado via", start: 7, end: 15, headword: "andare via" });
  assert.equal(body.pick.lemma, "andare via");
});

test("two identical taps answer the same bytes, and each counts 1 call on the tap row", async () => {
  const { key, keyId } = await newKey();
  const first = await post(key, tap("Lui sale le scale.", "sale"));
  const second = await post(key, tap("Lui sale le scale.", "sale"));
  assert.equal(first.status, 200);
  assert.equal(second.status, first.status);
  assert.equal(await second.text(), await first.text());
  assert.equal(callsOf(keyId), 2);
});

test("every request the tap cannot read is a 400 and costs nothing", async () => {
  const { key, keyId } = await newKey();
  const bodies: unknown[] = [
    "not json",
    { q: ["sale"] },
    tap("Lui sale le scale.", "sale", { offset: 5 }),
    tap("Lui sale le scale.", "sale", { word: "sala" }),
    tap("Lui sale le scale.", "sale", { gloss: "en" }),
    tap("Lui sale le scale.", "sale", { source: "en", gloss: "en" }),
  ];
  const codes: string[] = [];
  for (const body of bodies) {
    const response = await post(key, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    codes.push(((await response.json()) as Json).error.code);
  }
  assert.deepEqual(codes, ["invalid_body", "invalid_body", "invalid_body", "invalid_body", "unsupported_mode", "unsupported_mode"]);
  assert.equal(callsOf(keyId), 0);
});

test("a word Lexema does not have is a 404 with no pick", async () => {
  const { key } = await newKey();
  const response = await post(key, tap("Il qqqqqq dorme.", "qqqqqq"));
  assert.equal(response.status, 404);
  const body: Json = await response.json();
  assert.equal(body.pick, null);
  assert.deepEqual(body.alternates, []);
});

test("the tap answers POST only", async () => {
  const { key } = await newKey();
  const response = await post(key, undefined, "GET");
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("all: true adds every candidate of the span, as /v1/lookup returns them", async () => {
  const { key } = await newKey();
  const body: Json = await (await post(key, tap("Lui sale le scale.", "sale", { all: true }))).json();
  const lookup: Json = await (
    await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
      db: dictionary,
      appDb: db,
      releaseId: RELEASE,
      now: NOW,
      metering,
    })
  ).json();
  assert.deepEqual(body.lookup, lookup.results.map(({ translations: _translations, ...rest }: Json) => ({ ...rest, translations: [] })));
  const without: Json = await (await post(key, tap("Lui sale le scale.", "sale"))).json();
  assert.equal(without.lookup, undefined);
});

test("every answer carries server-timing for span, candidates, tagger and rank, and logs no reader text", async (t) => {
  const { key } = await newKey();
  const lines: unknown[][] = [];
  t.mock.method(console, "info", (...args: unknown[]) => lines.push(args));
  const sentence = "Lui sale le scale.";
  const response = await post(key, tap(sentence, "sale", { word: "sale" }));
  const timing = response.headers.get("server-timing") ?? "";
  assert.deepEqual(timing.split(", ").map((part) => part.split(";")[0]), ["span", "candidates", "tagger", "rank"]);
  assert.ok(timing.split(", ").every((part) => /^[a-z]+;dur=\d+(\.\d)?$/.test(part)), timing);
  const tapLines = lines.filter(([message]) => message === "tap");
  assert.equal(tapLines.length, 1);
  const logged = JSON.stringify(tapLines[0]);
  for (const reader of ["Lui sale", "scale", '"sale"', '"offset"', "sentence"]) assert.ok(!logged.includes(reader), `the log line holds ${reader}: ${logged}`);
  const fields = tapLines[0][1] as Json;
  assert.deepEqual(Object.keys(fields).sort(), ["band", "candidates", "filter", "modelLoaded", "queries", "ranker", "release", "spanWords", "tag", "timings"]);
  // Other endpoints keep their headers: no server-timing on lookup.
  const lookup = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: db,
    releaseId: RELEASE,
    now: NOW,
    metering,
  });
  assert.equal(lookup.headers.get("server-timing"), null);
});
