// Ported from lisvo `app/lib/tagger/syntacticWords.ts` at `6a9e242`.
/**
 * How one written Italian word reads as UD syntactic words, the unit the tagger tags:
 * `dell'acqua` is `di` + `l'` + `acqua`, `passami` is `passa` + `mi`. Rule-based and pure.
 *
 * The clitic rules split only stem shapes that rarely end a plain word. Each one was
 * kept or narrowed by how often it agrees with the UD Italian treebanks' own splits.
 */

/** Curly apostrophes read as the straight one, the way the UD treebanks write them. */
export function foldApostrophes(text: string): string {
  return text.replace(/’/g, "'");
}

/**
 * Where a word stands in its sentence. An imperative stands at a sentence's or a clause's
 * start (`Prendila e portala`); a capitalised word inside a sentence is a name (`Giancarlo`).
 */
export type Place = "sentence-start" | "clause-start" | "inside";

/**
 * The syntactic words of one written word: letters and apostrophes, hyphens joining its parts.
 * A word with one syntactic word comes back as itself, apostrophes folded.
 */
export function syntacticWords(written: string, place: Place): string[] {
  const parts = elisionParts(foldApostrophes(written));
  return parts.flatMap((part, i) => {
    const articulated = articulatedPreposition(part);
    if (articulated) return articulated;
    if (i < parts.length - 1) return [part];
    return cliticVerb(part, i === 0 ? place : "inside");
  });
}

