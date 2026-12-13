// Ported from lisvo `app/lib/tagger/tagger.ts` at `6a9e242`.
/**
 * The part-of-speech tagger: greedy, left to right, one UPOS tag per tagger token.
 * Plain TypeScript, shared by the app and the training tool. The dictionary's tags are
 * features only: the tagger may choose a tag outside a token's `PosSet`.
 */

import { normalize, SENTENCE_START, SentenceContext, type LexiconToken } from "./features.js";
import { PerceptronTraining, Weights } from "./perceptron.js";
import { isUpos, type Upos } from "./upos.js";

/** One token of a training sentence, with its gold tag. */
export type TaggedToken = LexiconToken & { tag: Upos };

/**
 * One token of a partly labelled training sentence: its gold tag, or `null` when only
 * another token of the sentence is labelled. A `null` token is context, never a target.
 */
export type TrainingToken = LexiconToken & { tag: Upos | null };

export type TrainingOptions = {
  /** Passes over the sentences. */
  iterations?: number;
  /** Seeds the shuffle between passes, so one seed always gives one model file. */
  seed?: number;
};

/** A word goes in the tag dictionary when seen this often… */
const TAG_DICTIONARY_MIN_COUNT = 20;
/** …with one tag this large a share of the time. */
const TAG_DICTIONARY_MIN_SHARE = 0.97;

/**
 * The weights' format, and with it the features they were trained on: a model trained on
 * other features scores wrongly, so a change to `features.ts` bumps it and older files
 * are refused. `/2` keeps a capital at the start of a sentence or list item apart.
 */
const MODEL_FORMAT = "lisvo-tagger/2";

/** A model's weights as JSON: sorted keys, so one model always writes the same bytes. */
export type ModelJson = {
  format: typeof MODEL_FORMAT;
  classes: Upos[];
  tagDictionary: Record<string, Upos>;
  weights: Record<string, Partial<Record<Upos, number>>>;
};

export class Tagger {
  private readonly weights: Weights;
  /** Frequent words with one tag, by normalized form: tagged without scoring. */
  private readonly tagDictionary: ReadonlyMap<string, Upos>;

  private constructor(weights: Weights, tagDictionary: ReadonlyMap<string, Upos>) {
    this.weights = weights;
    this.tagDictionary = tagDictionary;
  }

  /** One UPOS tag per token, in order. */
  tag(tokens: readonly LexiconToken[]): Upos[] {
    const context = new SentenceContext(tokens);
    const tags: Upos[] = [];
    let [previous, beforePrevious]: [string, string] = [...SENTENCE_START];
    for (let i = 0; i < tokens.length; i++) {
      const tag =
        this.tagDictionary.get(context.word(i)) ??
        this.weights.predict(context.features(i, previous, beforePrevious));
      tags.push(tag);
      [previous, beforePrevious] = [tag, previous];
    }
    return tags;
  }

  /**
   * Learns from tagged sentences. Only a token with a tag is a training target: a `null`
   * token gets the model's own guess, which later tokens read as context, and moves no
   * weight. The same sentences, options and seed give the same model.
   */
  static train(sentences: readonly (readonly TrainingToken[])[], options: TrainingOptions = {}): Tagger {
    const { iterations = 6, seed = 1 } = options;
    const tagDictionary = tagDictionaryOf(sentences);
    const classes = [...new Set(sentences.flatMap((sentence) => sentence.flatMap((token) => token.tag ?? [])))].sort();
    const perceptron = new PerceptronTraining(classes);
    const random = seededRandom(seed);
    const order = [...sentences];
    for (let pass = 0; pass < iterations; pass++) {
      for (const sentence of order) {
        const context = new SentenceContext(sentence);
        let [previous, beforePrevious]: [string, string] = [...SENTENCE_START];
        sentence.forEach((token, i) => {
          let guess = tagDictionary.get(context.word(i));
          if (!guess) {
            const features = context.features(i, previous, beforePrevious);
            guess = perceptron.predict(features);
            if (token.tag) perceptron.update(token.tag, guess, features);
          }
          [previous, beforePrevious] = [guess, previous];
        });
      }
      shuffle(order, random);
    }
    return new Tagger(perceptron.average(), tagDictionary);
  }

