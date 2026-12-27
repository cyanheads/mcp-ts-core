/**
 * @fileoverview What `cacheUsage()` reports for the caches of the process: totals by name, a name kept
 * at 0 once its caches are gone, and no cache kept in memory by being measured.
 * @module tests/unit/utils/cache/cacheUsage.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BoundedCache } from '@/utils/cache/boundedCache.js';
import { cacheUsage } from '@/utils/cache/cacheUsage.js';

/** A cache whose entries weigh 200 for bookkeeping, 2 for the key, and the value itself. */
function createCache(name: string): BoundedCache<number> {
  return new BoundedCache<number>({
    name,
    maxBytes: 1_000_000,
    sizeOf: (value) => value,
    ttlMs: 60_000,
  });
}

/** A collected cache: what holds it weakly finds nothing. */
function collectEveryCache(): void {
  vi.spyOn(WeakRef.prototype, 'deref').mockReturnValue(undefined);
}

describe('cacheUsage()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('follows a cache up and down, and back to 0', () => {
    const cache = createCache('follows');
    expect(cacheUsage().get('follows')).toEqual({ bytes: 0, entries: 0 });
    cache.set('a', 100);
    cache.set('b', 5);
    expect(cacheUsage().get('follows')).toEqual({ bytes: 509, entries: 2 });
    cache.set('a', 1);
    expect(cacheUsage().get('follows')).toEqual({ bytes: 410, entries: 2 });
    cache.delete('a');
    expect(cacheUsage().get('follows')).toEqual({ bytes: 207, entries: 1 });
    cache.clear();
    expect(cacheUsage().get('follows')).toEqual({ bytes: 0, entries: 0 });
  });

  it('sums the caches of one name and keeps other names apart', () => {
    const caches = [createCache('shared'), createCache('shared'), createCache('alone')];
    caches.forEach((cache, index) => {
      cache.set('k', index + 1);
    });
    expect(cacheUsage().get('shared')).toEqual({ bytes: 407, entries: 2 });
    expect(cacheUsage().get('alone')).toEqual({ bytes: 205, entries: 1 });
  });

  it('reports 0 under a name whose caches are gone, and starts again with a new one', () => {
    createCache('gone').set('k', 1);
    expect(cacheUsage().get('gone')).toEqual({ bytes: 203, entries: 1 });
    collectEveryCache();
    expect(cacheUsage().get('gone')).toEqual({ bytes: 0, entries: 0 });

    const later = createCache('gone');
    vi.restoreAllMocks();
    later.set('k', 2);
    expect(cacheUsage().get('gone')).toEqual({ bytes: 204, entries: 1 });
  });

  it('names no cache its constructor refused', () => {
    expect(() => new BoundedCache({ name: 'refused', maxBytes: 0, ttlMs: 1 })).toThrow(
      'positive safe integer',
    );
    expect(cacheUsage().has('refused')).toBe(false);
  });
});
