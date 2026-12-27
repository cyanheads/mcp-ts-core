/**
 * @fileoverview An in-process cache bounded by estimated bytes and by age, in which callers that miss
 * on one key at the same time share a single load.
 *
 * Every caller gets the same object, whichever tenant it serves, so it is for public data treated as
 * read-only. Tenant data belongs in `ctx.state`.
 * @module src/utils/cache/boundedCache
 */
import { configurationError, internalError } from '@/types-global/errors.js';
import { trackCache } from '@/utils/cache/cacheUsage.js';
import { estimateHeapBytes } from '@/utils/cache/estimateHeapBytes.js';
import { scheduleSweep } from '@/utils/internal/expirySweep.js';
import { runtimeCaps } from '@/utils/internal/runtime.js';

/** What the cache's own bookkeeping costs an entry, charged so that many small values stay in budget. */
const ENTRY_OVERHEAD_BYTES = 200;

/** Configuration for {@link BoundedCache}. */
export interface BoundedCacheOptions<V> {
  /**
   * Budget for everything held, in estimated bytes. An entry counts its key at two bytes a
   * character, its value by `sizeOf`, and 200 for bookkeeping.
   */
  maxBytes: number;
  /** Most entries held at once. Unset, only `maxBytes` limits them. */
  maxEntries?: number;
  /**
   * Largest entry stored, counted as in `maxBytes`. A larger one reaches its caller and is not kept,
   * so a single value cannot empty the cache. Defaults to `maxBytes`, which caps it either way.
   */
  maxEntryBytes?: number;
  /**
   * Names the cache in its errors and in the `mcp.cache.entries` and `mcp.cache.memory` metrics, where
   * it is the `mcp.cache.name` attribute and caches that share a name are summed. Set by the author,
   * never by a caller.
   */
  name: string;
  /** The clock, in epoch milliseconds. Defaults to `Date.now()`. */
  now?: () => number;
  /**
   * A value's size in bytes, fractions rounded up. The default estimates it from the value's
   * strings, fields, elements, and buffers.
   */
  sizeOf?: (value: V) => number;
  /**
   * How long an entry lasts from when it is stored; reading it does not extend it. A function
   * decides for each value. 0 does not store the value.
   */
  ttlMs: number | ((value: V) => number);
}

/** A held value, linked to its neighbours in order of last use. */
interface Entry<V> {
  readonly bytes: number;
  readonly expiresAt: number;
  readonly key: string;
  newer: Entry<V> | undefined;
  older: Entry<V> | undefined;
  readonly value: V;
}

/** One call to a loader and the callers waiting on it. */
interface Load<V> {
  readonly controller: AbortController;
  readonly key: string;
  readonly outcome: Promise<V>;
  waiters: number;
}

/**
 * Holds values up to a byte budget, each for a set time. On Node and Bun an expired entry leaves
 * memory within a minute with no further call; on Workers, when it is read or a write needs its room.
 *
 * `undefined` is never a cached value, since `get` returns it for a miss. `null` can stand for a
 * lookup known to find nothing.
 *
 * @example
 * ```typescript
 * const documents = new BoundedCache<ParsedDocument>({
 *   name: 'documents',
 *   maxBytes: 64 * 1024 * 1024,
 *   ttlMs: 60 * 60 * 1000,
 * });
 *
 * const doc = await documents.getOrLoad(id, (signal) => fetchDocument(id, signal), {
 *   signal: ctx.signal,
 * });
 * ```
 */
export class BoundedCache<V extends NonNullable<unknown> | null> {
  readonly name: string;
  readonly #entries = new Map<string, Entry<V>>();
  /**
   * The loads running for each key whose result may still be stored: one, which later callers join,
   * or on Workers one for each caller that missed. A write to the key takes them all out.
   */
  readonly #loads = new Map<string, Set<Load<V>>>();
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  readonly #maxEntryBytes: number;
  readonly #now: () => number;
  readonly #sizeOf: (value: V, limitBytes: number) => number;
  readonly #ttlMs: number | ((value: V) => number);
  #bytes = 0;
  #newest: Entry<V> | undefined;
  /**
   * The least recently used entry. Linked rather than read off the `Map`'s order, whose iterator
   * steps over every key deleted before the first one left.
   */
  #oldest: Entry<V> | undefined;
  /** Nothing expires before this, so a write into a full cache looks for expired entries only after it. */
  #nextExpiryAt = Number.POSITIVE_INFINITY;

