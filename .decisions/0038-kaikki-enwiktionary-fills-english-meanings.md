---
id: 0038
title: A sense may take its English meaning from a pinned Kaikki extract of English Wiktionary
status: accepted
date: 2026-12-02
tags: [product, content, provenance, licensing]
---

# 0038 — A sense may take its English meaning from a pinned Kaikki extract of English Wiktionary

**What this decides:** A sense that still lacks English after [ADR 0035](0035-lexema-writes-english-meanings-per-sense.md)'s source translations may take a short English meaning from a pinned Kaikki extract of English Wiktionary's Italian entries, copied when a named rule finds a clear match and otherwise offered to the pipeline agent as a candidate. This amends [ADR 0035](0035-lexema-writes-english-meanings-per-sense.md), ADR 0037 (on `build/tap-p1`) and [ADR 0031](0031-hand-kept-readings-fill-source-gaps.md) in part.

## Context

On release `it-0c432803`, 57% of the 68,676 headwords with real senses carry no English translation at all ([#932](https://github.com/povlabs/lexema/issues/932)). ADR 0035 lets Lexema add an English meaning per sense, using the Italian page's translations first and having a model pick or write the rest. ADR 0037 (on `build/tap-p1`) requires that pick or write to be done by a pipeline agent, never a paid or metered API.

Huey asked whether Kaikki's English-Wiktionary extract for Italian ([https://kaikki.org/dictionary/Italian/](https://kaikki.org/dictionary/Italian/)) could fill the gap: a word with one sense, or a clear sense-to-sense match, would take the English directly; only unclear matches would go to an agent. On 2026-12-02 at 16:48 Europe/Rome, Huey, via Chief, approved a draft of this record, not the source itself: "Yes, have Lexema PM draft the ADR for using Kaikki". On 2026-12-02 at 20:44 Europe/Rome, Huey, via Chief, accepted this record in chat, and answered the three open questions: the pinned copy lives in `povlabs/lexema-data`; credit per copied gloss is the en.wiktionary page URL, with no exact revision; and B1 equal-count, uncorroborated groups go to the agent, not copied in listed order.

The extract is dual-licensed, as Wiktionary is, under CC BY-SA and the GFDL. Kaikki says so on [its dictionary page](https://kaikki.org/dictionary/): "This data is made available under the same licenses as Wiktionary - both CC-BY-SA and GFDL." [Wiktionary:Copyrights](https://en.wiktionary.org/wiki/Wiktionary:Copyrights) says the same. The Wikimedia [Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use), section 7, say "Reusers may comply with either license or both." [ADR 0009](0009-two-licences-and-a-source-link.md) and [docs/LICENSING.md](../docs/LICENSING.md) already settled that CC BY-SA 4.0 alone suffices for Lexema, including a paid API and the website, with no GFDL duty. ShareAlike reaches the source-derived data, not the application code. Kaikki adds no licence of its own. It asks, without requiring it, for a citation of Ylonen's Wiktextract paper and a link to kaikki.org. A rare gloss may carry material Wiktionary imported under other terms; that stays an exception, as Wiktionary:Copyrights warns.

A second source needs its own record. [ADR 0012](0012-archive-is-the-release-seed.md) binds the seeder to the Italian archive: "Any other seed-time input is a new decision." [ADR 0033](0033-wikidata-words-fill-wiktionary-gaps.md) says the same in plain words, and Wikidata and the hand-kept en.wiktionary readings of [ADR 0031](0031-hand-kept-readings-fill-source-gaps.md) each have one.

A read-only check on 2026-12-02 measured coverage against the current Italian extract (built 2026-10-30, 560,691 `it` records), not release `it-0c432803` (560,357 records), whose archived file was not available for the check and which Kaikki has since replaced at the same URL. The check also could not see recovered definitions or hand-kept readings. It is a proxy. It found 40,571 headwords, 44,015 word-and-POS groups and 57,105 non-form-of senses still missing a placed English translation. Of those senses, 37,581 (66%) have a real English gloss in the extract at the same word and part of speech; 16,670 are a single sense on both sides; 16,716 (29%) fall under the clear-match rule below; 20,865 would go to the agent as candidates; and 17,524 (31%) have no such English entry and stay on today's pick-or-write flow. The proxy counted 63,507 headwords with a real sense, against the release's 68,676, and 55.3% of them had no English on the page, against the release's 57%.

## Decision

**Lexema may copy an English gloss from a pinned Kaikki extract of English Wiktionary's Italian entries into a sense's English-meaning field, when a named rule finds a clear match, and may offer the extract's glosses to the pipeline agent as candidates when it does not.**

1. **Italian source English still comes first.** A translation that placement already puts on the sense still wins. Nothing below replaces it ([ADR 0035](0035-lexema-writes-english-meanings-per-sense.md), rule 1).

2. **Then a clear copy, then a pick, then a write.** When the rule below finds a clear match, the job stores that English as a *copied* meaning, with no agent. Remaining senses go to the pipeline agent, which may pick from the page's unplaced English translations or from the extract's English glosses for that word and part of speech. The agent writes new English only when none of those candidates fits, as ADR 0035 and ADR 0037 already require. No paid or metered API is called.

3. **A new origin, `copied`.** A copied meaning is not `picked` and not `written`. It is source-derived, so it stays under CC BY-SA 4.0 and in a field that does not also hold Lexema-written text ([ADR 0009](0009-two-licences-and-a-source-link.md)). The `english_meaning.origin` constraint, which today allows only `picked` and `written`, gains `copied`. A copied row does not carry a model or a prompt version; it carries the rule version, the extract pin, and a pointer to the en.wiktionary page. The schema change is [#933](https://github.com/povlabs/lexema/issues/933)'s. The page still shows no origin mark ([ADR 0016](0016-page-shows-no-origin-marks.md)). Every meaning stays reportable.

4. **The input is pinned, never fetched live.** The file is Kaikki's post-processed Italian JSONL, `https://kaikki.org/dictionary/Italian/kaikki.org-dictionary-Italian.jsonl`, built on 2026-10-30 from the enwiktionary dump dated 2026-10-01, SHA-256 `f112deb9747b7f33f4247da4999dfba0aa739bb4aaff9dd42fdf0615918a9c11`, 779,439,733 bytes, 624,122 records. Kaikki overwrites that URL in place, publishes no checksum, and marks the download deprecated. The job reads only an archived copy of those exact bytes, kept in `povlabs/lexema-data` on branch `build/933-kaikki-extract` at `b20d54e3eb` (a 64 MB extract, SHA-256 `f112deb9747b7f33f4247da4999dfba0aa739bb4aaff9dd42fdf0615918a9c11`). A newer extract is a new pin, with its own checksum and counts, not a silent refresh.

5. **The rule is fixed and versioned.** It is `enwiktionary-meaning/v2`. The same pinned extract and the same release always give the same origins and the same texts, as [ADR 0019](0019-source-text-may-be-normalized.md) and [ADR 0023](0023-foreign-records-are-hidden-not-deleted.md) require of a named rule. A change to what the rule decides is a new version and its own issue, with its counts. It matches an Italian sense to an English entry by the exact headword spelling and the same part-of-speech code. It reads only non-form-of Lexema senses, which is the set the meanings job already considers, and only English senses that carry a real gloss (not form-of, alt-of, no-gloss or an extraction error). It then tiers each word-and-POS group:

   - **A.** One Italian sense and one English sense: copy.
   - **B2.** The same number of senses on both sides, two or more, each Italian gloss shares a word of four or more letters with the Italian synonyms or links of the English sense in the same position, and that same-position pairing beats every crossed pairing (its shared-word count is at least as high as any other pairing of those senses): copy that pairing. If a crossed pairing beats a same-position share, the group is not copied and goes to the agent.
   - **B1, C, D and E.** Equal counts with no such corroboration (B1); one Italian sense and several English (C); several Italian senses and one English (D); or unequal counts of two or more (E): do not copy. Offer the English glosses to the agent as candidates.
   - **No real English entry** at that word and part of speech, including when the English side holds only a form-of gloss, or the word exists in the extract only under another part of speech: leave the sense on today's pick-or-write flow.

6. **A copied gloss is cleaned by the same rule, then capped.** Trailing parentheticals of the form `(…)` are taken off and the text is trimmed. A clear match is copied only when the cleaned text is non-empty and no longer than ADR 0035's 120-character cap. A sense that is not copied may be offered the cleaned text as a candidate when that text still fits the cap; otherwise it stays on pick-or-write. The raw extract line is not edited.

7. **Each copied gloss is attributed.** It carries a link to its en.wiktionary page, of the form `https://en.wiktionary.org/wiki/<word>#Italian`. A page URL with that `#Italian` anchor is enough; no exact revision is required. The public `/attribution` page, each API result's `attribution` field, and section 4, *Modifiche*, of `/licence` name English Wiktionary, CC BY-SA 4.0, and the pinned extract (its date, dump and checksum), as [ADR 0009](0009-two-licences-and-a-source-link.md) requires of source-derived data.

**What it amends.**

- **[ADR 0035](0035-lexema-writes-english-meanings-per-sense.md).** "Source English" still means a translation placed from the Italian page. After that, a clear match from this extract may be stored as `copied` before any agent pick or write. Rule 2's candidates are no longer only the page's `unplaced_translations`.
- **ADR 0037** (on `build/tap-p1`). A *picked* meaning may be one of the page's unplaced translations, byte for byte, or one of this extract's cleaned candidates for that word and part of speech. A copied meaning is stored by the job under the rule, not written by the agent. The job still validates every row before it is stored. No paid or metered API is called. The amendment note on ADR 0037 is deferred: it is added on `build/tap-p1`, or in that branch's pull request, so it lands together with ADR 0037.
- **[ADR 0031](0031-hand-kept-readings-fill-source-gaps.md).** Its line that "English glosses are never copied" was written so a hand-kept reading's Italian wording would be Lexema's paraphrase of a cited revision, not a paste of en.wiktionary into an Italian definition. That still holds for hand-kept Italian definitions. This record narrows the line to that case: an English meaning beside an Italian sense the dictionary already has may be copied under the rules above.
- **[ADR 0009](0009-two-licences-and-a-source-link.md) and [ADR 0012](0012-archive-is-the-release-seed.md).** The extract is a new, pinned input to the offline meanings job, not a rewrite of the Italian archive. The seed still writes no `english_meaning` row unless #933 decides otherwise. `source_record_json` stays byte for byte. ADR 0031 and ADR 0035 record this amendment in their status and Amendments sections.

**Binding constraints.**

- A placed Italian-page translation always wins over a copied, picked or written meaning for the same sense.
- A copied meaning is never stored as `picked` or `written`, never written into `translations` or any source value, and never shown with an origin mark.
- The job reads only a pinned copy of the extract named above, never the live Kaikki URL.
- The same pinned extract and the same release always produce the same copied texts and origins under a given rule version.
- No English meaning is written or checked through a paid or metered API, and none is made inside a request.
- Every copied meaning keeps a pointer that can reach its en.wiktionary page, and is reportable.

## Consequences

About a quarter of the senses that today lack English can be filled by a copy, on the proxy counts, without an agent, and another third can go to the agent with English candidates already in hand. The rest stay on today's flow. Those figures will be retaken against release `it-0c432803` in the #933 change. Wrong copies are a certainty at some rate, as they are for written meanings; the report path is the reader's way to flag one. The page still cannot tell a reader which English came from Italian Wiktionary, which was copied from English Wiktionary, and which an agent wrote. The data can.

The cost is a pinned 64 MB extract in `povlabs/lexema-data`, a versioned rule, a schema change for the new origin and its provenance, and credit lines on `/attribution`, `/licence` and the API field. Nothing above is legal advice; as [ADR 0013](0013-site-public-behind-rate-limits.md) requires of a change to what is published or how it is credited, the credit should be checked against the source's licence before the first public use.

## Rejected

- **Fetching the live Kaikki URL at each run.** The file is overwritten in place and the download is already marked deprecated, so a live fetch is not reproducible.
- **Copying every equal-count group in listed order.** Without corroboration (tier B1) that would treat source order as a match, which the rule does not claim.
- **Storing a copied gloss as `picked` or `written`.** That would mix CC BY-SA source text with Lexema-written text in one origin, which ADR 0009 forbids.
- **A paid or metered translation or embedding API.** ADR 0037 already forbids it.
- **Making English Wiktionary the dictionary, or rewriting Italian definitions from it.** Out of scope. An English source language is a later phase, with its own source, licence and release record.

## Answers

Huey accepted this record on 2026-12-02 at 20:44 Europe/Rome, via Chief, in chat, and decided:

- The pinned copy lives in `povlabs/lexema-data`. The exact path is left to [#933](https://github.com/povlabs/lexema/issues/933) if it is not yet known.
- Credit per copied gloss is the en.wiktionary page URL. No exact revision is required.
- B1 equal-count, uncorroborated groups (3,131 senses, on the proxy counts) go to the agent. They are not copied in listed order.

## Amendments

- **Huey's four #933 answers (2026-12-02, 23:49 Europe/Rome).** Huey, via Chief, in chat, ruled: (1) add the crossed-pairing check to tier B2, which is the check the coverage proxy used — a B2 group is copied only if each Italian gloss shares a word of four or more letters with its same-position English sense and that pairing beats every crossed pairing; otherwise the group goes to the agent; (2) the credit URL is `https://en.wiktionary.org/wiki/<word>#Italian`; (3) skip the repo's own twelve-word spot-check list before scaling; (4) keep the 64 MB extract in `povlabs/lexema-data` (`build/933-kaikki-extract` at `b20d54e3eb`, SHA-256 `f112deb9…9c11`). These change what the rule decides, so the rule is now `enwiktionary-meaning/v2`. The Decisions above already incorporate (1), (2) and (4). This record stays accepted.
- **Clarification of v2 (2026-12-03, 00:22 Europe/Rome).** The Lexema PM ruled: senses of one headword that share a storage key, one definition text, and would be copied or sent to the agent (no source English, no held meaning) are all sent to the agent, never copied; a sibling with source English or a held meaning does not take part and does not stop the other sense's copy. This reads rule 5 with the table's own key; it is not a v3.
- **Clarification of v2 (2026-12-03, 00:22 Europe/Rome).** The Lexema PM ruled: identical glosses of one word and part of speech are collapsed before tiering. This is not a v3.
- **Known limit of v2 (2026-12-03, 01:40 Europe/Rome).** The Lexema PM approved this known limit: the storage key is the headword plus the definition hash, with no part of speech, so one English meaning serves every part of speech of that key; on the full seed that is 173 keys / 349 senses (152 keys span more than one part of speech, 21 are same-POS duplicates). No schema change. This is not a v3.
