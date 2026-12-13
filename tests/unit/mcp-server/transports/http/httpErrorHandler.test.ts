/**
 * @fileoverview Test suite for HTTP error handler
 * @module tests/mcp-server/transports/http/httpErrorHandler.test
 */

import { trace } from '@opentelemetry/api';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { httpErrorHandler } from '@/mcp-server/transports/http/httpErrorHandler.js';
import { createHttpApp } from '@/mcp-server/transports/http/httpTransport.js';
import type { HonoNodeBindings } from '@/mcp-server/transports/http/httpTypes.js';
import type { SessionStore } from '@/mcp-server/transports/http/sessionStore.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import { logger } from '@/utils/internal/logger.js';
import { httpErrorFromResponse } from '@/utils/network/httpError.js';
import { defaultServerManifest } from '../../../../helpers/fixtures.js';

const { mockConfig, mockCounterAdd } = vi.hoisted(() => ({
  mockCounterAdd: vi.fn(),
  mockConfig: {
    mcpServerName: 'test-server',
    mcpPublicUrl: undefined as string | undefined,
    // Read by `createHttpApp`, for the cases served through the transport app.
    mcpAuthMode: 'none',
    mcpHttpEndpointPath: '/mcp',
    mcpHttpMaxBodyBytes: 1_048_576,
    mcpSessionMode: 'stateful',
    mcpStatefulSessionStaleTimeoutMs: 60_000,
    openTelemetry: {
      serviceName: 'test-server',
      serviceVersion: '0.0.0',
    },
  },
}));

// Mock config
vi.mock('@/config/index.js', () => ({
  config: mockConfig,
}));

vi.mock('@/utils/telemetry/metrics.js', () => ({
  createCounter: vi.fn(() => ({ add: mockCounterAdd })),
  createHistogram: vi.fn(() => ({ record: vi.fn() })),
  createObservableGauge: vi.fn(),
}));

vi.mock('@/utils/internal/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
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
  requestContextService: {
    createRequestContext: vi.fn(() => ({
      requestId: 'test-req-id',
      timestamp: new Date().toISOString(),
    })),
  },
}));

