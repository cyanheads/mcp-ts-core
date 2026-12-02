/**
 * @fileoverview DDL generation for the SQLite mirror store. Builds the primary
 * table, secondary indexes, an optional FTS5 external-content index and,
 * separately, its sync triggers, the single-row `mirror_sync_state` and
 * `mirror_sync_lease` tables with the statements that seed their rows, and the
 * `schema_version` table — all from a declarative column/FTS spec. The store
 * creates the FTS triggers only once the index holds every row, so its own
 * open DDL ({@link buildSchemaDdl}) leaves them out.
 * @module services/mirror/sqlite/schema
 */

import { configurationError } from '@/types-global/errors.js';

/** Default FTS5 tokenizer — Unicode-aware, diacritic-stripping, no stemming. */
export const DEFAULT_FTS_TOKENIZER = 'unicode61 remove_diacritics 2';

/** Declarative schema spec consumed by {@link buildSchemaSql}. */
export interface SchemaSpec {
  /** Column name → SQLite type/declaration (e.g. `'TEXT'`, `'INTEGER NOT NULL'`). */
  columns: Record<string, string>;
  /** Columns to index in FTS5 (subset of `columns`). Omit/empty to skip FTS. */
  fts?: string[];
  /** FTS5 tokenizer directive. Defaults to {@link DEFAULT_FTS_TOKENIZER}. */
  ftsTokenizer?: string;
  /** Secondary indexes over declared columns. */
  indexes?: Array<{ name?: string; columns: string[] }>;
  /** Primary-key column — receives `PRIMARY KEY NOT NULL` and drives upsert/tombstone. */
  primaryKey: string;
  /** Primary table name. */
  table: string;
}

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(value: string, role: string): void {
  if (!IDENTIFIER_RE.test(value)) {
    throw configurationError(
      `Invalid mirror ${role} identifier "${value}" — must match ${IDENTIFIER_RE.source}.`,
      { value, role },
    );
  }
}

/**
 * Validate a {@link SchemaSpec} and return its FTS column set (validated). A
 * name counts as declared only as an own key of `columns`, never one it
 * inherits from `Object.prototype` (`toString`, `constructor`, `__proto__`).
 */
export function validateSchemaSpec(spec: SchemaSpec): { ftsColumns: string[]; tokenizer: string } {
  assertIdentifier(spec.table, 'table');
  const columnNames = Object.keys(spec.columns);
  if (columnNames.length === 0) {
    throw configurationError('Mirror schema must declare at least one column.', {
      table: spec.table,
    });
  }
  for (const col of columnNames) assertIdentifier(col, 'column');
  if (!Object.hasOwn(spec.columns, spec.primaryKey)) {
    throw configurationError(
      `Mirror primaryKey "${spec.primaryKey}" is not among the declared columns.`,
      { primaryKey: spec.primaryKey, columns: columnNames },
    );
  }

  const ftsColumns = spec.fts ?? [];
  for (const col of ftsColumns) {
    if (!Object.hasOwn(spec.columns, col)) {
      throw configurationError(`Mirror FTS column "${col}" is not a declared column.`, {
        column: col,
        columns: columnNames,
      });
    }
  }

  const tokenizer = spec.ftsTokenizer ?? DEFAULT_FTS_TOKENIZER;
  if (tokenizer.includes('"')) {
    throw configurationError('Mirror ftsTokenizer must not contain a double-quote character.', {
      tokenizer,
    });
  }

  for (const idx of spec.indexes ?? []) {
    for (const col of idx.columns) {
      if (!Object.hasOwn(spec.columns, col)) {
        throw configurationError(`Mirror index column "${col}" is not a declared column.`, {
          column: col,
        });
      }
    }
  }

  return { ftsColumns, tokenizer };
}

/**
 * `mode` is last: a store created before it existed gains it on open by
 * `ALTER TABLE … ADD COLUMN`, which appends, so both layouts match.
 */
const SYNC_STATE_TABLE = `CREATE TABLE IF NOT EXISTS mirror_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL,
  cursor TEXT,
  checkpoint TEXT,
  started_at TEXT,
  completed_at TEXT,
  total INTEGER,
  error TEXT,
  mode TEXT
);`;

/**
 * The cross-process sync lease: unheld while `owner` is NULL; `expires_at` is
 * epoch ms. A framework table, so an existing store gains it on its next open
 * without a migration of the server's own.
 */
const SYNC_LEASE_TABLE = `CREATE TABLE IF NOT EXISTS mirror_sync_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER
);`;

/** The `mirror_sync_state` singleton row in its initial state; changes nothing once the row exists. */
export const SYNC_STATE_SEED = `INSERT OR IGNORE INTO mirror_sync_state(id, status) VALUES (1, 'pending');`;

/** The `mirror_sync_lease` singleton row, unheld; changes nothing once the row exists. */
export const SYNC_LEASE_SEED = `INSERT OR IGNORE INTO mirror_sync_lease(id, generation) VALUES (1, 0);`;

/**
 * Build the full idempotent DDL for a mirror store, the FTS sync triggers
 * included, followed by the seed of each singleton row. Safe to run on every
 * open (`CREATE … IF NOT EXISTS` and `INSERT OR IGNORE` throughout), though
 * each seed takes the write lock even when its row exists. The store's own open
 * runs {@link buildSchemaDdl}, seeds only a missing row, and creates the
 * triggers once the index holds every row. Returns one SQL string.
 */
export function buildSchemaSql(spec: SchemaSpec): string {
  return [
    ...specDdl(spec, true),
    SYNC_STATE_TABLE,
    SYNC_STATE_SEED,
    SYNC_LEASE_TABLE,
    SYNC_LEASE_SEED,
  ].join('\n\n');
}

