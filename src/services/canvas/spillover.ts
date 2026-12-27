/**
 * @fileoverview Source-agnostic spillover helper. Drains rows from any
 * tabular source up to a character budget for the inline preview, then — if
 * the source exceeds the budget — registers the full source (preview rows +
 * sentinel + remaining tail) to a canvas table and returns a handle. Same
 * input domain as {@link CanvasInstance.registerTable}: arrays, sync
 * generators, paginated APIs wrapped as async generators, etc. The seam is
 * the row iterable itself; everything BrAPI- or pagination-specific stays
 * out of this layer.
 * @module src/services/canvas/spillover
 */

import { McpError, validationError } from '@/types-global/errors.js';
import { CANVAS_CAPACITY_EXHAUSTED_REASON } from '@/utils/internal/error-handler/mappings.js';
import { idGenerator } from '@/utils/security/idGenerator.js';
import type { CanvasInstance } from './core/CanvasInstance.js';
import { type Row, RowSource, SampledRows } from './core/rowSource.js';
import { cellOf } from './core/schemaSniffer.js';
import { assertValidIdentifier } from './core/sqlGate.js';
import type { ColumnSchema, RegisterTableResult } from './types.js';

/** Options for {@link spillover}. */
export interface SpilloverOptions<T extends Row> {
  /**
   * The canvas an overflow is staged on: one the caller has already acquired,
   * or a factory that acquires it. The factory is called at most once, when the
   * overflow sentinel shows that the source does not fit, so a source that fits
   * mints nothing. A refusal at the canvas cap (`canvas_capacity_exhausted`)
   * ends the call with a {@link SpilloverRefusedResult}; any other rejection
   * reaches the caller unchanged. The canvas stays the caller's either way: a
   * spill that fails after the factory ran leaves it open.
   */
  canvas: CanvasInstance | (() => Promise<CanvasInstance>);
  /** Drain caps applied to the spill phase. */
  caps?: {
    /**
     * Hard upper bound on rows registered to the canvas table. When the cap
     * is hit while the source still has more rows, the table holds exactly
     * `maxRows` rows and the result reports `truncated: true`.
     */
    maxRows?: number;
  };
  /**
   * Character budget for the inline preview. The helper drains rows,
   * accumulating `JSON.stringify(row).length` per row. The first row whose
   * serialization pushes the running total past `previewChars` is the
   * overflow sentinel — its existence proves the source has more rows than
   * fit, and it is itself spilled (not previewed). Heuristic: ~4× the
   * desired token budget (e.g. 100_000 chars ≈ 25k tokens). Must be ≥ 1.
   */
  previewChars: number;
  /**
   * Explicit table schema. Forwarded to canvas, which enforces it. When
   * omitted, the columns are the keys of the preview rows and the overflow
   * sentinel, which stand in for the first N rows of
   * {@link RegisterTableOptions.schema}: their values type each column first, and
   * a later one that does not fit changes the type.
   */
  schema?: ColumnSchema[];
  /**
   * Cancellation. Throws on abort during drain or registration, with the
   * source closed and the canvas left as it was — no partial table, and a
   * table of the same name kept.
   */
  signal?: AbortSignal;
  /** Row source. Anything DataCanvas.registerTable accepts. */
  source: AsyncIterable<T> | Iterable<T>;
  /**
   * Auto-generated (e.g. `spilled_<8-hex>`) when omitted. Caller-supplied
   * names are validated against the canvas identifier rules up-front,
   * before any draining begins.
   */
  tableName?: string;
  /**
   * Per-table sliding TTL forwarded to {@link CanvasInstance.registerTable}.
   * When set, the spilled table ages independently of the canvas; the TTL
   * window slides on reads or writes against this specific table.
   */
  ttlMs?: number;
}

/** Return value when the source fit inside the preview budget. No canvas call was made. */
export interface SpilloverFitResult<T> {
  previewRows: T[];
  spilled: false;
  /** Never `true`: the preview is the whole source. */
  truncated?: false;
}

/**
 * Return value when the source exceeded the preview budget and the canvas
 * factory was refused at the canvas cap: nothing was staged, and the rows past
 * the preview are not available. Only a factory brings it; a caller that needs
 * the rows staged acquires first and passes the instance.
 */
export interface SpilloverRefusedResult<T> {
  /** The rows that fit the budget, none when the first row alone exceeds it. */
  previewRows: T[];
  spilled: false;
  /** What tells this from a {@link SpilloverFitResult}: the source holds more rows. */
  truncated: true;
}

