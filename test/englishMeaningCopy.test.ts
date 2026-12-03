// The copy step of English meanings (ADR 0038, #933): rule
// `enwiktionary-meaning/v2` reads the pinned English Wiktionary extract,
// copies a clear match as a `copied` meaning with its rule, pin and page, and
// leaves every other sense to the agent with the extract's candidates. Read
// over the development fixture, seeded the way `pnpm run seed:dev` seeds D1,
// against a small extract written here and pinned to its own bytes.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { ENWIKTIONARY_EXTRACT, extractArchive, extractRecords, type ExtractPin } from "../src/englishMeaning/enwiktionaryExtract.js";
import { addRecord, cleanGloss, entryKey, pageUrlOf, realSenseOf, RULE_VERSION, tierOf, type EnglishSense } from "../src/englishMeaning/enwiktionaryMeaning.js";
import { countsOf, planCopy, type CopySense } from "../src/englishMeaning/meaningCopy.js";
import { readMeaningPages, type MeaningPage } from "../src/englishMeaning/meaningPages.js";
import { byKey, insertSql, rowsOfHeadwordsSql, type MeaningRow } from "../src/englishMeaning/meaningStore.js";
import { planLines, readEnglish } from "../src/englishMeaning/meaningCopyCli.js";
import { seedSql } from "../src/import/seedSql.js";
import { fromNodeSqlite } from "../src/lookup/database.js";
import { dictionaryTables } from "../src/lookup/served.js";

const RELEASE = "it-copy-test";
const NOW = "2026-12-02T20:00:00.000Z";

let dir: string;
let sqlite: DatabaseSync;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-copy-"));
  const archive = join(dir, "dev-seed.jsonl.gz");
  await writeFile(archive, gzipSync(await readFile("fixtures/dev-seed.jsonl")));
  const { parts } = await seedSql({
    input: archive,
    outputDir: join(dir, "sql"),
    schema: "src/db/schema.sql",
    releaseId: RELEASE,
    archiveR2Key: `releases/${RELEASE}.jsonl.gz`,
    license: "CC-BY-SA-4.0",
    onRejection: (rejection) => {
      throw new Error(`fixture line rejected: ${JSON.stringify(rejection)}`);
    },
  });
  sqlite = new DatabaseSync(":memory:");
  for (const part of parts) sqlite.exec(await readFile(part, "utf8"));
});

