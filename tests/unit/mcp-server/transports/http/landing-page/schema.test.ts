/**
 * @fileoverview Tests for the landing page's JSON Schema field lists, built from
 * real Zod schemas so the input is what the manifest carries.
 * @module tests/mcp-server/transports/http/landing-page/schema.test
 */

import { parseHTML } from 'linkedom';
import { describe, expect, test } from 'vitest';
import { type ZodType, z } from 'zod';

import {
  type JsonSchema,
  renderInputFields,
  renderOutputFields,
} from '@/mcp-server/transports/http/landing-page/schema.js';
import type { SafeHtml } from '@/utils/formatting/html.js';

const parse = (markup: SafeHtml) =>
  parseHTML(`<!DOCTYPE html><html><body>${markup.value}</body></html>`).document;

const textOf = (node: { textContent: string | null } | null | undefined): string =>
  (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

const toInput = (schema: ZodType) => z.toJSONSchema(schema, { io: 'input' }) as JsonSchema;

/** The type line one field renders, limits included. */
function typeLine(field: ZodType): string {
  const document = parse(renderInputFields(toInput(z.object({ field }))));
  return textOf(document.querySelector('.type'));
}

/** Zod writes a schema with an `id` once under `$defs`, and a `$ref` wherever it is used. */
const Code = z.string().max(5).meta({ id: 'LandingCode', description: 'A short code.' });

describe('type line', () => {
  test.each<[string, ZodType, string]>([
    ['a bounded number', z.number().min(-90).max(90), 'number −90 to 90'],
    ['an unbounded integer', z.int(), 'integer'],
    ['a one-sided integer', z.int().min(1), 'integer 1 or more'],
    ['exclusive bounds', z.number().gt(0).lt(1), 'number more than 0, less than 1'],
    ['a bounded string', z.string().min(1).max(1000), 'string 1 to 1,000 characters'],
    ['a fixed-length string', z.string().length(2), 'string exactly 2 characters'],
    ['a short pattern', z.string().regex(/^[A-Z]{2}$/), 'string matches ^[A-Z]{2}$'],
    [
      'a long pattern',
      z.string().regex(/^(?:aaaaaaaaaa|bbbbbbbbbb|cccccccccc|dddddddddd)$/),
      'string',
    ],
    ['two patterns', z.string().regex(/^a/).regex(/b$/), 'string matches ^a, matches b$'],
    ['a format with a pattern', z.email().regex(/^a/), 'string matches ^a'],
    ['a format over its pattern', z.iso.date(), 'string date'],
    ['an enum', z.enum(['land', 'sea']), '"land" | "sea"'],
    ['a literal', z.literal(true), 'true'],
    ['a nullable with limits', z.number().max(5).nullable(), 'number | null up to 5'],
    [
      'a union that repeats a type',
      z.union([z.string(), z.string().max(3), z.number()]),
      'string | number',
    ],
    ['a list of unions', z.array(z.union([z.string(), z.number()])), '(string | number)[]'],
    [
      'a list with limits on both',
      z.array(z.number().min(0).max(9)).min(1).max(20),
      'number[] 1 to 20 items, each 0 to 9',
    ],
    ['a tuple', z.tuple([z.string(), z.number()]), '[string, number]'],
    [
      'a tuple with an optional end',
      z.tuple([z.string(), z.number().nullable().optional()]),
      '[string, (number | null)?]',
    ],
    [
      'a tuple open at the end',
      z.tuple([z.string()], z.union([z.string(), z.number()])),
      '[string, ...(string | number)[]]',
    ],
    [
      'an intersection',
      z.intersection(z.object({ a: z.string() }), z.record(z.string(), z.unknown())),
      'object & Record<string, any>',
    ],
    [
      'an intersection with a union',
      z.intersection(
        z.union([z.object({ a: z.string() }), z.record(z.string(), z.number())]),
        z.object({ b: z.string() }),
      ),
      '(object | Record<string, number>) & object',
    ],
    ['a map', z.record(z.string(), z.number()), 'Record<string, number>'],
    [
      'a map with a fixed set of keys',
      z.partialRecord(z.enum(['year', 'type-name']), z.number()),
      'Record<"year" | "type-name", number>',
    ],
    ['a shared schema', Code, 'string up to 5 characters'],
    ['a nullable shared schema', Code.nullable(), 'string | null up to 5 characters'],
    ['a list of a shared schema', z.array(Code), 'string[] each up to 5 characters'],
    ['an object', z.object({ a: z.string() }), 'object'],
    ['anything', z.unknown(), 'any'],
  ])('reads %s', (_label, field, expected) => {
    expect(typeLine(field)).toBe(expected);
  });
});

describe('renderInputFields', () => {
  test('lists required fields first, and a defaulted one as optional with its default', () => {
    const document = parse(
      renderInputFields(
        toInput(
          z.object({
            units: z.enum(['c', 'f']).default('c').describe('Temperature `units`.'),
            lat: z.number(),
          }),
        ),
      ),
    );
    expect([...document.querySelectorAll('h5, .field-name')].map(textOf)).toEqual([
      'Required',
      'lat',
      'Optional',
      'units= "c"',
    ]);
    expect([...document.querySelectorAll('.field-about p')].at(-1)?.innerHTML).toBe(
      'Temperature <code>units</code>.',
    );
  });

  test('says so when a tool takes nothing', () => {
    expect(textOf(parse(renderInputFields(toInput(z.object({})))).body)).toBe('Takes no inputs.');
  });

  const LONG = Array.from({ length: 40 }, (_, i) => `v${i}`);
  const LongEnum = z.enum(LONG);
  test.each<[string, ZodType, string]>([
    ['a list', z.array(LongEnum), 'enum[]'],
    ['a map', z.record(z.string(), LongEnum), 'Record<string, enum>'],
    ["a map's keys", z.partialRecord(LongEnum, z.number()), 'Record<enum, number>'],
    ['a tuple', z.tuple([z.number(), LongEnum]), '[number, enum]'],
    ['a union', z.union([z.number(), LongEnum]), 'number | enum'],
    ['a shared schema', z.enum(LONG).meta({ id: 'LandingLongEnum' }), 'enum'],
  ])('moves a long enum in %s into a disclosure holding every value', (_label, field, type) => {
    const document = parse(renderInputFields(toInput(z.object({ field }))));
    expect(textOf(document.querySelector('.type'))).toBe(type);
    expect([...document.querySelectorAll('.sub > summary')].map(textOf)).toEqual([
      '40 allowed values',
    ]);
    expect(textOf(document.querySelector('.values'))).toBe(
      LONG.map((value) => JSON.stringify(value)).join(', '),
    );
  });

  test("shows a shared schema's description where the field has none of its own", () => {
    const document = parse(
      renderInputFields(toInput(z.object({ a: Code, b: Code.describe('The second code.') }))),
    );
    expect([...document.querySelectorAll('.type + p')].map(textOf)).toEqual([
      'A short code.',
      'The second code.',
    ]);
  });
});

describe('nested fields', () => {
  test('marks the ones a caller may leave out, unless a default says so', () => {
    const document = parse(
      renderInputFields(
        toInput(
          z.object({
            place: z.object({
              city: z.string().optional(),
              country: z.string(),
              radius: z.number().default(5),
            }),
          }),
        ),
      ),
    );
    expect([...document.querySelectorAll('.field-name')].map(textOf)).toEqual([
      'place',
      'cityoptional',
      'country',
      'radius= 5',
    ]);
  });

  test('marks an output field that may be absent', () => {
    const document = parse(
      renderOutputFields(
        z.toJSONSchema(
          z.object({ rows: z.array(z.string()), notice: z.string().optional() }),
        ) as JsonSchema,
      ),
    );
    expect([...document.querySelectorAll('.field-name')].map(textOf)).toEqual([
      'rows',
      'noticeoptional',
    ]);
  });

  test('discloses objects held in lists, maps, and unions', () => {
    const inner = z.object({ id: z.string(), label: z.string() });
    const document = parse(
      renderOutputFields(
        z.toJSONSchema(
          z.object({
            list: z.array(inner),
            map: z.record(z.string(), inner),
            either: z.discriminatedUnion('kind', [
              z.object({ kind: z.literal('a'), x: z.number() }),
              z.object({ kind: z.literal('b') }),
            ]),
          }),
        ) as JsonSchema,
      ),
    );
    expect([...document.querySelectorAll('.sub > summary')].map(textOf)).toEqual([
      '2 fields',
      '2 fields',
      'kind "a": 2 fields',
      'kind "b": 1 field',
    ]);
  });

  const Node = z.object({
    name: z.string(),
    get children() {
      return z.array(Node);
    },
  });
  test.each<[string, ZodType, string[]]>([
    ['in a field', z.object({ tree: Node }), ['tree', 'name', 'children']],
    // Zod refers to a recursive root as `#`, so its shape shows once more under the first field that holds it.
    ['at the root', Node, ['name', 'children', 'name', 'children']],
  ])('stops a recursive schema %s where it repeats', (_label, schema, names) => {
    const document = parse(renderOutputFields(z.toJSONSchema(schema) as JsonSchema));
    expect([...document.querySelectorAll('.field-name')].map(textOf)).toEqual(names);
    expect([...document.querySelectorAll('.type')].map(textOf).at(-1)).toBe('object[]');
  });
});
