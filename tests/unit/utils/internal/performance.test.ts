/**
 * @fileoverview Unit tests for the performance measurement helper.
 * @module tests/utils/internal/performance.test
 */

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { z } from 'zod';

import { InputRequiredSignal } from '../../../../src/mcp-server/inputRequired.js';
import { JsonRpcErrorCode, McpError } from '../../../../src/types-global/errors.js';
import { logger } from '../../../../src/utils/internal/logger.js';
import {
  measurePromptGeneration,
  measureResourceExecution,
  measureToolExecution,
  recordToolRejection,
} from '../../../../src/utils/internal/performance.js';

// Shared OTel metric mocks (hoisted for vi.mock factory)
const {
  mockCounterAdd,
  mockErrorCounterAdd,
  mockHistogramRecord,
  mockRecordToolCall,
  mockUpDownCounterAdd,
} = vi.hoisted(() => ({
  mockCounterAdd: vi.fn(),
  mockErrorCounterAdd: vi.fn(),
  mockHistogramRecord: vi.fn(),
  mockRecordToolCall: vi.fn(),
  mockUpDownCounterAdd: vi.fn(),
}));

vi.mock('../../../../src/utils/telemetry/metrics.js', () => ({
  createCounter: vi.fn((name: string) => ({
    add: name.endsWith('.errors') ? mockErrorCounterAdd : mockCounterAdd,
  })),
  createHistogram: vi.fn(() => ({ record: mockHistogramRecord })),
  createUpDownCounter: vi.fn(() => ({ add: mockUpDownCounterAdd })),
}));

/**
 * A JSON-shaped payload for the counts in #889: escapes, non-Latin-1 and astral
 * text, a lone surrogate, omitted members and elements, a non-finite number, a
 * `toJSON`, and a string long enough to be counted in slices.
 */
const jsonShapedPayload = () => ({
  query: 'naïve "café"\n\t\\',
  lone: 'x\ud800',
  tags: ['a', undefined, 'b'],
  skipped: undefined,
  ratio: Number.NaN,
  at: new Date(0),
  body: 'é😀 line\n'.repeat(100),
  nested: { n: -1.5e300, ok: true, none: null },
});

/** `JSON.stringify` calls that received one of `payloads` itself. */
const callsReceiving = (stringify: MockInstance, ...payloads: unknown[]): unknown[][] =>
  stringify.mock.calls.filter(([value]) => payloads.includes(value));

/** `{ a: { a: … 'leaf' } }`, `depth` objects deep. */
const nested = (depth: number): unknown => {
  let value: unknown = 'leaf';
  for (let level = 0; level < depth; level++) value = { a: value };
  return value;
};

