# Lexema glossary

Canonical terms: [`.glossary/TERMS.md`](../.glossary/TERMS.md) and [`.glossary/LANGUAGE.md`](../.glossary/LANGUAGE.md) at `povlabs/lexema@e167801`. Board-side lines only below.

- 2026-11-29: Candidate — one record a query reaches and how (`headword`, `form`, `form_of`, `phrase`); `/lookup` returns every one, never ranked anew (`web/worker/api/lookupAnswer.ts`, TERMS).
- 2026-11-29: Definition — one sense in a candidate's `definitions[]`, source Italian, with labels, examples and sub-`items`. Lexema's "sense" in API terms (`DefinitionJson`).
- 2026-11-29: Translation placement — tying a page's source translations to a record and, when the label matches, a `definition_index`; the rest are `unplaced_translations` (#928, TERMS).
- 2026-11-29: English meaning — Lexema's own short English per sense, keyed on headword + definition SHA-256, generated offline only (ADR 0035, TERMS).
- 2026-11-29: Release / master — `it-0c432803`, the seeded release plus selected changes from later kaikki feeds (TERMS, `docs/UPDATES.md`).
- 2026-11-29: In-sentence sense — the one definition a word has in the sentence a lisvo reader tapped. Board term for the current focus; not in the repo yet.
