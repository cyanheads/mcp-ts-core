/**
 * @fileoverview An in-memory storage provider implementation.
 * Ideal for development, testing, or scenarios where persistence is not required.
 * Supports TTL (Time-To-Live) for entries and a configurable maximum entry count
 * to prevent unbounded memory growth.
 *
 * An expired entry is dropped when it is read or listed, when a write needs its
 * room, and on Node and Bun by a timer within a minute of its expiry. Workers
 * run no timer.
 *
 * Values are held as JSON text and parsed on every read, so the provider accepts
 * and returns exactly what a persistent backend does: a `Date` reads back as its
 * ISO string, a `Map` as `{}`, and neither the caller's object nor a returned one
 * shares identity with what is stored.
 * @module src/storage/providers/inMemory/inMemoryProvider
 */
import type {
  IStorageProvider,
  ListOptions,
  ListResult,
  StorageOptions,
} from '@/storage/core/IStorageProvider.js';
import {
  deleteManyViaDelete,
  encodeEntries,
  getManyViaGet,
  paginateSortedKeys,
  serializeValue,
} from '@/storage/core/providerHelpers.js';
import { decodeCursor } from '@/storage/core/storageValidation.js';
import { configurationError, JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { scheduleSweep } from '@/utils/internal/expirySweep.js';
import { logger } from '@/utils/internal/logger.js';
import { RefusalLog } from '@/utils/internal/refusalLog.js';
import { type RequestContext, withExtra } from '@/utils/internal/requestContext.js';

const DEFAULT_LIST_LIMIT = 1000;
const DEFAULT_MAX_ENTRIES = 10_000;

/** Configuration options for the in-memory storage provider. */
export interface InMemoryProviderOptions {
  /**
   * Maximum number of entries across all tenants before the provider
   * rejects new writes. When capacity is reached, a TTL sweep runs first
   * to reclaim expired entries. If still at capacity after the sweep, `set()`
   * rejects with `McpError(InternalError)`.
   *
   * @default 10_000
   */
  maxEntries?: number;
}

interface InMemoryStoreEntry {
  expiresAt?: number;
  json: string;
}

/** An entry's key and JSON text at two bytes a character. */
function entryBytes(key: string, { json }: InMemoryStoreEntry): number {
  return 2 * (key.length + json.length);
}

export class InMemoryProvider implements IStorageProvider {
  private readonly store = new Map<string, Map<string, InMemoryStoreEntry>>();
  private readonly maxEntries: number;
  private readonly refusals = new RefusalLog(
    '[InMemoryProvider] Write refused: storage is at its entry limit after a sweep.',
  );
  private entryCount = 0;
  private heldBytes = 0;

  constructor(options?: InMemoryProviderOptions) {
    const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
      throw configurationError('InMemoryProvider maxEntries must be a non-negative safe integer.');
    }
    this.maxEntries = maxEntries;
  }

  /** Returns the total number of entries across all tenants. */
  get size(): number {
    return this.entryCount;
  }

  /**
   * Estimated memory of every key and stored value in bytes, at two a character:
   * about twice the real heap for ASCII text, close to it for text outside
   * Latin-1. What each entry costs beyond its text is left out.
   */
  get memoryBytes(): number {
    return this.heldBytes;
  }

  private getOrCreateTenantStore(tenantId: string): Map<string, InMemoryStoreEntry> {
    const existing = this.store.get(tenantId);
    if (existing) return existing;
    const created = new Map<string, InMemoryStoreEntry>();
    this.store.set(tenantId, created);
    return created;
  }

  /** Stores an entry, new or in place of the key's last one, and counts it. */
  private put(
    tenantStore: Map<string, InMemoryStoreEntry>,
    key: string,
    entry: InMemoryStoreEntry,
  ): void {
    const replaced = tenantStore.get(key);
    if (replaced) this.heldBytes -= entryBytes(key, replaced);
    else this.entryCount++;
    tenantStore.set(key, entry);
    this.heldBytes += entryBytes(key, entry);
  }

  /** Removes a held entry and its count. The caller drops a tenant store left empty. */
  private remove(
    tenantStore: Map<string, InMemoryStoreEntry>,
    key: string,
    entry: InMemoryStoreEntry,
  ): void {
    tenantStore.delete(key);
    this.entryCount--;
    this.heldBytes -= entryBytes(key, entry);
  }

  /**
   * What the process-wide timer calls. Static, so scheduling it holds no provider.
   *
   * @returns Whether anything left can expire.
   */
  private static timedSweep(this: void, provider: InMemoryProvider): boolean {
    return provider.reclaimExpired().expiring;
  }

  /**
   * Sweeps all tenant stores and removes expired entries, returning the count
   * reclaimed and whether any entry left has a TTL.
   */
  private sweepExpired(): { expiring: boolean; reclaimed: number } {
    const now = Date.now();
    let expiring = false;
    let reclaimed = 0;
    for (const [tenantId, tenantStore] of this.store) {
      for (const [key, entry] of tenantStore) {
        if (!entry.expiresAt) continue;
        if (now > entry.expiresAt) {
          this.remove(tenantStore, key, entry);
          reclaimed++;
        } else {
          expiring = true;
        }
      }
      if (tenantStore.size === 0) {
        this.store.delete(tenantId);
      }
    }
    return { expiring, reclaimed };
  }

  /** {@link sweepExpired}, logging what it reclaimed. */
  private reclaimExpired(): { expiring: boolean; reclaimed: number } {
    const swept = this.sweepExpired();
    if (swept.reclaimed > 0) {
      logger.debug(`[InMemoryProvider] TTL sweep reclaimed ${swept.reclaimed} expired entries`);
    }
    return swept;
  }

  /**
   * Ensures capacity for a new entry. If at limit, runs a TTL sweep first.
   * If still at capacity after sweep, throws.
   */
  private ensureCapacity(context: RequestContext): void {
    if (this.entryCount < this.maxEntries) return;

    this.reclaimExpired();
    this.assertCapacity(1, context);
  }

  /** Check a capacity snapshot without sweeping or invalidating a batch delta. */
  private assertCapacity(additionalEntries: number, context: RequestContext): void {
    if (this.entryCount + additionalEntries > this.maxEntries) {
      this.refusals.record(this.maxEntries, context);
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        `In-memory storage capacity exceeded (max: ${this.maxEntries}). ` +
          'Consider increasing maxEntries, adding TTLs to entries, or switching to a persistent provider.',
      );
    }
  }

  get<T>(tenantId: string, key: string, context: RequestContext): Promise<T | null> {
    logger.debug(`[InMemoryProvider] Getting key: ${key} for tenant: ${tenantId}`, context);
    const tenantStore = this.store.get(tenantId);
    if (!tenantStore) {
      return Promise.resolve(null);
    }
    const entry = tenantStore.get(key);

    if (!entry) {
      return Promise.resolve(null);
    }

    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      this.remove(tenantStore, key, entry);
      if (tenantStore.size === 0) this.store.delete(tenantId);
      logger.debug(
        `[InMemoryProvider] Key expired and removed: ${key} for tenant: ${tenantId}`,
        context,
      );
      return Promise.resolve(null);
    }

    return Promise.resolve(JSON.parse(entry.json) as T);
  }

  // biome-ignore lint/suspicious/useAwait: async makes the encode and capacity guards reject rather than throw before a promise exists (#544).
  async set(
    tenantId: string,
    key: string,
    value: unknown,
    context: RequestContext,
    options?: StorageOptions,
  ): Promise<void> {
    logger.debug(`[InMemoryProvider] Setting key: ${key} for tenant: ${tenantId}`, context);
    // Encode before the capacity sweep, so a rejected value leaves the store untouched.
    const json = serializeValue(key, value);
    if (!this.store.get(tenantId)?.has(key)) {
      this.ensureCapacity(context);
    }
    // A capacity sweep may have removed the target tenant’s last entry.
    const tenantStore = this.getOrCreateTenantStore(tenantId);
    // Fix: Check for undefined instead of truthy to handle ttl=0 correctly
    const expiresAt = options?.ttl !== undefined ? Date.now() + options.ttl * 1000 : undefined;
    this.put(tenantStore, key, {
      json,
      ...(expiresAt !== undefined && { expiresAt }),
    });
    if (expiresAt !== undefined) scheduleSweep(this, InMemoryProvider.timedSweep);
  }

  delete(tenantId: string, key: string, context: RequestContext): Promise<boolean> {
    logger.debug(`[InMemoryProvider] Deleting key: ${key} for tenant: ${tenantId}`, context);
    const tenantStore = this.store.get(tenantId);
    const entry = tenantStore?.get(key);
    if (!tenantStore || !entry) return Promise.resolve(false);
    this.remove(tenantStore, key, entry);
    if (tenantStore.size === 0) this.store.delete(tenantId);
    return Promise.resolve(true);
  }

  // biome-ignore lint/suspicious/useAwait: async makes a cursor rejection a rejected promise rather than a synchronous throw (#544).
  async list(
    tenantId: string,
    prefix: string,
    context: RequestContext,
    options?: ListOptions,
  ): Promise<ListResult> {
    logger.debug(
      `[InMemoryProvider] Listing keys with prefix: ${prefix} for tenant: ${tenantId}`,
      withExtra(context, { options }),
    );
    // Authenticate tenant-bound cursors before an empty-namespace fast path.
    // Otherwise a cursor issued to another tenant is silently accepted whenever
    // the requested tenant has no entries.
    const lastKey = options?.cursor ? decodeCursor(options.cursor, tenantId, context) : undefined;
    const tenantStore = this.store.get(tenantId);
    if (!tenantStore) {
      return { keys: [], nextCursor: undefined };
    }
    const now = Date.now();
    const allKeys: string[] = [];

    // Collect all matching non-expired keys
    for (const [key, entry] of tenantStore.entries()) {
      if (key.startsWith(prefix)) {
        if (entry.expiresAt && now > entry.expiresAt) {
          this.remove(tenantStore, key, entry); // Lazy cleanup
        } else {
          allKeys.push(key);
        }
      }
    }
    if (tenantStore.size === 0) this.store.delete(tenantId);

    allKeys.sort();
    return paginateSortedKeys(allKeys, tenantId, lastKey, options?.limit ?? DEFAULT_LIST_LIMIT);
  }

  async getMany<T>(
    tenantId: string,
    keys: string[],
    context: RequestContext,
  ): Promise<Map<string, T>> {
    if (keys.length === 0) {
      return new Map<string, T>();
    }

    logger.debug(`[InMemoryProvider] Getting ${keys.length} keys for tenant: ${tenantId}`, context);

    const results = await getManyViaGet(keys, (key) => this.get<T>(tenantId, key, context));

    logger.debug(
      `[InMemoryProvider] Retrieved ${results.size}/${keys.length} keys for tenant: ${tenantId}`,
      context,
    );
    return results;
  }

  // biome-ignore lint/suspicious/useAwait: async is required by IStorageProvider; the in-memory batch write is synchronous.
  async setMany(
    tenantId: string,
    entries: Map<string, unknown>,
    context: RequestContext,
    options?: StorageOptions,
  ): Promise<void> {
    if (entries.size === 0) {
      return;
    }

    logger.debug(
      `[InMemoryProvider] Setting ${entries.size} keys for tenant: ${tenantId}`,
      context,
    );

    // Encode the whole batch first: one unencodable value rejects it untouched.
    const encoded = encodeEntries(entries);

    // Expired entries must be removed before computing the batch delta. If an
    // expired key is present in this batch, counting it as an overwrite and
    // sweeping it later can undercount additions and exceed maxEntries.
    this.sweepExpired();
    let tenantStore = this.store.get(tenantId);
    let newEntryCount = 0;
    for (const key of entries.keys()) {
      if (!tenantStore?.has(key)) newEntryCount++;
    }
    // Preflight the complete batch so capacity failures cannot partially commit.
    this.assertCapacity(newEntryCount, context);
    tenantStore ??= this.getOrCreateTenantStore(tenantId);

    const expiresAt = options?.ttl !== undefined ? Date.now() + options.ttl * 1000 : undefined;
    for (const [key, json] of encoded) {
      this.put(tenantStore, key, {
        json,
        ...(expiresAt !== undefined && { expiresAt }),
      });
    }
    if (expiresAt !== undefined) scheduleSweep(this, InMemoryProvider.timedSweep);

    logger.debug(
      `[InMemoryProvider] Successfully set ${entries.size} keys for tenant: ${tenantId}`,
      context,
    );
  }

  async deleteMany(tenantId: string, keys: string[], context: RequestContext): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }

    logger.debug(
      `[InMemoryProvider] Deleting ${keys.length} keys for tenant: ${tenantId}`,
      context,
    );

    const deletedCount = await deleteManyViaDelete(keys, (key) =>
      this.delete(tenantId, key, context),
    );

    logger.debug(
      `[InMemoryProvider] Deleted ${deletedCount}/${keys.length} keys for tenant: ${tenantId}`,
      context,
    );
    return deletedCount;
  }

  clear(tenantId: string, context: RequestContext): Promise<number> {
    logger.debug(`[InMemoryProvider] Clearing all keys for tenant: ${tenantId}`, context);
    const tenantStore = this.store.get(tenantId);
    if (!tenantStore) return Promise.resolve(0);
    const count = tenantStore.size;
    for (const [key, entry] of tenantStore) this.remove(tenantStore, key, entry);
    this.store.delete(tenantId);
    logger.info(`[InMemoryProvider] Cleared ${count} keys for tenant: ${tenantId}`, context);
    return Promise.resolve(count);
  }
}
