// The archive and dump a declared change reads, fetched from
// `povlabs/lexema-data` and checked before anything is written (#456). An
// archive must have the SHA-256 its `ARCHIVE_FACTS` entry is keyed by, and a
// dump the size and SHA-1 `KNOWN_DUMPS` gives it; a file that does not is
// refused, so no plan is built from it and nothing is written.
//
// Where a file lives in `povlabs/lexema-data`, under `source/`:
// - the master's archive, `it-0c432803`: `source/it-extract.jsonl.gz`, as it
//   has always been kept;
// - any other release's archive: `source/<release id>.jsonl.gz`;
// - a dump: `source/<KNOWN_DUMPS file>`, such as
//   `source/itwiktionary-20260901-pages-articles.xml.bz2`.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { ARCHIVE_FACTS, PUBLISHED_ARCHIVE_SHA256, type ArchiveFactsCatalog } from "../source/archiveFacts.js";
import { type DumpIdentity, KNOWN_DUMPS, VerifiedDump } from "../source/wiktionaryDump.js";
import type { DeclaredChange, ReleaseId } from "../update/declaration.js";

/** The repository the deploy reads archives and dumps from. It is public, so no token is needed (#527). */
export const DATA_REPOSITORY = "povlabs/lexema-data";

/** The dumps by id, each with its file name. */
export type DumpCatalog = Readonly<Record<string, DumpIdentity & { readonly file: string }>>;

/** Why a change's files cannot be used: nothing was planned or written from them. */
export class DataRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join("\n"));
    this.name = "DataRefused";
  }
}

/** One archive a change reads: its release, the SHA-256 it must have, and its path in the data repository. */
export interface ArchiveFile {
  readonly releaseId: ReleaseId;
  readonly sha256: string;
  readonly path: string;
}

/** One dump a change reads: its id, the bytes it must be, and its path in the data repository. */
export interface DumpFile {
  readonly id: string;
  readonly identity: DumpIdentity;
  readonly path: string;
}

/** The files one change reads, or none. */
export interface ChangeFiles {
  readonly archive: ArchiveFile;
  readonly dump: DumpFile;
}

/** Where the archive of `releaseId`, with this SHA-256, lives in the data repository. */
export const archivePath = (releaseId: ReleaseId, sha256: string): string =>
  sha256 === PUBLISHED_ARCHIVE_SHA256 ? "source/it-extract.jsonl.gz" : `source/${releaseId}.jsonl.gz`;

/** Where a dump of this file name lives in the data repository. */
export const dumpPath = (file: string): string => `source/${file}`;

/** A change that reads an archive and a dump from the data repository. */
export type DataReadingChange = Extract<DeclaredChange, { command: "update:auto" | "hide:records" | "normalize:source-text" | "load:page-entries" | "load:recovered-definitions" }>;

/** Whether `change` reads an archive and a dump, the ones `filesFor` names. */
export const readsDataFiles = (change: DeclaredChange): change is DataReadingChange =>
  change.command === "update:auto" ||
  change.command === "hide:records" ||
  change.command === "normalize:source-text" ||
  change.command === "load:page-entries" ||
  change.command === "load:recovered-definitions";

/**
 * The archive and dump `change` reads, from the catalogs: `update:auto` reads
 * its feed release; `hide:records`, `normalize:source-text`,
 * `load:page-entries` and `load:recovered-definitions` the master's archive,
 * each with the dump it was built from. `update:upgrade`, `correct:records`,
 * `load:names`, `load:wikidata-words` and `load:english-meanings` read none.
 */
export function filesFor(
  change: DeclaredChange,
  catalog: ArchiveFactsCatalog = ARCHIVE_FACTS,
  dumps: DumpCatalog = KNOWN_DUMPS,
): ChangeFiles | null {
  switch (change.command) {
    case "update:upgrade":
    case "correct:records":
    case "load:names":
    case "load:wikidata-words":
    case "load:english-meanings":
      return null;
    case "update:auto":
      return releaseFiles(change.inputs.feedRelease, catalog, dumps);
    case "hide:records":
    case "normalize:source-text":
    case "load:page-entries":
    case "load:recovered-definitions":
      return releaseFiles(change.inputs.archive, catalog, dumps);
  }
}

