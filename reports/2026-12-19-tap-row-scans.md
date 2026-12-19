# Tap row-scan elimination: 2026-12-19

Ticket `lexema-tap-row-scans`, PR #945, phase 1 (it→it), ranker `r0-1`. Follow-up to PR #944 ([2026-12-18-tap-perf-reliability.md](2026-12-18-tap-perf-reliability.md)). Eliminates the `avere`/`essere` auxiliary `embedded-form` row-scan explosion and repeated subquery evaluation in `waveReader` (`src/tap/read.ts`), leaving `src/lookup/**`, `src/db/schema.sql`, and all governed roots untouched.

## What changed

1. **Commit 1 (`532624d`) — Auxiliary fixes (A–F) + Option P (shared per-statement CTEs):**
   - Split `__words`, `__ids`, `__keyIds`, and phrase `edge` CTEs into a headword arm (planning on existing partial index `lookup_form_headword_by_key`) and an embedded-form arm that skips `avere`/`essere` keys (`NOT IN ('essere', 'avere')`) while keeping the auxiliary `NOT EXISTS` guard.
   - Gated read-ahead `PAST_PARTICIPLES_SQL` on auxiliary-preceded participle candidates (`adj`/`pc`/`pcl`), so taps without a word following an auxiliary (e.g. `t095` *"Completa con il verbo avere."*) scan 0 participle rows.
   - Materialized shared CTEs per statement via `SELECT * FROM (WITH ...)`, removing intra-statement repeated evaluation (e.g. `wordShape`'s 4 `UNION ALL` arms).
2. **Commit 2 (`25aff68`) + Commit 4 (`76da461`) — Option G2 (dependency-grouped CTE statements):**
   - Packed read-ahead statements as JSON columns into dependency-grouped CTE statements in the same single D1 batch:
     - **G-ids:** `__words`, `__ids`, `__keyIds`, `__proverbs`; id-keyed reads, `LINK_READS`, `HEADWORD_KEY_SQL`, and id/expression lists.
     - **G-words:** `__words`, `__keys`; word-keyed reads, word list reads, one-word fan-out reads, and the word list.
     - **G-phrase** (when multi-word windows exist): `l0`, `edge`, `adj`, `pc`, `pcl`, `l2`, `p0`, `p2` (plus `cand`/`split`/`h` with `WITH RECURSIVE` when `HEADWORD_SPELLING_SQL` is packed); `PAST_PARTICIPLES_SQL`, `HEADWORD_SPELLING_SQL`, and phrase lists.
   - Bin-packed each group within `MAX_GROUP_SQL_BYTES` (90 KB, below D1's 100 KB limit) and `MAX_GROUP_SELECTS` (80, below SQLite's nested-subquery limit), keeping every compound query at ≤ 5 `UNION` terms.
   - Rewrote `cand` and `HEADWORD_KEY_SQL` joins to `FROM (<served>) sr CROSS JOIN ... CROSS JOIN lookup_form lf ON lf.release_id = sr.release_id ...` so SQLite plans on `lookup_form_headword_by_key` with zero automatic indexes.
3. **Commit 3 (`1ab2cd4`) + Commit 4 (`76da461`) — Tests & docs:**
   - Added `web/test/tapRowScans.test.ts` pinning `EXPLAIN QUERY PLAN`, embedded-form auxiliary exclusion, bounded `avere`/`essere` expansion + `pcl` gating (`"Completa con il verbo avere."` and `"Che cosa ha fatto?"`), D1 size/SELECT/compound bounds, and warm round counts.
   - Extended `web/test/tapEquivalence.test.ts` with `"Completa con il verbo avere."`, `"Che cosa ha fatto?"`, and `"Ho avuto paura di essere in ritardo."`.
   - Updated the read-path paragraph in `docs/TAP.md`.

## Local verification (200 test-set rows, full dictionary `it-0c432803`)

*Note: the rows-read numbers below are from Cloudflare's local SQLite `LIBSQL_STMTSTATUS_ROWS_READ` counter (`/tmp/chi9/prof.py` / `libsqlite3_rows.so`, `all=false`), not Cloudflare D1 GraphQL Analytics (which counts differently and is reported separately).*

| Variant | median rows/tap | mean rows/tap | p90 rows/tap | max rows/tap | `t095` (*avere*) | `t171` (*hai fatto*) | stmts p50 (mean) | D1 rounds p50 / p95 / max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Baseline (`origin/main` `5853a44`) | 18,017 | 42,533 | 54,368 | 2,343,347 | 2,343,347 | 314,542 | 32 (32.7) | 1 / 3 / 7 |
| Commit 1: Aux + Option P (`532624d`) | 15,791 | 19,050 | 36,038 | 70,436 | 45,541 | 70,436 | 32 (32.7) | 1 / 3 / 7 |
| **Option G2 (`76da461`, shipped)** | **11,714** | **14,017** | **25,511** | **63,980** | **41,490** | **63,980** | **8 (8.9)** | **1 / 3 / 7** |

- **Option G2 vs Option P:** G2 cuts mean rows/tap by **26.4%** (`14,017` vs `19,050`) and median by **25.8%** (`11,714` vs `15,791`), well above the 10% threshold, with unchanged D1 round trips (**p50 1 / p95 3 / max 7**).
- **Option G2 vs Baseline:** **-67.0%** mean rows/tap, **-35.0%** median, **-53.1%** p90, **-97.3%** max, **-98.2%** on `t095`, **-79.7%** on `t171`; statements per tap drop from **32** to **8** (p50); per-tap SQL payload drops from **117 KB p50 / 574 KB max** to **87.9 KB p50 / 182 KB max** (max single statement **40.4 KB**, well below D1's 100 KB limit).
- **Equivalence (`pnpm run bench:tap local`):** **400 of 400 answers** (200 rows, without and with `all`) are **byte-identical** to the sequential order (`sameBytesAsSequential: { compared: 400, differing: [] }`).
- **Local `answerTapMs`:** p50 **16.1 ms** / p95 **45.3 ms** / max **77.4 ms**.
- **R0 accuracy:** unchanged (196 scored rows: top-1 **64.3%**, in pick or alternates **88.8%**, tag fits labelled POS **87.8%**).
- **Tests:** `pnpm run typecheck`, `pnpm --filter @lexema/web typecheck`, `pnpm test`, and `pnpm run test:web` all pass with 0 tests removed, skipped, or loosened.

## EU throwaway-Worker re-bench (FRA → FRA) & D1 GraphQL Analytics

**Status: pending owner approval.** Deploying the temporary throwaway Preview Worker `lexema-tap-p1-throwaway` via the Cloudflare API requires interactive owner approval, and the approval card expired before it could be answered. No throwaway Worker was deployed; local throwaway bundle and key files were deleted; production `lexema-web` (`placement: {}`, `subdomain: { enabled: false, previews_enabled: false }`, `modified_on: 2026-12-18T17:17:34.128247Z`, `bindingsCount: 26`) and D1 `read_replication` settings (`mode: "disabled"` on `lexema-dictionary`, `lexema-app`, and `lexema-preview-app-build-tap-row-sca-b902a90c`) remain completely untouched. Once approved, re-run the 4-pass 800-call EU FRA→FRA bench + D1 Analytics check and update this section before production deploy.
