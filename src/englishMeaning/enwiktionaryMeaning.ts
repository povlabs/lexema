// Rule `enwiktionary-meaning/v2` (ADR 0038, #933): which senses that lack
// English take a *copied* meaning from the pinned extract of English
// Wiktionary's Italian entries (src/englishMeaning/enwiktionaryExtract.ts),
// which are offered its English as candidates, and which stay on pick-or-write.
//
// It matches by the exact headword spelling and the same part-of-speech code,
// reads only non-form-of Lexema senses and only English senses with a real
// gloss, and tiers each word-and-POS group:
//
//   A   one Italian sense, one English sense: copy.
//   B2  the same number, two or more, and each Italian gloss shares a word of
//       four or more letters with the Italian synonyms or links of the English
//       sense in the same position, and that pairing also beats every crossed
//       pairing (no crossed pairing shares more words): copy that pairing.
//   B1  the same number with no such corroboration, or whose pairing a crossed
//       one beats; C one Italian, several
//       English; D several Italian, one English; E unequal counts of two or
//       more: copy nothing, offer the English as candidates.
//   none  no real English entry at that word and part of speech: nothing.
//
// A copied gloss is cleaned (trailing `(…)` taken off, trimmed) and copied only
// when it is non-empty and within MAX_ENGLISH; a candidate likewise. This
// module is pure: it reads no file and no database. Changing what it decides
// is a new rule version and its own issue.

import { MAX_ENGLISH, type MeaningSense } from "./englishMeaning.js";

export const RULE_VERSION = "enwiktionary-meaning/v2";

/** One English sense of the extract that carries a real gloss, as the rule reads it. */
export interface EnglishSense {
  /** The sense's own gloss: the last of its `glosses`, the ones before it being its parents'. */
  readonly gloss: string;
  /** Its `synonyms[].word` and the text of its `links`, which the B2 test reads. */
  readonly corroborators: readonly string[];
}

const FORM_TAGS = new Set(["form-of", "alt-of", "no-gloss"]);

interface RawSense {
  glosses?: unknown;
  tags?: unknown;
  form_of?: unknown;
  alt_of?: unknown;
  synonyms?: unknown;
  links?: unknown;
}

/**
 * The sense of an extract record as the rule reads it, or null when it has no
 * real gloss: no gloss, a form-of or alt-of sense (by tag or by field), a
 * `no-gloss` sense, or one the extraction marked with an `error-…` tag.
 */
export function realSenseOf(raw: RawSense): EnglishSense | null {
  const glosses = Array.isArray(raw.glosses) ? raw.glosses.filter((gloss): gloss is string => typeof gloss === "string") : [];
  if (glosses.length === 0) return null;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [];
  if (tags.some((tag) => FORM_TAGS.has(tag) || tag.startsWith("error-"))) return null;
  if (raw.form_of !== undefined || raw.alt_of !== undefined) return null;
  const synonyms = Array.isArray(raw.synonyms) ? raw.synonyms.flatMap((entry) => (typeof entry?.word === "string" ? [entry.word as string] : [])) : [];
  const links = Array.isArray(raw.links) ? raw.links.flatMap((link) => (Array.isArray(link) && typeof link[0] === "string" ? [link[0] as string] : [])) : [];
  return { gloss: glosses[glosses.length - 1], corroborators: [...synonyms, ...links] };
}

/** The extract's key for a word and part of speech. */
export const entryKey = (word: string, pos: string): string => `${word}\u0000${pos}`;

/**
 * The real senses of one record, added to `into` under its word and part of
 * speech. A sense whose gloss repeats one already there for that key (two
 * etymologies giving the same sense) is kept once.
 */
export function addRecord(into: Map<string, EnglishSense[]>, record: unknown): void {
  if (typeof record !== "object" || record === null) return;
  const { word, pos, lang_code: lang, senses } = record as { word?: unknown; pos?: unknown; lang_code?: unknown; senses?: unknown };
  if (lang !== "it" || typeof word !== "string" || typeof pos !== "string") return;
  const key = entryKey(word, pos);
  const list = into.get(key) ?? [];
  for (const raw of Array.isArray(senses) ? senses : []) {
    const sense = realSenseOf(raw as RawSense);
    if (sense !== null && !list.some((held) => held.gloss === sense.gloss)) list.push(sense);
  }
  into.set(key, list);
}

/**
 * A gloss with its trailing parentheticals taken off, nested ones included,
 * and trimmed. A trailing `(…)` is read by a balanced scan from the end, and
 * taken off again and again until nothing trailing is left; parentheses that
 * do not balance are left alone, and a gloss that is all parenthetical cleans
 * to the empty string, which no meaning may carry. The raw line is never
 * edited.
 */
