// Read-ahead query-plan, auxiliary-exclusion, bounded-expansion and dedup tests
// for waveReader (lexema-tap-row-scans, src/tap/read.ts).
//
// Runs over the committed fixture (dev-seed.jsonl + andata.jsonl) with Node's
// SQLite over the bare schema (the same planner as D1 per
// .patterns/d1-lookup-starts-from-the-record.md).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { seedSql } from "../../src/import/seedSql.js";
import { fromD1, type D1Like, type D1StatementLike, type SqlValue } from "../../src/lookup/database.js";
import { aliasSelect, expandAliasedRow, forgetLearnedReads, MAX_STATEMENT_SQL_BYTES, shortAlias } from "../../src/tap/read.js";
import { Passage } from "../../src/tap/sentence.js";
import { answerTap } from "@/worker/api/tapAnswer.ts";
import { readTap } from "@/worker/api/tapRequest.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const RELEASE = "it-tap-row-scans-test";

let dir: string;
let sqlite: DatabaseSync;

const WARM_SENTENCES = [
  "Lui sale le scale.",
  "Metti il sale nella pasta.",
  "Adesso vado via, ci vediamo domani.",
  "Il meccanico ha cambiato l'albero a camme della macchina.",
  "Ieri sono andata al mare con mia sorella.",
];

const AUX_SENTENCES = [
  "Completa con il verbo avere.",
  "Che cosa ha fatto?",
  "Ho avuto paura di essere in ritardo.",
];

interface CapturedStatement {
  sql: string;
  params: SqlValue[];
  results: unknown[];
}

function capturingD1() {
  const captured: CapturedStatement[] = [];
  let rounds = 0;
  const run = (sql: string, params: SqlValue[]) => {
    const results = sqlite.prepare(sql).all(...(params as never[]));
    captured.push({ sql, params, results });
    return { results };
  };
  const statement = (sql: string, params: SqlValue[] = []): D1StatementLike & { sql: string; params: SqlValue[] } => ({
    sql,
    params,
    bind: (...bound: SqlValue[]) => statement(sql, bound),
    all: async <T,>() => {
      rounds++;
      return run(sql, params) as { results: T[] };
    },
  });
  const d1: D1Like = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      rounds++;
      return statements.map((each) => {
        const { sql, params } = each as unknown as { sql: string; params: SqlValue[] };
        return run(sql, params);
      });
    },
  };
  return { db: fromD1(d1), captured, getRounds: () => rounds };
}

/** Count the maximum number of SELECT terms in any compound (UNION / UNION ALL) in a SQL string. */
function maxCompoundTerms(sql: string): number {
  let max = 1;
  const stack: number[] = [1];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "(") {
      stack.push(1);
      continue;
    }
    if (ch === ")") {
      const top = stack.pop() ?? 1;
      if (top > max) max = top;
      continue;
    }
    if (/^\bUNION(?:\s+ALL)?\b/i.test(sql.slice(i))) {
      stack[stack.length - 1] += 1;
      if (stack[stack.length - 1] > max) max = stack[stack.length - 1];
      i += 4;
    }
  }
  return max;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-tap-row-scans-"));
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

async function warmIsolate(): Promise<void> {
  forgetLearnedReads();
  for (const sentence of WARM_SENTENCES) {
    for (const word of Passage.of(sentence).words) {
      const reading = readTap({ sentence, offset: word.start, source: "it", gloss: "it" });
      assert.ok(reading.ok);
      const { db } = capturingD1();
      const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
      assert.ok(answer.status === 200 || answer.status === 404, `unexpected status ${answer.status} for "${sentence}" «${word.text}»`);
    }
  }
}

