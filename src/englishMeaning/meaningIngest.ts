// The ingest step of English meanings (ADR 0038, #933): the answers of the
// free-subscription runner — T3 `opencode` threads, run outside the repo as
// ticket-folder scripts over the senses a copy plan left to the agent — read
// and validated row by row, then turned into the rows `english_meaning`
// takes. The runner is not this module's: nothing here calls a model, an SDK
// or a network, and the Message Batches path
// (src/englishMeaning/meaningBatchCli.ts) stays beside it, unused.
//
// The input contract:
//
// * The answers file is JSON Lines, one object per sense key the runner
//   answered, every field a non-empty string: `headword`,
//   `definitionSha256`, `origin` (`"picked"` or `"written"`), `english`,
//   `model` (e.g. `opencode-go/glm-5.3`), `promptVersion` (e.g.
//   `english-meaning/v3`), `generatedAt` (ISO-8601 UTC, `...Z`) and `runId`,
//   the runner's thread id, which the stored row keeps as its `batch_id`.
// * The plan file is the `copy-plan.jsonl` that
//   `pnpm run meanings:copy plan --out <dir>` keeps: one `CopySense` a line,
//   so the senses with `need: "agent"` and their extract `candidates` name
//   the keys that are the agent's. An agent sense's `candidates` are a list
//   of strings, and a line whose are anything else is an error, not a plan.
//
// Every row is validated, in this order, before anything is stored:
//
//   1. shape: every field present, a string, non-empty, and text the local
//      writer can carry unchanged — a lone surrogate or a NUL in a field is
//      refused with its line, since the write's SQL file would store the one
//      as U+FFFD and fail outright on the other;
//   2. origin: `picked` or `written` only — `copied`, or anything else, is
//      refused, and a copied row is never made here;
//   3. the key (headword and definition hash, never a part of speech): one
//      the plan sent to the agent (`need: "agent"`) and still a sense on the
//      local dictionary page — a key unknown to the plan, or `source`,
//      `held` or `copied` in it, is refused; a key already in
//      `english_meaning` is skipped as held, never overwritten;
//   4. the English and the pick, read together as `readReply` reads a
//      reply: non-empty, already trimmed, at most `MAX_ENGLISH` characters,
//      one line; a pick one of the page's unplaced English translations or
//      one of the plan's extract candidates for the key, byte for byte; a
//      written answer that equals a candidate is stored as `picked`. These
//      refusals reuse `readReply`'s reasons.
//   5. provenance: `promptVersion` the current `PROMPT_VERSION`, and
//      `generatedAt` a valid ISO-8601 UTC time ending `Z`, never later than
//      now at the precision it was written with (its fraction is never
//      rounded, which could hide a time just past now or move a valid one
//      into the next second); `model` and `runId` are non-empty by the shape
//      rule;
//   6. shared key: senses can share one key, and the first valid answer for
//      a key is the one row; a later answer for it is not stored and is
//      reported `duplicate` (same text) or `conflict` (different text).
//
// Pure: src/englishMeaning/meaningIngestCli.ts reads the answers and plan
// files, the pages and the held meanings, and writes the rows.

import { Candidates, keyOf, keyText, readReply, type GeneratedMeaning, type MeaningKey } from "./englishMeaning.js";
import type { CopySense } from "./meaningCopy.js";
import { PROMPT_VERSION } from "./meaningRequest.js";
import type { MeaningPage } from "./meaningPages.js";
import type { MeaningRow, StoredMeaning } from "./meaningStore.js";

/** One answers-file row, as the runner wrote it: eight fields, all strings, none empty. */
export interface AnswerRow {
  readonly headword: string;
  readonly definitionSha256: string;
  readonly origin: string;
  readonly english: string;
  readonly model: string;
  readonly promptVersion: string;
  /** ISO-8601 UTC, `...Z`: when the runner's model made the English. */
  readonly generatedAt: string;
  /** The runner's thread id, which the stored row keeps as its `batch_id`. */
  readonly runId: string;
}

/** The fields every answer carries, in the contract's order. */
const ANSWER_FIELDS = ["headword", "definitionSha256", "origin", "english", "model", "promptVersion", "generatedAt", "runId"] as const;

