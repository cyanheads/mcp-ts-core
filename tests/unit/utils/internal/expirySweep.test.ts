/**
 * @fileoverview The process-wide expiry sweep at its own seam: when its timer runs, what it holds,
 * and which context it runs in. The stores that use it prove only their wiring, in their own suites.
 * @module tests/unit/utils/internal/expirySweep.test
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { scheduleSweep } from '@/utils/internal/expirySweep.js';

const MINUTE_MS = 60_000;

/** The sweep from a fresh module graph, which takes the timer functions installed right now. */
async function loadSweep(): Promise<typeof scheduleSweep> {
  vi.resetModules();
  return (await import('@/utils/internal/expirySweep.js')).scheduleSweep;
}

// Mocks first: a spy placed on a fake timer function puts that one back.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('with fake timers installed before the module loads', () => {
  it('sweeps every scheduled store once a minute on one timer', async () => {
    vi.useFakeTimers();
    const schedule = await loadSweep();
    expect(vi.getTimerCount()).toBe(0);
    const first = { name: 'first' };
    const second = { name: 'second' };
    const sweep = vi.fn((_store: { name: string }) => true);

    schedule(first, sweep);
    vi.advanceTimersByTime(MINUTE_MS / 2);
    schedule(second, sweep);
    schedule(first, sweep);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(MINUTE_MS / 2 - 1);
    expect(sweep).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sweep.mock.calls).toEqual([[first], [second]]);
    vi.advanceTimersByTime(MINUTE_MS);
    expect(sweep.mock.calls).toEqual([[first], [second], [first], [second]]);
  });

  it('drops a store with nothing left to expire, and stops with the last one', async () => {
    vi.useFakeTimers();
    const schedule = await loadSweep();
    const lasting = {};
    const spent = {};
    const sweepLasting = vi.fn(() => true);
    const sweepSpent = vi.fn(() => false);
    schedule(lasting, sweepLasting);
    schedule(spent, sweepSpent);

    vi.advanceTimersByTime(2 * MINUTE_MS);
    expect(sweepSpent).toHaveBeenCalledTimes(1);
    expect(sweepLasting).toHaveBeenCalledTimes(2);

    sweepLasting.mockReturnValue(false);
    vi.advanceTimersByTime(MINUTE_MS);
    expect(vi.getTimerCount()).toBe(0);

    schedule(spent, sweepSpent);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(MINUTE_MS);
    expect(sweepSpent).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts a timer the process can exit without waiting for', async () => {
    vi.useFakeTimers();
    const startInterval = vi.spyOn(globalThis, 'setInterval');
    const schedule = await loadSweep();
    schedule({}, () => true);

    expect(startInterval).toHaveBeenCalledTimes(1);
    expect(startInterval.mock.results[0]?.value.hasRef()).toBe(false);
  });
});

describe('with fake timers installed after the module loads', () => {
  it('leaves the timer count and the fake clock alone', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const sweep = vi.fn(() => true);
    const store = {};
    scheduleSweep(store, sweep);
    expect(vi.getTimerCount()).toBe(0);

    await vi.runAllTimersAsync();
    expect(Date.now()).toBe(start);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('stops its real timer, which a faked clearInterval would not know', async () => {
    const callbacks: Array<() => void> = [];
    const timer = { unref: vi.fn() };
    const stopInterval = vi.fn();
    vi.stubGlobal('setInterval', (callback: () => void) => {
      callbacks.push(callback);
      return timer;
    });
    vi.stubGlobal('clearInterval', stopInterval);
    const schedule = await loadSweep();
    vi.unstubAllGlobals();
    vi.useFakeTimers();

    schedule({}, () => false);
    expect(callbacks).toHaveLength(1);
    callbacks[0]?.();
    expect(stopInterval.mock.calls).toEqual([[timer]]);
  });
});

it('runs outside the async context of the call that started it', async () => {
  const startInterval = setInterval;
  vi.stubGlobal('setInterval', (callback: () => void) => startInterval(callback, 1));
  const schedule = await loadSweep();
  const request = new AsyncLocalStorage<string>();
  /** The request a callback on a real timer started inside one runs as. */
  const seenBy = (start: (callback: () => void) => void) =>
    request.run('request-1', () => {
      const seen = Promise.withResolvers<string | undefined>();
      start(() => seen.resolve(request.getStore()));
      return seen.promise;
    });

  await expect(
    seenBy((callback) => {
      const plain = startInterval(() => {
        clearInterval(plain);
        callback();
      }, 1);
    }),
  ).resolves.toBe('request-1');

  const store = {};
  await expect(
    seenBy((callback) =>
      schedule(store, () => {
        callback();
        return false;
      }),
    ),
  ).resolves.toBeUndefined();
});

it('never keeps a store in memory', async () => {
  const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;
  if (!bun) v8.setFlagsFromString('--expose-gc');
  const collectGarbage: () => void = bun ? () => bun.gc(true) : vm.runInNewContext('gc');
  const scheduleDiscarded = () =>
    Array.from({ length: 50 }, (_, index) => {
      const store = { payload: new Uint8Array(1024), index };
      scheduleSweep(store, () => true);
      return new WeakRef(store);
    });

  const stores = scheduleDiscarded();
  for (let turn = 0; turn < 5; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
    collectGarbage();
  }

  // Bun's collector scans the stack conservatively, so a stray pointer can hold one or two back.
  expect(stores.filter((store) => store.deref()).length).toBeLessThan(5);
});

it('lets a process exit with an entry still a day from expiring', () => {
  const script = `
    const src = ${JSON.stringify(new URL('../../../../src/', import.meta.url).href)};
    const startInterval = setInterval;
    const intervals = [];
    globalThis.setInterval = (callback, delayMs) => {
      intervals.push(delayMs);
      return startInterval(callback, delayMs);
    };
    const { InMemoryProvider } = await import(src + 'storage/providers/inMemory/inMemoryProvider.ts');
    const provider = new InMemoryProvider();
    const context = { requestId: 'child', timestamp: '2026-01-01T00:00:00.000Z' };
    await provider.set('tenant-a', 'key', 'value', context, { ttl: 86_400 });
    process.on('exit', () => console.log(JSON.stringify({ intervals, size: provider.size })));
  `;
  const hooks = new URL('../../../helpers/source-hooks.ts', import.meta.url).href;
  const args = process.versions.bun
    ? ['-e', script]
    : ['--import', hooks, '--input-type=module', '-e', script];
  const child = spawnSync(process.execPath, args, {
    cwd: new URL('../../../../', import.meta.url),
    encoding: 'utf8',
    timeout: 30_000,
  });

  expect(child, child.stderr).toMatchObject({ signal: null, status: 0 });
  expect(JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '')).toEqual({
    intervals: [MINUTE_MS],
    size: 1,
  });
}, 40_000);
