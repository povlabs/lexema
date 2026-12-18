# Tap latency & reliability follow-up: 2026-12-18

Ticket `lexema-tap-perf-reliability`, PR #944, phase 1 (it→it), ranker `r0-1`. Follows [2026-12-17-tap-latency-perf.md](2026-12-17-tap-latency-perf.md). Implements approved Option A (15 s in-isolate auth cache for accepted keys, `ctx.waitUntil` post-answer writes, `waveReader` row-scan trim, and 5 s transient cooldown for `aheadBroken`). Target unchanged: **p50 < 150 ms and p95 < 400 ms for the Lexema call, cold included**.

## Verdict

**PASS on the unchanged end-to-end gate (p50 < 150 ms, p95 < 400 ms, cold included), measured from EU (`FRA` → `FRA`).**

- **Combined (800 calls: 200 cold + 600 warm):** 766 × 200 OK, 34 × 503 (cold pass only, indices 47–71, 79–81, 94–99; 0 errors on calls 100–799). End-to-end **p50 138 ms / p95 339 ms / max 2087 ms** (down from 217 / 639 / 4560 ms).
- **Warm only (600 calls, 3 passes):** **600/600 × 200 OK (0 × 503)**. End-to-end **p50 133 ms / p95 322 ms / max 1414 ms** (down from 213 / 435 / 2394 ms).
- **Inside `answerTap` (`server-timing`):** combined `span` **p50 83 ms / p95 241 ms** and `candidates` **p50 0 ms / p95 21 ms** (warm: `span` **p50 77 ms / p95 230 ms**, `candidates` **p50 0 ms / p95 20 ms**). Warm recovery to 77 ms `span` p50 immediately after the cold-pass transient `503`s confirms the 5 s cooldown recovers read-ahead instead of permanently latching `aheadBroken = true`.

## What changed

