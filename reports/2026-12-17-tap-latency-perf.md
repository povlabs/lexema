# Tap latency, speed-fix round: 2026-12-17

Ticket `lexema-tap-p1`, PR #943, phase 1 (it→it), ranker `r0-1`. Follows [2026-12-13-tap-latency.md](2026-12-13-tap-latency.md). Plan: the ticket's PLAN-PERF, plus Huey's 2026-12-17 Cloudflare rulings (EU measurement without changing Cloudflare settings; temporary throwaway `workers.dev` Preview Worker deleted after the run). Target unchanged: **p50 < 150 ms and p95 < 400 ms for the Lexema call, cold included**.

## Verdict

**MISS (FAIL) on the unchanged end-to-end gate (p50 < 150 ms, p95 < 400 ms, cold included), measured from EU (`FRA` → `FRA`).**

- **Combined (800 calls: 200 cold + 600 warm):** 739 × 200 OK, 61 × 503 (transient burst on calls 10–76 of the cold pass; 0 errors on calls 77–800). End-to-end **p50 217 ms / p95 639 ms / max 4560 ms**.
- **Warm only (600 calls, 3 passes):** 600/600 × 200 OK. End-to-end **p50 213 ms / p95 435 ms / max 2394 ms**.
- **Inside `answerTap` (`server-timing`):** the 1–2 round wave reader (`src/tap/read.ts`) brought dictionary time down to **`span` p50 98 ms / p95 216 ms** and **`candidates` p50 0 ms / p95 71 ms** (warm: `span` p50 97 / p95 207, `candidates` p50 0 / p95 63).
- **Why the end-to-end gate still misses by ~63–67 ms at p50:** roughly **115 ms** at p50 happens outside `answerTap` — API key authentication, per-minute rate limiting, and usage charging (3 sequential `APP_DB` D1 round trips to WEUR for the admin key), plus the Worker-to-Worker HTTP hop.

## What changed

1. **1–2 round wave reader (`src/tap/read.ts`, `src/tap/spans.ts`, `web/worker/api/tapAnswer.ts`, `web/test/tapRounds.test.ts`).** Without `all`, `answerTap` reads the dictionary through `waveReader` (`src/tap/read.ts`), which batches the span, word, word-shape, and lemma reads ahead in the first D1 round trip (falling back to direct `db` if any pre-read fails or changes). With `all: true`, `answerTap` reads `lookup()` directly. `sequential: true` (test-only) keeps the original order as the reference. Nothing under `src/lookup` changed; `/v1/lookup` and `/v1/lookup/batch` are untouched.
2. **Bands:** `single` when one sense is left; `high` when confidence ≥ 0.5; `mid` when two senses are left after the part-of-speech and grammar filter (`MID_MAX_SENSES = 2`); `low` otherwise, and always `low` when no candidate fits the tag. The ranker stays `r0-1`. Also recorded in [docs/TAP.md](../docs/TAP.md), *As built*.
3. **t196** was relabelled to *pasta* #0 (the dough), per the reviewer's spot-check. `tap:test-set:check` kept 200 and refused 0; only that row changed.

## D1 round trips (local, through `fromD1`, 200 test-set rows, full dictionary `it-0c432803`)

| | rounds p50 / p95 / max | statements p50 / p95 / max |
| --- | --- | --- |
| before (sequential) | 10 / 15 / 20 | 33 / 71 / 105 |
| intermediate (overlapped, `ae32cab`) | 6 / 9 / 17 | 39 / 67 / 90 |
| **after (1–2 round wave reader, `61ee518`)** | **1 / 3 / 7** | **32 / 36 / 49** |

Equivalence: **400 of 400 answers** (200 rows, without and with `all`) are **byte-identical** to the sequential order (`pnpm run bench:tap local`, `d1.sameBytesAsSequential: { compared: 400, differing: [] }`). `web/test/tapEquivalence.test.ts` and `web/test/tapRounds.test.ts` enforce equivalence and round-count bounds in CI.

