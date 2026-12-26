/**
 * @fileoverview Tests for the SQLite mirror store — upsert/tombstone, generic
 * query (FTS, filters, sort, pagination), getByIds ordering, sync-state
 * round-trip with durable-marker preservation, the raw-handle escape hatch,
 * integrity check, the schema-version migration runner, which record fields a
 * write reads, and opening during another connection's write.
 * @module tests/unit/services/mirror/sqliteMirrorStore
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineMirror } from '@/services/mirror/core/defineMirror.js';
import {
  MIRROR_STORE_UNAVAILABLE_HINT,
  openSqliteHandle,
} from '@/services/mirror/sqlite/handle.js';
import { buildSchemaSql } from '@/services/mirror/sqlite/schema.js';
import {
  type SqliteMirrorStoreSpec,
  sqliteMirrorStore,
} from '@/services/mirror/sqlite/sqliteMirrorStore.js';
import type {
  MirrorRow,
  MirrorStore,
  QueryFilter,
  SqliteHandle,
  SqlValue,
  SyncContext,
  SyncPage,
} from '@/services/mirror/types.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { isDefaultRecovery } from '@/utils/internal/error-handler/defaultRecovery.js';
import { runtimeCaps } from '@/utils/internal/runtime.js';
import { runMirrorProcess } from './mirror-process.js';

function specFor(
  path: string,
  overrides: Partial<SqliteMirrorStoreSpec> = {},
): SqliteMirrorStoreSpec {
  return {
    path,
    table: 'papers',
    primaryKey: 'id',
    columns: {
      id: 'TEXT',
      title: 'TEXT',
      abstract: 'TEXT',
      category: 'TEXT',
      updated: 'TEXT',
      year: 'INTEGER',
    },
    fts: ['title', 'abstract'],
    indexes: [{ columns: ['category'] }, { columns: ['updated'] }],
    ...overrides,
  };
}

const rec = (id: string, over: Partial<MirrorRow> = {}): MirrorRow => ({
  id,
  title: 'Default title',
  abstract: 'Default abstract',
  category: 'cs.LG',
  updated: '2024-01-01',
  year: 2024,
  ...over,
});

/** A runtime value outside the declared type, as unvalidated JSON or a source produces. */
const untyped = (value: unknown) => value as never;

/**
 * Run FTS5's content check of `papers_fts` against `papers` through `handle`
 * and return what it throws, or `undefined` when the index and the table agree.
 * For an external-content index only `rank` 1 compares the index with the
 * table's rows; without it FTS5 checks the index alone and passes on drift.
 */
