/**
 * @fileoverview Schema inference for canvas table registration. Engine-agnostic
 * — produces `ColumnSchema[]` from observed JS values; providers map those
 * tags to native types when needed. A column takes the narrowest type that
 * holds every value seen in it unchanged, `VARCHAR` when no narrower one does.
 * {@link inferSchemaFromRows} reads a whole set of rows; a provider that stages
 * a source as it arrives takes its first rows with {@link readSample}, keeps a
 * {@link SchemaInference} over the rest, and retypes a column when a later value
 * does not fit.
 * @module src/services/canvas/core/schemaSniffer
 */

import { validationError } from '@/types-global/errors.js';
import type { ColumnSchema, ColumnType } from '../types.js';
import type { Row, RowSource } from './rowSource.js';

/**
 * A row's value in a column, `undefined` where it has none. A name every object
 * inherits a member under (`constructor`, `toString`) counts only as the row's
 * own key; any other may be a getter of the row's class.
 */
export function cellOf(row: Row, name: string): unknown {
  return name in Object.prototype && !Object.hasOwn(row, name) ? undefined : row[name];
}

/**
 * The first `count` rows of `source`, or all it has, each as a record of its
 * cells under every key of the sample. A row's cells are read before the next
 * row is asked for, so a source can hand over one object again and again. The
 * exception is a key a row only answers, as through a getter of its class, when
 * no row up to it lists that key: it is read once the sample is complete. One the
 * object itself lists by then was put there for a later row.
 */
export async function readSample(
  source: RowSource,
  count: number,
  signal?: AbortSignal,
): Promise<Row[]> {
  const names = new Set<string>();
  const taken: { cells: Row; row: Row }[] = [];
  do {
    const next = await source.next();
    signal?.throwIfAborted();
    if (next.done) break;
    const row = next.value;
    for (const name of Object.keys(row)) names.add(name);
    // No prototype, so `__proto__` is a key like any other.
    const cells: Row = Object.create(null);
    for (const name of names) cells[name] = cellOf(row, name);
    taken.push({ cells, row });
  } while (taken.length < count);
  for (const { cells, row } of taken) {
    for (const name of names) {
      if (name in cells) continue;
      const added = Object.prototype.propertyIsEnumerable.call(row, name);
      cells[name] = added ? undefined : cellOf(row, name);
    }
  }
  return taken.map(({ cells }) => cells);
}

/** What a value needs of the column that holds it, one bit per kind so a column can collect them. */
const KIND = {
  /** Nothing: a null fits every column. */
  none: 0,
  /** Text, or an integer outside 64 bits, which only `VARCHAR` keeps whole. */
  text: 1,
  /** A whole number that `BIGINT` and `DOUBLE` both hold exactly. */
  integer: 2,
  /** A 64-bit integer past ±2^53, which `DOUBLE` may round. */
  wideInteger: 4,
  double: 8,
  /** `NaN` or an infinity, which JSON has no form for. */
  nonFinite: 16,
  boolean: 32,
  /** An array, a plain object, a `Date`: anything stored as JSON. */
  object: 64,
} as const;

function kindOf(value: unknown): number {
  switch (typeof value) {
    case 'string':
      return KIND.text;
    case 'number':
      if (Number.isInteger(value)) {
        return value >= -(2 ** 63) && value < 2 ** 63 ? KIND.integer : KIND.double;
      }
      return Number.isFinite(value) ? KIND.double : KIND.nonFinite;
    case 'boolean':
      return KIND.boolean;
    case 'bigint':
      if (value >= -(2n ** 53n) && value <= 2n ** 53n) return KIND.integer;
      return BigInt.asIntN(64, value) === value ? KIND.wideInteger : KIND.text;
    case 'undefined':
      return KIND.none;
    default:
      return value === null ? KIND.none : KIND.object;
  }
}

/**
 * The number `text` spells exactly as JavaScript writes it: `"7"`, `"2.5"`,
 * `"9007199254740993"` as a bigint. `undefined` for any other text, one a number
 * would respell (`"007"`, `"1.0"`) included.
 */
function numberSpelledBy(text: string): number | bigint | undefined {
  // No integer of 64 bits has more than 19 digits, so a longer one is never made a bigint.
  const value = /^-?\d{1,19}$/.test(text) ? BigInt(text) : Number(text);
  if (String(value) !== text) return;
  return typeof value === 'bigint' || Number.isFinite(value) ? value : undefined;
}

