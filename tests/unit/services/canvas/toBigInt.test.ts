/**
 * @fileoverview Tests for the BIGINT coercion helper used by the DuckDB
 * provider's appender. Pins the exact reading of a numeric string — an ID an
 * upstream API returns as text keeps every digit, however it is written — and
 * its cost over text of any length.
 * @module tests/unit/services/canvas/toBigInt.test
 */

import { describe, expect, it } from 'vitest';

import { toBigInt } from '@/services/canvas/providers/duckdb/columnValues.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { CPU_COST_TIMEOUT_MS, expectLinearCost } from '../../../helpers/cpu-time.js';

/** What `toBigInt` answers, or the data of the refusal it throws. */
function read(value: unknown): unknown {
  try {
    return toBigInt(value, 'id');
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    return (err as McpError).data;
  }
}

const REFUSED = { reason: 'invalid_value_for_type', column: 'id', type: 'BIGINT' };

describe('toBigInt', () => {
  it('returns bigint inputs unchanged', () => {
    expect(read(42n)).toBe(42n);
    expect(read(9_007_199_254_740_993n)).toBe(9_007_199_254_740_993n);
  });

  it('converts whole numbers, a negative zero to zero', () => {
    expect(read(42)).toBe(42n);
    expect(read(-0)).toBe(0n);
    expect(read(2 ** 60)).toBe(1_152_921_504_606_846_976n);
  });

  // 2^53 + 1 is not representable as a JS Number without precision loss.
  it.each([
    ['9007199254740993', 9_007_199_254_740_993n],
    ['-9007199254740993', -9_007_199_254_740_993n],
    ['+9007199254740993', 9_007_199_254_740_993n],
    [' 9007199254740993 ', 9_007_199_254_740_993n],
    ['9007199254740993.000', 9_007_199_254_740_993n],
    ['900719925474099.3e1', 9_007_199_254_740_993n],
    ['90071992547409930e-1', 9_007_199_254_740_993n],
    ['.9007199254740993E+16', 9_007_199_254_740_993n],
    ['0x20000000000001', 9_007_199_254_740_993n],
    ['0b11', 3n],
    ['0O17', 15n],
    ['0x0000000000000000000000000000000000000000000000000000000000000000000000ff', 255n],
    ['0', 0n],
    ['-0', 0n],
    ['00.00e5', 0n],
    ['0e999999999999999999999', 0n],
    ['007', 7n],
    ['5.', 5n],
    ['1200', 1200n],
    ['9223372036854775807', 9_223_372_036_854_775_807n],
    ['-9223372036854775808', -9_223_372_036_854_775_808n],
  ])('reads %j digit by digit', (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  it.each([
    ...['3.7', '12.0000000000000000001', '1e-1', '.5', '0.1e0'],
    ...['9223372036854775808', '-9223372036854775809', '0x8000000000000000', '1e19'],
    ...['1e400', '1e999999999999999999999', '9'.repeat(400)],
    ...['', ' ', 'n/a', '.', '-', 'e5', '1e', '1_000', '1,000', '0x', '0xg', '-0x10', '1 2'],
  ])('refuses %j', (text) => {
    expect(read(text)).toEqual(REFUSED);
  });

  it.each([3.7, 2 ** 63, Number.NaN, Number.POSITIVE_INFINITY, 2n ** 63n, [5], { a: 1 }])(
    'refuses %s',
    (value) => {
      expect(read(value)).toEqual(REFUSED);
    },
  );

  // Each shape is one two quantifiers of the reader could both match, or one a
  // conversion through BigInt would pay for by its length squared.
  it.each([
    ['digits', (size: number) => '9'.repeat(size)],
    ['digits, then a letter', (size: number) => `${'9'.repeat(size)}x`],
    ['zeros, then a letter', (size: number) => `${'0'.repeat(size)}x`],
    ['zeros after a digit and a point', (size: number) => `1.${'0'.repeat(size)}x`],
    ['runs of zeros a digit ends', (size: number) => '0001'.repeat(size / 4)],
    ['an exponent of digits', (size: number) => `1e${'9'.repeat(size)}x`],
    ['hexadecimal zeros, then a letter past f', (size: number) => `0x${'0'.repeat(size)}g`],
    ['hexadecimal digits', (size: number) => `0x${'f'.repeat(size)}`],
    ['line breaks around a letter', (size: number) => `x${'\n'.repeat(size)}x`],
  ])(
    'refuses %s at a cost that grows with the length',
    (_shape, textOf) => {
      expectLinearCost((size) => {
        const text = textOf(size);
        expect(read(text)).toEqual(REFUSED);
        return () => {
          try {
            toBigInt(text, 'id');
          } catch {
            /* Refused, as asserted above. */
          }
        };
      });
    },
    CPU_COST_TIMEOUT_MS,
  );
});
