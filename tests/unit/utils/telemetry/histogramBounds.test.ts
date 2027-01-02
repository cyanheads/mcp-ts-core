/**
 * @fileoverview The bucket layouts the framework's histograms export (#991),
 * read through a real OpenTelemetry SDK.
 * @module tests/unit/utils/telemetry/histogramBounds.test
 */

import { readFileSync } from 'node:fs';
import { glob } from 'node:fs/promises';
import type { Histogram } from '@opentelemetry/sdk-metrics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSpeechMetrics } from '@/services/speech/core/speechMetrics.js';
import { StorageService } from '@/storage/core/StorageService.js';
import { InMemoryProvider } from '@/storage/providers/inMemory/inMemoryProvider.js';
import {
  measurePromptGeneration,
  measureResourceExecution,
  measureToolExecution,
} from '@/utils/internal/performance.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { createHistogram } from '@/utils/telemetry/metrics.js';
import { type InstalledMetricReader, installMetricReader } from '../../../helpers/metric-reader.js';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.215.14', family: 4 }],
  resolve4: async () => [],
  resolve6: async () => [],
}));

const MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const BYTES = [256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304];
const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60];

describe('histogram bucket bounds (#991)', () => {
  const context = { requestId: 'bounds-1', tenantId: 'default', timestamp: '2026-01-01T00:00:00Z' };
  let reader: InstalledMetricReader;

  beforeEach(() => {
    reader = installMetricReader();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await reader.uninstall();
  });

  /** The one exported point of each histogram recorded, as its bucket layout and the bound its value sits under. */
  async function layouts() {
    const collected = await reader.collect();
    return (name: string) => {
      const point = collected.get(name)?.points[0]?.value as unknown as Histogram | undefined;
      if (!point) throw new Error(`No point exported for ${name}.`);
      const { boundaries, counts } = point.buckets;
      return { boundaries, under: boundaries[counts.findIndex((count) => count > 0)] };
    };
  }

  it('sizes a tool call’s duration and payloads by their units', async () => {
    await measureToolExecution(
      async () => ({ text: 'x'.repeat(50_000) }),
      { ...context, toolName: 'sized' },
      { query: 'x' },
    );
    const of = await layouts();

    expect(of('mcp.tool.duration').boundaries).toEqual(MS);
    expect(of('mcp.tool.input_bytes')).toEqual({ boundaries: BYTES, under: 256 });
    expect(of('mcp.tool.output_bytes')).toEqual({ boundaries: BYTES, under: 65536 });
  });

  it('sizes resource reads and prompts the same way, and leaves the message count on the defaults', async () => {
    await measureResourceExecution(
      async () => ({ data: 'hello' }),
      { ...context, resourceName: 'sized' },
      { mimeType: 'application/json', uri: 'test://sized' },
    );
    await measurePromptGeneration(
      async () => [{ content: { text: 'hi', type: 'text' }, role: 'user' }],
      { ...context, promptName: 'sized' },
      { topic: 'x' },
    );
    const of = await layouts();

    for (const name of ['mcp.resource.duration', 'mcp.prompt.duration']) {
      expect(of(name).boundaries).toEqual(MS);
    }
    for (const name of [
      'mcp.resource.output_bytes',
      'mcp.prompt.input_bytes',
      'mcp.prompt.output_bytes',
    ]) {
      expect(of(name).boundaries).toEqual(BYTES);
    }
    // The SDK's own defaults, which fit a count.
    expect(of('mcp.prompt.message_count').boundaries.slice(0, 3)).toEqual([0, 5, 10]);
  });

  it('puts an upstream request under a second in a bucket of its own size', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    await (await fetchWithTimeout('https://api.example.com/data', 5000, context)).text();
    const request = (await layouts())('http.client.request.duration');

    expect(request.boundaries).toEqual(SECONDS);
    expect(request.under).toBeLessThan(5);
  });

  it('sizes storage and speech durations in milliseconds', async () => {
    await new StorageService(new InMemoryProvider()).set('item/1', 1, context);
    getSpeechMetrics().speechOpDuration.record(40);
    const of = await layouts();

    expect(of('mcp.storage.duration').boundaries).toEqual(MS);
    expect(of('mcp.speech.duration')).toEqual({ boundaries: MS, under: 50 });
  });

  it('exports the bounds a server passes, and the SDK defaults without them', async () => {
    createHistogram('sized.by.server', 'Rows per page', '{rows}', [1, 10, 100]).record(40);
    createHistogram('sized.by.default', 'Rows per page', '{rows}').record(40);
    const of = await layouts();

    expect(of('sized.by.server')).toEqual({ boundaries: [1, 10, 100], under: 100 });
    expect(of('sized.by.default').boundaries.at(-1)).toBe(10_000);
  });

  it('gives every framework histogram the list for its unit', async () => {
    const LISTS = {
      bytes: 'PAYLOAD_BOUNDS_BYTES',
      ms: 'LATENCY_BOUNDS_MS',
      s: 'REQUEST_DURATION_BOUNDS_S',
    };
    const onDefaults: string[] = [];
    const sized: string[] = [];
    for await (const file of glob('src/**/*.ts')) {
      const calls = readFileSync(file, 'utf8').matchAll(
        /(?<!\* .*)createHistogram\(\s*'([^']+)',\s*'[^']*',\s*'([^']+)',?\s*(\w+)?,?\s*\)/g,
      );
      for (const [, name = '', unit = '', bounds] of calls) {
        if (bounds === undefined) onDefaults.push(name);
        else {
          sized.push(name);
          expect({ bounds, name }).toEqual({ bounds: LISTS[unit as keyof typeof LISTS], name });
        }
      }
    }

    expect(onDefaults.sort()).toEqual(['mcp.prompt.message_count', 'mcp.session.duration']);
    expect(sized).toHaveLength(15);
  });
});
