// lexema-tap-p1's test set and its checks (PLAN "Test set"):
//   draw <lisvo> <out.jsonl>       draw ~200 taps from lisvo's texts, seeded
//   brief <lisvo> <draw> <out>     each draw with its span, tag and every candidate sense (for the labeller)
//   check <lisvo> <draw> <labels>  refuse (never repair) a label whose sense is not a candidate or whose hash differs;
//                                  write src/bench/tap/testSet.jsonl
//   tags <lisvo> [--check]         compare the port with lisvo's own tagger on every test sentence;
//                                  without --check, also write the committable ones to src/bench/tap/lisvoTags.jsonl
// Every command reads the dictionary from TAP_DICTIONARY, a local SQLite file
// seeded from the release archive (no D1, no --remote), and lisvo's texts from
// a local checkout, read-only. Nothing here calls a model or a paid API.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fromNodeSqlite, type LookupDatabase } from "@lexema/lookup/database.ts";
import { lookupBatch } from "@lexema/lookup/batch.ts";
import { TaggerTokens } from "@lexema/tagger/taggerTokens.ts";
import { PosSet } from "@lexema/tagger/upos.ts";
import { Passage, wordKey } from "@lexema/tap/sentence.ts";
import { answerTap, type TapJson } from "@/worker/api/tapAnswer.ts";
import { readTap } from "@/worker/api/tapRequest.ts";
import { lisvoTexts, sentencesOfTexts, sha256Of, type SourceSentence, type SourceText, type TextSource } from "./lisvoTexts.ts";

export const RELEASE = "it-0c432803";
export const PROMPT_VERSION = "tap-label/1";
export const TEST_SET = "src/bench/tap/testSet.jsonl";
export const LISVO_TAGS = "src/bench/tap/lisvoTags.jsonl";

/** Sentences written for this set, to hold cases lisvo's texts lack. Lexema's own, committed in full. */
export const LEXEMA_TEXTS: SourceText[] = [
  { text_id: "lexema:sale", source: { kind: "lexema" }, text: "Lui sale le scale di corsa ogni mattina.\nMetti un po' di sale nell'acqua della pasta." },
  { text_id: "lexema:phrase", source: { kind: "lexema" }, text: "Il meccanico ha cambiato l'albero a camme della macchina.\nAdesso vado via, ci vediamo domani." },
];

/** Whether a source's text may be committed: Lexema's own, public domain, or a CC BY licence without share-alike. */
export const committable = (source: TextSource): boolean =>
  source.kind === "lexema" || (source.kind === "licensed" && (/^public domain/i.test(source.licence) || /^CC BY \d/.test(source.licence)));

/** One drawn tap: where it is, never the lisvo text itself. */
export interface Draw {
  id: string;
  text_id: string;
  sentence_index: number;
  sentence_sha256: string;
  offset: number;
  end: number;
  source: TextSource;
  /** Only for a source whose text may be committed. */
  sentence?: string;
}

export function openDictionary(): LookupDatabase {
  const path = process.env.TAP_DICTIONARY;
  if (path === undefined) throw new Error("Set TAP_DICTIONARY to a local SQLite dictionary seeded from the release archive.");
  return fromNodeSqlite(new DatabaseSync(path, { readOnly: true }));
}

export async function allSentences(lisvo: string): Promise<SourceSentence[]> {
  return sentencesOfTexts([...(await lisvoTexts(lisvo)), ...LEXEMA_TEXTS]);
}

/** The sentence a draw names, read again from its text, checked by its hash. */
export function sentenceOf(draw: Draw, sentences: readonly SourceSentence[]): string {
  if (draw.sentence !== undefined) return draw.sentence;
  const found = sentences.find((each) => each.text_id === draw.text_id && each.sentence_index === draw.sentence_index);
  if (found === undefined || found.sentence_sha256 !== draw.sentence_sha256) throw new Error(`${draw.id}: the lisvo checkout no longer holds this sentence`);
  return found.sentence;
}