function ftsContentCheckError(handle: SqliteHandle, ftsTable = 'papers_fts'): unknown {
  try {
    handle
      .prepare(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES ('integrity-check', 1)`)
      .run();
    return undefined;
  } catch (err) {
    return err;
  }
}

/** `papers`'s FTS update trigger as versions before its guard created it, in the form `sqlite_schema` stores. */
const UNGUARDED_PAPERS_AU = `CREATE TRIGGER papers_au AFTER UPDATE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, abstract) VALUES ('delete', old.rowid, old.title, old.abstract);
  INSERT INTO papers_fts(rowid, title, abstract) VALUES (new.rowid, new.title, new.abstract);
END`;

/** `papers`'s FTS update trigger as the store creates it, in the form `sqlite_schema` stores. */
const GUARDED_PAPERS_AU = `CREATE TRIGGER papers_au AFTER UPDATE ON papers
WHEN old.rowid IS NOT new.rowid
  OR CAST(old.title AS TEXT) IS NOT CAST(new.title AS TEXT) COLLATE BINARY
  OR CAST(old.abstract AS TEXT) IS NOT CAST(new.abstract AS TEXT) COLLATE BINARY
BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, abstract) VALUES ('delete', old.rowid, old.title, old.abstract);
  INSERT INTO papers_fts(rowid, title, abstract) VALUES (new.rowid, new.title, new.abstract);
END`;

/** The FTS index and sync triggers versions before the update trigger's guard gave `specFor`'s table. */
const EARLIER_FTS_DDL = `CREATE VIRTUAL TABLE papers_fts USING fts5(
  title,
  abstract,
  content='papers',
  content_rowid='rowid',
  tokenize="unicode61 remove_diacritics 2"
);
CREATE TRIGGER papers_ai AFTER INSERT ON papers BEGIN
  INSERT INTO papers_fts(rowid, title, abstract) VALUES (new.rowid, new.title, new.abstract);
END;
CREATE TRIGGER papers_ad AFTER DELETE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, abstract) VALUES ('delete', old.rowid, old.title, old.abstract);
END;
${UNGUARDED_PAPERS_AU};`;

/** The rejection of `match` on a store whose FTS index awaits its first build. */
const FTS_REBUILD_PENDING = {
  code: JsonRpcErrorCode.ServiceUnavailable,
  data: { reason: 'fts_rebuild_pending' },
};

/**
 * What `path` holds of `papers`'s FTS index, read through a connection of its
 * own: whether `papers_fts` exists, how many rows it has indexed, and the
 * triggers on `papers` with the SQL `sqlite_schema` stores for each.
 */
async function ftsStateAt(path: string) {
  const handle = await openSqliteHandle(path);
  try {
    const fts = handle.prepare(`SELECT 1 FROM sqlite_schema WHERE name = 'papers_fts'`).get();
    return {
      fts: fts !== undefined,
      indexed: fts
        ? handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM papers_fts_docsize`).get()?.n
        : undefined,
      triggers: Object.fromEntries(
        handle
          .prepare<{ name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'papers' ORDER BY name`,
          )
          .all()
          .map((t) => [t.name, t.sql]),
      ),
    };
  } finally {
    handle.close();
  }
}

/** Runs `sql` on the store at `path` through a connection of its own. */
async function execAt(path: string, sql: string): Promise<void> {
  const handle = await openSqliteHandle(path);
  try {
    handle.exec(sql);
  } finally {
    handle.close();
  }
}

/** The three sync triggers on `papers`, the update trigger guarded. */
const CURRENT_TRIGGERS = {
  papers_ad: expect.stringContaining('AFTER DELETE ON papers'),
  papers_ai: expect.stringContaining('AFTER INSERT ON papers'),
  papers_au: GUARDED_PAPERS_AU,
};

/** Claims the sync lease, commits an `in_progress` state through it, and releases it. */
async function commitSyncState(store: MirrorStore): Promise<void> {
  const lease = await store.syncLease!.claim('sync', 60_000);
  expect(lease).toBeDefined();
  await expect(
    store.syncLease!.commit(lease!, { status: 'in_progress', mode: 'refresh' }),
  ).resolves.toBe(true);
  await store.syncLease!.release(lease!);
}

describe('sqliteMirrorStore', () => {
  let dir: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-store-test-'));
    store = sqliteMirrorStore(specFor(join(dir, 'mirror.db')));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('[Symbol.asyncDispose] closes the store without error', async () => {
    await store.applyBatch([rec('asyncDispose1')], []);
    expect(await store.count()).toBe(1);

    const handle = await store.raw();
    await expect(store[Symbol.asyncDispose]()).resolves.toBeUndefined();
    expect(() => handle.prepare('SELECT 1').get()).toThrow();

    // Calling close() again on an already-closed store is a no-op
    await expect(store.close()).resolves.toBeUndefined();
  });

  it('closes exactly once when close races the lazy asynchronous open', async () => {
    const opening = store.raw();
    const firstClose = store.close();
    const concurrentClose = store.close();
    const reopenDuringClose = store.raw();
    const handle = await opening;

    expect(concurrentClose).toBe(firstClose);
    await expect(Promise.all([firstClose, concurrentClose])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(() => handle.prepare('SELECT 1').get()).toThrow();
    const reopened = await reopenDuringClose;
    expect(reopened).not.toBe(handle);
    await expect(store.close()).resolves.toBeUndefined();
    expect(() => reopened.prepare('SELECT 1').get()).toThrow();
  });

  it('leaves the store unopened for empty batches and ID lookups', async () => {
    await store.applyBatch([], []);
    await expect(store.getByIds([])).resolves.toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('treats repeat upserts as idempotent (replace in place)', async () => {
    await store.applyBatch([rec('1', { title: 'first' })], []);
    await store.applyBatch([rec('1', { title: 'second' })], []);
    expect(await store.count()).toBe(1);
    const [row] = await store.getByIds(['1']);
    expect(row?.title).toBe('second');
  });

  it('deletes tombstoned records', async () => {
    await store.applyBatch([rec('1'), rec('2')], []);
    await store.applyBatch([], ['1']);
    expect(await store.count()).toBe(1);
    expect(await store.getByIds(['1'])).toHaveLength(0);
  });

  it('getByIds preserves input order and skips missing', async () => {
    await store.applyBatch([rec('a'), rec('b'), rec('c')], []);
    const rows = await store.getByIds(['c', 'missing', 'a']);
    expect(rows.map((r) => r.id)).toEqual(['c', 'a']);
  });

  /**
   * `getByIds` matches each id as the key column compares it: the row an `eq`
   * filter on the key, or a tombstone with that id, hits. Each case seeds its
   * own store keyed by the declared type under test.
   */
  describe('getByIds matching on the key column', () => {
    let keyed: MirrorStore[];

    beforeEach(() => {
      keyed = [];
    });
    afterEach(async () => {
      await Promise.all(keyed.map((s) => s.close()));
    });

    /** A store keyed by `id` declared as `decl`, holding one row per seed id titled `row <id>`. */
    async function storeKeyedBy(decl: string, ids: Array<string | number>): Promise<MirrorStore> {
      const keyedStore = sqliteMirrorStore({
        path: join(dir, `keyed-${keyed.length}.db`),
        table: 'items',
        primaryKey: 'id',
        columns: { id: decl, title: 'TEXT' },
      });
      keyed.push(keyedStore);
      await keyedStore.applyBatch(
        ids.map((id) => ({ id, title: `row ${id}` })),
        [],
      );
      return keyedStore;
    }

    const titles = (rows: MirrorRow[]): unknown[] => rows.map((r) => r.title);

    it('returns INTEGER-keyed rows for string ids, in the requested order', async () => {
      const integerKeyed = await storeKeyedBy('INTEGER', [1, 2]);
      expect(await integerKeyed.getByIds(['1', '2'])).toEqual([
        { id: 1, title: 'row 1' },
        { id: 2, title: 'row 2' },
      ]);
      expect(await integerKeyed.getByIds(['2', '1'])).toEqual([
        { id: 2, title: 'row 2' },
        { id: 1, title: 'row 1' },
      ]);
    });

    it.each([
      ['INTEGER', [1, 2], '01', 'row 1'],
      ['INTEGER', [1, 2], '1.0', 'row 1'],
      ['INTEGER', [1, 2], ' 1', 'row 1'],
      ['REAL', [1.5, 2], '1.5', 'row 1.5'],
      ['REAL', [1.5, 2], '2.0', 'row 2'],
      ['NUMERIC', [1, 1.5], '1.0', 'row 1'],
    ] as const)(
      'matches a %s key seeded %j with id %j, as an eq filter on the key does',
      async (decl, seed, id, title) => {
        const typed = await storeKeyedBy(decl, [...seed]);
        const rows = await typed.getByIds([id]);
        expect(titles(rows)).toEqual([title]);
        const viaEq = await typed.query({
          filters: [{ column: 'id', op: 'eq', value: id }],
          limit: 10,
          offset: 0,
        });
        expect(rows).toEqual(viaEq.rows);
      },
    );

    it('skips an id with no row and one the key affinity cannot equate', async () => {
      const integerKeyed = await storeKeyedBy('INTEGER', [1, 2]);
      expect(await integerKeyed.getByIds(['0x1'])).toEqual([]);
      expect(titles(await integerKeyed.getByIds(['1', '3', '2']))).toEqual(['row 1', 'row 2']);
    });

    // Ids are typed as strings; untyped code can still hand over a bigint.
    it.each([
      ['INTEGER', [1, 2]],
      ['TEXT', ['1', '2']],
    ] as const)('reads a bigint id against a %s key as its digits', async (decl, seed) => {
      const typed = await storeKeyedBy(decl, [...seed]);
      const ids = [2n, '1'] as never;
      expect(titles(await typed.getByIds(ids))).toEqual(['row 2', 'row 1']);
    });

    it('rejects a bigint id outside the signed 64-bit range, as an eq filter on the key does', async () => {
      const textKeyed = await storeKeyedBy('TEXT', ['1180591620717411303424']);
      const refusal = { code: JsonRpcErrorCode.ValidationError, data: { parameter: 1 } };
      await expect(textKeyed.getByIds(['1', 2n ** 70n] as never)).rejects.toMatchObject(refusal);
      await expect(
        textKeyed.query({
          filters: [{ column: 'id', op: 'eq', value: (2n ** 70n) as never }],
          limit: 10,
          offset: 0,
        }),
      ).rejects.toMatchObject(refusal);
    });

    // Untyped code can hand over ids of other kinds; each finds what an eq filter finds.
    it.each<[string, Array<string | number>, unknown, string[]]>([
      ['TEXT', ['2024', '2024.0'], 2024, ['row 2024']],
      ['TEXT', ['1', 'true'], true, ['row 1']],
      ['TEXT', ['5.5'], 5.5, ['row 5.5']],
      ['TEXT', ['9007199254740993'], 9007199254740993n, ['row 9007199254740993']],
      ['INTEGER', [5, 6], 5, ['row 5']],
      ['INTEGER', [1, 2], true, ['row 1']],
      ['REAL', [1.5, 2], 1.5, ['row 1.5']],
      ['REAL', [9007199254740992], '9007199254740993', []],
      ['NUMERIC', [2024], '2024.0', ['row 2024']],
    ])(
      'matches a %s key seeded %j with the untyped id %s, as an eq filter on the key does',
      async (decl, seed, id, expected) => {
        const typed = await storeKeyedBy(decl, seed);
        const rows = await typed.getByIds([id] as never);
        expect(titles(rows)).toEqual(expected);
        const viaEq = await typed.query({
          filters: [{ column: 'id', op: 'eq', value: id as never }],
          limit: 10,
          offset: 0,
        });
        expect(rows).toEqual(viaEq.rows);
      },
    );

    it("returns a BLOB key's row for its bytes at each position requested, as an eq filter on the key does", async () => {
      const bytes = () => Uint8Array.of(0x35);
      const blobKeyed = await storeKeyedBy('BLOB', [bytes() as never, '5']);
      const rows = await blobKeyed.getByIds([bytes(), '5', 'missing', bytes()] as never);
      expect(titles(rows)).toEqual(['row 53', 'row 5', 'row 53']);
      const viaEq = await blobKeyed.query({
        filters: [{ column: 'id', op: 'eq', value: bytes() as never }],
        limit: 10,
        offset: 0,
      });
      expect(rows[0]).toEqual(viaEq.rows[0]);
    });

    // Statistics on a store this small lead SQLite to read the table before the id list.
    it.each([
      ['INTEGER', [1, 2]],
      ['TEXT', ['1', '2']],
    ] as const)(
      'returns %s-keyed rows in the requested order after ANALYZE',
      async (decl, seed) => {
        const typed = await storeKeyedBy(decl, [...seed]);
        (await typed.raw()).exec('ANALYZE');
        expect(titles(await typed.getByIds(['2', '1']))).toEqual(['row 2', 'row 1']);
        expect(titles(await typed.getByIds(['1', '2', '1']))).toEqual(['row 1', 'row 2', 'row 1']);
      },
    );

    it("returns a repeated id's row at each position it is requested", async () => {
      const integerKeyed = await storeKeyedBy('INTEGER', [1, 2]);
      expect(titles(await integerKeyed.getByIds(['1', '2', '1']))).toEqual([
        'row 1',
        'row 2',
        'row 1',
      ]);
    });

    it('finds an INTEGER key above 2^53 by its exact digits, not its rounded neighbour', async () => {
      // INTEGER affinity stores each seed string as the exact 64-bit integer.
      const integerKeyed = await storeKeyedBy('INTEGER', ['9007199254740992', '9007199254740993']);
      expect(titles(await integerKeyed.getByIds(['9007199254740993']))).toEqual([
        'row 9007199254740993',
      ]);
    });

    it("accepts 32,767 ids, one past the bound-parameter ceiling of the Node driver's SQLite", async () => {
      const textKeyed = await storeKeyedBy('TEXT', ['a', 'b']);
      const ids = [...Array.from({ length: 32_765 }, (_, i) => `missing-${i}`), 'b', 'a'];
      expect(ids).toHaveLength(32_767);
      expect(titles(await textKeyed.getByIds(ids))).toEqual(['row b', 'row a']);
    });

    it('matches a TEXT key exactly, so 01 and 1 stay different rows', async () => {
      const textKeyed = await storeKeyedBy('TEXT', ['1', '01']);
      expect(titles(await textKeyed.getByIds(['01', '1', ' 1', '1.0']))).toEqual([
        'row 01',
        'row 1',
      ]);
    });

    it.each(['INTEGER', 'REAL', 'NUMERIC', 'TEXT'])(
      "looks each id up through the %s key's index rather than scanning the table",
      async (decl) => {
        const typed = await storeKeyedBy(decl, ['1']);
        const handle = await typed.raw();
        const prepare = vi.spyOn(handle, 'prepare');
        let prepared: string[];
        try {
          expect(titles(await typed.getByIds(['1']))).toEqual(['row 1']);
          prepared = prepare.mock.calls.map(([sql]) => sql);
        } finally {
          prepare.mockRestore();
        }
        expect(prepared).toHaveLength(1);
        const plan = handle
          .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${prepared[0]}`)
          .all('["1"]')
          .map((step) => step.detail);
        expect(plan).toContainEqual(
          expect.stringMatching(
            /^SEARCH items USING (?:INTEGER PRIMARY KEY|INDEX sqlite_autoindex_items_1) \(/,
          ),
        );
        expect(plan.filter((step) => /^SCAN items\b/.test(step))).toEqual([]);
      },
    );
  });

  it('matches via FTS and returns total', async () => {
    await store.applyBatch(
      [
        rec('1', { title: 'Transformers for protein folding' }),
        rec('2', { title: 'Cosmic microwave background survey' }),
      ],
      [],
    );
    const result = await store.query({ match: 'protein', limit: 10, offset: 0 });
    expect(result.total).toBe(1);
    expect(result.rows[0]?.id).toBe('1');
  });

  it('applies equality and IN filters', async () => {
    await store.applyBatch(
      [
        rec('1', { category: 'cs.LG' }),
        rec('2', { category: 'astro-ph' }),
        rec('3', { category: 'q-bio' }),
      ],
      [],
    );
    const eq = await store.query({
      filters: [{ column: 'category', op: 'eq', value: 'cs.LG' }],
      limit: 10,
      offset: 0,
    });
    expect(eq.rows.map((r) => r.id)).toEqual(['1']);
    const inList = await store.query({
      filters: [{ column: 'category', op: 'in', value: ['cs.LG', 'q-bio'] }],
      limit: 10,
      offset: 0,
    });
    expect(inList.total).toBe(2);
  });

  it('applies range filters and sorts by column', async () => {
    await store.applyBatch(
      [rec('1', { year: 2022 }), rec('2', { year: 2024 }), rec('3', { year: 2023 })],
      [],
    );
    const result = await store.query({
      filters: [{ column: 'year', op: 'gte', value: 2023 }],
      sort: { column: 'year', direction: 'desc' },
      limit: 10,
      offset: 0,
    });
    expect(result.rows.map((r) => r.year)).toEqual([2024, 2023]);
  });

  it('paginates with a stable total', async () => {
    await store.applyBatch([rec('1'), rec('2'), rec('3'), rec('4')], []);
    const page = await store.query({
      sort: { column: 'id', direction: 'asc' },
      limit: 2,
      offset: 2,
    });
    expect(page.total).toBe(4);
    expect(page.rows.map((r) => r.id)).toEqual(['3', '4']);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a malformed query limit (%s)',
    async (limit) => {
      await expect(store.query({ limit, offset: 0 })).rejects.toThrow(/limit must be an integer/);
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a malformed query offset (%s)',
    async (offset) => {
      await expect(store.query({ limit: 1, offset })).rejects.toThrow(/offset must be an integer/);
    },
  );

  it('leaves query and batch cardinality unbounded unless the spec declares a ceiling', async () => {
    const largeIds = Array.from({ length: 501 }, (_, index) => `id-${index}`);
    const manyFilters = Array.from({ length: 33 }, () => ({
      column: 'category',
      op: 'eq' as const,
      value: 'cs.LG',
    }));
    const manyValues = Array.from({ length: 501 }, (_, index) => `category-${index}`);

    await expect(store.getByIds(largeIds)).resolves.toEqual([]);
    await expect(store.query({ limit: 50_000, offset: 2_000_000 })).resolves.toMatchObject({
      rows: [],
      total: 0,
    });
    await expect(store.query({ filters: manyFilters, limit: 1, offset: 0 })).resolves.toMatchObject(
      {
        rows: [],
        total: 0,
      },
    );
    await expect(
      store.query({
        filters: [{ column: 'category', op: 'in', value: manyValues }],
        limit: 1,
        offset: 0,
      }),
    ).resolves.toMatchObject({ rows: [], total: 0 });
  });

  it('enforces spec-declared ceilings at and past their boundary', async () => {
    const bounded = sqliteMirrorStore(
      specFor(join(dir, 'bounded.db'), {
        limits: { limit: 1_000, offset: 1_000_000, getByIds: 2, filters: 2, filterValues: 3 },
      }),
    );
    try {
      await expect(bounded.query({ limit: 1_000, offset: 1_000_000 })).resolves.toMatchObject({
        total: 0,
      });
      await expect(bounded.query({ limit: 1_001, offset: 0 })).rejects.toThrow(
        /limit must be an integer from 1 to 1000/,
      );
      await expect(bounded.query({ limit: 1, offset: 1_000_001 })).rejects.toThrow(
        /offset must be an integer from 0 to 1000000/,
      );
      await expect(bounded.getByIds(['a', 'b'])).resolves.toEqual([]);
      await expect(bounded.getByIds(['a', 'b', 'c'])).rejects.toThrow(/cannot exceed 2 values/);
      await expect(
        bounded.query({
          filters: [
            { column: 'category', op: 'eq', value: 'a' },
            { column: 'category', op: 'eq', value: 'b' },
            { column: 'category', op: 'eq', value: 'c' },
          ],
          limit: 1,
          offset: 0,
        }),
      ).rejects.toThrow(/cannot exceed 2 filters/);
      await expect(
        bounded.query({
          filters: [{ column: 'category', op: 'in', value: ['a', 'b', 'c', 'd'] }],
          limit: 1,
          offset: 0,
        }),
      ).rejects.toThrow(/cannot exceed 3 bound values/);
    } finally {
      await bounded.close();
    }
  });

  it('counts scalar filters and every in-list element against the same value limit', async () => {
    await using bounded = sqliteMirrorStore(
      specFor(join(dir, 'mixed.db'), { limits: { filterValues: 3 } }),
    );
    await bounded.applyBatch([rec('1'), rec('2', { year: 2023 })], []);
    const query = (ids: string[]) =>
      bounded.query({
        filters: [
          { column: 'id', op: 'in', value: ids },
          { column: 'year', op: 'eq', value: 2024 },
        ],
        limit: 10,
        offset: 0,
      });
    await expect(query(['1', '2'])).resolves.toEqual({ rows: [rec('1')], total: 1 });
    await expect(query(['1', '2', '3'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { count: 4, max: 3 },
    });
  });

  it('sorts by FTS relevance when match + relevance are given', async () => {
    await store.applyBatch(
      [
        rec('1', { title: 'neural networks', abstract: 'a brief mention of attention' }),
        rec('2', { title: 'attention attention attention', abstract: 'attention is all you need' }),
      ],
      [],
    );
    const result = await store.query({
      match: 'attention',
      sort: 'relevance',
      limit: 10,
      offset: 0,
    });
    expect(result.rows[0]?.id).toBe('2');
  });

  it('rejects match when the mirror has no FTS index', async () => {
    const noFts = sqliteMirrorStore(specFor(join(dir, 'noFts.db'), { fts: [] }));
    await expect(noFts.query({ match: 'x', limit: 1, offset: 0 })).rejects.toThrow(/no FTS index/);
    await noFts.close();
  });

  it('rejects an unknown filter or sort column', async () => {
    await expect(
      store.query({ filters: [{ column: 'ghost', op: 'eq', value: 1 }], limit: 1, offset: 0 }),
    ).rejects.toThrow(/Unknown mirror filter column/);
    await expect(
      store.query({ sort: { column: 'ghost', direction: 'asc' }, limit: 1, offset: 0 }),
    ).rejects.toThrow(/Unknown mirror sort column/);
  });

  it('rejects a primary key that columns only inherits from Object.prototype at construction', () => {
    expect(() =>
      sqliteMirrorStore(specFor(join(dir, 'inherited.db'), { primaryKey: 'toString' })),
    ).toThrowError(expect.objectContaining({ code: JsonRpcErrorCode.ConfigurationError }));
  });

  it.each(['like', 'IN', 'toString', '__proto__', undefined])(
    'rejects the filter op %s with ValidationError before preparing any statement',
    async (op) => {
      const handle = await store.raw();
      const prepare = vi.spyOn(handle, 'prepare');
      try {
        const error = await store
          .query({
            filters: [
              { column: 'category', op: 'eq', value: 'cs.LG' },
              { column: 'title', op: op as never, value: 'x' },
            ],
            limit: 1,
            offset: 0,
          })
          .then(
            () => expect.unreachable('expected the query to reject'),
            (err: unknown) => err,
          );
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { field: 'filters[1].op', operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'] },
        });
        if (typeof op === 'string') expect((error as McpError).message).toContain(`"${op}"`);
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        prepare.mockRestore();
      }
    },
  );

  it.each(['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const)(
    'rejects an array value on the %s operator, naming filters[i].value',
    async (op) => {
      await store.applyBatch([rec('1', { year: 2022 }), rec('2', { year: 2023 })], []);
      for (const value of [[2023], [2023, 2024], []]) {
        await expect(
          store.query({
            filters: [
              { column: 'category', op: 'eq', value: 'cs.LG' },
              { column: 'year', op, value },
            ],
            limit: 10,
            offset: 0,
          }),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: `Mirror filters[1].value is an array; the ${op} operator takes a string, a number, or null, and only in takes a list.`,
          data: { field: 'filters[1].value' },
        });
      }
    },
  );

  it.each(['ascending', 'ASC', 'up', undefined])(
    'rejects the sort direction %s with ValidationError naming sort.direction',
    async (direction) => {
      await store.applyBatch([rec('1', { year: 2022 }), rec('2', { year: 2023 })], []);
      await expect(
        store.query({
          sort: { column: 'year', direction: direction as never },
          limit: 10,
          offset: 0,
        }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: 'Mirror sort.direction must be "asc" or "desc".',
        data: { field: 'sort.direction' },
      });
    },
  );

  it.each(['"unbalanced', 'a OR', 'nosuchcol:x', 'AND', '(a', 'a)', 'NEAR(a b, x)', 'NEAR/3', '*'])(
    "rejects the malformed match %j with ValidationError carrying SQLite's message, under every sort",
    async (match) => {
      await store.applyBatch([rec('1', { title: 'hello world' })], []);
      for (const sort of [undefined, 'relevance', { column: 'year', direction: 'asc' }] as const) {
        const error = await store
          .query({ match, ...(sort !== undefined && { sort }), limit: 10, offset: 0 })
          .then(
            () => expect.unreachable('expected the query to reject'),
            (err: unknown) => err,
          );
        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { field: 'match' },
          cause: { code: 'SQLITE_ERROR' },
        });
        const { message, cause } = error as McpError & { cause: Error };
        expect(message).toBe(`Mirror match is not a valid FTS5 query: ${cause.message}.`);
      }
    },
  );

  it.each(['NEAR(a)', '^hello', '-title:abstract', 'title:hello', 'hel*', '"hello world"'])(
    'runs the valid match %j',
    async (match) => {
      await store.applyBatch([rec('1', { title: 'hello world' })], []);
      await expect(store.query({ match, limit: 10, offset: 0 })).resolves.toMatchObject({
        total: expect.any(Number),
      });
    },
  );

  it("passes a store's own failure under a valid match through unchanged: a dropped FTS table", async () => {
    await store.applyBatch([rec('1', { title: 'hello world' })], []);
    (await store.raw()).exec('DROP TABLE papers_fts');
    const error = await store.query({ match: 'hello', limit: 10, offset: 0 }).then(
      () => expect.unreachable('expected the query to reject'),
      (err: unknown) => err,
    );
    expect(error).not.toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: 'SQLITE_ERROR',
      message: expect.stringContaining('papers_fts'),
    });
  });

  it("passes a store's own failure under a valid match through unchanged: corrupted FTS pages", async () => {
    const path = join(dir, 'corrupt.db');
    const seeded = sqliteMirrorStore(specFor(path));
    await seeded.applyBatch(
      Array.from({ length: 4_000 }, (_, k) =>
        rec(`r${k}`, { title: `hello word${k} ${'lorem ipsum dolor '.repeat(8)}` }),
      ),
      [],
    );
    const seededHandle = await seeded.raw();
    const pageSize =
      seededHandle.prepare<{ page_size: number }>('PRAGMA page_size').get()?.page_size ?? 0;
    const roots = seededHandle
      .prepare<{ rootpage: number }>(
        `SELECT rootpage FROM sqlite_schema WHERE name IN ('papers_fts_data', 'papers_fts_idx')`,
      )
      .all();
    seededHandle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await seeded.close();
    expect(roots).toHaveLength(2);
    const file = await open(path, 'r+');
    try {
      for (const { rootpage } of roots) {
        await file.write(Buffer.alloc(pageSize, 0xff), 0, pageSize, (rootpage - 1) * pageSize);
      }
    } finally {
      await file.close();
    }

    const corrupted = sqliteMirrorStore(specFor(path));
    try {
      const error = await corrupted.query({ match: 'hello', limit: 10, offset: 0 }).then(
        () => expect.unreachable('expected the query to reject'),
        (err: unknown) => err,
      );
      expect(error).not.toBeInstanceOf(McpError);
      expect(error).toMatchObject({ code: expect.stringMatching(/^SQLITE_CORRUPT/) });
    } finally {
      await corrupted.close();
    }
  });

  it('round-trips sync state and preserves durable markers on omission', async () => {
    await store.writeState({
      status: 'complete',
      checkpoint: '2024-05-01',
      completedAt: '2024-05-01T00:00:00.000Z',
      total: 42,
    });
    // A later in-progress write omits completedAt/total — they must survive.
    await store.writeState({ status: 'in_progress', cursor: 'tok-1', checkpoint: '2024-05-02' });
    const state = await store.readState();
    expect(state.status).toBe('in_progress');
    expect(state.cursor).toBe('tok-1');
    expect(state.checkpoint).toBe('2024-05-02');
    expect(state.completedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(state.total).toBe(42);
  });

  it('exposes the raw handle for custom access paths', async () => {
    await store.applyBatch([rec('1', { category: 'cs.LG' })], []);
    const handle = await store.raw();
    const row = handle
      .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM papers WHERE category = ?`)
      .get('cs.LG');
    expect(row?.n).toBe(1);
  });

  it('close() finalizes statements prepared through the raw handle', async () => {
    const handle = await store.raw();
    const insert = handle.prepare(`INSERT INTO papers (id) VALUES (?)`);
    insert.run('before-close');
    await store.close();
    // A statement kept across close() must not keep writing to the file.
    expect(() => insert.run('after-close')).toThrow();
  });

  it('passes an integrity check', async () => {
    await store.applyBatch([rec('1')], []);
    const { ok } = await store.integrityCheck();
    expect(ok).toBe(true);
  });

  /** FTS5's own consistency check of the index against the content table. */
  async function expectFtsConsistent(): Promise<void> {
    expect(ftsContentCheckError(await store.raw())).toBeUndefined();
  }

  const matchIds = async (match: string): Promise<unknown[]> =>
    (await store.query({ match, limit: 10, offset: 0 })).rows.map((r) => r.id);

  it('re-indexes an upsert that rewrites an indexed column', async () => {
    await store.applyBatch([rec('1', { title: 'quasar survey' })], []);
    await store.applyBatch([rec('1', { title: 'pulsar timing' })], []);
    expect(await matchIds('quasar')).toEqual([]);
    expect(await matchIds('pulsar')).toEqual(['1']);
    await expectFtsConsistent();
  });

  it('removes a tombstoned record from the index, so a reused rowid inherits none of its terms', async () => {
    await store.applyBatch(
      [rec('1', { title: 'quasar survey' }), rec('2', { title: 'pulsar timing' })],
      [],
    );
    // Deleting the highest rowid lets the next insert take that rowid again.
    await store.applyBatch([], ['2']);
    await store.applyBatch([rec('3', { title: 'nebula catalog' })], []);
    expect(await matchIds('pulsar')).toEqual([]);
    expect(await matchIds('nebula')).toEqual(['3']);
    await expectFtsConsistent();
  });

  it.each([
    ['eq', ['3']],
    ['ne', ['1', '2']],
    ['gt', ['2']],
    ['gte', ['2', '3']],
    ['lt', ['1']],
    ['lte', ['1', '3']],
  ] as const)('applies the %s filter operator', async (op, ids) => {
    await store.applyBatch(
      [rec('1', { year: 2022 }), rec('2', { year: 2024 }), rec('3', { year: 2023 })],
      [],
    );
    const result = await store.query({
      filters: [{ column: 'year', op, value: 2023 }],
      sort: { column: 'id', direction: 'asc' },
      limit: 10,
      offset: 0,
    });
    expect(result.rows.map((r) => r.id)).toEqual(ids);
    expect(result.total).toBe(ids.length);
  });

  it.each([
    ['insertion order', undefined],
    ['relevance', 'relevance'],
  ] as const)('combines a match with filters under %s sort', async (_label, sort) => {
    await store.applyBatch(
      [
        rec('1', { title: 'attention attention', category: 'cs.LG' }),
        rec('2', { title: 'attention', category: 'astro-ph' }),
        rec('3', { title: 'convolution', category: 'cs.LG' }),
        rec('4', { title: 'attention mechanisms', category: 'cs.LG' }),
      ],
      [],
    );
    const result = await store.query({
      match: 'attention',
      filters: [{ column: 'category', op: 'eq', value: 'cs.LG' }],
      ...(sort !== undefined && { sort }),
      limit: 10,
      offset: 0,
    });
    expect(result.total).toBe(2);
    expect(result.rows.map((r) => r.id)).toEqual(['1', '4']);
  });
});

/**
 * `integrityCheck()` runs `PRAGMA integrity_check`, then, on a store with `fts`
 * whose file passes it, FTS5's content check of the index against the table:
 * `SQLITE_CORRUPT_VTAB` from that check becomes a not-ok result, and any other
 * error rejects as itself.
 */
describe('sqliteMirrorStore integrityCheck', () => {
  const PRAGMA = 'PRAGMA integrity_check';
  const FTS_CONTENT_CHECK = `INSERT INTO papers_fts(papers_fts, rank) VALUES ('integrity-check', 1)`;
  const CLEAN = { ok: true, results: ['integrity_check: ok', 'papers_fts integrity-check: ok'] };
  let dir: string;
  let path: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-integrity-test-'));
    path = join(dir, 'mirror.db');
    store = sqliteMirrorStore(specFor(path));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The SQL `integrityCheck()` prepares on the store's own handle. */
  async function statementsOf(target: MirrorStore): Promise<unknown[]> {
    const prepare = vi.spyOn(await target.raw(), 'prepare');
    try {
      await target.integrityCheck();
      return prepare.mock.calls.map(([sql]) => sql);
    } finally {
      prepare.mockRestore();
    }
  }

  it('reports a clean empty store ok', async () => {
    expect(await store.integrityCheck()).toEqual(CLEAN);
  });

  it('reports a store written through applyBatch inserts, updates, and tombstones ok, running integrity_check and the FTS content check and no quick_check', async () => {
    await store.applyBatch(
      [rec('1', { title: 'quasar survey' }), rec('2', { title: 'pulsar timing' })],
      [],
    );
    await store.applyBatch([rec('1', { title: 'nebula catalog' })], ['2']);
    // Deleting the highest rowid lets this insert take that rowid again.
    await store.applyBatch([rec('3', { title: 'comet tail' })], []);
    expect(await store.integrityCheck()).toEqual(CLEAN);
    expect(await statementsOf(store)).toEqual([
      PRAGMA,
      expect.stringContaining('papers_fts_docsize'),
      FTS_CONTENT_CHECK,
    ]);
  });

  it('reports a store whose index awaits its first build not ok, naming papers_fts, without the FTS5 content check', async () => {
    const adopting = join(dir, 'adopting.db');
    const unindexed = sqliteMirrorStore(specFor(adopting, { fts: [] }));
    await unindexed.applyBatch([rec('1', { title: 'quasar survey' })], []);
    await unindexed.close();

    const pending = sqliteMirrorStore(specFor(adopting));
    try {
      const report = {
        ok: false,
        results: [
          'integrity_check: ok',
          "papers_fts integrity-check: rebuild pending; the next sync builds the index from the table's rows",
        ],
      };
      expect(await pending.integrityCheck()).toEqual(report);
      expect(await statementsOf(pending)).toEqual([
        PRAGMA,
        expect.stringContaining('papers_fts_docsize'),
      ]);

      await commitSyncState(pending);
      expect(await pending.integrityCheck()).toEqual(CLEAN);
    } finally {
      await pending.close();
    }
  });

  it('runs no FTS check on a store without fts', async () => {
    const plain = sqliteMirrorStore(specFor(join(dir, 'plain.db'), { fts: [] }));
    try {
      await plain.applyBatch([rec('1')], []);
      expect(await plain.integrityCheck()).toEqual({ ok: true, results: ['integrity_check: ok'] });
      expect(await statementsOf(plain)).toEqual([PRAGMA]);
    } finally {
      await plain.close();
    }
  });

  it.each<[string, (handle: SqliteHandle) => void]>([
    [
      'an index entry with no row',
      (h) =>
        h
          .prepare(`INSERT INTO papers_fts(rowid, title, abstract) VALUES (999, 'stray', 'stray')`)
          .run(),
    ],
    [
      'a row with no index entry',
      (h) =>
        h
          .prepare(
            `INSERT INTO papers_fts(papers_fts, rowid, title, abstract)
             SELECT 'delete', rowid, title, abstract FROM papers WHERE id = '1'`,
          )
          .run(),
    ],
    [
      'an index entry whose terms differ from its row',
      (h) =>
        h.exec(
          `INSERT INTO papers_fts(papers_fts, rowid, title, abstract)
             SELECT 'delete', rowid, title, abstract FROM papers WHERE id = '1';
           INSERT INTO papers_fts(rowid, title, abstract)
             SELECT rowid, 'espresso', abstract FROM papers WHERE id = '1';`,
        ),
    ],
    [
      'a row replaced through INSERT OR REPLACE, whose implicit delete fires no trigger',
      (h) =>
        h
          .prepare(
            `INSERT OR REPLACE INTO papers(id, title, abstract) VALUES ('1', 'replaced', 'replaced')`,
          )
          .run(),
    ],
  ])(
    "reports %s not ok, naming papers_fts and carrying SQLite's message, until FTS5's rebuild repairs it",
    async (_label, drift) => {
      await store.applyBatch(
        [rec('1', { title: 'quasar survey' }), rec('2', { title: 'pulsar timing' })],
        [],
      );
      const handle = await store.raw();
      drift(handle);
      const error = ftsContentCheckError(handle);
      expect(error).toMatchObject({ code: 'SQLITE_CORRUPT_VTAB' });

      expect(await store.integrityCheck()).toEqual({
        ok: false,
        results: ['integrity_check: ok', `papers_fts integrity-check: ${(error as Error).message}`],
      });

      handle.prepare(`INSERT INTO papers_fts(papers_fts) VALUES ('rebuild')`).run();
      expect(await store.integrityCheck()).toEqual(CLEAN);
    },
  );

  it('reports a store not ok when integrity_check names a problem whose text ends in "ok"', async () => {
    const handbook = sqliteMirrorStore({
      path: join(dir, 'handbook.db'),
      table: 'handbook',
      primaryKey: 'id',
      columns: { id: 'TEXT', year: 'INTEGER CHECK (year > 0)' },
    });
    try {
      await handbook.applyBatch([{ id: '1', year: 2024 }], []);
      const handle = await handbook.raw();
      handle.exec('PRAGMA ignore_check_constraints = ON');
      handle.prepare(`INSERT INTO handbook(id, year) VALUES ('2', -1)`).run();
      handle.exec('PRAGMA ignore_check_constraints = OFF');
      expect(await handbook.integrityCheck()).toEqual({
        ok: false,
        results: ['integrity_check: CHECK constraint failed in handbook'],
      });
    } finally {
      await handbook.close();
    }
  });

  /**
   * On this row layout `integrity_check` reports the damaged page as rows,
   * while FTS5's content check, which reads every row, throws `SQLITE_CORRUPT`.
   */
  it("reports a file with a damaged table page not ok from integrity_check's rows, without the FTS check that would fail reading it", async () => {
    const narrow = specFor(join(dir, 'damaged.db'), {
      columns: { id: 'TEXT', title: 'TEXT', abstract: 'TEXT' },
      indexes: [],
    });
    const seeded = sqliteMirrorStore(narrow);
    await seeded.applyBatch(
      Array.from({ length: 4_000 }, (_, k) => ({
        id: `r${k}`,
        title: `hello word${k} ${'lorem ipsum dolor '.repeat(8)}`,
        abstract: 'abs',
      })),
      [],
    );
    const seededHandle = await seeded.raw();
    const pageSize =
      seededHandle.prepare<{ page_size: number }>('PRAGMA page_size').get()?.page_size ?? 0;
    const leaf = seededHandle
      .prepare<{ pageno: number }>(
        `SELECT pageno FROM dbstat WHERE name = 'papers' AND pagetype = 'leaf' LIMIT 1 OFFSET 5`,
      )
      .get()?.pageno;
    seededHandle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await seeded.close();
    expect(leaf).toBeGreaterThan(1);
    const file = await open(narrow.path, 'r+');
    try {
      // A table leaf page's cell pointers start after its 8-byte header; point the first out of range.
      await file.write(Buffer.from([0xff, 0xf0]), 0, 2, (leaf! - 1) * pageSize + 8);
    } finally {
      await file.close();
    }

    const damaged = sqliteMirrorStore(narrow);
    try {
      expect(ftsContentCheckError(await damaged.raw())).toMatchObject({ code: 'SQLITE_CORRUPT' });
      const { ok, results } = await damaged.integrityCheck();
      expect(ok).toBe(false);
      expect(results[0]).toMatch(/^integrity_check: \*\*\* in database main \*\*\*/);
      expect(results.filter((r) => r.startsWith('papers_fts'))).toEqual([]);
    } finally {
      await damaged.close();
    }
  });

  it('rejects as SQLITE_BUSY, unchanged, when another connection holds the write lock past busyTimeoutMs', async () => {
    const waiting = sqliteMirrorStore(specFor(path, { busyTimeoutMs: 50 }));
    let holder: SqliteHandle | undefined;
    try {
      await waiting.applyBatch([rec('1')], []);
      holder = await openSqliteHandle(path);
      holder.exec('BEGIN IMMEDIATE');
      holder.prepare(`INSERT INTO papers(id, title) VALUES ('held', 'held')`).run();
      const error = await waiting.integrityCheck().then(
        () => expect.unreachable('expected the check to reject'),
        (err: unknown) => err,
      );
      expect(error).not.toBeInstanceOf(McpError);
      expect(error).toMatchObject({ code: 'SQLITE_BUSY' });
    } finally {
      holder?.exec('ROLLBACK');
      holder?.close();
      await waiting.close();
    }
  });
});

/**
 * A store written without `fts` and reopened with it, and one an earlier
 * version gave the FTS index while it held rows. Each opens pending, its index
 * empty and its sync triggers absent, until a sync's first commit builds the
 * index from every row and creates the triggers.
 */
describe('sqliteMirrorStore adopting fts on a populated table', () => {
  const ROWS = [
    rec('1', { title: 'quasar survey' }),
    rec('2', { title: 'pulsar timing' }),
    rec('3', { title: null, abstract: null }),
  ];
  const PENDING_STATE = { fts: true, indexed: 0, triggers: {} };
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-adopt-test-'));
    path = join(dir, 'mirror.db');
    const unindexed = sqliteMirrorStore(specFor(path, { fts: [] }));
    await unindexed.applyBatch(ROWS, []);
    await unindexed.close();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const matchIds = async (store: MirrorStore, match: string): Promise<unknown[]> =>
    (await store.query({ match, limit: 10, offset: 0 })).rows.map((r) => r.id);

  it('opens with papers_fts created and empty and no sync triggers, running a migration that updates rows in that version', async () => {
    const store = sqliteMirrorStore(
      specFor(path, {
        version: 2,
        migrations: [{ version: 2, up: (h) => h.exec(`UPDATE papers SET updated = '2025-01-01'`) }],
      }),
    );
    try {
      expect((await store.getByIds(['1', '2'])).map((r) => r.updated)).toEqual([
        '2025-01-01',
        '2025-01-01',
      ]);
    } finally {
      await store.close();
    }
    expect(await ftsStateAt(path)).toEqual(PENDING_STATE);
  });

  it('applies upserts and tombstones of existing rows before the next sync, rejects match as fts_rebuild_pending, and answers every other read', async () => {
    const store = sqliteMirrorStore(specFor(path));
    try {
      await store.applyBatch([rec('1', { title: 'quasar census' }), rec('4')], ['2']);
      const error = await store.query({ match: 'quasar', limit: 10, offset: 0 }).then(
        () => expect.unreachable('expected the match to reject'),
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject(FTS_REBUILD_PENDING);
      // The store's hint is a default a tool that declares the reason replaces (#637).
      expect(isDefaultRecovery((error as McpError).data?.recovery)).toBe(true);
      expect((await store.query({ limit: 10, offset: 0 })).rows.map((r) => r.id)).toEqual([
        '1',
        '3',
        '4',
      ]);
      expect(
        await store.query({
          filters: [{ column: 'title', op: 'eq', value: 'quasar census' }],
          limit: 10,
          offset: 0,
        }),
      ).toEqual({ rows: [rec('1', { title: 'quasar census' })], total: 1 });
      expect((await store.getByIds(['1', '2', '4'])).map((r) => r.id)).toEqual(['1', '4']);
      expect(await store.count()).toBe(3);
    } finally {
      await store.close();
    }
    expect(await ftsStateAt(path)).toEqual(PENDING_STATE);
  });

  it('stays pending through processes that open it, read, and close it', async () => {
    for (const _process of [1, 2]) {
      const store = sqliteMirrorStore(specFor(path));
      try {
        expect(await store.count()).toBe(3);
        expect(await store.readState()).toEqual({ status: 'pending' });
        await store.integrityCheck();
        await expect(store.query({ match: 'quasar', limit: 10, offset: 0 })).rejects.toMatchObject(
          FTS_REBUILD_PENDING,
        );
      } finally {
        await store.close();
      }
      expect(await ftsStateAt(path)).toEqual(PENDING_STATE);
    }
  });

  it.each<[string, (store: MirrorStore) => Promise<void>]>([
    ['sync lease commit', commitSyncState],
    ['writeState', (store) => store.writeState({ status: 'in_progress', mode: 'refresh' })],
  ])(
    'builds the index and its triggers in the next %s, after which every row matches and upserts and tombstones keep the content check passing',
    async (_label, commit) => {
      const store = sqliteMirrorStore(specFor(path));
      try {
        await commit(store);
        expect(await ftsStateAt(path)).toEqual({
          fts: true,
          indexed: 3,
          triggers: CURRENT_TRIGGERS,
        });
        expect(await matchIds(store, 'quasar')).toEqual(['1']);
        expect(await matchIds(store, 'pulsar')).toEqual(['2']);

        await store.applyBatch([rec('1', { title: 'nebula census' })], ['2']);
        expect(await matchIds(store, 'nebula')).toEqual(['1']);
        expect(await matchIds(store, 'quasar OR pulsar')).toEqual([]);
        expect(ftsContentCheckError(await store.raw())).toBeUndefined();
      } finally {
        await store.close();
      }
    },
  );

  /**
   * A table emptied while its index was pending no longer reads as pending,
   * yet it still has no triggers: the commit creates them, so the rows the
   * sync writes after it are indexed.
   */
  it.each<[string, (store: MirrorStore) => Promise<void>]>([
    ['sync lease commit', commitSyncState],
    ['writeState', (store) => store.writeState({ status: 'in_progress', mode: 'refresh' })],
  ])(
    'creates the triggers in the next %s when a migration emptied the pending table, so later rows match',
    async (_label, commit) => {
      const store = sqliteMirrorStore(
        specFor(path, {
          version: 2,
          migrations: [{ version: 2, up: (h) => h.exec(`DELETE FROM papers`) }],
        }),
      );
      try {
        expect(await store.count()).toBe(0);
        expect(await ftsStateAt(path)).toEqual(PENDING_STATE);

        await commit(store);
        expect(await ftsStateAt(path)).toEqual({
          fts: true,
          indexed: 0,
          triggers: CURRENT_TRIGGERS,
        });
        await store.applyBatch([rec('4', { title: 'quasar census' })], []);
        expect(await matchIds(store, 'quasar')).toEqual(['4']);
        expect(ftsContentCheckError(await store.raw())).toBeUndefined();
      } finally {
        await store.close();
      }
    },
  );

  it('builds nothing in a commit whose lease no longer holds', async () => {
    const store = sqliteMirrorStore(specFor(path));
    try {
      const stale = { owner: 'stale', generation: 99, ttlMs: 60_000 };
      await expect(store.syncLease!.commit(stale, { status: 'in_progress' })).resolves.toBe(false);
      expect(await ftsStateAt(path)).toEqual(PENDING_STATE);
    } finally {
      await store.close();
    }
  });

  it('opens a store an earlier version gave the FTS index and triggers while it held rows as pending, dropping its triggers, and the next commit builds the index', async () => {
    await execAt(path, EARLIER_FTS_DDL);
    expect((await ftsStateAt(path)).triggers).toEqual({
      papers_ad: expect.any(String),
      papers_ai: expect.any(String),
      papers_au: UNGUARDED_PAPERS_AU,
    });

    const store = sqliteMirrorStore(specFor(path));
    try {
      await store.applyBatch([rec('1', { title: 'quasar census' })], ['2']);
      await expect(store.query({ match: 'quasar', limit: 10, offset: 0 })).rejects.toMatchObject(
        FTS_REBUILD_PENDING,
      );
      expect(await ftsStateAt(path)).toEqual(PENDING_STATE);

      await commitSyncState(store);
      expect(await ftsStateAt(path)).toEqual({ fts: true, indexed: 2, triggers: CURRENT_TRIGGERS });
      expect(await matchIds(store, 'census')).toEqual(['1']);
      expect(ftsContentCheckError(await store.raw())).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it.each<[string, () => Promise<string>]>([
    ['a new store', async () => join(dir, 'new.db')],
    [
      'a table that is empty when fts arrives',
      async () => {
        const empty = join(dir, 'empty.db');
        const unindexed = sqliteMirrorStore(specFor(empty, { fts: [] }));
        await unindexed.count();
        await unindexed.close();
        return empty;
      },
    ],
  ])('creates the FTS index and its triggers at open for %s', async (_label, pathOf) => {
    const target = await pathOf();
    const store = sqliteMirrorStore(specFor(target));
    try {
      await store.count();
      expect(await ftsStateAt(target)).toEqual({
        fts: true,
        indexed: 0,
        triggers: CURRENT_TRIGGERS,
      });
      await store.applyBatch([rec('1', { title: 'quasar survey' })], []);
      expect(await matchIds(store, 'quasar')).toEqual(['1']);
    } finally {
      await store.close();
    }
  });

  it("replaces an existing store's unguarded update trigger with the guarded one on its next open", async () => {
    const earlier = join(dir, 'earlier.db');
    await writeEarlierIndexedStore(earlier);
    expect((await ftsStateAt(earlier)).triggers.papers_au).toBe(UNGUARDED_PAPERS_AU);

    const store = sqliteMirrorStore(specFor(earlier));
    try {
      expect(await matchIds(store, 'quasar')).toEqual(['1']);
      expect(await ftsStateAt(earlier)).toEqual({
        fts: true,
        indexed: 3,
        triggers: CURRENT_TRIGGERS,
      });
      await store.applyBatch([rec('1', { title: 'nebula census' })], []);
      expect(await matchIds(store, 'nebula')).toEqual(['1']);
      expect(ftsContentCheckError(await store.raw())).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});

/**
 * Writes `specFor(path)`'s store as versions before the update trigger's guard
 * left it: the FTS index and its three sync triggers from
 * {@link EARLIER_FTS_DDL}, then three rows those triggers indexed.
 */
async function writeEarlierIndexedStore(path: string): Promise<void> {
  const unindexed = sqliteMirrorStore(specFor(path, { fts: [] }));
  await unindexed.count();
  (await unindexed.raw()).exec(EARLIER_FTS_DDL);
  await unindexed.applyBatch(
    [rec('1', { title: 'quasar survey' }), rec('2', { title: 'pulsar timing' }), rec('3')],
    [],
  );
  await unindexed.close();
}

/**
 * The update trigger re-indexes a row only when its rowid or the text of an
 * FTS column changes, and otherwise writes nothing to the index; every change
 * it does make keeps FTS5's content check passing.
 */
describe('sqliteMirrorStore FTS update trigger', () => {
  let dir: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-fts-trigger-test-'));
    store = sqliteMirrorStore(specFor(join(dir, 'mirror.db')));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const matchIds = async (target: MirrorStore, match: string): Promise<unknown[]> =>
    (await target.query({ match, limit: 10, offset: 0 })).rows.map((r) => r.id);

  /** Every block of `papers_fts_data`, and how many rows the connection's statements have changed so far. */
  function indexWrites(handle: SqliteHandle) {
    return {
      data: handle.prepare(`SELECT id, hex(block) AS block FROM papers_fts_data ORDER BY id`).all(),
      changes: handle.prepare<{ n: number }>('SELECT total_changes() AS n').get()?.n ?? 0,
    };
  }

  /** Rows with distinct indexed text, some with a NULL abstract and some with both FTS columns NULL. */
  const CORPUS = Array.from({ length: 200 }, (_, i) =>
    rec(`r${i}`, {
      title: i % 50 === 0 ? null : `title word${i % 97} alpha${i}`,
      abstract: i % 3 === 0 ? null : `abstract beta${i}`,
    }),
  );

  it.each<[string, (row: MirrorRow) => MirrorRow]>([
    ['identical records', (row) => row],
    [
      'records that change only non-FTS columns',
      (row) => ({ ...row, category: 'astro-ph', updated: '2025-06-01', year: 2025 }),
    ],
  ])(
    'leaves papers_fts_data as it was and changes one row per record when re-upserting %s',
    async (_label, change) => {
      await store.applyBatch(CORPUS, []);
      const handle = await store.raw();
      const before = indexWrites(handle);
      await store.applyBatch(CORPUS.map(change), []);
      const after = indexWrites(handle);
      expect(after.data).toEqual(before.data);
      expect(after.changes - before.changes).toBe(CORPUS.length);
      expect(ftsContentCheckError(handle)).toBeUndefined();
    },
  );

  it.each<[string, MirrorRow, MirrorRow]>([
    ['NULL to text and back', rec('1', { title: null }), rec('1', { title: 'quasar survey' })],
    [
      'a title change while abstract is NULL, and back',
      rec('1', { title: 'quasar survey', abstract: null }),
      rec('1', { title: 'pulsar timing', abstract: null }),
    ],
    [
      'an abstract change while title is NULL, and back',
      rec('1', { title: null, abstract: 'quasar survey' }),
      rec('1', { title: null, abstract: 'pulsar timing' }),
    ],
    [
      'a row whose FTS columns are all NULL becoming text, and back',
      rec('1', { title: null, abstract: null }),
      rec('1', { title: 'quasar', abstract: 'pulsar' }),
    ],
  ])('keeps the content check passing through %s', async (_label, first, second) => {
    await store.applyBatch([first, rec('2', { title: 'nebula catalog' })], []);
    const handle = await store.raw();
    for (const row of [second, first]) {
      await store.applyBatch([row], []);
      expect(ftsContentCheckError(handle)).toBeUndefined();
    }
  });

  it('keeps the content check passing through a rowid change made through raw()', async () => {
    await store.applyBatch([rec('1', { title: 'quasar survey' }), rec('2')], []);
    const handle = await store.raw();
    handle.prepare(`UPDATE papers SET rowid = 100 WHERE id = '1'`).run();
    expect(ftsContentCheckError(handle)).toBeUndefined();
    expect(await matchIds(store, 'quasar')).toEqual(['1']);
  });

  it('keeps the content check passing when an untyped column holding an integer takes the same number as REAL', async () => {
    const notes = sqliteMirrorStore({
      path: join(dir, 'untyped.db'),
      table: 'notes',
      primaryKey: 'id',
      columns: { id: 'TEXT', body: '' },
      fts: ['body'],
    });
    try {
      await notes.applyBatch([{ id: '1', body: 1 }], []);
      const handle = await notes.raw();
      handle.exec(`UPDATE notes SET body = 1.0 WHERE id = '1'`);
      expect(handle.prepare(`SELECT typeof(body) AS t FROM notes`).get()).toEqual({ t: 'real' });
      expect(ftsContentCheckError(handle, 'notes_fts')).toBeUndefined();
    } finally {
      await notes.close();
    }
  });

  it('keeps the content check passing through a case-only change in a COLLATE NOCASE column under a case-sensitive trigram tokenizer', async () => {
    const notes = sqliteMirrorStore({
      path: join(dir, 'nocase.db'),
      table: 'notes',
      primaryKey: 'id',
      columns: { id: 'TEXT', title: 'TEXT COLLATE NOCASE' },
      fts: ['title'],
      ftsTokenizer: 'trigram case_sensitive 1',
    });
    try {
      await notes.applyBatch([{ id: '1', title: 'Quasar' }], []);
      await notes.applyBatch([{ id: '1', title: 'QUASAR' }], []);
      expect(ftsContentCheckError(await notes.raw(), 'notes_fts')).toBeUndefined();
      expect(await matchIds(notes, 'QUASAR')).toEqual(['1']);
      expect(await matchIds(notes, 'Quasar')).toEqual([]);
    } finally {
      await notes.close();
    }
  });

  it('indexes a row whose FTS columns are all NULL', async () => {
    await store.applyBatch([rec('1', { title: null, abstract: null }), rec('2')], []);
    const handle = await store.raw();
    expect(handle.prepare(`SELECT COUNT(*) AS n FROM papers_fts_docsize`).get()).toEqual({ n: 2 });
    expect(ftsContentCheckError(handle)).toBeUndefined();
  });
});

/**
 * Values outside `SqlValue` reach the store from unvalidated JSON and source
 * code. Each kind binds the same on both runtimes or is refused naming where
 * it sat; the handle's own mapping is covered in `handle.test.ts`.
 */
describe('sqliteMirrorStore value binding', () => {
  let dir: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-store-binding-test-'));
    store = sqliteMirrorStore({
      path: join(dir, 'binding.db'),
      table: 'items',
      primaryKey: 'id',
      columns: { id: 'TEXT', flag: 'INTEGER', note: 'TEXT', n: 'INTEGER', extra: '' },
      fts: ['note'],
    });
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Each column of row `id` as text, with its SQLite storage class. */
  async function stored(id: string): Promise<unknown> {
    const handle = await store.raw();
    return handle
      .prepare(
        `SELECT CAST(flag AS TEXT) AS flag, typeof(flag) AS flagType,
                CAST(note AS TEXT) AS note, typeof(note) AS noteType,
                CAST(n AS TEXT) AS n, typeof(n) AS nType,
                hex(extra) AS extra, typeof(extra) AS extraType
         FROM items WHERE id = ?`,
      )
      .get(id);
  }

  /** Ids of the rows `filter` matches. */
  async function matching(filter: QueryFilter): Promise<unknown[]> {
    return (await store.query({ filters: [filter], limit: 10, offset: 0 })).rows.map((r) => r.id);
  }

  const validation = (field: string, kind: string) => ({
    code: JsonRpcErrorCode.ValidationError,
    message: `Mirror ${field} is ${kind}; it must be a string, a number, or null.`,
    data: { field },
  });

  it('stores a boolean from parsed JSON as the integer 1 or 0, and as the text 1 or 0 in a TEXT column', async () => {
    await store.applyBatch(
      JSON.parse(
        '[{"id":"a","flag":true,"note":true},{"id":"b","flag":false,"note":false}]',
      ) as MirrorRow[],
      [],
    );
    expect(await store.getByIds(['a', 'b'])).toEqual([
      { id: 'a', flag: 1, note: '1', n: null, extra: null },
      { id: 'b', flag: 0, note: '0', n: null, extra: null },
    ]);
  });

  it('binds true as the integer 1 as a filter value, a raw() parameter, and a tombstone', async () => {
    await store.applyBatch(
      [
        { id: '1', flag: 1 },
        { id: '2', flag: 0 },
      ],
      [],
    );
    const flagged = await store.query({
      filters: [{ column: 'flag', op: 'eq', value: untyped(true) }],
      limit: 10,
      offset: 0,
    });
    expect(flagged.rows.map((r) => r.id)).toEqual(['1']);

    const handle = await store.raw();
    expect(
      handle.prepare('SELECT v, typeof(v) AS ty FROM (SELECT ? AS v)').get(untyped(true)),
    ).toEqual({ v: 1, ty: 'integer' });

    // The TEXT key compares the integer 1 as the text '1'.
    await store.applyBatch([], [untyped(true)]);
    expect((await store.getByIds(['1', '2'])).map((r) => r.id)).toEqual(['2']);
  });

  it.each([
    ['above', 2n ** 63n],
    ['below', -(2n ** 63n) - 1n],
  ])(
    'rejects a bigint %s the signed 64-bit range in a record, a tombstone, and a raw() parameter',
    async (_side, value) => {
      await store.applyBatch([{ id: 'kept', n: 1 }], []);
      const bigintParameter = (parameter: number) => ({
        code: JsonRpcErrorCode.ValidationError,
        data: { parameter },
      });

      // `n` is the fourth column the upsert binds.
      await expect(store.applyBatch([{ id: 'big', n: untyped(value) }], [])).rejects.toMatchObject(
        bigintParameter(4),
      );
      await expect(store.applyBatch([], [untyped(value)])).rejects.toMatchObject(
        bigintParameter(1),
      );
      const handle = await store.raw();
      expect(() => handle.prepare('SELECT ? AS v').get(untyped(value))).toThrowError(
        expect.objectContaining(bigintParameter(1)),
      );
      expect((await store.getByIds(['kept', 'big'])).map((r) => r.id)).toEqual(['kept']);
    },
  );

  it('stores a safe integer as its digits in a TEXT column and as an integer in an untyped one, so a filter of its text or its number matches', async () => {
    await store.applyBatch([{ id: 'a', note: 2024, extra: 5 }], []);
    expect(await stored('a')).toMatchObject({
      note: '2024',
      noteType: 'text',
      extraType: 'integer',
    });

    expect(await matching({ column: 'note', op: 'eq', value: '2024' })).toEqual(['a']);
    expect(await matching({ column: 'note', op: 'eq', value: 2024 })).toEqual(['a']);
    expect(await matching({ column: 'note', op: 'in', value: [2024] })).toEqual(['a']);
    // The FTS index holds the token 2024 alone, with no fractional part.
    expect((await store.query({ match: '0', limit: 10, offset: 0 })).total).toBe(0);
  });

  it('binds a safe integer as an integer in raw() SQL, so integer arithmetic applies', async () => {
    const handle = await store.raw();
    expect(handle.prepare('SELECT ? / 2 AS v, typeof(?) AS t').get(5, 5)).toEqual({
      v: 2,
      t: 'integer',
    });
  });

  it('stores both signed 64-bit bounds and a small bigint in a record as integers', async () => {
    await store.applyBatch(
      [
        { id: 'max', n: untyped(2n ** 63n - 1n) },
        { id: 'min', n: untyped(-(2n ** 63n)) },
        { id: 'five', n: untyped(5n) },
      ],
      [],
    );
    expect(await stored('max')).toMatchObject({ n: '9223372036854775807', nType: 'integer' });
    expect(await stored('min')).toMatchObject({ n: '-9223372036854775808', nType: 'integer' });
    expect(await stored('five')).toMatchObject({ n: '5', nType: 'integer' });
  });

  it('rejects a record passed as a tombstone and keeps the row it named', async () => {
    await store.applyBatch([{ id: 'a', note: 'kept' }], []);
    await expect(store.applyBatch([], [untyped({ id: 'a' })])).rejects.toMatchObject(
      validation('tombstones[0]', 'an object'),
    );
    expect(await store.getByIds(['a'])).toEqual([
      { id: 'a', flag: null, note: 'kept', n: null, extra: null },
    ]);
  });

  it.each([
    ['an object', { token: 'secret-value-1' }],
    ['an array', ['secret-value-1']],
    ['a Date', new Date('2031-02-03T04:05:06.000Z')],
    ['a function', () => 'secret-value-1'],
    ['a symbol', Symbol('secret-value-1')],
  ])(
    'rejects %s as a record value, naming its column without echoing it, and writes nothing of the batch',
    async (kind, value) => {
      const error = await store
        .applyBatch(
          [
            { id: 'first', note: 'fine' },
            { id: 'second', note: untyped(value) },
          ],
          [],
        )
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      expect(error).toMatchObject(validation('records[1].note', kind));
      const surface = JSON.stringify({
        message: (error as McpError).message,
        data: (error as McpError).data,
      });
      expect(surface).not.toContain('secret-value-1');
      expect(surface).not.toContain('2031');
      expect(await store.count()).toBe(0);
    },
  );

  it('rejects an object as a getByIds id, a filter value, an in-list element, and a match, naming each', async () => {
    await expect(store.getByIds(['a', untyped({ id: 'a' })])).rejects.toMatchObject(
      validation('ids[1]', 'an object'),
    );
    await expect(
      store.query({
        filters: [{ column: 'flag', op: 'eq', value: untyped({ flag: 1 }) }],
        limit: 1,
        offset: 0,
      }),
    ).rejects.toMatchObject(validation('filters[0].value', 'an object'));
    await expect(
      store.query({
        filters: [
          { column: 'note', op: 'eq', value: 'x' },
          { column: 'flag', op: 'in', value: [1, untyped([2])] },
        ],
        limit: 1,
        offset: 0,
      }),
    ).rejects.toMatchObject(validation('filters[1].value[1]', 'an array'));
    await expect(
      store.query({ match: untyped({ q: 'x' }), limit: 1, offset: 0 }),
    ).rejects.toMatchObject(validation('match', 'an object'));
  });

  it.each([
    ['a function', () => 'x'],
    ['a symbol', Symbol('x')],
  ])(
    'rejects %s as a tombstone, a getByIds id, a filter value, an in-list element, and a match, naming each',
    async (kind, value) => {
      await expect(store.applyBatch([], [untyped(value)])).rejects.toMatchObject(
        validation('tombstones[0]', kind),
      );
      await expect(store.getByIds(['a', untyped(value)])).rejects.toMatchObject(
        validation('ids[1]', kind),
      );
      await expect(
        store.query({
          filters: [{ column: 'flag', op: 'eq', value: untyped(value) }],
          limit: 1,
          offset: 0,
        }),
      ).rejects.toMatchObject(validation('filters[0].value', kind));
      await expect(
        store.query({
          filters: [
            { column: 'note', op: 'eq', value: 'x' },
            { column: 'flag', op: 'in', value: [1, untyped(value)] },
          ],
          limit: 1,
          offset: 0,
        }),
      ).rejects.toMatchObject(validation('filters[1].value[1]', kind));
      await expect(
        store.query({ match: untyped(value), limit: 1, offset: 0 }),
      ).rejects.toMatchObject(validation('match', kind));
    },
  );

  it.each<[string, () => unknown]>([
    ['an ArrayBuffer', () => new Uint8Array([1, 2]).buffer],
    [
      'a SharedArrayBuffer',
      () => {
        const shared = new SharedArrayBuffer(2);
        new Uint8Array(shared).set([1, 2]);
        return shared;
      },
    ],
    [
      'a DataView with a byte offset',
      () => new DataView(new Uint8Array([9, 1, 2, 9]).buffer, 1, 2),
    ],
    ['a Uint16Array', () => new Uint16Array(new Uint8Array([1, 2]).buffer)],
    ['a Buffer', () => Buffer.from([1, 2])],
  ])(
    'stores %s as a blob of the bytes it views as a record field, and matches it as a filter value',
    async (_label, bytes) => {
      await store.applyBatch(
        [
          { id: 'a', extra: untyped(bytes()) },
          { id: 'b', extra: 'other' },
        ],
        [],
      );
      expect(await stored('a')).toMatchObject({ extra: '0102', extraType: 'blob' });

      expect(await matching({ column: 'extra', op: 'eq', value: untyped(bytes()) })).toEqual(['a']);
      expect(await matching({ column: 'extra', op: 'in', value: [untyped(bytes())] })).toEqual([
        'a',
      ]);
    },
  );

  it('stores undefined and NaN as NULL and a Uint8Array as a blob', async () => {
    await store.applyBatch(
      [
        {
          id: 'a',
          flag: Number.NaN,
          n: untyped(undefined),
          extra: untyped(new Uint8Array([1, 2])),
        },
      ],
      [],
    );
    expect(await stored('a')).toEqual({
      flag: null,
      flagType: 'null',
      note: null,
      noteType: 'null',
      n: null,
      nType: 'null',
      extra: '0102',
      extraType: 'blob',
    });
  });
});

/**
 * A record supplies a column only through its own property: a declared column
 * it does not own stores NULL, whatever the column is named, so a name it
 * inherits from `Object.prototype` or a class never poses as its data.
 */
describe('sqliteMirrorStore record fields', () => {
  /** Every function-valued `Object.prototype` member whose name is a valid column identifier. */
  const PROTOTYPE_NAMES = [
    'constructor',
    'toString',
    'toLocaleString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ] as const;

  let dir: string;
  const stores: MirrorStore[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-store-fields-test-'));
  });
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((s) => s.close()));
    await rm(dir, { recursive: true, force: true });
  });

  function storeWith(columns: Record<string, string>): MirrorStore {
    const created = sqliteMirrorStore({
      path: join(dir, `fields-${stores.length}.db`),
      table: 'items',
      primaryKey: 'id',
      columns,
    });
    stores.push(created);
    return created;
  }

  /** `column` of row `id` as raw SQL reads it: its storage class and value. */
  async function storedColumn(s: MirrorStore, column: string, id: string): Promise<unknown> {
    return (await s.raw())
      .prepare(`SELECT typeof(${column}) AS type, ${column} AS value FROM items WHERE id = ?`)
      .get(id);
  }

  it('covers every function-valued Object.prototype member a column can be named after', () => {
    const prototype = Object.prototype as unknown as Record<string, unknown>;
    const names = Object.getOwnPropertyNames(prototype).filter(
      (name) => typeof prototype[name] === 'function' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
    );
    expect(names.sort()).toEqual([...PROTOTYPE_NAMES].sort());
  });

  it.each(PROTOTYPE_NAMES)(
    'stores NULL in a column named %s for a record that omits it, and the value a record supplies',
    async (name) => {
      const s = storeWith({ id: 'TEXT', [name]: 'TEXT' });
      await s.applyBatch([{ id: 'omits' }, { id: 'supplies', [name]: 'Ferrari' }], []);
      expect(await storedColumn(s, name, 'omits')).toEqual({ type: 'null', value: null });
      const rows = await s.getByIds(['omits', 'supplies']);
      expect(rows.map((row) => Object.entries(row))).toEqual([
        [
          ['id', 'omits'],
          [name, null],
        ],
        [
          ['id', 'supplies'],
          [name, 'Ferrari'],
        ],
      ]);
    },
  );

  it('stores NULL in each such column for a record a runSync page commits without it', async () => {
    const s = storeWith({
      id: 'TEXT',
      ...Object.fromEntries(PROTOTYPE_NAMES.map((name) => [name, 'TEXT'])),
    });
    const mirror = defineMirror({
      name: 'fields',
      logger: {},
      store: s,
      async *sync(): AsyncGenerator<SyncPage> {
        yield { records: [{ id: 'omits' }, { id: 'supplies', constructor: 'Ferrari' }] };
      },
    });
    await expect(mirror.runSync({ mode: 'init' })).resolves.toMatchObject({
      recordsApplied: 2,
      total: 2,
    });
    const [omits, supplies] = await s.getByIds(['omits', 'supplies']);
    expect(Object.entries(omits ?? {})).toEqual([
      ['id', 'omits'],
      ...PROTOTYPE_NAMES.map((name) => [name, null]),
    ]);
    expect(Object.entries(supplies ?? {})).toEqual([
      ['id', 'supplies'],
      ...PROTOTYPE_NAMES.map((name) => [name, name === 'constructor' ? 'Ferrari' : null]),
    ]);
  });

  it("reads an own getter, and stores NULL for a column a record omits or only inherits from its class's prototype", async () => {
    const s = storeWith({ id: 'TEXT', title: 'TEXT' });
    const ownGetter = Object.defineProperty({ id: 'own' }, 'title', {
      enumerable: true,
      get: () => 'from-own-getter',
    });
    const nullPrototype = Object.assign(Object.create(null) as MirrorRow, { id: 'bare' });
    class Inherited {
      id = 'inherited';
      get title(): string {
        return 'from-class-getter';
      }
    }
    await s.applyBatch([ownGetter, nullPrototype, untyped(new Inherited()), { id: 'plain' }], []);
    const titles = await Promise.all(
      ['own', 'bare', 'inherited', 'plain'].map((id) => storedColumn(s, 'title', id)),
    );
    expect(titles).toEqual([
      { type: 'text', value: 'from-own-getter' },
      { type: 'null', value: null },
      { type: 'null', value: null },
      { type: 'null', value: null },
    ]);
  });

  it('stores NULL in a __proto__ column, declared through JSON.parse, for a record that omits it', async () => {
    const s = storeWith(JSON.parse('{"id":"TEXT","__proto__":"TEXT"}') as Record<string, string>);
    await s.applyBatch(
      [{ id: 'omits' }, JSON.parse('{"id":"supplies","__proto__":"P"}') as MirrorRow],
      [],
    );
    expect(await storedColumn(s, '__proto__', 'omits')).toEqual({ type: 'null', value: null });
    expect(await storedColumn(s, '__proto__', 'supplies')).toEqual({ type: 'text', value: 'P' });
  });
});

/**
 * An `in` list binds as one parameter. It must match exactly the rows the same
 * list matches bound one parameter per value, which is how the raw handle binds
 * it here: on every column affinity, for every kind of value the store binds.
 */
describe('sqliteMirrorStore in filter', () => {
  let dir: string;
  let store: MirrorStore;

  /**
   * One column per SQLite affinity: TEXT, INTEGER, REAL, NUMERIC, BLOB, and
   * none, plus the two other spellings of REAL affinity (`FLOA`, `DOUB`).
   */
  const COLUMNS = ['t', 'i', 'r', 'nu', 'b', 'x', 'fl', 'db'] as const;
  type Column = (typeof COLUMNS)[number];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-store-in-test-'));
    store = sqliteMirrorStore({
      path: join(dir, 'in.db'),
      table: 'items',
      primaryKey: 'id',
      columns: {
        id: 'TEXT',
        t: 'TEXT',
        i: 'INTEGER',
        r: 'REAL',
        nu: 'NUMERIC',
        b: 'BLOB',
        x: '',
        fl: 'FLOAT',
        db: 'DOUBLE PRECISION',
      },
      indexes: [{ columns: ['t'] }, { columns: ['r'] }],
    });
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Ids of the rows an `in` filter on `column` matches, through the store. */
  async function matched(column: Column | 'id', value: unknown): Promise<unknown[]> {
    const { rows } = await store.query({
      filters: [{ column, op: 'in', value: untyped(value) }],
      sort: { column: 'id', direction: 'asc' },
      limit: 1_000,
      offset: 0,
    });
    return rows.map((r) => r.id);
  }

  /** Ids of the rows `column IN (?, …)` matches with each value its own parameter. */
  async function matchedPositionally(column: Column, values: unknown[]): Promise<unknown[]> {
    const handle = await store.raw();
    return handle
      .prepare<{ id: string }>(
        `SELECT id FROM items WHERE ${column} IN (${values.map(() => '?').join(', ')}) ORDER BY id`,
      )
      .all(...values.map(untyped))
      .map((r) => r.id);
  }

  /** Each value stored in every column of its own row. */
  const STORED: unknown[] = [
    '5',
    '05',
    '5.0',
    'abc',
    '2024',
    '1',
    '0',
    '0.0',
    'true',
    '9007199254740993',
    'x\ud800y',
    'a"b\\c\u0000d',
    5,
    5.5,
    2024,
    1,
    0,
    -0,
    0.1,
    2 ** 53,
    2 ** 53 + 2,
    1e21,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null,
    9007199254740993n,
    2n ** 63n - 1n,
    Uint8Array.of(0x35),
  ];

  async function seedEveryColumn(): Promise<void> {
    await store.applyBatch(
      STORED.map((value, k) => {
        const row: Record<string, unknown> = { id: `row${String(k).padStart(2, '0')}` };
        for (const column of COLUMNS) row[column] = value;
        return row as MirrorRow;
      }),
      [],
    );
  }

  it.each<[string, unknown[], boolean]>([
    ['a numeric string', ['5'], true],
    ['a zero-padded numeric string', ['05'], true],
    ['a numeric string past 2^53', ['9007199254740993'], true],
    ['a string with a lone surrogate', ['x\ud800y'], true],
    ['a string with a quote, a backslash, and a NUL', ['a"b\\c\u0000d'], true],
    ['plain text', ['abc'], true],
    ['null', [null], false],
    ['undefined', [undefined], false],
    ['NaN', [Number.NaN], false],
    ['true', [true], true],
    ['false', [false], true],
    ['a safe integer', [2024], true],
    ['zero', [0], true],
    ['negative zero', [-0], true],
    ['a fraction', [5.5], true],
    ['a fraction with no exact decimal form', [0.1], true],
    ['a whole number past 2^53', [2 ** 53], true],
    ['a number past the signed 64-bit range', [1e21], true],
    ['Infinity', [Number.POSITIVE_INFINITY], true],
    ['-Infinity', [Number.NEGATIVE_INFINITY], true],
    ['a small bigint', [5n], true],
    ['a bigint past 2^53', [9007199254740993n], true],
    ['the largest signed 64-bit bigint', [2n ** 63n - 1n], true],
    ['bytes', [Uint8Array.of(0x35)], true],
    ['a repeated value', [5, 5], true],
    ['an empty list', [], false],
    [
      'a mixed list',
      [5, -0, 2 ** 53, Number.POSITIVE_INFINITY, true, 'a"b\\c\u0000d', null, 5n, 5.5, '1'],
      true,
    ],
    ['a mixed list holding bytes', ['abc', Uint8Array.of(0x35), 5], true],
  ])(
    'matches the rows %s matches bound one parameter per value, in every column affinity',
    async (_label, list, matchesSome) => {
      await seedEveryColumn();
      const positional: Array<{ column: Column; ids: unknown[] }> = [];
      const oneParameter: Array<{ column: Column; ids: unknown[] }> = [];
      for (const column of COLUMNS) {
        positional.push({ column, ids: await matchedPositionally(column, list) });
        oneParameter.push({ column, ids: await matched(column, list) });
      }
      expect(positional.some(({ ids }) => ids.length > 0)).toBe(matchesSome);
      expect(oneParameter).toEqual(positional);
    },
  );

  it('matches the rows each value names, once each', async () => {
    await store.applyBatch(
      [
        { id: 'year', t: '2024', i: 2024 },
        { id: 'five', t: '5', i: 5 },
        { id: 'one', t: '1', i: 1 },
        { id: 'bytes', b: untyped(Uint8Array.of(1, 2)) },
        { id: 'empty', t: null, i: null, b: null },
      ],
      [],
    );
    expect(await matched('t', [2024])).toEqual(['year']);
    expect(await matched('i', ['05'])).toEqual(['five']);
    expect(await matched('i', [true])).toEqual(['one']);
    expect(await matched('t', [null])).toEqual([]);
    expect(await matched('i', [])).toEqual([]);
    await expect(
      store.query({ filters: [{ column: 'i', op: 'in', value: [5, 5] }], limit: 10, offset: 0 }),
    ).resolves.toEqual({
      rows: [{ id: 'five', t: '5', i: 5, r: null, nu: null, b: null, x: null, fl: null, db: null }],
      total: 1,
    });
    expect(await matched('b', [Uint8Array.of(1, 2)])).toEqual(['bytes']);
  });

  it("returns the page of an in list of 40,000 values, past the bound-parameter ceiling of the Node driver's SQLite", async () => {
    await store.applyBatch(
      [
        { id: 'first', t: 'k1' },
        { id: 'last', t: 'k39999' },
        { id: 'outside', t: 'k40000' },
      ],
      [],
    );
    const value = Array.from({ length: 40_000 }, (_, k) => `k${k}`);
    const result = await store.query({
      filters: [{ column: 't', op: 'in', value }],
      sort: { column: 'id', direction: 'asc' },
      limit: 1,
      offset: 1,
    });
    expect(result).toEqual({
      rows: [
        {
          id: 'last',
          t: 'k39999',
          i: null,
          r: null,
          nu: null,
          b: null,
          x: null,
          fl: null,
          db: null,
        },
      ],
      total: 2,
    });
  });

  it.each<[Column | 'id', SqlValue[], RegExp]>([
    ['t', ['a', 'b'], /^SEARCH items USING (?:COVERING )?INDEX items_t_idx \(t=\?\)$/],
    ['r', [1.5, 2], /^SEARCH items USING (?:COVERING )?INDEX items_r_idx \(r=\?\)$/],
    [
      'id',
      ['a', 'b'],
      /^SEARCH items USING (?:COVERING )?INDEX sqlite_autoindex_items_1 \(id=\?\)$/,
    ],
  ])(
    "searches the %s column's index for each value of an in list rather than scanning the table",
    async (column, value, search) => {
      const handle = await store.raw();
      const prepare = vi.spyOn(handle, 'prepare');
      let prepared: string[];
      try {
        await store.query({ filters: [{ column, op: 'in', value }], limit: 1_000, offset: 0 });
        prepared = prepare.mock.calls.map(([sql]) => sql);
      } finally {
        prepare.mockRestore();
      }
      const rowStatement = prepared.find((sql) => sql.startsWith('SELECT items.'));
      expect(rowStatement).toBeDefined();
      const plan = handle
        .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${rowStatement}`)
        .all(JSON.stringify(value), 1_000, 0)
        .map((step) => step.detail);
      expect(plan).toContainEqual(expect.stringMatching(search));
      expect(plan.filter((step) => /^SCAN items\b/.test(step))).toEqual([]);
    },
  );

  it.each([
    ['a constraint name', 'REAL CONSTRAINT r_any CHECK (r IS NOT NULL OR 1)'],
    ['a default', "REAL DEFAULT 'TEXT'"],
    ['a check', "REAL CHECK (typeof(r) <> 'noblob')"],
  ])(
    'compares an integer past 2^53 exactly on a REAL column whose declaration names another type in %s',
    async (_label, declaration) => {
      const real = sqliteMirrorStore({
        path: join(dir, 'real.db'),
        table: 'items',
        primaryKey: 'id',
        columns: { id: 'TEXT', r: declaration },
      });
      try {
        // Stored as the double 2^53, which no integer past it equals.
        await real.applyBatch([{ id: 'two53', r: 2 ** 53 }], []);
        const handle = await real.raw();
        for (const value of [9007199254740993n, '9007199254740993']) {
          const positional = handle
            .prepare<{ id: string }>('SELECT id FROM items WHERE r IN (?)')
            .all(untyped(value))
            .map((row) => row.id);
          const { rows } = await real.query({
            filters: [{ column: 'r', op: 'in', value: untyped([value]) }],
            limit: 10,
            offset: 0,
          });
          expect(positional).toEqual([]);
          expect(rows.map((row) => row.id)).toEqual(positional);
        }
      } finally {
        await real.close();
      }
    },
  );
});

