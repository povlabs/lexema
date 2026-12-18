// Bounded in-isolate cache for accepted API keys (lexema-tap-perf-reliability,
// Option A). Refusals (missing, unknown, revoked, expired, suspended) are never
// cached; an entry expires after `ttlMs` (default 15 s) or when the key's own
// `expiresAt` passes, whichever comes first.

import type { AuthCacheEntry, AuthKeyCache } from "@lexema/api/keys.ts";

/** Default time an accepted API key stays cached in a warm Worker isolate. */
export const DEFAULT_AUTH_CACHE_TTL_MS = 15_000;

/** Upper bound on cached keys per isolate, preventing unbounded memory growth. */
export const DEFAULT_AUTH_CACHE_MAX_ENTRIES = 512;

interface StoredEntry {
  readonly entry: AuthCacheEntry;
  readonly cachedAt: number;
}

/** Small bounded TTL cache keyed by SHA-256 hex key hash, storing accepted keys only. */
export class AuthCache implements AuthKeyCache {
  private readonly entries = new Map<string, StoredEntry>();

  constructor(
    readonly ttlMs: number = DEFAULT_AUTH_CACHE_TTL_MS,
    readonly maxEntries: number = DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  ) {}

  get(keyHash: string, now: number): AuthCacheEntry | undefined {
    const stored = this.entries.get(keyHash);
    if (stored === undefined) return undefined;
    if (now - stored.cachedAt >= this.ttlMs) {
      this.entries.delete(keyHash);
      return undefined;
    }
    const { expiresAt } = stored.entry;
    if (expiresAt !== null && expiresAt <= new Date(now).toISOString()) {
      this.entries.delete(keyHash);
      return undefined;
    }
    // Refresh insertion order for simple LRU eviction.
    this.entries.delete(keyHash);
    this.entries.set(keyHash, stored);
    return stored.entry;
  }

  set(keyHash: string, entry: AuthCacheEntry, now: number): void {
    if (this.maxEntries <= 0) return;
    if (this.entries.has(keyHash)) {
      this.entries.delete(keyHash);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(keyHash, { entry, cachedAt: now });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
