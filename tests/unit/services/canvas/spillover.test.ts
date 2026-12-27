/**
 * @fileoverview Tests for the source-agnostic `spillover()` helper. Exercises
 * fit/spill/cap/abort/schema-sniff/auto-name paths against a stub canvas
 * provider so the suite runs without `@duckdb/node-api`.
 * @module tests/unit/canvas/spillover.test
 */

import { describe, expect, it, vi } from 'vitest';

import type { CanvasInstance } from '@/services/canvas/core/CanvasInstance.js';
import {
  CanvasRegistry,
  type CanvasRegistryOptions,
} from '@/services/canvas/core/CanvasRegistry.js';
import { DataCanvas } from '@/services/canvas/core/DataCanvas.js';
import type { IDataCanvasProvider } from '@/services/canvas/core/IDataCanvasProvider.js';
import { spillover } from '@/services/canvas/spillover.js';
import type {
  ColumnSchema,
  RegisterRows,
  RegisterTableOptions,
  RegisterTableResult,
} from '@/services/canvas/types.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';

type Row = Record<string, unknown>;

type CapturedRegistration = {
  rows: Row[];
  schema?: ColumnSchema[];
  tableName: string;
};

interface ProviderHarness {
  capture: { last?: CapturedRegistration };
  drops: string[];
  provider: IDataCanvasProvider;
}

/**
 * Build a stub provider whose registerTable drains the iterable so tests can
 * assert on the rows that flowed through.
 */
function makeProviderHarness(
  overrides: Partial<{
    registerTable: (rows: Row[], options?: RegisterTableOptions) => Promise<RegisterTableResult>;
  }> = {},
): ProviderHarness {
  const capture: { last?: CapturedRegistration } = {};
  const drops: string[] = [];

  const drainRows = async (rows: RegisterRows): Promise<Row[]> => {
    const drained: Row[] = [];
    if (typeof (rows as AsyncIterable<Row>)[Symbol.asyncIterator] === 'function') {
      for await (const row of rows as AsyncIterable<Row>) drained.push(row);
    } else {
      for (const row of rows as Iterable<Row>) drained.push(row);
    }
    return drained;
  };

  const provider = {
    name: 'stub',
    initCanvas: vi.fn(async () => undefined),
    destroyCanvas: vi.fn(async () => undefined),
    registerTable: vi.fn(
      async (
        _canvasId: string,
        name: string,
        rows: RegisterRows,
        _ctx: RequestContext,
        options?: RegisterTableOptions,
      ): Promise<RegisterTableResult> => {
        const drained = await drainRows(rows);
        capture.last = {
          tableName: name,
          rows: drained,
          ...(options?.schema !== undefined && { schema: options.schema }),
        };
        if (overrides.registerTable) return overrides.registerTable(drained, options);
        return {
          tableName: name,
          rowCount: drained.length,
          columns: drained[0] ? Object.keys(drained[0]) : [],
        };
      },
    ),
    registerView: vi.fn(async () => ({ viewName: 'v', columns: [] })),
    importFrom: vi.fn(async () => ({ tableName: 'imported', rowCount: 0, columns: [] })),
    query: vi.fn(async () => ({ columns: [], rows: [], rowCount: 0 })),
    export: vi.fn(async () => ({ format: 'csv' as const, rowCount: 0, sizeBytes: 0 })),
    describe: vi.fn(async () => []),
    drop: vi.fn(async (_canvasId: string, name: string) => {
      drops.push(name);
      return true;
    }),
    clear: vi.fn(async () => 0),
    healthCheck: vi.fn(async () => true),
    shutdown: vi.fn(async () => undefined),
  } as unknown as IDataCanvasProvider;

  return { provider, capture, drops };
}

const TTL = 24 * 60 * 60 * 1000;

function makeOptions(): CanvasRegistryOptions {
  return {
    ttlMs: TTL,
    absoluteCapMs: 7 * 24 * 60 * 60 * 1000,
    maxCanvasesPerTenant: 100,
    sweeperIntervalMs: 0,
  };
}

