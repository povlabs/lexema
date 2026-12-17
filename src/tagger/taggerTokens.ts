// Ported from lisvo `app/lib/tagger/taggerTokens.ts` at `6a9e242`.
/**
 * A Passage read as the tagger's tokens: UD syntactic words and punctuation. A second
 * view over the same text, so `Passage` keeps the words a learner taps, unchanged.
 */

import type { Passage, WordToken } from "../tap/sentence.js";
import { foldApostrophes, syntacticWords, type Place } from "./syntacticWords.js";

/** A run of a Passage chunk that is not a word: `,`, `.)`, `2,5`. */
export type PunctuationPiece = { chunk: number; piece: number; text: string };

/** The one Passage word, or punctuation piece, a tagger token comes from. */
export type TokenSource = { kind: "word"; word: WordToken } | { kind: "punctuation"; piece: PunctuationPiece };

/** One UD syntactic word or punctuation mark, the unit the tagger tags. */
export type TaggerToken = {
  /** The token's place among the passage's tagger tokens, from 0. */
  at: number;
  /** What the tagger reads: `di` and `la` for `della`, straight apostrophes. */
  form: string;
  from: TokenSource;
};

type Several = readonly [TaggerToken, TaggerToken, ...TaggerToken[]];

/**
 * How one Passage word reads as tagger tokens. Only a `whole` word has a tag of its own;
 * a reading picker falls back for the other two.
 */
export type WordTokens =
  /** The word is one tagger token: `treno`. */
  | { kind: "whole"; word: WordToken; token: TaggerToken }
  /** The word is several tagger tokens: `della` is `di` + `la`. */
  | { kind: "split"; word: WordToken; tokens: Several }
  /** The word shares its tagger tokens with the Passage words beside it: `S.p.A.`, `nord-atlantica`. */
  | { kind: "merged"; word: WordToken; tokens: readonly [TaggerToken, ...TaggerToken[]]; with: readonly WordToken[] };

/** A Passage piece with its place in the passage's text, chunks joined by one space. */
type Placed = { start: number; end: number; chunk: number; piece: number; text: string; word?: WordToken };

/** Kept whole with their periods: `n. 42`, `artt. 20`, `ecc.)`, `S.p.A.`. */
const ABBREVIATIONS = ["S.p.A.", "S.r.l.", "artt.", "art.", "nn.", "n.", "ecc.", "pagg.", "pag.", "cfr.", "es.", "sig.", "dott.", "prof.", "vol."];
const escape = (text: string) => text.replace(/\./g, "\\.");

/** One tagger token's text, tried in this order at each place of the passage. */
const UNIT = new RegExp(
  [
    `(?<abbreviation>(?:${ABBREVIATIONS.map(escape).join("|")})(?=$|\\s|[)\\]},;:!?»"”]))`,
    // `1 103` (a space between thousands), `2,5`, `1.000`, `2021-2027`.
    `(?<number>\\d{1,3}(?: \\d{3})+(?:,\\d+)?(?!\\d)|\\d+(?:[.,]\\d+)*(?:-\\d+)?)`,
    // The word pattern of `Passage`, joined across hyphens the way UD writes `nord-atlantica`.
    `(?<word>[\\p{L}'’]+(?:-[\\p{L}'’]+)*)`,
    `(?<mark>\\.{2,}|\\S)`,
  ].join("|"),
  "iuy",
);

