# The tap's test set

- `testSet.jsonl` — 200 taps, one per row, drawn by `pnpm run tap:test-set:draw`
  (seed 20261213, ≤ 15 per text, weighted to words with more than one candidate or
  sense) from lisvo's Library stories and course units, plus four sentences written
  for the set (`lexema:*`: `sale` as salire and as the noun, a multi-word headword,
  `andare via`). Each row names its text (`text_id`), the sentence's place and
  SHA-256 (`sentence_index`, `sentence_sha256`) and the tapped word's UTF-16
  `offset`/`end`. lisvo has no licence, so a lisvo sentence is **not** in the
  row: the bench reads it from a lisvo checkout and checks its hash. A row whose
  text may be committed (Lexema's own, public domain, CC BY) carries `sentence`,
  and a licensed one its credit in `source`. The label is `sense_id`
  (`<entry_id>#<definition index>`, or `none`) with the definition's
  `definition_sha256`, release `it-0c432803`. How it was labelled:
  [labelPrompt.md](./labelPrompt.md).
- `lisvoTags.jsonl` — lisvo's own tagger's tags (`app/lib/tagger` at
  `6a9e242`) for the committable sentences: each one's tagger forms and the
  Lexema `pos` codes `lookupBatch` gives each form. `test/taggerParity.test.ts`
  checks the port gives the same tags; `pnpm run tap:tags <lisvo> --check` does
  it locally for every test sentence, lisvo's own included.

The tools are in `web/bench/tap/` (they need the web Worker's code).
