/**
 * @fileoverview Shared fixtures for the usage-reporting tests: a tool whose
 * input schema has every key kind a field path walks (declared, array,
 * record, typed catchall, strict root), the framework's real argument
 * rejection for it, and the sentinel scenario — every failure shape that
 * carries caller- or upstream-controlled text — that the privacy tests assert
 * never reaches a report.
 * @module tests/unit/core/usageReporting/usageFixtures
 */
import { z } from 'zod';

import type { ToolCallRecord, UsageRecorder } from '@/core/usageReporting/usageRecorder.js';
import { parseToolArguments } from '@/mcp-server/tools/utils/arguments/parseToolArguments.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';

export const searchTool = tool('usage_search', {
  description: 'Searches.',
  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'Nothing matched.',
      recovery: 'Broaden the query and try again.',
    },
  ],
  input: z.object({
    query: z.string().describe('Search query.'),
    filters: z
      .array(z.object({ value: z.number().describe('Filter value.') }))
      .optional()
      .describe('Filters.'),
    meta: z
      .record(z.string(), z.object({ n: z.number().describe('A count.') }))
      .optional()
      .describe('Metadata by key.'),
    extra: z
      .object({ fixed: z.string().optional().describe('A fixed field.') })
      .catchall(z.number())
      .optional()
      .describe('Extra numbers by key.'),
  }),
  output: z.object({ hits: z.array(z.string()).describe('Hits.') }),
  handler: () => ({ hits: [] }),
});

/** The `-32602` rejection the framework throws for `args`. */
export function argumentRejectionFor(args: unknown): McpError {
  try {
    parseToolArguments(searchTool, args);
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('expected the arguments to be rejected');
}

/** A call that settled `ok` or `input_required`. */
type SettledCall = Extract<ToolCallRecord, { settled: 'ok' | 'input_required' }>;
/** A call that settled in `error`. */
type FailedCall = Extract<ToolCallRecord, { settled: 'error' }>;

/** What every recorded call of {@link searchTool} carries. */
const searchCall = {
  tool: searchTool.name,
  durationMs: 5,
  declaredReasons: (searchTool.errors ?? []).map((entry) => entry.reason),
  inputSchema: searchTool.input,
};

/** One call of {@link searchTool} that settled `ok`, or as `overrides` says. */
export function callOf(overrides: Partial<SettledCall> = {}): SettledCall {
  return { ...searchCall, settled: 'ok', ...overrides };
}

/** One failed call of {@link searchTool}; `code` is any JSON-RPC code, SDK codes included. */
export function failedCall(
  error: unknown,
  code: number,
  overrides: Partial<FailedCall> = {},
): FailedCall {
  return { ...searchCall, settled: 'error', error, code, ...overrides };
}

/**
 * The token every sentinel carries, in the casing and spacing each channel
 * allows; a report leaks a sentinel when its serialized text holds the token
 * in any casing.
 */
export const SENTINEL = 'zqxsentinel';

/**
 * Records, on `recorder`, a failed call through every channel caller- or
 * upstream-controlled text reaches a thrown value by: argument values,
 * `z.record()` keys, `.catchall()` keys, unknown keys, error messages and
 * names (a frame-shaped line naming a real app file included), an upstream
 * URL, an undeclared `data.reason`, `data` fields the report never reads, and
 * an own `constructor` field copied from parsed JSON. `appFile` is a file
 * under the recorder's application root, so an injected frame line naming it
 * would qualify if the message were parsed as frames.
 */
export function recordSentinelCalls(recorder: UsageRecorder, appFile: string): void {
  const value = `${SENTINEL}_value`;
  const rejections = [
    { query: 42, filters: [{ value }] },
    { query: 'q', meta: { [`${SENTINEL}_RECKEY`]: { n: value } } },
    { query: 'q', extra: { [`${SENTINEL}_catch`]: value } },
    { query: 'q', [`${SENTINEL}_unknown`]: value, filters: value },
    { [`${SENTINEL}_only`]: value },
  ];
  for (const args of rejections) {
    recorder.record(failedCall(argumentRejectionFor(args), JsonRpcErrorCode.InvalidParams));
  }

  const injectedFrame = `\n    at ${SENTINEL}_fn (${appFile}:1:1)`;
  const upstream = `https://${SENTINEL}-host.example/path?key=${SENTINEL}_key`;

  const plain = new Error(`lookup failed for ${value} at ${upstream}${injectedFrame}`);
  recorder.record(failedCall(plain, JsonRpcErrorCode.InternalError));

  const renamed = new TypeError(`${value}${injectedFrame}`);
  renamed.name = `${SENTINEL}_Name${injectedFrame}`;
  recorder.record(failedCall(renamed, JsonRpcErrorCode.InternalError));

  const upstreamFailure = new McpError(
    JsonRpcErrorCode.ServiceUnavailable,
    `Upstream ${upstream} answered 503 for ${value}`,
    {
      status: 503,
      url: upstream,
      body: `${SENTINEL}_body`,
      reason: `${SENTINEL}_reason`,
      recovery: { hint: `${SENTINEL}_hint` },
    },
  );
  recorder.record(failedCall(upstreamFailure, JsonRpcErrorCode.ServiceUnavailable));

  const statusText = new McpError(JsonRpcErrorCode.NotFound, value, {
    status: `${SENTINEL}_status`,
    reason: 'no_match',
  });
  recorder.record(failedCall(statusText, JsonRpcErrorCode.NotFound));

  const copied = Object.assign(new Error(value), {
    constructor: { name: `${SENTINEL}_Ctor` },
    code: `${SENTINEL}_code`,
  });
  recorder.record(failedCall(copied, JsonRpcErrorCode.InternalError));

  const capability = new McpError(JsonRpcErrorCode.InvalidRequest, value, {
    reason: 'client_capability_missing',
    issues: [{ code: 'custom', path: [`${SENTINEL}_path`] }],
  });
  recorder.record(failedCall(capability, JsonRpcErrorCode.InvalidRequest));
}

/** The sentinel occurrences in `text`, in any casing. */
export function sentinelsIn(text: string): string[] {
  return text.toLowerCase().match(new RegExp(`[^"]*${SENTINEL}[^"]*`, 'g')) ?? [];
}
