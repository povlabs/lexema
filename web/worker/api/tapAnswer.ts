// `POST /v1/tap`'s answer (docs/TAP.md "Response", lexema-tap-p1 PLAN step 7):
// the span the tapped word sits in, read in one `lookupBatch` call
// (src/tap/spans.ts), then one full `lookup()` of that span for its senses,
// labels and form-of grammar, the candidates as `/v1/lookup` makes them
// (`candidatesOf`), ordered by ranker R0 (src/tap/r0.ts). The body is built only
// from the request, the release and sorted data: no clock, no randomness, so
// one request, release and ranker always give the same bytes.

import { lookup } from "@lexema/lookup/lookup.ts";
import { shapeKeysOf } from "@lexema/lookup/wordShape.ts";
import type { LookupDatabase } from "@lexema/lookup/database.ts";
import { entryKey, isFormOfReading, lemmasOfPartOfSpeech, type LemmaTarget, type LookupResult } from "@lexema/lookup/types.ts";
import { italianTagger, italianTaggerLoaded } from "@lexema/tagger/italian.ts";
import type { Tagger } from "@lexema/tagger/tagger.ts";
import { rankR0, R0_RANKER, type Band, type R0Candidate, type R0Ranking, type RankedSense } from "@lexema/tap/r0.ts";
import { waveReader } from "@lexema/tap/read.ts";
import { readSpan, spanQueries, windowsAround, type Clock, type SpanReading } from "@lexema/tap/spans.ts";
import type { Answer, Timing } from "./answer.ts";
import { candidatesOf, declaredLemmaJson, idOf, matchOf, resultJson, type GrammarPlace, type LemmaReader, type ResultJson } from "./lookupAnswer.ts";
import { readLookupFilters, type LookupFilters } from "./lookupFilters.ts";
import type { TapRequest } from "./tapRequest.ts";

/** One sense as a tap answers it: `pick` adds the confidence and the band. */
export interface TapSenseJson {
  entry_id: string;
  lemma: string;
  pos: string;
  /** How the span reaches the lemma when it is one of its forms, with the places that form fills; null otherwise. */
  form_of: { via: "form_of"; grammar: GrammarPlace[] } | null;
  /** `<entry_id>#<definition_index>`, or `<entry_id>#none` for a candidate with no definition. */
  sense_id: string;
  /** SHA-256 of `definition`'s UTF-8 bytes, lower-case hex; null with no definition. */
  definition_sha256: string | null;
  definition: string | null;
  labels: string[];
  gloss: { lang: "it"; text: string | null; origin: "source" | "none" };
}

export type TapPickJson = TapSenseJson & { confidence: number; band: Band };

export interface TapJson {
  release_id: string;
  ranker: typeof R0_RANKER;
  span: { text: string; start: number; end: number; headword: string | null };
  pick: TapPickJson | null;
  alternates: TapSenseJson[];
  /** With `all: true`: every candidate of the span, as `/v1/lookup` returns them. */
  lookup?: ResultJson[];
}

/** One candidate as R0 reads it, with what its senses are shown as. */
interface TapCandidate extends R0Candidate<TapSense> {
  json: ResultJson;
  formOf: TapSenseJson["form_of"];
}

interface TapSense {
  index: number | null;
  labels: readonly string[];
  definition: string | null;
}

/** Every lookup filter left open: a tap reads the whole candidate. */
const OPEN_FILTERS: LookupFilters = (() => {
  const read = readLookupFilters(new URLSearchParams());
  if (!read.ok) throw new Error("the lookup filters refuse an empty query string");
  return read.filters;
})();

/** Lower-case hex SHA-256 of a text's UTF-8 bytes. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A lemma a form-of record names, read once per tap, as `/v1/lookup` reads it. */
function lemmaReader(db: LookupDatabase, releaseId: string): LemmaReader {
  const results = new Map<string, Promise<LookupResult>>();
  return async (target: LemmaTarget) => {
    let result = results.get(target.word);
    if (result === undefined) {
      result = lookup({ db, releaseId, query: target.word });
      results.set(target.word, result);
    }
    const answer = await result;
    return answer.outcome === "found" ? answer.readings.find((reading) => entryKey(reading) === entryKey(target)) : undefined;
  };
}