test("read-ahead plans use lookup_form_headword_by_key with no lookup_form/form_of_edge scan or automatic index", async () => {
  await warmIsolate();

  for (const sentence of AUX_SENTENCES) {
    const words = Passage.of(sentence).words;
    const target = words[words.length - 1];
    const reading = readTap({ sentence, offset: target.start, source: "it", gloss: "it" });
    assert.ok(reading.ok);
    const { db, captured } = capturingD1();
    const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
    assert.ok(answer.status === 200 || answer.status === 404, `unexpected status ${answer.status} for "${sentence}"`);

    const ahead = captured.filter((c) => c.sql.includes(" FROM (WITH "));
    assert.ok(ahead.length > 0, `expected read-ahead statements for "${sentence}"`);

    let sawHeadwordPartialIndex = false;
    for (const stmt of ahead) {
      const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + stmt.sql).all(...(stmt.params as never[])) as { detail: string }[];
      for (const row of plan) {
        const d = row.detail;
        assert.ok(!/\b(?:SCAN|MATERIALIZE)\s+(?:lookup_form|lf|hw|form_of_edge|e)\b/i.test(d), `unexpected scan/materialize in plan: ${d}`);
        assert.ok(!/AUTOMATIC.*\b(?:lookup_form|lf|hw|form_of_edge)\b|\b(?:lookup_form|lf|hw|form_of_edge)\b.*AUTOMATIC/i.test(d), `unexpected automatic index on lookup_form/form_of_edge: ${d}`);
        assert.ok(!/USING\s+(?:COVERING\s+)?INDEX\s+lookup_form_\w+\s+\(release_id=\?\)$/i.test(d), `probe on (release_id=?) alone: ${d}`);
        if (/SEARCH\s+\w+\s+USING\s+(?:COVERING\s+)?INDEX\s+lookup_form_headword_by_key\b/i.test(d)) {
          sawHeadwordPartialIndex = true;
        }
      }
    }
    assert.ok(sawHeadwordPartialIndex, `expected lookup_form_headword_by_key in EXPLAIN QUERY PLAN for "${sentence}"`);
  }
});

test("every embedded-form lookup_form driver in read-ahead CTEs excludes avere/essere and guards auxiliaries", async () => {
  await warmIsolate();

  const sentence = "Completa con il verbo avere.";
  const avereOffset = sentence.indexOf("avere");
  const reading = readTap({ sentence, offset: avereOffset, source: "it", gloss: "it" });
  assert.ok(reading.ok);
  const { db, captured } = capturingD1();
  const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
  assert.equal(answer.status, 200);

  const ahead = captured.filter((c) => c.sql.includes(" FROM (WITH "));
  assert.ok(ahead.length > 0);
  let checkedArms = 0;
  for (const stmt of ahead) {
    // Extract every CTE definition before the main SELECT.
    const ctePart = stmt.sql.slice(0, stmt.sql.indexOf(") SELECT "));
    const matches = [...ctePart.matchAll(/lf\.origin\s*=\s*'embedded-form'[^)]*\)/g)];
    for (const m of matches) {
      const nextUnion = ctePart.indexOf(" UNION ", m.index!);
      const arm = ctePart.slice(m.index!, nextUnion > 0 ? nextUnion : ctePart.length);
      assert.ok(arm.includes("NOT IN ('essere', 'avere')"), `embedded-form CTE arm missing NOT IN ('essere', 'avere'): ${arm}`);
      assert.ok(arm.includes("g.dimension = 'form-role' AND g.value = 'auxiliary'"), `embedded-form CTE arm missing auxiliary NOT EXISTS: ${arm}`);
      checkedArms++;
    }
  }
  assert.ok(checkedArms >= 4, `expected at least 4 embedded-form CTE arms checked, got ${checkedArms}`);
});

