// Ported from lisvo `app/lib/tagger/taggerTokens.test.ts` at `6a9e242`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Passage } from "../src/tap/sentence.js";
import { TaggerTokens, type TaggerToken } from "../src/tagger/taggerTokens.js";

// lisvo's stories are not copied into this public repo (lisvo has no LICENSE; Lexema
// PM, PLAN sign-off item 3), so these walks read short texts written for this test,
// with the same kinds of words: elisions, clitics, hyphens, numbers, abbreviations,
// quotes and brackets.
const stories = [
  {
    title: "Al mercato",
    text: "Stamattina Giulia è andata al mercato con l’amica. «Quanto costa il sale?» ha chiesto. Il venditore, un uomo di 1.000 parole, le ha risposto: “Due euro, signora.” Poi sono tornate a casa, ecc.",
  },
  {
    title: "La lettera",
    text: "Caro Marco, ti scrivo dall'ufficio della S.p.A. di Milano (sede nord-atlantica). Dammelo pure domani, se vuoi; c'erano 2,5 metri di neve e l'acqua era gelata... Prendila e portala qui!",
  },
  {
    title: "Il viaggio",
    text: "Nel 2021-2027 il treno partirà alle 8. Mi sono accorta che lui sale le scale in fretta: dice che non vede l'ora di arrivare. «Andiamocene», ha detto lei, e se ne sono andati insieme.",
  },
];

/** Each tagger token as `[form, the Passage word or punctuation piece it comes from]`. */
const tokensOf = (text: string) => TaggerTokens.of(Passage.of(text)).tokens.map((token) => [token.form, sourceText(token)]);

const sourceText = (token: TaggerToken) => (token.from.kind === "word" ? token.from.word.text : token.from.piece.text);

/** The tokens of one word of `text`, by how it is written there. */
const wordOf = (text: string, written: string) => {
  const passage = Passage.of(text);
  const word = passage.words.find((w) => w.text === written);
  assert.ok(word, `no “${written}”`);
  return TaggerTokens.of(passage).forWord(word.at);
};

test("a curly apostrophe reads as an apostrophe, never as punctuation", () => {
  assert.deepEqual(tokensOf("Il ministro dell’Economia e l’utente."), [
    ["Il", "Il"],
    ["ministro", "ministro"],
    ["di", "dell’Economia"],
    ["l'", "dell’Economia"],
    ["Economia", "dell’Economia"],
    ["e", "e"],
    ["l'", "l’utente"],
    ["utente", "l’utente"],
    [".", "."],
  ]);
});

test("an elided word splits off at its apostrophe", () => {
  assert.deepEqual(tokensOf("c'erano l'acqua e un'alterazione"), [
    ["c'", "c'erano"],
    ["erano", "c'erano"],
    ["l'", "l'acqua"],
    ["acqua", "l'acqua"],
    ["e", "e"],
    ["un'", "un'alterazione"],
    ["alterazione", "un'alterazione"],
  ]);
});

test("an elided articulated preposition is a preposition, an article and the word", () => {
  assert.deepEqual(tokensOf("dell'IPCC nell'atmosfera all'aumento dall'AGCM sull'isola"), [
    ["di", "dell'IPCC"],
    ["l'", "dell'IPCC"],
    ["IPCC", "dell'IPCC"],
    ["in", "nell'atmosfera"],
    ["l'", "nell'atmosfera"],
    ["atmosfera", "nell'atmosfera"],
    ["a", "all'aumento"],
    ["l'", "all'aumento"],
    ["aumento", "all'aumento"],
    ["da", "dall'AGCM"],
    ["l'", "dall'AGCM"],
    ["AGCM", "dall'AGCM"],
    ["su", "sull'isola"],
    ["l'", "sull'isola"],
    ["isola", "sull'isola"],
  ]);
});

test("an articulated preposition is a preposition and an article, its first letter's case kept", () => {
  assert.deepEqual(tokensOf("al della Negli col"), [
    ["a", "al"],
    ["il", "al"],
    ["di", "della"],
    ["la", "della"],
    ["In", "Negli"],
    ["gli", "Negli"],
    ["con", "col"],
    ["il", "col"],
  ]);
});

