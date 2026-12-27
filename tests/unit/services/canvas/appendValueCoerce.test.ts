/**
 * @fileoverview Tests for the TIMESTAMP/DATE/BLOB coercion helpers used by the
 * DuckDB provider's appender. Pins the fail-fast behavior that replaced the
 * silent `String(value)` fallback (issue #102) — Date objects now route to
 * proper micros/days, binary types route to Uint8Array, anything else throws.
 * @module tests/unit/services/canvas/appendValueCoerce.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  toDateDays,
  toTimestampMicros,
  toUint8Array,
} from '@/services/canvas/providers/duckdb/columnValues.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';

const COL = 'col';

// `Date` follows `process.env.TZ` as it changes, on Node and on Bun alike.
describe.each([
  ['UTC', 0],
  ['America/Los_Angeles', 480],
  ['Asia/Tokyo', -540],
])('a date-time string on a host in %s', (zone, offsetMinutes) => {
  beforeEach(() => {
    vi.stubEnv('TZ', zone);
    expect(new Date('2026-01-02T00:00:00Z').getTimezoneOffset()).toBe(offsetMinutes);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['2026-01-02T03:04:05', Date.UTC(2026, 0, 2, 3, 4, 5)],
    ['2026-01-02 03:04:05', Date.UTC(2026, 0, 2, 3, 4, 5)],
    ['2026-01-02T23:30', Date.UTC(2026, 0, 2, 23, 30)],
    ['2026-01-02 00:00:00.25', Date.UTC(2026, 0, 2, 0, 0, 0, 250)],
    ['+002026-01-02T03:04:05', Date.UTC(2026, 0, 2, 3, 4, 5)],
    ['2026-01-02T03:04:05Z', Date.UTC(2026, 0, 2, 3, 4, 5)],
    ['2026-01-02 23:30:00-08:00', Date.UTC(2026, 0, 3, 7, 30)],
    ['2026-01-02T03:04:05+0900', Date.UTC(2026, 0, 1, 18, 4, 5)],
    ['2026-01-02', Date.UTC(2026, 0, 2)],
  ])('reads %s as the same instant and day', (text, ms) => {
    expect(toTimestampMicros(text, COL)).toBe(BigInt(ms) * 1000n);
    expect(toDateDays(text, COL)).toBe(Math.floor(ms / 86_400_000));
  });

  // Not the ISO form, so read as `Date.parse` reads it, in the host's zone.
  it('leaves a string of any other form to Date.parse', () => {
    expect(toTimestampMicros('January 2, 2026 03:04:05', COL)).toBe(
      BigInt(Date.UTC(2026, 0, 2, 3, 4, 5) + offsetMinutes * 60_000) * 1000n,
    );
  });
});

describe('toTimestampMicros', () => {
  it('converts Date to micros since epoch', () => {
    const date = new Date('2026-01-01T00:00:00.000Z');
    expect(toTimestampMicros(date, COL)).toBe(1_767_225_600_000_000n);
  });

  it('treats numbers as ms since epoch', () => {
    expect(toTimestampMicros(1_767_225_600_000, COL)).toBe(1_767_225_600_000_000n);
    expect(toTimestampMicros(0, COL)).toBe(0n);
  });

  it('passes bigint through as already-micros', () => {
    expect(toTimestampMicros(1_767_225_600_000_000n, COL)).toBe(1_767_225_600_000_000n);
  });

  it('parses ISO 8601 strings', () => {
    expect(toTimestampMicros('2026-01-01T00:00:00.000Z', COL)).toBe(1_767_225_600_000_000n);
  });

  it('rejects invalid Date instances', () => {
    let caught: unknown;
    try {
      toTimestampMicros(new Date('not a date'), COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const err = caught as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err.data as { reason: string }).reason).toBe('invalid_value_for_type');
  });

  it('rejects unparseable strings', () => {
    expect(() => toTimestampMicros('not a date', COL)).toThrow(McpError);
  });

  it.each([true, [], {}, Symbol('x')])('rejects type %p', (value) => {
    let caught: unknown;
    try {
      toTimestampMicros(value, COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('TIMESTAMP');
  });

  it('rejects NaN even though typeof NaN is "number" (Number.isFinite gate)', () => {
    expect(() => toTimestampMicros(Number.NaN, COL)).toThrow(McpError);
  });

  it('rejects Infinity even though typeof Infinity is "number" (Number.isFinite gate)', () => {
    expect(() => toTimestampMicros(Number.POSITIVE_INFINITY, COL)).toThrow(McpError);
  });

  it('rejects null with the "null" type tag in the message', () => {
    let caught: unknown;
    try {
      toTimestampMicros(null, COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('null');
  });

  it('rejects a raw Uint8Array with the "Uint8Array" type tag in the message', () => {
    let caught: unknown;
    try {
      toTimestampMicros(new Uint8Array([1, 2]), COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('Uint8Array');
  });

  it('rejects a raw ArrayBuffer with the "ArrayBuffer" type tag in the message', () => {
    let caught: unknown;
    try {
      toTimestampMicros(new ArrayBuffer(4), COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('ArrayBuffer');
  });
});

describe('toDateDays', () => {
  it('converts Date to days since epoch (UTC)', () => {
    expect(toDateDays(new Date('1970-01-01T00:00:00.000Z'), COL)).toBe(0);
    expect(toDateDays(new Date('2026-01-01T00:00:00.000Z'), COL)).toBe(20_454);
  });

  it('parses ISO 8601 date strings', () => {
    expect(toDateDays('2026-01-01', COL)).toBe(20_454);
  });

  it('treats numbers as ms since epoch', () => {
    expect(toDateDays(0, COL)).toBe(0);
    expect(toDateDays(86_400_000, COL)).toBe(1);
  });

  it('floors fractional days (mid-day Date stays on its calendar day)', () => {
    expect(toDateDays(new Date('2026-01-01T12:00:00.000Z'), COL)).toBe(20_454);
    expect(toDateDays(new Date('2026-01-01T23:59:59.999Z'), COL)).toBe(20_454);
  });

  it('rejects invalid Date instances', () => {
    expect(() => toDateDays(new Date('not a date'), COL)).toThrow(McpError);
  });

  it('rejects unparseable strings', () => {
    expect(() => toDateDays('not a date', COL)).toThrow(McpError);
  });

  it.each([true, [], {}, 0n])('rejects type %p', (value) => {
    expect(() => toDateDays(value, COL)).toThrow(McpError);
  });

  it('rejects NaN even though typeof NaN is "number" (Number.isFinite gate)', () => {
    expect(() => toDateDays(Number.NaN, COL)).toThrow(McpError);
  });

  it('rejects Infinity even though typeof Infinity is "number" (Number.isFinite gate)', () => {
    expect(() => toDateDays(Number.POSITIVE_INFINITY, COL)).toThrow(McpError);
  });
});

describe('toUint8Array', () => {
  it('passes Uint8Array through unchanged', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(toUint8Array(bytes, COL)).toBe(bytes);
  });

  it('wraps ArrayBuffer', () => {
    const buf = new ArrayBuffer(4);
    new Uint8Array(buf).set([1, 2, 3, 4]);
    const result = toUint8Array(buf, COL);
    expect(result).toBeInstanceOf(Uint8Array);
    expect([...result]).toEqual([1, 2, 3, 4]);
  });

  it('wraps Node Buffer (Uint8Array subclass)', () => {
    const buf = Buffer.from([1, 2, 3]);
    const result = toUint8Array(buf, COL);
    expect([...result]).toEqual([1, 2, 3]);
  });

  it('wraps other ArrayBufferView subclasses', () => {
    const i16 = new Int16Array([0x0201, 0x0403]);
    const result = toUint8Array(i16, COL);
    expect(result).toBeInstanceOf(Uint8Array);
    expect(result.byteLength).toBe(4);
  });

  it.each([
    'string-not-bytes',
    42,
    true,
    null,
    undefined,
    [1, 2, 3], // arrays are not bytes — must be Uint8Array
    { length: 3, 0: 1, 1: 2, 2: 3 },
  ])('rejects non-binary value %p', (value) => {
    let caught: unknown;
    try {
      toUint8Array(value, COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('BLOB');
    expect(((caught as McpError).data as { reason: string }).reason).toBe('invalid_value_for_type');
  });

  it('rejects a Date instance — falls through to the generic rejection with the "Date" type tag', () => {
    // Unlike toTimestampMicros/toDateDays (which special-case Date), toUint8Array
    // has no Date branch, so a Date value reaches describeValueType's Date tag.
    let caught: unknown;
    try {
      toUint8Array(new Date(), COL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).message).toContain('Date');
    expect((caught as McpError).message).toContain('BLOB');
  });
});