  /** The model as JSON text. */
  serialise(): string {
    return JSON.stringify(this.toJson());
  }

  /** The model as a JSON value, keys sorted. */
  toJson(): ModelJson {
    const weights: ModelJson["weights"] = {};
    for (const [feature, byTag] of [...this.weights.entries()].sort(([a], [b]) => compare(a, b))) {
      weights[feature] = Object.fromEntries([...byTag].sort(([a], [b]) => compare(a, b)));
    }
    return {
      format: MODEL_FORMAT,
      classes: [...this.weights.classes],
      tagDictionary: Object.fromEntries([...this.tagDictionary].sort(([a], [b]) => compare(a, b))),
      weights,
    };
  }

  /** Reads a model written by `serialise`. Throws on any other text. */
  static load(text: string): Tagger {
    return Tagger.fromJson(JSON.parse(text));
  }

  /** Reads a model value made by `toJson`. Throws on any other value. */
  static fromJson(file: unknown): Tagger {
    if (!isRecord(file) || file.format !== MODEL_FORMAT) throw new Error(`Not a ${MODEL_FORMAT} model file.`);
    const { classes, tagDictionary, weights } = file;
    if (!Array.isArray(classes) || classes.length === 0 || !classes.every(isTag)) {
      throw new Error("The model file's classes are not UPOS tags.");
    }
    if (!isRecord(tagDictionary) || !Object.values(tagDictionary).every(isTag)) {
      throw new Error("The model file's tag dictionary maps a word to something not a UPOS tag.");
    }
    if (!isRecord(weights)) throw new Error("The model file has no weights.");
    const byFeature = new Map<string, Map<Upos, number>>();
    for (const [feature, byTag] of Object.entries(weights)) {
      if (!isRecord(byTag)) throw new Error(`The weights of “${feature}” are not by tag.`);
      const parsed = new Map<Upos, number>();
      for (const [tag, weight] of Object.entries(byTag)) {
        if (!isUpos(tag) || typeof weight !== "number") throw new Error(`The weight of “${feature}” for ${tag} is not a number.`);
        parsed.set(tag, weight);
      }
      byFeature.set(feature, parsed);
    }
    return new Tagger(
      new Weights(classes, byFeature),
      new Map(Object.entries(tagDictionary as Record<string, Upos>)),
    );
  }
}

/**
 * Words seen often, nearly always with one tag: the tagger takes that tag without scoring.
 * Only tokens with a tag count.
 */
function tagDictionaryOf(sentences: readonly (readonly TrainingToken[])[]): Map<string, Upos> {
  const counts = new Map<string, Map<Upos, number>>();
  for (const sentence of sentences) {
    for (const { form, tag } of sentence) {
      if (!tag) continue;
      const word = normalize(form);
      let byTag = counts.get(word);
      if (!byTag) counts.set(word, (byTag = new Map()));
      byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
    }
  }
  const dictionary = new Map<string, Upos>();
  for (const [word, byTag] of counts) {
    let total = 0;
    let [best, bestCount]: [Upos | undefined, number] = [undefined, 0];
    for (const [tag, count] of byTag) {
      total += count;
      if (count > bestCount) [best, bestCount] = [tag, count];
    }
    if (best && total >= TAG_DICTIONARY_MIN_COUNT && bestCount / total >= TAG_DICTIONARY_MIN_SHARE) {
      dictionary.set(word, best);
    }
  }
  return dictionary;
}

/** Mulberry32: a small seeded generator of numbers in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates, in place. */
function shuffle<T>(items: T[], random: () => number): void {
  for (let k = items.length - 1; k > 0; k--) {
    const r = Math.floor(random() * (k + 1));
    [items[k], items[r]] = [items[r], items[k]];
  }
}

/** Code-unit order, the same on every machine (unlike `localeCompare`). */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTag = (value: unknown): value is Upos => typeof value === "string" && isUpos(value);
