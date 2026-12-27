/**
 * @fileoverview The capacity gauges through a real OpenTelemetry SDK: what each exports, that it
 * follows its source up and back to 0, and that none carries an identifier.
 * `tests/unit/core/app.test.ts` covers which ones `createApp()` registers, and when.
 * @module tests/unit/core/gauges.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCapacityGauges } from '@/core/gauges.js';
import { CanvasRegistry } from '@/services/canvas/core/CanvasRegistry.js';
import { DataCanvas } from '@/services/canvas/core/DataCanvas.js';
import type { IDataCanvasProvider } from '@/services/canvas/core/IDataCanvasProvider.js';
import { InMemoryProvider } from '@/storage/providers/inMemory/inMemoryProvider.js';
import { BoundedCache } from '@/utils/cache/boundedCache.js';
import { type InstalledMetricReader, installMetricReader } from '../../helpers/metric-reader.js';

const context = {
  requestId: 'gauges',
  timestamp: '2026-01-01T00:00:00.000Z',
  tenantId: 'tenant-secret',
};

describe('registerCapacityGauges()', () => {
  let reader: InstalledMetricReader;

  beforeEach(() => {
    vi.useFakeTimers();
    reader = installMetricReader();
  });
  afterEach(async () => {
    await reader.uninstall();
    vi.useRealTimers();
  });

  /** Every service, on a canvas provider whose engines hold 1,000 bytes each. */
  function createServices() {
    const readEngine = vi.fn(async () => 1_000);
    const provider = {
      name: 'stub',
      destroyCanvas: async () => {},
      initCanvas: async () => {},
      memoryBytes: readEngine,
      shutdown: async () => {},
    } as unknown as IDataCanvasProvider;
    const registry = new CanvasRegistry(provider, {
      absoluteCapMs: 600_000,
      maxCanvasesPerTenant: 5,
      sweeperIntervalMs: 60_000,
      ttlMs: 600_000,
    });
    return {
      canvas: new DataCanvas(provider, registry),
      inMemoryStorage: new InMemoryProvider(),
      readEngine,
    };
  }

  /** The `mcp.*` values exported by one collection, keyed by name and, for a cache, its name. */
  async function exported(): Promise<Record<string, number>> {
    const values: Record<string, number> = {};
    for (const [name, { points }] of await reader.collect()) {
      if (!name.startsWith('mcp.') || name === 'mcp.canvas.events') continue;
      for (const { attributes, value } of points) {
        const cache = attributes['mcp.cache.name'];
        expect(attributes).toEqual(cache === undefined ? {} : { 'mcp.cache.name': cache });
        // Other suites' caches cannot be here, since each file loads its own modules.
        values[cache === undefined ? name : `${name}:${cache}`] = value;
      }
    }
    return values;
  }

  it('exports each source as it fills, and 0 once it is empty again', async () => {
    const { canvas, inMemoryStorage, readEngine } = createServices();
    registerCapacityGauges({ canvas, inMemoryStorage });
    expect(await exported()).toEqual({
      'mcp.canvas.active': 0,
      'mcp.canvas.memory': 0,
      'mcp.storage.entries': 0,
      'mcp.storage.memory': 0,
    });

    const cache = new BoundedCache<number>({
      name: 'documents',
      maxBytes: 10_000,
      sizeOf: (value) => value,
      ttlMs: 60_000,
    });
    cache.set('caller-key', 50);
    const { canvasId } = await canvas.acquire(undefined, context);
    await canvas.acquire(undefined, context);
    await inMemoryStorage.set('tenant-secret', 'storage-key', 'four', context);
    expect(await exported()).toMatchObject({ 'mcp.canvas.active': 2, 'mcp.canvas.memory': 0 });
    // Neither collection queried an engine; the sweep the first one asked for does.
    expect(readEngine).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readEngine).toHaveBeenCalledTimes(2);
    expect(await exported()).toEqual({
      'mcp.cache.entries:documents': 1,
      // 200 for bookkeeping, 20 for the key, 50 for the value.
      'mcp.cache.memory:documents': 270,
      'mcp.canvas.active': 2,
      'mcp.canvas.memory': 2_000,
      'mcp.storage.entries': 1,
      // 11 key characters and 6 of JSON.
      'mcp.storage.memory': 34,
    });

    cache.clear();
    await inMemoryStorage.clear('tenant-secret', context);
    await canvas.drop(canvasId, context);
    expect(await exported()).toMatchObject({ 'mcp.canvas.active': 1, 'mcp.canvas.memory': 1_000 });
    await canvas.shutdown(context);
    expect(await exported()).toEqual({
      'mcp.cache.entries:documents': 0,
      'mcp.cache.memory:documents': 0,
      'mcp.canvas.active': 0,
      'mcp.canvas.memory': 0,
      'mcp.storage.entries': 0,
      'mcp.storage.memory': 0,
    });
  });

  it('gives each gauge its unit, and says what the memory estimates leave out', async () => {
    const { canvas, inMemoryStorage } = createServices();
    registerCapacityGauges({ canvas, inMemoryStorage });
    // The cache gauges have a series only once a cache has had a name.
    new BoundedCache<number>({ name: 'units', maxBytes: 1_000, ttlMs: 1 });
    const collected = await reader.collect();
    expect(Object.fromEntries([...collected].map(([name, { unit }]) => [name, unit]))).toEqual({
      'mcp.cache.entries': '{entries}',
      'mcp.cache.memory': 'bytes',
      'mcp.canvas.active': '{canvases}',
      'mcp.canvas.memory': 'bytes',
      'mcp.storage.entries': '{entries}',
      'mcp.storage.memory': 'bytes',
    });
    const canvasMemory = collected.get('mcp.canvas.memory')?.description;
    expect(canvasMemory).toMatch(/spilled to disk/);
    expect(canvasMemory).toMatch(/overhead of a few MB/);
    expect(collected.get('mcp.storage.memory')?.description).toMatch(/per-entry overhead/);
    await canvas.shutdown(context);
  });
});
