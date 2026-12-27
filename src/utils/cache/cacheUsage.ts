/**
 * @fileoverview What every `BoundedCache` in the process holds, by name, for the `mcp.cache.*`
 * gauges. Node and Bun only: a Workers isolate collects no metrics.
 * @module src/utils/cache/cacheUsage
 */
import { runtimeCaps } from '@/utils/internal/runtime.js';

/** What a cache reports about itself. */
interface MeasuredCache {
  readonly bytes: number;
  readonly name: string;
  readonly size: number;
}

/** What the caches of one name hold together. */
export interface CacheUsage {
  bytes: number;
  entries: number;
}

/**
 * Live caches by name, held weakly, so that being measured keeps none in memory. A name stays after
 * its caches are gone, and reports 0: a cumulative export repeats the last value of a series that
 * stops being observed.
 */
const cachesByName = new Map<string, Set<WeakRef<MeasuredCache>>>();

/** Measures `cache` for as long as something else holds it. */
export function trackCache(cache: MeasuredCache): void {
  if (runtimeCaps.isWorkerLike) return;
  const named = cachesByName.get(cache.name) ?? new Set();
  for (const ref of named) if (!ref.deref()) named.delete(ref);
  named.add(new WeakRef(cache));
  cachesByName.set(cache.name, named);
}

/** Totals for each name ever tracked. Caches that share one are summed, since a series keeps one value. */
export function cacheUsage(): Map<string, CacheUsage> {
  const usage = new Map<string, CacheUsage>();
  for (const [name, named] of cachesByName) {
    const total: CacheUsage = { bytes: 0, entries: 0 };
    for (const ref of named) {
      const cache = ref.deref();
      if (!cache) continue;
      total.bytes += cache.bytes;
      total.entries += cache.size;
    }
    usage.set(name, total);
  }
  return usage;
}