describe('HTTP Error Handler', () => {
  let mockContext: Partial<Context<{ Bindings: HonoNodeBindings }>>;
  let statusValue: number;
  let headers: Map<string, string>;
  let jsonResponseData: unknown;

  beforeEach(() => {
    mockConfig.mcpAuthMode = 'none';
    mockConfig.mcpPublicUrl = undefined;
    statusValue = 200;
    headers = new Map();
    jsonResponseData = null;

    mockContext = {
      req: {
        path: '/test',
        method: 'POST',
        url: 'http://localhost:3000/test',
        header: vi.fn((name: string) => headers.get(name.toLowerCase())),
        raw: {
          bodyUsed: false,
          signal: new AbortController().signal,
        } as Request,
        bodyCache: {},
        json: vi.fn(async () => ({ id: 'test-request-123' })),
      } as any,
      status: vi.fn((code: number) => {
        statusValue = code;
      }),
      header: vi.fn((name: string, value: string | undefined) => {
        if (value) headers.set(name.toLowerCase(), value);
      }) as any,
      json: vi.fn((data: unknown) => {
        jsonResponseData = data;
        return new Response(JSON.stringify(data), {
          status: statusValue,
          headers: { 'content-type': 'application/json' },
        });
      }) as any,
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Basic error handling', () => {
    test('should preserve Hono protocol responses and annotate an active span', async () => {
      const recordException = vi.fn();
      const setStatus = vi.fn();
      vi.spyOn(trace, 'getActiveSpan').mockReturnValue({ recordException, setStatus } as never);
      const error = new HTTPException(405, { message: 'Method not allowed' });

      const response = await httpErrorHandler(
        error,
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(response.status).toBe(405);
      expect(recordException).toHaveBeenCalledWith(error);
      expect(setStatus).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Method not allowed' }),
      );
      expect(mockContext.json).not.toHaveBeenCalled();
    });

    // The span is marked through the shared `recordSpanFailure`, which never
    // throws: a span that cannot record the exception still gets the ERROR
    // status, and the protocol response still goes out (#736).
    test('should preserve the protocol response when the span cannot record the exception', async () => {
      const recordException = vi.fn(() => {
        throw new Error('exception unreadable');
      });
      const setStatus = vi.fn();
      vi.spyOn(trace, 'getActiveSpan').mockReturnValue({ recordException, setStatus } as never);
      const error = new HTTPException(405, { message: 'Method not allowed' });

      const response = await httpErrorHandler(
        error,
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(response.status).toBe(405);
      expect(recordException).toHaveBeenCalledWith(error);
      expect(setStatus).toHaveBeenCalledWith({ code: 2, message: 'Method not allowed' });
    });

    // A ZodError is never an HTTPException, so it reaches the classified path,
    // where an expected client error writes a log line and never touches the
    // span — Zod's JSON of every issue reaches no span attribute (#736).
    test('should keep a ZodError issue list off the active span', async () => {
      const recordException = vi.fn();
      const setStatus = vi.fn();
      vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
        isRecording: () => true,
        recordException,
        setStatus,
      } as never);
      const parsed = z.array(z.string().regex(/^\d+$/)).safeParse(['a', 'b', 'c']);
      if (parsed.success) throw new Error('fixture must fail');

      await httpErrorHandler(parsed.error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      const spanText = JSON.stringify([recordException.mock.calls, setStatus.mock.calls]);
      expect(spanText).not.toContain('"code"');
      expect(spanText).not.toContain(parsed.error.message);
    });

    test('should preserve Hono protocol responses when no span is active', async () => {
      vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
      const error = new HTTPException(400, { message: 'Bad protocol request' });

      const response = await httpErrorHandler(
        error,
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(response.status).toBe(400);
    });

    test('should handle generic Error and return 500', async () => {
      const error = new Error('Something went wrong');

      const response = await httpErrorHandler(
        error,
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(statusValue).toBe(500);
      expect(jsonResponseData).toMatchObject({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: expect.stringContaining('Something went wrong'),
        },
        id: 'test-request-123',
      });
      expect(response).toBeInstanceOf(Response);
    });

    test('should handle numeric request ID', async () => {
      mockContext.req!.json = vi.fn(async () => ({ id: 42 })) as any;
      const error = new Error('Test error');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).id).toBe(42);
    });

    test('should use null id when body has no id', async () => {
      mockContext.req!.json = vi.fn(async () => ({ data: 'test' })) as any;
      const error = new Error('Test error');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).id).toBeNull();
    });

    test('should use null id when body parsing fails', async () => {
      mockContext.req!.json = vi.fn(async () => {
        throw new Error('Invalid JSON');
      });
      const error = new Error('Test error');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).id).toBeNull();
    });

    test('should use null id when the body was consumed and nothing cached it', async () => {
      mockContext.req!.raw = {
        bodyUsed: true,
        signal: new AbortController().signal,
      } as Request;
      const error = new Error('Test error');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(mockContext.req?.json).not.toHaveBeenCalled();
      expect((jsonResponseData as any).id).toBeNull();
    });

    test('should read the id through the body cache when the body was consumed into it', async () => {
      mockContext.req!.raw = {
        bodyUsed: true,
        signal: new AbortController().signal,
      } as Request;
      mockContext.req!.bodyCache = { text: Promise.resolve('{"id":77}') } as any;
      mockContext.req!.json = vi.fn(async () => ({ id: 77 })) as any;

      await httpErrorHandler(
        new Error('Test error'),
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(mockContext.req?.json).toHaveBeenCalledOnce();
      expect((jsonResponseData as any).id).toBe(77);
    });
  });

  describe('McpError status mapping and log treatment', () => {
    let handleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.mocked(logger.warning).mockClear();
      handleErrorSpy = vi
        .spyOn(ErrorHandler, 'handleError')
        .mockReturnValue(new McpError(JsonRpcErrorCode.InternalError, 'handled'));
    });

    afterEach(() => {
      handleErrorSpy.mockRestore();
    });

    test.each([
      ['NotFound', JsonRpcErrorCode.NotFound, 404],
      ['Unauthorized', JsonRpcErrorCode.Unauthorized, 401],
      ['Forbidden', JsonRpcErrorCode.Forbidden, 403],
      ['InvalidParams', JsonRpcErrorCode.InvalidParams, 400],
      ['ValidationError', JsonRpcErrorCode.ValidationError, 400],
      ['InvalidRequest', JsonRpcErrorCode.InvalidRequest, 400],
    ])(
      'maps client error %s to %i with a warning log, skipping ErrorHandler.handleError',
      async (label, code, status) => {
        const message = `${label} failure`;

        await httpErrorHandler(
          new McpError(code, message),
          mockContext as Context<{ Bindings: HonoNodeBindings }>,
        );

        expect(statusValue).toBe(status);
        expect((jsonResponseData as any).error.code).toBe(code);
        expect(handleErrorSpy).not.toHaveBeenCalled();
        expect(logger.warning).toHaveBeenCalledWith(
          expect.stringContaining(message),
          expect.objectContaining({ extra: expect.objectContaining({ errorCode: code }) }),
        );
      },
    );

    test.each([
      ['Conflict', JsonRpcErrorCode.Conflict, 409],
      ['RateLimited', JsonRpcErrorCode.RateLimited, 429],
      ['Timeout', JsonRpcErrorCode.Timeout, 504],
      ['ServiceUnavailable', JsonRpcErrorCode.ServiceUnavailable, 503],
      /**
       * Matches what the SDK's own handler answers for a closed connection, so
       * a cancellation reports the same status wherever it is caught (#386).
       */
      ['RequestCancelled', JsonRpcErrorCode.RequestCancelled, 499],
      ['an unknown code', -99999 as JsonRpcErrorCode, 500],
    ])(
      'maps server error %s to %i through ErrorHandler.handleError',
      async (label, code, status) => {
        await httpErrorHandler(
          new McpError(code, `${label} failure`),
          mockContext as Context<{ Bindings: HonoNodeBindings }>,
        );

        expect(statusValue).toBe(status);
        expect((jsonResponseData as any).error.code).toBe(code);
        expect(handleErrorSpy).toHaveBeenCalledOnce();
        expect(logger.warning).not.toHaveBeenCalled();
      },
    );

    test('server error (InternalError) invokes ErrorHandler.handleError', async () => {
      const error = new Error('Unexpected failure');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(handleErrorSpy).toHaveBeenCalledOnce();
      expect(statusValue).toBe(500);
    });
  });

  describe('WWW-Authenticate header for 401', () => {
    test('omits resource_metadata and its debug log field when MCP_AUTH_MODE is none (#929)', async () => {
      vi.mocked(logger.debug).mockClear();
      mockConfig.mcpAuthMode = 'none';
      mockConfig.mcpPublicUrl = 'https://public.example.com/';

      await httpErrorHandler(
        new Error('upstream rejected the request: invalid token'),
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(statusValue).toBe(401);
      expect(headers.get('www-authenticate')).toBe('Bearer realm="test-server"');
      const debugCall = vi
        .mocked(logger.debug)
        .mock.calls.find(
          ([message]) => message === 'Added WWW-Authenticate header for 401 response.',
        );
      expect(debugCall).toBeDefined();
      expect(
        (debugCall?.[1] as { extra?: Record<string, unknown> } | undefined)?.extra
          ?.resourceMetadataUrl,
      ).toBeUndefined();
    });

    test.each(['jwt', 'oauth'] as const)(
      'includes resource_metadata and logs resourceMetadataUrl in %s auth mode (#929)',
      async (authMode) => {
        vi.mocked(logger.debug).mockClear();
        mockConfig.mcpAuthMode = authMode;
        mockContext = {
          ...mockContext,
          req: { ...mockContext.req, url: 'https://trusted.example:8443/mcp' } as any,
        };

        await httpErrorHandler(
          new McpError(JsonRpcErrorCode.Unauthorized, 'Unauthorized'),
          mockContext as Context<{ Bindings: HonoNodeBindings }>,
        );

        const expectedUrl = 'https://trusted.example:8443/.well-known/oauth-protected-resource';
        expect(headers.get('www-authenticate')).toBe(
          `Bearer realm="test-server", resource_metadata="${expectedUrl}"`,
        );
        expect(logger.debug).toHaveBeenCalledWith(
          'Added WWW-Authenticate header for 401 response.',
          expect.objectContaining({
            extra: expect.objectContaining({ resourceMetadataUrl: expectedUrl }),
          }),
        );
      },
    );

    test.each(['http://internal.container:8080/mcp', 'https://malicious-host.example/mcp'])(
      'prefers MCP_PUBLIC_URL over the inbound origin for %s',
      async (requestUrl) => {
        mockConfig.mcpAuthMode = 'oauth';
        mockConfig.mcpPublicUrl = 'https://public.example.com/';
        mockContext = {
          ...mockContext,
          req: { ...mockContext.req, url: requestUrl } as any,
        };
        const error = new McpError(JsonRpcErrorCode.Unauthorized, 'Unauthorized');

        await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

        expect(headers.get('www-authenticate')).toBe(
          'Bearer realm="test-server", resource_metadata="https://public.example.com/.well-known/oauth-protected-resource"',
        );
      },
    );

    test('falls back to the inbound origin when MCP_PUBLIC_URL is unset', async () => {
      mockConfig.mcpAuthMode = 'jwt';
      mockContext = {
        ...mockContext,
        req: { ...mockContext.req, url: 'https://trusted.example:8443/mcp' } as any,
      };
      const error = new McpError(JsonRpcErrorCode.Unauthorized, 'Unauthorized');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(headers.get('www-authenticate')).toBe(
        'Bearer realm="test-server", resource_metadata="https://trusted.example:8443/.well-known/oauth-protected-resource"',
      );
    });

    test('should not add WWW-Authenticate header for non-401 errors', async () => {
      mockConfig.mcpAuthMode = 'oauth';
      const error = new McpError(JsonRpcErrorCode.Forbidden, 'Forbidden');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      const wwwAuthHeader = headers.get('www-authenticate');
      expect(wwwAuthHeader).toBeUndefined();
    });

    describe('a configured server name or public URL', () => {
      /** RFC 9110 quoted-strings of printable ASCII, `"` and `\` as quoted-pairs. */
      const CHALLENGE =
        /^Bearer realm="(?:[ !#-[\]-~]|\\["\\])*", resource_metadata="[!#-[\]-~]+"$/;
      const RESOURCE_METADATA = 'http://localhost/.well-known/oauth-protected-resource';

      beforeEach(() => {
        mockConfig.mcpAuthMode = 'oauth';
      });

      /**
       * Answers an unauthenticated POST through a real Hono app, so the challenge
       * goes through the runtime's own `Headers` — the mocked context above
       * stores any string — and a value it refuses would cost the 401.
       */
      async function challengeResponse(): Promise<Response> {
        const app = new Hono<{ Bindings: HonoNodeBindings }>();
        app.post('/mcp', () => {
          throw new McpError(
            JsonRpcErrorCode.Unauthorized,
            'Missing or invalid Authorization header. Bearer scheme required.',
          );
        });
        app.onError(httpErrorHandler);
        return await app.request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
      }

      afterEach(() => {
        mockConfig.mcpServerName = 'test-server';
      });

      test.each([
        { label: 'double quotes', name: 'acme "prod" server', realm: 'acme \\"prod\\" server' },
        { label: 'a backslash', name: 'a\\b', realm: 'a\\\\b' },
        { label: 'CJK', name: '服务器', realm: '???' },
        { label: 'an astral emoji', name: 'rocket 🚀', realm: 'rocket ?' },
        { label: 'Latin-1', name: 'café', realm: 'caf?' },
        { label: 'CR LF', name: 'a\u{d}\u{a}b', realm: 'a??b' },
        { label: 'U+0000', name: 'a\u{0}b', realm: 'a?b' },
        { label: 'U+0001', name: 'a\u{1}b', realm: 'a?b' },
        { label: 'U+007F', name: 'a\u{7f}b', realm: 'a?b' },
        { label: 'printable ASCII', name: 'test-server', realm: 'test-server' },
      ])('answers 401 with realm $realm for a server name with $label', async ({ name, realm }) => {
        mockConfig.mcpServerName = name;

        const response = await challengeResponse();

        expect(response.status).toBe(401);
        const challenge = response.headers.get('www-authenticate');
        expect(challenge).toBe(`Bearer realm="${realm}", resource_metadata="${RESOURCE_METADATA}"`);
        expect(challenge).toMatch(CHALLENGE);
      });

      test.each([
        ['https://例え.jp', 'https://xn--r8jz45g.jp/.well-known/oauth-protected-resource'],
        [
          'https://mcp.example.com/p"q',
          'https://mcp.example.com/p%22q/.well-known/oauth-protected-resource',
        ],
        [
          'https://pub.example/prefix',
          'https://pub.example/prefix/.well-known/oauth-protected-resource',
        ],
        [
          'https://pub.example/prefix/',
          'https://pub.example/prefix/.well-known/oauth-protected-resource',
        ],
        ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/.well-known/oauth-protected-resource'],
      ])(
        'answers 401 with a serialized resource_metadata for MCP_PUBLIC_URL %s',
        async (publicUrl, resourceMetadata) => {
          mockConfig.mcpPublicUrl = publicUrl;

          const response = await challengeResponse();

          expect(response.status).toBe(401);
          const challenge = response.headers.get('www-authenticate');
          expect(challenge).toBe(
            `Bearer realm="test-server", resource_metadata="${resourceMetadata}"`,
          );
          expect(challenge).toMatch(CHALLENGE);
        },
      );
    });
  });

  describe('JSON-RPC response format', () => {
    test('should include error object with code and message', async () => {
      const error = new McpError(JsonRpcErrorCode.InvalidParams, 'Invalid params');

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: 'Invalid params',
      });
    });

    test('carries the request id its Client error: record logs on a 401 (#576)', async () => {
      vi.mocked(logger.warning).mockClear();
      const error = new McpError(
        JsonRpcErrorCode.Unauthorized,
        'Missing or invalid Authorization header. Bearer scheme required.',
      );

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(statusValue).toBe(401);
      expect((jsonResponseData as any).error).toEqual({
        code: JsonRpcErrorCode.Unauthorized,
        message: 'Missing or invalid Authorization header. Bearer scheme required.',
        data: { requestId: 'test-req-id' },
      });
      const record = vi
        .mocked(logger.warning)
        .mock.calls.find(([message]) => String(message).startsWith('Client error:'));
      expect((record?.[1] as { requestId?: string } | undefined)?.requestId).toBe(
        (jsonResponseData as any).error.data.requestId,
      );
    });

    test('replaces a thrown data.requestId with its own', async () => {
      const error = new McpError(JsonRpcErrorCode.NotFound, 'Missing', {
        reason: 'missing_item',
        requestId: 'upstream-7',
      });

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).error.data).toEqual({
        reason: 'missing_item',
        requestId: 'test-req-id',
      });
    });

    test('answers an McpError whose data cannot be read with its code and the request id (#701)', async () => {
      const error = Object.defineProperty(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down'),
        'data',
        {
          get() {
            throw new Error('data getter');
          },
        },
      );

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(statusValue).toBe(503);
      expect((jsonResponseData as any).error).toEqual({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'down',
        data: { requestId: 'test-req-id' },
      });
    });

    test('answers a thrown revoked Proxy with a 500 carrying the request id (#701)', async () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();

      await httpErrorHandler(
        proxy as Error,
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      expect(statusValue).toBe(500);
      expect((jsonResponseData as any).error).toMatchObject({
        code: JsonRpcErrorCode.InternalError,
        data: { requestId: 'test-req-id' },
      });
    });

    test('leaves a captured upstream body off data, the rest kept (#590)', async () => {
      const error = await httpErrorFromResponse(
        new Response('upstream detail', { status: 400, statusText: 'Bad Request' }),
        { service: 'Upstream' },
      );

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(error.data?.body).toBe('upstream detail');
      expect((jsonResponseData as any).error.data).toEqual({
        status: 400,
        statusText: 'Bad Request',
        statusCode: 400,
        requestId: 'test-req-id',
      });
    });

    test('sends a body the thrown data carries unmarked (#590)', async () => {
      const error = new McpError(JsonRpcErrorCode.InvalidParams, 'Bad date.', {
        body: 'Check the dte parameter.',
      });

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect((jsonResponseData as any).error.data).toEqual({
        body: 'Check the dte parameter.',
        requestId: 'test-req-id',
      });
    });

    test('writes a data field the wire cannot carry as [Unreadable], the rest sent', async () => {
      const error = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'down', { id: 1, bad: 10n });

      await httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

      expect(statusValue).toBe(503);
      expect((jsonResponseData as any).error.data).toEqual({
        id: 1,
        bad: '[Unreadable]',
        requestId: 'test-req-id',
      });
    });
  });

  describe('caller disconnect before a handler runs (#507)', () => {
    const abortedSignal = (): AbortSignal => {
      const controller = new AbortController();
      controller.abort(new Error('aborted'));
      return controller.signal;
    };
    /** What Node raises when the body stream is cut off mid-read. */
    const bodyStreamAborted = (): Error =>
      Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    const handle = (error: Error) =>
      httpErrorHandler(error, mockContext as Context<{ Bindings: HonoNodeBindings }>);

    beforeEach(() => {
      vi.clearAllMocks();
    });

    test('reads as RequestCancelled: info log without a stack, 499, -32011 metric', async () => {
      mockContext.req!.raw = { bodyUsed: true, signal: abortedSignal() } as Request;

      await handle(bodyStreamAborted());

      expect(statusValue).toBe(499);
      expect((jsonResponseData as any).error).toEqual({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'aborted',
        data: { requestId: 'test-req-id' },
      });
      expect(logger.error).not.toHaveBeenCalled();
      const record = vi
        .mocked(logger.info)
        .mock.calls.find(([msg]) => msg === 'Cancelled httpTransport: aborted')?.[1] as {
        extra: Record<string, any>;
      };
      expect(record).toBeDefined();
      expect(record.extra).not.toHaveProperty('stack');
      expect(record.extra.errorData).not.toHaveProperty('originalStack');
      expect(record.extra.errorData).not.toHaveProperty('causeChain');
      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.error.classified_code': String(JsonRpcErrorCode.RequestCancelled),
        'mcp.error.category': 'client',
        operation: 'httpTransport',
      });
    });

    test('keeps a raw AbortError as Timeout / 504 while the signal is live', async () => {
      await handle(new DOMException('This operation was aborted', 'AbortError'));

      expect(statusValue).toBe(504);
      expect((jsonResponseData as any).error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(mockCounterAdd).toHaveBeenCalledWith(1, {
        'mcp.error.classified_code': String(JsonRpcErrorCode.Timeout),
        'mcp.error.category': 'upstream',
        operation: 'httpTransport',
      });
    });

    test('keeps an McpError code, status, and data while the signal is live', async () => {
      await handle(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Upstream down', { reason: 'x' }),
      );

      expect(statusValue).toBe(503);
      expect((jsonResponseData as any).error).toEqual({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Upstream down',
        data: { reason: 'x', requestId: 'test-req-id' },
      });
    });

    test('leaves an HTTPException response untouched even after the caller left', async () => {
      mockContext.req!.raw = { bodyUsed: false, signal: abortedSignal() } as Request;

      const response = await handle(new HTTPException(405, { message: 'Method not allowed' }));

      expect(response.status).toBe(405);
      expect(mockContext.json).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('Cancelled'),
        expect.anything(),
      );
    });
  });

  // #584 — the JSON-RPC id read from the body is caller-sized, so its records
  // carry it capped at 1,024 characters, as a call's records do.
  describe('the JSON-RPC id on its records (#584)', () => {
    /** The `extra` of the two records that carry the id, after handling a 500 for a body with `id`. */
    async function loggedIdsFor(id: unknown) {
      mockContext.req!.json = vi.fn(async () => ({ id })) as any;
      await httpErrorHandler(
        new Error('Test error'),
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );
      const extraOf = (calls: unknown[][], message: string) =>
        (
          calls.findLast(([logged]) => logged === message)?.[1] as {
            extra?: Record<string, unknown>;
          }
        )?.extra;
      return [
        extraOf(vi.mocked(logger.debug).mock.calls, 'Extracted JSON-RPC request ID from body.'),
        extraOf(vi.mocked(logger.info).mock.calls, 'Sending formatted error response for request.'),
      ];
    }

    beforeEach(() => {
      vi.clearAllMocks();
    });

    test.each([
      ['a short string id', 'test-request-123'],
      ['a numeric id', 42],
      ['a 1,024-character string id', 'q'.repeat(1_024)],
    ])('logs %s whole, with no length', async (_label, id) => {
      for (const extra of await loggedIdsFor(id)) {
        expect(extra?.jsonRpcId).toBe(id);
        expect(extra).not.toHaveProperty('jsonRpcIdLength');
      }
      expect((jsonResponseData as any).id).toBe(id);
    });

    test.each([1_025, 999_000])(
      'logs a %i-character string id cut to 1,024 plus its length; the response id stays whole',
      async (length) => {
        const id = 'q'.repeat(length);

        for (const extra of await loggedIdsFor(id)) {
          expect(extra?.jsonRpcId).toBe(id.slice(0, 1_024));
          expect(extra?.jsonRpcIdLength).toBe(length);
        }
        expect((jsonResponseData as any).id).toBe(id);
      },
    );

    test('logs a body with no id as a null jsonRpcId', async () => {
      mockContext.req!.json = vi.fn(async () => ({ data: 'test' })) as any;

      await httpErrorHandler(
        new Error('Test error'),
        mockContext as Context<{ Bindings: HonoNodeBindings }>,
      );

      const record = vi
        .mocked(logger.info)
        .mock.calls.findLast(
          ([message]) => message === 'Sending formatted error response for request.',
        )?.[1] as { extra?: Record<string, unknown> } | undefined;
      expect(record?.extra?.jsonRpcId).toBeNull();
      expect(record?.extra).not.toHaveProperty('jsonRpcIdLength');
    });
  });

  // #685 — the routes ahead of the handler read the body first, so the id has
  // to come from Hono's body cache; only a body nothing read is read raw.
  describe('the JSON-RPC id once something read the body (#685)', () => {
    /** Answers one POST whose route reads the body as `read` says, then fails with a 401. */
    async function idAfterRead(read: 'hono' | 'raw' | 'none', body: string): Promise<unknown> {
      const app = new Hono<{ Bindings: HonoNodeBindings }>();
      app.post('/mcp', async (c) => {
        if (read === 'hono') await c.req.json().catch(() => undefined);
        if (read === 'raw') await c.req.raw.text();
        throw new McpError(JsonRpcErrorCode.Unauthorized, 'Unauthorized');
      });
      app.onError(httpErrorHandler);
      const response = await app.request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(response.status).toBe(401);
      return ((await response.json()) as { id: unknown }).id;
    }

    test.each([
      ['a number id', 77, '{"jsonrpc":"2.0","id":77,"method":"tools/list"}'],
      ['a string id', 'abc', '{"jsonrpc":"2.0","id":"abc","method":"tools/list"}'],
      ['a fractional id', 1.5, '{"jsonrpc":"2.0","id":1.5,"method":"tools/list"}'],
      ['a null id', null, '{"jsonrpc":"2.0","id":null,"method":"tools/list"}'],
      ['no id', null, '{"jsonrpc":"2.0","method":"notifications/initialized"}'],
      ['a batch', null, '[{"jsonrpc":"2.0","id":77,"method":"tools/list"}]'],
      ['invalid JSON', null, '{"jsonrpc":'],
      ['an empty body', null, ''],
    ])(
      'answers a body with %s with id %j after the route read it through Hono',
      async (_l, id, body) => {
        expect(await idAfterRead('hono', body)).toStrictEqual(id);
      },
    );

    test('echoes the id from a body nothing read', async () => {
      expect(await idAfterRead('none', '{"jsonrpc":"2.0","id":77,"method":"tools/list"}')).toBe(77);
    });

    test('answers a null id for a body consumed past Hono, which no cache holds', async () => {
      expect(await idAfterRead('raw', '{"jsonrpc":"2.0","id":77,"method":"tools/list"}')).toBe(
        null,
      );
    });

    describe('through the HTTP transport app with the session store at capacity', () => {
      afterEach(() => {
        mockConfig.mcpHttpMaxBodyBytes = 1_048_576;
      });

      /** The real transport app, its session store forced to capacity, served `body`. */
      async function serveAtCapacity(maxBodyBytes: number, body: string): Promise<Response> {
        mockConfig.mcpHttpMaxBodyBytes = maxBodyBytes;
        const serverFactory = vi.fn(async () => {
          throw new Error('A server at capacity builds no instance.');
        });
        const { app, close, sessionStore } = await createHttpApp(
          serverFactory,
          { requestId: 'test-parent', timestamp: new Date().toISOString() },
          defaultServerManifest,
        );
        try {
          // The real capacity check, without opening every session first.
          Object.assign(sessionStore as SessionStore, { maxSessions: 0 });
          return await app.request('http://localhost/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body,
          });
        } finally {
          await close();
        }
      }

      const initialize = (id: number | string) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'capacity-test', version: '1.0.0' },
          },
        });

      test.each([
        ['the default body limit', 77, 1_048_576],
        ['the default body limit', 'abc', 1_048_576],
        ['the body limit off', 77, 0],
        ['the body limit off', 'abc', 0],
      ])('answers 503 under %s echoing id %j', async (_l, id, maxBodyBytes) => {
        const response = await serveAtCapacity(maxBodyBytes, initialize(id));

        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message: expect.stringContaining('Maximum session capacity reached'),
          },
          id,
        });
      });

      test('still answers a body over the limit with the 413, before any handler', async () => {
        const response = await serveAtCapacity(64, initialize('x'.repeat(256)));

        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({
          error: expect.stringContaining('exceeds the 64-byte limit'),
        });
      });
    });
  });
});