describe('measureToolExecution', () => {
  const span = {
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
  const tracer = {
    startActiveSpan: vi.fn(async (_name, callback) => callback(span as never)),
  };
  let tracerSpy: MockInstance;
  let infoSpy: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as never);
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    tracerSpy.mockRestore();
    infoSpy.mockRestore();
  });

  /**
   * Histogram records carrying the tool name alone — `mcp.tool.input_bytes`
   * then `mcp.tool.output_bytes`, in emission order. `mcp.tool.duration` also
   * carries the success attribute, so it never matches.
   */
  const byteRecords = (toolName: string): [number, Record<string, unknown>][] =>
    mockHistogramRecord.mock.calls.filter(([, attrs]) => {
      const map = attrs as Record<string, unknown>;
      return map['mcp.tool.name'] === toolName && Object.keys(map).length === 1;
    }) as [number, Record<string, unknown>][];

  it('records success metrics and returns the tool result', async () => {
    const result = await measureToolExecution(
      async () => ({ message: 'ok' }),
      {
        toolName: 'test-tool',
        requestId: 'req-1',
        timestamp: new Date().toISOString(),
      },
      { input: 'value' },
    );

    expect(result).toEqual({ message: 'ok' });
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.isSuccess).toBe(true);
    expect((logMeta as any).extra.metrics.errorCode).toBeUndefined();
    // `{"input":"value"}` and `{"message":"ok"}`.
    expect((logMeta as any).extra.metrics.inputBytes).toBe(17);
    expect((logMeta as any).extra.metrics.outputBytes).toBe(16);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttributes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        'mcp.tool.duration_ms': expect.any(Number),
        'mcp.tool.success': true,
      }),
    );
    expect(span.end).toHaveBeenCalled();
  });

  it('records OTel metric counter and histogram on success', async () => {
    await measureToolExecution(
      async () => ({ message: 'ok' }),
      { toolName: 'metric-tool', requestId: 'req-m1', timestamp: new Date().toISOString() },
      { input: 'v' },
    );

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'metric-tool',
      'mcp.tool.success': true,
      'mcp.tool.outcome': 'ok',
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.tool.name': 'metric-tool',
      'mcp.tool.success': true,
    });
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();
  });

  describe('mcp.tool.param.usage', () => {
    /** The `mcp.tool.param.usage` increments, in emission order. */
    const paramAdds = () =>
      mockCounterAdd.mock.calls.filter(([, attrs]) => 'mcp.tool.param' in (attrs as object));

    it('counts each top-level input key once, not the keys nested under it', async () => {
      await measureToolExecution(
        async () => ({ message: 'ok' }),
        { toolName: 'param-tool', requestId: 'req-p1', timestamp: new Date().toISOString() },
        { query: 'x', filter: { status: 'open' } },
      );

      expect(paramAdds()).toEqual([
        [1, { 'mcp.tool.name': 'param-tool', 'mcp.tool.param': 'query' }],
        [1, { 'mcp.tool.name': 'param-tool', 'mcp.tool.param': 'filter' }],
      ]);
    });

    it('counts nothing for an input that is not an object', async () => {
      await measureToolExecution(
        async () => ({ message: 'ok' }),
        { toolName: 'param-tool', requestId: 'req-p2', timestamp: new Date().toISOString() },
        'raw',
      );

      expect(paramAdds()).toEqual([]);
    });
  });

  it('records OTel error counter on failure', async () => {
    await expect(
      measureToolExecution(
        async () => {
          throw new McpError(JsonRpcErrorCode.InternalError, 'fail');
        },
        { toolName: 'err-tool', requestId: 'req-m2', timestamp: new Date().toISOString() },
        {},
      ),
    ).rejects.toThrow();

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'err-tool',
      'mcp.tool.success': false,
      'mcp.tool.outcome': 'error',
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.tool.name': 'err-tool',
      'mcp.tool.success': false,
    });
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'err-tool',
      'mcp.tool.error_category': 'server',
      'mcp.tool.outcome': 'error',
    });
  });

  // Issue #275 — the single `getErrorCategory` call site. It already holds the
  // error data inside the `McpError` branch, so the canvas capacity refusal is
  // separable from upstream throttling without a new code or counter.
  describe('error_category reads the error data alongside the code (#275)', () => {
    /** Runs a failing tool call and returns the `mcp.tool.errors` attributes. */
    async function categoryFor(
      data: Record<string, unknown> | undefined,
    ): Promise<string | undefined> {
      await expect(
        measureToolExecution(
          async () => {
            throw new McpError(JsonRpcErrorCode.RateLimited, 'capped', data);
          },
          { toolName: 'cap-tool', requestId: 'req-cap', timestamp: new Date().toISOString() },
          {},
        ),
      ).rejects.toThrow();
      const call = mockErrorCounterAdd.mock.calls.at(-1);
      return (call?.[1] as Record<string, string> | undefined)?.['mcp.tool.error_category'];
    }

    it('files the canvas capacity refusal under server', async () => {
      expect(await categoryFor({ reason: 'canvas_capacity_exhausted', retryable: true })).toBe(
        'server',
      );
    });

    it.each([
      ['an unrelated reason', { reason: 'ncbi_throttled' }],
      ['no data at all', undefined],
    ])('leaves every other RateLimited upstream — %s', async (_label, data) => {
      expect(await categoryFor(data)).toBe('upstream');
    });
  });

  // Issue #546 — `mcp.tool.outcome` separates a caller hang-up from a failure
  // on the call and error counters; `mcp.tool.duration` keeps its attributes.
  describe('mcp.tool.outcome on calls and errors (#546)', () => {
    const run = (name: string, logic: () => Promise<unknown>) =>
      measureToolExecution(
        logic,
        { toolName: name, requestId: 'req-o', timestamp: new Date().toISOString() },
        {},
      );

    it('records ok for a success, on calls only', async () => {
      await run('outcome-ok', async () => ({ ok: true }));

      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-ok',
        'mcp.tool.success': true,
        'mcp.tool.outcome': 'ok',
      });
      expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
        'mcp.tool.name': 'outcome-ok',
        'mcp.tool.success': true,
      });
      expect(mockErrorCounterAdd).not.toHaveBeenCalled();
    });

    it('records error for a failure, on calls and errors', async () => {
      await expect(
        run('outcome-error', async () => {
          throw new McpError(JsonRpcErrorCode.NotFound, 'gone');
        }),
      ).rejects.toThrow('gone');

      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-error',
        'mcp.tool.success': false,
        'mcp.tool.outcome': 'error',
      });
      expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
        'mcp.tool.name': 'outcome-error',
        'mcp.tool.success': false,
      });
      expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-error',
        'mcp.tool.error_category': 'client',
        'mcp.tool.outcome': 'error',
      });
    });

    it('records cancelled for a RequestCancelled, paired with client', async () => {
      await expect(
        run('outcome-cancelled', async () => {
          throw new McpError(JsonRpcErrorCode.RequestCancelled, 'caller went away');
        }),
      ).rejects.toThrow('caller went away');

      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-cancelled',
        'mcp.tool.success': false,
        'mcp.tool.outcome': 'cancelled',
      });
      expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-cancelled',
        'mcp.tool.error_category': 'client',
        'mcp.tool.outcome': 'cancelled',
      });
    });

    it('records ok for an input_required round', async () => {
      const signal = new InputRequiredSignal({ type: 'input_required', requests: [] } as never);
      await expect(
        run('outcome-input', async () => {
          throw signal;
        }),
      ).rejects.toBe(signal);

      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'outcome-input',
        'mcp.tool.success': true,
        'mcp.tool.outcome': 'ok',
      });
      expect(mockErrorCounterAdd).not.toHaveBeenCalled();
    });
  });

  // Issue #480 — a non-McpError is filed under the category of the code the
  // caller receives, the one `mcp.errors.classified` records for the same call.
  describe('error_category classifies a non-McpError the way the wire does (#480)', () => {
    /** Runs a tool whose logic throws `thrown` and returns the `mcp.tool.errors` attributes. */
    async function errorAttributesFor(thrown: unknown): Promise<Record<string, unknown>> {
      await expect(
        measureToolExecution(
          async () => {
            throw thrown;
          },
          { toolName: 'classify-tool', requestId: 'req-c', timestamp: new Date().toISOString() },
          {},
        ),
      ).rejects.toBe(thrown);
      const call = mockErrorCounterAdd.mock.calls.at(-1);
      if (!call) throw new Error('mcp.tool.errors was never incremented');
      return call[1] as Record<string, unknown>;
    }

    it.each([
      ['Error("boom")', new Error('boom'), 'server'],
      ['Error("Request timed out")', new Error('Request timed out'), 'upstream'],
      ['Error("status code 503")', new Error('status code 503'), 'upstream'],
      ['a handler-thrown ZodError', z.number().safeParse('x').error, 'client'],
      ['a stack overflow RangeError', new RangeError('Maximum call stack size exceeded'), 'server'],
      ['a thrown string', 'string failure', 'server'],
    ])('files %s under its wire category', async (_label, thrown, category) => {
      expect((await errorAttributesFor(thrown))['mcp.tool.error_category']).toBe(category);
    });

    it('keeps the span and completion-log error code unclassified', async () => {
      await errorAttributesFor(new Error('Request timed out'));

      expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.error_code', 'UNHANDLED_ERROR');
      const call = infoSpy.mock.calls.at(-1);
      if (!call) throw new Error('infoSpy was not called');
      expect((call[1] as any).extra.metrics.errorCode).toBe('UNHANDLED_ERROR');
    });
  });

  it('captures error metadata and rethrows the original McpError', async () => {
    const failure = new McpError(JsonRpcErrorCode.InternalError, 'boom');

    await expect(
      measureToolExecution(
        async () => {
          throw failure;
        },
        {
          toolName: 'failing-tool',
          requestId: 'req-2',
          timestamp: new Date().toISOString(),
        },
        { payload: 'data' },
      ),
    ).rejects.toBe(failure);

    expect(span.recordException).toHaveBeenCalledWith(failure);
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'boom',
    });
    expect(span.setAttribute).toHaveBeenCalledWith(
      'mcp.tool.error_code',
      String(JsonRpcErrorCode.InternalError),
    );
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.isSuccess).toBe(false);
    expect((logMeta as any).extra.metrics.errorCode).toBe(String(JsonRpcErrorCode.InternalError));
  });

  it.each([
    ['stack', 'boom'],
    ['message', '[Unreadable]'],
    ['name', 'boom'],
  ])(
    'rethrows an Error whose %s getter throws as itself, the span marked failed (#697)',
    async (key, message) => {
      const failure = Object.defineProperty(new Error('boom'), key, {
        configurable: true,
        get() {
          throw new Error(`${key} getter`);
        },
      });
      // The OTel SDK's recordException reads code, name, message, and stack unguarded.
      span.recordException.mockImplementationOnce((e: Error) => {
        void [e.name, e.message, e.stack];
      });

      await expect(
        measureToolExecution(
          async () => {
            throw failure;
          },
          { toolName: 'unreadable-tool', requestId: 'req-u', timestamp: new Date().toISOString() },
          {},
        ),
      ).rejects.toBe(failure);

      expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message });
      expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.error_code', 'UNHANDLED_ERROR');
    },
  );

  describe('a thrown McpError or value it cannot read (#697)', () => {
    /** `target` with an own `key` whose read throws. */
    function unreadable<T extends object>(target: T, key: string): T {
      return Object.defineProperty(target, key, {
        configurable: true,
        get() {
          throw new Error(`${key} getter`);
        },
      });
    }

    /** A revoked Proxy: every operation on it, `instanceof` included, throws. */
    function revoked(): object {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    }

    /** A rate-limit refusal, the one code whose category reads `data`. */
    const busy = () =>
      new McpError(JsonRpcErrorCode.RateLimited, 'busy', { reason: 'canvas_capacity_exhausted' });

    it.each([
      [
        'an McpError whose code cannot be read',
        () => unreadable(busy(), 'code'),
        '-32603',
        'server',
      ],
      [
        'an McpError whose data cannot be read',
        () => unreadable(busy(), 'data'),
        '-32003',
        'upstream',
      ],
      [
        'an McpError whose data is a revoked Proxy',
        () =>
          Object.defineProperty(busy(), 'data', {
            configurable: true,
            enumerable: true,
            value: revoked(),
          }),
        '-32003',
        'upstream',
      ],
      [
        'an McpError whose isInputRequiredSignal cannot be read',
        () => unreadable(busy(), 'isInputRequiredSignal'),
        '-32003',
        'server',
      ],
      ['a revoked Proxy', revoked, 'UNKNOWN_ERROR', 'server'],
    ])(
      'rethrows %s as itself, with the code and category it can read',
      async (_label, make, code, category) => {
        const failure = make();

        await expect(
          measureToolExecution(
            async () => {
              throw failure;
            },
            { toolName: 'hostile-tool', requestId: 'req-h', timestamp: new Date().toISOString() },
            {},
          ),
        ).rejects.toBe(failure);

        expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.error_code', code);
        const errors = mockErrorCounterAdd.mock.calls.at(-1)?.[1] as Record<string, unknown>;
        expect(errors['mcp.tool.error_category']).toBe(category);
        const completion = infoSpy.mock.calls.at(-1)?.[1] as {
          extra: { metrics: Record<string, unknown> };
        };
        expect(completion.extra.metrics).toMatchObject({ isSuccess: false, errorCode: code });
      },
    );

    it.each([
      ['whose data cannot be read', () => unreadable(busy(), 'data'), '-32003', 'upstream'],
      ['whose code cannot be read', () => unreadable(busy(), 'code'), '-32603', 'server'],
    ])('counts a rejection by an McpError %s', (_label, make, code, category) => {
      expect(() => recordToolRejection('hostile-tool', make())).not.toThrow();

      expect(mockCounterAdd).toHaveBeenLastCalledWith(1, {
        'mcp.tool.name': 'hostile-tool',
        'mcp.tool.error_code': code,
        'mcp.tool.error_category': category,
      });
    });
  });

  it('handles generic errors and uses JSON length fallback when Buffer is unavailable', async () => {
    const mutableGlobal = globalThis as {
      Buffer?: typeof Buffer;
      TextEncoder?: typeof TextEncoder;
    };
    const originalBuffer = mutableGlobal.Buffer;
    const originalTextEncoder = mutableGlobal.TextEncoder;
    // Simulate an environment without Buffer/TextEncoder support.
    delete mutableGlobal.Buffer;
    delete mutableGlobal.TextEncoder;

    const failure = new Error('unexpected');
    const payload = { key: 'value' };
    const expectedBytes = JSON.stringify(payload).length;

    try {
      await expect(
        measureToolExecution(
          async () => {
            throw failure;
          },
          {
            toolName: 'generic-failure',
            requestId: 'req-3',
            timestamp: new Date().toISOString(),
          },
          payload,
        ),
      ).rejects.toBe(failure);
    } finally {
      // Restore globals for other tests.
      if (originalBuffer) mutableGlobal.Buffer = originalBuffer;
      else delete mutableGlobal.Buffer;

      if (originalTextEncoder) mutableGlobal.TextEncoder = originalTextEncoder;
      else delete mutableGlobal.TextEncoder;
    }

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.error_code', 'UNHANDLED_ERROR');
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.inputBytes).toBe(expectedBytes);
    expect((logMeta as any).extra.metrics.outputBytes).toBe(0);
  });

  it('measures the callback return value when no output payload is designated', async () => {
    const returned = { message: 'ok', items: [1, 2, 3] };

    await measureToolExecution(
      async () => returned,
      { toolName: 'default-payload', requestId: 'req-d1', timestamp: new Date().toISOString() },
      { input: 'value' },
    );

    const records = byteRecords('default-payload');
    expect(records).toHaveLength(2);
    expect(records[1]?.[0]).toBe(Buffer.byteLength(JSON.stringify(returned), 'utf8'));
  });

  it('measures the designated output payload rather than the callback return value', async () => {
    const domain = { items: ['a', 'b'] };

    await measureToolExecution(
      async (_spanContext, recordOutput) => {
        recordOutput(domain);
        // What the callback returns is the assembled client result, which
        // re-renders the domain payload into content[] — measuring it would
        // double-count.
        return { structuredContent: domain, content: [{ type: 'text', text: 'a, b' }] };
      },
      { toolName: 'designated-payload', requestId: 'req-d2', timestamp: new Date().toISOString() },
      {},
    );

    const records = byteRecords('designated-payload');
    expect(records).toHaveLength(2);
    expect(records[1]?.[0]).toBe(Buffer.byteLength(JSON.stringify(domain), 'utf8'));
  });

  it('detects partial success from the designated payload', async () => {
    await measureToolExecution(
      async (_spanContext, recordOutput) => {
        recordOutput({ succeeded: [{ id: '1' }], failed: [{ id: '2', error: 'nope' }] });
        return { structuredContent: { ok: true }, content: [] };
      },
      { toolName: 'designated-batch', requestId: 'req-d3', timestamp: new Date().toISOString() },
      {},
    );

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.partial_success', true);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.failed_count', 1);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.succeeded_count', 1);
  });

  it('records a failure and no output bytes when the callback throws after designating output', async () => {
    await expect(
      measureToolExecution(
        async (_spanContext, recordOutput) => {
          recordOutput({ value: 1 });
          throw new Error('post-handler failure');
        },
        { toolName: 'post-handler', requestId: 'req-d4', timestamp: new Date().toISOString() },
        {},
      ),
    ).rejects.toThrow('post-handler failure');

    // Only `mcp.tool.input_bytes` — the output histogram stays untouched.
    expect(byteRecords('post-handler')).toHaveLength(1);
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'post-handler failure',
    });
    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'post-handler',
      'mcp.tool.success': false,
      'mcp.tool.outcome': 'error',
    });
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'post-handler',
      'mcp.tool.error_category': 'server',
      'mcp.tool.outcome': 'error',
    });

    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    expect((call[1] as any).extra.metrics.isSuccess).toBe(false);
  });

  it('detects partial success when result contains a non-empty failed array', async () => {
    const result = await measureToolExecution(
      async () => ({
        succeeded: [{ id: '1' }, { id: '2' }],
        failed: [{ id: '3', error: 'not found' }],
      }),
      { toolName: 'batch-tool', requestId: 'req-ps1', timestamp: new Date().toISOString() },
      { ids: ['1', '2', '3'] },
    );

    expect(result.succeeded).toHaveLength(2);
    expect(result.failed).toHaveLength(1);

    // Span attributes
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.partial_success', true);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.failed_count', 1);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.succeeded_count', 2);

    // Still treated as success at the call level
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ 'mcp.tool.success': true }),
    );

    // Structured log includes partial success fields
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.partialSuccess).toBe(true);
    expect((logMeta as any).extra.metrics.batchSucceeded).toBe(2);
    expect((logMeta as any).extra.metrics.batchFailed).toBe(1);
  });

  it('does not set partial success when failed array is empty', async () => {
    await measureToolExecution(
      async () => ({ succeeded: [{ id: '1' }], failed: [] }),
      { toolName: 'batch-ok', requestId: 'req-ps2', timestamp: new Date().toISOString() },
      { ids: ['1'] },
    );

    expect(span.setAttribute).not.toHaveBeenCalledWith(
      'mcp.tool.partial_success',
      expect.anything(),
    );
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.partialSuccess).toBeUndefined();
  });

  it('handles partial success without a succeeded array', async () => {
    await measureToolExecution(
      async () => ({ failed: [{ id: '1', error: 'bad' }] }),
      { toolName: 'no-succeeded', requestId: 'req-ps3', timestamp: new Date().toISOString() },
      { ids: ['1'] },
    );

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.partial_success', true);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.failed_count', 1);
    expect(span.setAttribute).not.toHaveBeenCalledWith(
      'mcp.tool.batch.succeeded_count',
      expect.anything(),
    );
  });

  it('reads the failed and succeeded arrays under the keys it is given (#524)', async () => {
    await measureToolExecution(
      async () => ({
        articles: [{ pmid: '1' }, { pmid: '3' }],
        unavailable: [{ pmid: '2', reason: 'not_found' }],
      }),
      { toolName: 'keyed-batch', requestId: 'req-ps5', timestamp: new Date().toISOString() },
      {},
      undefined,
      { failed: 'unavailable', succeeded: 'articles' },
    );

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.partial_success', true);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.failed_count', 1);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.batch.succeeded_count', 2);
    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    expect((call[1] as any).extra.metrics).toMatchObject({
      partialSuccess: true,
      batchFailed: 1,
      batchSucceeded: 2,
    });
  });

  it('ignores the literal failed key when given other keys', async () => {
    await measureToolExecution(
      async () => ({ articles: [], failed: [{ pmid: '2' }] }),
      { toolName: 'keyed-literal', requestId: 'req-ps6', timestamp: new Date().toISOString() },
      {},
      undefined,
      { failed: 'unavailable', succeeded: 'articles' },
    );

    expect(span.setAttribute).not.toHaveBeenCalledWith(
      'mcp.tool.partial_success',
      expect.anything(),
    );
  });

  it('does not detect partial success on non-object results', async () => {
    await measureToolExecution(
      async () => 'plain string',
      { toolName: 'string-tool', requestId: 'req-ps4', timestamp: new Date().toISOString() },
      {},
    );

    expect(span.setAttribute).not.toHaveBeenCalledWith(
      'mcp.tool.partial_success',
      expect.anything(),
    );
  });

  it('uses TextEncoder fallback when Buffer is unavailable but TextEncoder exists', async () => {
    const mutableGlobal = globalThis as {
      Buffer?: typeof Buffer;
      TextEncoder?: typeof TextEncoder;
    };
    const originalBuffer = mutableGlobal.Buffer;
    const originalTextEncoder = mutableGlobal.TextEncoder;

    delete mutableGlobal.Buffer;

    const encodeSpy = vi.fn((input: string) => {
      const arr = new Uint8Array(input.length);
      for (let i = 0; i < input.length; i += 1) {
        arr[i] = input.charCodeAt(i);
      }
      return arr;
    });

    class FakeTextEncoder {
      encode(value: string): Uint8Array {
        return encodeSpy(value);
      }
    }

    mutableGlobal.TextEncoder = FakeTextEncoder as unknown as typeof TextEncoder;

    infoSpy.mockRestore();
    const localInfoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});

    try {
      const result = await measureToolExecution(
        async () => ({ ok: true }),
        {
          toolName: 'text-encoder-fallback',
          requestId: 'req-4',
          timestamp: new Date().toISOString(),
        },
        // Nested deeper than the byte-counting walk descends, so it is serialized.
        nested(100),
      );

      expect(result).toEqual({ ok: true });
      expect(encodeSpy).toHaveBeenCalled();
      const call = localInfoSpy.mock.calls[0];
      if (!call) throw new Error('info logger was not called');
      const [, logMeta] = call;
      expect((logMeta as any).extra.metrics.isSuccess).toBe(true);
      expect((logMeta as any).extra.metrics.errorCode).toBeUndefined();
      // 100 × `{"a":`, `"leaf"`, 100 × `}`, one byte per character from the fake.
      expect((logMeta as any).extra.metrics.inputBytes).toBe(606);
    } finally {
      if (originalBuffer) mutableGlobal.Buffer = originalBuffer;
      else delete mutableGlobal.Buffer;

      if (originalTextEncoder) mutableGlobal.TextEncoder = originalTextEncoder;
      else delete mutableGlobal.TextEncoder;

      localInfoSpy.mockRestore();
      infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    }
  });

  it('estimates every JSON value shape when BigInt makes serialization fail', async () => {
    const payload = {
      nil: null,
      missing: undefined,
      string: 'é',
      number: 12,
      bigint: 1n,
      yes: true,
      no: false,
      array: [1, 2],
      object: { first: 'x', second: 2 },
      ignored: () => 'not serialized',
    };

    await measureToolExecution(
      async () => ({ output: 2n }),
      { toolName: 'bigint-payload', requestId: 'req-5', timestamp: new Date().toISOString() },
      payload,
    );

    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    // Structural estimate: 11 bytes of braces/commas + 81 of `"key":` + 52 of
    // values (the function contributes 0); `{"output":2}` estimates to 12.
    expect((logMeta as any).extra.metrics.inputBytes).toBe(144);
    expect((logMeta as any).extra.metrics.outputBytes).toBe(12);
  });

  it('returns zero bytes when both serialization and structural estimation fail', async () => {
    const hostileOutput = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('keys unavailable');
        },
      },
    );

    await measureToolExecution(
      async () => hostileOutput,
      { toolName: 'hostile-output', requestId: 'req-6', timestamp: new Date().toISOString() },
      null,
    );

    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.inputBytes).toBe(0);
    expect((logMeta as any).extra.metrics.outputBytes).toBe(0);
  });

  describe('payload bytes without the serialized payload (#889)', () => {
    const context = (toolName: string) => ({
      toolName,
      requestId: `req-${toolName}`,
      timestamp: new Date().toISOString(),
    });
    /** The completion record's metrics. */
    const completion = (): { inputBytes: number; outputBytes: number } => {
      const call = infoSpy.mock.calls[0];
      if (!call) throw new Error('infoSpy was not called');
      return (call[1] as any).extra.metrics;
    };

    it('counts input and output without passing either to JSON.stringify', async () => {
      const input = jsonShapedPayload();
      const output = jsonShapedPayload();
      const expected = Buffer.byteLength(JSON.stringify(input), 'utf8');
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        await measureToolExecution(async () => output, context('walked'), input);
        expect(callsReceiving(stringify, input, output)).toEqual([]);
      } finally {
        stringify.mockRestore();
      }
      expect(completion()).toMatchObject({ inputBytes: expected, outputBytes: expected });
    });

    it('counts non-ASCII input the same with Buffer absent, as on a Worker without nodejs_compat', async () => {
      const input = jsonShapedPayload();
      const expected = Buffer.byteLength(JSON.stringify(input), 'utf8');
      const mutableGlobal = globalThis as { Buffer?: typeof Buffer };
      const originalBuffer = Buffer;
      const stringify = vi.spyOn(JSON, 'stringify');
      delete mutableGlobal.Buffer;
      try {
        await measureToolExecution(async () => ({}), context('bufferless'), input);
        expect(callsReceiving(stringify, input)).toEqual([]);
      } finally {
        mutableGlobal.Buffer = originalBuffer;
        stringify.mockRestore();
      }
      expect(completion().inputBytes).toBe(expected);
    });

    it('counts raw JSON verbatim and leaves ordinary rawJSON fields alone', async () => {
      if (!('rawJSON' in JSON) || typeof JSON.rawJSON !== 'function') {
        throw new Error('This test requires JSON.rawJSON');
      }
      const number: unknown = JSON.rawJSON('1234');
      const text: unknown = JSON.rawJSON('"é"');
      const input = { n: number };
      const output = [{ toJSON: () => text }, { rawJSON: '1234' }];
      await measureToolExecution(async () => output, context('raw'), input);
      expect(completion()).toMatchObject({
        inputBytes: Buffer.byteLength('{"n":1234}'),
        outputBytes: Buffer.byteLength('["é",{"rawJSON":"1234"}]'),
      });
    });

    it('serializes a payload it cannot count by walking, such as one holding a BigInt', async () => {
      const input = { n: 1n };
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        await measureToolExecution(async () => ({}), context('bigint'), input);
        expect(callsReceiving(stringify, input)).toHaveLength(1);
      } finally {
        stringify.mockRestore();
      }
      // The structural estimate of `{"n":1}`.
      expect(completion().inputBytes).toBe(7);
    });

    it('counts a reference back to an enclosing value as null', async () => {
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      const list: unknown[] = [1];
      list.push(list);

      await measureToolExecution(async () => list, context('cyclic'), cyclic);

      // `{"a":1,"self":null}` and `[1,null]`.
      expect(completion()).toMatchObject({ inputBytes: 19, outputBytes: 8 });
    });

    it('counts a cycle closing several levels down as null at the back-reference', async () => {
      const root: Record<string, unknown> = { n: 2n };
      root.x = { y: [root, 'z'] };

      await measureToolExecution(async () => ({}), context('deep-cycle'), root);

      // `{"n":2,"x":{"y":[null,"z"]}}`.
      expect(completion().inputBytes).toBe(28);
    });

    it('counts a value reached twice without a cycle in full each time', async () => {
      const shared = { v: 1 };

      await measureToolExecution(
        async () => ({}),
        context('shared'),
        // The BigInt sends it through the structural estimate.
        { n: 1n, a: shared, b: shared },
      );

      // `{"n":1,"a":{"v":1},"b":{"v":1}}`.
      expect(completion().inputBytes).toBe(31);
    });

    const throwing = (): never => {
      throw new Error('unreadable');
    };

    it.each([
      ['a root function', () => 1, 0],
      ['a root symbol', Symbol('s'), 0],
      // The structural estimate of the object itself.
      ['a root whose toJSON returns undefined', { toJSON: () => undefined, a: 1 }, 17],
      ['a member whose toJSON throws', { a: { toJSON: throwing } }, 17],
      [
        'a getter that throws',
        Object.defineProperty({}, 'g', { enumerable: true, get: throwing }),
        0,
      ],
    ])('counts %s as it always has', async (_name, input, expected) => {
      await measureToolExecution(async () => ({}), context('unwalked'), input);
      expect(completion().inputBytes).toBe(expected);
    });

    it('counts a value nested past the walk exactly, by serializing it', async () => {
      const deep = nested(100);
      await measureToolExecution(async () => ({}), context('deep'), deep);
      expect(completion().inputBytes).toBe(Buffer.byteLength(JSON.stringify(deep), 'utf8'));
    });

    it("counts nesting this runtime's JSON.stringify gives up on as 0", async () => {
      const deep = nested(45_000);
      // Node serializes it; Bun throws past 40,000 levels, where the structural
      // estimate overflows the stack as well.
      let expected = 0;
      try {
        expected = Buffer.byteLength(JSON.stringify(deep), 'utf8');
      } catch {}

      await measureToolExecution(async () => ({}), context('deeper'), deep);

      expect(completion().inputBytes).toBe(expected);
    });
  });

  it('adds caller-provided success attributes and ignores array results for batch detection', async () => {
    await measureToolExecution(
      async () => [{ failed: ['not-a-batch-envelope'] }],
      { toolName: 'annotated-tool', requestId: 'req-7', timestamp: new Date().toISOString() },
      'primitive input',
      () => ({ 'mcp.tool.cached': true, 'mcp.tool.result_count': 1 }),
    );

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.cached', true);
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.result_count', 1);
    expect(span.setAttribute).not.toHaveBeenCalledWith(
      'mcp.tool.partial_success',
      expect.anything(),
    );
  });

  it('classifies non-Error throws without recording an exception', async () => {
    await expect(
      measureToolExecution(
        async () => {
          throw 'string failure';
        },
        { toolName: 'string-failure', requestId: 'req-8', timestamp: new Date().toISOString() },
        undefined,
      ),
    ).rejects.toBe('string failure');

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'string failure',
    });
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.error_code', 'UNKNOWN_ERROR');
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.tool.name': 'string-failure',
      'mcp.tool.error_category': 'server',
      'mcp.tool.outcome': 'error',
    });
  });

  // Issue #906 — each settled call goes to the usage recorder it is measured
  // with once, from the hook it settled in, and the existing signals do not
  // change for it.
  describe('the usage recorder hand-off (#906)', () => {
    const declarations = {
      declaredReasons: ['no_match'],
      inputSchema: z.object({ q: z.string().describe('Query.') }),
    };
    /** The usage argument; its recorder's `record` is the double the assertions read. */
    const usage = {
      recorder: { record: mockRecordToolCall, takeWindow: () => undefined },
      ...declarations,
    };
    const context = () => ({
      toolName: 'usage-tool',
      requestId: 'req-u',
      timestamp: '2026-11-30T00:00:00.000Z',
    });
    const measured = (logic: () => Promise<unknown>, withRecorder = true, usageArg = usage) =>
      measureToolExecution(
        logic,
        context(),
        { q: 'x' },
        undefined,
        undefined,
        withRecorder ? usageArg : undefined,
      );
    const fail = (thrown: unknown) => async () => {
      throw thrown;
    };

    it('hands a success over as ok, with its duration and no code or error', async () => {
      await measured(async () => ({ ok: true }));

      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      expect(mockRecordToolCall.mock.calls[0]?.[0]).toStrictEqual({
        tool: 'usage-tool',
        settled: 'ok',
        durationMs: expect.any(Number),
        ...declarations,
      });
    });

    it('hands an input-required round over as input_required', async () => {
      const signal = new InputRequiredSignal({ resultType: 'input_required' } as never);

      await expect(measured(fail(signal))).rejects.toBe(signal);

      expect(mockRecordToolCall.mock.calls[0]?.[0]).toStrictEqual({
        tool: 'usage-tool',
        settled: 'input_required',
        durationMs: expect.any(Number),
        ...declarations,
      });
    });

    it.each([
      [
        'an McpError',
        new McpError(JsonRpcErrorCode.NotFound, 'none', { reason: 'no_match' }),
        JsonRpcErrorCode.NotFound,
      ],
      [
        'a cancellation',
        new McpError(JsonRpcErrorCode.RequestCancelled, 'gone'),
        JsonRpcErrorCode.RequestCancelled,
      ],
      ['a plain Error', new Error('boom'), JsonRpcErrorCode.InternalError],
      ['a thrown string', 'string failure', JsonRpcErrorCode.InternalError],
    ])('hands %s over as itself, with the code the caller receives', async (_l, thrown, code) => {
      await expect(measured(fail(thrown))).rejects.toBe(thrown);

      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      const record = mockRecordToolCall.mock.calls[0]?.[0];
      expect(record).toStrictEqual({
        tool: 'usage-tool',
        settled: 'error',
        durationMs: expect.any(Number),
        code,
        error: thrown,
        ...declarations,
      });
      expect(record.error).toBe(thrown);
    });

    it('hands a value it cannot read over as itself', async () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();

      await expect(measured(fail(proxy))).rejects.toBe(proxy);

      expect(mockRecordToolCall.mock.calls[0]?.[0].error).toBe(proxy);
      expect(mockRecordToolCall.mock.calls[0]?.[0].code).toBe(JsonRpcErrorCode.InternalError);
    });

    it('hands a rejection over as a failed call with no duration', () => {
      const rejection = new McpError(JsonRpcErrorCode.InvalidParams, 'bad', {
        reason: 'invalid_arguments',
      });

      recordToolRejection('usage-tool', rejection, usage);

      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      expect(mockRecordToolCall.mock.calls[0]?.[0]).toStrictEqual({
        tool: 'usage-tool',
        settled: 'error',
        code: JsonRpcErrorCode.InvalidParams,
        error: rejection,
        ...declarations,
      });
    });

    it('hands nothing over when called without a recorder', async () => {
      await measured(async () => ({ ok: true }), false);
      await expect(measured(fail(new Error('boom')), false)).rejects.toThrow('boom');
      recordToolRejection('usage-tool', new Error('nope'));

      expect(mockRecordToolCall).not.toHaveBeenCalled();
    });

    describe('with a recorder that throws', () => {
      const record = vi.fn(() => {
        throw new Error('recorder fault');
      });
      const throwing = { ...usage, recorder: { record, takeWindow: () => undefined } };

      it('resolves a success with its own value', async () => {
        const value = { ok: true };

        await expect(measured(async () => value, true, throwing)).resolves.toBe(value);
        expect(record).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['a failure', new McpError(JsonRpcErrorCode.NotFound, 'none')],
        ['an input-required round', new InputRequiredSignal({} as never)],
      ])('rejects %s with what the logic threw', async (_label, thrown) => {
        await expect(measured(fail(thrown), true, throwing)).rejects.toBe(thrown);
        expect(record).toHaveBeenCalledTimes(1);
      });

      it('returns from a rejection without throwing', () => {
        const rejection = new McpError(JsonRpcErrorCode.Forbidden, 'no scope');

        expect(() => recordToolRejection('usage-tool', rejection, throwing)).not.toThrow();
        expect(record).toHaveBeenCalledTimes(1);
      });
    });

    /**
     * Every metric, span, and log call the measurement made, with the
     * duration values zeroed — the one thing two runs of the same call differ in.
     */
    function emittedSignals(): unknown {
      const zeroDurations = (value: unknown): unknown =>
        JSON.parse(JSON.stringify(value ?? null), (key, v) =>
          key === 'durationMs' || key === 'mcp.tool.duration_ms' ? 0 : v,
        );
      return zeroDurations({
        counters: mockCounterAdd.mock.calls,
        errors: mockErrorCounterAdd.mock.calls,
        gauges: mockUpDownCounterAdd.mock.calls,
        histograms: mockHistogramRecord.mock.calls.map(([value, attrs]) => [
          'mcp.tool.success' in (attrs as object) ? 0 : value,
          attrs,
        ]),
        logs: infoSpy.mock.calls,
        spanAttributes: span.setAttribute.mock.calls,
        spanAttributeSets: span.setAttributes.mock.calls,
        spanStatuses: span.setStatus.mock.calls,
      });
    }

    it.each([
      ['a success', async () => ({ ok: true })],
      ['a failure', fail(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'))],
      ['an input-required round', fail(new InputRequiredSignal({} as never))],
    ])('leaves every metric, span, and log of %s as it was', async (_label, logic) => {
      await measured(logic, false).catch(() => {});
      const without = emittedSignals();
      vi.clearAllMocks();

      await measured(logic, true).catch(() => {});

      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      expect(emittedSignals()).toEqual(without);
    });

    it('leaves the rejection counter as it was', () => {
      const rejection = new McpError(JsonRpcErrorCode.Forbidden, 'no scope');
      recordToolRejection('usage-tool', rejection);
      const without = emittedSignals();
      vi.clearAllMocks();

      recordToolRejection('usage-tool', rejection, usage);

      expect(emittedSignals()).toEqual(without);
    });
  });
});

