# The tap endpoint: `POST /v1/tap`

The interface lisvo and the planned browser extension use to show the one sense a tapped word has in its sentence. Lexema side of the shared ADR-001 (*lisvo ↔ Lexema tap interface*, Huey via Chief, 2026-11-29), ruled in [ADR 0036](../.decisions/0036-tap-ranks-senses-for-one-sentence.md). This is the agreed spec. Phase 1 (it→it) is built (ticket `lexema-tap-p1`); where what shipped differs from the spec it says so below, under *As built*.

`/v1/lookup`, `/v1/lookup/batch` and every other endpoint are unchanged: every valid candidate, in source order, nothing ranked. Only `/v1/tap` ranks.

## Request

```json
POST /v1/tap          X-API-Key: lx_…
{ "sentence": "Ho preso un caffè al bar.", "offset": 3, "source": "it", "gloss": "it" }
```

| Field | Meaning |
|---|---|
| `sentence` | The whole sentence, as the reader saw it. Lexema cuts the spans itself; the caller never sends spans. |
| `offset` | Start of the tapped word in `sentence`, in UTF-16 code units. |
| `word` | Optional. The tapped word, checked against `sentence` at `offset`; a mismatch is a 400. |
| `source` | `it`; `en` from phase 3. |
| `gloss` | `it` or `en`. Modes: it→it (phase 1), it→en (phase 2), en→en (phase 3). |
| `all` | Optional `true`: also return every candidate, as `lookup` would. |

Lexema applies NFC and lower-casing itself, as `lookup` does. A request it cannot read is a 400 and costs nothing. An answered request counts 1 call (a new `tap` row in `src/api/calls.ts`).

## Response

```json
{ "release_id": "it-0c432803", "ranker": "r0-1",
  "span": { "text": "preso", "start": 3, "end": 8, "headword": null },
  "pick": { "entry_id": "…", "lemma": "prendere", "pos": "verb",
            "form_of": { "via": "form_of", "grammar": { "mood": "participle", "tense": "past", "gender": "m", "number": "s" } },
            "sense_id": "<entry_id>#<definition_index>", "definition_sha256": "…",
            "definition": "afferrare, …",
            "gloss": { "lang": "it", "text": "afferrare, …", "origin": "source" },
            "confidence": 0.82, "band": "high" },
  "alternates": [] }
```