test("avere/essere expansion is bounded and participle-candidate gate matches auxiliary+participle windows", async () => {
  await warmIsolate();

  // Verbs in the fixture whose only link to 'avere' is an auxiliary cell (must not leak into l2).
  const auxOnlyVerbs = new Set(
    (
      sqlite
        .prepare(
          `SELECT DISTINCT hw.surface_key AS k
             FROM lookup_form lf
             JOIN lookup_form hw ON hw.record_id = lf.record_id AND hw.origin = 'headword'
            WHERE lf.release_id = ? AND lf.surface_key = 'avere' AND lf.origin = 'embedded-form'
              AND hw.surface_key <> 'avere'`,
        )
        .all(RELEASE) as { k: string }[]
    ).map((r) => r.k),
  );
  assert.ok(auxOnlyVerbs.size >= 20, `expected fixture to contain auxiliary-linked verbs, found ${auxOnlyVerbs.size}`);

  // 1. "Completa con il verbo avere." tapping "avere": no auxiliary-only verbs in l2, and pcl is empty.
  {
    const sentence = "Completa con il verbo avere.";
    const reading = readTap({ sentence, offset: sentence.indexOf("avere"), source: "it", gloss: "it" });
    assert.ok(reading.ok);
    const { db, captured } = capturingD1();
    const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
    assert.equal(answer.status, 200);

    const phraseStmt = captured.find((c) => c.sql.includes("AS participleLemmas"));
    assert.ok(phraseStmt, "expected phrase-lists read-ahead statement");
    const row = phraseStmt.results[0] as { lemmas: string; participleLemmas: string };
    const lemmas = JSON.parse(row.lemmas) as string[];
    const pcl = JSON.parse(row.participleLemmas) as string[];

    const leaked = lemmas.filter((l) => auxOnlyVerbs.has(l));
    assert.deepEqual(leaked, [], `auxiliary-only verbs leaked into l2: ${leaked.slice(0, 10).join(", ")}`);
    const windowWordCount = Passage.of(sentence).words.length;
    assert.ok(lemmas.length <= 4 * windowWordCount, `l2 too large: ${lemmas.length} > ${4 * windowWordCount}`);
    assert.deepEqual(pcl, [], "expected empty participleLemmas when no word follows avere");
  }

  // 2. "Che cosa ha fatto?" tapping "ha": no auxiliary-only verbs in l2, and pcl is {fatto, fare}.
  {
    const sentence = "Che cosa ha fatto?";
    const reading = readTap({ sentence, offset: sentence.indexOf("ha"), source: "it", gloss: "it" });
    assert.ok(reading.ok);
    const { db, captured } = capturingD1();
    const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
    assert.equal(answer.status, 200);

    const phraseStmt = captured.find((c) => c.sql.includes("AS participleLemmas"));
    assert.ok(phraseStmt, "expected phrase-lists read-ahead statement");
    const row = phraseStmt.results[0] as { lemmas: string; participleLemmas: string };
    const lemmas = JSON.parse(row.lemmas) as string[];
    const pcl = new Set(JSON.parse(row.participleLemmas) as string[]);

    const leaked = lemmas.filter((l) => auxOnlyVerbs.has(l) && l !== "fare");
    assert.deepEqual(leaked, [], `auxiliary-only verbs leaked into l2: ${leaked.slice(0, 10).join(", ")}`);
    const windowWordCount = Passage.of(sentence).words.length;
    assert.ok(lemmas.length <= 4 * windowWordCount, `l2 too large: ${lemmas.length} > ${4 * windowWordCount}`);
    assert.ok(pcl.has("fatto") && pcl.has("fare") && pcl.size <= 3, `unexpected participleLemmas for "Che cosa ha fatto?": ${[...pcl].join(", ")}`);
  }
});

