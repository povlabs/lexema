// The bakkal Italian model (src/tagger/models/it.json, README beside it), for
// `/v1/tap`'s ranker R0. The model is loaded lazily, on a Worker's first tap: in
// the Worker, Vite imports the file's bytes as text (`?raw`) through a dynamic
// import, so it sits in a chunk of its own evaluated only then, and the text is
// `JSON.parse`d on first use. It is never parsed in the Worker's global scope,
// where startup CPU is capped (reports/2026-10-21-worker-startup-cpu.md,
// web/test/startupWork.test.ts). Vite's own JSON transform refuses this file
// (rolldown: "unexpected end of hex escape"), and text keeps the bytes exact.
// Under plain Node (tests, the bench), the file is read from disk. Either way
// it is read once per isolate.
//
// The file's SHA-256 is checked in tests and CI only (test/taggerModel.test.ts),
// not in the request path (Lexema PM, PLAN sign-off item 5).

import { ModelFile } from "./modelFile.js";
import type { Tagger } from "./tagger.js";

/** The SHA-256 of models/it.json, as bakkal's README states it. */
export const BAKKAL_IT_SHA256 = "55ed305a4825d0db64554b4c8d337ba8a30a051a2e8e34d0cd3c5c27ca9484e3";

/** Where the model file sits, from the repository root. */
export const BAKKAL_IT_PATH = "src/tagger/models/it.json";

/** The model file's text: bundled as a string by Vite, read from disk under Node. */
async function modelText(): Promise<string> {
  if ((import.meta as { env?: unknown }).env !== undefined) return (await import("./models/it.json?raw")).default;
  const { readFile } = await import("node:fs/promises");
  return readFile(new URL("./models/it.json", import.meta.url), "utf8");
}

let italian: Promise<Tagger> | undefined;

/** Whether this isolate has loaded the model yet. */
export const italianTaggerLoaded = (): boolean => italian !== undefined;

/** The tagger of models/it.json, loaded on first use and kept for the isolate. */
export function italianTagger(): Promise<Tagger> {
  italian ??= modelText().then(
    (text) => ModelFile.read(text).tagger,
    (failure: unknown) => {
      italian = undefined;
      throw failure;
    },
  );
  return italian;
}
