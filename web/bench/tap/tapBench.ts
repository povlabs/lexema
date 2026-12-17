// The tap's bench (PLAN "Bench"):
//   local <lisvo> [out.json]                 Node: the bakkal model's cold load and heap, tagging time per
//                                            sentence, answerTap time, R0 accuracy against the test set, and
//                                            the D1 round trips and statements of each tap (through fromD1),
//                                            each answer compared byte for byte with the sequential order
//   preview <lisvo> <bench-url> <preview-url> [out.json]
//                                            the bench Worker (lexema-tap-bench) POSTs every test-set row to
//                                            the Preview's /v1/tap: one cold pass, then three warm passes
// TAP_DICTIONARY is a local SQLite dictionary (local); TAP_PREVIEW_KEY_FILE holds a
// Preview API key (preview), read here and sent only to the bench Worker.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { TaggerTokens } from "@lexema/tagger/taggerTokens.ts";
import { PosSet, uposOfLexemaPos } from "@lexema/tagger/upos.ts";
import { Passage, wordKey } from "@lexema/tap/sentence.ts";
import { lookupBatch } from "@lexema/lookup/batch.ts";
import { BAKKAL_IT_PATH, BAKKAL_IT_SHA256 } from "@lexema/tagger/italian.ts";
import { ModelFile } from "@lexema/tagger/modelFile.ts";
import { HIGH_FROM, MID_MAX_SENSES, R0_RANKER } from "@lexema/tap/r0.ts";
import { readTap } from "@/worker/api/tapRequest.ts";
import { answerTap } from "@/worker/api/tapAnswer.ts";
import { countingD1 } from "./d1Counter.ts";
import { allSentences, openDictionary, RELEASE, sentenceOf, TEST_SET, tapOf, type TestRow } from "./testSetCli.ts";

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const round = (value: number): number => Math.round(value * 10) / 10;
const stats = (values: readonly number[]) => ({ n: values.length, p50: round(percentile(values, 50)), p95: round(percentile(values, 95)), max: round(Math.max(...values)) });

