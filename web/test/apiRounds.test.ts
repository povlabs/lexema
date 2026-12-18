// APP_DB round-trip counts on /v1/* with Option A (15 s in-isolate AuthCache
// for accepted keys + ctx.waitUntil deferral of stampLastUsed, sweepMinutes,
// and admin limits.answered). Verifies every preserved invariant: status codes,
// limit headers, zero-cost refusals, 503 give-back (#289), and TTL expiry.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "../../src/db/app/schema.js";
import type { AppDatabase, AppTables } from "../../src/db/app/database.js";
import { signInAccount, verifiedIdentity } from "../../src/accounts/accounts.js";
import { suspendAccount, suspensionReasonOf } from "../../src/accounts/suspension.js";
import { createKey, revokeKey } from "../../src/api/keys.js";
import { createAccountKey, keyName } from "../../src/api/ownedKeys.js";
import { accountUsage } from "../../src/api/usage.js";
import { seedSql } from "../../src/import/seedSql.js";
import type { LookupDatabase } from "../../src/lookup/database.js";
import { freshAppDatabase, readOnlyDictionary, subscribe, type SeededSubscription } from "../../test/databases.js";
import { handleApi } from "@/worker/api/handler.ts";
import { AuthCache, DEFAULT_AUTH_CACHE_TTL_MS } from "@/worker/api/keyCache.ts";
import { TestMetering } from "./metering.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const RELEASE = "it-api-rounds-test";
const NOW = Date.parse("2026-12-18T10:00:20Z");
const PERIOD_START = new Date("2026-12-01T00:00:00Z");
const PERIOD_END = new Date("2027-01-01T00:00:00Z");
const STARTER: SeededSubscription = { plan: "starter", status: "active", periodStart: PERIOD_START, periodEnd: PERIOD_END };

let dir: string;
let dictionarySqlite: DatabaseSync;
let dictionary: LookupDatabase;
let sqlite: DatabaseSync;
let setupDb: AppTables;

async function accountWithKey(subject: string): Promise<{ accountId: number; keyId: number; key: string }> {
  const identity = verifiedIdentity("github", { subject, verifiedEmail: `${subject}@example.com`, name: undefined });
  const name = keyName(subject);
  assert.ok(identity !== undefined && name !== undefined);
  const { accountId } = await signInAccount(setupDb, identity, NOW);
  await subscribe(setupDb, accountId, STARTER);
  const created = await createAccountKey(setupDb, accountId, name, NOW);
  assert.equal(created.outcome, "created");
  return { accountId, keyId: created.keyId, key: created.key };
}

/** Build an AppTables wrapper that records every SQL statement executed on APP_DB. */
function countingAppDb(raw: DatabaseSync): { appDb: AppTables; queries: string[] } {
  const queries: string[] = [];
  const execOne = (sql: string, params: unknown[], method: "run" | "all" | "values" | "get") => {
    queries.push(sql);
    const statement = raw.prepare(sql);
    const values = params as SQLInputValue[];
    if (method === "run") {
      statement.run(...values);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    if (method === "get") {
      const row = statement.get(...values) as unknown as unknown[] | undefined;
      return { rows: row as unknown[] };
    }
    return { rows: statement.all(...values) as unknown[] };
  };
  const app: AppDatabase = drizzle(
    async (sql, params, method) => execOne(sql, params, method),
    async (batch) => {
      raw.exec("BEGIN");
      try {
        const answers = batch.map(({ sql, params, method }) => execOne(sql, params, method));
        raw.exec("COMMIT");
        return answers;
      } catch (failure) {
        raw.exec("ROLLBACK");
        throw failure;
      }
    },
    { schema },
  );
  return { appDb: { app }, queries };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lexema-api-rounds-"));
  const archive = join(dir, "dev-seed.jsonl.gz");
  await writeFile(archive, gzipSync(await readFile(join(REPO, "fixtures/dev-seed.jsonl"))));
  const { parts } = await seedSql({
    input: archive,
    outputDir: join(dir, "sql"),
    schema: join(REPO, "src/db/schema.sql"),
    releaseId: RELEASE,
    license: "CC-BY-SA-4.0",
  });
  dictionarySqlite = new DatabaseSync(":memory:");
  for (const part of parts) dictionarySqlite.exec(await readFile(part, "utf8"));
  dictionary = readOnlyDictionary(dictionarySqlite);
  ({ sqlite, appDb: setupDb } = freshAppDatabase());
});