/**
 * The archive of `releaseId` and the dump it was built from, from the
 * catalogs. Refuses a release no archive facts entry names alone, or whose
 * dump has no size and SHA-1.
 */
export function releaseFiles(releaseId: ReleaseId, catalog: ArchiveFactsCatalog = ARCHIVE_FACTS, dumps: DumpCatalog = KNOWN_DUMPS): ChangeFiles {
  const prefix = releaseId.slice("it-".length);
  const known = Object.keys(catalog).filter((sha256) => sha256.startsWith(prefix));
  if (known.length !== 1) {
    throw new DataRefused([
      known.length === 0
        ? `no archive facts name release ${releaseId} (src/source/archiveFacts.ts), so its archive has no checksum to be held to`
        : `${known.length} archive facts entries start with ${prefix}: release ${releaseId} names none of them alone`,
    ]);
  }
  const [sha256] = known;
  const dumpId = catalog[sha256].dump.id;
  const dump = Object.hasOwn(dumps, dumpId) ? dumps[dumpId] : undefined;
  if (dump === undefined) throw new DataRefused([`${dumpId}, the dump ${releaseId} was built from, has no size and SHA-1 in KNOWN_DUMPS`]);
  return {
    archive: { releaseId, sha256, path: archivePath(releaseId, sha256) },
    dump: { id: dumpId, identity: { bytes: dump.bytes, sha1: dump.sha1 }, path: dumpPath(dump.file) },
  };
}

/** Copies the file at `path` in the data repository to `to`. */
export type DataFetcher = (path: string, to: string) => Promise<void>;

/**
 * The public data repository's files, read from raw.githubusercontent.com
 * with no token and no API rate limit (#527). The caller checks each file
 * against its catalog entry before it is used (`fetchVerified`).
 */
export function lexemaDataFetcher(fetchImpl: typeof fetch = fetch): DataFetcher {
  return async (path, to) => {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const response = await fetchImpl(`https://raw.githubusercontent.com/${DATA_REPOSITORY}/main/${encoded}`);
    if (!response.ok || response.body === null) throw new DataRefused([`${DATA_REPOSITORY} answered ${response.status} for ${path}`]);
    await mkdir(dirname(to), { recursive: true });
    await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), createWriteStream(to));
  };
}

/** The lowercase hex SHA-256 of the file at `path`, read as a stream. */
export async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** A change's files on disk, each checked against the bytes it must be. */
export interface FetchedFiles {
  readonly archive: string;
  readonly dump: string;
}

/**
 * Fetch `files` into `dir` and check each one: the archive's SHA-256 and the
 * dump's size and SHA-1. Refuses, naming every file that is not what it must
 * be, before anything reads it.
 */
export async function fetchVerified(files: ChangeFiles, fetcher: DataFetcher, dir: string): Promise<FetchedFiles> {
  const archive = join(dir, files.archive.path);
  const dump = join(dir, files.dump.path);
  await fetcher(files.archive.path, archive);
  await fetcher(files.dump.path, dump);
  const reasons = [await archiveRefusal(files.archive, archive), await dumpRefusal(files.dump, dump)].filter((reason) => reason !== null);
  if (reasons.length > 0) throw new DataRefused(reasons);
  return { archive, dump };
}

/** Why the file at `at` is not `archive`, or `null` when its SHA-256 is the one it must have. */
export async function archiveRefusal(archive: ArchiveFile, at: string): Promise<string | null> {
  const sha256 = await sha256Of(at);
  return sha256 === archive.sha256
    ? null
    : `${archive.path} has SHA-256 ${sha256}; release ${archive.releaseId} must have ${archive.sha256} (src/source/archiveFacts.ts)`;
}

/** Why the file at `at` is not `dump`, or `null` when its size and SHA-1 are the ones it must have. */
export async function dumpRefusal(dump: DumpFile, at: string): Promise<string | null> {
  try {
    await (await VerifiedDump.open(at, dump.identity)).close();
    return null;
  } catch (error: unknown) {
    return `${dump.path} is not ${dump.id} as KNOWN_DUMPS gives it: ${error instanceof Error ? error.message : String(error)}`;
  }
}
