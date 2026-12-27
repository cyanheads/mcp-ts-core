/**
 * @fileoverview Public types for the DataCanvas primitive — column schemas,
 * table info, and option/result shapes for register/query/export/describe.
 * Engine-agnostic; DuckDB is the current implementation.
 * @module src/services/canvas/types
 */

/**
 * Column type tag used when an explicit schema is provided to
 * {@link IDataCanvasProvider.registerTable}. The DuckDB provider maps these
 * to native DuckDB types; future engines map to their nearest equivalents.
 *
 * On a column `describe()` reports, the tag is a registration-oriented
 * approximation of the engine's type: a numeric type takes the tag that holds
 * every one of its values exactly (`INTEGER` for `TINYINT`, `SMALLINT`,
 * `UTINYINT`, and `USMALLINT`; `BIGINT` for `UINTEGER`), and a type no tag
 * holds (`UBIGINT`, `HUGEINT`, `UHUGEINT`, `DECIMAL`, `BIGNUM`, and any other
 * type outside this list) is `VARCHAR`. The tag does not predict the JSON form
 * of a value `query()` returns: `BIGINT` values are strings, `UINTEGER` values
 * numbers. {@link DescribedColumn.engineType} carries the exact type.
 */
export type ColumnType =
  'VARCHAR' | 'INTEGER' | 'BIGINT' | 'DOUBLE' | 'BOOLEAN' | 'TIMESTAMP' | 'DATE' | 'JSON' | 'BLOB';

/** Single column declaration in an explicit table schema. */
export interface ColumnSchema {
  /** Column name. Validated against the canvas identifier rules. */
  name: string;
  /** Whether NULL values are permitted. Defaults to `true`. */
  nullable?: boolean;
  /** Column type tag. */
  type: ColumnType;
}

/** A column as {@link CanvasInstance.describe} reports it. */
export interface DescribedColumn extends ColumnSchema {
  /**
   * The column's type exactly as the engine spells it — DuckDB's
   * `information_schema.columns.data_type` (`DECIMAL(10,2)`, `BIGINT[]`,
   * `STRUCT(a INTEGER, b VARCHAR)`, `TIMESTAMP WITH TIME ZONE`). `describe()`
   * sets it on every column; optional so a `TableInfo` built by hand compiles
   * without it.
   */
  engineType?: string;
}

/** Object kind exposed by {@link TableInfo}. Views are read-only derived projections. */
export type CanvasObjectKind = 'table' | 'view';

/** Metadata returned by {@link CanvasInstance.describe}. */
export interface TableInfo {
  /**
   * @deprecated Never populated. No byte estimate is available: DuckDB exposes
   * no per-table byte footprint, and the `duckdb_tables().estimated_size` this
   * once carried is an estimated row count, not a size. Retained so existing
   * readers still compile; slated for removal in a future major.
   */
  approxSizeBytes?: number;
  /** Resolved schema for the table or view. */
  columns: DescribedColumn[];
  /**
   * ISO 8601 wall-clock expiry for this table's per-table TTL. Present only
   * when the table was registered with a `ttlMs` option. When absent, the
   * table inherits the canvas lifecycle (no independent expiry).
   */
  expiresAt?: string;
  /** Whether this entry is a base table or a registered view. */
  kind: CanvasObjectKind;
  /** Canvas-local name. */
  name: string;
  /**
   * Row count, taken when `describe()` runs. A view is counted by reading it, so
   * a view that cannot be read against the tables as now staged has no count:
   * `describe()` rejects with `view_unreadable` instead of answering one.
   */
  rowCount: number;
}

