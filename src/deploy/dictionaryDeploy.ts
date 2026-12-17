// The dictionary deploy run (#456): after a merge to `main`, apply the change
// declarations it adds to the shared dictionary, then let the site deploy.
//
// 1. Read the declarations added in `production..head` (pending.ts). None:
//    write nothing and fast-forward `production`.
// 2. Fetch the archive and dump each one reads and check their checksums
//    (dataFiles.ts). A file that is not what it must be stops the run here.
// 3. Record a D1 Time Travel bookmark, the restore point, and tell it to the
//    log at once, before anything is written.
// 4. Run the upgrade (src/update/masterUpgrade.ts) when the dictionary lacks a
//    table, index or view it creates, stores a rebuilt table or index unlike
//    schema.sql's, such as a `hidden_record` from before #389, or stores a
//    serving view unlike schema.sql's: DDL as its own batch, before any data,
//    so no declaration's SQL carries DDL (#507, #509) and a later schema
//    change reaches the live tables and views. A changed table is rebuilt
//    with its rows; a changed view is replaced, which rebuilds no table
//    (#525). Then read back that nothing is missing, nothing differs and
//    every rebuilt table kept its rows.
// 5. For each declaration, oldest first: plan it, hold the plan's counts to
//    the declared ones and to the hard limits, run its SQL, read it back.
// 6. Look up a fixed word list in the dictionary written, and every word a
//    declaration names in its `lookups` (wordCheck.ts, #554).
// 7. Fast-forward `production` to `head`, which deploys the site.
//
// Each batch goes to D1 as one transaction (d1Batch.ts). Any stop is red and
// leaves `production` where it is. Once a batch was run, a red run names the
// bookmark and the command that restores it; it never restores by itself (ADR
// 0018). A batch D1 refused wrote nothing, so it alone does not count as a
// write. The YAML only wires the credentials.

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkPlan, passes, type ChangeDeclaration, type DeclaredChange } from "../update/declaration.js";
import { planUpgrade, type Rebuild, upgradeShortfall, type MasterReader } from "../update/master.js";
import type { TakenCounts } from "../update/automatic.js";
import type { PlanCounts } from "../update/planCounts.js";
import { D1Batch } from "./d1Batch.js";
import { type DataFetcher, type DumpCatalog, fetchVerified, filesFor } from "./dataFiles.js";
import { advanceProduction, deployRange, type Git } from "./pending.js";
import { type ReadyChange, planWrite, readyChange, SCHEMA, type WritePlan } from "./writePlan.js";
import { lookUpDeclaredWords, lookUpWords, WORD_LIST } from "./wordCheck.js";
import type { ArchiveFactsCatalog } from "../source/archiveFacts.js";
import type { CuratedCorrection } from "../italian/curatedCorrections.js";
import type { HandKeptReading } from "../italian/handKeptReadings.js";

/** The steps of a run, in the order a run that writes takes them. */
export const DEPLOY_STEPS = ["pending", "fetch", "bookmark", "upgrade", "plan", "apply", "read-back", "word-lookup", "production"] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number];

/** The dictionary a run writes: its name, and `wrangler d1 execute` aimed at it. */
export interface DeployTarget {
  readonly dictionary: string;
  execute(args: readonly string[], capture: boolean): string;
}

/** What a run reads and writes through. Each is injected, so a test runs the whole run on a local D1 and a local Git remote. */
export interface DeployDeps {
  readonly git: Git;
  /** The commit the run deploys. */
  readonly head: string;
  readonly target: DeployTarget;
  readonly reader: MasterReader;
  /** Record a Time Travel bookmark of the dictionary as it is now, and return it. */
  readonly bookmark: () => string;
  readonly fetcher: DataFetcher;
  /** Where fetched files and the SQL files go. */
  readonly workDir: string;
  readonly catalog?: ArchiveFactsCatalog;
  readonly dumps?: DumpCatalog;
  /** The curated corrections `correct:records` writes; the committed list unless given. */
  readonly corrections?: readonly CuratedCorrection[];
  /** The hand-kept readings `correct:records` writes; the committed list unless given. */
  readonly handKeptReadings?: readonly HandKeptReading[];
  readonly words?: readonly string[];
  readonly now?: () => string;
  /** Told each step as it starts. */
  readonly onStep?: (step: DeployStep, detail: string) => void;
  /** Told the bookmark as soon as it is taken, before anything is written, so a run killed mid-apply still names its restore point. */
  readonly onBookmark?: (bookmark: string) => void;
}

