// No request path imports a model or an AI client (lexema-tap-p1 acceptance
// criterion; ADR 0036: no model, paid API or metered AI service in a request).
// It walks every static and dynamic import from the Worker's entry,
// web/worker/index.ts, with TypeScript's own pre-processor, and fails on an AI
// SDK, a meaning-writing client of src/englishMeaning/, a JSON or model asset
// other than the bakkal model, an `ai` or `vectorize` binding in
// web/wrangler.jsonc, or text that calls one.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = "web/worker/index.ts";

/** Packages that are, or call, a model or an AI service. */
const AI_PACKAGES = [
  /^@anthropic-ai\//,
  /^openai(\/|$)/,
  /^@google\/genai(\/|$)/,
  /^ai(\/|$)/,
  /^@ai-sdk\//,
  /^@cloudflare\/ai(\/|$)/,
  /^workers-ai-provider(\/|$)/,
  /^@huggingface\//,
  /^onnxruntime/,
  /^@xenova\//,
  /^@tensorflow\//,
];

/** Files of the repo that call a model API. */
const AI_CLIENT_FILES = new Set(["src/englishMeaning/meaningRequest.ts", "src/englishMeaning/meaningBatch.ts"]);

/** The one model asset a request may load: the bakkal tagger. */
const ALLOWED_ASSETS = new Set(["src/tagger/models/it.json"]);

/** Text that reaches Workers AI or Vectorize. */
const AI_CALLS = [/\benv\.AI\b/, /\.AI\.run\(/, /\bVectorize\b/];

/** web/tsconfig.json's aliases: `@lexema/<folder>/*` is src/<folder>/*, `@/*` is web/*. */
function aliased(specifier: string): string | undefined {
  const lexema = /^@lexema\/([^/]+)\/(.+)$/.exec(specifier);
  if (lexema !== null) return `src/${lexema[1]}/${lexema[2]}`;
  if (specifier.startsWith("@/")) return `web/${specifier.slice(2)}`;
  return undefined;
}

/** A specifier as a repo file (source or asset), or the package it names. */
function resolved(file: string, written: string): { file: string } | { package: string } | undefined {
  // A query (Vite's `?raw`) names the same file.
  const specifier = written.replace(/\?[a-z]+$/, "");
  const base = aliased(specifier) ?? (specifier.startsWith(".") ? normalize(join(dirname(file), specifier)) : undefined);
  if (base === undefined) return specifier.startsWith("node:") || specifier.startsWith("cloudflare:") ? undefined : { package: specifier };
  if (/\.(json|bin|onnx|txt)$/.test(base)) return { file: base };
  const stem = base.replace(/\.(js|jsx|ts|tsx|mjs)$/, "");
  const found = [`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`, base].find((path) => existsSync(join(REPO, path)));
  return found === undefined ? undefined : { file: found };
}

export interface ImportGraph {
  files: Set<string>;
  packages: Map<string, string>;
  assets: Map<string, string>;
}

/** Every module reached from `entry`, read through `source`. */
export function importGraph(entry: string, source: (file: string) => string): ImportGraph {
  const graph: ImportGraph = { files: new Set([entry]), packages: new Map(), assets: new Map() };
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const info = ts.preProcessFile(source(file), true, true);
    for (const { fileName } of info.importedFiles) {
      const target = resolved(file, fileName);
      if (target === undefined) continue;
      if ("package" in target) {
        if (!graph.packages.has(target.package)) graph.packages.set(target.package, file);
      } else if (!/\.(tsx?|mjs|js)$/.test(target.file)) {
        if (!graph.assets.has(target.file)) graph.assets.set(target.file, file);
      } else if (!graph.files.has(target.file)) {
        graph.files.add(target.file);
        queue.push(target.file);
      }
    }
  }
  return graph;
}

/** What the graph reaches that it must not: each with the file that reached it. */
export function offencesOf(graph: ImportGraph, source: (file: string) => string): string[] {
  const offences: string[] = [];
  for (const [name, by] of graph.packages) if (AI_PACKAGES.some((pattern) => pattern.test(name))) offences.push(`${by} imports ${name}`);
  for (const file of graph.files) if (AI_CLIENT_FILES.has(file)) offences.push(`${file} is reached`);
  for (const [asset, by] of graph.assets) if (!ALLOWED_ASSETS.has(asset)) offences.push(`${by} loads ${asset}`);
  for (const file of graph.files) {
    const text = source(file);
    for (const pattern of AI_CALLS) if (pattern.test(text)) offences.push(`${file} names ${pattern.source}`);
  }
  return offences;
}

const fromDisk = (file: string): string => readFileSync(join(REPO, file), "utf8");

test("request path imports no model or AI client", () => {
  const graph = importGraph(ENTRY, fromDisk);
  assert.ok(graph.files.has("web/worker/api/tapAnswer.ts"), "the walk never reached the tap");
  assert.ok(graph.files.has("src/tap/r0.ts"), "the walk never reached the ranker");
  assert.ok(graph.files.has("src/tagger/italian.ts"), "the walk never reached the tagger");
  assert.ok(graph.assets.has("src/tagger/models/it.json"), "the walk never reached the model's dynamic import");
  assert.deepEqual(offencesOf(graph, fromDisk), []);
});

test("the Worker declares no Workers AI or Vectorize binding", () => {
  const config = fromDisk("web/wrangler.jsonc");
  assert.doesNotMatch(config, /"ai"\s*:/);
  assert.doesNotMatch(config, /"vectorize"\s*:/);
});

test("the check reds a request path that imports an AI SDK, a meaning client, another asset or Workers AI", () => {
  const files: Record<string, string> = {
    "web/worker/index.ts": 'import "./a.ts"; const m = await import("../../src/englishMeaning/meaningRequest.ts");',
    "web/worker/a.ts": 'import Anthropic from "@anthropic-ai/sdk"; import data from "./weights.onnx"; export const x = (env: any) => env.AI.run("m");',
    "src/englishMeaning/meaningRequest.ts": "export {};",
  };
  const source = (file: string) => files[file] ?? "";
  const graph: ImportGraph = { files: new Set(Object.keys(files)), packages: new Map([["@anthropic-ai/sdk", "web/worker/a.ts"]]), assets: new Map([["web/worker/weights.onnx", "web/worker/a.ts"]]) };
  const offences = offencesOf(graph, source);
  assert.ok(offences.some((offence) => offence.includes("@anthropic-ai/sdk")), offences.join("; "));
  assert.ok(offences.some((offence) => offence.includes("meaningRequest.ts is reached")), offences.join("; "));
  assert.ok(offences.some((offence) => offence.includes("weights.onnx")), offences.join("; "));
  assert.ok(offences.some((offence) => offence.includes("env\\.AI")), offences.join("; "));
  // And the walk itself finds a dynamic import and a package.
  const walked = ts.preProcessFile(files["web/worker/index.ts"], true, true).importedFiles.map((each) => each.fileName);
  assert.deepEqual(walked, ["./a.ts", "../../src/englishMeaning/meaningRequest.ts"]);
  assert.equal(relative(REPO, join(REPO, ENTRY)), ENTRY);
});
