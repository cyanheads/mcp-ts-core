/**
 * @fileoverview Canvas lifecycle registry. Keys canvases by (tenantId, canvasId),
 * generates crypto-secure 10-char URL-safe IDs, enforces a sliding 24h TTL
 * with a 7-day absolute cap, runs a periodic sweeper, and caps active canvases
 * per tenant (default 500), where a mint can evict the least recently used idle
 * canvas. Also tracks per-table TTLs; the sweep loop drops expired tables before
 * evaluating canvas-level expiry, then reads each open canvas's engine memory
 * when a metric reports it. Counts each canvas's creation, refusal, and end as
 * `mcp.canvas.events`. Public access is gated by {@link DataCanvas}.
 * @module src/services/canvas/core/CanvasRegistry
 */

import { z } from 'zod';

import {
  conflict,
  type McpError,
  notFound,
  rateLimited,
  validationError,
} from '@/types-global/errors.js';
import { defaultRecovery } from '@/utils/internal/error-handler/defaultRecovery.js';
import { CANVAS_CAPACITY_EXHAUSTED_REASON } from '@/utils/internal/error-handler/mappings.js';
import { logger } from '@/utils/internal/logger.js';
import { RefusalLog } from '@/utils/internal/refusalLog.js';
import {
  type RequestContext,
  requestContextService,
  withExtra,
} from '@/utils/internal/requestContext.js';
import { IdGenerator } from '@/utils/security/idGenerator.js';
import { ATTR_MCP_CANVAS_EVENT } from '@/utils/telemetry/attributes.js';
import { createCounter } from '@/utils/telemetry/metrics.js';
import type { AcquireOptions, TableInfo } from '../types.js';
import type { IDataCanvasProvider } from './IDataCanvasProvider.js';

/**
 * Canvas ID character set — URL-safe alphabet matching `nanoid`'s default
 * (A-Z, a-z, 0-9, `-`, `_`). 10 chars × 64 alphabet ≈ 1.15 × 10^18 keyspace.
 */
const CANVAS_ID_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const CANVAS_ID_LENGTH = 10;
const CANVAS_ID_REGEX = /^[A-Za-z0-9_-]{10}$/;

/**
 * The advertised shape of a `canvas_id`, matching what {@link CanvasRegistry}
 * mints. A consuming tool that declares its `canvas_id` field with this schema
 * rejects an impossible value at argument validation — with the pattern in
 * `inputSchema`, so a model sees the constraint before it calls — instead of
 * discovering it inside the handler after a registry lookup.
 *
 * The regex message is what a rejection reports: the argument-rejection
 * envelope prefixes the field path and carries it into the message and the
 * recovery hint, so the text names neither the field nor the pattern. A check
 * message is not part of the emitted JSON Schema, so the advertised shape is
 * the pattern and the `.describe()` alone. The wording matches the
 * `canvas_id_malformed` hint {@link assertCanvasIdShape} throws.
 */
export const CanvasIdSchema = z
  .string()
  .regex(
    CANVAS_ID_REGEX,
    'Expected a canvas ID exactly as an earlier response on this server returned it: 10 characters of letters, digits, hyphens, and underscores. A table name is not a canvas ID.',
  )
  .describe(
    'Canvas ID as an earlier response on this server returned it — exactly 10 characters of letters, digits, hyphens, and underscores.',
  );

/** How an open canvas ends. A caller's drop and a shutdown both count as `dropped`. */
type CanvasEnding = 'dropped' | 'evicted' | 'expired';

let canvasEvents: ReturnType<typeof createCounter> | undefined;

function countEvent(event: CanvasEnding | 'created' | 'refused'): void {
  canvasEvents ??= createCounter('mcp.canvas.events', 'Canvas lifecycle events', '{events}');
  canvasEvents.add(1, { [ATTR_MCP_CANVAS_EVENT]: event });
}