/**
 * Start reading every lemma `candidatesOf` will ask `readLemma` for, all at
 * once, so their reads share D1 round trips instead of following one another.
 * The reader keeps each by word, so `candidatesOf` then awaits reads already
 * on their way and builds exactly the candidates it builds without this. A
 * failed read is left for `candidatesOf` to meet.
 */
function startLemmaReads(result: LookupResult, readLemma: LemmaReader): void {
  if (result.outcome !== "found" || result.route.kind === "phrase") return;
  for (const reading of result.readings) {
    if (!isFormOfReading(reading)) continue;
    for (const lemma of lemmasOfPartOfSpeech(reading.pos, reading.lemmaLinks)) readLemma(lemma).catch(() => undefined);
  }
}

/** A candidate's senses: its top-level definitions in order, or one empty sense when it has none. */
const sensesOf = (json: ResultJson): TapSense[] => {
  const definitions = json.definitions ?? [];
  return definitions.length === 0
    ? [{ index: null, labels: [], definition: null }]
    : definitions.map((definition, index) => ({ index, labels: definition.labels, definition: definition.definition }));
};

/** The span's candidates as `/v1/lookup` makes them, each with its senses. */
async function candidatesOfSpan(result: LookupResult, readLemma: LemmaReader): Promise<TapCandidate[]> {
  if (result.outcome === "found") {
    const candidates = await candidatesOf(result, readLemma);
    return candidates.map((candidate) => {
      const json = resultJson(candidate, OPEN_FILTERS, []);
      const grammar = matchOf(candidate).grammar;
      return {
        pos: candidate.reading.pos,
        grammar,
        senses: sensesOf(json),
        json,
        formOf: candidate.via === "form_of" ? { via: "form_of", grammar } : null,
      };
    });
  }
  if (result.outcome === "declared-lemma") {
    return declaredLemmaJson(result, OPEN_FILTERS).results.map((json) => ({ pos: json.pos, grammar: [], senses: sensesOf(json), json, formOf: null }));
  }
  return [];
}

async function senseJson({ candidate, sense }: RankedSense<TapCandidate, TapSense>): Promise<TapSenseJson> {
  const { json } = candidate;
  return {
    entry_id: json.id,
    lemma: json.word,
    pos: json.pos,
    form_of: candidate.formOf,
    sense_id: `${json.id}#${sense.index ?? "none"}`,
    definition_sha256: sense.definition === null ? null : await sha256(sense.definition),
    definition: sense.definition,
    labels: [...sense.labels],
    gloss: { lang: "it", text: sense.definition, origin: sense.definition === null ? "none" : "source" },
  };
}

/** What the endpoint passes besides the request: the dictionary, and how the model and the clock are reached. */
export interface TapDependencies {
  db: LookupDatabase;
  releaseId: string;
  tagger?: () => Promise<Pick<Tagger, "tag">>;
  clock?: Clock;
  /** Wall-clock timestamp (ms since epoch) for waveReader cooldown; defaults to `Date.now()`. */
  now?: number;
  /**
   * Test-only: read in the order before the speed-fix round (the span, then
   * the lookup, then each lemma in turn), the reference the overlapped reads
   * are compared with byte for byte (web/test/tapEquivalence.test.ts).
   */
  sequential?: boolean;
  /**
   * Test-only: false reads every statement from `db` as it is asked
   * (overlapped, without the wave reader of src/tap/read.ts).
   */
  waves?: boolean;
}

/** What one tap did, for its log line: never the sentence, the word or the offset. */
export interface TapTrace {
  release: string;
  ranker: typeof R0_RANKER;
  band: Band | "not-found";
  spanWords: number;
  candidates: number;
  queries: number;
  tag: string;
  filter: R0Ranking<unknown, unknown>["filter"] | "none";
  modelLoaded: boolean;
  timings: Timing;
}

/**
 * The keys the tap's lookups may read as words: the span's batch, every word
 * of the passage, and the spellings word shape reads for each (`shapeKeysOf`).
 */
function tapKeys(request: TapRequest): string[] {
  const keys = [...spanQueries(request.passage, request.tapped), ...request.passage.words.map((word) => word.key)];
  return [...new Set([...keys, ...keys.filter((key) => !key.includes(" ")).flatMap(shapeKeysOf)])];
}

