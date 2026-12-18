// The speed-fix round (lexema-tap-p1 PLAN-PERF): `answerTap` reads the
// tapped word's lookup and its lemmas beside the span's batch instead of after
// it. The calls are the same calls, so the answer must be the same bytes. This
// compares the overlapped reads with the sequential order (the reference,
// `sequential: true`) on every word of a set of sentences, without and with
// `all`, through `fromD1` over the committed fixture, so D1's batching is
// the real one, and counts the round trips each makes. The full dictionary's
// 200 test-set rows are compared the same way by `pnpm run bench:tap local`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { seedSql } from "../../src/import/seedSql.js";
import { fromD1, type D1Like, type D1StatementLike, type LookupDatabase, type SqlValue } from "../../src/lookup/database.js";
import { Passage } from "../../src/tap/sentence.js";
import { answerTap } from "@/worker/api/tapAnswer.ts";
import { readTap } from "@/worker/api/tapRequest.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const RELEASE = "it-tap-equivalence-test";

let dir: string;
let sqlite: DatabaseSync;

/** D1 as `fromD1` reaches it, over the fixture: each call to D1 is one round trip. */
function countingD1(): { db: LookupDatabase; counts: { rounds: number; statements: number } } {
  const counts = { rounds: 0, statements: 0 };
  const run = (sql: string, params: SqlValue[]) => {
    counts.statements++;
    return { results: sqlite.prepare(sql).all(...(params as never[])) };
  };
  const statement = (sql: string, params: SqlValue[] = []): D1StatementLike & { sql: string; params: SqlValue[] } => ({
    sql,
    params,
    bind: (...bound: SqlValue[]) => statement(sql, bound),
    all: async <T,>() => {
      counts.rounds++;
      return run(sql, params) as { results: T[] };
    },
  });
  const d1: D1Like = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      counts.rounds++;
      return statements.map((each) => {
        const { sql, params } = each as unknown as { sql: string; params: SqlValue[] };
        return run(sql, params);
      });
    },
  };
  return { db: fromD1(d1), counts };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-tap-equivalence-"));
  const lines = [await readFile(join(REPO, "fixtures/dev-seed.jsonl"), "utf8"), await readFile(join(REPO, "fixtures/andata.jsonl"), "utf8")].join("\n").replace(/\n+/g, "\n");
  const archive = join(dir, "fixture.jsonl.gz");
  await writeFile(archive, gzipSync(Buffer.from(lines, "utf8")));
  const { parts } = await seedSql({ input: archive, outputDir: join(dir, "sql"), schema: join(REPO, "src/db/schema.sql"), releaseId: RELEASE, license: "CC-BY-SA-4.0" });
  sqlite = new DatabaseSync(":memory:");
  for (const part of parts) sqlite.exec(await readFile(part, "utf8"));
});

after(async () => {
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

/** Sentences whose words take each route the fixture has: spelled words and forms, form-of with its lemma read, the sale noun/verb pair, multi-word headwords, essere agreement, split tagger tokens, unknown words. */
const SENTENCES = [
  "Lui sale le scale.",
  "Metti il sale nella pasta.",
  "Adesso vado via, ci vediamo domani.",
  "Il meccanico ha cambiato l'albero a camme della macchina.",
  "Ieri sono andata al mare con mia sorella.",
  "Me ne sono andata presto.",
  "Andavano a casa della nonna.",
  "La parola xyzzy non esiste.",
  "Signora, Le porto il pane domani mattina.",
  "Completa con il verbo avere.",
  "Che cosa ha fatto?",
  "Ho avuto paura di essere in ritardo.",
];

/** One tap, its status, its body's bytes and the round trips it made. */
async function tap(sentence: string, offset: number, all: boolean, sequential: boolean) {
  const reading = readTap({ sentence, offset, source: "it", gloss: "it", ...(all ? { all: true } : {}) });
  assert.ok(reading.ok, `${sentence} @${offset}`);
  const { db, counts } = countingD1();
  const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, sequential, clock: () => 0 });
  return { status: answer.status, body: JSON.stringify(answer.body), rounds: counts.rounds, statements: counts.statements };
}

test("every word of every sentence answers the same status and bytes overlapped as in sequence, without and with all", async () => {
  let taps = 0;
  for (const sentence of SENTENCES) {
    for (const word of Passage.of(sentence).words) {
      for (const all of [false, true]) {
        const reference = await tap(sentence, word.start, all, true);
        const overlapped = await tap(sentence, word.start, all, false);
        assert.equal(overlapped.status, reference.status, `${sentence} «${word.text}» all=${all}`);
        assert.equal(overlapped.body, reference.body, `${sentence} «${word.text}» all=${all}`);
        taps++;
      }
    }
  }
  assert.ok(taps >= 100, `only ${taps} taps compared`);
});

test("overlapped reads never take more D1 round trips than the sequence, and save some on a form of a lemma", async () => {
  let saved = 0;
  for (const sentence of SENTENCES) {
    for (const word of Passage.of(sentence).words) {
      const reference = await tap(sentence, word.start, false, true);
      const overlapped = await tap(sentence, word.start, false, false);
      assert.ok(overlapped.rounds <= reference.rounds, `${sentence} «${word.text}»: ${overlapped.rounds} > ${reference.rounds}`);
      saved += reference.rounds - overlapped.rounds;
    }
  }
  assert.ok(saved > 0);
  // "sale" in "Lui sale le scale" is a form of salire (and of sala): its lemmas are read beside the span.
  const reference = await tap("Lui sale le scale.", 4, false, true);
  const overlapped = await tap("Lui sale le scale.", 4, false, false);
  assert.ok(overlapped.rounds <= reference.rounds - 3, `sale: ${overlapped.rounds} rounds overlapped, ${reference.rounds} in sequence`);
});
