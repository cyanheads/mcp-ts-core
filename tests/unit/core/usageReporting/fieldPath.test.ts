/**
 * @fileoverview The field path an argument-rejection row carries: the first
 * Zod issue path walked against the declared input schema alone. Paths come
 * from real Zod parses where a parse can raise them, so the walk is checked
 * against the paths Zod actually reports.
 * @module tests/unit/core/usageReporting/fieldPath.test
 */
import { describe, expect, it } from 'vitest';
import { type ZodType, z } from 'zod';

import { declaredFieldPath } from '@/core/usageReporting/fieldPath.js';

/** The first issue path a parse of `value` raises. */
function firstIssuePath(schema: ZodType, value: unknown): PropertyKey[] {
  const parsed = schema.safeParse(value);
  if (parsed.success) throw new Error('expected the parse to fail');
  return parsed.error.issues[0]?.path ?? [];
}

const input = z
  .object({
    query: z.string(),
    filters: z.array(z.object({ value: z.number() })).optional(),
    meta: z.record(z.string(), z.object({ n: z.number() })).optional(),
    extra: z.object({ fixed: z.string() }).catchall(z.number()).optional(),
    loose: z.object({ a: z.string() }).passthrough().optional(),
    tup: z.tuple([z.string(), z.number()]).optional(),
    mode: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), a: z.string() }),
        z.object({ kind: z.literal('b'), b: z.number() }),
      ])
      .optional(),
    pre: z
      .preprocess((v) => (Array.isArray(v) ? v : [v]), z.array(z.object({ year: z.number() })))
      .optional(),
    both: z
      .intersection(z.object({ left: z.string() }), z.object({ right: z.number() }))
      .optional(),
    either: z.union([z.object({ x: z.string() }), z.object({ y: z.number() })]).optional(),
    keyed: z.record(z.enum(['alpha', 'beta']), z.number()).optional(),
  })
  .strict();

describe('declaredFieldPath', () => {
  it.each([
    [
      'an array element field',
      { query: 'q', filters: [{ value: 1 }, { value: 'x' }] },
      ['filters', '[]', 'value'],
    ],
    ['a record value field', { query: 'q', meta: { zqxreckey: { n: 'x' } } }, ['meta', '{}', 'n']],
    ['a typed catchall key', { query: 'q', extra: { fixed: 'f', zqxcatch: 'x' } }, ['extra', '{}']],
    ['a declared key beside a catchall', { query: 'q', extra: { fixed: 1 } }, ['extra', 'fixed']],
    ['a tuple item', { query: 'q', tup: ['s', 'x'] }, ['tup', '[]']],
    ['a discriminated union variant', { query: 'q', mode: { kind: 'b', b: 'x' } }, ['mode', 'b']],
    ['a field below a preprocess', { query: 'q', pre: { year: 'x' } }, ['pre', '[]', 'year']],
    ['an intersection side', { query: 'q', both: { left: 's', right: 'x' } }, ['both', 'right']],
    [
      'a record key failing an enum key schema',
      { query: 'q', keyed: { zqxkey: 1 } },
      ['keyed', '{}'],
    ],
    ['a strict root refusing unknown keys', { query: 'q', zqxunknown: 1 }, []],
  ])('names %s', (_case, value, expected) => {
    expect(declaredFieldPath(input, firstIssuePath(input, value))).toEqual(expected);
  });

  it('keeps a key some union option declares', () => {
    expect(declaredFieldPath(input, ['either', 'y'])).toEqual(['either', 'y']);
  });

  it('ends the path at a key nothing declares or takes', () => {
    expect(declaredFieldPath(input, ['zqxunknown', 'deeper'])).toEqual([]);
    expect(declaredFieldPath(input, ['loose', 'zqxpassthrough'])).toEqual(['loose']);
    expect(declaredFieldPath(input, ['either', 'zqxnope', 0])).toEqual(['either']);
  });

  it('turns every numeric step into [] whatever the schema holds there', () => {
    expect(declaredFieldPath(input, ['query', 3])).toEqual(['query', '[]']);
  });

  it('walks a recursive z.lazy() schema past the first level', () => {
    type Node = { children?: Node[] | undefined; name: string };
    const node: z.ZodType<Node> = z.lazy(() =>
      z.object({ name: z.string(), children: z.array(node).optional() }),
    );
    const value = { name: 'a', children: [{ name: 'b', children: [{ name: 1 }] }] };
    expect(declaredFieldPath(node, firstIssuePath(node, value))).toEqual([
      'children',
      '[]',
      'children',
      '[]',
      'name',
    ]);
  });

  it('walks a getter-recursive object schema', () => {
    const category = z.object({
      title: z.string(),
      get subcategories() {
        return z.array(category).optional();
      },
    });
    const value = { title: 't', subcategories: [{ title: 2 }] };
    expect(declaredFieldPath(category, firstIssuePath(category, value))).toEqual([
      'subcategories',
      '[]',
      'title',
    ]);
  });

  it('keeps at most 10 steps', () => {
    const path = Array.from({ length: 14 }, (_, i) => i);
    expect(declaredFieldPath(input, ['filters', ...path])).toHaveLength(10);
  });

  it('ends the path at a declared key outside the payload bounds, a symbol, and a throwing getter', () => {
    const long = 'k'.repeat(257);
    const odd = z.object({ '': z.string(), [long]: z.string(), ok: z.string() });
    expect(declaredFieldPath(odd, [''])).toEqual([]);
    expect(declaredFieldPath(odd, [long])).toEqual([]);
    expect(declaredFieldPath(odd, [Symbol('s')])).toEqual([]);
    const broken = z.object({
      ok: z.object({
        get bad(): ZodType {
          throw new Error('getter');
        },
      }),
    });
    expect(declaredFieldPath(broken, ['ok', 'bad'])).toEqual(['ok']);
  });
});
