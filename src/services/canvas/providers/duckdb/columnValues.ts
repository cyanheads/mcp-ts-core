/**
 * @fileoverview How a JS value becomes the value of a DuckDB column: one
 * conversion per {@link ColumnType}, and the SQL that retypes a column whose
 * rows are already stored. A value with one reading in the column's type
 * converts; any other is refused with a `validationError` carrying
 * `reason: 'invalid_value_for_type'`, the `column`, and its `type`, never stored
 * as something else.
 * @module src/services/canvas/providers/duckdb/columnValues
 */

import { type McpError, validationError } from '@/types-global/errors.js';
import type { RetypedColumn } from '../../core/schemaSniffer.js';
import { quoteIdentifier } from '../../core/sqlGate.js';
import type { ColumnSchema, ColumnType } from '../../types.js';

type DuckDBModule = typeof import('@duckdb/node-api');

/** The appender calls {@link appendValue} makes. */
export interface ColumnAppender {
  appendBigInt(value: bigint): void;
  appendBlob(value: Uint8Array): void;
  appendBoolean(value: boolean): void;
  appendDate(value: InstanceType<DuckDBModule['DuckDBDateValue']>): void;
  appendDouble(value: number): void;
  appendInteger(value: number): void;
  appendNull(): void;
  appendTimestamp(value: InstanceType<DuckDBModule['DuckDBTimestampValue']>): void;
  appendVarchar(value: string): void;
}

/**
 * Append a value through the DuckDB appender, dispatched by column type.
 * `duck` carries the typed value constructors needed for TIMESTAMP/DATE.
 */
export function appendValue(
  appender: ColumnAppender,
  { name, type }: ColumnSchema,
  value: unknown,
  duck: DuckDBModule,
): void {
  if (value === null || value === undefined) {
    appender.appendNull();
    return;
  }
  switch (type) {
    case 'VARCHAR':
      appender.appendVarchar(toVarchar(value, name));
      return;
    case 'INTEGER':
      appender.appendInteger(toInteger(value, name));
      return;
    case 'BIGINT':
      appender.appendBigInt(toBigInt(value, name));
      return;
    case 'DOUBLE':
      appender.appendDouble(toDouble(value, name));
      return;
    case 'BOOLEAN':
      appender.appendBoolean(toBoolean(value, name));
      return;
    case 'JSON':
      // Whether a string is JSON is the engine's to say, once every row is in.
      appender.appendVarchar(typeof value === 'string' ? value : toJsonText(value, name, type));
      return;
    case 'TIMESTAMP':
      appender.appendTimestamp(new duck.DuckDBTimestampValue(toTimestampMicros(value, name)));
      return;
    case 'DATE':
      appender.appendDate(new duck.DuckDBDateValue(toDateDays(value, name)));
      return;
    case 'BLOB':
      appender.appendBlob(toUint8Array(value, name));
      return;
  }
}

/**
 * The statement that retypes a column in place, `tableRef` the table as SQL
 * names it. The stored values end as {@link appendValue} would have written
 * them in the new type, so a column holds one spelling of a value whichever
 * side of the change it arrived on. The exception is a number past 2^53 in a
 * `BIGINT` column turned to text: it keeps every digit, and JavaScript writes
 * the same number rounded (`2 ** 62` ends in `7904`, then in `8000`).
 */
export function retypeColumnSql(tableRef: string, { from, name, to }: RetypedColumn): string {
  const ref = quoteIdentifier(name);
  let stored = ref;
  if (from === 'DOUBLE' && to !== 'DOUBLE') stored = doubleTextSql(ref);
  // A JSON string (a `Date`, once stored) reads as its text, any other value as its JSON.
  else if (from === 'JSON') {
    stored = `CASE WHEN json_type(${ref}) = 'VARCHAR' THEN ${ref}->>'$' ELSE CAST(${ref} AS VARCHAR) END`;
  }
  return `ALTER TABLE ${tableRef} ALTER COLUMN ${ref} SET DATA TYPE ${to} USING CAST(${stored} AS ${to})`;
}

