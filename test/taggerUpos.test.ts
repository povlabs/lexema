// Ported from lisvo `app/lib/tagger/upos.test.ts` at `6a9e242`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitOf, PosSet, uposOfLexemaPos } from "../src/tagger/upos.js";

const WIDE_MAP: [pos: string, upos: string[]][] = [
  ["noun", ["NOUN"]],
  ["verb", ["VERB", "AUX"]],
  ["adj", ["ADJ", "DET", "NUM"]],
  ["adv", ["ADV"]],
  ["name", ["PROPN"]],
  ["prep", ["ADP"]],
  ["article", ["DET"]],
  ["pron", ["PRON", "DET"]],
  ["conj", ["CCONJ", "SCONJ"]],
  ["num", ["NUM"]],
  ["intj", ["INTJ"]],
  ["symbol", ["SYM"]],
];

for (const [pos, upos] of WIDE_MAP) {
  test(`Lexema pos ${pos} is ${upos.join(" or ")}`, () => {
    assert.deepEqual(uposOfLexemaPos(pos), upos);
  });
}

for (const pos of ["phrase", "abbrev", "prefix", "suffix", "affix", "character", "particle", "hard-redirect", "adv_phrase", "prep_phrase", "toString", "__proto__"]) {
  test(`Lexema pos ${pos} maps to no tag`, () => {
    assert.deepEqual(uposOfLexemaPos(pos), []);
  });
}

test("a PosSet joins what each Lexema pos allows, sorted and without repeats", () => {
  assert.deepEqual(PosSet.ofLexemaPos(["verb", "noun", "verb", "phrase"]).tags, ["AUX", "NOUN", "VERB"]);
  assert.ok(PosSet.ofLexemaPos(["phrase"]).isEmpty);
});

test("a signature lists the allowed tags, and a capitalised form may also be a name", () => {
  const set = PosSet.ofLexemaPos(["noun", "verb"]);
  assert.equal(set.signatureOf("porta"), "AUX/NOUN/VERB");
  assert.equal(set.signatureOf("Porta"), "AUX/NOUN/PROPN/VERB");
  assert.equal(PosSet.ofLexemaPos(["name"]).signatureOf("Roma"), "PROPN");
});

test("a form with no letter, or one the dictionary gives no tag, has no signature", () => {
  assert.equal(PosSet.ofLexemaPos(["num"]).signatureOf("42"), undefined);
  assert.equal(PosSet.EMPTY.signatureOf("Zorbo"), undefined);
});

test("the readings' part-of-speech set is what their Lexema pos codes allow, through the same map", () => {
  const readings = [{ pos: "verb" }, { pos: "noun" }, { pos: "phrase" }];
  assert.deepEqual(PosSet.ofReadings(readings).tags, PosSet.ofLexemaPos(["verb", "noun"]).tags);
  assert.ok(PosSet.ofReadings([]).isEmpty);
});

test("a reading fits a tag exactly by its own tag, widely by one the wide map adds, else not at all", () => {
  assert.equal(fitOf("article", "DET"), "exact");
  assert.equal(fitOf("pron", "PRON"), "exact");
  assert.equal(fitOf("pron", "DET"), "wide");
  assert.equal(fitOf("verb", "AUX"), "exact");
  assert.equal(fitOf("adj", "NUM"), "wide");
  assert.equal(fitOf("noun", "VERB"), "none");
  assert.equal(fitOf("phrase", "NOUN"), "none");
});
