# Tap latency, speed-fix round: 2026-12-17

Ticket `lexema-tap-p1`, PR #943, phase 1 (it→it), ranker `r0-1`. Follows [2026-12-13-tap-latency.md](2026-12-13-tap-latency.md). Plan: the ticket's PLAN-PERF. Target unchanged: p50 < 150 ms and p95 < 400 ms for the Lexema call, cold included.

## Verdict

**The gate was not measured.** Lexema PM ruled that it is judged only end to end from the bench Worker `lexema-tap-bench` against the Preview, through the Preview's `workers.dev` URL or through a Service Binding. Neither route is available:

- **`workers.dev` URL:** `lexema-web` has `workers_dev` and `preview_urls` off (`GET …/workers/scripts/lexema-web/subdomain` → `enabled: false, previews_enabled: false`; [docs/DEPLOY.md](../docs/DEPLOY.md)). The branch's `…workers.dev` names answer 404. Turning it on changes production's Worker settings, so it was not done.
- **Service Binding:** Cloudflare's Previews docs say that service bindings always resolve to the bound Worker's production deployment, never to a Preview ([Previews, limitations](https://developers.cloudflare.com/workers/previews/resources/#limitations)). A binding from `lexema-tap-bench` would measure production, which has no `/v1/tap`.
- The bench Worker's subrequest to the Preview's custom domain still gets Cloudflare error 1053 (probe at 20:14 CET, colo IAD), as on 2026-12-13.

The box-direct run below is **diagnostic only**, not the gate.

## What changed

1. **Reads overlapped, answers unchanged.** `answerTap` (`web/worker/api/tapAnswer.ts`) starts the tapped word's own `lookup` beside the span's `lookupBatch`. It reads every lemma that `candidatesOf` will ask for as soon as a lookup answers, memoised per lemma. These are the same `lookup`/`lookupBatch` calls as before, so the answers are the same; `fromD1` folds the reads that are in flight together into one D1 batch. `sequential: true`, a test-only option, keeps the old order as the reference. Nothing under `src/lookup` changed: `git diff --stat 4c8e720 -- src/lookup web/test/api.test.ts* web/test/lookupBatch.test.ts test/lookup*.ts` is empty.
2. **Bands:** `single` when one sense is left; `high` when confidence ≥ 0.5; `mid` when two senses are left after the part-of-speech and grammar filter (`MID_MAX_SENSES = 2`); `low` otherwise, and always `low` when no candidate fits the tag. The ranker stays `r0-1`. Also recorded in [docs/TAP.md](../docs/TAP.md), *As built*.
3. **t196** was relabelled to *pasta* #0 (the dough), per the reviewer's spot-check. `tap:test-set:check` kept 200 and refused 0; only that row changed.

**Deviation from PLAN-PERF.** The dedicated wave reader (`src/tap/read.ts`, `candidates.ts`; 1–2 D1 rounds) is **not built**. This round keeps the existing lookup calls and overlaps them, which makes equivalence hold by construction but leaves about 6 rounds instead of 1–2. A reader that reaches 1–2 rounds means reading what `lookup` reads without calling it, and that needs PM's go.

## D1 round trips (local, through `fromD1`, 200 test-set rows, full dictionary `it-0c432803`)

| | rounds p50 / p95 / max | statements p50 / p95 / max |
| --- | --- | --- |
| before (sequential) | 10 / 15 / 20 | 33 / 71 / 105 |
| after (overlapped) | **6 / 9 / 17** | 39 / 67 / 90 |

PLAN-PERF's target (rounds 1 / ≤2 / ≤3, statements ≤15 / ≤25 / ≤40) is **not met**; see the deviation above.

Equivalence: 400 of 400 answers (200 rows, without and with `all`) are byte-identical to the sequential order (`pnpm run bench:tap local`, `d1.sameBytesAsSequential`). The CI test `web/test/tapEquivalence.test.ts` checks every word of 9 fixture sentences (sale noun/verb, vado via, albero a camme, sono andata, me ne sono andata, a form of a lemma, an unknown word, `Le`), without and with `all`, and also checks that the overlapped path never takes more rounds and saves at least 3 on *sale*. Fail proofs are in the ticket's `logs/fail-proofs.log`.

## R0 on the test set (local)

196 scored rows (4 labelled none): top-1 **64.3%**, in pick or alternates 88.8%, tag fits the labelled part of speech 87.8%.

| band | n | top-1 |
| --- | --- | --- |
| single | 28 | 89.3% |
| high | 7 | 100% |
| mid | 34 | 88.2% |
| low | 127 | 50.4% |

answerTap locally (node:sqlite, no network): p50 16.4 ms, p95 49.2 ms.

## Diagnostic: box → Preview, direct (not the gate)

Head `ae32cab`, `https://build-tap-p1-2d5b827e.api-preview.lexema.fyi`, Preview colo IAD, sequential calls, all 200 rows. This includes the box's own network.

| | calls | end to end p50 / p95 / max (ms) | server-timing span p50 / p95 | candidates p50 / p95 |
| --- | --- | --- | --- | --- |
| cold (1 pass) | 200 × 200 OK | 1004 / 1690 / 2880 | 642 / 899 | 0 / 385 |
| warm (3 passes) | 600 × 200 OK | 1007 / 1546 / 4153 | 627 / 887 | 0 / 365 |
| all | 800 | 1007 / 1603 / 4153 | 631 / 887 | 0 / 375 |
| 2026-12-13, before | 800 | 1490 / 2193 / 3351 | 553 / 851 | 452 / 1121 |

The word's and lemmas' reads now land inside `span`, so `candidates` is mostly 0.

## Why every round is slow: where D1 lives

Checked with the Cloudflare API: `lexema-dictionary` and `lexema-app` are in **EEUR**, and the Preview's app database (`lexema-preview-app-build-tap-p1-2d5b827e`) is in **WEUR**. Read replication is off on all three, and `lexema-web` uses the default placement. The Worker runs in IAD next to the caller, so **each D1 round crosses the Atlantic (~95–115 ms)**. Even one dictionary round plus the API key and metering rounds on `APP_DB` would be near or over 150 ms from IAD. Fewer rounds alone cannot meet p50 < 150 ms from a US caller. Options for PM (none done): D1 read replication on `lexema-dictionary`, Smart Placement or a placement hint for `lexema-web`, or a dedicated 1–2 round reader. Each is a new decision.
