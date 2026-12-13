// Ported from lisvo `app/lib/tagger/features.test.ts` at `6a9e242`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SENTENCE_START, SentenceContext } from "../src/tagger/features.js";
import { PosSet } from "../src/tagger/upos.js";

/** The `i shape` feature of each token of `forms`. */
function shapes(...forms: string[]): string[] {
  const context = new SentenceContext(forms.map((form) => ({ form, pos: PosSet.EMPTY })));
  return forms.map((_, i) =>
    context.features(i, ...SENTENCE_START).find((feature) => feature.startsWith("i shape "))!.slice("i shape ".length),
  );
}

test("a capital that opens a sentence is Cap-start, a capital mid-sentence is Cap", () => {
  assert.deepEqual(shapes("La", "vedo", "a", "Roma", "."), ["Cap-start", "low", "low", "Cap", "punct"]);
});

test("a capital after a list mark opens a list item: Cap-start", () => {
  assert.deepEqual(shapes("Regione", "Campania", "–", "Rimodulazione", "dell’", "Accordo"), [
    "Cap-start", "Cap", "punct", "Cap-start", "low", "Cap",
  ]);
  for (const mark of ["-", "—", "•", "*", ":", ";"]) assert.equal(shapes("vedi", mark, "Modifica")[2], "Cap-start", mark);
});

test("a word in capitals stays UPPER wherever it stands", () => {
  assert.deepEqual(shapes("CIPESS", "–", "FSC"), ["UPPER", "punct", "UPPER"]);
});