/** Per-table expiry bookkeeping entry (only present for tables registered with `ttlMs`). */
interface TableExpiryRecord {
  /** Resolved wall-clock expiry — recomputed on every table touch. */
  expiresAt: number;
  /** Sliding TTL value used when recomputing `expiresAt`. */
  ttlMs: number;
}

/** Internal record tracking a single live canvas. */
interface CanvasRecord {
  canvasId: string;
  createdAt: number;
  /** Resolved `expiresAt` — recomputed on every touch. */
  expiresAt: number;
  /** The last use: an acquire, or the start or end of an operation. */
  lastAccessedAt: number;
  /** Engine memory when a sweep last read it, and 0 until one has. */
  memoryBytes: number;
  /**
   * Whether its mint finished. Until then its engine is starting, so nothing may
   * evict or expire it, and it counts as neither `created` nor ended.
   */
  opened: boolean;
  /** Operations running now — see {@link CanvasRegistry.beginOperation}. */
  operations: number;
  /** Per-table expiry entries, keyed by table name. Only present for tables with a ttlMs. */
  tableTtl: Map<string, TableExpiryRecord>;
  tenantId: string;
}

/** Tunable lifecycle constants for the registry. */
export interface CanvasRegistryOptions {
  /** Absolute cap from creation in milliseconds. Default 7d. */
  absoluteCapMs: number;
  /** Maximum active canvases per tenant. Default 500. */
  maxCanvasesPerTenant: number;
  /**
   * Idle time in milliseconds after which a mint at the cap may evict the
   * tenant's least recently used canvas, unless an operation is running on it.
   * Unset, a mint at the cap is refused. For a tenant many callers share, where
   * the one refused holds no canvas of its own to reuse.
   */
  reclaimIdleMs?: number;
  /** Sweeper interval in milliseconds. Default 60s. Set to 0 to disable. */
  sweeperIntervalMs: number;
  /** Sliding TTL in milliseconds. Default 24h. */
  ttlMs: number;
}

/**
 * Default lifecycle constants. Mirrored in the config schema; exported so
 * tests and downstream tooling can reference the same numbers.
 */
export const DEFAULT_CANVAS_REGISTRY_OPTIONS: CanvasRegistryOptions = {
  ttlMs: 24 * 60 * 60 * 1000,
  absoluteCapMs: 7 * 24 * 60 * 60 * 1000,
  maxCanvasesPerTenant: 500,
  sweeperIntervalMs: 60 * 1000,
};

/** Result of {@link CanvasRegistry.acquire}. */
export interface AcquireResult {
  canvasId: string;
  /** Wall-clock expiry as ISO 8601, after the sliding extension. */
  expiresAt: string;
  /** True when the registry created the canvas during this acquire call. */
  isNew: boolean;
  tenantId: string;
}

/**
 * Tracks active canvases for a single process. Not multi-process safe — tokens
 * issued by one process are not portable to another.
 */
export class CanvasRegistry {
  private readonly idGenerator = new IdGenerator();
  private readonly canvases = new Map<string, CanvasRecord>();
  /** Per-tenant index for cap enforcement and listing. */
  private readonly byTenant = new Map<string, Set<string>>();
  private sweeperTimer: ReturnType<typeof setInterval> | undefined;
  private isShuttingDown = false;
  /** Set by the first {@link memoryBytes} call. Until then no sweep reads an engine. */
  private memoryReported = false;
  /** Whether a {@link readMemory} pass is running. */
  private readingMemory = false;
  private readonly refusals: RefusalLog;

  constructor(
    private readonly provider: IDataCanvasProvider,
    private readonly options: CanvasRegistryOptions = DEFAULT_CANVAS_REGISTRY_OPTIONS,
    /** Injected for tests. Defaults to `Date.now`. */
    private readonly clock: () => number = Date.now,
  ) {
    this.refusals = new RefusalLog('Canvas refused: its tenant is at the canvas cap.', clock);
    if (options.sweeperIntervalMs > 0) {
      this.sweeperTimer = setInterval(() => void this.sweep(), options.sweeperIntervalMs);
      this.sweeperTimer.unref?.();
    }
  }

