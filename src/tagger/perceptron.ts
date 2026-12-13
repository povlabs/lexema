// Ported from lisvo `app/lib/tagger/perceptron.ts` at `6a9e242`.
/**
 * An averaged perceptron after Honnibal (2013), "A good part-of-speech tagger in about
 * 200 lines of Python". Training changes weights in place; averaging ends it and gives
 * the fixed `Weights` a tagger reads.
 */

import type { Upos } from "./upos.js";

/** Weights are kept to three decimals, so a saved model reads back exactly as trained. */
const round = (weight: number) => Math.round(weight * 1000) / 1000;

/** The best-scoring tag; a tie goes to the tag that sorts first, since `classes` is sorted. */
function bestOf(classes: readonly Upos[], scores: ReadonlyMap<Upos, number>): Upos {
  let best = classes[0];
  let bestScore = -Infinity;
  for (const tag of classes) {
    const score = scores.get(tag) ?? 0;
    if (score > bestScore) [best, bestScore] = [tag, score];
  }
  return best;
}

/** The trained weights of each feature, by tag. Read-only. */
export class Weights {
  /** The tags the model can choose, sorted. */
  readonly classes: readonly Upos[];
  private readonly byFeature: ReadonlyMap<string, ReadonlyMap<Upos, number>>;

  constructor(classes: readonly Upos[], byFeature: ReadonlyMap<string, ReadonlyMap<Upos, number>>) {
    if (classes.length === 0) throw new Error("A perceptron needs at least one tag to choose.");
    this.classes = [...classes].sort();
    this.byFeature = byFeature;
  }

  predict(features: readonly string[]): Upos {
    const scores = new Map<Upos, number>();
    for (const feature of features) {
      const weights = this.byFeature.get(feature);
      if (!weights) continue;
      for (const [tag, weight] of weights) scores.set(tag, (scores.get(tag) ?? 0) + weight);
    }
    return bestOf(this.classes, scores);
  }

  /** Every feature with its weights, in insertion order. */
  entries(): IterableIterator<[string, ReadonlyMap<Upos, number>]> {
    return this.byFeature.entries();
  }
}

/** One feature's weight for one tag while training, with what it needs for the average. */
type Running = { weight: number; total: number; since: number };

/** The perceptron while it learns. `average` ends training and gives the weights. */
export class PerceptronTraining {
  private readonly classes: readonly Upos[];
  private readonly byFeature = new Map<string, Map<Upos, Running>>();
  private steps = 0;

  constructor(classes: readonly Upos[]) {
    if (classes.length === 0) throw new Error("A perceptron needs at least one tag to choose.");
    this.classes = [...classes].sort();
  }

  predict(features: readonly string[]): Upos {
    const scores = new Map<Upos, number>();
    for (const feature of features) {
      const weights = this.byFeature.get(feature);
      if (!weights) continue;
      for (const [tag, running] of weights) scores.set(tag, (scores.get(tag) ?? 0) + running.weight);
    }
    return bestOf(this.classes, scores);
  }

  /** One step: when the guess is wrong, move each feature toward the truth and away from the guess. */
  update(truth: Upos, guess: Upos, features: readonly string[]): void {
    this.steps++;
    if (truth === guess) return;
    for (const feature of features) {
      let weights = this.byFeature.get(feature);
      if (!weights) this.byFeature.set(feature, (weights = new Map()));
      this.add(weights, truth, 1);
      this.add(weights, guess, -1);
    }
  }

  private add(weights: Map<Upos, Running>, tag: Upos, change: number): void {
    const running = weights.get(tag) ?? { weight: 0, total: 0, since: 0 };
    running.total += (this.steps - running.since) * running.weight;
    running.since = this.steps;
    running.weight += change;
    weights.set(tag, running);
  }

  /** Each weight averaged over every step, rounded; a weight that rounds to 0 is dropped. */
  average(): Weights {
    const byFeature = new Map<string, Map<Upos, number>>();
    const steps = Math.max(this.steps, 1);
    for (const [feature, weights] of this.byFeature) {
      const averaged = new Map<Upos, number>();
      for (const [tag, running] of weights) {
        const weight = round((running.total + (this.steps - running.since) * running.weight) / steps);
        if (weight !== 0) averaged.set(tag, weight);
      }
      if (averaged.size > 0) byFeature.set(feature, averaged);
    }
    return new Weights(this.classes, byFeature);
  }
}
