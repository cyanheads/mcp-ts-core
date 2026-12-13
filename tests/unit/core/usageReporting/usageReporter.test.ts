/**
 * @fileoverview The usage reporter: what a flush builds from the recorder's
 * window and the process identity, the single request it sends (and the
 * request options that keep it one-way), the strict-schema drop, the install
 * ID it reads once, and that a flush never rejects and never outlives its
 * timeout. One case posts to a loopback receiver this test starts and stops,
 * so the request is checked as the runtime's real `fetch` sends it.
 * @module tests/unit/core/usageReporting/usageReporter.test
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FRAMEWORK_VERSION } from '@/config/index.js';
import { UsageReport, type UsageReportPayload } from '@/core/usageReporting/usageReport.js';
import {
  createUsageReporter,
  type UsageReporterOptions,
} from '@/core/usageReporting/usageReporter.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { callOf, failedCall } from './usageFixtures.js';

const T0 = new Date('2026-11-30T00:00:00.000Z');
const T1 = new Date('2026-11-30T12:00:00.000Z');
const T2 = new Date('2026-12-01T00:00:00.000Z');
const ENDPOINT = new URL('https://reports.example.com/v1/usage?team=a');
const bun = (process.versions as { bun?: string }).bun;

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-reporter-')));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(base, { force: true, recursive: true });
});

/** A clock that reads each of `times` in turn, then keeps reading the last. */
function clock(...times: Date[]): () => Date {
  let index = 0;
  return () => times[Math.min(index++, times.length - 1)] as Date;
}

/** A `fetch` stub answering every request with `respond()`, capturing each request. */
function stubFetch(
  respond: () => Promise<Response> | Response = () => new Response(null, { status: 204 }),
) {
  return vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => await respond());
}

function reporterWith(overrides: Partial<UsageReporterOptions> = {}) {
  const fetch = stubFetch();
  const reporter = createUsageReporter({
    endpoint: ENDPOINT,
    server: { name: 'probe-mcp-server', version: '1.2.3' },
    transport: 'stdio',
    appRootDir: base,
    fetch: fetch as unknown as typeof globalThis.fetch,
    installIdDir: join(base, 'config'),
    now: clock(T0, T1, T2),
    ...overrides,
  });
  return { fetch, reporter };
}

/** The report the `n`th captured request carried. */
function sentReport(fetch: ReturnType<typeof stubFetch>, n = 0): UsageReportPayload {
  const init = fetch.mock.calls[n]?.[1];
  return UsageReport.parse(JSON.parse(String(init?.body)));
}