describe('measureResourceExecution', () => {
  const span = {
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
  const tracer = {
    startActiveSpan: vi.fn(async (_name, callback) => callback(span as never)),
  };
  let tracerSpy: MockInstance;
  let infoSpy: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as never);
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    tracerSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it('records success metrics and returns the resource result', async () => {
    const result = await measureResourceExecution(
      async () => ({ data: 'hello' }),
      { resourceName: 'test-resource', requestId: 'req-r1', timestamp: new Date().toISOString() },
      { uri: 'test://items/1', mimeType: 'application/json' },
    );

    expect(result).toEqual({ data: 'hello' });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttributes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        'mcp.resource.duration_ms': expect.any(Number),
        'mcp.resource.success': true,
      }),
    );
    expect(span.end).toHaveBeenCalled();
  });

  it('records OTel counter and histogram on success', async () => {
    await measureResourceExecution(
      async () => ({ ok: true }),
      { resourceName: 'metric-resource', requestId: 'req-r2', timestamp: new Date().toISOString() },
      { uri: 'test://items/2', mimeType: 'application/json' },
    );

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.resource.name': 'metric-resource',
      'mcp.resource.success': true,
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.resource.name': 'metric-resource',
      'mcp.resource.success': true,
    });
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();
  });

  /** Histogram records carrying the resource name alone — `mcp.resource.output_bytes`. */
  const sizeRecords = (resourceName: string): [number, Record<string, unknown>][] =>
    mockHistogramRecord.mock.calls.filter(([, attrs]) => {
      const map = attrs as Record<string, unknown>;
      return map['mcp.resource.name'] === resourceName && Object.keys(map).length === 1;
    }) as [number, Record<string, unknown>][];

  it('measures the callback return value when no output payload is designated', async () => {
    const returned = { items: [1, 2, 3] };

    await measureResourceExecution(
      async () => returned,
      {
        resourceName: 'default-payload-resource',
        requestId: 'req-rd1',
        timestamp: new Date().toISOString(),
      },
      { uri: 'test://items/d1', mimeType: 'application/json' },
    );

    const records = sizeRecords('default-payload-resource');
    expect(records).toHaveLength(1);
    expect(records[0]?.[0]).toBe(Buffer.byteLength(JSON.stringify(returned), 'utf8'));
  });

  it('measures the designated output payload rather than the callback return value', async () => {
    const domain = { id: 'item-1', status: 'active' };

    await measureResourceExecution(
      async (_spanContext, recordOutput) => {
        recordOutput(domain);
        return { contents: [{ uri: 'test://items/d2', text: JSON.stringify(domain, null, 2) }] };
      },
      {
        resourceName: 'designated-resource',
        requestId: 'req-rd2',
        timestamp: new Date().toISOString(),
      },
      { uri: 'test://items/d2', mimeType: 'application/json' },
    );

    const records = sizeRecords('designated-resource');
    expect(records).toHaveLength(1);
    expect(records[0]?.[0]).toBe(Buffer.byteLength(JSON.stringify(domain), 'utf8'));
  });

  it.each([
    ['an object', jsonShapedPayload()],
    ['a string long enough to count in slices', 'é😀 line\n'.repeat(100)],
  ])('counts %s output without passing it to JSON.stringify (#889)', async (_name, output) => {
    const expected = Buffer.byteLength(JSON.stringify(output), 'utf8');
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await measureResourceExecution(
        async (_spanContext, recordOutput) => {
          recordOutput(output);
          return { contents: [] };
        },
        {
          resourceName: 'walked-resource',
          requestId: 'req-rw',
          timestamp: new Date().toISOString(),
        },
        { uri: 'test://items/w', mimeType: 'application/json' },
      );
      expect(callsReceiving(stringify, output)).toEqual([]);
    } finally {
      stringify.mockRestore();
    }
    expect(sizeRecords('walked-resource')).toEqual([[expected, expect.anything()]]);
  });

  it('records a failure and no output bytes when the callback throws after designating output', async () => {
    await expect(
      measureResourceExecution(
        async (_spanContext, recordOutput) => {
          recordOutput({ value: 1 });
          throw new Error('post-handler resource failure');
        },
        {
          resourceName: 'post-handler-resource',
          requestId: 'req-rd3',
          timestamp: new Date().toISOString(),
        },
        { uri: 'test://items/d3', mimeType: 'application/json' },
      ),
    ).rejects.toThrow('post-handler resource failure');

    expect(sizeRecords('post-handler-resource')).toHaveLength(0);
    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.resource.name': 'post-handler-resource',
      'mcp.resource.success': false,
    });
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.resource.name': 'post-handler-resource',
    });

    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    expect((call[1] as any).extra.metrics.isSuccess).toBe(false);
  });

  it('records OTel error counter on failure', async () => {
    await expect(
      measureResourceExecution(
        async () => {
          throw new McpError(JsonRpcErrorCode.NotFound, 'not found');
        },
        { resourceName: 'err-resource', requestId: 'req-r4', timestamp: new Date().toISOString() },
        { uri: 'test://items/404', mimeType: 'application/json' },
      ),
    ).rejects.toThrow();

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.resource.name': 'err-resource',
      'mcp.resource.success': false,
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.resource.name': 'err-resource',
      'mcp.resource.success': false,
    });
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, { 'mcp.resource.name': 'err-resource' });
  });

  it('increments and decrements active requests gauge', async () => {
    await measureResourceExecution(
      async () => 'ok',
      { resourceName: 'gauge-resource', requestId: 'req-r5', timestamp: new Date().toISOString() },
      { uri: 'test://items/5', mimeType: 'text/plain' },
    );

    expect(mockUpDownCounterAdd).toHaveBeenCalledWith(1);
    expect(mockUpDownCounterAdd).toHaveBeenCalledWith(-1);
  });

  it('sets mcp.resource.uri_length only when the URI was cut (#617)', async () => {
    const context = { resourceName: 'cut-resource', requestId: 'req-r9', timestamp: 'now' };
    await measureResourceExecution(async () => null, context, {
      uri: 'myscheme://items/9',
      mimeType: 'text/plain',
    });
    await measureResourceExecution(async () => null, context, {
      uri: 'myscheme://items/9',
      uriLength: 4_096,
      mimeType: 'text/plain',
    });

    const [uncut, cut] = span.setAttributes.mock.calls
      .map(([attributes]) => attributes as Record<string, unknown>)
      .filter((attributes) => 'mcp.resource.uri' in attributes);
    expect(uncut).not.toHaveProperty('mcp.resource.uri_length');
    expect(cut).toMatchObject({
      'mcp.resource.uri': 'myscheme://items/9',
      'mcp.resource.uri_length': 4_096,
    });
  });

  it('sets span attributes for URI and MIME type', async () => {
    await measureResourceExecution(
      async () => null,
      { resourceName: 'attr-resource', requestId: 'req-r6', timestamp: new Date().toISOString() },
      { uri: 'myscheme://items/6', mimeType: 'text/html' },
    );

    expect(span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        'mcp.resource.uri': 'myscheme://items/6',
        'mcp.resource.mime_type': 'text/html',
      }),
    );
  });

  it('captures McpError code on failure', async () => {
    const failure = new McpError(JsonRpcErrorCode.NotFound, 'gone');

    await expect(
      measureResourceExecution(
        async () => {
          throw failure;
        },
        { resourceName: 'code-resource', requestId: 'req-r7', timestamp: new Date().toISOString() },
        { uri: 'test://items/7', mimeType: 'application/json' },
      ),
    ).rejects.toBe(failure);

    expect(span.setAttribute).toHaveBeenCalledWith(
      'mcp.resource.error_code',
      String(JsonRpcErrorCode.NotFound),
    );
  });

  it.each([
    [new Error('resource exploded'), 'UNHANDLED_ERROR', 'resource exploded', true],
    ['resource rejected', 'UNKNOWN_ERROR', 'resource rejected', false],
  ])(
    'classifies a resource failure %#',
    async (failure, expectedCode, expectedMessage, recordsException) => {
      await expect(
        measureResourceExecution(
          async () => {
            throw failure;
          },
          {
            resourceName: 'classified-resource',
            requestId: 'req-r8',
            timestamp: new Date().toISOString(),
          },
          { uri: 'test://items/8', mimeType: 'text/plain' },
        ),
      ).rejects.toBe(failure);

      expect(span.setAttribute).toHaveBeenCalledWith('mcp.resource.error_code', expectedCode);
      expect(span.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
        message: expectedMessage,
      });
      if (recordsException) expect(span.recordException).toHaveBeenCalledWith(failure);
      else expect(span.recordException).not.toHaveBeenCalled();
    },
  );
});

