// The tap's wave reader (lexema-tap-p1 PLAN-PERF, speed-fix round): the
// dictionary as the tap's lookups reach it, with the reads they will make
// sent ahead, in the first D1 round trip, instead of one wait after another.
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
// - Ahead, in the first round trip, for the tapped word, every span around it
//   and every lemma those words' records name (`form_of_edge`): each
//   one-word statement the lookups have sent before, for all those words in
//   one statement (`fanOut`); and each keyed read (#393) for every record
//   those words spell, or every word, in one statement (`keyedAhead`).
//
// Which statements the lookups send is learned from the statements they sent
// in this isolate before (the SQL lookup() and lookupBatch() choose depends on
// the dictionary's tables), so the first tap an isolate answers reads as it did
// without this reader. Parameters are written into the statement as SQL
// literals, keys as one JSON array (`json_each`), so no statement binds more
// than the lookups' own; no LIKE pattern is added.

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
const LINK_READS: ReadonlySet<string> = new Set([BATCH_LEMMA_LINK_SQL, BATCH_ARCHIVE_LEMMA_LINK_SQL, CORRECTED_BATCH_LEMMA_LINK_SQL, CORRECTED_BATCH_ARCHIVE_LEMMA_LINK_SQL]);

/** What a parameter of a learned statement is. */
type Token = "release" | "word" | "list" | "empty" | "other";