/** {@link kindOf} for a value past the sample: in a numeric column, a number sent as text is that number. */
function kindPastSample(value: unknown, type: ColumnType): number {
  const numeric = type === 'BIGINT' || type === 'DOUBLE';
  return kindOf(numeric && typeof value === 'string' ? (numberSpelledBy(value) ?? value) : value);
}

/** The narrowest type that holds every value of the collected `kinds` unchanged. */
function typeFor(kinds: number): ColumnType {
  if (kinds === KIND.none || kinds & KIND.text) return 'VARCHAR';
  if (kinds & KIND.object) return kinds & KIND.nonFinite ? 'VARCHAR' : 'JSON';
  if (kinds & KIND.boolean) return kinds === KIND.boolean ? 'BOOLEAN' : 'VARCHAR';
  if (!(kinds & (KIND.double | KIND.nonFinite))) return 'BIGINT';
  return kinds & KIND.wideInteger ? 'VARCHAR' : 'DOUBLE';
}

/** A column whose type a row changed. */
export interface RetypedColumn {
  from: ColumnType;
  name: string;
  to: ColumnType;
}

/** A column and the kinds of value it has held. */
interface InferredColumn {
  kinds: number;
  readonly name: string;
  type: ColumnType;
}

/**
 * The columns of a set of rows, their types following the values as rows
 * arrive. A type depends only on which kinds of value a column has held, never
 * on their order, so a sample extended by {@link observe} ends at the types the
 * whole set gives, with one exception: once the sample has made a column
 * numeric, a number sent as text counts as that number. As text it would turn
 * the column to `VARCHAR`, where `max` and `ORDER BY` compare digits as letters
 * and raise nothing. A column's kinds only accumulate, which bounds how often
 * its type can change.
 */
export class SchemaInference {
  private readonly inferred: readonly InferredColumn[];

  /** Throws `validationError` (`empty_input`) when the sample holds no row. */
  constructor(sample: readonly Row[]) {
    if (sample.length === 0) {
      throw validationError(
        'Cannot infer schema from an empty input. Provide either rows or an explicit `schema`.',
        { reason: 'empty_input' },
      );
    }
    const names = new Set<string>();
    for (const row of sample) for (const name of Object.keys(row)) names.add(name);
    this.inferred = [...names].map((name) => ({ name, type: 'VARCHAR', kinds: KIND.none }));
    for (const row of sample) this.collect(row, kindOf);
  }

  /** The columns in order of first appearance, one per key of the sample, at their current types. */
  get schema(): ColumnSchema[] {
    return this.inferred.map(({ name, type }) => ({ name, type, nullable: true }));
  }

  /**
   * Takes a row past the sample into account. Returns the columns whose type
   * changed for its values, `undefined` when every value fits. A key the sample
   * did not hold is not looked at.
   */
  observe(row: Row): RetypedColumn[] | undefined {
    return this.collect(row, kindPastSample);
  }

  private collect(
    row: Row,
    kindIn: (value: unknown, type: ColumnType) => number,
  ): RetypedColumn[] | undefined {
    let retyped: RetypedColumn[] | undefined;
    for (const column of this.inferred) {
      const kinds = column.kinds | kindIn(cellOf(row, column.name), column.type);
      if (kinds === column.kinds) continue;
      column.kinds = kinds;
      const { name, type: from } = column;
      const to = typeFor(kinds);
      if (to === from) continue;
      column.type = to;
      retyped ??= [];
      retyped.push({ from, name, to });
    }
    return retyped;
  }
}

/**
 * Infer a `ColumnSchema[]` from a set of fully-buffered rows. Column ordering
 * follows first appearance. All inferred columns are `nullable: true` — a set
 * of rows can prove a column nullable, but can never prove NOT NULL. Pass an
 * explicit `RegisterTableOptions.schema` to enforce NOT NULL constraints.
 * Throws if `rows` is empty.
 *
 * `registerTable` enforces the result like any other declared schema, so infer
 * from every row being registered: a type read off a sample rejects a later
 * value that does not fit it. With only a sample in hand, omit `schema` and let
 * the column types follow the values.
 */
export function inferSchemaFromRows(rows: readonly Row[]): ColumnSchema[] {
  return new SchemaInference(rows).schema;
}