describe('measurePromptGeneration', () => {
  const span = {
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
  const tracer = {
    startActiveSpan: vi.fn(async (_name, callback) => callback(span as never)),
  };
  let tracerSpy: MockInstance;
  let infoSpy: MockInstance;
  let errorSpy: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as never);
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    tracerSpy.mockRestore();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const messages = [
    { role: 'user', content: { type: 'text', text: 'hello' } },
    { role: 'assistant', content: { type: 'text', text: 'world' } },
  ];

  it('records success metrics and returns the generated messages', async () => {
    const result = await measurePromptGeneration(
      async () => messages,
      { promptName: 'test-prompt', requestId: 'req-p1', timestamp: new Date().toISOString() },
      { topic: 'greetings' },
    );

    expect(result).toEqual(messages);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttributes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        'mcp.prompt.duration_ms': expect.any(Number),
        'mcp.prompt.success': true,
      }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.prompt.message_count', 2);
    expect(span.end).toHaveBeenCalled();

    const call = infoSpy.mock.calls[0];
    if (!call) throw new Error('infoSpy was not called');
    const [, logMeta] = call;
    expect((logMeta as any).extra.metrics.isSuccess).toBe(true);
    expect((logMeta as any).extra.metrics.messageCount).toBe(2);
    expect((logMeta as any).extra.metrics.errorCode).toBeUndefined();
  });

  it('records OTel counter and histogram on success', async () => {
    await measurePromptGeneration(
      async () => messages,
      { promptName: 'metric-prompt', requestId: 'req-p2', timestamp: new Date().toISOString() },
      { topic: 'x' },
    );

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'metric-prompt',
      'mcp.prompt.success': true,
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.prompt.name': 'metric-prompt',
      'mcp.prompt.success': true,
    });
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();
  });

  it('records input/output bytes and message count histograms on success', async () => {
    await measurePromptGeneration(
      async () => messages,
      { promptName: 'bytes-prompt', requestId: 'req-p3', timestamp: new Date().toISOString() },
      { topic: 'x' },
    );

    // input_bytes, output_bytes, message_count — the records carrying the name alone.
    const nameOnly = { 'mcp.prompt.name': 'bytes-prompt' };
    expect(
      mockHistogramRecord.mock.calls.filter(([, attrs]) => Object.keys(attrs).length === 1),
    ).toEqual([
      [Buffer.byteLength(JSON.stringify({ topic: 'x' }), 'utf8'), nameOnly],
      [Buffer.byteLength(JSON.stringify(messages), 'utf8'), nameOnly],
      [2, nameOnly],
    ]);
  });

  it('counts input and output without passing either to JSON.stringify (#889)', async () => {
    const args = jsonShapedPayload();
    const generated = [
      { role: 'user', content: { type: 'text', text: 'é😀 line\n'.repeat(100) } },
      { role: 'assistant', content: { type: 'text', text: 'naïve "café"' } },
    ];
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await measurePromptGeneration(
        async () => generated,
        { promptName: 'walked-prompt', requestId: 'req-pw', timestamp: new Date().toISOString() },
        args,
      );
      expect(callsReceiving(stringify, args, generated)).toEqual([]);
    } finally {
      stringify.mockRestore();
    }
    const nameOnly = { 'mcp.prompt.name': 'walked-prompt' };
    expect(
      mockHistogramRecord.mock.calls.filter(([, attrs]) => Object.keys(attrs).length === 1),
    ).toEqual([
      [Buffer.byteLength(JSON.stringify(args), 'utf8'), nameOnly],
      [Buffer.byteLength(JSON.stringify(generated), 'utf8'), nameOnly],
      [2, nameOnly],
    ]);
  });

  it('records OTel error counter and logs the completion at info on failure (#582)', async () => {
    await expect(
      measurePromptGeneration(
        async () => {
          throw new McpError(JsonRpcErrorCode.InvalidParams, 'bad');
        },
        { promptName: 'err-prompt', requestId: 'req-p4', timestamp: new Date().toISOString() },
        { topic: 'x' },
      ),
    ).rejects.toThrow();

    expect(mockCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'err-prompt',
      'mcp.prompt.success': false,
    });
    expect(mockHistogramRecord).toHaveBeenCalledWith(expect.any(Number), {
      'mcp.prompt.name': 'err-prompt',
      'mcp.prompt.success': false,
    });
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'err-prompt',
      'mcp.prompt.error_category': 'client',
    });
    // The failure's one `error` record is the caller's `Error in prompt:` line;
    // the completion record stays at `info`, as it does for tools and resources.
    expect(errorSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      'Prompt generation finished.',
      expect.objectContaining({
        extra: expect.objectContaining({
          metrics: expect.objectContaining({
            isSuccess: false,
            errorCode: String(JsonRpcErrorCode.InvalidParams),
          }),
        }),
      }),
    );
  });

  it('captures McpError code on failure', async () => {
    const failure = new McpError(JsonRpcErrorCode.NotFound, 'gone');

    await expect(
      measurePromptGeneration(
        async () => {
          throw failure;
        },
        { promptName: 'code-prompt', requestId: 'req-p5', timestamp: new Date().toISOString() },
        {},
      ),
    ).rejects.toBe(failure);

    expect(span.recordException).toHaveBeenCalledWith(failure);
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'gone',
    });
    expect(span.setAttribute).toHaveBeenCalledWith(
      'mcp.prompt.error_code',
      String(JsonRpcErrorCode.NotFound),
    );
  });

  it('handles generic (non-McpError) errors', async () => {
    const failure = new Error('boom');

    await expect(
      measurePromptGeneration(
        async () => {
          throw failure;
        },
        { promptName: 'generic-prompt', requestId: 'req-p6', timestamp: new Date().toISOString() },
        {},
      ),
    ).rejects.toBe(failure);

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.prompt.error_code', 'UNHANDLED_ERROR');
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'generic-prompt',
      'mcp.prompt.error_category': 'server',
    });
  });

  it.each([
    ['Error("boom")', new Error('boom'), 'server'],
    ['Error("Request timed out")', new Error('Request timed out'), 'upstream'],
    ['Error("status code 503")', new Error('status code 503'), 'upstream'],
    ['a ZodError', z.number().safeParse('x').error, 'client'],
  ])(
    'files a generate() that throws %s under its wire category (#480)',
    async (_label, thrown, category) => {
      await expect(
        measurePromptGeneration(
          async () => {
            throw thrown;
          },
          {
            promptName: 'classify-prompt',
            requestId: 'req-pc',
            timestamp: new Date().toISOString(),
          },
          {},
        ),
      ).rejects.toBe(thrown);

      expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.prompt.name': 'classify-prompt',
        'mcp.prompt.error_category': category,
      });
    },
  );

  it('increments and decrements active requests gauge', async () => {
    await measurePromptGeneration(
      async () => messages,
      { promptName: 'gauge-prompt', requestId: 'req-p7', timestamp: new Date().toISOString() },
      {},
    );

    expect(mockUpDownCounterAdd).toHaveBeenCalledWith(1);
    expect(mockUpDownCounterAdd).toHaveBeenCalledWith(-1);
  });

  it('sets code namespace and function name span attributes', async () => {
    await measurePromptGeneration(
      async () => messages,
      { promptName: 'attr-prompt', requestId: 'req-p8', timestamp: new Date().toISOString() },
      {},
    );

    expect(span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        'code.function.name': 'attr-prompt',
        'code.namespace': 'mcp-prompts',
      }),
    );
  });

  it('reports zero message count when generate returns a non-array', async () => {
    await measurePromptGeneration(
      async () => ({ not: 'an array' }) as unknown as typeof messages,
      { promptName: 'non-array', requestId: 'req-p9', timestamp: new Date().toISOString() },
      {},
    );

    expect(span.setAttribute).toHaveBeenCalledWith('mcp.prompt.message_count', 0);
  });

  it('classifies non-Error prompt failures without recording an exception', async () => {
    await expect(
      measurePromptGeneration(
        async () => {
          throw 503;
        },
        {
          promptName: 'numeric-failure',
          requestId: 'req-p10',
          timestamp: new Date().toISOString(),
        },
        null,
      ),
    ).rejects.toBe(503);

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: '503' });
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.prompt.error_code', 'UNKNOWN_ERROR');
    expect(mockErrorCounterAdd).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'numeric-failure',
      'mcp.prompt.error_category': 'server',
    });
  });
});

