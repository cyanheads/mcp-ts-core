/**
 * @fileoverview Tests for the walk that counts `JSON.stringify` output bytes without building it.
 * @module tests/utils/internal/jsonByteLength.test
 */

import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { jsonByteLength } from '../../../../src/utils/internal/jsonByteLength.js';
import { CPU_COST_TIMEOUT_MS, expectLinearCost } from '../../../helpers/cpu-time.js';

/** UTF-8 bytes of a string, read before any test removes `Buffer`. */
const utf8Bytes = Buffer.byteLength.bind(Buffer);

/** What `JSON.stringify` writes, in UTF-8 bytes; `undefined` when it writes nothing. */
const stringifiedBytes = (value: unknown): number | undefined => {
  const json = JSON.stringify(value);
  return json === undefined ? undefined : utf8Bytes(json, 'utf8');
};

/** Runs `run` with `Buffer` removed, as on a Worker without `nodejs_compat`. */
const withoutBuffer = <T>(run: () => T): T => {
  const mutableGlobal = globalThis as { Buffer?: typeof Buffer };
  const original = Buffer;
  delete mutableGlobal.Buffer;
  try {
    return run();
  } finally {
    mutableGlobal.Buffer = original;
  }
};

/** `{ a: { a: … leaf } }`, `depth` objects deep. */
const nestedObjects = (depth: number, leaf: unknown = 'leaf'): unknown => {
  let value = leaf;
  for (let level = 0; level < depth; level++) value = { a: value };
  return value;
};

/** `[[ … leaf ]]`, `depth` arrays deep. */
const nestedArrays = (depth: number): unknown => {
  let value: unknown = 1;
  for (let level = 0; level < depth; level++) value = [value];
  return value;
};

const throwing = (): never => {
  throw new Error('unreadable');
};

/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR, which `JSON.stringify` does not escape. */
const lineSeparators = String.fromCharCode(0x2028, 0x2029);

class Point {
  x = 1;
  y = 'é';
}

class WithToJSON {
  a = 1;
  toJSON(key: string) {
    return { key, a: this.a };
  }
}

class Money extends Number {
  get [Symbol.toStringTag]() {
    return 'Money';
  }
}

// ---------------------------------------------------------------- arbitraries

/** One or two UTF-16 code units: any single unit (lone surrogates included), an astral character, or an escape-prone one. */
const piece = fc.oneof(
  fc.integer({ min: 0, max: 0xffff }).map((unit) => String.fromCharCode(unit)),
  fc.integer({ min: 0x10000, max: 0x10ffff }).map((point) => String.fromCodePoint(point)),
  fc.constantFrom(
    '"',
    '\\',
    '/',
    '\n',
    '\b',
    '\f',
    '\r',
    '\t',
    '\u0000',
    '\u000b',
    '\u001f',
    '\u007f',
    '\u0080',
    lineSeparators,
    '\ud800',
    '\udfff',
    'é',
    '😀',
    'a',
  ),
);
const text = (minLength: number, maxLength: number) =>
  fc.array(piece, { minLength, maxLength }).map((pieces) => pieces.join(''));
/** Short strings are scanned; long ones are quoted by the runtime in slices. */
const anyText = fc.oneof(text(0, 12), text(260, 520));

const leaf = fc.oneof(
  anyText,
  fc.double(),
  fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
  fc.constantFrom(Number.NaN, Infinity, -Infinity, -0, 1e21, 1e-7, 5e-324, 2 ** 53, 0.1 + 0.2),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(() => 1),
  fc.constant(Symbol('s')),
  fc.date({ noInvalidDate: false }),
  fc.double().map((n) => new Number(n)),
  text(0, 12).map((s) => new String(s)),
  fc.boolean().map((b) => new Boolean(b)),
  fc.constantFrom(new Map([[1, 2]]), new Set([1]), new Point(), new WithToJSON()),
  fc.array(fc.double(), { maxLength: 4 }).map((numbers) => Float64Array.from(numbers)),
  fc.uint8Array({ maxLength: 4 }),
);

type Wrapping =
  | 'getter'
  | 'hidden'
  | 'null-prototype'
  | 'proxy'
  | 'symbol-key'
  | 'toJSON'
  | 'toJSON-key'
  | 'toJSON-undefined';

/** Puts `inner` behind something `JSON.stringify` has to look through. */
const wrap = (inner: unknown, how: Wrapping): unknown => {
  switch (how) {
    case 'getter':
      return Object.defineProperty({}, 'g', { enumerable: true, get: () => inner });
    case 'hidden':
      return Object.defineProperty({ v: inner }, 'h', { value: 'x', enumerable: false });
    case 'null-prototype':
      return Object.assign(Object.create(null), { v: inner });
    case 'proxy':
      return new Proxy(typeof inner === 'object' && inner !== null ? inner : { v: inner }, {});
    case 'symbol-key':
      return { [Symbol('k')]: 'x', v: inner };
    case 'toJSON':
      return { toJSON: () => inner, ignored: 'x' };
    case 'toJSON-key':
      return { toJSON: (key: string) => [key, inner] };
    case 'toJSON-undefined':
      return { toJSON: () => undefined };
  }
};

