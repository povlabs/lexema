---
id: 0036
title: The opt-in tap endpoint ranks one sentence's senses, as a ruled exception, while lookup keeps every candidate unranked
status: accepted
date: 2026-11-29
tags: [product, api]
---

# 0036 — The opt-in tap endpoint ranks one sentence's senses, as a ruled exception, while lookup keeps every candidate unranked

**What this decides:** Lexema adds `POST /v1/tap`. It takes a sentence, the place of a word in it, a source language and a gloss language. It answers with the one sense it judges the word has in that sentence, a confidence, and, when the pick is unclear, up to three ranked alternates. This is the first place Lexema ranks anything. It is a ruled exception that holds for this endpoint only. `/v1/lookup`, `/v1/lookup/batch` and every other endpoint stay as they are, with every valid candidate in source order and nothing ranked.

## Context

lisvo, the main API consumer, shows a reader every definition of a tapped word, and Huey wants only the sense the word has in its sentence. Today a lisvo tap costs three or more calls: a `lookup`, a `lookup/batch` of the spans around the word, a sequential `lookup` of the span, and a lookup of every other word in the sentence for lisvo's own tagger (lisvo `app/lib/tap.ts`). The API takes no sentence and makes no sense choice (`web/worker/api/lookupAnswer.ts`).

Three records forbid this. The README ethos says "A search returns every valid candidate and lets the reader choose". AGENTS.md says "return every valid candidate". The `endpoints.ts` header says "None of them ranks or places anew". The glossary leaves the door open: a candidate is "not the chosen answer — ranking is a later, advisory step" ([.glossary/TERMS.md](../.glossary/TERMS.md)).

Huey approved the tap plan in Chief's chat on 2026-11-29 at 15:53 (Europe/Rome): "Yes, record the tap plan and let the PMs agree the details." The cross-project record is ADR-001, *lisvo ↔ Lexema tap interface*, in the shared decisions folder (`/workspace/shared/decisions/ADR-001-tap-sense-interface.md`). This record is Lexema's side of it.

## Decision

**`POST /v1/tap` may pick and rank one word's senses for one sentence. No other endpoint ranks.**

1. **Opt-in, one endpoint.** Ranking happens only when a caller asks `/v1/tap`. `lookup`, `lookup/batch`, `lemmatize`, `exists`, `inflect`, `suggest`, `nearby` and `random` answer as before.
2. **The same candidates, ordered.** The tap reads the candidates `lookup` would give for the span it resolves. It drops none of them from the data and edits none. It orders their senses and returns the top one, plus up to three alternates when confidence is not high. With `all=1` it returns every candidate, the same as `lookup`.
3. **Advisory and labelled.** Every answer names its `ranker` version and a confidence band. A pick is Lexema's judgement, not a source fact. It is never written back into the data, and no source value changes.
4. **Deterministic, no model in a request.** The ranker is rules plus data prepared offline. It uses the bakkal part-of-speech tagger (`povlabs/bakkal`, CC BY-SA 4.0) to filter by part of speech, source order, sense labels, and later a word-overlap score over per-sense context prepared offline. Within one release and one ranker version, the same request always gives the same answer.
5. **No paid or metered API.** No Workers AI, Vectorize or model API runs at request time. GLM 5.3, or a local model, runs offline only: it labels the test set and writes the per-sense context.
6. **Spans resolved on the server.** The tap resolves the multi-word headword the word sits in with the rules `lookupBatch` already uses (`src/lookup/batch.ts`), so a tap is one call.
7. **Languages.** Source `it` with gloss `it` or `en`, and source `en` with gloss `en`. English as a source language is in scope under ADR-001 (#394). Its data source, licence and release line are decided in their own record before that phase ships.

The exact shape, the cache key and the phasing are in [docs/TAP.md](../docs/TAP.md), agreed with lisvo under ADR-001.

**Binding constraints.**

- Only `/v1/tap` ranks. Any other endpoint that ranks or drops a valid candidate needs its own ruling.
- `/v1/tap` never removes a candidate from reach. `alternates` and `all=1` expose them, and `lookup` still answers them all.
- No model, paid API or metered AI service runs inside a request.
- The answer is deterministic for (release, ranker version, request), and it names both.
- Source data stays read-only. A pick is never stored as a fact of a record.

## Consequences

A reader of lisvo, or of the planned browser extension, sees one sense per tap at the cost of one call. The ranker will be wrong at some rate. The confidence band and the alternates are the reader's way past a wrong pick. A raw confidence number is never shown to readers (lisvo's side). Lexema now owns a ranker: its versions, a test set, and a latency budget (p50 < 150 ms, p95 < 400 ms, measured from the lisvo Worker). The README and AGENTS.md statements on candidates hold for every endpoint except this one. Pointing them at this record is a governed-root edit, left to its own change.

## Records

ADR-001 (shared, cross-project). Interface spec: [docs/TAP.md](../docs/TAP.md).