after(async () => {
  sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

async function pageOf(word: string): Promise<MeaningPage> {
  const db = fromNodeSqlite(sqlite);
  const [page] = await readMeaningPages(db, RELEASE, await dictionaryTables(db), [word]);
  assert.ok(page.senses.length > 0, `${word} has senses`);
  return page;
}

/** A page with only its senses of `pos`, the first `count` of them when given. */
const only = (page: MeaningPage, pos: string, count?: number): MeaningPage => {
  const senses = page.senses.filter((sense) => sense.pos === pos);
  return { ...page, senses: count === undefined ? senses : senses.slice(0, count) };
};

const sense = (gloss: string, corroborators: string[] = []): EnglishSense => ({ gloss, corroborators });
const extractOf = (entries: Record<string, EnglishSense[]>): Map<string, EnglishSense[]> =>
  new Map(Object.entries(entries).map(([key, senses]) => {
    const [word, pos] = key.split(" ");
    return [entryKey(word, pos), senses];
  }));

const plan = (pages: MeaningPage[], extract: Map<string, EnglishSense[]>, held: MeaningRow[] = []) =>
  planCopy(pages, extract, byKey(held), ENWIKTIONARY_EXTRACT, NOW);

const needs = (senses: CopySense[]) => senses.map((s) => (s.need === "copied" ? `copied ${s.tier} ${s.english}` : s.need === "agent" ? `agent ${s.tier} [${s.candidates.join(" | ")}]` : s.need));

test("an extract sense is real only with a gloss that is not form-of, alt-of, no-gloss or an extraction error; its gloss is its own, the last", () => {
  assert.deepEqual(realSenseOf({ glosses: ["salt"], synonyms: [{ word: "cloruro di sodio" }], links: [["salt", "salt"]] }), { gloss: "salt", corroborators: ["cloruro di sodio", "salt"] });
  assert.deepEqual(realSenseOf({ glosses: ["wit", "humour"] })?.gloss, "humour");
  for (const raw of [
    {},
    { glosses: [] },
    { glosses: ["plural of sala"], tags: ["form-of"] },
    { glosses: ["alternative form of x"], tags: ["alt-of"] },
    { glosses: ["plural of sala"], form_of: [{ word: "sala" }] },
    { glosses: ["x"], alt_of: [{ word: "y" }] },
    { glosses: ["x"], tags: ["no-gloss"] },
    { glosses: ["x"], tags: ["error-lua-exec"] },
    { glosses: ["x"], tags: ["error-unknown-tag"] },
  ]) assert.equal(realSenseOf(raw), null, JSON.stringify(raw));
});

test("records are keyed by exact word and part of speech; non-Italian records are skipped; a repeated gloss is kept once", () => {
  const into = new Map<string, EnglishSense[]>();
  addRecord(into, { word: "sale", pos: "noun", lang_code: "it", senses: [{ glosses: ["salt"] }, { glosses: ["plural of sala"], tags: ["form-of"] }] });
  addRecord(into, { word: "sale", pos: "noun", lang_code: "it", senses: [{ glosses: ["salt"] }, { glosses: ["wit"] }] });
  addRecord(into, { word: "sale", pos: "verb", lang_code: "it", senses: [{ glosses: ["third-person singular of salire"], tags: ["form-of"] }] });
  addRecord(into, { word: "Sale", pos: "noun", lang_code: "it", senses: [{ glosses: ["a town"] }] });
  addRecord(into, { word: "sale", pos: "noun", lang_code: "la", senses: [{ glosses: ["Latin"] }] });
  assert.deepEqual(into.get(entryKey("sale", "noun"))?.map((s) => s.gloss), ["salt", "wit"]);
  assert.deepEqual(into.get(entryKey("sale", "verb")), []);
  assert.deepEqual(into.get(entryKey("Sale", "noun"))?.map((s) => s.gloss), ["a town"]);
});

test("a gloss loses its trailing parentheticals, nested ones included, and is trimmed; one inside the text stays", () => {
  assert.equal(cleanGloss("salt (sodium chloride)"), "salt");
  assert.equal(cleanGloss("  salt (cooking) (uncountable) "), "salt");
  assert.equal(cleanGloss("tool (used outdoors (rarely))"), "tool");
  assert.equal(cleanGloss("tool ((a) (b) c)"), "tool");
  assert.equal(cleanGloss("tool (a) b (c (d) e)"), "tool (a) b");
  // Parentheses that do not balance are left alone.
  assert.equal(cleanGloss("tool (rarely"), "tool (rarely");
  assert.equal(cleanGloss("tool (rarely))"), "tool (rarely))");
  assert.equal(cleanGloss("(figurative) wit"), "(figurative) wit");
  assert.equal(cleanGloss("salt (of the earth) mine"), "salt (of the earth) mine");
  // An open `(` before a balanced suffix unbalances the whole string, so nothing is
  // stripped; the ash gloss is a real pinned-extract gloss (review round 2, N2).
  assert.equal(cleanGloss("tool (used (rarely)"), "tool (used (rarely)");
  assert.equal(cleanGloss("narrow-leafed ash (tree (Fraxinus angustifolia)"), "narrow-leafed ash (tree (Fraxinus angustifolia)");
  // A gloss that is all parenthetical cleans to nothing, so it is never copied.
  assert.equal(cleanGloss("(uncountable)"), "");
  assert.equal(cleanGloss("(x) (y)"), "");
  assert.equal(cleanGloss("(x (y))"), "");
});

test("each word-and-POS group is tiered by its counts, and equal counts copy only with corroboration in every position", async () => {
  const sale = only(await pageOf("sale"), "noun");
  const one = sale.senses.slice(0, 1);
  const two = sale.senses.slice(0, 2);
  assert.equal(tierOf(one, []), "none");
  assert.equal(tierOf(one, [sense("salt")]), "A");
  assert.equal(tierOf(one, [sense("salt"), sense("wit")]), "C");
  assert.equal(tierOf(two, [sense("salt")]), "D");
  assert.equal(tierOf(sale.senses.slice(0, 3), [sense("salt"), sense("wit")]), "E");
  // `sostanza denominata anche cloruro di sodio…` and `composto costituito da cationi e anioni`.
  assert.equal(tierOf(two, [sense("salt", ["cloruro"]), sense("salt", ["composto chimico"])]), "B2");
  // Crossed, or a shared word of three letters, is no corroboration.
  assert.equal(tierOf(two, [sense("salt", ["composto"]), sense("salt", ["cloruro"])]), "B1");
  assert.equal(tierOf(two, [sense("salt", ["sodio"]), sense("salt", ["da"])]), "B1");
  assert.equal(tierOf(two, [sense("salt", ["SODIO"]), sense("salt", ["anioni"])]), "B2");
});

test("an equal-count pairing is B2 only when it also beats every crossed pairing; otherwise it goes to the agent", async () => {
  const sale = only(await pageOf("sale"), "noun");
  const two = sale.senses.slice(0, 2);
  const three = sale.senses.slice(0, 3);
  // `sostanza denominata anche cloruro di sodio…`, `composto costituito da cationi e anioni`, `buon senso`.
  // Own pairings alone corroborate, and no crossed one shares as much: B2.
  assert.equal(tierOf(two, [sense("salt", ["cloruro", "sodio"]), sense("salt", ["anioni"])]), "B2");
  // The second English sense also shares `sodio` with the first Italian gloss (a row tie is not a beat), and shares
  // `anioni` with the second: still B2 here, since the crossed pairing only ties.
  assert.equal(tierOf(two, [sense("salt", ["sodio"]), sense("salt", ["sodio", "anioni"])]), "B2");
  // A crossed pairing that shares more words than the own one rejects the pairing, though each own pairing corroborates.
  assert.equal(tierOf(two, [sense("salt", ["anioni"]), sense("salt", ["cloruro", "sodio", "anioni"])]), "B1", "the first Italian gloss shares two words with the second English sense and one with its own");
  // Same by column: the second English sense shares more with the first Italian gloss than with its own.
  assert.equal(tierOf(two, [sense("salt", ["cloruro"]), sense("salt", ["cloruro", "sodio", "anioni"])]), "B1");
  assert.equal(tierOf(two, [sense("salt", ["cloruro", "sodio"]), sense("salt", ["cationi", "anioni", "composto"])]), "B2");
  // Three senses: one bad row rejects the whole group, as one uncorroborated position does.
  assert.equal(tierOf(three, [sense("a", ["cloruro"]), sense("b", ["cationi"]), sense("c", ["senso"])]), "B2");
  assert.equal(tierOf(three, [sense("a", ["cloruro", "cationi", "anioni"]), sense("b", ["cationi"]), sense("c", ["senso"])]), "B1");
  // Nothing is copied from a rejected group: every sense is offered the glosses as candidates.
  const rejected = plan([{ ...sale, senses: two }], extractOf({ "sale noun": [sense("salt", ["cloruro"]), sense("salt (cooking)", ["cloruro", "sodio", "anioni"])] }));
  assert.deepEqual(needs(rejected.senses), ["agent B1 [salt]", "agent B1 [salt]"]);
  assert.equal(rejected.copied.length, 0);
});

test("a clear match is copied with its rule, pin and page; a placed translation still wins", async () => {
  // andare's verb places `go` and `depart` on its first two senses; its other three have none.
  const andare = only(await pageOf("andare"), "verb");
  assert.equal(andare.senses.length, 5);
  const verbs = [
    sense("to go", ["muoversi"]),
    sense("to leave", ["partire"]),
    sense("to belong (of things)", ["destinato"]),
    sense("to need to be", ["participio"]),
    sense("to go (to the toilet)", ["necessità"]),
  ];
  const result = plan([andare], extractOf({ "andare verb": verbs }));
  assert.deepEqual(needs(result.senses), ["source", "source", "copied B2 to belong", "copied B2 to need to be", "copied B2 to go"]);
  assert.deepEqual(
    result.copied.map((row) => [row.english, row.ruleVersion, row.extractSha256, row.sourceUrl, row.generatedAt]),
    ["to belong", "to need to be", "to go"].map((english) => [english, RULE_VERSION, ENWIKTIONARY_EXTRACT.sha256, "https://en.wiktionary.org/wiki/andare#Italian", NOW]),
  );

  // Stored, the rows are `copied` with no model, prompt or batch, and nothing else is written.
  const lineBefore = sqlite.prepare("SELECT raw_json FROM source_record_json j JOIN source_record r USING (record_id) WHERE r.word = 'andare' ORDER BY r.line_no").all();
  sqlite.exec(insertSql(result.copied));
  sqlite.exec(insertSql(result.copied)); // written twice: the second writes nothing
  const rows = sqlite.prepare(rowsOfHeadwordsSql(["andare"])).all() as unknown as MeaningRow[];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.origin, "copied");
    assert.equal(row.model, null);
    assert.equal(row.prompt_version, null);
    assert.equal(row.batch_id, null);
    assert.equal(row.rule_version, RULE_VERSION);
    assert.equal(row.extract_sha256, ENWIKTIONARY_EXTRACT.sha256);
    assert.equal(row.source_url, "https://en.wiktionary.org/wiki/andare#Italian");
  }
  assert.deepEqual(sqlite.prepare("SELECT raw_json FROM source_record_json j JOIN source_record r USING (record_id) WHERE r.word = 'andare' ORDER BY r.line_no").all(), lineBefore);
  // A held meaning is kept, and copied again by nothing.
  const again = plan([andare], extractOf({ "andare verb": verbs }), rows);
  assert.deepEqual(needs(again.senses), ["source", "source", "held", "held", "held"]);
  assert.equal(again.copied.length, 0);
  sqlite.exec("DELETE FROM english_meaning");
});

