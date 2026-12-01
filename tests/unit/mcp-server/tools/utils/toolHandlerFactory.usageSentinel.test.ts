/**
 * @fileoverview The privacy proof for usage reports (#906), end to end: real
 * tool calls through the handler factory and the real measurement hooks, the
 * real recorder, and the real reporter, sending to a stubbed `fetch`. Sentinel
 * strings ride in every place a call can carry caller or upstream text —
 * argument values, `z.record()` keys, `.catchall()` keys, unknown keys, error
 * messages and data, an undeclared reason, and an upstream URL — and none of
 * them may reach the serialized report. The report must still count every
 * call, so a recorder that records nothing cannot pass.
 * @module tests/mcp-server/tools/utils/toolHandlerFactory.usageSentinel.test
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { resolveAppRoot } from '@/config/appRoot.js';
import { createUsageReporter } from '@/core/usageReporting/usageReporter.js';
import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  createToolHandler,
  type HandlerServices,
} from '@/mcp-server/tools/utils/toolHandlerFactory.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { httpErrorFromResponse } from '@/utils/network/httpError.js';
import { makeServerContext } from '../../../../helpers/server-context.js';

/** Every sentinel, lower-cased: an upstream host is lower-cased on its way into a URL. */
const SENTINELS = [
  'sentinel_arg_value',
  'sentinel_rejected_value',
  'sentinelrecordkey',
  'sentinel_bad_record_key',
  'sentinel_catchall_key',
  'sentinel_unknown_key',
  'sentinel_nested_unknown',
  'sentinel_error_message',
  'sentinel_mcp_message',
  'sentinel_undeclared_reason',
  'sentinel_error_data',
  'sentinel-upstream-host',
  'sentinel_upstream_path',
  'sentinel_upstream_query',
  'sentinel_upstream_body',
];

const services: HandlerServices = {
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    crit: vi.fn(),
    emerg: vi.fn(),
  } as never,
  storage: {} as never,
};

/** A 503 the upstream answered from a URL and body that carry sentinels. */
function upstreamFailure(): Response {
  const response = new Response('SENTINEL_UPSTREAM_BODY', { status: 503 });
  Object.defineProperty(response, 'url', {
    value:
      'https://SENTINEL-UPSTREAM-HOST.example/SENTINEL_UPSTREAM_PATH?SENTINEL_UPSTREAM_QUERY=1',
  });
  return response;
}

const sentinelTool = tool('sentinel_tool', {
  description: 'Succeeds or fails the way it is told to.',
  input: z.object({
    query: z.string().describe('Echoed, or repeated in the failure.'),
    mode: z.enum(['ok', 'throw', 'mcp', 'upstream']).describe('How the call ends.'),
    meta: z
      .record(z.string().regex(/^[a-z_]+$/), z.number())
      .optional()
      .describe('Dynamic keys.'),
    extra: z
      .object({ fixed: z.string().optional().describe('A declared key.') })
      .catchall(z.number())
      .optional()
      .describe('A declared key plus typed extras.'),
    opts: z
      .object({ limit: z.number().optional().describe('A limit.') })
      .strict()
      .optional()
      .describe('Strict options.'),
  }),
  output: z.object({ echoed: z.string().describe('The query.') }),
  errors: [
    {
      reason: 'declared_failure',
      code: JsonRpcErrorCode.NotFound,
      when: 'Never raised here.',
      recovery: 'Nothing to do for this test failure.',
    },
  ],
  handler: async ({ query, mode }) => {
    if (mode === 'throw') throw new Error(`SENTINEL_ERROR_MESSAGE ${query}`);
    if (mode === 'mcp') {
      throw new McpError(JsonRpcErrorCode.InvalidRequest, `SENTINEL_MCP_MESSAGE ${query}`, {
        reason: 'SENTINEL_UNDECLARED_REASON',
        detail: 'SENTINEL_ERROR_DATA',
      });
    }
    if (mode === 'upstream')
      throw await httpErrorFromResponse(upstreamFailure(), { includeUrl: true });
    return { echoed: query };
  },
});

/** Every call the proof makes, each carrying sentinels where a caller or upstream could put text. */
const CALLS: Array<Record<string, unknown>> = [
  { query: 'SENTINEL_ARG_VALUE', mode: 'ok' },
  { query: 'SENTINEL_ARG_VALUE', mode: 'throw' },
  { query: 'SENTINEL_ARG_VALUE', mode: 'mcp' },
  { query: 'SENTINEL_ARG_VALUE', mode: 'upstream' },
  { query: 'SENTINEL_REJECTED_VALUE', mode: 'SENTINEL_REJECTED_VALUE' },
  { query: 'q', mode: 'ok', meta: { sentinelrecordkey: 'not a number' } },
  { query: 'q', mode: 'ok', meta: { SENTINEL_BAD_RECORD_KEY: 1 } },
  { query: 'q', mode: 'ok', extra: { SENTINEL_CATCHALL_KEY: 'not a number' } },
  { query: 'q', mode: 'ok', SENTINEL_UNKNOWN_KEY: 'SENTINEL_ARG_VALUE' },
  { query: 'q', mode: 'ok', opts: { SENTINEL_NESTED_UNKNOWN: 1 } },
];

describe('usage reports carry no caller or upstream text (#906)', () => {
  let installIdDir: string;
  const sent: string[] = [];
  const fetchStub = vi.fn(async (_url: URL | string | Request, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(null, { status: 204 });
  });

  beforeEach(() => {
    sent.length = 0;
    fetchStub.mockClear();
    installIdDir = mkdtempSync(join(tmpdir(), 'mcp-usage-sentinel-'));
  });

  afterEach(() => {
    rmSync(installIdDir, { recursive: true, force: true });
  });

  it('sends a report counting every call, with no sentinel anywhere in it', async () => {
    const appRootDir = resolveAppRoot()?.dir;
    if (!appRootDir) throw new Error('no application root');
    const reporter = createUsageReporter({
      endpoint: new URL('https://usage.example.com/v1/reports'),
      server: { name: 'sentinel-server', version: '1.0.0' },
      transport: 'stdio',
      appRootDir,
      fetch: fetchStub as typeof fetch,
      installIdDir,
    });
    const handler = createToolHandler(
      sentinelTool as AnyToolDefinition,
      { ...services, usageRecorder: reporter.recorder },
      {},
    );

    const results: CallToolResult[] = [];
    for (const args of CALLS) {
      results.push((await handler(args, makeServerContext())) as CallToolResult);
    }
    await reporter.flush(1_500);

    // The calls really failed with the text the proof is looking for.
    expect(results.filter((result) => result.isError)).toHaveLength(CALLS.length - 1);
    expect(JSON.stringify(results)).toContain('SENTINEL_ERROR_MESSAGE');

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [body] = sent as [string];
    const report = JSON.parse(body);
    expect(report.tools).toEqual([
      expect.objectContaining({ name: 'sentinel_tool', ok: 1, failed: CALLS.length - 1 }),
    ]);
    expect(report.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'undeclared', code: JsonRpcErrorCode.InvalidRequest }),
        expect.objectContaining({ upstreamStatus: 503 }),
        expect.objectContaining({ fieldPath: ['meta', '{}'] }),
        expect.objectContaining({ fieldPath: ['extra', '{}'] }),
      ]),
    );

    const lowered = body.toLowerCase();
    for (const sentinel of SENTINELS) expect(lowered).not.toContain(sentinel);
  });
});
