/**
 * @fileoverview The observable gauges `createApp()` registers: the process's own memory and event
 * loop, and what the server holds in it (open canvases, in-memory storage, caches). A gauge binds to
 * the `MeterProvider` in place when it is created, so both functions run after
 * `initializeOpenTelemetry()`.
 * @module src/core/gauges
 */

import type { DataCanvas } from '@/services/canvas/core/DataCanvas.js';
import type { InMemoryProvider } from '@/storage/providers/inMemory/inMemoryProvider.js';
import { type CacheUsage, cacheUsage } from '@/utils/cache/cacheUsage.js';
import { ATTR_MCP_CACHE_NAME } from '@/utils/telemetry/attributes.js';
import { createObservableGauge, getMeter } from '@/utils/telemetry/metrics.js';

/** Registers the `process.*` gauges this runtime can measure. */
export async function registerProcessGauges(): Promise<void> {
  if (typeof process === 'undefined') return;

  if (typeof process.memoryUsage === 'function') {
    // Share a single memoryUsage() syscall across the three gauge callbacks per collection cycle. The snapshot is refreshed at most once per 100 ms.
    let memSnapshot: NodeJS.MemoryUsage | undefined;
    let memSnapshotTs = 0;
    const getMemSnapshot = (): NodeJS.MemoryUsage => {
      const now = Date.now();
      if (!memSnapshot || now - memSnapshotTs > 100) {
        memSnapshot = process.memoryUsage();
        memSnapshotTs = now;
      }
      return memSnapshot;
    };

    createObservableGauge(
      'process.memory.rss',
      'Process resident set size',
      () => getMemSnapshot().rss,
      'bytes',
    );
    createObservableGauge(
      'process.memory.heap_used',
      'V8 heap memory used',
      () => getMemSnapshot().heapUsed,
      'bytes',
    );
    createObservableGauge(
      'process.memory.heap_total',
      'V8 total heap size',
      () => getMemSnapshot().heapTotal,
      'bytes',
    );
  }
  if (typeof process.uptime === 'function') {
    createObservableGauge(
      'process.uptime',
      'Process uptime in seconds',
      () => process.uptime(),
      's',
    );
  }

  try {
    const { monitorEventLoopDelay, performance } = await import('node:perf_hooks');
    const eld = monitorEventLoopDelay({ resolution: 20 });
    eld.enable();
    createObservableGauge(
      'process.event_loop.delay',
      'Event loop delay p99 in milliseconds',
      () => eld.percentile(99) / 1e6, // ns → ms
      'ms',
    );
    let prevELU = performance.eventLoopUtilization();
    createObservableGauge(
      'process.event_loop.utilization',
      'Event loop utilization ratio (0 = idle, 1 = saturated)',
      () => {
        const current = performance.eventLoopUtilization();
        const delta = performance.eventLoopUtilization(prevELU, current);
        prevELU = current;
        return delta.utilization;
      },
      '1',
    );
  } catch {
    // perf_hooks unavailable in this runtime — skip silently
  }
}

/** The services whose holdings are measured. A server without one gets no gauge for it. */
export interface MeasuredServices {
  canvas?: DataCanvas | undefined;
  inMemoryStorage?: InMemoryProvider | undefined;
}

/**
 * Registers the gauges for what fills the process's memory. Each callback adds up counts already
 * kept, so a collection never queries a canvas engine or walks a store.
 */
export function registerCapacityGauges({ canvas, inMemoryStorage }: MeasuredServices): void {
  if (canvas) {
    createObservableGauge(
      'mcp.canvas.active',
      'Open canvases',
      () => canvas.totalActive(),
      '{canvases}',
    );
    if (canvas.measuresMemory) {
      createObservableGauge(
        'mcp.canvas.memory',
        "Memory the open canvases' staged tables and running queries hold, as of the last canvas sweep. Leaves out blocks spilled to disk and each engine's own overhead of a few MB, so an empty canvas is 0",
        () => canvas.memoryBytes(),
        'bytes',
      );
    }
  }

  if (inMemoryStorage) {
    createObservableGauge(
      'mcp.storage.entries',
      'Entries held by in-memory storage',
      () => inMemoryStorage.size,
      '{entries}',
    );
    createObservableGauge(
      'mcp.storage.memory',
      'Estimated memory of the keys and JSON values in in-memory storage, at two bytes a character: about twice the real heap for ASCII text. Leaves out per-entry overhead',
      () => inMemoryStorage.memoryBytes,
      'bytes',
    );
  }

  // Registered with no cache yet, since a server can create one at any time.
  registerCacheGauge('mcp.cache.entries', 'Entries held by each cache', '{entries}', 'entries');
  registerCacheGauge(
    'mcp.cache.memory',
    'Memory each cache counts against its byte budget: keys, estimated values, and bookkeeping',
    'bytes',
    'bytes',
  );
}

/** One series a cache name, which `createObservableGauge()` cannot observe. */
function registerCacheGauge(
  name: string,
  description: string,
  unit: string,
  field: keyof CacheUsage,
): void {
  getMeter()
    .createObservableGauge(name, { description, unit })
    .addCallback((result) => {
      for (const [cacheName, usage] of cacheUsage()) {
        result.observe(usage[field], { [ATTR_MCP_CACHE_NAME]: cacheName });
      }
    });
}
