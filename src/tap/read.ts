// The tap's wave reader (lexema-tap-p1 PLAN-PERF, speed-fix round;
// lexema-tap-perf-reliability; lexema-tap-row-scans): the dictionary as the
// tap's lookups reach it, with the reads they will make sent ahead, in the
// first D1 round trip, instead of one wait after another.
//
// The tap still answers through `lookupBatch` and `lookup()`, unchanged
// (src/lookup is not modified). This reader sits between them and D1 and
// answers a read from rows it already holds when it can; every read it cannot
// answer goes to D1 as before. What it holds is only ever the rows D1 gives
// that same statement, so an answer is the same bytes either way
// (web/test/tapEquivalence.test.ts compares them):
//
// - Each statement once per tap: a statement two lookups send with the same
//   parameters is read once.
// - Statements of the release alone (the release row, the dictionary's
//   tables) are answered from the rows this isolate last read for them, and
//   are read again beside, in the same round trip. If D1 answers differently,
//   or any read fails, the tap is answered again without this reader.
// - Ahead, in the first round trip, for the tapped word, matching spans around
//   it and every lemma those words' records name (`form_of_edge`): read-ahead
//   statements are packed as JSON columns into dependency-grouped CTE
//   statements in the same D1 batch (Option G2):
//     * G-ids: `__words`, `__ids`, `__keyIds`, `__proverbs`; id-keyed reads,
//       link reads, expression headword reads, and id/expression lists.
//     * G-words: `__words`, `__keys`; word-keyed reads, word list reads,
//       one-word fan-out reads, and the word list.
//     * G-phrase (when multi-word windows exist): `l0`..`h` phrase CTEs;
//       `PAST_PARTICIPLES_SQL`, `HEADWORD_SPELLING_SQL`, and phrase lists.
//   Headword arms plan on the partial index `lookup_form_headword_by_key` and
//   embedded-form arms skip `avere`/`essere` keys while keeping the auxiliary
//   `NOT EXISTS` guard. Any statement whose columns are unknown or that would
//   push a group past `MAX_GROUP_SQL_BYTES` (90 KB) or `MAX_GROUP_SELECTS` (80)
//   falls back to its own per-statement CTE read (Option P).
//
// Which statements the lookups send is learned from the statements they sent
// in this isolate before (the SQL lookup() and lookupBatch() choose depends on
// the dictionary's tables), so the first tap an isolate answers reads as it did
// without this reader. Parameters are written into the statement as SQL
// literals, keys as one JSON array (`json_each`), so no statement binds more
// than the lookups' own; no LIKE pattern is added.

import { AUXILIARIES } from "../italian/phrase.js";
import {
  BATCH_ARCHIVE_LEMMA_LINK_SQL,
  BATCH_LEMMA_LINK_SQL,
  CORRECTED_BATCH_ARCHIVE_LEMMA_LINK_SQL,
  CORRECTED_BATCH_LEMMA_LINK_SQL,
} from "../lookup/batch.js";
import { HEADWORD_KEY_SQL } from "../lookup/expressions.js";
import { HEADWORD_SPELLING_SQL, PAST_PARTICIPLES_SQL } from "../lookup/phrase.js";
import { rowsOfKeys, type DictionaryRead, type KeyedRead, type LookupDatabase, type SqlValue } from "../lookup/database.js";

/** `lookupBatch`'s lemma links (`linksOf`): record ids as ?1, the release as ?2, page-entry lemma words as ?3. */
const LINK_READS: ReadonlySet<string> = new Set([BATCH_LEMMA_LINK_SQL, BATCH_ARCHIVE_LEMMA_LINK_SQL, CORRECTED_BATCH_ARCHIVE_LEMMA_LINK_SQL, CORRECTED_BATCH_LEMMA_LINK_SQL]);

/** How long to pause read-ahead after a transient D1 error before automatically resuming. */
export const TRANSIENT_COOLDOWN_MS = 5_000;

/** Soft SQL byte budget per grouped read-ahead statement (D1 hard limit is 100 KB). */
export const MAX_GROUP_SQL_BYTES = 90_000;

/** Soft SELECT-clause budget per grouped statement (stays below SQLite's nested-subquery limit). */
export const MAX_GROUP_SELECTS = 80;

const PERMANENT_SQL_ERROR =
  /SQLITE_ERROR|no such table|no such column|syntax error|ambiguous column|misuse of aggregate|too many SQL variables|wrong number of arguments|nested too deep/i;

/**
 * Whether a failure is a deterministic SQLite compile/schema error rather than
 * a transient D1 overload or transport error.
 */
export function isPermanentSqlError(failure: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = failure;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") return PERMANENT_SQL_ERROR.test(current);
    if (current instanceof Error) {
      if (PERMANENT_SQL_ERROR.test(current.message)) return true;
      current = current.cause;
      continue;
    }
    if (typeof current === "object" && "message" in current && typeof (current as { message?: unknown }).message === "string") {
      if (PERMANENT_SQL_ERROR.test((current as { message: string }).message)) return true;
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
      continue;
    }
    break;
  }
  return false;
}

/** What a parameter of a learned statement is. */
type Token = "release" | "word" | "list" | "empty" | "other";

