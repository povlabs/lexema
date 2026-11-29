# Lexema decisions

Index of product ADRs. Canonical files live in [`.decisions/`](../.decisions/) (no committed index there; filename + frontmatter are the contract); this index links them instead of copying. Newest first. No board ADRs added.

- 2026-11-16: English meanings are written by pipeline agents (subscription), not a paid API call; output is validated and stored with model, prompt version and time. Huey, [#933 ruling](https://github.com/povlabs/lexema/issues/933#issuecomment-6924505482). Not yet in an ADR or the code (`meanings:batch` on main still uses the Message Batches API). (board note)
- [0035: Lexema may write an English meaning per sense, labelled generated in data only](../.decisions/0035-lexema-writes-english-meanings-per-sense.md) — accepted, 2026-11-16
- [0034: Spelled cardinals get a rule-built reading](../.decisions/0034-spelled-cardinals-get-a-rule-built-reading.md) — accepted, 2026-10-19
- [0033: Wikidata lexemes answer only when no Wiktionary reading does](../.decisions/0033-wikidata-words-fill-wiktionary-gaps.md) — accepted, 2026-10-11
- [0032: Wikidata is a second source for proper names](../.decisions/0032-wikidata-names-fill-proper-name-gaps.md) — accepted, 2026-10-11
- [0031: Hand-kept readings fill source gaps, cited and ruled](../.decisions/0031-hand-kept-readings-fill-source-gaps.md) — accepted, 2026-10-09
- [0030: Corrections may fix form_of edges and conjugation cells](../.decisions/0030-corrections-may-fix-edges-and-cells.md) — accepted, 2026-10-07
- [0029: Recovered layer reads bullet and prose lines](../.decisions/0029-recovered-layer-reads-bullet-prose-lines.md) — accepted, 2026-10-07
- [0028: Recovered pages may be any stated part of speech](../.decisions/0028-recovered-pages-any-part-of-speech.md) — accepted, 2026-10-03
- [0027: Curated corrections are cited exceptions beside the record](../.decisions/0027-curated-corrections-are-cited-exceptions.md) — amended by 0030, 0031, 2026-10-03
- [0026: Recovered entries carry what the word page shows](../.decisions/0026-recovered-entries-carry-what-the-word-page-shows.md) — accepted, 2026-10-03
- [0025: Newer source definitions are authoritative, history kept](../.decisions/0025-newer-source-definitions-are-authoritative.md) — accepted, 2026-10-02
- [0024: Pages the extraction skips are recovered from raw pages](../.decisions/0024-italian-pages-the-extraction-skips-are-recovered.md) — amended by 0008, 0026, 0028, 0031, 2026-10-01
- [0023: Foreign records are hidden, not deleted](../.decisions/0023-foreign-records-are-hidden-not-deleted.md) — accepted, 2026-10-01
- [0022: lefthook sets up agent worktrees](../.decisions/0022-lefthook-sets-up-agent-worktrees.md) — accepted, 2026-10-01
- [0021: Agents post as hueypov; reviewer differs from builder](../.decisions/0021-agents-post-as-one-account.md) — accepted, 2026-10-01
- [0020: Production answers three hosts; API limited per key](../.decisions/0020-production-answers-three-hosts.md) — accepted, 2026-10-01
- [0019: Source text may be normalized by fixed rules](../.decisions/0019-source-text-may-be-normalized.md) — accepted, 2026-09-30
- [0018: Previews per branch on Workers Builds; shared read-only dictionary D1](../.decisions/0018-previews-on-workers-builds.md) — accepted, 2026-09-30
- [0017: better-auth + Drizzle own accounts](../.decisions/0017-better-auth-and-drizzle-own-accounts.md) — accepted, 2026-09-30
- [0016: Page shows no origin marks](../.decisions/0016-page-shows-no-origin-marks.md) — amended by 0032, 0035, 2026-09-27
- [0015: Grammar labels are Italian](../.decisions/0015-grammar-labels-are-italian.md) — accepted, 2026-09-27
- [0014: Agent work runs in any harness](../.decisions/0014-agent-work-runs-in-any-harness.md) — amended by 0021, 0022, 2026-09-27
- [0013: Site public, rate-limited per visitor](../.decisions/0013-site-public-behind-rate-limits.md) — amended by 0018, 0020, 2026-09-24
- [0012: A release is seeded from the archive in one pass](../.decisions/0012-archive-is-the-release-seed.md) — amended by 0008, 0016, 0019, 0023–0032, 2026-09-23
- [0011: Content files are the release source](../.decisions/0011-content-files-are-the-release-source.md) — superseded by 0012, 2026-09-21
- [0010: Base UI and Tailwind over role tokens](../.decisions/0010-base-ui-and-tailwind-style-the-page.md) — accepted, 2026-09-21
- [0009: Source data CC BY-SA, Lexema's own content not; one Source link](../.decisions/0009-two-licences-and-a-source-link.md) — amended by 0013, 0015, 0032–0034, 2026-09-21
- [0008: Generated explanations labelled and reportable](../.decisions/0008-generated-explanations-are-labelled-and-reportable.md) — amended by 0031, 0035, 2026-09-21
- [0007: pi-subagents runs agent work](../.decisions/0007-pi-subagents-runs-agent-work.md) — superseded by 0014, 2026-09-20
- [0006: Passing review is the merge gate; shipper merges](../.decisions/0006-codex-review-is-the-merge-gate.md) — accepted (supersedes 0001), 2026-09-19
- [0005: Codex reviews, Claude builds](../.decisions/0005-codex-reviews-claude-builds.md) — amended by 0014, 0021, 2026-09-19
- [0004: Cloudflare Workers, D1, vinext](../.decisions/0004-cloudflare-workers-d1-vinext.md) — amended by 0013, 0015, 0035, 2026-09-18
- [0003: Replacing a tool is its own decision](../.decisions/0003-tool-replacement-is-its-own-decision.md) — accepted, 2026-09-18
- [0002: pnpm is the package manager](../.decisions/0002-pnpm-is-the-package-manager.md) — accepted, 2026-09-18
- [0001: A human merges every PR](../.decisions/0001-human-merges-every-pull-request.md) — superseded by 0006, 2026-09-18
