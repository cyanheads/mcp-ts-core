/**
 * @fileoverview The writer that appends a registration's rows to a table and
 * retypes a column between two of them. It does not know the registration's
 * transaction, which the provider opens, commits, and rolls back around it.
 * @module src/services/canvas/providers/duckdb/tableWriter
 */

import type { Row } from '../../core/rowSource.js';
import { cellOf, type RetypedColumn } from '../../core/schemaSniffer.js';
import type { ColumnSchema } from '../../types.js';
import { appendValue, retypeColumnSql } from './columnValues.js';

type DuckDBModule = typeof import('@duckdb/node-api');
type DuckDBAppender = InstanceType<DuckDBModule['DuckDBAppender']>;
type DuckDBConnection = InstanceType<DuckDBModule['DuckDBConnection']>;

/** The table a {@link TableWriter} fills, and the connection whose transaction it fills it in. */
export interface TableWriterTarget {
  /** Turns an engine failure into the error the caller sees. A refused value reaches it as thrown. */
  classify: (err: unknown) => Error;
  connection: DuckDBConnection;
  duck: DuckDBModule;
  name: string;
  /** The table as SQL names it, qualified past any system view of the same name. */
  ref: string;
}

/** Appends rows to one table. A writer is finished by {@link close} or {@link discard}. */
export class TableWriter {
  /** Rows appended so far. */
  rowCount = 0;

  private constructor(
    private readonly target: TableWriterTarget,
    private appender: DuckDBAppender,
  ) {}

  static async open(target: TableWriterTarget): Promise<TableWriter> {
    return new TableWriter(target, await openAppender(target));
  }

  /**
   * Appends one row, a column it lacks as NULL. Throws `validationError`
   * (`invalid_value_for_type`) for a value its column refuses.
   */
  append(columns: readonly ColumnSchema[], row: Row): void {
    for (const column of columns) {
      appendValue(this.appender, column, cellOf(row, column.name), this.target.duck);
    }
    // A chunk that fills here is written to the table, so the engine can fail.
    this.flush('endRow');
    this.rowCount += 1;
  }

  /** Changes the type of columns that hold rows already. The appender is bound to the old ones. */
  async retype(columns: readonly RetypedColumn[]): Promise<void> {
    const { classify, connection, ref } = this.target;
    this.close();
    try {
      for (const column of columns) await connection.run(retypeColumnSql(ref, column));
    } catch (err) {
      throw classify(err);
    }
    this.appender = await openAppender(this.target);
  }

  /** Writes the rows still buffered. */
  close(): void {
    this.flush('closeSync');
  }

  /** Releases the appender of a registration that has failed, whose rows are rolled back. */
  discard(): void {
    try {
      this.appender.closeSync();
    } catch {
      /* The failure that ended the registration is the one to report. */
    }
  }

  private flush(step: 'closeSync' | 'endRow'): void {
    try {
      this.appender[step]();
    } catch (err) {
      throw this.target.classify(err);
    }
  }
}

async function openAppender({ classify, connection, name }: TableWriterTarget) {
  try {
    return await connection.createAppender(name);
  } catch (err) {
    throw classify(err);
  }
}
