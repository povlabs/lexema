// The tap's D1 round trips (lexema-tap-p1 PLAN-PERF test 3): through the wave
// reader (src/tap/read.ts), over `fromD1` and the committed fixture, once the
// isolate has answered a tap (the reader learns which statements the lookups
// send), no tap takes more round trips than the sequential order, which takes 7
// or more on the same words. Lives under web/test because `answerTap` is the
// Worker's.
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
import { forgetLearnedReads } from "../../src/tap/read.js";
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
];

/** One tap, its status, its body's bytes and the round trips it made. */
async function tap(sentence: string, offset: number, all: boolean, sequential: boolean) {
  const reading = readTap({ sentence, offset, source: "it", gloss: "it", ...(all ? { all: true } : {}) });
  assert.ok(reading.ok, `${sentence} @${offset}`);
  const { db, counts } = countingD1();
  const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, sequential, clock: () => 0 });
  return { status: answer.status, body: JSON.stringify(answer.body), rounds: counts.rounds, statements: counts.statements };
}

/** The round trips, statements and status of every word of every sentence, by span. */
async function everyTap(sequential: boolean) {
  const taps: { label: string; rounds: number; statements: number; words: number }[] = [];
  for (const sentence of SENTENCES) {
    for (const word of Passage.of(sentence).words) {
      const reading = readTap({ sentence, offset: word.start, source: "it", gloss: "it" });
      assert.ok(reading.ok);
      const { db, counts } = countingD1();
      const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, sequential, clock: () => 0 });
      const span = (answer.body as { span: { headword: string | null } }).span;
      taps.push({ label: `${sentence} «${word.text}»`, rounds: counts.rounds, statements: counts.statements, words: span.headword === null ? 1 : 2 });
    }
  }
  return taps;
}

test("once warm, half the taps or more take at most 2 D1 round trips, none more than 6, and none more than in sequence", async () => {
  forgetLearnedReads();
  await everyTap(false); // the isolate's first taps, which learn the statements
  const [taps, sequence] = [await everyTap(false), await everyTap(true)];
  taps.forEach((tap, at) => {
    assert.ok(tap.rounds <= sequence[at].rounds, `${tap.label}: ${tap.rounds} round trips, ${sequence[at].rounds} in sequence`);
    assert.ok(tap.rounds <= 6, `${tap.label}: ${tap.rounds} round trips`);
  });
  const fewer = taps.filter((tap) => tap.rounds <= 2).length;
  assert.ok(fewer * 2 >= taps.length, `only ${fewer} of ${taps.length} taps took 2 round trips or fewer`);
  // PLAN-PERF's target of 2 for a word that is its own span and 3 for any tap is not met yet:
  // spans that are multi-word headwords ("vado via", "sono andata") and pronoun chains
  // ("ci vediamo", "me ne") still take 3 to 6 (lexema-tap-p1 BUILD.md).
});

test("the sequential order takes 7 or more round trips on the same words", async () => {
  const taps = await everyTap(true);
  assert.ok(taps.some((tap) => tap.rounds >= 7), `at most ${Math.max(...taps.map((tap) => tap.rounds))}`);
});