1. **Part 1 — Cut sequential `APP_DB` middleware rounds on `/v1/*` (Option A):**
   - Added bounded 15 s in-isolate `AuthCache` (`web/worker/api/keyCache.ts`, max 512 entries, accepted keys only, never caches refusals, wired in `answerApi`).
   - Wired `ctx.waitUntil` into optional `ApiContext.waitUntil` (defaulting to synchronous `await` when omitted in tests) to defer `stampLastUsedQuery`, `sweepMinutesQuery`, and admin-key `limits.answered` (`chargeCalls`, errors logged).
   - Preserves all HTTP status codes, limit headers on every response, zero-cost refusals before admission, `503` billing give-back (#289), and `/v1/lookup` + `/v1/lookup/batch` untouched.
2. **Part 2 — Trim `waveReader` per-tap D1 row scan (`src/tap/read.ts`):**
   - Excluded auxiliary-role embedded forms (#109) from `wordsSql`, `idsSql`, and `keyIds` so tapping forms of `avere`/`essere` does not pull 5,246 / 308 unrelated verb records into round-1 keyed reads, while adding immediate right-neighbor `form_of_edge` expansion for 2-word compound-tense windows (e.g. `sono andata` → `andare`).
   - Scoped `headwords` strictly to `multiWordWindows` with two-word window-start prefix bounding (`(w_0, w_1)`, `(w_1, w_2)`, `(w_0, w_2)`, `(w_1, w_3)`).
   - Decoupled `lemmasSql`, `windowHeadwordsSql`, and `proverbsSql` so `PAST_PARTICIPLES_SQL`, `HEADWORD_KEY_SQL`, and `listsOf()` no longer inline `headwords`, and `HEADWORD_SPELLING_SQL` no longer inlines `proverbs`.
3. **Part 3 — Fix sticky `aheadBroken = true` (`src/tap/read.ts`):**
   - Latch `aheadBroken = true` only on deterministic SQLite compile/schema errors (`isPermanentSqlError`).
   - On transient D1 overload/transport errors, fall back cleanly to plain `db` for the current request and pause read-ahead for 5 s (`TRANSIENT_COOLDOWN_MS`) before automatically resuming.

## Local verification (200 test-set rows, full dictionary `it-0c432803`)

- **D1 rounds (through `fromD1`):** **p50 1 / p95 3 / max 7** (sequential reference: 10 / 15 / 20); statements **p50 32 / p95 36 / max 49**.
- **Equivalence:** **400 of 400 answers** (200 rows, without and with `all`) are **byte-identical** to the sequential order (`sameBytesAsSequential: { compared: 400, differing: [] }`).
- **R0 accuracy:** unchanged (196 scored rows: top-1 64.3%, in pick or alternates 88.8%, tag fits labelled POS 87.8%).
- **Tests:** `pnpm run typecheck`, `pnpm --filter @lexema/web typecheck`, and `pnpm run test:web` (831/831) green; added `web/test/apiRounds.test.ts` and extended `web/test/tapRounds.test.ts`.

## EU Worker-to-Preview re-bench (FRA → FRA)

- **Route:** temporary throwaway Preview Worker on `workers.dev` built from `build/tap-perf-reliability`, bound only to `DB` (`lexema-dictionary`) and the PR preview `APP_DB` (`lexema-preview-app-build-tap-perf-re-7f80b660`), default placement (matching production `lexema-web`). Bench Worker `lexema-tap-bench` executed in `FRA` (`benchColo: "FRA"`), and every throwaway Preview response ray ended in `-FRA` (`previewColos: ["FRA"]`).
- **Dataset & passes:** all 200 test-set rows, 1 cold pass + 3 warm passes (800 calls total), throwaway preview admin key.

| pass | calls & statuses | end to end p50 / p95 / max (ms) | server-timing `span` p50 / p95 / max | `candidates` p50 / p95 / max |
| --- | --- | --- | --- | --- |
| cold (pass 0) | 166 × 200, 34 × 503 | 151 / 393 / 2087 | 97 / 241 / 2032 | 0 / 35 / 159 |
| warm (passes 1–3) | **600 × 200** | **133 / 322 / 1414** | 77 / 230 / 1366 | 0 / 20 / 148 |
| **cold + warm (all)** | **766 × 200, 34 × 503** | **138 / 339 / 2087** | **83 / 241 / 2032** | **0 / 21 / 159** |

Note: the 34 cold-pass `503`s occurred during the initial cold burst on indices 47–71, 79–81, and 94–99 (down from 61 in PR #943); all remaining 700 consecutive calls (indices 100–799, including all 600 warm calls) returned `200`.

## Cloudflare D1 GraphQL Analytics (bench window `2026-12-18T01:31Z–01:38Z`)

| Database | Read queries | Write queries | Rows read (total / per tap) | Avg batch response bytes | Avg batch time |
| --- | --- | --- | --- | --- | --- |
| `lexema-dictionary` (EEUR) | 13,961 | 0 | 16,126,365 (~20.1k / tap, down 66–77% from 58.7k–86k) | **55.3 KB** (down ~90% from ~538 KB) | 28.9 ms |
| `lexema-preview-app-build-tap-perf-re-7f80b660` (WEUR) | **14** (down ~98% from ~800) | 909 | 1,830 | 350 B | 0.14 ms |

## Cleanup & untouched production verification

- **Temporary throwaway Preview Worker deleted:** `DELETE` succeeded; verified by subsequent `GET` returning HTTP 404 and absence from `/workers/scripts`.
- **Production `lexema-web` untouched:** `placement: {}`, `subdomain: { enabled: false, previews_enabled: false }`, `modified_on: 2026-12-17T22:52:33.959308Z`, `bindingsCount: 26` — identical before and after.
- **D1 settings untouched:** `lexema-dictionary` (EEUR), `lexema-app` (EEUR), and `lexema-preview-app-build-tap-perf-re-7f80b660` (WEUR) all retain `read_replication.mode: "disabled"` — identical before and after.
