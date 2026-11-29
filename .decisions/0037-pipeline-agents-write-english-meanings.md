---
id: 0037
title: English meanings are written offline by pipeline agents, never through a paid or metered API
status: accepted
date: 2026-11-29
tags: [product, content, cost]
---

# 0037 — English meanings are written offline by pipeline agents, never through a paid or metered API

**What this decides:** The English meanings [ADR 0035](0035-lexema-writes-english-meanings-per-sense.md) allows are picked or written by agent runs in Lexema's own pipeline, using GLM 5.3 or a local model, and validated by a Lexema job before they are stored. No paid or metered model API is called. The current `meanings:batch` job sends Anthropic Message Batches requests (`MEANING_MODEL = "claude-sonnet-5-5"` in `src/englishMeaning/meaningRequest.ts`), so it will be replaced. This amends ADR 0035 in part.

## Context

ADR 0035 allowed one English meaning per sense, made "offline, in batch", but did not say how it is paid for. #936 built `pnpm run meanings:batch` on the Message Batches API. On 2026-11-16, on learning that, Huey ruled ([ruling](https://github.com/povlabs/lexema/issues/933#issuecomment-6924505482)): "wtf, you had to do these not an api call". The meanings are written by agents in the pipeline, not by a paid API call. The agent run writes its answers to a file, and the job validates them and stores them with model, prompt version and time.

On 2026-11-29, approving the tap plan (ADR-001 in the shared decisions folder, Huey via Chief, 15:53 Europe/Rome), Huey restated the constraint for the whole tap work: no paid or metered API anywhere, and the model is GLM 5.3 (the OpenCode `glm-5.3` lane) or a local one.

## Decision

**An English meaning is made by a pipeline agent run, GLM 5.3 or local, and checked by a Lexema job. No paid or metered API is called.**

1. **Who writes.** An agent run in the pipeline harness ([ADR 0014](0014-agent-work-runs-in-any-harness.md)), on GLM 5.3 or a local model, reads a brief the job prints: each sense's definition, its hash and the page's unplaced translations. It writes its answers to a file.
2. **What checks.** A Lexema job validates the file before anything is stored. A *picked* meaning must be one of the page's unplaced translations, byte for byte. Every row's definition hash must match a served definition. Rows that fail are refused, never repaired.
3. **What is stored.** Each meaning is stored as ADR 0035 rules, with its model, prompt version and generation time. A Message Batches id is no longer part of a meaning's provenance.
4. **No paid path.** No paid or metered model API (Anthropic, Workers AI or another) writes or checks meanings. `meanings:batch` as built in #936 is replaced by the agent-run flow, and its API client is removed in the same change.

Everything else in ADR 0035 holds: source English first, a pick before a write, its own field keyed on the definition hash, offline only, the generated label in the data only, and the report path. ADR 0008's rule that bulk generation waits for the twelve-word spot-check batch still holds, and that batch is run this way.

**Binding constraints.**

- No English meaning is written or checked through a paid or metered model API.
- Every stored meaning passed the job's validation and names its model and prompt version.
- Meanings are never made inside a request.

## Consequences

The meanings cost agent time instead of money, and quality depends on the model the lane runs. The spot-check report gives quality per sense and names the model, not a dollar cost. The `english_meaning` table's column for the batch id changes in the replacing ticket. Until that ticket lands, no meanings are generated. The `meanings:batch` commands in DEVELOPMENT.md are rewritten in that change.

## Records

ADR 0035's status and amendments note this record. The English-meaning row in [.glossary/TERMS.md](../.glossary/TERMS.md) will name the agent run in place of `pnpm run meanings:batch` when the replacing ticket lands.
