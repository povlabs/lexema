# Lexema problems

One line each: `- YYYY-MM-DD: problem. Impact. Status (open / fixed in <PR>). Link.`

- 2026-11-16: 57% of 68,676 headwords with senses have no English. Taps show Italian only for most senses. Open: job + table merged in #936, but no meanings generated, API does not serve them, and the job uses a paid API Huey ruled out (agents instead). [#933](https://github.com/povlabs/lexema/issues/933)
- 2026-11-16: ~250 of lisvo's top 10k words reportedly have no entry. Taps on them fail. Open, unconfirmed (counted on the raw file, not `lookup()`); blocked on lisvo's word list reaching the repo, ready-for:human. [#934](https://github.com/povlabs/lexema/issues/934)
- 2026-11-29: No sentence input and no sense choice in the API; every candidate and every definition comes back. A tap cannot get only the in-sentence sense. Open, no issue yet (current focus).
- 2026-11-29: No API latency measurement in `reports/`; word pages cost ~100 ms CPU and ~114 D1 queries (2026-10-05) and ~85–115 ms CPU (2026-11-02, #921). Tap latency target unknown. Open. [cost report](../reports/2026-10-05-cost-per-lookup.md)
- 2026-11-29: README/DEVELOPMENT still say the live site has no dictionary yet; DEPLOY says production serves `it-0c432803`. Docs likely stale. Unverified. Open.
- 2026-11-13: Worker CPU has no automatic stop when spend jumps (#930); Workers Cache for kept pages (#923, 2026-11-02) untriaged. Open.
- 2026-10-05: Production reader reports cannot be answered, so notes are never erased (#632). Parked, ready-for:human.