/** One declaration the run took up: its counts, and whether its file ran. */
export interface DeployedChange {
  readonly file: string;
  readonly command: DeclaredChange["command"];
  readonly counts: PlanCounts;
  readonly ran: boolean;
}

/**
 * What the upgrade step did: the tables, indexes and views it created, the
 * table and index definitions that differed from schema.sql's, the tables it
 * rebuilt for them, keeping their rows, and the serving views it replaced
 * because theirs differed. All are empty when it ran nothing.
 */
export interface UpgradeDone {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly rebuilt: readonly string[];
  readonly replaced: readonly string[];
}

const NO_UPGRADE: UpgradeDone = { added: [], changed: [], rebuilt: [], replaced: [] };

/**
 * How a run ended. A red run that wrote holds the bookmark it wrote after, so
 * its restore can always be named.
 */
export type DeployOutcome =
  | { readonly kind: "green"; readonly production: string; readonly bookmark: string | null; readonly upgraded: UpgradeDone; readonly changes: readonly DeployedChange[] }
  | { readonly kind: "deployed-already"; readonly production: string; readonly head: string }
  | { readonly kind: "red"; readonly written: false; readonly reasons: readonly string[]; readonly bookmark: string | null; readonly upgraded: UpgradeDone; readonly changes: readonly DeployedChange[] }
  | { readonly kind: "red"; readonly written: true; readonly reasons: readonly string[]; readonly bookmark: string; readonly upgraded: UpgradeDone; readonly changes: readonly DeployedChange[] };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Fetch and check the files each change reads, pairing each change with them. Nothing is planned before every file is checked. */
async function readyAll<Change extends DeclaredChange>(
  changes: readonly Change[],
  deps: Pick<DeployDeps, "fetcher" | "workDir" | "catalog" | "dumps">,
): Promise<{ change: Change; ready: ReadyChange }[]> {
  const ready: { change: Change; ready: ReadyChange }[] = [];
  for (const change of changes) {
    const files = filesFor(change, deps.catalog, deps.dumps);
    const fetched = files === null ? null : await fetchVerified(files, deps.fetcher, join(deps.workDir, "data"));
    ready.push({ change, ready: readyChange(change, fetched) });
  }
  return ready;
}

