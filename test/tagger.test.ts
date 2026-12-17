// Ported from lisvo `app/lib/tagger/tagger.test.ts` at `6a9e242`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LexiconToken } from "../src/tagger/features.js";
import { Tagger, type TaggedToken, type TrainingToken } from "../src/tagger/tagger.js";
import { isUpos, PosSet } from "../src/tagger/upos.js";

/** A tiny hand-made lexicon: lower-case form to Lexema `pos` codes. */
const LEXICON: Record<string, string[]> = {
  il: ["article"], la: ["article", "pron"], i: ["article"], le: ["article", "pron"], un: ["article"], una: ["article"],
  cane: ["noun"], gatto: ["noun"], casa: ["noun"], libro: ["noun"], pane: ["noun"], ragazza: ["noun"], ragazzo: ["noun"],
  porta: ["noun", "verb"], mangia: ["verb"], legge: ["noun", "verb"], corre: ["verb"], vede: ["verb"], dorme: ["verb"],
  compra: ["verb"], apre: ["verb"], è: ["verb"], ha: ["verb"], aperta: ["adj", "verb"], grande: ["adj"], rosso: ["adj"],
  bella: ["adj"], piccolo: ["adj"], nuovo: ["adj"], e: ["conj"], ma: ["conj"], in: ["prep"], a: ["prep"], di: ["prep"],
  lei: ["pron"], lui: ["pron"], marco: ["name"], anna: ["name"], roma: ["name"], oggi: ["adv"], molto: ["adv", "adj", "pron"],
  sempre: ["adv"], bene: ["adv", "noun"],
};

const posOf = (form: string) => PosSet.ofLexemaPos(LEXICON[form.toLowerCase()] ?? []);

/** `Il/DET cane/NOUN` as tagged tokens, each with its lexicon set. */
function sentence(text: string): TaggedToken[] {
  return text.split(" ").map((pair) => {
    const cut = pair.lastIndexOf("/");
    const [form, tag] = [pair.slice(0, cut), pair.slice(cut + 1)];
    assert.ok(isUpos(tag), `${tag} is not a UPOS tag`);
    return { form, pos: posOf(form), tag };
  });
}

const FIXTURE = [
  "Il/DET cane/NOUN corre/VERB in/ADP casa/NOUN ./PUNCT",
  "La/DET ragazza/NOUN legge/VERB un/DET libro/NOUN ./PUNCT",
  "Marco/PROPN mangia/VERB il/DET pane/NOUN ./PUNCT",
  "La/DET porta/NOUN è/AUX aperta/ADJ ./PUNCT",
  "Lei/PRON porta/VERB il/DET pane/NOUN a/ADP Roma/PROPN ./PUNCT",
  "Il/DET gatto/NOUN dorme/VERB sempre/ADV ./PUNCT",
  "Anna/PROPN apre/VERB la/DET porta/NOUN ./PUNCT",
  "Il/DET ragazzo/NOUN vede/VERB la/DET casa/NOUN grande/ADJ ./PUNCT",
  "Lui/PRON la/PRON vede/VERB oggi/ADV ./PUNCT",
  "La/DET legge/NOUN è/AUX nuova/ADJ ./PUNCT",
  "Il/DET gatto/NOUN rosso/ADJ mangia/VERB molto/ADV ./PUNCT",
  "Marco/PROPN e/CCONJ Anna/PROPN comprano/VERB una/DET casa/NOUN ./PUNCT",
  "Il/DET libro/NOUN di/ADP Marco/PROPN è/AUX piccolo/ADJ ./PUNCT",
  "Lei/PRON legge/VERB bene/ADV ma/CCONJ dorme/VERB poco/ADV ./PUNCT",
  "Il/DET cane/NOUN ha/AUX mangiato/VERB il/DET pane/NOUN ./PUNCT",
  "Una/DET ragazza/NOUN bella/ADJ compra/VERB un/DET libro/NOUN nuovo/ADJ ./PUNCT",
].map(sentence);

const forms = (tagged: readonly TaggedToken[]): LexiconToken[] => tagged.map(({ form, pos }) => ({ form, pos }));

test("a model trained, saved and loaded tags each fixture sentence as the trained one does", () => {
  const trained = Tagger.train(FIXTURE, { seed: 7 });
  const loaded = Tagger.load(trained.serialise());
  for (const tagged of FIXTURE) assert.deepEqual(loaded.tag(forms(tagged)), trained.tag(forms(tagged)));
  assert.equal(loaded.serialise(), trained.serialise());
});