test("an abbreviation keeps its periods, before a space or a closing bracket", () => {
  assert.deepEqual(tokensOf("delibera n. 42, artt. 20 (gelo, ecc.)"), [
    ["delibera", "delibera"],
    ["n.", "n"],
    ["42", "42,"],
    [",", "42,"],
    ["artt.", "artt"],
    ["20", "20"],
    ["(", "("],
    ["gelo", "gelo"],
    [",", ","],
    ["ecc.", "ecc"],
    [")", ".)"],
  ]);
});

test("S.p.A. is one tagger token, and each of its Passage words is merged into it", () => {
  const text = "Autostrade S.p.A. paga";
  assert.deepEqual(tokensOf(text), [
    ["Autostrade", "Autostrade"],
    ["S.p.A.", "S"],
    ["paga", "paga"],
  ]);
  for (const written of ["S", "p", "A"]) {
    const word = wordOf(text, written);
    assert.equal(word?.kind, "merged");
    assert.deepEqual(word.tokens.map((t) => t.form), ["S.p.A."]);
  }
  assert.equal(wordOf(text, "paga")?.kind, "whole");
});

test("a decimal and a number with a space between its thousands are one token each", () => {
  assert.deepEqual(tokensOf("2,5 e 1,7 milioni: 1 103 specie"), [
    ["2,5", "2,5"],
    ["e", "e"],
    ["1,7", "1,7"],
    ["milioni", "milioni"],
    [":", ":"],
    ["1 103", "1"],
    ["specie", "specie"],
  ]);
});

test("a verb with clitic pronouns is the verb and each pronoun", () => {
  assert.deepEqual(tokensOf("Passami il sale. Prendila e portala qui. Dammelo!"), [
    ["Passa", "Passami"],
    ["mi", "Passami"],
    ["il", "il"],
    ["sale", "sale"],
    [".", "."],
    ["Prendi", "Prendila"],
    ["la", "Prendila"],
    ["e", "e"],
    ["porta", "portala"],
    ["la", "portala"],
    ["qui", "qui"],
    [".", "."],
    ["Dam", "Dammelo"],
    ["me", "Dammelo"],
    ["lo", "Dammelo"],
    ["!", "!"],
  ]);
});

test("a plain word that ends like a verb with a pronoun stays whole", () => {
  for (const [text, written] of [
    ["La scala è alta.", "scala"],
    ["Ci sono diversi rapporti.", "diversi"],
    ["Ci sono diversi rapporti.", "rapporti"],
    ["Gli ultimi anni.", "ultimi"],
    ["Il direttore generale.", "generale"],
  ]) {
    assert.equal(wordOf(text, written)?.kind, "whole", written);
  }
});

test("a name after a comma is one token, not an infinitive with a pronoun", () => {
  assert.deepEqual(
    tokensOf("presieduto dal Ministro, Giancarlo Giorgetti, e con la presenza").map(([form]) => form),
    ["presieduto", "da", "il", "Ministro", ",", "Giancarlo", "Giorgetti", ",", "e", "con", "la", "presenza"],
  );
});

test("a capitalised name that ends like an infinitive with a pronoun stays whole", () => {
  for (const [text, written] of [
    ["Il ministro, Giancarlo Giorgetti, ha parlato.", "Giancarlo"],
    ["Ho visto Giancarla e Piercarlo.", "Giancarla"],
    ["Ho visto Giancarla e Piercarlo.", "Piercarlo"],
    ["Ieri, Giancarla è partita.", "Giancarla"],
    ["Giancarlo Giorgetti ha detto.", "Giancarlo"],
    ["Fine. Piercarlo arriva.", "Piercarlo"],
  ]) {
    assert.equal(wordOf(text, written)?.kind, "whole", `${written} in “${text}”`);
  }
});

test("a lowercase noun that ends like an infinitive with a pronoun stays whole", () => {
  for (const [text, written] of [
    ["Basta con la ciarla.", "ciarla"],
    ["Le ciarle del paese.", "ciarle"],
    ["Ciarle e pettegolezzi.", "Ciarle"],
    ["Un chiurlo vola.", "chiurlo"],
  ]) {
    assert.equal(wordOf(text, written)?.kind, "whole", `${written} in “${text}”`);
  }
});

