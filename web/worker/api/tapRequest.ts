// What `POST /v1/tap` reads from its body, before any lookup (docs/TAP.md
// "Request", lexema-tap-p1 PLAN step 2). A body it cannot read is a 400 and
// costs nothing (./answer.ts `refused`). Phase 1 answers one mode, it→it; the
// other modes ADR 0036 names answer 400 `unsupported_mode` until their phase.

import { MAX_QUERY_LENGTH } from "@lexema/lookup/lookup.ts";
import { normalizeItalianExact } from "@lexema/italian/normalize.ts";
import { Passage, type WordToken } from "@lexema/tap/sentence.ts";

/** The longest sentence a tap takes, in UTF-16 code units. */
export const MAX_SENTENCE_LENGTH = 1000;

/** The modes ADR 0036 names, as `source→gloss`; only it→it is built (phase 1). */
const LANGUAGES = new Set(["it", "en"]);

/** A tap the endpoint can answer: the sentence cut into words, and the word at `offset`. */
export interface TapRequest {
  sentence: string;
  offset: number;
  passage: Passage;
  tapped: WordToken;
  mode: { source: "it"; gloss: "it" };
  all: boolean;
}

export type TapReading = { ok: true; request: TapRequest } | { ok: false; code: "invalid_body" | "unsupported_mode"; message: string };

const SHAPE = 'Send a JSON object {"sentence": "...", "offset": 0, "source": "it", "gloss": "it"}, with "word" and "all" optional.';

const refusal = (message: string, code: "invalid_body" | "unsupported_mode" = "invalid_body"): TapReading => ({ ok: false, code, message });

/** Whether a UTF-16 offset falls between the two halves of a surrogate pair. */
function insidePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const at = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff;
}

/** Read a tap's JSON body (already parsed). */
export function readTap(body: unknown): TapReading {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refusal(SHAPE);
  const { sentence, offset, word, source, gloss, all } = body as Record<string, unknown>;
  if (typeof sentence !== "string" || sentence.trim() === "") return refusal(`sentence is missing or empty. ${SHAPE}`);
  if (sentence.length > MAX_SENTENCE_LENGTH) return refusal(`sentence is ${sentence.length} UTF-16 code units long; the limit is ${MAX_SENTENCE_LENGTH}.`);
  if (typeof offset !== "number" || !Number.isSafeInteger(offset)) return refusal(`offset is not a whole number. ${SHAPE}`);
  if (offset < 0 || offset >= sentence.length) return refusal(`offset ${offset} is outside the sentence, which is ${sentence.length} UTF-16 code units long.`);
  if (insidePair(sentence, offset)) return refusal(`offset ${offset} falls inside a character (a surrogate pair). Count offsets in UTF-16 code units.`);
  if (word !== undefined && typeof word !== "string") return refusal("word is not a string.");
  if (all !== undefined && typeof all !== "boolean") return refusal("all is not true or false.");
  if (typeof source !== "string" || typeof gloss !== "string") return refusal(`source and gloss are required. ${SHAPE}`);
  if (!LANGUAGES.has(source) || !LANGUAGES.has(gloss)) return refusal(`There is no mode ${source}→${gloss}. Send source "it" and gloss "it".`);
  if (source !== "it" || gloss !== "it") return refusal(`The ${source}→${gloss} mode is not built yet; only it→it is.`, "unsupported_mode");
  const passage = Passage.of(sentence);
  const tapped = passage.wordStartingAt(offset);
  if (tapped === undefined) return refusal(`No word starts at offset ${offset}. Send the UTF-16 offset of the first letter of the tapped word.`);
  if (tapped.text.length > MAX_QUERY_LENGTH) return refusal(`The word at offset ${offset} is longer than ${MAX_QUERY_LENGTH} characters.`);
  if (word !== undefined && normalizeItalianExact(word) !== normalizeItalianExact(tapped.text)) {
    return refusal(`word does not match the word at offset ${offset}.`);
  }
  return { ok: true, request: { sentence, offset, passage, tapped, mode: { source: "it", gloss: "it" }, all: all === true } };
}
