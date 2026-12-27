/**
 * @fileoverview Size estimates for the values a cache holds: what each part costs, that shared and
 * cyclic references count once, and that counting stops at the limit.
 * @module tests/unit/utils/cache/estimateHeapBytes.test
 */
import { describe, expect, it } from 'vitest';

import { estimateHeapBytes } from '@/utils/cache/estimateHeapBytes.js';

const estimate = (value: unknown) => estimateHeapBytes(value, Number.POSITIVE_INFINITY);

const MIB = 1024 * 1024;

describe('estimateHeapBytes', () => {
  it.each([
    ['null', null, 0],
    ['a number', 1.5, 0],
    ['a string: 16 and 2 a character', 'abcde', 26],
    ['an object: 32 and 8 a field, its names free', { id: 1, label: 'abcde' }, 32 + 16 + 26],
    [
      'a field holding a number that is no 32-bit integer: 16 more',
      { ratio: 1.5, at: 1_766_800_000_000, id: 2 ** 31 - 1, floor: -(2 ** 31) },
      32 + 32 + 2 * 16,
    ],
    ['an array: 32 and 8 an element, its numbers free', [1.5, 'abcde', null], 32 + 24 + 26],
    ['a Map: 32 and 48 an entry, keys counted', new Map([['ab', 'abcde']]), 32 + 48 + 20 + 26],
    ['a Set: 32 and 32 an entry', new Set(['ab', 3]), 32 + 64 + 20],
    ['a class instance with no fields', new Date(0), 32],
    ['an ArrayBuffer', new ArrayBuffer(1000), 1032],
    ['a 1 MiB typed array', new Uint8Array(MIB), MIB + 64],
    ['a 1 MiB Buffer', Buffer.alloc(MIB), MIB + 64],
    [
      'a view of part of a buffer, which holds all of it',
      new Uint8Array(MIB).subarray(0, 8),
      MIB + 64,
    ],
    ['a SharedArrayBuffer', new SharedArrayBuffer(1000), 1032],
    ['a 1 MiB view of a SharedArrayBuffer', new Uint8Array(new SharedArrayBuffer(MIB)), MIB + 64],
  ])('counts %s', (_label, value, bytes) => {
    expect(estimate(value)).toBe(bytes);
  });

  it('counts field names only in an object with more than 64 of them', () => {
    const withFields = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${100 + index}`, 0]));

    expect(estimate(withFields(64))).toBe(32 + 64 * 8);
    expect(estimate(withFields(65))).toBe(32 + 65 * (8 + 16 + 2 * 4));
  });

  it('counts an object once however often it is reached, at every depth', () => {
    const shared = { text: 'abcde' };
    expect(estimate([shared, { inner: [shared] }, shared])).toBe(
      32 + 24 + (32 + 8 + 26) + (32 + 8) + (32 + 8),
    );

    const buffer = new ArrayBuffer(1000);
    expect(estimate([new Uint8Array(buffer), new DataView(buffer)])).toBe(48 + 32 + 32 + 1032);
  });

  it('ends on cycles through objects, arrays, Maps, and Sets', () => {
    const node: Record<string, unknown> = { name: 'ab' };
    node.children = [{ parent: node }];
    node.index = new Map([['ab', node]]);
    node.seen = new Set([node]);

    expect(estimate(node)).toBe(32 + 32 + 20 + (32 + 8) + (32 + 8) + (32 + 48 + 20) + (32 + 32));
  });

  it('walks nesting far deeper than the call stack', () => {
    let nested: Record<string, unknown> = {};
    for (let depth = 0; depth < 200_000; depth++) nested = { nested };

    expect(estimate(nested)).toBe(200_000 * 40 + 32);
  });

  it.each([
    ['array', [1], 40],
    ['Map', new Map([[1, 1]]), 80],
    ['Set', new Set([1]), 64],
    ['object', { field: 1 }, 40],
  ])('does not walk an %s that is past the limit by itself', (_label, collection, bytes) => {
    let walks = 0;
    if (Symbol.iterator in collection) {
      const items = [...collection];
      Object.defineProperty(collection, Symbol.iterator, {
        value: () => {
          walks++;
          return items[Symbol.iterator]();
        },
      });
    } else {
      Object.defineProperty(collection, 'field', { get: () => walks++ });
    }

    expect(estimateHeapBytes(collection, bytes - 1)).toBe(bytes);
    expect(walks).toBe(0);
    expect(estimateHeapBytes(collection, bytes)).toBe(bytes);
    expect(walks).toBe(1);
  });
});
