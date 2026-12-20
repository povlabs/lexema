# Tap row-scan elimination: 2026-12-19

Ticket `lexema-tap-row-scans`, PR #945, phase 1 (it→it), ranker `r0-1`. Follow-up to PR #944 ([2026-12-18-tap-perf-reliability.md](2026-12-18-tap-perf-reliability.md)). Eliminates the `avere`/`essere` auxiliary `embedded-form` row-scan explosion and repeated subquery evaluation in `waveReader` (`src/tap/read.ts`), leaving `src/lookup/**`, `src/db/schema.sql`, and all governed roots untouched.

## What changed

1. **Auxiliary fixes (A–F) + Option P (shared per-statement materialized CTEs, shipped):**
   - Split `__words`, `__ids`, `__keyIds`, and phrase `edge` CTEs into a headword arm (planning on existing partial index `lookup_form_headword_by_key`) and an embedded-form arm that skips `avere`/`essere` keys (`NOT IN ('essere', 'avere')`) while keeping the auxiliary `NOT EXISTS` guard.
   - Gated read-ahead `PAST_PARTICIPLES_SQL` on auxiliary-preceded participle candidates (`adj`/`pc`/`pcl`, driven from `edge`), so taps without a word following an auxiliary (e.g. `t095` *"Completa con il verbo avere."*) scan 0 participle rows.
   - Rewrote `cand` and `HEADWORD_KEY_SQL` joins to `FROM (<served>) sr CROSS JOIN ... CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id ...` so SQLite plans on `lookup_form_headword_by_key` with zero automatic indexes.
   - Materialized shared CTEs per statement via `SELECT * FROM (WITH ...)`, keeping each read in its own simple statement and splitting `listsOf` into id/word lists + phrase lists. Across all 200 test-set rows, no statement exceeds **36 `SELECT`s**, **6 `UNION`s**, **4 terms per compound**, or **30.0 KB** — ~45–50% below PR #944's proven live-D1 ceiling (63 `SELECT`s / 11 `UNION`s / 60.1 KB).
2. **Why Option G2 (`cc25975`) was reverted to Option P after the EU re-bench:**
   - Option G2 packed 10–15 read-ahead queries as JSON columns into dependency-grouped CTE statements (`G-ids`, `G-words`, `G-phrase`) capped at `MAX_GROUP_SELECTS = 80`. That passed local SQLite 3.50.4 (11,714 median / 14,017 mean rows/tap).
   - On the 800-call EU FRA→FRA re-bench of `cc25975` (2026-12-20 03:20 CET), live Cloudflare D1 rejected `G-ids` on tap 2 (`t002`, 80 `SELECT`s in one packed statement, vs PR #944's max 63) with a permanent SQLite compile error, permanently latching `aheadBroken = true` for the remaining 798 calls:
     - Combined: **198 ms p50 / 430 ms p95 / 2,308 ms max** (failed ADR-001 150/400 ms gate); warm: **196 / 429 / 951 ms**; cold: **209 / 476 / 2,308 ms**; **0/800 `503`s**.
     - Diagnostic signature: `candidates > 10 ms` hit the exact same 85–86 tap IDs on passes 1, 2, and 3 (**42.8%**, vs **8.1%** on PR #944), and D1 GraphQL Analytics recorded **20,648 `readQueries` (~25.8/tap)** and **2,624,786 `rowsRead` (~3,281/tap)** — matching pure sequential `db` fallback (~5 D1 rounds × ~35 ms FRA→EEUR RTT; local sequential mean 3,463 rows/tap).
   - Reverting cleanly to Option P keeps every auxiliary fix (A–F), the `edge`-driven participle-candidate gate, and the `sr CROSS JOIN` index-safe joins, while eliminating all multi-query JSON-column packing and cutting max per-statement `SELECT`s from 80 (G2) / 63 (PR #944) down to **36**.
3. **Tests & docs:**
   - `web/test/tapRowScans.test.ts` pins `EXPLAIN QUERY PLAN` (zero scans/automatic indexes, `lookup_form_headword_by_key` used), embedded-form auxiliary exclusion, bounded `avere`/`essere` expansion + `pcl` gating (`"Completa con il verbo avere."` and `"Che cosa ha fatto?"`), D1 limits (`<= 90 KB`, `<= 50 SELECTs`, `<= 5` compound terms), and warm round counts (`<= 2`).
   - `web/test/tapEquivalence.test.ts` includes `"Completa con il verbo avere."`, `"Che cosa ha fatto?"`, and `"Ho avuto paura di essere in ritardo."`.
   - `docs/TAP.md` updated to match Option P.

## Local verification (200 test-set rows, full dictionary `it-0c432803`)

*Note: the rows-read numbers below are from local SQLite `LIBSQL_STMTSTATUS_ROWS_READ` (`/tmp/chi9/prof.py` / `libsqlite3_rows.so`, `all=false`), not Cloudflare D1 GraphQL Analytics.*

| Variant | median rows/tap | mean rows/tap | p90 rows/tap | max rows/tap | `t095` (*avere*) | `t171` (*hai fatto*) | max SELECTs / stmt | max bytes / stmt | D1 rounds p50 / p95 / max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Baseline (`origin/main` `5853a44`) | 18,017 | 42,533 | 54,368 | 2,343,347 | 2,343,347 | 314,542 | 63 | 60,075 B | 1 / 3 / 7 |
| Option G2 (`cc25975`, tripped live D1) | 11,714 | 14,017 | 25,511 | 63,980 | 41,490 | 63,980 | 80 | 40,378 B | 1 / 3 / 7 |
| **Option P (shipped)** | **16,070** | **19,403** | **36,647** | **70,779** | **45,759** | **70,779** | **36** | **30,037 B** | **1 / 3 / 7** |

- **Option P vs Baseline:** **-54.4%** mean rows/tap, **-10.8%** median, **-32.6%** p90, **-97.0%** max, **-98.0%** on `t095`, **-77.5%** on `t171`; max single-statement SQL drops from **60.1 KB / 63 SELECTs / 11 UNIONs** to **30.0 KB / 36 SELECTs / 6 UNIONs**; D1 round trips unchanged (**p50 1 / p95 3 / max 7**).
- **Equivalence (`pnpm run bench:tap local`):** **400 of 400 answers** (200 rows, without and with `all`) are **byte-identical** to the sequential order (`sameBytesAsSequential: { compared: 400, differing: [] }`).
- **Local `answerTapMs`:** p50 **17.2 ms** / p95 **45.3 ms** / max **77.2 ms**.
- **R0 accuracy:** unchanged (196 scored rows: top-1 **64.3%**, in pick or alternates **88.8%**, tag fits labelled POS **87.8%**).
- **Tests:** `pnpm run typecheck`, `pnpm --filter @lexema/web typecheck`, and `pnpm run test:web` (835/835) all pass with 0 tests removed, skipped, or loosened.

## EU throwaway-Worker re-bench (FRA → FRA)

- **Attempt 1 (`cc25975`, Option G2):** **FAIL** — combined 198 / 430 / 2,308 ms, 0/800 `503`s, D1 `rowsRead` 2,624,786 (~3,281/tap), `readQueries` 20,648 (~25.8/tap) due to live D1 tripping `aheadBroken` on `t002`'s 80-SELECT packed CTE statement.
- **Attempt 2 (Option P, current HEAD):** **ready for Chief's EU throwaway-Worker re-bench** once CI is green.
