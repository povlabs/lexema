// The copy step of English meanings (ADR 0038, #933): over pages read by
// src/englishMeaning/meaningPages.ts, what rule `enwiktionary-meaning/v2`
// gives each sense, and the `copied` rows it writes. Source English placed on
// the record still wins (ADR 0035, rule 1), and a meaning already held is
// kept. Senses that share one storage key, one headword and one definition
// text, are never copied: one row under that key would answer them all with
// one sense's English, so they all go to the agent (#937). Pure:
// src/englishMeaning/meaningCopyCli.ts reads the extract and the dictionary
// and writes the rows.

import { keyOf, keyText, needOf, type MeaningSense } from "./englishMeaning.js";
import { entryKey, needsOf, pageUrlOf, RULE_VERSION, type EnglishSense, type Tier } from "./enwiktionaryMeaning.js";
import type { ExtractPin } from "./enwiktionaryExtract.js";
import type { MeaningPage } from "./meaningPages.js";
import type { CopiedMeaning, MeaningRow } from "./meaningStore.js";

/** What the copy step does with one sense. */
export type CopySense = {
  headword: string;
  recordId: number;
  pos: string;
  definitionIndex: number;
  definition: string;
  definitionSha256: string;
} & (
  | { need: "source" }
  | { need: "held"; origin: MeaningRow["origin"] }
  | { need: "copied"; tier: "A" | "B2"; english: string; sourceUrl: string }
  /** Left to the agent: pick from these extract candidates (or the page's unplaced English), or write. */
  | {
      need: "agent";
      tier: Tier;
      candidates: readonly string[];
      /**
       * Set only when the shared-key guard moved a would-be copy here: every
       * sense of a key two or more copied-or-agent senses share goes to the
       * agent, and its one candidate is the text the key would have copied.
       */
      notCopied?: "shared storage key";
    }
);

/** The senses of `pages` as the rule reads them, and the copied rows they give. */
export interface CopyPlan {
  senses: CopySense[];
  copied: CopiedMeaning[];
}

/**
 * The plan for `pages` over the extract's real senses (`english`, keyed by
 * `entryKey`). A word-and-POS group is every non-form-of sense of the page's
 * records of that part of speech, in page order, whether or not it already has
 * English; only senses with no source English and no held meaning get a copy
 * or go to the agent. A sense whose storage key (`keyOf`: its headword and
 * definition text, never its part of speech) is shared by another sense that
 * would be copied or sent to the agent is never copied: one row under that key
 * would answer them all with one sense's English, so every sense of the key
 * goes to the agent, its would-be copy offered as its one candidate (ADR 0038,
 * rule 6), and no row is written for the key. Every other copied sense gets
 * its own row, one row per sense.
 */
export function planCopy(
  pages: readonly MeaningPage[],
  english: ReadonlyMap<string, readonly EnglishSense[]>,
  held: ReadonlyMap<string, MeaningRow>,
  pin: ExtractPin,
  generatedAt: string,
): CopyPlan {
  // What the rule alone gives each sense, with the key it would be stored under.
  const planned: { key: string; sense: CopySense }[] = [];
  for (const { page, senses: pageSenses } of pages) {
    const groups = new Map<string, MeaningSense[]>();
    for (const sense of pageSenses) groups.set(sense.pos, [...(groups.get(sense.pos) ?? []), sense]);
    for (const [pos, group] of groups) {
      const { needs } = needsOf(group, english.get(entryKey(page.headword, pos)) ?? []);
      group.forEach((sense, at) => {
        const base = { headword: sense.headword, recordId: sense.recordId, pos, definitionIndex: sense.definitionIndex, definition: sense.definition.text, definitionSha256: sense.definition.sha256 };
        const key = keyText(keyOf(sense));
        if (needOf(page, sense).kind === "source") return void planned.push({ key, sense: { ...base, need: "source" } });
        const row = held.get(key);
        if (row !== undefined) return void planned.push({ key, sense: { ...base, need: "held", origin: row.origin } });
        const need = needs[at];
        if (need.kind === "candidates") return void planned.push({ key, sense: { ...base, need: "agent", tier: need.tier, candidates: need.candidates } });
        planned.push({ key, sense: { ...base, need: "copied", tier: need.tier, english: need.english, sourceUrl: pageUrlOf(page.headword) } });
      });
    }
  }
  // The keys two or more copied-or-agent senses share, which no one row may answer.
  const shared = new Map<string, number>();
  for (const { key, sense } of planned) if (sense.need === "copied" || sense.need === "agent") shared.set(key, (shared.get(key) ?? 0) + 1);
  const senses: CopySense[] = [];
  const copied: CopiedMeaning[] = [];
  for (const { key, sense } of planned) {
    if (sense.need === "copied" && (shared.get(key) ?? 0) > 1) {
      senses.push({
        headword: sense.headword,
        recordId: sense.recordId,
        pos: sense.pos,
        definitionIndex: sense.definitionIndex,
        definition: sense.definition,
        definitionSha256: sense.definitionSha256,
        need: "agent",
        tier: sense.tier,
        // The gloss fits, or the rule would have copied it, so it is the sense's one candidate (ADR 0038, rule 6).
        candidates: [sense.english],
        notCopied: "shared storage key",
      });
      continue;
    }
    senses.push(sense);
    if (sense.need !== "copied") continue;
    copied.push({
      key: { headword: sense.headword, definitionSha256: sense.definitionSha256 },
      english: sense.english,
      ruleVersion: RULE_VERSION,
      extractSha256: pin.sha256,
      sourceUrl: sense.sourceUrl,
      generatedAt,
    });
  }
  return { senses, copied };
}

/** Counts of a plan: senses by what they need, and senses lacking English by tier. */
export function countsOf(plan: CopyPlan): Record<string, number> {
  const counts: Record<string, number> = {};
  const add = (name: string) => void (counts[name] = (counts[name] ?? 0) + 1);
  for (const sense of plan.senses) {
    add(`need:${sense.need}`);
    if (sense.need !== "copied" && sense.need !== "agent") continue;
    // A tier A or B2 sense that is not copied says why: its gloss does not fit, or its key is shared.
    const reason = sense.need === "copied" ? undefined : sense.notCopied ?? ((sense.tier === "A" || sense.tier === "B2") ? "gloss does not fit" : undefined);
    add(`tier:${sense.tier}${reason === undefined ? "" : ` (not copied: ${reason})`}`);
  }
  return counts;
}