/** Run a deploy of `deps.head`. It never throws for a red run: the outcome says why. */
export async function deployDictionary(deps: DeployDeps): Promise<DeployOutcome> {
  const step = deps.onStep ?? (() => {});
  const now = deps.now ?? (() => new Date().toISOString());
  const changes: DeployedChange[] = [];
  let bookmark: string | null = null;
  let upgraded = NO_UPGRADE;
  // Set only once D1 answered a batch without error: a batch it refused rolled back whole.
  let written = false;
  const red = (reasons: readonly string[]): DeployOutcome =>
    written && bookmark !== null
      ? { kind: "red", written, reasons, bookmark, upgraded, changes }
      : { kind: "red", written: false, reasons, bookmark, upgraded, changes };
  /** Run `sql` as one batch, its file (when it is imported) named after `name`. */
  const run = async (sql: string, name: string): Promise<void> => {
    const batch = D1Batch.of(sql);
    await mkdir(deps.workDir, { recursive: true });
    await batch.run(deps.target, join(deps.workDir, `${name.replaceAll("/", "-")}.sql`));
    written = true;
  };

  try {
    step("pending", deps.head);
    const range = deployRange(deps.git, deps.head);
    if (range.kind === "deployed-already") return range;
    if (range.declarations.length > 0) {
      step("fetch", range.declarations.map((declaration) => declaration.file).join(", "));
      const ready = await readyAll<ChangeDeclaration>(range.declarations, deps);

      step("bookmark", deps.target.dictionary);
      bookmark = deps.bookmark();
      deps.onBookmark?.(bookmark);

      const schema = await readFile(SCHEMA, "utf8");
      const upgrade = planUpgrade(deps.reader, schema);
      step(
        "upgrade",
        upgrade.sql === ""
          ? "nothing missing or changed"
          : [
              ...upgrade.missing.map((name) => `add ${name}`),
              ...upgrade.changed.map((name) => `rebuild for ${name}`),
              ...upgrade.replaced.map((name) => `replace view ${name}`),
            ].join(", "),
      );
      if (upgrade.sql !== "") {
        await run(upgrade.sql, "upgrade");
        upgraded = { added: upgrade.missing, changed: upgrade.changed, rebuilt: upgrade.kept.map(({ name }) => name), replaced: upgrade.replaced };
        const shortfall = upgradeShortfall(deps.reader, schema, upgrade);
        if (shortfall.length > 0) return red(shortfall);
      }

      for (const { change: declaration, ready: change } of ready) {
        step("plan", declaration.file);
        const plan = await planWrite(change, deps.reader, now(), deps);
        const check = checkPlan(declaration, plan.run);
        const taken = { file: declaration.file, command: declaration.command, counts: plan.run.counts, ran: false };
        if (!passes(check)) {
          changes.push(taken);
          return red([
            ...check.differences.map(({ count, declared, planned }) => `${declaration.file}: ${count} is ${planned} in the plan, ${declared} declared`),
            ...check.breaches.map((breach) => `${declaration.file}: the plan ${breach}`),
          ]);
        }
        if (plan.sql !== "") {
          step("apply", declaration.file);
          await run(plan.sql, declaration.file);
        }
        changes.push({ ...taken, ran: plan.sql !== "" });
        step("read-back", declaration.file);
        const mismatches = plan.readBack(deps.reader);
        if (mismatches.length > 0) return red(mismatches.map((mismatch) => `${declaration.file}: ${mismatch}`));
      }

      const declaredWords = range.declarations.flatMap(({ file, lookups }) => (lookups === undefined ? [] : [`${file}: ${lookups.map(({ word }) => word).join(", ")}`]));
      step("word-lookup", [(deps.words ?? WORD_LIST).join(", "), ...declaredWords].join("; "));
      const missing = [...(await lookUpWords(deps.reader, deps.words)), ...(await lookUpDeclaredWords(deps.reader, range.declarations))];
      if (missing.length > 0) return red(missing.map((mismatch) => `word lookup: ${mismatch}`));
    }

    step("production", range.head);
    try {
      advanceProduction(deps.git, range.head);
    } catch (error: unknown) {
      return red([
        `every check passed, but production could not be fast-forwarded to ${range.head} (${messageOf(error)}). ` +
          "A re-run plans the same declarations again, so restore the bookmark first when something was written.",
      ]);
    }
    return { kind: "green", production: range.head, bookmark, upgraded, changes };
  } catch (error: unknown) {
    return red([messageOf(error)]);
  }
}

/** What a plan-only run of one change found: its counts, the hard limits they cross, and the tables it rebuilds. */
export interface PlanOnlyAnswer {
  readonly command: DeclaredChange["command"];
  readonly counts: PlanCounts;
  readonly dictionaryRecords: number;
  readonly limitBreaches: readonly string[];
  /** The tables `update:upgrade` drops and creates again, with the rows each holds; empty for every other command. */
  readonly rebuilds: readonly Rebuild[];
  /** What `update:auto`'s selection took, per take reason; absent for every other command. */
  readonly taken?: TakenCounts;
  /** What the plan writes, one line per row, or a summary when the rows are too many to list, when its command lists it (`WritePlan.listing`). */
  readonly listing?: readonly string[];
}

/** What planning one change reads: the dictionary, and where its files come from and go. */
export type PlanDeps = Pick<DeployDeps, "reader" | "fetcher" | "workDir" | "catalog" | "dumps" | "corrections" | "handKeptReadings" | "now">;

/**
 * Fetch and check the files `change` reads, and plan it against the
 * dictionary `deps.reader` reads. It writes nothing. The plan-only entry and a
 * Preview's dictionary slice (#447) both plan through it.
 */