/** Options for {@link CanvasInstance.registerTable}. */
export interface RegisterTableOptions {
  /**
   * Explicit schema, enforced: a value with one reading in its column's type
   * converts, and any other rejects the registration with `ValidationError`
   * (`data.reason: 'invalid_value_for_type'`, `data.column`, `data.type`).
   *
   * When omitted, for an `AsyncIterable` too, the keys of the first N rows
   * (default 100) become the columns, and each column takes the narrowest type
   * that holds every value registered in it: a later value that does not fit
   * the type so far changes it, to `VARCHAR` when no narrower one holds them
   * all. After those rows, a number sent as text (`"7"`) in a numeric column
   * counts as that number. `describe()` reports the final type.
   */
  schema?: ColumnSchema[];
  /** Cancellation signal forwarded to the provider. */
  signal?: AbortSignal;
  /**
   * Per-table sliding TTL in milliseconds. When set, this table expires
   * independently of the canvas — the sliding window is extended on any read
   * or write against this specific table. The sweep loop drops the table and
   * clears its bookkeeping when it expires; the canvas itself is unaffected
   * unless its own expiry fires independently. When omitted, the table
   * inherits the canvas lifecycle (no independent expiry).
   */
  ttlMs?: number;
}

/** Result of a successful {@link CanvasInstance.registerTable} call. */
export interface RegisterTableResult {
  /** Column names in declaration order. */
  columns: string[];
  /** Number of rows ingested. */
  rowCount: number;
  /** Resolved (validated, quoted-safe) table name. */
  tableName: string;
}

/** Options for {@link CanvasInstance.query}. */
export interface QueryOptions {
  /**
   * When `true`, the SQL gate rejects any reference to system catalog
   * namespaces (`information_schema`, `pg_catalog`, `duckdb_<name>()`
   * functions) and to DuckDB's internal metadata views (`duckdb_tables`,
   * `sqlite_master`, `pg_class`, …), schema-qualified or not, before
   * executing. The scan reads names, so a column or alias spelled like one is
   * rejected too; a string literal or comment holding one is not. Default
   * `false`.
   *
   * Use on shared canvases where handle possession is the access boundary —
   * catalog namespaces let callers enumerate every staged handle and defeat
   * that model. Canvas-token servers that expose `describe()` to agents do
   * not need this; only servers that intentionally hide the full catalog should
   * opt in.
   */
  denySystemCatalogs?: boolean;
  /**
   * Number of rows to include in the immediate response. Defaults to
   * `rowLimit`. Use a smaller value (e.g. 50) when `registerAs` is set and
   * the caller only wants a sample.
   */
  preview?: number;
  /**
   * Persist the result set as a new canvas table. The returned `rows` is
   * still bounded by `preview`/`rowLimit`; the full result lives on-canvas
   * under this name. Throws `Conflict` if a table with this name already
   * exists.
   */
  registerAs?: string;
  /**
   * Hard cap on rows materialized into the response. Default 10_000. To keep
   * a full result set, use `registerAs` (canonical) rather than raising this.
   */
  rowLimit?: number;
  /** Cancellation signal — interrupts the underlying connection. */
  signal?: AbortSignal;
  /**
   * Per-table sliding TTL for the table materialized via `registerAs`.
   * Ignored when `registerAs` is not set. Semantics match
   * {@link RegisterTableOptions.ttlMs}.
   */
  ttlMs?: number;
}

/** Result of a successful {@link CanvasInstance.query} call. */
export interface QueryResult {
  /**
   * The keys of each row, in projection order. A name the projection repeats
   * gets a suffix, here and in the rows: `SELECT 1 AS a, 2 AS a` gives `a` and
   * `a:1`. The suffix is not checked against the other names, so a projection
   * that also names a column `a:1` itself keeps only the later value of the two.
   */
  columns: string[];
  /**
   * Rows the query produced, up to `rowLimit`. When `truncated` is `true`,
   * this equals `rowLimit` and the full result set is larger — use `registerAs`
   * to materialize the full result. When `truncated` is absent or `false`, this
   * is the exact row count.
   */
  rowCount: number;
  /** Materialized rows (bounded by `preview`/`rowLimit`). */
  rows: Record<string, unknown>[];
  /** Set when `registerAs` was supplied. */
  tableName?: string;
  /**
   * `true` when the query produced more rows than `rowLimit` and the result was
   * capped. Use `registerAs` to materialize the full result set as a canvas
   * table for follow-up SQL.
   */
  truncated?: boolean;
}

