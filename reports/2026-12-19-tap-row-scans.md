# Tap row-scan elimination: 2026-12-19

Ticket `lexema-tap-row-scans`, PR #945, phase 1 (it→it), ranker `r0-1`. Follow-up to PR #944 ([2026-12-18-tap-perf-reliability.md](2026-12-18-tap-perf-reliability.md)). Eliminates the `avere`/`essere` auxiliary `embedded-form` row-scan explosion and trims D1 response JSON wire bytes by 23.4% via 1-character SQL column aliases on Option P's proven ungrouped `db.batch(...)` statements, leaving `src/lookup/**`, `src/db/schema.sql`, and all governed roots untouched.

## What changed

1. **Auxiliary fixes (A–F) + participle-candidate gate + index-safe joins (Option P):**
   - Split `__words`, `__ids`, `__keyIds`, and phrase `edge` CTEs into a headword arm (planning on existing partial index `lookup_form_headword_by_key`) and an embedded-form arm that skips `avere`/`essere` keys (`NOT IN ('essere', 'avere')`) while keeping the auxiliary `NOT EXISTS` guard.
   - Gated read-ahead `PAST_PARTICIPLES_SQL` on auxiliary-preceded participle candidates (`adj`/`pc`/`pcl`, driven from `edge`), so taps without a word following an auxiliary (e.g. `t095` *"Completa con il verbo avere."*) scan 0 participle rows.
   - Rewrote `cand` and `HEADWORD_KEY_SQL` joins to `FROM (<served>) sr CROSS JOIN ... CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id ...` so SQLite plans on `lookup_form_headword_by_key` with zero automatic indexes.
   - Kept each read-ahead query in its own simple materialized-CTE statement (`<= 36 SELECTs / <= 6 UNIONs / <= 30.0 KB`, pinned at `<= 40 SELECTs / <= 35 KB` in `web/test/tapRowScans.test.ts`).
2. **1-character SQL column aliases on Option P (shipped):**
   - EU attempts 1 (`cc25975`, G2 cap 80) and 3 (`9a77779`, G2-Safe cap 45) both tripped live Cloudflare D1's read-ahead fallback (`candidates > 10 ms` 42.8% / 42.9%), proving live D1 rejects G2's nested `json_group_array(json_array(...))` multi-subquery CTE packing even at 44 `SELECT`s.
   - EU attempt 2 (`c3f132f`, Option P) ran **800/800 cleanly on live D1** with **0 fallbacks** (`candidates > 10 ms` 7.5%), **0/800 `503`s**, **311 ms p95**, **−38% D1 `rowsRead`**, and D1 `avg batch` down **28.9 → 18.8 ms** — missing ADR-001's `< 150 ms` combined p50 by only **1 ms** (150 ms combined / 149 ms warm) while returning **235.7 KB/tap** of verbose named-key JSON (**68.8 KB** D1 avg batch response).
   - Projecting read-ahead keyed and list statements through 1-character SQL column aliases (`SELECT "col0" AS a, "col1" AS b, ... FROM (WITH ...)`, remapped to typed objects in TypeScript via `expandAliasedRow`) uses 100% standard SQLite/D1 syntax with zero CTE changes, cutting response JSON bytes/tap from **235.7 KB → 180.6 KB mean (−23.4%, −55.0 KB/tap)** and **199.6 KB → 148.6 KB p50 (−25.5%, −51.0 KB/tap)**.

## Local verification (200 test-set rows, full dictionary `it-0c432803`)

*Note: rows-read numbers are from local SQLite `LIBSQL_STMTSTATUS_ROWS_READ` (`/tmp/chi9/prof.py`, `all=false`); response JSON bytes are measured over the first 50 benchmark taps.*

