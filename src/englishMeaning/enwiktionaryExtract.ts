// The pinned Kaikki extract of English Wiktionary's Italian entries that
// rule `enwiktionary-meaning/v1` reads (ADR 0038, #933). Kaikki overwrites
// its URL in place and publishes no checksum, so the job never reads the live
// URL: it reads the archived copy in `povlabs/lexema-data`, a gzip of the
// exact bytes downloaded, and holds both the archive and the bytes inside it
// to the checksums below before it uses a line. A newer extract is a new pin,
// with its own checksums and counts, never a silent refresh.

import { createReadStream } from "node:fs";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { type DataFetcher, lexemaDataFetcher, sha256Of } from "../deploy/dataFiles.js";
import { SOURCE_CACHE_ROOT } from "../source/sourceCache.js";

/** What is known about one extract, beyond its bytes. */
export interface ExtractPin {
  /** Where Kaikki publishes the file; it is never fetched from here by the job. */
  readonly sourceUrl: string;
  /** The day Kaikki built the file, and the enwiktionary dump it was built from. */
  readonly builtOn: string;
  readonly dump: string;
  /** The HTTP `Last-Modified` of the download, ISO-8601 UTC. */
  readonly lastModified: string;
  /** Lower-case hex SHA-256 of the extract's bytes, as Kaikki served them. */
  readonly sha256: string;
  readonly bytes: number;
  /** Its lines: one JSON record each. */
  readonly records: number;
  /** The archived copy: its path in `povlabs/lexema-data`, and the gzip's own SHA-256 and size. */
  readonly archive: { readonly path: string; readonly sha256: string; readonly bytes: number };
}

/**
 * The pin ADR 0038 names: built 2026-10-30 from the enwiktionary dump dated
 * 2026-10-01 (kaikki.org/dictionary/Italian/, read 2026-12-02), downloaded
 * 2026-12-02 and compressed with `gzip -9 -n`.
 */
export const ENWIKTIONARY_EXTRACT: ExtractPin = {
  sourceUrl: "https://kaikki.org/dictionary/Italian/kaikki.org-dictionary-Italian.jsonl",
  builtOn: "2026-10-30",
  dump: "enwiktionary-20261001",
  lastModified: "2026-10-30T22:55:06Z",
  sha256: "f112deb9747b7f33f4247da4999dfba0aa739bb4aaff9dd42fdf0615918a9c11",
  bytes: 779_439_733,
  records: 624_122,
  archive: {
    path: "source/enwiktionary-it-f112deb9.jsonl.gz",
    sha256: "caf7d3341a589fa03117bc2453c13f92667b2ac2f0af901b06942fb239751bdd",
    bytes: 64_291_832,
  },
};

/** Why the archive at `at` is not the pinned one, or null when it is. */
export async function archiveRefusal(pin: ExtractPin, at: string): Promise<string | null> {
  const sha = await sha256Of(at);
  return sha === pin.archive.sha256 ? null : `${at} has SHA-256 ${sha}, not the pinned ${pin.archive.sha256}`;
}

/**
 * The checked path of the pinned archive in the local source cache, fetched
 * from `povlabs/lexema-data` on first use, or `given` when a path is named.
 * A file that fails its check is refused and never read.
 */
export async function extractArchive(
  pin: ExtractPin = ENWIKTIONARY_EXTRACT,
  { given, root = resolve(SOURCE_CACHE_ROOT), fetcher = lexemaDataFetcher() }: { given?: string; root?: string; fetcher?: DataFetcher } = {},
): Promise<string> {
  const at = given === undefined ? join(root, pin.archive.path) : resolve(given);
  const present = await access(at).then(() => true, () => false);
  if (present || given !== undefined) {
    const reason = await archiveRefusal(pin, at);
    if (reason !== null) throw new Error(`${reason}; the extract is refused`);
    return at;
  }
  await mkdir(dirname(at), { recursive: true });
  const partial = `${at}.partial-${process.pid}`;
  try {
    await fetcher(pin.archive.path, partial);
    const reason = await archiveRefusal(pin, partial);
    if (reason !== null) throw new Error(`${reason}; the extract is refused`);
    await rename(partial, at);
    return at;
  } finally {
    await rm(partial, { force: true });
  }
}

/**
 * Each record of the archive at `path`, parsed, in file order. When the last
 * line is read, the bytes read are held to the pin's SHA-256, size and line
 * count; a mismatch throws, so a caller that keeps what it read only after the
 * loop ends never keeps a line of the wrong file.
 */
export async function* extractRecords(path: string, pin: ExtractPin = ENWIKTIONARY_EXTRACT): AsyncGenerator<unknown> {
  const hash = createHash("sha256");
  let bytes = 0;
  let lines = 0;
  const gunzip = createReadStream(path).pipe(createGunzip());
  gunzip.on("data", (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  for await (const line of createInterface({ input: gunzip, crlfDelay: Infinity })) {
    if (line === "") continue;
    lines += 1;
    yield JSON.parse(line) as unknown;
  }
  const sha = hash.digest("hex");
  if (sha !== pin.sha256 || bytes !== pin.bytes || lines !== pin.records) {
    throw new Error(`the extract read ${bytes} bytes and ${lines} lines with SHA-256 ${sha}, not the pinned ${pin.bytes} bytes, ${pin.records} lines and ${pin.sha256}`);
  }
}