/** A tagger token that ends a sentence. */
const SENTENCE_END = /^(?:[.!?;…]|\.{2,})$/u;
/** A closing quote or bracket, which stays with the sentence it closes. */
const CLOSER = /^[)\]}»"”’]$/u;
/** A mark after which a sentence starts, beside a sentence's end: `:`, an opening quote or bracket. */
const SENTENCE_OPENER = /^[:([{«“"]$/u;

/** Words after which an imperative can open a clause: `Prendila e portala`. */
const CLAUSE_OPENER = /^(?:e|o|ma|poi)$/iu;

export class TaggerTokens {
  readonly tokens: readonly TaggerToken[];
  /** In the order of `passage.words`: how each word reads as tagger tokens. */
  readonly words: readonly WordTokens[];

  private constructor(tokens: TaggerToken[], words: WordTokens[]) {
    this.tokens = tokens;
    this.words = words;
  }

  static of(passage: Passage): TaggerTokens {
    const { text, pieces } = placed(passage);
    const tokens: TaggerToken[] = [];
    const words: WordTokens[] = [];
    for (let at = 0; at < text.length; ) {
      UNIT.lastIndex = at;
      const match = UNIT.exec(text);
      if (!match) {
        at++; // a space between chunks
        continue;
      }
      at = UNIT.lastIndex;
      const covered = pieces.filter((p) => p.start < at && p.end > match.index);
      const from = source(covered);
      const forms = match.groups?.word
        ? syntacticWords(match[0], placeAfter(tokens))
        : [foldApostrophes(match[0])];
      const made = forms.map((form, i): TaggerToken => ({ at: tokens.length + i, form, from }));
      tokens.push(...made);
      const own = covered.flatMap((p) => (p.word ? [p.word] : []));
      for (const word of own) words.push(wordTokens(word, made, own));
    }
    return new TaggerTokens(tokens, words);
  }

  /**
   * The tokens cut into sentences, the unit the tagger reads at once. A sentence ends
   * after `.`, `!`, `?`, `;` or `...`, and after any closing quote or bracket that follows.
   */
  sentences(): (readonly TaggerToken[])[] {
    const sentences: TaggerToken[][] = [];
    let current: TaggerToken[] = [];
    let ending = false;
    for (const token of this.tokens) {
      if (ending && !SENTENCE_END.test(token.form) && !CLOSER.test(token.form)) {
        sentences.push(current);
        current = [];
        ending = false;
      }
      current.push(token);
      if (SENTENCE_END.test(token.form)) ending = true;
    }
    if (current.length > 0) sentences.push(current);
    return sentences;
  }

  /** How the word at `at` in the passage reads as tagger tokens. */
  forWord(at: number): WordTokens | undefined {
    return Number.isInteger(at) ? this.words[at] : undefined;
  }
}

/** The passage's chunks joined by one space, each piece at its place in that text. */
function placed(passage: Passage): { text: string; pieces: Placed[] } {
  const pieces: Placed[] = [];
  let text = "";
  passage.chunks.forEach((chunk, c) => {
    if (c > 0) text += " ";
    chunk.forEach((piece, p) => {
      pieces.push({ start: text.length, end: text.length + piece.text.length, chunk: c, piece: p, text: piece.text, word: piece.word });
      text += piece.text;
    });
  });
  return { text, pieces };
}

/** A token comes from the first word it covers, or else from the first punctuation piece. */
function source(covered: Placed[]): TokenSource {
  const word = covered.find((p) => p.word)?.word;
  if (word) return { kind: "word", word };
  const [{ chunk, piece, text }] = covered;
  return { kind: "punctuation", piece: { chunk, piece, text } };
}

function wordTokens(word: WordToken, made: TaggerToken[], own: WordToken[]): WordTokens {
  const [first, ...rest] = made;
  if (own.length > 1) return { kind: "merged", word, tokens: [first, ...rest], with: own.filter((w) => w !== word) };
  const [second, ...more] = rest;
  return second ? { kind: "split", word, tokens: [first, second, ...more] } : { kind: "whole", word, token: first };
}

/**
 * Where the word after `tokens` stands. A sentence starts the passage, and follows a
 * sentence's end (with any closing quote or bracket after it), a colon or an opener.
 */
function placeAfter(tokens: readonly TaggerToken[]): Place {
  const previous = tokens.at(-1);
  if (!previous || SENTENCE_OPENER.test(previous.form)) return "sentence-start";
  let end = tokens.length - 1;
  while (end >= 0 && CLOSER.test(tokens[end].form)) end--;
  if (end < 0 || SENTENCE_END.test(tokens[end].form)) return "sentence-start";
  if (!/[\p{L}\p{N}]/u.test(previous.form) || CLAUSE_OPENER.test(previous.form)) return "clause-start";
  return "inside";
}
