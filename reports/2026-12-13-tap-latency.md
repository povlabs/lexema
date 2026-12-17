# /v1/tap latency and R0 accuracy, phase 1 (2026-12-13)

Ticket `lexema-tap-p1`, ranker `r0-1`, release `it-0c432803`, PR #943.

## Verdict

**Gate FAIL.** Gate: p50 < 150 ms and p95 < 400 ms end to end, cold included.
Measured on the Branch Preview: **p50 1490 ms, p95 2193 ms** (800 calls). The
Worker's own time alone (`server-timing` span + candidates) is ~1 s at p50, so
the miss is in the D1 reads, not the network or the tagger.

## Setup

- Preview: `https://build-tap-p1-2d5b827e.api-preview.lexema.fyi`, deployed by Workers Builds from head `2447e0b` (the bench and docs commits after it change no request code).
- Key: a Preview-only admin key in the Preview's own app D1 (`lexema-preview-app-build-tap-p1-2d5b827e`); production untouched.
- Client: the bench Worker `lexema-tap-bench` (same account as lexema-web and lisvo-web, default placement) was deployed, but **Cloudflare refuses its subrequest to a Preview-only custom domain (`error code: 1053`)**, for the branch URL and the deployment URL alike. So the runs went from the build machine straight to the Preview (`pnpm run bench:tap preview <lisvo> direct <url>`); end-to-end times include that machine's network to Cloudflare (both colos IAD, from `cf-ray`, e.g. `a697f2811897277b-IAD`).
- Runs: one cold pass (200 test-set rows, sentences unseen; no Worker cache in phase 1, answers `no-store`), then three warm passes. Sequential, one call at a time. 2026-12-13 22:09–22:29 CET. The Preview's isolate had served 3 taps a few minutes before, so "cold" is cold for the data, not a guaranteed fresh isolate.

## End to end (ms)

| Run | n | p50 | p95 | max |
|---|---|---|---|---|
| cold | 200 | 1507 | 2230 | 3351 |
| warm (3 passes) | 600 | 1489 | 2166 | 3015 |
| all | 800 | 1490 | 2193 | 3351 |

All 800 answered 200.

## server-timing breakdown (ms, all 800)

| Part | p50 | p95 | max |
|---|---|---|---|
| span (one `lookupBatch` over the tapped word, its windows and the tagger sentence) | 553 | 851 | 2533 |
| candidates (full `lookup()` of the span) | 452 | 1121 | 2157 |
| tagger | 0 | 0 | 0 |
| rank | 0 | 0 | 0 |

`tagger` and `rank` read 0 because a Worker's clock stands still between I/O
(PLAN risk 2); the local numbers below give them.

**D1 statements per tap** (local SQLite adapter, one per read; D1 batches keyed
reads, so it sends at most this many): p50 47, p95 164, max 309, mean 67. That
is what the ~1 s of server time is.

## Local (Node 22, build machine)

- bakkal `it.json`: 3,285,140 bytes, SHA-256 `55ed305a…9484e3` (matches). Read 21 ms, hash 13 ms, parse 149 ms; heap +16.5 MB after parse. The runtime hash stays out of the request path (PM item 5: tests and CI only).
- Tagging one tagger sentence: p50 0.4 ms, p95 0.7 ms, max 1.8 ms (200 sentences).
- `answerTap` on local SQLite (full dictionary): p50 17.9 ms, p95 65.9 ms, max 260 ms.

## R0 accuracy (baseline, no threshold)

Test set `src/bench/tap/testSet.jsonl`: 200 rows, 196 scored (4 labelled `none`).

- top-1 (pick `sense_id` = label): **63.8 %**
- label in pick or alternates: **88.8 %**
- tagger tag fits the labelled sense's pos: **87.8 %**
- by band: low 57.8 % (n 161), single 89.3 % (n 28), high 100 % (n 7); `mid` never occurs.

R0 values used (provisional, PM item 6): bands high ≥ 0.5, mid ≥ 0.2; score
`max(0.5, 1 − 0.1·place) × (0.5 if a downweighted label)`; at most 3
alternates; downweighted labels archaic, obsolete, dated, regional, dialectal,
figuratively, figurative, rare, antico, arcaico, obsoleto, desueto, regionale,
dialettale, figurato, raro. With these, a margin is 0.1 or ≥ 0.5, so `mid`
cannot occur and most multi-sense picks are `low`: the bands need retuning.

Labels: Grok Bot's built-in decision model, then the build bot's review
(`src/bench/tap/labelPrompt.md`). The Reviewer's 40-row spot-check (≥ 85 %)
is still to come, so these accuracy numbers are provisional.

## What would close the gap (not in this PR)

PLAN risk 1's mitigation: read only what R0 needs instead of the full
`lookup()` of the span, and fewer `lookupBatch` keys (the tagger sentence's
words dominate `span`). Both are new design, for Lexema PM.