after(async () => {
  sqlite.close();
  dictionarySqlite.close();
  await rm(dir, { recursive: true, force: true });
});

test("admin key warm request takes 1 APP_DB round on response hot path; housekeeping and usage charge defer via waitUntil", async () => {
  const { keyId, key } = await createKey(setupDb, { label: "admin-warm", perMinuteLimit: 60 }, NOW);
  const cache = new AuthCache();
  const metering = new TestMetering();

  // First (cold) request populates AuthCache and defers stampLastUsed + sweepMinutes + chargeCalls.
  const coldDeferred: Promise<unknown>[] = [];
  const cold = countingAppDb(sqlite);
  const coldRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: cold.appDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    waitUntil: (work) => coldDeferred.push(work),
    authCache: cache,
  });
  assert.equal(coldRes.status, 200);
  assert.equal(coldRes.headers.get("ratelimit-limit"), "60");
  assert.equal(coldRes.headers.get("ratelimit-remaining"), "59");
  await Promise.all(coldDeferred);

  // Second (warm) request within 15 s TTL: only countMinute runs before response is returned.
  const warmDeferred: Promise<unknown>[] = [];
  const warm = countingAppDb(sqlite);
  const warmRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: warm.appDb,
    releaseId: RELEASE,
    now: NOW + 1_000,
    metering,
    waitUntil: (work) => warmDeferred.push(work),
    authCache: cache,
  });
  assert.equal(warmRes.status, 200);
  assert.equal(warmRes.headers.get("ratelimit-remaining"), "58");
  // Exactly 1 APP_DB statement on the response hot path (api_key_minute upsert);
  // chargeCalls was scheduled via waitUntil and completes asynchronously.
  const hotPathQueries = warm.queries.filter((q) => !q.includes("api_key_usage"));
  assert.equal(hotPathQueries.length, 1, `expected 1 hot-path APP_DB query, got ${hotPathQueries.length}: ${hotPathQueries.join(" | ")}`);
  assert.ok(hotPathQueries[0].includes("api_key_minute"), "hot-path query should be countMinute");
  assert.equal(warmDeferred.length, 1, "chargeCalls should be deferred via waitUntil");

  await Promise.all(warmDeferred);
  // Verify both cold and warm calls were recorded in api_key_usage.
  const usageRow = sqlite.prepare("SELECT calls FROM api_key_usage WHERE key_id = ?").get(keyId) as { calls: number } | undefined;
  assert.equal(usageRow?.calls, 2);
});

test("owned key warm request takes 0 APP_DB rounds on response hot path", async () => {
  const { key } = await accountWithKey("owned-warm");
  const cache = new AuthCache();
  const metering = new TestMetering();

  // Cold request caches the accepted key.
  const coldDeferred: Promise<unknown>[] = [];
  const coldRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    waitUntil: (work) => coldDeferred.push(work),
    authCache: cache,
  });
  assert.equal(coldRes.status, 200);
  await Promise.all(coldDeferred);

  // Warm request within 15 s TTL: 0 APP_DB queries!
  const warmDeferred: Promise<unknown>[] = [];
  const warm = countingAppDb(sqlite);
  const warmRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: warm.appDb,
    releaseId: RELEASE,
    now: NOW + 2_000,
    metering,
    waitUntil: (work) => warmDeferred.push(work),
    authCache: cache,
  });
  assert.equal(warmRes.status, 200);
  assert.ok(warmRes.headers.get("ratelimit-limit") !== null);
  assert.equal(warm.queries.length, 0, `expected 0 APP_DB queries for warm owned key, got ${warm.queries.length}`);
  await Promise.all(warmDeferred);
  assert.equal(warm.queries.length, 0);
});

