# Tap test-set label prompt, `tap-label/1`

Used for every row of `testSet.jsonl` (2026-12-13). Each row went to Grok Bot's
built-in decision model as one choice question: the row's sentence, tapped word,
the tagger's tag and the span the tap read, with one choice per candidate sense
(`<lemma> (<pos>) [labels]: <definition, first 300 characters>`) plus `none`.
No paid or metered model or API was used.

> For each row, the reader tapped the word `row.word` in the Italian sentence `row.sentence` (the tagger read it as `row.tag`; the span the dictionary matched is `row.span`). Pick the one dictionary sense that the tapped word has in this sentence. A sense of a multi-word expression the word belongs to counts when that expression is how the word is used here. Prefer the sense of the right lemma and part of speech first (e.g. "sale" in "Lui sale le scale" is the verb salire, not the noun), then the sense whose meaning fits the context. Choose "none" only when no listed sense fits.

Every answer under 0.6 confidence, and every `none`, was then read again by the
build bot against the definitions and corrected where wrong (90 rows read, 33
changed); a seeded sample of 20 of the others was read too (none changed). A
row's `labelled_by` says this. The Reviewer's 40-row spot-check (PLAN step 5)
is still to come.