const ctxWithTenant: RequestContext = {
  requestId: 'test-req',
  timestamp: '2026-01-01T00:00:00.000Z',
  tenantId: 'tenant-a',
};

async function freshCanvas(harness?: ProviderHarness): Promise<{
  canvas: CanvasInstance;
  harness: ProviderHarness;
  shutdown: () => Promise<void>;
}> {
  const h = harness ?? makeProviderHarness();
  const registry = new CanvasRegistry(h.provider, makeOptions());
  const data = new DataCanvas(h.provider, registry);
  const canvas = await data.acquire(undefined, ctxWithTenant);
  return {
    canvas,
    harness: h,
    shutdown: async () => {
      await registry.shutdown(ctxWithTenant);
    },
  };
}

// ---------------------------------------------------------------------
// Fit path — source under budget, no canvas call
// ---------------------------------------------------------------------

describe('spillover · fit path', () => {
  it('returns spilled:false when sync source fits in budget', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const result = await spillover({
      canvas,
      source: [{ a: 1 }, { a: 2 }, { a: 3 }],
      previewChars: 1_000,
      ttlMs: 30_000, // no effect on the fit path — nothing is registered
    });
    expect(result.spilled).toBe(false);
    expect(result.previewRows).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });

  it('returns spilled:false when async source fits in budget', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    async function* gen(): AsyncIterable<Row> {
      yield { a: 1 };
      yield { a: 2 };
    }
    const result = await spillover({
      canvas,
      source: gen(),
      previewChars: 1_000,
    });
    expect(result.spilled).toBe(false);
    expect(result.previewRows).toEqual([{ a: 1 }, { a: 2 }]);
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });

  it('returns spilled:false with empty previewRows for an empty source', async () => {
    const { canvas, shutdown } = await freshCanvas();
    const result = await spillover({ canvas, source: [], previewChars: 100 });
    expect(result).toEqual({ spilled: false, previewRows: [] });
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Spill path — source exceeds budget, canvas registers full set
// ---------------------------------------------------------------------

describe('spillover · spill path', () => {
  it('spills sync source that exceeds budget; preview = rows that fit, register = all rows', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    // Each row JSON ≈ 9 chars (`{"a":N}` for small N). Budget=20 → 2 rows fit, 3rd overflows.
    const source = [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }];
    const result = await spillover({ canvas, source, previewChars: 20 });

    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.previewRows.length).toBeLessThan(source.length);
    expect(result.previewRows.every((r, i) => r.a === source[i]?.a)).toBe(true);
    expect(result.truncated).toBe(false);
    expect(harness.capture.last?.rows).toEqual(source);
    expect(result.handle.tableName).toBe(harness.capture.last?.tableName);
    expect(result.handle.rowCount).toBe(source.length);
    await shutdown();
  });

  it('spills async source that exceeds budget; rows flow in original order', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    async function* gen(): AsyncIterable<Row> {
      for (let i = 0; i < 20; i++) yield { i };
    }
    const result = await spillover({ canvas, source: gen(), previewChars: 30 });

    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(harness.capture.last?.rows.map((r) => r.i)).toEqual(
      Array.from({ length: 20 }, (_v, i) => i),
    );
    await shutdown();
  });

  it('spills a single oversized row when first row exceeds budget', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const big = { payload: 'x'.repeat(500) };
    const result = await spillover({ canvas, source: [big], previewChars: 50 });

    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.previewRows).toEqual([]);
    expect(harness.capture.last?.rows).toEqual([big]);
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Cap truncation
// ---------------------------------------------------------------------