/** One line of the answers file, read: the answer it gives, or why none could be read. */
export type ReadAnswer = { kind: "row"; at: number; row: AnswerRow } | { kind: "refused"; at: number; reason: string };

/**
 * What `text` holds that the local writer cannot carry unchanged — `"a lone
 * surrogate"`, which the write's SQL file would store as U+FFFD, or `"a NUL"`,
 * which makes the writer fail the whole statement — or undefined when every
 * character survives. A stored row keeps the accepted text byte for byte or
 * refuses it, never a replacement.
 */
function uncarryable(text: string): string | undefined {
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit === 0) return "a NUL";
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(at + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return "a lone surrogate";
      at += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return "a lone surrogate";
  }
  return undefined;
}

/** One answers line: the object it holds, or why it holds no answer. */
function readAnswer(line: string, at: number): ReadAnswer {
  const refused = (reason: string): ReadAnswer => ({ kind: "refused", at, reason });
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return refused("the answer is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refused("the answer is not an object");
  const fields = parsed as Record<string, unknown>;
  for (const name of ANSWER_FIELDS) {
    const value = fields[name];
    if (value === undefined) return refused(`the answer names no ${name}`);
    if (typeof value !== "string") return refused(`the answer's ${name} is not a string`);
    if (value === "") return refused(`the answer's ${name} is empty`);
    const carried = uncarryable(value);
    if (carried !== undefined) return refused(`the answer's ${name} on line ${at} has ${carried} the local writer cannot carry unchanged`);
  }
  return { kind: "row", at, row: fields as unknown as AnswerRow };
}

/**
 * Read the answers file: JSON Lines, one object per sense key, every field
 * present, a string, non-empty and text the local writer can carry unchanged.
 * A trailing newline ends the file, not a line; any other line is refused
 * with its reason.
 */
export function readAnswers(text: string): ReadAnswer[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, at) => readAnswer(line, at + 1));
}

/**
 * Read the plan file: the `copy-plan.jsonl` that `meanings:copy plan --out`
 * keeps, one `CopySense` a line. The plan is this repo's own output, so a
 * line that is not a plan sense is an error, not a refused answer. An agent
 * sense names what the runner may pick from, so its `candidates` must be a
 * list of strings: anything else would let a malformed plan offer a pick it
 * never made, and is an error with its line.
 */
export function readPlan(text: string): CopySense[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, at) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`the plan's line ${at + 1} is not JSON`);
    }
    if (typeof parsed !== "object" || parsed === null) throw new Error(`the plan's line ${at + 1} is not a copy-plan sense`);
    const { headword, definitionSha256, need } = parsed as Record<string, unknown>;
    if (typeof headword !== "string" || typeof definitionSha256 !== "string" || typeof need !== "string") {
      throw new Error(`the plan's line ${at + 1} is not a copy-plan sense`);
    }
    if (need === "agent") {
      const { candidates } = parsed as Record<string, unknown>;
      if (!Array.isArray(candidates) || candidates.some((candidate) => typeof candidate !== "string")) {
        throw new Error(`the plan's line ${at + 1} is an agent sense whose candidates are not a list of strings`);
      }
    }
    return parsed as unknown as CopySense;
  });
}

/** What became of one answers line. */
export type IngestOutcome = { at: number } & (
  | { kind: "stored"; row: AnswerRow; meaning: GeneratedMeaning }
  | { kind: "held"; row: AnswerRow }
  | { kind: "duplicate"; row: AnswerRow }
  | { kind: "conflict"; row: AnswerRow }
  | { kind: "refused"; row: AnswerRow | undefined; reason: string }
);

/** What ingesting the answers gives: the rows to store, one per key, and what became of every answers line, in the file's order. */
export interface IngestPlan {
  readonly stored: readonly StoredMeaning[];
  readonly outcomes: readonly IngestOutcome[];
}

/** The key an answer is stored under: its headword and definition hash, never its part of speech. */
const keyOfRow = (row: AnswerRow): MeaningKey => ({ headword: row.headword, definitionSha256: row.definitionSha256 });

/** The key as a refusal names it. */
const keyLabel = (row: AnswerRow): string => `${row.headword} (${row.definitionSha256})`;