/** Return value when the source exceeded the preview budget and was spilled to a canvas table. */
export interface SpilloverSpillResult<T> {
  /**
   * The canvas holding the table: the instance passed, or the one the factory
   * returned. Not enumerable, so the result's JSON and a spread of it leave the
   * canvas out; read it by name.
   */
  canvas: CanvasInstance;
  /** Result from `canvas.registerTable` — `tableName`, `rowCount`, `columns`. */
  handle: RegisterTableResult;
  previewRows: T[];
  spilled: true;
  /**
   * `true` when `caps.maxRows` was hit during the spill drain — the
   * registered table holds exactly `caps.maxRows` rows but the upstream
   * source had more. `false` when the full source was registered.
   */
  truncated: boolean;
}

/**
 * Discriminated union return for {@link spillover}, on `spilled` and, where that
 * is `false`, on `truncated`. `truncated` alone says whether rows are missing
 * from what the call returned or staged.
 */
export type SpilloverResult<T> =
  SpilloverFitResult<T> | SpilloverRefusedResult<T> | SpilloverSpillResult<T>;

const GENERATED_NAME_PREFIX = 'spilled_';
const GENERATED_NAME_HEX_LENGTH = 8;
const HEX_CHARSET = '0123456789abcdef';

/**
 * Drain a tabular source into an inline preview slice and (if the source
 * exceeds the budget) register the full source to a canvas table. The
 * registered table holds every row — the preview slice plus the rows beyond
 * it — so callers SQL the canvas table for the complete result rather than
 * mentally unioning the preview and the table.
 *
 * The character budget is enforced by serializing each drained row with
 * `JSON.stringify`. The first row that pushes the running total past
 * `previewChars` is the overflow sentinel: its existence proves the source
 * has more rows than fit, and it is registered on the canvas (not echoed in
 * the preview). When the source exhausts under budget no canvas call is
 * made, so pass `canvas` as a factory to acquire one only on an overflow.
 *
 * With no explicit schema, the table's columns are the keys the preview buffer
 * and the overflow sentinel hold, and their types follow every row staged, so
 * a tail that does not fit the preview's types changes them rather than
 * failing the spill. Pass `schema` to fix the types and refuse a value that
 * does not fit.
 *
 * @example
 * ```ts
 * async function* fetchAll(): AsyncIterable<Row> {
 *   for (let p = 0; ; p++) {
 *     const page = await fetchPage(p);
 *     yield* page.rows;
 *     if (page.last) return;
 *   }
 * }
 *
 * const result = await spillover({
 *   canvas: () => canvas.acquire(undefined, ctx, { signal: ctx.signal }),
 *   source: fetchAll(),
 *   previewChars: 100_000,         // ≈ 25k tokens
 *   caps: { maxRows: 50_000 },
 *   signal: ctx.signal,
 * });
 * if (result.spilled) {
 *   // result.canvas.canvasId, result.handle.tableName, result.truncated, result.previewRows
 * } else if (result.truncated) {
 *   // No canvas was free: result.previewRows is a part of the source, say so
 * } else {
 *   // result.previewRows is the whole source
 * }
 * ```
 */
export async function spillover<T extends Row>(
  opts: SpilloverOptions<T>,
): Promise<SpilloverResult<T>> {
  validatePreviewChars(opts.previewChars);
  validateMaxRows(opts.caps?.maxRows);

  // Validate (or generate) the table name before draining a single row —
  // catches bad caller-supplied names without wasting a 50k-row pull.
  const tableName = opts.tableName ?? generateTableName();
  assertValidIdentifier(tableName, 'table');

  opts.signal?.throwIfAborted();

  /**
   * Every early exit — the `maxRows` cap, an abort, a failed registration —
   * closes the source, so a generator's `finally` releases what it holds
   * (#661). A failed registration leaves the canvas as it was, a table it was
   * replacing included, so nothing is dropped here (#659).
   */
  const source = new RowSource(opts.source);
  try {
    const result = await drainAndSpill(opts, tableName, source);
    await source.close();
    return result;
  } catch (err) {
    // The error that ended the spill wins over one from closing the source.
    await source.close().catch(() => {});
    throw err;
  }
}

