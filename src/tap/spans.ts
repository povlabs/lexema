// Span resolution and tagging for `/v1/tap` (docs/TAP.md "Span resolution on
// the server", lexema-tap-p1 PLAN step 4). Every word the tap needs is read in
// ONE `lookupBatch` call, through the rules the batch already runs (it-phrase,
// essere agreement, pronominal pairs, word shape, accentless spellings,
// declared lemmas): each span of the tapped word's sentence that holds it (2 to
// `MAX_PHRASE_WORDS` words), the tapped word itself, and every word of its
// tagger sentence, whose candidates' parts of speech are the tagger's
// `PosSet`s, as lisvo builds them (`PosSet.ofReadings`). `src/lookup/` is not changed.

import { MAX_PHRASE_WORDS } from "../italian/phrase.js";
import { lookupBatch, type BatchAnswer, type BatchLookup } from "../lookup/batch.js";
import type { LookupDatabase } from "../lookup/database.js";
import { rejectionOf } from "../lookup/lookup.js";
import type { Tagger } from "../tagger/tagger.js";
import { TaggerTokens } from "../tagger/taggerTokens.js";
import { PosSet, type Upos } from "../tagger/upos.js";
import { wordKey, type Passage, type WordToken } from "./sentence.js";

/**
 * Articles, as lisvo's `app/lib/context.ts` (`ARTICLES`, at `6a9e242`) lists them.
 * Lexema reads an article and one word as the word alone (#738, #766), so such
 * a span is found and is still no multi-word headword.
 */
export const ARTICLES: ReadonlySet<string> = new Set(["il", "lo", "la", "i", "gli", "le", "l'", "un", "uno", "una", "un'"]);

/** A run of the sentence's words that holds the tapped word: its first and last word, and its query. */
export interface Window {
  first: WordToken;
  last: WordToken;
  /** The words' keys joined by one space, as Lexema reads a query. */
  key: string;
  words: number;
}

/** The text the tap answers: the tapped word, or the multi-word headword it sits in. */
export interface TapSpan {
  /** As the sentence writes it. */
  text: string;
  /** UTF-16 offsets into the sentence. */
  start: number;
  end: number;
  /** The query the span is looked up by. */
  key: string;
  words: number;
}

/** Why the tapped word has a tag, or why it has none. */
export type TagOutcome =
  | { kind: "tagged"; tag: Upos }
  /** The word is several tagger tokens (`della`), or shares them (`S.p.A.`): no tag of its own, as in lisvo. */
  | { kind: "split" | "merged" }
  /** A word of its tagger sentence is one Lexema refused to read. */
  | { kind: "unread" };

/** Whether a window is one article and the one word after it: `il pranzo`. */
export const isArticleAndWord = (window: Window): boolean => window.words === 2 && ARTICLES.has(window.first.key);

/**
 * Every window of the tapped word's sentence that holds it, 2 to
 * `MAX_PHRASE_WORDS` words, longest first and, of two as long, the one that
 * starts first. No window crosses a sentence's end (`Passage`'s sentences).
 */
export function windowsAround(passage: Passage, tapped: WordToken): Window[] {
  const sentence = passage.sentenceOf(tapped);
  const at = sentence.indexOf(tapped);
  const windows: Window[] = [];
  for (let first = Math.max(0, at - MAX_PHRASE_WORDS + 1); first <= at; first++) {
    for (let last = Math.max(at, first + 1); last < Math.min(sentence.length, first + MAX_PHRASE_WORDS); last++) {
      const words = sentence.slice(first, last + 1);
      const window = { first: words[0], last: words[words.length - 1], key: words.map((word) => word.key).join(" "), words: words.length };
      if (!isArticleAndWord(window) && rejectionOf(window.key) === undefined) windows.push(window);
    }
  }
  return windows.sort((a, b) => b.words - a.words || a.first.at - b.first.at);
}

