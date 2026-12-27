/**
 * @fileoverview Unit tests for `RowSource`: how a registration pulls a caller's
 * rows, and that it closes their iterator at most once.
 * @module tests/unit/services/canvas/rowSource.test
 */

import { describe, expect, it } from 'vitest';
import { RowSource } from '@/services/canvas/core/rowSource.js';

type Pull = () => IteratorResult<{ id: number }>;

/** Rows from `next`, with a count of how often the iterator was closed. */
function recorded(next: Pull | (() => Promise<IteratorResult<{ id: number }>>)) {
  const calls = { closed: 0 };
  const iterator = {
    next,
    return: () => {
      calls.closed += 1;
      return { done: true, value: undefined };
    },
  };
  return { calls, iterator };
}

const syncRows = (next: Pull) => {
  const { calls, iterator } = recorded(next);
  return { calls, rows: { [Symbol.iterator]: () => iterator } as Iterable<{ id: number }> };
};

const asyncRows = (next: () => Promise<IteratorResult<{ id: number }>>) => {
  const { calls, iterator } = recorded(next);
  return {
    calls,
    rows: { [Symbol.asyncIterator]: () => iterator } as unknown as AsyncIterable<{ id: number }>,
  };
};

const failure = new Error('upstream went away');

describe('RowSource', () => {
  it('answers a sync source without a promise and an async one with a promise', async () => {
    const sync = new RowSource([{ id: 1 }]).next();
    const pulled = new RowSource(asyncRows(async () => ({ done: false, value: { id: 2 } })).rows);
    const async = pulled.next();

    expect(sync).toEqual({ done: false, value: { id: 1 } });
    expect(async).toBeInstanceOf(Promise);
    await expect(async).resolves.toEqual({ done: false, value: { id: 2 } });
  });

  it('closes a source stopped early once, however often it is asked', async () => {
    const { calls, rows } = syncRows(() => ({ done: false, value: { id: 1 } }));
    const source = new RowSource(rows);
    source.next();

    await source.close();
    await source.close();

    expect(calls.closed).toBe(1);
  });

  it('closes a source whose pull never settles', async () => {
    const { calls, rows } = asyncRows(() => new Promise(() => {}));
    const source = new RowSource(rows);
    void source.next();

    await source.close();

    expect(calls.closed).toBe(1);
  });

  it.each([
    ['sync', () => syncRows(() => ({ done: true, value: undefined }))],
    ['async', () => asyncRows(async () => ({ done: true, value: undefined }))],
  ])('leaves a %s source that ran out alone', async (_kind, make) => {
    const { calls, rows } = make();
    const source = new RowSource(rows);
    await source.next();

    await source.close();

    expect(calls.closed).toBe(0);
  });

  it('leaves a sync source that threw alone, and passes its error on', async () => {
    const { calls, rows } = syncRows(() => {
      throw failure;
    });
    const source = new RowSource(rows);

    expect(() => source.next()).toThrow(failure);
    await source.close();

    expect(calls.closed).toBe(0);
  });

  it('leaves an async source that rejected alone, and passes its error on', async () => {
    const { calls, rows } = asyncRows(() => Promise.reject(failure));
    const source = new RowSource(rows);

    await expect(source.next()).rejects.toBe(failure);
    await source.close();

    expect(calls.closed).toBe(0);
  });
});
