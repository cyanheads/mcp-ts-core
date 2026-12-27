/**
 * @fileoverview Tests for schema inference — the type a column takes from the
 * values seen in it, whether every row is at hand (`inferSchemaFromRows`) or
 * they arrive one by one (`SchemaInference`, which drives `registerTable` when
 * no explicit schema is provided). Refinement #4 in issue #97.
 * @module tests/unit/canvas/schemaSniffer.test
 */

import { describe, expect, it } from 'vitest';

import { type Row, RowSource } from '@/services/canvas/core/rowSource.js';
import {
  inferSchemaFromRows,
  readSample,
  SchemaInference,
} from '@/services/canvas/core/schemaSniffer.js';

/** 2^53 + 1, which a DOUBLE rounds to 2^53. */
const PAST_DOUBLE = 9_007_199_254_740_993n;

/** The values a column holds, and the type that keeps every one of them as it is. */
const COLUMNS: readonly (readonly [string, readonly unknown[], string])[] = [
  ['strings', ['a', 'b'], 'VARCHAR'],
  ['whole numbers', [1, 2], 'BIGINT'],
  ['decimals', [1.5, 2.7], 'DOUBLE'],
  ['booleans', [true, false], 'BOOLEAN'],
  ['plain objects', [{ a: 1 }, { b: 2 }], 'JSON'],
  ['arrays', [[1, 2], [3]], 'JSON'],
  ['dates', [new Date(0), new Date(1)], 'JSON'],
  ['bigints', [1n, 2n], 'BIGINT'],
  ['nulls', [null, null], 'VARCHAR'],
  ['undefined values', [undefined, undefined], 'VARCHAR'],
  ['whole numbers and nulls', [1, null, undefined], 'BIGINT'],
  ['whole numbers and decimals', [1, 1.5], 'DOUBLE'],
  ['whole numbers and a bigint past 2^53', [1, PAST_DOUBLE], 'BIGINT'],
  ['decimals and a bigint a DOUBLE holds', [1.5, 2n ** 53n], 'DOUBLE'],
  ['decimals and a bigint past 2^53', [1.5, PAST_DOUBLE], 'VARCHAR'],
  ['whole numbers, decimals, and a bigint past -2^53', [1, 1.5, -PAST_DOUBLE], 'VARCHAR'],
  ['whole numbers and a number past 64 bits', [1, 2 ** 63], 'DOUBLE'],
  ['the least 64-bit number', [-(2 ** 63)], 'BIGINT'],
  ['a bigint past 64 bits', [1, 2n ** 63n], 'VARCHAR'],
  ['a number past 64 bits and a bigint past 2^53', [2 ** 63, PAST_DOUBLE], 'VARCHAR'],
  ['whole numbers and NaN', [1, Number.NaN], 'DOUBLE'],
  ['strings and numbers', ['a', 1], 'VARCHAR'],
  ['booleans and strings', [true, 'yes'], 'VARCHAR'],
  ['booleans and numbers', [true, 1], 'VARCHAR'],
  ['objects and strings', [{ a: 1 }, 'plain'], 'VARCHAR'],
  ['objects and booleans', [{ a: 1 }, true], 'JSON'],
  ['objects and numbers', [{ a: 1 }, 1, 2.5, PAST_DOUBLE], 'JSON'],
  ['objects and an infinity', [{ a: 1 }, Number.POSITIVE_INFINITY], 'VARCHAR'],
];

