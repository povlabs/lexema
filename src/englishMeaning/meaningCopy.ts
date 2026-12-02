// The copy step of English meanings (ADR 0038, #933): over pages read by
// src/englishMeaning/meaningPages.ts, what rule `enwiktionary-meaning/v1`
// gives each sense, and the `copied` rows it writes. Source English placed on
// the record still wins (ADR 0035, rule 1), and a meaning already held is
// kept. Pure: src/englishMeaning/meaningCopyCli.ts reads the extract and the
// dictionary and writes the rows.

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
  | { need: "agent"; tier: Tier; candidates: readonly string[] }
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
 * or go to the agent. Two senses with one key (one headword, one definition
 * text) get one copied row.
 */
export function planCopy(
  pages: readonly MeaningPage[],
  english: ReadonlyMap<string, readonly EnglishSense[]>,
  held: ReadonlyMap<string, MeaningRow>,
  pin: ExtractPin,
  generatedAt: string,
): CopyPlan {
  const senses: CopySense[] = [];
  const copied: CopiedMeaning[] = [];
  const copiedKeys = new Set<string>();
  for (const { page, senses: pageSenses } of pages) {
    const groups = new Map<string, MeaningSense[]>();
    for (const sense of pageSenses) groups.set(sense.pos, [...(groups.get(sense.pos) ?? []), sense]);
    for (const [pos, group] of groups) {
      const { needs } = needsOf(group, english.get(entryKey(page.headword, pos)) ?? []);
      group.forEach((sense, at) => {
        const base = { headword: sense.headword, recordId: sense.recordId, pos, definitionIndex: sense.definitionIndex, definition: sense.definition.text, definitionSha256: sense.definition.sha256 };
        if (needOf(page, sense).kind === "source") return void senses.push({ ...base, need: "source" });
        const key = keyText(keyOf(sense));
        const row = held.get(key);
        if (row !== undefined) return void senses.push({ ...base, need: "held", origin: row.origin });
        const need = needs[at];
        if (need.kind === "candidates") return void senses.push({ ...base, need: "agent", tier: need.tier, candidates: need.candidates });
        const sourceUrl = pageUrlOf(page.headword);
        senses.push({ ...base, need: "copied", tier: need.tier, english: need.english, sourceUrl });
        if (copiedKeys.has(key)) return;
        copiedKeys.add(key);
        copied.push({ key: keyOf(sense), english: need.english, ruleVersion: RULE_VERSION, extractSha256: pin.sha256, sourceUrl, generatedAt });
      });
    }
  }
  return { senses, copied };
}

/** Counts of a plan: senses by what they need, and senses lacking English by tier. */
export function countsOf(plan: CopyPlan): Record<string, number> {
  const counts: Record<string, number> = {};
  const add = (name: string) => void (counts[name] = (counts[name] ?? 0) + 1);
  for (const sense of plan.senses) {
    add(`need:${sense.need}`);
    if (sense.need === "copied" || sense.need === "agent") add(`tier:${sense.tier}${sense.need === "agent" && (sense.tier === "A" || sense.tier === "B2") ? " (not copied: gloss does not fit)" : ""}`);
  }
  return counts;
}
