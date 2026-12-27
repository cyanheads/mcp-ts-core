/**
 * @fileoverview `spillover()` against a real DuckDB canvas. The helper always
 * hands the provider an async row stream, with a schema only when its caller
 * passed one, so this is the provider's async-iterable registration path end to
 * end: every source row reaches the table in order, `caps.maxRows` bounds the
 * table exactly, and the columns hold what the whole source brings, not only
 * what its preview showed.
 * @module tests/smoke/services/canvas-spillover.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CanvasInstance } from '@/services/canvas/core/CanvasInstance.js';
import { CanvasRegistry } from '@/services/canvas/core/CanvasRegistry.js';
import { DataCanvas } from '@/services/canvas/core/DataCanvas.js';
import { DuckdbProvider } from '@/services/canvas/providers/duckdb/DuckdbProvider.js';
import { spillover } from '@/services/canvas/spillover.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';

const ctx: RequestContext = {
  requestId: 'smoke-canvas-spillover',
  timestamp: '2026-01-01T00:00:00.000Z',
  tenantId: 'smoke-tenant',
};

interface Item extends Record<string, unknown> {
  id: number;
  label: string;
}

/** A paginated upstream: `total` rows in pages of 25, each page behind an await. */
async function* pagedSource(total: number): AsyncGenerator<Item> {
  for (let start = 0; start < total; start += 25) {
    await Promise.resolve();
    for (let id = start; id < Math.min(start + 25, total); id += 1) {
      yield { id, label: `item-${id}` };
    }
  }
}

let canvas: DataCanvas;
let instance: CanvasInstance;
let exportRoot: string;

beforeAll(async () => {
  exportRoot = await mkdtemp(join(tmpdir(), 'canvas-spillover-'));
  const provider = new DuckdbProvider({
    memoryLimitMb: 128,
    exportRootPath: exportRoot,
    defaultRowLimit: 1_000,
    schemaSniffRows: 10,
  });
  const registry = new CanvasRegistry(provider, {
    ttlMs: 60_000,
    absoluteCapMs: 600_000,
    maxCanvasesPerTenant: 10,
    sweeperIntervalMs: 0,
  });
  canvas = new DataCanvas(provider, registry);
  instance = await canvas.acquire(undefined, ctx);
});

afterAll(async () => {
  if (canvas) await canvas.shutdown(ctx);
  await rm(exportRoot, { recursive: true, force: true });
});

/** Every staged id, in id order, as plain numbers. */
async function stagedIds(tableName: string): Promise<number[]> {
  const result = await instance.query(`SELECT id FROM ${tableName} ORDER BY id`);
  return result.rows.map((row) => Number(row.id));
}

