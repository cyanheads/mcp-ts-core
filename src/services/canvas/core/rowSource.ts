/**
 * @fileoverview The caller's side of a table registration: a row, and the
 * source rows are pulled from one at a time and which is closed at most once.
 * @module src/services/canvas/core/rowSource
 */

/** Row shape — mirrors what registerTable accepts. */
export type Row = Record<string, unknown>;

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
