// `meanings:copy write` and `meanings:batch collect` refuse a dictionary whose
// `english_meaning` is not schema.sql's (#937, review F2): the eight-column
// table #936 made passes the absent-table check yet refuses the insert, which
// names the columns #933 added. Both send it to `pnpm run update:upgrade`
// first, which rebuilds the table with its rows; then both write again. Read
// over the development fixture, seeded the way `pnpm run seed:dev` seeds D1,
// against a local D1 whose one file sits where `dictionaryFile` reads it.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { ENWIKTIONARY_EXTRACT, type ExtractPin } from "../src/englishMeaning/enwiktionaryExtract.js";
import { main as copyMain, type Environment as CopyEnvironment } from "../src/englishMeaning/meaningCopyCli.js";
import { main as batchMain, type Environment as BatchEnvironment } from "../src/englishMeaning/meaningBatchCli.js";
import { MEANING_MODEL, PROMPT_VERSION } from "../src/englishMeaning/meaningRequest.js";
import { seedSql } from "../src/import/seedSql.js";
import { main as updateMain } from "../src/update/updateCli.js";
import { localD1, type LocalD1 } from "./localD1.js";

const RELEASE = "it-upgrade-test";
const NOW = "2026-12-03T10:00:00.000Z";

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
  dir = await mkdtemp(join(tmpdir(), "lexema-meaning-upgrade-"));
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

test("meanings:copy write and meanings:batch collect refuse an old-layout english_meaning, then pass once update:upgrade rebuilt it (#937)", async () => {
  // The dictionary holds #936's table, with one picked row the rebuild must keep.
  const db = d1.open();
  db.exec(`DROP TABLE english_meaning; ${OLD_ENGLISH_MEANING}`);
  db.exec(`INSERT INTO english_meaning VALUES ('sale', '${"a".repeat(64)}', 'salt', 'picked', 'm', 'p', '2026-11-16T17:40:00.000Z', 'msgbatch_old')`);
  db.close();

  // Both preflights name update:upgrade and write nothing.
  const out = join(dir, "batch-out");
  await mkdir(out, { recursive: true });
  const batchId = "msgbatch_upgrade";
  await writeFile(
    join(out, `${batchId}.manifest.json`),
    `${JSON.stringify({ batchId, releaseId: RELEASE, words: ["sale"], submittedAt: NOW, model: MEANING_MODEL, promptVersion: PROMPT_VERSION, senses: [] }, null, 2)}\n`,
  );
  const extract = join(dir, "extract.jsonl.gz");
  const pin = await pinnedExtract(extract, [{ word: "studente", pos: "noun", lang_code: "it", senses: [{ glosses: ["student"] }] }]);
  const copyEnvironment: CopyEnvironment = { env: { SEED_STATE: state }, wrangler: d1.wrangler, pin, now: () => new Date(NOW), log: () => {} };
  const batchEnvironment: BatchEnvironment = {
    env: { SEED_STATE: state },
    wrangler: d1.wrangler,
    client: () => ({ create: async () => ({ id: batchId }), ended: async () => true, results: async () => [] }),
    now: () => new Date(NOW),
    sleep: async () => {},
    log: () => {},
  };
  const refused = "lexema needs pnpm run update:upgrade first, for english_meaning. Nothing was written.";
  const before = d1.sha256();
  assert.deepEqual(await copyMain(["write", "studente", "--extract", extract, "--out", join(dir, "copy-out")], copyEnvironment), { out: refused, status: 1 });
  assert.deepEqual(await batchMain(["collect", batchId, "--out", out], batchEnvironment), { out: refused, status: 1 });
  assert.equal(d1.sha256(), before, "neither command wrote anything");

  // The upgrade rebuilds the table to schema.sql's, keeping the old row with the new columns empty.
  const upgraded = await updateMain(["upgrade", "--out", join(dir, "upgrade-out")], d1.wrangler, { SEED_STATE: state });
  assert.equal(upgraded.status, 0, upgraded.out);
  const rebuilt = d1.open();
  try {
    assert.deepEqual(
      rebuilt.prepare("SELECT headword, origin, model, prompt_version, batch_id, rule_version, extract_sha256, source_url FROM english_meaning").all().map((row) => ({ ...(row as object) })),
      [
        {
          headword: "sale",
          origin: "picked",
          model: "m",
          prompt_version: "p",
          batch_id: "msgbatch_old",
          rule_version: null,
          extract_sha256: null,
          source_url: null,
        },
      ],
    );
  } finally {
    rebuilt.close();
  }

  // A current table passes: `write` copies its meaning, and `collect` reads its ended batch.
  const written = await copyMain(["write", "studente", "--extract", extract, "--out", join(dir, "copy-out")], copyEnvironment);
  assert.equal(written.status, 0, written.out);
  assert.match(written.out, /wrote 1 copied meaning\(s\) to english_meaning/);
  const collected = await batchMain(["collect", batchId, "--out", out], batchEnvironment);
  assert.equal(collected.status, 0, collected.out);
  const after = d1.open();
  try {
    assert.deepEqual(
      after.prepare("SELECT headword, origin, rule_version, source_url FROM english_meaning ORDER BY headword").all().map((row) => ({ ...(row as object) })),
      [
        { headword: "sale", origin: "picked", rule_version: null, source_url: null },
        { headword: "studente", origin: "copied", rule_version: "enwiktionary-meaning/v2", source_url: "https://en.wiktionary.org/wiki/studente#Italian" },
      ],
    );
  } finally {
    after.close();
  }
});
