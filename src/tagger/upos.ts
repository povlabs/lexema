// Ported from lisvo `app/lib/tagger/upos.ts` at `6a9e242`.
/**
 * The Universal Dependencies part-of-speech tags, and the one way a Lexema `pos` code
 * becomes a set of them. The training tool and the app both build a token's set here.
 */

/** The 17 UPOS tags of Universal Dependencies v2. */
export const UPOS_TAGS = [
  "ADJ", "ADP", "ADV", "AUX", "CCONJ", "DET", "INTJ", "NOUN", "NUM",
  "PART", "PRON", "PROPN", "PUNCT", "SCONJ", "SYM", "VERB", "X",
] as const;

export type Upos = (typeof UPOS_TAGS)[number];

const UPOS_SET: ReadonlySet<string> = new Set(UPOS_TAGS);

export function isUpos(tag: string): tag is Upos {
  return UPOS_SET.has(tag);
}

/**
 * The wide map: it adds the UD Italian readings Wiktionary does not write down.
 * Wiktionary calls `questo`, `ogni` and ordinals adjectives, and UD tags them DET or NUM.
 * Every code not listed (`phrase`, `abbrev`, `prefix`, …) says nothing about a tag.
 */
const WIDE: Readonly<Record<string, readonly Upos[]>> = {
  noun: ["NOUN"],
  verb: ["VERB", "AUX"],
  adj: ["ADJ", "DET", "NUM"],
  adv: ["ADV"],
  name: ["PROPN"],
  prep: ["ADP"],
  article: ["DET"],
  pron: ["PRON", "DET"],
  conj: ["CCONJ", "SCONJ"],
  num: ["NUM"],
  intj: ["INTJ"],
  symbol: ["SYM"],
};

/** The UPOS tags a Lexema `pos` code allows: `verb` is VERB or AUX, `phrase` is none. */
export function uposOfLexemaPos(pos: string): readonly Upos[] {
  return Object.hasOwn(WIDE, pos) ? WIDE[pos] : [];
}

/**
 * How a reading's Lexema `pos` fits a tag. `exact`: the tag is the code's own, the first
 * the wide map lists, with VERB and AUX as one. `wide`: a tag the wide map adds, such as
 * DET for `pron`. So a DET token fits the article exactly and the pronoun only widely.
 */
export type Fit = "exact" | "wide" | "none";

export function fitOf(pos: string, tag: Upos): Fit {
  const tags = uposOfLexemaPos(pos);
  if (tags[0] === tag || (pos === "verb" && tag === "AUX")) return "exact";
  return tags.includes(tag) ? "wide" : "none";
}

/**
 * The UPOS tags the dictionary allows one token, built only from Lexema `pos` codes.
 * Empty when the dictionary has no word reading for it.
 */
export class PosSet {
  static readonly EMPTY = new PosSet([]);

  /** Sorted, without repeats. */
  readonly tags: readonly Upos[];

  private constructor(tags: readonly Upos[]) {
    this.tags = tags;
  }

  /** The union of what each code allows: `["noun", "verb"]` is NOUN, VERB or AUX. */
  static ofLexemaPos(codes: Iterable<string>): PosSet {
    const tags = new Set<Upos>();
    for (const code of codes) for (const tag of uposOfLexemaPos(code)) tags.add(tag);
    return tags.size === 0 ? PosSet.EMPTY : new PosSet([...tags].sort());
  }

  /** The set the app builds for a word: what the `pos` of each reading Lexema returned allows. */
  static ofReadings(readings: Iterable<{ readonly pos: string }>): PosSet {
    return PosSet.ofLexemaPos([...readings].map((reading) => reading.pos));
  }

  get isEmpty(): boolean {
    return this.tags.length === 0;
  }

  /**
   * The set as the tagger reads it for `form`: a capitalised form may also be a name.
   * Undefined for a form with no letter, or one the dictionary gives no tag.
   */
  signatureOf(form: string): string | undefined {
    if (this.isEmpty || !/\p{L}/u.test(form)) return undefined;
    if (!/^\p{Lu}/u.test(form) || this.tags.includes("PROPN")) return this.tags.join("/");
    return [...this.tags, "PROPN" as const].sort().join("/");
  }
}
