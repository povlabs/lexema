// The texts lexema-tap-p1's test set is drawn from: lisvo's Library stories and
// its course pieces, read from a local lisvo checkout (read-only, a path
// argument). lisvo has no LICENSE, so a lisvo-written sentence is never
// committed: the test set keeps its text id, its SHA-256 and its offsets, and
// the bench reads the text from the checkout at run time (Lexema PM, PLAN
// sign-off item 3). A licensed story (CC BY, public domain) may be committed in
// full, with its credit.

import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Where a text comes from: lisvo's own writing, a licensed work with its credit, or a sentence written for this set. */
export type TextSource =
  | { kind: "lisvo" }
  | { kind: "licensed"; title: string; author: string; licence: string; licence_url: string; url: string }
  | { kind: "lexema" };

export interface SourceText {
  text_id: string;
  source: TextSource;
  level?: string;
  text: string;
}

export interface SourceSentence {
  text_id: string;
  /** The sentence's place in its text, from 0. */
  sentence_index: number;
  sentence: string;
  sentence_sha256: string;
  source: TextSource;
}

export const sha256Of = (text: string): string => createHash("sha256").update(text.normalize("NFC"), "utf8").digest("hex");

/** A text cut into sentences: at line breaks, and after . ! ? … followed by a space. */
export function sentencesOf(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?…»”"])\s+(?=[«“"A-ZÀ-Ý¿¡—–-])/u))
    .map((sentence) => sentence.trim())
    .filter((sentence) => (sentence.match(/[\p{L}'’]+/gu) ?? []).length >= 3);
}

/** Every story of lisvo's Library, as lisvo's `app/lib/stories.ts` holds it. */
async function stories(lisvo: string): Promise<SourceText[]> {
  const module = (await import(pathToFileURL(join(lisvo, "app/lib/stories.ts")).href)) as { stories: { slug?: string; title: string; level?: string; text: string; source: { kind: string; title?: string; author?: string; licence?: string; licenceUrl?: string; url?: string } }[] };
  return module.stories.map((story, at) => ({
    text_id: `story:${story.slug ?? at}`,
    level: story.level,
    text: story.text,
    source:
      story.source.kind === "licensed"
        ? { kind: "licensed", title: story.source.title ?? story.title, author: story.source.author ?? "", licence: story.source.licence ?? "", licence_url: story.source.licenceUrl ?? "", url: story.source.url ?? "" }
        : { kind: "lisvo" },
  }));
}

/** The Italian lines of one course unit: example lines and reading texts. */
function courseLines(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) courseLines(item, found);
  else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if ((key === "text" || key === "it") && typeof item === "string") found.push(item);
      else courseLines(item, found);
    }
  }
  return found;
}

async function course(lisvo: string): Promise<SourceText[]> {
  const folder = join(lisvo, "app/lib/course/units");
  const files = (await readdir(folder)).filter((name) => name.endsWith(".json")).sort();
  const texts: SourceText[] = [];
  for (const file of files) {
    const unit = JSON.parse(await readFile(join(folder, file), "utf8")) as { level?: string };
    texts.push({ text_id: `course:${file.replace(/\.json$/, "")}`, level: unit.level, text: courseLines(unit).join("\n"), source: { kind: "lisvo" } });
  }
  return texts;
}

/** Every text of the checkout, stories first. */
export async function lisvoTexts(lisvo: string): Promise<SourceText[]> {
  return [...(await stories(lisvo)), ...(await course(lisvo))];
}

/** Every sentence of the texts, in order. */
export function sentencesOfTexts(texts: readonly SourceText[]): SourceSentence[] {
  return texts.flatMap((text) =>
    sentencesOf(text.text).map((sentence, sentence_index) => ({ text_id: text.text_id, sentence_index, sentence, sentence_sha256: sha256Of(sentence), source: text.source })),
  );
}