/**
 * Answer one tap the endpoint has read. Without `all`, the dictionary is read
 * through the tap's wave reader (src/tap/read.ts), which sends the reads the
 * lookups will make ahead, in the first D1 round trip; if any answer it gave
 * may not be D1's own (a read failed, or the release's rows changed), the tap
 * is answered again straight from the dictionary. With `all`, the lookups
 * read the dictionary directly.
 */
export async function answerTap(request: TapRequest, dependencies: TapDependencies): Promise<{ answer: Answer; trace: TapTrace }> {
  if (request.all || dependencies.sequential || dependencies.waves === false) return answerFrom(request, dependencies, dependencies.db);
  const reader = waveReader(dependencies.db, {
    releaseId: dependencies.releaseId,
    words: [request.tapped.key, ...windowsAround(request.passage, request.tapped).map((window) => window.key)],
    keys: tapKeys(request),
    now: dependencies.now,
  });
  let answered: { answer: Answer; trace: TapTrace };
  try {
    answered = await answerFrom(request, dependencies, reader.db);
  } catch (failure) {
    if (await reader.settled()) throw failure;
    return answerFrom(request, dependencies, dependencies.db);
  }
  return (await reader.settled()) ? answered : answerFrom(request, dependencies, dependencies.db);
}

async function answerFrom(request: TapRequest, dependencies: TapDependencies, db: LookupDatabase): Promise<{ answer: Answer; trace: TapTrace }> {
  const { releaseId } = dependencies;
  const clock = dependencies.clock ?? (() => performance.now());
  const modelLoaded = italianTaggerLoaded();
  const readLemma = lemmaReader(db, releaseId);
  // Speed-fix round (PLAN-PERF): the span is the tapped word unless a longer
  // window is found, so the word's own lookup, and the lemmas it names, are
  // read beside the span's batch, in the same D1 round trips. The calls are
  // the ones the sequential order makes, so the answer is the same.
  const word = request.tapped.key;
  const wordLookup = dependencies.sequential ? undefined : lookup({ db, releaseId, query: word });
  if (wordLookup !== undefined) wordLookup.then((result) => startLemmaReads(result, readLemma), () => undefined);
  const reading: SpanReading = await readSpan({
    db,
    releaseId,
    passage: request.passage,
    sentence: request.sentence,
    tapped: request.tapped,
    tagger: dependencies.tagger ?? italianTagger,
    clock,
  });
  const { span } = reading;

  const looked = clock();
  const result = wordLookup !== undefined && span.key === word ? await wordLookup : await lookup({ db, releaseId, query: span.key });
  if (result.outcome === "rejected") throw new Error("a span the tap read was refused by the lookup");
  if (!dependencies.sequential) startLemmaReads(result, readLemma);
  const candidates = await candidatesOfSpan(result, readLemma);
  const ranking = clock();

  const head = {
    release_id: result.release.releaseId,
    ranker: R0_RANKER,
    span: {
      text: span.text,
      start: span.start,
      end: span.end,
      headword: span.words === 1 ? null : result.outcome === "found" && result.route.kind === "phrase" ? result.readings[0].word : span.key,
    },
  } as const;
  const tag = reading.tag.kind === "tagged" ? reading.tag.tag : undefined;
  const [first, ...rest] = candidates;
  let body: TapJson;
  let band: TapTrace["band"] = "not-found";
  let filter: TapTrace["filter"] = "none";
  if (first === undefined) {
    body = { ...head, pick: null, alternates: [] };
  } else {
    const ranked = rankR0([first, ...rest], tag);
    band = ranked.band;
    filter = ranked.filter;
    body = {
      ...head,
      pick: { ...(await senseJson(ranked.pick)), confidence: ranked.confidence, band: ranked.band },
      alternates: await Promise.all(ranked.alternates.map(senseJson)),
      ...(request.all ? { lookup: candidates.map((candidate) => candidate.json) } : {}),
    };
  }
  const timings: Timing = {
    span: reading.timings.span,
    candidates: ranking - looked,
    tagger: reading.timings.tagger,
    rank: clock() - ranking,
  };
  return {
    answer: { status: first === undefined ? 404 : 200, body, timing: timings },
    trace: {
      release: head.release_id,
      ranker: R0_RANKER,
      band,
      spanWords: span.words,
      candidates: candidates.length,
      queries: reading.queries,
      tag: reading.tag.kind === "tagged" ? reading.tag.tag : reading.tag.kind,
      filter,
      modelLoaded,
      timings,
    },
  };
}