/** The two phases of {@link spillover}, pulling from `source`. */
async function drainAndSpill<T extends Row>(
  opts: SpilloverOptions<T>,
  tableName: string,
  source: RowSource<T>,
): Promise<SpilloverResult<T>> {
  // ---------------- Phase 1: drain into the preview buffer ---------------
  const previewBuffer: T[] = [];
  let bytes = 0;
  let overflowSentinel: T | undefined;

  while (true) {
    const next = await source.next();
    // A source that ends on the same abort may hold more, so it has not fit; and a
    // call cancelled while the overflow row is read mints no canvas.
    opts.signal?.throwIfAborted();
    if (next.done) break;
    const row = next.value;
    const rowChars = safeJsonLength(row);
    if (bytes + rowChars > opts.previewChars) {
      // This row crosses the budget — it's the overflow sentinel.
      overflowSentinel = row;
      break;
    }
    previewBuffer.push(row);
    bytes += rowChars;
  }

  if (overflowSentinel === undefined) {
    return { spilled: false, previewRows: previewBuffer };
  }

  // ---------------- Phase 2: spill the remainder to canvas ---------------
  let { canvas } = opts;
  if (typeof canvas === 'function') {
    try {
      canvas = await canvas();
    } catch (err) {
      if (!isCapacityRefusal(err)) throw err;
      return { spilled: false, truncated: true, previewRows: previewBuffer };
    }
  }

  const truncationFlag = { hit: false };
  const merged = mergedRows({
    bufferedRows: opts.schema ? previewBuffer : withEveryKey(previewBuffer, overflowSentinel),
    overflowSentinel,
    remaining: source,
    maxRows: opts.caps?.maxRows,
    signal: opts.signal,
    truncationFlag,
  });
  const rows = opts.schema ? merged : new SampledRows([...previewBuffer, overflowSentinel], merged);

  const handle = await canvas.registerTable(tableName, rows, {
    ...(opts.schema !== undefined && { schema: opts.schema }),
    ...(opts.signal !== undefined && { signal: opts.signal }),
    ...(opts.ttlMs !== undefined && { ttlMs: opts.ttlMs }),
  });

  const spill: SpilloverSpillResult<T> = {
    spilled: true,
    canvas,
    previewRows: previewBuffer,
    handle,
    truncated: truncationFlag.hit,
  };
  // The instance leads to the registry, the provider's options, and the request context.
  return Object.defineProperty(spill, 'canvas', { enumerable: false });
}

/** Whether `err` is the registry refusing a mint at the tenant's canvas cap. */
function isCapacityRefusal(err: unknown): boolean {
  return err instanceof McpError && err.data?.reason === CANVAS_CAPACITY_EXHAUSTED_REASON;
}

/**
 * `previewed` with its first row naming every key of the preview and the
 * sentinel: one it has no value for is `undefined`, which stages as NULL, and
 * one it answers without listing, as through a getter of its class, keeps that
 * value. A provider that samples the rows it is handed, not
 * {@link SampledRows.sample}, can stop before the preview does, and would leave
 * out a key only a later row brings.
 */
function withEveryKey<T extends Row>(previewed: readonly T[], sentinel: T): readonly T[] {
  const [first, ...rest] = previewed;
  if (first === undefined) return previewed;
  const keys = new Set([...previewed, sentinel].flatMap((row) => Object.keys(row)));
  const named = Object.fromEntries(Array.from(keys, (key) => [key, cellOf(first, key)]));
  return [named as T, ...rest];
}

function validatePreviewChars(value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw validationError(
      'previewChars must be an integer ≥ 1. Use canvas.registerTable directly for headless spills.',
      { reason: 'invalid_preview_chars', previewChars: value },
    );
  }
}

function validateMaxRows(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1) {
    throw validationError('caps.maxRows must be an integer ≥ 1 when supplied.', {
      reason: 'invalid_max_rows',
      maxRows: value,
    });
  }
}

function safeJsonLength(row: unknown): number {
  try {
    return JSON.stringify(row).length;
  } catch {
    /**
     * Cyclic structures or stringify-unfriendly values would crash a
     * downstream serializer anyway. Treat as an oversized row so it pushes
     * past the budget and the caller sees the failure during register
     * rather than silently in the preview.
     */
    return Number.MAX_SAFE_INTEGER;
  }
}

interface MergedRowsArgs<T extends Row> {
  bufferedRows: readonly T[];
  maxRows: number | undefined;
  overflowSentinel: T;
  remaining: RowSource<T>;
  signal: AbortSignal | undefined;
  truncationFlag: { hit: boolean };
}

async function* mergedRows<T extends Row>(args: MergedRowsArgs<T>): AsyncIterable<T> {
  const cap = args.maxRows;
  let yielded = 0;

  const capHit = (): boolean => cap !== undefined && yielded >= cap;

  for (const row of args.bufferedRows) {
    args.signal?.throwIfAborted();
    if (capHit()) {
      args.truncationFlag.hit = true;
      return;
    }
    yield row;
    yielded += 1;
  }

  args.signal?.throwIfAborted();
  if (capHit()) {
    args.truncationFlag.hit = true;
    return;
  }
  yield args.overflowSentinel;
  yielded += 1;

  while (true) {
    // An abort lands while the provider stages a row, or while the source reads or ends.
    args.signal?.throwIfAborted();
    const next = await args.remaining.next();
    args.signal?.throwIfAborted();
    if (next.done) return;
    if (capHit()) {
      // Cap hit AND the source still had more — honest truncation.
      args.truncationFlag.hit = true;
      return;
    }
    yield next.value;
    yielded += 1;
  }
}

function generateTableName(): string {
  const suffix = idGenerator.generateRandomString(GENERATED_NAME_HEX_LENGTH, HEX_CHARSET);
  return `${GENERATED_NAME_PREFIX}${suffix}`;
}
