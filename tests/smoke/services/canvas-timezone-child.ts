/**
 * @fileoverview Child-process entry for the canvas time zone tests. DuckDB and `@duckdb/node-api` each
 * read the host's zone once per process, so a zone other than the test runner's own needs a process
 * started with `TZ` set. Stages and reads a canvas from the framework's `src/`, then prints one JSON
 * {@link ZoneReport} line. argv[2] is a directory the parent owns, for exports.
 * @module tests/smoke/services/canvas-timezone-child
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DuckdbProvider } from '@/services/canvas/providers/duckdb/DuckdbProvider.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';

/** What one child process read on its canvas. */
export interface ZoneReport {
  /** `CAST(TIMESTAMPTZ … AS VARCHAR)`, which the engine writes. */
  castText: unknown;
  /** The exported `TIMESTAMP` column: the CSV and JSON files whole, the Parquet file's digest. */
  exports: { csv: string; json: string; parquet: string };
  /** Minutes this process's own zone is behind UTC on 2026-01-01, to prove `TZ` took effect. */
  offsetMinutes: number;
  /** Which of a row an hour old and a row ten hours old `now() - INTERVAL 8 HOUR` admits. */
  recent: unknown[];
  /** Each of {@link STRINGS} as a `TIMESTAMP` and a `DATE` column stored it. */
  stored: { date: unknown; text: string; timestamp: unknown }[];
  /** `TIMESTAMPTZ` values in `query()` rows, which `@duckdb/node-api` writes. */
  values: unknown;
}

/** Strings whose reading must not depend on the host's zone. */
const STRINGS = [
  '2026-01-02T03:04:05',
  '2026-01-02 03:04:05',
  '2026-01-02T23:30',
  '2026-07-02T23:30:00.250',
  '2026-01-02T03:04:05Z',
  '2026-01-02T23:30:00-08:00',
  '2026-01-02',
];

const exportRoot = process.argv[2] as string;
const ctx: RequestContext = {
  requestId: 'canvas-timezone-child',
  timestamp: '2026-01-01T00:00:00.000Z',
  tenantId: 'smoke-tenant',
};
const provider = new DuckdbProvider({
  memoryLimitMb: 128,
  exportRootPath: exportRoot,
  defaultRowLimit: 100,
  schemaSniffRows: 100,
});
await provider.initCanvas('c', ctx);
const rowsOf = async (sql: string) => (await provider.query('c', sql, ctx)).rows;

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
await provider.registerTable(
  'c',
  'readings',
  [
    { ts: hoursAgo(1), age: 1 },
    { ts: hoursAgo(10), age: 10 },
  ],
  ctx,
  {
    schema: [
      { name: 'ts', type: 'TIMESTAMP' },
      { name: 'age', type: 'INTEGER' },
    ],
  },
);
await provider.registerTable(
  'c',
  'strings',
  STRINGS.map((text, i) => ({ i, text, timestamp: text, date: text })),
  ctx,
  {
    schema: [
      { name: 'i', type: 'INTEGER' },
      { name: 'text', type: 'VARCHAR' },
      { name: 'timestamp', type: 'TIMESTAMP' },
      { name: 'date', type: 'DATE' },
    ],
  },
);
await provider.registerTable(
  'c',
  'exported',
  [{ ts: new Date('2026-01-02T03:04:05.678Z') }, { ts: 0 }, { ts: 1n }, { ts: null }],
  ctx,
  { schema: [{ name: 'ts', type: 'TIMESTAMP' }] },
);
const files = { csv: '', json: '', parquet: '' };
for (const format of ['csv', 'json', 'parquet'] as const) {
  await provider.export('c', 'exported', { format, path: `ts.${format}` }, ctx);
  const bytes = await readFile(join(exportRoot, `ts.${format}`));
  files[format] =
    format === 'parquet'
      ? createHash('sha256').update(bytes).digest('hex')
      : bytes.toString('utf8');
}

const report: ZoneReport = {
  castText: (await rowsOf("SELECT CAST(TIMESTAMPTZ '2026-01-01 00:00:00+00' AS VARCHAR) AS t"))[0]
    ?.t,
  exports: files,
  offsetMinutes: new Date('2026-01-01T00:00:00Z').getTimezoneOffset(),
  recent: (await rowsOf('SELECT age FROM readings WHERE ts >= now() - INTERVAL 8 HOUR')).map(
    (row) => row.age,
  ),
  stored: (await rowsOf('SELECT text, "timestamp", "date" FROM strings ORDER BY i')) as {
    date: unknown;
    text: string;
    timestamp: unknown;
  }[],
  values: (
    await rowsOf(
      "SELECT TIMESTAMPTZ '2026-01-01 00:00:00+00' AS january, TIMESTAMPTZ '2026-07-01 00:00:00+00' AS july",
    )
  )[0],
};
await provider.shutdown();
process.stdout.write(`${JSON.stringify(report)}\n`);