test("an infinitive with pronouns still splits, at a sentence's start and inside it", () => {
  for (const [text, written, forms] of [
    ["Voglio vederla.", "vederla", ["veder", "la"]],
    ["Vederla è bello.", "Vederla", ["Veder", "la"]],
    ["Devo portarle a casa.", "portarle", ["portar", "le"]],
    ["Puoi prenderli.", "prenderli", ["prender", "li"]],
    ["Devo farlo.", "farlo", ["far", "lo"]],
    ["Bisogna dargli ragione.", "dargli", ["dar", "gli"]],
    ["Devi condurlo qui.", "condurlo", ["condur", "lo"]],
    ["Vado a cercarlo.", "cercarlo", ["cercar", "lo"]],
    ["Non posso toccarla.", "toccarla", ["toccar", "la"]],
    ["Voglio darglielo.", "darglielo", ["dar", "glie", "lo"]],
    ["Devi portarmelo.", "portarmelo", ["portar", "me", "lo"]],
  ] as const) {
    const word = wordOf(text, written);
    assert.equal(word?.kind, "split", `${written} in “${text}”`);
    assert.deepEqual(word.tokens.map((t) => t.form), forms, written);
  }
});

test("a word after a colon, an opening quote or a closed sentence opens a sentence", () => {
  for (const [text, written] of [
    ["Disse: Vederla è bello.", "Vederla"],
    ["Disse «Vederla è bello».", "Vederla"],
    ["(Fine.) Vederla è bello.", "Vederla"],
  ]) {
    assert.equal(wordOf(text, written)?.kind, "split", `${written} in “${text}”`);
  }
});

test("a word that yields more than one tagger token is reported as split", () => {
  const word = wordOf("Una storia della nonna.", "della");
  assert.equal(word?.kind, "split");
  assert.deepEqual(word.tokens.map((t) => t.form), ["di", "la"]);
  assert.equal(wordOf("Una storia della nonna.", "storia")?.kind, "whole");
});

for (const story of stories) {
  test(`every tagger token of “${story.title}” comes from one Passage word or punctuation piece, and every word has a token`, () => {
    const passage = Passage.of(story.text);
    const tagged = TaggerTokens.of(passage);
    const pieces = passage.chunks.flatMap((chunk, c) => chunk.map((piece, p) => ({ ...piece, chunk: c, piece: p })));
    tagged.tokens.forEach((token, i) => {
      assert.equal(token.at, i);
      if (token.from.kind === "word") {
        assert.equal(passage.words[token.from.word.at], token.from.word, token.form);
      } else {
        const { chunk, piece, text } = token.from.piece;
        const found = pieces.find((p) => p.chunk === chunk && p.piece === piece);
        assert.ok(found && !found.word && found.text === text, token.form);
      }
    });
    assert.equal(tagged.words.length, passage.words.length);
    passage.words.forEach((word) => {
      const own = tagged.forWord(word.at);
      assert.equal(own?.word, word);
      const tokens = own.kind === "whole" ? [own.token] : own.tokens;
      assert.ok(tokens.length > 0, word.text);
      for (const token of tokens) assert.equal(tagged.tokens[token.at], token);
    });
  });
}

/** Each sentence's tagger token forms, joined by spaces. */
const sentencesOf = (text: string) =>
  TaggerTokens.of(Passage.of(text)).sentences().map((sentence) => sentence.map((token) => token.form).join(" "));

test("a sentence ends after its closing mark and any quote or bracket that closes with it", () => {
  assert.deepEqual(sentencesOf("Sei ancora qui? Sì! «Va bene.» Poi (forse.) andiamo; dopo... basta"), [
    "Sei ancora qui ?",
    "Sì !",
    "« Va bene . »",
    "Poi ( forse . )",
    "andiamo ;",
    "dopo ...",
    "basta",
  ]);
});

test("an abbreviation's period does not end a sentence", () => {
  assert.deepEqual(sentencesOf("Le delibere n. 42 e artt. 20, ecc. sono qui."), ["Le delibere n. 42 e artt. 20 , ecc. sono qui ."]);
});

test("a passage's sentences hold every tagger token once, in order", () => {
  const tagged = TaggerTokens.of(Passage.of(stories[2].text));
  assert.deepEqual(tagged.sentences().flat(), tagged.tokens);
});