/**
 * The store's sync lease, two store instances (separate connections) on one
 * file, with expiry driven by the faked clock.
 */
describe('sqliteMirrorStore sync lease', () => {
  const TTL_MS = 1_000;
  let dir: string;
  let holder: MirrorStore;
  let other: MirrorStore;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dir = await mkdtemp(join(tmpdir(), 'mirror-store-lease-test-'));
    holder = sqliteMirrorStore(specFor(join(dir, 'mirror.db')));
    other = sqliteMirrorStore(specFor(join(dir, 'mirror.db')));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all([holder.close(), other.close()]);
    await rm(dir, { recursive: true, force: true });
  });

  it('claims a free lease, refuses a second claim while it is live, and frees it on release', async () => {
    const lease = await holder.syncLease!.claim('holder', TTL_MS);
    expect(lease).toEqual({ owner: 'holder', generation: 1, ttlMs: TTL_MS });
    await expect(other.syncLease!.claim('other', TTL_MS)).resolves.toBeUndefined();

    await holder.syncLease!.release(lease!);
    await expect(other.syncLease!.claim('other', TTL_MS)).resolves.toEqual({
      owner: 'other',
      generation: 2,
      ttlMs: TTL_MS,
    });
  });

  it('keeps a lease live until its expiry and lets it be taken over from that instant, with the next generation', async () => {
    const lease = await holder.syncLease!.claim('holder', TTL_MS);
    vi.setSystemTime(Date.now() + TTL_MS - 1);
    await expect(other.syncLease!.claim('other', TTL_MS)).resolves.toBeUndefined();
    vi.setSystemTime(Date.now() + 1);
    const taken = await other.syncLease!.claim('other', TTL_MS);
    expect(taken).toEqual({ owner: 'other', generation: 2, ttlMs: TTL_MS });

    // The holder whose lease was taken over can no longer write, renew, or release.
    await expect(
      holder.syncLease!.commit(
        lease!,
        { status: 'in_progress', cursor: 'stale' },
        [rec('stale')],
        [],
      ),
    ).resolves.toBe(false);
    expect(await holder.getByIds(['stale'])).toEqual([]);
    expect(await holder.readState()).toEqual({ status: 'pending' });
    await expect(holder.syncLease!.renew(lease!)).resolves.toBe(false);
    await holder.syncLease!.release(lease!);
    await expect(other.syncLease!.renew(taken!)).resolves.toBe(true);
    await expect(holder.syncLease!.claim('third', TTL_MS)).resolves.toBeUndefined();
  });

  it('rolls back rows, tombstones and FTS when a page cannot save its cursor', async () => {
    const lease = (await holder.syncLease!.claim('holder', TTL_MS))!;
    const first = { status: 'in_progress' as const, cursor: 'c1' };
    const original = [rec('1', { title: 'original' }), rec('2')];
    await expect(holder.syncLease!.commit(lease, first, original)).resolves.toBe(true);
    const db = await holder.raw();
    db.exec(`CREATE TEMP TRIGGER refuse_cursor BEFORE UPDATE ON mirror_sync_state
             BEGIN SELECT RAISE(ABORT, 'cursor refused'); END`);
    const next = { ...first, cursor: 'c2' };
    const changes = [rec('1', { title: 'replacement' }), rec('3')];
    const write = () => holder.syncLease!.commit(lease, next, changes, ['2']);
    await expect(write()).rejects.toThrow('cursor refused');

    expect(await other.readState()).toEqual(first);
    expect(await other.getByIds(['1', '2', '3'])).toEqual(original);
    expect(await other.query({ match: 'original', limit: 1, offset: 0 })).toEqual({
      rows: [rec('1', { title: 'original' })],
      total: 1,
    });
    expect((await other.integrityCheck()).ok).toBe(true);

    db.exec('DROP TRIGGER refuse_cursor');
    await expect(write()).resolves.toBe(true);
    expect(await other.readState()).toEqual(next);
    expect(await other.getByIds(['1', '2', '3'])).toEqual(changes);
  });

  it('commits records, tombstones, and state together, and pushes the expiry out from the commit', async () => {
    const lease = (await holder.syncLease!.claim('holder', TTL_MS))!;
    const state = { status: 'in_progress' as const, cursor: 'c1', checkpoint: '2024-01-01' };
    await expect(holder.syncLease!.commit(lease, state, [rec('1'), rec('2')], [])).resolves.toBe(
      true,
    );
    await expect(
      holder.syncLease!.commit(lease, { ...state, cursor: 'c2' }, [], ['1']),
    ).resolves.toBe(true);
    expect((await holder.getByIds(['1', '2'])).map((r) => r.id)).toEqual(['2']);
    expect(await holder.readState()).toEqual({ ...state, cursor: 'c2' });

    // A state-only commit renews too: the expiry counts from the last commit.
    vi.setSystemTime(Date.now() + TTL_MS - 1);
    await expect(holder.syncLease!.commit(lease, { status: 'in_progress' })).resolves.toBe(true);
    vi.setSystemTime(Date.now() + TTL_MS - 1);
    await expect(other.syncLease!.claim('other', TTL_MS)).resolves.toBeUndefined();
    await expect(holder.syncLease!.renew(lease)).resolves.toBe(true);
    vi.setSystemTime(Date.now() + TTL_MS - 1);
    await expect(other.syncLease!.claim('other', TTL_MS)).resolves.toBeUndefined();
  });
});