export async function planDeclared(change: DeclaredChange, deps: PlanDeps): Promise<WritePlan> {
  const [{ ready }] = await readyAll([change], deps);
  return planWrite(ready, deps.reader, (deps.now ?? (() => new Date().toISOString()))(), deps);
}

/**
 * The plan-only entry (#456): fetch and check the files `change` reads, plan
 * it, and return its counts. It records no bookmark, runs nothing on the
 * dictionary and moves no branch.
 */
export async function planOnly(change: DeclaredChange, deps: PlanDeps): Promise<PlanOnlyAnswer> {
  const { run, rebuilds = [], taken, listing } = await planDeclared(change, deps);
  return {
    command: run.command,
    counts: run.counts,
    dictionaryRecords: run.dictionaryRecords,
    limitBreaches: run.counts.limitBreaches(run.dictionaryRecords),
    rebuilds,
    ...(taken === undefined ? {} : { taken }),
    ...(listing === undefined ? {} : { listing }),
  };
}

/** The command that restores the dictionary to `bookmark`, run from the repository root. */
export const restoreCommand = (dictionary: string, bookmark: string): string =>
  `pnpm --dir web exec wrangler d1 time-travel restore ${dictionary} --bookmark=${bookmark}`;

const countsLine = ({ file, command, counts, ran }: DeployedChange): string =>
  `| \`${file}\` | \`${command}\` | ${counts.records.added} | ${counts.records.changed} | ${counts.records.removed} | ${ran ? "yes" : "no"} |`;

const changesTable = (changes: readonly DeployedChange[]): string[] =>
  changes.length === 0
    ? []
    : ["", "| Declaration | Command | Added | Changed | Removed | Written |", "|---|---|---|---|---|---|", ...changes.map(countsLine)];

const named = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(", ");

const upgradeLine = ({ added, changed, rebuilt, replaced }: UpgradeDone): string[] => [
  ...(added.length === 0 ? [] : ["", `The upgrade ran first and added ${named(added)}.`]),
  ...(rebuilt.length === 0 ? [] : ["", `The upgrade ran first and rebuilt ${named(rebuilt)}, keeping their rows, for the changed definition of ${named(changed)}.`]),
  ...(replaced.length === 0 ? [] : ["", `The upgrade ran first and replaced the view(s) ${named(replaced)} with schema.sql's definition. A view holds no rows, so no table was rebuilt for it.`]),
];

/** The run's summary, as Markdown for the GitHub job summary. */
export function deploySummary(outcome: DeployOutcome, dictionary: string): string {
  switch (outcome.kind) {
    case "deployed-already":
      return `## Dictionary deploy: nothing to do\n\n\`${outcome.head}\` is already in \`production\` (\`${outcome.production}\`). Nothing was written and no branch moved.\n`;
    case "green":
      return [
        "## Dictionary deploy: green",
        "",
        outcome.changes.length === 0
          ? `No change declaration was added, so nothing was written to \`${dictionary}\`.`
          : `Applied ${outcome.changes.length} change declaration(s) to \`${dictionary}\`. Bookmark before the first write: \`${outcome.bookmark}\`.`,
        ...upgradeLine(outcome.upgraded),
        ...changesTable(outcome.changes),
        "",
        `\`production\` is now \`${outcome.production}\`, so the site deploys.`,
        "",
      ].join("\n");
    case "red":
      return [
        "## Dictionary deploy: red",
        "",
        ...outcome.reasons.map((reason) => `- ${reason}`),
        ...upgradeLine(outcome.upgraded),
        ...changesTable(outcome.changes),
        "",
        "`production` did not move, so the site stays at its last green commit.",
        "",
        ...(outcome.written
          ? [
              `Something was written to \`${dictionary}\`. The bookmark from before the first write is \`${outcome.bookmark}\`. Nothing restores by itself. To restore, run from the repository root:`,
              "",
              "```sh",
              restoreCommand(dictionary, outcome.bookmark),
              "```",
            ]
          : [
              `Nothing was written to \`${dictionary}\`.` +
                (outcome.bookmark === null ? "" : ` The bookmark recorded before planning is \`${outcome.bookmark}\`; no restore is needed.`),
            ]),
        "",
      ].join("\n");
  }
}
