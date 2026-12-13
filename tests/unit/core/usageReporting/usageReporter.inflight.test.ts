/**
 * @fileoverview A flush that starts while an earlier flush's request is still
 * open — the shutdown send arriving during the daily one — waits for that
 * request too, within its own timeout, so the process does not exit with the
 * earlier window unsent. Each window is still sent exactly once.
 * @module tests/unit/core/usageReporting/usageReporter.inflight.test
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UsageReport } from '@/core/usageReporting/usageReport.js';
import { createUsageReporter } from '@/core/usageReporting/usageReporter.js';
import { callOf } from './usageFixtures.js';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-inflight-')));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(base, { force: true, recursive: true });
});

/** One event-loop turn: every microtask queued so far has run. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function reporterWith(fetch: unknown) {
  return createUsageReporter({
    endpoint: new URL('https://reports.example.com/v1/usage'),
    server: { name: 'probe-mcp-server', version: '1.2.3' },
    transport: 'stdio',
    appRootDir: base,
    fetch: fetch as typeof globalThis.fetch,
    installIdDir: join(base, 'config'),
  });
}

describe('createUsageReporter — overlapping flushes', () => {
  it('waits for an earlier request still in flight, and sends each window once', async () => {
    const answered: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const tools = UsageReport.parse(JSON.parse(String(init?.body))).tools.map((t) => t.name);
      if (fetch.mock.calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      answered.push(tools.join(','));
      return new Response(null, { status: 204 });
    });
    const reporter = reporterWith(fetch);

    reporter.recorder.record(callOf({ tool: 'daily_window' }));
    const daily = reporter.flush(5_000);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    reporter.recorder.record(callOf({ tool: 'shutdown_window' }));
    let shutdownSettled = false;
    const shutdown = reporter.flush(1_500).then(() => {
      shutdownSettled = true;
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await nextTurn();
    // Its own request is answered; the daily one is not, so it is still waiting.
    expect(answered).toEqual(['shutdown_window']);
    expect(shutdownSettled).toBe(false);

    releaseFirst();
    await shutdown;
    expect(answered).toEqual(['shutdown_window', 'daily_window']);
    await daily;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('still settles at its own timeout when the earlier request never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (fetch.mock.calls.length === 1) {
        first.resolve();
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      second.resolve();
      return new Response(null, { status: 204 });
    });
    const reporter = reporterWith(fetch);

    reporter.recorder.record(callOf({ tool: 'daily_window' }));
    const daily = reporter.flush(60_000);
    await first.promise;

    reporter.recorder.record(callOf({ tool: 'shutdown_window' }));
    // Resolves (never rejects) once its own 100 ms signal fires, though the daily request is still open.
    const shutdown = reporter.flush(100);
    await second.promise;
    vi.advanceTimersByTime(100);
    await expect(shutdown).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    vi.advanceTimersByTime(59_900);
    await daily;
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