describe('spillover · caps.maxRows', () => {
  it('reports truncated:true when cap is hit before source exhausts', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 100 }, (_, i) => ({ i }));
    const result = await spillover({
      canvas,
      source,
      previewChars: 10,
      caps: { maxRows: 5 },
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.truncated).toBe(true);
    expect(harness.capture.last?.rows).toHaveLength(5);
    expect(result.handle.rowCount).toBe(5);
    await shutdown();
  });

  it('reports truncated:false when cap is high enough to absorb the full source', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 10 }, (_, i) => ({ i }));
    const result = await spillover({
      canvas,
      source,
      previewChars: 10,
      caps: { maxRows: 1_000 },
    });

    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.truncated).toBe(false);
    expect(harness.capture.last?.rows).toHaveLength(10);
    await shutdown();
  });

  it('rejects caps.maxRows=0', async () => {
    const { canvas, shutdown } = await freshCanvas();
    await expect(
      spillover({ canvas, source: [{ a: 1 }], previewChars: 10, caps: { maxRows: 0 } }),
    ).rejects.toThrow(/maxRows must be an integer/);
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------

describe('spillover · signal.abort()', () => {
  it('throws on abort during preview drain and never registers', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const ctrl = new AbortController();
    async function* gen(): AsyncIterable<Row> {
      yield { i: 0 };
      ctrl.abort();
      yield { i: 1 };
    }
    await expect(
      spillover({ canvas, source: gen(), previewChars: 1_000_000, signal: ctrl.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });

  // A source that stops because the same signal aborted holds fewer rows than it had.
  it.each([
    ['fits the preview', 1_000, false],
    ['is being spilled', 1, true],
  ])(
    'throws when the signal aborts as a source that %s ends',
    async (_label, previewChars, registers) => {
      const { canvas, harness, shutdown } = await freshCanvas();
      const ctrl = new AbortController();
      async function* gen(): AsyncIterable<Row> {
        yield { i: 0 };
        yield { i: 1 };
        ctrl.abort();
      }
      await expect(
        spillover({ canvas, source: gen(), previewChars, signal: ctrl.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(vi.mocked(harness.provider.registerTable).mock.calls).toHaveLength(registers ? 1 : 0);
      expect(harness.capture.last).toBeUndefined();
      await shutdown();
    },
  );

  // The provider rolls a failed registration back to the canvas as it was, so
  // a drop here would delete the table a failed replacement kept (#659).
  it('drops nothing and closes the source when registration throws (#659, #661)', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    // Fails two rows in, with the rest of the source unread.
    vi.mocked(harness.provider.registerTable).mockImplementationOnce(async (_id, _name, rows) => {
      const iter = (rows as AsyncIterable<Row>)[Symbol.asyncIterator]();
      await iter.next();
      await iter.next();
      throw new Error('register-failed');
    });
    let closed = 0;
    function* gen(): Iterable<Row> {
      try {
        for (let i = 0; i < 10; i++) yield { i };
      } finally {
        closed++;
      }
    }

    await expect(
      spillover({ canvas, source: gen(), previewChars: 5, tableName: 'kept' }),
    ).rejects.toThrow(/register-failed/);
    expect(harness.drops).toEqual([]);
    expect(closed).toBe(1);
    await shutdown();
  });

  it('rejects an already-aborted signal up-front', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      spillover({ canvas, source: [{ a: 1 }], previewChars: 100, signal: ctrl.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Schema handling
// ---------------------------------------------------------------------

describe('spillover · schema', () => {
  it('leaves the schema to registerTable when the caller passes none, async source or sync', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    async function* gen(): AsyncIterable<Row> {
      for (let i = 0; i < 50; i++) yield { id: i, name: `row-${i}` };
    }
    for (const source of [gen(), Array.from({ length: 20 }, (_, i) => ({ k: i }))]) {
      const result = await spillover({ canvas, source, previewChars: 30 });
      expect(result.spilled).toBe(true);
      expect(harness.capture.last?.rows.length).toBeGreaterThanOrEqual(20);
      expect(harness.capture.last).not.toHaveProperty('schema');
    }
    await shutdown();
  });

  // The canvas takes its columns from the first rows it is handed, which can be
  // fewer than the preview holds.
  it('names every key of the preview and the sentinel in the first row, changing neither the preview nor the source', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source: Row[] = [{ a: 1 }, { a: 2, b: 'x' }, { a: 3, c: null, big: 'y'.repeat(50) }];
    const result = await spillover({ canvas, source, previewChars: 30 });

    expect(harness.capture.last?.rows).toStrictEqual([
      { a: 1, b: undefined, c: undefined, big: undefined },
      source[1],
      source[2],
    ]);
    expect(result.previewRows).toStrictEqual([{ a: 1 }, { a: 2, b: 'x' }]);
    expect(source[0]).toStrictEqual({ a: 1 });
    await shutdown();
  });

  it.each<{ label: string; first: Row }>([
    {
      label: 'a getter of its class',
      first: new (class {
        [column: string]: unknown;
        readonly id = 1;
        get name() {
          return `row-${this.id}`;
        }
      })(),
    },
    {
      label: 'a key it does not enumerate',
      first: Object.defineProperty({ id: 1 }, 'name', { value: 'row-1' }),
    },
  ])(
    "keeps the first row's value for a later row's key it answers through $label",
    async ({ first }) => {
      const { canvas, harness, shutdown } = await freshCanvas();
      const source = [first, { id: 2, name: 'row-2' }, { id: 3, name: 'y'.repeat(50) }];
      await spillover({ canvas, source, previewChars: 40 });

      expect(harness.capture.last?.rows[0]).toEqual({ id: 1, name: 'row-1' });
      await shutdown();
    },
  );

  it('names a `__proto__` key a later row holds as its own in the first row too', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const later = JSON.parse('{"a":2,"__proto__":"hello"}') as Row;
    await spillover({ canvas, source: [{ a: 1 }, later, { a: 3 }], previewChars: 40 });

    const [first] = harness.capture.last?.rows ?? [];
    expect(Object.entries(first ?? {})).toEqual([
      ['a', 1],
      ['__proto__', undefined],
    ]);
    await shutdown();
  });

  it('passes through caller-supplied schema unchanged', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const explicit: ColumnSchema[] = [
      { name: 'id', type: 'BIGINT', nullable: false },
      { name: 'note', type: 'VARCHAR', nullable: true },
    ];
    async function* gen(): AsyncIterable<Row> {
      for (let i = 0; i < 10; i++) yield { id: i, note: 'x' };
    }
    await spillover({ canvas, source: gen(), previewChars: 5, schema: explicit });
    expect(harness.capture.last?.schema).toBe(explicit);
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Table name
// ---------------------------------------------------------------------

describe('spillover · tableName', () => {
  it('auto-generates a canvas-valid name when omitted', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 10 }, () => ({ a: 1 }));
    const result = await spillover({ canvas, source, previewChars: 5 });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.handle.tableName).toMatch(/^spilled_[0-9a-f]{8}$/);
    expect(harness.capture.last?.tableName).toBe(result.handle.tableName);
    await shutdown();
  });

  it('uses caller-supplied name verbatim', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 10 }, () => ({ a: 1 }));
    const result = await spillover({
      canvas,
      source,
      previewChars: 5,
      tableName: 'my_results',
    });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.handle.tableName).toBe('my_results');
    expect(harness.capture.last?.tableName).toBe('my_results');
    await shutdown();
  });

  it('rejects an invalid caller-supplied name before draining', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    let pulled = 0;
    function* gen(): Iterable<Row> {
      for (let i = 0; i < 5; i++) {
        pulled += 1;
        yield { i };
      }
    }
    await expect(
      spillover({ canvas, source: gen(), previewChars: 100, tableName: '1bad-name' }),
    ).rejects.toThrow(/table name "1bad-name" is invalid/);
    expect(pulled).toBe(0);
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// ttlMs forwarding
// ---------------------------------------------------------------------

describe('spillover · ttlMs', () => {
  it('forwards ttlMs to registerTable when source spills', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 10 }, (_, i) => ({ i }));
    await spillover({ canvas, source, previewChars: 5, ttlMs: 30_000 });
    // registerTable should have been called with ttlMs in the options
    const registerTableMock = harness.provider.registerTable as ReturnType<typeof vi.fn>;
    const callOptions = registerTableMock.mock.calls[0]?.[4] as { ttlMs?: number } | undefined;
    expect(callOptions?.ttlMs).toBe(30_000);
    await shutdown();
  });

  it('does not pass ttlMs when omitted', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 10 }, (_, i) => ({ i }));
    await spillover({ canvas, source, previewChars: 5 });
    const registerTableMock = harness.provider.registerTable as ReturnType<typeof vi.fn>;
    const callOptions = registerTableMock.mock.calls[0]?.[4] as { ttlMs?: number } | undefined;
    expect(callOptions?.ttlMs).toBeUndefined();
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// previewChars validation
// ---------------------------------------------------------------------

describe('spillover · previewChars validation', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects previewChars=%s with an McpError validation error',
    async (value) => {
      const { canvas, shutdown } = await freshCanvas();
      const caught = await spillover({ canvas, source: [{ a: 1 }], previewChars: value }).catch(
        (err: unknown) => err,
      );
      expect(caught).toBeInstanceOf(McpError);
      expect(caught).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringMatching(/previewChars/),
      });
      await shutdown();
    },
  );
});