test("Option P D1 limits: <= 35 KB, <= 40 SELECTs, <= 5 compound terms, and warm rounds <= 2", async () => {
  await warmIsolate();

  for (const sentence of AUX_SENTENCES) {
    for (const word of Passage.of(sentence).words) {
      const reading = readTap({ sentence, offset: word.start, source: "it", gloss: "it" });
      assert.ok(reading.ok);

      const seq = capturingD1();
      await answerTap(reading.request, { db: seq.db, releaseId: RELEASE, sequential: true, clock: () => 0 });

      const wave = capturingD1();
      const { answer } = await answerTap(reading.request, { db: wave.db, releaseId: RELEASE, clock: () => 0 });
      assert.ok(answer.status === 200 || answer.status === 404, `unexpected status ${answer.status} for "${sentence}" «${word.text}»`);

      const ahead = wave.captured.filter((c) => c.sql.includes(" FROM (WITH "));
      assert.ok(ahead.length > 0);
      for (const stmt of ahead) {
        const wordsDefs = (stmt.sql.match(/__words\(value\) AS MATERIALIZED/g) ?? []).length;
        assert.ok(wordsDefs <= 1, `expected at most 1 __words CTE definition per statement, got ${wordsDefs}`);
        assert.ok(stmt.sql.length <= Math.min(35_000, MAX_STATEMENT_SQL_BYTES), `statement exceeded 35 KB: ${stmt.sql.length}`);
        const selectCount = (stmt.sql.match(/\bSELECT\b/gi) ?? []).length;
        // Option P ran 800/800 cleanly on live Cloudflare D1 (max 36 SELECTs / 30.0 KB);
        // guard tightly at <= 40 SELECTs / <= 35 KB so no G2-style packing regresses live D1.
        assert.ok(selectCount <= 40, `statement exceeded Option P D1-safe 40 SELECTs: ${selectCount}`);
        const compound = maxCompoundTerms(stmt.sql);
        assert.ok(compound <= 5, `compound query exceeded D1 limit of 5 terms: ${compound}`);
      }

      assert.ok(wave.getRounds() <= seq.getRounds(), `"${sentence}" «${word.text}»: ${wave.getRounds()} > ${seq.getRounds()}`);
      const body = answer.body as { span?: { text: string } };
      if (answer.status === 200 && body.span !== undefined && body.span.text.split(" ").length === 1) {
        assert.ok(wave.getRounds() <= 2, `single-word span "${sentence}" «${word.text}» took ${wave.getRounds()} rounds`);
      }
    }
  }
});

test("short 1-char SQL column aliases remap cleanly and shrink read-ahead response JSON", async () => {
  const cols = ["set_key", "scope", "scope_index", "status", "dimension", "value"];
  assert.equal(shortAlias(0), "a");
  assert.equal(shortAlias(25), "z");
  assert.equal(shortAlias(26), "a0");
  assert.equal(
    aliasSelect(cols),
    '"set_key" AS a, "scope" AS b, "scope_index" AS c, "status" AS d, "dimension" AS e, "value" AS f',
  );
  const aliased = { a: 42, b: "form", c: 3, d: "stated", e: "tense", f: null };
  const expanded = expandAliasedRow<Record<string, unknown>>(aliased, cols);
  assert.deepEqual(expanded, { set_key: 42, scope: "form", scope_index: 3, status: "stated", dimension: "tense", value: null });
  assert.deepEqual(Object.keys(expanded), cols);

  // Verify real waveReader statements use short aliases and reduce serialized response JSON bytes.
  await warmIsolate();
  const sentence = "Ho avuto paura di essere in ritardo.";
  const reading = readTap({ sentence, offset: sentence.indexOf("avuto"), source: "it", gloss: "it" });
  assert.ok(reading.ok);
  const { db, captured } = capturingD1();
  const { answer } = await answerTap(reading.request, { db, releaseId: RELEASE, clock: () => 0 });
  assert.equal(answer.status, 200);

  const aliasedAhead = captured.filter((c) => c.sql.includes(" FROM (WITH ") && !c.sql.startsWith("SELECT * FROM (WITH "));
  assert.ok(aliasedAhead.length >= 5, `expected at least 5 short-aliased read-ahead statements, got ${aliasedAhead.length}`);

  let aliasedBytes = 0;
  let unaliasedBytes = 0;
  for (const stmt of aliasedAhead) {
    if (stmt.results.length === 0) continue;
    aliasedBytes += JSON.stringify(stmt.results).length;
    // Compare against the same statement without short aliases.
    const unaliasedSql = "SELECT * " + stmt.sql.slice(stmt.sql.indexOf("FROM (WITH "));
    const fullRows = sqlite.prepare(unaliasedSql).all(...(stmt.params as never[]));
    unaliasedBytes += JSON.stringify(fullRows).length;
  }
  assert.ok(unaliasedBytes > 0, "expected non-empty aliased read-ahead results");
  assert.ok(aliasedBytes < unaliasedBytes * 0.85, `expected >= 15% response JSON reduction, got ${aliasedBytes} vs ${unaliasedBytes}`);
});