describe('sqliteMirrorStore migrations', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-migrate-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const schemaVersion = async (store: MirrorStore): Promise<number> => {
    const handle = await store.raw();
    return (
      handle.prepare<{ v: number }>(`SELECT MAX(version) AS v FROM schema_version`).get()?.v ?? 0
    );
  };
  const migLogCount = async (store: MirrorStore): Promise<number> => {
    const handle = await store.raw();
    const exists = handle
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='mig_log'`,
      )
      .get();
    if ((exists?.n ?? 0) === 0) return -1; // table absent
    return handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM mig_log`).get()?.n ?? 0;
  };

  it('shares an open failure with lease claimants, finishes close and retries on the same store', async () => {
    const failure = new Error('migration interrupted');
    let attempts = 0;
    await using store = sqliteMirrorStore(
      specFor(join(dir, 'retry.db'), {
        version: 2,
        migrations: [
          {
            version: 2,
            up(handle) {
              handle.exec('CREATE TABLE migration_marker (id INTEGER)');
              if (++attempts === 1) throw failure;
            },
          },
        ],
      }),
    );
    const failed = { code: JsonRpcErrorCode.DatabaseError, cause: failure };
    await Promise.all([
      expect(store.count()).rejects.toMatchObject(failed),
      expect(store.syncLease!.claim('sync', 60_000)).rejects.toMatchObject(failed),
      expect(store.close()).resolves.toBeUndefined(),
    ]);
    expect(attempts).toBe(1);
    expect(await schemaVersion(store)).toBe(2);
    expect(attempts).toBe(2);
    await expect(store.syncLease!.claim('sync', 60_000)).resolves.toMatchObject({
      owner: 'sync',
      generation: 1,
    });
  });

  it('runs every migration in ascending order on a fresh database, then stamps the target', async () => {
    const path = join(dir, 'fresh.db');
    const ran: number[] = [];
    const store = sqliteMirrorStore(
      specFor(path, {
        version: 3,
        // Declared out of order: the runner sorts by version.
        migrations: [
          {
            version: 3,
            up: (h) => {
              ran.push(3);
              h.exec('INSERT INTO mig_log VALUES (3);');
            },
          },
          {
            version: 2,
            up: (h) => {
              ran.push(2);
              h.exec('CREATE TABLE mig_log(x); INSERT INTO mig_log VALUES (1);');
            },
          },
        ],
      }),
    );
    await store.count(); // trigger open
    expect(ran).toEqual([2, 3]);
    expect(await schemaVersion(store)).toBe(3);
    expect(await migLogCount(store)).toBe(2);
    await store.close();

    // Reopening at the same version must not re-run anything.
    const again = sqliteMirrorStore(specFor(path, { version: 3 }));
    await again.count();
    expect(await schemaVersion(again)).toBe(3);
    expect(await migLogCount(again)).toBe(2);
    await again.close();
  });

  it('stamps a fresh database at the spec version when no migrations are declared', async () => {
    const store = sqliteMirrorStore(specFor(join(dir, 'plain.db'), { version: 4 }));
    await store.count();
    expect(await schemaVersion(store)).toBe(4);
    expect(await migLogCount(store)).toBe(-1);
    await store.close();
  });

  it('leaves no version stamp for a migration that throws', async () => {
    const path = join(dir, 'failing.db');
    const failing = sqliteMirrorStore(
      specFor(path, {
        version: 2,
        migrations: [
          {
            version: 2,
            up: () => {
              throw new Error('migration exploded');
            },
          },
        ],
      }),
    );
    await expect(failing.count()).rejects.toThrow(/Failed to initialize mirror store/);
    await failing.close();

    // The failed open stamped nothing, so a working migration for the same
    // version still runs on the next open instead of being skipped as applied.
    const repaired = sqliteMirrorStore(
      specFor(path, {
        version: 2,
        migrations: [
          {
            version: 2,
            up: (h) => h.exec('CREATE TABLE mig_log(x); INSERT INTO mig_log VALUES (1);'),
          },
        ],
      }),
    );
    await repaired.count();
    expect(await schemaVersion(repaired)).toBe(2);
    expect(await migLogCount(repaired)).toBe(1);
    await repaired.close();
  });

  it('applies nothing of a migration whose multi-statement exec fails before its last statement', async () => {
    const path = join(dir, 'partial.db');
    const v1 = sqliteMirrorStore(specFor(path));
    await v1.count();
    await v1.close();

    const failing = sqliteMirrorStore(
      specFor(path, {
        version: 2,
        migrations: [
          {
            version: 2,
            up: (h) =>
              h.exec(
                'CREATE TABLE mig_log (x INTEGER PRIMARY KEY); INSERT INTO mig_log VALUES (1); INSERT INTO mig_log VALUES (1); CREATE TABLE never_created (x);',
              ),
          },
        ],
      }),
    );
    const error = await failing.count().catch((err: unknown) => err);
    await failing.close();

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
      cause: { code: expect.stringMatching(/^SQLITE_CONSTRAINT/) },
    });
    const handle = await openSqliteHandle(path);
    try {
      expect(
        handle.prepare<{ v: number }>(`SELECT MAX(version) AS v FROM schema_version`).get()?.v,
      ).toBe(1);
      expect(
        handle
          .prepare<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE name IN ('mig_log', 'never_created')`,
          )
          .all(),
      ).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it('names a store whose migration throws by its basename, with a recovery hint and no path (#635)', async () => {
    const failing = sqliteMirrorStore(
      specFor(join(dir, 'failing.db'), {
        version: 2,
        migrations: [
          {
            version: 2,
            up: () => {
              throw new Error('migration exploded');
            },
          },
        ],
      }),
    );

    const error = await failing.count().catch((err: unknown) => err);
    await failing.close();

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
      message: 'Failed to initialize mirror store "failing.db".',
      cause: { message: 'migration exploded' },
    });
    expect((error as McpError).message).not.toContain(dir);
    expect((error as McpError).data).toEqual({
      recovery: { hint: MIRROR_STORE_UNAVAILABLE_HINT },
    });
  });

  it('runs a pending migration once when upgrading an existing database', async () => {
    const path = join(dir, 'upgrade.db');
    const v1 = sqliteMirrorStore(specFor(path)); // version defaults to 1
    await v1.applyBatch([rec('1')], []);
    expect(await schemaVersion(v1)).toBe(1);
    await v1.close();

    const migration = {
      version: 2,
      up: (h: Awaited<ReturnType<MirrorStore['raw']>>) =>
        h.exec('CREATE TABLE mig_log(x); INSERT INTO mig_log VALUES (1);'),
    };

    const v2 = sqliteMirrorStore(specFor(path, { version: 2, migrations: [migration] }));
    await v2.count();
    expect(await schemaVersion(v2)).toBe(2);
    expect(await migLogCount(v2)).toBe(1);
    await v2.close();

    // Reopening at the same version must not re-run the migration.
    const again = sqliteMirrorStore(specFor(path, { version: 2, migrations: [migration] }));
    await again.count();
    expect(await migLogCount(again)).toBe(1);
    await again.close();
  });

  /** Adds `meta.etag`, a migration that fails if it runs a second time. */
  const addEtag = (h: SqliteHandle): void => {
    h.exec('CREATE TABLE meta (k TEXT)');
    h.exec('ALTER TABLE meta ADD COLUMN etag TEXT');
  };

  it.each([
    [
      'its up() throws after writing, a committed inner transaction included',
      (h: SqliteHandle) => {
        h.transaction(() => addEtag(h));
        throw new Error('migration exploded');
      },
    ],
    [
      'its version stamp is refused after up() returns',
      (h: SqliteHandle) => {
        addEtag(h);
        h.exec(
          "CREATE TRIGGER refuse_stamp BEFORE INSERT ON schema_version BEGIN SELECT RAISE(ABORT, 'stamp refused'); END",
        );
      },
    ],
  ])('applies nothing and keeps the stored version when %s', async (_label, up) => {
    const path = join(dir, 'atomic.db');
    const v1 = sqliteMirrorStore(specFor(path));
    await v1.count();
    await v1.close();

    const failing = sqliteMirrorStore(
      specFor(path, { version: 2, migrations: [{ version: 2, up }] }),
    );
    await expect(failing.count()).rejects.toMatchObject({ code: JsonRpcErrorCode.DatabaseError });
    await failing.close();

    const handle = await openSqliteHandle(path);
    try {
      expect(
        handle.prepare<{ v: number }>(`SELECT MAX(version) AS v FROM schema_version`).get()?.v,
      ).toBe(1);
      expect(
        handle
          .prepare<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE name IN ('meta', 'refuse_stamp')`,
          )
          .all(),
      ).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it('nests a handle.transaction() inside up() as a savepoint of the migration transaction', async () => {
    const store = sqliteMirrorStore(
      specFor(join(dir, 'nested.db'), {
        version: 2,
        migrations: [
          {
            version: 2,
            up: (h) => {
              h.exec('CREATE TABLE mig_log (x TEXT)');
              const insert = h.prepare('INSERT INTO mig_log (x) VALUES (?)');
              h.transaction(() => insert.run('kept'));
              expect(() =>
                h.transaction(() => {
                  insert.run('undone');
                  throw new Error('inner rollback');
                }),
              ).toThrow('inner rollback');
            },
          },
        ],
      }),
    );
    await store.count();
    const handle = await store.raw();
    expect(handle.prepare<{ x: string }>('SELECT x FROM mig_log').all()).toEqual([{ x: 'kept' }]);
    expect(await schemaVersion(store)).toBe(2);
    await store.close();
  });

  it("holds the store's write lock from a migration's version re-read through its up(), so no other opener can write in between", async () => {
    const path = join(dir, 'locked.db');
    const v1 = sqliteMirrorStore(specFor(path));
    await v1.count();
    await v1.close();

    // Another connection that fails at once rather than waiting on a lock.
    const other = await openSqliteHandle(path, { busyTimeoutMs: 0 });
    const writeLock: string[] = [];
    try {
      const store = sqliteMirrorStore(
        specFor(path, {
          version: 2,
          migrations: [
            {
              version: 2,
              up: () => {
                try {
                  other.exec('BEGIN IMMEDIATE');
                  other.exec('ROLLBACK');
                  writeLock.push('free');
                } catch (err) {
                  writeLock.push(String((err as { code?: unknown }).code));
                }
              },
            },
          ],
        }),
      );
      await store.count();
      expect(await schemaVersion(store)).toBe(2);
      await store.close();
    } finally {
      other.close();
    }
    expect(writeLock).toEqual(['SQLITE_BUSY']);
  });
});