export function cleanGloss(gloss: string): string {
  let text = gloss.trim();
  for (;;) {
    const next = withoutTrailingParenthetical(text);
    if (next === text) return text;
    text = next.trim();
  }
}

/**
 * `text` without its trailing parenthetical, or `text` itself when it does not
 * end in one or the parentheses of the whole string do not balance. The scan
 * walks the whole string from the end, remembers the rightmost cut where a
 * `(…)` closes against the end, and returns the text unchanged when an
 * unmatched `(` has driven the depth negative or an unmatched `)` leaves it
 * above zero: `tool (used (rarely)` keeps its open parenthesis.
 */
function withoutTrailingParenthetical(text: string): string {
  if (!text.endsWith(")")) return text;
  let depth = 0;
  let cut = -1;
  for (let at = text.length - 1; at >= 0; at -= 1) {
    if (text[at] === ")") depth += 1;
    else if (text[at] === "(") {
      depth -= 1;
      if (depth < 0) return text;
      if (depth === 0 && cut < 0) cut = at;
    }
  }
  return depth === 0 && cut >= 0 ? text.slice(0, cut) : text;
}

/** A cleaned gloss that a meaning may carry: non-empty, within MAX_ENGLISH, one line. */
const fits = (text: string): boolean => text !== "" && text.length <= MAX_ENGLISH && !/[\n\r]/.test(text);

/** The words of four or more letters in `text`, lower-cased. */
export const longWords = (text: string): Set<string> => new Set(text.toLowerCase().match(/\p{L}{4,}/gu) ?? []);

/** How many words of four or more letters the Italian gloss and the English sense's synonyms and links share. */
export const sharedWords = (italian: string, english: EnglishSense): number => {
  const theirs = new Set(english.corroborators.flatMap((text) => [...longWords(text)]));
  return [...longWords(italian)].filter((word) => theirs.has(word)).length;
};

/**
 * Whether the pairing by position is corroborated and beats every crossed
 * pairing: each Italian gloss shares at least one word with its own English
 * sense, and no other English sense shares more with that gloss, and no other
 * Italian gloss shares more with that English sense (ADR 0038 rule 5, B2;
 * Huey, 2026-12-02 23:49). Beating is "at least as many", as in the PM's
 * proxy script (`coverage.py`): a crossed pairing that shares more words
 * rejects the pairing, one that ties does not.
 */
export function pairsClearly(italian: readonly MeaningSense[], english: readonly EnglishSense[]): boolean {
  const score = italian.map((sense) => english.map((other) => sharedWords(sense.definition.text, other)));
  return italian.every((_, at) => {
    const own = score[at][at];
    return own > 0 && english.every((_, other) => other === at || (own >= score[at][other] && own >= score[other][at]));
  });
}

export type Tier = "A" | "B2" | "B1" | "C" | "D" | "E" | "none";

/** The tier of one word-and-POS group: its Italian senses, in page order, and the extract's real senses for it. */
export function tierOf(italian: readonly MeaningSense[], english: readonly EnglishSense[]): Tier {
  const l = italian.length;
  const e = english.length;
  if (e === 0) return "none";
  if (l === 1 && e === 1) return "A";
  if (l === e) return pairsClearly(italian, english) ? "B2" : "B1";
  if (l === 1) return "C";
  if (e === 1) return "D";
  return "E";
}

/** What the rule gives one sense. */
export type ExtractNeed =
  | { kind: "copy"; tier: "A" | "B2"; english: string }
  | { kind: "candidates"; tier: Tier; candidates: readonly string[] };

/** The Italian section of the en.wiktionary page of `word`: the page URL with its `#Italian` anchor, no revision (Huey, 2026-12-02, ADR 0038 rule 7). */
export const pageUrlOf = (word: string): string => `https://en.wiktionary.org/wiki/${encodeURIComponent(word.replaceAll(" ", "_"))}#Italian`;

/**
 * What the rule gives each sense of one word-and-POS group, by its place in
 * `italian`. A clear match whose cleaned gloss does not fit is not copied and
 * has no candidate; every other tier is offered each distinct cleaned gloss
 * that fits, in extract order.
 */
export function needsOf(italian: readonly MeaningSense[], english: readonly EnglishSense[]): { tier: Tier; needs: ExtractNeed[] } {
  const tier = tierOf(italian, english);
  if (tier === "A" || tier === "B2") {
    return {
      tier,
      needs: italian.map((_, at) => {
        const text = cleanGloss(english[at].gloss);
        return fits(text) ? { kind: "copy", tier, english: text } : { kind: "candidates", tier, candidates: [] };
      }),
    };
  }
  const candidates = [...new Set(english.map((sense) => cleanGloss(sense.gloss)).filter(fits))];
  return { tier, needs: italian.map(() => ({ kind: "candidates", tier, candidates })) };
}
