/**
 * @fileoverview Test suite for HTTP transport implementation
 * @module tests/mcp-server/transports/http/httpTransport.test
 */

import { type McpRequestContext, McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import type { AppConfig } from '@/config/index.js';
import { buildServerManifest } from '@/core/serverManifest.js';
import { disabledTool } from '@/mcp-server/tools/utils/disabled-tool.js';
import { headerParam, tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { createAuthStrategy } from '@/mcp-server/transports/auth/authFactory.js';
import { createAuthMiddleware } from '@/mcp-server/transports/auth/authMiddleware.js';
import { authContext } from '@/mcp-server/transports/auth/lib/authContext.js';
import type { AuthInfo } from '@/mcp-server/transports/auth/lib/authTypes.js';
import { createHttpApp } from '@/mcp-server/transports/http/httpTransport.js';
import type { HonoNodeBindings } from '@/mcp-server/transports/http/httpTypes.js';
import type { SessionStore } from '@/mcp-server/transports/http/sessionStore.js';
import { logger } from '@/utils/internal/logger.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';
import { defaultServerManifest as defaultMeta } from '../../../../helpers/fixtures.js';
import { parseSSEEvents } from '../../../../helpers/http-helpers.js';

// Mock dependencies — factory is hoisted, so all values must be inline.
vi.mock('@/config/index.js', () => ({
  config: {
    mcpSessionMode: 'stateless',
    mcpStatefulSessionStaleTimeoutMs: 60000,
    mcpAllowedOrigins: ['http://localhost:3000'],
    mcpHttpEndpointPath: '/mcp',
    mcpServerName: 'test-mcp-server',
    mcpServerVersion: '1.0.0',
    mcpServerDescription: 'Test MCP Server',
    environment: 'test',
    mcpTransportType: 'http',
    mcpAuthMode: 'none',
    oauthIssuerUrl: '',
    mcpServerResourceIdentifier: '',
    oauthAudience: '',
    oauthJwksUri: '',
    openTelemetry: { enabled: false },
  },
  FRAMEWORK_NAME: '@cyanheads/mcp-ts-core',
  FRAMEWORK_VERSION: '0.0.0-test',
}));

vi.mock('@/mcp-server/transports/auth/authFactory.js', () => ({
  createAuthStrategy: vi.fn(() => null),
}));

vi.mock('@/mcp-server/transports/auth/authMiddleware.js', () => ({
  createAuthMiddleware: vi.fn(),
}));

vi.mock('@/mcp-server/transports/auth/lib/authContext.js', () => {
  const { AsyncLocalStorage } = require('node:async_hooks');
  return {
    authContext: new AsyncLocalStorage(),
  };
});

/** Helper to temporarily override config properties within a test. */
async function withConfigOverrides<T>(
  overrides: Record<string, unknown>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const { config } = await import('@/config/index.js');
  const saved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = (config as Record<string, unknown>)[key];
    Object.defineProperty(config, key, { value, writable: true, configurable: true });
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      Object.defineProperty(config, key, { value, writable: true, configurable: true });
    }
  }
}

/** Runs `fn` inside a stateful-mode config override. */
const withStatefulMode = <T>(fn: () => T | Promise<T>): Promise<T> =>
  withConfigOverrides({ mcpSessionMode: 'stateful' }, fn);

// ---------------------------------------------------------------------------
// Harness
//
// The transport genuinely connects the instance the factory returns, so the
// factory builds a real `McpServer` with one trivial tool and requests actually
// round-trip. `factory.mock.calls` is therefore also the instance-identity
// probe: one call per constructed instance, so a session that reuses its pinned
// server shows exactly one call across every request it serves.
// ---------------------------------------------------------------------------

/** A factory over real `McpServer` instances, plus the instances it produced. */
function createTestFactory() {
  const servers: McpServer[] = [];
  const factory = vi.fn(async (_ctx: McpRequestContext): Promise<McpServer> => {
    const server = new McpServer(
      { name: 'test-mcp-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.registerTool(
      'echo',
      { description: 'Echoes its input.', inputSchema: z.object({ value: z.string() }) },
      ({ value }) => ({ content: [{ type: 'text' as const, text: value }] }),
    );
    servers.push(server);
    return server;
  });
  return { factory, servers };
}

/** The Hono app `createHttpApp` returns. */
type TestApp = Awaited<ReturnType<typeof createHttpApp<HonoNodeBindings>>>['app'];

const ORIGIN = 'http://localhost:3000';
const ENDPOINT = '/mcp';

/** Headers a 2025-era client sends on the MCP endpoint. */
const legacyHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  origin: ORIGIN,
  ...extra,
});

const initializeBody = (id = 1): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'initialize',
    id,
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  });

/**
 * A 2026-07-28 request: the three routing headers plus the per-request `_meta`
 * envelope that `isLegacyRequest` classifies as modern.
 */
const modernToolCall = (
  toolName: string,
  value = 'hello',
): { headers: Record<string, string>; body: string } => ({
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    origin: ORIGIN,
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': 'tools/call',
    'mcp-name': toolName,
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: { value },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }),
});

/**
 * Reads a JSON-RPC response, which may arrive as a plain JSON body or as an SSE
 * stream — in the latter case every `data:` frame is decoded and the one
 * carrying an `id` (the result, not a mid-call notification) is returned.
 */
async function readJsonRpc(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return JSON.parse(text) as Record<string, unknown>;
  }
  const frames = parseSSEEvents(text).map(
    (event) => JSON.parse(event.data) as Record<string, unknown>,
  );
  const result = frames.find((frame) => frame.id !== undefined);
  if (!result) throw new Error(`No id-carrying SSE frame in: ${text}`);
  return result;
}

/** Every id-carrying JSON-RPC message in a response — a JSON value or array, or SSE frames. */
async function readJsonRpcAll(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  const messages: unknown[] = response.headers.get('content-type')?.includes('text/event-stream')
    ? parseSSEEvents(text).map((event) => JSON.parse(event.data))
    : [JSON.parse(text)].flat();
  return (messages as Array<Record<string, unknown>>).filter((message) => message.id !== undefined);
}

const AUTH_A: AuthInfo = {
  token: 'token-a',
  clientId: 'client-a',
  scopes: [],
  subject: 'user-a',
  tenantId: 'tenant-a',
};
const AUTH_B: AuthInfo = {
  token: 'token-b',
  clientId: 'client-b',
  scopes: [],
  subject: 'user-b',
  tenantId: 'tenant-b',
};

/** Serves one request with `authInfo` visible to the transport's identity extraction. */
const asIdentity = (
  authInfo: AuthInfo,
  run: () => Response | Promise<Response>,
): Promise<Response> => authContext.run({ authInfo }, async () => await run());

