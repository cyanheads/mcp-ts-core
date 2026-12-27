/**
 * @fileoverview BoundedCache and in-memory storage under real workerd, where a promise cannot settle
 * once the request that created it has ended and an isolate has no long-running timer: concurrent
 * misses each run their own load, and an entry that expires starts no timer.
 * @module tests/worker/bounded-cache.worker.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BoundedCache as BoundedCacheClass } from '@/utils/cache/boundedCache.js';

/** Both stores from a fresh module graph, which takes the timer functions installed right now. */
async function loadStores() {
  vi.resetModules();
  const { BoundedCache } = await import('@/utils/cache/boundedCache.js');
  const { InMemoryProvider } = await import('@/storage/providers/inMemory/inMemoryProvider.js');
  return { BoundedCache, InMemoryProvider };
}

const context = { requestId: 'worker-cache', timestamp: '2026-01-01T00:00:00.000Z' };

describe('BoundedCache under workerd', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Starts two misses on one key, whose loads the test settles by hand. */
  async function twoMisses(signal?: AbortSignal) {
    const { BoundedCache } = await loadStores();
    const cache: BoundedCacheClass<string> = new BoundedCache({
      name: 'worker',
      maxBytes: 1_000_000,
      ttlMs: 60_000,
    });
    const calls: Array<PromiseWithResolvers<string> & { signal: AbortSignal }> = [];
    const load = (loadSignal: AbortSignal) => {
      const call = Promise.withResolvers<string>();
      calls.push({ ...call, signal: loadSignal });
      return call.promise;
    };
    return {
      cache,
      calls,
      first: cache.getOrLoad('k', load, { signal }),
      load,
      second: cache.getOrLoad('k', load),
    };
  }

  it('runs a load for each concurrent miss, and stores the first value to arrive', async () => {
    const { cache, calls, first, load, second } = await twoMisses();
    expect(calls).toHaveLength(2);

    calls[1]?.resolve('second');
    await expect(second).resolves.toBe('second');
    await expect(cache.getOrLoad('k', load)).resolves.toBe('second');
    calls[0]?.resolve('first');
    await expect(first).resolves.toBe('first');
    expect(cache.get('k')).toBe('second');
    expect(calls).toHaveLength(2);
  });

  it('keeps the value of one load when the one started after it fails', async () => {
    const { cache, calls, first, second } = await twoMisses();
    calls[0]?.resolve('first');
    await expect(first).resolves.toBe('first');
    expect(cache.get('k')).toBe('first');

    calls[1]?.reject(new Error('down'));
    await expect(second).rejects.toThrow('down');
    expect(cache.get('k')).toBe('first');
  });

  it.each([
    ['set', (cache: BoundedCacheClass<string>) => cache.set('k', 'written'), 'written'],
    ['delete', (cache: BoundedCacheClass<string>) => cache.delete('k'), undefined],
    ['clear', (cache: BoundedCacheClass<string>) => cache.clear(), undefined],
  ] as const)(
    '%s() keeps every load running for the key from storing its value',
    async (_method, change, held) => {
      const { cache, calls, first, second } = await twoMisses();
      change(cache);
      calls[0]?.resolve('first');
      calls[1]?.resolve('second');
      await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
      expect(cache.get('k')).toBe(held);
    },
  );

  it('aborts only the load of the caller that leaves', async () => {
    const caller = new AbortController();
    const { calls, first, second } = await twoMisses(caller.signal);
    caller.abort(new Error('left'));
    await expect(first).rejects.toThrow('left');
    expect(calls.map((call) => call.signal.aborted)).toEqual([true, false]);

    calls[1]?.resolve('second');
    await expect(second).resolves.toBe('second');
  });

  it('starts no timer for an entry that expires, which goes once read or in the way', async () => {
    const startInterval = vi.spyOn(globalThis, 'setInterval');
    const { BoundedCache, InMemoryProvider } = await loadStores();
    let clock = 0;
    const cache = new BoundedCache<string>({
      name: 'worker',
      maxBytes: 1_000_000,
      maxEntries: 2,
      now: () => clock,
      ttlMs: 1_000,
    });
    cache.set('a', 'v');
    cache.set('b', 'v');
    await new InMemoryProvider().set('tenant', 'k', 'v', context, { ttl: 1 });
    expect(startInterval).not.toHaveBeenCalled();

    clock = 1_000;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(1);
    cache.set('c', 'v');
    cache.set('d', 'v');
    expect(cache.size).toBe(2);
    expect([cache.get('b'), cache.get('c'), cache.get('d')]).toEqual([undefined, 'v', 'v']);
  });

  it('keeps no record of a cache for metrics that nothing here collects', async () => {
    const { BoundedCache } = await loadStores();
    const { cacheUsage } = await import('@/utils/cache/cacheUsage.js');
    const cache = new BoundedCache<string>({ name: 'worker', maxBytes: 1_000, ttlMs: 1_000 });
    expect(cache.set('a', 'v')).toBe(true);
    expect(cacheUsage().size).toBe(0);
  });
});