// ---------------------------------------------------------------------
// safeJsonLength failure handling — unstringifiable rows must not crash the
// drain; they're treated as maximally oversized so they force overflow.
// ---------------------------------------------------------------------

describe('spillover · safeJsonLength failure handling', () => {
  it('treats a row containing a BigInt as maximally oversized instead of crashing', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = [{ a: 1 }, { a: 2n }, { a: 3 }];
    const result = await spillover({ canvas, source, previewChars: 1_000 });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    // The BigInt row's JSON.stringify throws (caught → treated as oversized),
    // so it becomes the overflow sentinel — everything from that point on
    // (itself plus whatever follows) lands on the canvas table.
    expect(harness.capture.last?.rows).toEqual(source);
    await shutdown();
  });

  it('treats a row with a circular reference as maximally oversized instead of crashing', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const circular: Row = { a: 1 };
    circular.self = circular;
    const result = await spillover({ canvas, source: [circular], previewChars: 1_000 });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.previewRows).toEqual([]);
    expect(harness.capture.last?.rows).toEqual([circular]);
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// Abort during the spill phase (post-overflow) — distinct from the
// preview-drain abort path, which never reaches registerTable at all.
// ---------------------------------------------------------------------

describe('spillover · abort during the spill phase', () => {
  it('reaches registerTable, then closes the source and drops nothing, when the signal aborts mid-drain', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const ctrl = new AbortController();
    let closed = 0;
    async function* gen(): AsyncIterable<Row> {
      try {
        for (let i = 0; i < 50; i++) {
          if (i === 4) ctrl.abort();
          yield { i };
        }
      } finally {
        closed++;
      }
    }
    await expect(
      spillover({
        canvas,
        source: gen(),
        previewChars: 10,
        signal: ctrl.signal,
        tableName: 'abort_mid_spill',
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // Unlike a preview-phase abort, the overflow was detected early (small
    // previewChars) so registerTable had already begun draining the merged
    // rows before the abort was observed mid-stream.
    expect(harness.provider.registerTable).toHaveBeenCalled();
    expect(harness.drops).toEqual([]);
    expect(closed).toBe(1);
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// #661 — the source is closed on every early exit, and only once
// ---------------------------------------------------------------------

/** An async source of `count` rows, `{"i":N}` each, that counts how often its `finally` runs. */
function counted(count: number, onRow?: (i: number) => void) {
  const state = { closed: 0 };
  async function* gen(): AsyncIterable<Row> {
    try {
      for (let i = 0; i < count; i++) {
        onRow?.(i);
        yield { i };
      }
    } finally {
      state.closed++;
    }
  }
  return { state, source: gen() };
}

describe('spillover · closing the source (#661)', () => {
  it('closes the source once caps.maxRows stops the spill', async () => {
    const { canvas, shutdown } = await freshCanvas();
    const { state, source } = counted(100);

    const result = await spillover({ canvas, source, previewChars: 1, caps: { maxRows: 10 } });

    expect(result).toMatchObject({ spilled: true, truncated: true, handle: { rowCount: 10 } });
    expect(state.closed).toBe(1);
    await shutdown();
  });

  it('closes the source when the signal aborts during the preview drain', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const ctrl = new AbortController();
    const { state, source } = counted(100, (i) => {
      if (i === 2) ctrl.abort();
    });

    await expect(
      spillover({ canvas, source, previewChars: 1_000_000, signal: ctrl.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    expect(state.closed).toBe(1);
    await shutdown();
  });

  it.each([
    ['fits the preview', 1_000_000],
    ['spills whole', 1],
  ])(
    'closes a source that runs to completion exactly once when it %s',
    async (_label, previewChars) => {
      const { canvas, shutdown } = await freshCanvas();
      const { state, source } = counted(5);
      const returnSpy = vi.spyOn(source as AsyncGenerator<Row>, 'return');

      await spillover({ canvas, source, previewChars });

      expect(state.closed).toBe(1);
      expect(returnSpy).not.toHaveBeenCalled();
      await shutdown();
    },
  );

  it('does not close a source that threw', async () => {
    const { canvas, shutdown } = await freshCanvas();
    const { source } = counted(5, (i) => {
      if (i === 3) throw new Error('upstream');
    });
    const returnSpy = vi.spyOn(source as AsyncGenerator<Row>, 'return');

    await expect(spillover({ canvas, source, previewChars: 1 })).rejects.toThrow('upstream');
    expect(returnSpy).not.toHaveBeenCalled();
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// caps.maxRows exact-boundary behavior — off-by-one correctness for the
// truncated flag.
// ---------------------------------------------------------------------

describe('spillover · caps.maxRows exact-boundary behavior', () => {
  it('does not report truncated when the source has exactly maxRows total rows', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    const source = Array.from({ length: 5 }, (_, i) => ({ i }));
    const result = await spillover({ canvas, source, previewChars: 10, caps: { maxRows: 5 } });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.truncated).toBe(false);
    expect(harness.capture.last?.rows).toHaveLength(5);
    await shutdown();
  });

  it('truncates and never registers the overflow sentinel when the cap lands exactly at the buffered/sentinel boundary', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    // previewChars=14 fits exactly 2 rows of `{"i":N}` (7 chars each) before
    // the 3rd row overflows. caps.maxRows=2 means the cap is reached the
    // instant the buffered rows are exhausted — before the sentinel is ever
    // yielded into the merged stream.
    const source = Array.from({ length: 10 }, (_, i) => ({ i }));
    const result = await spillover({ canvas, source, previewChars: 14, caps: { maxRows: 2 } });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.truncated).toBe(true);
    expect(harness.capture.last?.rows).toEqual([{ i: 0 }, { i: 1 }]);
    await shutdown();
  });

  it('caps the staged table below the preview row count, leaving the preview whole', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    // previewChars=35 holds five 7-char rows; a cap of 2 is reached inside
    // the buffered rows, before the sentinel or the tail.
    const source = Array.from({ length: 10 }, (_, i) => ({ i }));
    const result = await spillover({ canvas, source, previewChars: 35, caps: { maxRows: 2 } });
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error('unreachable');
    expect(result.previewRows).toEqual(source.slice(0, 5));
    expect(result.truncated).toBe(true);
    expect(harness.capture.last?.rows).toEqual([{ i: 0 }, { i: 1 }]);
    expect(result.handle.rowCount).toBe(2);
    await shutdown();
  });
});

describe('spillover · previewChars exact-boundary behavior', () => {
  it('keeps a source whose rows serialize to exactly previewChars inline', async () => {
    const { canvas, harness, shutdown } = await freshCanvas();
    // Two 7-char rows (`{"i":N}`) fill a 14-char budget exactly.
    const source = [{ i: 0 }, { i: 1 }];
    const result = await spillover({ canvas, source, previewChars: 14 });
    expect(result).toEqual({ spilled: false, previewRows: source });
    expect(harness.provider.registerTable).not.toHaveBeenCalled();
    await shutdown();
  });
});

// ---------------------------------------------------------------------
// #501 — the canvas can come from a factory, called only on an overflow
// ---------------------------------------------------------------------

/** Budget two `{"i":N}` rows of {@link counted} fill exactly. */
const TWO_ROWS = 14;

/** A service no canvas exists on until `factory`, the one a tool would pass, mints it. */
function lazyCanvas(maxCanvasesPerTenant = 100) {
  const harness = makeProviderHarness();
  const registry = new CanvasRegistry(harness.provider, {
    ...makeOptions(),
    maxCanvasesPerTenant,
  });
  const data = new DataCanvas(harness.provider, registry);
  const factory = vi.fn(() => data.acquire(undefined, ctxWithTenant));
  return { factory, harness, registry };
}

describe('spillover · canvas factory (#501)', () => {
  it.each([
    { label: 'fits', count: 2, previewChars: 1_000 },
    { label: 'is empty', count: 0, previewChars: 1_000 },
    { label: 'fills the budget exactly', count: 2, previewChars: TWO_ROWS },
    { label: 'fits with more rows than caps.maxRows', count: 3, previewChars: 1_000, maxRows: 1 },
  ])('mints nothing for a source that $label', async ({ count, previewChars, maxRows = 1_000 }) => {
    const { factory, registry } = lazyCanvas();
    const { state, source } = counted(count);

    const result = await spillover({
      canvas: factory,
      source,
      previewChars,
      caps: { maxRows },
    });

    expect(result).toStrictEqual({
      spilled: false,
      previewRows: [{ i: 0 }, { i: 1 }, { i: 2 }].slice(0, count),
    });
    expect(factory).not.toHaveBeenCalled();
    expect(registry.totalActive()).toBe(0);
    expect(state.closed).toBe(1);
  });

  it('mints nothing for a source that throws before the overflow', async () => {
    const { factory } = lazyCanvas();
    const upstream = new Error('upstream');
    const { source } = counted(5, (i) => {
      if (i === 2) throw upstream;
    });

    await expect(spillover({ canvas: factory, source, previewChars: TWO_ROWS })).rejects.toBe(
      upstream,
    );
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a row that fits', at: 1 },
    { label: 'the overflow row', at: 2 },
  ])('mints nothing when the call is cancelled while $label is read', async ({ at }) => {
    const { factory } = lazyCanvas();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const { state, source } = counted(5, (i) => {
      if (i === at) controller.abort(reason);
    });

    await expect(
      spillover({
        canvas: factory,
        source,
        previewChars: TWO_ROWS,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(factory).not.toHaveBeenCalled();
    expect(state.closed).toBe(1);
  });

  it.each([
    { label: 'an aborted signal', options: { signal: AbortSignal.abort() } },
    { label: 'an invalid previewChars', options: { previewChars: 0 } },
    { label: 'an invalid tableName', options: { tableName: '1bad-name' } },
  ])('mints nothing for $label', async ({ options }) => {
    const { factory } = lazyCanvas();

    await expect(
      spillover({ canvas: factory, source: [{ i: 0 }], previewChars: 1, ...options }),
    ).rejects.toThrow();
    expect(factory).not.toHaveBeenCalled();
  });

  it('calls the factory once on an overflow and stages every row on the canvas it returned', async () => {
    const { factory, harness, registry } = lazyCanvas();
    const source: Row[] = [{ a: 1 }, { a: 2, b: 'x' }, { a: 3, big: 'y'.repeat(50) }, { a: 4 }];

    const result = await spillover({
      canvas: factory,
      source,
      previewChars: 30,
      tableName: 'lazily_staged',
    });

    expect(factory).toHaveBeenCalledTimes(1);
    if (!result.spilled) throw new Error('expected a spill');
    expect(result.canvas).toBe(await factory.mock.results[0]?.value);
    expect(result.canvas.isNew).toBe(true);
    expect(result.previewRows).toStrictEqual([{ a: 1 }, { a: 2, b: 'x' }]);
    expect(harness.provider.registerTable).toHaveBeenCalledWith(
      result.canvas.canvasId,
      'lazily_staged',
      expect.anything(),
      ctxWithTenant,
      {},
    );
    // The first row names every key of the preview and the overflow row, as with an instance.
    expect(harness.capture.last?.rows).toStrictEqual([
      { a: 1, b: undefined, big: undefined },
      ...source.slice(1),
    ]);
    expect(registry.totalActive()).toBe(1);
  });

  it('returns the instance it was passed as the canvas of a spill', async () => {
    const { canvas, shutdown } = await freshCanvas();
    const result = await spillover({ canvas, source: [{ i: 0 }, { i: 1 }], previewChars: 7 });

    if (!result.spilled) throw new Error('expected a spill');
    expect(result.canvas).toBe(canvas);
    await shutdown();
  });

  // A tool that returns the result, or spreads it into its output, must not send the canvas's
  // registry, provider options, and request context along.
  it('leaves the canvas out of the JSON of a spill and of a copy, and still hands it over by name', async () => {
    const { canvas, shutdown } = await freshCanvas();
    const result = await spillover({
      canvas,
      source: [{ i: 0 }, { i: 1 }],
      previewChars: 7,
      tableName: 'quiet',
    });

    if (!result.spilled) throw new Error('expected a spill');
    const json =
      '{"spilled":true,"previewRows":[{"i":0}],"handle":{"tableName":"quiet","rowCount":2,"columns":["i"]},"truncated":false}';
    expect(JSON.stringify(result)).toBe(json);
    expect(JSON.stringify({ ...result })).toBe(json);
    const { canvas: named, ...rest } = result;
    expect(named).toBe(canvas);
    expect(JSON.stringify(rest)).toBe(json);
    await shutdown();
  });

  it.each([
    { label: 'rejects', fail: (error: Error) => Promise.reject(error) },
    {
      label: 'throws',
      fail: (error: Error): Promise<never> => {
        throw error;
      },
    },
  ])(
    'passes on the error of a factory that $label, with the source closed and nothing staged',
    async ({ fail }) => {
      const { harness } = lazyCanvas();
      const refused = new McpError(JsonRpcErrorCode.RateLimited, 'Slow down.', {
        reason: 'upstream_throttled',
      });
      const { state, source } = counted(5);

      await expect(
        spillover({ canvas: () => fail(refused), source, previewChars: TWO_ROWS }),
      ).rejects.toBe(refused);
      expect(state.closed).toBe(1);
      expect(harness.provider.registerTable).not.toHaveBeenCalled();
    },
  );

  it('leaves the canvas with the caller when the source fails after the factory ran', async () => {
    const { factory, harness, registry } = lazyCanvas();
    const late = new Error('late');
    const { source } = counted(5, (i) => {
      if (i === 4) throw late;
    });

    await expect(spillover({ canvas: factory, source, previewChars: TWO_ROWS })).rejects.toBe(late);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(registry.totalActive()).toBe(1);
    expect(harness.drops).toEqual([]);
    expect(harness.provider.destroyCanvas).not.toHaveBeenCalled();
  });

  it('leaves the canvas with the caller when the call is cancelled while the factory runs', async () => {
    const { factory, harness, registry } = lazyCanvas();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const { state, source } = counted(5);

    await expect(
      spillover({
        canvas: async () => {
          const canvas = await factory();
          controller.abort(reason);
          return canvas;
        },
        source,
        previewChars: TWO_ROWS,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(state.closed).toBe(1);
    expect(harness.capture.last).toBeUndefined();
    expect(registry.totalActive()).toBe(1);
    expect(harness.provider.destroyCanvas).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// #253 — a full canvas pool costs the caller the table, not the answer
// ---------------------------------------------------------------------

describe('spillover · a factory refused at the canvas cap (#253)', () => {
  it.each([
    { label: 'the rows that fit', previewChars: TWO_ROWS, previewRows: [{ i: 0 }, { i: 1 }] },
    { label: 'no rows when the first is over budget', previewChars: 1, previewRows: [] },
  ])(
    'returns $label as truncated, with the source closed',
    async ({ previewChars, previewRows }) => {
      const { factory, harness, registry } = lazyCanvas(1);
      await factory();
      const { state, source } = counted(50);

      const result = await spillover({ canvas: factory, source, previewChars });

      expect(result).toStrictEqual({ spilled: false, truncated: true, previewRows });
      expect(state.closed).toBe(1);
      expect(harness.provider.registerTable).not.toHaveBeenCalled();
      expect(registry.totalActive()).toBe(1);
    },
  );
});