test("every other tier goes to the agent with the cleaned glosses that fit, and no entry leaves pick-or-write", async () => {
  const sale = only(await pageOf("sale"), "noun");
  assert.equal(sale.senses.length, 5);
  // D: five Italian senses, one English.
  assert.deepEqual(needs(plan([sale], extractOf({ "sale noun": [sense("salt (sodium chloride)")] })).senses), Array(5).fill("agent D [salt]"));
  // C: one Italian sense, several English; a gloss over the cap or empty once cleaned is not a candidate.
  const long = "a".repeat(121);
  assert.deepEqual(
    needs(plan([only(sale, "noun", 1)], extractOf({ "sale noun": [sense("salt"), sense("wit (humour)"), sense(long), sense("(rare)"), sense("salt (cooking)")] })).senses),
    ["agent C [salt | wit]"],
  );
  // E: bello's three nouns, on two records, against two English senses.
  const bello = only(await pageOf("bello"), "noun");
  assert.equal(bello.senses.length, 3);
  assert.deepEqual(needs(plan([bello], extractOf({ "bello noun": [sense("beauty"), sense("good weather")] })).senses), Array(3).fill("agent E [beauty | good weather]"));
  // B1: equal counts, no corroboration; not copied in listed order (Huey, 2026-12-02).
  assert.deepEqual(needs(plan([bello], extractOf({ "bello noun": [sense("beauty"), sense("good weather"), sense("handsome man")] })).senses), Array(3).fill("agent B1 [beauty | good weather | handsome man]"));
  // none: no entry, an entry under another part of speech, or only form-of senses.
  assert.deepEqual(needs(plan([sale], extractOf({})).senses), Array(5).fill("agent none []"));
  assert.deepEqual(needs(plan([sale], extractOf({ "sale verb": [sense("salt")] })).senses), Array(5).fill("agent none []"));
  assert.deepEqual(needs(plan([sale], extractOf({ "sale noun": [] })).senses), Array(5).fill("agent none []"));
  // A whose gloss does not fit: not copied, and no candidate.
  assert.deepEqual(needs(plan([only(sale, "noun", 1)], extractOf({ "sale noun": [sense(long)] })).senses), ["agent A []"]);
  assert.deepEqual(needs(plan([only(sale, "noun", 1)], extractOf({ "sale noun": [sense("salt (chemistry)")] })).senses), ["copied A salt"]);
  const counts = countsOf(plan([sale, bello], extractOf({ "bello noun": [sense("beauty")] })));
  assert.deepEqual(counts, { "need:agent": 8, "tier:none": 5, "tier:D": 3 });
});