describe('inferSchemaFromRows', () => {
  // Inferred schemas always emit nullable: true (issue #221)
  it.each(COLUMNS)('types a column of %s', (_label, values, type) => {
    const rows = values.map((x) => ({ x }));
    expect(inferSchemaFromRows(rows)).toEqual([{ name: 'x', type, nullable: true }]);
    expect(inferSchemaFromRows(rows.toReversed())).toEqual([{ name: 'x', type, nullable: true }]);
  });

  it('preserves first-appearance column order', () => {
    const schema = inferSchemaFromRows([
      { a: 1, b: 'x' },
      { c: true, b: 'y', a: 2 },
    ]);
    expect(schema.map((c) => c.name)).toEqual(['a', 'b', 'c']);
  });

  it('reads a key every object inherits only from a row that holds it', () => {
    const rows: Record<string, unknown>[] = [{ constructor: 7 }, {}, { constructor: null }];
    expect(inferSchemaFromRows(rows)).toEqual([
      { name: 'constructor', type: 'BIGINT', nullable: true },
    ]);
  });

  it('returns an empty schema for a single empty-object row (rows.length !== 0, but no columns)', () => {
    expect(inferSchemaFromRows([{}])).toEqual([]);
  });

  it('throws on empty input', () => {
    expect(() => inferSchemaFromRows([])).toThrow(/empty input/i);
  });
});

describe('readSample', () => {
  /** A row whose `name` its class answers from a field no copy of the row would carry. */
  class Reading {
    [column: string]: unknown;
    #name = '';
    constructor(id: number) {
      this.move(id);
    }
    move(id: number): this {
      this.id = id;
      this.#name = `row-${id}`;
      return this;
    }
    get name() {
      return this.#name;
    }
  }

  it.each(['a generator', 'an async generator'])(
    'reads each cell before the next row is asked for, from %s that reuses one object',
    async (kind) => {
      function* sync(): Generator<Row> {
        const row: Row = {};
        for (const v of [1, 2, 3]) {
          row.v = v;
          yield row;
        }
      }
      async function* async() {
        yield* sync();
      }
      const source = new RowSource<Row>(kind === 'a generator' ? sync() : async());
      expect(await readSample(source, 10)).toEqual([{ v: 1 }, { v: 2 }, { v: 3 }]);
    },
  );

  it('gives a row no value for a key its object gained after it was read', async () => {
    function* source(): Generator<Row> {
      const row: Row = { v: 1 };
      yield row;
      yield Object.assign(row, { v: 2, note: 'later' });
    }
    expect(await readSample(new RowSource(source()), 10)).toEqual([
      { v: 1, note: undefined },
      { v: 2, note: 'later' },
    ]);
  });

  it('gives every row each key of the sample, one it answers through a getter included', async () => {
    const rows: Row[] = [new Reading(1), { id: 2, name: 'row-2', note: 'x' }, new Reading(3)];
    expect(await readSample(new RowSource(rows), 10)).toEqual([
      { id: 1, name: 'row-1', note: undefined },
      { id: 2, name: 'row-2', note: 'x' },
      { id: 3, name: 'row-3', note: undefined },
    ]);
  });

  it('reads a getter of a reused object as each row arrives, once a row has listed its key', async () => {
    function* source(): Generator<Row> {
      yield { id: 0, name: 'row-0' };
      const cursor = new Reading(1);
      yield cursor;
      yield cursor.move(2);
    }
    expect(await readSample(new RowSource(source()), 10)).toEqual([
      { id: 0, name: 'row-0' },
      { id: 1, name: 'row-1' },
      { id: 2, name: 'row-2' },
    ]);
  });

  it('holds a key named like an Object.prototype member only from a row that owns it', async () => {
    const rows: Row[] = [{ a: 1 }, JSON.parse('{"__proto__":"p","constructor":"c"}')];
    const sample = await readSample(new RowSource(rows), 10);
    expect(sample.map((row) => Object.entries(row))).toEqual([
      [
        ['a', 1],
        ['__proto__', undefined],
        ['constructor', undefined],
      ],
      [
        ['a', undefined],
        ['__proto__', 'p'],
        ['constructor', 'c'],
      ],
    ]);
    expect(inferSchemaFromRows(sample).map((column) => column.name)).toEqual([
      'a',
      '__proto__',
      'constructor',
    ]);
  });

  it('stops at the count it is given and leaves the rest in the source', async () => {
    const source = new RowSource([{ v: 1 }, { v: 2 }, { v: 3 }]);
    expect(await readSample(source, 2)).toEqual([{ v: 1 }, { v: 2 }]);
    expect(source.next()).toEqual({ done: false, value: { v: 3 } });
  });

  it('throws when the signal aborts while a row is read, or as the source ends', async () => {
    for (const last of [true, false]) {
      const controller = new AbortController();
      const reason = new Error('cancelled');
      async function* source(): AsyncGenerator<Row> {
        yield { v: 1 };
        controller.abort(reason);
        if (!last) yield { v: 2 };
      }
      await expect(readSample(new RowSource(source()), 10, controller.signal)).rejects.toBe(reason);
    }
  });
});