/**
 * {@link buildSchemaSql} without the seed rows and the FTS sync triggers.
 * Every statement is `CREATE … IF NOT EXISTS`, which takes the write lock only
 * to create an object that does not exist yet, so on a store that has them all
 * it runs while another connection holds the lock.
 */
export function buildSchemaDdl(spec: SchemaSpec): string {
  return [...specDdl(spec, false), SYNC_STATE_TABLE, SYNC_LEASE_TABLE].join('\n\n');
}

/** The `schema_version` table and the DDL `spec` declares: primary table, indexes, FTS. */
function specDdl(spec: SchemaSpec, ftsTriggers: boolean): string[] {
  const { ftsColumns, tokenizer } = validateSchemaSpec(spec);
  const t = spec.table;

  const columnDefs = Object.entries(spec.columns).map(([name, decl]) => {
    const base = `${name} ${decl}`.trim();
    return name === spec.primaryKey ? `${name} ${decl} PRIMARY KEY NOT NULL`.trim() : base;
  });

  const parts: string[] = [
    `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS ${t} (\n  ${columnDefs.join(',\n  ')}\n);`,
  ];

  for (const idx of spec.indexes ?? []) {
    const name = idx.name ?? `${t}_${idx.columns.join('_')}_idx`;
    assertIdentifier(name, 'index');
    parts.push(`CREATE INDEX IF NOT EXISTS ${name} ON ${t}(${idx.columns.join(', ')});`);
  }

  if (ftsColumns.length > 0) {
    parts.push(ftsTableSql(t, ftsColumns, tokenizer));
    if (ftsTriggers) parts.push(buildFtsTriggerSql(t, ftsColumns));
  }

  return parts;
}

/**
 * The FTS5 external-content virtual table. External content (`content=<table>`)
 * stores only the index, not a copy of the text, so creating it on a table that
 * already holds rows indexes none of them: FTS5's `'rebuild'` does.
 */
function ftsTableSql(table: string, ftsColumns: string[], tokenizer: string): string {
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${table}_fts USING fts5(
  ${ftsColumns.join(',\n  ')},
  content='${table}',
  content_rowid='rowid',
  tokenize="${tokenizer}"
);`;
}

/** The names of `table`'s FTS sync triggers: insert, delete, update. */
export function ftsTriggerNames(table: string): [insert: string, remove: string, update: string] {
  return [`${table}_ai`, `${table}_ad`, `${table}_au`];
}

/**
 * The statements of the FTS sync triggers' bodies: index a row's new values,
 * and remove its old ones with the `('delete', …)` command row an
 * external-content table requires, which must carry every old value.
 */
function ftsTriggerStatements(table: string, ftsColumns: string[]) {
  const fts = `${table}_fts`;
  const cols = ftsColumns.join(', ');
  const of = (row: 'new' | 'old') => ftsColumns.map((c) => `${row}.${c}`).join(', ');
  return {
    insertNew: `INSERT INTO ${fts}(rowid, ${cols}) VALUES (new.rowid, ${of('new')});`,
    deleteOld: `INSERT INTO ${fts}(${fts}, rowid, ${cols}) VALUES ('delete', old.rowid, ${of('old')});`,
  };
}

/**
 * The insert, delete, and update triggers that keep `table`'s FTS index in
 * lock-step with its rows, each `CREATE TRIGGER IF NOT EXISTS`. The update
 * trigger re-indexes a row only when its rowid or the text of an FTS column
 * changes: `IS NOT` so a change to or from NULL counts, the text of each value
 * because that is what FTS5 tokenizes (`1` and `1.0` compare equal as numbers),
 * and `COLLATE BINARY` so a column's own collation never hides a change of
 * case. No `OF` column list: the store's upsert sets every column, so one would
 * skip nothing. The body still deletes with every old value and inserts every
 * new one, which an external-content index needs to stay consistent.
 */
export function buildFtsTriggerSql(table: string, ftsColumns: string[]): string {
  const [insert, remove, update] = ftsTriggerNames(table);
  const { insertNew, deleteOld } = ftsTriggerStatements(table, ftsColumns);
  const changed = [
    'old.rowid IS NOT new.rowid',
    ...ftsColumns.map((c) => `CAST(old.${c} AS TEXT) IS NOT CAST(new.${c} AS TEXT) COLLATE BINARY`),
  ].join('\n  OR ');

  return `CREATE TRIGGER IF NOT EXISTS ${insert} AFTER INSERT ON ${table} BEGIN
  ${insertNew}
END;

CREATE TRIGGER IF NOT EXISTS ${remove} AFTER DELETE ON ${table} BEGIN
  ${deleteOld}
END;

CREATE TRIGGER IF NOT EXISTS ${update} AFTER UPDATE ON ${table}
WHEN ${changed}
BEGIN
  ${deleteOld}
  ${insertNew}
END;`;
}

/**
 * The update trigger framework versions before its guard created for
 * `ftsColumns`, in the form `sqlite_schema` stores it: `CREATE TRIGGER`, then
 * the statement's text from the trigger's name on, without its closing
 * semicolon. It re-indexed a row on every update, unchanged text included.
 */
export function unguardedFtsUpdateTriggerSql(table: string, ftsColumns: string[]): string {
  const { insertNew, deleteOld } = ftsTriggerStatements(table, ftsColumns);
  return `CREATE TRIGGER ${ftsTriggerNames(table)[2]} AFTER UPDATE ON ${table} BEGIN
  ${deleteOld}
  ${insertNew}
END`;
}