test("the rule is v2: the crossed-pairing check and the #Italian anchor, as ADR 0038 records Huey's answers", () => {
  assert.equal(RULE_VERSION, "enwiktionary-meaning/v2");
});

test("senses of one headword that share a storage key are all sent to the agent, and no row is copied (#937)", async () => {
  // sottovento's adj and adv records each give one sense, both glossed `leeward`: one headword,
  // one definition text, so one storage key (`keyOf`, which never reads the part of speech).
  const sottovento = await pageOf("sottovento");
  assert.deepEqual(
    sottovento.senses.map((sense) => [sense.pos, sense.definition.text, sense.definition.sha256]),
    [
      ["adj", "leeward", sottovento.senses[0].definition.sha256],
      ["adv", "leeward", sottovento.senses[0].definition.sha256],
    ],
  );

  // Two would-be copies with different English: neither is copied, both keep their tier, and each
  // is offered the gloss it would have been copied with (ADR 0038, rule 6).
  const different = plan([sottovento], extractOf({ "sottovento adj": [sense("leeward, sheltered")], "sottovento adv": [sense("downwind")] }));
  assert.deepEqual(needs(different.senses), ["agent A [leeward, sheltered]", "agent A [downwind]"]);
  assert.equal(different.copied.length, 0);
  assert.deepEqual(countsOf(different), { "need:agent": 2, "tier:A (not copied: shared storage key)": 2 });

  // The same English on both sides: still not copied, the rule never copies a shared key.
  const same = plan([sottovento], extractOf({ "sottovento adj": [sense("downwind")], "sottovento adv": [sense("downwind")] }));
  assert.deepEqual(needs(same.senses), ["agent A [downwind]", "agent A [downwind]"]);
  assert.equal(same.copied.length, 0);

  // A copy against an agent sense: the copy is refused, and the agent sense keeps its own tier and candidates.
  const mixed = plan([sottovento], extractOf({ "sottovento adj": [sense("first"), sense("second")], "sottovento adv": [sense("downwind")] }));
  assert.deepEqual(needs(mixed.senses), ["agent C [first | second]", "agent A [downwind]"]);
  assert.equal(mixed.copied.length, 0);
  assert.deepEqual(countsOf(mixed), { "need:agent": 2, "tier:C": 1, "tier:A (not copied: shared storage key)": 1 });

  // A sense with its own key is copied beside them, one row per copied sense, and the plan log
  // counts the keys and senses the guard moved, and the keys whose copies would have agreed.
  const studente = await pageOf("studente");
  const both = plan([sottovento, studente], extractOf({ "sottovento adj": [sense("leeward, sheltered")], "sottovento adv": [sense("downwind")], "studente noun": [sense("student")] }));
  assert.deepEqual(needs(both.senses), ["agent A [leeward, sheltered]", "agent A [downwind]", "copied A student"]);
  assert.deepEqual(
    both.copied.map((row) => [row.key.headword, row.english, row.sourceUrl]),
    [["studente", "student", "https://en.wiktionary.org/wiki/studente#Italian"]],
  );
  const lines = planLines(both, RELEASE, ENWIKTIONARY_EXTRACT, []);
  assert.equal(
    lines.find((line) => line.startsWith("shared storage key(s):")),
    "shared storage key(s): 1 key(s) with 2 sense(s) sent to the agent instead of a copy; 0 would have had identical copied text",
  );
  const agreed = planLines(same, RELEASE, ENWIKTIONARY_EXTRACT, []).find((line) => line.startsWith("shared storage key(s):"));
  assert.equal(agreed, "shared storage key(s): 1 key(s) with 2 sense(s) sent to the agent instead of a copy; 1 would have had identical copied text");
});

