// Ranker R0, `r0-1` (src/tap/r0.ts): the part-of-speech filter, the order, the
// bands and the alternates, on fixed candidates and fixed tags.

import assert from "node:assert/strict";
import test from "node:test";
import { bandOf, DOWNWEIGHTED_LABELS, fitsTag, HIGH_FROM, MAX_ALTERNATES, MID_MAX_SENSES, R0_RANKER, rankR0, scoreAt, type R0Candidate, type R0Sense } from "../src/tap/r0.js";

type Sense = R0Sense & { id: string };
type Candidate = R0Candidate<Sense> & { lemma: string };

const candidate = (lemma: string, pos: string, senses: number | string[][], grammar: Record<string, string>[] = []): Candidate => ({
  lemma,
  pos,
  grammar,
  senses: (typeof senses === "number" ? Array.from({ length: senses }, () => [] as string[]) : senses).map((labels, index) => ({ id: `${lemma}#${index}`, index, labels })),
});

const ids = (ranked: { sense: Sense }[]) => ranked.map((entry) => entry.sense.id);

test("the ranker is r0-1", () => {
  assert.equal(R0_RANKER, "r0-1");
});

test("sale: a NOUN tag keeps the salt noun, a VERB tag keeps salire's form (the bakkal tag splits the homograph)", () => {
  const sale = candidate("sale", "noun", 2);
  const sala = candidate("sala", "noun", 1);
  const salire = candidate("salire", "verb", 2, [{ mood: "indicativo", tense: "presente", person: "lui, lei" }]);
  const noun = rankR0([sale, sala, salire], "NOUN");
  assert.equal(noun.pick.candidate.lemma, "sale");
  assert.ok(noun.alternates.every((entry) => entry.candidate.pos === "noun"));
  const verb = rankR0([sale, sala, salire], "VERB");
  assert.equal(verb.pick.candidate.lemma, "salire");
  assert.deepEqual(ids([verb.pick, ...verb.alternates]), ["salire#0", "salire#1"]);
  assert.equal(verb.filter, "tag");
});

test("one sense left is single, with no alternates", () => {
  const ranked = rankR0([candidate("casa", "noun", 1), candidate("casare", "verb", 3)], "NOUN");
  assert.equal(ranked.band, "single");
  assert.equal(ranked.confidence, 1);
  assert.deepEqual(ranked.alternates, []);
});

test("bands: single for one sense, high from HIGH_FROM, else mid for two senses left and low for more", () => {
  assert.equal(MID_MAX_SENSES, 2);
  assert.equal(bandOf(1, 0), "single");
  assert.equal(bandOf(2, HIGH_FROM), "high");
  assert.equal(bandOf(6, HIGH_FROM), "high");
  assert.equal(bandOf(2, HIGH_FROM - 0.01), "mid");
  assert.equal(bandOf(2, 0.1), "mid");
  assert.equal(bandOf(3, HIGH_FROM - 0.01), "low");
  assert.equal(bandOf(3, 0.1), "low");
});

test("two plain senses left after the tag filter are mid, with the other as the one alternate", () => {
  const ranked = rankR0([candidate("lavorare", "verb", 2), candidate("lavoro", "noun", 4)], "VERB");
  assert.equal(ranked.filter, "tag");
  assert.equal(ranked.considered, 2);
  assert.equal(ranked.confidence, 0.1);
  assert.equal(ranked.band, "mid");
  assert.deepEqual(ids([ranked.pick, ...ranked.alternates]), ["lavorare#0", "lavorare#1"]);
});

test("three plain senses left are low", () => {
  const ranked = rankR0([candidate("lavorare", "verb", 3)], "VERB");
  assert.equal(ranked.confidence, 0.1);
  assert.equal(ranked.band, "low");
  assert.equal(ranked.alternates.length, 2);
});

test("senses of one lemma in source order are low, with up to three ranked alternates in the pick's shape", () => {
  const ranked = rankR0([candidate("andare", "verb", 6)], "VERB");
  assert.equal(ranked.band, "low");
  assert.equal(ranked.confidence, 0.1);
  assert.deepEqual(ids([ranked.pick]), ["andare#0"]);
  assert.equal(ranked.alternates.length, MAX_ALTERNATES);
  assert.deepEqual(ids(ranked.alternates), ["andare#1", "andare#2", "andare#3"]);
  assert.ok(ranked.alternates.every((entry, at, all) => at === 0 || all[at - 1].score >= entry.score));
});

test("a downweighted label moves its sense after the rest, and a clear margin is high with no alternates", () => {
  const ranked = rankR0([candidate("tenere", "verb", [["figurato"], []])], "VERB");
  assert.deepEqual(ids([ranked.pick]), ["tenere#1"]);
  assert.equal(ranked.band, "high");
  assert.deepEqual(ranked.alternates, []);
  assert.ok(DOWNWEIGHTED_LABELS.has("archaic") && DOWNWEIGHTED_LABELS.has("regionale"));
});

test("one plain sense before labelled ones is high: its margin over a labelled second is 0.55", () => {
  // With r0-1's scores a margin is 0.1 (two plain senses) or 0.55 (a plain pick over a
  // labelled second); 0.55 is high however many senses are left.
  const ranked = rankR0([candidate("x", "noun", [[], ["raro"], ["raro"], ["raro"], ["raro"]])], "NOUN");
  assert.equal(ranked.band, "high");
  assert.equal(scoreAt(1, true), 0.45);
});

test("when no candidate fits the tag every candidate is kept and the band is low at most", () => {
  const ranked = rankR0([candidate("tenere", "verb", [[], ["figurato"]])], "NOUN");
  assert.equal(ranked.filter, "no-fit");
  assert.equal(ranked.considered, 2);
  assert.equal(ranked.band, "low");
  assert.equal(ranked.alternates.length, 1);
});

test("when no candidate fits the tag, two plain senses are low, not mid", () => {
  const ranked = rankR0([candidate("tenere", "verb", 2)], "NOUN");
  assert.equal(ranked.filter, "no-fit");
  assert.equal(ranked.considered, 2);
  assert.equal(ranked.confidence, 0.1);
  assert.equal(ranked.band, "low");
  assert.equal(ranked.alternates.length, 1);
});

test("with no tag of its own the word is not filtered", () => {
  const ranked = rankR0([candidate("di", "prep", 1), candidate("dire", "verb", 1)], undefined);
  assert.equal(ranked.filter, "no-tag");
  assert.equal(ranked.considered, 2);
});

test("a participle fits an ADJ or NOUN tag through its form-of grammar", () => {
  const participle = candidate("andare", "verb", 1, [{ mood: "participio", tense: "passato", gender: "f", number: "s" }]);
  assert.ok(fitsTag(participle, "ADJ"));
  assert.ok(fitsTag(participle, "NOUN"));
  assert.ok(!fitsTag(candidate("andare", "verb", 1, [{ mood: "indicativo" }]), "ADJ"));
});

test("the same candidates and tag give the same ranking", () => {
  const make = () => [candidate("sale", "noun", 3), candidate("salire", "verb", 2)] as const;
  assert.deepEqual(JSON.stringify(rankR0([...make()], "NOUN")), JSON.stringify(rankR0([...make()], "NOUN")));
});