/** A statement the lookups sent, as this isolate learned it. */
interface Learned {
  kind: "all" | "keys";
  sql: string;
  params: Token[];
  /** keyed reads: what their keys are. */
  keys?: "id" | "word";
  /** result columns of a row, in order, when verified against `columnsOf(sql)`. */
  columns?: string[];
  /** list reads: the column that names which element of the list a row answers. */
  listColumn?: string;
}

/** The names of a statement's result columns, read off its first SELECT list; undefined when it cannot be read. */
export function columnsOf(sql: string): string[] | undefined {
  const start = /^\s*SELECT\s+(DISTINCT\s+)?/i.exec(sql);
  if (start === null) return undefined;
  const items: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let item = "";
  for (let at = start[0].length; at < sql.length; at++) {
    const char = sql[at];
    if (quote !== undefined) {
      item += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth === 0 && char === ",") {
      items.push(item.trim());
      item = "";
      continue;
    }
    if (depth === 0 && /^\sFROM\s/i.test(sql.slice(at, at + 6))) {
      items.push(item.trim());
      const names = items.map((one) => {
        const alias = /\sAS\s+("?)([A-Za-z_][A-Za-z0-9_]*)\1$/i.exec(one);
        if (alias !== null) return alias[2];
        const bare = /(?:^|\.)([A-Za-z_][A-Za-z0-9_]*)$/.exec(one);
        return bare === null ? undefined : bare[1];
      });
      return names.some((name) => name === undefined) || new Set(names).size !== names.length ? undefined : (names as string[]);
    }
    item += char;
  }
  return undefined;
}

const learned = new Map<string, Learned>();
/** The rows each statement of the release alone answered last, by release. */
const ofRelease = new Map<string, unknown[]>();
/** Latched only on deterministic SQLite compile/schema errors from read-ahead SQL. */
let aheadBroken = false;
/** Timestamp (ms) until which read-ahead is paused after a transient D1 error. */
let aheadPausedUntil = 0;

const literal = (value: string): string => "'" + value.replace(/'/g, "''") + "'";
const auxKeys = "(" + [...AUXILIARIES].map(literal).join(", ") + ")";
const statementKey = (sql: string, params: readonly SqlValue[]): string => sql + "\u0000" + JSON.stringify(params);
const countSelects = (sql: string): number => (sql.match(/\bSELECT\b/gi) ?? []).length;

function tokenOf(value: SqlValue, releaseId: string): Token {
  if (value === releaseId) return "release";
  if (typeof value !== "string") return "other";
  if (value === "[]") return "empty";
  return value.startsWith("[") ? "list" : "word";
}

/** The statement with each release parameter written as a literal; undefined when another parameter is left. */
function withRelease(sql: string, params: readonly Token[], first: number, releaseId: string, keep: (index: number) => string | undefined): string | undefined {
  if (/\?(?!\d)/.test(sql)) return undefined;
  let out = sql;
  for (let at = params.length - 1; at >= 0; at--) {
    const index = at + first;
    const placeholder = new RegExp("\\?" + index + "(?!\\d)", "g");
    const kept = keep(index);
    if (kept !== undefined) out = out.replace(placeholder, kept);
    else if (params[at] === "release") out = out.replace(placeholder, literal(releaseId));
    else if (params[at] === "empty") out = out.replace(placeholder, "'[]'");
    else return undefined;
  }
  return /\?\d/.test(out) ? undefined : out;
}

/** A column as a JSON array element: text loses any JSON subtype, so it comes back as the same string. */
const column = (name: string): string => {
  const ref = "__x." + '"' + name.replace(/"/g, '""') + '"';
  return "CASE WHEN typeof(" + ref + ") = 'text' THEN " + ref + " || '' ELSE " + ref + " END";
};

const packRows = (body: string, columns: readonly string[]): string =>
  "(SELECT json_group_array(json_array(" + columns.map(column).join(", ") + ")) FROM (" + body + ") AS __x)";

const unpackRows = <T>(encoded: string, columns: readonly string[]): T[] =>
  (JSON.parse(encoded) as SqlValue[][]).map((values) => Object.fromEntries(columns.map((name, at) => [name, values[at]])) as T);

/**
 * Leading word pairs `(w_i, w_j)` that can form the first two lemma slots of
 * any multi-word headword matching `windows` under `it-phrase/v1`
 * (src/italian/phrase.ts:57-88, including auxiliary+participle slot collapse).
 */
function windowLeadingPairs(windows: readonly string[]): [string, string][] {
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  const add = (a: string, b: string): void => {
    const key = a + "\u0000" + b;
    if (!seen.has(key)) {
      seen.add(key);
      pairs.push([a, b]);
    }
  };
  for (const window of windows) {
    const parts = window.split(" ").filter((word) => word !== "");
    if (parts.length < 2) continue;
    add(parts[0], parts[1]);
    if (parts.length >= 3) {
      add(parts[1], parts[2]);
      add(parts[0], parts[2]);
    }
    if (parts.length >= 4) {
      add(parts[1], parts[3]);
    }
  }
  return pairs;
}

/** Consecutive word pairs `(w_i, w_{i+1})` in `windows`, for gating read-ahead past-participle lookups. */
function windowAdjacentPairs(windows: readonly string[]): [string, string][] {
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  for (const window of windows) {
    const parts = window.split(" ").filter((word) => word !== "");
    for (let i = 0; i + 1 < parts.length; i++) {
      const a = parts[i];
      const b = parts[i + 1];
      const key = a + "\u0000" + b;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push([a, b]);
      }
    }
  }
  return pairs;
}

/** Whether the rows read ahead answer a key: every row a read gives that key is among them. */
type Covered = (key: SqlValue) => boolean;

export interface WaveReader {
  db: LookupDatabase;
  /** Whether every answer this reader gave is D1's own: false sends the tap through the plain database. */
  settled(): Promise<boolean>;
}

interface PackedItem {
  col: string;
  expr: string;
  isHeadwordSpelling?: boolean;
  onRow: (row: Record<string, string>) => void;
  onError: (failure: unknown) => void;
  fallback: () => void;
}

/**
 * The reader for one tap. `words` are the keys the tap looks up as words:
 * the tapped word and every span around it.
 */
export function waveReader(
  base: LookupDatabase,
  { releaseId, words, keys, now = Date.now() }: { releaseId: string; words: readonly string[]; keys: readonly string[]; now?: number },
): WaveReader {
  const exact = new Map<string, Promise<unknown[]>>();
  const upfront = new Set([...words, ...keys, ...keys.flatMap((key) => key.split(" "))]);
  const keyed = new Map<string, Promise<{ covered: Covered; byKey: Map<SqlValue, unknown[]> } | undefined>>();
  const listed = new Map<string, Promise<{ covered: Covered; rows: unknown[] } | undefined>>();
  const checks: Promise<boolean>[] = [];
  let failed = false;
  let permanentFailure = false;
  let wroteAhead = false;

  const watch = <T>(promise: Promise<T>): Promise<T> =>
    promise.catch((failure) => {
      failed = true;
      if (isPermanentSqlError(failure)) permanentFailure = true;
      throw failure;
    });

  // What is read ahead.
  if (!aheadBroken && now >= aheadPausedUntil && learned.size > 0) {
    const served = "SELECT release_id FROM served_release WHERE master_release_id = " + literal(releaseId);
    const uniqueWords = [...new Set(words)];
    const json = literal(JSON.stringify(uniqueWords));
    const multiWordWindows = uniqueWords.filter((word) => word.includes(" "));
    const allKeys = [...new Set([...words, ...keys, ...keys.flatMap((key) => key.split(" "))])];

    // Exclude auxiliary-role embedded forms (#109) on embedded-form arms, and skip
    // avere/essere keys altogether on embedded-form arms so SQLite never scans their
    // 5,267 / 309 auxiliary rows. Headword arms plan on lookup_form_headword_by_key.
    const notAuxiliary =
      " AND NOT EXISTS (SELECT 1 FROM grammar_claim g WHERE g.record_id = lf.record_id AND g.scope = 'form' AND g.scope_index = lf.form_index AND g.status = 'stated' AND g.dimension = 'form-role' AND g.value = 'auxiliary')";
    // When the tapped word starts a 2-word window (e.g. auxiliary + participle "sono andata"),
    // also expand its immediate right neighbor's form_of_edge targets so compound-tense lemmas
    // (like "andare") are covered in round 1 without pulling all 308/5,246 auxiliary-role verbs.
    const tappedKey = words[0] ?? "";
    const rightNeighbors = multiWordWindows
      .map((win) => win.split(" "))
      .filter((parts) => parts.length === 2 && parts[0] === tappedKey && parts[1] !== "")
      .map((parts) => parts[1]);
    const edgeSeedJson = literal(JSON.stringify([...new Set([...uniqueWords, ...rightNeighbors])]));
    const keysJson = literal(JSON.stringify(allKeys));

    // Shared materialized CTEs.
    const wordsCte =
      "__words(value) AS MATERIALIZED (" +
      "SELECT value FROM json_each(" + json + ")" +
      " UNION SELECT e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id WHERE lf.origin = 'headword' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + edgeSeedJson + ")) AND e.target_word_key IS NOT NULL" +
      " UNION SELECT e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id WHERE lf.origin = 'embedded-form' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + edgeSeedJson + ") WHERE value NOT IN " + auxKeys + ") AND e.target_word_key IS NOT NULL" + notAuxiliary +
      ")";
    const idsCte =
      "__ids(value) AS MATERIALIZED (" +
      "SELECT lf.record_id FROM lookup_form lf WHERE lf.origin = 'headword' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM __words)" +
      " UNION SELECT lf.record_id FROM lookup_form lf WHERE lf.origin = 'embedded-form' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM __words WHERE value NOT IN " + auxKeys + ")" + notAuxiliary +
      ")";
    const keysCte =
      "__keys(value) AS MATERIALIZED (" +
      "SELECT value FROM json_each(" + keysJson + ")" +
      " UNION SELECT value FROM __words" +
      ")";
    const keyIdsCte =
      "__keyIds(value) AS MATERIALIZED (" +
      "SELECT lf.record_id FROM lookup_form lf WHERE lf.origin = 'headword' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + keysJson + "))" +
      " UNION SELECT lf.record_id FROM lookup_form lf WHERE lf.origin = 'embedded-form' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + keysJson + ") WHERE value NOT IN " + auxKeys + ")" + notAuxiliary +
      ")";
    const proverbsCte =
      "__proverbs(k) AS MATERIALIZED (" +
      "SELECT DISTINCT lower(replace(replace(CASE WHEN substr(x, 1, 1) = '(' AND substr(x, -1, 1) = ')' THEN trim(substr(x, 2, length(x) - 2)) ELSE x END, '’', ''''), '‘', '''')) AS k" +
      " FROM (SELECT trim(ltrim(trim(json_extract(p.value, '$.word')), '.…')) AS x FROM source_record_json j, json_each(j.raw_json, '$.proverbs') p WHERE j.record_id IN (SELECT value FROM __ids) AND json_type(p.value, '$.word') = 'text') WHERE x <> ''" +
      ")";

    // Multi-word headwords (it-phrase/v1), strictly scoped to `multiWordWindows`
    // and bounded by two-word window-start prefixes instead of whole-sentence
    // single-word prefix scans.
    const windowWords = [...new Set(multiWordWindows.flatMap((win) => win.split(" ").filter((word) => word !== "")))];
    const firstPairs = windowLeadingPairs(multiWordWindows);
    const adjPairs = windowAdjacentPairs(multiWordWindows);
    const hasWindowPhrases = windowWords.length > 0 && firstPairs.length > 0;

    const e12Cte =
      "l0(w) AS (SELECT value FROM json_each(" + literal(JSON.stringify(windowWords)) + "))" +
      ", e12(w, l) AS MATERIALIZED (" +
      "SELECT w, w FROM l0" +
      " UNION SELECT lf.surface_key, e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id WHERE lf.origin = 'headword' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT w FROM l0) AND e.target_word_key IS NOT NULL" +
      " UNION SELECT lf.surface_key, e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id WHERE lf.origin = 'embedded-form' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT w FROM l0 WHERE w NOT IN " + auxKeys + ") AND e.target_word_key IS NOT NULL" + notAuxiliary +
      ")";
    const pclTailCte =
      ", adj(a, b) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(" + literal(JSON.stringify(adjPairs)) + "))" +
      ", pc(w) AS MATERIALIZED (SELECT DISTINCT adj.b FROM adj JOIN e12 ON e12.w = adj.a WHERE e12.l IN " + auxKeys + ")" +
      ", pcl(value) AS MATERIALIZED (SELECT DISTINCT e12.l FROM pc JOIN e12 ON e12.w = pc.w)";
    const pclCte = e12Cte + pclTailCte;
    const edgeAndPrefixesTailCte =
      ", edge(w, l) AS MATERIALIZED (" +
      "SELECT w, l FROM e12" +
      " UNION SELECT lf.surface_key, hw.surface_key FROM lookup_form lf JOIN lookup_form hw ON hw.record_id = lf.record_id AND hw.origin = 'headword' WHERE lf.origin = 'embedded-form' AND lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT w FROM l0 WHERE w NOT IN " + auxKeys + ")" + notAuxiliary +
      ")" +
      ", l2(w) AS MATERIALIZED (SELECT DISTINCT l FROM edge)" +
      ", p0(a, b) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(" + literal(JSON.stringify(firstPairs)) + "))" +
      ", p2(prefix) AS MATERIALIZED (SELECT DISTINCT e1.l || ' ' || e2.l FROM p0 JOIN edge e1 ON e1.w = p0.a JOIN edge e2 ON e2.w = p0.b)";
    const headwordsTailCte =
      ", cand(k) AS MATERIALIZED (SELECT DISTINCT lf.surface_key FROM (" + served + ") sr CROSS JOIN p2 CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id AND lf.origin = 'headword' AND lf.surface_key >= p2.prefix AND lf.surface_key < p2.prefix || '!')" +
      ", split(k, rest, ok) AS (SELECT k, k || ' ', 1 FROM cand UNION ALL SELECT k, substr(rest, instr(rest, ' ') + 1), ok AND substr(rest, 1, instr(rest, ' ') - 1) IN (SELECT w FROM l2) FROM split WHERE rest <> '')" +
      ", h(value) AS (SELECT k FROM split WHERE rest = '' GROUP BY k HAVING min(ok) = 1 UNION SELECT lf.surface_key FROM lookup_form lf WHERE lf.release_id IN (" + served + ") AND lf.origin = 'headword' AND lf.surface_key IN (SELECT w FROM l2))";
    const headwordsCte = e12Cte + edgeAndPrefixesTailCte + headwordsTailCte;

    const wrapWith = (cte: string, body: string, recursive = false): DictionaryRead =>
      ("SELECT * FROM (WITH " + (recursive ? "RECURSIVE " : "") + cte + " " + body + ")") as DictionaryRead;

    const defer = <T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => undefined);
      return { promise, resolve, reject };
    };

    const gIdsRow = defer<Record<string, string>>();
    const gWordsRow = defer<Record<string, string>>();
    const gPhraseRow = defer<Record<string, string>>();

    const gIdsItems: PackedItem[] = [];
    const gWordsItems: PackedItem[] = [];
    const gPhraseItems: PackedItem[] = [];
    const standaloneFallbacks: (() => void)[] = [];
    let colSeq = 0;
    const nextCol = (): string => "r" + String(++colSeq);

    let needLists = false;
    const listsPromise = Promise.all([gIdsRow.promise, gWordsRow.promise, gPhraseRow.promise]).then(([idRow, wordRow, phraseRow]) => {
      const lemmas = new Set(JSON.parse(phraseRow.lemmas ?? "[]") as string[]);
      const prefixes = new Set(JSON.parse(phraseRow.prefixes ?? "[]") as string[]);
      const participleLemmas = new Set(JSON.parse(phraseRow.participleLemmas ?? "[]") as string[]);
      const expressions = new Set(JSON.parse(idRow.expressions ?? "[]") as string[]);
      return {
        words: new Set(JSON.parse(wordRow.words ?? "[]") as SqlValue[]),
        ids: new Set(JSON.parse(idRow.ids ?? "[]") as SqlValue[]),
        keyIds: new Set(JSON.parse(idRow.keyIds ?? "[]") as SqlValue[]),
        participleLemma: (key: SqlValue) => typeof key === "string" && participleLemmas.has(key),
        windowPhrase: (key: SqlValue) => {
          if (typeof key !== "string" || key === "") return false;
          const parts = key.split(" ");
          if (parts.length === 1) return lemmas.has(parts[0]);
          return prefixes.has(parts[0] + " " + parts[1]) && parts.every((word) => word !== "" && lemmas.has(word));
        },
        expression: (key: SqlValue) => typeof key === "string" && expressions.has(key),
      };
    });
    listsPromise.catch(() => undefined);

    for (const one of learned.values()) {
      if (one.kind === "all" && LINK_READS.has(one.sql)) {
        // The links of every record the batch's keys spell; `linksOf` asks for those it found.
        if (!one.sql.includes("json_each(?1)")) continue;
        const body = withRelease(one.sql.split("json_each(?1)").join("__keyIds").replace(/\?3(?!\d)/g, "'[]'"), ["other", "release", "other"], 1, releaseId, (index) =>
          index === 2 ? undefined : "",
        );
        if (body === undefined) continue;
        wroteAhead = true;
        needLists = true;
        const slot = defer<{ record_id: SqlValue }[]>();
        listed.set(
          "links\u0000" + one.sql,
          Promise.all([slot.promise, listsPromise]).then(
            ([answered, known]) => ({ covered: (key: SqlValue) => known.keyIds.has(key), rows: answered }),
            () => undefined,
          ),
        );
        const fallback = () => {
          watch(base.all<{ record_id: SqlValue }>(wrapWith(keyIdsCte, body), [])).then(slot.resolve, slot.reject);
        };
        if (one.columns !== undefined) {
          const cols = one.columns;
          const col = nextCol();
          gIdsItems.push({
            col,
            expr: packRows(body, cols),
            onRow: (row) => slot.resolve(unpackRows<{ record_id: SqlValue }>(row[col], cols)),
            onError: slot.reject,
            fallback,
          });
        } else {
          standaloneFallbacks.push(fallback);
        }
      } else if (one.kind === "all" && one.listColumn !== undefined && one.params.filter((token) => token === "list").length === 1) {
        const listAt = one.params.indexOf("list");
        const ofParticiples = one.sql === PAST_PARTICIPLES_SQL;
        const ofHeadwordSpelling = one.sql === HEADWORD_SPELLING_SQL;
        const ofPhrases = ofHeadwordSpelling || ofParticiples;
        if (ofPhrases && !hasWindowPhrases) continue;
        const listPlaceholder = "json_each(?" + (listAt + 1) + ")";
        if (!one.sql.includes(listPlaceholder)) continue;
        const cteTable = ofParticiples ? "pcl" : ofHeadwordSpelling ? "h" : "__keys";
        const body = withRelease(one.sql.split(listPlaceholder).join(cteTable), one.params, 1, releaseId, (index) =>
          index === listAt + 1 ? "" : undefined,
        );
        if (body === undefined) continue;
        wroteAhead = true;
        needLists = true;
        const slot = defer<unknown[]>();
        listed.set(
          one.sql,
          Promise.all([slot.promise, listsPromise]).then(
            ([answered, known]) => ({ covered: ofParticiples ? known.participleLemma : ofHeadwordSpelling ? known.windowPhrase : (key: SqlValue) => known.words.has(key), rows: answered }),
            () => undefined,
          ),
        );
        const cte = ofParticiples ? pclCte : ofHeadwordSpelling ? headwordsCte : wordsCte + ", " + keysCte;
        const fallback = () => {
          watch(base.all<unknown>(wrapWith(cte, body, ofHeadwordSpelling), [])).then(slot.resolve, slot.reject);
        };
        if (one.columns !== undefined) {
          const cols = one.columns;
          const col = nextCol();
          const target = ofPhrases ? gPhraseItems : gWordsItems;
          target.push({
            col,
            expr: packRows(body, cols),
            isHeadwordSpelling: ofHeadwordSpelling,
            onRow: (row) => slot.resolve(unpackRows<unknown>(row[col], cols)),
            onError: slot.reject,
            fallback,
          });
        } else {
          standaloneFallbacks.push(fallback);
        }
      } else if (one.kind === "all") {
        const wordAt = one.params.indexOf("word");
        if (one.columns === undefined || wordAt < 0 || one.params.filter((token) => token === "word").length !== 1) continue;
        const inner = withRelease(one.sql, one.params, 1, releaseId, (index) => (index === wordAt + 1 ? "__w.value" : undefined));
        if (inner === undefined) continue;
        wroteAhead = true;
        const columns = one.columns;
        const slot = defer<Map<string, unknown[]>>();
        const paramsOf = (word: string): SqlValue[] => one.params.map((token) => (token === "word" ? word : token === "empty" ? "[]" : releaseId));
        // The tap's own words are known now; a lemma's once the rows come.
        for (const word of uniqueWords) {
          const entry = slot.promise.then((byWord) => byWord.get(word) ?? base.all(one.sql as DictionaryRead, paramsOf(word)));
          entry.catch(() => undefined);
          exact.set(statementKey(one.sql, paramsOf(word)), entry);
        }
        slot.promise.then(
          (byWord) => {
            for (const [word, answer] of byWord) {
              const key = statementKey(one.sql, paramsOf(word));
              if (!exact.has(key)) exact.set(key, Promise.resolve(answer));
            }
          },
          () => undefined,
        );
        const fallback = () => {
          const sql = wrapWith(
            wordsCte,
            "SELECT __w.value AS __key, (SELECT json_group_array(json_array(" + columns.map(column).join(", ") + ")) FROM (" + inner + ") AS __x) AS __rows FROM __words AS __w",
          );
          watch(base.all<{ __key: string; __rows: string }>(sql, []))
            .then((answered) => new Map(answered.map((row) => [row.__key, unpackRows<unknown>(row.__rows, columns)] as const)))
            .then(slot.resolve, slot.reject);
        };
        const col = nextCol();
        const expr =
          "(SELECT json_group_array(json_array(__w.value || '', (SELECT json_group_array(json_array(" +
          columns.map(column).join(", ") +
          ")) FROM (" +
          inner +
          ") AS __x))) FROM __words AS __w)";
        gWordsItems.push({
          col,
          expr,
          onRow: (row) => {
            const entries = JSON.parse(row[col]) as [string, string][];
            slot.resolve(new Map(entries.map(([w, list]) => [w, unpackRows<unknown>(list, columns)] as const)));
          },
          onError: slot.reject,
          fallback,
        });
      } else {
        if (one.keys === undefined || one.sql.split("json_each(?1)").length < 2) continue;
        const ofExpressions = one.sql === HEADWORD_KEY_SQL;
        const cteTable = one.keys === "id" ? "__ids" : "__keys";
        // HEADWORD_KEY_SQL's rows for a key are the key when it heads a served record; read here
        // with __proverbs driving the join (no headwords CTE).
        const body = ofExpressions
          ? "SELECT DISTINCT lf.surface_key AS set_key FROM (" + served + ") sr CROSS JOIN __proverbs AS k CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id AND lf.origin = 'headword' AND lf.surface_key = k.k"
          : withRelease(one.sql.split("json_each(?1)").join(cteTable), one.params, 2, releaseId, () => undefined);
        if (body === undefined || /\?1(?!\d)/.test(body)) continue;
        wroteAhead = true;
        needLists = true;
        const ofKeys = one.keys;
        const slot = defer<{ set_key: SqlValue }[]>();
        const entry = Promise.all([slot.promise, listsPromise]).then(
          ([answered, known]) => {
            const byKey = new Map<SqlValue, unknown[]>();
            for (const row of answered) byKey.set(row.set_key, [...(byKey.get(row.set_key) ?? []), row]);
            const covered: Covered = ofKeys === "id" ? (key) => known.ids.has(key) : ofExpressions ? known.expression : (key) => known.words.has(key);
            return { covered, byKey };
          },
          () => undefined,
        );
        keyed.set(statementKey(one.sql, one.params.map((token) => (token === "empty" ? "[]" : releaseId))), entry);
        const cte = ofExpressions ? wordsCte + ", " + idsCte + ", " + proverbsCte : ofKeys === "id" ? wordsCte + ", " + idsCte : wordsCte + ", " + keysCte;
        const fallback = () => {
          watch(base.all<{ set_key: SqlValue }>(wrapWith(cte, body), [])).then(slot.resolve, slot.reject);
        };
        const cols = ofExpressions ? ["set_key"] : one.columns;
        if (cols !== undefined) {
          const col = nextCol();
          const target = ofExpressions || ofKeys === "id" ? gIdsItems : gWordsItems;
          target.push({
            col,
            expr: packRows(body, cols),
            onRow: (row) => slot.resolve(unpackRows<{ set_key: SqlValue }>(row[col], cols)),
            onError: slot.reject,
            fallback,
          });
        } else {
          standaloneFallbacks.push(fallback);
        }
      }
    }

    // Pack items into as few grouped CTE statements as possible while staying within
    // MAX_GROUP_SQL_BYTES (90 KB) and MAX_GROUP_SELECTS (80). The first chunk carries
    // the group's fixed list columns; any overflow chunks share the CTE without fixed columns.
    const dispatchGroup = (
      buildSql: (items: readonly PackedItem[], includeFixed: boolean) => DictionaryRead,
      items: PackedItem[],
      rowSlot: { resolve: (row: Record<string, string>) => void; reject: (failure: unknown) => void },
      mustRun: boolean,
    ): void => {
      const remaining = items.slice();
      const runChunk = (chunk: PackedItem[], sql: DictionaryRead, includeFixed: boolean): void => {
        watch(base.all<Record<string, string>>(sql, [])).then(
          ([row]) => {
            if (includeFixed) rowSlot.resolve(row);
            for (const item of chunk) {
              try {
                item.onRow(row);
              } catch (failure) {
                failed = true;
                item.onError(failure);
              }
            }
          },
          (failure) => {
            if (includeFixed) rowSlot.reject(failure);
            for (const item of chunk) item.onError(failure);
          },
        );
      };

      let firstChunk = true;
      while (remaining.length > 0 || (firstChunk && mustRun)) {
        const includeFixed = firstChunk;
        firstChunk = false;
        const chunk: PackedItem[] = [];
        for (let i = 0; i < remaining.length; ) {
          const candidate = [...chunk, remaining[i]];
          const sql = buildSql(candidate, includeFixed);
          if (sql.length <= MAX_GROUP_SQL_BYTES && countSelects(sql) <= MAX_GROUP_SELECTS) {
            chunk.push(remaining.splice(i, 1)[0]);
          } else {
            i++;
          }
        }
        if (chunk.length === 0 && !includeFixed) {
          // Single item exceeds group budget; fall back to P-form for it.
          remaining.shift()!.fallback();
          continue;
        }
        const sql = buildSql(chunk, includeFixed);
        runChunk(chunk, sql, includeFixed);
      }
      if (firstChunk) rowSlot.resolve({});
    };

    if (wroteAhead) {
      const gIdsFixed =
        "(SELECT json_group_array(value) FROM __ids) AS ids" +
        ", (SELECT json_group_array(value) FROM __keyIds) AS keyIds" +
        ", (SELECT json_group_array(k) FROM __proverbs) AS expressions";
      const gIdsCte = wordsCte + ", " + idsCte + ", " + keyIdsCte + ", " + proverbsCte;
      const selectList = (fixed: string, items: readonly PackedItem[], includeFixed: boolean): string =>
        "SELECT " + (includeFixed ? [fixed, ...items.map((item) => item.expr + " AS " + item.col)] : items.map((item) => item.expr + " AS " + item.col)).join(", ");

      dispatchGroup(
        (items, includeFixed) => wrapWith(gIdsCte, selectList(gIdsFixed, items, includeFixed)),
        gIdsItems,
        gIdsRow,
        needLists,
      );

      const gWordsFixed = "(SELECT json_group_array(value) FROM __keys) AS words";
      const gWordsCte = wordsCte + ", " + keysCte;
      dispatchGroup(
        (items, includeFixed) => wrapWith(gWordsCte, selectList(gWordsFixed, items, includeFixed)),
        gWordsItems,
        gWordsRow,
        needLists,
      );

      if (hasWindowPhrases && (needLists || gPhraseItems.length > 0)) {
        const gPhraseFixed =
          "(SELECT json_group_array(w) FROM l2) AS lemmas" +
          ", (SELECT json_group_array(prefix) FROM p2) AS prefixes" +
          ", (SELECT json_group_array(value) FROM pcl) AS participleLemmas";
        dispatchGroup(
          (items, includeFixed) => {
            const needHeadwords = items.some((item) => item.isHeadwordSpelling);
            const cte = e12Cte + pclTailCte + edgeAndPrefixesTailCte + (needHeadwords ? headwordsTailCte : "");
            return wrapWith(cte, selectList(gPhraseFixed, items, includeFixed), needHeadwords);
          },
          gPhraseItems,
          gPhraseRow,
          needLists,
        );
      } else {
        gPhraseRow.resolve({ lemmas: "[]", prefixes: "[]", participleLemmas: "[]" });
      }

      for (const runFallback of standaloneFallbacks) runFallback();
    }
  }

  const learnAll = (sql: string, params: readonly SqlValue[], rows: readonly unknown[]): void => {
    const tokens = params.map((value) => tokenOf(value, releaseId));
    const known = learned.get(sql);
    const parsed = columnsOf(sql);
    const seen = rows.length > 0 ? Object.keys(rows[0] as object) : undefined;
    const columns = parsed !== undefined && (seen === undefined || JSON.stringify(seen) === JSON.stringify(parsed)) ? parsed : undefined;
    const listAt = tokens.indexOf("list");
    let listColumn = known?.listColumn;
    if (listColumn === undefined && listAt >= 0 && rows.length > 0 && seen !== undefined) {
      const list = new Set(JSON.parse(params[listAt] as string) as SqlValue[]);
      listColumn = seen.find((name) => rows.every((row) => list.has((row as Record<string, SqlValue>)[name])));
    }
    if (known !== undefined && JSON.stringify(known.params) !== JSON.stringify(tokens)) {
      learned.set(sql, { kind: "all", sql, params: tokens.map((token, at) => (token === known.params[at] ? token : "other")), columns, listColumn });
    } else learned.set(sql, { kind: "all", sql, params: tokens, columns, listColumn });
  };

  /** The rows of a list read, from the read ahead of every key, when it covers every element asked. */
  const fromList = (sql: string, params: readonly SqlValue[]): Promise<unknown[]> | undefined => {
    if (LINK_READS.has(sql)) {
      const entry = listed.get("links\u0000" + sql);
      if (entry === undefined || params[2] !== "[]" || params[1] !== releaseId) return undefined;
      const ids = new Set(JSON.parse(params[0] as string) as SqlValue[]);
      const pending = entry.then((held) =>
        held !== undefined && [...ids].every((id) => held.covered(id))
          ? held.rows.filter((row) => ids.has((row as { record_id: SqlValue }).record_id))
          : watch(base.all(sql as DictionaryRead, params)),
      );
      exact.set(statementKey(sql, params), pending);
      return pending;
    }
    const entry = listed.get(sql);
    const one = learned.get(sql);
    if (entry === undefined || one?.listColumn === undefined) return undefined;
    const listAt = one.params.indexOf("list");
    if (params.some((value, at) => (at === listAt ? typeof value !== "string" : value !== (one.params[at] === "empty" ? "[]" : releaseId)))) return undefined;
    const asked = new Set(JSON.parse(params[listAt] as string) as SqlValue[]);
    // A list of words the tap did not send would wait for the read ahead only to be read again after it.
    if (sql !== HEADWORD_SPELLING_SQL && sql !== PAST_PARTICIPLES_SQL && ![...asked].every((value) => typeof value === "string" && upfront.has(value))) return undefined;
    const colName = one.listColumn;
    const pending = entry.then((held) =>
      held !== undefined && [...asked].every((value) => held.covered(value))
        ? held.rows.filter((row) => asked.has((row as Record<string, SqlValue>)[colName]))
        : watch(base.all(sql as DictionaryRead, params)),
    );
    exact.set(statementKey(sql, params), pending);
    return pending;
  };

  const db: LookupDatabase = {
    all<T>(sql: DictionaryRead, params: readonly SqlValue[]): Promise<T[]> {
      const key = statementKey(sql, params);
      const held = exact.get(key) ?? fromList(sql, params);
      if (held !== undefined) return held.then((rows) => rows.slice() as T[]);
      const alone = params.every((value) => value === releaseId);
      const before = alone ? ofRelease.get(releaseId + "\u0000" + key) : undefined;
      const read = watch(base.all<T>(sql, params)).then((rows) => {
        learnAll(sql, params, rows);
        if (alone) ofRelease.set(releaseId + "\u0000" + key, rows);
        return rows;
      });
      if (before !== undefined) {
        checks.push(read.then((rows) => JSON.stringify(rows) === JSON.stringify(before), () => false));
        const answer = Promise.resolve(before);
        exact.set(key, answer);
        return answer.then((rows) => rows.slice() as T[]);
      }
      exact.set(key, read as Promise<unknown[]>);
      return read.then((rows) => rows.slice());
    },
    async allOfKeys<T>(read: KeyedRead, keys: readonly SqlValue[], params: readonly SqlValue[]): Promise<T[]> {
      if (keys.length > 0 && !learned.has(read)) {
        const tokens = params.map((value) => tokenOf(value, releaseId));
        learned.set(read, { kind: "keys", sql: read, params: tokens, keys: typeof keys[0] === "number" ? "id" : "word", columns: columnsOf(read) });
      }
      const entry = await keyed.get(statementKey(read, params));
      const missing = entry === undefined ? keys : keys.filter((key) => !entry.covered(key));
      const fetched =
        missing.length === 0
          ? []
          : await watch(base.allOfKeys !== undefined ? base.allOfKeys<T>(read, missing, params) : base.all<T>(read, [JSON.stringify(missing), ...params]).then((rows) => rowsOfKeys<T>(rows, missing)));
      if (keys.length > 0) {
        const tokens = params.map((value) => tokenOf(value, releaseId));
        const parsed = columnsOf(read);
        const seen = fetched.length > 0 ? Object.keys(fetched[0] as object) : undefined;
        const columns = parsed !== undefined && (seen === undefined || JSON.stringify(seen) === JSON.stringify(parsed)) ? parsed : undefined;
        learned.set(read, { kind: "keys", sql: read, params: tokens, keys: typeof keys[0] === "number" ? "id" : "word", columns });
      }
      const byKey = new Map<SqlValue, T[]>();
      for (const row of fetched as (T & { set_key: SqlValue })[]) byKey.set(row.set_key, [...(byKey.get(row.set_key) ?? []), row]);
      return keys.flatMap((key) => (entry !== undefined && entry.covered(key) ? ((entry.byKey.get(key) ?? []) as T[]) : (byKey.get(key) ?? [])));
    },
  };

  return {
    db,
    async settled() {
      const agreed = (await Promise.all(checks)).every(Boolean);
      if (failed && wroteAhead) {
        if (permanentFailure) aheadBroken = true;
        else aheadPausedUntil = Math.max(aheadPausedUntil, now + TRANSIENT_COOLDOWN_MS);
      }
      return agreed && !failed;
    },
  };
}

/** Test-only: forget what this isolate learned, as a new isolate starts. */
export function forgetLearnedReads(): void {
  learned.clear();
  ofRelease.clear();
  aheadBroken = false;
  aheadPausedUntil = 0;
}