/** The handle's Bun floor, seen from the store: the refusal reaches the caller as thrown. */
describe('sqliteMirrorStore on a Bun below the engines floor', () => {
  const versionsDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'versions',
  ) as PropertyDescriptor;
  const originalIsBun = runtimeCaps.isBun;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-bun-floor-test-'));
    Object.defineProperty(process, 'versions', {
      ...versionsDescriptor,
      value: { ...versionsDescriptor.value, bun: '1.4.3' },
    });
    runtimeCaps.isBun = true;
  });
  afterEach(async () => {
    Object.defineProperty(process, 'versions', versionsDescriptor);
    runtimeCaps.isBun = originalIsBun;
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects the first call with the ConfigurationError, unwrapped, and creates no file', async () => {
    const path = join(dir, 'store', 'records.db');
    const store = sqliteMirrorStore(specFor(path));

    const error = await store.count().catch((err: unknown) => err);
    await store.close();

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining(
        'needs Bun 1.4.4 or later, but this server is running Bun 1.4.3.',
      ),
      data: { reason: 'unsupported_bun_version' },
    });
    expect(existsSync(join(dir, 'store'))).toBe(false);
  });
});

/**
 * Two real processes on one store file, on this runtime's driver. The late
 * opener pauses after reading the stored version until the early opener's
 * open has finished, the window in which both read a version a migration
 * has not yet raised.
 */
