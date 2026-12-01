/**
 * @fileoverview What every tool call hands the usage recorder (#906), through
 * the real handler factory and the real `measureToolExecution` — one record
 * per call, on whichever hook the call settled in: the measured region's
 * outcome with its duration and thrown value, or a pre-handler rejection with
 * none. The recorder is the one the factory's services carry: a handler built
 * without one records nothing and answers exactly as one built with it, and a
 * recorder that throws changes no call's result. The recorder itself is a
 * double here; the counting it does with these records is covered beside it,
 * under `tests/unit/core/usageReporting/`.
 * @module tests/mcp-server/tools/utils/toolHandlerFactory.usageReporting.test
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { inputRequired, UrlElicitationRequiredError } from '@modelcontextprotocol/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { legacyCapabilityView, makeServerContext } from '../../../../helpers/server-context.js';

const { mockConfig, mockLogger, mockRecordToolCall } = vi.hoisted(() => ({
  mockConfig: {
    environment: 'testing',
    mcpServerVersion: '1.0.0-test',
    mcpAuthMode: 'none' as string,
    mcpSessionMode: 'auto' as const,
    openTelemetry: { serviceName: 'test', serviceVersion: '0.0.0' },
  },
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    crit: vi.fn(),
    emerg: vi.fn(),
    child: vi.fn(),
    isLevelEnabled: vi.fn(() => true),
  },
  mockRecordToolCall: vi.fn(),
}));

vi.mock('@/config/index.js', () => ({ config: mockConfig }));

vi.mock('@/utils/internal/logger.js', () => ({
  logger: mockLogger,
  Logger: { getInstance: () => mockLogger },
}));

import type { ToolCallRecord, UsageRecorder } from '@/core/usageReporting/usageRecorder.js';
import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  createToolHandler,
  type HandlerServices,
} from '@/mcp-server/tools/utils/toolHandlerFactory.js';
import { authContext } from '@/mcp-server/transports/auth/lib/authContext.js';

/** The services of an app that reports no usage: no recorder. */
const unrecordedServices: HandlerServices = {
  logger: mockLogger as never,
  storage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => ({ keys: [] })),
    getMany: vi.fn(async () => new Map()),
  } as never,
};

/** The services of an app that reports usage, whose recorder's `record` is the double. */
const services: HandlerServices = {
  ...unrecordedServices,
  usageRecorder: { record: mockRecordToolCall, takeWindow: () => undefined },
};

/** The single record the call handed over; fails when there is not exactly one. */
function onlyRecord(): ToolCallRecord {
  expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
  return mockRecordToolCall.mock.calls[0]?.[0] as ToolCallRecord;
}

const errors = [
  {
    reason: 'no_match',
    code: JsonRpcErrorCode.NotFound,
    when: 'Nothing matched the query.',
    recovery: 'Broaden the query and search again.',
  },
  {
    reason: 'upstream_down',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The upstream refused the request.',
    recovery: 'Wait a minute and call the tool again.',
  },
] as const;

const search = tool('usage_search', {
  description: 'Searches, or fails the way it is told to.',
  input: z.object({
    query: z.string().describe('What to search for.'),
    fail: z.enum(['declared', 'plain']).optional().describe('How to fail, when set.'),
  }),
  output: z.object({ hits: z.array(z.string()).describe('Matches.') }),
  errors,
  auth: ['tool:usage_search:read'],
  handler: ({ query, fail }, ctx) => {
    if (fail === 'declared') throw ctx.fail('no_match', `Nothing for ${query}`);
    if (fail === 'plain') throw new Error(`exploded on ${query}`);
    return { hits: [query] };
  },
});

async function call(def: unknown, input: Record<string, unknown>, ctx = makeServerContext()) {
  const handler = createToolHandler(def as AnyToolDefinition, services, {});
  return (await handler(input, ctx)) as CallToolResult;
}

