# Tap row-scan elimination: 2026-12-19

Ticket `lexema-tap-row-scans`, PR #945, phase 1 (it→it), ranker `r0-1`. Follow-up to PR #944 ([2026-12-18-tap-perf-reliability.md](2026-12-18-tap-perf-reliability.md)). Eliminates the `avere`/`essere` auxiliary `embedded-form` row-scan explosion, cuts per-batch statement count by 56% and response JSON bytes by 32.9% via D1-safe dependency-grouped CTE packing (G2-Safe), and leaves `src/lookup/**`, `src/db/schema.sql`, and all governed roots untouched.

## What changed

1. **Auxiliary fixes (A–F) + participle-candidate gate + index-safe joins:**
   - Split `__words`, `__ids`, `__keyIds`, and phrase `edge` CTEs into a headword arm (planning on existing partial index `lookup_form_headword_by_key`) and an embedded-form arm that skips `avere`/`essere` keys (`NOT IN ('essere', 'avere')`) while keeping the auxiliary `NOT EXISTS` guard.
   - Gated read-ahead `PAST_PARTICIPLES_SQL` on auxiliary-preceded participle candidates (`adj`/`pc`/`pcl`, driven from `edge`), so taps without a word following an auxiliary (e.g. `t095` *"Completa con il verbo avere."*) scan 0 participle rows.
   - Rewrote `cand` and `HEADWORD_KEY_SQL` joins to `FROM (<served>) sr CROSS JOIN ... CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id ...` so SQLite plans on `lookup_form_headword_by_key` with zero automatic indexes.
2. **D1-safe dependency-grouped CTE packing (G2-Safe, shipped):**
   - **EU Attempt 1 (`cc25975`, G2 with `MAX_GROUP_SELECTS = 80`):** Failed ADR-001 (combined **198 / 430 / 2,308 ms**, 0/800 `503`s; `readQueries` ~25.8/tap, `candidates > 10 ms` 42.8% on the same 85–86 tap IDs across passes 1–3). Live Cloudflare D1 rejected `G-ids` on `t002` (**80 `SELECT`s** in one statement, vs PR #944's proven max **63**), permanently latching `aheadBroken = true`.
   - **EU Attempt 2 (`c3f132f`, Option P, max 36 `SELECT`s):** Proved 0/800 `503`s, 0 `aheadBroken` latches (`candidates > 10 ms` 7.5%), D1 `rowsRead` −38% (~12.5k/tap), and D1 `avg batch` down **28.9 → 18.8 ms**, but missed the strict `< 150 ms` combined p50 gate by 1 ms (**150 ms p50 / 311 ms p95 / 1,338 ms max**; warm **149 / 307 ms**). Root cause: Option P still sent **33 statements/batch** returning **235.7 KB/tap** of named-key JSON objects (~169 KB/tap from `grammar_claim` alone), driving D1 `avg batch response` to **68.8 KB** (vs 55.3 KB on PR #944).
   - **G2-Safe (shipped):** Packs read-ahead queries as positional `json_array(...)` columns into dependency-grouped materialized CTE statements (`G-ids`, `G-words`, `G-phrase`) with strict D1-safe caps: **`MAX_GROUP_SELECTS = 45`** and **`MAX_GROUP_SQL_BYTES = 50_000`** (pinned in `web/test/tapRowScans.test.ts`). Across all 200 rows, max SQL complexity is **44 `SELECT`s / 7 `UNION`s / 58 FROM+JOINs / 4 packed columns / 30.6 KB** — strictly below PR #944's proven live-D1 ceiling (63 `SELECT`s / 11 `UNION`s / 60.1 KB) and using only SQL constructs proven 800/800 on live D1 in `c3f132f`, while cutting statements/tap from **33 → 14 (−56%)** and response JSON payload from **235.7 KB → 158.7 KB/tap (−32.9%, −77 KB/tap)**.

## Local verification (200 test-set rows, full dictionary `it-0c432803`)

*Note: the rows-read numbers below are from local SQLite `LIBSQL_STMTSTATUS_ROWS_READ` (`/tmp/chi9/prof.py` / `libsqlite3_rows.so`, `all=false`); response JSON bytes are measured over the first 50 benchmark taps.*

| Variant | median rows/tap | mean rows/tap | max rows/tap | `t095` (*avere*) | stmts p50 (mean) | resp JSON B/tap (mean / p50) | max SELECTs / bytes | D1 rounds p50 / p95 / max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Baseline (`5853a44`, PR #944) | 18,017 | 42,533 | 2,343,347 | 2,343,347 | 32 (32.7) | 236,435 / 199,524 | 63 / 60,075 B | 1 / 3 / 7 |
| Option P (`c3f132f`) | 16,070 | 19,403 | 70,779 | 45,759 | 33 (33.7) | 235,656 / 199,570 | 36 / 30,037 B | 1 / 3 / 7 |
| **G2-Safe (shipped)** | **12,833** | **15,293** | **65,994** | **42,559** | **14 (14.8)** | **158,681 / 123,810** | **44 / 30,619 B** | **1 / 3 / 7** |

- **G2-Safe vs Baseline:** **−64.0%** mean rows/tap, **−28.8%** median, **−48.4%** p90 (28,060 vs 54,368), **−97.2%** max, **−98.2%** on `t095`, **−56%** statements/tap (14 vs 32), **−32.9%** response JSON bytes/tap (158.7 KB vs 236.4 KB).
- **G2-Safe vs Option P (`c3f132f`):** **−21.2%** mean rows/tap, **−57.6%** statements/tap (14 vs 33), **−32.7%** response JSON bytes/tap (−77 KB/tap).
- **Equivalence (`pnpm run bench:tap local`):** **400 of 400 answers** are **byte-identical** to sequential (`sameBytesAsSequential: { compared: 400, differing: [] }`).
- **Local `answerTapMs`:** p50 **16.0 ms** / p95 **44.5 ms** / max **75.0 ms** (down from 17.2 / 45.3 / 77.2 ms on Option P).
- **R0 accuracy:** unchanged (196 scored rows: top-1 **64.3%**, in pick or alternates **88.8%**, tag fits labelled POS **87.8%**).
- **Tests:** `pnpm run typecheck`, `pnpm --filter @lexema/web typecheck`, and `pnpm run test:web` (835/835) all pass with 0 tests removed, skipped, or loosened.

## EU throwaway-Worker re-bench (FRA → FRA)

- **Attempt 1 (`cc25975`, G2 cap 80):** **FAIL** — 198 / 430 / 2,308 ms, 0/800 `503`s; `t002` 80-SELECT statement tripped live D1 `aheadBroken`.
- **Attempt 2 (`c3f132f`, Option P):** **FAIL (by 1 ms p50)** — combined 150 / 311 / 1,338 ms, warm 149 / 307 / 1,338 ms, cold 152 / 316 / 956 ms, 0/800 `503`s, 0 `aheadBroken`, D1 `rowsRead` −38% (~12.5k/tap), avg batch 18.8 ms, avg batch response 68.8 KB.
- **Attempt 3 (G2-Safe, current HEAD):** **ready for Chief's EU throwaway-Worker re-bench** once CI is green.