describe('sqliteMirrorStore migrations across processes', () => {
  const PROCESS_TIMEOUT_MS = 60_000;
  let dir: string;
  let barriers: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-migrate-process-test-'));
    barriers = join(dir, 'barriers');
    await mkdir(barriers);
    path = join(dir, 'shared.db');
    // The store at version 1, declared as the child declares it.
    const v1 = sqliteMirrorStore({
      path,
      table: 'items',
      primaryKey: 'id',
      columns: { id: 'TEXT' },
    });
    await v1.count();
    await v1.close();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function inspect() {
    const handle = await openSqliteHandle(path);
    try {
      const has = (name: string) =>
        (handle
          .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?`)
          .get(name)?.n ?? 0) > 0;
      return {
        version: handle.prepare<{ v: number }>(`SELECT MAX(version) AS v FROM schema_version`).get()
          ?.v,
        migLog: has('mig_log')
          ? handle
              .prepare<{ version: number }>(`SELECT version FROM mig_log ORDER BY rowid`)
              .all()
              .map((r) => r.version)
          : null,
        etagColumns: has('meta')
          ? handle
              .prepare<{ name: string }>(`PRAGMA table_info(meta)`)
              .all()
              .filter((c) => c.name === 'etag').length
          : 0,
      };
    } finally {
      handle.close();
    }
  }

  it.each([
    ['log', { version: 2, migLog: [2], etagColumns: 0 }],
    ['add-column', { version: 2, migLog: null, etagColumns: 1 }],
  ] as const)(
    'applies a pending %s migration once when two processes open the store together',
    async (kind, after) => {
      const migrations = [{ kind, version: 2 }];
      const [late, early] = await Promise.all([
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 2,
          migrations,
          pauseAfterVersionRead: { signal: 'late-read', waitFor: 'early-open' },
        }),
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 2,
          migrations,
          startAfter: 'late-read',
          signalWhenOpen: 'early-open',
        }),
      ]);

      expect(early).toEqual({ ok: true, upCalls: 1 });
      expect(late).toEqual({ ok: true, upCalls: 0 });
      expect(await inspect()).toEqual(after);
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    'never lowers the version a newer opener stamped',
    async () => {
      const [older, newer] = await Promise.all([
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 2,
          migrations: [{ kind: 'log', version: 2 }],
          pauseAfterVersionRead: { signal: 'older-read', waitFor: 'newer-open' },
        }),
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 3,
          migrations: [
            { kind: 'log', version: 2 },
            { kind: 'log', version: 3 },
          ],
          startAfter: 'older-read',
          signalWhenOpen: 'newer-open',
        }),
      ]);

      expect(newer).toEqual({ ok: true, upCalls: 2 });
      expect(older).toEqual({ ok: true, upCalls: 0 });
      expect(await inspect()).toEqual({ version: 3, migLog: [2, 3], etagColumns: 0 });
    },
    PROCESS_TIMEOUT_MS,
  );
});

describe('sqliteMirrorStore sync state mode', () => {
  let dir: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-state-mode-test-'));
    store = sqliteMirrorStore(specFor(join(dir, 'mirror.db')));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips the mode through writeState, and a write without one clears it', async () => {
    const written = {
      status: 'in_progress' as const,
      mode: 'refresh' as const,
      cursor: 'tok-1',
      checkpoint: '2024-05-02',
    };
    await store.writeState(written);
    expect(await store.readState()).toEqual(written);

    await store.writeState({ status: 'error', cursor: 'tok-2', error: 'upstream failed' });
    expect(await store.readState()).toEqual({
      status: 'error',
      cursor: 'tok-2',
      error: 'upstream failed',
    });
  });

  it('round-trips the mode through a sync lease commit', async () => {
    const lease = (await store.syncLease!.claim('holder', 1_000))!;
    const committed = { status: 'in_progress' as const, mode: 'init' as const, cursor: 'c1' };
    await expect(store.syncLease!.commit(lease, committed, [rec('1')], [])).resolves.toBe(true);
    expect(await store.readState()).toEqual(committed);
    await store.syncLease!.release(lease);
  });
});

/** `mirror_sync_state` as stores created before sync state recorded its run's mode declared it. */
const SYNC_STATE_WITHOUT_MODE_DDL = `CREATE TABLE mirror_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL,
  cursor TEXT,
  checkpoint TEXT,
  started_at TEXT,
  completed_at TEXT,
  total INTEGER,
  error TEXT
);`;

/** The row a refresh that failed on top of a complete mirror left in such a store. */
const FAILED_REFRESH_STATE = {
  status: 'error',
  cursor: 'REFRESH-TOKEN',
  checkpoint: '2026-01-02',
  startedAt: '2026-01-02T00:00:00.000Z',
  completedAt: '2026-01-01T00:00:00.000Z',
  total: 1,
  error: 'upstream failed',
} as const;

/**
 * Writes the store `spec` declares as one created before sync state recorded
 * its run's mode: the state table as those stores declared it, holding
 * {@link FAILED_REFRESH_STATE}, every other table from the generated DDL (which
 * leaves an existing state table alone), and version 1 stamped.
 */
async function writeStoreWithoutMode(spec: SqliteMirrorStoreSpec): Promise<void> {
  const handle = await openSqliteHandle(spec.path);
  try {
    handle.exec(SYNC_STATE_WITHOUT_MODE_DDL);
    handle.exec(buildSchemaSql(spec));
    handle
      .prepare(`INSERT INTO schema_version (version, applied_at) VALUES (1, ?)`)
      .run('2026-01-01T00:00:00.000Z');
    const s = FAILED_REFRESH_STATE;
    handle
      .prepare(
        `UPDATE mirror_sync_state
         SET status = ?, cursor = ?, checkpoint = ?, started_at = ?, completed_at = ?, total = ?, error = ?
         WHERE id = 1`,
      )
      .run(s.status, s.cursor, s.checkpoint, s.startedAt, s.completedAt, s.total, s.error);
  } finally {
    handle.close();
  }
}

const syncStateColumns = (handle: SqliteHandle): string[] =>
  handle
    .prepare<{ name: string }>(`PRAGMA table_info(mirror_sync_state)`)
    .all()
    .map((c) => c.name);

describe('sqliteMirrorStore schema upgrade', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-upgrade-test-'));
    path = join(dir, 'older.db');
    await writeStoreWithoutMode(specFor(path));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('gives a store created without the mode column that column on open, once, keeping its state', async () => {
    const fresh = sqliteMirrorStore(specFor(join(dir, 'fresh.db')));
    const upgraded = sqliteMirrorStore(specFor(path));
    try {
      expect(await upgraded.readState()).toEqual(FAILED_REFRESH_STATE);
      const columns = syncStateColumns(await upgraded.raw());
      expect(columns.filter((name) => name === 'mode')).toEqual(['mode']);
      expect(columns).toEqual(syncStateColumns(await fresh.raw()));
      await upgraded.writeState({ status: 'in_progress', mode: 'refresh', cursor: 'c1' });
    } finally {
      await Promise.all([fresh.close(), upgraded.close()]);
    }

    // Opening it again finds the column and adds none.
    const reopened = sqliteMirrorStore(specFor(path));
    try {
      expect(await reopened.readState()).toEqual({
        status: 'in_progress',
        mode: 'refresh',
        cursor: 'c1',
        completedAt: FAILED_REFRESH_STATE.completedAt,
        total: FAILED_REFRESH_STATE.total,
      });
      expect(syncStateColumns(await reopened.raw()).filter((name) => name === 'mode')).toEqual([
        'mode',
      ]);
    } finally {
      await reopened.close();
    }
  });

  it.each([
    ['init', { mode: 'init', cursor: 'REFRESH-TOKEN', checkpoint: '2026-01-02' }],
    ['refresh', { mode: 'refresh', checkpoint: '2026-01-02' }],
  ] as const)(
    'hands a %s run what it received before the column existed: the error row reads as an init’s',
    async (mode, expected) => {
      const received: Array<Pick<SyncContext, 'checkpoint' | 'cursor' | 'mode'>> = [];
      const mirror = defineMirror({
        name: 'older',
        store: sqliteMirrorStore(specFor(path)),
        async *sync(ctx): AsyncGenerator<SyncPage> {
          received.push({ mode: ctx.mode, cursor: ctx.cursor, checkpoint: ctx.checkpoint });
          yield { records: [] };
        },
      });
      try {
        await mirror.runSync({ mode });
        expect(received).toEqual([expected]);
      } finally {
        await mirror.close();
      }
    },
  );
});

/**
 * Real processes opening one store created without the mode column, on this
 * runtime's driver.
 */
describe('sqliteMirrorStore schema upgrade across processes', () => {
  const PROCESS_TIMEOUT_MS = 60_000;
  const PROCESSES = 6;
  let dir: string;
  let barriers: string;
  let path: string;

  async function expectOneModeColumn(): Promise<void> {
    const handle = await openSqliteHandle(path);
    try {
      expect(syncStateColumns(handle).filter((name) => name === 'mode')).toEqual(['mode']);
      expect(handle.prepare('SELECT status, cursor, mode FROM mirror_sync_state').all()).toEqual([
        { status: 'error', cursor: 'REFRESH-TOKEN', mode: null },
      ]);
    } finally {
      handle.close();
    }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-upgrade-process-test-'));
    barriers = join(dir, 'barriers');
    await mkdir(barriers);
    path = join(dir, 'shared.db');
    // The store as the child declares it.
    await writeStoreWithoutMode({
      path,
      table: 'items',
      primaryKey: 'id',
      columns: { id: 'TEXT' },
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it(
    'opens in every process that opens it at once, and ends with one mode column',
    async () => {
      const reports = await Promise.all(
        Array.from({ length: PROCESSES }, () =>
          runMirrorProcess({
            role: 'open',
            barriers,
            path,
            version: 1,
            migrations: [],
            startWith: { barrier: 'start', processes: PROCESSES },
          }),
        ),
      );

      expect(reports).toEqual(Array.from({ length: PROCESSES }, () => ({ ok: true, upCalls: 0 })));
      await expectOneModeColumn();
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    'opens in a process that found no mode column just before another process added it',
    async () => {
      const [late, early] = await Promise.all([
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 1,
          migrations: [],
          pauseAfterModeCheck: { signal: 'late-checked', waitFor: 'early-open' },
        }),
        runMirrorProcess({
          role: 'open',
          barriers,
          path,
          version: 1,
          migrations: [],
          startAfter: 'late-checked',
          signalWhenOpen: 'early-open',
        }),
      ]);

      expect(early).toEqual({ ok: true, upCalls: 0 });
      expect(late).toEqual({ ok: true, upCalls: 0 });
      await expectOneModeColumn();
    },
    PROCESS_TIMEOUT_MS,
  );
});

/**
 * A store opening while another connection holds the write lock with a write
 * in flight. A store at its spec's version opens without the lock and reads
 * what is committed; one with a one-time write to make still waits the lock
 * out for `busyTimeoutMs`.
 */
describe("sqliteMirrorStore open during another connection's write", () => {
  const BUSY_TIMEOUT_MS = 200;
  const COMMITTED = {
    status: 'complete',
    checkpoint: '2024-05-01',
    completedAt: '2024-05-01T00:00:00.000Z',
    total: 1,
  } as const;
  const COMMITTED_READS = {
    state: COMMITTED,
    page: { rows: [rec('1', { title: 'committed' })], total: 1 },
    ids: ['1'],
    count: 1,
  };
  let dir: string;
  let path: string;
  let holder: SqliteHandle | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-open-held-test-'));
    path = join(dir, 'mirror.db');
    const seeded = sqliteMirrorStore(specFor(path));
    await seeded.applyBatch([rec('1', { title: 'committed' })], []);
    await seeded.writeState(COMMITTED);
    await seeded.close();
  });
  afterEach(async () => {
    if (holder) {
      holder.exec('ROLLBACK');
      holder.close();
      holder = undefined;
    }
    await rm(dir, { recursive: true, force: true });
  });

  /** Another connection on `target` holding the write lock, with a row and a state change it never commits. */
  async function hold(target: string): Promise<void> {
    holder = await openSqliteHandle(target);
    holder.exec('BEGIN IMMEDIATE');
    holder.prepare(`INSERT INTO papers(id, title) VALUES ('held', 'held')`).run();
    holder.prepare(`UPDATE mirror_sync_state SET status = 'in_progress', total = 2`).run();
  }

  async function readsOf(store: MirrorStore) {
    return {
      state: await store.readState(),
      page: await store.query({ limit: 10, offset: 0 }),
      ids: (await store.getByIds(['1', 'held'])).map((row) => row.id),
      count: await store.count(),
    };
  }

  it('opens an initialized store at its version and reads the committed state and rows', async () => {
    await hold(path);
    const store = sqliteMirrorStore(specFor(path, { busyTimeoutMs: BUSY_TIMEOUT_MS }));
    try {
      expect(await readsOf(store)).toEqual(COMMITTED_READS);
      await expect(store.syncLease!.claim('fresh', 1_000)).resolves.toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it.each<[string, (target: string) => Promise<void>, object]>([
    ['whose update trigger an earlier open upgraded', writeEarlierIndexedStore, CURRENT_TRIGGERS],
    [
      'whose index awaits its first build, after an earlier open dropped its triggers',
      async (target) => {
        const unindexed = sqliteMirrorStore(specFor(target, { fts: [] }));
        await unindexed.applyBatch([rec('1', { title: 'committed' })], []);
        await unindexed.close();
        await execAt(target, EARLIER_FTS_DDL);
      },
      {},
    ],
  ])('opens a store %s without the lock', async (_label, write, triggers) => {
    const target = join(dir, 'settled.db');
    await write(target);
    const first = sqliteMirrorStore(specFor(target));
    await first.count();
    await first.close();

    await hold(target);
    const store = sqliteMirrorStore(specFor(target, { busyTimeoutMs: BUSY_TIMEOUT_MS }));
    try {
      expect(await store.count()).toBeGreaterThan(0);
      expect((await ftsStateAt(target)).triggers).toEqual(triggers);
    } finally {
      await store.close();
    }
  });

  it('opens the same store to the same reads when no other connection holds the lock', async () => {
    const store = sqliteMirrorStore(specFor(path, { busyTimeoutMs: BUSY_TIMEOUT_MS }));
    try {
      expect(await readsOf(store)).toEqual(COMMITTED_READS);
      await expect(store.syncLease!.claim('fresh', 1_000)).resolves.toEqual({
        owner: 'fresh',
        generation: 1,
        ttlMs: 1_000,
      });
    } finally {
      await store.close();
    }
  });

  it.each<[string, () => Promise<SqliteMirrorStoreSpec>]>([
    [
      'created without the mode column',
      async () => {
        const older = join(dir, 'older.db');
        await writeStoreWithoutMode(specFor(older));
        return specFor(older);
      },
    ],
    [
      'with a pending migration',
      async () =>
        specFor(path, {
          version: 2,
          migrations: [{ version: 2, up: (h) => h.exec('CREATE TABLE mig_log (x)') }],
        }),
    ],
    [
      'with the FTS update trigger versions before its guard created',
      async () => {
        const earlier = join(dir, 'earlier.db');
        await writeEarlierIndexedStore(earlier);
        return specFor(earlier);
      },
    ],
  ])(
    'still waits out the lock for a store %s, rejecting DatabaseError with SQLITE_BUSY, and its claim resolves undefined',
    async (_label, specOf) => {
      const spec = await specOf();
      await hold(spec.path);
      const store = sqliteMirrorStore({ ...spec, busyTimeoutMs: BUSY_TIMEOUT_MS });
      try {
        await expect(store.readState()).rejects.toMatchObject({
          code: JsonRpcErrorCode.DatabaseError,
          cause: { code: 'SQLITE_BUSY' },
        });
        await expect(store.syncLease!.claim('fresh', 1_000)).resolves.toBeUndefined();
      } finally {
        await store.close();
      }
    },
  );

  it.each<[string, string, object]>([
    ['both singleton rows', 'DELETE FROM mirror_sync_state; DELETE FROM mirror_sync_lease;', {}],
    [
      'the lease table, as a store from before the lease',
      'DROP TABLE mirror_sync_lease;',
      COMMITTED,
    ],
  ])(
    'gives a store missing %s both rows on open, so writeState persists and a claim succeeds',
    async (_label, sql, before) => {
      const setup = await openSqliteHandle(path);
      try {
        setup.exec(sql);
      } finally {
        setup.close();
      }
      const store = sqliteMirrorStore(specFor(path));
      try {
        expect(await store.readState()).toEqual({ status: 'pending', ...before });
        const written = { status: 'in_progress', mode: 'refresh', cursor: 'c1' } as const;
        await store.writeState(written);
        expect(await store.readState()).toMatchObject(written);
        await expect(store.syncLease!.claim('fresh', 1_000)).resolves.toEqual({
          owner: 'fresh',
          generation: 1,
          ttlMs: 1_000,
        });
      } finally {
        await store.close();
      }
    },
  );
});

/**
 * Real processes opening one new store file together, on this runtime's
 * driver. Each pauses after reading whether the singleton rows exist until
 * every process has read them missing, so each then seeds them.
 */
describe('sqliteMirrorStore first open across processes', () => {
  const PROCESS_TIMEOUT_MS = 60_000;
  const PROCESSES = 6;
  let dir: string;
  let barriers: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-first-open-process-test-'));
    barriers = join(dir, 'barriers');
    await mkdir(barriers);
    path = join(dir, 'new.db');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it(
    'opens in every process that read the rows missing before any seeded them, and seeds each row once',
    async () => {
      const reports = await Promise.all(
        Array.from({ length: PROCESSES }, () =>
          runMirrorProcess({
            role: 'open',
            barriers,
            path,
            version: 1,
            migrations: [],
            startWith: { barrier: 'start', processes: PROCESSES },
            pauseAfterSeedRead: { barrier: 'seed-read', processes: PROCESSES },
          }),
        ),
      );

      expect(reports).toEqual(Array.from({ length: PROCESSES }, () => ({ ok: true, upCalls: 0 })));
      expect(
        (await readdir(barriers)).filter((name) => name.startsWith('seed-read-')),
      ).toHaveLength(PROCESSES);
      const handle = await openSqliteHandle(path);
      try {
        expect(handle.prepare('SELECT id, status, mode FROM mirror_sync_state').all()).toEqual([
          { id: 1, status: 'pending', mode: null },
        ]);
        expect(
          handle.prepare('SELECT id, owner, generation, expires_at FROM mirror_sync_lease').all(),
        ).toEqual([{ id: 1, owner: null, generation: 0, expires_at: null }]);
      } finally {
        handle.close();
      }
      const store = sqliteMirrorStore({
        path,
        table: 'items',
        primaryKey: 'id',
        columns: { id: 'TEXT' },
      });
      try {
        await expect(store.syncLease!.claim('after', 1_000)).resolves.toEqual({
          owner: 'after',
          generation: 1,
          ttlMs: 1_000,
        });
      } finally {
        await store.close();
      }
    },
    PROCESS_TIMEOUT_MS,
  );
});

/**
 * Real processes opening one populated store with `fts` together, on this
 * runtime's driver. Each pauses after reading whether the index is pending
 * until every process has read it, so any trigger change is made under the
 * write lock by processes that all read the store's state before it.
 */
describe('sqliteMirrorStore adopting fts across processes', () => {
  const PROCESS_TIMEOUT_MS = 60_000;
  const PROCESSES = 4;
  const ROWS = 50;
  /** `items`'s FTS index and sync triggers as versions before the update trigger's guard created them. */
  const EARLIER_ITEMS_FTS_DDL = `CREATE VIRTUAL TABLE items_fts USING fts5(title, content='items', content_rowid='rowid', tokenize="unicode61 remove_diacritics 2");
CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
END;
CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;`;
  let dir: string;
  let barriers: string;
  let path: string;

  const itemsSpec = (fts: string[]): SqliteMirrorStoreSpec => ({
    path,
    table: 'items',
    primaryKey: 'id',
    columns: { id: 'TEXT', title: 'TEXT' },
    fts,
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-adopt-process-test-'));
    barriers = join(dir, 'barriers');
    await mkdir(barriers);
    path = join(dir, 'shared.db');
    // The store as the child declares it, without fts.
    const unindexed = sqliteMirrorStore(itemsSpec([]));
    await unindexed.applyBatch(
      Array.from({ length: ROWS }, (_, i) => ({ id: `i${i}`, title: `item ${i}` })),
      [],
    );
    await unindexed.close();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['without an FTS index', undefined],
    ['with the FTS index and triggers an earlier version created', EARLIER_ITEMS_FTS_DDL],
  ])(
    'opens in every process that opens a populated store %s at once, and the next sync builds an index that passes the content check',
    async (_label, earlier) => {
      if (earlier) await execAt(path, earlier);
      const reports = await Promise.all(
        Array.from({ length: PROCESSES }, () =>
          runMirrorProcess({
            role: 'open',
            barriers,
            path,
            version: 1,
            migrations: [],
            fts: true,
            startWith: { barrier: 'start', processes: PROCESSES },
            pauseAfterFtsRead: { barrier: 'fts-read', processes: PROCESSES },
          }),
        ),
      );

      expect(reports).toEqual(Array.from({ length: PROCESSES }, () => ({ ok: true, upCalls: 0 })));
      expect((await readdir(barriers)).filter((name) => name.startsWith('fts-read-'))).toHaveLength(
        PROCESSES,
      );
      const inspect = await openSqliteHandle(path);
      try {
        expect(
          inspect.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger'`).all(),
        ).toEqual([]);
        expect(inspect.prepare(`SELECT COUNT(*) AS n FROM items_fts_docsize`).get()).toEqual({
          n: 0,
        });
      } finally {
        inspect.close();
      }

      const store = sqliteMirrorStore(itemsSpec(['title']));
      try {
        await commitSyncState(store);
        expect(ftsContentCheckError(await store.raw(), 'items_fts')).toBeUndefined();
        await expect(store.query({ match: 'item', limit: 1, offset: 0 })).resolves.toMatchObject({
          total: ROWS,
        });
      } finally {
        await store.close();
      }
    },
    PROCESS_TIMEOUT_MS,
  );
});