/** Supported export formats. */
export type ExportFormat = 'csv' | 'parquet' | 'json';

/**
 * Discriminated export target. Path-targeted exports are sandboxed to
 * `CANVAS_EXPORT_PATH`; absolute paths and `..` traversal are rejected. A path
 * export is written beside its target and renamed over it once complete, so
 * one that rejects leaves the target as it found it.
 */
export type ExportTarget =
  | { format: ExportFormat; path: string }
  | { format: ExportFormat; stream: WritableStream<Uint8Array> };

/** Options for {@link CanvasInstance.export}. */
export interface ExportOptions {
  /** Cancellation signal. */
  signal?: AbortSignal;
}

/** Result of a successful {@link CanvasInstance.export} call. */
export interface ExportResult {
  /** Format that was written. */
  format: ExportFormat;
  /** Absolute path written, when the target was a path; undefined for streams. */
  path?: string;
  /** Rows written. */
  rowCount: number;
  /** Bytes written. */
  sizeBytes: number;
}

/** Options for {@link CanvasInstance.describe}. */
export interface DescribeOptions {
  /** When set, return only entries with this kind. */
  kind?: CanvasObjectKind;
  /** Cancellation signal — interrupts the call's own connection, as {@link QueryOptions.signal} does. */
  signal?: AbortSignal;
  /** When set, return only the named table or view. */
  tableName?: string;
}

/** Options for {@link CanvasInstance.registerView}. */
export interface RegisterViewOptions {
  /**
   * When `true`, the SQL gate rejects system catalog and internal metadata
   * view references in the view definition SQL. Same semantics as
   * {@link QueryOptions.denySystemCatalogs}. Default `false`.
   */
  denySystemCatalogs?: boolean;
  /** Cancellation signal forwarded to the provider. */
  signal?: AbortSignal;
}

/** Result of a successful {@link CanvasInstance.registerView} call. */
export interface RegisterViewResult {
  /** Column names in projection order. */
  columns: string[];
  /** Resolved (validated) view name. */
  viewName: string;
}

/** Options for {@link CanvasInstance.importFrom}. */
export interface ImportFromOptions {
  /** Target-side name. Defaults to the source table name. */
  asName?: string;
  /** Cancellation signal forwarded to the provider. */
  signal?: AbortSignal;
}

/** Options for {@link DataCanvas.acquire}. */
export interface AcquireOptions {
  /** Cancellation signal for the acquire/init handshake. */
  signal?: AbortSignal;
}

/** Options for {@link DataCanvas.acquireShared}. */
export interface AcquireSharedOptions {
  /** `false`: return the live canvas or `undefined`; never mint. Default `true`. */
  create?: boolean;
  /**
   * Runs under the key's lock whenever no live canvas is found — before the
   * mint, or before `undefined` returns — with the dead stored id (`undefined`
   * when none is stored, which includes a canvas that reached its absolute cap:
   * the stored id expires with it). No caller obtains the new canvas until it
   * settles, so purge what was recorded for this key's canvas here. Must be
   * idempotent: it runs again when it throws, when the mint fails, and when the
   * call holding the lock is cancelled. If it throws, nothing is minted or
   * stored and the error reaches this caller.
   */
  onReplace?: (previousId: string | undefined) => void | Promise<void>;
  /**
   * `ctx.state` key holding the canvas id. Default `'canvas-id'`: `ctx.state` is
   * tenant-scoped, so that is one canvas per tenant; a narrower scope (per
   * session) passes its own key. Follows `ctx.state`'s key rules.
   */
  stateKey?: string;
}

/**
 * Async row iterator accepted by {@link CanvasInstance.registerTable}.
 * Materialized arrays are also accepted; iterables are forwarded row-by-row
 * to the provider's appender.
 */
export type RegisterRows =
  AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>;