describe('the record each tool call hands the usage recorder (#906)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.mcpAuthMode = 'none';
  });

  it('carries the declared reasons and the declared input schema itself', async () => {
    await call(search, { query: 'ok' });

    const record = onlyRecord();
    expect(record.declaredReasons).toEqual(['no_match', 'upstream_down']);
    expect(record.inputSchema).toBe(search.input);
  });

  it('carries no declared reasons for a tool that declares none', async () => {
    const bare = tool('usage_bare', {
      description: 'Declares no errors.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('ok') }),
      handler: () => ({ ok: true }),
    });

    await call(bare, {});

    expect(onlyRecord()).toMatchObject({ tool: 'usage_bare', declaredReasons: [] });
  });

  it('records a success as ok with its duration, and no code or error', async () => {
    await call(search, { query: 'ok' });

    const record = onlyRecord();
    expect(record).toMatchObject({ tool: 'usage_search', settled: 'ok' });
    expect(record.durationMs).toEqual(expect.any(Number));
    expect(record).not.toHaveProperty('code');
    expect(record).not.toHaveProperty('error');
  });

  it('records a declared failure with the McpError the caller is answered from', async () => {
    const result = await call(search, { query: 'q', fail: 'declared' });

    const record = onlyRecord();
    expect(result.isError).toBe(true);
    expect(record).toMatchObject({
      settled: 'error',
      code: JsonRpcErrorCode.NotFound,
      durationMs: expect.any(Number),
    });
    expect(record.error).toBeInstanceOf(McpError);
    expect((record.error as McpError).data).toMatchObject({ reason: 'no_match' });
  });

  it('records a plain Error as itself, with the code the caller receives', async () => {
    const result = await call(search, { query: 'q', fail: 'plain' });

    const record = onlyRecord();
    expect(record).toMatchObject({ settled: 'error', code: JsonRpcErrorCode.InternalError });
    expect(record.error).toBeInstanceOf(Error);
    expect((record.error as Error).message).toBe('exploded on q');
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(record.code);
  });

  it('records an argument rejection with no duration, carrying its issues', async () => {
    const result = await call(search, { query: true });

    const record = onlyRecord();
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expect(record).toMatchObject({ settled: 'error', code: JsonRpcErrorCode.InvalidParams });
    expect(record).not.toHaveProperty('durationMs');
    expect((record.error as McpError).data).toMatchObject({
      reason: 'invalid_arguments',
      issues: [expect.objectContaining({ path: ['query'] })],
    });
    expect(record.inputSchema).toBe(search.input);
  });

  it.each([
    ['a missing scope', JsonRpcErrorCode.Forbidden, { token: 't', clientId: 'c', scopes: [] }],
    ['a missing auth context', JsonRpcErrorCode.Unauthorized, undefined],
  ])('records %s as a rejection with no duration', async (_label, code, authInfo) => {
    mockConfig.mcpAuthMode = 'jwt';

    await (authInfo
      ? authContext.run({ authInfo } as never, () => call(search, { query: 'q' }))
      : call(search, { query: 'q' }));

    const record = onlyRecord();
    expect(record).toMatchObject({ settled: 'error', code });
    expect(record).not.toHaveProperty('durationMs');
  });

  describe('an input-required round', () => {
    const confirming = tool('usage_confirm', {
      description: 'Asks before acting.',
      input: z.object({}),
      output: z.object({ confirmed: z.boolean().describe('confirmed') }),
      handler: (_input, ctx) =>
        ctx.requestInput({
          inputRequests: {
            confirm: inputRequired.elicit({
              message: 'Proceed?',
              requestedSchema: z.object({ confirm: z.boolean().describe('confirm') }),
            }),
          },
        }),
    });

    it('is recorded as input_required, with no code or error', async () => {
      await call(confirming, {});

      const record = onlyRecord();
      expect(record).toMatchObject({ settled: 'input_required', durationMs: expect.any(Number) });
      expect(record).not.toHaveProperty('code');
    });

    it('is recorded as a measured failure when the connection cannot answer it', async () => {
      const handler = createToolHandler(
        confirming as AnyToolDefinition,
        services,
        {},
        legacyCapabilityView({}),
      );
      await handler({}, makeServerContext());

      const record = onlyRecord();
      expect(record).toMatchObject({
        settled: 'error',
        code: JsonRpcErrorCode.InvalidRequest,
        durationMs: expect.any(Number),
      });
      expect((record.error as McpError).data).toMatchObject({
        reason: 'client_capability_missing',
      });
    });
  });

  it('records a cancelled call with the RequestCancelled code', async () => {
    const controller = new AbortController();
    const waiting = tool('usage_cancelled', {
      description: 'Waits for the caller to hang up.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('ok') }),
      handler: (_input, ctx) =>
        new Promise<{ ok: boolean }>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('upstream gave up')), {
            once: true,
          });
          controller.abort('client disconnected');
        }),
    });

    await call(waiting, {}, makeServerContext({ signal: controller.signal }));

    expect(onlyRecord()).toMatchObject({
      settled: 'error',
      code: JsonRpcErrorCode.RequestCancelled,
      durationMs: expect.any(Number),
    });
  });

  it('records a URL elicitation with its -32042 code from the measured region', async () => {
    const connecting = tool('usage_connect', {
      description: 'Needs the user to sign in first.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('ok') }),
      handler: () => {
        throw new UrlElicitationRequiredError([
          {
            mode: 'url',
            message: 'Sign in to continue.',
            url: 'https://example.com/sign-in',
            elicitationId: 'e1',
          },
        ]);
      },
    });

    await expect(call(connecting, {})).rejects.toMatchObject({ code: -32042 });

    expect(onlyRecord()).toMatchObject({
      settled: 'error',
      code: -32042,
      durationMs: expect.any(Number),
    });
  });
});