- `span` is the text the pick answers: the word itself, or the multi-word headword it sits in (`headword` names it). `start`/`end` are UTF-16 offsets into `sentence`.
- `band` is `single` (only one sense to choose from), `high`, `mid` or `low`. With `mid` or `low`, `alternates` holds up to 3 other senses, ranked, in the same shape as `pick`. The full list is never sent unless `all` asks for it.
- `confidence` is a number from 0 to 1, from the margin between the top two scores. It is **uncalibrated in phase 1**. lisvo never shows it raw and keeps the alternates collapsed under "other meanings".
- `gloss.origin` is `source` for `gloss: "it"` (the Italian definition, as the source wrote it). For `gloss: "en"` it is `placed` (a source translation placed on the sense, #928), `picked` or `written` (ADR 0035/0037, no label shown), or `none`. With `none`, lisvo shows only the Italian definition, marked as Italian. No English is ever written at request time.
- A word Lexema does not have answers 404 with no `pick`, like `lookup`.

## Deterministic, and how to cache it

No model runs in a request. For one `release_id` and one `ranker` version, the same request always gets the same answer.

- **lisvo's key** (D1 `WORD_CACHE`): `(release_id, ranker, sha256(NFC sentence), UTF-16 offset, source, gloss)`. lisvo either keeps `ranker` in the key, or drops its tap entries when a response names a new `ranker`. Releases change at most monthly ([UPDATES.md](UPDATES.md)). A ranker change is announced in the release notes of the PR that makes it.
- **Lexema** answers `cache-control: no-store`, like every API answer (`web/worker/api/handler.ts`). Caching span-plus-candidates inside the Worker by `(release_id, span text)` is a later option (#923), not phase 1.

## Span resolution on the server

The tap builds the candidate spans around `offset` from `sentence` (up to `MAX_PHRASE_WORDS`). It reads them in one batched pass through the rules `lookupBatch` already runs (`src/lookup/batch.ts`): `it-phrase/v1` multi-word headwords, essere agreement, pronominal pairs, word shape, accentless spellings and declared lemmas. It takes the longest span that is a headword, else the word itself. This replaces lisvo's `lookup` + `lookup/batch` + sequential span `lookup`, and its tagger's lookups across the sentence (lisvo `app/lib/tap.ts`).

## The ranker (no paid or metered API)

Each step replaces the one before it only when it beats it on the test set.

- **R0, `r0-1` (phase 1).** Tag the sentence with the bakkal model ([povlabs/bakkal](https://github.com/povlabs/bakkal) `models/it.json`, `lisvo-tagger/2`, averaged perceptron, 17 UD UPOS tags, CC BY-SA 4.0, 3.3 MB; byte-identical to lisvo's `app/lib/tagger/models/it.json`). Lexema ports lisvo's `app/lib/tagger` code and loads the model file; it does not train. Keep the candidates whose part of speech fits the word's tag and the form-of grammar. This sorts homographs (`sale` noun vs `salire` verb), but **never picks between one lemma's senses**. Among what is left, order by source order and sense labels (archaic, regional and figurative go lower). *(Guess, to be checked on the test set: Wiktionary lists the common sense first.)*
- **R1 (phase 2).** A word-overlap score between the sentence and per-sense context prepared offline per release (definition, examples, synonyms, and a context line GLM 5.3 writes offline). This is what picks among one lemma's senses.
- **Excluded at request time:** Workers AI and Vectorize (metered), any model API, any in-Worker model beyond the tagger. Local sentence embeddings stay out unless a free path is found.
- **Under test, not adopted:** Workers AI embeddings (`@cf/baai/bge-m3`, `@cf/google/embeddinggemma-2`) against R1, in spike `lexema-tap-embed-spike`. It runs only on a Preview or as a dev script, with a hard daily cap, and needs Huey's yes before any call. It is never in production. The exclusion above stands unless Huey rules otherwise via Chief.
- **GLM 5.3 (OpenCode `glm-5.3` lane) or a local model, offline only:** labels the test set, writes R1's per-sense context, and writes English meanings (ADR 0037).

**Test set.** About 200 sentences from lisvo's 18 Library stories and its course pieces (lisvo logs no tapped sentences). Each has a tapped word labelled with its sense, by GLM 5.3 offline with the bakkal tags in the prompt, then spot-checked. It is stored with the bench so every ranker version is scored on the same set.

**Measured in phase 1** (`reports/2026-12-13-tap-latency.md`): bakkal's tagging time, cold start (loading and parsing 3.3 MB) and memory, and the end-to-end time on a Branch Preview against the budget.

## Latency

- **Target:** p50 < 150 ms and p95 < 400 ms for the Lexema call, measured from the lisvo Worker, network and cache misses included. lisvo owns its own overhead.
- **Measured by:** a `server-timing` header on every tap answer (span, candidates, tagger and rank in ms), plus a log line per request in Workers Logs (no sentence text logged). The phase-1 bench runs the test set's sentences against a Preview from a Worker, and writes a dated `reports/` file with p50/p95, cold and warm.
- **Switch gate:** lisvo moves live taps to `/v1/tap` once that Preview bench meets p95 < 400 ms. lisvo then drops its span batch, sequential lookup and tagger lookups, and deletes `app/lib/tagger` once Lexema's port has shipped.

## Phases

1. **Phase 1, it→it.** `POST /v1/tap`, spans resolved on the server, R0 `r0-1`, bands and alternates, timing, the test set and the Preview bench. Today every lisvo Library story, course and quiz tap is live (lisvo ADR 0013's prepared taps are not live yet: the only prepared file has `reviewed: false`), so phase 1 is tuned on those texts.
2. **Phase 2, it→en.** Once #933's meanings exist (made by pipeline agents, ADR 0037) and the API serves them. R1 ships here.
3. **Phase 3, English source (en→en).** In scope under ADR-001 and #394. The extension uses the same call. It needs an English dictionary from a free download (Wiktionary/Kaikki or WordNet), its licence, a release line beside `it-*`, and an English bakkal model trained the same way. Each of these gets its own record before this phase ships.

## As built (phase 1)

What `r0-1` answers differs from the shape above in these details:

- `pick.form_of.grammar` is an array of grammar places, as `/v1/lookup`'s `match.grammar`, not one object.
- `alternates` carry no `confidence` or `band`; only the pick does.
- A word the dictionary does not hold answers 404 with `pick: null` and the span it read.
- A candidate with no definition gives `sense_id` `<entry_id>#none` and `definition_sha256: null`.
- `definition_sha256` hashes the served definition text; ADR 0035's meanings hash the glosses joined with `; `, which phase 2 reconciles.
- `unsupported_mode` (400) answers every mode but it→it.
- Bands (speed-fix round, 2026-12-17; the ranker stays `r0-1`): `single` when one sense is left to choose from; `high` when the pick's confidence is at least 0.5; `mid` when two senses are left after the part-of-speech and grammar filter (`MID_MAX_SENSES` in `src/tap/r0.ts`); `low` otherwise, and always `low` when no candidate fits the tag. `r0-1`'s confidence is only 1, 0.55 or 0.1, so the earlier margin threshold (0.2) could never give `mid`; the sense count does. On the test set (196 scored rows): single 28 at 89% top-1, high 7 at 100%, mid 34 at 88%, low 127 at 50%. The thresholds and the downweighted labels stay provisional.
- Reads: without `all`, the tap reads the dictionary through the 1–2 round wave reader (`src/tap/read.ts`), which batches the span, word, word-shape, and lemma reads ahead in the first D1 round trip and falls back to direct `db` if any pre-read fails or changes. With `all: true`, it calls `lookup()` directly. Every answer is byte-identical to reading `lookup`/`lookupBatch` in sequence (`web/test/tapEquivalence.test.ts`, `web/test/tapRounds.test.ts`; `pnpm run bench:tap local` compares 400/400 answers across all 200 test-set rows). Each read-ahead statement uses materialized shared CTEs (Option P) with 1-character SQL column aliases (`AS a, AS b, ...`, remapped in TypeScript) to cut response JSON wire bytes by 23.4% while keeping every statement at ≤ 36 `SELECT`s / ≤ 6 `UNION`s / ≤ 30 KB (proven 800/800 on live Cloudflare D1 with zero fallbacks), splitting headword arms onto the partial index `lookup_form_headword_by_key`, skipping `avere`/`essere` keys on embedded-form arms, and gating read-ahead `PAST_PARTICIPLES_SQL` on auxiliary-preceded participle candidates (`web/test/tapRowScans.test.ts`). Through `fromD1` that is a median of 1 D1 round trip per tap (p95 3, max 7; statements p50 33, p95 37, max 50), down from 10 (p95 15, max 20), cutting local SQLite rows read per tap from median 18,017 / mean 42,533 / max 2,343,347 to median 16,070 / mean 19,403 / max 70,779.
