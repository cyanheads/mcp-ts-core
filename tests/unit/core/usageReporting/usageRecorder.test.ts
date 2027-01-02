/**
 * @fileoverview The usage recorder: which counter each settled call adds to,
 * latency buckets, reason counting, the failure row each failed call adds to
 * (its kind, the 50-row cap, the overflow count), and the window swap.
 * @module tests/unit/core/usageReporting/usageRecorder.test
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import {
  createUsageRecorder,
  type UsageRecorder,
  type UsageWindow,
} from '@/core/usageReporting/usageRecorder.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { CANVAS_CAPACITY_EXHAUSTED_REASON } from '@/utils/internal/error-handler/mappings.js';
import { LATENCY_BOUNDS_MS } from '@/utils/telemetry/histogramBounds.js';
import { argumentRejectionFor, callOf, failedCall } from './usageFixtures.js';

/** An application root no stack frame resolves into, so every row's `frame` is `null`. */
const emptyRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-recorder-')));

afterAll(() => {
  rmSync(emptyRoot, { force: true, recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const T0 = new Date('2026-11-30T00:00:00.000Z');
const T1 = new Date('2026-11-30T12:00:00.000Z');
const T2 = new Date('2026-12-01T00:00:00.000Z');

function recorder(): UsageRecorder {
  return createUsageRecorder({ appRootDir: emptyRoot });
}

/** The window `recorder` holds after `calls`, which must be non-empty. */
function windowAfter(
  calls: ReadonlyArray<Parameters<UsageRecorder['record']>[0]>,
  target = recorder(),
): UsageWindow {
  for (const call of calls) target.record(call);
  const window = target.takeWindow(T1);
  if (!window) throw new Error('expected a window');
  return window;
}

type Tally = {
  cancelled: number;
  failed: number;
  latencyBuckets: number[];
  name: string;
  ok: number;
  reasons: Record<string, number>;
};
type Row = Record<string, unknown> & { count: number };

const toolOf = (window: UsageWindow) => window.tools[0] as Tally;
const rowsOf = (window: UsageWindow) => window.failures as Row[];

/** A failure whose kind differs from every other code's: a distinct row per code. */
const codedFailure = (code: number) =>
  failedCall(new McpError(code as JsonRpcErrorCode, 'x'), code);

describe('createUsageRecorder — counters', () => {
  it('adds each call to exactly one counter', () => {
    const window = windowAfter([
      callOf(),
      callOf({ settled: 'input_required' }),
      failedCall(new McpError(JsonRpcErrorCode.RequestCancelled, 'gone'), -32011),
      failedCall(new Error('url'), -32042),
      failedCall(new McpError(JsonRpcErrorCode.NotFound, 'nf', { reason: 'no_match' }), -32001),
    ]);
    expect(toolOf(window)).toMatchObject({ name: 'usage_search', ok: 3, cancelled: 1, failed: 1 });
    expect(toolOf(window).reasons).toEqual({ no_match: 1 });
    expect(rowsOf(window)).toHaveLength(1);
  });

  it('keeps a cancelled call out of reasons and failure rows', () => {
    const cancelled = new McpError(JsonRpcErrorCode.RequestCancelled, 'gone', {
      reason: 'zqx_reason',
    });
    const window = windowAfter([failedCall(cancelled, -32011)]);
    expect(toolOf(window)).toMatchObject({ cancelled: 1, failed: 0, reasons: {} });
    expect(window.failures).toEqual([]);
    expect(window.failuresOverflow).toBe(0);
  });

  it('counts each tool separately, in order of first call', () => {
    const window = windowAfter([
      callOf({ tool: 'b' }),
      callOf({ tool: 'a' }),
      callOf({ tool: 'b' }),
    ]);
    expect((window.tools as Tally[]).map(({ name, ok }) => [name, ok])).toEqual([
      ['b', 2],
      ['a', 1],
    ]);
  });

  it('buckets each measured duration and records none for a pre-handler rejection', () => {
    const durations = [0, 10, 10.01, 25, 59_999, 60_000, 60_000.01, 120_000];
    const { durationMs: _unmeasured, ...rejection } = failedCall(argumentRejectionFor({}), -32602);
    const window = windowAfter([
      ...durations.map((durationMs) => callOf({ durationMs })),
      rejection,
    ]);
    const buckets = toolOf(window).latencyBuckets;
    expect(buckets).toHaveLength(LATENCY_BOUNDS_MS.length + 1);
    expect(buckets).toEqual([2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2]);
    expect(toolOf(window).failed).toBe(1);
  });
});

describe('createUsageRecorder — reasons', () => {
  it.each([
    ['a declared reason', { reason: 'no_match' }, 'no_match'],
    ['invalid_arguments', { reason: 'invalid_arguments' }, 'invalid_arguments'],
    [
      'client_capability_missing, undeclared by the tool',
      { reason: 'client_capability_missing' },
      'client_capability_missing',
    ],
    ['a reason the tool never declared', { reason: 'zqx_made_up' }, 'undeclared'],
  ])('counts %s', (_case, data, expected) => {
    const window = windowAfter([
      failedCall(new McpError(JsonRpcErrorCode.NotFound, 'x', data), -32001),
    ]);
    expect(toolOf(window).reasons).toEqual({ [expected]: 1 });
    expect(rowsOf(window)[0]?.reason).toBe(expected);
  });

  it('adds a failure with no string reason to no reasons key', () => {
    const window = windowAfter([
      failedCall(new McpError(JsonRpcErrorCode.Forbidden, 'scope'), -32005),
      failedCall(new McpError(JsonRpcErrorCode.NotFound, 'x', { reason: 7 }), -32001),
      failedCall(Object.assign(new Error('plain'), { data: { reason: 'no_match' } }), -32603),
    ]);
    expect(toolOf(window)).toMatchObject({ failed: 3, reasons: {} });
    expect(rowsOf(window).map((row) => row.reason)).toEqual([null, null, null]);
  });
});

describe('createUsageRecorder — failure rows', () => {
  it.each([
    ['ServiceUnavailable', -32000, undefined, 'upstream'],
    ['RateLimited', -32003, undefined, 'upstream'],
    ['the canvas tenant cap', -32003, CANVAS_CAPACITY_EXHAUSTED_REASON, 'server'],
    ['InternalError', -32603, undefined, 'server'],
    ['InvalidParams', -32602, undefined, 'client'],
    ['Forbidden', -32005, undefined, 'client'],
  ])('takes the category of %s from the code', (_case, code, reason, category) => {
    const error = new McpError(code, 'x', reason === undefined ? undefined : { reason });
    expect(rowsOf(windowAfter([failedCall(error, code)]))[0]?.category).toBe(category);
  });

  it.each([
    [503, 503],
    [404, 404],
    [99, null],
    [600, null],
    [404.5, null],
    ['503', null],
  ])(
    'reads data.status %j as upstreamStatus %j, and leaves the category to the code',
    (status, expected) => {
      const error = new McpError(JsonRpcErrorCode.NotFound, 'x', { status });
      const row = rowsOf(windowAfter([failedCall(error, -32001)]))[0];
      expect(row).toMatchObject({ upstreamStatus: expected, category: 'client' });
    },
  );

  it.each([401, 402, 403])('counts an upstream %i as an upstream failure (#995)', (status) => {
    const error = new McpError(JsonRpcErrorCode.Forbidden, 'x', { status });
    const row = rowsOf(windowAfter([failedCall(error, -32005)]))[0];
    expect(row).toMatchObject({ category: 'upstream', code: -32005, upstreamStatus: status });
  });

  it('reads no status off a value that is not an McpError', () => {
    const error = Object.assign(new Error('x'), { status: 503, data: { status: 503 } });
    expect(rowsOf(windowAfter([failedCall(error, -32603)]))[0]?.upstreamStatus).toBeNull();
  });

  class ZqxCustomFailure extends Error {}
  const unnamed = class {};
  Object.defineProperty(unnamed, 'name', { value: 'not an identifier' });

  it.each([
    ['an McpError', new McpError(JsonRpcErrorCode.InternalError, 'x'), 'McpError'],
    ['a TypeError', new TypeError('x'), 'TypeError'],
    ['a subclass', new ZqxCustomFailure('x'), 'ZqxCustomFailure'],
    [
      'an own constructor field',
      Object.assign(new Error('x'), { constructor: { name: 'Leak' } }),
      'Error',
    ],
    ['a prototype-less object', Object.create(null), null],
    ['a thrown string', 'boom', null],
    ['a class whose name is no identifier', new unnamed(), null],
  ])('names the constructor of %s', (_case, error, expected) => {
    expect(rowsOf(windowAfter([failedCall(error, -32603)]))[0]?.errorConstructor).toBe(expected);
  });

  it('reads the issue code and declared field path of an argument rejection', () => {
    const rejection = argumentRejectionFor({ query: 'q', filters: [{ value: 1 }, { value: 'x' }] });
    const row = rowsOf(windowAfter([failedCall(rejection, -32602)]))[0];
    expect(row).toMatchObject({
      reason: 'invalid_arguments',
      code: -32602,
      category: 'client',
      issueCode: 'invalid_type',
      fieldPath: ['filters', '[]', 'value'],
    });
  });

  it('leaves the issue fields null on every other failure', () => {
    const error = new McpError(JsonRpcErrorCode.InvalidParams, 'x', {
      reason: 'no_match',
      issues: [{ code: 'invalid_type', path: ['query'] }],
    });
    expect(rowsOf(windowAfter([failedCall(error, -32602)]))[0]).toMatchObject({
      issueCode: null,
      fieldPath: null,
    });
  });

  it('leaves the issue fields null for an invalid_arguments refusal without a readable issue', () => {
    const error = new McpError(JsonRpcErrorCode.InvalidParams, 'x', {
      reason: 'invalid_arguments',
      issues: [{ code: 'Not A Code', path: 'query' }],
    });
    expect(rowsOf(windowAfter([failedCall(error, -32602)]))[0]).toMatchObject({
      issueCode: null,
      fieldPath: null,
    });
  });

  it('names the first stack frame inside the application root', () => {
    const repoRoot = process.cwd();
    const target = createUsageRecorder({ appRootDir: repoRoot });
    const row = rowsOf(windowAfter([failedCall(new Error('here'), -32603)], target))[0];
    const thisFile = relative(repoRoot, fileURLToPath(import.meta.url))
      .split('\\')
      .join('/');
    const frame = row?.frame as { file: string; line: number } | undefined;
    expect(frame?.file).toBe(thisFile);
    expect(frame?.line).toBeGreaterThan(0);
  });

  it('adds failures of one kind to one row and splits kinds that differ in any field', () => {
    const same = () => new McpError(JsonRpcErrorCode.NotFound, 'x', { reason: 'no_match' });
    const rows = rowsOf(
      windowAfter([
        failedCall(same(), -32001),
        failedCall(same(), -32001),
        failedCall(same(), -32001, { tool: 'other' }),
        failedCall(
          new McpError(JsonRpcErrorCode.NotFound, 'x', { reason: 'no_match', status: 404 }),
          -32001,
        ),
      ]),
    );
    expect(rows.map((row) => [row.tool, row.upstreamStatus, row.count])).toEqual([
      ['usage_search', null, 2],
      ['other', null, 1],
      ['usage_search', 404, 1],
    ]);
  });

  it('keeps the first 50 kinds and counts later kinds in failuresOverflow', () => {
    const calls = Array.from({ length: 55 }, (_, i) => codedFailure(-40_000 - i));
    // A kind already kept still counts in its row once the cap is reached.
    calls.push(codedFailure(-40_000));
    const window = windowAfter(calls);
    expect(window.failures).toHaveLength(50);
    expect(window.failuresOverflow).toBe(5);
    expect(rowsOf(window)[0]?.count).toBe(2);
    const counted =
      rowsOf(window).reduce((sum, row) => sum + row.count, 0) + window.failuresOverflow;
    expect(counted).toBe(toolOf(window).failed);
  });

  it('counts a failure whose fields throw on read without throwing', () => {
    const hostile = new Proxy(new Error('x'), {
      get() {
        throw new Error('trap');
      },
      getPrototypeOf() {
        throw new Error('trap');
      },
    });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const window = windowAfter([failedCall(hostile, -32603), failedCall(proxy, -32603)]);
    expect(toolOf(window).failed).toBe(2);
    expect(rowsOf(window)).toEqual([
      expect.objectContaining({ count: 2, errorConstructor: null, frame: null, reason: null }),
    ]);
  });
});

describe('createUsageRecorder — windows', () => {
  it('opens its first window when it is created', () => {
    vi.useFakeTimers({ now: T0, toFake: ['Date'] });
    const target = recorder();
    target.record(callOf());
    expect(target.takeWindow(T1)).toMatchObject({ windowStart: T0, windowEnd: T1 });
  });

  it('returns nothing for a window with no calls and starts the next window there', () => {
    const target = recorder();
    expect(target.takeWindow(T0)).toBeUndefined();
    target.record(callOf());
    expect(target.takeWindow(T1)).toMatchObject({ windowStart: T0, windowEnd: T1 });
  });

  it('snapshots and resets every counter', () => {
    const target = recorder();
    target.record(
      failedCall(new McpError(JsonRpcErrorCode.NotFound, 'x', { reason: 'no_match' }), -32001),
    );
    for (let i = 0; i < 50; i++) target.record(codedFailure(-40_000 - i));
    expect(target.takeWindow(T1)?.failuresOverflow).toBe(1);
    target.record(callOf());
    expect(target.takeWindow(T2)).toEqual({
      windowStart: T1,
      windowEnd: T2,
      tools: [expect.objectContaining({ ok: 1, failed: 0, reasons: {} })],
      failures: [],
      failuresOverflow: 0,
    });
    expect(target.takeWindow(T2)).toBeUndefined();
  });

  it('keeps two recorders apart: each window holds only the calls recorded on it', () => {
    const first = recorder();
    const second = recorder();
    first.record(callOf({ tool: 'a' }));
    second.record(callOf({ tool: 'b' }));
    second.record(callOf({ tool: 'b' }));
    expect(first.takeWindow(T1)?.tools).toEqual([expect.objectContaining({ name: 'a', ok: 1 })]);
    expect(second.takeWindow(T1)?.tools).toEqual([expect.objectContaining({ name: 'b', ok: 2 })]);
  });
});