/** A small seeded generator (mulberry32), so one seed always draws the same set. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function tapOf(db: LookupDatabase, sentence: string, offset: number, all = false): Promise<{ status: number; body: TapJson; tag: string }> {
  const reading = readTap({ sentence, offset, source: "it", gloss: "it", all });
  if (!reading.ok) throw new Error(reading.message);
  const { answer, trace } = await answerTap(reading.request, { db, releaseId: RELEASE });
  return { status: answer.status, body: answer.body as TapJson, tag: trace.tag };
}

const MAX_PER_TEXT = 15;
const TARGET = 200;

async function draw(lisvo: string, out: string): Promise<void> {
  const db = openDictionary();
  const sentences = await allSentences(lisvo);
  const random = seeded(20261213);
  const order = sentences.map((sentence) => ({ sentence, key: random() })).sort((a, b) => a.key - b.key).map(({ sentence }) => sentence);
  const perText = new Map<string, number>();
  const draws: Draw[] = [];
  const take = (sentence: SourceSentence, word: { start: number; end: number }) => {
    perText.set(sentence.text_id, (perText.get(sentence.text_id) ?? 0) + 1);
    draws.push({
      id: `t${String(draws.length + 1).padStart(3, "0")}`,
      text_id: sentence.text_id,
      sentence_index: sentence.sentence_index,
      sentence_sha256: sentence.sentence_sha256,
      offset: word.start,
      end: word.end,
      source: sentence.source,
      ...(committable(sentence.source) ? { sentence: sentence.sentence } : {}),
    });
  };
  // The cases the plan names: sale (noun and salire), a multi-word headword, an essere agreement.
  const forced: [string, string][] = [["lexema:sale", "sale"], ["lexema:phrase", "camme"], ["lexema:phrase", "via"]];
  for (const [textId, word] of forced) {
    for (const sentence of sentences.filter((each) => each.text_id === textId)) {
      const found = Passage.of(sentence.sentence).words.find((each) => each.key === word);
      if (found !== undefined) take(sentence, found);
    }
  }
  const agreement = order.find((sentence) => /\bsono andat[aei]\b/i.test(sentence.sentence) && sentence.source.kind === "lisvo");
  if (agreement !== undefined) {
    const found = Passage.of(agreement.sentence).words.find((each) => /^andat[aei]$/.test(each.key));
    if (found !== undefined) take(agreement, found);
  }
  for (const sentence of order) {
    if (draws.length >= TARGET) break;
    if (sentence.text_id.startsWith("lexema:")) continue;
    if ((perText.get(sentence.text_id) ?? 0) >= MAX_PER_TEXT) continue;
    if (draws.some((each) => each.sentence_sha256 === sentence.sentence_sha256)) continue;
    const words = Passage.of(sentence.sentence).words.filter((word) => word.key.length >= 3);
    if (words.length === 0) continue;
    const word = words[Math.floor(random() * words.length)];
    const tap = await tapOf(db, sentence.sentence, word.start, true);
    if (tap.status !== 200 || tap.body.pick === null) continue;
    const senses = (tap.body.lookup ?? []).reduce((sum, candidate) => sum + Math.max(1, candidate.definitions?.length ?? 0), 0);
    const ambiguous = (tap.body.lookup?.length ?? 0) > 1 || senses > 1;
    // Weighted to words with more than one candidate or sense.
    if (ambiguous ? random() < 0.9 : random() < 0.15) take(sentence, word);
  }
  await writeFile(out, draws.map((each) => JSON.stringify(each)).join("\n") + "\n");
  console.log(`drew ${draws.length} taps from ${perText.size} texts into ${out}`);
}

const readJsonl = async <T>(path: string): Promise<T[]> =>
  (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);

/** One row of the labeller's brief. */
export interface BriefRow {
  id: string;
  sentence: string;
  word: string;
  tag: string;
  span: TapJson["span"];
  senses: { sense_id: string; definition_sha256: string | null; lemma: string; pos: string; labels: string[]; definition: string | null }[];
}

async function sensesOf(body: TapJson): Promise<BriefRow["senses"]> {
  const { createHash } = await import("node:crypto");
  return (body.lookup ?? []).flatMap((candidate): BriefRow["senses"] => {
    const definitions = candidate.definitions ?? [];
    if (definitions.length === 0) return [{ sense_id: `${candidate.id}#none`, definition_sha256: null, lemma: candidate.word, pos: candidate.pos, labels: [], definition: null }];
    return definitions.map((definition, index) => ({
      sense_id: `${candidate.id}#${index}`,
      definition_sha256: createHash("sha256").update(definition.definition, "utf8").digest("hex"),
      lemma: candidate.word,
      pos: candidate.pos,
      labels: definition.labels,
      definition: definition.definition,
    }));
  });
}

