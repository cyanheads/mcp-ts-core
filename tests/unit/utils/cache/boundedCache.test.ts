/**
 * @fileoverview BoundedCache on Node and Bun: its limits against a model of what it should hold,
 * expiry, and loads shared by concurrent callers. `tests/worker/bounded-cache.worker.test.ts` covers
 * what differs on Workers.
 * @module tests/unit/utils/cache/boundedCache.test
 */
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { BoundedCache, type BoundedCacheOptions } from '@/utils/index.js';
import { requestContextService } from '@/utils/internal/requestContext.js';
import { CPU_COST_TIMEOUT_MS, fastestCpuMs } from '../../../helpers/cpu-time.js';

function createCache<V extends NonNullable<unknown> | null>(
  options: Partial<BoundedCacheOptions<V>> = {},
): BoundedCache<V> {
  return new BoundedCache<V>({ name: 'test', maxBytes: 1_000_000, ttlMs: 60_000, ...options });
}

/** A loader whose calls the test settles by hand. */
function manualLoader<V>() {
  const calls: Array<PromiseWithResolvers<V> & { signal: AbortSignal }> = [];
  const load = (signal: AbortSignal) => {
    const call = Promise.withResolvers<V>();
    calls.push({ ...call, signal });
    return call.promise;
  };
  return { calls, load };
}

const macrotask = () => new Promise((resolve) => setImmediate(resolve));