/**
 * SQL for the text JavaScript gives a stored double. DuckDB's own cast writes
 * the double 2 as `2.0`, 1e-7 as `1e-07`, and NaN as `nan`; its JSON form has
 * JavaScript's digits, bar a trailing `.0` and the `+` of an exponent.
 */
function doubleTextSql(ref: string): string {
  const digits = `regexp_replace(regexp_replace(CAST(to_json(${ref}) AS VARCHAR), '\\.0$', ''), 'e(\\d)', 'e+\\1')`;
  return `CASE WHEN isnan(${ref}) THEN 'NaN' WHEN isinf(${ref}) THEN CASE WHEN ${ref} > 0 THEN 'Infinity' ELSE '-Infinity' END WHEN ${ref} = 0 THEN '0' ELSE ${digits} END`;
}

/**
 * The refusal of a value its column has no reading for. It names the kind of
 * value, not the value, which can be of any length.
 */
function refusal(value: unknown, column: string, type: ColumnType, expected: string): McpError {
  return validationError(
    `Cannot append ${describeValueType(value)} to ${type} column "${column}". Expected ${expected}.`,
    { reason: 'invalid_value_for_type', column, type },
  );
}

/** The {@link refusal} of text in a `JSON` column that the engine reads no JSON in. */
export function jsonTextRefusal(column: string): McpError {
  return refusal('', column, 'JSON', 'JSON text, or a value that is not a string');
}

/**
 * The text a VARCHAR column stores: an array or a plain object as JSON, a
 * `Date` as ISO 8601, and anything else as JavaScript writes it, an object with
 * a text form of its own (a `URL`, a `Buffer`) included.
 *
 * @internal Exported for unit testing.
 */
export function toVarchar(value: unknown, column: string): string {
  if (typeof value !== 'object' || value === null) return String(value);
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  const ownText =
    !Array.isArray(value) &&
    typeof value.toString === 'function' &&
    value.toString !== Object.prototype.toString;
  return ownText ? String(value) : toJsonText(value, column, 'VARCHAR');
}

/**
 * A value's JSON, a bigint written as its digits and half a surrogate pair as
 * U+FFFD. Refuses one JSON has no form for: a cycle, a function, a symbol.
 *
 * @internal Exported for unit testing.
 */
export function toJsonText(value: unknown, column: string, type: ColumnType): string {
  let text: string | undefined;
  let cause: unknown;
  try {
    text = stringify(value);
  } catch (err) {
    cause = err;
  }
  if (text !== undefined) return withoutHalfPairs(text);
  throw validationError(
    `Cannot append ${describeValueType(value)} to ${type} column "${column}". It has no JSON form.`,
    { reason: 'invalid_value_for_type', column, type },
    cause === undefined ? undefined : { cause },
  );
}

/** `JSON.stringify` that also writes bigints; `undefined` for a value JSON leaves out. */
function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    // A bigint stops `JSON.stringify`, so only a value that may hold one pays for the
    // replacer. A cycle stops this call too, and that error is the caller's.
    const { rawJSON } = JSON as typeof JSON & { rawJSON(text: string): unknown };
    return JSON.stringify(value, (_key, held: unknown) =>
      typeof held === 'bigint' ? rawJSON(String(held)) : held,
    );
  }
}

/**
 * JSON text with half a surrogate pair written as U+FFFD, which is how DuckDB
 * stores one in a VARCHAR column. `JSON.stringify` writes a whole pair as itself
 * and half of one as an escape (`\ud800`), and DuckDB reads no JSON that holds it.
 */
function withoutHalfPairs(json: string): string {
  if (!json.includes('\\ud')) return json;
  // One escape at a time, so a backslash's own escape before the letters `ud800` stays.
  return json.replace(/\\(?:(ud[89a-f][\da-f]{2})|.)/g, (escaped, half?: string) =>
    half === undefined ? escaped : '\ufffd',
  );
}

/**
 * The scalar a numeric column reads in an object: its primitive form, a `Date`
 * as its epoch milliseconds and a decimal type as its digits. `undefined` for
 * one with no such form, and for an array, whose text is its elements joined.
 */
function scalarOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (value.toString === Array.prototype.toString) return;
  try {
    const primitive = value.valueOf();
    return typeof primitive === 'object' ? String(value) : primitive;
  } catch {
    // An object can lack both methods, or refuse the conversion as `Temporal` types do.
    return;
  }
}

/** @internal Exported for unit testing. */
export function toDouble(value: unknown, column: string): number {
  if (typeof value === 'number') return value;
  const scalar = scalarOf(value);
  if (typeof scalar === 'number') return scalar;
  const text = typeof scalar === 'string' ? scalar.trim() : scalar;
  if (typeof text === 'boolean' || typeof text === 'bigint' || (typeof text === 'string' && text)) {
    // Not finite: text that is no number, or a finite one past what a double holds.
    const parsed = Number(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof text === 'string') {
    if (/^[+-]?nan$/i.test(text)) return Number.NaN;
    if (/^\+?inf(?:inity)?$/i.test(text)) return Number.POSITIVE_INFINITY;
    if (/^-inf(?:inity)?$/i.test(text)) return Number.NEGATIVE_INFINITY;
  }
  throw refusal(value, column, 'DOUBLE', 'a number, bigint, boolean, or numeric string');
}

/** @internal Exported for unit testing. */
export function toInteger(value: unknown, column: string): number {
  if (typeof value === 'number' && (value | 0) === value) return value | 0;
  return Number(toWhole(value, column, 'INTEGER', 32));
}

/** @internal Exported for unit testing. */
export function toBigInt(value: unknown, column: string): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return toWhole(value, column, 'BIGINT', 64);
}

/** The whole number `value` names exactly, refused when it names none or one outside `bits` bits. */
function toWhole(value: unknown, column: string, type: ColumnType, bits: 32 | 64): bigint {
  const scalar = scalarOf(value);
  let whole: bigint | undefined;
  if (typeof scalar === 'bigint') whole = scalar;
  else if (typeof scalar === 'boolean') whole = scalar ? 1n : 0n;
  else if (typeof scalar === 'string') whole = parseWhole(scalar.trim());
  else if (typeof scalar === 'number' && Number.isInteger(scalar)) whole = BigInt(scalar);
  if (whole !== undefined && BigInt.asIntN(bits, whole) === whole) return whole;
  throw refusal(
    value,
    column,
    type,
    `a whole number in the signed ${bits}-bit range, as a number, bigint, boolean, or numeric string`,
  );
}

/**
 * The integer a numeric string denotes, read digit by digit: through `Number`,
 * `"+9007199254740993"` loses its last digit and `"12.0000000000000000001"`
 * its fraction. Takes what `Number` takes (`"42"`, `"+42.0"`, `"1.5e3"`,
 * `"0x10"`). `undefined` for a fraction, for text that is no number, and for a
 * number of more digits than 64 bits need, so no long string becomes a bigint.
 */
function parseWhole(text: string): bigint | undefined {
  if (/^0(?:x[\da-f]+|o[0-7]+|b[01]+)$/i.test(text)) {
    const digits = text.slice(leadingZeros(text, 2));
    return digits.length > 64 ? undefined : BigInt(`${text.slice(0, 2)}${digits || '0'}`);
  }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return;
  const [, sign, int = '', fraction = '', exponent = '0'] = match;
  const digits = int + fraction;
  if (digits === '') return;
  const first = leadingZeros(digits, 0);
  if (first === digits.length) return 0n;
  let last = digits.length;
  while (digits[last - 1] === '0') last--;
  /** Where the exponent puts the decimal point: how many of `digits` stand before it. */
  const point = int.length + Number(exponent);
  // A nonzero digit after the point is a fraction; past 19 digits before it, the value is past 64 bits.
  if (point < last || point - first > 19) return;
  return BigInt(`${sign}${digits.slice(first, last).padEnd(point - first, '0')}`);
}

/** The index of the first character of `text` from `start` on that is not `0`. */
function leadingZeros(text: string, start: number): number {
  let index = start;
  while (text[index] === '0') index++;
  return index;
}