  /**
   * Resolve an existing canvas or create a new one when `maybeId` is omitted
   * or the supplied id is unknown for the caller's tenant.
   *
   * - Omitted id → create fresh, return `isNew: true`. At the tenant's cap, evict
   *   an idle canvas first, or throw `RateLimited`
   *   (`reason: 'canvas_capacity_exhausted'`) when there is none to evict.
   * - Malformed id → throw `ValidationError` (`reason: 'canvas_id_malformed'`),
   *   before any lookup.
   * - Unknown id → throw `NotFound` (`reason: 'canvas_not_found'` + recovery hint).
   * - Known id under wrong tenant → throw `NotFound` (uniform with unknown
   *   to avoid leaking existence across tenants).
   * - Known + own tenant → touch (extend TTL), return `isNew: false`.
   */
  async acquire(
    maybeId: string | undefined,
    tenantId: string,
    context: RequestContext,
    options?: AcquireOptions,
  ): Promise<AcquireResult> {
    options?.signal?.throwIfAborted();
    this.assertOpen();

    if (maybeId !== undefined) {
      assertCanvasIdShape(maybeId);
      const record = this.lookupOrThrow(maybeId, tenantId);
      this.touch(record);
      return {
        canvasId: record.canvasId,
        tenantId: record.tenantId,
        isNew: false,
        expiresAt: new Date(record.expiresAt).toISOString(),
      };
    }

    const idle = this.enforceTenantCap(tenantId, context);
    const canvasId = this.mintId();
    // The evicted canvas leaves the maps before `evict` first awaits, and the new
    // one enters them in the same synchronous run, so mints at once can neither
    // pass the cap nor evict the same canvas.
    const eviction = idle && this.evict(idle, context);
    const now = this.clock();
    const record: CanvasRecord = {
      canvasId,
      tenantId,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: now + this.options.ttlMs,
      memoryBytes: 0,
      opened: false,
      operations: 0,
      tableTtl: new Map(),
    };
    this.canvases.set(canvasId, record);
    this.indexByTenant(tenantId, canvasId);

    try {
      if (eviction) {
        // The evicted engine's memory is released before a new one takes any.
        await eviction;
        options?.signal?.throwIfAborted();
        // A provider that shut down meanwhile would start an engine nothing closes.
        this.assertOpen();
      }
      await this.provider.initCanvas(canvasId, context);
      // `initCanvas` has no signal parameter, so re-check immediately after
      // it settles and roll back any resources created while cancellation or a
      // shutdown was pending.
      options?.signal?.throwIfAborted();
      this.assertOpen();
    } catch (error) {
      await this.destroy(record, context, 'dropped');
      throw error;
    }

    // Its idle time and TTL run from here: the caller has had no canvas to use until now.
    record.opened = true;
    this.touch(record);
    countEvent('created');
    logger.debug('Canvas created.', {
      ...withExtra(context, { canvasId, provider: this.provider.name }),
      tenantId,
    });

    return {
      canvasId,
      tenantId,
      isNew: true,
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  /**
   * Validate that `canvasId` belongs to `tenantId` and is not expired, then
   * extend its TTL and return the resolved expiry. Used by {@link CanvasInstance}
   * before every op so individual operations slide the canvas window.
   */
  touchOrThrow(canvasId: string, tenantId: string): string {
    const record = this.lookupOrThrow(canvasId, tenantId);
    this.touch(record);
    return new Date(record.expiresAt).toISOString();
  }

  /**
   * Count an operation as running on the canvas until the caller's `using` scope
   * exits, on return or throw. A canvas with one running is never evicted at the
   * cap, and its idle time starts when the last one ends. The end extends no
   * expiry, so the one already reported stays right. Throws `NotFound` when the
   * canvas is gone or expired.
   */
  beginOperation(canvasId: string, tenantId: string): Disposable {
    const record = this.lookupOrThrow(canvasId, tenantId);
    record.operations += 1;
    return {
      [Symbol.dispose]: () => {
        record.operations -= 1;
        record.lastAccessedAt = this.clock();
      },
    };
  }

  /**
   * Slide the canvas TTL **and** the per-table TTL for `tableName` (if it has
   * one). Throws `NotFound` when the canvas is gone or expired. Used by
   * {@link CanvasInstance} on table-scoped ops (`registerTable`, `query`).
   */
  touchWithTable(canvasId: string, tenantId: string, tableName: string): string {
    const record = this.lookupOrThrow(canvasId, tenantId);
    this.touch(record);
    this.touchTableRecord(record, tableName);
    return new Date(record.expiresAt).toISOString();
  }

  /**
   * Slide per-table TTLs for every table name that appears as a word-boundary
   * match in `sqlText`, in addition to the canvas-level touch and an explicit
   * `primaryTable` slide. Used by `query()` to slide all tables referenced in
   * the SQL, not just the `registerAs` target.
   */
  touchWithSqlTables(
    canvasId: string,
    tenantId: string,
    primaryTable: string | undefined,
    sqlText: string,
  ): string {
    const record = this.lookupOrThrow(canvasId, tenantId);
    this.touch(record);
    if (primaryTable !== undefined) {
      this.touchTableRecord(record, primaryTable);
    }
    for (const tableName of record.tableTtl.keys()) {
      if (tableName !== primaryTable && wordBoundaryMatch(sqlText, tableName)) {
        this.touchTableRecord(record, tableName);
      }
    }
    return new Date(record.expiresAt).toISOString();
  }

  /**
   * Register (or replace) a per-table TTL entry. Called by {@link CanvasInstance}
   * after a successful `registerTable` with `ttlMs` set.
   */
  registerTableTtl(canvasId: string, tenantId: string, tableName: string, ttlMs: number): void {
    const record = this.lookup(canvasId, tenantId);
    if (!record) return; // canvas gone between registerTable and this call — no-op
    const now = this.clock();
    record.tableTtl.set(tableName, { ttlMs, expiresAt: now + ttlMs });
  }

  /**
   * Remove per-table TTL bookkeeping for `tableName`. Called when a table is
   * explicitly dropped via {@link CanvasInstance.drop} so the sweep loop does
   * not attempt to drop a table that no longer exists.
   */
  dropTableBookkeeping(canvasId: string, tenantId: string, tableName: string): void {
    const record = this.lookup(canvasId, tenantId);
    if (!record) return;
    record.tableTtl.delete(tableName);
  }

  /**
   * Clear all per-table TTL bookkeeping for a canvas. Called when
   * {@link CanvasInstance.clear} drops all tables so stale entries don't
   * accumulate in the map.
   */
  clearTableBookkeeping(canvasId: string, tenantId: string): void {
    const record = this.lookup(canvasId, tenantId);
    if (!record) return;
    record.tableTtl.clear();
  }

  /**
   * Merge per-table `expiresAt` annotations into a `TableInfo[]` array
   * returned by the provider's `describe()`. Tables without a per-table TTL
   * are returned as-is; tables with one get an `expiresAt` field injected.
   */
  annotateDescribeResult(canvasId: string, tenantId: string, tables: TableInfo[]): TableInfo[] {
    const record = this.lookup(canvasId, tenantId);
    if (!record || record.tableTtl.size === 0) return tables;
    return tables.map((t) => {
      const entry = record.tableTtl.get(t.name);
      if (!entry) return t;
      return { ...t, expiresAt: new Date(entry.expiresAt).toISOString() };
    });
  }

  /**
   * Drop a canvas explicitly (e.g. tenant-initiated cleanup). Returns true
   * when the canvas existed and was destroyed, false when a well-formed id
   * names nothing the caller can reach. A malformed id throws instead —
   * `false` would report a value that can never be an id as a lookup miss.
   */
  async drop(canvasId: string, tenantId: string, context: RequestContext): Promise<boolean> {
    assertCanvasIdShape(canvasId);
    const record = this.lookup(canvasId, tenantId);
    if (!record) return false;
    await this.destroy(record, context, 'dropped');
    return true;
  }

  /** Lifetime cap from creation, in milliseconds: no canvas outlives `createdAt + absoluteCapMs`. */
  get absoluteCapMs(): number {
    return this.options.absoluteCapMs;
  }

  /** Active canvas count for a tenant (used by tests and metrics surfaces). */
  countForTenant(tenantId: string): number {
    return this.byTenant.get(tenantId)?.size ?? 0;
  }

  /** Total active canvases (used by tests and metrics surfaces). */
  totalActive(): number {
    return this.canvases.size;
  }

  /** Whether {@link memoryBytes} can report anything: it needs a sweep, and a provider that reads its engines. */
  get measuresMemory(): boolean {
    return this.options.sweeperIntervalMs > 0 && this.provider.memoryBytes !== undefined;
  }

  /**
   * Engine memory of the open canvases in bytes, as the sweep last read each. The
   * first call starts that reading; no call queries an engine itself.
   */
  memoryBytes(): number {
    this.memoryReported = true;
    let total = 0;
    for (const record of this.canvases.values()) total += record.memoryBytes;
    return total;
  }

  /** Stop the sweeper and tear down every active canvas. Idempotent. */
  async shutdown(context: RequestContext): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = undefined;
    }
    const records = Array.from(this.canvases.values());
    await Promise.allSettled(records.map((r) => this.destroy(r, context, 'dropped')));
    await this.provider.shutdown();
  }