## R0 on the test set (local)

196 scored rows (4 labelled none): top-1 **64.3%**, in pick or alternates 88.8%, tag fits the labelled part of speech 87.8%.

| band | n | top-1 |
| --- | --- | --- |
| single | 28 | 89.3% |
| high | 7 | 100% |
| mid | 34 | 88.2% |
| low | 127 | 50.4% |

`answerTap` locally (`node:sqlite`, no network): p50 16.7 ms, p95 46.2 ms, max 75.3 ms. Tagger locally: p50 0.3 ms, p95 0.6 ms, max 1.2 ms (Workers' frozen clock reports `tagger;dur=0` and `rank;dur=0`).

## EU Worker-to-Preview re-bench (the gate)

- **Route (per Huey's 2026-12-17 ruling):** deployed temporary throwaway Preview Worker `lexema-tap-p1-throwaway` on `workers.dev` built from `build/tap-p1` (`61ee518`), bound only to `DB` (`lexema-dictionary`) and `APP_DB` (`lexema-preview-app-build-tap-p1-2d5b827e`), default placement (matching production `lexema-web`). Bench Worker `lexema-tap-bench` was placed in EU (`placement.region = "aws:eu-central-1"`, `global_fetch_strictly_public`).
- **Verified execution colos:** `lexema-tap-bench` executed in **`FRA`** (`execColo: "FRA"`), and every throwaway Preview response ray ended in **`-FRA`** (`previewColos: ["FRA"]`).
- **Dataset & passes:** all 200 test-set rows, 1 cold pass + 3 warm passes (800 calls total), Preview API key (`lx_b90633b4…`).

| pass | calls & statuses | end to end p50 / p95 / max (ms) | server-timing `span` p50 / p95 / max | `candidates` p50 / p95 / max |
| --- | --- | --- | --- | --- |
| cold (pass 0) | 139 × 200, 61 × 503 | 233 / 943 / 4560 | 107 / 266 / 4455 | 0 / 111 / 218 |
| warm (passes 1–3) | 600 × 200 | **213 / 435 / 2394** | 97 / 207 / 1710 | 0 / 63 / 227 |
| **cold + warm (all)** | **739 × 200, 61 × 503** | **217 / 639 / 4560** | **98 / 216 / 4455** | **0 / 71 / 227** |

Warm pass-by-pass (all 200/200 OK): pass 1 p50 211 / p95 639 ms; pass 2 p50 212 / p95 645 ms; pass 3 p50 221 / p95 397 ms.

The 61 `503` responses occurred in one contiguous burst on calls 10–76 of the cold pass (indices 9–75); all remaining 724 consecutive calls (indices 76–799) returned `200`.

## Cleanup & untouched production verification

- **Temporary throwaway Preview Worker deleted:** `DELETE /accounts/c82459d9…/workers/scripts/lexema-tap-p1-throwaway` succeeded; verified by subsequent `GET` returning HTTP 404 and absence from `/workers/scripts`.
- **Production `lexema-web` untouched:** `placement: {}`, `subdomain: { enabled: false, previews_enabled: false }`, `modified_on: 2026-12-11T14:02:10.821799Z`, `bindingsCount: 26` — identical before and after.
- **D1 settings untouched:** `lexema-dictionary` (EEUR), `lexema-app` (EEUR), and `lexema-preview-app-build-tap-p1-2d5b827e` (WEUR) all retain `read_replication.mode: "disabled"` — identical before and after.

## Earlier diagnostic (box → Preview, direct, before the wave reader)

Head `ae32cab`, `https://build-tap-p1-2d5b827e.api-preview.lexema.fyi`, Preview colo IAD (cross-Atlantic to EEUR/WEUR D1), 800/800 × 200 OK: combined p50 1007 / p95 1603 ms (`span` p50 631 / p95 887), down from 1490 / 2193 ms on 2026-12-13.
