-- Lexema D1 schema, v1.
--
-- Target: Cloudflare D1 (SQLite). No pragmas here: D1 manages journal mode and
-- foreign-key enforcement itself, and rejects most PRAGMA statements in migrations.
--
-- Conventions used throughout:
--   * A JSON pointer is RFC 6901, rooted at the single JSON object on one JSONL
--     line. "" is the whole record, "/senses/0/glosses/0" is one gloss.
--   * line_no is the 1-based physical line number in the .jsonl.gz.
--   * Array indexes are 0-based, matching the pointers.
--   * Every row that can end up on a screen carries the pointer of the field it
--     was read from, so a reader can check the claim at its real source and not
--     at some nearby lemma. See issue #16 for what happens when it does not.
--
-- The shape rests on three facts about this dataset, all verified against the
-- file (docs/DATASET_SPOT_CHECK.md, docs/RECORD_IDENTITY.md):
--   1. Both `word` and every `forms[].form` are searchable surfaces.
--   2. The record holding a form is often not the base word. `studentessa`
--      lists `studenti`; `bellissimo` lists `bella`.
--   3. A `form_of` edge names a word, never a record. `bella`'s noun edge points
--      at `bello`, which has two separate noun records.
-- So the schema has no column anywhere that resolves a form to a lemma record.
-- That resolution is a query, and a query may return more than one answer.


-- ---------------------------------------------------------------------------
-- Release
-- ---------------------------------------------------------------------------

-- Live-hide cache revision. A nonempty hide increments it in the same
-- transaction as its serving-index changes. Older masters acquire this table
-- from `update:upgrade` (src/update/masterUpgrade.ts), which a hide waits for;
-- an absent table or row means revision zero.
CREATE TABLE hide_version (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision > 0)
);

-- One row per imported source file. The file itself is kept byte-for-byte in R2;
-- this row pins which bytes, so line_no below means something exact.
CREATE TABLE source_release (
  release_id       TEXT PRIMARY KEY,

  source_name      TEXT NOT NULL,           -- e.g. 'kaikki-it-wiktextract'
  -- The archive does not carry these in its own bytes. The seed copies them
  -- from src/source/archiveFacts.ts, and only for the archive whose SHA-256
  -- they are keyed by; any other file leaves all of them NULL.
  source_url       TEXT,                    -- download URL, when known
  retrieved_at     TEXT,                    -- ISO-8601, when known
  -- The Wiktionary dump id, when known: `itwiktionary-YYYYMMDD`. Spelled out
  -- rather than as one GLOB, which D1 refuses as too complex.
  upstream_release TEXT
                   CHECK (length(upstream_release) = 21
                          AND substr(upstream_release, 1, 13) = 'itwiktionary-'
                          AND substr(upstream_release, 14) NOT GLOB '*[^0-9]*'),
  -- 'recorded' when kaikki's build names the dump, 'inferred' when it does not
  -- and the dump was reasoned to; the reasoning is in src/source/archiveFacts.ts.
  upstream_release_basis TEXT CHECK (upstream_release_basis IN ('recorded', 'inferred')),

  archive_r2_key   TEXT NOT NULL,           -- the untouched .jsonl.gz in R2
  archive_sha256   TEXT NOT NULL,           -- of the compressed bytes
  archive_bytes    INTEGER NOT NULL CHECK (archive_bytes > 0),

  -- Search keys are only comparable within one release, because the normalizer
  -- that produced them is a property of the import run, not of the schema.
  -- Italian accent and apostrophe handling is still open; see the doc.
  normalizer       TEXT NOT NULL,           -- e.g. 'it-normalize/v1'

  importer_version TEXT NOT NULL,
  schema_version   INTEGER NOT NULL,

  license          TEXT,                    -- SPDX-ish string as found upstream
  attribution      TEXT,

  -- A half-imported release must never be served. Lookup queries read only the
  -- releases `served_release` names: a 'complete' one, and the feed releases
  -- it takes changes from. Direct table reads are import diagnostics only.
  -- 'partial' is a release only part of whose archive landed, though the
  -- checksum above describes the whole file, so it is never 'complete'. Either
  -- a seed run stopped early (a --limit smoke run), or the release is a feed
  -- (`feed_release`) whose chosen changes alone were applied.
  status           TEXT NOT NULL DEFAULT 'importing'
                   CHECK (status IN ('importing', 'partial', 'complete', 'failed', 'superseded')),

  -- What the run counted, written with the status flip at the end of the import.
  -- These are import metadata, not a cache of a query: lines the archive held,
  -- records admitted, and everything the run refused. A database can then be
  -- audited without the console output of the run that produced it.
  --
  --   lines_read = admitted + skipped_other_language + malformed_lines
  --
  -- malformed_members is not in that sum: it counts leaf values refused inside
  -- records that did land, so it says how much of an admitted record is missing.
  lines_read             INTEGER CHECK (lines_read >= 0),
  admitted               INTEGER CHECK (admitted >= 0),
  skipped_other_language INTEGER CHECK (skipped_other_language >= 0),
  malformed_lines        INTEGER CHECK (malformed_lines >= 0),
  malformed_members      INTEGER CHECK (malformed_members >= 0),

  -- The counts are written together or not at all, so 'not counted yet' is one
  -- state a reader can test for rather than five that can disagree.
  CHECK ((admitted IS NULL) = (lines_read IS NULL)),
  CHECK ((admitted IS NULL) = (skipped_other_language IS NULL)),
  CHECK ((admitted IS NULL) = (malformed_lines IS NULL)),
  CHECK ((admitted IS NULL) = (malformed_members IS NULL)),

  -- A dump is never stated without how it is known.
  CHECK ((upstream_release IS NULL) = (upstream_release_basis IS NULL))
) STRICT;

-- Rows the run wrote, one line per table it wrote them to. A table rather than
-- more columns on source_release, because the set of tables is the schema's and
-- it moves; a column per table would have to be migrated every time one is added.
CREATE TABLE release_table_rows (
  release_id TEXT    NOT NULL REFERENCES source_release(release_id) ON DELETE CASCADE,
  table_name TEXT    NOT NULL,
  rows       INTEGER NOT NULL CHECK (rows >= 0),
  PRIMARY KEY (release_id, table_name)
) STRICT;


-- ---------------------------------------------------------------------------
-- Source records
-- ---------------------------------------------------------------------------

-- Identity of a source record is (release_id, line_no). Nothing else is stable:
-- the file carries no id field, and (word, pos) is not unique — 1,435 (word, pos)
-- groups have more than one Italian record, up to 5 of them. record_id is a
-- surrogate integer so the many child tables index cheaply; it is an artefact of
-- this database and must never be published as a permanent identifier.
CREATE TABLE source_record (
  record_id  INTEGER PRIMARY KEY,
  release_id TEXT    NOT NULL REFERENCES source_release(release_id) ON DELETE CASCADE,
  line_no    INTEGER NOT NULL CHECK (line_no > 0),

  -- sha256 of the raw line bytes, so a record can be checked against the R2 archive.
  line_sha256 TEXT NOT NULL,

  -- Verbatim copies of three top-level fields, kept here only so lookup can
  -- group and label results without decompressing raw_json. Every Italian record
  -- in the file has all three.
  word      TEXT NOT NULL,
  pos       TEXT NOT NULL,
  pos_title TEXT NOT NULL,

  -- The import admits `lang_code == 'it'` and nothing else. The constraint keeps
  -- that filter visible in the data; relax it when a second language lands.
  lang_code TEXT NOT NULL CHECK (lang_code = 'it'),

  UNIQUE (release_id, line_no),
  -- Lets child tables carry release_id under a composite foreign key, so a child
  -- row can never claim a release its record does not belong to.
  UNIQUE (record_id, release_id)
) STRICT;

-- The records of one part of speech in line order, so a random pick of one
-- (`/v1/random?pos=`, src/lookup/random.ts) is two index probes, never a
-- scan. A pick with no part of speech walks UNIQUE (release_id, line_no).
CREATE INDEX source_record_by_pos
  ON source_record (release_id, pos, line_no);

-- The verbatim record, split off because it is large (391 MB of Italian JSON,
-- ~700 bytes a row) and is only read when rendering one result. Keeping it out
-- of source_record keeps the table that every lookup joins small enough to stay
-- in page cache.
CREATE TABLE source_record_json (
  record_id INTEGER PRIMARY KEY REFERENCES source_record(record_id) ON DELETE CASCADE,
  -- The exact JSON text of the line, unparsed, unreordered, unmodified.
  -- Nothing downstream may write to this column.
  raw_json  TEXT NOT NULL
) STRICT;


-- ---------------------------------------------------------------------------
-- Lookup rows
-- ---------------------------------------------------------------------------

