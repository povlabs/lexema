// Ported from lisvo `app/lib/tagger/modelFile.ts` at `6a9e242`.
/**
 * The model file of one language: a provenance header, then the tagger's weights.
 * The header says what the model was trained on, under which licences, and how to
 * train it again. The file holds no word list from Lexema (ADR 0005).
 */

import { Tagger } from "./tagger.js";

/** One treebank a model was trained on, as pinned by the training tool. */
export type TreebankProvenance = {
  /** The repository under github.com/UniversalDependencies. */
  name: string;
  /** The UD release tag, such as `r2.18`. */
  release: string;
  /** The commit the release tag names. */
  commit: string;
  /** SHA-256 of the release tag's `.tar.gz` archive. */
  archiveSha256: string;
  licence: string;
};

/**
 * A source of partly labelled sentences a model was also trained on, such as Wiktionary
 * example sentences: only its labelled tokens were training targets.
 */
export type LabelledSourceProvenance = {
  /** What the source is, such as `Italian Wiktionary example sentences`. */
  name: string;
  /** The release or place it was read from, such as Lexema's dump release id. */
  release: string;
  licence: string;
  /** The tokens trained on as targets. */
  labelledTokens: number;
};

export type Provenance = {
  /** The language the model tags, such as `it`. */
  language: string;
  /** The licence the model file is shared under. */
  licence: string;
  /** The credit the licences of the training treebanks require. */
  attribution: string;
  treebanks: TreebankProvenance[];
  /** The partly labelled sources trained on beside the treebanks; empty for none. */
  labelledSources: LabelledSourceProvenance[];
  /** The release of Lexema's public dump the lexicon features were read from. */
  lexemaRelease: string;
  /** The command that trains this file again. */
  command: string;
  /** Passes over the training set. */
  iterations: number;
  /** Seed of the shuffle between passes. */
  seed: number;
  /** The dated report in `reports/` that kept or dropped each feature this model reads. */
  featuresReport: string;
};

export class ModelFile {
  readonly provenance: Provenance;
  readonly tagger: Tagger;

  constructor(provenance: Provenance, tagger: Tagger) {
    this.provenance = provenance;
    this.tagger = tagger;
  }

  /**
   * The file's text: the provenance header first, one field per line, then the weights
   * on one line. The same model and provenance always give the same bytes.
   */
  serialise(): string {
    const header = JSON.stringify(this.provenance, null, 2);
    return `{"provenance": ${header},\n"model": ${JSON.stringify(this.tagger.toJson())}}\n`;
  }

  /** Reads a file written by `serialise`. Throws on any other text. */
  static read(text: string): ModelFile {
    return ModelFile.of(JSON.parse(text));
  }

  /** Reads a model file already parsed as JSON. Throws on any other value. */
  static of(file: unknown): ModelFile {
    if (!isRecord(file)) throw new Error("A model file is a JSON object.");
    return new ModelFile(provenanceOf(file.provenance), Tagger.fromJson(file.model));
  }
}

function provenanceOf(value: unknown): Provenance {
  if (!isRecord(value)) throw new Error("The model file has no provenance header.");
  const { language, licence, attribution, treebanks, labelledSources, lexemaRelease, command, iterations, seed, featuresReport } = value;
  if (!Array.isArray(treebanks) || treebanks.length === 0) throw new Error("The provenance header lists no treebank.");
  if (!Array.isArray(labelledSources)) throw new Error("The provenance header's labelledSources is not a list.");
  return {
    language: text(language, "language"),
    licence: text(licence, "licence"),
    attribution: text(attribution, "attribution"),
    treebanks: treebanks.map(treebankOf),
    labelledSources: labelledSources.map(labelledSourceOf),
    lexemaRelease: text(lexemaRelease, "lexemaRelease"),
    command: text(command, "command"),
    iterations: count(iterations, "iterations"),
    seed: count(seed, "seed"),
    featuresReport: text(featuresReport, "featuresReport"),
  };
}

function treebankOf(value: unknown): TreebankProvenance {
  if (!isRecord(value)) throw new Error("A treebank in the provenance header is not an object.");
  return {
    name: text(value.name, "treebank name"),
    release: text(value.release, "treebank release"),
    commit: text(value.commit, "treebank commit"),
    archiveSha256: text(value.archiveSha256, "treebank archiveSha256"),
    licence: text(value.licence, "treebank licence"),
  };
}

function labelledSourceOf(value: unknown): LabelledSourceProvenance {
  if (!isRecord(value)) throw new Error("A labelled source in the provenance header is not an object.");
  const labelledTokens = count(value.labelledTokens, "labelled source labelledTokens");
  if (labelledTokens === 0) throw new Error("A labelled source in the provenance header gave no labelled token.");
  return {
    name: text(value.name, "labelled source name"),
    release: text(value.release, "labelled source release"),
    licence: text(value.licence, "labelled source licence"),
    labelledTokens,
  };
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`The provenance header's ${field} is not text.`);
  return value;
}

function count(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`The provenance header's ${field} is not a whole number.`);
  return value as number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