test("the page URL is the Italian section of the en.wiktionary page of the exact headword, with no revision", () => {
  assert.equal(pageUrlOf("andare"), "https://en.wiktionary.org/wiki/andare#Italian");
  assert.equal(pageUrlOf("città"), "https://en.wiktionary.org/wiki/citt%C3%A0#Italian");
  assert.equal(pageUrlOf("a posto"), "https://en.wiktionary.org/wiki/a_posto#Italian");
  assert.equal(pageUrlOf("l'altro"), "https://en.wiktionary.org/wiki/l'altro#Italian");
});

test("the table holds a copied row only with its rule, pin and page and no model, and a generated row only the other way", () => {
  const sha = "a".repeat(64);
  const insert = (values: string) =>
    `INSERT INTO english_meaning (headword, definition_sha256, english, origin, model, prompt_version, generated_at, batch_id, rule_version, extract_sha256, source_url) VALUES ('sale', '${sha}', 'salt', ${values})`;
  const url = "'https://en.wiktionary.org/wiki/sale#Italian'";
  const pin = `'${"b".repeat(64)}'`;
  assert.throws(() => sqlite.exec(insert(`'copied', 'm', 'p', '${NOW}', 'b', 'r', ${pin}, ${url}`)));
  assert.throws(() => sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, NULL, ${pin}, ${url}`)));
  assert.throws(() => sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, 'r', 'abc', ${url}`)));
  assert.throws(() => sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, 'r', ${pin}, 'https://it.wiktionary.org/wiki/sale#Italian'`)));
  // The page names its own headword and its Italian section (ADR 0038, rule 7): a URL with no
  // headword before the anchor, or one without the anchor, is refused (#937).
  assert.throws(() => sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, 'r', ${pin}, 'https://en.wiktionary.org/wiki/#Italian'`)));
  assert.throws(() => sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, 'r', ${pin}, 'https://en.wiktionary.org/wiki/sale'`)));
  assert.throws(() => sqlite.exec(insert(`'picked', NULL, NULL, '${NOW}', NULL, NULL, NULL, NULL`)));
  assert.throws(() => sqlite.exec(insert(`'picked', 'm', 'p', '${NOW}', 'b', 'r', ${pin}, ${url}`)));
  sqlite.exec(insert(`'copied', NULL, NULL, '${NOW}', NULL, 'r', ${pin}, ${url}`));
  sqlite.exec("DELETE FROM english_meaning");
  sqlite.exec(insert(`'written', 'm', 'p', '${NOW}', 'b', NULL, NULL, NULL`));
  sqlite.exec("DELETE FROM english_meaning");
});

test("the copied-row writer refuses a row credited to another headword's page (#937)", () => {
  const row = (sourceUrl: string) => ({
    key: { headword: "sale", definitionSha256: "a".repeat(64) },
    english: "salt",
    ruleVersion: RULE_VERSION,
    extractSha256: ENWIKTIONARY_EXTRACT.sha256,
    sourceUrl,
    generatedAt: NOW,
  });
  sqlite.exec(insertSql([row(pageUrlOf("sale"))]));
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM english_meaning").get() as { n: number }).n, 1);
  sqlite.exec("DELETE FROM english_meaning");
  assert.throws(() => insertSql([row(pageUrlOf("altrove"))]), /credited to another page/);
  assert.throws(() => insertSql([row("https://en.wiktionary.org/wiki/#Italian")]), /credited to another page/);
});

/** An extract of `lines`, gzipped at `path`, and the pin of exactly those bytes. */
async function pinned(path: string, lines: unknown[]): Promise<ExtractPin> {
  const bytes = Buffer.from(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const gz = gzipSync(bytes);
  await writeFile(path, gz);
  return {
    ...ENWIKTIONARY_EXTRACT,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    records: lines.length,
    archive: { path: "source/test.jsonl.gz", sha256: createHash("sha256").update(gz).digest("hex"), bytes: gz.length },
  };
}

test("the extract is read only from an archive that matches its pin, archive and bytes alike", async () => {
  const lines = [
    { word: "sale", pos: "noun", lang_code: "it", senses: [{ glosses: ["salt"] }] },
    { word: "andare", pos: "verb", lang_code: "it", senses: [{ glosses: ["to go"] }] },
  ];
  const path = join(dir, "extract.jsonl.gz");
  const pin = await pinned(path, lines);
  assert.equal(await extractArchive(pin, { given: path }), path);
  const english = await readEnglish(path, pin, new Set(["sale"]));
  assert.deepEqual([...english.keys()], [entryKey("sale", "noun")]);
  assert.equal((await readEnglish(path, pin, undefined)).size, 2);

  // Another archive is refused before a line is read; bytes that are not the pin's fail at the end of the read.
  await assert.rejects(extractArchive({ ...pin, archive: { ...pin.archive, sha256: "0".repeat(64) } }, { given: path }), /refused/);
  await assert.rejects(async () => {
    for await (const _ of extractRecords(path, { ...pin, sha256: "0".repeat(64) })) void _;
  }, /not the pinned/);
  await assert.rejects(async () => {
    for await (const _ of extractRecords(path, { ...pin, records: 3 })) void _;
  }, /not the pinned/);

  // A missing archive is fetched from lexema-data by its pinned path, and refused when the bytes are wrong.
  const root = join(dir, "cache");
  const fetched: string[] = [];
  const at = await extractArchive(pin, { root, fetcher: async (from, to) => { fetched.push(from); await writeFile(to, await readFile(path)); } });
  assert.equal(at, join(root, "source/test.jsonl.gz"));
  assert.deepEqual(fetched, ["source/test.jsonl.gz"]);
  await assert.rejects(extractArchive({ ...pin, archive: { ...pin.archive, path: "source/other.jsonl.gz" } }, { root, fetcher: async (_, to) => writeFile(to, "wrong") }), /refused/);
});

test("the pin is the extract ADR 0038 names, kept in lexema-data", () => {
  assert.equal(ENWIKTIONARY_EXTRACT.sha256, "f112deb9747b7f33f4247da4999dfba0aa739bb4aaff9dd42fdf0615918a9c11");
  assert.equal(ENWIKTIONARY_EXTRACT.bytes, 779_439_733);
  assert.equal(ENWIKTIONARY_EXTRACT.records, 624_122);
  assert.equal(ENWIKTIONARY_EXTRACT.builtOn, "2026-10-30");
  assert.equal(ENWIKTIONARY_EXTRACT.dump, "enwiktionary-20261001");
  assert.match(ENWIKTIONARY_EXTRACT.archive.path, /^source\//);
});