describe('the recorder the handler services carry (#906)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.mcpAuthMode = 'none';
  });

  const asking = tool('usage_ask', {
    description: 'Asks before acting.',
    input: z.object({}),
    output: z.object({ confirmed: z.boolean().describe('confirmed') }),
    handler: (_input, ctx) =>
      ctx.requestInput({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: 'Proceed?',
            requestedSchema: z.object({ confirm: z.boolean().describe('confirm') }),
          }),
        },
      }),
  });

  /** One call through a handler built from `handlerServices`. */
  const callWith = async (
    handlerServices: HandlerServices,
    def: unknown,
    input: Record<string, unknown>,
  ) =>
    (await createToolHandler(
      def as AnyToolDefinition,
      handlerServices,
      {},
    )(input, makeServerContext())) as CallToolResult;

  /** `result` with its generated request id replaced, so two calls' results compare. */
  const normalized = (result: CallToolResult): unknown => {
    const { error } = (result.structuredContent ?? {}) as {
      error?: { data?: { requestId?: string } };
    };
    const text = JSON.stringify(result);
    const requestId = error?.data?.requestId;
    return JSON.parse(requestId ? text.replaceAll(requestId, '<requestId>') : text);
  };

  const cases: Array<[string, unknown, Record<string, unknown>]> = [
    ['a success', search, { query: 'ok' }],
    ['a declared failure', search, { query: 'q', fail: 'declared' }],
    ['a plain Error', search, { query: 'q', fail: 'plain' }],
    ['an argument rejection', search, { query: true }],
    ['an input-required round', asking, {}],
  ];

  it.each(cases)(
    'absent, records nothing and answers %s exactly as with one',
    async (_l, def, input) => {
      const recorded = await callWith(services, def, input);
      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      vi.clearAllMocks();

      const unrecorded = await callWith(unrecordedServices, def, input);

      expect(mockRecordToolCall).not.toHaveBeenCalled();
      expect(normalized(unrecorded)).toStrictEqual(normalized(recorded));
    },
  );

  it.each(cases)('throwing, leaves %s answered as without one', async (_l, def, input) => {
    const record = vi.fn(() => {
      throw new Error('recorder fault');
    });
    const throwing: UsageRecorder = { record, takeWindow: () => undefined };

    const result = await callWith({ ...unrecordedServices, usageRecorder: throwing }, def, input);
    const reference = await callWith(unrecordedServices, def, input);

    expect(record).toHaveBeenCalledTimes(1);
    expect(normalized(result)).toStrictEqual(normalized(reference));
  });

  it('throwing, still hands a URL elicitation back to the SDK as itself', async () => {
    const record = vi.fn(() => {
      throw new Error('recorder fault');
    });
    const connecting = tool('usage_connect', {
      description: 'Needs the user to sign in first.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('ok') }),
      handler: () => {
        throw new UrlElicitationRequiredError([
          { mode: 'url', message: 'Sign in.', url: 'https://example.com/in', elicitationId: 'e1' },
        ]);
      },
    });

    await expect(
      callWith(
        { ...unrecordedServices, usageRecorder: { record, takeWindow: () => undefined } },
        connecting,
        {},
      ),
    ).rejects.toMatchObject({ code: -32042 });
    expect(record).toHaveBeenCalledTimes(1);
  });
});
