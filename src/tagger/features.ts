// Ported from lisvo `app/lib/tagger/features.ts` at `6a9e242`.
/**
 * What the tagger reads around one token: the spike's model (e) features, the word and
 * its neighbours plus the lexicon signatures, with a capital at the start of a sentence or
 * list item kept apart. Training and tagging read the same features.
 */

import type { PosSet } from "./upos.js";

/** One token the tagger reads: its form and the tags the dictionary allows it. */
export type LexiconToken = { form: string; pos: PosSet };

const START = ["-START-", "-START2-"] as const;
const END = ["-END-", "-END2-"] as const;
/** The signature of a token the dictionary says nothing about. */
const NO_SIGNATURE = "?";

/** The form a word feature reads: lower case, with numbers and hyphenated words folded. */
export function normalize(form: string): string {
  if (/^\d{4}$/.test(form)) return "!YEAR";
  if (/^\d/.test(form)) return "!DIGITS";
  if (form.includes("-") && form[0] !== "-") return "!HYPHEN";
  if (/^https?:|^www\./i.test(form)) return "!URL";
  if (/^@\w/.test(form)) return "!MENTION";
  if (/^#\w/.test(form)) return "!HASHTAG";
  return form.toLowerCase();
}

/** A mark that opens a list item, such as the dash in "Regione Campania – Rimodulazione". */
const LIST_MARK = /^[-–—•*:;]$/u;

/**
 * The form's shape. A capital that opens a sentence or a list item is `Cap-start`: there
 * it says little about a name, so it is kept apart from a capital mid-sentence
 * (reports/2026-10-09-tagger-context-features.md).
 */
function shape(form: string, opensItem: boolean): string {
  if (/^\p{Lu}/u.test(form)) {
    if (/^\p{Lu}+$/u.test(form) && form.length > 1) return "UPPER";
    return opensItem ? "Cap-start" : "Cap";
  }
  if (/^\p{P}+$/u.test(form)) return "punct";
  return "low";
}

/**
 * The name of each kind of feature, the first part of every feature string
 * (`i suf3 are`). A model's weights are keyed only on these.
 */
export const FEATURE_TEMPLATES = [
  "bias", "i suf2", "i suf3", "i suf4", "i pre1", "i shape", "i-1 tag", "i-2 tag", "i-1 tag+i-2 tag",
  "i word", "i-1 tag+i word", "i-1 word", "i-1 suf3", "i-2 word", "i+1 word", "i+1 suf3", "i+2 word",
  "i word+i+1 word", "i-1 tag+i+1 word", "i lex", "i-1 tag+i lex", "i lexhas", "i-1 lex", "i+1 lex",
  "i lex+i+1 lex",
] as const;

export type FeatureTemplate = (typeof FEATURE_TEMPLATES)[number];

/** One sentence, padded two places each side so every token has neighbours to read. */
export class SentenceContext {
  /** Each token's normalized form, padded. Token `i` is at `i + START.length`. */
  private readonly normalized: readonly string[];
  private readonly forms: readonly string[];
  private readonly signatures: readonly string[];

  constructor(tokens: readonly LexiconToken[]) {
    this.forms = [...START, ...tokens.map((t) => t.form), ...END];
    this.normalized = [...START, ...tokens.map((t) => normalize(t.form)), ...END];
    this.signatures = [...START, ...tokens.map((t) => t.pos.signatureOf(t.form) ?? NO_SIGNATURE), ...END];
  }

  /** The normalized form of token `i`: the word the tag dictionary is keyed on. */
  word(i: number): string {
    return this.normalized[i + START.length];
  }

  /** The features of token `i`, given the two tags chosen before it. */
  features(i: number, previous: string, beforePrevious: string): string[] {
    const j = i + START.length;
    const word = this.normalized[j];
    const signature = this.signatures[j];
    const features: string[] = [];
    const add = (template: FeatureTemplate, ...values: string[]) => features.push([template, ...values].join(" "));
    add("bias");
    add("i suf2", word.slice(-2));
    add("i suf3", word.slice(-3));
    add("i suf4", word.slice(-4));
    add("i pre1", word[0]);
    add("i shape", shape(this.forms[j], i === 0 || LIST_MARK.test(this.forms[j - 1])));
    add("i-1 tag", previous);
    add("i-2 tag", beforePrevious);
    add("i-1 tag+i-2 tag", previous, beforePrevious);
    add("i word", word);
    add("i-1 tag+i word", previous, word);
    add("i-1 word", this.normalized[j - 1]);
    add("i-1 suf3", this.normalized[j - 1].slice(-3));
    add("i-2 word", this.normalized[j - 2]);
    add("i+1 word", this.normalized[j + 1]);
    add("i+1 suf3", this.normalized[j + 1].slice(-3));
    add("i+2 word", this.normalized[j + 2]);
    add("i word+i+1 word", word, this.normalized[j + 1]);
    add("i-1 tag+i+1 word", previous, this.normalized[j + 1]);
    add("i lex", signature);
    add("i-1 tag+i lex", previous, signature);
    if (signature !== NO_SIGNATURE) for (const tag of signature.split("/")) add("i lexhas", tag);
    add("i-1 lex", this.signatures[j - 1]);
    add("i+1 lex", this.signatures[j + 1]);
    add("i lex+i+1 lex", signature, this.signatures[j + 1]);
    return features;
  }
}

/** The tags before the first token. */
export const SENTENCE_START = START;
