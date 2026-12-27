/**
 * @fileoverview The caller's side of a table registration: a row, the source
 * rows are pulled from one at a time and which is closed at most once, and rows
 * that bring the sample their columns are read from.
 * @module src/services/canvas/core/rowSource
 */

/** Row shape — mirrors what registerTable accepts. */
export type Row = Record<string, unknown>;

/**
 * Rows whose first ones were read before they are handed on, as `spillover()`
 * reads its preview. A provider that infers a schema can take its columns and
 * their first types from `sample` instead of a sample of its own. Iterating
 * yields the sampled rows too, up to any cap, so to a provider that does not look
 * for a sample these are rows like any other.
 */
export class SampledRows implements AsyncIterable<Row> {
  constructor(
    readonly sample: readonly Row[],
    private readonly rows: AsyncIterable<Row>,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<Row> {
    return this.rows[Symbol.asyncIterator]();
  }
}

/** A caller's rows, pulled one at a time. */
export class RowSource<T extends Row = Row> {
  /** Whether the iterator has run out or thrown, either of which closed it, or was closed here. */
  private finished = false;
  private readonly iterator: AsyncIterator<T> | Iterator<T>;

  constructor(rows: AsyncIterable<T> | Iterable<T>) {
    this.iterator =
      typeof (rows as AsyncIterable<T>)[Symbol.asyncIterator] === 'function'
        ? (rows as AsyncIterable<T>)[Symbol.asyncIterator]()
        : (rows as Iterable<T>)[Symbol.iterator]();
  }

  /**
   * The next row. A sync source answers without a promise, so a registration
   * that awaits only promises stages its rows without a microtask for each.
   */
  next(): IteratorResult<T> | Promise<IteratorResult<T>> {
    try {
      const pulled = this.iterator.next();
      return 'then' in pulled
        ? Promise.resolve(pulled).then(
            (result) => this.received(result),
            (err: unknown) => this.failed(err),
          )
        : this.received(pulled);
    } catch (err) {
      return this.failed(err);
    }
  }

  /** Closes the iterator, so a generator's `finally` runs, unless it already ran out or threw. */
  async close(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await this.iterator.return?.();
  }

  private received(result: IteratorResult<T>): IteratorResult<T> {
    if (result.done) this.finished = true;
    return result;
  }

  private failed(err: unknown): never {
    this.finished = true;
    throw err;
  }
}