test("a word past the tag-dictionary thresholds is saved in the model file and tagged alike after loading", () => {
  const nouns = ["cane", "gatto", "libro", "pane"];
  const verbs = ["corre", "dorme", "mangia", "vede", "apre"];
  const frequent = Array.from({ length: 20 }, (_, i) => [
    sentence(`Il/DET ${nouns[i % 4]}/NOUN ${verbs[i % 5]}/VERB ./PUNCT`),
    // "la" ends at 25 DET to 1 PRON, 96 %: often enough, but under the 97 % share.
    sentence(`La/DET ${nouns[i % 4]}/NOUN ${verbs[i % 5]}/VERB ./PUNCT`),
  ]).flat();
  const trained = Tagger.train([...FIXTURE, ...frequent], { seed: 5 });
  const file = JSON.parse(trained.serialise()) as { tagDictionary: Record<string, string> };
  assert.equal(file.tagDictionary.il, "DET");
  assert.equal(file.tagDictionary["."], "PUNCT");
  assert.equal(file.tagDictionary.la, undefined);
  const loaded = Tagger.load(trained.serialise());
  const tokens = forms(sentence("Il/DET libro/NOUN corre/VERB ./PUNCT"));
  assert.deepEqual(loaded.tag(tokens), trained.tag(tokens));
  assert.equal(loaded.tag(tokens)[0], "DET");
  for (const tagged of FIXTURE) assert.deepEqual(loaded.tag(forms(tagged)), trained.tag(forms(tagged)));
  assert.equal(loaded.serialise(), trained.serialise());
});

test("the trained model learns the fixture", () => {
  const tagger = Tagger.train(FIXTURE);
  for (const tagged of FIXTURE) assert.deepEqual(tagger.tag(forms(tagged)), tagged.map((t) => t.tag));
});

test("a token without a tag is context only: never a target, a class or a tag-dictionary entry", () => {
  // Only "porta" carries a tag; "La" and "." are read as context, 30 times over.
  const partly: TrainingToken[][] = Array.from({ length: 30 }, () =>
    forms(sentence("La/DET porta/NOUN ./PUNCT")).map((token) => ({ ...token, tag: token.form === "porta" ? "NOUN" : null })),
  );
  const file = JSON.parse(Tagger.train(partly).serialise()) as { classes: string[]; tagDictionary: Record<string, string> };
  assert.deepEqual(file.classes, ["NOUN"]);
  assert.deepEqual(file.tagDictionary, { porta: "NOUN" });
  // A sentence with no tag at all moves nothing, so it leaves the model as it was.
  const untagged = forms(sentence("Lei/PRON porta/VERB il/DET pane/NOUN ./PUNCT")).map((token) => ({ ...token, tag: null }));
  const before = Tagger.train(FIXTURE, { seed: 2, iterations: 1 }).serialise();
  assert.equal(Tagger.train([...FIXTURE, untagged], { seed: 2, iterations: 1 }).serialise(), before);
});

test("one seed always gives the same model file", () => {
  assert.equal(Tagger.train(FIXTURE, { seed: 3 }).serialise(), Tagger.train(FIXTURE, { seed: 3 }).serialise());
});

test("the model file keeps weights to three decimals", () => {
  const file = JSON.parse(Tagger.train(FIXTURE).serialise()) as { weights: Record<string, Record<string, number>> };
  const weights = Object.values(file.weights).flatMap((byTag) => Object.values(byTag));
  assert.ok(weights.length > 0);
  for (const weight of weights) assert.equal(Math.round(weight * 1000) / 1000, weight);
});

test("a lexicon signature changes the chosen tag of a word the fixture never had", () => {
  const tagger = Tagger.train(FIXTURE);
  const withPos = (codes: string[]): LexiconToken[] =>
    forms(sentence("Il/DET ragazzo/NOUN zorba/X ./PUNCT")).map((token) =>
      token.form === "zorba" ? { form: token.form, pos: PosSet.ofLexemaPos(codes) } : token,
    );
  assert.equal(tagger.tag(withPos(["verb"]))[2], "VERB");
  assert.equal(tagger.tag(withPos(["adj"]))[2], "ADJ");
});

test("a tag outside the token's set can still be chosen: the set is a feature, not a limit", () => {
  const tagger = Tagger.train(FIXTURE);
  const tokens = forms(sentence("Il/DET gatto/NOUN dorme/VERB ./PUNCT"));
  const wrongSet = tokens.map((token) => (token.form === "gatto" ? { form: "gatto", pos: PosSet.ofLexemaPos(["adv"]) } : token));
  assert.equal(tagger.tag(wrongSet)[1], "NOUN");
});

test("a model file in another format is refused", () => {
  assert.throws(() => Tagger.load(JSON.stringify({ format: "other" })), /not a lisvo-tagger\/2 model file/i);
  assert.throws(() => Tagger.load(JSON.stringify({ ...JSON.parse(Tagger.train(FIXTURE).serialise()), format: "lisvo-tagger/1" })), /not a lisvo-tagger\/2 model file/i);
  const file = JSON.parse(Tagger.train(FIXTURE).serialise());
  assert.throws(() => Tagger.load(JSON.stringify({ ...file, classes: ["NOUN", "NOPE"] })), /not UPOS tags/);
});