test("AuthCache expires after 15 s TTL, never caches refusals, and respects maxEntries bound", async () => {
  const { keyId, key } = await createKey(setupDb, { label: "ttl-test", perMinuteLimit: 60 }, NOW);
  const cache = new AuthCache(DEFAULT_AUTH_CACHE_TTL_MS, 2);
  const metering = new TestMetering();

  // Unknown key refusal is never cached.
  const badRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": "lx_not_a_real_key" } }), {
    db: dictionary,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    authCache: cache,
  });
  assert.equal(badRes.status, 401);
  assert.equal(cache.size, 0, "refusals must never enter AuthCache");

  // Accepted key enters cache.
  const okRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    authCache: cache,
  });
  assert.equal(okRes.status, 200);
  assert.equal(cache.size, 1);

  // Revoke the key, then advance past 15 s TTL: must re-query APP_DB and return 401 revoked_key.
  await revokeKey(setupDb, keyId, NOW + 1_000);
  const afterTtl = countingAppDb(sqlite);
  const revokedRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: dictionary,
    appDb: afterTtl.appDb,
    releaseId: RELEASE,
    now: NOW + DEFAULT_AUTH_CACHE_TTL_MS + 1,
    metering,
    authCache: cache,
  });
  assert.equal(revokedRes.status, 401);
  assert.equal((await revokedRes.json() as { error: { code: string } }).error.code, "revoked_key");
  assert.equal(afterTtl.queries.length, 1, "expired cache entry must re-query APP_DB");

  // Suspended account refusal is never cached.
  const suspendedKey = await accountWithKey("susp");
  const reason = suspensionReasonOf("abuse");
  assert.ok(reason !== undefined);
  await suspendAccount(setupDb, suspendedKey.accountId, reason, NOW, { stripe: undefined, blockList: undefined });
  const suspRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": suspendedKey.key } }), {
    db: dictionary,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    authCache: cache,
  });
  assert.equal(suspRes.status, 403);
  assert.equal(cache.size, 0, "suspended refusal must not be cached");

  // maxEntries bound evicts oldest.
  const k1 = await createKey(setupDb, { label: "b1", perMinuteLimit: 60 }, NOW);
  const k2 = await createKey(setupDb, { label: "b2", perMinuteLimit: 60 }, NOW);
  const k3 = await createKey(setupDb, { label: "b3", perMinuteLimit: 60 }, NOW);
  for (const k of [k1, k2, k3]) {
    const r = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": k.key } }), {
      db: dictionary,
      appDb: setupDb,
      releaseId: RELEASE,
      now: NOW,
      metering,
      authCache: cache,
    });
    assert.equal(r.status, 200);
  }
  assert.equal(cache.size, 2, "AuthCache must stay bounded at maxEntries");
});

test("503 still awaits giveBack and never schedules chargeCalls via waitUntil", async () => {
  const { keyId, key } = await createKey(setupDb, { label: "fail-503", perMinuteLimit: 60 }, NOW);
  const cache = new AuthCache();
  const metering = new TestMetering();
  const brokenDb: LookupDatabase = {
    all: async () => {
      throw new Error("D1_ERROR: overloaded");
    },
  };
  const deferred: Promise<unknown>[] = [];
  const res = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": key } }), {
    db: brokenDb,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    waitUntil: (work) => deferred.push(work),
    authCache: cache,
  });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("ratelimit-limit"), "60");
  await Promise.all(deferred);
  const usageRow = sqlite.prepare("SELECT calls FROM api_key_usage WHERE key_id = ?").get(keyId) as { calls: number } | undefined;
  assert.equal(usageRow, undefined, "503 must never charge api_key_usage");

  // Owned key 503 gives back its billing-period call.
  const owned = await accountWithKey("owned-503");
  const ownedDeferred: Promise<unknown>[] = [];
  const ownedRes = await handleApi(new Request("https://api.lexema.fyi/v1/lookup?q=sale", { headers: { "x-api-key": owned.key } }), {
    db: brokenDb,
    appDb: setupDb,
    releaseId: RELEASE,
    now: NOW,
    metering,
    waitUntil: (work) => ownedDeferred.push(work),
    authCache: cache,
  });
  assert.equal(ownedRes.status, 503);
  await Promise.all(ownedDeferred);
  await metering.flush(setupDb, NOW);
  const usage = await accountUsage(setupDb, owned.accountId, NOW);
  assert.equal(usage.total.reduce((a, b) => a + b, 0), 0, "owned key 503 must give back its admitted call");
});