| Variant | median rows/tap | mean rows/tap | max rows/tap | `t095` (*avere*) | stmts p50 (mean) | resp JSON B/tap (mean / p50) | max SELECTs / bytes | local `answerTapMs` p50 / p95 | D1 rounds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Baseline (`5853a44`, PR #944) | 18,017 | 42,533 | 2,343,347 | 2,343,347 | 32 (32.7) | 236,435 / 199,524 | 63 / 60,075 B | — | 1 / 3 / 7 |
| Option P (`c3f132f`) | 16,070 | 19,403 | 70,779 | 45,759 | 33 (33.7) | 235,656 / 199,570 | 36 / 30,037 B | 17.2 / 45.3 ms | 1 / 3 / 7 |
| **Option P + 1-char aliases (shipped)** | **16,070** | **19,403** | **70,779** | **45,759** | **33 (33.7)** | **180,620 / 148,584** | **36 / 30,037 B** | **15.5 / 44.9 ms** | **1 / 3 / 7** |

- **Equivalence (`pnpm run bench:tap local`):** **400 of 400 answers** are **byte-identical** to sequential (`sameBytesAsSequential: { compared: 400, differing: [] }`).
- **R0 accuracy:** unchanged (196 scored rows: top-1 **64.3%**, in pick or alternates **88.8%**, tag fits labelled POS **87.8%**).
- **Tests:** `pnpm run typecheck`, `pnpm --filter @lexema/web typecheck`, and `pnpm run test:web` (**836/836**, including new short-alias remapping & payload-reduction test) all pass with 0 tests removed, skipped, or loosened.

## EU throwaway-Worker re-bench (FRA → FRA)

- **Attempt 1 (`cc25975`, G2 cap 80):** **FAIL** — 198 / 430 / 2,308 ms, 0/800 `503`s; live D1 tripped `aheadBroken` (42.8% `candidates > 10 ms`).
- **Attempt 2 (`c3f132f`, Option P):** **FAIL (by 1 ms p50)** — combined 150 / 311 / 1,338 ms, warm 149 / 307 / 1,338 ms, cold 152 / 316 / 956 ms, 0/800 `503`s, **0 `aheadBroken`** (7.5% `candidates > 10 ms`), D1 `rowsRead` −38% (~12.5k/tap), avg batch 18.8 ms, avg batch response 68.8 KB.
- **Attempt 3 (`9a77779`, G2-Safe cap 45):** **FAIL** — 170 / 391 / 1,728 ms; live D1 tripped `aheadBroken` (42.9% `candidates > 10 ms`), proving G2's packed `json_group_array` multi-subquery CTEs are incompatible with live D1.
- **Attempt 4 (`8029506`, Option P + 1-char aliases): PASS** (2026-12-20 04:19–04:22 CET, FRA→FRA, gate `< 150 / < 400 ms`):
  - Combined (800 calls): **144 ms p50 / 290 ms p95 / 1,605 ms max** (PR #944: 138 / 339 / 2,087 ms; `c3f132f`: 150 / 311 / 1,338 ms).
  - Warm (600): **141 / 292 / 775 ms**. Cold (200): **155 / 270 / 1,605 ms**.
  - HTTP: **800/800 `200`, 0 `503`s** (PR #944 had 34 cold `503`s).
  - `server-timing` combined p50 / p95 / max: `span` 87 / 185 / 1,535 ms (PR #944: 83 / 241 / 2,032 ms), `candidates` 0 / 18 / 189 ms, `tagger` and `rank` 0 / 0 / 0.
  - `candidates > 10 ms`: **7.5% (60/800)**, steady at 16 / 14 / 17 / 13 across passes 0–3, so read-ahead never fell back (`aheadBroken` did not trip).
  - D1 GraphQL Analytics (`lexema-dictionary`, 03:19–03:22 UTC, as read by Chief): avg batch **21.6 ms / 62.3 KB** (down from 68.8 KB on `c3f132f`). **Sampling caveat:** Analytics recorded only 555 batches for the 800-tap window (7,956 `readQueries`, 5.66M `rowsRead`), so those totals are sampled/approximate. The exact row reduction comes from `c3f132f`'s full-window D1 reading (~12.5k rows/tap, −38% vs PR #944) and the local exact SQLite counts (−54.4% mean / −97.0% max); 1-char aliases do not change rows read.
  - Cleanup (confirmed by Chief): `lexema-tap-p1-throwaway` deleted (404), temporary preview key revoked, production `lexema-web` and D1 `read_replication` untouched.
