/**
 * @fileoverview Black-box coverage for a full canvas pool over HTTP (#253): an
 * unauthenticated server evicts a canvas idle for 10 minutes whether the
 * request rides a session, a stateless POST, or the 2026-07-28 revision, a
 * spill refused a canvas still answers with its preview, and an authenticated
 * tenant is refused as it fills its own pool.
 * @module tests/integration/canvas-capacity.int.test
 */
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  generateTestJwt,
  initializeBody,
  jsonrpc,
  MCP_HEADERS,
  parseSSEEvents,
} from '../helpers/http-helpers.js';
import { type ServerHandle, startServerFromEntrypoint } from '../helpers/server-process.js';

const FIXTURE = resolve(process.cwd(), 'tests/fixtures/canvas-capacity-server.js');
const JWT_SECRET = 'canvas-capacity-fixture-secret-0123456789';
const REFUSED = { error: { data: { reason: 'canvas_capacity_exhausted' } } };

type CallTool = (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

describe('canvas capacity over HTTP (#253)', () => {
  let server: ServerHandle | undefined;

  afterEach(async () => {
    await server?.kill();
    server = undefined;
  });

  /** Start a server with room for two canvases, and return a caller for its tools. */
  async function start(
    env: Record<string, string>,
    { modern = false, headers = {} }: { modern?: boolean; headers?: Record<string, string> } = {},
  ): Promise<CallTool> {
    server = await startServerFromEntrypoint(FIXTURE, 'http', {
      CANVAS_MAX_CANVASES_PER_TENANT: '2',
      CANVAS_PROVIDER_TYPE: 'duckdb',
      ...env,
    });
    const endpoint = `http://127.0.0.1:${server.port}/mcp`;
    const base: Record<string, string> = { ...MCP_HEADERS, ...headers };
    if (modern) {
      base['MCP-Protocol-Version'] = '2026-07-28';
      base['Mcp-Method'] = 'tools/call';
    } else {
      const initialized = await fetch(endpoint, {
        body: initializeBody(),
        headers: base,
        method: 'POST',
      });
      await initialized.text();
      const sessionId = initialized.headers.get('mcp-session-id');
      expect(Boolean(sessionId)).toBe(env.MCP_SESSION_MODE === 'stateful');
      if (sessionId) base['Mcp-Session-Id'] = sessionId;
      base['MCP-Protocol-Version'] = '2025-06-18';
    }
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'canvas-capacity', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };

    let id = 1;
    return async (name, args = {}) => {
      id += 1;
      const response = await fetch(endpoint, {
        body: jsonrpc(id, 'tools/call', { name, arguments: args, ...(modern && { _meta: meta }) }),
        headers: { ...base, ...(modern && { 'Mcp-Name': name }) },
        method: 'POST',
      });
      const text = await response.text();
      const message = JSON.parse(parseSSEEvents(text).at(-1)?.data ?? text) as {
        result?: { structuredContent?: Record<string, unknown> };
      };
      if (!message.result?.structuredContent) throw new Error(`No tool result: ${text}`);
      return message.result.structuredContent;
    };
  }

  it.each([
    { label: 'stateful', env: { MCP_SESSION_MODE: 'stateful' }, modern: false },
    { label: 'stateless', env: { MCP_SESSION_MODE: 'stateless' }, modern: false },
    { label: '2026-07-28', env: {}, modern: true },
  ])('evicts the canvas idle for 10 minutes on $label requests', async ({ env, modern }) => {
    const call = await start({ MCP_AUTH_MODE: 'none', ...env }, { modern });
    const { canvasId } = await call('canvas_mint');
    await call('canvas_mint');

    expect(await call('canvas_mint')).toMatchObject(REFUSED);
    expect(await call('canvas_spill')).toEqual({
      previewRows: [{ a: 1 }],
      spilled: false,
      truncated: true,
    });

    await call('clock_advance', { minutes: 9 });
    expect(await call('canvas_mint')).toMatchObject(REFUSED);

    await call('clock_advance', { minutes: 2 });
    expect(await call('canvas_mint')).toEqual({ canvasId: expect.any(String) });
    expect(await call('canvas_use', { canvasId })).toMatchObject({
      error: { data: { reason: 'canvas_not_found' } },
    });
  });

  it('refuses an authenticated tenant at its cap, and keeps its canvases', async () => {
    const token = generateTestJwt(
      { sub: 'user', client_id: 'client', tid: 'tenant-1', scp: ['canvas'] },
      JWT_SECRET,
      86_400, // outlives the minutes the fixture's clock moves
    );
    const call = await start(
      {
        MCP_AUTH_MODE: 'jwt',
        MCP_AUTH_SECRET_KEY: JWT_SECRET,
        MCP_SESSION_MODE: 'stateless',
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const { canvasId } = await call('canvas_mint');
    await call('canvas_mint');

    await call('clock_advance', { minutes: 60 });
    expect(await call('canvas_mint')).toMatchObject(REFUSED);
    expect(await call('canvas_use', { canvasId })).toEqual({ canvasId });
  });
});