/** The tagger sentence the tapped word's one token is in, or how the word reads otherwise. */
function taggerSentence(passage: Passage, tapped: WordToken): { kind: "whole"; sentence: readonly { form: string }[]; at: number } | { kind: "split" | "merged" | "unread" } {
  const tokens = TaggerTokens.of(passage);
  const word = tokens.forWord(tapped.at);
  if (word === undefined) return { kind: "unread" };
  if (word.kind !== "whole") return { kind: word.kind };
  const sentence = tokens.sentences().find((candidate) => candidate.includes(word.token));
  return sentence === undefined ? { kind: "unread" } : { kind: "whole", sentence, at: sentence.indexOf(word.token) };
}

/** A tagger token's query, or none for a token with no letter (punctuation, a number). */
const tokenKey = (form: string): string | undefined => (/\p{L}/u.test(form) ? wordKey(form) : undefined);

/** What one tap reads before its full lookup: the batch, the span, and the tapped word's tag. */
export interface SpanReading {
  span: TapSpan;
  tag: TagOutcome;
  /** How many queries the one batch sent. */
  queries: number;
  release: BatchLookup["release"];
  /** Milliseconds spent on the batch read, and on loading the model and tagging. */
  timings: { span: number; tagger: number };
}

/** The keys the span's one batch reads: the tapped word, each window around it, and each word of its tagger sentence. */
export function spanQueries(passage: Passage, tapped: WordToken): string[] {
  const windows = windowsAround(passage, tapped);
  const tagging = taggerSentence(passage, tapped);
  const tokenKeys = tagging.kind === "whole" ? tagging.sentence.map((token) => tokenKey(token.form)) : [];
  return [...new Set([tapped.key, ...windows.map((window) => window.key), ...tokenKeys.filter((key) => key !== undefined)])];
}

/** The clock timings read: `performance.now()`, which a Worker advances only on I/O. */
export type Clock = () => number;

/**
 * The span the tap answers and the tapped word's tag, in one `lookupBatch`
 * call. The longest window Lexema has (any route the batch runs) wins; of two
 * as long, the one that starts first; else the tapped word.
 */
export async function readSpan({
  db,
  releaseId,
  passage,
  sentence,
  tapped,
  tagger,
  clock,
  batch = lookupBatch,
}: {
  db: LookupDatabase;
  releaseId: string;
  passage: Passage;
  /** The text the tap was sent, which the offsets count in. */
  sentence: string;
  tapped: WordToken;
  tagger: () => Promise<Pick<Tagger, "tag">>;
  clock: Clock;
  /** The one batched read; a test passes a wrapper to count calls. */
  batch?: typeof lookupBatch;
}): Promise<SpanReading> {
  const started = clock();
  const windows = windowsAround(passage, tapped);
  const tagging = taggerSentence(passage, tapped);
  const tokenKeys = tagging.kind === "whole" ? tagging.sentence.map((token) => tokenKey(token.form)) : [];
  const queries = spanQueries(passage, tapped);
  const read = await batch({ db, releaseId, queries });
  const answerOf = new Map<string, BatchAnswer>(queries.map((query, at) => [query, read.answers[at]]));
  const found = windows.find((window) => answerOf.get(window.key)?.outcome === "found");
  const span: TapSpan =
    found === undefined
      ? { text: sentence.slice(tapped.start, tapped.end), start: tapped.start, end: tapped.end, key: tapped.key, words: 1 }
      : { text: sentence.slice(found.first.start, found.last.end), start: found.first.start, end: found.last.end, key: found.key, words: found.words };
  const spanRead = clock();

  let tag: TagOutcome;
  if (tagging.kind !== "whole") tag = { kind: tagging.kind };
  else {
    const sets = tokenKeys.map((key) => {
      if (key === undefined) return PosSet.EMPTY;
      const answer = answerOf.get(key);
      if (answer === undefined || answer.outcome === "rejected") return undefined;
      return answer.outcome === "found" ? PosSet.ofReadings(answer.candidates) : PosSet.EMPTY;
    });
    if (sets.some((set) => set === undefined)) tag = { kind: "unread" };
    else {
      const tags = (await tagger()).tag(tagging.sentence.map((token, at) => ({ form: token.form, pos: sets[at] as PosSet })));
      tag = { kind: "tagged", tag: tags[tagging.at] };
    }
  }
  return { span, tag, queries: queries.length, release: read.release, timings: { span: spanRead - started, tagger: clock() - spanRead } };
}
