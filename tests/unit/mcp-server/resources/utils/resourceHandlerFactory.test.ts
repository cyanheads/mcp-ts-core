/**
 * @fileoverview Tests for createResourceHandler — the production handler factory
 * for all `resource()` builder definitions. Verifies context creation with uri,
 * param validation, error re-throwing, response formatting, multi-round-trip
 * input, and notification routing.
 * @module tests/mcp-server/resources/utils/resourceHandlerFactory.test
 */

import {
  Client,
  ResourceNotFoundError as ClientResourceNotFoundError,
  InMemoryTransport,
} from '@modelcontextprotocol/client';
import {
  type InputRequiredResult,
  inputRequired,
  McpServer,
  ProtocolError,
  type ReadResourceResult,
  ResourceNotFoundError,
  ResourceTemplate,
  SdkError,
  SdkErrorCode,
  UrlElicitationRequiredError,
} from '@modelcontextprotocol/server';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { invalidParams, JsonRpcErrorCode, McpError, notFound } from '@/types-global/errors.js';
import { defaultRecovery } from '@/utils/internal/error-handler/defaultRecovery.js';
import {
  EVERY_INPUT_CAPABILITY,
  legacyCapabilityView,
  makeSenderlessServerContext,
  makeServerContext,
} from '../../../../helpers/server-context.js';

// ---------------------------------------------------------------------------
// Module mocks — vi.hoisted ensures variables are available during vi.mock hoisting
// ---------------------------------------------------------------------------

const { mockConfig, mockLogger } = vi.hoisted(() => ({
  mockConfig: {
    environment: 'testing',
    mcpServerVersion: '1.0.0-test',
    mcpAuthMode: 'none',
    mcpSessionMode: 'auto' as 'auto' | 'stateful' | 'stateless',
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
    isLevelEnabled: vi.fn((_level: string) => true),
  },
}));

vi.mock('@/config/index.js', () => ({
  config: mockConfig,
}));

vi.mock('@/utils/internal/logger.js', () => ({
  logger: mockLogger,
  Logger: { getInstance: () => mockLogger },
}));

