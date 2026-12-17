// The bakkal model is the file bakkal publishes, byte for byte, and is credited
// under its licence (lexema-tap-p1; Lexema PM, PLAN sign-off item 5: the hash
// is checked here, in CI's `check` job, not in the request path).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { BAKKAL_IT_PATH, BAKKAL_IT_SHA256, italianTagger } from "../src/tagger/italian.js";
import { ModelFile } from "../src/tagger/modelFile.js";

test("the committed model file's SHA-256 is bakkal's", async () => {
  const bytes = await readFile(BAKKAL_IT_PATH);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), BAKKAL_IT_SHA256);
  assert.equal(BAKKAL_IT_SHA256, "55ed305a4825d0db64554b4c8d337ba8a30a051a2e8e34d0cd3c5c27ca9484e3");
});

test("the model's README credits bakkal, the licence and the hash", async () => {
  const readme = await readFile("src/tagger/models/README.md", "utf8");
  for (const needed of ["povlabs/bakkal", "CC BY-SA 4.0", "https://creativecommons.org/licenses/by-sa/4.0/", BAKKAL_IT_SHA256, "UD_Italian-MarkIT", "lisvo-tagger/2"]) {
    assert.ok(readme.includes(needed), needed);
  }
});

test("Git keeps the model's bytes: no line-ending or diff rewriting", async () => {
  const attributes = await readFile(".gitattributes", "utf8");
  assert.match(attributes, /^src\/tagger\/models\/it\.json -text -diff$/m);
});

test("the model reads as a lisvo-tagger/2 file and loads once per isolate", async () => {
  const file = ModelFile.read(await readFile(BAKKAL_IT_PATH, "utf8"));
  assert.equal(file.provenance.licence, "CC BY-SA 4.0");
  const first = italianTagger();
  assert.equal(italianTagger(), first);
  await first;
});
