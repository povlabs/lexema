// Ranker R0, `r0-1`: orders one tapped span's senses for `/v1/tap` (ADR 0036,
// docs/TAP.md "The ranker"). Pure and deterministic: no I/O, no clock, no model
// beyond the tag the bakkal tagger gave the tapped word.
//
// 1. Part of speech: keep the candidates whose Lexema `pos` allows the tag
//    (`uposOfLexemaPos`, the tagger's own map), and a verb's participle when the
//    tag is ADJ or NOUN (its form-of grammar says `participio`). This sorts
//    homographs such as `sale` (noun) and `sale` (form of `salire`). If none
//    fits, every candidate is kept and the band is at most `low`. A word with no
//    tag of its own (split or merged tagger tokens) is not filtered.
// 2. Order: source order (candidates as the lookup orders them, each one's
//    senses in definition order), with senses carrying a downweighted label
//    moved after the rest (a stable sort). R0 never picks between one lemma's
//    senses on meaning: that is R1's work (phase 2).
// 3. Score and band: see `scoreAt` and `bandOf`. The constants are
//    provisional for phase 1 (Lexema PM, PLAN sign-off item 6) and are recorded
//    in the PR and the bench report.

import { uposOfLexemaPos, type Upos } from "../tagger/upos.js";

/** The ranker version every answer names. */
export const R0_RANKER = "r0-1";

/** `high` from this confidence up. */
export const HIGH_FROM = 0.5;
/**
 * `mid` below `HIGH_FROM` when no more than this many senses are left after
 * the tag filter; `low` with more. Retuned in the speed-fix round (PLAN-PERF,
 * PM item 6): `confidence` only takes 1, 0.55 or 0.1, so a confidence
 * threshold could never give `mid`; two senses left are right 86 % of the time
 * on the test set, three or more about half.
 */
export const MID_MAX_SENSES = 2;
/** The most alternates a `mid` or `low` answer carries. */
export const MAX_ALTERNATES = 3;
/** How much each place down the order lowers a sense's score, of 1. */
export const RANK_STEP = 0.1;
/** The lowest a sense's rank factor goes. */
export const RANK_FLOOR = 0.5;
/** What a downweighted label multiplies a sense's score by. */
export const LABEL_FACTOR = 0.5;

/**
 * Sense labels that move a sense down, as the API returns them: the
 * extraction's English tags and the Italian labels the source writes.
 */
export const DOWNWEIGHTED_LABELS: ReadonlySet<string> = new Set([
  "archaic", "obsolete", "dated", "regional", "dialectal", "figuratively", "figurative", "rare",
  "antico", "arcaico", "obsoleto", "desueto", "regionale", "dialettale", "figurato", "raro",
]);

/** The Italian label of a participle's mood, as the lookup's grammar names it. */
const PARTICIPLE = "participio";

/** One sense of a candidate, as the lookup serves it. */
export interface R0Sense {
  /** The sense's place in its candidate's `definitions`, from 0; null for a candidate with no definition. */
  index: number | null;
  labels: readonly string[];
}

/** One candidate of the span, in the lookup's order. */
export interface R0Candidate<S extends R0Sense = R0Sense> {
  pos: string;
  /** The places of the form the span is, for a candidate reached as a form: `{ mood: "participio", … }`. */
  grammar: readonly Readonly<Record<string, string | undefined>>[];
  /** At least one: a candidate with no definition carries one sense with a null index. */
  senses: readonly S[];
}

export type Band = "single" | "high" | "mid" | "low";

/** One sense in R0's order, with its score. */
export interface RankedSense<C, S> {
  candidate: C;
  sense: S;
  score: number;
}

/** What R0 answers for one span. */
export interface R0Ranking<C, S> {
  pick: RankedSense<C, S>;
  /** Up to `MAX_ALTERNATES`, ranked; empty unless the band is `mid` or `low`. */
  alternates: RankedSense<C, S>[];
  /** From the margin between the top two scores, two decimals, 0 to 1. Uncalibrated. */
  confidence: number;
  band: Band;
  /** How the tag was used: it kept some candidates, it fitted none, or there was none. */
  filter: "tag" | "no-fit" | "no-tag";
  /** Senses left after the filter. */
  considered: number;
}

/** Whether a candidate's part of speech, or its participle, fits the tag. */
export function fitsTag(candidate: R0Candidate, tag: Upos): boolean {
  if (uposOfLexemaPos(candidate.pos).includes(tag)) return true;
  return candidate.pos === "verb" && (tag === "ADJ" || tag === "NOUN") && candidate.grammar.some((place) => place.mood === PARTICIPLE);
}

/** Whether a sense carries a label that moves it down. */
export const isDownweighted = (sense: R0Sense): boolean => sense.labels.some((label) => DOWNWEIGHTED_LABELS.has(label));

/**
 * A sense's score at its place in the order: a rank factor that falls by
 * `RANK_STEP` a place down to `RANK_FLOOR`, times `LABEL_FACTOR` for a
 * downweighted label. Labelled senses come last, so the score never rises
 * down the order.
 */
export function scoreAt(place: number, downweighted: boolean): number {
  const rank = Math.max(RANK_FLOOR, 1 - RANK_STEP * place);
  return downweighted ? rank * LABEL_FACTOR : rank;
}

/** Two decimals, so the band is read off the number the answer shows. */
const twoDecimals = (value: number): number => Math.round(value * 100) / 100;

/** The band of an answer with this many senses left and this confidence. */
export function bandOf(senses: number, confidence: number): Band {
  if (senses === 1) return "single";
  if (confidence >= HIGH_FROM) return "high";
  if (senses <= MID_MAX_SENSES) return "mid";
  return "low";
}

/** Lower a band to `low` at most. */
const capped = (band: Band): Band => (band === "single" ? "single" : "low");

/** R0's ranking of a span's candidates for the tapped word's tag (none when the word has no tag of its own). */
export function rankR0<C extends R0Candidate>(candidates: readonly [C, ...C[]], tag: Upos | undefined): R0Ranking<C, C["senses"][number]> {
  type S = C["senses"][number];
  const fitting = tag === undefined ? [] : candidates.filter((candidate) => fitsTag(candidate, tag));
  const filter = tag === undefined ? "no-tag" : fitting.length === 0 ? "no-fit" : "tag";
  const kept = filter === "tag" ? fitting : candidates;
  const inOrder = kept.flatMap((candidate) => candidate.senses.map((sense) => ({ candidate, sense, down: isDownweighted(sense) })));
  const ordered = [...inOrder.filter((entry) => !entry.down), ...inOrder.filter((entry) => entry.down)];
  const ranked: RankedSense<C, S>[] = ordered.map(({ candidate, sense, down }, place) => ({ candidate, sense, score: scoreAt(place, down) }));
  const [pick, second] = ranked;
  const confidence = second === undefined ? 1 : twoDecimals(Math.min(1, Math.max(0, (pick.score - second.score) / pick.score)));
  const band = filter === "no-fit" ? capped(bandOf(ranked.length, confidence)) : bandOf(ranked.length, confidence);
  const alternates = band === "mid" || band === "low" ? ranked.slice(1, 1 + MAX_ALTERNATES) : [];
  return { pick, alternates, confidence, band, filter, considered: ranked.length };
}