-- One row per searchable surface occurrence: the record's own `word`, plus every
-- `forms[].form` it embeds. ~560k headword rows and ~713k embedded-form rows.
-- A form ADR 0019's `normalizeFormSurface` drops, the empty plural template
-- (#342), has no row here and no form claims; source_record_json keeps it.
--
-- `origin` is the load-bearing column. It says what the row's record actually
-- claims about the surface:
--   'headword'      -> this record IS about that surface.
--   'embedded-form' -> this record MENTIONS that surface in a table. It may or
--                      may not be the base word. `studentessa` lists `studenti`.
-- Nothing may treat an 'embedded-form' hit as evidence that the container is the
-- lemma. Lemma claims come only from form_of_edge.
CREATE TABLE lookup_form (
  lookup_id  INTEGER PRIMARY KEY,
  record_id  INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id TEXT    NOT NULL,

  origin     TEXT NOT NULL CHECK (origin IN ('headword', 'embedded-form')),

  surface     TEXT NOT NULL,  -- verbatim source text, never cleaned
  surface_key TEXT NOT NULL,  -- release's normalizer applied to surface

  json_pointer TEXT NOT NULL, -- '/word' or '/forms/3/form'
  form_index   INTEGER,       -- index into forms[]; NULL for a headword

  -- forms[].source, present on 546,410 form entries, always a
  -- 'Appendice:Coniugazioni/...' page. It is the conjugation table the row came
  -- from, which is different provenance from the entry page itself.
  form_source TEXT,

  CHECK ((origin = 'headword') = (form_index IS NULL)),
  CHECK ((origin = 'headword') = (json_pointer = '/word')),
  -- One row per pointer. A record that lists the same surface twice keeps both
  -- rows: `studente` has `studenti` at /forms/0 and again at /forms/3, with
  -- different tags. Deduplicating would destroy evidence.
  UNIQUE (record_id, json_pointer),

  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- The search index.
CREATE INDEX lookup_form_by_key
  ON lookup_form (release_id, surface_key);

-- Resolving a form_of edge means finding headword records for a word. The
-- partial index keeps that lookup off the 713k embedded-form rows.
CREATE INDEX lookup_form_headword_by_key
  ON lookup_form (release_id, surface_key)
  WHERE origin = 'headword';

CREATE INDEX lookup_form_by_record
  ON lookup_form (record_id);

-- What a search that found nothing offers instead (src/lookup/nearby.ts,
-- board 24). Both are written by the seed from the keys above, and both are
-- read by one indexed probe per request; neither is ever scanned.
--
-- The same letters with other accents: every distinct surface_key whose
-- accent-folded spelling (NFD, combining marks removed) differs from it, under
-- that folded spelling. `citta` finds `città`. Keys with no accent are left
-- out, since the exact lookup already found them.
CREATE TABLE accent_fold (
  release_id  TEXT    NOT NULL,
  fold_key    TEXT    NOT NULL,
  surface_key TEXT    NOT NULL,
  headword    INTEGER NOT NULL CHECK (headword IN (0, 1)),  -- some record's own headword
  languages   INTEGER NOT NULL CHECK (languages >= 0),      -- see typo_key
  richness    INTEGER NOT NULL CHECK (richness >= 0),       -- see typo_key
  PRIMARY KEY (release_id, fold_key, surface_key)
) STRICT, WITHOUT ROWID;

-- A spelling one edit away (SymSpell's deletion index): every distinct lemma
-- headword key (a record declaring no form_of) under itself and under each
-- spelling of it with one character left out. A query probes its own
-- deletions and itself; the candidates are then checked for a true distance
-- of one. Inflected forms are left out, so a typo leads to a base word.
CREATE TABLE typo_key (
  release_id   TEXT NOT NULL,
  deletion_key TEXT NOT NULL,
  surface_key  TEXT NOT NULL,
  -- How common the word is, as far as the source can say: the number of
  -- distinct languages its lemma records list translations in, then the
  -- senses plus forms those records carry. Among candidates the same number
  -- of edits away, the higher leads (`mangare` offers `mangiare`, 51
  -- languages, before `magnare`, none). 0 and 0 for a spelling only a form.
  languages    INTEGER NOT NULL CHECK (languages >= 0),
  richness     INTEGER NOT NULL CHECK (richness >= 0),
  PRIMARY KEY (release_id, deletion_key, surface_key)
) STRICT, WITHOUT ROWID;


-- ---------------------------------------------------------------------------
-- form_of edges
-- ---------------------------------------------------------------------------

-- A declared `senses[].form_of[]` edge, stored exactly as declared. In this file
-- every form_of array has length 1 and every entry has the single key `word`.
--
-- There is deliberately no target_record_id column. The source names a word, and
-- a word can have several records; noun `bella` points at `bello`, which is one
-- adjective record and two separate noun records. With no column to hold a
-- winner, storage preserves the unresolved declaration. Consumers must retain
-- all candidates; query 2a also preserves edges with no candidate.
CREATE TABLE form_of_edge (
  edge_id    INTEGER PRIMARY KEY,
  record_id  INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id TEXT    NOT NULL,

  -- The declaring side is the inflected record: `studenti` declares an edge to
  -- `studente`, not the other way round.
  sense_index    INTEGER NOT NULL CHECK (sense_index >= 0),
  form_of_index  INTEGER NOT NULL CHECK (form_of_index >= 0),
  json_pointer   TEXT NOT NULL,  -- '/senses/0/form_of/0/word'

  target_word     TEXT NOT NULL, -- verbatim
  target_word_key TEXT NOT NULL, -- release's normalizer applied to target_word

  UNIQUE (record_id, sense_index, form_of_index),

  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- "What points at this word?" — used to list inflected forms of a headword.
CREATE INDEX form_of_edge_by_target
  ON form_of_edge (release_id, target_word_key);

CREATE INDEX form_of_edge_by_record
  ON form_of_edge (record_id);


-- ---------------------------------------------------------------------------
-- Senses
-- ---------------------------------------------------------------------------

-- Senses stay separate, one row each, in source order. Nothing is merged on
-- matching spelling and nothing is merged across records: `sale` is three
-- records (salt noun, plural of `sala`, third-person of `salire`) and stays three.
CREATE TABLE sense (
  sense_id     INTEGER PRIMARY KEY,
  record_id    INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  sense_index  INTEGER NOT NULL CHECK (sense_index >= 0),
  json_pointer TEXT NOT NULL,  -- '/senses/0'
  UNIQUE (record_id, sense_index)
) STRICT;

CREATE INDEX sense_by_record ON sense (record_id);

-- Glosses are source text, never a Lexema definition: copied as written, except
-- for the source text normalizations of ADR 0019 (`storedGlossText`), which
-- source_record_json never gets. 667 senses are
-- tagged 'no-gloss' and simply have no rows here; `sala` sense 1 has a gloss that
-- says the definition is missing. A non-empty gloss is not a usable definition.
CREATE TABLE sense_gloss (
  gloss_id     INTEGER PRIMARY KEY,
  sense_id     INTEGER NOT NULL REFERENCES sense(sense_id) ON DELETE CASCADE,
  gloss_index  INTEGER NOT NULL CHECK (gloss_index >= 0),
  text         TEXT NOT NULL,
  json_pointer TEXT NOT NULL,  -- '/senses/0/glosses/0'
  UNIQUE (sense_id, gloss_index)
) STRICT;

-- Register and usage labels on a sense ('figuratively', 'rare', 'form-of',
-- 'no-gloss', and the raw_tags like 'scuola'). Free text on purpose: this is the
-- source's vocabulary, not Lexema's, so there is no CHECK list to fall behind.
CREATE TABLE sense_label (
  label_id     INTEGER PRIMARY KEY,
  sense_id     INTEGER NOT NULL REFERENCES sense(sense_id) ON DELETE CASCADE,
  label_index  INTEGER NOT NULL CHECK (label_index >= 0),
  kind         TEXT NOT NULL CHECK (kind IN ('tag', 'raw_tag')),
  label        TEXT NOT NULL,
  json_pointer TEXT NOT NULL,  -- '/senses/0/tags/0'
  UNIQUE (sense_id, kind, label_index)
) STRICT;


-- ---------------------------------------------------------------------------
-- Grammar claims
-- ---------------------------------------------------------------------------

-- The closed grammar vocabulary, as a table rather than a CHECK list because
-- SQLite forbids subqueries in CHECK constraints and a flat literal list would
-- not be queryable. grammar_claim references it with a composite foreign key, so
-- an unmapped tag cannot enter as a newly invented value — it must land as
-- 'unclassified' instead. Widening the vocabulary is an INSERT in a migration
-- somebody has to read.
CREATE TABLE grammar_value (
  dimension TEXT NOT NULL CHECK (dimension IN (
    'gender', 'number', 'person', 'tense', 'mood',
    'degree', 'voice', 'transitivity', 'form-role'
  )),
  value     TEXT NOT NULL,
  PRIMARY KEY (dimension, value)
) STRICT;

INSERT INTO grammar_value (dimension, value) VALUES
  ('gender', 'masculine'), ('gender', 'feminine'), ('gender', 'neuter'),
  ('number', 'singular'), ('number', 'plural'), ('number', 'invariable'),
  ('person', 'first-person'), ('person', 'second-person'), ('person', 'third-person'),
  ('tense', 'present'), ('tense', 'imperfect'), ('tense', 'future'),
  ('tense', 'past'), ('tense', 'past-remote'), ('tense', 'perfect'),
  ('tense', 'pluperfect'), ('tense', 'historic'),
  -- 'indicative', 'subjunctive' and 'conditional' are seeded although no form in
  -- this release carries them structurally. They are exactly the values a
  -- 'missing' row names, and upstream has them.
  ('mood', 'indicative'), ('mood', 'subjunctive'), ('mood', 'conditional'),
  ('mood', 'imperative'), ('mood', 'participle'), ('mood', 'gerund'),
  ('mood', 'infinitive'),
  ('degree', 'positive'), ('degree', 'comparative'),
  ('degree', 'superlative'), ('degree', 'absolute'),
  ('voice', 'reflexive'), ('voice', 'pronominal'), ('voice', 'reciprocal'),
  ('transitivity', 'transitive'), ('transitivity', 'intransitive'),
  -- The forms[] entry names the auxiliary verb rather than an inflected form of
  -- the headword: `salire` /forms/0 is the string 'avere o essere'. A UI must
  -- not show it as a conjugation.
  ('form-role', 'auxiliary');

-- Grammar read off the source tags, with the four states kept apart:
--
--   absent        -> NO ROW. The source says nothing and nothing was expected.
--   'stated'      -> the source gave a tag the importer maps to a known value.
--                    One exception: the gloss grammar stamp rule
--                    (`it-gloss-stamp/v1`, src/import/grammarPolicy.ts, #317)
--                    states gender and number from a noun or adjective gloss
--                    that is a whole stamp line, like `casa ( approfondimento)
--                    f sing`, when the record has no gender tag.
--   'unclassified'-> the source gave text the importer cannot map. The literal
--                    text is kept; no value is guessed. e.g. raw_tags 'pl.: case'
--                    on `casa`, 'lui/lei' on a `salire` form.
--   'missing'     -> the importer looked for a dimension it expects here and the
--                    source gave nothing. e.g. `varicella` at line 1128 has no
--                    `tags` and no gloss grammar stamp, so both gender and
--                    number are missing, and no form in
--                    this entire file carries a structural mood — `parlerei` at
--                    line 37 /forms/53 is tagged only 'present', with the
--                    conditional stated in prose on a different record.
--                    `città` at line 31998 is NOT a missing case: it is tagged
--                    ['feminine', 'invariable'], so number is 'stated' with the
--                    value 'invariable'. A stated value can still be unusable —
--                    no article agrees with 'invariable' — but that is a gap in
--                    the article rule, not a missing claim.
--
-- Which dimensions are "expected" for which pos is importer policy (#10), not
-- schema. The schema only guarantees the four states stay distinguishable.
CREATE TABLE grammar_claim (
  claim_id  INTEGER PRIMARY KEY,
  record_id INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,

  -- Where on the record the claim hangs. A form-scoped claim is about
  -- forms[scope_index], not about the headword.
  scope       TEXT NOT NULL CHECK (scope IN ('record', 'sense', 'form')),
  scope_index INTEGER CHECK (scope_index IS NULL OR scope_index >= 0),

  -- For 'stated'/'unclassified': the exact tag, or for a gloss grammar stamp
  -- the gloss that carried it (`/senses/0/glosses/0`). For 'missing': the
  -- container that should have carried it ('' for the whole record).
  json_pointer TEXT NOT NULL,

  status TEXT NOT NULL CHECK (status IN ('stated', 'unclassified', 'missing')),

  dimension TEXT,
  value     TEXT,

  -- The literal source text behind the claim, kept so an 'unclassified' row is
  -- still usable evidence and a 'stated' row can be audited against its tag,
  -- or against the stamp (`f sing`) for a gloss grammar stamp.
  source_text TEXT,

  CHECK ((scope = 'record') = (scope_index IS NULL)),
  CHECK (
    (status = 'stated'
       AND dimension IS NOT NULL AND value IS NOT NULL AND source_text IS NOT NULL)
    OR (status = 'unclassified'
       AND dimension IS NULL     AND value IS NULL     AND source_text IS NOT NULL)
    OR (status = 'missing'
       AND dimension IS NOT NULL AND value IS NULL     AND source_text IS NULL)
  ),

  -- SQLite ignores a composite foreign key whose child columns contain a NULL,
  -- so 'missing' (value NULL) and 'unclassified' (both NULL) rows pass, while a
  -- 'stated' row must name a pair that exists in the vocabulary.
  FOREIGN KEY (dimension, value) REFERENCES grammar_value(dimension, value),
  -- A dimension-only row still has to name a real dimension.
  CHECK (dimension IS NULL OR dimension IN (
    'gender', 'number', 'person', 'tense', 'mood',
    'degree', 'voice', 'transitivity', 'form-role'
  ))
) STRICT;

CREATE INDEX grammar_claim_by_record ON grammar_claim (record_id, scope, scope_index);

-- One claim per (record, pointer, dimension). ifnull() because an 'unclassified'
-- row has no dimension and SQLite would otherwise treat every NULL as distinct.
CREATE UNIQUE INDEX grammar_claim_identity
  ON grammar_claim (record_id, json_pointer, ifnull(dimension, '*'));


-- ---------------------------------------------------------------------------
-- Reviews of imported claims
-- ---------------------------------------------------------------------------

-- A note about one imported claim, written by review rather than by import.
-- Reviews never edit source_record or source_record_json: the download stays
-- verbatim, and a review is data stored beside the claim it judges. The result
-- page does not show reviews (data-only ruling, 2026-09-27; see docs/WEB.md).
--
-- The worked case is `studente` line 37884, a verb record calling the word a
-- present participle of `studiare`. Italian Wiktionary's rendered `studiare`
-- table and Treccani both give `studiante` instead. The claim is not deleted and
-- not corrected; it is labelled.
--
-- This table is the shape only. Who reviews, on what evidence, and how a verdict
-- is reached is issue #12 and is not decided here.
CREATE TABLE claim_review (
  review_id  INTEGER PRIMARY KEY,
  record_id  INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,

  -- The exact claim under review, not the whole record.
  json_pointer TEXT NOT NULL,

  status TEXT NOT NULL CHECK (status IN ('disputed', 'corroborated')),

  -- Why, and what was checked. Both required: an unsourced verdict is not a review.
  note          TEXT NOT NULL,
  evidence_url  TEXT NOT NULL,
  reviewed_at   TEXT NOT NULL,   -- ISO-8601
  reviewed_by   TEXT NOT NULL,

  UNIQUE (record_id, json_pointer, evidence_url)
) STRICT;

CREATE INDEX claim_review_by_record ON claim_review (record_id);


-- ---------------------------------------------------------------------------
-- The app database's tables
-- ---------------------------------------------------------------------------

-- Developer accounts, provider identities, sessions, API keys, their usage and
-- reader reports are not defined here. They live in the app database, never in
-- this one, which code only reads (ADR 0018). They are defined in Drizzle
-- (src/db/app/schema.ts, ADR 0017) and built by drizzle-kit's migrations in
-- src/db/app/migrations, which `pnpm run seed:dev` applies to the local APP_DB.


-- ---------------------------------------------------------------------------
-- Recovered definitions (#28)
-- ---------------------------------------------------------------------------

-- Definitions a raw Wiktionary page states that its archive record does not
-- carry. Wiktextract sends every `#*` line to its example reader, which keeps
-- italic runs only, so a plain-prose definition written one level below `#` is
-- dropped: `casa` keeps two page notes and loses all seven of its definitions
-- (reports/2026-09-18-definition-loss.md, reports/2026-09-23-recovered-definitions.md).
--
-- This is a layer beside the record, never an edit of it. source_record_json
-- and the sense tables stay exactly as imported; a recovered row points at its
-- record and names its own source, the page revision and line it was read
-- from, so a reader can always tell the two apart. The text is Wiktionary's own
-- words, under the same licence as the archive.

-- One revision of one raw page that at least one recovered row, or a
-- hidden_record row, was read from.
CREATE TABLE raw_page (
  page_id     INTEGER PRIMARY KEY,
  release_id  TEXT    NOT NULL REFERENCES source_release(release_id) ON DELETE CASCADE,
  wiki        TEXT    NOT NULL CHECK (wiki = 'it.wiktionary.org'),
  title       TEXT    NOT NULL,
  revision_id INTEGER NOT NULL CHECK (revision_id > 0),
  revision_timestamp TEXT NOT NULL,  -- ISO-8601, as the wiki reported it
  UNIQUE (release_id, wiki, title),
  UNIQUE (page_id, release_id)
) STRICT;

-- One definition read off a raw page for one record, in page order.
--
-- `route` is which structure marked the line a definition (src/italian/wikitext.ts):
--   'below-page-control' -> one level below a `#` line that carries only the
--                           headword and its grammar (`casa`).
--   'sub-term'           -> opened by a bold sub-term, then prose
--                           (`#*'''liceo classico''', indirizzo...`); `term` holds it.
--   'lead-in-item'       -> an item of a list a definition opens with a colon.
--   'wrapped-prose'      -> the prose line right after a `#` line that carries
--                           only page controls and labels (`verde`).
--   'bullet-line'        -> a `*` line under the part-of-speech heading of a
--                           section no `#` line of which states a meaning (`centouno`).
--   'prose-line'         -> a plain line with no list mark there (`bavaglio`).
CREATE TABLE recovered_definition (
  recovered_id     INTEGER PRIMARY KEY,
  record_id        INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id       TEXT    NOT NULL,
  page_id          INTEGER NOT NULL,
  definition_index INTEGER NOT NULL CHECK (definition_index >= 0),

  route TEXT NOT NULL CHECK (route IN ('below-page-control', 'sub-term', 'lead-in-item', 'wrapped-prose', 'bullet-line', 'prose-line')),
  term  TEXT,

  page_line INTEGER NOT NULL CHECK (page_line > 0),  -- 1-based line in the revision
  wikitext  TEXT    NOT NULL,                        -- that line, verbatim
  text      TEXT    NOT NULL,                        -- as a reader sees it

  -- The JSON pointer of the record's example that carries this text, when the
  -- record files it as an example rather than a definition (`lap steel guitar`:
  -- `/senses/0/examples/0/text`). The record keeps it there; a page shows it
  -- once, as this definition. NULL when no example carries it.
  held_as_example TEXT CHECK (held_as_example GLOB '/senses/[0-9]*/examples/[0-9]*/text'),

  -- The definition whose list this line is an item of, when it sits below a line
  -- ending in a colon (#123): `accollato`'s `#*` items under `# attributo araldico
  -- che si applica a:`. The page's layout decides it, not the item's wording. The
  -- lead-in is either a sense the record carries, matched by a gloss equal to its
  -- line's text, or a definition recovered before this one from the same page;
  -- both NULL for a definition at the top of the list or a lead-in not matched.
  lead_in_sense_index  INTEGER,
  lead_in_recovered_id INTEGER,

  CHECK ((route = 'sub-term') = (term IS NOT NULL)),
  CHECK (lead_in_sense_index IS NULL OR lead_in_recovered_id IS NULL),
  CHECK (lead_in_recovered_id < recovered_id),
  UNIQUE (record_id, definition_index),
  UNIQUE (recovered_id, record_id),
  FOREIGN KEY (record_id, lead_in_sense_index)
    REFERENCES sense(record_id, sense_index) ON DELETE CASCADE,
  -- A lead-in recovered for another record is not this record's list.
  FOREIGN KEY (lead_in_recovered_id, record_id)
    REFERENCES recovered_definition(recovered_id, record_id) ON DELETE CASCADE,
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE,
  -- The page must belong to the record's release.
  FOREIGN KEY (page_id, release_id)
    REFERENCES raw_page(page_id, release_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX recovered_definition_by_record ON recovered_definition (record_id);

-- Usage labels a recovered line's templates print (`architettura`, `senso figurato`).
CREATE TABLE recovered_label (
  recovered_id INTEGER NOT NULL REFERENCES recovered_definition(recovered_id) ON DELETE CASCADE,
  label_index  INTEGER NOT NULL CHECK (label_index >= 0),
  label        TEXT    NOT NULL,
  PRIMARY KEY (recovered_id, label_index)
) STRICT;

-- The italic usage sentences one level below a recovered definition.
CREATE TABLE recovered_example (
  recovered_id  INTEGER NOT NULL REFERENCES recovered_definition(recovered_id) ON DELETE CASCADE,
  example_index INTEGER NOT NULL CHECK (example_index >= 0),
  page_line     INTEGER NOT NULL CHECK (page_line > 0),
  wikitext      TEXT    NOT NULL,
  text          TEXT    NOT NULL,
  PRIMARY KEY (recovered_id, example_index)
) STRICT;


-- ---------------------------------------------------------------------------
-- Hidden records (#382, #389, ADR 0023)
-- ---------------------------------------------------------------------------

-- A record the archive tags Italian that a hiding rule finds is another
-- language's. `section-language/v1` reads it off the raw page: another
-- language's entry filed under the page's Italian heading, `curie`'s Dutch
-- noun, `dolmen`'s English one (src/italian/sectionLanguage.ts,
-- reports/2026-10-01-non-italian-sections.md). `form-of-foreign-lemma/v1` reads
-- it off the archive: a form-of record whose targets are only another
-- language's words, one of which lists it among its forms, `zapateros` of
-- `zapatero` [es] (src/italian/formOfForeignLemma.ts). The record is kept
-- whole, its archive line in source_record_json included, but it has no
-- lookup_form and no form_of_edge rows, so no search reaches it and a form-of
-- edge naming its word finds no record. This row says why, and where.
CREATE TABLE hidden_record (
  record_id  INTEGER PRIMARY KEY REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id TEXT    NOT NULL,
  -- section-language/v1: the page revision the verdict was read from.
  page_id    INTEGER,

  -- The rule and its version (`SECTION_LANGUAGE_RULE`, `FORM_OF_FOREIGN_LEMMA_RULE`).
  rule       TEXT    NOT NULL CHECK (rule IN ('section-language/v1', 'form-of-foreign-lemma/v1')),
  -- 'language-line'    -> a bare `{{-nl-}}` line stands above the block.
  -- 'late-heading'     -> the block's heading names another language,
  --                       `{{-sost-|en}}`, below the Italian translation box.
  -- 'lemma-lists-form' -> the form-of target's record in another language
  --                       lists this record's word among its forms.
  because    TEXT    NOT NULL CHECK (because IN ('language-line', 'late-heading', 'lemma-lists-form')),
  -- The language code the page or the target's record names: 'nl', 'en', 'es'.
  language   TEXT    NOT NULL CHECK (language <> 'it' AND language <> ''),
  -- section-language/v1: the 1-based line of the revision that names it.
  page_line  INTEGER CHECK (page_line > 0),
  -- form-of-foreign-lemma/v1: the 1-based archive line of the other
  -- language's record that lists the word. That record is not seeded.
  lemma_line INTEGER CHECK (lemma_line > 0),

  -- Each rule states its reasons and its own evidence, and no other.
  CHECK (
    (rule = 'section-language/v1' AND because IN ('language-line', 'late-heading')
      AND page_id IS NOT NULL AND page_line IS NOT NULL AND lemma_line IS NULL)
    OR
    (rule = 'form-of-foreign-lemma/v1' AND because = 'lemma-lists-form'
      AND page_id IS NULL AND page_line IS NULL AND lemma_line IS NOT NULL)
  ),

  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, release_id)
    REFERENCES raw_page(page_id, release_id) ON DELETE CASCADE
) STRICT;


-- ---------------------------------------------------------------------------
-- Curated corrections (#420)
-- ---------------------------------------------------------------------------

-- A fact the source states wrongly, set right by hand: `fissazione` is tagged
-- masculine and is feminine; `ammaliatrice` glosses itself "plurale di
-- ammaliatore" and is its feminine singular. The committed list
-- (src/italian/curatedCorrections.ts) names each record by release, archive
-- line and line digest, the source text it overrides and the Wiktionary
-- revision that settles it. This is a layer beside the record, never an edit
-- of it: source_record_json and grammar_claim stay as imported, and a lookup
-- reads this row in place of the record's own claims in its dimension.
--
-- A row stays on the record it was written for. Unlike the rows read through
-- `lineageOf`, a record that replaced it (applied_change) does not inherit it:
-- the newer source may say something else, so the update reports it instead.
CREATE TABLE corrected_claim (
  record_id     INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id    TEXT    NOT NULL,
  dimension     TEXT    NOT NULL CHECK (dimension IN ('gender', 'number')),
  value         TEXT    NOT NULL,
  -- The list entry it was written from: release id and archive line, `it-0c432803:449969`.
  correction_id TEXT    NOT NULL,
  -- The first revision the entry cites, as a permanent link. Split into two
  -- GLOBs because D1 refuses a pattern over 50 bytes as too complex (#489).
  evidence_url  TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                        AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  PRIMARY KEY (record_id, dimension),
  FOREIGN KEY (dimension, value) REFERENCES grammar_value(dimension, value),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- One cell of a verb's conjugation table the source spells wrongly, set right
-- by hand (ADR 0030, #723): `assorbire`'s plural essere cells read `siamo
-- assorbito, assorti, assorti`. The committed list names the record as for
-- corrected_claim, and each cell by its place in `forms[]` and the text the
-- line holds there. A layer beside the record, never an edit of it:
-- source_record_json and lookup_form stay as imported, and a lookup reads
-- `surface` in place of the cell's own spelling. A search reads it too, by
-- `surface_key`, beside the cell's lookup_form row (#743): `siamo assorbiti`
-- finds assorbire, and so does the source's `siamo assorbito`. Like
-- corrected_claim, a row stays on the record it was written for, and a record
-- that replaced it does not inherit it. Absent on a master seeded before it
-- until `update:upgrade` creates it; a lookup reads an absent one as empty. A
-- master whose table predates `surface_key` is rebuilt by the upgrade, each
-- row keyed as the seed keys it (src/update/masterUpgrade.ts).
CREATE TABLE corrected_form (
  record_id     INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id    TEXT    NOT NULL,
  -- The cell's place in the record's `forms[]`: the cell at `/forms/<form_index>/form`.
  form_index    INTEGER NOT NULL CHECK (form_index >= 0),
  surface       TEXT    NOT NULL CHECK (surface <> ''),
  surface_key   TEXT    NOT NULL, -- release's normalizer applied to surface, as lookup_form's
  -- The list entry it was written from: release id, archive line and `cells`, `it-0c432803:113784:cells`.
  correction_id TEXT    NOT NULL,
  -- The first revision the entry cites, as a permanent link. Split as
  -- corrected_claim's is, for D1's 50-byte pattern limit (#489).
  evidence_url  TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                        AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  PRIMARY KEY (record_id, form_index),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- "Which corrected cell spells this?", as lookup_form_by_key.
CREATE INDEX corrected_form_by_key
  ON corrected_form (release_id, surface_key);

-- A sense's `form_of` edge, set right beside the record (ADR 0030, #722):
-- added where the sense declares none (`aerei`'s noun says "plurale di aereo"
-- and names nothing), or in place of the edges it declares when they name the
-- wrong word (`parti`'s senses about `parto` name `neonato` and `Parti`). The
-- committed list names each by release, archive line, line digest and sense.
-- Its evidence is two Wiktionary pages, each at the revision the archive was
-- extracted from: the record's own, whose gloss names the target after "di"
-- (`json_pointer`, `evidence_url`), and the target's, whose forms table lists
-- the word (`base_evidence_url`). form_of_edge and source_record_json
-- stay as imported; a lookup reads this row in place of the sense's own edges.
-- A row may also remove the sense's edges (#755): `mele`'s sense 3 glosses a
-- meaning, "percosse", and the source's edge to `percosse` names no word mele
-- is a form of. Such a row names no word (`target_word`, `target_word_key`
-- and `base_evidence_url` are NULL together), cites the record's own page,
-- which shows that gloss, and a lookup reads the sense as having no edge.
-- A hidden record gets none (ADR 0023). A row stays on the record it was
-- written for, as corrected_claim's: when a later release's change retires
-- that record, or a hiding rule hides it after, the row and its evidence stay
-- beside it (ADR 0025, ADR 0027), no lookup reads it (`correctedEdgeServed`,
-- src/lookup/correctedEdge.ts), and the update that retires it reports it.
CREATE TABLE corrected_edge (
  record_id         INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id        TEXT    NOT NULL,
  sense_index       INTEGER NOT NULL CHECK (sense_index >= 0),
  -- The gloss that names the target: '/senses/0/glosses/0', the sense's own
  -- or its record's form sense's (#755). The source states no edge to point
  -- at, so the edge points at what it was read from. A removal points at the
  -- sense's own gloss, the meaning that names no form.
  json_pointer      TEXT    NOT NULL,
  target_word       TEXT,             -- verbatim, as the gloss writes it; NULL when the row removes the edge
  target_word_key   TEXT,             -- release's normalizer applied to target_word
  -- The list entry it was written from: release, archive line and sense, `it-0c432803:77162/senses/1`.
  correction_id     TEXT    NOT NULL,
  -- The record's own page and the target's page, each as a permanent link to
  -- its revision. Each CHECK is two GLOBs, as corrected_claim's (#489).
  evidence_url      TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                            AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  base_evidence_url TEXT             CHECK (base_evidence_url GLOB 'https://*'
                                            AND base_evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  -- A row sets an edge, with its word, key and target's page, or removes it, with none of them.
  CHECK ((target_word IS NULL) = (target_word_key IS NULL) AND (target_word IS NULL) = (base_evidence_url IS NULL)),
  PRIMARY KEY (record_id, sense_index),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- "What corrected edge points at this word?", as form_of_edge_by_target.
CREATE INDEX corrected_edge_by_target
  ON corrected_edge (release_id, target_word_key);

-- One recovered definition hidden beside its record (#773, ADR 0030): a line
-- the recovered layer reads by layout that states no dictionary word, only
-- keyboard test text (`diplomatizzare`'s Verbo line 3,
-- `{{Transitivo|it}}hhhhhhhh`). The committed list names the record as for
-- corrected_claim, and the line by its place on the cited page revision, with
-- its wikitext and text; the seed and `correct:records` write the row only
-- where the record's recovered definition at that line is the one it quotes.
-- recovered_definition, its labels and the raw page stay as imported; a
-- lookup reads the record as having no definition at `page_line`. The hide
-- takes effect only on the record it names: a lookup that reads the recovered
-- definition for a record that replaced that one shows it there, and the
-- update reports the hide instead of carrying it over; hiding it on the
-- replacing record is a new ruling (ADR 0027, src/lookup/lookup.ts,
-- src/update/apply.ts). Absent on a master seeded
-- before it until `update:upgrade` creates it; a lookup reads an absent one
-- as empty.
CREATE TABLE hidden_recovered_definition (
  record_id     INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id    TEXT    NOT NULL,
  page_line     INTEGER NOT NULL CHECK (page_line > 0),  -- recovered_definition.page_line
  -- The list entry it was written from: release, archive line and page line, `it-0c432803:573791/page-line/3`.
  correction_id TEXT    NOT NULL,
  -- The record's own page at the revision the line was read from, as a
  -- permanent link. Split as corrected_claim's is, for D1's 50-byte pattern limit (#489).
  evidence_url  TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                        AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  PRIMARY KEY (record_id, page_line),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- One sense of a record hidden beside it (#857, ADR 0030): a sense whose page
-- line states no definition, only a stray link (`gaio`'s adjective sense 0,
-- `Ultima_Sfaccim`, from `# [[Ultima_Sfaccim]]`). The committed list names the
-- record as for corrected_claim, and the sense by its place with its one gloss
-- verbatim; the seed and `correct:records` write the row only where the
-- record's line holds that gloss there, and the sense declares no edge.
-- sense, sense_gloss, sense_label and source_record_json stay as imported; a
-- lookup reads the record as having no sense at `sense_index`. A row stays on
-- the record it was written for: a record that replaced that one shows its
-- own senses, and the update reports the hide (ADR 0027, src/update/apply.ts).
-- Absent on a master seeded before it until `update:upgrade` creates it; a
-- lookup reads an absent one as empty.
CREATE TABLE hidden_sense (
  record_id     INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id    TEXT    NOT NULL,
  sense_index   INTEGER NOT NULL CHECK (sense_index >= 0),
  json_pointer  TEXT    NOT NULL,  -- the gloss the entry quotes: '/senses/0/glosses/0'
  -- The list entry it was written from: release, archive line and sense, `it-0c432803:96753/senses/0/hidden`.
  correction_id TEXT    NOT NULL,
  -- The record's own page at the revision in the dump the archive was
  -- extracted from, as a permanent link. Split as corrected_claim's is, for
  -- D1's 50-byte pattern limit (#489).
  evidence_url  TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                        AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  PRIMARY KEY (record_id, sense_index),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- One form of an adjective's table set right beside the record (#836, ADR
-- 0027): a form the table lacks, added with its gender and number (`quello`'s
-- adjective gains `quel`, `quell'`, `quei` and `quegli`), or a `forms[]`
-- entry that is no form of the adjective, removed (`quelli`, its pronoun's
-- plural). The committed list names the record as for corrected_claim, and a
-- removed form by its place in `forms[]` with the text the line holds there;
-- the seed and `correct:records` write the rows only where the record's line
-- quotes them. lookup_form, grammar_claim and source_record_json stay as
-- imported; a lookup reads the rows beside the record's own forms, and the
-- word page's table shows an added form and no removed one. A row stays on
-- the record it was written for: a record that replaced that one shows its
-- own forms, and the update reports the correction (ADR 0027,
-- src/update/apply.ts). Absent on a master seeded before it until
-- `update:upgrade` creates it; a lookup reads an absent one as empty.
CREATE TABLE corrected_adjective_form (
  record_id     INTEGER NOT NULL REFERENCES source_record(record_id) ON DELETE CASCADE,
  release_id    TEXT    NOT NULL,
  -- The row's place in its entry: the added forms in list order, then the removed ones.
  row_index     INTEGER NOT NULL CHECK (row_index >= 0),
  -- A removed form's place in the record's `forms[]`; NULL on an added form.
  form_index    INTEGER CHECK (form_index >= 0),
  -- An added form's spelling, or the removed form's text at `/forms/<form_index>/form`, verbatim.
  surface       TEXT    NOT NULL CHECK (surface <> ''),
  -- An added form's gender and number; NULL on a removed one.
  gender        TEXT    CHECK (gender IN ('masculine', 'feminine')),
  number        TEXT    CHECK (number IN ('singular', 'plural')),
  -- The list entry it was written from: release, archive line and `forms`, `it-0c432803:33211:forms`.
  correction_id TEXT    NOT NULL,
  -- The first revision the entry cites, as a permanent link. Split as
  -- corrected_claim's is, for D1's 50-byte pattern limit (#489).
  evidence_url  TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                        AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  -- A row adds a form, with its gender and number and no place, or removes one, with its place and neither.
  CHECK ((form_index IS NULL) = (gender IS NOT NULL) AND (gender IS NULL) = (number IS NULL)),
  PRIMARY KEY (record_id, row_index),
  FOREIGN KEY (record_id, release_id)
    REFERENCES source_record(record_id, release_id) ON DELETE CASCADE
) STRICT;

-- Live-correction cache revision, like hide_version: a nonempty
-- `correct:records` transaction increments it, so card and suggestion
-- addresses move with the corrected facts. Older masters acquire this table
-- from `update:upgrade`, which `correct:records` waits for; absent means
-- revision zero.
CREATE TABLE correction_version (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision > 0)
);


-- ---------------------------------------------------------------------------
-- Changes applied from a later release (#18)
-- ---------------------------------------------------------------------------

-- The dictionary database is the master: the release it was seeded from, plus
-- the changes chosen from later kaikki releases. A later release is a feed,
-- never a replacement. Only the records of the changes chosen from it are
-- written, each as a record of its own release, through the same import path
-- as a seed. Nothing else is written, and no row of the master is deleted
-- except the index rows of a record a change takes over from (below).
-- docs/UPDATES.md explains the design; docs/UPDATE_THE_DICTIONARY.md is the
-- runbook. An older master gets these tables and views from the apply itself
-- (src/update/masterUpgrade.ts), which reads them out of this file.

-- A later release changes were applied from, and the master it feeds. Its
-- `source_release` row is 'partial': its checksum names the whole archive, and
-- only the chosen records landed.
CREATE TABLE feed_release (
  release_id        TEXT PRIMARY KEY REFERENCES source_release(release_id),
  master_release_id TEXT NOT NULL REFERENCES source_release(release_id),
  CHECK (release_id <> master_release_id)
) STRICT;

-- One change applied to the master, under the id the diff report gave it.
--
--   'new'     -> the feed's record of a (word, pos) the master did not hold.
--   'changed' -> the feed's record of a (word, pos) the master held one record
--                of, with different content. The master's record is retired:
--                its lookup_form and form_of_edge rows go, so no search reaches
--                it, and every other row of it stays. The rows written by hand
--                beside it (recovered_*, claim_review) stay attached to it, and
--                a lookup reads them through this row for the record that
--                replaced it.
--
-- A lost record is reported, never applied: removing one is not ruled (#18).
CREATE TABLE applied_change (
  -- 'new-' or 'chg-' and twelve hex digits: src/update/changes.ts.
  change_id          TEXT    PRIMARY KEY
                     CHECK (length(change_id) = 16 AND substr(change_id, 5) NOT GLOB '*[^0-9a-f]*'),
  release_id         TEXT    NOT NULL REFERENCES feed_release(release_id),
  kind               TEXT    NOT NULL CHECK (kind IN ('new', 'changed')),
  record_id          INTEGER NOT NULL UNIQUE,
  replaced_record_id INTEGER UNIQUE REFERENCES source_record(record_id),
  applied_at         TEXT    NOT NULL,  -- ISO-8601

  CHECK ((kind = 'new') = (replaced_record_id IS NULL)),
  -- No CASE here: wrangler's statement splitter closes a CASE only on an END
  -- followed by whitespace or ';', so `END)` swallows every later statement.
  CHECK ((kind = 'new' AND substr(change_id, 1, 4) = 'new-')
      OR (kind = 'changed' AND substr(change_id, 1, 4) = 'chg-')),
  CHECK (replaced_record_id <> record_id),
  -- The record the change wrote is a record of the release it came from.
  FOREIGN KEY (record_id, release_id) REFERENCES source_record(record_id, release_id)
) STRICT;


-- ---------------------------------------------------------------------------
-- Views
-- ---------------------------------------------------------------------------

-- The releases a master serves rows from, keyed by the master: the 'complete'
-- release it was seeded from, and every feed of it. `LEXEMA_RELEASE` names the
-- master. Every serving read keys on this view rather than on one release_id,
-- so the record a change wrote is found beside the records it did not touch.
CREATE VIEW served_release AS
SELECT m.release_id AS master_release_id, m.release_id
FROM source_release m
WHERE m.status = 'complete'
UNION ALL
SELECT f.master_release_id, f.release_id
FROM feed_release f
JOIN source_release m ON m.release_id = f.master_release_id AND m.status = 'complete'
JOIN source_release fr ON fr.release_id = f.release_id AND fr.status = 'partial';

-- The records a master serves: those of its served releases that no applied
-- change took over from. The diff compares a later release with exactly these.
CREATE VIEW served_record AS
SELECT
  s.master_release_id,
  r.record_id,
  r.release_id,
  r.line_no,
  r.line_sha256,
  r.word,
  r.pos,
  r.pos_title
FROM source_record r
JOIN served_release s ON s.release_id = r.release_id
WHERE NOT EXISTS (SELECT 1 FROM applied_change a WHERE a.replaced_record_id = r.record_id);

-- Every candidate record a form_of edge could mean, one row per candidate. An
-- ambiguous edge produces several rows; a dangling edge produces none. Callers
-- must retain every candidate rather than selecting a winner. Only served
-- releases are visible, and an edge finds candidates in every release of its
-- own master; query 2a also retains dangling edges.
CREATE VIEW form_of_candidate AS
SELECT
  e.edge_id,
  e.record_id        AS from_record_id,
  e.json_pointer     AS edge_pointer,
  e.target_word,
  t.record_id        AS candidate_record_id,
  t.release_id       AS candidate_release_id,
  t.line_no          AS candidate_line_no,
  t.pos              AS candidate_pos
FROM form_of_edge e
JOIN served_release se ON se.release_id = e.release_id
JOIN served_release sc ON sc.master_release_id = se.master_release_id
JOIN lookup_form lf
  ON lf.release_id = sc.release_id
 AND lf.surface_key = e.target_word_key
 AND lf.origin = 'headword'
JOIN source_record t
  ON t.record_id = lf.record_id;

-- Search results, flattened. `is_headword_hit` tells a caller whether the record
-- is about the surface or merely mentions it. `release_id` is the record's own
-- release, which its `line_no` counts in.
CREATE VIEW surface_hit AS
SELECT
  s.master_release_id,
  lf.release_id,
  lf.surface_key,
  lf.surface,
  lf.origin,
  lf.json_pointer,
  lf.form_source,
  r.record_id,
  r.line_no,
  r.word   AS record_word,
  r.pos    AS record_pos,
  (lf.origin = 'headword') AS is_headword_hit
FROM lookup_form lf
JOIN source_record r ON r.record_id = lf.record_id
JOIN served_release s ON s.release_id = lf.release_id;

-- Page-only entries (ADR 0024, ADR 0028). These never name an archive record or
-- line. A page gives one entry per part-of-speech section, so `page_line`, the
-- line that states the part of speech, tells a word's entries apart. `pos`
-- takes the codes of `POS_BY_TITLE` in src/italian/partOfSpeech.ts.
CREATE TABLE recovered_entry (
  entry_id INTEGER PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES source_release(release_id),
  page_id INTEGER NOT NULL,
  word TEXT NOT NULL,
  word_key TEXT NOT NULL,
  pos TEXT NOT NULL CHECK (pos IN ('noun', 'adj', 'verb', 'name', 'adv', 'abbrev', 'intj', 'conj', 'prep', 'pron', 'article', 'prefix', 'suffix', 'affix', 'character', 'symbol', 'num', 'particle', 'phrase', 'adv_phrase', 'prep_phrase')),
  pos_title TEXT NOT NULL CHECK (pos_title <> ''),
  rule TEXT NOT NULL CHECK (rule IN ('italian-page-entry/v1', 'italian-page-entry/v2')),
  page_line INTEGER NOT NULL CHECK (page_line > 0),
  wikitext TEXT NOT NULL,
  CHECK (rule <> 'italian-page-entry/v1' OR (pos = 'verb' AND pos_title = 'Verbo')),
  UNIQUE (release_id, word, page_line),
  FOREIGN KEY (page_id, release_id) REFERENCES raw_page(page_id, release_id)
) STRICT;
CREATE INDEX recovered_entry_by_key ON recovered_entry (release_id, word_key);

CREATE TABLE entry_definition (
  entry_id INTEGER NOT NULL REFERENCES recovered_entry(entry_id),
  definition_index INTEGER NOT NULL CHECK (definition_index >= 0),
  route TEXT NOT NULL CHECK (route IN ('sense-line', 'numbered-prose', 'above-heading-prose', 'below-page-control', 'sub-term', 'lead-in-item', 'wrapped-prose')),
  term TEXT,
  page_line INTEGER NOT NULL CHECK (page_line > 0),
  wikitext TEXT NOT NULL,
  text TEXT NOT NULL CHECK (text <> ''),
  lead_in_index INTEGER,
  CHECK ((route = 'sub-term') = (term IS NOT NULL)),
  CHECK (lead_in_index < definition_index),
  PRIMARY KEY (entry_id, definition_index),
  FOREIGN KEY (entry_id, lead_in_index) REFERENCES entry_definition(entry_id, definition_index)
) STRICT;
CREATE TABLE entry_label (
  entry_id INTEGER NOT NULL,
  definition_index INTEGER NOT NULL,
  label_index INTEGER NOT NULL CHECK (label_index >= 0),
  label TEXT NOT NULL,
  PRIMARY KEY (entry_id, definition_index, label_index),
  FOREIGN KEY (entry_id, definition_index) REFERENCES entry_definition(entry_id, definition_index)
) STRICT;
CREATE TABLE entry_example (
  entry_id INTEGER NOT NULL,
  definition_index INTEGER NOT NULL,
  example_index INTEGER NOT NULL CHECK (example_index >= 0),
  page_line INTEGER NOT NULL CHECK (page_line > 0),
  wikitext TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (entry_id, definition_index, example_index),
  FOREIGN KEY (entry_id, definition_index) REFERENCES entry_definition(entry_id, definition_index)
) STRICT;

-- Every other field the word page shows that a page-only entry's own page
-- gives (ADR 0026, #439), one row per fact, read by `italian-page-facts/v1`
-- (src/italian/pageFacts.ts). Each keeps its page line and that line
-- verbatim, as entry_definition does. `value` is what the fact states: a
-- gender or number, a form or a word, a transcription, a text or a phrase.
-- Absent on a master seeded before it until `update:upgrade` creates it; a
-- lookup reads an absent one as empty.
CREATE TABLE entry_fact (
  entry_id INTEGER NOT NULL REFERENCES recovered_entry(entry_id),
  fact_index INTEGER NOT NULL CHECK (fact_index >= 0),
  rule TEXT NOT NULL CHECK (rule IN ('italian-page-facts/v1')),
  kind TEXT NOT NULL CHECK (kind IN ('gender', 'number', 'form', 'form-of', 'pronunciation', 'etymology', 'synonym', 'antonym', 'derived', 'expression')),
  page_line INTEGER NOT NULL CHECK (page_line > 0),
  wikitext TEXT NOT NULL,
  value TEXT NOT NULL CHECK (value <> ''),
  -- gender and number: the stamp as the page writes it, `f`, `sing`.
  source_text TEXT,
  -- expression: its meaning, when the page gives one.
  meaning TEXT,
  -- A JSON array of strings. form: the tags its template states; synonym,
  -- antonym, derived: the labels its line opens with; any other kind: empty.
  tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  -- form-of: the definition that names the word.
  definition_index INTEGER,
  CHECK ((kind IN ('gender', 'number')) = (source_text IS NOT NULL)),
  CHECK (kind <> 'gender' OR value IN ('masculine', 'feminine')),
  CHECK (kind <> 'number' OR value IN ('singular', 'plural', 'invariable')),
  CHECK (kind = 'expression' OR meaning IS NULL),
  CHECK ((kind = 'form-of') = (definition_index IS NOT NULL)),
  CHECK (kind IN ('form', 'synonym', 'antonym', 'derived') OR tags = '[]'),
  PRIMARY KEY (entry_id, fact_index),
  FOREIGN KEY (entry_id, definition_index) REFERENCES entry_definition(entry_id, definition_index)
) STRICT;

-- A curated correction of one page-only entry's definition (#450), from the
-- committed list (src/italian/curatedCorrections.ts). It is written only to the
-- entry recovered from the page revision the list names, where the definition
-- at its place is the line and text the list quotes. A layer beside the entry,
-- never an edit of it: entry_definition keeps the page's own words, and a
-- lookup reads `text` in their place. Absent on a master seeded before it until
-- `update:upgrade` creates it; a lookup reads an absent one as empty.
CREATE TABLE corrected_definition (
  entry_id         INTEGER NOT NULL,
  definition_index INTEGER NOT NULL,
  text             TEXT    NOT NULL CHECK (text <> ''),
  -- The list entry it was written from: page revision and place, `page:3906191:0`.
  correction_id    TEXT    NOT NULL,
  -- The first revision the entry cites, as a permanent link. Split as
  -- corrected_claim's is, for D1's 50-byte pattern limit (#489).
  evidence_url     TEXT    NOT NULL CHECK (evidence_url GLOB 'https://*'
                                           AND evidence_url GLOB '*.wiktionary.org/w/index.php?title=*&oldid=*'),
  PRIMARY KEY (entry_id, definition_index),
  FOREIGN KEY (entry_id, definition_index) REFERENCES entry_definition(entry_id, definition_index)
) STRICT;

-- A hand-kept reading (ADR 0031, #745): a whole reading the source lacks, kept
-- by hand on a ruling from the committed list (src/italian/handKeptReadings.ts).
-- `si` has no pronoun record and `come` no conjunction, because Italian
-- Wiktionary has no such section. One row per definition, so a reading exists
-- only as at least one definition, each with Lexema's approved Italian wording
-- and the en.wiktionary revision that shows it. It keys to nothing in the
-- source: no record, no raw page and no recovered entry, and no imported row
-- is touched. A lookup reads it beside the source's readings of its word
-- (src/lookup/handKept.ts). Absent on a master seeded before it until
-- `update:upgrade` creates it; a lookup reads an absent one as empty.
CREATE TABLE hand_kept_definition (
  -- The reading's word and part of speech, `si:pron`: every row of a reading names both.
  reading_id         TEXT    NOT NULL,
  definition_index   INTEGER NOT NULL CHECK (definition_index >= 0),
  word               TEXT    NOT NULL CHECK (word <> '' AND trim(word) = word),
  word_key           TEXT    NOT NULL CHECK (word_key <> ''), -- the normalizer applied to word, as lookup_form's
  pos                TEXT    NOT NULL CHECK (pos IN ('noun', 'adj', 'verb', 'name', 'adv', 'abbrev', 'intj', 'conj', 'prep', 'pron', 'article', 'prefix', 'suffix', 'affix', 'character', 'symbol', 'num', 'particle', 'phrase', 'adv_phrase', 'prep_phrase')),
  pos_title          TEXT    NOT NULL CHECK (pos_title <> ''),
  -- Lexema's wording, approved by Huey on the pull request that adds it.
  text               TEXT    NOT NULL CHECK (trim(text) <> ''),
  -- The sense line of the cited revision the wording paraphrases, verbatim.
  page_line          INTEGER NOT NULL CHECK (page_line > 0),
  wikitext           TEXT    NOT NULL,
  -- The heading of the revision's section that states the part of speech.
  section_line       INTEGER NOT NULL CHECK (section_line > 0 AND section_line < page_line),
  section_wikitext   TEXT    NOT NULL CHECK (section_wikitext <> ''),
  -- The en.wiktionary revision the reading cites first, as a permanent link.
  -- Two GLOBs, each under D1's 50-byte pattern limit (#489).
  evidence_url       TEXT    NOT NULL CHECK (evidence_url GLOB 'https://en.wiktionary.org/w/index.php?title=?*'
                                             AND evidence_url GLOB '*&oldid=[1-9]*'),
  revision_timestamp TEXT    NOT NULL,
  CHECK (reading_id = word || ':' || pos),
  PRIMARY KEY (reading_id, definition_index)
) STRICT;

-- "Which hand-kept reading spells this?", as lookup_form_by_key.
CREATE INDEX hand_kept_definition_by_key
  ON hand_kept_definition (word_key);

-- A name entry (ADR 0032, #794): a proper name from Wikidata (CC0), one row
-- per item, from the committed snapshot `names/wikidata-names.jsonl`. Its one
-- meaning is the item's Italian description. It keys to nothing in the source
-- and no imported row is touched. `pnpm run load:names` writes the items whose
-- label's search key (capitals ignored) the dictionary answers with nothing to
-- read, by spelling, table listing, phrase or agreement, and removes the rest.
-- A seed of an archive writes none; a fixture seed writes the fixture's few
-- names the same way (ADR 0032). A lookup reads it
-- beside the source's readings of its word, last (src/lookup/names.ts).
-- Absent on a master seeded before it until `update:upgrade` creates it; a
-- lookup reads an absent one as empty. One stored before `person` was a
-- category is rebuilt by the upgrade with its rows (src/update/masterUpgrade.ts).
CREATE TABLE name_entry (
  item        TEXT NOT NULL PRIMARY KEY CHECK (item GLOB 'Q[1-9]*' AND item NOT GLOB 'Q*[^0-9]*'),
  -- The Italian label, as Wikidata states it.
  label       TEXT NOT NULL CHECK (label <> '' AND trim(label) = label),
  label_key   TEXT NOT NULL CHECK (label_key <> ''), -- the normalizer applied to label, as lookup_form's
  -- The Italian description, as Wikidata states it: the entry's one meaning.
  description TEXT NOT NULL CHECK (description <> '' AND trim(description) = description),
  -- The category that admitted it (`NAME_CATEGORIES` in src/names/nameCategories.ts).
  category    TEXT NOT NULL CHECK (category IN ('country', 'continent', 'sea', 'river', 'lake', 'mountain', 'island', 'comune', 'city', 'international-organization', 'political-party', 'listed-company', 'football-club', 'language', 'currency', 'holiday', 'person'))
) STRICT;

-- "Which name entry spells this?", as lookup_form_by_key.
CREATE INDEX name_entry_by_key
  ON name_entry (label_key);

-- A Wikidata word (ADR 0033, #812): an Italian lexeme from Wikidata (CC0), as
-- imported, one row per lexeme and snapshot, from the committed snapshot
-- `wikidata-words/wikidata-words.jsonl`. It keys to no archive line, raw page
-- or source row, and no imported row is touched. `pnpm run
-- load:wikidata-words` writes a lexeme the master lacks, and a changed one as
-- a row of the newer snapshot beside the older, which stays as history; a
-- lookup reads a lexeme's newest row only. A lookup reads a word only when no
-- Wiktionary reading answers its spelling (src/lookup/wikidataWords.ts). A
-- seed writes none. Absent on a master seeded before it until
-- `update:upgrade` creates it; a lookup reads an absent one as empty.
CREATE TABLE wikidata_word (
  lexeme   TEXT NOT NULL CHECK (lexeme GLOB 'L[1-9]*' AND lexeme NOT GLOB 'L*[^0-9]*'),
  -- The date of the lexeme dump the row was taken from (src/wikidataWords/lexemeDump.ts).
  snapshot TEXT NOT NULL CHECK (snapshot GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  -- The Italian lemma, as Wikidata states it.
  lemma    TEXT NOT NULL CHECK (trim(lemma) <> ''),
  -- The lexical category, which `POS_TITLE_BY_CATEGORY` (src/wikidataWords/lexicalCategories.ts) maps to a part of speech.
  category TEXT NOT NULL CHECK (category GLOB 'Q[1-9]*' AND category NOT GLOB 'Q*[^0-9]*'),
  -- The lexeme's grammatical genders (P5185, #849), as `["Q1775415"]`, in Wikidata's order; empty when it states none.
  -- The default is what `update:upgrade` gives a row written before the column, until `load:wikidata-words` writes it again.
  genders  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(genders) AND json_type(genders) = 'array'),
  -- Every form with an Italian spelling, as `[{"form", "spelling", "features"}]`, in Wikidata's order.
  forms    TEXT NOT NULL CHECK (json_valid(forms) AND json_type(forms) = 'array'),
  -- Every sense with an Italian gloss, as `[{"sense", "gloss"}]`, in Wikidata's order; often empty.
  glosses  TEXT NOT NULL CHECK (json_valid(glosses) AND json_type(glosses) = 'array'),
  PRIMARY KEY (lexeme, snapshot)
) STRICT;

-- "Which Wikidata word spells this?": one row per search key of a lexeme's
-- lemma and forms, for each of its rows, as lookup_form_by_key.
CREATE TABLE wikidata_word_key (
  word_key TEXT NOT NULL CHECK (word_key <> ''), -- the normalizer applied to the spelling, as lookup_form's
  lexeme   TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (word_key, lexeme, snapshot),
  FOREIGN KEY (lexeme, snapshot) REFERENCES wikidata_word (lexeme, snapshot)
) STRICT;

-- An English meaning (ADR 0035, #933): English a model picked or wrote for one
-- Italian sense, one row per headword and definition text. Source English
-- placed on the record (src/lookup/translationPlacement.ts) is never stored
-- here; it wins, so no row is made for its sense. A row is never read into
-- `translations` and touches no imported row. It is keyed on the SHA-256 of
-- the definition text it explains, so a definition a newer source rewrites
-- (ADR 0025) has no row until the job makes one again, and the row of the old
-- text is never shown beside the new one. The label that a model made it is
-- here only, as provenance, never on the page. `pnpm run meanings:batch`
-- writes it, offline, from a Message Batches run (src/englishMeaning/); a seed
-- writes none (ADR 0012). Absent on a master seeded before it until
-- `update:upgrade` creates it.
CREATE TABLE english_meaning (
  headword          TEXT NOT NULL CHECK (headword <> ''),
  -- SHA-256 of the definition text's UTF-8 bytes, lower-case hex
  -- (`DefinitionText` in src/englishMeaning/englishMeaning.ts).
  definition_sha256 TEXT NOT NULL CHECK (length(definition_sha256) = 64 AND definition_sha256 NOT GLOB '*[^0-9a-f]*'),
  english           TEXT NOT NULL CHECK (english <> '' AND trim(english) = english),
  -- 'picked': one of the page's unplaced English translations, byte for byte,
  -- so its text is the source's (CC BY-SA, ADR 0009). 'written': the model's own.
  -- 'copied': an English Wiktionary gloss, copied by rule
  -- `enwiktionary-meaning/v2` from the pinned Kaikki extract (ADR 0038), so
  -- also the source's (CC BY-SA).
  origin            TEXT NOT NULL CHECK (origin IN ('picked', 'written', 'copied')),
  -- A picked or written meaning's model and prompt version; none on a copied one.
  model             TEXT CHECK (model <> ''),
  prompt_version    TEXT CHECK (prompt_version <> ''),
  generated_at      TEXT NOT NULL CHECK (generated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'),
  -- The run whose result a picked or written meaning is; none on a copied one.
  batch_id          TEXT CHECK (batch_id <> ''),
  -- A copied meaning's rule version, the SHA-256 of the extract it was copied
  -- from (`ENWIKTIONARY_EXTRACT` in src/englishMeaning/enwiktionaryExtract.ts),
  -- and its en.wiktionary page, the Italian section of its own headword's page
  -- (`pageUrlOf`: `https://en.wiktionary.org/wiki/<word>#Italian`); none on a
  -- picked or written one.
  rule_version      TEXT CHECK (rule_version <> ''),
  extract_sha256    TEXT CHECK (length(extract_sha256) = 64 AND extract_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_url        TEXT CHECK (
    substr(source_url, 1, 31) = 'https://en.wiktionary.org/wiki/'
    AND substr(source_url, -8) = '#Italian'
    AND length(source_url) > 39
  ),
  CHECK (
    CASE origin
      WHEN 'copied' THEN model IS NULL AND prompt_version IS NULL AND batch_id IS NULL
        AND rule_version IS NOT NULL AND extract_sha256 IS NOT NULL AND source_url IS NOT NULL
      ELSE model IS NOT NULL AND prompt_version IS NOT NULL AND batch_id IS NOT NULL
        AND rule_version IS NULL AND extract_sha256 IS NULL AND source_url IS NULL
    END
  ),
  PRIMARY KEY (headword, definition_sha256)
) STRICT;