const readRows = async (): Promise<TestRow[]> =>
  (await readFile(TEST_SET, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as TestRow);

async function local(lisvo: string, out?: string): Promise<void> {
  const heapBefore = process.memoryUsage().heapUsed;
  let started = performance.now();
  const text = await readFile(BAKKAL_IT_PATH, "utf8");
  const readMs = performance.now() - started;
  started = performance.now();
  const sha = createHash("sha256").update(text, "utf8").digest("hex");
  const hashMs = performance.now() - started;
  started = performance.now();
  const tagger = ModelFile.read(text).tagger;
  const parseMs = performance.now() - started;
  globalThis.gc?.();
  const heapAfter = process.memoryUsage().heapUsed;

  const db = openDictionary();
  const sentences = await allSentences(lisvo);
  const rows = await readRows();
  const tagMs: number[] = [];
  const tapMs: number[] = [];
  let scored = 0, top1 = 0, inAlternates = 0, posRight = 0, posScored = 0;
  const byBand: Record<string, { n: number; top1: number }> = {};
  const rounds: number[] = [], statements: number[] = [], sequentialRounds: number[] = [], sequentialStatements: number[] = [];
  const differing: string[] = [];
  const sqlite = new DatabaseSync(process.env.TAP_DICTIONARY ?? "", { readOnly: true });
  for (const row of rows) {
    const sentence = sentenceOf(row, sentences);
    // D1 round trips and statements, overlapped and in sequence, and the same bytes from both.
    for (const all of [false, true]) {
      const reading = readTap({ sentence, offset: row.offset, source: "it", gloss: "it", all });
      if (!reading.ok) throw new Error(reading.message);
      const overlapped = countingD1(sqlite);
      const sequential = countingD1(sqlite);
      const a = (await answerTap(reading.request, { db: overlapped.db, releaseId: RELEASE })).answer;
      const b = (await answerTap(reading.request, { db: sequential.db, releaseId: RELEASE, sequential: true })).answer;
      if (a.status !== b.status || JSON.stringify(a.body) !== JSON.stringify(b.body)) differing.push(`${row.id}${all ? " all" : ""}`);
      if (all) continue;
      rounds.push(overlapped.counts.rounds);
      statements.push(overlapped.counts.statements);
      sequentialRounds.push(sequential.counts.rounds);
      sequentialStatements.push(sequential.counts.statements);
    }
    // Tagging alone, on the tagger sentence the server reads.
    const passage = Passage.of(sentence);
    const tokens = TaggerTokens.of(passage);
    const own = tokens.sentences().find((each) => each.some((token) => token.from.kind === "word" && token.from.word.start === row.offset)) ?? tokens.sentences()[0];
    const keys = [...new Set(own.map((token) => token.form).filter((form) => /\p{L}/u.test(form)).map(wordKey))];
    const { answers } = await lookupBatch({ db, releaseId: RELEASE, queries: keys });
    const posOf = new Map(keys.map((key, at) => [key, answers[at].outcome === "found" ? PosSet.ofReadings((answers[at] as { candidates: { pos: string }[] }).candidates) : PosSet.EMPTY]));
    const input = own.map((token) => ({ form: token.form, pos: posOf.get(wordKey(token.form)) ?? PosSet.EMPTY }));
    started = performance.now();
    tagger.tag(input);
    tagMs.push(performance.now() - started);

    started = performance.now();
    const tap = await tapOf(db, sentence, row.offset, true);
    tapMs.push(performance.now() - started);
    if (row.sense_id === "none") continue;
    scored++;
    const pick = tap.body.pick;
    const band = pick?.band ?? "not-found";
    byBand[band] ??= { n: 0, top1: 0 };
    byBand[band].n++;
    if (pick?.sense_id === row.sense_id) {
      top1++;
      byBand[band].top1++;
    }
    if (pick?.sense_id === row.sense_id || tap.body.alternates.some((alternate) => alternate.sense_id === row.sense_id)) inAlternates++;
    const labelled = tap.body.lookup?.find((candidate) => row.sense_id.startsWith(`${candidate.id}#`));
    if (labelled !== undefined && tap.tag !== "none") {
      posScored++;
      if (uposOfLexemaPos(labelled.pos).includes(tap.tag as never) || (labelled.pos === "verb" && tap.tag === "AUX")) posRight++;
    }
  }
  const report = {
    ranker: R0_RANKER,
    bands: { high_from: HIGH_FROM, mid_max_senses: MID_MAX_SENSES },
    model: { sha256: sha, matches: sha === BAKKAL_IT_SHA256, bytes: Buffer.byteLength(text), readMs: round(readMs), hashMs: round(hashMs), parseMs: round(parseMs), heapDeltaMB: round((heapAfter - heapBefore) / 2 ** 20) },
    taggingMs: stats(tagMs),
    answerTapMs: stats(tapMs),
    d1: {
      rounds: stats(rounds),
      statements: stats(statements),
      sequentialRounds: stats(sequentialRounds),
      sequentialStatements: stats(sequentialStatements),
      sameBytesAsSequential: { compared: 2 * rows.length, differing },
    },
    accuracy: {
      rows: rows.length,
      scored,
      labelledNone: rows.length - scored,
      top1: round((100 * top1) / scored),
      inPickOrAlternates: round((100 * inAlternates) / scored),
      tagFitsLabelledPos: round((100 * posRight) / posScored),
      byBand: Object.fromEntries(Object.entries(byBand).map(([band, value]) => [band, { n: value.n, top1: round((100 * value.top1) / value.n) }])),
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (out !== undefined) await writeFile(out, JSON.stringify(report, null, 2) + "\n");
}

interface Call { id: string; pass: number; status: number; ms: number; serverTiming: string | null; ray: string | null }

const timingOf = (header: string | null): Record<string, number> =>
  Object.fromEntries((header ?? "").split(",").map((part) => part.trim().match(/^([a-z]+);dur=([\d.]+)/)).filter((match) => match !== null).map((match) => [match![1], Number(match![2])]));

async function preview(lisvo: string, benchUrl: string, target: string, out?: string): Promise<void> {
  const keyFile = process.env.TAP_PREVIEW_KEY_FILE;
  if (keyFile === undefined) throw new Error("Set TAP_PREVIEW_KEY_FILE to a file holding a Preview API key.");
  const key = (await readFile(keyFile, "utf8")).trim();
  const sentences = await allSentences(lisvo);
  const rows = (await readRows()).map((row) => ({ id: row.id, body: { sentence: sentenceOf(row, sentences), offset: row.offset, source: "it", gloss: "it" } }));
  const direct = benchUrl === "direct";
  const run = async (passes: number): Promise<{ colo: string; calls: Call[] }> => {
    const calls: Call[] = [];
    if (direct) {
      // From this machine straight to the Preview: Cloudflare refuses a Worker's subrequest to a
      // Preview-only custom domain (error 1053), so the end-to-end time here includes this machine's network.
      for (let pass = 0; pass < passes; pass++) {
        for (const row of rows) {
          const started = performance.now();
          const response = await fetch(`${target}/v1/tap`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(row.body) });
          await response.arrayBuffer();
          calls.push({ id: row.id, pass, status: response.status, ms: Math.round(performance.now() - started), serverTiming: response.headers.get("server-timing"), ray: response.headers.get("cf-ray") });
        }
      }
      return { colo: "this machine", calls };
    }
    let colo = "";
    for (let at = 0; at < rows.length; at += 40) {
      const response = await fetch(`${benchUrl}/run`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({ target, rows: rows.slice(at, at + 40), passes }),
      });
      if (!response.ok) throw new Error(`bench Worker answered ${response.status}: ${await response.text()}`);
      const body = (await response.json()) as { colo: string; results: Call[] };
      colo = body.colo;
      calls.push(...body.results);
    }
    return { colo, calls };
  };
  const summary = (calls: Call[]) => {
    const ok = calls.filter((call) => call.status === 200 || call.status === 404);
    const parts: Record<string, number[]> = {};
    for (const call of ok) for (const [name, value] of Object.entries(timingOf(call.serverTiming))) (parts[name] ??= []).push(value);
    return {
      calls: calls.length,
      statuses: calls.reduce<Record<number, number>>((count, call) => ({ ...count, [call.status]: (count[call.status] ?? 0) + 1 }), {}),
      endToEndMs: stats(ok.map((call) => call.ms)),
      serverTiming: Object.fromEntries(Object.entries(parts).map(([name, values]) => [name, stats(values)])),
      previewColos: [...new Set(calls.map((call) => call.ray?.split("-").pop()).filter(Boolean))],
    };
  };
  const cold = await run(1);
  // Three warm passes, one per Worker call each, under the free plan's 50 subrequests per invocation.
  const warmPasses = [await run(1), await run(1), await run(1)];
  const warm = { colo: warmPasses[0].colo, calls: warmPasses.flatMap((each, pass) => each.calls.map((call) => ({ ...call, pass: pass + 1 }))) };
  const all = [...cold.calls, ...warm.calls];
  const report = {
    target,
    benchWorker: benchUrl,
    benchColo: cold.colo,
    cold: summary(cold.calls),
    warm: summary(warm.calls),
    coldAndWarm: summary(all),
    gate: { p50Under: 150, p95Under: 400 },
    rays: all.slice(0, 5).map((call) => call.ray),
  };
  const verdict = report.coldAndWarm.endToEndMs.p50 < 150 && report.coldAndWarm.endToEndMs.p95 < 400 ? "PASS" : "FAIL";
  console.log(JSON.stringify({ ...report, verdict }, null, 2));
  if (out !== undefined) await writeFile(out, JSON.stringify({ ...report, verdict, calls: all }, null, 2) + "\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "local") await local(args[0], args[1]);
  else if (command === "preview") await preview(args[0], args[1], args[2], args[3]);
  else {
    console.error("usage: local <lisvo> [out.json] | preview <lisvo> <bench-url> <preview-url> [out.json]");
    process.exitCode = 2;
  }
}