  /**
   * Alias for {@link shutdown} with a synthesized sweep context. Enables
   * `await using registry = new CanvasRegistry(...)` with TypeScript's explicit
   * resource management (ES2022 `await using` declarations).
   */
  async [Symbol.asyncDispose](): Promise<void> {
    const context = requestContextService.createRequestContext({
      operation: 'CanvasRegistry.asyncDispose',
    });
    await this.shutdown(context);
  }

  /**
   * Run one sweep pass. Per-table expiry is checked first: expired tables are
   * dropped via `provider.drop()` and their bookkeeping cleared. Then the
   * existing canvas-level check runs — the two clocks are fully independent;
   * a canvas survives a table drop as long as its own window is still live.
   * Last, once {@link memoryBytes} has been called, each open canvas's engine
   * memory is read, so a read that waits holds up no expiry.
   *
   * @internal Test/diagnostic hook — also called by the periodic sweeper timer.
   */
  async sweep(): Promise<void> {
    if (this.isShuttingDown) return;
    const now = this.clock();
    const sweepContext = requestContextService.createRequestContext({
      operation: 'CanvasRegistry.sweep',
    });

    // --- Pass 1: per-table expiry ---
    // Collect expired entries before mutating the map to avoid iterator skips.
    const expiredTables: Array<{ canvasId: string; tableName: string }> = [];
    for (const record of this.canvases.values()) {
      for (const [tableName, entry] of record.tableTtl) {
        if (now >= entry.expiresAt) {
          expiredTables.push({ canvasId: record.canvasId, tableName });
        }
      }
    }
    let droppedTableCount = 0;
    for (const { canvasId, tableName } of expiredTables) {
      const record = this.canvases.get(canvasId);
      if (!record) continue; // canvas already destroyed by an earlier iteration
      try {
        await this.provider.drop(canvasId, tableName, sweepContext);
        record.tableTtl.delete(tableName);
        droppedTableCount += 1;
      } catch (err) {
        // Bookkeeping is kept so the next sweep pass retries the drop.
        logger.warning(
          'Provider drop failed during per-table sweep.',
          withExtra(sweepContext, {
            canvasId,
            tableName,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    if (droppedTableCount > 0) {
      logger.debug(
        'Canvas sweeper dropped expired tables.',
        withExtra(sweepContext, { droppedTableCount }),
      );
    }

    // --- Pass 2: canvas-level expiry (unchanged semantics) ---
    const expired: CanvasRecord[] = [];
    for (const record of this.canvases.values()) {
      if (!record.opened) continue;
      if (now >= record.expiresAt || now - record.createdAt >= this.options.absoluteCapMs) {
        expired.push(record);
      }
    }
    if (expired.length > 0) {
      await Promise.allSettled(expired.map((r) => this.destroy(r, sweepContext, 'expired')));
      logger.info(
        'Canvas sweeper destroyed expired canvases.',
        withExtra(sweepContext, {
          destroyedCount: expired.length,
          activeCount: this.canvases.size,
        }),
      );
    }

    // --- Pass 3: engine memory ---
    if (this.memoryReported) await this.readMemory(sweepContext);
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  /**
   * Read each open canvas's engine memory into its record, one canvas at a time,
   * so the pass never fills the thread pool that callers' queries run on. A read
   * can still wait there behind long queries, and a sweep that finds the last
   * pass waiting starts no other. A reading is not a use of the canvas: it moves
   * neither its expiry nor its idle time. One that fails keeps the last value.
   */
  private async readMemory(context: RequestContext): Promise<void> {
    if (this.readingMemory || !this.provider.memoryBytes) return;
    this.readingMemory = true;
    try {
      for (const record of [...this.canvases.values()]) {
        if (this.isShuttingDown) return;
        if (!record.opened || this.canvases.get(record.canvasId) !== record) continue;
        try {
          record.memoryBytes = await this.provider.memoryBytes(record.canvasId);
        } catch (err) {
          logger.debug(
            'Canvas memory read failed; the last reading stands.',
            withExtra(context, {
              canvasId: record.canvasId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    } finally {
      this.readingMemory = false;
    }
  }

  /**
   * Resolve a live canvas the tenant owns, or `undefined`. Every caller-supplied
   * id has already cleared {@link assertCanvasIdShape} by the time it gets here,
   * so a shape mismatch means an internally-held id, which is a lookup miss like
   * any other.
   */
  private lookup(canvasId: string, tenantId: string): CanvasRecord | undefined {
    if (!CANVAS_ID_REGEX.test(canvasId)) return;
    const record = this.canvases.get(canvasId);
    if (!record) return;
    if (record.tenantId !== tenantId) return;
    const now = this.clock();
    if (now >= record.expiresAt || now - record.createdAt >= this.options.absoluteCapMs) {
      return;
    }
    return record;
  }

  /** {@link lookup}, throwing `NotFound` when the canvas is gone or expired. */
  private lookupOrThrow(canvasId: string, tenantId: string): CanvasRecord {
    const record = this.lookup(canvasId, tenantId);
    if (!record) throw canvasNotFound(canvasId);
    return record;
  }

  private touch(record: CanvasRecord): void {
    const now = this.clock();
    record.lastAccessedAt = now;
    const slidingExpiry = now + this.options.ttlMs;
    const absoluteExpiry = record.createdAt + this.options.absoluteCapMs;
    record.expiresAt = Math.min(slidingExpiry, absoluteExpiry);
  }

  private touchTableRecord(record: CanvasRecord, tableName: string): void {
    const entry = record.tableTtl.get(tableName);
    if (!entry) return;
    entry.expiresAt = this.clock() + entry.ttlMs;
  }

  private assertOpen(): void {
    if (this.isShuttingDown) {
      throw notFound('Canvas registry is shutting down.');
    }
  }

  /**
   * Hold a mint to `maxCanvasesPerTenant`: `undefined` while the tenant is below
   * it, at it the canvas to evict for the new one, and a refusal when none
   * qualifies.
   *
   * The refusal keeps `RateLimited` — the retry semantics and the HTTP 429
   * mapping are right — and carries `reason: 'canvas_capacity_exhausted'` so
   * observers can tell this local capacity decision from upstream throttling
   * (#275).
   *
   * The hint leads with reusing a held id because that is the one reclaim path
   * present in every configuration: under `MCP_AUTH_MODE=none` the tenant
   * collapses to `default`, so the occupied slots may belong to other callers.
   * It names no drop tool: dropping a table (`CanvasInstance.drop`) or every
   * table (`CanvasInstance.clear`) leaves the canvas registered and frees no
   * slot — only {@link DataCanvas.drop} destroying the canvas does — and the
   * framework cannot tell which of the two a server's drop tool performs. A
   * server whose drop tool calls `DataCanvas.drop` declares this reason in the
   * minting tool's `errors[]` with a `recovery` naming that tool, which
   * replaces this one. The cap is reached only on the mint path, when
   * `canvas_id` was omitted.
   */
  private enforceTenantCap(tenantId: string, context: RequestContext): CanvasRecord | undefined {
    const { maxCanvasesPerTenant, reclaimIdleMs } = this.options;
    const count = this.byTenant.get(tenantId)?.size ?? 0;
    if (count < maxCanvasesPerTenant) return;
    const idle = reclaimIdleMs !== undefined && this.leastRecentlyUsed(tenantId, reclaimIdleMs);
    if (idle) return idle;
    countEvent('refused');
    this.refusals.record(maxCanvasesPerTenant, { ...context, tenantId });
    throw rateLimited(`Tenant has reached the active canvas cap (${maxCanvasesPerTenant}).`, {
      reason: CANVAS_CAPACITY_EXHAUSTED_REASON,
      retryable: true,
      tenantId,
      activeCount: count,
      cap: maxCanvasesPerTenant,
      ...defaultRecovery(
        reclaimIdleMs === undefined
          ? 'Pass a canvas_id you already hold instead of omitting it to create another, or retry once idle canvases pass their TTL.'
          : `Pass a canvas_id you already hold instead of omitting it to create another, or retry in ${Math.ceil(reclaimIdleMs / 60_000)} minutes, once an idle canvas can be reclaimed.`,
      ),
    });
  }

  /** The tenant's open canvas unused for longest, if that is at least `idleMs` and nothing is running on it. */
  private leastRecentlyUsed(tenantId: string, idleMs: number): CanvasRecord | undefined {
    const idleSince = this.clock() - idleMs;
    let oldest: CanvasRecord | undefined;
    for (const canvasId of this.byTenant.get(tenantId) ?? []) {
      const record = this.canvases.get(canvasId);
      if (!record?.opened || record.operations > 0 || record.lastAccessedAt > idleSince) continue;
      if (!oldest || record.lastAccessedAt < oldest.lastAccessedAt) oldest = record;
    }
    return oldest;
  }

  /** Destroy an idle canvas to free its slot. The log is the one trace of why its ID stopped resolving. */
  private evict(record: CanvasRecord, context: RequestContext): Promise<void> {
    logger.info('Canvas evicted: idle, with its tenant at the canvas cap.', {
      ...withExtra(context, {
        canvasId: record.canvasId,
        idleMs: this.clock() - record.lastAccessedAt,
      }),
      tenantId: record.tenantId,
    });
    return this.destroy(record, context, 'evicted');
  }

  private mintId(): string {
    for (let i = 0; i < 5; i += 1) {
      const id = this.idGenerator.generateRandomString(CANVAS_ID_LENGTH, CANVAS_ID_CHARSET);
      if (!this.canvases.has(id)) return id;
    }
    throw conflict('Failed to generate a unique canvas ID after 5 attempts.');
  }

  private indexByTenant(tenantId: string, canvasId: string): void {
    let set = this.byTenant.get(tenantId);
    if (!set) {
      set = new Set();
      this.byTenant.set(tenantId, set);
    }
    set.add(canvasId);
  }

  /**
   * Remove a canvas and release its engine: the one path every ending takes, so
   * the one place its event is counted. A second call for the same canvas counts
   * nothing, and neither does the cleanup after a failed mint, whose canvas
   * never opened.
   */
  private async destroy(
    record: CanvasRecord,
    context: RequestContext,
    ending: CanvasEnding,
  ): Promise<void> {
    if (this.canvases.delete(record.canvasId) && record.opened) countEvent(ending);
    // Clear per-table bookkeeping so stale entries don't survive a re-use.
    record.tableTtl.clear();
    const set = this.byTenant.get(record.tenantId);
    if (set) {
      set.delete(record.canvasId);
      if (set.size === 0) this.byTenant.delete(record.tenantId);
    }
    try {
      await this.provider.destroyCanvas(record.canvasId, context);
    } catch (err) {
      logger.warning(
        'Provider destroyCanvas failed during canvas cleanup.',
        withExtra(context, {
          canvasId: record.canvasId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

/**
 * Structured `NotFound` for a missing or expired canvas. Carries
 * `reason: 'canvas_not_found'` plus a default `recovery.hint`, so every tool
 * surfaces both on the wire — the throw happens inside the framework, before
 * handler code runs, so this is where the fields originate; the DuckDB
 * provider's own guard reuses it (#261). A tool that declares the reason in
 * `errors[]` reports its own `recovery` in the default's place (#637): only the
 * server knows whether staging again is the right move for that tool.
 * The hint deliberately avoids suggesting omission of `canvas_id`: omission
 * mints a fresh, empty canvas — rarely what a describe/query-style tool wants
 * with a stale id — and a tool that requires the parameter would reject the
 * retry, looping the agent.
 */
export function canvasNotFound(canvasId: string): McpError {
  return notFound('Canvas not found or expired.', {
    reason: 'canvas_not_found',
    canvasId,
    ...defaultRecovery(
      'Re-run the tool that produced this canvas_id to stage fresh data, or verify the id was copied correctly.',
    ),
  });
}

/**
 * Reject a caller-supplied canvas id that could never have been minted, before
 * any registry lookup. Applied at the three entry points that accept one:
 * `acquire`, `drop`, and `CanvasInstance.importFrom`'s source id.
 *
 * A value that cannot be an id is an input error; only a well-formed id that is
 * absent is a lookup miss (#327). Reporting the two the same way hands the
 * caller unfollowable advice — no tool produced `x`, so re-running one cannot
 * correct it.
 *
 * The hint names the format, since that is the only thing the caller can act
 * on, and steers toward copying the id an earlier response returned rather than
 * omitting the parameter: omission mints a fresh, empty canvas, and a tool that
 * requires the id would reject the retry.
 */
export function assertCanvasIdShape(canvasId: string): void {
  if (CANVAS_ID_REGEX.test(canvasId)) return;
  throw validationError('Canvas id is malformed.', {
    reason: 'canvas_id_malformed',
    canvasId,
    ...defaultRecovery(
      'Send the canvas_id exactly as an earlier response returned it — 10 characters of letters, digits, hyphens, and underscores.',
    ),
  });
}

/**
 * Return true when `tableName` appears in `sqlText` as a whole word (i.e.
 * surrounded by non-identifier characters or at text boundaries). A false
 * positive (a name appearing inside a string literal) merely slides the table
 * TTL unnecessarily — harmless. A SQL parser is not warranted.
 */
function wordBoundaryMatch(sqlText: string, tableName: string): boolean {
  // Word characters for SQL identifiers: letters, digits, underscore.
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(tableName)}(?![A-Za-z0-9_])`);
  return pattern.test(sqlText);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