/**
 * Ingest `answers` against the copy `plan`, the re-read `pages` of their
 * headwords, the meanings `held` in `english_meaning` and `now`, one answer
 * at a time in the file's order. A refused row is stored as nothing; a held
 * key keeps its row; the first valid answer of a key is the one row, and a
 * later answer for it never replaces it.
 */
export function planIngest(
  answers: readonly ReadAnswer[],
  plan: readonly CopySense[],
  pages: readonly MeaningPage[],
  held: ReadonlyMap<string, MeaningRow>,
  now: Date,
): IngestPlan {
  // What the plan says each key is: its agent senses' extract candidates, or the need that answers it another way.
  const agentCandidates = new Map<string, string[]>();
  const otherNeed = new Map<string, CopySense["need"]>();
  for (const sense of plan) {
    const key = keyText({ headword: sense.headword, definitionSha256: sense.definitionSha256 });
    if (sense.need === "agent") {
      const list = agentCandidates.get(key) ?? [];
      for (const candidate of sense.candidates) if (!list.includes(candidate)) list.push(candidate);
      agentCandidates.set(key, list);
    } else if (!otherNeed.has(key)) otherNeed.set(key, sense.need);
  }
  // The re-read pages: which keys are still senses on them, and each headword's unplaced English.
  const pageByHeadword = new Map<string, MeaningPage>();
  const pageKeys = new Set<string>();
  for (const entry of pages) {
    pageByHeadword.set(entry.page.headword, entry);
    for (const sense of entry.senses) pageKeys.add(keyText(keyOf(sense)));
  }
  const candidatesByHeadword = new Map<string, Candidates>();
  const pageCandidatesOf = (entry: MeaningPage): Candidates => {
    const read = candidatesByHeadword.get(entry.page.headword);
    if (read !== undefined) return read;
    const made = Candidates.ofPage(entry.page);
    candidatesByHeadword.set(entry.page.headword, made);
    return made;
  };

  const stored: StoredMeaning[] = [];
  const outcomes: IngestOutcome[] = [];
  // The first valid answer of each key that is not already held, by the English it gave.
  const firstOfKey = new Map<string, string>();
  for (const answer of answers) {
    if (answer.kind === "refused") {
      outcomes.push({ at: answer.at, kind: "refused", row: undefined, reason: answer.reason });
      continue;
    }
    const row = answer.row;
    const key = keyText(keyOfRow(row));
    const refused = (reason: string): IngestOutcome => ({ at: answer.at, kind: "refused", row, reason });
    // A copied row is never made here, and neither is any other origin.
    if (row.origin !== "picked" && row.origin !== "written") {
      outcomes.push(refused(`the origin "${row.origin}" is neither picked nor written`));
      continue;
    }
    // The key must be one the plan sent to the agent, whatever else the plan says about it.
    const extract = agentCandidates.get(key);
    if (extract === undefined) {
      const need = otherNeed.get(key);
      outcomes.push(refused(need === undefined ? `the key ${keyLabel(row)} is not in the plan` : `the key ${keyLabel(row)} is ${need} in the plan, not the agent's`));
      continue;
    }
    // And still a sense on the local dictionary page, whose unplaced English a pick may name.
    const entry = pageByHeadword.get(row.headword);
    if (entry === undefined || !pageKeys.has(key)) {
      outcomes.push(refused(`the key ${keyLabel(row)} is not a sense on the local page`));
      continue;
    }
    // The English and the pick, as `readReply` reads them: its refusal reasons are this step's.
    const candidates = Candidates.of([...pageCandidatesOf(entry).list, ...extract.map((word) => ({ word, labels: [] as string[] }))]);
    const reply = readReply(JSON.stringify({ origin: row.origin, english: row.english }), candidates);
    if (reply.kind === "refused") {
      outcomes.push(refused(reply.reason));
      continue;
    }
    // The answer's provenance: a stale prompt is refused, and so is a time the clock has not reached.
    if (row.promptVersion !== PROMPT_VERSION) {
      outcomes.push(refused(`the answer's prompt version "${row.promptVersion}" is not the current ${PROMPT_VERSION}`));
      continue;
    }
    const time = utcOf(row.generatedAt);
    if (time === undefined) {
      outcomes.push(refused(`the answer's generatedAt "${row.generatedAt}" is not an ISO-8601 UTC time ending Z`));
      continue;
    }
    if (laterThan(time, now)) {
      outcomes.push(refused(`the answer's generatedAt "${row.generatedAt}" is later than now`));
      continue;
    }
    // A key already held keeps its row, whatever this run would say about it.
    if (held.has(key)) {
      outcomes.push({ at: answer.at, kind: "held", row });
      continue;
    }
    // The first valid answer of a key is the one row; a later answer for it never replaces it.
    const first = firstOfKey.get(key);
    if (first !== undefined) {
      outcomes.push({ at: answer.at, kind: first === reply.meaning.english ? "duplicate" : "conflict", row });
      continue;
    }
    firstOfKey.set(key, reply.meaning.english);
    stored.push({ key: keyOfRow(row), meaning: reply.meaning, model: row.model, promptVersion: row.promptVersion, generatedAt: row.generatedAt, batchId: row.runId });
    outcomes.push({ at: answer.at, kind: "stored", row, meaning: reply.meaning });
  }
  return { stored, outcomes };
}