/** A statement the lookups sent, as this isolate learned it. */
interface Learned {
  kind: "all" | "keys";
  sql: string;
  params: Token[];
  /** keyed reads: what their keys are. */
  keys?: "id" | "word";
  /** one-word reads: the columns of a row, in order. */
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
/** Set when a statement this reader wrote failed where the lookups' own did not: it stops writing them. */
let aheadBroken = false;

const literal = (value: string): string => "'" + value.replace(/'/g, "''") + "'";
const statementKey = (sql: string, params: readonly SqlValue[]): string => sql + "\u0000" + JSON.stringify(params);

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

/** Whether the rows read ahead answer a key: every row a read gives that key is among them. */
type Covered = (key: SqlValue) => boolean;

export interface WaveReader {
  db: LookupDatabase;
  /** Whether every answer this reader gave is D1's own: false sends the tap through the plain database. */
  settled(): Promise<boolean>;
}

/**
 * The reader for one tap. `words` are the keys the tap looks up as words:
 * the tapped word and every span around it.
 */
export function waveReader(
  base: LookupDatabase,
  { releaseId, words, keys }: { releaseId: string; words: readonly string[]; keys: readonly string[] },
): WaveReader {
  const exact = new Map<string, Promise<unknown[]>>();
  const upfront = new Set([...words, ...keys, ...keys.flatMap((key) => key.split(" "))]);
  const keyed = new Map<string, Promise<{ covered: Covered; byKey: Map<SqlValue, unknown[]> } | undefined>>();
  const listed = new Map<string, Promise<{ covered: Covered; rows: unknown[] } | undefined>>();
  const checks: Promise<boolean>[] = [];
  let failed = false;
  let wroteAhead = false;

  const watch = <T>(promise: Promise<T>): Promise<T> =>
    promise.catch((failure) => {
      failed = true;
      throw failure;
    });

  // What is read ahead.
  if (!aheadBroken && learned.size > 0) {
    const json = literal(JSON.stringify([...new Set(words)]));
    const served = "SELECT release_id FROM served_release WHERE master_release_id = " + literal(releaseId);
    const allKeys = [...new Set([...words, ...keys, ...keys.flatMap((key) => key.split(" "))])];
    // Multi-word headwords (it-phrase/v1): every lemma the sentence's words can
    // stand for (each word, the lemmas its records name, the headwords of the
    // records it spells), and every headword all of whose words are among them
    // (`h`). A key all of whose words are lemmas here is a headword exactly when
    // it is in `h`.
    const singleWords = [...new Set(allKeys.flatMap((key) => key.split(" ")).filter((word) => word !== ""))];
    const hop = (from: string): string =>
      "SELECT w FROM " + from + " UNION SELECT e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id WHERE lf.release_id IN (" + served +
      ") AND lf.surface_key IN (SELECT w FROM " + from + ") AND e.target_word_key IS NOT NULL UNION SELECT hw.surface_key FROM lookup_form lf JOIN lookup_form hw ON hw.record_id = lf.record_id AND hw.origin = 'headword' WHERE lf.release_id IN (" +
      served + ") AND lf.surface_key IN (SELECT w FROM " + from + ")";
    const headwords =
      "WITH RECURSIVE l0(w) AS (SELECT value FROM json_each(" + literal(JSON.stringify(singleWords)) + ")), l2(w) AS MATERIALIZED (" + hop("l0") + ")" +
      ", cand(k) AS MATERIALIZED (SELECT DISTINCT lf.surface_key FROM l2 JOIN lookup_form lf ON lf.release_id IN (" + served + ") AND lf.origin = 'headword' AND lf.surface_key > l2.w || ' ' AND lf.surface_key < l2.w || '!')" +
      ", split(k, rest, ok) AS (SELECT k, k || ' ', 1 FROM cand UNION ALL SELECT k, substr(rest, instr(rest, ' ') + 1), ok AND substr(rest, 1, instr(rest, ' ') - 1) IN (SELECT w FROM l2) FROM split WHERE rest <> '')" +
      ", h(k) AS (SELECT k FROM split WHERE rest = '' GROUP BY k HAVING min(ok) = 1 UNION SELECT lf.surface_key FROM lookup_form lf WHERE lf.release_id IN (" + served + ") AND lf.origin = 'headword' AND lf.surface_key IN (SELECT w FROM l2))";
    // The words the tap looks up: the tapped word and its spans, and the lemmas their records name.
    const wordsSql =
      "SELECT value AS w FROM json_each(" + json + ") UNION SELECT e.target_word_key FROM lookup_form lf JOIN form_of_edge e ON e.record_id = lf.record_id" +
      " WHERE lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + json + ")) AND e.target_word_key IS NOT NULL";
    const idsSql = "SELECT DISTINCT lf.record_id AS id FROM lookup_form lf WHERE lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT w FROM (" + wordsSql + "))";
    const wordList = "(SELECT json_group_array(w) FROM (" + wordsSql + "))";
    const keysJson = literal(JSON.stringify(allKeys));
    const keyList = "(SELECT json_group_array(w) FROM (SELECT value AS w FROM json_each(" + keysJson + ") UNION SELECT w FROM (" + wordsSql + ")))";
    const keyIds = "SELECT DISTINCT lf.record_id AS id FROM lookup_form lf WHERE lf.release_id IN (" + served + ") AND lf.surface_key IN (SELECT value FROM json_each(" + keysJson + "))";
    const idList = "(SELECT json_group_array(id) FROM (" + idsSql + "))";
    // And the phrases the records' `proverbs[]` name.
    const phrases =
      headwords +
      ", ex(k) AS (SELECT DISTINCT lower(replace(replace(CASE WHEN substr(x, 1, 1) = '(' AND substr(x, -1, 1) = ')' THEN trim(substr(x, 2, length(x) - 2)) ELSE x END, '’', ''''), '‘', '''')) FROM (SELECT trim(ltrim(trim(json_extract(p.value, '$.word')), '.…')) AS x FROM source_record_json j, json_each(j.raw_json, '$.proverbs') p WHERE j.record_id IN (SELECT id FROM (" + idsSql + ")) AND json_type(p.value, '$.word') = 'text') WHERE x <> '')";
    const phraseList = "(SELECT json_group_array(k) FROM (SELECT * FROM (" + phrases + " SELECT k FROM h UNION SELECT k FROM ex)))";
    let lists: Promise<{ words: Set<SqlValue>; ids: Set<SqlValue>; keyIds: Set<SqlValue>; phrase: Covered; lemma: Covered }> | undefined;
    const listsOf = () =>
      (lists ??= watch(
        base.all<{ words: string; ids: string; keyIds: string; lemmas: string; expressions: string }>(
          ("SELECT " + keyList + " AS words, " + idList + " AS ids, (SELECT json_group_array(id) FROM (" + keyIds + ")) AS keyIds" +
            ", (SELECT json_group_array(w) FROM (SELECT * FROM (" + phrases + " SELECT w FROM l2))) AS lemmas" +
            ", (SELECT json_group_array(k) FROM (SELECT * FROM (" + phrases + " SELECT k FROM ex))) AS expressions") as DictionaryRead,
          [],
        ),
      ).then(([row]) => {
        const lemmas = new Set(JSON.parse(row.lemmas) as string[]);
        const expressions = new Set(JSON.parse(row.expressions) as string[]);
        return {
          words: new Set(JSON.parse(row.words) as SqlValue[]),
          ids: new Set(JSON.parse(row.ids) as SqlValue[]),
          keyIds: new Set(JSON.parse(row.keyIds) as SqlValue[]),
          lemma: (key: SqlValue) => typeof key === "string" && lemmas.has(key),
          phrase: (key: SqlValue) => typeof key === "string" && (expressions.has(key) || key.split(" ").every((word) => word !== "" && lemmas.has(word))),
        };
      }));

    for (const one of learned.values()) {
      if (one.kind === "all" && LINK_READS.has(one.sql)) {
        // The links of every record the batch's keys spell; `linksOf` asks for those it found.
        const sql = withRelease(one.sql.replace(/\?1(?!\d)/g, "(SELECT json_group_array(id) FROM (" + keyIds + "))").replace(/\?3(?!\d)/g, "'[]'"), ["other", "release", "other"], 1, releaseId, (index) =>
          index === 2 ? undefined : "",
        );
        if (sql === undefined) continue;
        wroteAhead = true;
        const rows = watch(base.all<{ record_id: SqlValue }>(sql as DictionaryRead, []));
        listed.set(
          "links\u0000" + one.sql,
          Promise.all([rows, listsOf()]).then(
            ([answered, known]) => ({ covered: (key: SqlValue) => known.keyIds.has(key), rows: answered }),
            () => undefined,
          ),
        );
      } else if (one.kind === "all" && one.listColumn !== undefined && one.params.filter((token) => token === "list").length === 1) {
        const listAt = one.params.indexOf("list");
        const ofParticiples = one.sql === PAST_PARTICIPLES_SQL;
        const ofPhrases = one.sql === HEADWORD_SPELLING_SQL || ofParticiples;
        // The phrase keys as rows, not one JSON value: SQLite reads a subquery inside json_each() again for every row.
        const phraseRows = ofParticiples
          ? "(SELECT w FROM (SELECT * FROM (" + phrases + " SELECT w FROM l2)))"
          : "(SELECT k FROM (SELECT * FROM (" + phrases + " SELECT k FROM h UNION SELECT k FROM ex)))";
        const placeholder = "(SELECT value FROM json_each(?" + (listAt + 1) + "))";
        const sql = withRelease(ofPhrases ? one.sql.split(placeholder).join(phraseRows) : one.sql, one.params, 1, releaseId, (index) =>
          index === listAt + 1 ? (ofPhrases ? "" : keyList) : undefined,
        );
        if (sql === undefined) continue;
        wroteAhead = true;
        const rows = watch(base.all<unknown>(sql as DictionaryRead, []));
        listed.set(
          one.sql,
          Promise.all([rows, listsOf()]).then(
            ([answered, known]) => ({ covered: ofParticiples ? known.lemma : ofPhrases ? known.phrase : (key: SqlValue) => known.words.has(key), rows: answered }),
            () => undefined,
          ),
        );
      } else if (one.kind === "all") {
        const wordAt = one.params.indexOf("word");
        if (one.columns === undefined || wordAt < 0 || one.params.filter((token) => token === "word").length !== 1) continue;
        const inner = withRelease(one.sql, one.params, 1, releaseId, (index) => (index === wordAt + 1 ? "__w.value" : undefined));
        if (inner === undefined) continue;
        const sql = ("SELECT __w.value AS __key, (SELECT json_group_array(json_array(" + one.columns.map(column).join(", ") + ")) FROM (" + inner + ") AS __x) AS __rows FROM json_each(" + wordList + ") AS __w") as DictionaryRead;
        const columns = one.columns;
        const rows = watch(base.all<{ __key: string; __rows: string }>(sql, [])).then(
          (answered) => new Map(answered.map((row) => [row.__key, (JSON.parse(row.__rows) as SqlValue[][]).map((values) => Object.fromEntries(columns.map((name, at) => [name, values[at]])))] as const)),
        );
        wroteAhead = true;
        const paramsOf = (word: string): SqlValue[] => one.params.map((token) => (token === "word" ? word : token === "empty" ? "[]" : releaseId));
        // The tap's own words are known now; a lemma's once the rows come.
        for (const word of new Set(words)) exact.set(statementKey(one.sql, paramsOf(word)), rows.then((byWord) => byWord.get(word) ?? base.all(one.sql as DictionaryRead, paramsOf(word))));
        rows.then(
          (byWord) => {
            for (const [word, answer] of byWord) {
              const key = statementKey(one.sql, paramsOf(word));
              if (!exact.has(key)) exact.set(key, Promise.resolve(answer));
            }
          },
          () => undefined,
        );
      } else {
        if (one.keys === undefined || one.sql.split("json_each(?1)").length < 2) continue;
        const ofPhrases = one.sql === HEADWORD_KEY_SQL;
        const list = one.keys === "id" ? idList : ofPhrases ? phraseList : keyList;
        // HEADWORD_KEY_SQL's rows for a key are the key when it heads a served record; read here
        // with the list driving the join, as SQLite does not when the list is a subquery.
        const sql = ofPhrases
          ? "SELECT DISTINCT lf.surface_key AS set_key FROM (SELECT * FROM (" + phrases + " SELECT k FROM h UNION SELECT k FROM ex)) AS k CROSS JOIN lookup_form lf ON lf.release_id IN (" + served + ") AND lf.origin = 'headword' AND lf.surface_key = k.k"
          : withRelease(one.sql.split("json_each(?1)").join("json_each(" + list + ")"), one.params, 2, releaseId, () => undefined);
        if (sql === undefined || /\?1(?!\d)/.test(sql)) continue;
        wroteAhead = true;
        const ofKeys = one.keys;
        const rows = watch(base.all<{ set_key: SqlValue }>(sql as DictionaryRead, []));
        const entry = Promise.all([rows, listsOf()]).then(
          ([answered, known]) => {
            const byKey = new Map<SqlValue, unknown[]>();
            for (const row of answered) byKey.set(row.set_key, [...(byKey.get(row.set_key) ?? []), row]);
            const covered: Covered = ofKeys === "id" ? (key) => known.ids.has(key) : ofPhrases ? known.phrase : (key) => known.words.has(key);
            return { covered, byKey };
          },
          () => undefined,
        );
        keyed.set(statementKey(one.sql, one.params.map((token) => (token === "empty" ? "[]" : releaseId))), entry);
      }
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
    const column = one.listColumn;
    const pending = entry.then((held) =>
      held !== undefined && [...asked].every((value) => held.covered(value))
        ? held.rows.filter((row) => asked.has((row as Record<string, SqlValue>)[column]))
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
      if (keys.length > 0) {
        const tokens = params.map((value) => tokenOf(value, releaseId));
        learned.set(read, { kind: "keys", sql: read, params: tokens, keys: typeof keys[0] === "number" ? "id" : "word" });
      }
      const entry = await keyed.get(statementKey(read, params));
      const missing = entry === undefined ? keys : keys.filter((key) => !entry.covered(key));
      const fetched =
        missing.length === 0
          ? []
          : await watch(base.allOfKeys !== undefined ? base.allOfKeys<T>(read, missing, params) : base.all<T>(read, [JSON.stringify(missing), ...params]).then((rows) => rowsOfKeys<T>(rows, missing)));
      const byKey = new Map<SqlValue, T[]>();
      for (const row of fetched as (T & { set_key: SqlValue })[]) byKey.set(row.set_key, [...(byKey.get(row.set_key) ?? []), row]);
      return keys.flatMap((key) => (entry !== undefined && entry.covered(key) ? ((entry.byKey.get(key) ?? []) as T[]) : (byKey.get(key) ?? [])));
    },
  };

  return {
    db,
    async settled() {
      const agreed = (await Promise.all(checks)).every(Boolean);
      if (failed && wroteAhead) aheadBroken = true;
      return agreed && !failed;
    },
  };
}

/** Test-only: forget what this isolate learned, as a new isolate starts. */
export function forgetLearnedReads(): void {
  learned.clear();
  ofRelease.clear();
  aheadBroken = false;
}