async function brief(lisvo: string, drawPath: string, out: string): Promise<void> {
  const db = openDictionary();
  const sentences = await allSentences(lisvo);
  const rows: BriefRow[] = [];
  for (const each of await readJsonl<Draw>(drawPath)) {
    const sentence = sentenceOf(each, sentences);
    const tap = await tapOf(db, sentence, each.offset, true);
    rows.push({ id: each.id, sentence, word: sentence.slice(each.offset, each.end), tag: tap.tag, span: tap.body.span, senses: await sensesOf(tap.body) });
  }
  await writeFile(out, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  console.log(`briefed ${rows.length} rows into ${out}`);
}

/** One label as the labeller writes it. */
export interface Label {
  id: string;
  sense_id: string;
  definition_sha256: string | null;
  reason: string;
}

/** One row of the committed test set. */
export interface TestRow extends Draw {
  sense_id: string;
  definition_sha256: string | null;
  labelled_by: string;
  prompt_version: string;
  labelled_on: string;
}

async function check(lisvo: string, drawPath: string, labelsPath: string): Promise<void> {
  const db = openDictionary();
  const sentences = await allSentences(lisvo);
  const labels = new Map((await readJsonl<Label>(labelsPath)).map((label) => [label.id, label]));
  const labelledBy = process.env.TAP_LABELLED_BY ?? "grok";
  const labelledOn = process.env.TAP_LABELLED_ON ?? "";
  const kept: TestRow[] = [];
  const refused: string[] = [];
  for (const each of await readJsonl<Draw>(drawPath)) {
    const label = labels.get(each.id);
    if (label === undefined) {
      refused.push(`${each.id}: no label`);
      continue;
    }
    if (label.sense_id !== "none") {
      const senses = await sensesOf((await tapOf(db, sentenceOf(each, sentences), each.offset, true)).body);
      const sense = senses.find((candidate) => candidate.sense_id === label.sense_id);
      if (sense === undefined) {
        refused.push(`${each.id}: ${label.sense_id} is not a candidate`);
        continue;
      }
      if (sense.definition_sha256 !== label.definition_sha256) {
        refused.push(`${each.id}: definition_sha256 differs`);
        continue;
      }
    }
    kept.push({ ...each, sense_id: label.sense_id, definition_sha256: label.definition_sha256, labelled_by: labelledBy, prompt_version: PROMPT_VERSION, labelled_on: labelledOn });
  }
  await writeFile(TEST_SET, kept.map((row) => JSON.stringify(row)).join("\n") + "\n");
  console.log(`kept ${kept.length}, refused ${refused.length}${refused.length > 0 ? `:\n${refused.join("\n")}` : ""}`);
}

/** One parity row: the tagger sentence's forms, each form's Lexema pos codes as the server reads them, and lisvo's tags. */
export interface ParityRow {
  id: string;
  sentence_sha256: string;
  /** Where the sentence comes from, with its credit when it is licensed. */
  source?: TextSource;
  /** Only for a sentence whose text may be committed; lisvo's own are checked locally (`tags <lisvo> --check`). */
  forms?: string[];
  pos?: string[][];
  tags: string[];
}

type LisvoTagger = { tag(tokens: { form: string; pos: unknown }[]): string[]; posSet(codes: readonly string[]): unknown };

/** lisvo's own tagger, from the checkout, at the commit the port names. */
async function lisvoTagger(lisvo: string): Promise<LisvoTagger> {
  const italian = (await import(pathToFileURL(join(lisvo, "app/lib/tagger/italian.ts")).href)) as { italianTagger(): { tag(tokens: unknown[]): string[] } };
  const upos = (await import(pathToFileURL(join(lisvo, "app/lib/tagger/upos.ts")).href)) as { PosSet: { ofLexemaPos(codes: Iterable<string>): unknown } };
  return { tag: (tokens) => italian.italianTagger().tag(tokens), posSet: (codes) => upos.PosSet.ofLexemaPos(codes) };
}

/** The tagger sentence around a test row's tapped word, with each form's pos codes from one lookupBatch, as the server reads them. */
async function taggerInputs(db: LookupDatabase, sentence: string, offset: number): Promise<{ forms: string[]; pos: string[][] } | undefined> {
  const passage = Passage.of(sentence);
  const tapped = passage.wordStartingAt(offset);
  if (tapped === undefined) return undefined;
  const tokens = TaggerTokens.of(passage);
  const word = tokens.forWord(tapped.at);
  if (word === undefined) return undefined;
  const first = word.kind === "whole" ? word.token : word.tokens[0];
  const own = tokens.sentences().find((candidate) => candidate.includes(first));
  if (own === undefined) return undefined;
  const forms = own.map((token) => token.form);
  const keys = [...new Set(forms.filter((form) => /\p{L}/u.test(form)).map(wordKey))];
  const { answers } = await lookupBatch({ db, releaseId: RELEASE, queries: keys });
  const codesOf = new Map(keys.map((key, at) => {
    const answer = answers[at];
    return [key, answer.outcome === "found" ? [...new Set(answer.candidates.map((candidate) => candidate.pos))].sort() : []];
  }));
  return { forms, pos: forms.map((form) => (/\p{L}/u.test(form) ? (codesOf.get(wordKey(form)) ?? []) : [])) };
}

const portTags = (tagger: Awaited<ReturnType<typeof import("@lexema/tagger/italian.ts")["italianTagger"]>>, forms: readonly string[], pos: readonly string[][]): string[] =>
  tagger.tag(forms.map((form, at) => ({ form, pos: PosSet.ofLexemaPos(pos[at]) })));

/** Record lisvo's tags for every test sentence; check, locally, that the port tags each the same. */
async function tags(lisvo: string, write: boolean): Promise<void> {
  const db = openDictionary();
  const sentences = await allSentences(lisvo);
  const theirs = await lisvoTagger(lisvo);
  const { italianTagger } = await import("@lexema/tagger/italian.ts");
  const port = await italianTagger();
  const rows: ParityRow[] = [];
  const differ: string[] = [];
  for (const row of await readJsonl<TestRow>(TEST_SET)) {
    const inputs = await taggerInputs(db, sentenceOf(row, sentences), row.offset);
    if (inputs === undefined) continue;
    const tagged = theirs.tag(inputs.forms.map((form, at) => ({ form, pos: theirs.posSet(inputs.pos[at]) })));
    if (JSON.stringify(tagged) !== JSON.stringify(portTags(port, inputs.forms, inputs.pos))) differ.push(row.id);
    rows.push({ id: row.id, sentence_sha256: row.sentence_sha256, ...(committable(row.source) ? { source: row.source, ...inputs } : {}), tags: tagged });
  }
  // Every sentence of a committable text too, so the committed fixture is more than the few test rows that may carry their text.
  for (const sentence of sentences.filter((each) => committable(each.source))) {
    if (rows.some((row) => row.sentence_sha256 === sentence.sentence_sha256)) continue;
    const first = Passage.of(sentence.sentence).words[0];
    if (first === undefined) continue;
    const inputs = await taggerInputs(db, sentence.sentence, first.start);
    if (inputs === undefined) continue;
    const tagged = theirs.tag(inputs.forms.map((form, at) => ({ form, pos: theirs.posSet(inputs.pos[at]) })));
    if (JSON.stringify(tagged) !== JSON.stringify(portTags(port, inputs.forms, inputs.pos))) differ.push(`${sentence.text_id}#${sentence.sentence_index}`);
    rows.push({ id: `${sentence.text_id}#${sentence.sentence_index}`, sentence_sha256: sentence.sentence_sha256, source: sentence.source, ...inputs, tags: tagged });
  }
  console.log(`port vs lisvo ${"6a9e242"}: ${rows.length - differ.length} of ${rows.length} sentences tagged the same${differ.length > 0 ? `; differ: ${differ.join(", ")}` : ""}`);
  if (write) {
    const committed = rows.filter((row) => row.forms !== undefined);
    await writeFile(LISVO_TAGS, committed.map((row) => JSON.stringify(row)).join("\n") + "\n");
    console.log(`wrote ${committed.length} committable sentences with lisvo's tags into ${LISVO_TAGS}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "draw") await draw(args[0], args[1]);
  else if (command === "brief") await brief(args[0], args[1], args[2]);
  else if (command === "check") await check(args[0], args[1], args[2]);
  else if (command === "tags") await tags(args[0], args[1] !== "--check");
  else {
    console.error("usage: draw <lisvo> <out> | brief <lisvo> <draw> <out> | check <lisvo> <draw> <labels> | tags <lisvo> [--check]");
    process.exitCode = 2;
  }
}
