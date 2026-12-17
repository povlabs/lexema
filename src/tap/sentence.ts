// One tapped sentence as the words a reader can tap (lexema-tap-p1, docs/TAP.md).
// Ported from lisvo `app/lib/passage.ts` at `6a9e242`, so the server cuts a
// sentence into words exactly as lisvo does, and the tagger port
// (src/tagger/taggerTokens.ts) reads the same `Passage`. Added here: each word's
// UTF-16 `start` and `end` in the text, which `/v1/tap`'s `offset` and `span` count in.

/** One word of a text: where it is, how it is written, and the key Lexema looks it up by. */
export type WordToken = {
  /** The word's place among the text's words, from 0. */
  at: number;
  /** As the text writes it. */
  text: string;
  /** Lexema's own query key: NFC, curly apostrophes folded, lower case (it-IT). */
  key: string;
  /** Which sentence of the text it is in, from 0. */
  sentence: number;
  /** Where the word starts in the text, in UTF-16 code units. */
  start: number;
  /** Where the word ends in the text (exclusive), in UTF-16 code units. */
  end: number;
};

/** A run of a chunk: a word, or the punctuation beside it. */
export type Piece = { text: string; word?: WordToken };

/** Marks that end a sentence: no multi-word headword spans them. */
const SENTENCE_END = /[.!?;:]/;
const WORD = /([\p{L}'’]+)/u;
/** The same word rule, to find each word's place in the text. */
const WORDS = /[\p{L}'’]+/gu;

/** The key Lexema reads a query by (lexema `normalizeItalianExact`). */
export function wordKey(text: string): string {
  return text.normalize("NFC").replace(/’/g, "'").toLocaleLowerCase("it-IT");
}

export class Passage {
  /** The text at its spaces; a chunk never wraps inside itself, so a comma stays with its word. */
  readonly chunks: readonly (readonly Piece[])[];
  readonly words: readonly WordToken[];

  private constructor(chunks: Piece[][], words: WordToken[]) {
    this.chunks = chunks;
    this.words = words;
  }

  static of(text: string): Passage {
    const places = [...text.matchAll(WORDS)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
    const words: WordToken[] = [];
    let sentence = 0;
    const chunks = text
      .split(/\s+/)
      .filter(Boolean)
      .map((chunk) =>
        chunk
          .split(WORD)
          .filter(Boolean)
          .map((part): Piece => {
            if (!WORD.test(part)) {
              if (SENTENCE_END.test(part)) sentence++;
              return { text: part };
            }
            const place = places[words.length];
            const word = { at: words.length, text: part, key: wordKey(part), sentence, start: place.start, end: place.end };
            words.push(word);
            return { text: part, word };
          }),
      );
    return new Passage(chunks, words);
  }

  wordAt(at: number): WordToken | undefined {
    return Number.isInteger(at) ? this.words[at] : undefined;
  }

  /** The word that starts at a UTF-16 offset of the text, or none. */
  wordStartingAt(offset: number): WordToken | undefined {
    return this.words.find((word) => word.start === offset);
  }

  /** Every word's key once, in reading order. */
  distinctKeys(): string[] {
    return [...new Set(this.words.map((word) => word.key))];
  }

  /** The words of one sentence, in reading order. */
  sentenceOf(word: WordToken): readonly WordToken[] {
    return this.words.filter((other) => other.sentence === word.sentence);
  }

  /** Whether the query's words follow each other somewhere in the text: a tapped word may only re-read what its text holds. */
  contains(query: string): boolean {
    const keys = query.split(" ").map(wordKey);
    return this.words.some(
      (word, i) => keys.every((key, k) => this.words[i + k]?.key === key && this.words[i + k].sentence === word.sentence),
    );
  }
}