/** `c'erano` is `c'` + `erano`: an apostrophe with letters on both sides ends an elided word. */
function elisionParts(word: string): string[] {
  return word.split(/(?<=\p{L}')(?=\p{L})/u);
}

const PREPOSITION: Record<string, string> = { de: "di", a: "a", da: "da", ne: "in", su: "su", co: "con" };
const ARTICLE: Record<string, string> = { l: "il", llo: "lo", lla: "la", i: "i", gli: "gli", lle: "le", "ll'": "l'" };
/** `col` and `coi` are the only forms of `con` with an article still in use. */
const ARTICULATED = /^(?:(de|a|da|ne|su)(l|llo|lla|i|gli|lle|ll')|(co)(l|i))$/iu;

/** `della` is `di` + `la`, `Negli` is `In` + `gli`, `dell'` is `di` + `l'`. */
function articulatedPreposition(word: string): [string, string] | undefined {
  const match = ARTICULATED.exec(word);
  if (!match) return undefined;
  const [preposition, article] = match[1] ? [match[1], match[2]] : [match[3], match[4]];
  return [sameCase(preposition, PREPOSITION[preposition.toLowerCase()]), ARTICLE[article.toLowerCase()]];
}

/** The replacement written with the original's first-letter case. */
function sameCase(original: string, replacement: string): string {
  return /^\p{Lu}/u.test(original) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
}

/** One or two pronouns at a verb's end: `mi`, `melo`, `gliela`. */
export const CLITICS = "(?:(?:me|te|ce|ve|se)(?:lo|la|li|le|ne)|glie(?:lo|la|li|le|ne)|mi|ti|ci|vi|si|lo|la|li|le|ne|gli)";
/** A verb, then its pronouns: the stem takes as little as it can, so `melo` stays one cluster. */
const VERB_AND_CLITICS = new RegExp(`^(\\p{L}+?)(${CLITICS})$`, "iu");
/** A plural imperative keeps its `-ate`, `-ete` or `-ite`: `smettete` + `la`, not `smette` + `te` + `la`. */
const PLURAL_IMPERATIVE = new RegExp(`^(\\p{L}+[aei]te)(${CLITICS})$`, "iu");
/** Splits a pronoun cluster into its pronouns: `melo` is `me` + `lo`. */
const CLITIC_PARTS = /glie|[mtcvs]e(?=lo|la|li|le|ne)|gli|[mtcvs]i|l[oaie]|ne/giu;

/**
 * `passami` is `passa` + `mi`, `dammelo` is `dam` + `me` + `lo`, `farlo` is `far` + `lo`.
 * A capitalised word is a name unless it opens a sentence: `Giancarlo` after a comma stays whole.
 */
function cliticVerb(word: string, place: Place): string[] {
  if (/^glie(?:lo|la|li|le|ne)$/iu.test(word)) return word.match(CLITIC_PARTS) ?? [word];
  if (place !== "sentence-start" && /^\p{Lu}/u.test(word)) return [word];
  const clauseStart = place !== "inside";
  const plural = clauseStart ? PLURAL_IMPERATIVE.exec(word) : null;
  const match = plural ?? VERB_AND_CLITICS.exec(word);
  if (!match) return [word];
  const [, stem, cluster] = match;
  if (!plural && !verbWithClitics(stem.toLowerCase(), cluster.toLowerCase(), clauseStart)) return [word];
  return [stem, ...(cluster.match(CLITIC_PARTS) ?? [cluster])];
}

/**
 * Whether `stem` + `cluster` reads as a verb with pronouns. Many plain words end like
 * one (`scala`, `diversi`, `rapporti`, `ultimi`), so each verb form has its own limits.
 */
function verbWithClitics(stem: string, cluster: string, clauseStart: boolean): boolean {
  // Gerund: `facendolo`, `guardandoti`.
  if (/^\p{L}{2,}[ae]ndo$/u.test(stem)) return true;
  // Infinitive without its final `e`: `farlo`, `vederla`, `alzarsi`, `condurlo`.
  if (SHORT_INFINITIVE.has(stem)) return true;
  const infinitive = /^\p{L}{2,}([aeiou])r$/u.exec(stem);
  if (infinitive) {
    if (NOT_A_VERB.has(stem + cluster)) return false;
    if (!SINGLE.has(cluster)) return true;
    return AFTER_INFINITIVE[infinitive[1]]?.has(cluster) === true;
  }
  // Short imperative, the pronoun's first consonant doubled: `dammi`, `dillo`, `vattene`.
  const short = /^(da|fa|di|sta|va)(\p{L})$/u.exec(stem);
  if (short) {
    const [, verb, doubled] = short;
    return doubled === cluster[0] && DOUBLING[verb].includes(doubled) && (doubled !== "t" || cluster.length > 3);
  }
  // Singular imperative at a clause's start: `Passami`, `prendila`, `portala`.
  if (clauseStart && /^\p{L}{3,}[ai]$/u.test(stem)) {
    if (cluster.length > 3) return true;
    if (cluster === "mi") return !/[nst]i$/u.test(stem); // `ultimi`, `minimi`, `centesimi`
    if (cluster === "la") return !/mi$/u.test(stem); // `duecentomila`
    return cluster === "lo";
  }
  return false;
}

/** Infinitives too short for the stem rule. */
const SHORT_INFINITIVE = new Set(["far", "dar", "dir"]);
/** One pronoun that many plain words also end in (`rapporti`, `interne`, `percorsi`). */
const SINGLE = new Set(["mi", "ti", "ci", "vi", "si", "ne"]);
/** The single pronouns that follow each infinitive vowel more often as a pronoun than as a word's end. */
const AFTER_INFINITIVE: Record<string, ReadonlySet<string>> = {
  a: new Set(["mi", "ci", "vi", "si", "ne"]),
  e: new Set(["ci", "vi", "si"]),
  i: new Set(["mi", "ti", "ci", "vi", "si", "ne"]),
};
/** Words that read like an infinitive with pronouns: adjectives with `si`, names and nouns with `lo`, `la`, `le`. */
const NOT_A_VERB = new Set([
  "diversi", "dispersi", "emersi", "immersi", "sommersi", "avversi", "universi", "inversi", "conversi", "perversi", "controversi",
  "giancarlo", "giancarla", "piercarlo", "ciarla", "ciarle", "chiurlo",
]);
/** The consonants each short imperative doubles: `dammi`, `dacci`, `dillo`, `stammi`, `vacci`. */
const DOUBLING: Record<string, string> = { da: "mc", fa: "mct", di: "mlc", sta: "mct", va: "ct" };