describe('SchemaInference · rows after the sample', () => {
  it.each(COLUMNS.filter(([, values]) => values.length > 1))(
    'ends at the type all the values give when only the first of %s was sampled',
    (_label, values, type) => {
      const [first, ...later] = values.map((x) => ({ x }));
      const inference = new SchemaInference([first as { x: unknown }]);
      for (const row of later) inference.observe(row);
      expect(inference.schema).toEqual([{ name: 'x', type, nullable: true }]);
    },
  );

  it.each([
    [1, '7', 'BIGINT'],
    [1, '-7', 'BIGINT'],
    [1, '9007199254740993', 'BIGINT'],
    [1, '2.5', 'DOUBLE'],
    [1.5, '7', 'DOUBLE'],
    [1.5, '1e+21', 'DOUBLE'],
    [1.5, '9007199254740993', 'VARCHAR'],
  ])('reads a later number sent as text as that number: %j, then %j', (first, text, type) => {
    const inference = new SchemaInference([{ x: first }]);
    inference.observe({ x: text });
    expect(inference.schema).toEqual([{ name: 'x', type, nullable: true }]);
  });

  it.each([
    ...['', ' ', '007', '1.0', '+7', ' 7', '1e3', '0x10', '-0', '1,234', 'NaN', 'Infinity'],
    ...['9223372036854775808', '1'.repeat(400)],
  ])('keeps later text a number would respell as text: %j', (text) => {
    const inference = new SchemaInference([{ x: 1 }]);
    expect(inference.observe({ x: text })).toEqual([{ from: 'BIGINT', name: 'x', to: 'VARCHAR' }]);
  });

  it.each([
    ['text', 'a'],
    ['a number sent as text', '1'],
    ['a boolean', true],
    ['an object', { a: 1 }],
    ['nothing', null],
  ])('keeps a later number sent as text as text in a column sampled as %s', (_label, first) => {
    const inference = new SchemaInference([{ x: first }]);
    inference.observe({ x: '7' });
    expect(inference.schema).toEqual([{ name: 'x', type: 'VARCHAR', nullable: true }]);
  });

  it('keeps a number sent as text as text inside the sample', () => {
    const sample = [{ x: 1 }, { x: '7' }];
    for (const rows of [sample, sample.toReversed()]) {
      expect(new SchemaInference(rows).schema).toEqual([
        { name: 'x', type: 'VARCHAR', nullable: true },
      ]);
    }
  });

  it('names each column a row retypes, and answers undefined for a row that fits', () => {
    const inference = new SchemaInference([{ a: 1, b: null, c: 'x' }]);
    expect(inference.observe({ a: 2, b: null, c: 'y' })).toBeUndefined();
    expect(inference.observe({ a: 2.5, b: true, c: 3 })).toEqual([
      { from: 'BIGINT', name: 'a', to: 'DOUBLE' },
      { from: 'VARCHAR', name: 'b', to: 'BOOLEAN' },
    ]);
    expect(inference.observe({ a: 3, b: false, c: 'z' })).toBeUndefined();
    expect(inference.observe({ a: 'text' })).toEqual([
      { from: 'DOUBLE', name: 'a', to: 'VARCHAR' },
    ]);
    expect(inference.observe({ a: { any: 1 }, b: null })).toBeUndefined();
  });

  it('does not look at a key the sample did not hold', () => {
    const inference = new SchemaInference([{ a: 1 }]);
    expect(inference.observe({ a: 2, late: 'x' })).toBeUndefined();
    expect(inference.schema.map((c) => c.name)).toEqual(['a']);
  });
});