describe('canvas · spillover into DuckDB', () => {
  it('stages every row of an async source, the preview included, in source order', async () => {
    const result = await spillover({
      canvas: instance,
      source: pagedSource(240),
      previewChars: 200,
      tableName: 'spill_all',
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) return;
    expect(result.truncated).toBe(false);
    expect(result.handle).toEqual({
      tableName: 'spill_all',
      rowCount: 240,
      columns: ['id', 'label'],
    });
    expect(result.previewRows.length).toBeGreaterThan(0);
    expect(result.previewRows).toEqual(
      Array.from({ length: result.previewRows.length }, (_, id) => ({ id, label: `item-${id}` })),
    );
    expect(await stagedIds('spill_all')).toEqual(Array.from({ length: 240 }, (_, id) => id));
    const labels = await instance.query(
      "SELECT count(*) AS n FROM spill_all WHERE label = 'item-' || CAST(id AS VARCHAR)",
    );
    expect(labels.rows).toEqual([{ n: '240' }]);
  });

  it('stops the staged table at exactly caps.maxRows and reports the truncation', async () => {
    const result = await spillover({
      canvas: instance,
      source: pagedSource(240),
      previewChars: 200,
      caps: { maxRows: 60 },
      tableName: 'spill_capped',
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) return;
    expect(result.truncated).toBe(true);
    expect(result.handle.rowCount).toBe(60);
    expect(await stagedIds('spill_capped')).toEqual(Array.from({ length: 60 }, (_, id) => id));
  });

  it('stages a source whose tail does not fit the types of its preview', async () => {
    async function* source() {
      for (let i = 0; i < 40; i += 1) yield { id: i, amount: i };
      yield { id: 40, amount: 2.5 };
      yield { id: 41, amount: 'n/a' };
    }
    const result = await spillover({
      canvas: instance,
      source: source(),
      previewChars: 200,
      tableName: 'spill_tail',
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) return;
    expect(result.previewRows.length).toBeLessThan(40);
    expect(result.handle).toEqual({
      tableName: 'spill_tail',
      rowCount: 42,
      columns: ['id', 'amount'],
    });
    const [info] = await instance.describe({ tableName: 'spill_tail' });
    expect(info?.columns.map((column) => [column.name, column.type])).toEqual([
      ['id', 'BIGINT'],
      ['amount', 'VARCHAR'],
    ]);
    const { rows } = await instance.query(
      'SELECT amount FROM spill_tail WHERE id IN (0, 39, 40, 41) ORDER BY id',
    );
    expect(rows.map((row) => row.amount)).toEqual(['0', '39', '2.5', 'n/a']);
  });

  /**
   * The rows a column is first typed from are the preview and the overflow row,
   * not the 10 the provider samples here: a number sent as text among them makes
   * the column text, and one after them counts as that number. A `{"v":N}` row
   * of one digit is 7 characters.
   */
  it.each<{
    label: string;
    maxRows?: number;
    previewChars: number;
    staged: { top: unknown; type: string; values: unknown[] };
    values: unknown[];
  }>([
    {
      label: 'a number sent as text right after a preview shorter than the sample',
      values: [2, 9, '10'],
      previewChars: 7,
      staged: { type: 'BIGINT', top: '10', values: ['2', '9', '10'] },
    },
    {
      label: 'a decimal right after a preview shorter than the sample',
      values: [2, 9, 2.5],
      previewChars: 7,
      staged: { type: 'DOUBLE', top: 9, values: [2, 9, 2.5] },
    },
    {
      label: 'a marker right after a preview shorter than the sample',
      values: [2, 9, 'n/a'],
      previewChars: 7,
      staged: { type: 'VARCHAR', top: 'n/a', values: ['2', '9', 'n/a'] },
    },
    {
      label: 'a number sent as text late in a preview longer than the sample',
      values: [...Array<number>(12).fill(1), '9', 2, 3, 10],
      previewChars: 12 * 7 + 9 + 7,
      staged: {
        type: 'VARCHAR',
        top: '9',
        values: [...Array<string>(12).fill('1'), '9', '2', '3', '10'],
      },
    },
    {
      label: 'a decimal the preview holds past the row cap',
      values: [1, 2, 2.5, 3],
      previewChars: 7 + 7 + 9,
      maxRows: 2,
      staged: { type: 'DOUBLE', top: 2, values: [1, 2] },
    },
    {
      label: 'a number sent as text after a first row that is over the budget alone',
      values: [1, '10', 9],
      previewChars: 1,
      staged: { type: 'BIGINT', top: '10', values: ['1', '10', '9'] },
    },
  ])('types a column that brings $label', async ({ maxRows, previewChars, staged, values }) => {
    const result = await spillover({
      canvas: instance,
      source: values.map((v) => ({ v })),
      previewChars,
      ...(maxRows !== undefined && { caps: { maxRows } }),
      tableName: 'spill_typed',
    });

    expect(result.spilled).toBe(true);
    const top = await instance.query(
      'SELECT typeof(max(v)) AS type, max(v) AS top FROM spill_typed',
    );
    const { rows } = await instance.query('SELECT v FROM spill_typed');
    expect({ ...top.rows[0], values: rows.map((row) => row.v) }).toEqual(staged);
  });

  it('stages each state of one object the source hands over again after the preview', async () => {
    async function* source() {
      yield { v: 1 };
      yield { v: 2 };
      const reused = { v: 3 };
      yield reused;
      reused.v = 4;
      yield reused;
    }
    await spillover({ canvas: instance, source: source(), previewChars: 7, tableName: 'reused' });
    const { rows } = await instance.query('SELECT v FROM reused');
    expect(rows.map((row) => row.v)).toEqual(['1', '2', '3', '4']);
  });

  it('stages a `__proto__` column a row past the sample brings', async () => {
    const source: Record<string, unknown>[] = Array.from({ length: 12 }, () => ({ a: 1 }));
    source.push(JSON.parse('{"a":3,"__proto__":"hello","z":99}'), { a: 4 });
    const result = await spillover({
      canvas: instance,
      source,
      previewChars: 12 * 7 + 34,
      tableName: 'spill_proto',
    });

    if (!result.spilled) throw new Error('expected a spill');
    expect(result.previewRows).toHaveLength(13);
    expect(result.handle.columns).toEqual(['a', '__proto__', 'z']);
    const { rows } = await instance.query(
      'SELECT "__proto__" AS own FROM spill_proto WHERE a IN (3, 4) ORDER BY a',
    );
    expect(rows).toEqual([{ own: 'hello' }, { own: null }]);
  });

  // The provider samples 10 rows here, fewer than the preview holds.
  it('stages every column the preview shows, one that first appears late in it included', async () => {
    const source = Array.from({ length: 40 }, (_, id) => ({
      id,
      ...(id >= 20 && { note: `note ${id}` }),
    }));
    const result = await spillover({
      canvas: instance,
      source,
      previewChars: 500,
      tableName: 'spill_sparse',
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) return;
    expect(result.previewRows.length).toBeGreaterThan(20);
    expect(result.previewRows).toStrictEqual(source.slice(0, result.previewRows.length));
    expect(result.handle.columns).toEqual(['id', 'note']);
    const { rows } = await instance.query(
      'SELECT note FROM spill_sparse WHERE id IN (0, 19, 20, 39) ORDER BY id',
    );
    expect(rows.map((row) => row.note)).toEqual([null, null, 'note 20', 'note 39']);
  });

  it('enforces a schema the caller passes, leaving no table when a row does not fit it', async () => {
    const failure = await spillover({
      canvas: instance,
      source: Array.from({ length: 40 }, (_, id) => ({ id: id < 39 ? id : 'n/a' })),
      previewChars: 50,
      schema: [{ name: 'id', type: 'INTEGER' }],
      tableName: 'spill_declared',
    }).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(McpError);
    expect((failure as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((failure as McpError).data).toEqual({
      reason: 'invalid_value_for_type',
      column: 'id',
      type: 'INTEGER',
    });
    expect(await instance.describe({ tableName: 'spill_declared' })).toEqual([]);
  });

  it('mints a canvas from a factory only when the source overflows, and stages on it (#501)', async () => {
    const open = canvas.countForTenant(ctx);
    const factory = () => canvas.acquire(undefined, ctx);

    const fit = await spillover({
      canvas: factory,
      source: pagedSource(5),
      previewChars: 10_000,
    });
    expect(fit).toEqual({
      spilled: false,
      previewRows: Array.from({ length: 5 }, (_, id) => ({ id, label: `item-${id}` })),
    });
    expect(canvas.countForTenant(ctx)).toBe(open);

    const spill = await spillover({
      canvas: factory,
      source: pagedSource(240),
      previewChars: 200,
      tableName: 'spill_lazy',
    });
    if (!spill.spilled) throw new Error('expected a spill');
    expect(canvas.countForTenant(ctx)).toBe(open + 1);
    expect(spill.canvas.canvasId).not.toBe(instance.canvasId);
    const { rows } = await spill.canvas.query(
      'SELECT count(*) AS n, max(id) AS last FROM spill_lazy',
    );
    expect(rows).toEqual([{ n: '240', last: '239' }]);
    expect(await canvas.drop(spill.canvas.canvasId, ctx)).toBe(true);
  });
});
