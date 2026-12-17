// What `POST /v1/tap` reads from its body (web/worker/api/tapRequest.ts): UTF-16
// offsets, the word check, and the modes not built yet.

import assert from "node:assert/strict";
import test from "node:test";
import { MAX_SENTENCE_LENGTH, readTap } from "@/worker/api/tapRequest.ts";

const it = { source: "it", gloss: "it" };

/** The word a body reads as, or the refusal's code. */
const readsAs = (body: unknown): string => {
  const reading = readTap(body);
  return reading.ok ? reading.request.tapped.text : `refused:${reading.code}`;
};

test("an offset after an emoji counts its two UTF-16 code units", () => {
  const sentence = "😀 Ho preso un caffè.";
  assert.equal("😀".length, 2);
  assert.equal(readsAs({ sentence, offset: 3, ...it }), "Ho");
  assert.equal(readsAs({ sentence, offset: 6, ...it }), "preso");
  // Offset 1 falls between the emoji's two halves.
  const inside = readTap({ sentence, offset: 1, ...it });
  assert.ok(!inside.ok && inside.code === "invalid_body" && /surrogate/.test(inside.message));
});

test("an offset after accented text counts each accented letter once", () => {
  const sentence = "Perché è andata via?";
  assert.equal(readsAs({ sentence, offset: 9, ...it }), "andata");
  assert.equal(readsAs({ sentence, offset: 7, ...it }), "è");
  // The same text decomposed (NFD) is longer in UTF-16, and its offsets count that.
  const nfd = sentence.normalize("NFD");
  assert.equal(readsAs({ sentence: nfd, offset: nfd.indexOf("andata"), ...it }), "andata");
});

test("an offset mid-word, on a space or past the end is refused", () => {
  const sentence = "Ho preso un caffè.";
  for (const offset of [4, 2, sentence.length, -1, 1.5]) assert.equal(readsAs({ sentence, offset, ...it }), "refused:invalid_body", String(offset));
});

test("word is checked against the word at offset, after NFC and case folding", () => {
  const sentence = "Perché è andata via?";
  assert.equal(readsAs({ sentence, offset: 0, word: "perché", ...it }), "Perché");
  assert.equal(readsAs({ sentence, offset: 0, word: "Perche\u0301", ...it }), "Perché");
  assert.equal(readsAs({ sentence, offset: 0, word: "perche", ...it }), "refused:invalid_body");
  assert.equal(readsAs({ sentence, offset: 9, word: "andato", ...it }), "refused:invalid_body");
  const apostrophe = "Dov’è l’acqua?";
  assert.equal(readsAs({ sentence: apostrophe, offset: 0, word: "dov'è", ...it }), "Dov’è");
});

test("gloss en and source en are not built yet: unsupported_mode", () => {
  const sentence = "Ho preso un caffè.";
  for (const mode of [{ source: "it", gloss: "en" }, { source: "en", gloss: "en" }, { source: "en", gloss: "it" }]) {
    const reading = readTap({ sentence, offset: 0, ...mode });
    assert.ok(!reading.ok && reading.code === "unsupported_mode" && /not built yet/.test(reading.message), JSON.stringify(mode));
  }
  assert.equal(readsAs({ sentence, offset: 0, source: "fr", gloss: "it" }), "refused:invalid_body");
});

test("missing fields and wrong types are refused", () => {
  const sentence = "Ho preso un caffè.";
  for (const body of [
    null,
    [],
    "Ho",
    {},
    { offset: 0, ...it },
    { sentence: "", offset: 0, ...it },
    { sentence: "   ", offset: 0, ...it },
    { sentence, ...it },
    { sentence, offset: "0", ...it },
    { sentence, offset: 0 },
    { sentence, offset: 0, source: "it" },
    { sentence, offset: 0, word: 3, ...it },
    { sentence, offset: 0, all: "yes", ...it },
    { sentence: "a ".repeat(MAX_SENTENCE_LENGTH), offset: 0, ...it },
  ]) {
    assert.equal(readsAs(body), "refused:invalid_body", JSON.stringify(body)?.slice(0, 60));
  }
});

test("all is read as asked, and false when absent", () => {
  const sentence = "Ho preso un caffè.";
  const asked = readTap({ sentence, offset: 0, all: true, ...it });
  const absent = readTap({ sentence, offset: 0, ...it });
  assert.ok(asked.ok && asked.request.all === true);
  assert.ok(absent.ok && absent.request.all === false);
});