vi.mock('@/utils/internal/requestContext.js', () => ({
  toCanonicalContext: (context: Record<string, unknown>) =>
    Object.fromEntries(
      [
        'auth',
        'extra',
        'operation',
        'requestId',
        'sessionId',
        'spanId',
        'tenantId',
        'timestamp',
        'traceId',
      ]
        .filter((k) => context[k] !== undefined)
        .map((k) => [k, context[k]]),
    ),
  withExtra: (ctx: { extra?: Record<string, unknown> }, fields: Record<string, unknown>) => ({
    ...ctx,
    extra: { ...ctx.extra, ...fields },
  }),
  withActiveSpan: <T>(ctx: T): T => ctx,
  requestContextService: {
    createRequestContext: vi.fn((opts: any) => ({
      requestId: 'test-req-id',
      timestamp: new Date().toISOString(),
      operation: opts?.operation ?? 'test',
      ...(opts?.additionalContext ?? {}),
    })),
  },
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { createRequestStateSealer } from '@/mcp-server/inputRequired.js';
import type { ResourceSubscriptions } from '@/mcp-server/notifications.js';
import type { AnyResourceDefinition } from '@/mcp-server/resources/utils/resourceDefinition.js';
import { resource } from '@/mcp-server/resources/utils/resourceDefinition.js';
import {
  createResourceHandler,
  type HandlerServices,
  type NotifierSources,
} from '@/mcp-server/resources/utils/resourceHandlerFactory.js';
import { authContext } from '@/mcp-server/transports/auth/lib/authContext.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import { TELEMETRY_LOG_MESSAGES } from '@/utils/internal/telemetryMessages.js';
import { withSpan } from '@/utils/telemetry/trace.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Narrows a handler result to the `resources/read` arm. The factory returns
 * `ReadResourceResult | InputRequiredResult`, so every content assertion goes
 * through here rather than casting at each call site.
 */
function readContents(
  result: ReadResourceResult | InputRequiredResult,
): ReadResourceResult['contents'] {
  expect(result).toHaveProperty('contents');
  return (result as ReadResourceResult).contents;
}

/** The `metrics` payload of the completion log the most recent read emitted. */
function completionMetrics(): Record<string, unknown> {
  const call = mockLogger.info.mock.calls.findLast(
    ([message]) => message === TELEMETRY_LOG_MESSAGES.resourceReadFinished,
  );
  if (!call) throw new Error('No resource completion log was emitted');
  return (call[1] as { extra: { metrics: Record<string, unknown> } }).extra.metrics;
}

const mockStorage = {
  get: vi.fn(async () => null),
  set: vi.fn(async () => {}),
  delete: vi.fn(async () => {}),
  list: vi.fn(async () => ({ keys: [] })),
  getMany: vi.fn(async () => new Map()),
};

const services: HandlerServices = {
  logger: mockLogger as any,
  storage: mockStorage as any,
};

const notifiers: NotifierSources = {};

type WireResponse = { result?: { contents: unknown[] }; error?: unknown };

/**
 * Reads each of `uris` from `def` served on a real `McpServer` through a real
 * `Client`, so the SDK matches each URI and hands the factory its raw
 * captures. Returns each response as the server wrote it — JSON round-tripped,
 * `id` and `jsonrpc` dropped — and what each `readResource` call resolved or
 * rejected with.
 */
async function serveAndRead(
  def: AnyResourceDefinition,
  uris: string[],
  handlerServices: HandlerServices = services,
): Promise<{ responses: WireResponse[]; settled: unknown[] }> {
  const server = new McpServer(
    { name: 'resource-wire', version: '0.0.0' },
    { capabilities: { resources: {} } },
  );
  server.registerResource(
    def.name ?? def.uriTemplate,
    new ResourceTemplate(def.uriTemplate, { list: undefined }),
    { mimeType: 'application/json' },
    createResourceHandler(def, handlerServices, notifiers),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const responses: WireResponse[] = [];
  let capturing = false;
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => {
    const { id: _id, jsonrpc: _jsonrpc, ...written } = JSON.parse(JSON.stringify(message));
    if (capturing && ('result' in written || 'error' in written)) responses.push(written);
    return send(message, options);
  };
  const client = new Client({ name: 'resource-wire-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  capturing = true;
  try {
    const settled: unknown[] = [];
    for (const uri of uris) {
      settled.push(await client.readResource({ uri }).catch((error: unknown) => error));
    }
    return { responses, settled };
  } finally {
    await client.close();
    await server.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createResourceHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset session mode between tests so the durability gate isn't sticky.
    // 'auto' is the production default and resolves to stateful for HTTP.
    mockConfig.mcpSessionMode = 'auto';
  });

  // -----------------------------------------------------------------------
  // Basic execution
  // -----------------------------------------------------------------------

  describe('Basic execution', () => {
    it('should call handler with validated params and Context, return formatted response', async () => {
      let capturedCtx: any;
      let capturedParams: any;

      const def = resource('items://{itemId}/data', {
        description: 'Get item data.',
        params: z.object({ itemId: z.string().describe('Item ID') }),
        async handler(params, ctx) {
          capturedParams = params;
          capturedCtx = ctx;
          return { id: params.itemId, status: 'active' };
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const uri = new URL('items://item-42/data');
      const contents = readContents(await handler(uri, { itemId: 'item-42' }, makeServerContext()));

      // Response
      expect(contents).toHaveLength(1);
      const content = contents[0]!;
      expect(content.uri).toBe('items://item-42/data');
      expect(content.mimeType).toBe('application/json');
      const parsed = JSON.parse((content as { text: string }).text);
      expect(parsed).toEqual({ id: 'item-42', status: 'active' });

      // Context
      expect(capturedCtx.requestId).toBe('test-req-id');
      expect(capturedCtx.uri).toBe(uri);
      expect(typeof capturedCtx.log.info).toBe('function');

      // Params
      expect(capturedParams).toEqual({ itemId: 'item-42' });
    });

    it('should use custom format function when provided', async () => {
      const def = resource('custom://{id}', {
        description: 'Custom format.',
        params: z.object({ id: z.string().describe('ID') }),
        handler: (params) => ({ value: params.id }),
        format: (result, meta) => [
          { uri: meta.uri.href, text: `Custom: ${(result as any).value}`, mimeType: meta.mimeType },
        ],
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const contents = readContents(
        await handler(new URL('custom://abc'), { id: 'abc' }, makeServerContext()),
      );

      expect((contents[0] as { text: string }).text).toBe('Custom: abc');
    });

    it('should preserve plain text and JSON-encode vendor JSON resources', async () => {
      const plain = resource('plain://text', {
        description: 'Plain text.',
        mimeType: 'text/plain; charset=utf-8',
        handler: () => 'hello',
      });
      const vendorJson = resource('vendor://json', {
        description: 'Vendor JSON.',
        mimeType: 'application/problem+json; charset=utf-8',
        handler: () => 'hello',
      });

      const plainContents = readContents(
        await createResourceHandler(plain as AnyResourceDefinition, services, notifiers)(
          new URL('plain://text'),
          {},
          makeServerContext(),
        ),
      );
      const jsonContents = readContents(
        await createResourceHandler(vendorJson as AnyResourceDefinition, services, notifiers)(
          new URL('vendor://json'),
          {},
          makeServerContext(),
        ),
      );

      expect((plainContents[0] as { text: string }).text).toBe('hello');
      expect((jsonContents[0] as { text: string }).text).toBe('"hello"');
    });

    it('should pass string handler results through without JSON quote wrapping', async () => {
      const html = '<!DOCTYPE html><html><body>Hello</body></html>';
      const def = resource('ui://app/app.html', {
        description: 'Static app UI.',
        mimeType: 'text/html;profile=mcp-app',
        handler: () => html,
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const contents = readContents(
        await handler(new URL('ui://app/app.html'), {}, makeServerContext()),
      );

      expect(contents[0]).toMatchObject({
        uri: 'ui://app/app.html',
        mimeType: 'text/html;profile=mcp-app',
        text: html,
      });
    });

    it('should JSON-encode string handler results for JSON mime types', async () => {
      const def = resource('json://app/data', {
        description: 'String JSON payload.',
        mimeType: 'application/json',
        handler: () => 'hello',
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const contents = readContents(
        await handler(new URL('json://app/data'), {}, makeServerContext()),
      );

      expect(contents[0]).toMatchObject({
        uri: 'json://app/data',
        mimeType: 'application/json',
        text: '"hello"',
      });
    });
  });

  // -----------------------------------------------------------------------
  // Context construction
  // -----------------------------------------------------------------------

  describe('Context construction', () => {
    it('should default tenantId to "default" (no auth)', async () => {
      let capturedTenant: string | undefined;

      const def = resource('t://{id}', {
        description: 'Tenant test.',
        handler: (_params, ctx) => {
          capturedTenant = ctx.tenantId;
          return {};
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(new URL('t://x'), { id: 'x' }, makeServerContext());

      expect(capturedTenant).toBe('default');
    });

    it('threads the request scope cancellation signal onto ctx.signal', async () => {
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      const def = resource('signal://{id}', {
        description: 'Signal test.',
        handler: (_params, ctx) => {
          capturedSignal = ctx.signal;
          return {};
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL('signal://x'),
        { id: 'x' },
        makeServerContext({ signal: controller.signal }),
      );

      expect(capturedSignal).toBe(controller.signal);
    });
  });

  // -----------------------------------------------------------------------
  // Multi-round-trip input (ctx.requestInput / ctx.inputs)
  // -----------------------------------------------------------------------

  describe('multi-round-trip input', () => {
    const confirmingResource = resource('confirm://{id}', {
      description: 'Requests confirmation before answering.',
      params: z.object({ id: z.string().describe('id') }),
      handler: (params, ctx) => {
        const confirmed = ctx.inputs.accepted<{ ok: boolean }>('confirm');
        if (!confirmed) {
          return ctx.requestInput({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `Read ${params.id}?`,
                requestedSchema: z.object({ ok: z.boolean().describe('Confirm the read.') }),
              }),
            },
            requestState: 'awaiting-confirm',
          });
        }
        return { id: params.id, confirmed: confirmed.ok };
      },
    });

    it('returns the SDK input_required result instead of throwing an McpError', async () => {
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        services,
        notifiers,
      );

      const result = await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        makeServerContext(),
      );

      expect(result).toMatchObject({
        resultType: 'input_required',
        requestState: 'awaiting-confirm',
        inputRequests: {
          confirm: {
            method: 'elicitation/create',
            params: expect.objectContaining({ message: 'Read item-1?', mode: 'form' }),
          },
        },
      });
      expect(result).not.toHaveProperty('contents');
    });

    it('completes normally on the retried request carrying the input responses', async () => {
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView(EVERY_INPUT_CAPABILITY),
      );

      const contents = readContents(
        await handler(
          new URL('confirm://item-1'),
          { id: 'item-1' },
          makeServerContext({
            inputResponses: { confirm: { action: 'accept', content: { ok: true } } },
            requestState: 'awaiting-confirm',
          }),
        ),
      );

      expect(JSON.parse((contents[0] as { text: string }).text)).toEqual({
        id: 'item-1',
        confirmed: true,
      });
    });

    it('keeps a pre-answered read from a client without elicitation off ctx.inputs (#496)', async () => {
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView({ roots: {} }),
      );

      const error = await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        makeServerContext({
          inputResponses: { confirm: { action: 'accept', content: { ok: true } } },
        }),
      ).catch((e: unknown) => e);

      // The answer never reached the handler, so it asked — and was refused.
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        data: { reason: 'client_capability_missing' },
      });
    });

    it('exposes the view it resolved as ctx.clientCapabilities (#580)', async () => {
      let seen: unknown = 'unset';
      const def = resource('caps://{id}', {
        description: 'Reads the client capabilities.',
        handler: (_params, ctx) => {
          seen = ctx.clientCapabilities;
          return { ok: true };
        },
      });
      const declared = { sampling: {} };
      const handler = createResourceHandler(
        def as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView(declared),
      );

      await handler(new URL('caps://x'), { id: 'x' }, makeServerContext());

      expect(seen).toEqual(declared);
    });

    it('seals the requestState it returns when a key is configured', async () => {
      const sealer = createRequestStateSealer('k'.repeat(32));
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        { ...services, ...(sealer && { requestState: sealer }) },
        notifiers,
      );
      const serverContext = makeServerContext();

      const result = (await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        serverContext,
      )) as InputRequiredResult;

      expect(result.resultType).toBe('input_required');
      expect(result.requestState).toMatch(/^v1\./);
      await expect(sealer?.verify(result.requestState ?? '', serverContext)).resolves.toBe(
        'awaiting-confirm',
      );
    });

    it('fails the read as a classified InternalError when sealing fails', async () => {
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        {
          ...services,
          requestState: {
            seal: async () => {
              throw new Error('HMAC key import failed');
            },
            verify: async () => 'unused',
          },
        },
        notifiers,
      );

      const error = await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        makeServerContext(),
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.InternalError,
        data: { requestId: 'test-req-id' },
      });
      // The measured read ends failed, so its one completion record carries the code.
      expect(completionMetrics().errorCode).toBe(String(JsonRpcErrorCode.InternalError));
    });

    it('refuses with a JSON-RPC error when the connection declares no capability (#379)', async () => {
      // The 2025-era shim's own refusal is a bare `-32603` above the callback;
      // gating before the signal is returned keeps the reason and hint.
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView({}),
      );

      const error = await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        makeServerContext(),
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        data: {
          reason: 'client_capability_missing',
          recovery: { hint: expect.stringContaining('`elicitation.form`') },
        },
      });
      // #495: a consent gate has no input field to fall back on, so the default
      // hint stops at the reconnect sentence.
      expect((error as McpError).data?.recovery).toEqual({
        hint: 'Reconnect with a client that declares the `elicitation.form` capability.',
      });
    });

    it('appends a per-call fallbackHint to the refusal hint (#495)', async () => {
      const passphraseResource = resource('vault://{id}', {
        description: 'Asks for a passphrase unless the URI already carries one.',
        params: z.object({ id: z.string().describe('id') }),
        handler: (params, ctx) =>
          ctx.requestInput(
            {
              inputRequests: {
                passphrase: inputRequired.elicit({
                  message: `Passphrase for ${params.id}?`,
                  requestedSchema: z.object({ value: z.string().describe('The passphrase.') }),
                }),
              },
            },
            { fallbackHint: 'Or read vault://{id}/{passphrase} instead.' },
          ),
      });
      const handler = createResourceHandler(
        passphraseResource as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView({}),
      );

      const error = await handler(new URL('vault://a'), { id: 'a' }, makeServerContext()).catch(
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        message:
          "Cannot request input 'passphrase' (elicitation/create): the client on this 2025-era " +
          'connection did not declare the `elicitation.form` capability',
        data: {
          reason: 'client_capability_missing',
          recovery: {
            hint:
              'Reconnect with a client that declares the `elicitation.form` capability. ' +
              'Or read vault://{id}/{passphrase} instead.',
          },
        },
      });
    });

    it('records a refused read as a failed measurement, not an input-required one (#379)', async () => {
      // `ctx.requestInput` throws the refusal from inside the handler, so the
      // measured region sees an `McpError`. Resolved any later — in the
      // factory's catch, after the span closed — the read would be recorded as
      // a successful input-required round while the caller gets a JSON-RPC
      // error.
      const span = {
        setAttributes: vi.fn(),
        setAttribute: vi.fn(),
        setStatus: vi.fn(),
        recordException: vi.fn(),
        end: vi.fn(),
      };
      const tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue({
        startActiveSpan: (_name: string, cb: (s: unknown) => unknown) => cb(span),
      } as never);

      try {
        const handler = createResourceHandler(
          confirmingResource as AnyResourceDefinition,
          services,
          notifiers,
          legacyCapabilityView({}),
        );
        await handler(new URL('confirm://item-1'), { id: 'item-1' }, makeServerContext()).catch(
          (e: unknown) => e,
        );

        expect(span.setStatus).toHaveBeenCalledWith(
          expect.objectContaining({ code: SpanStatusCode.ERROR }),
        );
        expect(span.setAttributes).toHaveBeenLastCalledWith(
          expect.objectContaining({ 'mcp.resource.success': false }),
        );
        expect(span.setAttribute).toHaveBeenCalledWith(
          'mcp.resource.error_code',
          String(JsonRpcErrorCode.InvalidRequest),
        );
        expect(span.setAttribute).not.toHaveBeenCalledWith('mcp.resource.input_required', true);
      } finally {
        tracerSpy.mockRestore();
      }
    });

    it('lets the signal through when the capability is declared (#379)', async () => {
      const handler = createResourceHandler(
        confirmingResource as AnyResourceDefinition,
        services,
        notifiers,
        legacyCapabilityView({ elicitation: { form: {} } }),
      );

      const result = await handler(
        new URL('confirm://item-1'),
        { id: 'item-1' },
        makeServerContext(),
      );

      expect(result).toMatchObject({ resultType: 'input_required' });
    });

    it('exposes the round state and dropped response keys on ctx.inputs', async () => {
      let capturedState: string | undefined;
      let capturedDropped: readonly string[] | undefined;

      const def = resource('state://{id}', {
        description: 'Reads round state.',
        handler: (_params, ctx) => {
          capturedState = ctx.inputs.state<string>();
          capturedDropped = ctx.inputs.dropped;
          return { ok: true };
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL('state://x'),
        { id: 'x' },
        makeServerContext({
          requestState: 'round-2',
          droppedInputResponseKeys: ['stale'],
        }),
      );

      expect(capturedState).toBe('round-2');
      expect(capturedDropped).toEqual(['stale']);
    });
  });

  // -----------------------------------------------------------------------
  // Session extraction & durability gate
  // -----------------------------------------------------------------------

  describe('Session extraction', () => {
    /**
     * Builds a resource whose handler captures `ctx.sessionId` for assertion.
     * Returned `getSessionId()` reads it after the handler ran.
     */
    function makeSessionCapturingResource() {
      let captured: string | undefined;
      const def = resource('session://{id}', {
        description: 'Captures ctx.sessionId.',
        handler: (_params, ctx) => {
          captured = ctx.sessionId;
          return { ok: true };
        },
      });
      return { def, getSessionId: () => captured };
    }

    it('always forwards sessionId into RequestContext for log correlation', async () => {
      // Strictest gate (stateless + no opt-in) still threads the raw SDK
      // sessionId into RequestContext for tracing.
      mockConfig.mcpSessionMode = 'stateless';
      const { requestContextService } = await import('@/utils/internal/requestContext.js');

      const def = resource('log://{id}', {
        description: 'Log correlation test.',
        handler: () => ({ ok: true }),
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(new URL('log://x'), { id: 'x' }, makeServerContext({ sessionId: 'sess-r' }));

      expect(requestContextService.createRequestContext).toHaveBeenCalledWith(
        expect.objectContaining({
          parentContext: expect.objectContaining({ sessionId: 'sess-r' }),
        }),
      );
    });

    it('carries the client id into RequestContext as jsonRpcId, never as the requestId (#584)', async () => {
      const { requestContextService } = await import('@/utils/internal/requestContext.js');

      const def = resource('reqid://{id}', {
        description: 'Request id correlation.',
        handler: () => ({ ok: true }),
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(new URL('reqid://x'), { id: 'x' }, makeServerContext({ requestId: 'req-77' }));

      const params = vi.mocked(requestContextService.createRequestContext).mock.calls.at(-1)?.[0];
      expect(params?.parentContext).not.toHaveProperty('requestId');
      expect(params?.parentContext?.extra).toEqual({ jsonRpcId: 'req-77' });
    });

    it('answers a failed read with the generated requestId its records carry, beside jsonRpcId (#584)', async () => {
      const actual = await vi.importActual<typeof import('@/utils/internal/requestContext.js')>(
        '@/utils/internal/requestContext.js',
      );
      const { requestContextService } = await import('@/utils/internal/requestContext.js');
      vi.mocked(requestContextService.createRequestContext).mockImplementationOnce(
        actual.requestContextService.createRequestContext,
      );
      const def = resource('rid://{id}', {
        description: 'Logs, then fails.',
        params: z.object({ id: z.string().describe('id') }),
        handler: (_params, ctx) => {
          ctx.log.info('rid read entered');
          throw new Error('gone');
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const rejection = (await handler(
        new URL('rid://x'),
        { id: 'x' },
        makeServerContext({ requestId: 'res-str-1' }),
      ).catch((error: unknown) => error)) as McpError;

      const recordOf = (message: string) =>
        mockLogger.info.mock.calls.findLast(([logged]) => logged === message)?.[1] as
          | { extra?: Record<string, unknown>; requestId?: string }
          | undefined;
      const requestId = rejection.data?.requestId;
      expect(requestId).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
      for (const record of [
        recordOf(TELEMETRY_LOG_MESSAGES.resourceReadFinished),
        recordOf('rid read entered'),
      ]) {
        expect(record?.requestId).toBe(requestId);
        expect(record?.extra).toMatchObject({ jsonRpcId: 'res-str-1', resourceUri: 'rid://x' });
      }
    });

    it('surfaces ctx.sessionId in stateful HTTP mode', async () => {
      mockConfig.mcpSessionMode = 'stateful';
      const { def, getSessionId } = makeSessionCapturingResource();

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL('session://x'),
        { id: 'x' },
        makeServerContext({ sessionId: 'sess-stateful' }),
      );

      expect(getSessionId()).toBe('sess-stateful');
    });

    it('surfaces ctx.sessionId in auto mode (resolves to stateful for HTTP)', async () => {
      mockConfig.mcpSessionMode = 'auto';
      const { def, getSessionId } = makeSessionCapturingResource();

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL('session://x'),
        { id: 'x' },
        makeServerContext({ sessionId: 'sess-auto' }),
      );

      expect(getSessionId()).toBe('sess-auto');
    });

    it('hides ctx.sessionId in stateless mode by default (fail-closed)', async () => {
      mockConfig.mcpSessionMode = 'stateless';
      const { def, getSessionId } = makeSessionCapturingResource();

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL('session://x'),
        { id: 'x' },
        makeServerContext({ sessionId: 'sess-stateless' }),
      );

      expect(getSessionId()).toBeUndefined();
    });

    it('surfaces ctx.sessionId in stateless mode when exposeStatelessSessionId is true', async () => {
      mockConfig.mcpSessionMode = 'stateless';
      const optInServices: HandlerServices = {
        ...services,
        exposeStatelessSessionId: true,
      };
      const { def, getSessionId } = makeSessionCapturingResource();

      const handler = createResourceHandler(def as AnyResourceDefinition, optInServices, notifiers);
      await handler(
        new URL('session://x'),
        { id: 'x' },
        makeServerContext({ sessionId: 'sess-opt-in' }),
      );

      expect(getSessionId()).toBe('sess-opt-in');
    });

    it('leaves ctx.sessionId undefined when the SDK provides none, in any mode', async () => {
      const { def, getSessionId } = makeSessionCapturingResource();
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      for (const mode of ['stateful', 'auto', 'stateless'] as const) {
        mockConfig.mcpSessionMode = mode;
        await handler(new URL('session://x'), { id: 'x' }, makeServerContext());
        expect(getSessionId()).toBeUndefined();
      }
    });
  });

  // -----------------------------------------------------------------------
  // Param validation
  // -----------------------------------------------------------------------

  describe('Param validation', () => {
    it('should surface a flat message and structured issues on Zod failure', async () => {
      const def = resource('clinical://{nctId}', {
        description: 'NCT-formatted param.',
        params: z.object({
          nctId: z.string().regex(/^NCT\d{8}$/, 'NCT IDs must match NCTxxxxxxxx'),
        }),
        handler: () => ({ ok: true }),
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      const err = await handler(
        new URL('clinical://INVALID'),
        { nctId: 'INVALID' } as any,
        makeServerContext(),
      ).catch((e) => e);

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      // Flat human-readable message — no JSON blob
      expect(err.message).not.toContain('[\n');
      expect(err.message).not.toContain('"code":');
      expect(err.message).toBe('nctId: NCT IDs must match NCTxxxxxxxx');
      // Structured issues preserved in data
      expect(err.data).toBeDefined();
      expect(Array.isArray(err.data.issues)).toBe(true);
      expect(err.data.issues).toHaveLength(1);
      expect(err.data).toEqual({
        issues: def.params?.safeParse({ nctId: 'INVALID' }).error?.issues,
        requestId: expect.any(String),
      });
    });

    it('keeps the first 10 params issues, with issuesCount beside them, past the caps (#710)', async () => {
      const params = z.object({
        ids: z.array(z.string().regex(/^\d+$/).describe('Id')).describe('Ids'),
      });
      const def = resource('items://{ids*}', {
        description: 'Items by id.',
        params,
        handler: () => ({ ok: true }),
      });
      const ids = Array.from({ length: 1000 }, (_, i) => `x${i}`);

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const err = await handler(
        new URL(`items://${ids.join(',')}`),
        { ids } as any,
        makeServerContext(),
      ).catch((e) => e);

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe('ids.0: Invalid string: must match pattern /^\\d+$/ (+999 more)');
      expect(err.data).toEqual({
        issues: params.safeParse({ ids }).error?.issues.slice(0, 10),
        issuesCount: 1000,
        requestId: expect.any(String),
      });
    });

    it('cuts a handler-thrown ZodError’s deep issue path to its first 10 segments (#710)', async () => {
      /** A tree whose leaf names must be digits; a bad leaf 12 levels down. */
      const Node: z.ZodType = z.lazy(() =>
        z.object({ name: z.string().regex(/^\d+$/), children: z.array(Node) }),
      );
      let tree: unknown = { name: 'leaf', children: [] };
      for (let level = 0; level < 12; level++) tree = { name: '1', children: [tree] };
      const thrown = Node.safeParse(tree).error as z.ZodError;
      const def = resource('tree://{id}', {
        description: 'A tree.',
        params: z.object({ id: z.string().describe('id') }),
        handler: () => {
          throw thrown;
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const err = await handler(new URL('tree://x'), { id: 'x' }, makeServerContext()).catch(
        (e) => e,
      );

      const [issue] = thrown.issues;
      expect(issue?.path).toHaveLength(25);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe(`${issue?.path.join('.')}: ${issue?.message}`);
      expect(err.data).toEqual({
        issues: [{ ...issue, path: issue?.path.slice(0, 10), pathCount: 25 }],
        requestId: expect.any(String),
      });
    });

    it('should pass variables through when no params schema is defined', async () => {
      let capturedParams: any;

      const def = resource('loose://{id}', {
        description: 'No schema.',
        handler: (params) => {
          capturedParams = params;
          return {};
        },
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(new URL('loose://x'), { id: 'x', extra: 'field' }, makeServerContext());

      expect(capturedParams).toEqual({ id: 'x', extra: 'field' });
    });
  });

  // -----------------------------------------------------------------------
  // Template-variable decoding
  // -----------------------------------------------------------------------

  describe('template-variable decoding (#490)', () => {
    const MALFORMED =
      'Invalid percent-encoding: each % must begin a %XX escape of valid UTF-8. Encode a literal % as %25.';

    /**
     * Each response {@link serveAndRead} writes for `uris`, read from a resource
     * whose handler answers with the params it was handed and `ctx.uri.href`.
     */
    async function readOnTheWire(
      uriTemplate: string,
      uris: string[],
      options: { decode?: boolean; params?: AnyResourceDefinition['params'] } = {},
    ): Promise<WireResponse[]> {
      const def: AnyResourceDefinition = {
        uriTemplate,
        name: 'decoding',
        description: 'Answers with what it was handed.',
        ...(options.params && { params: options.params }),
        handler: (params, ctx) => ({ params, uri: ctx.uri?.href }),
      };
      const { responses } = await serveAndRead(
        def,
        uris,
        options.decode === undefined
          ? services
          : { ...services, decodeResourceParams: options.decode },
      );
      return responses;
    }

    /** The one read's `contents` on the wire. */
    async function readContentsOnTheWire(
      uriTemplate: string,
      uri: string,
      options: Parameters<typeof readOnTheWire>[2] = {},
    ): Promise<unknown[] | undefined> {
      const [response] = await readOnTheWire(uriTemplate, [uri], options);
      expect(response?.error).toBeUndefined();
      return response?.result?.contents;
    }

    /** The `contents` a read answers with when the handler was handed `params`. */
    const answered = (href: string, params: unknown) => [
      {
        uri: href,
        mimeType: 'application/json',
        text: JSON.stringify({ params, uri: href }, null, 2),
      },
    ];

    /** A `params` schema accepting each variable of `variables` as its SDK shape. */
    const paramsFor = (variables: Record<string, unknown>) =>
      z.object(
        Object.fromEntries(
          Object.keys(variables).map((name) => [
            name,
            z.union([z.string(), z.array(z.string())]).describe(name),
          ]),
        ),
      );

    /** Template, read URI, `ctx.uri.href`, the raw captures, and those captures decoded once. */
    const CASES: Array<
      [
        label: string,
        uriTemplate: string,
        uri: string,
        href: string,
        raw: Record<string, string | string[]>,
        decoded: Record<string, string | string[]>,
      ]
    > = [
      [
        '{id} sent encoded',
        'example://item/{id}',
        'example://item/%C2%A7%20141.61',
        'example://item/%C2%A7%20141.61',
        { id: '%C2%A7%20141.61' },
        { id: '§ 141.61' },
      ],
      [
        '{id} sent raw',
        'example://item/{id}',
        'example://item/§ 141.61',
        'example://item/%C2%A7%20141.61',
        { id: '%C2%A7%20141.61' },
        { id: '§ 141.61' },
      ],
      [
        '{id} holding an escaped %',
        'example://item/{id}',
        'example://item/100%2541',
        'example://item/100%2541',
        { id: '100%2541' },
        { id: '100%41' },
      ],
      [
        '{id} holding %2F and +',
        'example://item/{id}',
        'example://item/a%2Fb+c',
        'example://item/a%2Fb+c',
        { id: 'a%2Fb+c' },
        { id: 'a/b+c' },
      ],
      [
        '{ids*} exploded',
        'example://ids/{ids*}',
        'example://ids/a%20b,c%2Cd',
        'example://ids/a%20b,c%2Cd',
        { ids: ['a%20b', 'c%2Cd'] },
        { ids: ['a b', 'c,d'] },
      ],
      [
        '{ids*} with one element',
        'example://ids/{ids*}',
        'example://ids/c%2Cd',
        'example://ids/c%2Cd',
        { ids: 'c%2Cd' },
        { ids: 'c,d' },
      ],
      [
        '{+path} reserved expansion',
        'example://file/{+path}',
        'example://file/a%2Fb/my%20f',
        'example://file/a%2Fb/my%20f',
        { path: 'a%2Fb/my%20f' },
        { path: 'a%2Fb/my f' },
      ],
      [
        '{#frag} fragment expansion',
        'example://doc{#frag}',
        'example://doc#a%2Fb%20c',
        'example://doc#a%2Fb%20c',
        { frag: '#a%2Fb%20c' },
        { frag: '#a%2Fb c' },
      ],
      [
        '{/seg} path segment',
        'example://seg{/seg}',
        'example://seg/x%20y%2Fz',
        'example://seg/x%20y%2Fz',
        { seg: 'x%20y%2Fz' },
        { seg: 'x y/z' },
      ],
      [
        '{.ext} label',
        'example://file{.ext}',
        'example://file.tar%20gz',
        'example://file.tar%20gz',
        { ext: 'tar%20gz' },
        { ext: 'tar gz' },
      ],
      [
        '{?q} query',
        'example://q{?q}',
        'example://q?q=a%20b+c',
        'example://q?q=a%20b+c',
        { q: 'a%20b+c' },
        { q: 'a b+c' },
      ],
      [
        '{?a}{&b} query continuation',
        'example://q{?a}{&b}',
        'example://q?a=x%26y&b=y%20z',
        'example://q?a=x%26y&b=y%20z',
        { a: 'x%26y', b: 'y%20z' },
        { a: 'x&y', b: 'y z' },
      ],
    ];

    it.each(CASES)(
      'hands %s over raw while the switch is unset or false',
      async (_label, uriTemplate, uri, href, raw) => {
        for (const decode of [undefined, false]) {
          const options = decode === undefined ? {} : { decode };
          expect(await readContentsOnTheWire(uriTemplate, uri, options)).toStrictEqual(
            answered(href, raw),
          );
          expect(
            await readContentsOnTheWire(uriTemplate, uri, { ...options, params: paramsFor(raw) }),
          ).toStrictEqual(answered(href, raw));
        }
      },
    );

    it.each(CASES)(
      'decodes %s once with the switch set, with or without params, ctx.uri unchanged',
      async (_label, uriTemplate, uri, href, _raw, decoded) => {
        expect(await readContentsOnTheWire(uriTemplate, uri, { decode: true })).toStrictEqual(
          answered(href, decoded),
        );
        expect(
          await readContentsOnTheWire(uriTemplate, uri, {
            decode: true,
            params: paramsFor(decoded),
          }),
        ).toStrictEqual(answered(href, decoded));
      },
    );

    it('validates params against the decoded value', async () => {
      const params = z.object({
        id: z
          .string()
          .regex(/^§ \d+/)
          .describe('Section number'),
      });

      const [decodedRead, rawRead] = [
        await readOnTheWire('example://item/{id}', ['example://item/§ 141.61'], {
          decode: true,
          params,
        }),
        await readOnTheWire('example://item/{id}', ['example://item/§ 141.61'], { params }),
      ];

      expect(decodedRead[0]?.result?.contents).toStrictEqual(
        answered('example://item/%C2%A7%20141.61', { id: '§ 141.61' }),
      );
      expect(rawRead[0]?.error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { issues: [{ path: ['id'] }] },
      });
    });

    /** The read's failure record, after asserting it wrote exactly one, at notice. */
    function onlyNoticeRecord(): { message: string; record: { extra: Record<string, any> } } {
      const levels = ['debug', 'info', 'notice', 'warning', 'error', 'crit', 'emerg'] as const;
      const records = levels.flatMap((level) =>
        mockLogger[level].mock.calls.flatMap(([message, record]) =>
          typeof message === 'string' && message.startsWith('Error in resource:')
            ? [{ level, message, record: record as { extra: Record<string, any> } }]
            : [],
        ),
      );
      expect(records.map(({ level }) => level)).toEqual(['notice']);
      return records[0] as { message: string; record: { extra: Record<string, any> } };
    }

    it.each([
      ['without params', undefined],
      ['with params', z.object({ id: z.string().describe('id') })],
    ])(
      'rejects a malformed escape %s as the params gate rejects a value, at notice with no stack',
      async (_label, params) => {
        const [unset] = await readOnTheWire('example://item/{id}', ['example://item/%E0%A4%A'], {
          ...(params && { params }),
        });
        vi.clearAllMocks();

        const [decoded] = await readOnTheWire('example://item/{id}', ['example://item/%E0%A4%A'], {
          decode: true,
          ...(params && { params }),
        });

        // Unset, the capture reaches the handler as sent.
        expect(unset?.result?.contents).toStrictEqual(
          answered('example://item/%E0%A4%A', { id: '%E0%A4%A' }),
        );
        expect(decoded).toStrictEqual({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: `id: ${MALFORMED}`,
            data: {
              issues: [{ code: 'custom', path: ['id'], message: MALFORMED }],
              requestId: 'test-req-id',
            },
          },
        });
        const { message, record } = onlyNoticeRecord();
        expect(message).toBe(`Error in resource:decoding: id: ${MALFORMED}`);
        expect(record.extra.stack).toBeUndefined();
        const { causeChain = [] } = record.extra.errorData as { causeChain?: object[] };
        expect(causeChain.some((node) => 'stack' in node)).toBe(false);
        expect(JSON.stringify(record)).not.toMatch(/URI ?(error|malformed)/i);
      },
    );

    it('names every malformed element of an exploded variable, and a reserved expansion’s', async () => {
      const [exploded, reserved] = [
        await readOnTheWire('example://ids/{ids*}', ['example://ids/ok%20,%E0%A4%A,%ZZ'], {
          decode: true,
        }),
        await readOnTheWire('example://file/{+path}', ['example://file/a/%E0%A4%A'], {
          decode: true,
        }),
      ];

      expect(exploded[0]?.error).toStrictEqual({
        code: JsonRpcErrorCode.ValidationError,
        message: `ids.1: ${MALFORMED} (+1 more)`,
        data: {
          issues: [
            { code: 'custom', path: ['ids', 1], message: MALFORMED },
            { code: 'custom', path: ['ids', 2], message: MALFORMED },
          ],
          requestId: 'test-req-id',
        },
      });
      expect(reserved[0]?.error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `path: ${MALFORMED}`,
        data: { issues: [{ code: 'custom', path: ['path'], message: MALFORMED }] },
      });
    });
  });

  // -----------------------------------------------------------------------
  // Error handling
  // -----------------------------------------------------------------------

  describe('Error handling', () => {
    describe('the failure record (#734)', () => {
      const RECOVERY = 'Read a different record id instead.';

      /** A failure record: an `Error in resource:` or `Cancelled resource:` line, at any level. */
      type FailureRecord = {
        level: string;
        message: string;
        record: { requestId?: string; extra: Record<string, any> };
      };

      /** Every failure record written since the mocks were last cleared. */
      function failureRecords(): FailureRecord[] {
        return (['debug', 'info', 'notice', 'warning', 'error', 'crit', 'emerg'] as const).flatMap(
          (level) =>
            mockLogger[level].mock.calls.flatMap(([message, record]) =>
              typeof message === 'string' &&
              (message.startsWith('Error in resource:') ||
                message.startsWith('Cancelled resource:'))
                ? [{ level, message, record: record as FailureRecord['record'] }]
                : [],
            ),
        );
      }

      /** The read's failure record, after asserting it wrote exactly one. */
      function onlyFailureRecord(): FailureRecord {
        const records = failureRecords();
        expect(records).toHaveLength(1);
        return records[0] as FailureRecord;
      }

      /** Whether `record` carries a stack anywhere: its own, or a cause-chain node's. */
      function hasStack(record: FailureRecord): boolean {
        const { causeChain = [] } = record.record.extra.errorData as { causeChain?: object[] };
        return record.record.extra.stack !== undefined || causeChain.some((n) => 'stack' in n);
      }

      /**
       * A `records` resource that requires `auth` when given. Its handler runs
       * `fail`, throws what it returns (a `ctx.fail` error), and succeeds when
       * it returns nothing.
       */
      function records(fail: (ctx: any) => unknown, auth?: string[]) {
        return resource('records://{id}', {
          name: 'records',
          description: 'Fails in a chosen way.',
          params: z.object({
            id: z
              .string()
              .regex(/^[a-z]+$/)
              .describe('Id'),
          }),
          ...(auth && { auth }),
          errors: [
            {
              reason: 'gone',
              code: JsonRpcErrorCode.NotFound,
              when: 'The record is gone.',
              recovery: RECOVERY,
            },
            {
              reason: 'consent_declined',
              code: JsonRpcErrorCode.InvalidRequest,
              when: 'The caller declined the confirmation prompt.',
              severity: 'notice',
              recovery: 'Re-run the read and confirm the prompt to proceed.',
            },
          ],
          handler: async (_params, ctx) => {
            const failure = await fail(ctx);
            if (failure !== undefined) throw failure;
            return { ok: true };
          },
        });
      }

      /** Reads `def` with `variables`; resolves to the rejection, or the result when it succeeds. */
      async function read(
        def: unknown,
        variables: Record<string, unknown> = { id: 'x' },
        options: {
          capabilities?: Parameters<typeof legacyCapabilityView>[0];
          signal?: AbortSignal;
        } = {},
      ): Promise<unknown> {
        const handler = createResourceHandler(
          def as AnyResourceDefinition,
          services,
          notifiers,
          options.capabilities && legacyCapabilityView(options.capabilities),
        );
        return handler(
          new URL('records://x'),
          variables as never,
          makeServerContext(options.signal ? { signal: options.signal } : {}),
        ).catch((error: unknown) => error);
      }

      /** Two layers below the handler, as a real service's fetch path sits. */
      const recordService = {
        read(id: string): never {
          return recordService.fetch(id);
        },
        fetch(id: string): never {
          throw notFound(
            `Record ${id} is gone.`,
            { reason: 'gone' },
            { cause: new Error('upstream answered 404') },
          );
        },
      };

      it('logs ctx.fail at error with its message, reason, hint, and the throw site’s stack', async () => {
        let thrown: McpError | undefined;

        const rejection = (await read(
          records((ctx) => {
            thrown = ctx.fail('gone');
            return thrown;
          }),
        )) as McpError;

        const { level, message, record } = onlyFailureRecord();
        expect(rejection.code).toBe(JsonRpcErrorCode.NotFound);
        expect(level).toBe('error');
        expect(message).toBe('Error in resource:records: The record is gone.');
        expect(record.extra.errorCode).toBe(JsonRpcErrorCode.NotFound);
        expect(record.extra.errorData).toMatchObject({
          reason: 'gone',
          recovery: { hint: RECOVERY },
        });
        expect(record.extra.stack).toBe(thrown?.stack);
        // The record and the envelope name the same request.
        expect(record.requestId).toBe(rejection.data?.requestId);
      });

      it('logs a declared reason a service throws at error, with its cause chain', async () => {
        await read(records(() => recordService.read('x')));

        const { level, message, record } = onlyFailureRecord();
        expect(level).toBe('error');
        expect(message).toBe('Error in resource:records: Record x is gone.');
        expect(record.extra.errorData).toMatchObject({
          reason: 'gone',
          recovery: { hint: RECOVERY },
          rootCause: { name: 'Error', message: 'upstream answered 404' },
        });
        expect(record.extra.errorData.causeChain).toHaveLength(2);
        // The service's own frame leads the stack.
        expect(record.extra.stack.split('\n')[1]).toContain('resourceHandlerFactory.test.ts');
      });

      it('logs at the severity the matched entry declares (#380)', async () => {
        const rejection = await read(records((ctx) => ctx.fail('consent_declined', 'Declined.')));

        expect(rejection).toMatchObject({ code: JsonRpcErrorCode.InvalidRequest });
        const { level, message, record } = onlyFailureRecord();
        expect(level).toBe('notice');
        expect(message).toBe('Error in resource:records: Declined.');
        expect(record.extra.errorData).toMatchObject({ reason: 'consent_declined' });
        // A declared level moves the record, never its stack.
        expect(record.extra.stack).toEqual(expect.any(String));
      });

      it('logs a plain Error with its own stack and cause chain, not a frame in the factory', async () => {
        const thrown = new Error('boom from handler', { cause: new Error('root cause') });

        const rejection = (await read(
          records(() => {
            throw thrown;
          }),
        )) as McpError;

        expect(rejection.code).toBe(JsonRpcErrorCode.InternalError);
        const { level, message, record } = onlyFailureRecord();
        expect(level).toBe('error');
        expect(message).toBe('Error in resource:records: boom from handler');
        expect(record.extra.errorCode).toBe(JsonRpcErrorCode.InternalError);
        expect(record.extra.originalErrorType).toBe('Error');
        expect(record.extra.stack).toBe(thrown.stack);
        expect(record.extra.errorData.rootCause).toEqual({ name: 'Error', message: 'root cause' });
      });

      it('logs no stack for a ProtocolError whose stack cannot be read, never a frame in the factory', async () => {
        const thrown = Object.defineProperty(
          new ProtocolError(-32099, 'Stack unreadable.', { detail: 1 }),
          'stack',
          {
            configurable: true,
            get() {
              throw new Error('stack getter');
            },
          },
        );

        const rejection = (await read(records(() => thrown))) as McpError;

        expect(rejection.code).toBe(-32099);
        const { level, record } = onlyFailureRecord();
        expect(level).toBe('error');
        expect(record.extra.stack).toBeUndefined();
      });

      const ids = Array.from({ length: 1000 }, (_, i) => `x${i}`);
      const idList = z.array(z.string().regex(/^\d+$/));

      it.each([
        [
          'thrown by parse()',
          (): z.ZodError => {
            try {
              idList.parse(ids);
            } catch (error) {
              return error as z.ZodError;
            }
            throw new Error('expected parse() to throw');
          },
        ],
        ['built by safeParse()', () => idList.safeParse(ids).error as z.ZodError],
      ])(
        'logs a ZodError %s at error, its issues bounded, from the throw site',
        async (_label, make) => {
          const thrown = make();

          const rejection = (await read(
            records(() => {
              throw thrown;
            }),
          )) as McpError;

          const { level, record } = onlyFailureRecord();
          expect(level).toBe('error');
          expect(record.extra.errorData.issues).toHaveLength(10);
          expect(record.extra.errorData.issuesCount).toBe(1000);
          // The ZodError's own stack with its header the one-line summary, never
          // Zod's JSON — or none where the runtime gives it none — never the
          // classified error's frames in the factory.
          expect(record.extra.stack).toBe(thrown.stack?.replace(thrown.message, rejection.message));
          expect(String(record.extra.stack)).not.toContain('"origin"');
          expect(JSON.stringify(record)).not.toContain('"path":[10]');
        },
      );

      it('logs a params rejection at notice, with no stack, under the request id the client gets', async () => {
        const rejection = (await read(
          records(() => undefined),
          { id: 'ABC1' },
        )) as McpError;

        expect(rejection.code).toBe(JsonRpcErrorCode.ValidationError);
        const { level, message, record } = onlyFailureRecord();
        expect(level).toBe('notice');
        expect(message).toBe(
          'Error in resource:records: id: Invalid string: must match pattern /^[a-z]+$/',
        );
        expect(record.extra.errorData.issues).toHaveLength(1);
        expect(hasStack({ level, message, record })).toBe(false);
        expect(record.requestId).toBe(rejection.data?.requestId);
        // Measured nothing: the record is the read's only line.
        expect(mockLogger.info).not.toHaveBeenCalledWith(
          TELEMETRY_LOG_MESSAGES.resourceReadFinished,
          expect.anything(),
        );
      });

      it('logs the first 10 issues and issuesCount for a params rejection past the caps (#710)', async () => {
        const def = resource('items://{ids*}', {
          name: 'items',
          description: 'Items by id.',
          params: z.object({
            ids: z.array(z.string().regex(/^\d+$/).describe('Id')).describe('Ids'),
          }),
          handler: () => ({ ok: true }),
        });

        await read(def, { ids });

        const { level, record } = onlyFailureRecord();
        expect(level).toBe('notice');
        expect(record.extra.errorData.issues).toHaveLength(10);
        expect(record.extra.errorData.issuesCount).toBe(1000);
        expect(JSON.stringify(record)).not.toContain('"path":["ids",10]');
      });

      it.each([
        [
          'an invalidParams with data exactly { uri }',
          () => invalidParams('Resource not found', { uri: 'records://x' }),
        ],
        ['an SDK ResourceNotFoundError', () => new ResourceNotFoundError('records://x')],
      ])('logs %s, the resource-not-found shape, at notice with no stack', async (_label, make) => {
        const rejection = (await read(
          records(() => {
            throw make();
          }),
        )) as McpError;

        expect(rejection.data).toEqual({ uri: 'records://x' });
        const failure = onlyFailureRecord();
        expect(failure.level).toBe('notice');
        expect(failure.record.extra.errorCode).toBe(JsonRpcErrorCode.InvalidParams);
        expect(hasStack(failure)).toBe(false);
      });

      it('logs a client_capability_missing refusal at notice with no stack', async () => {
        const asks = records((ctx) =>
          ctx.requestInput({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: 'Read it?',
                requestedSchema: z.object({ ok: z.boolean().describe('Confirm the read.') }),
              }),
            },
          }),
        );

        await read(asks, { id: 'x' }, { capabilities: {} });

        const failure = onlyFailureRecord();
        expect(failure.level).toBe('notice');
        expect(failure.record.extra.errorData).toMatchObject({
          reason: 'client_capability_missing',
        });
        expect(hasStack(failure)).toBe(false);
      });

      describe('under MCP_AUTH_MODE=jwt', () => {
        const AUTH_INFO = {
          token: 'probe-token',
          clientId: 'probe-client',
          scopes: ['other:read'],
          subject: 'probe-user',
        };

        /** Reads a scoped `records` resource, inside a token holding `other:read` when `authenticated`. */
        async function scopedRead(authenticated: boolean): Promise<McpError> {
          mockConfig.mcpAuthMode = 'jwt';
          try {
            const run = () => read(records(() => undefined, ['records:read']));
            return (await (authenticated
              ? authContext.run({ authInfo: AUTH_INFO }, run)
              : run())) as McpError;
          } finally {
            mockConfig.mcpAuthMode = 'none';
          }
        }

        it('logs a missing-scope refusal at notice with no stack', async () => {
          const rejection = await scopedRead(true);

          expect(rejection.code).toBe(JsonRpcErrorCode.Forbidden);
          const failure = onlyFailureRecord();
          expect(failure.level).toBe('notice');
          expect(failure.message).toBe('Error in resource:records: Insufficient permissions.');
          expect(hasStack(failure)).toBe(false);
          expect(failure.record.requestId).toBe(rejection.data?.requestId);
        });

        it('logs a missing auth context at error, with its stack', async () => {
          const rejection = await scopedRead(false);

          expect(rejection.code).toBe(JsonRpcErrorCode.Unauthorized);
          const failure = onlyFailureRecord();
          expect(failure.level).toBe('error');
          expect(failure.record.extra.stack).toEqual(expect.any(String));
        });
      });

      it('writes no failure record for an input_required round', async () => {
        const asks = records((ctx) =>
          ctx.requestInput({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: 'Read it?',
                requestedSchema: z.object({ ok: z.boolean().describe('Confirm the read.') }),
              }),
            },
          }),
        );

        const result = await read(asks);

        expect(result).toMatchObject({ resultType: 'input_required' });
        expect(failureRecords()).toEqual([]);
      });

      it('writes one info Cancelled record for a cancelled read, nothing at error', async () => {
        await read(
          records(() => {
            throw new ProtocolError(-32099, 'thrown after the abort');
          }),
          { id: 'x' },
          { signal: AbortSignal.abort('caller gave up') },
        );

        const { level, message, record } = onlyFailureRecord();
        expect(level).toBe('info');
        expect(message).toBe('Cancelled resource:records: thrown after the abort');
        expect(record.extra.errorCode).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(record.extra.stack).toBeUndefined();
      });
    });

    describe('declared recovery fill (#579) and the request id (#576)', () => {
      const RECOVERY = 'List the available records and read one of those instead.';

      /** Two layers below the handler, as a real service's fetch path sits. */
      const recordService = {
        read(id: string): never {
          return recordService.fetch(id);
        },
        fetch(id: string): never {
          throw new McpError(JsonRpcErrorCode.NotFound, `Record ${id} is gone.`, {
            reason: 'gone',
          });
        },
      };

      /** Reads through a resource under `errors` (`null` for none) whose handler throws `fail`. */
      async function readFailing(
        fail: (ctx: any) => unknown,
        errors: readonly unknown[] | null = [
          {
            reason: 'gone',
            code: JsonRpcErrorCode.NotFound,
            when: 'The record is gone.',
            recovery: RECOVERY,
          },
        ],
      ): Promise<McpError> {
        const def = resource('fill://{id}', {
          description: 'Fails in a chosen way.',
          params: z.object({ id: z.string().describe('id') }),
          ...(errors && { errors: errors as never }),
          handler: (_params, ctx) => {
            throw fail(ctx);
          },
        });
        const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
        const rejection = await handler(new URL('fill://x'), { id: 'x' }, makeServerContext()).then(
          () => {
            throw new Error('expected the read to fail');
          },
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(McpError);
        return rejection as McpError;
      }

      it('fills a bare ctx.fail from the declared entry', async () => {
        const rejection = await readFailing((ctx) => ctx.fail('gone'));

        expect(rejection.code).toBe(JsonRpcErrorCode.NotFound);
        expect(rejection.data?.recovery).toEqual({ hint: RECOVERY });
      });

      it('fills a declared reason thrown by a service below the handler', async () => {
        const rejection = await readFailing(() => recordService.read('x'));

        expect(rejection.message).toBe('Record x is gone.');
        expect(rejection.data?.recovery).toEqual({ hint: RECOVERY });
      });

      it('leaves a throw-site hint unchanged', async () => {
        const rejection = await readFailing((ctx) =>
          ctx.fail('gone', 'Gone.', { recovery: { hint: 'Read fill://y instead.' } }),
        );

        expect(rejection.data?.recovery).toEqual({ hint: 'Read fill://y instead.' });
      });

      it.each([
        [
          'an undeclared reason',
          () => new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { reason: 'other' }),
        ],
        ['a non-McpError', () => new Error('gone')],
      ])('adds no hint for %s under a contract', async (_label, fail) => {
        const rejection = await readFailing(fail);

        expect(rejection.data?.recovery).toBeUndefined();
      });

      it('adds no hint for a declared-looking reason on a resource with no contract', async () => {
        const rejection = await readFailing(
          () => new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { reason: 'gone' }),
          null,
        );

        expect(rejection.data).toEqual({ reason: 'gone', requestId: 'test-req-id' });
      });

      it('carries the read’s request id, the id its completion record logs', async () => {
        const rejection = await readFailing((ctx) => ctx.fail('gone'));

        expect(rejection.data).toEqual({
          reason: 'gone',
          recovery: { hint: RECOVERY },
          requestId: 'test-req-id',
        });
        const finished = mockLogger.info.mock.calls.findLast(
          ([message]) => message === TELEMETRY_LOG_MESSAGES.resourceReadFinished,
        );
        expect((finished?.[1] as { requestId?: string } | undefined)?.requestId).toBe(
          rejection.data?.requestId,
        );
      });

      it('replaces a thrown data.requestId and fills a classified error’s empty data', async () => {
        const thrown = await readFailing(
          () => new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { requestId: 'upstream-7' }),
          null,
        );
        const classified = await readFailing(() => new Error('socket hang up'), null);

        expect(thrown.data).toEqual({ requestId: 'test-req-id' });
        expect(classified.data).toEqual({ requestId: 'test-req-id' });
      });

      it('passes a resource-not-found -32602 whose data is exactly { uri } through untouched', async () => {
        const rejection = await readFailing(
          () =>
            new McpError(JsonRpcErrorCode.InvalidParams, 'Resource not found', { uri: 'fill://x' }),
          null,
        );

        expect(rejection.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(rejection.data).toEqual({ uri: 'fill://x' });
      });

      it('adds the request id to any other -32602', async () => {
        const rejection = await readFailing(
          () =>
            new McpError(JsonRpcErrorCode.InvalidParams, 'Bad id', {
              uri: 'fill://x',
              field: 'id',
            }),
          null,
        );

        expect(rejection.data).toEqual({ uri: 'fill://x', field: 'id', requestId: 'test-req-id' });
      });

      it('adds the request id to a { uri } error under any code other than -32602', async () => {
        // A handler's own notFound(…, { uri }) is not the spec's not-found shape.
        const rejection = await readFailing(
          () => new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { uri: 'fill://x' }),
          null,
        );

        expect(rejection.code).toBe(JsonRpcErrorCode.NotFound);
        expect(rejection.data).toEqual({ uri: 'fill://x', requestId: 'test-req-id' });
      });

      it('leaves the McpError the handler threw as the throw site built it', async () => {
        const thrown = new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { reason: 'gone' });

        const rejection = await readFailing(() => thrown, null);

        expect(rejection.data).toEqual({ reason: 'gone', requestId: 'test-req-id' });
        expect(thrown.data).toEqual({ reason: 'gone' });
      });

      it('replaces a framework default hint with the declared recovery (#637)', async () => {
        const fail = () =>
          new McpError(JsonRpcErrorCode.NotFound, 'Record x is gone.', {
            reason: 'gone',
            ...defaultRecovery('Stage the record again.'),
          });

        const declared = await readFailing(fail);
        const undeclared = await readFailing(fail, null);

        expect(declared.data?.recovery).toEqual({ hint: RECOVERY });
        expect(undeclared.data?.recovery).toEqual({ hint: 'Stage the record again.' });
      });

      it.each([
        [false, undefined],
        [true, 'Read fill://y instead.'],
      ])(
        'carries an entry’s retryable %s on a service throw, throw-site hint %s (#856)',
        async (retryable, hint) => {
          const thrown = new McpError(JsonRpcErrorCode.NotFound, 'Record x is gone.', {
            reason: 'gone',
            ...(hint && { recovery: { hint } }),
          });

          const rejection = await readFailing(
            () => thrown,
            [
              {
                reason: 'gone',
                code: JsonRpcErrorCode.NotFound,
                when: 'The record is gone.',
                recovery: RECOVERY,
                retryable,
                thrownBy: 'service',
              },
            ],
          );

          expect(rejection.data).toEqual({
            reason: 'gone',
            retryable,
            recovery: { hint: hint ?? RECOVERY },
            requestId: 'test-req-id',
          });
          expect(Object.hasOwn(thrown.data ?? {}, 'retryable')).toBe(false);
        },
      );
    });

    describe('an SDK ProtocolError the handler throws (#583)', () => {
      /** A resource whose handler throws `thrown`. */
      const throwing = (thrown: unknown) =>
        resource('sdk://{id}', {
          name: 'sdk-errors',
          description: 'Throws an SDK error.',
          params: z.object({ id: z.string().describe('id') }),
          handler: () => {
            throw thrown;
          },
        });

      /** What a read of a resource whose handler throws `thrown` rejects with. */
      async function readThrowing(thrown: unknown): Promise<McpError> {
        const handler = createResourceHandler(
          throwing(thrown) as AnyResourceDefinition,
          services,
          notifiers,
        );
        const rejection = await handler(new URL('sdk://x'), { id: 'x' }, makeServerContext()).then(
          () => {
            throw new Error('expected the read to fail');
          },
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(McpError);
        return rejection as McpError;
      }

      it('answers a ResourceNotFoundError in the spec shape, its code on the completion record and span', async () => {
        const span = {
          setAttributes: vi.fn(),
          setAttribute: vi.fn(),
          setStatus: vi.fn(),
          recordException: vi.fn(),
          end: vi.fn(),
        };
        const tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue({
          startActiveSpan: (_name: string, cb: (s: unknown) => unknown) => cb(span),
        } as never);

        try {
          const rejection = await readThrowing(new ResourceNotFoundError('sdk://gone'));

          expect(rejection.code).toBe(JsonRpcErrorCode.InvalidParams);
          expect(rejection.message).toBe('Resource not found: sdk://gone');
          expect(rejection.data).toEqual({ uri: 'sdk://gone' });
          expect(completionMetrics()).toMatchObject({ isSuccess: false, errorCode: '-32602' });
          expect(span.setAttribute).toHaveBeenCalledWith('mcp.resource.error_code', '-32602');
        } finally {
          tracerSpy.mockRestore();
        }
      });

      it('recognizes a ProtocolError another bundled copy of the SDK built', async () => {
        // The client package bundles its own copy: only the SDK's brand check matches it.
        expect(ClientResourceNotFoundError).not.toBe(ResourceNotFoundError);

        const rejection = await readThrowing(new ClientResourceNotFoundError('sdk://gone'));

        expect(rejection.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(rejection.data).toEqual({ uri: 'sdk://gone' });
      });

      it('keeps any other ProtocolError’s code, message, and data, adding the request id', async () => {
        const rejection = await readThrowing(new ProtocolError(-32099, 'custom', { detail: 1 }));

        expect(rejection.code).toBe(-32099);
        expect(rejection.message).toBe('custom');
        expect(rejection.data).toEqual({ detail: 1, requestId: 'test-req-id' });
        expect(completionMetrics()).toMatchObject({ isSuccess: false, errorCode: '-32099' });
      });

      it('logs it at error with the throw site’s stack and itself as the root cause (#734)', async () => {
        const thrown = new ProtocolError(-32099, 'custom', { detail: 1 });

        await readThrowing(thrown);

        const records = mockLogger.error.mock.calls.filter(([message]) =>
          String(message).startsWith('Error in resource:'),
        );
        expect(records).toHaveLength(1);
        const [message, record] = records[0] as [string, { extra: Record<string, any> }];
        expect(message).toBe('Error in resource:sdk-errors: custom');
        expect(record.extra.errorCode).toBe(-32099);
        expect(record.extra.stack).toBe(thrown.stack);
        expect(record.extra.errorData.rootCause).toEqual({
          name: 'ProtocolError',
          message: 'custom',
        });
      });

      it('hands a UrlElicitationRequiredError back to the SDK as a ProtocolError, its elicitations kept (#828)', async () => {
        const elicitations = [
          {
            mode: 'url' as const,
            message: 'Sign in to continue.',
            url: 'https://example.com/sign-in',
            elicitationId: 'e1',
          },
        ];
        const handler = createResourceHandler(
          throwing(new UrlElicitationRequiredError(elicitations)) as AnyResourceDefinition,
          services,
          notifiers,
        );

        const rejection = await handler(new URL('sdk://x'), { id: 'x' }, makeServerContext()).then(
          () => expect.unreachable('expected the read to fail'),
          (error: unknown) => error,
        );

        // The SDK applies its era rule only to a ProtocolError (#828).
        expect(rejection).toBeInstanceOf(ProtocolError);
        expect(rejection).not.toBeInstanceOf(McpError);
        expect(rejection).toMatchObject({
          code: -32042,
          data: { elicitations, requestId: 'test-req-id' },
        });
        expect(completionMetrics()).toMatchObject({ isSuccess: false, errorCode: '-32042' });
      });

      it.each([
        ['a string', 'detail'],
        ['an array', [1, 2]],
        ['null', null],
      ])('carries only the request id when its data is %s', async (_label, data) => {
        const rejection = await readThrowing(new ProtocolError(-32099, 'custom', data));

        expect(rejection.code).toBe(-32099);
        expect(rejection.data).toEqual({ requestId: 'test-req-id' });
      });

      it('classifies a ProtocolError whose code is not an integer as any other thrown value', async () => {
        const rejection = await readThrowing(
          Object.assign(new ProtocolError(-32099, 'custom'), { code: 1.5 }),
        );

        expect(rejection.code).toBe(JsonRpcErrorCode.InternalError);
        expect(rejection.data).toEqual({ requestId: 'test-req-id' });
      });

      it('classifies an SdkError as it always has', async () => {
        const rejection = await readThrowing(
          new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'),
        );

        expect(rejection.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(completionMetrics()).toMatchObject({ errorCode: 'UNHANDLED_ERROR' });
      });

      it('answers a real client exactly as the SDK’s own miss does', async () => {
        const {
          responses,
          settled: [thrown, miss],
        } = await serveAndRead(
          throwing(new ResourceNotFoundError('sdk://gone')) as AnyResourceDefinition,
          ['sdk://gone', 'nothere://x'],
        );

        expect(responses.map((response) => response.error)).toEqual([
          {
            code: -32602,
            message: 'Resource not found: sdk://gone',
            data: { uri: 'sdk://gone' },
          },
          {
            code: -32602,
            message: 'Resource not found: nothere://x',
            data: { uri: 'nothere://x' },
          },
        ]);
        expect(thrown).toBeInstanceOf(ClientResourceNotFoundError);
        expect(miss).toBeInstanceOf(ClientResourceNotFoundError);
      });

      describe('the legacy -32002 not-found code (#829)', () => {
        it('answers it in the not-found shape: -32602, the thrown message, data exactly { uri }', async () => {
          const span = {
            setAttributes: vi.fn(),
            setAttribute: vi.fn(),
            setStatus: vi.fn(),
            recordException: vi.fn(),
            end: vi.fn(),
          };
          const tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue({
            startActiveSpan: (_name: string, cb: (s: unknown) => unknown) => cb(span),
          } as never);

          try {
            const rejection = await readThrowing(
              new ProtocolError(-32002, 'Resource not found', { uri: 'sdk://old' }),
            );

            expect(rejection.code).toBe(JsonRpcErrorCode.InvalidParams);
            expect(rejection.message).toBe('Resource not found');
            expect(rejection.data).toEqual({ uri: 'sdk://old' });
            expect(completionMetrics()).toMatchObject({ isSuccess: false, errorCode: '-32602' });
            expect(span.setAttribute).toHaveBeenCalledWith('mcp.resource.error_code', '-32602');
          } finally {
            tracerSpy.mockRestore();
          }
        });

        it('logs it at notice with no stack, as the SDK’s own miss logs', async () => {
          await readThrowing(new ProtocolError(-32002, 'Resource not found', { uri: 'sdk://old' }));

          const at = (level: 'error' | 'notice') =>
            mockLogger[level].mock.calls.filter(([message]) =>
              String(message).startsWith('Error in resource:'),
            );
          expect(at('error')).toEqual([]);
          expect(at('notice')).toHaveLength(1);
          const [message, record] = at('notice')[0] as [string, { extra: Record<string, unknown> }];
          expect(message).toBe('Error in resource:sdk-errors: Resource not found');
          expect(record.extra.errorCode).toBe(JsonRpcErrorCode.InvalidParams);
          expect(record.extra).not.toHaveProperty('stack');
        });

        it('drops every key but the uri, as the SDK client drops it', async () => {
          const rejection = await readThrowing(
            new ProtocolError(-32002, 'Gone', { uri: 'sdk://x', why: 'moved' }),
          );

          expect(rejection.code).toBe(JsonRpcErrorCode.InvalidParams);
          expect(rejection.message).toBe('Gone');
          expect(rejection.data).toEqual({ uri: 'sdk://x' });
        });

        it.each([
          ['no uri', { id: 1 }],
          ['a uri that is not a string', { uri: 7 }],
        ])('answers one with %s as it always has', async (_label, data) => {
          const rejection = await readThrowing(new ProtocolError(-32002, 'Gone', data));

          expect(rejection.code).toBe(-32002);
          expect(rejection.data).toEqual({ ...data, requestId: 'test-req-id' });
        });

        it('answers one whose uri cannot be read as it always has (#697)', async () => {
          const data = Object.defineProperty({}, 'uri', {
            enumerable: true,
            get() {
              throw new Error('revoked');
            },
          });

          const rejection = await readThrowing(new ProtocolError(-32002, 'Gone', data));

          expect(rejection.code).toBe(-32002);
          expect(rejection.data).toEqual({ requestId: 'test-req-id' });
        });

        it('reaches a real client as the SDK’s ResourceNotFoundError', async () => {
          const {
            responses,
            settled: [thrown],
          } = await serveAndRead(
            throwing(
              new ProtocolError(-32002, 'Resource not found', { uri: 'sdk://old' }),
            ) as AnyResourceDefinition,
            ['sdk://old'],
          );

          expect(responses.map((response) => response.error)).toEqual([
            { code: -32602, message: 'Resource not found', data: { uri: 'sdk://old' } },
          ]);
          expect(thrown).toBeInstanceOf(ClientResourceNotFoundError);
        });
      });
    });

    describe('a thrown McpError or value the factory cannot read (#697)', () => {
      /** The resource's undeclared `McpError(NotFound, 'Gone.', { id: 7 })`. */
      const gone = () => new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { id: 7 });

      /** `target` with an own `key` whose read throws. */
      function unreadable<T extends object>(target: T, key: string): T {
        return Object.defineProperty(target, key, {
          configurable: true,
          get() {
            throw new Error(`${key} getter`);
          },
        });
      }

      /** `error` carrying `data`, assigned after construction as a service might. */
      function withData(error: McpError, data: unknown): McpError {
        return Object.defineProperty(error, 'data', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: data,
        });
      }

      /** A revoked Proxy: every operation on it, `instanceof` and a `then` lookup included, throws. */
      function revoked(): object {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      }

      /** An object whose `ownKeys` trap throws, so copying its fields throws. */
      const keyless = () =>
        new Proxy(
          { id: 7 },
          {
            ownKeys() {
              throw new Error('ownKeys trap');
            },
          },
        );

      /** What a read rejects with when its handler fails as `run` does. */
      async function readRejection(run: () => unknown): Promise<McpError> {
        const def = resource('hostile://{id}', {
          description: 'Fails with an error it cannot fully read.',
          params: z.object({ id: z.string().describe('id') }),
          handler: async () => {
            await run();
            return {};
          },
        });
        const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
        const rejection = await handler(
          new URL('hostile://x'),
          { id: 'x' },
          makeServerContext(),
        ).then(
          () => {
            throw new Error('expected the read to fail');
          },
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(McpError);
        return rejection as McpError;
      }

      it.each([
        [
          'directly',
          () => {
            throw unreadable(gone(), 'message');
          },
        ],
        [
          'through withSpan',
          () =>
            withSpan('lookup', async () => {
              throw unreadable(gone(), 'message');
            }),
        ],
        [
          'through tryCatch with an identity errorMapper',
          () =>
            ErrorHandler.tryCatch(
              () => {
                throw unreadable(gone(), 'message');
              },
              { operation: 'lookup', errorMapper: (e) => e as Error },
            ),
        ],
      ])(
        'rejects with NotFound for an undeclared McpError whose message cannot be read, thrown %s',
        async (_route, run) => {
          const rejection = await readRejection(run);

          expect(rejection).toMatchObject({
            code: JsonRpcErrorCode.NotFound,
            message: '[Unreadable]',
            data: { id: 7, requestId: 'test-req-id' },
          });
          expect(completionMetrics()).toMatchObject({
            isSuccess: false,
            errorCode: String(JsonRpcErrorCode.NotFound),
          });
        },
      );

      it.each([
        [
          'code',
          () => unreadable(gone(), 'code'),
          JsonRpcErrorCode.InternalError,
          { id: 7 },
          String(JsonRpcErrorCode.InternalError),
        ],
        [
          'data',
          () => unreadable(gone(), 'data'),
          JsonRpcErrorCode.NotFound,
          {},
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'data, a revoked Proxy',
          () => withData(gone(), revoked()),
          JsonRpcErrorCode.NotFound,
          {},
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'data, whose ownKeys trap throws',
          () => withData(gone(), keyless()),
          JsonRpcErrorCode.NotFound,
          {},
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'isInputRequiredSignal',
          () => unreadable(gone(), 'isInputRequiredSignal'),
          JsonRpcErrorCode.NotFound,
          { id: 7 },
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'then',
          () => unreadable(gone(), 'then'),
          JsonRpcErrorCode.NotFound,
          { id: 7 },
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'name',
          () => unreadable(gone(), 'name'),
          JsonRpcErrorCode.NotFound,
          { id: 7 },
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'stack',
          () => unreadable(gone(), 'stack'),
          JsonRpcErrorCode.NotFound,
          { id: 7 },
          String(JsonRpcErrorCode.NotFound),
        ],
        [
          'cause',
          () => unreadable(gone(), 'cause'),
          JsonRpcErrorCode.NotFound,
          { id: 7 },
          String(JsonRpcErrorCode.NotFound),
        ],
      ] as const)(
        'rejects with the code it can read for an undeclared McpError whose %s cannot be read',
        async (_label, make, code, data, errorCode) => {
          const rejection = await readRejection(() => {
            throw make();
          });

          expect(rejection).toMatchObject({ code, message: 'Gone.' });
          expect(rejection.data).toEqual({ ...data, requestId: 'test-req-id' });
          expect(completionMetrics()).toMatchObject({ isSuccess: false, errorCode });
        },
      );

      it('rejects with InternalError for a thrown revoked Proxy', async () => {
        const rejection = await readRejection(() => {
          throw revoked();
        });

        expect(rejection).toMatchObject({
          code: JsonRpcErrorCode.InternalError,
          message: '[Unreadable]',
        });
        expect(rejection.data).toEqual({ requestId: 'test-req-id' });
        expect(completionMetrics()).toMatchObject({
          isSuccess: false,
          errorCode: 'UNKNOWN_ERROR',
        });
      });

      it('keeps a resource-not-found -32602 whose message cannot be read in the spec shape', async () => {
        const rejection = await readRejection(() => {
          throw unreadable(
            new McpError(JsonRpcErrorCode.InvalidParams, 'Resource not found', {
              uri: 'hostile://x',
            }),
            'message',
          );
        });

        expect(rejection).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          message: '[Unreadable]',
        });
        expect(rejection.data).toEqual({ uri: 'hostile://x' });
      });

      it('fails a thrown input-required brand whose result cannot be read with the request id (#701)', async () => {
        const rejection = await readRejection(() => {
          throw unreadable({ isInputRequiredSignal: true }, 'result');
        });

        expect(rejection.code).toBe(JsonRpcErrorCode.InternalError);
        expect(rejection.data).toMatchObject({ requestId: 'test-req-id' });
      });
    });
  });

  // -----------------------------------------------------------------------
  // Cancellation precedence (#421)
  // -----------------------------------------------------------------------

  describe('cancellation precedence (#421)', () => {
    /** Drives a read whose handler throws `thrown`, with `signal` as the request's. */
    async function codeOfThrow(
      uriTemplate: string,
      thrown: unknown,
      signal?: AbortSignal,
    ): Promise<number> {
      const def = resource(uriTemplate, {
        description: 'Throws, so the catch path can be observed.',
        handler: () => {
          throw thrown;
        },
      });
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      const rejection = await handler(
        new URL(uriTemplate),
        {},
        makeServerContext(signal ? { signal } : {}),
      ).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(rejection).toBeInstanceOf(McpError);
      return (rejection as McpError).code;
    }

    /** The reason a `notifications/cancelled` carrying no `reason` leaves on the signal. */
    const abortException = () => new DOMException('The operation was aborted.', 'AbortError');

    it('classifies a thrown string as InternalError while the signal is live', async () => {
      expect(await codeOfThrow('live://string', 'probe')).toBe(JsonRpcErrorCode.InternalError);
    });

    it('classifies a DOMException named AbortError as Timeout while the signal is live', async () => {
      expect(await codeOfThrow('live://abort', abortException())).toBe(JsonRpcErrorCode.Timeout);
    });

    it("keeps an McpError's own code while the signal is live", async () => {
      const thrown = new McpError(JsonRpcErrorCode.NotFound, 'Item not found');

      expect(await codeOfThrow('live://mcperr', thrown)).toBe(JsonRpcErrorCode.NotFound);
    });

    it('classifies a rethrown cancellation reason string as RequestCancelled', async () => {
      expect(await codeOfThrow('cancelled://string', 'probe', AbortSignal.abort('probe'))).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
    });

    it('classifies a DOMException named AbortError as RequestCancelled, not Timeout', async () => {
      const reason = abortException();

      expect(await codeOfThrow('cancelled://abort', reason, AbortSignal.abort(reason))).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
    });

    it("overrides an explicit McpError's own code", async () => {
      const thrown = new McpError(JsonRpcErrorCode.InternalError, 'Overpass request failed');

      expect(await codeOfThrow('cancelled://mcperr', thrown, AbortSignal.abort('probe'))).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
    });

    it('carries the cancellation code into the completion log', async () => {
      await codeOfThrow('cancelled://metrics', 'probe', AbortSignal.abort('probe'));

      expect(completionMetrics()).toMatchObject({
        errorCode: String(JsonRpcErrorCode.RequestCancelled),
        isSuccess: false,
      });
    });

    it('overrides an SDK ProtocolError’s own code (#583)', async () => {
      const thrown = new ProtocolError(-32099, 'custom', { detail: 1 });

      expect(await codeOfThrow('cancelled://protocol', thrown, AbortSignal.abort('probe'))).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
      expect(completionMetrics()).toMatchObject({
        errorCode: String(JsonRpcErrorCode.RequestCancelled),
      });
    });

    describe('a handler that returns after the abort (#753)', () => {
      /** A read whose handler degrades a leg that fails when `legSignal` fires, then returns. */
      const degrading = (
        uriTemplate: string,
        legSignal: (ctx: { signal: AbortSignal }) => AbortSignal,
        fire: () => void,
      ) =>
        resource(uriTemplate, {
          description: 'Returns a partial value when a leg fails.',
          async handler(_params, ctx) {
            const [leg] = await Promise.allSettled([
              new Promise<string>((_resolve, reject) => {
                const signal = legSignal(ctx);
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                fire();
              }),
            ]);
            return { degraded: leg.status === 'rejected' };
          },
        });

      it('settles as RequestCancelled in the rejection and the completion log', async () => {
        const request = new AbortController();
        const def = degrading(
          'cancelled://returned',
          (ctx) => ctx.signal,
          () => request.abort('client disconnected'),
        );
        const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

        const rejection = await handler(
          new URL('cancelled://returned'),
          {},
          makeServerContext({ signal: request.signal }),
        ).then(
          () => undefined,
          (err: unknown) => err,
        );

        expect(rejection).toBeInstanceOf(McpError);
        expect(rejection).toMatchObject({
          code: JsonRpcErrorCode.RequestCancelled,
          message: 'client disconnected',
        });
        expect(completionMetrics()).toMatchObject({
          errorCode: String(JsonRpcErrorCode.RequestCancelled),
          isSuccess: false,
        });
      });

      it('stays a success when the leg fails while the request is live', async () => {
        const leg = new AbortController();
        const def = degrading(
          'live://returned',
          () => leg.signal,
          () => leg.abort('leg failed'),
        );
        const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

        const result = await handler(
          new URL('live://returned'),
          {},
          makeServerContext({ signal: new AbortController().signal }),
        );

        expect(JSON.parse((readContents(result)[0] as { text: string }).text)).toEqual({
          degraded: true,
        });
        expect(completionMetrics()).toMatchObject({ isSuccess: true });
      });
    });
  });

  // -----------------------------------------------------------------------
  // Post-handler failure telemetry (#346)
  // -----------------------------------------------------------------------

  describe('post-handler failure telemetry (#346)', () => {
    it('reports a completed read as a success', async () => {
      const def = resource('measured://ok', {
        description: 'Returns a value matching its output contract.',
        output: z.object({ value: z.number().describe('A number.') }),
        handler: () => ({ value: 1 }),
      });
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      await handler(new URL('measured://ok'), {}, makeServerContext());

      expect(completionMetrics()).toMatchObject({ isSuccess: true, errorCode: undefined });
    });

    it('reports an output-schema failure as a failed read', async () => {
      const def = resource('broken://thing', {
        description: 'Violates its declared output schema.',
        output: z.object({ value: z.number().describe('A number the handler never returns.') }),
        handler: () => ({}) as { value: number },
      });
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      await expect(
        handler(new URL('broken://thing'), {}, makeServerContext()),
      ).rejects.toBeInstanceOf(McpError);

      expect(completionMetrics()).toMatchObject({ isSuccess: false });
      expect(completionMetrics().outputBytes).toBe(0);
    });

    it('fails an output-schema violation as an InternalError naming the contract (#480)', async () => {
      const def = resource('broken://contract', {
        name: 'broken-contract',
        description: 'Violates its declared output schema.',
        output: z.object({ value: z.number().describe('A number the handler never returns.') }),
        handler: () => ({}) as { value: number },
      });
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      const rejection = await handler(new URL('broken://contract'), {}, makeServerContext()).then(
        () => {
          throw new Error('expected the read to fail');
        },
        (error: unknown) => error,
      );

      expect(rejection).toBeInstanceOf(McpError);
      expect(rejection).toMatchObject({
        code: JsonRpcErrorCode.InternalError,
        message: expect.stringMatching(
          /^Resource broken-contract returned output that does not match its output schema: value: /,
        ),
      });
      // The read's request id is the only data (#576).
      expect((rejection as McpError).data).toEqual({ requestId: 'test-req-id' });
      expect(completionMetrics()).toMatchObject({
        isSuccess: false,
        errorCode: String(JsonRpcErrorCode.InternalError),
      });
    });

    it('reports a formatter failure as a failed read', async () => {
      const def = resource('broken://format', {
        description: 'Formatter throws.',
        handler: () => ({ value: 1 }),
        format: () => {
          throw new Error('formatter blew up');
        },
      });
      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);

      await expect(
        handler(new URL('broken://format'), {}, makeServerContext()),
      ).rejects.toBeInstanceOf(McpError);

      expect(completionMetrics()).toMatchObject({ isSuccess: false });
    });
  });

  describe('log payload redaction', () => {
    it('does not attach raw inputParams, credentials, query, or fragments to observability context', async () => {
      const { requestContextService } = await import('@/utils/internal/requestContext.js');

      const def = resource('resource://{itemId}', {
        description: 'Redaction test.',
        mimeType: 'application/json',
        params: z.object({ itemId: z.string().describe('id') }),
        handler: () => ({ itemId: 'safe' }),
      });

      const handler = createResourceHandler(def as AnyResourceDefinition, services, notifiers);
      await handler(
        new URL(
          'resource://user:password@sensitive-item-id-value/path?api_key=SUPERSECRET#fragment-secret',
        ),
        { itemId: 'sensitive-item-id-value' },
        makeServerContext(),
      );

      const call = vi
        .mocked(requestContextService.createRequestContext)
        .mock.calls.find((args) => (args[0] as any)?.operation === 'HandleResourceRead');

      expect(call).toBeDefined();
      const additionalContext = (call![0] as any).additionalContext as Record<string, unknown>;
      expect(additionalContext).not.toHaveProperty('inputParams');
      expect(additionalContext.resourceUri).toBe('resource://sensitive-item-id-value/path');
      expect(additionalContext.resourceHasQuery).toBe(true);

      const serializedCalls = JSON.stringify(
        vi.mocked(requestContextService.createRequestContext).mock.calls,
      );
      expect(serializedCalls).not.toContain('SUPERSECRET');
      expect(serializedCalls).not.toContain('password');
      expect(serializedCalls).not.toContain('fragment-secret');
    });

    // #617 — the projection had no length bound, so every record of a read
    // carried whatever the client sent.
    describe('URI length cap (#617)', () => {
      const BASE = 'artic://artworks/';
      const CAP = 1024;
      let seenUri: string | undefined;

      const artwork = resource('artic://artworks/{id}', {
        name: 'artwork',
        description: 'Artwork by numeric id.',
        mimeType: 'application/json',
        params: z.object({ id: z.string().regex(/^\d+$/).describe('Numeric artwork id') }),
        handler(params, ctx) {
          seenUri = ctx.uri?.href;
          ctx.log.info('resource handler entered');
          if (params.id.length > 12) throw new Error('Artwork id out of range');
          return { id: params.id };
        },
      });

      /** Reads `uri` with the tracer stubbed; returns the outcome and what the read recorded. */
      async function read(uri: string, id: string) {
        const span = {
          setAttributes: vi.fn(),
          setAttribute: vi.fn(),
          setStatus: vi.fn(),
          recordException: vi.fn(),
          end: vi.fn(),
        };
        const tracerSpy = vi.spyOn(trace, 'getTracer').mockReturnValue({
          startActiveSpan: (_name: string, cb: (s: unknown) => unknown) => cb(span),
        } as never);
        try {
          const handler = createResourceHandler(
            artwork as AnyResourceDefinition,
            services,
            notifiers,
          );
          const outcome = await handler(new URL(uri), { id }, makeServerContext()).then(
            (result) => ({ result, error: undefined }),
            (error: unknown) => ({ result: undefined, error }),
          );
          const recordOf = (message: string) =>
            mockLogger.info.mock.calls.findLast(([logged]) => logged === message)?.[1] as
              | Record<string, any>
              | undefined;
          return {
            ...outcome,
            completion: recordOf(TELEMETRY_LOG_MESSAGES.resourceReadFinished),
            handlerLine: recordOf('resource handler entered'),
            spanAttributes: Object.assign(
              {},
              ...span.setAttributes.mock.calls.map(([attributes]) => attributes),
            ) as Record<string, unknown>,
          };
        } finally {
          tracerSpy.mockRestore();
        }
      }

      it('records the first 1,024 characters and the uncut length on every record and the span', async () => {
        const id = '7'.repeat(200_000);
        const projection = `${BASE}${id}`;

        const { error, completion, handlerLine, spanAttributes } = await read(projection, id);

        expect(error).toBeInstanceOf(McpError);
        const capped = projection.slice(0, CAP);
        expect(completion?.resourceUri).toBe(capped);
        expect(completion?.resourceUriLength).toBe(200_017);
        expect(completion?.extra.metrics.uri).toBe(capped);
        expect(handlerLine?.resourceUri).toBe(capped);
        expect(handlerLine?.resourceUriLength).toBe(200_017);
        expect(spanAttributes['mcp.resource.uri']).toBe(capped);
        expect(spanAttributes['mcp.resource.uri_length']).toBe(200_017);
      });

      it.each([
        [CAP, false],
        [CAP + 1, true],
      ])('a %i-character projection is cut: %s', async (length, cut) => {
        const id = '4'.repeat(length - BASE.length);
        const projection = `${BASE}${id}`;

        const { completion, handlerLine, spanAttributes } = await read(projection, id);

        expect(completion?.resourceUri).toBe(projection.slice(0, CAP));
        for (const record of [completion, handlerLine]) {
          if (cut) expect(record?.resourceUriLength).toBe(length);
          else expect(record).not.toHaveProperty('resourceUriLength');
        }
        if (cut) expect(spanAttributes['mcp.resource.uri_length']).toBe(length);
        else expect(spanAttributes).not.toHaveProperty('mcp.resource.uri_length');
      });

      it('strips userinfo, query, and fragment before the cap applies', async () => {
        const id = '9'.repeat(2_000);
        const query = `?api_key=SUPERSECRET&pad=${'x'.repeat(5_000)}`;

        const long = await read(`artic://user:pw@artworks/${id}${query}#frag`, id);
        const short = await read(`artic://user:pw@artworks/42${query}#frag`, '42');

        expect(long.completion?.resourceUri).toBe(`${BASE}${id}`.slice(0, CAP));
        expect(long.completion?.resourceUriLength).toBe(BASE.length + id.length);
        expect(short.completion?.resourceUri).toBe(`${BASE}42`);
        expect(short.completion).not.toHaveProperty('resourceUriLength');
        expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('SUPERSECRET');
      });

      it('hands the handler and the response the full URI, query included', async () => {
        const id = '5'.repeat(12);
        const uri = `${BASE}${id}?page=${'p'.repeat(3_000)}`;

        const { result, completion } = await read(uri, id);

        expect(completion).not.toHaveProperty('resourceUriLength');
        expect(seenUri).toBe(uri);
        expect(readContents(result!)[0]?.uri).toBe(uri);
      });

      it('keeps the full URI and the full response for a successful read past the cap', async () => {
        // A path under the handler's own id guard but over the cap needs a long
        // host, since the guard rejects ids past 12 digits.
        const host = `artworks${'h'.repeat(1_100)}`;
        const uri = `artic://${host}/42`;

        const { result, completion } = await read(uri, '42');

        expect(completion?.resourceUri).toHaveLength(CAP);
        expect(completion?.resourceUriLength).toBe(uri.length);
        expect(seenUri).toBe(uri);
        expect(readContents(result!)[0]?.uri).toBe(uri);
      });

      it('records a URI within the cap unchanged', async () => {
        const { completion, handlerLine, spanAttributes } = await read(`${BASE}42`, '42');

        expect(completion?.resourceUri).toBe(`${BASE}42`);
        expect(completion?.extra.metrics.uri).toBe(`${BASE}42`);
        expect(completion).not.toHaveProperty('resourceUriLength');
        expect(handlerLine?.resourceUri).toBe(`${BASE}42`);
        expect(handlerLine).not.toHaveProperty('resourceUriLength');
        expect(spanAttributes['mcp.resource.uri']).toBe(`${BASE}42`);
        expect(spanAttributes).not.toHaveProperty('mcp.resource.uri_length');
      });
    });
  });

  // -----------------------------------------------------------------------
  // List-changed notification routing (#135)
  // -----------------------------------------------------------------------

  describe('list-changed notification routing (#135)', () => {
    const notifyingResource = resource('notify://{id}', {
      description: 'Fires every list-changed notification.',
      params: z.object({ id: z.string().describe('id') }),
      handler: (_params, ctx) => {
        ctx.notifyToolListChanged?.();
        ctx.notifyResourceListChanged?.();
        ctx.notifyPromptListChanged?.();
        ctx.notifyResourceUpdated?.('notify://updated');
        return { ok: true };
      },
    });

    it('routes handler-time notifications through the request-scoped sender (relatedRequestId path)', async () => {
      const notify = vi.fn(async () => {});
      const handler = createResourceHandler(
        notifyingResource as AnyResourceDefinition,
        services,
        notifiers,
      );
      await handler(new URL('notify://1'), { id: '1' }, makeServerContext({ notify }));

      // Routing through `ctx.mcpReq.notify` stamps relatedRequestId, so the
      // message lands on this request's own response stream (#135).
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/tools/list_changed' });
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/resources/list_changed' });
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/prompts/list_changed' });
      expect(notify).toHaveBeenCalledWith({
        method: 'notifications/resources/updated',
        params: { uri: 'notify://updated' },
      });
    });

    it('falls back to the server-level notifiers when the request scope exposes no sender', async () => {
      const serverNotifiers: NotifierSources = {
        notifyToolListChanged: vi.fn(),
        notifyResourceListChanged: vi.fn(),
        notifyPromptListChanged: vi.fn(),
        notifyResourceUpdated: vi.fn(),
      };
      const handler = createResourceHandler(
        notifyingResource as AnyResourceDefinition,
        services,
        serverNotifiers,
      );
      await handler(new URL('notify://1'), { id: '1' }, makeSenderlessServerContext());

      expect(serverNotifiers.notifyResourceListChanged).toHaveBeenCalledOnce();
      expect(serverNotifiers.notifyResourceUpdated).toHaveBeenCalledWith('notify://updated');
    });

    it('suppresses resources/updated for a URI the connection never subscribed to (#354)', async () => {
      const notify = vi.fn(async () => {});
      const subscriptions: ResourceSubscriptions = { has: vi.fn(() => false) };
      const handler = createResourceHandler(notifyingResource as AnyResourceDefinition, services, {
        subscriptions,
      });

      await handler(new URL('notify://1'), { id: '1' }, makeServerContext({ notify }));

      expect(subscriptions.has).toHaveBeenCalledWith('notify://updated');
      expect(notify).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: 'notifications/resources/updated' }),
      );
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/tools/list_changed' });
    });
  });
});