  /** @throws {McpError} `ConfigurationError` when a limit or a fixed `ttlMs` is invalid, `NaN` included. */
  constructor(options: BoundedCacheOptions<V>) {
    const { maxBytes, maxEntries, maxEntryBytes = maxBytes, name, sizeOf, ttlMs } = options;
    for (const [option, limit] of Object.entries({ maxBytes, maxEntries, maxEntryBytes })) {
      if (option === 'maxEntries' && limit === undefined) continue;
      if (Number.isSafeInteger(limit) && Number(limit) > 0) continue;
      throw configurationError(
        `BoundedCache "${name}": ${option} must be a positive safe integer, got ${limit}.`,
      );
    }
    if (typeof ttlMs !== 'function' && !isDuration(ttlMs)) {
      throw configurationError(
        `BoundedCache "${name}": ttlMs must be 0 or a positive number of milliseconds, got ${ttlMs}.`,
      );
    }
    this.name = name;
    this.#maxBytes = maxBytes;
    this.#maxEntries = maxEntries ?? Number.POSITIVE_INFINITY;
    this.#maxEntryBytes = Math.min(maxEntryBytes, maxBytes);
    // Looked up on each call, so fake timers installed later still move it.
    this.#now = options.now ?? (() => Date.now());
    this.#sizeOf = sizeOf ? (value) => sizeOf(value) : estimateHeapBytes;
    this.#ttlMs = ttlMs;
    trackCache(this);
  }

  /** Estimated bytes held, counting expired entries not yet released. Never above `maxBytes`. */
  get bytes(): number {
    return this.#bytes;
  }

  /** Entries held, counting expired ones not yet released. */
  get size(): number {
    return this.#entries.size;
  }

  /** The value under `key`, then the most recently used, or `undefined` when absent or expired. */
  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (!(entry.expiresAt > this.#now())) {
      this.#drop(entry);
      return;
    }
    this.#unlink(entry);
    this.#link(entry);
    return entry.value;
  }