// Mocks first: a spy placed on a fake timer function puts that one back.
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('limits', () => {
  it('holds exactly what a model of its rules holds, through random operations', async () => {
    const MAX_BYTES = 3_000;
    const MAX_ENTRIES = 6;
    const MAX_ENTRY_BYTES = 1_500;
    interface Value {
      size: number;
      ttlMs: number;
    }
    const key = fc.integer({ min: 0, max: 11 }).map((index) => `key-${index}`);
    const operation = fc.oneof(
      {
        weight: 30,
        arbitrary: fc.record({
          kind: fc.constant('set' as const),
          key,
          // Tenths, whose sums a floating-point total would not subtract back to 0.
          size: fc.integer({ min: 0, max: 16_000 }).map((tenths) => tenths / 10),
          ttlMs: fc.oneof(
            { weight: 1, arbitrary: fc.constant(0) },
            { weight: 9, arbitrary: fc.integer({ min: 1, max: 500 }) },
          ),
        }),
      },
      { weight: 15, arbitrary: fc.record({ kind: fc.constant('get' as const), key }) },
      { weight: 4, arbitrary: fc.record({ kind: fc.constant('delete' as const), key }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('clear' as const) }) },
    );
    const steps = fc.array(fc.tuple(fc.integer({ min: 0, max: 40 }), operation), {
      minLength: 60,
      maxLength: 200,
    });

    // On failure fast-check prints the seed and the shortest failing sequence.
    await fc.assert(
      fc.property(steps, (sequence) => {
        let clock = 0;
        const cache = createCache<Value>({
          maxBytes: MAX_BYTES,
          maxEntries: MAX_ENTRIES,
          maxEntryBytes: MAX_ENTRY_BYTES,
          now: () => clock,
          sizeOf: (value) => value.size,
          ttlMs: (value) => value.ttlMs,
        });
        /** What should be held, least recently used first. */
        let model: Array<{ bytes: number; expiresAt: number; key: string; value: Value }> = [];
        const bytesHeld = () => model.reduce((total, entry) => total + entry.bytes, 0);
        const fits = (bytes: number) =>
          bytesHeld() + bytes <= MAX_BYTES && model.length < MAX_ENTRIES;

        for (const [elapsed, step] of sequence) {
          clock += elapsed;
          if (step.kind === 'clear') {
            cache.clear();
            model = [];
          } else {
            const held = model.find((entry) => entry.key === step.key);
            if (held) model = model.filter((entry) => entry !== held);
            if (step.kind === 'delete') {
              expect(cache.delete(step.key)).toBe(held !== undefined);
            } else if (step.kind === 'get') {
              const live = held && held.expiresAt > clock ? held : undefined;
              if (live) model.push(live);
              expect(cache.get(step.key)).toBe(live?.value);
            } else {
              const value = { size: step.size, ttlMs: step.ttlMs };
              const bytes = 200 + 2 * step.key.length + Math.ceil(step.size);
              const stored = step.ttlMs > 0 && bytes <= MAX_ENTRY_BYTES;
              if (stored) {
                if (!fits(bytes)) model = model.filter((entry) => entry.expiresAt > clock);
                while (!fits(bytes)) model.shift();
                model.push({ bytes, expiresAt: clock + step.ttlMs, key: step.key, value });
              }
              expect(cache.set(step.key, value)).toBe(stored);
            }
          }
          expect([cache.size, cache.bytes]).toEqual([model.length, bytesHeld()]);
          expect(cache.bytes).toBeLessThanOrEqual(MAX_BYTES);
        }

        for (const { key: held } of model) cache.delete(held);
        expect([cache.size, cache.bytes]).toEqual([0, 0]);
      }),
      { numRuns: 60 },
    );
  });

  it('counts the key, the estimated value, and 200 bytes for each entry by default', () => {
    const cache = createCache<{ text: string }>();
    cache.set('key', { text: 'abcde' });
    expect(cache.bytes).toBe(200 + 2 * 3 + (32 + 8 + 26));
    cache.set('key', { text: 'abc' });
    expect([cache.size, cache.bytes]).toEqual([1, 200 + 2 * 3 + (32 + 8 + 22)]);
  });

  it('drops the least recently used entry, a read counting as a use', () => {
    const cache = createCache<number>({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) cache.set(key, 1);
    cache.get('a');
    cache.get('c');
    cache.set('d', 1);
    expect(['a', 'b', 'c', 'd'].map((key) => cache.get(key))).toEqual([1, undefined, 1, 1]);
  });

  it('drops expired entries before one that is live but least recently used', () => {
    let clock = 0;
    const cache = createCache<number>({ maxEntries: 3, now: () => clock, ttlMs: (ms) => ms });
    cache.set('oldest', 1_000);
    cache.set('short', 10);
    cache.set('newest', 1_000);
    clock = 10;
    cache.set('added', 1_000);
    expect(['oldest', 'short', 'newest', 'added'].map((key) => cache.get(key))).toEqual([
      1_000,
      undefined,
      1_000,
      1_000,
    ]);
  });

  it('keeps an entry of exactly maxEntryBytes and refuses a larger one, dropping the old value', async () => {
    const cache = createCache<number>({ maxEntryBytes: 500, sizeOf: (size) => size });
    expect(cache.set('k', 298)).toBe(true);
    expect([cache.get('k'), cache.bytes]).toEqual([298, 500]);

    expect(cache.set('k', 299)).toBe(false);
    expect([cache.get('k'), cache.size, cache.bytes]).toEqual([undefined, 0, 0]);

    await expect(cache.getOrLoad('k', async () => 299)).resolves.toBe(299);
    expect(cache.size).toBe(0);
  });

  it('never stores more than maxBytes, whatever maxEntryBytes allows', () => {
    const cache = createCache<number>({
      maxBytes: 500,
      maxEntryBytes: 1_000,
      sizeOf: (size) => size,
    });
    expect(cache.set('k', 400)).toBe(false);
    expect(cache.set('k', 298)).toBe(true);
    expect(cache.bytes).toBe(500);
  });

  it('passes sizeOf and ttlMs the value and nothing else', () => {
    const received: unknown[][] = [];
    const record = (...args: unknown[]) => {
      received.push(args);
      return 1;
    };
    createCache<string>({ sizeOf: record, ttlMs: record }).set('k', 'value');
    expect(received).toEqual([['value'], ['value']]);
  });

  it.each([
    ['maxBytes', Number.NaN],
    ['maxBytes', 0],
    ['maxBytes', -1],
    ['maxBytes', 1.5],
    ['maxBytes', Number.POSITIVE_INFINITY],
    ['maxBytes', '64'],
    ['maxBytes', undefined],
    ['maxBytes', null],
    ['maxEntries', Number.NaN],
    ['maxEntries', 0],
    ['maxEntryBytes', Number.NaN],
    ['maxEntryBytes', 0],
    ['ttlMs', Number.NaN],
    ['ttlMs', -1],
    ['ttlMs', Number.POSITIVE_INFINITY],
    ['ttlMs', '60000'],
    ['ttlMs', undefined],
  ])('refuses to construct with %s: %s', (option, value) => {
    expect(() => createCache({ [option]: value })).toThrow(
      expect.objectContaining({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringMatching(
          new RegExp(`^BoundedCache "test": ${option} must be .*, got ${value}\\.$`),
        ),
      }),
    );
  });

  it.each([
    ['sizeOf', Number.NaN],
    ['sizeOf', undefined],
    ['sizeOf', -1],
    ['sizeOf', Number.POSITIVE_INFINITY],
    ['ttlMs', Number.NaN],
    ['ttlMs', undefined],
    ['ttlMs', -1],
  ])('fails the write when %s returns %s', async (option, result) => {
    const cache = createCache<string>({
      [option]: (value: string) => (value === 'ok' ? 1 : result),
    });
    cache.set('k', 'ok');
    const failure = {
      code: JsonRpcErrorCode.InternalError,
      message: expect.stringContaining(`${option} must return 0 or a positive number`),
    };

    expect(() => cache.set('k', 'bad')).toThrow(expect.objectContaining(failure));
    expect([cache.size, cache.bytes]).toEqual([0, 0]);
    await expect(cache.getOrLoad('k', async () => 'bad')).rejects.toMatchObject(failure);
    await expect(cache.getOrLoad('k', async () => 'ok')).resolves.toBe('ok');
  });

  it(
    'writes into a full cache at a cost its size barely changes',
    () => {
      // Enough to replace every entry of the larger cache, so each sample averages over the runtime's
      // own rebuilds of the `Map`.
      const WRITES = 50_000;
      const [small, large] = fastestCpuMs(
        [1_000, 50_000].map((size) => {
          const cache = createCache<number>({
            maxBytes: 1_000_000_000,
            maxEntries: size,
            sizeOf: () => 8,
          });
          let next = 0;
          while (next < size) cache.set(`key-${next++}`, 1);
          return () => {
            for (let write = 0; write < WRITES; write++) cache.set(`key-${next++}`, 1);
            expect(cache.size).toBe(size);
          };
        }),
      ) as [number, number];

      expect(large / small).toBeLessThan(8);
    },
    CPU_COST_TIMEOUT_MS,
  );
});