describe('input-required rounds are not failures', () => {
  const span = {
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
  const tracer = {
    startActiveSpan: vi.fn(async (_name, callback) => callback(span as never)),
  };
  let tracerSpy: MockInstance;
  let infoSpy: MockInstance;
  let errorSpy: MockInstance;

  const signal = new InputRequiredSignal({
    type: 'input_required',
    requests: [],
  } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as never);
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    tracerSpy.mockRestore();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const throwSignal = async (): Promise<never> => {
    throw signal;
  };

  const lastMetrics = (spy: MockInstance): Record<string, unknown> => {
    const call = spy.mock.calls.at(-1);
    if (!call) throw new Error('logger was not called');
    return (call[1] as { extra: { metrics: Record<string, unknown> } }).extra.metrics;
  };

  it('leaves tool failure telemetry untouched', async () => {
    await expect(
      measureToolExecution(
        throwSignal,
        { toolName: 'mrt-tool', requestId: 'req-i1', timestamp: new Date().toISOString() },
        { query: 'x' },
      ),
    ).rejects.toBe(signal);

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.tool.input_required', true);
    expect(span.setAttribute).not.toHaveBeenCalledWith('mcp.tool.error_code', expect.anything());
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();

    const metrics = lastMetrics(infoSpy);
    expect(metrics.isSuccess).toBe(true);
    expect(metrics.inputRequired).toBe(true);
    expect(metrics.errorCode).toBeUndefined();
  });

  it('leaves resource failure telemetry untouched', async () => {
    await expect(
      measureResourceExecution(
        throwSignal,
        { resourceName: 'mrt-res', requestId: 'req-i2', timestamp: new Date().toISOString() },
        { uri: 'test://doc/1', mimeType: 'application/json' },
      ),
    ).rejects.toBe(signal);

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.resource.input_required', true);
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();
    expect(lastMetrics(infoSpy).inputRequired).toBe(true);
  });

  it('leaves prompt failure telemetry untouched, and logs at info', async () => {
    await expect(
      measurePromptGeneration(
        throwSignal,
        { promptName: 'mrt-prompt', requestId: 'req-i3', timestamp: new Date().toISOString() },
        { name: 'x' },
      ),
    ).rejects.toBe(signal);

    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith('mcp.prompt.input_required', true);
    expect(mockErrorCounterAdd).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(lastMetrics(infoSpy).inputRequired).toBe(true);
  });
});
