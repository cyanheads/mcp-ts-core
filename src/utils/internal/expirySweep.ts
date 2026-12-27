/**
 * @fileoverview One timer for the process that releases expired entries from every in-memory store
 * holding any, so a value nobody asks for again still leaves memory. Node and Bun only: a Workers
 * isolate is short-lived and has no long-running timer.
 * @module src/utils/internal/expirySweep
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { runtimeCaps } from '@/utils/internal/runtime.js';

/** Time between sweeps, so the longest an entry outlives its expiry in memory. */
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Taken when the module loads. Read when the timer starts, they would be a test's own under
 * `vi.useFakeTimers()`, and `vi.runAllTimersAsync()` would run the clock forward to the last expiry.
 */
const startInterval = setInterval;
const stopInterval = clearInterval;

/**
 * Runs its callback in the async context this module loaded in. A timer keeps the context it starts
 * in, and this one starts inside whichever request first stores an entry that expires: that
 * request's auth would stay in memory, and every sweep would log as its tenant.
 */
const runOutsideRequests = AsyncLocalStorage.snapshot();

/** Each scheduled store and the function that sweeps it. */
const sweeps = new Map<WeakRef<object>, (owner: object) => boolean>();
const scheduled = new WeakSet<object>();
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Sweeps `owner` once a minute until `sweep` reports that nothing it still holds can expire. Call it
 * after storing an entry that expires: it does nothing while `owner` is scheduled, or on Workers.
 *
 * @param owner - The store. Held weakly, so scheduling never keeps it in memory.
 * @param sweep - Drops what has expired and returns whether anything left can expire. It is held for
 *   as long as `owner` is scheduled, so it reaches the store through its argument, never a closure.
 */
export function scheduleSweep<T extends object>(owner: T, sweep: (owner: T) => boolean): void {
  if (!runtimeCaps.isNode || runtimeCaps.isWorkerLike || scheduled.has(owner)) return;
  scheduled.add(owner);
  sweeps.set(new WeakRef(owner), sweep as (owner: object) => boolean);
  if (timer) return;
  timer = runOutsideRequests(() => startInterval(sweepAll, SWEEP_INTERVAL_MS));
  timer.unref();
}

function sweepAll(): void {
  for (const [ref, sweep] of sweeps) {
    const owner = ref.deref();
    if (owner && sweep(owner)) continue;
    sweeps.delete(ref);
    if (owner) scheduled.delete(owner);
  }
  if (sweeps.size > 0) return;
  stopInterval(timer);
  timer = undefined;
}