describe('expiry', () => {
  it('counts from the write, whatever is read since, on a clock looked up at each call', () => {
    const cache = createCache<string>({ ttlMs: 1_000 });
    vi.useFakeTimers();
    const start = Date.now();
    cache.set('k', 'v');
    vi.setSystemTime(start + 999);
    expect(cache.get('k')).toBe('v');
    vi.setSystemTime(start + 1_000);
    expect(cache.get('k')).toBeUndefined();
    expect([cache.size, cache.bytes]).toEqual([0, 0]);
  });

  it('takes a lifetime for each value, 0 returning it unstored', async () => {
    let clock = 0;
    const cache = createCache<string[]>({
      now: () => clock,
      ttlMs: (rows) => (rows.length === 0 ? 0 : rows.length * 100),
    });
    const load = vi.fn(async (): Promise<string[]> => []);
    await expect(cache.getOrLoad('empty', load)).resolves.toEqual([]);
    await expect(cache.getOrLoad('empty', load)).resolves.toEqual([]);
    expect([load.mock.calls.length, cache.size]).toEqual([2, 0]);

    cache.set('one', ['a']);
    cache.set('two', ['a', 'b']);
    clock = 100;
    expect([cache.get('one'), cache.get('two')]).toEqual([undefined, ['a', 'b']]);
  });

  it('serves nothing while its clock reads NaN', () => {
    const cache = createCache<string>({ now: () => Number.NaN });
    cache.set('k', 'v');
    expect(cache.get('k')).toBeUndefined();
  });

  it('releases expired entries on the timer in-memory storage uses, with no further call', async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const { BoundedCache: FreshCache } = await import('@/utils/cache/boundedCache.js');
    const { InMemoryProvider } = await import('@/storage/providers/inMemory/inMemoryProvider.js');
    const cache = new FreshCache<string>({
      name: 'swept',
      maxBytes: 1_000_000,
      ttlMs: (value) => (value === 'short' ? 1_000 : 90_000),
    });
    const storage = new InMemoryProvider();
    const context = requestContextService.createRequestContext({ operation: 'test' });
    expect(vi.getTimerCount()).toBe(0);

    cache.set('a', 'short');
    cache.set('b', 'long');
    await storage.set('tenant', 'k', 'v', context, { ttl: 1 });
    expect([vi.getTimerCount(), cache.size, storage.size]).toEqual([1, 2, 1]);

    vi.advanceTimersByTime(60_000);
    expect([vi.getTimerCount(), cache.size, storage.size]).toEqual([1, 1, 0]);
    vi.advanceTimersByTime(60_000);
    expect([vi.getTimerCount(), cache.size, cache.bytes]).toEqual([0, 0, 0]);
  });
});