/** An ISO-8601 UTC time as the gate reads it: the whole seconds it falls in, and the digits of its fraction. */
interface UtcTime {
  /** Epoch milliseconds of the time's whole seconds: the fraction never enters it. */
  readonly whole: number;
  /** The fraction's digits — `"0004"` of `.0004` — or `""` when the time names none. */
  readonly fraction: string;
}

/**
 * `text` as an ISO-8601 UTC time ending `Z` — `2026-12-03T12:14:00.000Z`,
 * seconds and fraction optional — or undefined when it is not one, down to
 * its calendar day: a month or day that is no calendar date is not a time.
 * The fraction is kept as written, never rounded into the time: rounding
 * could hide a time just past now behind a shorter one, or move a valid time
 * into the next second.
 */
function utcOf(text: string): UtcTime | undefined {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?Z$/.exec(text);
  if (parts === null) return undefined;
  const [year, month, day, hour, minute, second] = [Number(parts[1]), Number(parts[2]), Number(parts[3]), Number(parts[4]), Number(parts[5]), Number(parts[6] ?? "0")];
  // The calendar check runs on the whole seconds alone, so the fraction can never carry into them.
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  if (date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return undefined;
  return { whole: date.getTime(), fraction: parts[7] === undefined ? "" : parts[7].slice(1) };
}

/**
 * Whether `time` is later than `now`, at the full precision it was written
 * with: once the whole seconds reach now's, the fraction's digits compare
 * against now's own sub-second milliseconds, so `12:00:00.0004Z` is later
 * than `12:00:00.000Z` while `11:00:00.9999Z` is not — rounding either to
 * milliseconds would say the opposite.
 */
function laterThan(time: UtcTime, now: Date): boolean {
  const nowMs = now.getTime();
  if (time.whole > nowMs) return true;
  if (time.whole + 1000 <= nowMs) return false;
  // Now falls inside the time's own second: its fraction decides, digit by digit.
  const width = Math.max(time.fraction.length, 3);
  const nowFraction = String(nowMs - time.whole).padStart(3, "0").padEnd(width, "0");
  return time.fraction.padEnd(width, "0") > nowFraction;
}

/** The report of an ingest: what became of the answers, why each refused row was refused, and each refused row. */
export function ingestLines(ingest: IngestPlan, releaseId: string): string[] {
  const count = (kind: IngestOutcome["kind"]): number => ingest.outcomes.filter((outcome) => outcome.kind === kind).length;
  const refused = ingest.outcomes.filter((outcome): outcome is IngestOutcome & { kind: "refused" } => outcome.kind === "refused");
  const byReason = new Map<string, number>();
  for (const { reason } of refused) byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  return [
    `master ${releaseId}, prompt ${PROMPT_VERSION}`,
    `answers: ${ingest.outcomes.length} line(s): ${count("stored")} stored, ${count("held")} held, ${count("duplicate")} duplicate, ${count("conflict")} conflict, ${refused.length} refused`,
    ...(refused.length === 0 ? [] : ["refused by reason:", ...[...byReason].map(([reason, n]) => `  ${reason}: ${n}`)]),
    ...refused.map(({ at, row, reason }) => `refused line ${at}${row === undefined ? "" : ` (${row.headword} ${row.definitionSha256})`}: ${reason}`),
  ];
}