describe('createUsageReporter — what a flush sends', () => {
  it('sends nothing for a window with no calls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetch, reporter } = reporterWith();
    await reporter.flush(5000);
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('POSTs one strict report with the request options that keep it one-way', async () => {
    const { fetch, reporter } = reporterWith();
    reporter.recorder.record(callOf());
    reporter.recorder.record(callOf({ settled: 'input_required', durationMs: 30 }));
    reporter.recorder.record(
      failedCall(new McpError(JsonRpcErrorCode.NotFound, 'x', { reason: 'no_match' }), -32001),
    );
    await reporter.flush(5000);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [input, init] = fetch.mock.calls[0] ?? [];
    expect(String(input)).toBe(ENDPOINT.href);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `mcp-ts-core/${FRAMEWORK_VERSION}`,
      },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    const id = readFileSync(join(base, 'config', 'install-id'), 'utf8');
    expect(sentReport(fetch)).toEqual({
      schemaVersion: 1,
      reportId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      installId: createHmac('sha256', id).update('https://reports.example.com').digest('base64url'),
      installIdPersistent: true,
      windowStart: T0.toISOString(),
      windowEnd: T1.toISOString(),
      server: { name: 'probe-mcp-server', version: '1.2.3' },
      frameworkVersion: FRAMEWORK_VERSION,
      runtime:
        bun === undefined
          ? { name: 'node', version: process.versions.node }
          : { name: 'bun', version: bun },
      os: process.platform,
      arch: process.arch,
      transport: 'stdio',
      tools: [
        {
          name: 'usage_search',
          ok: 2,
          failed: 1,
          cancelled: 0,
          reasons: { no_match: 1 },
          latencyBuckets: [2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      ],
      failures: [
        {
          tool: 'usage_search',
          count: 1,
          code: -32001,
          category: 'client',
          reason: 'no_match',
          errorConstructor: 'McpError',
          frame: null,
          upstreamStatus: null,
          issueCode: null,
          fieldPath: null,
        },
      ],
      failuresOverflow: 0,
    });
  });

  it('chains windows, keeps one install ID for the process, and mints a report ID per report', async () => {
    const { fetch, reporter } = reporterWith();
    reporter.recorder.record(callOf());
    await reporter.flush(5000);
    // Read once per process: a later change to the file does not reach this reporter.
    writeFileSync(join(base, 'config', 'install-id'), '3b241101-e2bb-4255-8caf-4136c566a962');
    reporter.recorder.record(callOf());
    await reporter.flush(5000);

    const [first, second] = [sentReport(fetch, 0), sentReport(fetch, 1)];
    expect(second.windowStart).toBe(first.windowEnd);
    expect(second.windowEnd).toBe(T2.toISOString());
    expect(second.installId).toBe(first.installId);
    expect(second.reportId).not.toBe(first.reportId);
    expect(second.tools[0]?.ok).toBe(1);
  });

  it('marks an install ID it could not keep as not persistent', async () => {
    writeFileSync(join(base, 'file'), '');
    const { fetch, reporter } = reporterWith({ installIdDir: join(base, 'file', 'config') });
    reporter.recorder.record(callOf());
    await reporter.flush(5000);
    expect(sentReport(fetch).installIdPersistent).toBe(false);
  });

  it.each([
    [
      'a server name the schema refuses',
      { server: { name: '', version: '1.0.0' } },
      'usage_search',
    ],
    ['a tool name past 128 characters', {}, 't'.repeat(129)],
  ])('drops a report with %s without a request', async (_case, overrides, toolName) => {
    const { fetch, reporter } = reporterWith(overrides);
    reporter.recorder.record(callOf({ tool: toolName }));
    await reporter.flush(5000);
    // The dropped window is gone, not retried.
    await reporter.flush(5000);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createUsageReporter — the response and failures', () => {
  it('cancels the response body unread and ignores the status', async () => {
    const cancel = vi.fn();
    const fetch = stubFetch(() => new Response(new ReadableStream({ cancel }), { status: 500 }));
    const { reporter } = reporterWith({ fetch: fetch as unknown as typeof globalThis.fetch });
    reporter.recorder.record(callOf());
    await reporter.flush(5000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('resolves when the request fails', async () => {
    const fetch = stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    const { reporter } = reporterWith({ fetch: fetch as unknown as typeof globalThis.fetch });
    reporter.recorder.record(callOf());
    await expect(reporter.flush(5000)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('bounds the request with the given timeout and resolves when it fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = Promise.withResolvers<void>();
    let seen: AbortSignal | undefined;
    const fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      seen = init?.signal ?? undefined;
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const { reporter } = reporterWith({ fetch: fetch as unknown as typeof globalThis.fetch });
    reporter.recorder.record(callOf());
    const flushed = reporter.flush(1500);
    await started.promise;
    vi.advanceTimersByTime(1499);
    expect(seen?.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(flushed).resolves.toBeUndefined();
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toMatchObject({ name: 'TimeoutError' });
  });

  it('resolves at the timeout even when the request ignores its signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => {
      started.resolve();
      return response.promise;
    });
    const { reporter } = reporterWith({ fetch: fetch as unknown as typeof globalThis.fetch });
    reporter.recorder.record(callOf());
    const flushed = reporter.flush(1500);
    await started.promise;
    vi.advanceTimersByTime(1500);
    await expect(flushed).resolves.toBeUndefined();
    response.resolve(new Response(null, { status: 204 }));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createUsageReporter — a loopback receiver', () => {
  interface Received {
    body: string;
    headers: IncomingHttpHeaders;
    method: string | undefined;
    url: string | undefined;
  }

  /** Starts a loopback receiver; `redirect` answers the report with a 302 to another path. */
  async function receiver(redirect: boolean) {
    const received: Received[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          body: Buffer.concat(chunks).toString('utf8'),
          headers: request.headers,
          method: request.method,
          url: request.url,
        });
        if (redirect && request.url === '/usage') {
          response.writeHead(302, { Location: '/elsewhere' }).end();
        } else {
          response.writeHead(200, { 'Content-Type': 'text/plain' }).end('ignored body');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const close = () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return { close, endpoint: new URL(`http://127.0.0.1:${port}/usage?k=v`), received };
  }

  it('delivers the report as the runtime fetch sends it, with no credentials', async () => {
    const target = await receiver(false);
    try {
      const reporter = createUsageReporter({
        endpoint: target.endpoint,
        server: { name: 'probe-mcp-server', version: '1.2.3' },
        transport: 'http',
        appRootDir: base,
        installIdDir: join(base, 'config'),
      });
      reporter.recorder.record(callOf());
      await reporter.flush(5000);
      expect(target.received).toHaveLength(1);
      const [request] = target.received;
      expect(request).toMatchObject({ method: 'POST', url: '/usage?k=v' });
      expect(request?.headers['user-agent']).toBe(`mcp-ts-core/${FRAMEWORK_VERSION}`);
      expect(request?.headers['content-type']).toBe('application/json');
      expect(request?.headers.cookie).toBeUndefined();
      expect(request?.headers.authorization).toBeUndefined();
      expect(UsageReport.parse(JSON.parse(request?.body ?? '')).transport).toBe('http');
    } finally {
      await target.close();
    }
  });

  it('does not follow a redirect', async () => {
    const target = await receiver(true);
    try {
      const reporter = createUsageReporter({
        endpoint: target.endpoint,
        server: { name: 'probe-mcp-server', version: '1.2.3' },
        transport: 'stdio',
        appRootDir: base,
        installIdDir: join(base, 'config'),
      });
      reporter.recorder.record(callOf());
      await expect(reporter.flush(5000)).resolves.toBeUndefined();
      expect(target.received.map((request) => request.url)).toEqual(['/usage?k=v']);
    } finally {
      await target.close();
    }
  });
});