describe('shared loads', () => {
  it('runs one load for concurrent callers and stores its value for later ones', async () => {
    const cache = createCache<{ id: number }>();
    const { calls, load } = manualLoader<{ id: number }>();
    const callers = [1, 2, 3].map(() => cache.getOrLoad('k', load));
    const other = cache.getOrLoad('other', load);
    expect(calls).toHaveLength(2);

    const value = { id: 1 };
    calls[0]?.resolve(value);
    calls[1]?.resolve({ id: 2 });
    for (const received of await Promise.all(callers)) expect(received).toBe(value);
    await expect(other).resolves.toEqual({ id: 2 });
    await expect(cache.getOrLoad('k', load)).resolves.toBe(value);
    expect(calls).toHaveLength(2);
  });

  it('rejects a caller that leaves with its own reason and no other caller', async () => {
    const cache = createCache<string>();
    const { calls, load } = manualLoader<string>();
    const starter = new AbortController();
    const joiner = new AbortController();
    const started = cache.getOrLoad('k', load, { signal: starter.signal });
    const joined = cache.getOrLoad('k', load, { signal: joiner.signal });
    const stayed = cache.getOrLoad('k', load);

    starter.abort(new Error('starter left'));
    await expect(started).rejects.toBe(starter.signal.reason);
    joiner.abort(new Error('joiner ran out of time'));
    await expect(joined).rejects.toBe(joiner.signal.reason);
    expect(calls[0]?.signal.aborted).toBe(false);

    calls[0]?.resolve('value');
    await expect(stayed).resolves.toBe('value');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['value', (call: PromiseWithResolvers<string>) => call.resolve('abandoned')],
    ['failure', (call: PromiseWithResolvers<string>) => call.reject(new Error('abandoned'))],
  ])(
    'aborts a load its last caller leaves, whose late %s reaches neither the cache nor the next caller',
    async (_label, settle) => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const cache = createCache<string>();
        const { calls, load } = manualLoader<string>();
        const first = new AbortController();
        const last = new AbortController();
        const leaving = [first, last].map((caller) =>
          cache.getOrLoad('k', load, { signal: caller.signal }),
        );
        const settled = Promise.allSettled(leaving);
        first.abort(new Error('first'));
        expect(calls[0]?.signal.aborted).toBe(false);
        last.abort(new Error('last'));
        expect(calls[0]?.signal.reason).toBe(last.signal.reason);
        await settled;

        const next = cache.getOrLoad('k', load);
        expect(calls).toHaveLength(2);
        expect(calls[1]?.signal.aborted).toBe(false);
        if (calls[0]) settle(calls[0]);
        await macrotask();
        expect(cache.get('k')).toBeUndefined();

        calls[1]?.resolve('fresh');
        await expect(next).resolves.toBe('fresh');
        expect(cache.get('k')).toBe('fresh');
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    },
  );

  it.each([
    ['set', (cache: BoundedCache<string>) => cache.set('k', 'written'), 'written', 1],
    ['delete', (cache: BoundedCache<string>) => cache.delete('k'), 'second load', 2],
    ['clear', (cache: BoundedCache<string>) => cache.clear(), 'second load', 2],
  ] as const)(
    '%s() during a load lets it answer its callers but not later ones',
    async (_method, change, later, loads) => {
      const cache = createCache<string>();
      const { calls, load } = manualLoader<string>();
      const waiting = cache.getOrLoad('k', load);
      change(cache);
      const after = cache.getOrLoad('k', load);

      calls[0]?.resolve('first load');
      await expect(waiting).resolves.toBe('first load');
      expect(cache.get('k')).toBe(loads === 1 ? 'written' : undefined);
      calls[1]?.resolve('second load');
      await expect(after).resolves.toBe(later);
      expect([calls.length, cache.get('k')]).toEqual([loads, later]);
    },
  );

  it.each([
    ['set', (cache: BoundedCache<string>) => cache.set('k', 'written'), 'written'],
    ['delete', (cache: BoundedCache<string>) => cache.delete('k'), undefined],
    ['clear', (cache: BoundedCache<string>) => cache.clear(), undefined],
  ] as const)(
    '%s() called by the loader itself, before it first waits, keeps its result out of the cache',
    async (_method, change, held) => {
      const cache = createCache<string>();
      const load = async () => {
        change(cache);
        return 'loaded';
      };
      await expect(cache.getOrLoad('k', load)).resolves.toBe('loaded');
      expect(cache.get('k')).toBe(held);
    },
  );

  it.each([
    [
      'throws before returning a promise',
      () => {
        throw new Error('down');
      },
    ],
    ['rejects', () => Promise.reject(new Error('down'))],
  ])(
    'gives every caller the error of a loader that %s, and loads again next time',
    async (_label, load) => {
      const cache = createCache<string>();
      const failing = vi.fn<(signal: AbortSignal) => Promise<string>>(load);
      const outcomes = await Promise.allSettled([
        cache.getOrLoad('k', failing),
        cache.getOrLoad('k', failing),
      ]);
      expect(outcomes).toEqual([
        { reason: new Error('down'), status: 'rejected' },
        { reason: new Error('down'), status: 'rejected' },
      ]);
      expect(failing).toHaveBeenCalledTimes(1);

      await expect(cache.getOrLoad('k', async () => 'up')).resolves.toBe('up');
    },
  );

  it('turns an already-aborted caller away before it reads or loads anything', async () => {
    const cache = createCache<string>();
    cache.set('held', 'v');
    const { calls, load } = manualLoader<string>();
    const signal = AbortSignal.abort(new Error('gone'));
    await expect(cache.getOrLoad('held', load, { signal })).rejects.toBe(signal.reason);
    await expect(cache.getOrLoad('missing', load, { signal })).rejects.toBe(signal.reason);
    expect(calls).toHaveLength(0);
  });

  it('leaves no listener on a signal that outlives its calls', async () => {
    const cache = createCache<string>();
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    await cache.getOrLoad('a', async () => 'v', { signal });
    await cache.getOrLoad('b', () => Promise.reject(new Error('down')), { signal }).catch(() => {});

    expect(add).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls).toEqual(add.mock.calls.map(([type, listener]) => [type, listener]));
  });

  it('caches null as a known miss, and its type leaves out undefined', async () => {
    const cache = createCache<string | null>();
    const load = vi.fn(async () => null);
    await cache.getOrLoad('k', load);
    await expect(cache.getOrLoad('k', load)).resolves.toBeNull();
    expect(load).toHaveBeenCalledTimes(1);

    // @ts-expect-error `undefined` means a miss, so it cannot also be a value.
    expect(createCache<string | undefined>().size).toBe(0);
  });
});