/** @internal Exported for unit testing. */
export function toBoolean(value: unknown, column: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value).trim();
    if (/^(?:true|t|yes|y|on|1)$/i.test(text)) return true;
    if (/^(?:false|f|no|n|off|0)$/i.test(text)) return false;
  }
  throw refusal(value, column, 'BOOLEAN', 'a boolean, 0 or 1, or a true/false string');
}

const MS_PER_DAY = 86_400_000;

/** An ISO 8601 date-time that names no zone: a `T` of either case, or whitespace, before its time. */
const ZONELESS_DATE_TIME =
  /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}(?:T|\s+)\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/i;

/**
 * `Date.parse`, which reads a date-time with no zone in the host's own, here
 * reading it as UTC like a date with no time. Whitespace around the text is
 * dropped first: with it, `Date.parse` reads a date alone in the host's zone too.
 */
function parseDateMs(text: string): number {
  const trimmed = text.trim();
  return Date.parse(ZONELESS_DATE_TIME.test(trimmed) ? `${trimmed}Z` : trimmed);
}

/**
 * Coerce to DuckDB's TIMESTAMP unit (micros since 1970-01-01 UTC, as `bigint`).
 * Accepts `Date`, `bigint` (already-micros), `number` (ms-since-epoch matching
 * `Date.getTime()`), and ISO 8601 strings, one with no zone read as UTC. Throws
 * `validationError` otherwise.
 *
 * @internal Exported for unit testing.
 */
export function toTimestampMicros(value: unknown, columnName: string): bigint {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw validationError(`Invalid Date for TIMESTAMP column "${columnName}".`, {
        reason: 'invalid_value_for_type',
        column: columnName,
        type: 'TIMESTAMP',
      });
    }
    return BigInt(ms) * 1000n;
  }
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value))) {
    const micros = typeof value === 'bigint' ? value : BigInt(Math.trunc(value)) * 1000n;
    // A number can lie outside the column's range, where a `Date` or a parsed string never does.
    if (BigInt.asIntN(64, micros) === micros) return micros;
  }
  if (typeof value === 'string') {
    const ms = parseDateMs(value);
    if (Number.isFinite(ms)) return BigInt(ms) * 1000n;
  }
  throw refusal(
    value,
    columnName,
    'TIMESTAMP',
    'Date, ISO 8601 string, number (ms epoch), or bigint (micros epoch)',
  );
}

/**
 * Coerce to DuckDB's DATE unit (days since 1970-01-01 UTC, as `number`).
 * Accepts the same shapes as {@link toTimestampMicros} bar `bigint`; throws
 * otherwise.
 *
 * @internal Exported for unit testing.
 */
export function toDateDays(value: unknown, columnName: string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw validationError(`Invalid Date for DATE column "${columnName}".`, {
        reason: 'invalid_value_for_type',
        column: columnName,
        type: 'DATE',
      });
    }
    return Math.floor(ms / MS_PER_DAY);
  }
  if (typeof value === 'number') {
    const days = Math.floor(value / MS_PER_DAY);
    // False for NaN, an infinity, and a day count outside the column's range.
    if (days === (days | 0)) return days;
  }
  if (typeof value === 'string') {
    const ms = parseDateMs(value);
    if (Number.isFinite(ms)) return Math.floor(ms / MS_PER_DAY);
  }
  throw refusal(value, columnName, 'DATE', 'Date, ISO 8601 date string, or number (ms epoch)');
}

/**
 * Coerce to `Uint8Array` for BLOB appends. Accepts `Uint8Array` (Node's
 * `Buffer` passes through as a subclass), `ArrayBuffer`, and any other
 * `ArrayBufferView`. Throws `validationError` for non-binary inputs.
 *
 * @internal Exported for unit testing.
 */
export function toUint8Array(value: unknown, columnName: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw refusal(value, columnName, 'BLOB', 'Uint8Array, Buffer, or ArrayBuffer');
}

/** Tag describing a runtime value's type, for error messages. */
function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'Date';
  if (value instanceof Uint8Array) return 'Uint8Array';
  if (value instanceof ArrayBuffer) return 'ArrayBuffer';
  return typeof value;
}