describe('HTTP Transport', () => {
  let factory: ReturnType<typeof createTestFactory>['factory'];
  let servers: McpServer[];
  let mockContext: RequestContext;
  let teardown: Array<() => Promise<void>>;

  beforeEach(() => {
    ({ factory, servers } = createTestFactory());
    teardown = [];

    mockContext = {
      requestId: 'test-request-123',
      timestamp: '2026-01-01T00:00:00.000Z',
      operation: 'test-http-transport',
    };
  });

  afterEach(async () => {
    for (const close of teardown) await close();
    vi.restoreAllMocks();
  });

  /** Builds the app under test and registers its teardown. */
  async function buildApp(manifest = defaultMeta) {
    const created = await createHttpApp(factory, mockContext, manifest);
    teardown.push(created.close);
    return created;
  }

  describe('createHttpApp', () => {
    test('should register health endpoint', async () => {
      const { app } = await buildApp();

      const response = await app.request('/healthz', { method: 'GET' });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ status: 'ok' });
    });

    test('should register MCP status endpoint', async () => {
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, { method: 'GET' });
      const data = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(data.status).toBe('ok');
      expect(data.server).toMatchObject({
        name: 'test-mcp-server',
        version: '1.0.0',
        description: 'Test MCP Server',
        keywords: ['test', 'fixture'],
        environment: 'test',
        transport: 'http',
        sessionMode: 'stateless',
      });
    });

    test.each(['/', '/.well-known/mcp.json'])(
      'serves MCP at %s even when a discovery route would collide',
      async (path) => {
        await withConfigOverrides({ mcpHttpEndpointPath: path }, async () => {
          const { app } = await buildApp();
          const response = await app.request(path);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            status: 'ok',
            server: { name: 'test-mcp-server' },
          });

          const init = await app.request(path, {
            method: 'POST',
            headers: legacyHeaders(),
            body: initializeBody(42),
          });
          expect(init.status).toBe(200);
          expect(await readJsonRpc(init)).toMatchObject({
            id: 42,
            result: { serverInfo: { name: 'test-mcp-server' } },
          });
        });
      },
    );

    test('should serve SEP-1649 Server Card at /.well-known/mcp.json', async () => {
      const { app } = await buildApp();

      const response = await app.request('/.well-known/mcp.json', { method: 'GET' });
      const data = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(data.server_name).toBe('test-mcp-server');
      expect(data.mcp_version).toBeDefined();
      expect((data.endpoints as Record<string, unknown>)?.streamable_http).toContain(ENDPOINT);
      expect(data.capabilities).toBeDefined();
    });

    test('should serve HTML landing page at /', async () => {
      const { app } = await buildApp();

      const response = await app.request('/', { method: 'GET' });

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('cache-control')).toContain('public');
      const body = await response.text();
      expect(body).toContain('<!DOCTYPE html>');
      expect(body).toContain('test-mcp-server');
      expect(body).toContain('/.well-known/mcp.json');
    });

    test('should skip landing page when landing.enabled=false', async () => {
      const { app } = await buildApp({
        ...defaultMeta,
        landing: { ...defaultMeta.landing, enabled: false },
      });

      const response = await app.request('/');
      expect(response.status).toBe(404);
    });

    test('should serve robots.txt alongside the landing page', async () => {
      const { app } = await buildApp();

      const response = await app.request('/robots.txt', { method: 'GET' });

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Disallow');
    });

    test('serves minimal OAuth metadata at the bare and RFC 8414 path-suffixed paths when OAuth is not configured', async () => {
      await withConfigOverrides({ mcpAuthMode: 'jwt' }, async () => {
        const { app } = await buildApp();

        const bare = await app.request('/.well-known/oauth-protected-resource', { method: 'GET' });
        const suffixed = await app.request('/.well-known/oauth-protected-resource/mcp', {
          method: 'GET',
        });

        expect(bare.status).toBe(200);
        expect(suffixed.status).toBe(200);
        const bareBody = (await bare.json()) as Record<string, unknown>;
        const suffixedBody = (await suffixed.json()) as Record<string, unknown>;
        expect(bareBody.bearer_methods_supported).toEqual(['header']);
        // No authorization_servers when OAuth is not configured
        expect(bareBody.authorization_servers).toBeUndefined();
        expect(suffixedBody).toEqual(bareBody);
      });
    });

    test('names the configured endpoint URL as the resource at both well-known paths for a custom endpoint path', async () => {
      await withConfigOverrides(
        {
          mcpAuthMode: 'jwt',
          mcpHttpEndpointPath: '/api/mcp',
          mcpServerResourceIdentifier: undefined,
          oauthAudience: undefined,
        },
        async () => {
          const { app } = await buildApp();

          for (const path of [
            '/.well-known/oauth-protected-resource',
            '/.well-known/oauth-protected-resource/api/mcp',
          ]) {
            const response = await app.request(path, { method: 'GET' });

            expect(response.status).toBe(200);
            expect(((await response.json()) as Record<string, unknown>).resource).toBe(
              'http://localhost/api/mcp',
            );
          }
        },
      );
    });

    // Serving Protected Resource Metadata declares the server an OAuth-protected
    // resource. In `none` mode that sends a discovering client into an OAuth flow
    // it can never complete — no authorization_servers to register with — so the
    // routes must not exist at all. (#293)
    test('should not mount Protected Resource Metadata when auth mode is none', async () => {
      const { app } = await buildApp();

      const bare = await app.request('/.well-known/oauth-protected-resource', { method: 'GET' });
      const suffixed = await app.request('/.well-known/oauth-protected-resource/mcp', {
        method: 'GET',
      });

      expect(bare.status).toBe(404);
      expect(suffixed.status).toBe(404);
    });

    test('should mount Protected Resource Metadata with authorization servers in oauth mode', async () => {
      await withConfigOverrides(
        { mcpAuthMode: 'oauth', oauthIssuerUrl: 'https://auth.example.com' },
        async () => {
          const { app } = await buildApp();

          const response = await app.request('/.well-known/oauth-protected-resource', {
            method: 'GET',
          });

          expect(response.status).toBe(200);
          const data = (await response.json()) as Record<string, unknown>;
          expect(data.authorization_servers).toEqual(['https://auth.example.com']);
        },
      );
    });

    test('should reject requests with invalid origin', async () => {
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders({ origin: 'http://evil.com' }),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
      });
      const data = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(403);
      expect(data.error).toContain('Invalid origin');
    });

    test('refuses a disallowed Origin before the body limit or the parser reads the body', async () => {
      // The Origin guard is registered ahead of the body-limit guard and the
      // JSON parse, so an unparseable body from a refused Origin is a 403, not
      // a 400, and not one byte of it is pulled.
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 1024 * 1024 }, async () => {
        const { app } = await buildApp();
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.enqueue(new TextEncoder().encode('{ "jsonrpc": "2.0", '));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ origin: 'http://evil.com' }),
          body,
          duplex: 'half',
        } as RequestInit);

        expect(response.status).toBe(403);
        expect(pulls).toBe(0);
        expect(factory).not.toHaveBeenCalled();
      });
    });

    test('should include credentials in CORS when origin is explicitly configured', async () => {
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, {
        method: 'OPTIONS',
        headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
      });

      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    });

    test('should omit credentials in CORS when origin is wildcard', async () => {
      await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'OPTIONS',
          headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
        });

        // Wildcard origin must not set credentials (browsers reject the preflight)
        expect(response.headers.get('access-control-allow-credentials')).toBeNull();
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
      });
    });

    test('Origin guard: rejects non-loopback browser Origin when no allowlist configured', async () => {
      await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ origin: 'http://evil.example' }),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
        });

        expect(response.status).toBe(403);
        const data = (await response.json()) as Record<string, unknown>;
        expect(data.error).toContain('Invalid origin');
      });
    });

    test.each([
      ['http://localhost', 'http://localhost'],
      ['localhost with port', 'http://localhost:8080'],
      ['127.0.0.1', 'http://127.0.0.1'],
      ['127.0.0.1 with port', 'http://127.0.0.1:3000'],
      ['IPv6 loopback', 'http://[::1]:3010'],
    ])(
      'Origin guard: accepts %s (%s) as loopback when no allowlist configured',
      async (_label, origin) => {
        await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
          const { app } = await buildApp();

          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders({ origin }),
            body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
          });

          // Not a 403 — Origin passed the guard. The handler may still answer
          // an error for the payload, but the Origin check must have allowed it.
          expect(response.status).not.toBe(403);
        });
      },
    );

    test('Origin guard: MCP_ALLOWED_ORIGINS="*" accepts any Origin (explicit opt-in)', async () => {
      await withConfigOverrides({ mcpAllowedOrigins: ['*'] }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ origin: 'https://anything.example' }),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
        });

        expect(response.status).not.toBe(403);
      });
    });

    test('Origin guard: passes through when no Origin header (CLI client)', async () => {
      await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
        });

        expect(response.status).not.toBe(403);
      });
    });

    test('answers malformed JSON with a -32700 parse error before any transport sees it', async () => {
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders(),
        body: '{ "jsonrpc": "2.0", ',
      });
      const body = (await response.json()) as { error: { code: number; message: string } };

      expect(response.status).toBe(400);
      expect(body.error).toMatchObject({ code: -32700, message: 'Parse error' });
      expect(factory).not.toHaveBeenCalled();
    });

    test.each([
      ['a malformed body', 'not json at all'],
      ['a well-formed body', JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 })],
    ])('answers a non-JSON Content-Type with 415, not a parse error (%s)', async (_label, body) => {
      // The media type is the fault, not the bytes — parsing first reports
      // `-32700` even when the JSON is perfectly valid, and diverges from the
      // 415 the SDK produces for the same request.
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders({ 'content-type': 'text/plain' }),
        body,
      });

      expect(response.status).toBe(415);
    });
  });

  // -------------------------------------------------------------------------
  // CORS preflight (#571). A browser page can send only the request headers
  // the preflight lists, so an origin the Origin guard admits is offered every
  // header a request to this server may carry: the 2025-era set, the
  // 2026-07-28 standard headers, `Last-Event-ID` for SSE resume, and one
  // `Mcp-Param-<Name>` per `headerParam` designation on a registered tool. An
  // origin the guard refuses keeps the 2025-era answer, and learns no
  // designation names from it.
  // -------------------------------------------------------------------------
  describe('CORS preflight', () => {
    const BASE_ALLOW_HEADERS = 'Content-Type,Authorization,Mcp-Session-Id,MCP-Protocol-Version';

    const preflight = async (app: TestApp, origin: string): Promise<Response> =>
      await app.request(ENDPOINT, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, mcp-protocol-version, mcp-method',
        },
      });

    /** Every CORS-relevant part of a preflight answer, as one comparable record. */
    const corsAnswer = (response: Response): Record<string, string | number | null> => ({
      status: response.status,
      allowOrigin: response.headers.get('access-control-allow-origin'),
      allowCredentials: response.headers.get('access-control-allow-credentials'),
      allowMethods: response.headers.get('access-control-allow-methods'),
      allowHeaders: response.headers.get('access-control-allow-headers'),
      exposeHeaders: response.headers.get('access-control-expose-headers'),
      vary: response.headers.get('vary'),
    });

    /** The allowed request headers, lowercased. */
    const allowedHeaders = (response: Response): string[] =>
      (response.headers.get('access-control-allow-headers') ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);

    /** Each allowlist posture, with an origin the Origin guard admits under it. */
    const admitted = [
      ['an explicit allowlist', ['http://localhost:3000'], 'http://localhost:3000'],
      ['no allowlist (loopback only)', [], 'http://localhost:5173'],
      ["MCP_ALLOWED_ORIGINS='*'", ['*'], 'https://anything.example'],
    ] as const;

    /** A manifest built from real definitions, one of them carrying `headerParam` designations. */
    const manifestWithHeaderParams = () =>
      buildServerManifest({
        config: {
          mcpServerName: 'test-mcp-server',
          mcpServerVersion: '1.0.0',
          environment: 'testing',
          mcpTransportType: 'http',
          mcpHttpEndpointPath: ENDPOINT,
          mcpSessionMode: 'stateless',
          mcpAuthMode: 'none',
        } as AppConfig,
        tools: [
          tool('route_lookup', {
            description: 'Looks a record up on its shard.',
            input: z.object({
              query: z.string().describe('Search query.'),
              routing: z
                .object({
                  region: headerParam(z.string(), 'Region').describe('Deployment region.'),
                  shard: headerParam(z.int(), 'Shard-Id').describe('Shard the record lives on.'),
                })
                .describe('Where to route the lookup.'),
            }),
            output: z.object({ found: z.boolean().describe('Whether the record exists.') }),
            handler: () => ({ found: true }),
          }),
          tool('region_status', {
            description: 'Reports a region status.',
            // Same header as `route_lookup`, differently cased: listed once.
            input: z.object({ region: headerParam(z.string(), 'region').describe('Region.') }),
            output: z.object({ up: z.boolean().describe('Whether the region is up.') }),
            handler: () => ({ up: true }),
          }),
          disabledTool(
            tool('tenant_audit', {
              description: 'Audits a tenant.',
              input: z.object({ tenant: headerParam(z.string(), 'Tenant').describe('Tenant.') }),
              output: z.object({ ok: z.boolean().describe('Audit outcome.') }),
              handler: () => ({ ok: true }),
            }),
            { reason: 'Audits are off in this deployment.' },
          ),
        ],
        resources: [],
        prompts: [],
      });

    test('answers an allowlisted origin with the credentialed 2025-era header set', async () => {
      const { app } = await buildApp();

      const response = await preflight(app, ORIGIN);

      expect(corsAnswer(response)).toMatchObject({
        status: 204,
        allowOrigin: ORIGIN,
        allowCredentials: 'true',
        allowMethods: 'GET,POST,DELETE,OPTIONS',
        exposeHeaders: 'Mcp-Session-Id,WWW-Authenticate,Retry-After',
      });
      expect(allowedHeaders(response)).toEqual(
        expect.arrayContaining(BASE_ALLOW_HEADERS.toLowerCase().split(',')),
      );
    });

    test('answers an origin missing from the allowlist exactly as before', async () => {
      const { app } = await buildApp(manifestWithHeaderParams());

      const response = await preflight(app, 'http://evil.com');

      expect(corsAnswer(response)).toEqual({
        status: 204,
        allowOrigin: null,
        allowCredentials: 'true',
        allowMethods: 'GET,POST,DELETE,OPTIONS',
        allowHeaders: BASE_ALLOW_HEADERS,
        exposeHeaders: 'Mcp-Session-Id,WWW-Authenticate,Retry-After',
        vary: 'Origin, Access-Control-Request-Headers',
      });
    });

    test('answers a non-loopback origin with no allowlist configured with the 2025-era set, varying on Origin', async () => {
      await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
        const { app } = await buildApp(manifestWithHeaderParams());

        const response = await preflight(app, 'http://evil.example');

        expect(corsAnswer(response)).toEqual({
          status: 204,
          allowOrigin: '*',
          allowCredentials: null,
          allowMethods: 'GET,POST,DELETE,OPTIONS',
          allowHeaders: BASE_ALLOW_HEADERS,
          exposeHeaders: 'Mcp-Session-Id,WWW-Authenticate,Retry-After',
          vary: 'Origin, Access-Control-Request-Headers',
        });
      });
    });

    test.each(admitted)(
      'allows the 2026-07-28 standard headers Mcp-Method and Mcp-Name (%s)',
      async (_label, origins, origin) => {
        await withConfigOverrides({ mcpAllowedOrigins: origins }, async () => {
          const { app } = await buildApp();

          const response = await preflight(app, origin);

          expect(response.headers.get('access-control-allow-origin')).not.toBeNull();
          expect(allowedHeaders(response)).toEqual(
            expect.arrayContaining(['mcp-method', 'mcp-name']),
          );
        });
      },
    );

    test.each(admitted)(
      'allows Last-Event-ID for SSE resume (%s)',
      async (_label, origins, origin) => {
        await withConfigOverrides({ mcpAllowedOrigins: origins }, async () => {
          const { app } = await buildApp();

          const response = await preflight(app, origin);

          expect(allowedHeaders(response)).toContain('last-event-id');
        });
      },
    );

    test.each(admitted)(
      'allows one Mcp-Param-<Name> per headerParam designation on a registered tool (%s)',
      async (_label, origins, origin) => {
        await withConfigOverrides({ mcpAllowedOrigins: origins }, async () => {
          const { app } = await buildApp(manifestWithHeaderParams());

          const params = allowedHeaders(await preflight(app, origin)).filter((header) =>
            header.startsWith('mcp-param-'),
          );

          // Nested designations count; a name two tools share is listed once;
          // a disabled tool is never registered, so its designation is absent.
          expect(params.sort()).toEqual(['mcp-param-region', 'mcp-param-shard-id']);
        });
      },
    );

    test('allows no Mcp-Param headers when no registered tool designates one', async () => {
      const { app } = await buildApp();

      const response = await preflight(app, ORIGIN);

      expect(allowedHeaders(response).filter((header) => header.startsWith('mcp-param-'))).toEqual(
        [],
      );
    });

    // Which allow-list a request gets depends on its Origin, and so does the
    // Origin guard's answer on the MCP endpoint, so every response names Origin
    // in Vary — otherwise a shared cache can hand one origin's answer to
    // another. That holds under the wildcard CORS origin (no allowlist, or `*`)
    // as under an explicit list, merged into whatever Vary the response
    // already carries.
    describe('Vary: Origin', () => {
      /** The response's Vary tokens, lowercased, in order. */
      const varyTokens = (response: Response): string[] =>
        (response.headers.get('vary') ?? '')
          .split(',')
          .map((token) => token.trim().toLowerCase())
          .filter(Boolean);

      /** A manifest whose landing page sets its own `Vary: Authorization`. */
      const authGatedLanding = () => ({
        ...defaultMeta,
        landing: { ...defaultMeta.landing, requireAuth: true },
      });

      /** Each posture whose CORS origin is `*`, with an origin to send under it. */
      const wildcard = [
        ['a loopback origin, no allowlist', [], 'http://localhost:5173'],
        ['a non-loopback origin, no allowlist', [], 'http://evil.example'],
        ["any origin, MCP_ALLOWED_ORIGINS='*'", ['*'], 'https://anything.example'],
      ] as const;

      test.each(wildcard)(
        'a preflight varies on Origin under the wildcard CORS origin (%s)',
        async (_label, origins, origin) => {
          await withConfigOverrides({ mcpAllowedOrigins: origins }, async () => {
            const { app } = await buildApp(manifestWithHeaderParams());

            const response = await preflight(app, origin);

            expect(response.headers.get('access-control-allow-origin')).toBe('*');
            expect(varyTokens(response)).toEqual(['origin', 'access-control-request-headers']);
          });
        },
      );

      test.each(wildcard)(
        'a response keeps its own Vary and adds Origin under the wildcard CORS origin (%s)',
        async (_label, origins, origin) => {
          await withConfigOverrides({ mcpAllowedOrigins: origins }, async () => {
            const { app } = await buildApp(authGatedLanding());

            const response = await app.request('/', { method: 'GET', headers: { Origin: origin } });

            expect(response.status).toBe(200);
            expect(varyTokens(response)).toEqual(['authorization', 'origin']);
          });
        },
      );

      test('the MCP endpoint varies on Origin whether the guard serves or refuses it', async () => {
        await withConfigOverrides({ mcpAllowedOrigins: [] }, async () => {
          const { app } = await buildApp();
          const get = (headers: Record<string, string>) =>
            app.request(ENDPOINT, { method: 'GET', headers });

          const cli = await get({});
          const loopback = await get({ Origin: 'http://localhost:5173' });
          const refused = await get({ Origin: 'http://evil.example' });

          expect([cli.status, loopback.status, refused.status]).toEqual([200, 200, 403]);
          for (const response of [cli, loopback, refused]) {
            expect(varyTokens(response)).toEqual(['origin']);
          }
        });
      });

      test('an explicit allowlist varies on Origin once, through Hono', async () => {
        const { app } = await buildApp(authGatedLanding());

        const preflightResponse = await preflight(app, ORIGIN);
        const page = await app.request('/', { method: 'GET', headers: { Origin: ORIGIN } });

        expect(varyTokens(preflightResponse)).toEqual(['origin', 'access-control-request-headers']);
        expect(varyTokens(page)).toEqual(['authorization', 'origin']);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Stateless mode: one `createMcpHandler` answers both eras per request, so
  // there is no session store and no session lifecycle at all.
  // -------------------------------------------------------------------------
  describe('Stateless session mode', () => {
    test('does not create a session store', async () => {
      const { sessionStore } = await buildApp();
      expect(sessionStore).toBeNull();
    });

    test('serves a 2025-era initialize without minting a session', async () => {
      const { app } = await buildApp();

      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders(),
        body: initializeBody(),
      });
      const body = (await readJsonRpc(response)) as { result?: { serverInfo?: unknown } };

      expect(response.status).toBe(200);
      expect(response.headers.get('mcp-session-id')).toBeNull();
      expect(body.result?.serverInfo).toMatchObject({ name: 'test-mcp-server' });
    });

    test.each([['GET'], ['DELETE']])(
      'answers %s on the MCP endpoint with 405 (no session operations)',
      async (method) => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method,
          headers: { accept: 'text/event-stream', origin: ORIGIN },
        });
        const body = (await response.json()) as { error: { message: string } };

        expect(response.status).toBe(405);
        expect(body.error.message).toContain('Method not allowed');
      },
    );
  });

  // -------------------------------------------------------------------------
  // Stateful mode: 2025-era traffic is served by a persistent McpServer +
  // transport pair per Mcp-Session-Id, held in the session store.
  // -------------------------------------------------------------------------
  describe('Stateful session mode', () => {
    /** Initializes a session and returns its ID. */
    async function initialize(app: TestApp, id = 1): Promise<string> {
      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders(),
        body: initializeBody(id),
      });
      await response.text();
      const sessionId = response.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      return sessionId as string;
    }

    // The default `MCP_SESSION_MODE=auto` serves sessions, which is what the
    // manifest now advertises as `stateful` — both read `resolveSessionMode`
    // (#357), so this pins the transport half of that agreement.
    test('auto runs the stateful arm', async () => {
      await withConfigOverrides({ mcpSessionMode: 'auto' }, async () => {
        const { app, sessionStore } = await buildApp();
        expect(sessionStore).not.toBeNull();

        const sessionId = await initialize(app);

        expect(sessionId).toMatch(/^[0-9a-f]{64}$/);
        expect((sessionStore as SessionStore).getSessionCount()).toBe(1);
      });
    });

    test('routes every request on a session to the SAME McpServer instance', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();
        const sessionId = await initialize(app);

        expect(factory).toHaveBeenCalledTimes(1);
        expect(factory.mock.calls[0]?.[0]).toMatchObject({ era: 'legacy' });

        for (const id of [2, 3]) {
          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders({ 'mcp-session-id': sessionId }),
            body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id }),
          });
          const body = (await readJsonRpc(response)) as {
            result: { tools: Array<{ name: string }> };
          };
          expect(response.status).toBe(200);
          expect(body.result.tools.map((tool) => tool.name)).toEqual(['echo']);
        }

        // One instance for the whole session — not one per request.
        expect(factory).toHaveBeenCalledTimes(1);
        expect(servers).toHaveLength(1);
        expect(sessionStore?.getConnection(sessionId)?.server).toBe(servers[0]);
      });
    });

    test('answers an unknown session ID with 404', async () => {
      await withStatefulMode(async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ 'mcp-session-id': 'f'.repeat(64) }),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
        });

        expect(response.status).toBe(404);
        expect(factory).not.toHaveBeenCalled();
      });
    });

    test('answers a non-initialize request with no session ID with the transport 400', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
        });
        const body = (await response.json()) as { error: { message: string } };

        expect(response.status).toBe(400);
        expect(body.error.message).toContain('Bad Request');
        expect((sessionStore as SessionStore).getSessionCount()).toBe(0);
        // The refused handshake minted no session, so the instance built for it
        // has no owner: it is closed here rather than left connected.
        expect(servers).toHaveLength(1);
        expect(servers[0]?.isConnected()).toBe(false);
      });
    });

    test('refuses a new session once the store is at capacity, before building an instance', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();
        await initialize(app);
        expect(factory).toHaveBeenCalledTimes(1);

        // Saturate: the one live session now equals the cap.
        (sessionStore as unknown as { maxSessions: number }).maxSessions = 1;

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(2),
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          id: 2,
          error: {
            code: -32000,
            message: expect.stringContaining('Maximum session capacity reached'),
          },
        });
        // No second instance was allocated only to be thrown away.
        expect(factory).toHaveBeenCalledTimes(1);
        expect((sessionStore as SessionStore).getSessionCount()).toBe(1);
      });
    });

    test.each(['capacity', 'shutdown'] as const)(
      'closes a pending handshake if it loses admission to %s',
      async (cause) => {
        await withStatefulMode(async () => {
          const { app, close, sessionStore } = await buildApp();
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const pendingServer = new McpServer({ name: 'pending', version: '1.0.0' });
          const connected = vi.spyOn(pendingServer, 'connect');
          const closed = vi.spyOn(pendingServer, 'close');
          let factorySignal: AbortSignal | undefined;
          factory.mockImplementationOnce(async (ctx) => {
            factorySignal = ctx.requestInfo?.signal;
            entered.resolve();
            await release.promise;
            return pendingServer;
          });
          const pending = app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders(),
            body: initializeBody(9),
          });
          await entered.promise;
          if (cause === 'capacity') {
            (sessionStore as unknown as { maxSessions: number }).maxSessions = 1;
            await initialize(app);
          } else {
            await close();
            expect(factorySignal?.aborted).toBe(true);
          }
          release.resolve();
          const response = await pending;
          expect(pendingServer.isConnected()).toBe(false);
          expect(closed).toHaveBeenCalledTimes(1);
          expect(sessionStore?.getSessionCount()).toBe(cause === 'capacity' ? 1 : 0);
          expect(response.status).toBe(503);
          expect(response.headers.has('mcp-session-id')).toBe(false);
          expect(await response.json()).toMatchObject({ id: 9, error: { code: -32000 } });
          if (cause === 'shutdown') {
            expect(connected).not.toHaveBeenCalled();
            expect(response.headers.get('retry-after')).toBe('1');
          } else {
            expect(servers[0]?.isConnected()).toBe(true);
          }
        });
      },
    );

    test('returns 503 draining when serverFactory rejects on shutdown abort', async () => {
      await withStatefulMode(async () => {
        const { app, close, sessionStore } = await buildApp();
        const entered = Promise.withResolvers<void>();
        factory.mockImplementationOnce(
          (ctx) =>
            new Promise((_resolve, reject) => {
              entered.resolve();
              const signal = ctx.requestInfo?.signal;
              if (signal?.aborted) {
                reject(signal.reason);
                return;
              }
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        );
        const pending = app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(9),
        });
        await entered.promise;
        await close();
        const response = await pending;
        expect(sessionStore?.getSessionCount()).toBe(0);
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        expect(response.headers.has('mcp-session-id')).toBe(false);
        expect(await response.json()).toMatchObject({ id: 9, error: { code: -32000 } });
      });
    });

    test('disconnects a server whose connect fails after attaching the transport', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();
        const server = new McpServer({ name: 'partial', version: '1.0.0' });
        const connect = server.connect.bind(server);
        vi.spyOn(server, 'connect').mockImplementationOnce(async (transport) => {
          await connect(transport);
          throw new Error('setup failed');
        });
        factory.mockResolvedValueOnce(server);
        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(),
        });
        expect(response.status).toBe(500);
        expect(server.isConnected()).toBe(false);
        expect(sessionStore?.getSessionCount()).toBe(0);
      });
    });

    // Id `0` is a legal JSON-RPC id and the first one a zero-based counter
    // assigns, so a cancellation naming it must reach the handler exactly as
    // one naming `1` does.
    test.each([[0], [1]])(
      'a notifications/cancelled naming request id %i aborts that in-flight request',
      async (requestId) => {
        await withStatefulMode(async () => {
          const started = Promise.withResolvers<void>();
          const aborted = Promise.withResolvers<'aborted'>();
          const blockingFactory = vi.fn(async (_ctx: McpRequestContext): Promise<McpServer> => {
            const server = new McpServer(
              { name: 'test-mcp-server', version: '1.0.0' },
              { capabilities: { tools: {} } },
            );
            server.registerTool(
              'block',
              {
                description: 'Stays in flight until its request is cancelled.',
                inputSchema: z.object({}),
              },
              async (_args, ctx) => {
                started.resolve();
                await new Promise((resolve) =>
                  ctx.mcpReq.signal.addEventListener('abort', resolve, { once: true }),
                );
                aborted.resolve('aborted');
                return { content: [] };
              },
            );
            return server;
          });
          const { app, close } = await createHttpApp(blockingFactory, mockContext, defaultMeta);
          teardown.push(close);
          const onSession = legacyHeaders({ 'mcp-session-id': await initialize(app) });

          const call = await app.request(ENDPOINT, {
            method: 'POST',
            headers: onSession,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: requestId,
              method: 'tools/call',
              params: { name: 'block', arguments: {} },
            }),
          });
          await started.promise;

          const cancel = await app.request(ENDPOINT, {
            method: 'POST',
            headers: onSession,
            body: JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId, reason: 'caller gave up' },
            }),
          });
          const outcome = await Promise.race([
            aborted.promise,
            new Promise<'still running'>((resolve) =>
              setTimeout(() => resolve('still running'), 1_000),
            ),
          ]);

          expect(cancel.status).toBe(202);
          expect(outcome).toBe('aborted');
          await call.body?.cancel();
        });
      },
    );

    // A single-request POST is tracked only while its response stream is open
    // (#401). The id is released when that stream ends, so a long-lived session
    // does not hold one entry for every request it has ever served.
    test('releases a single-request id once its response stream ends', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();
        const sessionId = await initialize(app);

        for (const id of [2, 3]) {
          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders({ 'mcp-session-id': sessionId }),
            body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id }),
          });
          expect(response.status).toBe(200);
          await response.text();
        }

        expect(sessionStore?.getConnection(sessionId)?.singleRequestIds.size).toBe(0);
      });
    });

    // A session created under a client alone is bound to that exact identity: a
    // token of the same client that also carries a subject is another principal.
    test.each<[string, (sessionId: string) => RequestInit, string]>([
      [
        'a POST',
        (sessionId) => ({
          method: 'POST',
          headers: legacyHeaders({ 'mcp-session-id': sessionId }),
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 2 }),
        }),
        'Session not found or expired',
      ],
      [
        'a GET stream',
        (sessionId) => ({
          method: 'GET',
          headers: { origin: ORIGIN, accept: 'text/event-stream', 'mcp-session-id': sessionId },
        }),
        'Session not found or expired',
      ],
      [
        'a DELETE',
        (sessionId) => ({
          method: 'DELETE',
          headers: { origin: ORIGIN, 'mcp-session-id': sessionId },
        }),
        'Session not found or access denied',
      ],
    ])(
      'refuses %s from the same client carrying a subject the session lacks with 404',
      async (_label, init, error) => {
        await withStatefulMode(async () => {
          const warning = vi.spyOn(logger, 'warning');
          const { app, sessionStore } = await buildApp();
          const clientOnly: AuthInfo = { token: 'token-c', clientId: 'client-c', scopes: [] };

          const initialized = await asIdentity(clientOnly, () =>
            app.request(ENDPOINT, {
              method: 'POST',
              headers: legacyHeaders(),
              body: initializeBody(),
            }),
          );
          await initialized.text();
          const sessionId = initialized.headers.get('mcp-session-id') as string;
          expect(sessionId).toBeTruthy();

          const response = await asIdentity({ ...clientOnly, subject: 'user-c' }, () =>
            app.request(ENDPOINT, init(sessionId)),
          );

          expect(response.status).toBe(404);
          expect(await response.json()).toEqual({ error });
          expect(warning).toHaveBeenCalledWith(
            'Session subject mismatch - possible hijacking attempt',
            expect.objectContaining({ operation: 'SessionStore.isValidForIdentity' }),
          );
          // The session survives the refusal and still serves its owner.
          expect((sessionStore as SessionStore).getSessionCount()).toBe(1);
          const owner = await asIdentity(clientOnly, () =>
            app.request(ENDPOINT, {
              method: 'POST',
              headers: legacyHeaders({ 'mcp-session-id': sessionId }),
              body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 3 }),
            }),
          );
          expect(owner.status).toBe(200);
          await owner.text();
        });
      },
    );

    describe('DELETE', () => {
      test('terminates the session and makes it unreachable', async () => {
        await withStatefulMode(async () => {
          const { app, sessionStore } = await buildApp();
          const sessionId = await initialize(app);

          const response = await app.request(ENDPOINT, {
            method: 'DELETE',
            headers: { origin: ORIGIN, 'mcp-session-id': sessionId },
          });

          expect(response.status).toBe(200);
          expect((sessionStore as SessionStore).getSessionCount()).toBe(0);

          const afterwards = await app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders({ 'mcp-session-id': sessionId }),
            body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 9 }),
          });
          expect(afterwards.status).toBe(404);
        });
      });

      test('requires the Mcp-Session-Id header', async () => {
        await withStatefulMode(async () => {
          const { app } = await buildApp();

          const response = await app.request(ENDPOINT, {
            method: 'DELETE',
            headers: { origin: ORIGIN },
          });
          const data = (await response.json()) as Record<string, unknown>;

          expect(response.status).toBe(400);
          expect(data.error).toContain('Mcp-Session-Id header required');
        });
      });

      test('refuses a session bound to a different identity with 404', async () => {
        await withStatefulMode(async () => {
          const { app, sessionStore } = await buildApp();

          const initialized = await asIdentity(AUTH_A, () =>
            app.request(ENDPOINT, {
              method: 'POST',
              headers: legacyHeaders(),
              body: initializeBody(),
            }),
          );
          await initialized.text();
          const sessionId = initialized.headers.get('mcp-session-id') as string;
          expect(sessionId).toBeTruthy();

          const response = await asIdentity(AUTH_B, () =>
            app.request(ENDPOINT, {
              method: 'DELETE',
              headers: { origin: ORIGIN, 'mcp-session-id': sessionId },
            }),
          );
          const data = (await response.json()) as Record<string, unknown>;

          expect(response.status).toBe(404);
          expect(data.error).toContain('Session not found or access denied');
          // The rightful owner's session survives the refused termination.
          expect((sessionStore as SessionStore).getSessionCount()).toBe(1);
        });
      });
    });
  });

  // -------------------------------------------------------------------------
  // In stateful mode `isLegacyRequest` splits the traffic: 2026-07-28 requests
  // go to the strict (`legacy: 'reject'`) modern handler, which is per-request
  // by construction; claim-less requests go to the sessionful arm.
  // -------------------------------------------------------------------------
  describe('Legacy/modern request split (stateful)', () => {
    test('serves a 2026-07-28 request on the modern handler, minting no session', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();
        const { headers, body } = modernToolCall('echo');

        const response = await app.request(ENDPOINT, { method: 'POST', headers, body });
        const result = (await readJsonRpc(response)) as {
          result: { content: Array<{ text: string }> };
        };

        expect(response.status).toBe(200);
        expect(response.headers.get('mcp-session-id')).toBeNull();
        expect(result.result.content[0]?.text).toBe('hello');
        expect((sessionStore as SessionStore).getSessionCount()).toBe(0);
        expect(factory.mock.calls.map((call) => call[0]?.era)).toEqual(['modern']);
      });
    });

    test('serves a claim-less request on the sessionful arm, minting a 64-hex session ID', async () => {
      await withStatefulMode(async () => {
        const { app, sessionStore } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(),
        });
        await response.text();

        expect(response.status).toBe(200);
        expect(response.headers.get('mcp-session-id')).toMatch(/^[0-9a-f]{64}$/);
        expect((sessionStore as SessionStore).getSessionCount()).toBe(1);
        expect(factory.mock.calls.map((call) => call[0]?.era)).toEqual(['legacy']);
      });
    });
  });

  // -------------------------------------------------------------------------
  // A 2026-07-28 POST must carry `MCP-Protocol-Version` alongside `Mcp-Method`
  // (and `Mcp-Name` where the method names a target). Era classification stays
  // body-primary, so a header-less request is still routed to the modern leg —
  // which refuses it before building an instance.
  // -------------------------------------------------------------------------
  describe('Modern (2026-07-28) request headers', () => {
    test.each([['stateless'], ['stateful']])(
      'refuses a modern POST that omits MCP-Protocol-Version with 400 / -32020 (%s)',
      async (mode) => {
        await withConfigOverrides({ mcpSessionMode: mode }, async () => {
          const { app } = await buildApp();
          const { headers, body } = modernToolCall('echo');
          const { 'mcp-protocol-version': _omitted, ...withoutVersion } = headers;

          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: withoutVersion,
            body,
          });
          const message = (await response.json()) as { error: { code: number }; id: unknown };

          expect(response.status).toBe(400);
          expect(message.error.code).toBe(-32020);
          expect(message.id).toBe(1);
          expect(factory).not.toHaveBeenCalled();
        });
      },
    );
  });

  // -------------------------------------------------------------------------
  // JSON-RPC batch arrays (2025-era traffic) are served up to 100 messages. A
  // longer batch is refused whole with 400 / -32600 before any of it is
  // dispatched — on the stateless handler and the sessionful arm alike.
  // -------------------------------------------------------------------------
  describe('JSON-RPC batches', () => {
    const pingBatch = (count: number): string =>
      JSON.stringify(
        Array.from({ length: count }, (_, index) => ({
          jsonrpc: '2.0',
          method: 'ping',
          id: index + 1,
        })),
      );

    /** Headers for a batch POST: a live session's in stateful mode, none needed stateless. */
    async function batchHeaders(app: TestApp, mode: string): Promise<Record<string, string>> {
      if (mode === 'stateless') return legacyHeaders();
      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders(),
        body: initializeBody(),
      });
      await response.text();
      return legacyHeaders({ 'mcp-session-id': response.headers.get('mcp-session-id') as string });
    }

    test.each([['stateless'], ['stateful']])(
      'answers every message of a 100-message batch (%s)',
      async (mode) => {
        await withConfigOverrides({ mcpSessionMode: mode }, async () => {
          const { app } = await buildApp();

          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: await batchHeaders(app, mode),
            body: pingBatch(100),
          });
          const messages = await readJsonRpcAll(response);

          expect(response.status).toBe(200);
          expect(
            messages.map((message) => message.id).sort((a, b) => Number(a) - Number(b)),
          ).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
          expect(messages.every((message) => 'result' in message)).toBe(true);
        });
      },
    );

    test.each([['stateless'], ['stateful']])(
      'refuses a 101-message batch whole with 400 / -32600 (%s)',
      async (mode) => {
        await withConfigOverrides({ mcpSessionMode: mode }, async () => {
          const { app } = await buildApp();

          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: await batchHeaders(app, mode),
            body: pingBatch(101),
          });
          const message = (await response.json()) as { error: { code: number; message: string } };

          expect(response.status).toBe(400);
          expect(message.error.code).toBe(-32600);
          expect(message.error.message).toContain('Batch must not exceed 100 messages');
        });
      },
    );
  });

  describe('Request body size limit (issue #157)', () => {
    const overLimitBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'ping',
      id: 1,
      params: { padding: 'x'.repeat(2000) },
    });

    test('returns the JSON-RPC parse error for a missing POST body under the size limit', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 200 }, async () => {
        const { app } = await buildApp();
        const response = await app.request(ENDPOINT, { method: 'POST', headers: legacyHeaders() });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        expect(factory).not.toHaveBeenCalled();
      });
    });

    test('rejects an over-limit POST body with 413', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 200 }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: overLimitBody,
        });

        expect(response.status).toBe(413);
        const data = (await response.json()) as Record<string, unknown>;
        expect(data.error).toContain('exceeds');
      });
    });

    test('rejects an over-limit body with no Content-Length (streamed) with 413', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 200 }, async () => {
        const { app } = await buildApp();

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('x'.repeat(2000)));
            controller.close();
          },
        });

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: stream,
          duplex: 'half',
        } as RequestInit);

        expect(response.status).toBe(413);
      });
    });

    test('disabled (0) accepts an otherwise-over-limit body', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 0 }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: overLimitBody,
        });

        expect(response.status).not.toBe(413);
      });
    });

    test('does not apply the limit to GET status requests', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 1 }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, { method: 'GET' });

        expect(response.status).toBe(200);
        const data = (await response.json()) as Record<string, unknown>;
        expect(data.status).toBe('ok');
      });
    });

    test('accepts a small canvas-style request even under a tight limit', async () => {
      // A dataframe_query request is tiny even though the canvas it targets may
      // hold hundreds of MB — the staged data was fetched upstream server-side
      // and lives in DuckDB, never in the request body. The cap measures the
      // inbound JSON-RPC body only, so canvas servers are unaffected by it.
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 2048 }, async () => {
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 1,
            params: {
              name: 'dataframe_query',
              arguments: {
                canvas_id: 'a1b2c3d4e5',
                sql: 'SELECT * FROM spilled_0a1b2c3d LIMIT 100',
              },
            },
          }),
        });

        expect(response.status).not.toBe(413);
      });
    });

    test('preserves a valid streamed body for the downstream SDK handler', async () => {
      // The guard drains the raw stream to measure it, so the body it caches is
      // the only copy the SDK can still read. A real round-trip is the proof:
      // an initialize split across two chunks still produces an initialize result.
      await withConfigOverrides({ mcpHttpMaxBodyBytes: 2048 }, async () => {
        const encoded = new TextEncoder().encode(initializeBody());
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoded.subarray(0, 10));
            controller.enqueue(encoded.subarray(10));
            controller.close();
          },
        });
        const { app } = await buildApp();

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: stream,
          duplex: 'half',
        } as RequestInit);
        const body = (await readJsonRpc(response)) as {
          result?: { protocolVersion?: string };
        };

        expect(response.status).toBe(200);
        expect(body.result?.protocolVersion).toBeTruthy();
      });
    });
  });

  // Verification for issue #244. The #157 tests above only assert an eventual
  // 413 — they pass even when the entire over-limit body is buffered first.
  // These assert the property that actually protects memory: when no
  // Content-Length is present, the cap must be enforced by a streaming read
  // that stops shortly after the limit is exceeded — not by buffering the whole
  // body via arrayBuffer() and checking afterward.
  describe('Body-size cap must bound buffering, not just eventually reject (issue #244)', () => {
    const CAP = 200;

    /** A lazy stream that records how many bytes were pulled and whether it was
     * cancelled. Offers `chunkSize × chunks` bytes total, far over the cap, but
     * only as the consumer pulls — so `bytesPulled` reflects how much the
     * middleware actually read before responding. */
    function instrumentedStream(chunkSize: number, chunks: number) {
      const state = { bytesPulled: 0, cancelled: false, pulls: 0 };
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.pulls >= chunks) {
            controller.close();
            return;
          }
          state.pulls++;
          state.bytesPulled += chunkSize;
          controller.enqueue(new Uint8Array(chunkSize));
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return { stream, state };
    }

    test('rejects an over-limit no-Content-Length body without buffering all of it', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: CAP }, async () => {
        const { app } = await buildApp();

        // 64 KiB offered in 1 KiB pulls — 327x the 200-byte cap.
        const { stream, state } = instrumentedStream(1024, 64);

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: stream,
          duplex: 'half',
        } as RequestInit);

        expect(response.status).toBe(413);

        // A streaming cap stops reading shortly after the limit is exceeded
        // (8 KiB slack for read-ahead).
        expect(state.cancelled).toBe(true);
        expect(state.bytesPulled).toBeLessThan(CAP + 8 * 1024);
      });
    });

    test('rejects and cancels an over-limit body with dishonest Content-Length', async () => {
      await withConfigOverrides({ mcpHttpMaxBodyBytes: CAP }, async () => {
        const { app } = await buildApp();
        const { stream, state } = instrumentedStream(1024, 64);

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ 'content-length': '100' }),
          body: stream,
          duplex: 'half',
        } as RequestInit);

        expect(response.status).toBe(413);
        expect(state.cancelled).toBe(true);
        expect(state.bytesPulled).toBeLessThan(CAP + 8 * 1024);
      });
    });
  });

  // -------------------------------------------------------------------------
  // The SDK bounds every request body it reads itself (`maxRequestBodySize`,
  // 4 MiB by default, answered 413). Every serving arm here is handed the body
  // already parsed, so that read never happens and MCP_HTTP_MAX_BODY_BYTES is
  // the only limit in force: a limit above 4 MiB is honored, and `0` leaves the
  // body unbounded at this layer (the runtime or reverse proxy decides).
  // -------------------------------------------------------------------------
  describe('MCP_HTTP_MAX_BODY_BYTES is the only body limit in force', () => {
    const MiB = 1024 * 1024;
    /** Past the SDK's own 4 MiB default. */
    const LARGE = 5 * MiB;

    type Era = 'legacy' | 'modern';
    type Delivery = 'declared' | 'streamed';

    /** A 2025-era initialize carrying `size` bytes of padding in an experimental capability. */
    const paddedInitialize = (size: number): string =>
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'initialize',
        id: 1,
        params: {
          protocolVersion: '2025-06-18',
          capabilities: { experimental: { padding: { data: 'x'.repeat(size) } } },
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      });

    /** The body in 1 MiB chunks, with no Content-Length to go by. */
    const chunked = (body: string): ReadableStream<Uint8Array> => {
      const bytes = new TextEncoder().encode(body);
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.subarray(offset, offset + MiB));
          offset += MiB;
        },
      });
    };

    /**
     * Posts a request whose body carries `size` bytes of payload to `era`'s arm
     * of a freshly built app: a 2025-era initialize, or a 2026-07-28 echo call.
     */
    async function postLarge(era: Era, size: number, delivery: Delivery): Promise<Response> {
      const { app } = await buildApp();
      const { headers, body } =
        era === 'modern'
          ? modernToolCall('echo', 'x'.repeat(size))
          : { headers: legacyHeaders(), body: paddedInitialize(size) };
      return delivery === 'declared'
        ? await app.request(ENDPOINT, {
            method: 'POST',
            headers: { ...headers, 'content-length': String(body.length) },
            body,
          })
        : await app.request(ENDPOINT, {
            method: 'POST',
            headers,
            body: chunked(body),
            duplex: 'half',
          } as RequestInit);
    }

    /** Asserts the arm served the request `postLarge` sent, rather than refusing it. */
    async function expectServed(
      mode: string,
      era: Era,
      response: Response,
      size: number,
    ): Promise<void> {
      expect(response.status).toBe(200);
      const message = await readJsonRpc(response);
      if (era === 'modern') {
        const { result } = message as { result: { content: Array<{ text: string }> } };
        expect(result.content[0]?.text).toHaveLength(size);
        return;
      }
      expect((message as { result: { serverInfo: unknown } }).result.serverInfo).toMatchObject({
        name: 'test-mcp-server',
      });
      if (mode === 'stateful') {
        expect(response.headers.get('mcp-session-id')).toMatch(/^[0-9a-f]{64}$/);
      }
    }

    const arms = [
      ['stateless', 'legacy'],
      ['stateless', 'modern'],
      ['stateful', 'legacy'],
      ['stateful', 'modern'],
    ] as const;
    const cases = arms.flatMap(([mode, era]) =>
      (['declared', 'streamed'] as const).map((delivery) => [mode, era, delivery] as const),
    );

    test.each(cases)(
      'an 8 MiB limit admits a 5 MiB body (%s, %s arm, %s length)',
      async (mode, era, delivery) => {
        await withConfigOverrides(
          { mcpSessionMode: mode, mcpHttpMaxBodyBytes: 8 * MiB },
          async () => {
            const response = await postLarge(era, LARGE, delivery);
            await expectServed(mode, era, response, LARGE);
          },
        );
      },
    );

    test.each(cases)(
      'a disabled limit (0) admits a 5 MiB body (%s, %s arm, %s length)',
      async (mode, era, delivery) => {
        await withConfigOverrides({ mcpSessionMode: mode, mcpHttpMaxBodyBytes: 0 }, async () => {
          const response = await postLarge(era, LARGE, delivery);
          await expectServed(mode, era, response, LARGE);
        });
      },
    );

    test.each(
      (['stateless', 'stateful'] as const).flatMap((mode) =>
        (['declared', 'streamed'] as const).map((delivery) => [mode, delivery] as const),
      ),
    )(
      'a body past an 8 MiB limit gets the framework 413 naming the setting (%s, %s length)',
      async (mode, delivery) => {
        await withConfigOverrides(
          { mcpSessionMode: mode, mcpHttpMaxBodyBytes: 8 * MiB },
          async () => {
            const response = await postLarge('modern', 9 * MiB, delivery);
            const data = (await response.json()) as { error: string };

            expect(response.status).toBe(413);
            expect(data.error).toBe(
              `Request body exceeds the ${8 * MiB}-byte limit (configurable via MCP_HTTP_MAX_BODY_BYTES).`,
            );
            expect(factory).not.toHaveBeenCalled();
          },
        );
      },
    );
  });

  // -------------------------------------------------------------------------
  // Teardown. `close()` owns the whole MCP layer: the modern handler (which
  // aborts its in-flight exchanges and closes their per-request instances) and
  // the session store (which closes every live session's server + transport).
  // -------------------------------------------------------------------------
  describe('close() teardown', () => {
    test('closes the modern handler', async () => {
      const { handler, close } = await createHttpApp(factory, mockContext, defaultMeta);
      const handlerCloseSpy = vi.spyOn(handler, 'close');

      await close();

      expect(handlerCloseSpy).toHaveBeenCalledTimes(1);
    });

    test('closes every live session exactly once and empties the store', async () => {
      await withStatefulMode(async () => {
        const { app, close, sessionStore } = await createHttpApp(factory, mockContext, defaultMeta);
        const store = sessionStore as SessionStore;

        const sessionIds: string[] = [];
        for (const id of [1, 2]) {
          const response = await app.request(ENDPOINT, {
            method: 'POST',
            headers: legacyHeaders(),
            body: initializeBody(id),
          });
          await response.text();
          sessionIds.push(response.headers.get('mcp-session-id') as string);
        }
        expect(store.getSessionCount()).toBe(2);

        const closeSpies = sessionIds.map((sessionId) => {
          const connection = store.getConnection(sessionId);
          if (!connection) throw new Error(`missing connection for ${sessionId}`);
          return {
            server: vi.spyOn(connection.server, 'close'),
            transport: vi.spyOn(connection.transport, 'close'),
          };
        });

        await close();

        expect(store.getSessionCount()).toBe(0);
        for (const spy of closeSpies) {
          expect(spy.server).toHaveBeenCalledTimes(1);
          expect(spy.transport).toHaveBeenCalledTimes(1);
        }
      });
    });

    test('is safe to call when no session was ever created', async () => {
      await withStatefulMode(async () => {
        const { close, sessionStore } = await createHttpApp(factory, mockContext, defaultMeta);

        await expect(close()).resolves.toBeUndefined();
        expect((sessionStore as SessionStore).getSessionCount()).toBe(0);
      });
    });

    test('still destroys the session store when handler.close() rejects', async () => {
      await withStatefulMode(async () => {
        const { app, close, handler, sessionStore } = await createHttpApp(
          factory,
          mockContext,
          defaultMeta,
        );
        const store = sessionStore as SessionStore;

        const response = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(1),
        });
        await response.text();
        expect(store.getSessionCount()).toBe(1);

        const destroySpy = vi.spyOn(store, 'destroy');
        const handlerError = new Error('handler close failed');
        vi.spyOn(handler, 'close').mockRejectedValueOnce(handlerError);

        await expect(close()).rejects.toBe(handlerError);
        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(store.getSessionCount()).toBe(0);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Shutdown drain (#749, #757). `close()` enters draining before it aborts
  // anything. From then on every request to the MCP endpoint, on every arm and
  // method, gets a retryable 503 before any MCP work starts, and every response
  // the app finishes carries `Connection: close`, so the server's drain never
  // waits on a socket it answered during shutdown.
  // -------------------------------------------------------------------------
  describe('Shutdown drain', () => {
    const DRAIN_REFUSAL = {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'The server is shutting down. Retry the request.' },
    };

    /** The parts of a drain refusal a caller and its socket act on. */
    const refusal = async (response: Response) => ({
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      connection: response.headers.get('connection'),
      allowOrigin: response.headers.get('access-control-allow-origin'),
      body: await response.json(),
    });

    const expectedRefusal = (id: number | null = null) => ({
      status: 503,
      retryAfter: '1',
      connection: 'close',
      allowOrigin: ORIGIN,
      body: { ...DRAIN_REFUSAL, id },
    });

    /** A factory whose `block` tool stays in flight until its request is aborted. */
    function createBlockingFactory() {
      const started = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      const blockingFactory = vi.fn(async (_ctx: McpRequestContext): Promise<McpServer> => {
        const server = new McpServer(
          { name: 'test-mcp-server', version: '1.0.0' },
          { capabilities: { tools: {} } },
        );
        server.registerTool(
          'block',
          {
            description: 'Stays in flight until its request is aborted.',
            inputSchema: z.object({ value: z.string() }),
          },
          async (_args, ctx) => {
            started.resolve();
            await new Promise((resolve) =>
              ctx.mcpReq.signal.addEventListener('abort', resolve, { once: true }),
            );
            aborted.resolve();
            return { content: [] };
          },
        );
        return server;
      });
      return { aborted, blockingFactory, started };
    }

    const legacyToolCall = (name: string, id = 7): string =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: { value: 'hello' } },
      });

    test.each([
      ['stateless', 'stateless'],
      ['stateful', 'stateful'],
    ])('refuses every request shape once draining (%s)', async (_label, mode) => {
      await withConfigOverrides({ mcpSessionMode: mode }, async () => {
        const errorSpy = vi.spyOn(logger, 'error');
        const { app, close } = await createHttpApp(factory, mockContext, defaultMeta);
        await close();

        const requests: Array<[string, RequestInit]> = [
          ['initialize', { method: 'POST', headers: legacyHeaders(), body: initializeBody() }],
          [
            '2025-era tools/call',
            { method: 'POST', headers: legacyHeaders(), body: legacyToolCall('echo') },
          ],
          ['2026-07-28 tools/call', { method: 'POST', ...modernToolCall('echo') }],
          [
            'non-JSON POST',
            { method: 'POST', headers: legacyHeaders({ 'content-type': 'text/plain' }), body: 'x' },
          ],
          ['plain GET', { method: 'GET', headers: { origin: ORIGIN } }],
          ['SSE GET', { method: 'GET', headers: { origin: ORIGIN, accept: 'text/event-stream' } }],
          [
            'DELETE',
            { method: 'DELETE', headers: { origin: ORIGIN, 'mcp-session-id': 'a'.repeat(64) } },
          ],
        ];
        for (const [label, init] of requests) {
          const response = await app.request(ENDPOINT, init);
          expect({ label, ...(await refusal(response)) }).toEqual({ label, ...expectedRefusal() });
        }
        expect(factory).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      });
    });

    test('refuses a request on a session opened before draining, and registers no new session', async () => {
      await withStatefulMode(async () => {
        const { app, close, sessionStore } = await createHttpApp(factory, mockContext, defaultMeta);
        const init = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(),
        });
        await init.text();
        const sessionId = init.headers.get('mcp-session-id') as string;

        await close();
        const onSession = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders({ 'mcp-session-id': sessionId }),
          body: legacyToolCall('echo'),
        });
        const newSession = await app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: initializeBody(2),
        });

        expect(await refusal(onSession)).toEqual(expectedRefusal());
        expect(await refusal(newSession)).toEqual(expectedRefusal());
        expect(newSession.headers.get('mcp-session-id')).toBeNull();
        expect((sessionStore as SessionStore).getSessionCount()).toBe(0);
        expect(factory).toHaveBeenCalledTimes(1);
      });
    });

    test('shutdown aborts only open exchanges after cancellation, stream errors and dispatch failures', async () => {
      const { app, handler, close } = await createHttpApp(factory, mockContext, defaultMeta);
      const cancel = vi.fn();
      const streamError = new Error('stream interrupted');
      const dispatch = vi
        .spyOn(handler, 'fetch')
        .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(streamError);
              },
            }),
          ),
        )
        .mockRejectedValueOnce(new Error('dispatch failed'))
        .mockResolvedValueOnce(new Response(new ReadableStream()));
      const call = (id: number) =>
        app.request(ENDPOINT, {
          method: 'POST',
          headers: legacyHeaders(),
          body: legacyToolCall('echo', id),
        });

      const cancelled = await call(1);
      await cancelled.body?.cancel('client gone');
      expect(cancel).toHaveBeenCalledExactlyOnceWith('client gone');
      await expect((await call(2)).text()).rejects.toBe(streamError);
      const failed = await call(3);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({
        id: 3,
        error: { code: -32603, message: 'dispatch failed' },
      });
      const open = await call(4);
      const signals = dispatch.mock.calls.map(([request]) => request.signal);
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false, false]);
      await close();
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false, true]);
      await open.body?.cancel();
    });

    // A request can clear the gate before shutdown and still be in auth (or in
    // its body read) when draining starts. Dispatch checks again, so it never
    // reaches the closed handler or opens a session on a draining instance.
    test.each([
      ['stateless', '2025-era tools/call', { method: 'POST', body: legacyToolCall('echo', 9) }, 9],
      ['stateful', 'initialize', { method: 'POST', body: initializeBody(9) }, 9],
      [
        'stateless',
        'non-JSON POST',
        {
          method: 'POST',
          body: 'not JSON',
          headers: legacyHeaders({ 'content-type': 'text/plain' }),
        },
        null,
      ],
      ['stateful', 'DELETE', { method: 'DELETE' }, null],
    ])(
      'refuses a %s %s that passed the gate before draining and reaches dispatch after',
      async (mode, _label, init, id) => {
        await withConfigOverrides({ mcpSessionMode: mode }, async () => {
          const inAuth = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          vi.mocked(createAuthStrategy).mockReturnValueOnce({} as never);
          vi.mocked(createAuthMiddleware).mockReturnValueOnce(async (_c, next) => {
            inAuth.resolve();
            await release.promise;
            await next();
          });
          const errorSpy = vi.spyOn(logger, 'error');
          const { app, close, sessionStore } = await createHttpApp(
            factory,
            mockContext,
            defaultMeta,
          );

          const pending = app.request(ENDPOINT, { headers: legacyHeaders(), ...init });
          await inAuth.promise;
          await close();
          release.resolve();
          const response = await pending;

          expect(await refusal(response)).toEqual(expectedRefusal(id));
          expect(factory).not.toHaveBeenCalled();
          expect(sessionStore?.getSessionCount() ?? 0).toBe(0);
          expect(errorSpy).not.toHaveBeenCalled();
        });
      },
    );

    test.each([
      ['stateless', 'stateless'],
      ['stateful', 'stateful'],
    ])(
      'answers an in-flight 2026-07-28 call aborted by close() with a 499 that closes its socket (%s)',
      async (_label, mode) => {
        await withConfigOverrides({ mcpSessionMode: mode }, async () => {
          const { aborted, blockingFactory, started } = createBlockingFactory();
          const { app, close } = await createHttpApp(blockingFactory, mockContext, defaultMeta);

          const pending = app.request(ENDPOINT, { method: 'POST', ...modernToolCall('block') });
          await started.promise;
          await close();
          const response = await pending;

          expect({
            status: response.status,
            connection: response.headers.get('connection'),
          }).toEqual({ status: 499, connection: 'close' });
          await aborted.promise;
        });
      },
    );

    // The SDK serves a stateless 2025-era exchange outside `handler.close()`'s
    // reach and tears it down only on its request's signal, so `close()` fires
    // that signal: the handler's `ctx.signal` aborts and the SSE stream ends.
    test('aborts an in-flight stateless 2025-era call and ends its stream', async () => {
      const { aborted, blockingFactory, started } = createBlockingFactory();
      const { app, close } = await createHttpApp(blockingFactory, mockContext, defaultMeta);

      const response = await app.request(ENDPOINT, {
        method: 'POST',
        headers: legacyHeaders(),
        body: legacyToolCall('block'),
      });
      await started.promise;
      await close();

      await aborted.promise;
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      await expect(response.text()).resolves.toBeTypeOf('string');
    });

    test('closes the socket of every response finished while draining, on any route', async () => {
      const { app, close } = await createHttpApp(factory, mockContext, defaultMeta);

      const before = await app.request('/healthz');
      await close();
      const after = await app.request('/healthz');

      expect(before.headers.get('connection')).toBeNull();
      expect({ status: after.status, connection: after.headers.get('connection') }).toEqual({
        status: 200,
        connection: 'close',
      });
    });
  });

  // -------------------------------------------------------------------------
  // Per-request log context — issue #194 regression
  //
  // Per-request route handlers previously logged with the setup-time
  // `transportContext` (built once in createHttpApp from the boot parent
  // context), freezing requestId/timestamp/traceId/spanId at boot — so a
  // session-termination logged hours after startup carried boot's timestamp
  // and trace IDs. Each handler now derives its own context via
  // createRequestContext, so every per-request log line gets a fresh
  // requestId + timestamp (and live trace/span IDs when OTel is enabled).
  // -------------------------------------------------------------------------
  describe('Per-request log context (issue #194)', () => {
    test('logs the time and unique request ID of each DELETE independently of boot', async () => {
      await withStatefulMode(async () => {
        const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => {});
        const times = ['2026-01-01T01:00:00.000Z', '2026-01-01T02:00:00.000Z'];
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(mockContext.timestamp) });
        try {
          const { app } = await buildApp();
          for (const time of times) {
            vi.setSystemTime(new Date(time));
            const response = await app.request(ENDPOINT, {
              method: 'DELETE',
              headers: { origin: ORIGIN },
            });
            expect(response.status).toBe(400);
          }
        } finally {
          vi.useRealTimers();
        }
        const contexts = warnSpy.mock.calls
          .filter(([msg]) => msg === 'DELETE request without session ID')
          .map(([, ctx]) => ctx);
        expect(contexts.map((ctx) => ctx?.timestamp)).toEqual(times);
        const ids = contexts.map((ctx) => ctx?.requestId);
        expect(ids).toEqual([expect.stringMatching(/.+/), expect.stringMatching(/.+/)]);
        expect(ids).not.toContain(mockContext.requestId);
        expect(ids[0]).not.toBe(ids[1]);
      });
    });
  });
});