  /**
   * Stores `value`, dropping expired entries and then the least recently used until it fits. The
   * key's previous value goes whether or not this one is stored, and a load running for the key no
   * longer stores its result.
   *
   * @returns `false` when the value was not stored: its `ttlMs` is 0 or it is above `maxEntryBytes`.
   * @throws {McpError} `InternalError` when `sizeOf` or `ttlMs` returns an invalid number.
   */
  set(key: string, value: V): boolean {
    this.delete(key);
    const ttlMs = typeof this.#ttlMs === 'function' ? this.#ttlMs(value) : this.#ttlMs;
    if (!isDuration(ttlMs)) {
      throw internalError(
        `BoundedCache "${this.name}": ttlMs must return 0 or a positive number of milliseconds, got ${ttlMs}.`,
      );
    }
    if (ttlMs === 0) return false;
    const fixedBytes = ENTRY_OVERHEAD_BYTES + 2 * key.length;
    const valueBytes = this.#sizeOf(value, this.#maxEntryBytes - fixedBytes);
    if (!(Number.isFinite(valueBytes) && valueBytes >= 0)) {
      throw internalError(
        `BoundedCache "${this.name}": sizeOf must return 0 or a positive number of bytes, got ${valueBytes}.`,
      );
    }
    // Whole bytes, so that adding and subtracting entries always comes back to 0.
    const bytes = fixedBytes + Math.ceil(valueBytes);
    if (bytes > this.#maxEntryBytes) return false;

    const now = this.#now();
    if (!this.#fits(bytes)) this.#dropExpired(now);
    while (this.#oldest && !this.#fits(bytes)) this.#drop(this.#oldest);

    const entry: Entry<V> = {
      bytes,
      expiresAt: now + ttlMs,
      key,
      newer: undefined,
      older: undefined,
      value,
    };
    this.#entries.set(key, entry);
    this.#link(entry);
    this.#bytes += bytes;
    this.#nextExpiryAt = Math.min(this.#nextExpiryAt, entry.expiresAt);
    scheduleSweep(this, BoundedCache.#timedSweep);
    return true;
  }

  /**
   * Drops the entry under `key`, and keeps a load running for it from storing its result.
   *
   * @returns Whether an entry was held.
   */
  delete(key: string): boolean {
    this.#loads.delete(key);
    const entry = this.#entries.get(key);
    if (!entry) return false;
    this.#drop(entry);
    return true;
  }

  /** Drops every entry, and keeps the loads running from storing their results. */
  clear(): void {
    this.#loads.clear();
    this.#entries.clear();
    this.#oldest = undefined;
    this.#newest = undefined;
    this.#bytes = 0;
    this.#nextExpiryAt = Number.POSITIVE_INFINITY;
  }

  /**
   * The value under `key`, or what `load` resolves to, stored for later callers.
   *
   * Callers that miss while a load runs for the key wait on that load. Each leaves by its own
   * `signal` without disturbing the others, and the last to leave aborts the load; the next caller
   * then starts another. A failed load rejects its callers and is not stored. On Workers every miss
   * runs its own load, since a promise cannot settle once the request that created it has ended.
   *
   * @param load - Fetches the value. It serves every caller waiting, so it uses the signal it is
   *   handed, never one caller's, and sets its own timeout.
   * @param options.signal - This caller's cancellation or time limit.
   * @throws The reason of this caller's `signal`, or what `load` threw.
   */
  async getOrLoad(
    key: string,
    load: (signal: AbortSignal) => Promise<V>,
    { signal }: { signal?: AbortSignal | undefined } = {},
  ): Promise<V> {
    signal?.throwIfAborted();
    const held = this.get(key);
    if (held !== undefined) return held;
    const [running] = runtimeCaps.isWorkerLike ? [] : (this.#loads.get(key) ?? []);
    return await this.#wait(running ?? this.#start(key, load), signal);
  }

  /** What the process-wide timer calls. Returns whether anything left can expire. */
  static #timedSweep<T extends NonNullable<unknown> | null>(
    this: void,
    cache: BoundedCache<T>,
  ): boolean {
    cache.#dropExpired(cache.#now());
    return cache.#entries.size > 0;
  }

  #start(key: string, load: (signal: AbortSignal) => Promise<V>): Load<V> {
    const { promise, resolve } = Promise.withResolvers<V>();
    const started: Load<V> = {
      controller: new AbortController(),
      key,
      outcome: promise.then(
        (value) => {
          // Of a key's loads the first to finish is stored, since `set` takes the others out.
          if (this.#loads.get(key)?.has(started)) this.set(key, value);
          return value;
        },
        (error: unknown) => {
          this.#forget(started);
          throw error;
        },
      ),
      waiters: 0,
    };
    // Listed before `load` runs, which can write the key before it first waits.
    const running = this.#loads.get(key);
    if (running) running.add(started);
    else this.#loads.set(key, new Set([started]));
    resolve(Promise.try(load, started.controller.signal));
    return started;
  }

  /** Settles as `load` does, or rejects first with `signal`'s reason. */
  async #wait(load: Load<V>, signal: AbortSignal | undefined): Promise<V> {
    const left = Promise.withResolvers<never>();
    const leave = () => {
      left.reject(signal?.reason);
      load.waiters--;
      if (load.waiters > 0) return;
      this.#forget(load);
      load.controller.abort(signal?.reason);
    };
    load.waiters++;
    signal?.addEventListener('abort', leave, { once: true });
    try {
      return await Promise.race([load.outcome, left.promise]);
    } finally {
      signal?.removeEventListener('abort', leave);
    }
  }

  /** Keeps `load` from storing its result or being joined, and leaves its key's other loads. */
  #forget(load: Load<V>): void {
    const running = this.#loads.get(load.key);
    if (running?.delete(load) && running.size === 0) this.#loads.delete(load.key);
  }

  #fits(bytes: number): boolean {
    return this.#bytes + bytes <= this.#maxBytes && this.#entries.size < this.#maxEntries;
  }

  #dropExpired(now: number): void {
    if (now < this.#nextExpiryAt) return;
    this.#nextExpiryAt = Number.POSITIVE_INFINITY;
    for (const entry of this.#entries.values()) {
      if (entry.expiresAt > now) {
        this.#nextExpiryAt = Math.min(this.#nextExpiryAt, entry.expiresAt);
      } else {
        this.#drop(entry);
      }
    }
  }

  #drop(entry: Entry<V>): void {
    this.#entries.delete(entry.key);
    this.#unlink(entry);
    this.#bytes -= entry.bytes;
  }

  /** Puts `entry` at the most recently used end. */
  #link(entry: Entry<V>): void {
    entry.newer = undefined;
    entry.older = this.#newest;
    if (this.#newest) this.#newest.newer = entry;
    else this.#oldest = entry;
    this.#newest = entry;
  }

  #unlink({ newer, older }: Entry<V>): void {
    if (older) older.newer = newer;
    else this.#oldest = newer;
    if (newer) newer.older = older;
    else this.#newest = older;
  }
}

function isDuration(ms: number): boolean {
  return Number.isFinite(ms) && ms >= 0;
}