const { node } = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    leaf,
    tie('array'),
    tie('object'),
    tie('wrapped'),
  ),
  array: fc.oneof(
    fc.array(tie('node'), { maxLength: 5 }),
    fc.sparseArray(tie('node'), { maxLength: 5 }),
  ),
  object: fc.dictionary(text(0, 6), tie('node'), { maxKeys: 5 }),
  wrapped: fc
    .tuple(
      tie('node'),
      fc.constantFrom<Wrapping>(
        'getter',
        'hidden',
        'null-prototype',
        'proxy',
        'symbol-key',
        'toJSON',
        'toJSON-key',
        'toJSON-undefined',
      ),
    )
    .map(([inner, how]) => wrap(inner, how)),
}));

/** The walk's count is `JSON.stringify`'s, and it declines exactly where `JSON.stringify` throws. */
const countsAsStringify = (value: unknown): void => {
  let expected: number | undefined;
  try {
    expected = stringifiedBytes(value);
  } catch {
    expect(jsonByteLength(value)).toBeUndefined();
    return;
  }
  expect(jsonByteLength(value)).toBe(expected);
};

// ---------------------------------------------------------------- tests

describe('jsonByteLength', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts the bytes JSON.stringify writes, for any JSON-shaped value', async () => {
    await fc.assert(fc.property(node, countsAsStringify), { numRuns: 2_000 });
  });

  it('counts the bytes JSON.stringify writes with Buffer absent', async () => {
    // Per value: `assert` is async, so a wrapper around it would restore Buffer before the first run.
    await fc.assert(
      fc.property(node, (value) => withoutBuffer(() => countsAsStringify(value))),
      { numRuns: 1_000 },
    );
  });

  it('only passes proper slices of payload strings to JSON.stringify', async () => {
    // The surrogate pair shifts the first cut, leaving a final slice equal to the other member.
    const collision = ['é', `${'x'.repeat(127)}😀${'x'.repeat(126)}é`];
    await fc.assert(
      fc.property(node, (value) => {
        const strings: string[] = [];
        let expected: string | undefined;
        try {
          expected = JSON.stringify(value, (_key, member) => {
            if (typeof member === 'string') strings.push(member);
            return member;
          });
        } catch {
          expect(jsonByteLength(value)).toBeUndefined();
          return;
        }
        const stringify = vi.spyOn(JSON, 'stringify');
        try {
          const bytes = jsonByteLength(value);
          const invalid = stringify.mock.calls.filter(
            ([slice]) =>
              typeof slice !== 'string' ||
              !strings.some((s) => s.length > slice.length && s.includes(slice)),
          );
          expect(invalid).toEqual([]);
          expect(bytes).toBe(expected === undefined ? undefined : utf8Bytes(expected, 'utf8'));
        } finally {
          stringify.mockRestore();
        }
      }),
      { numRuns: 300, examples: [[collision], [['é']], [{ nested: '😀'.repeat(256) }]] },
    );
  });

  const proxiedArray = new Proxy([1, 'two', { three: 3 }], {});
  const sharedLeaf = { v: 1 };
  const sparse: unknown[] = new Array(4);
  sparse[0] = 1;
  sparse[2] = 3;

  it.each<[string, unknown]>([
    ['a root string', 'héllo'],
    ['a root number', 3.5],
    ['a root NaN', Number.NaN],
    ['U+2028 and U+2029, which are not escaped', { s: lineSeparators }],
    ['DEL and C1 controls, which are not escaped', { s: '\u007f\u0080\u009f' }],
    ['a solidus, which is not escaped', { s: '/' }],
    [
      'every C0 control',
      { s: Array.from({ length: 32 }, (_, unit) => String.fromCharCode(unit)).join('') },
    ],
    ['escapes in a key', { 'a"b\n\\': 1 }],
    ['a lone surrogate in a key', { '\udbff': 1 }],
    ['a lone high surrogate before an astral pair', '\ud800😀'],
    ['integers at the safe-integer bounds', [2 ** 53 - 1, -(2 ** 53 - 1), 2 ** 53, -0, 10, -10]],
    ['numbers in exponent form', [1e21, 1e-7, 5e-324, -1.5e300, 123456789012345680000]],
    ['undefined, function, and symbol members', { a: undefined, f() {}, s: Symbol('s'), b: 1 }],
    ['only omitted members', { a: undefined, f: () => 0 }],
    ['undefined, function, and symbol elements', [undefined, () => 0, Symbol('s'), 1]],
    ['a sparse array', sparse],
    ['an array with an extra property', Object.assign([1, 2], { extra: 'x' })],
    [
      'a toJSON receiving its key',
      { k: { toJSON: (key: string) => key }, list: [{ toJSON: (key: string) => key }] },
    ],
    ['a toJSON on a class prototype', { w: new WithToJSON() }],
    ['a toJSON returning undefined', { a: { toJSON: () => undefined }, b: 1 }],
    ['a function with a toJSON', { f: Object.assign(() => 0, { toJSON: () => 'fn' }) }],
    ['a Date and an invalid Date', [new Date(0), new Date(Number.NaN)]],
    ['a URL', { u: new URL('https://example.com/a?b=é') }],
    ['a Buffer', { b: Buffer.from('hé') }],
    [
      'boxed primitives',
      [new Number(3), new String('é"'), new Boolean(false), new Number(Number.NaN)],
    ],
    [
      'a Number object with Object.prototype',
      Object.setPrototypeOf(new Number(7), Object.prototype),
    ],
    [
      'a String object with its own toString',
      Object.assign(new String('a'), { toString: () => 'replaced' }),
    ],
    ['a Number object with its own valueOf', Object.assign(new Number(1), { valueOf: () => 1234 })],
    ['a Number subclass with its own toStringTag', [new Money(5)]],
    [
      'a String object tagged as a Map',
      Object.assign(new String('s'), { [Symbol.toStringTag]: 'Map' }),
    ],
    ['a Symbol object', Object(Symbol('s'))],
    ['an object tagged Number without the slot', { [Symbol.toStringTag]: 'Number', v: 1 }],
    ['an object inheriting from Number.prototype', Object.create(Number.prototype)],
    ['a proxied Number object', new Proxy(new Number(3), {})],
    [
      'Map, Set, Error, RegExp, ArrayBuffer',
      [new Map([[1, 2]]), new Set([1]), new Error('e'), /x/g, new ArrayBuffer(4)],
    ],
    ['typed arrays', [new Uint8Array([1, 2, 255]), new Float64Array([Number.NaN, 1.5, -0])]],
    [
      'symbol keys and a non-enumerable key',
      Object.defineProperty({ [Symbol('s')]: 1, a: 2 }, 'h', { value: 3 }),
    ],
    [
      'a getter',
      {
        get g() {
          return 'got';
        },
        a: 1,
      },
    ],
    ['a null-prototype object', Object.assign(Object.create(null), { a: 1, b: 'x' })],
    ['integer-like keys', { b: 1, 2: 'two', a: 3, 1: 'one' }],
    ['a class instance', new Point()],
    ['a proxied object and array', [new Proxy({ a: 1, b: [1, 2] }, {}), proxiedArray]],
    ['a value reached twice without a cycle', { a: sharedLeaf, b: [sharedLeaf, sharedLeaf] }],
    ['64 nested objects', nestedObjects(64)],
    ['64 nested arrays', nestedArrays(64)],
  ])('counts %s as JSON.stringify writes it', (_name, value) => {
    expect(jsonByteLength(value)).toBe(stringifiedBytes(value));
  });

  it('counts a BigInt through BigInt.prototype.toJSON, as JSON.stringify does', () => {
    const prototype = BigInt.prototype as { toJSON?: (this: bigint) => string };
    prototype.toJSON = function toJSON() {
      return this.toString();
    };
    try {
      const value = { n: 12345678901234567890n, list: [1n] };
      expect(jsonByteLength(value)).toBe(stringifiedBytes(value));
    } finally {
      delete prototype.toJSON;
    }
  });

  const cyclicObject: Record<string, unknown> = { a: 1 };
  cyclicObject.self = cyclicObject;
  const cyclicArray: unknown[] = [1];
  cyclicArray.push(cyclicArray);
  const cycleThroughToJSON: Record<string, unknown> = { a: 1 };
  cycleThroughToJSON.b = { toJSON: () => cycleThroughToJSON };
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['a root function', () => 1],
    ['a root symbol', Symbol('s')],
    ['a root whose toJSON returns undefined', { toJSON: () => undefined, a: 1 }],
    ['a root BigInt', 5n],
    ['a BigInt member', { n: 1n }],
    ['a BigInt element', [1n]],
    ['a BigInt object', { o: Object(1n) }],
    ['a cyclic object', cyclicObject],
    ['a cyclic array', cyclicArray],
    ['a cycle closed by a toJSON', cycleThroughToJSON],
    ['a toJSON that throws', { a: { toJSON: throwing } }],
    ['a getter that throws', Object.defineProperty({}, 'g', { enumerable: true, get: throwing })],
    ['a proxy whose ownKeys trap throws', new Proxy({}, { ownKeys: throwing })],
    ['a revoked proxy', { r: revoked }],
    ['65 nested objects', nestedObjects(65)],
    ['65 nested arrays', nestedArrays(65)],
  ])('declines %s', (_name, value) => {
    expect(jsonByteLength(value)).toBeUndefined();
  });

  it('declines a result longer than V8 can build as a string', () => {
    const mebibyte = 'x'.repeat(2 ** 20);
    // n quoted copies and their commas: n × (2²⁰ + 3) + 1 bytes, against 2²⁹ − 24 = 536,870,888.
    expect(jsonByteLength(new Array(511).fill(mebibyte))).toBe(535_823_870);
    expect(jsonByteLength(new Array(512).fill(mebibyte))).toBeUndefined();
  });

  describe('a string long enough to be quoted in slices', () => {
    const astral = '😀';
    it.each<[string, string]>([
      ['255 units', `${'é"\n'.repeat(84)}abc`],
      ['256 units', `${'é"\n'.repeat(85)}a`],
      ['257 units', `${'é"\n'.repeat(85)}ab`],
      ['a pair across the first slice boundary', `${'a'.repeat(149)}${astral}${'b'.repeat(149)}`],
      [
        'a lone high surrogate at the first slice boundary',
        `${'a'.repeat(149)}\ud800${'b'.repeat(150)}`,
      ],
      [
        'a lone low surrogate opening the second slice',
        `${'a'.repeat(150)}\udc00${'b'.repeat(149)}`,
      ],
      [
        'a pair across a 65,536-unit boundary',
        `${'a'.repeat(65_535)}${astral}${'b'.repeat(70_000)}`,
      ],
      ['controls across a 65,536-unit boundary', `${'\u0001'.repeat(65_537)}${'"'.repeat(70_000)}`],
    ])('counts %s as JSON.stringify writes it, with and without Buffer', (_name, value) => {
      const expected = stringifiedBytes(value);
      expect(jsonByteLength(value)).toBe(expected);
      expect(withoutBuffer(() => jsonByteLength(value))).toBe(expected);
    });

    it.each([256, 1_000, 131_072, 200_001])(
      'never passes a %d-unit string to JSON.stringify whole',
      (length) => {
        const value = 'é'.repeat(length);
        const stringify = vi.spyOn(JSON, 'stringify');
        expect(jsonByteLength(value)).toBe(2 * length + 2);
        expect(stringify.mock.calls.filter(([argument]) => argument === value)).toEqual([]);
        expect(stringify).toHaveBeenCalled();
      },
    );
  });

  describe('cost', () => {
    /** One string per shape, each about `length` UTF-16 code units long. */
    const shapes = (length: number): string[] => [
      '1'.repeat(length),
      '"'.repeat(length),
      '\\'.repeat(length),
      '\u0001'.repeat(length),
      '\ud800'.repeat(length),
      '\udc00'.repeat(length),
      '😀'.repeat(length / 2),
      '\ud800x'.repeat(length / 2),
      `${'§1 x'.repeat(length / 4)}\ny`,
      '  \r\n'.repeat(length / 4),
    ];

    /** Asserts each shape's count at that length, then returns the run that counts them all. */
    const countingShapes = (length: number) => {
      const inputs = shapes(length);
      for (const input of inputs) expect(jsonByteLength(input)).toBe(stringifiedBytes(input));
      return () => {
        for (const input of inputs) jsonByteLength(input);
      };
    };

    it(
      'quotes a long string in time linear in its length',
      () => {
        expectLinearCost(countingShapes);
      },
      CPU_COST_TIMEOUT_MS,
    );

    it(
      'scans a long string in time linear in its length with Buffer absent',
      () => {
        withoutBuffer(() => expectLinearCost(countingShapes));
      },
      CPU_COST_TIMEOUT_MS,
    );

    it(
      'walks a value in time linear in its size, at the depth bound too',
      () => {
        expectLinearCost((size) => {
          const leaves = Array.from({ length: size / 8 }, (_, index) => ({ i: index }));
          // 62 objects and the array above each leaf: 64 containers deep.
          const deep = nestedObjects(62, leaves);
          const wide = Object.fromEntries(leaves.map((entry, index) => [`k${index}`, entry]));
          for (const input of [deep, wide]) {
            expect(jsonByteLength(input)).toBe(stringifiedBytes(input));
          }
          return () => {
            jsonByteLength(deep);
            jsonByteLength(wide);
          };
        });
      },
      CPU_COST_TIMEOUT_MS,
    );
  });
});
