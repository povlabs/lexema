// The ported tagger tags as lisvo's own does (PLAN "Tagger parity"). The fixture
// is written by `pnpm tap:tags` from lisvo's tagger at 6a9e242: each sentence's
// tagger forms, the Lexema pos codes the server reads for each, and lisvo's
// tags. Only sentences whose text may be committed are in it (Lexema's own,
// public domain, CC BY with credit); the run over lisvo's own sentences is
// local, `pnpm tap:tags --check`.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { italianTagger } from "../src/tagger/italian.js";
import { PosSet } from "../src/tagger/upos.js";

interface ParityRow {
  id: string;
  forms: string[];
  pos: string[][];
  tags: string[];
}

const rows = (await readFile(new URL("../src/bench/tap/lisvoTags.jsonl", import.meta.url), "utf8"))
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as ParityRow);

test("The fixture holds enough sentences to mean something", () => {
  assert.ok(rows.length >= 30, `only ${rows.length} sentences`);
  for (const row of rows) assert.equal(row.forms.length, row.tags.length, row.id);
});

test("The port tags every fixture sentence exactly as lisvo's tagger did", async () => {
  const tagger = await italianTagger();
  const differ = rows.filter((row) => {
    const ours = tagger.tag(row.forms.map((form, at) => ({ form, pos: PosSet.ofLexemaPos(row.pos[at]) })));
    return JSON.stringify(ours) !== JSON.stringify(row.tags);
  });
  assert.deepEqual(differ.map((row) => row.id), []);
});
