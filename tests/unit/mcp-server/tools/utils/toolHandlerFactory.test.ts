/**
 * @fileoverview Tests for createToolHandler — the production handler factory
 * for all `tool()` builder definitions. Verifies the full plumbing chain:
 * input validation, context creation, auth checking, error classification,
 * response formatting, and capability wrapping.
 * @module tests/mcp-server/tools/utils/toolHandlerFactory.test
 */

import type {
  CallToolResult,
  ClientCapabilities,
  ContentBlock,
} from '@modelcontextprotocol/server';
import {
  inputRequired,
  ProtocolError,
  ResourceNotFoundError,
  SdkError,
  SdkErrorCode,
  UrlElicitationRequiredError,
} from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { readCommonMark } from '../../../../helpers/commonmark.js';
import { CPU_COST_TIMEOUT_MS, cpuMsAsync, expectLinearCost } from '../../../../helpers/cpu-time.js';
import type { ServerContextOverrides } from '../../../../helpers/server-context.js';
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

vi.mock('@/utils/internal/performance.js', () => ({
  // Passes the span-bound context through, as the real implementation does —
  // the handler factory builds its `ctx` from that argument. The second
  // argument designates the payload the output-size metrics measure; this stub
  // records nothing.
  measureToolExecution: vi.fn(
    (
      fn: (spanContext: unknown, recordOutput: (payload: unknown) => void) => unknown,
      context: unknown,
    ) => fn(context, () => {}),
  ),
  recordToolRejection: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { type ClientCapabilityView, createRequestStateSealer } from '@/mcp-server/inputRequired.js';
import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  createToolHandler,
  type HandlerServices,
  type NotifierSources,
} from '@/mcp-server/tools/utils/toolHandlerFactory.js';
import {
  advertisedOutputSchema,
  effectiveOutputSchema,
} from '@/mcp-server/tools/utils/toolOutputSchema.js';
import { buildToolErrorResult } from '@/mcp-server/tools/utils/toolResult.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import { measureToolExecution } from '@/utils/internal/performance.js';
import { TOOL_FAILURE_PAYLOAD_MESSAGE_PREFIX } from '@/utils/internal/telemetryMessages.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { createPacer } from '@/utils/network/pacer.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** What `createToolHandler` resolves with: a tool result, or `input_required`. */
type HandlerResult = Awaited<ReturnType<ReturnType<typeof createToolHandler>>>;

/**
 * First `content[]` block of a completed tool result. Narrows off the
 * `input_required` branch of the union, which carries no `content`.
 */
function firstBlock(result: HandlerResult): ContentBlock {
  return (result as CallToolResult).content![0]!;
}

/**
 * The request id the mocked `createRequestContext` hands every call, which the
 * factory sets as `data.requestId` and closes the `content[]` text with (#576).
 */
const REQUEST_ID = 'test-req-id';

/** The error envelope a failed call put on `structuredContent`. */
function envelope(result: HandlerResult): {
  code: number;
  data?: {
    issues?: unknown[];
    reason?: string;
    recovery?: { hint?: string };
    requestId?: string;
  };
  message: string;
} {
  return ((result as CallToolResult).structuredContent as { error: ReturnType<typeof envelope> })
    .error;
}

/**
 * A `ctx.mcpReq.log` sink typed with the SDK's real signature, so the
 * `toHaveBeenCalledWith(level, data)` assertions are arity-checked.
 */
function makeWireLog(
  impl: NonNullable<ServerContextOverrides['log']> = async () => {},
): ReturnType<typeof vi.fn<NonNullable<ServerContextOverrides['log']>>> {
  return vi.fn(impl);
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createToolHandler', () => {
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
    it('should validate input, call handler with Context, and return formatted response', async () => {
      let capturedCtx: any;

      const def = tool('echo_tool', {
        description: 'Echoes input.',
        input: z.object({ message: z.string().describe('msg') }),
        output: z.object({ echo: z.string().describe('echo') }),
        async handler(input, ctx) {
          capturedCtx = ctx;
          return { echo: input.message };
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({ message: 'hello' }, makeServerContext());

      // Response structure
      expect(result.structuredContent).toEqual({ echo: 'hello' });
      expect(result.content).toHaveLength(1);
      expect(firstBlock(result).type).toBe('text');
      expect(result.isError).toBeUndefined();

      // Context was created with correct fields
      expect(capturedCtx).toBeDefined();
      expect(capturedCtx.requestId).toBe('test-req-id');
      expect(typeof capturedCtx.log.info).toBe('function');
      expect(typeof capturedCtx.state.get).toBe('function');
      expect(capturedCtx.signal).toBeDefined();
    });

    it('should use custom format function when provided', async () => {
      const def = tool('formatted_tool', {
        description: 'Returns custom format.',
        input: z.object({ n: z.number().describe('num') }),
        output: z.object({ doubled: z.number().describe('result') }),
        handler: (input) => ({ doubled: input.n * 2 }),
        format: (result) => [{ type: 'text', text: `Result: ${result.doubled}` }],
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({ n: 5 }, makeServerContext());

      expect((firstBlock(result) as { text: string }).text).toBe('Result: 10');
    });

    it('should default to JSON stringify when no format is provided', async () => {
      const def = tool('json_tool', {
        description: 'Returns JSON.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => ({ ok: true }),
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      const text = (firstBlock(result) as { text: string }).text;
      expect(JSON.parse(text)).toEqual({ ok: true });
    });

    it.each([
      [
        'Error',
        () => {
          throw new Error('formatter error');
        },
        'formatter error',
      ],
      [
        'non-Error',
        () => {
          throw 'formatter string';
        },
        'formatter string',
      ],
    ])('should classify %s formatter failures as tool errors', async (_kind, format, message) => {
      const def = tool('bad_formatter_tool', {
        description: 'Formatter failure.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => ({ ok: true }),
        format,
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { message: `Output formatting failed: ${message}` },
      });
    });
  });

  // -----------------------------------------------------------------------
  // Input validation
  // -----------------------------------------------------------------------

  describe('Input validation', () => {
    it('should not call handler when input validation fails', async () => {
      const handlerFn = vi.fn(() => ({ ok: true }));
      const def = tool('guarded_tool', {
        description: 'Guarded.',
        input: z.object({ required: z.string().describe('r') }),
        output: z.object({ ok: z.boolean() }),
        handler: handlerFn,
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({} as any, makeServerContext());

      expect(handlerFn).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Argument-rejection rendering (#378, #417, #445)
  // -----------------------------------------------------------------------

  describe('argument-rejection rendering (#378, #417, #445)', () => {
    const ok = z.object({ ok: z.boolean().describe('ok') });
    const pass = () => ({ ok: true });

    const facet = tool('facet_tool', {
      description: 'Reads one system facet.',
      input: z.object({ what: z.enum(['os', 'cpu', 'memory']).describe('Facet.') }),
      output: ok,
      handler: pass,
    });

    const nestedFacet = tool('nested_facet_tool', {
      description: 'Reads a nested facet.',
      input: z.object({
        outer: z.object({ inner: z.enum(['a', 'b']).describe('Inner facet.') }).describe('Outer.'),
      }),
      output: ok,
      handler: pass,
    });

    const literalTool = tool('literal_tool', {
      description: 'Requires a fixed literal.',
      input: z.object({ k: z.literal('fixed').describe('The only accepted value.') }),
      output: ok,
      handler: pass,
    });

    const optionalCourt = tool('optional_court_tool', {
      description: 'Optional blank-or-enum court filter.',
      input: z.object({
        court: z
          .union([z.literal(''), z.enum(['CJEU', 'GC'])])
          .optional()
          .describe('Court, or blank for any.'),
      }),
      output: ok,
      handler: pass,
    });

    const requiredCourt = tool('required_court_tool', {
      description: 'Required blank-or-enum court filter.',
      input: z.object({
        court: z.union([z.literal(''), z.enum(['CJEU', 'GC'])]).describe('Court, or blank.'),
      }),
      output: ok,
      handler: pass,
    });

    const threeBranch = tool('three_branch_tool', {
      description: 'Blank, enum, or integer.',
      input: z.object({
        v: z.union([z.literal(''), z.enum(['a', 'b']), z.number().int()]).describe('Value.'),
      }),
      output: ok,
      handler: pass,
    });

    const singleValueBranches = tool('single_value_union_tool', {
      description: 'Blank or a one-value enum — every branch is single-valued.',
      input: z.object({ v: z.union([z.literal(''), z.enum(['only'])]).describe('Value.') }),
      output: ok,
      handler: pass,
    });

    const regexUnion = tool('regex_union_tool', {
      description: 'Blank or an ECLI identifier.',
      input: z.object({
        e: z
          .union([z.literal(''), z.string().regex(/^ECLI:/, 'Must start with ECLI:')])
          .describe('ECLI, or blank.'),
      }),
      output: ok,
      handler: pass,
    });

    const search = tool('search_tool', {
      description: 'Searches.',
      input: z.object({
        query: z.string().min(1).describe('Search query.'),
        limit: z.number().optional().describe('Maximum results.'),
      }),
      output: ok,
      handler: pass,
    });

    const point = tool('point_tool', {
      description: 'Takes a coordinate.',
      input: z.object({
        lat: z.number().describe('Latitude.'),
        lon: z.number().describe('Longitude.'),
      }),
      output: ok,
      handler: pass,
    });

    const unionRoot = tool('union_root_tool', {
      description: 'Looks a record up by exactly one key.',
      input: z.discriminatedUnion('mode', [
        z.object({
          mode: z.literal('byId').describe('By ID.'),
          id: z.string().describe('Record ID.'),
        }),
        z.object({
          mode: z.literal('byName').describe('By name.'),
          name: z.string().describe('Name.'),
        }),
      ]),
      output: ok,
      handler: pass,
    });

    const catchallRoot = tool('catchall_root_tool', {
      description: 'Open root validating unknown keys against a catchall.',
      input: z.object({ a: z.string().describe('A.') }).catchall(z.number()),
      output: ok,
      handler: pass,
    });

    const passthroughRoot = tool('passthrough_root_tool', {
      description: 'Open root accepting unknown keys outright.',
      input: z.object({ a: z.string().describe('A.') }).passthrough(),
      output: ok,
      handler: pass,
    });

    const objUnion = tool('obj_union_tool', {
      description: 'Two-object union.',
      input: z.object({
        spec: z
          .union([
            z.object({ kind: z.enum(['x', 'y']).describe('Kind.'), n: z.number().describe('N.') }),
            z.object({ other: z.string().describe('Other.') }),
          ])
          .describe('Spec.'),
      }),
      output: ok,
      handler: pass,
    });

    const mixedUnion = tool('mixed_union_tool', {
      description: 'A scalar branch beside an object branch.',
      input: z.object({
        spec: z
          .union([
            z.enum(['x', 'y']).describe('A bare choice.'),
            z.object({ other: z.string().describe('Other.') }),
          ])
          .describe('Spec.'),
      }),
      output: ok,
      handler: pass,
    });

    const nestedBranchUnion = tool('nested_branch_union_tool', {
      description: 'A union branch whose issue sits two segments deep.',
      input: z.object({
        spec: z
          .union([
            z.object({
              inner: z.object({ deep: z.number().describe('Deep.') }).describe('Inner.'),
            }),
            z.object({ other: z.string().describe('Other.') }),
          ])
          .describe('Spec.'),
      }),
      output: ok,
      handler: pass,
    });

    const dupUnion = tool('dup_union_tool', {
      description: 'Two branches, same message, different field.',
      input: z.object({
        spec: z
          .union([
            z.object({ a: z.number().describe('A.') }),
            z.object({ b: z.number().describe('B.') }),
          ])
          .describe('Spec.'),
      }),
      output: ok,
      handler: pass,
    });

    const sameLineUnion = tool('same_line_union_tool', {
      description: 'Two branches whose rendered line is identical once the path is included.',
      input: z.object({
        spec: z
          .union([
            z.object({ a: z.number().describe('A.') }),
            z.object({ a: z.number().min(2).describe('A, at least two.') }),
          ])
          .describe('Spec.'),
      }),
      output: ok,
      handler: pass,
    });

    /** Drives a definition through the production factory with raw arguments. */
    async function reject(def: unknown, args: Record<string, unknown>) {
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return await handler(args, makeServerContext());
    }

    /** The rendered detail — everything after the `Invalid arguments` preamble. */
    function detail(result: HandlerResult, toolName: string): string {
      return envelope(result).message.replace(
        `Input validation error: Invalid arguments for tool ${toolName}: `,
        '',
      );
    }

    function hint(result: HandlerResult): string | undefined {
      return envelope(result).data?.recovery?.hint;
    }

    // ---------------------------------------------------------------------
    // Characterization — rendering that must not move
    // ---------------------------------------------------------------------

    describe('rendering that must not move', () => {
      it('keeps a missing required non-enum field on the Zod invalid_type sentence', async () => {
        const result = await reject(search, {});

        expect(detail(result, 'search_tool')).toBe(
          'query: Invalid input: expected string, received undefined',
        );
      });

      it('keeps the unrecognized-key diagnostic as the first line', async () => {
        const result = await reject(search, { query: 'ok', salt: true });

        expect(envelope(result).message).toBe(
          'Input validation error: Invalid arguments for tool search_tool: Unrecognized key: "salt"',
        );
      });

      it('joins several issues with a comma, one `path: message` each', async () => {
        const result = await reject(point, { lat: 'x', lon: 'y' });

        expect(detail(result, 'point_tool')).toBe(
          'lat: Invalid input: expected number, received string, ' +
            'lon: Invalid input: expected number, received string',
        );
      });

      it('keeps a failed constraint on its own Zod message', async () => {
        const result = await reject(search, { query: '' });

        expect(detail(result, 'search_tool')).toBe(
          'query: Too small: expected string to have >=1 characters',
        );
      });

      it('keeps the discriminator sentence for a union root', async () => {
        const result = await reject(unionRoot, { mode: 'byEmail' });

        expect(detail(result, 'union_root_tool')).toBe(
          "mode: Invalid discriminator value. Expected 'byId' | 'byName'",
        );
      });

      it('keeps a catchall root on the unknown key’s own invalid_type sentence', async () => {
        const result = await reject(catchallRoot, { a: 'x', extra: 'not-a-number' });

        expect(detail(result, 'catchall_root_tool')).toBe(
          'extra: Invalid input: expected number, received string',
        );
      });

      it('accepts an unknown key outright on a passthrough root', async () => {
        const result = await reject(passthroughRoot, { a: 'x', extra: 'anything' });

        expect((result as CallToolResult).isError).toBeUndefined();
      });

      it('keeps a union branch that already reports specifically', async () => {
        // Exactly one branch matched the base type and failed only a check, so
        // Zod returns that branch's issues directly — never `Invalid input`.
        const result = await reject(regexUnion, { e: 'abc' });

        expect(detail(result, 'regex_union_tool')).toBe('e: Must start with ECLI:');
      });
    });

    // ---------------------------------------------------------------------
    // #378 — missing renders as missing, not as a wrong choice
    // ---------------------------------------------------------------------

    describe('missing vs. wrong rendering (#378)', () => {
      it('renders an omitted required enum as missing, keeping the expected set', async () => {
        const result = await reject(facet, {});

        expect(detail(result, 'facet_tool')).toBe(
          'what: Missing required field. Expected one of "os"|"cpu"|"memory"',
        );
      });

      it('keeps the invalid-option sentence for a value outside the set', async () => {
        const result = await reject(facet, { what: 'bogus' });

        expect(detail(result, 'facet_tool')).toBe(
          'what: Invalid option: expected one of "os"|"cpu"|"memory"',
        );
      });

      it('treats an explicit null as present with a wrong value', async () => {
        const result = await reject(facet, { what: null });

        expect(detail(result, 'facet_tool')).toBe(
          'what: Invalid option: expected one of "os"|"cpu"|"memory"',
        );
      });

      it('resolves absence along a nested path', async () => {
        const missing = await reject(nestedFacet, { outer: {} });
        const wrong = await reject(nestedFacet, { outer: { inner: 'z' } });

        expect(detail(missing, 'nested_facet_tool')).toBe(
          'outer.inner: Missing required field. Expected one of "a"|"b"',
        );
        expect(detail(wrong, 'nested_facet_tool')).toBe(
          'outer.inner: Invalid option: expected one of "a"|"b"',
        );
      });

      it('renders a single accepted value without the "one of" phrasing', async () => {
        const result = await reject(literalTool, {});

        expect(detail(result, 'literal_tool')).toBe('k: Missing required field. Expected "fixed"');
      });
    });

    // ---------------------------------------------------------------------
    // #417 — a union renders its branch message, not the placeholder
    // ---------------------------------------------------------------------

    describe('union branch rendering (#417)', () => {
      it('renders the enum branch rather than the union placeholder', async () => {
        const result = await reject(optionalCourt, { court: 'bogus' });

        expect(detail(result, 'optional_court_tool')).toBe(
          'court: Invalid option: expected one of "CJEU"|"GC"',
        );
      });

      it('joins the remaining branches of a three-branch union with " or "', async () => {
        const result = await reject(threeBranch, { v: true });

        expect(detail(result, 'three_branch_tool')).toBe(
          'v: Invalid option: expected one of "a"|"b" or ' +
            'Invalid input: expected number, received boolean',
        );
      });

      it('names every accepted value when every branch is filtered out', async () => {
        const result = await reject(singleValueBranches, { v: 'bogus' });

        expect(detail(result, 'single_value_union_tool')).toBe(
          'v: Invalid option: expected one of ""|"only"',
        );
        expect(hint(result)).toBe('v: Invalid option: expected one of ""|"only"');
      });

      describe('when every branch fails on one literal', () => {
        const Tagged = z
          .union([
            z.object({ kind: z.literal('a').describe('Kind.'), id: z.string().describe('ID.') }),
            z.object({ kind: z.literal('b').describe('Kind.') }),
          ])
          .describe('Target.');
        const tagOnly = tool('tag_only_union_tool', {
          description: 'Literal-tagged object branches, alone, in a list, and one-or-many.',
          input: z.object({
            target: Tagged.optional(),
            targets: z.array(Tagged).optional().describe('Targets.'),
            listOrId: z
              .union([z.array(Tagged), z.string()])
              .optional()
              .describe('Targets, or an ID.'),
            choice: z
              .union([z.literal('x'), z.literal('y')])
              .optional()
              .describe('x or y.'),
          }),
          output: ok,
          handler: pass,
        });
        const untagged = tool('untagged_literal_union_tool', {
          description: 'Object branches each holding a different literal field.',
          input: z.object({
            spec: z
              .union([
                z.object({ kind: z.literal('a').describe('Kind.') }),
                z.object({ type: z.literal('b').describe('Type.') }),
              ])
              .describe('Spec.'),
          }),
          output: ok,
          handler: pass,
        });
        const nestedTag = tool('nested_tag_union_tool', {
          description: 'A tagged union inside one branch of a two-branch union.',
          input: z.object({
            spec: z
              .union([
                z.object({ target: Tagged, n: z.number().describe('N.') }),
                z.object({ other: z.string().describe('Other.') }),
              ])
              .describe('Spec.'),
          }),
          output: ok,
          handler: pass,
        });

        it.each([
          [
            'a tag the caller sent wrong',
            { target: { kind: 'c', id: 'x' } },
            'target.kind: Invalid option: expected one of "a"|"b"',
            'target.kind: Invalid option: expected one of "a"|"b"',
          ],
          [
            'an omitted tag',
            { target: { id: 'x' } },
            'target.kind: Missing required field. Expected one of "a"|"b"',
            'Provide target.kind.',
          ],
          [
            'a list element',
            {
              targets: [
                { kind: 'a', id: 'x' },
                { kind: 'c', id: 'y' },
              ],
            },
            'targets.1.kind: Invalid option: expected one of "a"|"b"',
            'targets.1.kind: Invalid option: expected one of "a"|"b"',
          ],
          [
            'the surviving branch of a list-or-ID union',
            { listOrId: [{ kind: 'a', id: 'x' }, { id: 'y' }] },
            'listOrId.1.kind: Missing required field. Expected one of "a"|"b"',
            'Provide listOrId.1.kind.',
          ],
          [
            'a scalar union of literals',
            { choice: 'z' },
            'choice: Invalid option: expected one of "x"|"y"',
            'choice: Invalid option: expected one of "x"|"y"',
          ],
        ])('names every tag at its own path for %s', async (_label, args, line, expectedHint) => {
          const result = await reject(tagOnly, args);

          expect(detail(result, 'tag_only_union_tool')).toBe(line);
          expect(hint(result)).toBe(expectedHint);
          // A restatement-only hint is the message's text, so `content[]` drops its Recovery line.
          const text = ((result as CallToolResult).content[0] as { text: string }).text;
          // The `|` is escaped (#760); the rendered text reads the line back as sent.
          expect(readCommonMark(text)).toContain(line);
          expect(text.includes('Recovery:')).toBe(expectedHint !== line);
          expect(envelope(result).data?.issues).toEqual([
            expect.objectContaining({ code: 'invalid_union' }),
          ]);
        });

        it('renders every branch when the literals sit at different paths', async () => {
          const result = await reject(untagged, { spec: {} });

          expect(detail(result, 'untagged_literal_union_tool')).toBe(
            'spec: kind: Invalid input: expected "a" or type: Invalid input: expected "b"',
          );
        });

        it('names the tag inside a branch of a union that keeps two branches', async () => {
          const result = await reject(nestedTag, {
            spec: { target: { kind: 'c', id: 'x' }, n: 'x' },
          });

          expect(detail(result, 'nested_tag_union_tool')).toBe(
            'spec: target: kind: Invalid option: expected one of "a"|"b"; ' +
              'n: Invalid input: expected number, received string or ' +
              'other: Invalid input: expected string, received undefined',
          );
        });
      });

      describe('a branch whose only failure is a literal the caller left out', () => {
        const formatOrList = tool('format_or_list_tool', {
          description: 'A JSON query object, or a list of terms.',
          input: z.object({
            target: z
              .union([
                z.object({
                  format: z.enum(['json']).describe('Format.'),
                  q: z.string().describe('Query.'),
                }),
                z.array(z.string()),
              ])
              .describe('Target.'),
          }),
          output: ok,
          handler: pass,
        });
        const noted = tool('noted_tagged_tool', {
          description: 'Literal-tagged branches, one with a count and a note.',
          input: z.object({
            target: z
              .union([
                z.object({
                  kind: z.literal('a').describe('Kind.'),
                  n: z.number().describe('N.'),
                  note: z.string().optional().describe('Note.'),
                }),
                z.object({ kind: z.literal('b').describe('Kind.') }),
              ])
              .describe('Target.'),
          }),
          output: ok,
          handler: pass,
        });
        const tagged = tool('tagged_id_tool', {
          description: 'Literal-tagged branches, one with an ID.',
          input: z.object({
            target: z
              .union([
                z.object({
                  kind: z.literal('a').describe('Kind.'),
                  id: z.string().describe('ID.'),
                }),
                z.object({ kind: z.literal('b').describe('Kind.') }),
              ])
              .describe('Target.'),
          }),
          output: ok,
          handler: pass,
        });

        it.each([
          ['once a repair beside it held (#706)', { target: { q: 5 } }],
          ['with nothing else wrong', { target: { q: 'x' } }],
        ])('keeps the branch and asks for the field %s', async (_label, args) => {
          const result = await reject(formatOrList, args);

          expect(detail(result, 'format_or_list_tool')).toBe(
            'target.format: Missing required field. Expected "json"',
          );
          expect(hint(result)).toBe('Provide target.format.');
        });

        it('still drops a branch whose tag the caller sent another value for', async () => {
          // The note's repair holds; then every branch fails on the tag alone.
          const result = await reject(noted, { target: { kind: 'c', n: 5, note: 3 } });

          expect(detail(result, 'noted_tagged_tool')).toBe(
            'target.kind: Invalid option: expected one of "a"|"b"',
          );
          expect(hint(result)).toBe('target.kind: Invalid option: expected one of "a"|"b"');
        });

        it('keeps lifting the branch that fails on more than the omitted tag', async () => {
          const result = await reject(tagged, { target: { id: true } });

          expect(detail(result, 'tagged_id_tool')).toBe(
            'target.kind: Missing required field. Expected "a", ' +
              'target.id: Invalid input: expected string, received boolean',
          );
          expect(hint(result)).toBe(
            'Provide target.kind. Send target.id as a string, not a boolean.',
          );
        });
      });

      it('selects the branch first, then renders an omitted required union as missing', async () => {
        const omitted = await reject(requiredCourt, {});
        const wrong = await reject(requiredCourt, { court: 'bogus' });

        expect(detail(omitted, 'required_court_tool')).toBe(
          'court: Missing required field. Expected one of "CJEU"|"GC"',
        );
        expect(detail(wrong, 'required_court_tool')).toBe(
          'court: Invalid option: expected one of "CJEU"|"GC"',
        );
      });
    });

    // ---------------------------------------------------------------------
    // #447 — an object branch names the field its issue is about
    // ---------------------------------------------------------------------

    describe('union branch paths (#447)', () => {
      it('prefixes each branch issue with its own path, joining within a branch differently', async () => {
        const result = await reject(objUnion, { spec: {} });

        expect(detail(result, 'obj_union_tool')).toBe(
          'spec: kind: Invalid option: expected one of "x"|"y"; ' +
            'n: Invalid input: expected number, received undefined or ' +
            'other: Invalid input: expected string, received undefined',
        );
      });

      it('leaves a scalar branch unprefixed beside a prefixed object branch', async () => {
        const result = await reject(mixedUnion, { spec: {} });

        expect(detail(result, 'mixed_union_tool')).toBe(
          'spec: Invalid option: expected one of "x"|"y" or ' +
            'other: Invalid input: expected string, received undefined',
        );
      });

      it('renders every segment of a multi-segment branch path', async () => {
        const result = await reject(nestedBranchUnion, { spec: { inner: { deep: 'x' } } });

        expect(detail(result, 'nested_branch_union_tool')).toBe(
          'spec: inner.deep: Invalid input: expected number, received string or ' +
            'other: Invalid input: expected string, received undefined',
        );
      });

      it('keeps both alternatives when they differ only by the field they name', async () => {
        const result = await reject(dupUnion, { spec: {} });

        expect(detail(result, 'dup_union_tool')).toBe(
          'spec: a: Invalid input: expected number, received undefined or ' +
            'b: Invalid input: expected number, received undefined',
        );
      });

      it('still collapses two branches whose rendered line is identical with the path', async () => {
        const result = await reject(sameLineUnion, { spec: {} });

        expect(detail(result, 'same_line_union_tool')).toBe(
          'spec: a: Invalid input: expected number, received undefined',
        );
      });

      it('carries the prefixed text into data.recovery.hint, behind the field path (#493)', async () => {
        const result = await reject(objUnion, { spec: {} });

        expect(hint(result)).toBe(
          'spec: kind: Invalid option: expected one of "x"|"y"; ' +
            'n: Invalid input: expected number, received undefined or ' +
            'other: Invalid input: expected string, received undefined',
        );
      });

      it('leaves data.issues the raw nested Zod issues', async () => {
        const result = await reject(objUnion, { spec: {} });
        const issues = envelope(result).data?.issues as Array<{
          code: string;
          errors: Array<Array<{ path: string[] }>>;
        }>;

        expect(issues[0]?.code).toBe('invalid_union');
        expect(issues[0]?.errors[0]?.[0]?.path).toEqual(['kind']);
      });

      it('reports an omitted union field as a plain invalid_type at the outer path', async () => {
        const result = await reject(objUnion, {});

        expect(detail(result, 'obj_union_tool')).toBe(
          'spec: Invalid input: expected object, received undefined',
        );
      });
    });

    // ---------------------------------------------------------------------
    // #445 — reason + synthesized recovery hint
    // ---------------------------------------------------------------------

    describe('reason and recovery hint (#445)', () => {
      it.each([
        ['an unknown root key', search, { query: 'ok', salt: true }],
        ['a wrong argument type', point, { lat: 'north', lon: 2 }],
        ['a missing required field', point, {}],
        ['a failed constraint', search, { query: '' }],
      ])('carries reason and a nonempty hint for %s', async (_label, def, args) => {
        const result = await reject(def, args);

        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(envelope(result).data?.reason).toBe('invalid_arguments');
        expect(hint(result)?.length ?? 0).toBeGreaterThan(0);
        // The Zod issues still ship verbatim; nothing carries the rejected value.
        expect(envelope(result).data?.issues).toBeDefined();
        expect(JSON.stringify(envelope(result).data?.issues)).not.toContain('"input"');
      });

      it('names the unknown key and every accepted root property, in schema order', async () => {
        const result = await reject(search, { query: 'ok', salt: true });

        expect(hint(result)).toBe('Unknown key salt. This tool accepts: query, limit.');
      });

      it('pluralizes and lists several unknown keys', async () => {
        const result = await reject(search, { query: 'ok', bbox: 1, extra: 2 });

        expect(hint(result)).toBe('Unknown keys bbox, extra. This tool accepts: query, limit.');
      });

      it('omits the accepted list on a discriminated-union root', async () => {
        const result = await reject(unionRoot, { mode: 'byId', id: 'x', idd: 'typo' });

        expect(hint(result)).toBe('Unknown key idd.');
      });

      it('names the arriving type on a wrong-type argument', async () => {
        const result = await reject(point, { lat: 'north', lon: 2 });

        expect(hint(result)).toBe('Send lat as a number, not a string.');
      });

      it('names the arguments themselves when the root is not an object', async () => {
        const result = await reject(point, 'lat=1' as unknown as Record<string, unknown>);

        expect(hint(result)).toBe(
          'Send the arguments as an object, not a string. This tool accepts: lat, lon.',
        );
      });

      it('asks for the arguments when the call carries none', async () => {
        const result = await reject(point, undefined as unknown as Record<string, unknown>);

        expect(hint(result)).toBe('Send the arguments as an object. This tool accepts: lat, lon.');
      });

      it('asks for every missing field in one sentence', async () => {
        const result = await reject(point, {});

        expect(hint(result)).toBe('Provide lat and lon.');
      });

      it('leaves a constraint failure on the issue message, behind its path (#493)', async () => {
        const result = await reject(search, { query: '' });

        expect(hint(result)).toBe('query: Too small: expected string to have >=1 characters');
      });

      it('joins several issues into one hint, one sentence per issue', async () => {
        const result = await reject(point, { lat: 'x' });

        expect(hint(result)).toBe('Send lat as a number, not a string. Provide lon.');
      });

      it('reaches the catchall root through invalid_type, never the accepted-key branch', async () => {
        const result = await reject(catchallRoot, { a: 'x', extra: 'not-a-number' });

        expect(hint(result)).toBe('Send extra as a number, not a string.');
        expect(hint(result)).not.toContain('This tool accepts');
      });

      it('carries a selected union branch into the hint, behind its path (#493)', async () => {
        const result = await reject(optionalCourt, { court: 'bogus' });

        expect(hint(result)).toBe('court: Invalid option: expected one of "CJEU"|"GC"');
      });

      it('mirrors the hint into content[] after the diagnostic line', async () => {
        const result = await reject(search, { query: 'ok', salt: true });

        expect((firstBlock(result) as { text: string }).text).toBe(
          'Error: Input validation error: Invalid arguments for tool search_tool: ' +
            'Unrecognized key: "salt"\n\nRecovery: Unknown key salt. ' +
            `This tool accepts: query, limit.\n\n(reason invalid_arguments · request ${REQUEST_ID})`,
        );
      });

      // #499 — `expected: 'int'` with a number arriving means a fractional number
      describe('a fractional number on an integer field (#499)', () => {
        const rowsTool = (rows: z.ZodType) =>
          tool('rows_tool', {
            description: 'Takes a row count.',
            input: z.object({ rows: rows.describe('Rows.') }),
            output: ok,
            handler: pass,
          });

        it.each([
          ['z.number().int()', z.number().int().min(1).max(100), 1.5],
          ['z.number().int()', z.number().int().min(1).max(100), -0.5],
          ['z.int()', z.int(), 1.5],
          ['z.int()', z.int(), -0.5],
          ['z.int32()', z.int32(), 1.5],
          ['z.int32()', z.int32(), -0.5],
          ['z.uint32()', z.uint32(), 1.5],
          ['z.uint32()', z.uint32(), -0.5],
        ])('names the integer fix for %s given %s', async (_label, rows, value) => {
          const result = await reject(rowsTool(rows), { rows: value });

          expect(hint(result)).toBe('Send rows as an integer, not a fractional number.');
          expect((firstBlock(result) as { text: string }).text).toBe(
            'Error: Input validation error: Invalid arguments for tool rows_tool: ' +
              'rows: Invalid input: expected int, received number\n\n' +
              'Recovery: Send rows as an integer, not a fractional number.\n\n' +
              `(reason invalid_arguments · request ${REQUEST_ID})`,
          );
          // The message and data.issues keep Zod's own wording and shape.
          expect(envelope(result).data?.issues).toEqual([
            expect.objectContaining({ code: 'invalid_type', expected: 'int', path: ['rows'] }),
          ]);
        });

        it.each([
          ['a string', 'two', 'Send rows as a number, not a string.'],
          ['null', null, 'Send rows as a number, not null.'],
          ['a boolean', true, 'Send rows as a number, not a boolean.'],
        ])('leaves %s on the number sentence', async (_label, value, expected) => {
          const result = await reject(rowsTool(z.number().int().min(1).max(100)), { rows: value });

          expect(hint(result)).toBe(expected);
        });

        it('names the full path of a nested or array-element integer', async () => {
          const paged = tool('paged_tool', {
            description: 'Takes nested paging and a list of IDs.',
            input: z.object({
              page: z.object({ size: z.int().describe('Page size.') }).describe('Paging.'),
              ids: z.array(z.int().describe('ID.')).describe('IDs.'),
            }),
            output: ok,
            handler: pass,
          });

          const result = await reject(paged, { page: { size: 2.5 }, ids: [1, 2, 3.25] });

          expect(hint(result)).toBe(
            'Send page.size as an integer, not a fractional number. ' +
              'Send ids.2 as an integer, not a fractional number.',
          );
        });
      });
    });

    // ---------------------------------------------------------------------
    // #493 — a restated issue carries its path
    // ---------------------------------------------------------------------

    describe('restated issues carry their path (#493)', () => {
      const isoDate = () =>
        z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Must be a parseable ISO 8601 date');

      const range = tool('range_tool', {
        description: 'Takes a date range.',
        input: z.object({
          start: isoDate().describe('Start date.'),
          end: isoDate().describe('End date.'),
          n: z.number().optional().describe('Count.'),
        }),
        output: ok,
        handler: pass,
      });

      const text = (result: HandlerResult) => (firstBlock(result) as { text: string }).text;

      it('keeps identical constraints on different fields distinguishable', async () => {
        const result = await reject(range, { start: 'x', end: 'y' });

        expect(hint(result)).toBe(
          'start: Must be a parseable ISO 8601 date, end: Must be a parseable ISO 8601 date',
        );
        // Every sentence restates an issue, so the hint is the message's issue
        // text verbatim and #459 drops the line.
        expect(text(result)).toBe(
          'Error: Input validation error: Invalid arguments for tool range_tool: ' +
            'start: Must be a parseable ISO 8601 date, end: Must be a parseable ISO 8601 date' +
            `\n\n(reason invalid_arguments · request ${REQUEST_ID})`,
        );
      });

      it('suppresses the line only — the rest of the rejection data is untouched', async () => {
        const args = { start: 'x', end: 'y' };
        const result = await reject(range, args);

        expect(envelope(result).data).toEqual({
          issues: range.input.safeParse(args).error?.issues,
          reason: 'invalid_arguments',
          recovery: {
            hint: 'start: Must be a parseable ISO 8601 date, end: Must be a parseable ISO 8601 date',
          },
          requestId: REQUEST_ID,
        });
      });

      it('terminates a restatement that shares the hint with a framework sentence', async () => {
        const result = await reject(range, { start: 'x', end: '2020-01-01', n: 'five' });

        expect(hint(result)).toBe(
          'start: Must be a parseable ISO 8601 date. Send n as a number, not a string.',
        );
        expect(text(result)).toContain(
          '\n\nRecovery: start: Must be a parseable ISO 8601 date. ' +
            'Send n as a number, not a string.\n\n',
        );
      });

      it('adds no second terminator to a restatement that already ends a sentence', async () => {
        const tokens = tool('token_limit_tool', {
          description: 'Takes a single-token query and a limit.',
          input: z.object({
            query: z
              .string()
              .refine((v) => !v.includes(' '), 'Use a single token; spaces are not supported.')
              .describe('Search query.'),
            limit: z.number().describe('Limit.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(tokens, { query: 'two words', limit: 'five' });

        expect(hint(result)).toBe(
          'query: Use a single token; spaces are not supported. ' +
            'Send limit as a number, not a string.',
        );
      });

      it('states an identical sentence once in a mixed hint', async () => {
        const doubled = tool('doubled_tool', {
          description: 'A field whose two checks share one message.',
          input: z.object({
            x: z
              .string()
              .refine((v) => v.length > 3, 'Bad value')
              .refine((v) => v.startsWith('a'), 'Bad value')
              .describe('X.'),
            n: z.number().describe('N.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(doubled, { x: 'b', n: 'five' });

        expect(detail(result, 'doubled_tool')).toBe(
          'x: Bad value, x: Bad value, n: Invalid input: expected number, received string',
        );
        expect(hint(result)).toBe('x: Bad value. Send n as a number, not a string.');
      });

      it('names each array element a refinement rejected, alongside a framework sentence', async () => {
        const tagged = tool('tagged_tool', {
          description: 'Takes lowercase tags and a count.',
          input: z.object({
            tags: z
              .array(
                z
                  .string()
                  .refine((v) => v === v.toLowerCase(), 'Use lowercase')
                  .describe('Tag.'),
              )
              .describe('Tags.'),
            n: z.number().describe('N.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(tagged, { tags: ['a', 'B', 'C'], n: 'x' });

        expect(hint(result)).toBe(
          'tags.1: Use lowercase. tags.2: Use lowercase. Send n as a number, not a string.',
        );
      });
    });

    // ---------------------------------------------------------------------
    // #492 — a one-or-many union renders the surviving branch under its path
    // ---------------------------------------------------------------------

    describe('one-or-many union (#492)', () => {
      const Item = z.object({ name: z.string().describe('Name.') }).describe('Item.');

      const oneOrMany = tool('items', {
        description: 'One item or a list of items.',
        input: z.object({
          items: z.union([z.array(Item).min(1).describe('List.'), Item]).describe('Items.'),
        }),
        output: ok,
        handler: pass,
      });

      const listOnly = tool('items', {
        description: 'A list of items.',
        input: z.object({ items: z.array(Item).min(1).describe('List.') }),
        output: ok,
        handler: pass,
      });

      const ids = tool('ids_tool', {
        description: 'One ID or a list of IDs.',
        input: z.object({
          ids: z.union([z.string(), z.array(z.string())]).describe('IDs.'),
        }),
        output: ok,
        handler: pass,
      });

      const text = (result: HandlerResult) => (firstBlock(result) as { text: string }).text;

      it('renders a list element’s field error byte-identically to a list-only field', async () => {
        const args = { items: [{ name: 'a' }, { name: true }] };
        const union = await reject(oneOrMany, args);
        const list = await reject(listOnly, args);

        expect(envelope(union).message).toBe(envelope(list).message);
        expect(hint(union)).toBe(hint(list));
        expect(text(union)).toBe(
          'Error: Input validation error: Invalid arguments for tool items: ' +
            'items.1.name: Invalid input: expected string, received boolean\n\n' +
            'Recovery: Send items.1.name as a string, not a boolean.\n\n' +
            `(reason invalid_arguments · request ${REQUEST_ID})`,
        );
      });

      it('asks for a field missing from a list element', async () => {
        const result = await reject(oneOrMany, { items: [{ name: 'a' }, {}] });

        expect(detail(result, 'items')).toBe(
          'items.1.name: Invalid input: expected string, received undefined',
        );
        expect(hint(result)).toBe('Provide items.1.name.');
      });

      it('renders the object branch under the field path when it is the deeper one', async () => {
        const result = await reject(oneOrMany, { items: { name: true } });

        expect(detail(result, 'items')).toBe(
          'items.name: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe('Send items.name as a string, not a boolean.');
      });

      it('carries every issue of the surviving branch', async () => {
        const result = await reject(oneOrMany, { items: [{ name: true }, { name: false }] });

        expect(detail(result, 'items')).toBe(
          'items.0.name: Invalid input: expected string, received boolean, ' +
            'items.1.name: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe(
          'Send items.0.name as a string, not a boolean. ' +
            'Send items.1.name as a string, not a boolean.',
        );
      });

      it('renders a scalar one-or-many field’s element under its index', async () => {
        const result = await reject(ids, { ids: ['a', true] });

        expect(detail(result, 'ids_tool')).toBe(
          'ids.1: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe('Send ids.1 as a string, not a boolean.');
        expect(text(result)).toContain('\n\nRecovery: Send ids.1 as a string, not a boolean.\n\n');
      });

      it('resolves a one-or-many union nested inside another', async () => {
        const nested = tool('nested_one_or_many_tool', {
          description: 'A list of one-or-many groups, or one item.',
          input: z.object({
            items: z
              .union([
                z.array(z.union([z.array(Item), Item]).describe('Group.')).describe('Groups.'),
                Item,
              ])
              .describe('Items.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(nested, { items: [[{ name: 'a' }, { name: true }]] });

        expect(detail(result, 'nested_one_or_many_tool')).toBe(
          'items.0.1.name: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe('Send items.0.1.name as a string, not a boolean.');
      });

      it('resolves a one-or-many field inside a list element', async () => {
        const grouped = tool('grouped_tool', {
          description: 'Groups, each with one member or many.',
          input: z.object({
            groups: z
              .array(
                z
                  .object({
                    members: z.union([z.array(Item), Item]).describe('Members.'),
                  })
                  .describe('Group.'),
              )
              .describe('Groups.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(grouped, {
          groups: [{ members: { name: 'a' } }, { members: [{ name: 'b' }, { name: false }] }],
        });

        expect(detail(result, 'grouped_tool')).toBe(
          'groups.1.members.1.name: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe('Send groups.1.members.1.name as a string, not a boolean.');
      });

      it('lifts the one branch a blank sentinel leaves when it fails below its root', async () => {
        const blankOrItem = tool('blank_or_item_tool', {
          description: 'An item, or blank for none.',
          input: z.object({ note: z.union([z.literal(''), Item]).describe('Item, or blank.') }),
          output: ok,
          handler: pass,
        });

        const result = await reject(blankOrItem, { note: { name: false } });

        expect(detail(result, 'blank_or_item_tool')).toBe(
          'note.name: Invalid input: expected string, received boolean',
        );
        expect(hint(result)).toBe('Send note.name as a string, not a boolean.');
      });

      it('drops the root-type branch but keeps `or` when several branches fail below their roots', async () => {
        const manyShapes = tool('many_shapes_tool', {
          description: 'Strings, numbers, or one string.',
          input: z.object({
            x: z.union([z.array(z.string()), z.array(z.number()), z.string()]).describe('Values.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(manyShapes, { x: [true] });

        expect(detail(result, 'many_shapes_tool')).toBe(
          'x: 0: Invalid input: expected string, received boolean or ' +
            '0: Invalid input: expected number, received boolean',
        );
      });

      it('keeps the `or` rendering when every branch fails at its root', async () => {
        const result = await reject(oneOrMany, { items: 'x' });

        expect(detail(result, 'items')).toBe(
          'items: Invalid input: expected array, received string or ' +
            'Invalid input: expected object, received string',
        );
        expect(hint(result)).toBe(
          'items: Invalid input: expected array, received string or ' +
            'Invalid input: expected object, received string',
        );
        expect(text(result)).not.toContain('Recovery:');
      });

      it('leaves data.issues one invalid_union issue with the branch issues under errors', async () => {
        const args = { items: [{ name: 'a' }, { name: true }] };
        const result = await reject(oneOrMany, args);
        const issues = envelope(result).data?.issues as Array<{
          code: string;
          errors: Array<Array<{ path: PropertyKey[] }>>;
          path: PropertyKey[];
        }>;

        expect(issues).toEqual(oneOrMany.input.safeParse(args).error?.issues);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({ code: 'invalid_union', path: ['items'] });
        expect(issues[0]?.errors[0]?.[0]?.path).toEqual([1, 'name']);
      });
    });

    // ---------------------------------------------------------------------
    // #599 — a value a z.preprocess reshaped is read as the schema received it
    // ---------------------------------------------------------------------

    describe('a value a z.preprocess reshaped (#599)', () => {
      const isPlainObject = (value: unknown) =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
      /** Wraps a lone object as a one-element list. */
      const wrapLone = (value: unknown) => (isPlainObject(value) ? [value] : value);
      /** Splits a comma-joined string into trimmed parts. */
      const splitComma = (value: unknown) =>
        typeof value === 'string' ? value.split(',').map((part) => part.trim()) : value;
      /** Reads `47.5°N` as a number; anything else falls through as sent. */
      const parseLatitude = (value: unknown) =>
        typeof value === 'string' && /^\d+(\.\d+)?°N$/.test(value)
          ? Number.parseFloat(value)
          : value;

      const Item = z
        .object({
          name: z
            .string()
            .regex(/^[a-z]+$/, 'Lowercase letters only.')
            .describe('Name.'),
          year: z.string().optional().describe('Year.'),
          kind: z.enum(['a', 'b']).optional().describe('Kind.'),
        })
        .strict()
        .describe('Item.');
      const EventType = z.enum(['ground_stop', 'ground_delay']);

      const reshaped = tool('reshaped_tool', {
        description: 'Takes values a preprocess reshapes.',
        input: z.object({
          items: z.preprocess(wrapLone, z.array(Item).min(1)).optional().describe('Items.'),
          event_types: z
            .preprocess(splitComma, z.array(EventType))
            .optional()
            .describe('Event types.'),
          piped: z
            .string()
            .transform((value) => value.split(',').map((part) => part.trim()))
            .pipe(z.array(EventType))
            .optional()
            .describe('Event types, comma-joined.'),
          d1: z
            .preprocess(
              (value) => (value === '' ? undefined : value),
              z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            )
            .optional()
            .describe('Date.'),
          lat: z.preprocess(parseLatitude, z.number()).optional().describe('Latitude.'),
          points: z
            .array(
              z.object({ tags: z.preprocess(splitComma, z.array(EventType)).describe('Tags.') }),
            )
            .optional()
            .describe('Points.'),
          groups: z
            .preprocess(
              wrapLone,
              z.array(
                z.object({ tags: z.preprocess(splitComma, z.array(EventType)).describe('Tags.') }),
              ),
            )
            .optional()
            .describe('Groups.'),
          either: z
            .union([z.array(z.preprocess(splitComma, z.array(EventType))), z.number()])
            .optional()
            .describe('Comma-joined event types per group, or a count.'),
        }),
        output: ok,
        handler: pass,
      });

      const required = tool('reshaped_required_tool', {
        description: 'Requires a preprocessed list.',
        input: z.object({
          items: z.preprocess(wrapLone, z.array(Item).min(1)).describe('Items.'),
        }),
        output: ok,
        handler: pass,
      });

      const defaulted = tool('reshaped_defaulted_tool', {
        description: 'Requires a list a preprocess defaults to empty.',
        input: z.object({
          items: z.preprocess((value) => value ?? [], z.array(Item).min(1)).describe('Items.'),
        }),
        output: ok,
        handler: pass,
      });

      const text = (result: HandlerResult) => (firstBlock(result) as { text: string }).text;

      it.each([
        [
          'a failed check',
          { items: { name: 'Bad1' } },
          { items: [{ name: 'Bad1' }] },
          'items.0.name: Lowercase letters only.',
        ],
        [
          'a value outside an enum',
          { items: { name: 'abc', kind: 'zzz' } },
          { items: [{ name: 'abc', kind: 'zzz' }] },
          'items.0.kind: Invalid option: expected one of "a"|"b"',
        ],
      ])(
        'renders %s inside a wrapped lone object exactly as its list form',
        async (_label, lone, list, line) => {
          const fromLone = await reject(reshaped, lone);
          const fromList = await reject(reshaped, list);

          expect(detail(fromLone, 'reshaped_tool')).toBe(line);
          expect(envelope(fromLone).message).toBe(envelope(fromList).message);
          expect(hint(fromLone)).toBe(hint(fromList));
          expect(hint(fromLone)).not.toContain('Provide');
          expect(text(fromLone)).not.toContain('Recovery:');
        },
      );

      it.each([
        ['z.preprocess', { event_types: 'departure delay, ground_stop' }, 'event_types.0'],
        ['.transform().pipe()', { piped: 'departure delay, ground_stop' }, 'piped.0'],
      ])('restates a split item a %s produced, never as missing', async (_label, args, path) => {
        const result = await reject(reshaped, args);

        expect(detail(result, 'reshaped_tool')).toBe(
          `${path}: Invalid option: expected one of "ground_stop"|"ground_delay"`,
        );
        expect(text(result)).not.toContain('Recovery:');
      });

      it.each([
        [
          '.transform().pipe()',
          z
            .string()
            .transform((value) => value.split(',').map((part) => part.trim()))
            .pipe(z.array(EventType)),
        ],
        ['z.preprocess', z.preprocess(splitComma, z.array(EventType))],
      ])(
        'restates a split item a %s branch beside a list branch produced, never as missing',
        async (_label, split) => {
          const kinds = z.union([z.array(EventType), split]).describe('Event types.');
          const listOrSplit = tool('list_or_split_tool', {
            description: 'Takes event types as a list or comma-joined.',
            input: z.object({
              kinds: kinds.optional(),
              rows: z.array(z.object({ kinds })).optional().describe('Rows of event types.'),
            }),
            output: ok,
            handler: pass,
          });

          const top = await reject(listOrSplit, { kinds: 'ground_stop, holding' });
          const nested = await reject(listOrSplit, {
            rows: [{ kinds: ['ground_delay'] }, { kinds: 'ground_stop, holding' }],
          });

          expect(detail(top, 'list_or_split_tool')).toBe(
            'kinds.1: Invalid option: expected one of "ground_stop"|"ground_delay"',
          );
          expect(detail(nested, 'list_or_split_tool')).toBe(
            'rows.1.kinds.1: Invalid option: expected one of "ground_stop"|"ground_delay"',
          );
          for (const result of [top, nested]) {
            expect(hint(result) ?? '').not.toContain('Provide');
            expect(text(result)).not.toContain('Recovery:');
          }
        },
      );

      it('resolves a preprocess inside a list element, past the first level', async () => {
        const result = await reject(reshaped, {
          points: [{ tags: 'ground_stop' }, { tags: 'ground_stop, holding' }],
        });

        expect(detail(result, 'reshaped_tool')).toBe(
          'points.1.tags.1: Invalid option: expected one of "ground_stop"|"ground_delay"',
        );
        expect(hint(result)).not.toContain('Provide');
      });

      it('resolves a preprocess inside the output of another', async () => {
        const result = await reject(reshaped, { groups: { tags: 'ground_stop, holding' } });

        expect(detail(result, 'reshaped_tool')).toBe(
          'groups.0.tags.1: Invalid option: expected one of "ground_stop"|"ground_delay"',
        );
        expect(text(result)).not.toContain('Recovery:');
      });

      it('resolves a preprocess inside the one union branch that survives', async () => {
        const result = await reject(reshaped, { either: ['ground_stop', 'ground_stop, holding'] });

        expect(detail(result, 'reshaped_tool')).toBe(
          'either.1.1: Invalid option: expected one of "ground_stop"|"ground_delay"',
        );
        expect(hint(result)).not.toContain('Provide');
      });

      it('names the type a wrapped lone object’s field arrived as', async () => {
        const lone = await reject(reshaped, { items: { name: 5 } });
        const list = await reject(reshaped, { items: [{ name: 5 }] });

        expect(hint(lone)).toBe('Send items.0.name as a string, not a number.');
        expect(hint(lone)).toBe(hint(list));
      });

      it('asks for a value the inner schema received as undefined', async () => {
        const result = await reject(reshaped, { d1: '' });

        expect(hint(result)).toBe('Provide d1.');
      });

      it('restates a wrong type the preprocess hands on, instead of naming the raw type', async () => {
        const result = await reject(reshaped, { lat: 'ninety north' });

        expect(hint(result)).toBe('lat: Invalid input: expected number, received string');
        expect(text(result)).not.toContain('Recovery:');
        expect(hint(result)).not.toContain('Send lat');
      });

      it('keeps the wrong-type sentence for a value the input side of a .transform().pipe() rejects', async () => {
        const result = await reject(reshaped, { piped: 5 });

        expect(hint(result)).toBe('Send piped as a string, not a number.');
      });

      it.each([
        ['an empty lone object', reshaped, { items: {} }, 'Provide items.0.name.'],
        ['an empty list element', reshaped, { items: [{}] }, 'Provide items.0.name.'],
        ['an omitted required field', required, {}, 'Provide items.'],
        // The preprocess would turn the omission into `[]`; the caller still sent nothing.
        ['an omitted field its preprocess defaults', defaulted, {}, 'Provide items.'],
      ])('keeps Provide for %s', async (_label, definition, args, expected) => {
        const result = await reject(definition, args);

        expect(hint(result)).toBe(expected);
      });

      it('leaves data.issues Zod’s own list, carrying no value the caller sent', async () => {
        const args = { items: { name: 'Bad1', year: 'x' }, event_types: 'holding' };
        const result = await reject(reshaped, args);

        expect(envelope(result).data?.issues).toEqual(reshaped.input.safeParse(args).error?.issues);
        expect(JSON.stringify(envelope(result).data?.issues)).not.toContain('"input"');
        expect(JSON.stringify(envelope(result).data?.issues)).not.toContain('Bad1');
      });

      it('keeps a -32602 rejection when re-applying the preprocess throws', async () => {
        let calls = 0;
        /** Wraps once, then throws on every later call. */
        const once = (value: unknown) => {
          calls++;
          if (calls > 1) throw new Error('preprocess ran twice');
          return wrapLone(value);
        };
        const fragile = tool('fragile_tool', {
          description: 'Takes items a stateful preprocess wraps.',
          input: z.object({ items: z.preprocess(once, z.array(Item)).describe('Items.') }),
          output: ok,
          handler: pass,
        });

        const result = await reject(fragile, { items: { name: 'abc', year: 2020 } });

        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(envelope(result).data?.reason).toBe('invalid_arguments');
        expect(detail(result, 'fragile_tool')).toBe(
          'items.0.year: Invalid input: expected string, received number',
        );
        // What the inner schema received is unknown, so it is neither missing nor retyped.
        expect(hint(result)).toBe('items.0.year: Invalid input: expected string, received number');
      });
    });

    // ---------------------------------------------------------------------
    // #566 — an unknown key in a nested strict object
    // ---------------------------------------------------------------------

    describe('an unknown key in a nested strict object (#566)', () => {
      const Item = z
        .object({ name: z.string().describe('Name.') })
        .strict()
        .describe('Item.');

      interface TreeNode {
        children?: TreeNode[] | undefined;
        label: string;
      }
      const Tree: z.ZodType<TreeNode> = z.lazy(() =>
        z
          .object({
            label: z.string().describe('Label.'),
            children: z.array(Tree).optional().describe('Child nodes.'),
          })
          .strict(),
      );

      const nestedStrict = tool('nested_strict_tool', {
        description: 'Takes strict nested objects at several depths.',
        input: z.object({
          query: z.string().describe('Query.'),
          opts: z
            .object({ a: z.string().describe('A.') })
            .strict()
            .optional()
            .describe('Options.'),
          items: z.array(Item).optional().describe('Items.'),
          labels: z.record(z.string(), Item).optional().describe('Items by label.'),
          oneOrMany: z
            .union([z.array(Item), Item])
            .optional()
            .describe('One item or several.'),
          filter: z
            .discriminatedUnion('kind', [
              z
                .object({ kind: z.literal('a').describe('A.'), x: z.number().describe('X.') })
                .strict(),
              z
                .object({ kind: z.literal('b').describe('B.'), y: z.number().describe('Y.') })
                .strict(),
            ])
            .optional()
            .describe('Filter.'),
          tree: Tree.optional().describe('A tree of labels.'),
          empty: z.object({}).strict().optional().describe('Accepts no keys.'),
          pair: z
            .intersection(
              z.object({ a: z.string().describe('A.') }).strict(),
              z.object({ b: z.string().describe('B.') }).strict(),
            )
            .optional()
            .describe('An intersection of two strict objects.'),
        }),
        output: ok,
        handler: pass,
      });

      const byMode = tool('nested_strict_union_root', {
        description: 'Looks a record up, with per-mode strict options.',
        input: z.discriminatedUnion('mode', [
          z.object({
            mode: z.literal('byId').describe('By ID.'),
            id: z.string().describe('Record ID.'),
            opts: z
              .object({ exact: z.boolean().describe('Exact.') })
              .strict()
              .optional()
              .describe('ID options.'),
          }),
          z.object({
            mode: z.literal('byName').describe('By name.'),
            name: z.string().describe('Name.'),
            opts: z
              .object({ fuzzy: z.boolean().describe('Fuzzy.') })
              .strict()
              .optional()
              .describe('Name options.'),
          }),
        ]),
        output: ok,
        handler: pass,
      });

      const text = (result: HandlerResult) => (firstBlock(result) as { text: string }).text;

      it('names the full path and the nested object’s own keys', async () => {
        const result = await reject(nestedStrict, { query: 'x', opts: { a: 'x', b: 1 } });

        expect(detail(result, 'nested_strict_tool')).toBe('opts: Unrecognized key: "b"');
        expect(hint(result)).toBe('Unknown key opts.b. opts accepts: a.');
        expect(text(result)).toBe(
          'Error: Input validation error: Invalid arguments for tool nested_strict_tool: ' +
            'opts: Unrecognized key: "b"\n\n' +
            'Recovery: Unknown key opts.b. opts accepts: a.\n\n' +
            `(reason invalid_arguments · request ${REQUEST_ID})`,
        );
      });

      it('names every unknown key of one nested object', async () => {
        const result = await reject(nestedStrict, { query: 'x', opts: { a: 'x', b: 1, c: 2 } });

        expect(hint(result)).toBe('Unknown keys opts.b, opts.c. opts accepts: a.');
      });

      it('names a list element’s path and the element object’s keys', async () => {
        const result = await reject(nestedStrict, {
          query: 'x',
          items: [{ name: 'a' }, { name: 'b', b: 1 }],
        });

        expect(hint(result)).toBe('Unknown key items.1.b. items.1 accepts: name.');
      });

      it('resolves a record value', async () => {
        const result = await reject(nestedStrict, {
          query: 'x',
          labels: { first: { name: 'a', extra: true } },
        });

        expect(hint(result)).toBe('Unknown key labels.first.extra. labels.first accepts: name.');
      });

      it('resolves through a union branch lifted under #492', async () => {
        const result = await reject(nestedStrict, {
          query: 'x',
          oneOrMany: [{ name: 'a' }, { name: 'b', x: 1 }],
        });

        expect(detail(result, 'nested_strict_tool')).toBe('oneOrMany.1: Unrecognized key: "x"');
        expect(hint(result)).toBe('Unknown key oneOrMany.1.x. oneOrMany.1 accepts: name.');
      });

      it('resolves the variant a nested discriminated union selected', async () => {
        const result = await reject(nestedStrict, {
          query: 'x',
          filter: { kind: 'b', y: 1, x: 2 },
        });

        expect(hint(result)).toBe('Unknown key filter.x. filter accepts: kind, y.');
      });

      it("resolves against a discriminated-union root's selected variant", async () => {
        const result = await reject(byMode, {
          mode: 'byName',
          name: 'x',
          opts: { fuzzy: true, exact: true },
        });

        expect(hint(result)).toBe('Unknown key opts.exact. opts accepts: fuzzy.');
      });

      it('resolves a recursive schema several levels down', async () => {
        const result = await reject(nestedStrict, {
          query: 'x',
          tree: {
            label: 'root',
            children: [{ label: 'a' }, { label: 'b', children: [{ label: 'c', colour: 'red' }] }],
          },
        });

        expect(hint(result)).toBe(
          'Unknown key tree.children.1.children.0.colour. ' +
            'tree.children.1.children.0 accepts: label, children.',
        );
      });

      it.each([
        [
          'a tuple position',
          { pair: ['a', { width: 1, height: 2, depth: 3 }] },
          'Unknown key pair.1.depth. pair.1 accepts: width, height.',
        ],
        [
          'a pipe',
          { piped: { width: 1, height: 2, depth: 3 } },
          'Unknown key piped.depth. piped accepts: width, height.',
        ],
      ])('resolves through %s', async (_label, args, expected) => {
        const Box = z
          .object({ width: z.number().describe('Width.'), height: z.number().describe('Height.') })
          .strict();
        // Its own definition, so the root key list other cases pin stays put.
        const wrapped = tool('nested_strict_wrapped', {
          description: 'Takes a strict object behind a tuple position and behind a pipe.',
          input: z.object({
            pair: z.tuple([z.string(), Box]).optional().describe('A label and a box.'),
            piped: Box.pipe(Box).optional().describe('A box behind a pipe.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(wrapped, args);

        expect(hint(result)).toBe(expected);
      });

      it.each([
        ['a list element', { items: [{ name: 'abc', extra: 1 }] }],
        ['the lone object it wraps', { items: { name: 'abc', extra: 1 } }],
      ])('resolves through a z.preprocess, from %s (#599)', async (_label, args) => {
        const Strict = z
          .object({
            name: z.string().describe('Name.'),
            year: z.string().optional().describe('Year.'),
            kind: z.enum(['a', 'b']).optional().describe('Kind.'),
          })
          .strict();
        const wrapped = tool('nested_strict_preprocessed', {
          description: 'Takes a strict item, or a list of them, behind a preprocess.',
          input: z.object({
            items: z
              .preprocess(
                (value) =>
                  typeof value === 'object' && value !== null && !Array.isArray(value)
                    ? [value]
                    : value,
                z.array(Strict),
              )
              .optional()
              .describe('Items.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(wrapped, args);

        expect(detail(result, 'nested_strict_preprocessed')).toBe(
          'items.0: Unrecognized key: "extra"',
        );
        expect(hint(result)).toBe('Unknown key items.0.extra. items.0 accepts: name, year, kind.');
      });

      it('resolves the option of a plain union whose literal tag matches (#570)', async () => {
        const tagged = tool('nested_strict_tagged', {
          description: 'Takes one of two strict tagged targets.',
          input: z.object({
            target: z
              .union([
                z
                  .object({
                    kind: z.literal('a').describe('Kind.'),
                    id: z.string().describe('ID.'),
                    note: z.string().optional().describe('Note.'),
                  })
                  .strict(),
                z.object({ kind: z.literal('b').describe('Kind.') }),
              ])
              .describe('Target.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(tagged, { target: { kind: 'a', extra: 1 } });

        expect(hint(result)).toBe(
          'Provide target.id. Unknown key target.extra. target accepts: kind, id, note.',
        );
      });

      it('leaves the accepted list out when the nested object declares no keys', async () => {
        const result = await reject(nestedStrict, { query: 'x', empty: { b: 1 } });

        expect(hint(result)).toBe('Unknown key empty.b.');
      });

      it('leaves the accepted list out when the path does not resolve to one object', async () => {
        // Zod reports a key both strict sides refuse; no single object owns it.
        const result = await reject(nestedStrict, { query: 'x', pair: { a: 'x', b: 'y', c: 1 } });

        expect(detail(result, 'nested_strict_tool')).toBe('pair: Unrecognized key: "c"');
        expect(hint(result)).toBe('Unknown key pair.c.');
      });

      it('keeps the root sentence for an unknown root key beside a nested one', async () => {
        const result = await reject(nestedStrict, { query: 'x', salt: 1, opts: { a: 'x', b: 1 } });

        // Zod reports the nested object's issue before the root's own.
        expect(hint(result)).toBe(
          'Unknown key opts.b. opts accepts: a. Unknown key salt. This tool accepts: query, ' +
            'opts, items, labels, oneOrMany, filter, tree, empty, pair.',
        );
      });
    });

    // ---------------------------------------------------------------------
    // #985 — a value of another type where an object belongs
    // ---------------------------------------------------------------------

    describe('the fields of an object sent as another type (#985)', () => {
      const Place = z.object({
        city: z.string().optional().describe('City.'),
        country: z.string().describe('Country.'),
        radiusKm: z.number().default(50).describe('Radius.'),
        near: z.string().nullish().describe('Near.'),
        // Zod's parser flags a preprocess optional, yet leaving the field out fails.
        zip: z.preprocess((value) => value, z.string()).describe('ZIP.'),
        // Leaving this one out passes, yet `tools/list` advertises it as required.
        unit: z.string().catch('km').describe('Unit.'),
      });

      const nearby = tool('objects_by_type', {
        description: 'Takes objects at several depths.',
        input: z.object({
          location: Place.optional().describe('Location.'),
          records: z
            .array(z.object({ id: z.string().describe('ID.') }))
            .optional()
            .describe('Records.'),
          labels: z.record(z.string(), z.string()).optional().describe('Labels.'),
          open: z.object({}).loose().optional().describe('Any keys.'),
          count: z.int().optional().describe('Count.'),
          pair: z
            .intersection(
              z.object({ a: z.string().describe('A.') }),
              z.object({ b: z.string().describe('B.') }),
            )
            .optional()
            .describe('Two objects at once.'),
        }),
        output: ok,
        handler: pass,
      });

      const PLACE =
        'location accepts: country, zip, unit, city (optional), radiusKm (optional), near (optional).';

      it('names the fields, required ones first and the rest marked optional', async () => {
        const result = await reject(nearby, { location: 'Chicago, IL' });

        expect(detail(result, 'objects_by_type')).toBe(
          'location: Invalid input: expected object, received string',
        );
        expect(hint(result)).toBe(`Send location as an object, not a string. ${PLACE}`);
      });

      it.each([
        ['an array', ['Chicago'], 'an array'],
        ['a number', 7, 'a number'],
      ])('names them for %s too', async (_label, location, arrived) => {
        const result = await reject(nearby, { location });

        expect(hint(result)).toBe(`Send location as an object, not ${arrived}. ${PLACE}`);
      });

      it('names a list element’s own fields', async () => {
        const result = await reject(nearby, { records: ['abc'] });

        expect(hint(result)).toBe(
          'Send records.0 as an object, not a string. records.0 accepts: id.',
        );
      });

      it.each([
        ['a record', { labels: 'x' }, 'Send labels as a record, not a string.'],
        [
          'an object that declares no fields',
          { open: 'x' },
          'Send open as an object, not a string.',
        ],
        ['another expected type', { count: 'x' }, 'Send count as a number, not a string.'],
      ])('keeps the sentence alone for %s', async (_label, args, expected) => {
        const result = await reject(nearby, args);

        expect(hint(result)).toBe(expected);
      });

      it('names no fields where the path lands on no single object', async () => {
        const result = await reject(nearby, { pair: 'x' });

        expect(hint(result)).toBe('Send pair as an object, not a string.');
      });

      it.each([
        ['.nullable()', z.preprocess((value) => value, z.string()).nullable()],
        ['.readonly()', z.preprocess((value) => value, z.string()).readonly()],
        ['.transform()', z.preprocess((value) => value, z.string()).transform((value) => value)],
        ['z.lazy()', z.lazy(() => z.preprocess((value) => value, z.string()))],
      ])(
        'marks no field a call is refused without: a preprocess behind %s',
        async (_label, when) => {
          const scheduled = tool('objects_scheduled', {
            description: 'Takes an object.',
            input: z.object({
              slot: z
                .object({
                  when: when.describe('When.'),
                  note: z.string().catch('').nullable().describe('Note.'),
                })
                .describe('Slot.'),
            }),
            output: ok,
            handler: pass,
          });

          expect(hint(await reject(scheduled, { slot: 'x' }))).toBe(
            'Send slot as an object, not a string. slot accepts: when, note (optional).',
          );
          expect(hint(await reject(scheduled, { slot: {} }))).toBe('Provide slot.when.');
        },
      );

      it('cuts the sentence at its first 1,024 characters', async () => {
        const wide = tool('objects_wide', {
          description: 'Takes an object with many fields.',
          input: z.object({
            wide: z
              .object(
                Object.fromEntries(
                  Array.from({ length: 200 }, (_, i) => [
                    `field_number_${i}`,
                    z.string().describe('Field.'),
                  ]),
                ),
              )
              .describe('Wide.'),
          }),
          output: ok,
          handler: pass,
        });

        const result = await reject(wide, { wide: 'x' });

        expect(hint(result)).toHaveLength(1_025);
        expect(hint(result)).toMatch(
          /^Send wide as an object, not a string\. wide accepts: field_number_0, .*…$/,
        );
      });
    });

    // ---------------------------------------------------------------------
    // #993 — an unknown key inside an enum-keyed record
    // ---------------------------------------------------------------------

    describe('the keys of a record that takes a closed set (#993)', () => {
      const Key = z.enum(['year', 'type-name']);
      const keyed = tool('closed_records', {
        description: 'Takes records keyed by closed and open sets.',
        input: z.object({
          partial: z.partialRecord(Key, z.number()).optional().describe('Some keys.'),
          full: z.record(Key, z.number()).optional().describe('Every key.'),
          literals: z
            .partialRecord(z.union([z.literal('a'), z.literal(['b', 2])]), z.number())
            .optional()
            .describe('Literal keys.'),
          rows: z.array(z.partialRecord(Key, z.number())).optional().describe('Rows.'),
          loose: z.looseRecord(Key, z.number()).optional().describe('Open to other keys.'),
          pattern: z
            .record(z.string().regex(/^[a-z]+$/), z.number())
            .optional()
            .describe('Keys by pattern.'),
          either: z
            .union([z.string(), z.partialRecord(Key, z.number())])
            .optional()
            .describe('Text or a record.'),
        }),
        output: ok,
        handler: pass,
      });

      it.each([
        [
          'a partial record',
          { partial: { type: 1 } },
          'Unknown key partial.type. partial accepts: year, type-name.',
        ],
        [
          'an exhaustive record',
          { full: { year: 1, 'type-name': 2, type: 1 } },
          'Unknown key full.type. full accepts: year, type-name.',
        ],
        [
          'a union of literals, a number among them',
          { literals: { c: 1, d: 1 } },
          'Unknown keys literals.c, literals.d. literals accepts: a, b, 2.',
        ],
        [
          'a record inside a list',
          { rows: [{ year: 1 }, { type: 1 }] },
          'Unknown key rows.1.type. rows.1 accepts: year, type-name.',
        ],
        [
          'the one record option of a union',
          { either: { type: 1 } },
          'Unknown key either.type. either accepts: year, type-name.',
        ],
      ])('names them for %s', async (_label, args, expected) => {
        const result = await reject(keyed, args);

        expect(hint(result)).toBe(expected);
      });

      it('leaves the message and the issues as Zod raised them', async () => {
        const result = await reject(keyed, { partial: { type: 1 } });

        expect(detail(result, 'closed_records')).toBe('partial: Unrecognized key: "type"');
        expect(envelope(result).data?.issues).toMatchObject([
          { code: 'unrecognized_keys', keys: ['type'], path: ['partial'] },
        ]);
      });

      it('names no set for a record keyed by a pattern', async () => {
        const result = await reject(keyed, { pattern: { UP: 1 } });

        expect(hint(result)).not.toContain('accepts:');
      });

      it('names no set for a closed key schema a rule narrows', async () => {
        const narrowed = tool('narrowed_records', {
          description: 'Takes a record.',
          input: z.object({
            sums: z
              .partialRecord(
                Key.refine((key) => key !== 'year'),
                z.number(),
              )
              .describe('Sums.'),
          }),
          output: ok,
          handler: pass,
        });

        expect(hint(await reject(narrowed, { sums: { year: 1 } }))).toBe('Unknown key sums.year.');
      });

      it('takes any key in a loose record', async () => {
        const result = await reject(keyed, { loose: { year: 1, type: 'x', 'type-name': 2 } });

        expect(result).not.toHaveProperty('isError', true);
      });
    });

    // ---------------------------------------------------------------------
    // #648 — the result stays bounded whatever the caller sends
    // ---------------------------------------------------------------------

    describe('a bounded result (#648)', () => {
      const LONG_ENUM = Array.from(
        { length: 400 },
        (_, i) => `option_value_${String(i).padStart(4, '0')}`,
      ) as [string, ...string[]];

      let deep: z.ZodType = z.string().describe('Leaf.');
      for (let level = 0; level < 11; level++) deep = z.array(deep).describe(`Level ${level}.`);

      const caps = tool('caps_tool', {
        description: 'Takes fields a caller can make fail without bound.',
        input: z.object({
          query: z.string().describe('Search query.'),
          items: z.array(z.string()).optional().describe('Items.'),
          choices: z.array(z.enum(LONG_ENUM)).optional().describe('Choices.'),
          either: z
            .union([z.array(z.string()), z.array(z.number())])
            .optional()
            .describe('Either list.'),
          weights: z.record(z.string(), z.number()).optional().describe('Weights by caller key.'),
          rows: z
            .record(z.string(), z.object({ id: z.string().describe('Row id.') }))
            .optional()
            .describe('Rows by caller key.'),
          deep: deep.optional().describe('Eleven nested lists.'),
        }),
        output: ok,
        handler: pass,
      });

      const twelve = tool('twelve_tool', {
        description: 'Twelve required fields.',
        input: z.object(
          Object.fromEntries(
            Array.from({ length: 12 }, (_, i) => [`f${i}`, z.string().describe(`Field ${i}.`)]),
          ),
        ),
        output: ok,
        handler: pass,
      });

      const ACCEPTS = 'This tool accepts: query, items, choices, either, weights, rows, deep.';
      const PREAMBLE = 'Input validation error: Invalid arguments for tool caps_tool: ';
      const TEN = Array.from({ length: 10 }, (_, i) => i);
      const wrongItem = (i: number) =>
        `items.${i}: Invalid input: expected string, received boolean`;
      const sendItem = (i: number) => `Send items.${i} as a string, not a boolean.`;

      /** Cases that build tens of thousands of issues, slower under a full parallel run. */
      const LARGE_TIMEOUT_MS = 30_000;

      /** `text` as a rendered line keeps it: its first 1,024 characters, then `…`. */
      const cutLine = (text: string) => `${text.slice(0, 1_024)}…`;

      /** The bytes of the Streamable HTTP event a client receives `result` in. */
      function responseBytes(result: HandlerResult): number {
        const message = JSON.stringify({ result, jsonrpc: '2.0', id: 1 });
        return Buffer.byteLength(`event: message\ndata: ${message}\n\n`);
      }

      function text(result: HandlerResult): string {
        return (firstBlock(result) as { text: string }).text;
      }

      /** Zod's own issues for `args` against `def`, which carry no repair or pre-validation rewrite. */
      function zodIssues(
        args: Record<string, unknown>,
        def: { input: z.ZodType } = caps,
      ): unknown[] {
        return def.input.safeParse(args).error?.issues ?? [];
      }

      /** `count` keys a case fold maps onto `query`, each a distinct spelling led by `prefix`. */
      function queryVariants(count: number, prefix = ''): Record<string, string> {
        return Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `${prefix}query${i.toString(2).padStart(17, '0').replaceAll('0', '-').replaceAll('1', '_')}`,
            'y',
          ]),
        );
      }

      /** `count` root keys named after their index, each led by `prefix`. */
      function indexedKeys(count: number, prefix: string): Record<string, number> {
        return Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, 1]));
      }

      /**
       * The fastest thread-CPU milliseconds of a rejection of `args` by `def`,
       * from the call to the response a transport writes.
       */
      function rejectionCost(args: Record<string, unknown>, def: unknown = caps): Promise<number> {
        return cpuMsAsync(async () => JSON.stringify(await reject(def, args)));
      }

      it('keeps a rejection within the caps byte for byte: ten issues, whole', async () => {
        const args = { query: 'x', items: Array(10).fill(true) };
        const result = await reject(caps, args);

        const message = `${PREAMBLE}${TEN.map(wrongItem).join(', ')}`;
        const recovery = TEN.map(sendItem).join(' ');
        expect(envelope(result)).toEqual({
          code: JsonRpcErrorCode.InvalidParams,
          message,
          data: {
            issues: zodIssues(args),
            reason: 'invalid_arguments',
            recovery: { hint: recovery },
            requestId: REQUEST_ID,
          },
        });
        expect(Object.keys(envelope(result).data ?? {})).toEqual([
          'issues',
          'reason',
          'recovery',
          'requestId',
        ]);
        expect(text(result)).toBe(
          `Error: ${message}\n\nRecovery: ${recovery}\n\n` +
            `(reason invalid_arguments · request ${REQUEST_ID})`,
        );
      });

      it(
        'renders the first 10 of 50,000 issues, counts the rest, and keeps Zod’s first 10',
        async () => {
          const args = { query: 'x', items: Array(50_000).fill(true) };
          const result = await reject(caps, args);

          const { data, message } = envelope(result);
          expect(message).toBe(`${PREAMBLE}${TEN.map(wrongItem).join(', ')} (+49990 more)`);
          expect(message.endsWith(`${wrongItem(9)} (+49990 more)`)).toBe(true);
          expect(hint(result)).toBe(`${TEN.map(sendItem).join(' ')} (+49990 more)`);
          expect(data?.issues).toEqual(zodIssues(args).slice(0, 10));
          expect(data).toMatchObject({ issuesCount: 50_000 });
          expect(Object.keys(data ?? {})).toEqual([
            'issues',
            'issuesCount',
            'reason',
            'recovery',
            'requestId',
          ]);
          expect(Buffer.byteLength(text(result))).toBeLessThan(4 * 1_024);
          expect(
            Buffer.byteLength(JSON.stringify((result as CallToolResult).structuredContent)),
          ).toBeLessThan(4 * 1_024);
        },
        LARGE_TIMEOUT_MS,
      );

      it.each([
        ['1,000 wrong-type items', { query: 'x', items: Array(1_000).fill(true) }],
        ['10,000 wrong-type items', { query: 'x', items: Array(10_000).fill(true) }],
        ['349,488 empty objects, a 1 MiB request', { query: 'x', items: Array(349_488).fill({}) }],
      ])(
        'answers %s with a response under 8 KiB',
        async (_label, args) => {
          const result = await reject(caps, args);

          expect(envelope(result).data).toMatchObject({ issuesCount: args.items.length });
          expect(responseBytes(result)).toBeLessThan(8 * 1_024);
        },
        LARGE_TIMEOUT_MS,
      );

      it('cuts each line of a long enum list at 1,024 characters and keeps the hint the message’s text', async () => {
        const result = await reject(caps, { query: 'x', choices: Array(12).fill('nope') });

        const detail = envelope(result).message.replace(PREAMBLE, '');
        expect(detail.endsWith(' (+2 more)')).toBe(true);
        const lines = detail.replace(/ \(\+2 more\)$/, '').split(/, (?=choices\.\d+: )/);
        expect(lines).toHaveLength(10);
        for (const [i, line] of lines.entries()) {
          expect(
            line.startsWith(`choices.${i}: Invalid option: expected one of "option_value_0000"`),
          ).toBe(true);
          expect(line).toHaveLength(1_025);
          expect(line.endsWith('…')).toBe(true);
        }
        expect(hint(result)).toBe(detail);
        expect(text(result)).not.toContain('Recovery:');
        expect(responseBytes(result)).toBeLessThan(64 * 1_024);

        const [issue] = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
        const zodMessage = `Invalid option: expected one of ${LONG_ENUM.map((v) => JSON.stringify(v)).join('|')}`;
        expect(issue).toEqual({
          code: 'invalid_value',
          values: LONG_ENUM.slice(0, 10),
          valuesCount: 400,
          path: ['choices', 0],
          message: zodMessage.slice(0, 1_024),
          messageLength: zodMessage.length,
        });
      });

      it('keeps the first 1,024 characters of a 200,000-character unknown key, with its length', async () => {
        const key = 'k'.repeat(200_000);
        const result = await reject(caps, { query: 'x', [key]: 1 });

        const zodMessage = `Unrecognized key: "${key}"`;
        expect(envelope(result).data?.issues).toEqual([
          {
            code: 'unrecognized_keys',
            keys: [key.slice(0, 1_024)],
            keysLengths: [200_000],
            path: [],
            message: zodMessage.slice(0, 1_024),
            messageLength: zodMessage.length,
          },
        ]);
        expect(envelope(result).message).toBe(`${PREAMBLE}${cutLine(zodMessage)}`);
        expect(hint(result)).toBe(cutLine(`Unknown key ${key}. ${ACCEPTS}`));
        expect(hint(result)).toHaveLength(1_025);
      });

      it('keeps the first 10 of 1,000 unknown keys, with the count', async () => {
        const keys = Array.from({ length: 1_000 }, (_, i) => String(i).padEnd(200, 'm'));
        const result = await reject(caps, {
          query: 'x',
          ...Object.fromEntries(keys.map((key) => [key, 1])),
        });

        const [issue] = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
        expect(issue?.keys).toEqual(keys.slice(0, 10));
        expect(issue?.keysCount).toBe(1_000);
        expect(issue).not.toHaveProperty('keysLengths');
        expect(hint(result)).toBe(cutLine(`Unknown keys ${keys.join(', ')}. ${ACCEPTS}`));
      });

      it('keeps the first 10 of 1,000 dropped keys, with the count, in a sentence of at most 1,025 characters', async () => {
        const dropped = Array.from({ length: 1_000 }, (_, i) => `_k${i}`);
        const result = await reject(caps, {
          query: 1.5,
          ...Object.fromEntries(dropped.map((key) => [key, 1])),
        });

        expect(envelope(result).data).toMatchObject({
          input: { aliased: [], ignored: dropped.slice(0, 10), ignoredCount: 1_000 },
        });
        const sent = 'Send query as a string, not a number. ';
        const recovery = hint(result) ?? '';
        expect(recovery.startsWith(sent)).toBe(true);
        const sentence = recovery.slice(sent.length);
        expect(sentence).toBe(
          cutLine(
            `Dropped undeclared keys ${dropped.slice(0, -1).join(', ')} and ${dropped.at(-1)}.`,
          ),
        );
      });

      it('cuts an alias-collision sentence that names thousands of spellings', async () => {
        const variants = queryVariants(2_000);
        const result = await reject(caps, { query: 'x', ...variants });

        const names = Object.keys(variants);
        expect(hint(result)).toBe(
          cutLine(
            `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are aliases of query; ` +
              'send only one of them.',
          ),
        );
        expect(hint(result)).toHaveLength(1_025);
      });

      it('counts an unknown-key issue as one entry, however many keys and aliases it names', async () => {
        const result = await reject(caps, {
          query: 'x',
          items: Array(10).fill(true),
          ...queryVariants(2_000),
        });

        // Zod reports the root's unknown keys after its fields, so they are the 11th entry.
        expect(envelope(result).message).toBe(
          `${PREAMBLE}${TEN.map(wrongItem).join(', ')} (+1 more)`,
        );
        expect(hint(result)).toBe(`${TEN.map(sendItem).join(' ')} (+1 more)`);
      });

      it('answers a two-branch union of 10,000 wrong-type items under 8 KiB, every level cut', async () => {
        const result = await reject(caps, { query: 'x', either: Array(10_000).fill(true) });

        expect(responseBytes(result)).toBeLessThan(8 * 1_024);
        const [issue] = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
        expect(issue).toMatchObject({ code: 'invalid_union', errorsLengths: [10_000, 10_000] });
        const branches = issue?.errors as unknown[][];
        expect(branches.map((branch) => branch.length)).toEqual([10, 10]);
        const detail = envelope(result).message.replace(PREAMBLE, '');
        expect(detail).toHaveLength(1_025);
        expect(hint(result)).toBe(detail);
      });

      it('cuts a path past 10 segments in data.issues, with the count, and renders it whole', async () => {
        let value: unknown = true;
        for (let level = 0; level < 11; level++) value = [value];
        const result = await reject(caps, { query: 'x', deep: value });

        const path = ['deep', ...Array(11).fill(0)];
        const [issue] = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
        expect(issue).toMatchObject({ path: path.slice(0, 10), pathCount: 12 });
        expect(hint(result)).toBe(`Send ${path.join('.')} as a string, not a boolean.`);
      });

      describe('caller data a custom issue carries', () => {
        /** Rejects every call with a custom issue whose `params` is the caller's payload. */
        const echoes = tool('echo_tool', {
          description: 'Rejects every payload, echoing it in the issue.',
          input: z
            .object({ payload: z.unknown().describe('Payload.') })
            .superRefine((value, ctx) => {
              ctx.addIssue({
                code: 'custom',
                message: 'bad',
                params: value.payload as Record<string, unknown>,
              });
            }),
          output: ok,
          handler: pass,
        });

        /** `count` keys named after their index, each holding it. */
        const indexed = (count: number) =>
          Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, i]));

        /** The one issue `payload`'s rejection carries in `data.issues`. */
        async function carriedIssue(payload: unknown): Promise<Record<string, unknown>> {
          const result = await reject(echoes, { payload });
          const issues = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
          expect(issues).toHaveLength(1);
          return issues[0] as Record<string, unknown>;
        }

        it('keeps a payload within the caps whole', async () => {
          const payload = {
            ...indexed(7),
            ['p'.repeat(1_024)]: ['x'.repeat(1_024)],
            nested: { a: 'b' },
            rows: [{ id: 1, tags: ['t'] }],
          };
          const result = await reject(echoes, { payload });

          expect(envelope(result).data?.issues).toEqual(zodIssues({ payload }, echoes));
        });

        it('keeps the first 10 of 10,000 keys, the count beside them', async () => {
          const result = await reject(echoes, { payload: indexed(10_000) });

          const [zodIssue] = zodIssues({ payload: indexed(10_000) }, echoes) as Array<
            Record<string, unknown>
          >;
          const [issue] = (envelope(result).data?.issues ?? []) as Array<Record<string, unknown>>;
          expect(issue).toEqual({ ...zodIssue, params: indexed(10), paramsCount: 10_000 });
          const keys = Object.keys(issue ?? {});
          expect(keys.indexOf('paramsCount')).toBe(keys.indexOf('params') + 1);
          expect(responseBytes(result)).toBeLessThan(4 * 1_024);
        });

        it('keeps the first 1,024 characters of a 100,000-character key, its length beside it', async () => {
          const key = 'q'.repeat(100_000);
          const issue = await carriedIssue({ [key]: 1 });

          const kept = key.slice(0, 1_024);
          expect(issue.params).toEqual({ [kept]: 1, [`${kept}KeyLength`]: 100_000 });
          expect(issue).not.toHaveProperty('paramsCount');
        });

        it('leaves out a key a record or an earlier cut key takes, and counts it', async () => {
          const prefix = 'p'.repeat(1_024);
          const issue = await carriedIssue({
            a: 'x'.repeat(2_000),
            aLength: 3,
            [`${prefix}one`]: 1,
            [`${prefix}two`]: 2,
          });

          expect(issue.params).toEqual({
            a: 'x'.repeat(1_024),
            aLength: 2_000,
            [prefix]: 1,
            [`${prefix}KeyLength`]: 1_027,
          });
          expect(issue.paramsCount).toBe(4);
        });

        it('records an object a list holds past 10 keys in the list’s lengths', async () => {
          const issue = await carriedIssue({ list: [indexed(11), 'short'] });

          expect(issue.params).toEqual({ list: [indexed(10), 'short'], listLengths: [11, 5] });
        });

        it('keeps two levels of nesting below the issue or an object a list holds, each deeper list or object empty with its count', async () => {
          const issue = await carriedIssue({
            a: { b: { c: 1 }, d: [[1, 2], 3] },
            rows: [{ f: { g: [1] } }],
          });

          expect(issue.params).toEqual({
            a: { b: {}, bCount: 1, d: [], dCount: 2 },
            rows: [{ f: { g: [1] } }],
          });
        });

        it('keeps a caller’s own `__proto__` key as a key of a plain object, cut like any other (#733)', async () => {
          // Twelve keys, so the payload is past the key cap and copied; the
          // first is the own `__proto__` key JSON gives a wire body.
          const payload = JSON.parse(
            `{"__proto__":{"polluted":true},${Array.from({ length: 11 }, (_, i) => `"k${i}":${i}`).join(',')}}`,
          ) as Record<string, unknown>;
          const issue = await carriedIssue(payload);

          const params = issue.params as Record<string, unknown>;
          expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
          expect(Object.entries(params)).toEqual([
            ['__proto__', { polluted: true }],
            ...Array.from({ length: 9 }, (_, i) => [`k${i}`, i]),
          ]);
          expect(issue.paramsCount).toBe(12);
        });

        it.each([
          ['nested lists', 5],
          ['nested objects', 5],
        ])('answers %s five levels deep and ten wide under 8 KiB', async (label, depth) => {
          const grow = (level: number): unknown => {
            if (level === 0) return 'leafleaf';
            const entries = Array.from({ length: 10 }, () => grow(level - 1));
            return label === 'nested lists'
              ? entries
              : Object.fromEntries(entries.map((entry, i) => [`k${i}`, entry]));
          };
          const result = await reject(echoes, { payload: { tree: grow(depth) } });

          expect(responseBytes(result)).toBeLessThan(8 * 1_024);
        });
      });

      it('names the first 10 missing fields in the Provide sentence and counts the rest', async () => {
        const result = await reject(twelve, {});

        const missing = Array.from({ length: 10 }, (_, i) => `f${i}`);
        expect(envelope(result).message).toBe(
          'Input validation error: Invalid arguments for tool twelve_tool: ' +
            missing
              .map((f) => `${f}: Invalid input: expected string, received undefined`)
              .join(', ') +
            ' (+2 more)',
        );
        expect(hint(result)).toBe(`Provide ${missing.slice(0, -1).join(', ')} and f9. (+2 more)`);
      });

      it('cuts every hint sentence a caller-sized path runs past 1,024 characters', async () => {
        const key = (c: string) => c.repeat(2_000);
        const missing = await reject(caps, {
          query: 'x',
          rows: { [key('a')]: {}, [key('b')]: {}, [key('c')]: {} },
        });
        const wrongType = await reject(caps, { query: 'x', weights: { [key('w')]: 'high' } });

        expect(hint(missing)).toBe(
          cutLine(`Provide rows.${key('a')}.id, rows.${key('b')}.id and rows.${key('c')}.id.`),
        );
        for (const line of envelope(missing).message.replace(PREAMBLE, '').split(', ')) {
          expect(line).toHaveLength(1_025);
        }
        expect(hint(wrongType)).toBe(
          cutLine(`Send weights.${key('w')} as a number, not a string.`),
        );
      });

      it('closes the issue sentences with the count, before what pre-validation changed', async () => {
        const result = await reject(caps, { QUERY: 'x', items: Array(12).fill(true) });

        expect(hint(result)).toBe(
          `${TEN.map(sendItem).join(' ')} (+2 more) Validated QUERY as query.`,
        );
        expect(envelope(result).data).toMatchObject({
          input: { aliased: [{ alias: 'QUERY', target: 'query' }], ignored: [] },
          issuesCount: 12,
        });
      });

      it.each([
        ['wrong-type items', (n: number) => ({ query: 'x', items: Array(n).fill(true) })],
        ['unknown root keys', (n: number) => ({ query: 'x', ...indexedKeys(n, 'k') })],
        [
          'dropped keys beside a bad value',
          (n: number) => ({ query: 1.5, ...indexedKeys(n, '_k') }),
        ],
        [
          'wrong-type items under a two-branch union',
          (n: number) => ({ query: 'x', either: Array(n).fill(true) }),
        ],
        [
          'case-style spellings of a key sent beside it',
          (n: number) => ({ query: 'x', ...queryVariants(n) }),
        ],
        [
          'underscore spellings of a key the drop discarded',
          (n: number) => ({ query: 'x', weights: 'z', ...queryVariants(n, '_') }),
        ],
      ])(
        'answers %s in time linear in their count, the response under 8 KiB',
        async (_label, args) => {
          const at5k = await rejectionCost(args(5_000));
          const at20k = await rejectionCost(args(20_000));
          const at80k = await rejectionCost(args(80_000));

          // 16× the input: linear is ~16×, a pass per issue over the issues ~256×.
          expect(at80k / at5k).toBeLessThan(64);
          expect(at20k / at5k).toBeLessThan(12);
          // Tens of ms on Bun, a few hundred at most on Node with coverage.
          expect(at80k).toBeLessThan(2_000);
          expect(responseBytes(await reject(caps, args(80_000)))).toBeLessThan(8 * 1_024);
        },
        CPU_COST_TIMEOUT_MS,
      );

      describe('a recursive union whose branches share one clause list', () => {
        /**
         * The common filter shape. Its `and` and `or` branches both parse the
         * same clause list, and Zod parses each clause once and lists the
         * clause's issues under both, so the issue tree a bad leaf raises is
         * 2^depth issues wide while its distinct issues grow with the depth.
         */
        const Filter: z.ZodType = z.lazy(() =>
          z.union([
            z.object({ op: z.literal('and'), filters: z.array(Filter) }),
            z.object({ op: z.literal('or'), filters: z.array(Filter) }),
            z.object({ op: z.literal('eq'), field: z.string(), value: z.string() }),
          ]),
        );
        const filters = tool('filter_tool', {
          description: 'Filters rows.',
          input: z.object({ where: Filter.describe('Row filter.') }),
          output: ok,
          handler: pass,
        });

        /** One bad leaf, `value: 5`, under `depth` levels alternating `or` and `and`. */
        function nested(depth: number): Record<string, unknown> {
          let node: unknown = { op: 'eq', field: 'name', value: 5 };
          for (let level = 0; level < depth; level++) {
            node = { op: level % 2 ? 'and' : 'or', filters: [node] };
          }
          return { where: node };
        }

        /**
         * The whole rendering of {@link nested}'s rejection, worked out from the
         * union rule (#417, #447) rather than the factory's code: each branch's
         * issues joined on `; ` under their branch-relative paths, the branches
         * on ` or `. Twice as long per level, so only shallow depths are built.
         */
        function wholeRendering(depth: number): string {
          let text =
            'op: Invalid input: expected "and"; filters: Invalid input: expected array, received undefined' +
            ' or op: Invalid input: expected "or"; filters: Invalid input: expected array, received undefined' +
            ' or value: Invalid input: expected string, received number';
          for (let level = 0; level < depth; level++) {
            const op = level % 2 ? 'and' : 'or';
            const branch = (tag: string) =>
              `${tag === op ? '' : `op: Invalid input: expected "${tag}"; `}filters.0: ${text}`;
            const eq =
              'op: Invalid input: expected "eq"; field: Invalid input: expected string, received undefined;' +
              ' value: Invalid input: expected string, received undefined';
            text = [branch('and'), branch('or'), eq].join(' or ');
          }
          return `where: ${text}`;
        }

        /**
         * The first `limit` issues in `issues`, in document order — each one
         * followed by the issues of its union branches — without its branches
         * or the counts a cut writes beside a field.
         */
        function listed(issues: readonly unknown[], limit = Number.POSITIVE_INFINITY): unknown[] {
          const found: unknown[] = [];
          const visit = (list: readonly unknown[]): void => {
            for (const issue of list) {
              if (found.length >= limit) return;
              found.push(
                Object.fromEntries(
                  Object.entries(issue as Record<string, unknown>).filter(
                    ([key]) => key !== 'errors' && !/(Count|Length|Lengths)$/.test(key),
                  ),
                ),
              );
              for (const branch of (issue as { errors?: unknown[][] }).errors ?? []) visit(branch);
            }
          };
          visit(issues);
          return found;
        }

        it('renders the message and the hint as the first 1,024 characters of the whole rendering', async () => {
          for (let depth = 0; depth <= 14; depth++) {
            const result = await reject(filters, nested(depth));
            const whole = wholeRendering(depth);
            const expected = whole.length > 1_024 ? cutLine(whole) : whole;

            expect(detail(result, 'filter_tool'), `depth ${depth}`).toBe(expected);
            expect(hint(result), `depth ${depth}`).toBe(expected);
          }
        });

        it('names the bad leaf and what it expected at depth 14', async () => {
          const result = await reject(filters, nested(14));
          const rendered = detail(result, 'filter_tool');

          expect(rendered.startsWith('where: filters.0: op: Invalid input: expected "and"; ')).toBe(
            true,
          );
          expect(rendered.match(/filters\.0: /g)?.length).toBeGreaterThanOrEqual(14);
          expect(rendered).toContain('value: Invalid input: expected string, received number');
          expect(text(result)).not.toContain('Recovery:');
        });

        it('keeps the issues of a rejection within 30 issues whole', async () => {
          const args = nested(1);
          const result = await reject(filters, args);

          expect(listed(zodIssues(args, filters))).toHaveLength(17);
          expect(envelope(result).data?.issues).toEqual(zodIssues(args, filters));
        });

        it('carries the first 30 issues in document order past them, the branch count beside each cut', async () => {
          // Ascending, so a rejection that doubles per level fails at 3 rather than running on.
          for (const depth of [3, 4, 14, 24]) {
            const args = nested(depth);
            const result = await reject(filters, args);

            const issues = envelope(result).data?.issues ?? [];
            expect(listed(issues), `depth ${depth}`).toEqual(listed(zodIssues(args, filters), 30));
            // The outermost union keeps the branch the budget ran out in, and counts all three.
            expect(issues).toHaveLength(1);
            expect(issues[0]).toMatchObject({
              code: 'invalid_union',
              path: ['where'],
              errorsCount: 3,
            });
            expect((issues[0] as { errors: unknown[] }).errors).toHaveLength(1);
            expect(envelope(result).data).not.toHaveProperty('issuesCount');
          }
        });

        it('answers one bad leaf under 8 KiB at every depth from 3 to 24', async () => {
          // Ascending, so a result that doubles per level fails at 3 rather than running on.
          for (let depth = 3; depth <= 24; depth++) {
            const result = await reject(filters, nested(depth));
            expect(responseBytes(result), `depth ${depth}`).toBeLessThan(8 * 1_024);
          }
        });

        it(
          'answers one bad leaf in time linear in its depth',
          async () => {
            const costs: number[] = [];
            await rejectionCost(nested(8), filters);
            for (const depth of [8, 12, 16, 20, 24]) {
              const cost = await rejectionCost(nested(depth), filters);
              // Checked per depth, so a walk that doubles per level fails at 16 rather than running on.
              expect(cost, `depth ${depth}`).toBeLessThan(100);
              costs.push(cost);
            }

            // 3× the depth: linear is ~3×, quadratic 9×, a walk of every path 65,536×.
            expect(costs[4]! / costs[0]!).toBeLessThan(6);
          },
          CPU_COST_TIMEOUT_MS,
        );
      });
    });
  });

  // -----------------------------------------------------------------------
  // Error handling
  // -----------------------------------------------------------------------

  describe('Error handling', () => {
    it('should catch plain Error and emit structuredContent.error with code + message', async () => {
      const def = tool('failing_tool', {
        description: 'Throws.',
        input: z.object({}),
        output: z.object({}),
        handler: () => {
          throw new Error('something broke');
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      expect(result.isError).toBe(true);
      // A classified plain Error appends no reason or hint, only the request term (#576).
      expect((firstBlock(result) as { text: string }).text).toBe(
        `Error: something broke\n\n(request ${REQUEST_ID})`,
      );
      // _meta.error is no longer emitted — error data lives on structuredContent.error
      expect(result._meta).toBeUndefined();
      // Plain errors get classified as InternalError, with the request id as their only data
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.InternalError,
          message: 'something broke',
          data: { requestId: REQUEST_ID },
        },
      });
    });

    it('should catch McpError and surface code + message + data via structuredContent.error', async () => {
      const def = tool('mcp_error_tool', {
        description: 'Throws McpError.',
        input: z.object({}),
        output: z.object({}),
        handler: () => {
          throw new McpError(JsonRpcErrorCode.NotFound, 'Item not found', { id: '123' });
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      expect(result.isError).toBe(true);
      expect((firstBlock(result) as { text: string }).text).toContain('Item not found');
      expect(result._meta).toBeUndefined();
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: 'Item not found',
          data: { id: '123', requestId: REQUEST_ID },
        },
      });
    });

    it('should handle ZodError from handler (not input validation) as error', async () => {
      const def = tool('zod_throw_tool', {
        description: 'Internal Zod parse fails.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: () => {
          // Simulate handler internally parsing bad data
          z.object({ required: z.string() }).parse({});
          return { ok: true };
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      expect(result.isError).toBe(true);
      // ZodError data.issues should appear in structuredContent.error
      const sc = result.structuredContent as { error: { data?: { issues?: unknown[] } } };
      expect(sc.error.data?.issues).toBeDefined();
    });

    it('should mirror data.recovery.hint into content[] text when present', async () => {
      const def = tool('recovery_tool', {
        description: 'Throws with recovery hint.',
        input: z.object({}),
        output: z.object({}),
        handler: () => {
          throw new McpError(JsonRpcErrorCode.NotFound, 'No items returned', {
            reason: 'no_match',
            recovery: { hint: 'Try the search tool with broader terms.' },
          });
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      expect(result.isError).toBe(true);
      const text = (firstBlock(result) as { text: string }).text;
      // content[] text carries the recovery hint for format()-only clients (Claude Desktop)
      expect(text).toContain('No items returned');
      expect(text).toContain('Recovery: Try the search tool with broader terms.');
      // structuredContent.error.data.recovery.hint carries the hint for structuredContent-only clients (Claude Code)
      const sc = result.structuredContent as {
        error: { data?: { recovery?: { hint?: string } } };
      };
      expect(sc.error.data?.recovery?.hint).toBe('Try the search tool with broader terms.');
    });

    it('should not append recovery section when data.recovery.hint is missing and no contract declares one', async () => {
      const def = tool('no_recovery_tool', {
        description: 'Throws without recovery hint.',
        input: z.object({}),
        output: z.object({}),
        handler: () => {
          throw new McpError(JsonRpcErrorCode.InternalError, 'Boom', { reason: 'boom' });
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      const text = (firstBlock(result) as { text: string }).text;
      // The reason still renders on the terms line (#458); only the
      // `Recovery:` line is absent — the tool declares no errors[] to fill it from.
      expect(text).toBe(`Error: Boom\n\n(reason boom · request ${REQUEST_ID})`);
      expect(text).not.toContain('Recovery:');
    });

    it('should ignore non-string recovery.hint', async () => {
      const def = tool('bad_recovery_tool', {
        description: 'Throws with malformed recovery.',
        input: z.object({}),
        output: z.object({}),
        handler: () => {
          throw new McpError(JsonRpcErrorCode.InternalError, 'Boom', {
            recovery: { hint: 42 },
          });
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext());

      const text = (firstBlock(result) as { text: string }).text;
      expect(text).toBe(`Error: Boom\n\n(request ${REQUEST_ID})`);
    });
  });

  describe('an SDK ProtocolError the handler throws (#828)', () => {
    const elicitations = [
      {
        mode: 'url' as const,
        message: 'Sign in to continue.',
        url: 'https://example.com/sign-in',
        elicitationId: 'e1',
      },
    ];

    /** A tool whose handler throws `thrown()`. */
    const throwing = (thrown: () => unknown) =>
      createToolHandler(
        tool('protocol_error_tool', {
          description: 'Throws an SDK error.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('Never returned.') }),
          handler: () => {
            throw thrown();
          },
        }) as AnyToolDefinition,
        services,
        notifiers,
      );

    /** The `Error in tool:` records the call wrote, as `[level, message, errorCode]`. */
    const errorRecords = () =>
      (['error', 'notice', 'info'] as const).flatMap((level) =>
        mockLogger[level].mock.calls
          .filter(([message]) => String(message).startsWith('Error in tool:'))
          .map(([message, context]) => [
            level,
            message,
            (context as { extra: { errorCode: unknown } }).extra.errorCode,
          ]),
      );

    it('keeps its code, message, and object data in structuredContent.error, with the request id', async () => {
      const result = await throwing(() => new ProtocolError(-32099, 'custom', { detail: 1 }))(
        {},
        makeServerContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: { code: -32099, message: 'custom', data: { detail: 1, requestId: REQUEST_ID } },
      });
      expect((firstBlock(result) as { text: string }).text).toBe(
        `Error: custom\n\n(request ${REQUEST_ID})`,
      );
      expect(errorRecords()).toEqual([
        ['error', 'Error in tool:protocol_error_tool: custom', -32099],
      ]);
    });

    it('leaves the measured region as the McpError it stands for, which the completion record and span classify', async () => {
      let leftMeasurement: unknown;
      vi.mocked(measureToolExecution).mockImplementationOnce(async (fn, context) => {
        try {
          return await fn(context as never, () => {});
        } catch (error) {
          leftMeasurement = error;
          throw error;
        }
      });

      await throwing(() => new ResourceNotFoundError('sdk://gone'))({}, makeServerContext());

      expect(leftMeasurement).toBeInstanceOf(McpError);
      expect(ErrorHandler.determineErrorCode(leftMeasurement)).toBe(JsonRpcErrorCode.InvalidParams);
    });

    it('hands a UrlElicitationRequiredError back to the SDK after logging it, and writes no failure payload', async () => {
      Object.assign(mockConfig, {
        logToolFailurePayloads: true,
        logToolFailurePayloadMaxBytes: 4096,
      });
      try {
        const rejection = await throwing(() => new UrlElicitationRequiredError(elicitations))(
          {},
          makeServerContext(),
        ).then(
          () => expect.unreachable('expected the call to reject'),
          (error: unknown) => error,
        );

        expect(rejection).toBeInstanceOf(ProtocolError);
        expect(rejection).toMatchObject({
          code: -32042,
          message: 'URL elicitation required',
          data: { elicitations, requestId: REQUEST_ID },
        });
        expect(errorRecords()).toEqual([
          ['error', 'Error in tool:protocol_error_tool: URL elicitation required', -32042],
        ]);
        const payloads = mockLogger.error.mock.calls.filter(([message]) =>
          String(message).startsWith(TOOL_FAILURE_PAYLOAD_MESSAGE_PREFIX),
        );
        expect(payloads).toEqual([]);
      } finally {
        Object.assign(mockConfig, {
          logToolFailurePayloads: undefined,
          logToolFailurePayloadMaxBytes: undefined,
        });
      }
    });

    it('keeps an McpError a handler built with -32042 a tool result', async () => {
      const result = await throwing(
        () => new McpError(-32042 as JsonRpcErrorCode, 'Sign in first.', { elicitations }),
      )({}, makeServerContext());

      expect(result.isError).toBe(true);
      expect(envelope(result)).toEqual({
        code: -32042,
        message: 'Sign in first.',
        data: { elicitations, requestId: REQUEST_ID },
      });
    });

    it('settles a UrlElicitationRequiredError thrown after the abort as RequestCancelled', async () => {
      const result = await throwing(() => new UrlElicitationRequiredError(elicitations))(
        {},
        makeServerContext({ signal: AbortSignal.abort('client disconnected') }),
      );

      expect(result.isError).toBe(true);
      expect(envelope(result)).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'URL elicitation required',
      });
    });
  });

  // -----------------------------------------------------------------------
  // content[] error text — branchable terms (#458) and hint repeats (#459)
  // -----------------------------------------------------------------------

  describe('content[] error text (#458, #459)', () => {
    /** The rendered `content[]` text of an error result. */
    const rendered = (result: CallToolResult): string =>
      ((result.content as ContentBlock[])[0] as { text: string }).text;

    /** Drives a handler that throws `thrown` through the production factory. */
    async function throwing(thrown: unknown): Promise<HandlerResult> {
      const def = tool('text_probe', {
        description: 'Throws a supplied value.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => {
          throw thrown;
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return await handler({}, makeServerContext());
    }

    describe('branchable terms (#458)', () => {
      it('renders reason and retryable after the message and the Recovery line', () => {
        const text = rendered(
          buildToolErrorResult(
            JsonRpcErrorCode.ValidationError,
            'Invalid id element "12,34" — send one identifier per element.',
            {
              reason: 'malformed_id',
              retryable: false,
              recovery: { hint: 'Submit one identifier per `ids` element.' },
            },
          ),
        );

        expect(text).toBe(
          'Error: Invalid id element "12,34" — send one identifier per element.\n\n' +
            // Escaped so the backticks read back rather than open a code span (#760).
            'Recovery: Submit one identifier per \\`ids\\` element.\n\n' +
            '(reason malformed_id · not retryable)',
        );
      });

      it('renders a retryable contract entry as `retryable`', () => {
        const text = rendered(
          buildToolErrorResult(JsonRpcErrorCode.RateLimited, 'Queue at capacity.', {
            reason: 'queue_full',
            retryable: true,
          }),
        );

        expect(text).toBe('Error: Queue at capacity.\n\n(reason queue_full · retryable)');
      });

      it.each([
        ['a reason with no retryable', { reason: 'no_match' }, '(reason no_match)'],
        ['a bare retryable true', { retryable: true }, '(retryable)'],
        ['a bare retryable false', { retryable: false }, '(not retryable)'],
      ])('renders %s', (_label, data, expected) => {
        expect(rendered(buildToolErrorResult(JsonRpcErrorCode.NotFound, 'Boom', data))).toBe(
          `Error: Boom\n\n${expected}`,
        );
      });

      it.each([
        ['no data at all', undefined],
        ['data carrying neither field', { itemId: '123' }],
        ['a non-boolean retryable', { retryable: 'yes' }],
        ['an empty-string reason', { reason: '' }],
      ])('appends no line for %s', async (_label, data) => {
        expect(
          rendered(
            buildToolErrorResult(
              JsonRpcErrorCode.InternalError,
              'Boom',
              data as Record<string, unknown> | undefined,
            ),
          ),
        ).toBe('Error: Boom');
      });

      it('renders the framework reason on an argument rejection, with no retryable term', async () => {
        const def = tool('reason_reject_tool', {
          description: 'Rejects unknown keys.',
          input: z.object({ query: z.string().describe('Search query.') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: () => ({ ok: true }),
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = await handler({ query: 'ok', salt: true }, makeServerContext());
        const text = rendered(result as CallToolResult);

        expect(text.endsWith(`\n\n(reason invalid_arguments · request ${REQUEST_ID})`)).toBe(true);
        expect(text).not.toContain('retryable');
      });

      it('keeps the numeric code and data.issues out of content[]', async () => {
        const def = tool('code_free_tool', {
          description: 'Rejects a wrong type.',
          input: z.object({ lat: z.number().describe('Latitude.') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: () => ({ ok: true }),
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = await handler({ lat: 'x' }, makeServerContext());
        const text = rendered(result as CallToolResult);

        expect(text).not.toContain('-32602');
        expect(text).not.toContain('"code"');
        expect(text).not.toContain('invalid_type');
        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(envelope(result).data?.issues).toBeDefined();
      });

      it('leaves structuredContent the thrown envelope plus the request id', async () => {
        const data = { reason: 'no_match', retryable: false, recovery: { hint: 'Broaden it.' } };
        const result = await throwing(new McpError(JsonRpcErrorCode.NotFound, 'Nothing.', data));

        expect((result as CallToolResult).structuredContent).toEqual({
          error: {
            code: JsonRpcErrorCode.NotFound,
            message: 'Nothing.',
            data: { ...data, requestId: REQUEST_ID },
          },
        });
      });

      describe('retry after (#627)', () => {
        /** A rate-limit failure's data, carrying `retryAfter` when one is given. */
        const rateLimitData = (...retryAfter: unknown[]) => ({
          reason: 'pacer_shed',
          retryable: true,
          ...(retryAfter.length > 0 && { retryAfter: retryAfter[0] }),
          requestId: 'UTFAC-QE0MB',
        });
        const termsLine = (data: Record<string, unknown>) =>
          rendered(buildToolErrorResult(JsonRpcErrorCode.RateLimited, 'Slow down.', data)).split(
            '\n\n',
          )[1];

        it.each([
          [31, 'retry after 31 s', 'retry after 31 s'],
          [0, 'retry after 0 s', 'retry after 0 s'],
          [1.5, 'retry after 1.5 s', 'retry after 1.5 s'],
          ['120', 'retry after `120`', 'retry after ⟨code_inline:120⟩'],
          [
            'Wed, 21 Oct 2015 07:28:00 GMT',
            'retry after `Wed, 21 Oct 2015 07:28:00 GMT`',
            'retry after ⟨code_inline:Wed, 21 Oct 2015 07:28:00 GMT⟩',
          ],
          ['a`b*_c', 'retry after ``a`b*_c``', 'retry after ⟨code_inline:a`b*_c⟩'],
          [' 7 ', 'retry after `  7  `', 'retry after ⟨code_inline: 7 ⟩'],
        ])(
          'renders %j between retryable and request, a number in seconds and a string as given',
          (value, term, read) => {
            const data = rateLimitData(value);
            const result = buildToolErrorResult(JsonRpcErrorCode.RateLimited, 'Slow down.', data);

            expect(termsLine(data)).toBe(
              `(reason pacer_shed · retryable · ${term} · request UTFAC-QE0MB)`,
            );
            for (const preset of ['commonmark', 'gfm'] as const) {
              expect(readCommonMark(rendered(result), preset)).toBe(
                `Error: Slow down.\n\n(reason pacer_shed · retryable · ${read} · request UTFAC-QE0MB)`,
              );
            }
            expect(result.structuredContent).toEqual({
              error: { code: JsonRpcErrorCode.RateLimited, message: 'Slow down.', data },
            });
          },
        );

        it.each([
          ['an empty string', ''],
          ['a string of whitespace alone', '   '],
          ['a string holding a line feed', '1\n2'],
          ['a string holding a carriage return', '1\r2'],
          ['a negative number', -1],
          ['NaN', Number.NaN],
          ['Infinity', Number.POSITIVE_INFINITY],
          ['a boolean', true],
          ['null', null],
          ['an object', {}],
          ['an array', [5]],
        ])('adds no term for %s', (_label, value) => {
          const data = rateLimitData(value);

          expect(termsLine(data)).toBe(termsLine(rateLimitData()));
          expect(termsLine(data)).toBe('(reason pacer_shed · retryable · request UTFAC-QE0MB)');
          expect(
            buildToolErrorResult(JsonRpcErrorCode.RateLimited, 'Slow down.', data)
              .structuredContent,
          ).toEqual({ error: { code: JsonRpcErrorCode.RateLimited, message: 'Slow down.', data } });
        });

        it('renders the wait of a pacer shed that fails a tool call', async () => {
          const pacer = createPacer({ name: 'upstream', maxConcurrent: 1, maxQueueDepth: 0 });
          let release = () => {};
          const held = pacer.run(
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
          );

          const def = tool('paced_probe', {
            description: 'Calls a paced upstream.',
            input: z.object({}),
            output: z.object({ ok: z.boolean().describe('ok') }),
            handler: async () => {
              await pacer.run(async () => {});
              return { ok: true };
            },
          });
          const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

          const result = (await handler({}, makeServerContext())) as CallToolResult;
          release();
          await held;
          pacer.dispose();

          expect(rendered(result)).toBe(
            'Error: No upstream request slot is open and the wait queue is full.\n\n' +
              'Recovery: A request limit was reached. Wait 1 second before repeating this call, and send fewer calls at once.\n\n' +
              `(reason pacer_shed · retry after 1 s · request ${REQUEST_ID})`,
          );
          expect(envelope(result).data).toMatchObject({ reason: 'pacer_shed', retryAfter: 1 });
        });
      });
    });

    describe('hint repeats (#459)', () => {
      const ok = z.object({ ok: z.boolean().describe('ok') });

      const exclusiveProbe = tool('exclusive_probe', {
        description: 'Accepts exactly one identifier list.',
        input: z
          .object({
            pmcids: z.array(z.string()).optional().describe('PMC identifiers.'),
            pmids: z.array(z.string()).optional().describe('PubMed identifiers.'),
          })
          .refine(
            (value) => [value.pmcids, value.pmids].filter(Boolean).length === 1,
            'Provide exactly one of `pmcids` or `pmids` (not zero, not more).',
          ),
        output: ok,
        handler: () => ({ ok: true }),
      });

      const tokenProbe = tool('token_probe', {
        description: 'Accepts a single-token query.',
        input: z.object({
          query: z
            .string()
            .refine((v) => !v.includes(' '), 'Use a single token; spaces are not supported.')
            .describe('Search query.'),
        }),
        output: ok,
        handler: () => ({ ok: true }),
      });

      async function reject(def: unknown, args: Record<string, unknown>): Promise<HandlerResult> {
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
        return await handler(args, makeServerContext());
      }

      it('drops the line when a root refinement hint repeats its own message', async () => {
        const result = await reject(exclusiveProbe, { pmcids: ['a'], pmids: ['b'] });

        expect(rendered(result as CallToolResult)).toBe(
          'Error: Input validation error: Invalid arguments for tool exclusive_probe: ' +
            'Provide exactly one of \\`pmcids\\` or \\`pmids\\` (not zero, not more).\n\n' +
            `(reason invalid_arguments · request ${REQUEST_ID})`,
        );
        expect(envelope(result).data?.recovery?.hint).toBe(
          'Provide exactly one of `pmcids` or `pmids` (not zero, not more).',
        );
      });

      it('drops the line when a field-level refinement hint restates its path and message', async () => {
        const result = await reject(tokenProbe, { query: 'two words' });

        expect(rendered(result as CallToolResult)).not.toContain('Recovery:');
        expect(envelope(result).message).toContain(
          'query: Use a single token; spaces are not supported.',
        );
        expect(envelope(result).data?.recovery?.hint).toBe(
          'query: Use a single token; spaces are not supported.',
        );
      });

      it('drops the line when a handler hint restates its message', async () => {
        const result = await throwing(
          new McpError(JsonRpcErrorCode.NotFound, 'No such record.', {
            recovery: { hint: 'No such record.' },
          }),
        );

        expect(rendered(result as CallToolResult)).toBe(
          `Error: No such record.\n\n(request ${REQUEST_ID})`,
        );
        expect((result as CallToolResult).structuredContent).toEqual({
          error: {
            code: JsonRpcErrorCode.NotFound,
            message: 'No such record.',
            data: { recovery: { hint: 'No such record.' }, requestId: REQUEST_ID },
          },
        });
      });

      it('keeps a hint the message matches only case-insensitively', async () => {
        const result = await throwing(
          new McpError(JsonRpcErrorCode.NotFound, 'No such record.', {
            recovery: { hint: 'no such record.' },
          }),
        );

        expect(rendered(result as CallToolResult)).toBe(
          `Error: No such record.\n\nRecovery: no such record.\n\n(request ${REQUEST_ID})`,
        );
      });

      it.each([
        [
          'an unknown key',
          { query: 'ok', salt: true },
          'Unknown key salt. This tool accepts: query, limit.',
        ],
        ['a missing required field', {}, 'Provide query.'],
        // A boolean, not an integer: an integer at a string field is repaired
        // before the rejection is built (#487).
        ['a wrong type', { query: true }, 'Send query as a string, not a boolean.'],
      ])('keeps the line for %s', async (_label, args, hint) => {
        const keeper = tool('keeper_tool', {
          description: 'Searches.',
          input: z.object({
            query: z.string().describe('Search query.'),
            limit: z.number().optional().describe('Maximum results.'),
          }),
          output: ok,
          handler: () => ({ ok: true }),
        });

        const result = await reject(keeper, args as Record<string, unknown>);

        expect(rendered(result as CallToolResult)).toContain(`\n\nRecovery: ${hint}\n\n`);
      });

      it('keeps the line for a multi-issue rejection, whose hint joins with spaces', async () => {
        const point = tool('multi_issue_tool', {
          description: 'Takes a coordinate.',
          input: z.object({
            lat: z.number().describe('Latitude.'),
            lon: z.number().describe('Longitude.'),
          }),
          output: ok,
          handler: () => ({ ok: true }),
        });

        const result = await reject(point, { lat: 'x' });

        expect(rendered(result as CallToolResult)).toContain(
          '\n\nRecovery: Send lat as a number, not a string. Provide lon.\n\n',
        );
      });

      it('drops the line for a union-branch rejection, whose hint restates the message', async () => {
        // Same shape as the field-level refinement above: the hint is the
        // branch sentence behind `court: `, exactly as the message renders it.
        const courts = tool('union_branch_tool', {
          description: 'Blank or a court code.',
          input: z.object({
            court: z
              .union([z.literal(''), z.enum(['CJEU', 'GC'])])
              .optional()
              .describe('Court, or blank for any.'),
          }),
          output: ok,
          handler: () => ({ ok: true }),
        });

        const result = await reject(courts, { court: 'bogus' });

        expect(rendered(result as CallToolResult)).toBe(
          'Error: Input validation error: Invalid arguments for tool union_branch_tool: ' +
            'court: Invalid option: expected one of "CJEU"\\|"GC"\n\n' +
            `(reason invalid_arguments · request ${REQUEST_ID})`,
        );
        expect(envelope(result).data?.recovery?.hint).toBe(
          'court: Invalid option: expected one of "CJEU"|"GC"',
        );
      });

      it('keeps the line when a union branch is one of several issues', async () => {
        const courts = tool('union_multi_tool', {
          description: 'A required facet plus an optional court code.',
          input: z.object({
            what: z.enum(['os', 'cpu']).describe('Facet to read.'),
            court: z
              .union([z.literal(''), z.enum(['CJEU', 'GC'])])
              .optional()
              .describe('Court, or blank for any.'),
          }),
          output: ok,
          handler: () => ({ ok: true }),
        });

        const result = await reject(courts, { court: 'bogus' });

        expect(rendered(result as CallToolResult)).toContain(
          '\n\nRecovery: Provide what. court: Invalid option: expected one of "CJEU"\\|"GC".\n\n',
        );
      });
    });

    describe('Markdown-active text (#760)', () => {
      const HINT = 'Call `list_apps` first, then pass one *exact* name.';
      const notRunning = tool('apps_probe', {
        description: 'Fails naming the app it was asked for.',
        input: z.object({ name: z.string().describe('App name.') }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: [
          {
            reason: 'not_running',
            code: JsonRpcErrorCode.NotFound,
            when: 'No running app matches the name.',
            recovery: HINT,
          },
        ],
        handler: (input, ctx) => {
          throw input.name.startsWith('Upstream')
            ? ctx.fail('not_running', input.name)
            : ctx.fail('not_running', `No running app matches ${JSON.stringify(input.name)}.`);
        },
      });

      it.each([
        ['emphasis', 'A*p*', 'No running app matches "A*p*".'],
        ['backslashes', 'My "App" \\ 2', 'No running app matches "My \\"App\\" \\\\ 2".'],
        ['a line-leading list marker', 'Upstream said:\n- item one', 'Upstream said:\n- item one'],
      ])(
        'reads back a message holding %s and the hint exactly, leaving structuredContent raw',
        async (_label, name, message) => {
          const handler = createToolHandler(notRunning as AnyToolDefinition, services, notifiers);
          const result = (await handler({ name }, makeServerContext())) as CallToolResult;

          expect(readCommonMark(rendered(result))).toBe(
            `Error: ${message}\n\nRecovery: ${HINT}\n\n(reason not_running · request ${REQUEST_ID})`,
          );
          expect(envelope(result)).toMatchObject({
            message,
            data: { reason: 'not_running', recovery: { hint: HINT } },
          });
        },
      );

      it('renders the escaped bytes for the hint', () => {
        expect(
          rendered(
            buildToolErrorResult(JsonRpcErrorCode.NotFound, 'Missing.', {
              recovery: { hint: HINT },
            }),
          ),
        ).toBe(
          'Error: Missing.\n\nRecovery: Call \\`list_apps\\` first, then pass one \\*exact\\* name.',
        );
      });

      it.each(['No running app matches "Safari".', 'limit: Too big: expected number to be <=50'])(
        'renders a plain message byte-identically: %s',
        (message) => {
          expect(
            rendered(buildToolErrorResult(JsonRpcErrorCode.NotFound, message, undefined)),
          ).toBe(`Error: ${message}`);
        },
      );

      it('escapes a reason that can open emphasis and reads it back', () => {
        const text = rendered(
          buildToolErrorResult(JsonRpcErrorCode.NotFound, 'Missing.', { reason: '_hidden_' }),
        );

        expect(text).toBe('Error: Missing.\n\n(reason \\_hidden\\_)');
        expect(readCommonMark(text)).toBe('Error: Missing.\n\n(reason _hidden_)');
      });

      it('decides the Recovery line on the raw strings, not the escaped ones', () => {
        // Raw, `a_x` contains `_x`; escaped, `\_x` is no substring of `a_x`.
        const text = rendered(
          buildToolErrorResult(JsonRpcErrorCode.NotFound, 'Use key a_x.', {
            recovery: { hint: '_x' },
          }),
        );

        expect(text).toBe('Error: Use key a_x.');
      });
    });

    describe('declared literals (#818)', () => {
      const TICKET = '_EywG0b*x';

      /**
       * What a parse of `Error: ${message}`, rendered with `literals`, reads as
       * under the rule the renderer implements, found by a plain scan: each
       * line's text between its edge whitespace, with every occurrence that
       * counts named as the code span it renders. An occurrence counts when it
       * does not start where the previous one ended and no letter, digit, or
       * `_` touches it; the leftmost wins, then the longest. An empty literal,
       * one holding a line break, and one holding a lone surrogate never count.
       */
      function readsAs(message: string, literals: readonly string[]): string {
        const usable = literals.filter(
          (literal) => literal !== '' && !/[\r\n]/.test(literal) && literal.isWellFormed(),
        );
        const touches = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
        const edge = (ch: string | undefined) => ch !== undefined && /[^\S\v\r]/u.test(ch);
        const lines = message.split('\n');
        return lines
          .map((line) => {
            let start = 0;
            while (edge(line[start])) start++;
            let end = line.length;
            while (end > start && edge(line[end - 1])) end--;
            const text = line.slice(start, end);
            let out = '';
            let ended = -1;
            for (let i = 0; i < text.length; ) {
              const free = i !== ended && !touches([...text.slice(0, i)].at(-1));
              const found = usable
                .filter(
                  (literal) =>
                    free &&
                    text.startsWith(literal, i) &&
                    !touches([...text.slice(i + literal.length)][0]),
                )
                .sort((a, b) => b.length - a.length)[0];
              if (found === undefined) {
                out += text[i];
                i++;
              } else {
                out += `⟨code_inline:${found}⟩`;
                i += found.length;
                ended = i;
              }
            }
            return `${line.slice(0, start)}${out}${line.slice(end)}`;
          })
          .join('\n');
      }

      async function call(def: unknown, args: Record<string, unknown>): Promise<CallToolResult> {
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
        return (await handler(args, makeServerContext())) as CallToolResult;
      }

      const foldseek = tool('foldseek_probe', {
        description: 'Fails quoting the ticket the caller must send back.',
        input: z.object({ ticket: z.string().describe('Ticket.') }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: [
          {
            reason: 'query_out_of_range',
            code: JsonRpcErrorCode.ValidationError,
            when: 'The query index is past the last query the ticket holds.',
            recovery: 'Re-call with a query index the ticket holds.',
          },
        ],
        handler: (input, ctx) => {
          throw ctx.fail(
            'query_out_of_range',
            `Foldseek ticket ${input.ticket} holds 2 queries.`,
            {
              recovery: {
                hint: `Re-call with ticket_id "${input.ticket}" and query between 0 and 1.`,
              },
            },
            { literals: [input.ticket] },
          );
        },
      });

      it('renders a declared value as a code span in the message and hint, reading back the raw text', async () => {
        const result = await call(foldseek, { ticket: TICKET });

        expect(rendered(result)).toBe(
          'Error: Foldseek ticket `_EywG0b*x` holds 2 queries.\n\n' +
            'Recovery: Re-call with ticket_id "`_EywG0b*x`" and query between 0 and 1.\n\n' +
            `(reason query_out_of_range · request ${REQUEST_ID})`,
        );
        for (const preset of ['commonmark', 'gfm'] as const) {
          expect(readCommonMark(rendered(result), preset)).toBe(
            'Error: Foldseek ticket ⟨code_inline:_EywG0b*x⟩ holds 2 queries.\n\n' +
              'Recovery: Re-call with ticket_id "⟨code_inline:_EywG0b*x⟩" and query between 0 and 1.\n\n' +
              `(reason query_out_of_range · request ${REQUEST_ID})`,
          );
        }
        expect(envelope(result)).toEqual({
          code: JsonRpcErrorCode.ValidationError,
          message: `Foldseek ticket ${TICKET} holds 2 queries.`,
          data: {
            reason: 'query_out_of_range',
            recovery: { hint: `Re-call with ticket_id "${TICKET}" and query between 0 and 1.` },
            requestId: REQUEST_ID,
          },
        });
      });

      it('keeps the declared values off the error log record', async () => {
        await call(foldseek, { ticket: TICKET });

        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining(`Foldseek ticket ${TICKET} holds 2 queries.`),
          expect.objectContaining({
            extra: expect.objectContaining({
              errorData: expect.objectContaining({ reason: 'query_out_of_range' }),
            }),
          }),
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain('literals');
      });

      it('keeps the declared values when the framework fills the hint from the contract', async () => {
        const stale = tool('stale_probe', {
          description: 'Fails on a cursor that no longer resolves.',
          input: z.object({ cursor: z.string().describe('Cursor.') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          errors: [
            {
              reason: 'stale_cursor',
              code: JsonRpcErrorCode.InvalidParams,
              when: 'The cursor no longer resolves to a page.',
              recovery: 'Omit cursor to start again from the first page.',
            },
          ],
          handler: (input, ctx) => {
            throw ctx.fail('stale_cursor', `Cursor ${input.cursor} is stale.`, undefined, {
              literals: [input.cursor, 'cursor'],
            });
          },
        });

        const result = await call(stale, { cursor: 'c_1*' });

        expect(rendered(result)).toBe(
          'Error: Cursor `c_1*` is stale.\n\n' +
            'Recovery: Omit `cursor` to start again from the first page.\n\n' +
            `(reason stale_cursor · request ${REQUEST_ID})`,
        );
        expect(envelope(result).data?.recovery).toEqual({
          hint: 'Omit cursor to start again from the first page.',
        });
      });

      it.each([
        [
          'occurrences a letter, digit, or _ touches',
          'ticket_id id xid id1 é𝐀id',
          ['id'],
          'ticket_id `id` xid id1 é𝐀id',
        ],
        [
          'occurrences beside punctuation and symbols',
          '(id) "id" 😀id',
          ['id'],
          '(`id`) "`id`" 😀`id`',
        ],
        ['an occurrence starting where another ended', '$1$2 $1', ['$1', '$2'], '`$1`$2 `$1`'],
        [
          'overlapping occurrences, the leftmost then the longest',
          'x-y-zzz ab-cd ef',
          ['x-y', 'y-zzz', 'ab', 'ab-cd'],
          '`x-y`-zzz `ab-cd` ef',
        ],
        [
          'a shorter occurrence where a letter touches the longest',
          'ab-cd',
          ['ab', 'ab-c'],
          '`ab`-cd',
        ],
        [
          'an empty literal and literals holding a line break',
          'Use x now',
          ['', 'x\ny', 'x\r'],
          'Use x now',
        ],
        [
          'literals holding a lone surrogate',
          'Mood 😀 now',
          [
            String.fromCharCode(0xd83d),
            String.fromCharCode(0xde00),
            `${String.fromCharCode(0xde00)} now`,
          ],
          'Mood 😀 now',
        ],
        [
          'whitespace at the line edges and beside spans mid-line',
          ' x  y x ',
          ['x'],
          '&#32;`x`  y `x`&#32;',
        ],
        ['a literal reaching into a line edge', ' x y: x', [' x'], '&#32;x y:` x`'],
        ['a backslash before a span', 'C:\\x', ['x'], 'C:\\\\`x`'],
        [
          'literals holding Markdown',
          'Tag <a>, &copy; and a`b.',
          ['<a>', '&copy;', 'a`b'],
          'Tag `<a>`, `&copy;` and ``a`b``.',
        ],
        ['a < that opens an autolink around a span', 'Mail <x@a.io>', ['x'], 'Mail \\<`x`@a.io>'],
        ['block markers opening a line', '1. x\n# y', ['1.', '#'], '`1.` x\\\n`#` y'],
      ])('renders %s', (_label, message, literals, expected) => {
        const text = rendered(
          buildToolErrorResult(JsonRpcErrorCode.NotFound, message, undefined, literals),
        );

        expect(text).toBe(`Error: ${expected}`);
        for (const preset of ['commonmark', 'gfm'] as const) {
          expect(readCommonMark(text, preset)).toBe(`Error: ${readsAs(message, literals)}`);
        }
      });

      /** Values a handler declares: Markdown-active, backticked, space-edged, and ones that never count. */
      const LITERALS = [
        '_a*b',
        '_EywG0b',
        'a*b',
        '`x`',
        'x`',
        '``',
        ' a ',
        'a b',
        '<a>',
        '&copy;',
        '1.',
        '#',
        '\\',
        'a\\',
        '***',
        '-',
        '|',
        'é😀',
        '_',
        '*',
        'cursor',
        'nextCursor',
        '<1@a.io>',
        'C#',
        ' x',
        '',
        'x\ny',
      ];
      /** The text around them: Markdown-active characters, whitespace of every kind, line breaks, block markers. */
      const PROSE = [
        ' ',
        '\t',
        '\u00a0',
        '\u3000',
        '\v',
        '\n',
        '\r\n',
        '"',
        '(',
        ')',
        ',',
        '.',
        ':',
        'a',
        'Z',
        '9',
        '_',
        '*',
        '`',
        '\\',
        '<',
        '>',
        '@',
        '&',
        '#',
        '-',
        '+',
        '1. ',
        '# ',
        '> ',
        '[',
        ']',
        '!',
        '|',
        '~',
        '&amp;',
        ' #',
        'é',
        '😀',
        '𝐀',
      ];
      const declaredError = fc
        .array(fc.constantFrom(...LITERALS), { minLength: 1, maxLength: 3 })
        .chain((literals) =>
          fc.tuple(
            fc.constant(literals),
            fc
              .array(
                fc.oneof(
                  { weight: 2, arbitrary: fc.constantFrom(...PROSE) },
                  { weight: 1, arbitrary: fc.constantFrom(...literals) },
                ),
                { minLength: 1, maxLength: 14 },
              )
              .map((parts) => parts.join(''))
              .filter((message) => message !== ''),
          ),
        );

      it('reads back exactly, its spans the ones the rule picks, and byte-identically when it picks none', async () => {
        await fc.assert(
          fc.property(declaredError, ([literals, message]) => {
            const text = rendered(
              buildToolErrorResult(JsonRpcErrorCode.NotFound, message, undefined, literals),
            );
            const expected = `Error: ${readsAs(message, literals)}`;
            for (const preset of ['commonmark', 'gfm'] as const) {
              expect(readCommonMark(text, preset)).toBe(expected);
            }
            if (!expected.includes('⟨code_inline:')) {
              expect(text).toBe(
                rendered(buildToolErrorResult(JsonRpcErrorCode.NotFound, message, undefined)),
              );
            }
          }),
          { numRuns: 500 },
        );
      });

      it('decides the Recovery line on the raw strings when a span renders the hint differently', () => {
        // Alone the hint renders as a span; in the message a letter touches it.
        const text = rendered(
          buildToolErrorResult(
            JsonRpcErrorCode.NotFound,
            'Use key a_x.',
            { recovery: { hint: '_x' } },
            ['_x'],
          ),
        );

        expect(text).toBe('Error: Use key a_x.');
      });

      it.each([
        [
          'a getter that throws',
          (error: McpError) =>
            Object.defineProperty(error, 'literals', {
              get() {
                throw new Error('literals getter');
              },
            }),
        ],
        [
          'a value that is not an array',
          (error: McpError) => Object.defineProperty(error, 'literals', { value: 'a*b' }),
        ],
      ])('renders literals it cannot read, %s, as none (#697)', async (_label, spoil) => {
        const result = await throwing(
          spoil(
            new McpError(JsonRpcErrorCode.NotFound, 'No a*b.', undefined, { literals: ['a*b'] }),
          ),
        );

        expect(rendered(result as CallToolResult)).toBe(
          `Error: No a\\*b.\n\n(request ${REQUEST_ID})`,
        );
      });

      describe('rendered in time linear in the length of the message and hint', () => {
        /** `unit` repeated to `length` characters. */
        const fill = (unit: string, length: number) =>
          unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
        const ids = Array.from({ length: 100 }, (_, i) => `id${String(i * 37).padStart(5, '0')}`);
        /**
         * An error that quotes its declared values through about `length`
         * characters of message and hint, with the text it renders at that
         * size where it is known.
         */
        type DeclaredError = (length: number) => {
          hint: string;
          literals: string[];
          message: string;
          rendersAs?: string;
        };

        /** One per kind of literal set a handler declares. */
        it.each<[string, DeclaredError]>([
          [
            'one value',
            (length) => ({
              message: fill(`Ticket ${TICKET} holds *2* <queries> & ${TICKET}_x; `, length / 2),
              hint: fill(`Re-call with "${TICKET}" or \`list\` it. `, length / 2),
              literals: [TICKET],
            }),
          ],
          [
            'a handful of values that overlap one another',
            (length) => ({
              message: fill('a-b-c-d-e a-b-c-d_ xa-b c c-c ', length / 2),
              hint: fill('a-b-c-d-e-f-g ', length / 2),
              literals: ['a-b', 'a-b-c', 'b-c', 'c', 'a-b-c-d-e'],
            }),
          ],
          [
            'about a hundred identifiers',
            (length) => ({
              message: fill(`${ids.join(', ')} xid00037 id0003 `, length / 2),
              hint: fill(`${ids.slice(0, 10).join(' ')} `, length / 2),
              literals: ids,
            }),
          ],
          [
            'one value echoed from the call, as long as the rest of the text the call controls',
            (length) => {
              const echo = `${fill('a-', length / 4)}z`;
              return {
                message: `No page for ${fill('a-', length / 2)}; ticket ${echo} expired.`,
                hint: `Re-call with ${echo}.`,
                literals: [echo],
                rendersAs: `Error: No page for ${fill('a-', length / 2)}; ticket \`${echo}\` expired.\n\nRecovery: Re-call with \`${echo}\`.`,
              };
            },
          ],
          [
            'one value inside a longer run of its own character that touches it at every start',
            (length) => {
              const run = fill('a', length / 2);
              return {
                message: `Key ${run} here.`,
                hint: `Re-call with ${run}b.`,
                literals: [fill('a', length / 8)],
                rendersAs: `Error: Key ${run} here.\n\nRecovery: Re-call with ${run}b.`,
              };
            },
          ],
          [
            'a short value on every line beside a long one that never occurs',
            (length) => {
              const lines = Math.floor(length / 10);
              const units = Math.floor(length / 12);
              return {
                message: 'id x\n'.repeat(lines),
                hint: `${'§1 id '.repeat(units)}\ny`,
                literals: ['id', fill('i', length / 8)],
                rendersAs: `Error: ${Array(lines).fill('`id` x').join('\\\n')}&#10;\n\nRecovery: ${'§1 `id` '.repeat(units).slice(0, -1)}&#32;\\\ny`,
              };
            },
          ],
        ])(
          'quoting %s',
          (_label, error) => {
            expectLinearCost((length) => {
              const { message, hint, literals, rendersAs } = error(length);
              const render = () =>
                buildToolErrorResult(
                  JsonRpcErrorCode.NotFound,
                  message,
                  { recovery: { hint } },
                  literals,
                );
              if (rendersAs !== undefined) expect(rendered(render())).toBe(rendersAs);
              return render;
            });
          },
          CPU_COST_TIMEOUT_MS,
        );
      });
    });
  });

  // -----------------------------------------------------------------------
  // Declared error severity (#380)
  // -----------------------------------------------------------------------

  describe('declared error severity (#380)', () => {
    const consentContract = [
      {
        reason: 'consent_declined',
        code: JsonRpcErrorCode.InvalidRequest,
        when: 'The caller declined the confirmation prompt.',
        severity: 'notice',
        recovery: 'Re-run the tool and confirm the prompt to proceed with the change.',
      },
      {
        reason: 'target_missing',
        code: JsonRpcErrorCode.NotFound,
        when: 'The named target does not exist.',
        recovery: 'List the available targets and call again with one of them.',
      },
    ] as const;

    /** Runs a tool whose handler throws `thrown`, optionally under a contract. */
    async function run(
      name: string,
      thrown: unknown,
      errors?: readonly unknown[],
    ): Promise<HandlerResult> {
      const def = tool(name, {
        description: 'Throws a supplied value.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        ...(errors && { errors: errors as never }),
        handler: () => {
          throw thrown;
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return await handler({}, makeServerContext());
    }

    /** The `Error in tool:…` record, whichever level it was emitted at. */
    function failureRecord(): { level: string; message: string } {
      for (const level of ['debug', 'info', 'notice', 'warning', 'error'] as const) {
        const call = vi
          .mocked(mockLogger[level])
          .mock.calls.findLast(([message]) => String(message).startsWith('Error in tool:'));
        if (call) return { level, message: String(call[0]) };
      }
      throw new Error('No tool failure record was emitted');
    }

    it('logs a declared severity at that level, keeping the message', async () => {
      await run(
        'severity_declared',
        new McpError(JsonRpcErrorCode.InvalidRequest, 'The delete of /tmp/x was not confirmed.', {
          reason: 'consent_declined',
        }),
        consentContract,
      );

      expect(failureRecord()).toEqual({
        level: 'notice',
        message: 'Error in tool:severity_declared: The delete of /tmp/x was not confirmed.',
      });
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a contract entry that declares no severity',
        new McpError(JsonRpcErrorCode.NotFound, 'Boom.', { reason: 'target_missing' }),
        consentContract,
      ],
      [
        'a reason the contract never declared',
        new McpError(JsonRpcErrorCode.NotFound, 'Boom.', { reason: 'undeclared_below_handler' }),
        consentContract,
      ],
      [
        'an McpError carrying no reason at all',
        new McpError(JsonRpcErrorCode.NotFound, 'Boom.'),
        consentContract,
      ],
      ['a non-McpError throw', new Error('Boom.'), consentContract],
      [
        'a tool with no errors[] at all',
        new McpError(JsonRpcErrorCode.InvalidRequest, 'Boom.', { reason: 'consent_declined' }),
        undefined,
      ],
    ])('keeps the error level for %s', async (_label, thrown, errors) => {
      await run('severity_default', thrown, errors);

      expect(failureRecord().level).toBe('error');
    });

    it('leaves both client surfaces byte-identical to the undeclared case', async () => {
      const data = { reason: 'consent_declined', recovery: { hint: 'Confirm the prompt.' } };
      const thrown = new McpError(JsonRpcErrorCode.InvalidRequest, 'Declined.', data);

      const declared = await run('severity_wire_a', thrown, consentContract);
      const undeclared = await run('severity_wire_b', thrown, [
        { ...consentContract[1] },
        { ...consentContract[0], severity: undefined },
      ]);

      expect((declared as CallToolResult).isError).toBe(true);
      expect((declared as CallToolResult).content).toEqual((undeclared as CallToolResult).content);
      expect((declared as CallToolResult).structuredContent).toEqual(
        (undeclared as CallToolResult).structuredContent,
      );
      expect(envelope(declared)).toEqual({
        code: JsonRpcErrorCode.InvalidRequest,
        message: 'Declined.',
        data: { ...data, requestId: REQUEST_ID },
      });
    });

    it('keeps the cancellation path at info whatever the contract declares', async () => {
      // `asRequestCancelled` replaces the thrown value once the signal has
      // fired, so no declared reason survives to resolve a severity against.
      const controller = new AbortController();
      const def = tool('severity_cancelled', {
        description: 'Declines after the caller went away.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: consentContract as never,
        handler: () => {
          controller.abort();
          throw new McpError(JsonRpcErrorCode.InvalidRequest, 'Declined.', {
            reason: 'consent_declined',
          });
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

      await handler({}, makeServerContext({ signal: controller.signal }));

      expect(mockLogger.notice).not.toHaveBeenCalled();
      expect(mockLogger.error).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(mockLogger.info)
          .mock.calls.some(([message]) => String(message).startsWith('Cancelled tool:')),
      ).toBe(true);
    });

    // Issue #567 — the two framework-owned refusals log at `notice`.
    describe('framework-owned refusals (#567)', () => {
      const searchTool = tool('refusal_search', {
        description: 'Searches.',
        input: z.object({
          query: z.string().describe('Search query.'),
          limit: z
            .number()
            .refine((n) => n <= 50, 'At most 50 results.')
            .optional()
            .describe('Maximum results.'),
        }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => ({ ok: true }),
      });

      /** The `[message, context]` of the call's `Error in tool:` record at `level`. */
      function recordAt(level: 'error' | 'notice' | 'debug'): [string, Record<string, any>] {
        const call = vi
          .mocked(mockLogger[level])
          .mock.calls.findLast(([message]) => String(message).startsWith('Error in tool:'));
        if (!call) throw new Error(`No Error in tool: record at ${level}`);
        return [String(call[0]), call[1] as Record<string, any>];
      }

      it.each([
        ['an unknown key', { query: 'ok', salt: true }],
        ['a wrong type', { query: true }],
        ['a missing field', {}],
        ['a failed refinement', { query: 'ok', limit: 99 }],
      ])('logs a schema rejection for %s through logger.notice', async (_label, args) => {
        const handler = createToolHandler(searchTool as AnyToolDefinition, services, notifiers);

        const result = await handler(args, makeServerContext());

        expect(envelope(result).data?.reason).toBe('invalid_arguments');
        expect(failureRecord().level).toBe('notice');
        const [message, context] = recordAt('notice');
        expect(message).toBe(`Error in tool:refusal_search: ${envelope(result).message}`);
        // Same structured fields an `error` record carries, minus the stacks (#631).
        expect(context.extra).toMatchObject({
          errorCode: JsonRpcErrorCode.InvalidParams,
          errorData: expect.objectContaining({ reason: 'invalid_arguments' }),
        });
        expect(context.extra).not.toHaveProperty('stack');
        expect(context.extra.errorData).not.toHaveProperty('originalStack');
        expect(mockLogger.error).not.toHaveBeenCalledWith(
          expect.stringContaining('Error in tool:'),
          expect.anything(),
        );
      });

      it('logs a client_capability_missing refusal through logger.notice, with no stack (#651)', async () => {
        const asks = tool('refusal_asks', {
          description: 'Asks the caller to confirm.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) =>
            ctx.requestInput({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: 'Proceed?',
                  requestedSchema: z.object({ yes: z.boolean().describe('Proceed.') }),
                }),
              },
            }),
        });
        const handler = createToolHandler(
          asks as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView({}),
        );

        const result = await handler({}, makeServerContext());

        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(failureRecord().level).toBe('notice');
        const [message, context] = recordAt('notice');
        expect(message).toBe(`Error in tool:refusal_asks: ${envelope(result).message}`);
        // A property of the client's connection, not a fault here (#651).
        expect(context.extra).not.toHaveProperty('stack');
        expect(context.extra.errorData).not.toHaveProperty('originalStack');
      });

      it('lets a severity the tool declares for invalid_arguments win', async () => {
        const quiet = tool('refusal_declared', {
          description: 'Declares its own level for argument rejections.',
          input: z.object({ query: z.string().describe('Search query.') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          errors: [
            {
              reason: 'invalid_arguments',
              code: JsonRpcErrorCode.InvalidParams,
              when: 'The arguments failed the schema.',
              severity: 'debug',
              recovery: 'Fix the arguments and call the tool again.',
            },
          ],
          handler: () => ({ ok: true }),
        });
        const handler = createToolHandler(quiet as AnyToolDefinition, services, notifiers);

        await handler({ query: true }, makeServerContext());

        expect(failureRecord().level).toBe('debug');
        expect(mockLogger.notice).not.toHaveBeenCalled();
      });

      it.each([
        ['a handler throw', () => new McpError(JsonRpcErrorCode.NotFound, 'Missing.')],
        ['a plain Error', () => new Error('Boom.')],
      ])('keeps %s at error', async (_label, make) => {
        await run('refusal_regression', make());

        expect(failureRecord().level).toBe('error');
      });

      it('keeps an output-contract failure at error', async () => {
        const broken = tool('refusal_output', {
          description: 'Returns a value its schema rejects.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: () => ({ ok: 'nope' }) as never,
        });
        const handler = createToolHandler(broken as AnyToolDefinition, services, notifiers);

        await handler({}, makeServerContext());

        expect(failureRecord().level).toBe('error');
      });

      it('keeps an auth refusal at error', async () => {
        mockConfig.mcpAuthMode = 'jwt';
        try {
          const scoped = tool('refusal_scoped', {
            description: 'Requires a scope.',
            input: z.object({}),
            output: z.object({ ok: z.boolean().describe('ok') }),
            auth: ['tool:refusal_scoped:read'],
            handler: () => ({ ok: true }),
          });
          const handler = createToolHandler(scoped as AnyToolDefinition, services, notifiers);

          const result = await handler({}, makeServerContext());

          expect(envelope(result).code).toBe(JsonRpcErrorCode.Unauthorized);
          expect(failureRecord().level).toBe('error');
        } finally {
          mockConfig.mcpAuthMode = 'none';
        }
      });

      it('leaves both client surfaces untouched by the level change', async () => {
        const handler = createToolHandler(searchTool as AnyToolDefinition, services, notifiers);

        const result = (await handler(
          { query: 'ok', salt: true },
          makeServerContext(),
        )) as CallToolResult;

        expect(result.isError).toBe(true);
        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(envelope(result).data).toMatchObject({
          reason: 'invalid_arguments',
          recovery: { hint: 'Unknown key salt. This tool accepts: query, limit.' },
        });
        expect(firstBlock(result)).toMatchObject({
          type: 'text',
          text: expect.stringContaining(
            'Recovery: Unknown key salt. This tool accepts: query, limit.',
          ),
        });
      });
    });
  });

  // -----------------------------------------------------------------------
  // Declared recovery fill (#579)
  // -----------------------------------------------------------------------

  describe('declared recovery fill (#579)', () => {
    const RECOVERY = 'Search with broader terms before fetching by ID.';

    const contract = [
      {
        reason: 'no_match',
        code: JsonRpcErrorCode.NotFound,
        when: 'No record matched the query.',
        recovery: RECOVERY,
      },
    ] as const;

    /** Two layers below the handler, as a real service's fetch path sits. */
    const lookupService = {
      find(id: string): never {
        return lookupService.fetchRecord(id);
      },
      fetchRecord(id: string): never {
        throw new McpError(JsonRpcErrorCode.NotFound, `No record ${id}.`, { reason: 'no_match' });
      },
    };

    /** Runs a tool under `errors` (`null` for none) whose handler throws what `fail` builds. */
    async function failWith(
      fail: (ctx: any) => unknown,
      errors: readonly unknown[] | null = contract,
    ): Promise<CallToolResult> {
      const def = tool('fill_probe', {
        description: 'Fails in a chosen way.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        ...(errors && { errors: errors as never }),
        handler: (_input, ctx) => {
          throw fail(ctx);
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return (await handler({}, makeServerContext())) as CallToolResult;
    }

    const text = (result: CallToolResult) => (firstBlock(result) as { text: string }).text;

    it('fills a bare ctx.fail from the declared entry on both surfaces', async () => {
      const result = await failWith((ctx) => ctx.fail('no_match'));

      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
      expect(text(result)).toContain(`\n\nRecovery: ${RECOVERY}\n\n`);
    });

    it('fills a declared reason thrown by a service two calls below the handler', async () => {
      const result = await failWith(() => lookupService.find('42'));

      expect(envelope(result).message).toBe('No record 42.');
      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
      expect(text(result)).toContain(`\n\nRecovery: ${RECOVERY}\n\n`);
    });

    it('fills a declared reason thrown with a code other than the entry’s', async () => {
      const result = await failWith(
        () =>
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Upstream refused.', {
            reason: 'no_match',
          }),
      );

      expect(envelope(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
    });

    it.each([
      [
        'ctx.recoveryFor',
        (ctx: any) => ctx.fail('no_match', undefined, ctx.recoveryFor('no_match')),
        RECOVERY,
      ],
      [
        'an explicit hint',
        (ctx: any) => ctx.fail('no_match', 'Nothing.', { recovery: { hint: 'Dynamic hint 42.' } }),
        'Dynamic hint 42.',
      ],
    ])('leaves a throw-site hint from %s unchanged', async (_label, fail, hint) => {
      const result = await failWith(fail);

      expect(envelope(result).data?.recovery).toEqual({ hint });
    });

    it('leaves a malformed throw-site recovery as authored', async () => {
      const result = await failWith((ctx) =>
        ctx.fail('no_match', 'Boom.', { recovery: { hint: 42 } }),
      );

      expect(envelope(result).data?.recovery).toEqual({ hint: 42 });
      expect(text(result)).not.toContain('Recovery:');
    });

    it.each([
      [
        'an undeclared reason',
        () => new McpError(JsonRpcErrorCode.NotFound, 'Boom.', { reason: 'other_reason' }),
        contract,
      ],
      [
        'a tool without errors[]',
        () => new McpError(JsonRpcErrorCode.NotFound, 'Boom.', { reason: 'no_match' }),
        null,
      ],
      ['a non-McpError throw', () => new Error('no_match'), contract],
    ])('adds no hint for %s', async (_label, fail, errors) => {
      const result = await failWith(fail, errors);

      expect(envelope(result).data?.recovery).toBeUndefined();
      expect(text(result)).not.toContain('Recovery:');
    });

    it('adds no hint to a cancelled call', async () => {
      const controller = new AbortController();
      const def = tool('fill_cancelled', {
        description: 'Fails after the caller went away.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: contract as never,
        handler: (_input, ctx: any) => {
          controller.abort();
          throw ctx.fail('no_match');
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

      const result = (await handler(
        {},
        makeServerContext({ signal: controller.signal }),
      )) as CallToolResult;

      expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(envelope(result).data?.recovery).toBeUndefined();
    });

    it('keeps the framework hint on an argument rejection whose reason the tool declares', async () => {
      const def = tool('fill_reserved', {
        description: 'Declares the framework reason.',
        input: z.object({ query: z.string().describe('Search query.') }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: [
          {
            reason: 'invalid_arguments',
            code: JsonRpcErrorCode.InvalidParams,
            when: 'The arguments failed the schema.',
            recovery: 'This declared hint must never replace the synthesized one.',
          },
        ],
        handler: () => ({ ok: true }),
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

      const result = (await handler(
        { query: 'ok', salt: true },
        makeServerContext(),
      )) as CallToolResult;

      expect(envelope(result).data?.recovery).toEqual({
        hint: 'Unknown key salt. This tool accepts: query.',
      });
    });

    it('logs the same hint the envelope carries', async () => {
      const result = await failWith((ctx) => ctx.fail('no_match'));

      const record = vi
        .mocked(mockLogger.error)
        .mock.calls.findLast(([message]) => String(message).startsWith('Error in tool:fill_probe'));
      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
      expect((record?.[1] as Record<string, any> | undefined)?.extra.errorData.recovery).toEqual({
        hint: RECOVERY,
      });
    });

    it('leaves the error ctx.fail returned exactly as the throw site built it', async () => {
      let thrown: McpError | undefined;
      const result = await failWith((ctx) => {
        thrown = ctx.fail('no_match', 'Nothing matched.', undefined, { cause: 'upstream' });
        return thrown;
      });

      // The envelope is filled; the thrown instance is not.
      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
      expect(thrown?.data).toEqual({ reason: 'no_match' });
      expect(thrown).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'Nothing matched.',
        name: 'McpError',
        cause: 'upstream',
      });
    });

    it('builds an envelope the advertised outputSchema accepts', async () => {
      const def = tool('fill_schema', {
        description: 'Fails with a declared reason.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        errors: contract,
        handler: (_input, ctx) => {
          throw ctx.fail('no_match');
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

      const result = (await handler({}, makeServerContext())) as CallToolResult;

      expect(envelope(result).data?.recovery).toEqual({ hint: RECOVERY });
      expect(
        advertisedOutputSchema(def as AnyToolDefinition).safeParse(result.structuredContent)
          .success,
      ).toBe(true);
    });

    describe('the entry’s retryable (#856)', () => {
      const HINT = 'Retry once the upstream is back.';

      /** `upstream_unavailable`, produced by the service, declaring `retryable` as given. */
      const declaring = (retryable?: boolean) => [
        {
          reason: 'upstream_unavailable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: 'The upstream returned 503.',
          recovery: RECOVERY,
          ...(retryable !== undefined && { retryable }),
          thrownBy: 'service' as const,
        },
      ];

      /** The declared reason as a service raises it, `extra` merged into its data. */
      const serviceThrow = (extra: Record<string, unknown> = {}) =>
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Upstream returned 503.', {
          reason: 'upstream_unavailable',
          ...extra,
        });

      /** The envelope's `data`, read as the open record it is on the wire. */
      const wireData = (result: CallToolResult) =>
        (envelope(result).data ?? {}) as Record<string, unknown>;

      /** The `Error in tool:fill_probe` record's `errorData`. */
      const loggedErrorData = () =>
        (
          vi
            .mocked(mockLogger.error)
            .mock.calls.findLast(([message]) =>
              String(message).startsWith('Error in tool:fill_probe'),
            )?.[1] as Record<string, any> | undefined
        )?.extra.errorData;

      it.each([
        [true, 'retryable', {}, RECOVERY],
        [false, 'not retryable', { recovery: { hint: HINT } }, HINT],
      ])(
        'puts an entry’s retryable %s on a service throw, beside the hint it ends with',
        async (retryable, term, extra, hint) => {
          const thrown = serviceThrow(extra);

          const result = await failWith(() => thrown, declaring(retryable));

          expect(wireData(result).retryable).toBe(retryable);
          expect(envelope(result).data?.recovery).toEqual({ hint });
          expect(text(result)).toContain(`(reason upstream_unavailable · ${term} · request `);
          expect(loggedErrorData()?.retryable).toBe(retryable);
          expect(thrown.data).toEqual({ reason: 'upstream_unavailable', ...extra });
        },
      );

      it('keeps a throw-site retryable over the entry’s', async () => {
        const result = await failWith(() => serviceThrow({ retryable: true }), declaring(false));

        expect(wireData(result).retryable).toBe(true);
        expect(text(result)).toContain('(reason upstream_unavailable · retryable · request ');
      });

      it('adds no retryable key for an entry that declares none', async () => {
        const result = await failWith(() => serviceThrow(), declaring());

        expect(Object.hasOwn(wireData(result), 'retryable')).toBe(false);
        expect(text(result)).toContain('(reason upstream_unavailable · request ');
      });

      it('puts a declared invalid_arguments retryable on the argument rejection, its synthesized hint kept', async () => {
        const def = tool('fill_reserved_retryable', {
          description: 'Declares the framework reason with retryable.',
          input: z.object({ query: z.string().describe('Search query.') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          errors: [
            {
              reason: 'invalid_arguments',
              code: JsonRpcErrorCode.InvalidParams,
              when: 'The arguments failed the schema.',
              recovery: 'This declared hint must never replace the synthesized one.',
              retryable: false,
            },
          ],
          handler: () => ({ ok: true }),
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = (await handler(
          { query: 'ok', salt: true },
          makeServerContext(),
        )) as CallToolResult;

        expect(wireData(result).retryable).toBe(false);
        expect(envelope(result).data?.recovery).toEqual({
          hint: 'Unknown key salt. This tool accepts: query.',
        });
        expect(text(result)).toContain('(reason invalid_arguments · not retryable · request ');
      });
    });
  });

  // -----------------------------------------------------------------------
  // Request id on the error envelope (#576)
  // -----------------------------------------------------------------------

  describe('request id on the error envelope (#576)', () => {
    const text = (result: CallToolResult) => (firstBlock(result) as { text: string }).text;

    async function call(def: unknown, args: Record<string, unknown> = {}): Promise<CallToolResult> {
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return (await handler(args, makeServerContext())) as CallToolResult;
    }

    const throwing = (thrown: unknown) =>
      tool('rid_throws', {
        description: 'Throws a supplied value.',
        input: z.object({ query: z.string().optional().describe('Query.') }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => {
          throw thrown;
        },
      });

    it('closes a declared failure with the request term after reason and retryable', async () => {
      const result = await call(
        throwing(
          new McpError(JsonRpcErrorCode.NotFound, 'No data for 3 PMIDs', {
            reason: 'no_match',
            retryable: false,
            recovery: { hint: 'Search first.' },
          }),
        ),
      );

      expect(envelope(result).data).toEqual({
        reason: 'no_match',
        retryable: false,
        recovery: { hint: 'Search first.' },
        requestId: REQUEST_ID,
      });
      expect(text(result)).toBe(
        'Error: No data for 3 PMIDs\n\nRecovery: Search first.\n\n' +
          `(reason no_match · not retryable · request ${REQUEST_ID})`,
      );
    });

    it('renders the request term alone when data carries no reason or retryable', async () => {
      const result = await call(throwing(new Error('something broke')));

      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.InternalError,
          message: 'something broke',
          data: { requestId: REQUEST_ID },
        },
      });
      expect(text(result)).toBe(`Error: something broke\n\n(request ${REQUEST_ID})`);
    });

    it('replaces a thrown data.requestId with the framework value', async () => {
      const result = await call(
        throwing(new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { requestId: 'upstream-7' })),
      );

      expect(envelope(result).data).toEqual({ requestId: REQUEST_ID });
      expect(text(result)).not.toContain('upstream-7');
    });

    it('carries the request id on an argument rejection', async () => {
      const result = await call(throwing(new Error('never runs')), { salt: 1 });

      expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(envelope(result).data).toMatchObject({
        reason: 'invalid_arguments',
        requestId: REQUEST_ID,
      });
      expect(text(result).endsWith(`(reason invalid_arguments · request ${REQUEST_ID})`)).toBe(
        true,
      );
    });

    it('carries the request id on an output-contract failure, which had no data', async () => {
      const broken = tool('rid_output', {
        description: 'Returns a value its schema rejects.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('ok') }),
        handler: () => ({ ok: 'nope' }) as never,
      });

      const result = await call(broken);

      expect(envelope(result).code).toBe(JsonRpcErrorCode.InternalError);
      expect(envelope(result).data).toEqual({ requestId: REQUEST_ID });
    });

    it('carries the request id on an auth refusal', async () => {
      mockConfig.mcpAuthMode = 'jwt';
      try {
        const scoped = tool('rid_scoped', {
          description: 'Requires a scope.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          auth: ['tool:rid_scoped:read'],
          handler: () => ({ ok: true }),
        });

        const result = await call(scoped);

        expect(envelope(result).code).toBe(JsonRpcErrorCode.Unauthorized);
        expect(envelope(result).data).toEqual({ requestId: REQUEST_ID });
      } finally {
        mockConfig.mcpAuthMode = 'none';
      }
    });

    it('matches the requestId of the Error in tool: record', async () => {
      const result = await call(throwing(new Error('something broke')));

      const record = vi
        .mocked(mockLogger.error)
        .mock.calls.findLast(([message]) => String(message).startsWith('Error in tool:rid_throws'));
      expect((record?.[1] as { requestId?: string } | undefined)?.requestId).toBe(
        envelope(result).data?.requestId,
      );
    });

    it('keeps requestId out of the thrown error and the logged errorData', async () => {
      const thrown = new McpError(JsonRpcErrorCode.NotFound, 'Gone.', { reason: 'gone' });

      const result = await call(throwing(thrown));

      expect(envelope(result).data).toEqual({ reason: 'gone', requestId: REQUEST_ID });
      expect(thrown.data).toEqual({ reason: 'gone' });
      const record = vi
        .mocked(mockLogger.error)
        .mock.calls.findLast(([message]) => String(message).startsWith('Error in tool:rid_throws'));
      expect((record?.[1] as Record<string, any> | undefined)?.extra.errorData).toBeDefined();
      expect((record?.[1] as Record<string, any> | undefined)?.extra.errorData).not.toHaveProperty(
        'requestId',
      );
    });

    it('keeps the envelope valid against the advertised outputSchema', async () => {
      const def = throwing(new Error('something broke'));

      const result = await call(def);

      expect(envelope(result).data).toEqual({ requestId: REQUEST_ID });
      expect(
        advertisedOutputSchema(def as AnyToolDefinition).safeParse(result.structuredContent)
          .success,
      ).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Cancellation precedence (#421)
  // -----------------------------------------------------------------------

  describe('cancellation precedence (#421)', () => {
    /** Drives a handler that throws `thrown`, with `signal` as the request's. */
    async function runThrowing(
      name: string,
      thrown: unknown,
      signal?: AbortSignal,
    ): Promise<HandlerResult> {
      const def = tool(name, {
        description: 'Throws, so the catch path can be observed.',
        input: z.object({}),
        output: z.object({ ok: z.boolean().describe('Never returned.') }),
        handler: () => {
          throw thrown;
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      return await handler({}, makeServerContext(signal ? { signal } : {}));
    }

    /** The reason a `notifications/cancelled` carrying no `reason` leaves on the signal. */
    const abortException = () => new DOMException('The operation was aborted.', 'AbortError');

    describe('signal not aborted — the existing ladder, unchanged', () => {
      it('classifies a thrown string as InternalError', async () => {
        const result = await runThrowing('live_string_tool', 'probe');

        expect(envelope(result).code).toBe(JsonRpcErrorCode.InternalError);
      });

      it('classifies a plain Error as InternalError', async () => {
        const result = await runThrowing('live_error_tool', new Error('something broke'));

        expect(envelope(result).code).toBe(JsonRpcErrorCode.InternalError);
      });

      it('classifies a DOMException named AbortError as Timeout', async () => {
        const result = await runThrowing('live_abort_tool', abortException());

        expect(envelope(result).code).toBe(JsonRpcErrorCode.Timeout);
      });

      it("keeps an McpError's own code", async () => {
        const result = await runThrowing(
          'live_mcp_error_tool',
          new McpError(JsonRpcErrorCode.NotFound, 'Item not found'),
        );

        expect(envelope(result).code).toBe(JsonRpcErrorCode.NotFound);
      });
    });

    describe('signal aborted — the cancellation outranks the thrown value', () => {
      it('classifies a rethrown cancellation reason string as RequestCancelled', async () => {
        const result = await runThrowing(
          'cancelled_string_tool',
          'probe',
          AbortSignal.abort('probe'),
        );

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it('classifies a plain Error as RequestCancelled', async () => {
        const result = await runThrowing(
          'cancelled_error_tool',
          new Error('something broke'),
          AbortSignal.abort('probe'),
        );

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it('classifies a DOMException named AbortError as RequestCancelled, not Timeout', async () => {
        const reason = abortException();
        const result = await runThrowing('cancelled_abort_tool', reason, AbortSignal.abort(reason));

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it("overrides an explicit McpError's own code", async () => {
        const result = await runThrowing(
          'cancelled_mcp_error_tool',
          new McpError(JsonRpcErrorCode.InternalError, 'Overpass request failed'),
          AbortSignal.abort('probe'),
        );

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it("classifies the SDK's own abort shape as RequestCancelled", async () => {
        const reason = new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');
        const result = await runThrowing('cancelled_sdk_tool', reason, AbortSignal.abort(reason));

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it('keeps the thrown value’s message for triage', async () => {
        const result = await runThrowing(
          'cancelled_message_tool',
          'probe',
          AbortSignal.abort('probe'),
        );

        expect(envelope(result).message).toBe('probe');
      });

      it('logs at info with no stack instead of error', async () => {
        await runThrowing('cancelled_log_tool', new Error('probe'), AbortSignal.abort('probe'));

        expect(mockLogger.error).not.toHaveBeenCalled();
        const logged = mockLogger.info.mock.calls.findLast((call) =>
          String(call[0]).startsWith('Cancelled tool:cancelled_log_tool'),
        );
        expect(logged).toBeDefined();
        const record = logged?.[1] as { extra: Record<string, unknown> };
        expect(record.extra.errorCode).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(record.extra).not.toHaveProperty('stack');
        // The classification chains the original throw as `cause`; no stack of
        // it reaches the record through the cause chain either.
        expect(JSON.stringify(record.extra)).not.toContain('stack');
      });

      it('settles a handler that returned after the abort as RequestCancelled (#753)', async () => {
        const def = tool('cancelled_success_tool', {
          description: 'Returns normally even though the request was cancelled.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('Always true.') }),
          handler: () => ({ ok: true }),
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = await handler({}, makeServerContext({ signal: AbortSignal.abort('probe') }));

        expect(result.isError).toBe(true);
        expect(envelope(result)).toEqual({
          code: JsonRpcErrorCode.RequestCancelled,
          message: 'probe',
          data: { requestId: REQUEST_ID },
        });
      });

      it('settles a fan-out that folded the aborted leg into a partial result as RequestCancelled (#753)', async () => {
        const controller = new AbortController();
        const def = tool('cancelled_fanout_tool', {
          description: 'Two-leg fan-out that degrades a failed leg.',
          input: z.object({}),
          output: z.object({
            ok: z.array(z.string()).describe('Legs that resolved.'),
            failed: z.array(z.string()).describe('Legs that failed.'),
          }),
          async handler(_input, ctx) {
            const legs = await Promise.allSettled([
              Promise.resolve('a'),
              new Promise<string>((_resolve, reject) => {
                ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {
                  once: true,
                });
                controller.abort('client disconnected');
              }),
            ]);
            return {
              ok: legs.flatMap((l) => (l.status === 'fulfilled' ? [l.value] : [])),
              failed: legs.flatMap((l, i) => (l.status === 'rejected' ? [`leg${i}`] : [])),
            };
          },
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = await handler({}, makeServerContext({ signal: controller.signal }));

        expect(result.isError).toBe(true);
        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(envelope(result).message).toBe('client disconnected');
        expect(mockLogger.error).not.toHaveBeenCalled();
        expect(
          mockLogger.info.mock.calls.some(([message]) =>
            String(message).startsWith('Cancelled tool:cancelled_fanout_tool'),
          ),
        ).toBe(true);
      });

      it('leaves an input_required signal raised after the abort as control flow', async () => {
        const def = tool('cancelled_input_tool', {
          description: 'Asks for input even though the request was cancelled.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('Never returned.') }),
          handler: (_input, ctx) =>
            ctx.requestInput({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: 'Confirm?',
                  requestedSchema: z.object({ confirm: z.boolean().describe('confirm') }),
                }),
              },
            }),
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

        const result = await handler({}, makeServerContext({ signal: AbortSignal.abort('probe') }));

        expect(result).toHaveProperty('inputRequests');
        expect(result).not.toHaveProperty('isError');
      });
    });

    /**
     * A handler bounding its upstream call with its own deadline composes the
     * request signal with a timeout. The two ways that composed signal fires
     * must reach the caller as different codes: the handler's deadline is a
     * Timeout, the caller withdrawing the request is a cancellation.
     */
    describe('fetchWithTimeout under a request signal composed with a deadline', () => {
      /** The composed signal the last run handed to `fetchWithTimeout`. */
      let composedSignal: AbortSignal | undefined;

      async function runDeadlineFetch(
        name: string,
        requestSignal: AbortSignal,
        deadline: AbortSignal,
        abort: () => void,
      ) {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              const signal = init?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason));
              abort();
            }),
        );
        const def = tool(name, {
          description: 'Fetches upstream under its own deadline.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('Never returned.') }),
          handler: async (_input, ctx) => {
            composedSignal = AbortSignal.any([ctx.signal, deadline]);
            await fetchWithTimeout('https://upstream.example.com/data', 30_000, ctx, {
              signal: composedSignal,
            });
            return { ok: true };
          },
        });
        const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
        try {
          return await handler({}, makeServerContext({ signal: requestSignal }));
        } finally {
          fetchSpy.mockRestore();
        }
      }

      it("reports the handler's own deadline as Timeout while the request is live", async () => {
        const request = new AbortController();

        const deadline = new AbortController();
        const result = await runDeadlineFetch(
          'deadline_fetch_tool',
          request.signal,
          deadline.signal,
          () => deadline.abort(new DOMException('Upstream deadline exceeded', 'TimeoutError')),
        );

        // The text the agent reads carries the deadline's own reason and names no caller (#878).
        const reason = composedSignal?.reason as Error | undefined;
        const message = `fetch GET https://upstream.example.com/…: ${reason?.message}`;
        expect(reason).toBeInstanceOf(Error);
        expect(request.signal.aborted).toBe(false);
        expect(envelope(result).code).toBe(JsonRpcErrorCode.Timeout);
        expect(envelope(result).message).toBe(message);
        expect(firstBlock(result)).toMatchObject({ text: expect.stringContaining(message) });
        expect(JSON.stringify(result)).not.toContain("caller's signal");
      });

      it('reports the request being cancelled as RequestCancelled', async () => {
        const request = new AbortController();
        const result = await runDeadlineFetch(
          'cancelled_fetch_tool',
          request.signal,
          new AbortController().signal,
          () => request.abort('client disconnected'),
        );

        expect(envelope(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      });
    });
  });

  // -----------------------------------------------------------------------
  // Context construction
  // -----------------------------------------------------------------------

  describe('Context construction', () => {
    it('should create Context with tenantId defaulted to "default" (no auth)', async () => {
      let capturedCtx: any;

      const def = tool('ctx_tool', {
        description: 'Captures context.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: (_input, ctx) => {
          capturedCtx = ctx;
          return { ok: true };
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext());

      // Without auth, tenantId should be defaulted to 'default' by createContext
      expect(capturedCtx.tenantId).toBe('default');
    });

    it('should wire ctx.signal from SDK context', async () => {
      let capturedSignal: AbortSignal | undefined;
      const controller = new AbortController();

      const def = tool('signal_tool', {
        description: 'Checks signal.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: (_input, ctx) => {
          capturedSignal = ctx.signal;
          return { ok: true };
        },
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ signal: controller.signal }));

      expect(capturedSignal).toBe(controller.signal);
    });
  });

  // -----------------------------------------------------------------------
  // Session extraction & durability gate
  // -----------------------------------------------------------------------

  describe('Session extraction', () => {
    /**
     * Builds a tool whose handler captures `ctx.sessionId` for assertion.
     * Returned `getSessionId()` reads it after the handler ran.
     */
    function makeSessionCapturingTool() {
      let captured: string | undefined;
      const def = tool('session_capture_tool', {
        description: 'Captures ctx.sessionId.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: (_input, ctx) => {
          captured = ctx.sessionId;
          return { ok: true };
        },
      });
      return { def, getSessionId: () => captured };
    }

    it('always forwards sessionId into RequestContext for log correlation', async () => {
      // Even with the strictest gate (stateless + no opt-in), the raw SDK
      // sessionId still flows into the RequestContext for tracing — so logs
      // can correlate against the SDK's per-request token regardless of
      // whether the handler sees it on `ctx.sessionId`.
      mockConfig.mcpSessionMode = 'stateless';
      const { requestContextService } = await import('@/utils/internal/requestContext.js');

      const def = tool('session_log_tool', {
        description: 'Log correlation test.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true }),
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ sessionId: 'sess-abc' }));

      expect(requestContextService.createRequestContext).toHaveBeenCalledWith(
        expect.objectContaining({
          parentContext: expect.objectContaining({ sessionId: 'sess-abc' }),
        }),
      );
    });

    it('surfaces ctx.sessionId in stateful HTTP mode', async () => {
      mockConfig.mcpSessionMode = 'stateful';
      const { def, getSessionId } = makeSessionCapturingTool();

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ sessionId: 'sess-stateful' }));

      expect(getSessionId()).toBe('sess-stateful');
    });

    it('surfaces ctx.sessionId in auto mode (resolves to stateful for HTTP)', async () => {
      mockConfig.mcpSessionMode = 'auto';
      const { def, getSessionId } = makeSessionCapturingTool();

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ sessionId: 'sess-auto' }));

      expect(getSessionId()).toBe('sess-auto');
    });

    it('hides ctx.sessionId in stateless mode by default (fail-closed)', async () => {
      mockConfig.mcpSessionMode = 'stateless';
      const { def, getSessionId } = makeSessionCapturingTool();

      // Default services — no exposeStatelessSessionId opt-in.
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ sessionId: 'sess-stateless' }));

      expect(getSessionId()).toBeUndefined();
    });

    it('surfaces ctx.sessionId in stateless mode when exposeStatelessSessionId is true', async () => {
      mockConfig.mcpSessionMode = 'stateless';
      const optInServices: HandlerServices = {
        ...services,
        exposeStatelessSessionId: true,
      };
      const { def, getSessionId } = makeSessionCapturingTool();

      const handler = createToolHandler(def as AnyToolDefinition, optInServices, notifiers);
      await handler({}, makeServerContext({ sessionId: 'sess-opt-in' }));

      expect(getSessionId()).toBe('sess-opt-in');
    });

    it('leaves ctx.sessionId undefined when SDK provides none, in any mode', async () => {
      const { def, getSessionId } = makeSessionCapturingTool();
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);

      for (const mode of ['stateful', 'auto', 'stateless'] as const) {
        mockConfig.mcpSessionMode = mode;
        // No sessionId on the SDK extra (e.g. stdio).
        await handler({}, makeServerContext());
        expect(getSessionId()).toBeUndefined();
      }
    });
  });

  describe('log payload redaction', () => {
    it('does not attach raw input to the RequestContext', async () => {
      const { requestContextService } = await import('@/utils/internal/requestContext.js');

      const def = tool('redact_tool', {
        description: 'Input redaction test.',
        input: z.object({ secret: z.string().describe('secret') }),
        output: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true }),
      });

      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      await handler({ secret: 'super-sensitive-value' }, makeServerContext());

      const call = vi
        .mocked(requestContextService.createRequestContext)
        .mock.calls.find((args) => (args[0] as any)?.additionalContext?.toolName === 'redact_tool');

      expect(call).toBeDefined();
      const additionalContext = (call![0] as any).additionalContext as Record<string, unknown>;
      expect(additionalContext).not.toHaveProperty('input');
      expect(JSON.stringify(additionalContext)).not.toContain('super-sensitive-value');
    });
  });

  // -----------------------------------------------------------------------
  // List-changed notification routing (#135)
  // -----------------------------------------------------------------------

  describe('list-changed notification routing (#135)', () => {
    const notifyingTool = tool('notify_tool', {
      description: 'Fires every list-changed notification.',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: (_input, ctx) => {
        ctx.notifyToolListChanged?.();
        ctx.notifyResourceListChanged?.();
        ctx.notifyPromptListChanged?.();
        ctx.notifyResourceUpdated?.('items://42');
        return { ok: true };
      },
    });

    it('routes handler-time notifications through the request-scoped sender (relatedRequestId path)', async () => {
      const notify = vi.fn(async () => {});
      const handler = createToolHandler(notifyingTool as AnyToolDefinition, services, notifiers);
      await handler({}, makeServerContext({ notify }));

      // Routing through ctx.mcpReq.notify is what stamps relatedRequestId, so
      // the message lands on this request's own response stream (#135).
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/tools/list_changed' });
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/resources/list_changed' });
      expect(notify).toHaveBeenCalledWith({ method: 'notifications/prompts/list_changed' });
      expect(notify).toHaveBeenCalledWith({
        method: 'notifications/resources/updated',
        params: { uri: 'items://42' },
      });
    });

    it('falls back to the server-level notifiers when the request scope exposes no sender', async () => {
      const serverNotifiers: NotifierSources = {
        notifyToolListChanged: vi.fn(),
        notifyResourceListChanged: vi.fn(),
        notifyPromptListChanged: vi.fn(),
        notifyResourceUpdated: vi.fn(),
      };
      const handler = createToolHandler(
        notifyingTool as AnyToolDefinition,
        services,
        serverNotifiers,
      );
      await handler({}, makeSenderlessServerContext());

      expect(serverNotifiers.notifyToolListChanged).toHaveBeenCalledOnce();
      expect(serverNotifiers.notifyResourceListChanged).toHaveBeenCalledOnce();
      expect(serverNotifiers.notifyPromptListChanged).toHaveBeenCalledOnce();
      expect(serverNotifiers.notifyResourceUpdated).toHaveBeenCalledWith('items://42');
    });

    it('does not let a failed notification flush reject the handler', async () => {
      const notify = vi.fn(() => Promise.reject(new Error('stream closed')));
      const handler = createToolHandler(notifyingTool as AnyToolDefinition, services, notifiers);

      const result = await handler({}, makeServerContext({ notify }));

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ ok: true });
    });
  });

  // -----------------------------------------------------------------------
  // Subscription-scoped resource updates (#354)
  // -----------------------------------------------------------------------

  describe('notifyResourceUpdated subscription gate (#354)', () => {
    const updatingTool = tool('update_tool', {
      description: 'Announces a resource update.',
      input: z.object({ uri: z.string().describe('uri') }),
      output: z.object({ ok: z.boolean() }),
      handler: (input, ctx) => {
        ctx.notifyResourceUpdated?.(input.uri);
        return { ok: true };
      },
    });

    /** A `resources/subscribe` registry holding exactly the listed URIs. */
    function subscriptionsFor(...uris: string[]) {
      return { has: vi.fn((uri: string) => uris.includes(uri)) };
    }

    it('suppresses the notification for a URI the client never subscribed to', async () => {
      const notify = vi.fn(async () => {});
      const subscriptions = subscriptionsFor('items://subscribed');
      const handler = createToolHandler(updatingTool as AnyToolDefinition, services, {
        subscriptions,
      });

      await handler({ uri: 'items://other' }, makeServerContext({ notify }));

      expect(subscriptions.has).toHaveBeenCalledWith('items://other');
      expect(notify).not.toHaveBeenCalled();
    });

    it('emits the notification for a subscribed URI', async () => {
      const notify = vi.fn(async () => {});
      const handler = createToolHandler(updatingTool as AnyToolDefinition, services, {
        subscriptions: subscriptionsFor('items://subscribed'),
      });

      await handler({ uri: 'items://subscribed' }, makeServerContext({ notify }));

      expect(notify).toHaveBeenCalledWith({
        method: 'notifications/resources/updated',
        params: { uri: 'items://subscribed' },
      });
    });

    it('emits every URI when no subscription registry is available', async () => {
      // No `subscriptions` means no per-connection tracking to consult — the
      // gate is skipped rather than defaulting to "nothing is subscribed".
      const notify = vi.fn(async () => {});
      const handler = createToolHandler(updatingTool as AnyToolDefinition, services, notifiers);

      await handler({ uri: 'items://untracked' }, makeServerContext({ notify }));

      expect(notify).toHaveBeenCalledWith({
        method: 'notifications/resources/updated',
        params: { uri: 'items://untracked' },
      });
    });
  });

  // -----------------------------------------------------------------------
  // Multi-round-trip input (ctx.requestInput / ctx.inputs)
  // -----------------------------------------------------------------------

  describe('ctx.requestInput', () => {
    const confirmSchema = z.object({ confirm: z.boolean().describe('confirm') });

    /** Asks for confirmation on the first round; echoes it back on the retry. */
    const confirmingTool = tool('confirming_tool', {
      description: 'Requests confirmation before acting.',
      input: z.object({ path: z.string().describe('path') }),
      output: z.object({ confirmed: z.boolean().describe('confirmed') }),
      handler: (input, ctx) => {
        const accepted = ctx.inputs.accepted('confirm', confirmSchema);
        if (!accepted) {
          ctx.requestInput({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `Delete ${input.path}?`,
                requestedSchema: confirmSchema,
              }),
            },
            requestState: 'round-1',
          });
        }
        // `requestInput` never returns — past the guard the value is present.
        return { confirmed: (accepted as { confirm: boolean }).confirm };
      },
    });

    it('returns the SDK input_required result rather than an isError envelope', async () => {
      const handleError = vi.spyOn(ErrorHandler, 'handleError');
      const handler = createToolHandler(confirmingTool as AnyToolDefinition, services, notifiers);

      const result = (await handler({ path: '/tmp/x' }, makeServerContext())) as Record<
        string,
        any
      >;

      // Protocol control flow, not a failure: no isError, no error envelope,
      // and the classifier/telemetry path is never entered.
      expect(result.resultType).toBe('input_required');
      expect(result.requestState).toBe('round-1');
      expect(result.inputRequests.confirm.method).toBe('elicitation/create');
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toBeUndefined();
      expect(handleError).not.toHaveBeenCalled();
      handleError.mockRestore();
    });

    it('completes normally once the retry carries the accepted response', async () => {
      const handler = createToolHandler(
        confirmingTool as AnyToolDefinition,
        services,
        notifiers,
        legacyCapabilityView({ elicitation: { form: {} } }),
      );

      const result = await handler(
        { path: '/tmp/x' },
        makeServerContext({
          inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
          requestState: 'round-1',
        }),
      );

      expect(result.structuredContent).toEqual({ confirmed: true });
      expect(result.isError).toBeUndefined();
    });

    describe('responses of a kind the client never declared (#496)', () => {
      const answered = () =>
        makeServerContext({
          inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        });

      it('never reach ctx.inputs, so the gate asks — and a 2025-era client without elicitation is refused', async () => {
        const handler = createToolHandler(
          confirmingTool as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView({ sampling: {}, roots: {} }),
        );

        const result = await handler({ path: '/tmp/x' }, answered());

        expect(result.structuredContent).not.toEqual({ confirmed: true });
        expect(envelope(result).data?.reason).toBe('client_capability_missing');
      });

      it('never reach ctx.inputs on a 2026-07-28 instance, which returns the round for the SDK to refuse', async () => {
        const handler = createToolHandler(
          confirmingTool as AnyToolDefinition,
          services,
          notifiers,
          {
            era: 'modern',
            capabilities: () => ({}),
          },
        );

        const result = (await handler({ path: '/tmp/x' }, answered())) as Record<string, unknown>;

        // The framework does not gate the modern arm; the SDK's -32021 does, above here.
        expect(result.resultType).toBe('input_required');
      });

      it('never reach ctx.inputs when there is no capability view at all', async () => {
        const handler = createToolHandler(confirmingTool as AnyToolDefinition, services, notifiers);

        const result = (await handler({ path: '/tmp/x' }, answered())) as Record<string, unknown>;

        expect(result.resultType).toBe('input_required');
      });
    });

    describe('requestState sealing (MCP_REQUEST_STATE_KEY)', () => {
      const sealer = createRequestStateSealer('k'.repeat(32));
      const sealing: HandlerServices = { ...services, ...(sealer && { requestState: sealer }) };

      it('seals the state a handler returns and verifies it back to the original string', async () => {
        const handler = createToolHandler(confirmingTool as AnyToolDefinition, sealing, notifiers);
        const serverContext = makeServerContext();

        const result = (await handler({ path: '/tmp/x' }, serverContext)) as Record<string, any>;

        expect(result.resultType).toBe('input_required');
        expect(result.inputRequests.confirm.method).toBe('elicitation/create');
        expect(result.requestState).toMatch(/^v1\./);
        expect(result.requestState).not.toContain('round-1');
        await expect(sealer?.verify(result.requestState, serverContext)).resolves.toBe('round-1');
      });

      it('leaves a result that carries no state untouched', async () => {
        const stateless = tool('stateless_ask', {
          description: 'Asks without carrying state.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) =>
            ctx.requestInput({ inputRequests: { roots: inputRequired.listRoots() } }),
        });
        const handler = createToolHandler(stateless as AnyToolDefinition, sealing, notifiers);

        const result = (await handler({}, makeServerContext())) as Record<string, unknown>;

        expect(result).not.toHaveProperty('requestState');
        expect(result.inputRequests).toEqual({ roots: { method: 'roots/list' } });
      });

      describe('a sealing failure is a failed call, not an escaped rejection', () => {
        /** The `Error in tool:confirming_tool` records the call wrote, at any level. */
        const failureRecords = () =>
          (['debug', 'info', 'notice', 'warning', 'error'] as const).flatMap((level) =>
            vi
              .mocked(mockLogger[level])
              .mock.calls.filter(([message]) =>
                String(message).startsWith('Error in tool:confirming_tool'),
              ),
          );

        it.each([
          [
            'a codec that rejects',
            {
              ...services,
              requestState: {
                seal: async () => {
                  throw new Error('HMAC key import failed');
                },
                verify: async () => 'unused',
              },
            } satisfies HandlerServices,
            makeServerContext(),
          ],
          // The real codec's mint() rejects when it has no request to bind to.
          ['the real codec with no request context', sealing, undefined],
        ])('%s: InternalError envelope, one error record, request id', async (_l, svc, ctx) => {
          for (const level of ['debug', 'info', 'notice', 'warning', 'error'] as const) {
            vi.mocked(mockLogger[level]).mockClear();
          }
          const handler = createToolHandler(confirmingTool as AnyToolDefinition, svc, notifiers);

          const result = await handler({ path: '/tmp/x' }, ctx as never);

          expect((result as CallToolResult).isError).toBe(true);
          expect(envelope(result)).toMatchObject({
            code: JsonRpcErrorCode.InternalError,
            data: { requestId: REQUEST_ID },
          });
          expect(JSON.stringify(result)).not.toContain('k'.repeat(32));
          expect(failureRecords()).toHaveLength(1);
        });
      });
    });

    // ---------------------------------------------------------------------
    // Client-capability gate (#379)
    // ---------------------------------------------------------------------

    describe('client-capability gate (#379)', () => {
      /** Drives `confirmingTool` behind a gate over the given declared capabilities. */
      async function gated(declared: ClientCapabilities | undefined): Promise<HandlerResult> {
        const handler = createToolHandler(
          confirmingTool as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView(declared),
        );
        return await handler({ path: '/tmp/x' }, makeServerContext());
      }

      it('shapes the refusal as a tool error carrying the reserved reason', async () => {
        const result = await gated({});

        expect((result as CallToolResult).isError).toBe(true);
        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidRequest);
        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(envelope(result).data?.recovery?.hint).toContain('`elicitation.form`');
        // content[] escapes the backticks; a CommonMark parse reads back both surfaces' text (#760).
        const text = (firstBlock(result) as { text: string }).text;
        expect(text).toContain('declare the \\`elicitation.form\\` capability');
        expect(readCommonMark(text)).toBe(
          `Error: ${envelope(result).message}\n\nRecovery: ${envelope(result).data?.recovery?.hint}` +
            `\n\n(reason client_capability_missing · request ${REQUEST_ID})`,
        );
      });

      it('distinguishes the per-request case with no capability view at all', async () => {
        const result = await gated(undefined);

        expect(envelope(result).code).toBe(JsonRpcErrorCode.InvalidRequest);
        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(envelope(result).message).toContain('served per-request');
        expect(envelope(result).data?.recovery?.hint).toContain('stateful session');
      });

      it('ends the hint at the reconnect sentence, offering no input fallback (#495)', async () => {
        const result = await gated({});

        expect(envelope(result).message).toBe(
          "Cannot request input 'confirm' (elicitation/create): the client on this 2025-era " +
            'connection did not declare the `elicitation.form` capability',
        );
        expect(envelope(result).data?.recovery?.hint).toBe(
          'Reconnect with a client that declares the `elicitation.form` capability.',
        );
      });

      it('ends the per-request hint at the stateful-session sentence (#495)', async () => {
        const result = await gated(undefined);

        expect(envelope(result).data?.recovery?.hint).toBe(
          'No client capabilities are visible on a per-request connection, so `elicitation.form` ' +
            'cannot be requested here. Reconnect over a stateful session whose client declares it.',
        );
      });

      describe('fallbackHint (#495)', () => {
        /** A handler whose arguments can stand in for the elicited answer, and says so. */
        const nounTool = tool('noun_tool', {
          description: 'Uses a noun, asking for one when the input omits it.',
          input: z.object({ noun: z.string().optional().describe('A noun.') }),
          output: z.object({ noun: z.string().describe('The noun used.') }),
          handler: (input, ctx) => {
            if (input.noun) return { noun: input.noun };
            return ctx.requestInput(
              {
                inputRequests: {
                  noun: inputRequired.elicit({
                    message: 'I need a noun.',
                    requestedSchema: z.object({ value: z.string().describe('A noun.') }),
                  }),
                },
              },
              { fallbackHint: 'Or call again with noun supplied.' },
            );
          },
        });

        async function refuse(declared: ClientCapabilities | undefined): Promise<HandlerResult> {
          const handler = createToolHandler(
            nounTool as AnyToolDefinition,
            services,
            notifiers,
            legacyCapabilityView(declared),
          );
          return await handler({}, makeServerContext());
        }

        it('appends the fallback sentence after the reconnect sentence on both surfaces', async () => {
          const result = await refuse({});
          const hint =
            'Reconnect with a client that declares the `elicitation.form` capability. ' +
            'Or call again with noun supplied.';

          expect(envelope(result)).toEqual({
            code: JsonRpcErrorCode.InvalidRequest,
            message:
              "Cannot request input 'noun' (elicitation/create): the client on this 2025-era " +
              'connection did not declare the `elicitation.form` capability',
            data: {
              reason: 'client_capability_missing',
              recovery: { hint },
              requestId: REQUEST_ID,
            },
          });
          // Read back through CommonMark: content[] escapes the backticks (#760).
          expect(readCommonMark((firstBlock(result) as { text: string }).text)).toBe(
            `Error: ${envelope(result).message}\n\nRecovery: ${hint}` +
              `\n\n(reason client_capability_missing · request ${REQUEST_ID})`,
          );
        });

        it('appends it to the per-request hint as well', async () => {
          const result = await refuse(undefined);

          expect(envelope(result).data?.recovery?.hint).toBe(
            'No client capabilities are visible on a per-request connection, so `elicitation.form` ' +
              'cannot be requested here. Reconnect over a stateful session whose client declares it. ' +
              'Or call again with noun supplied.',
          );
        });

        it('leaves a servable request untouched — the option only shapes a refusal', async () => {
          const result = await refuse({ elicitation: { form: {} } });

          expect(result as Record<string, unknown>).toMatchObject({
            resultType: 'input_required',
            inputRequests: { noun: { method: 'elicitation/create' } },
          });
          expect(JSON.stringify(result)).not.toContain('noun supplied');
        });

        it('treats an empty fallbackHint as none, leaving no trailing space', async () => {
          const def = tool('empty_fallback_tool', {
            description: 'Passes an empty fallback sentence.',
            input: z.object({}),
            output: z.object({ ok: z.boolean().describe('ok') }),
            handler: (_input, ctx) =>
              ctx.requestInput(
                { inputRequests: { ask: inputRequired.listRoots() } },
                { fallbackHint: '' },
              ),
          });
          const handler = createToolHandler(
            def as AnyToolDefinition,
            services,
            notifiers,
            legacyCapabilityView({}),
          );

          const result = await handler({}, makeServerContext());

          expect(envelope(result).data?.recovery?.hint).toBe(
            'Reconnect with a client that declares the `roots` capability.',
          );
        });
      });

      it.each([
        ['a declared form mode', { elicitation: { form: {} } }],
        ['a bare pre-mode declaration', { elicitation: {} }],
      ])('lets the signal through for %s', async (_label, declared) => {
        const result = await gated(declared as ClientCapabilities);

        expect(result as Record<string, unknown>).toMatchObject({
          resultType: 'input_required',
          requestState: 'round-1',
        });
      });

      it('refuses a form-mode request when only url mode is declared', async () => {
        const result = await gated({ elicitation: { url: {} } } as ClientCapabilities);

        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(envelope(result).message).toContain('`elicitation.form`');
      });

      it.each([
        [
          'a sampling request',
          { ask: inputRequired.createMessage({ maxTokens: 8, messages: [] }) },
          '`sampling`',
        ],
        ['a roots request', { ask: inputRequired.listRoots() }, '`roots`'],
      ])('gates %s on its own capability', async (_label, inputRequests, path) => {
        const def = tool('kind_probe', {
          description: 'Asks for a non-elicitation input.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) => ctx.requestInput({ inputRequests }),
        });
        const handler = createToolHandler(
          def as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView({ elicitation: { form: {} } } as ClientCapabilities),
        );

        const result = await handler({}, makeServerContext());

        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(envelope(result).message).toContain(path);
      });

      it('asks for sampling.tools when a sampling request carries toolChoice alone', async () => {
        const def = tool('tool_choice_probe', {
          description: 'Asks for a sampling round that steers tool use.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) =>
            ctx.requestInput({
              inputRequests: {
                ask: inputRequired.createMessage({
                  maxTokens: 8,
                  messages: [],
                  toolChoice: { mode: 'none' },
                }),
              },
            }),
        });
        const handler = createToolHandler(
          def as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView({ sampling: {} } as ClientCapabilities),
        );

        const result = await handler({}, makeServerContext());

        expect(envelope(result).data?.reason).toBe('client_capability_missing');
        expect(envelope(result).message).toContain('`sampling.tools`');
      });

      it('leaves a requestState-only return untouched', async () => {
        const def = tool('state_only_tool', {
          description: 'Carries state without asking for anything.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) => ctx.requestInput({ requestState: 'round-1' }),
        });
        const handler = createToolHandler(
          def as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView(undefined),
        );

        const result = await handler({}, makeServerContext());

        expect(result as Record<string, unknown>).toMatchObject({
          resultType: 'input_required',
          requestState: 'round-1',
        });
      });

      it('gates round two of a multi-round handler on its own capability', async () => {
        const def = tool('two_round_tool', {
          description: 'Elicits first, then samples.',
          input: z.object({}),
          output: z.object({ ok: z.boolean().describe('ok') }),
          handler: (_input, ctx) =>
            ctx.inputs.accepted('confirm', confirmSchema)
              ? ctx.requestInput({
                  inputRequests: {
                    summary: inputRequired.createMessage({ maxTokens: 8, messages: [] }),
                  },
                })
              : ctx.requestInput({
                  inputRequests: {
                    confirm: inputRequired.elicit({
                      message: 'Go ahead?',
                      requestedSchema: confirmSchema,
                    }),
                  },
                }),
        });
        const handler = createToolHandler(
          def as AnyToolDefinition,
          services,
          notifiers,
          legacyCapabilityView({ elicitation: { form: {} } } as ClientCapabilities),
        );

        // Round one is servable and passes through untouched.
        const first = await handler({}, makeServerContext());
        expect(first as Record<string, unknown>).toMatchObject({ resultType: 'input_required' });

        // Round two asks for a capability the client never declared.
        const second = await handler(
          {},
          makeServerContext({
            inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
          }),
        );

        expect(envelope(second).data?.reason).toBe('client_capability_missing');
        expect(envelope(second).message).toContain('`sampling`');
      });
    });
  });

  describe('ctx.inputs', () => {
    const confirmSchema = z.object({ confirm: z.boolean().describe('confirm') });

    /**
     * Runs a probe handler against a request scope and returns what it read.
     * The client declared every response kind unless `view` says otherwise;
     * `null` hands the factory no view at all.
     */
    async function readInputs(
      overrides: Parameters<typeof makeServerContext>[0],
      read: (ctx: any) => unknown,
      view: ClientCapabilityView | null = legacyCapabilityView(EVERY_INPUT_CAPABILITY),
    ): Promise<unknown> {
      let captured: unknown;
      const def = tool('inputs_probe', {
        description: 'Reads ctx.inputs.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: (_input, ctx) => {
          captured = read(ctx);
          return { ok: true };
        },
      });
      const handler = createToolHandler(
        def as AnyToolDefinition,
        services,
        notifiers,
        view ?? undefined,
      );
      const result = await handler({}, makeServerContext(overrides));
      expect(result.isError).toBeUndefined();
      return captured;
    }

    describe('filtered by the declared capabilities (#496)', () => {
      const every = {
        confirm: { action: 'accept', content: { confirm: true } },
        summary: { role: 'assistant', content: { type: 'text', text: 'hi' }, model: 'test' },
        roots: { roots: [{ uri: 'file:///work' }] },
      };
      const snapshot = (ctx: any) => ({
        accepted: ctx.inputs.accepted('confirm'),
        kinds: Object.keys(every).map((key) => ctx.inputs.view(key).kind),
        responses: ctx.inputs.responses,
      });

      it.each([
        ['elicitation', { elicitation: {} }, ['elicit', 'missing', 'missing'], ['confirm']],
        ['sampling', { sampling: {} }, ['missing', 'sampling', 'missing'], ['summary']],
        ['roots', { roots: {} }, ['missing', 'missing', 'roots'], ['roots']],
        // `confirm` carries form `content`, which needs `elicitation.form`.
        [
          'url-mode elicitation only',
          { elicitation: { url: {} } },
          ['missing', 'missing', 'missing'],
          [],
        ],
      ])('keeps only the kind %s answers to', async (_label, declared, kinds, keys) => {
        const seen = (await readInputs(
          { inputResponses: every },
          snapshot,
          legacyCapabilityView(declared as ClientCapabilities),
        )) as ReturnType<typeof snapshot>;

        expect(seen.kinds).toEqual(kinds);
        expect(Object.keys(seen.responses ?? {})).toEqual(keys);
      });

      it.each([
        ['declared nothing', legacyCapabilityView({})],
        ['has no view on a per-request connection', legacyCapabilityView(undefined)],
        ['reached the factory with no view at all', null],
      ])('exposes nothing when the client %s', async (_label, view) => {
        const seen = (await readInputs({ inputResponses: every }, snapshot, view)) as ReturnType<
          typeof snapshot
        >;

        expect(seen).toEqual({
          accepted: undefined,
          kinds: ['missing', 'missing', 'missing'],
          responses: undefined,
        });
      });

      it('drops an entry the SDK classifier reads as no kind at all', async () => {
        const seen = await readInputs(
          { inputResponses: { odd: { unrelated: true }, confirm: every.confirm } },
          (ctx) => ctx.inputs.responses,
        );

        expect(seen).toEqual({ confirm: every.confirm });
      });

      it('keeps the SDK-dropped keys and the request state, which no capability governs', async () => {
        const seen = await readInputs(
          { droppedInputResponseKeys: ['confirm'], requestState: 'round-2' },
          (ctx) => ({ dropped: [...ctx.inputs.dropped], state: ctx.inputs.state() }),
          legacyCapabilityView({}),
        );

        expect(seen).toEqual({ dropped: ['confirm'], state: 'round-2' });
      });
    });

    describe('ctx.clientCapabilities (#580)', () => {
      it('is what the instance view resolves for the request', async () => {
        const declared = { roots: {}, extensions: { 'io.modelcontextprotocol/ui': {} } };

        await expect(
          readInputs({}, (ctx) => ctx.clientCapabilities, legacyCapabilityView(declared)),
        ).resolves.toEqual(declared);
        await expect(
          readInputs({}, (ctx) => ctx.clientCapabilities, legacyCapabilityView({})),
        ).resolves.toEqual({});
      });

      it('is undefined when there is no view', async () => {
        await expect(
          readInputs({}, (ctx) => ctx.clientCapabilities, legacyCapabilityView(undefined)),
        ).resolves.toBeUndefined();
        await expect(
          readInputs({}, (ctx) => ctx.clientCapabilities, null),
        ).resolves.toBeUndefined();
      });
    });

    it('returns the validated content of an accepted response', async () => {
      const accepted = await readInputs(
        { inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } },
        (ctx) => ctx.inputs.accepted('confirm', confirmSchema),
      );

      expect(accepted).toEqual({ confirm: true });
    });

    it.each([
      ['declined', { confirm: { action: 'decline' } }],
      ['cancelled', { confirm: { action: 'cancel' } }],
      ['missing', { other: { action: 'accept', content: { confirm: true } } }],
      ['schema-invalid', { confirm: { action: 'accept', content: { confirm: 'yes' } } }],
    ])('returns undefined for a %s entry', async (_kind, inputResponses) => {
      // Every `undefined` reads the same to a handler: re-issue, or give up.
      const accepted = await readInputs({ inputResponses }, (ctx) =>
        ctx.inputs.accepted('confirm', confirmSchema),
      );

      expect(accepted).toBeUndefined();
    });

    it('returns undefined when the request carried no responses at all', async () => {
      const accepted = await readInputs({}, (ctx) => ctx.inputs.accepted('confirm', confirmSchema));

      expect(accepted).toBeUndefined();
    });

    it.each([
      [
        'elicit',
        { confirm: { action: 'accept', content: { confirm: true } } },
        { kind: 'elicit', action: 'accept', content: { confirm: true } },
      ],
      [
        'sampling',
        { confirm: { role: 'assistant', content: { type: 'text', text: 'hi' }, model: 'test' } },
        {
          kind: 'sampling',
          result: { role: 'assistant', content: { type: 'text', text: 'hi' }, model: 'test' },
        },
      ],
      [
        'roots',
        { confirm: { roots: [{ uri: 'file:///work' }] } },
        { kind: 'roots', roots: [{ uri: 'file:///work' }] },
      ],
    ])('discriminates a %s response via view()', async (_kind, inputResponses, expected) => {
      const view = await readInputs({ inputResponses }, (ctx) => ctx.inputs.view('confirm'));

      expect(view).toEqual(expected);
    });

    it('reads a missing key as { kind: "missing" }', async () => {
      const view = await readInputs({}, (ctx) => ctx.inputs.view('confirm'));

      expect(view).toEqual({ kind: 'missing' });
    });

    it('surfaces the SDK-dropped keys and the round-trip request state', async () => {
      const seen = await readInputs(
        { droppedInputResponseKeys: ['confirm'], requestState: 'round-2' },
        (ctx) => ({ dropped: [...ctx.inputs.dropped], state: ctx.inputs.state() }),
      );

      expect(seen).toEqual({ dropped: ['confirm'], state: 'round-2' });
    });
  });

  // -----------------------------------------------------------------------
  // ctx.log → notifications/message mirroring
  // -----------------------------------------------------------------------

  describe('ctx.log wire mirroring', () => {
    /** Runs a tool whose handler logs once against the supplied wire sink. */
    async function logOnce(emit: (ctx: any) => void, log = makeWireLog()) {
      const def = tool('logging_tool', {
        description: 'Logs from the handler.',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: (_input, ctx) => {
          emit(ctx);
          return { ok: true };
        },
      });
      const handler = createToolHandler(def as AnyToolDefinition, services, notifiers);
      const result = await handler({}, makeServerContext({ log }));
      return { log, result };
    }

    it.each([
      ['debug', (ctx: any) => ctx.log.debug('msg', { k: 1 })],
      ['info', (ctx: any) => ctx.log.info('msg', { k: 1 })],
      ['notice', (ctx: any) => ctx.log.notice('msg', { k: 1 })],
      ['warning', (ctx: any) => ctx.log.warning('msg', { k: 1 })],
      ['error', (ctx: any) => ctx.log.error('msg', undefined, { k: 1 })],
    ])('mirrors ctx.log.%s onto ctx.mcpReq.log at the RFC 5424 level', async (level, emit) => {
      const { log } = await logOnce(emit);

      expect(log).toHaveBeenCalledWith(level, { message: 'msg', k: 1 });
    });

    it('carries the Error message alongside the data on the error level', async () => {
      const { log } = await logOnce((ctx) => ctx.log.error('failed', new Error('boom'), { k: 1 }));

      expect(log).toHaveBeenCalledWith('error', { message: 'failed', k: 1, error: 'boom' });
    });

    // #502 — a caller's `message` key must not replace the framework-owned
    // wire keys.
    it('keeps the log line when data carries a message key on a non-error level', async () => {
      const { log } = await logOnce((ctx) =>
        ctx.log.warning('fallback failed; answering from cache', {
          message: 'upstream quota reached',
          reason: 'quota_exceeded',
        }),
      );

      expect(log).toHaveBeenCalledWith('warning', {
        message: 'fallback failed; answering from cache',
        reason: 'quota_exceeded',
      });
    });

    it('keeps the log line and the Error message when data collides on the error level', async () => {
      const { log } = await logOnce((ctx) =>
        ctx.log.error('fetch failed', new Error('socket hang up'), { message: 'upstream said no' }),
      );

      expect(log).toHaveBeenCalledWith('error', {
        message: 'fetch failed',
        error: 'socket hang up',
      });
    });

    it('sends the message alone when the call carried no data payload', async () => {
      const { log } = await logOnce((ctx) => ctx.log.info('bare'));

      expect(log).toHaveBeenCalledWith('info', { message: 'bare' });
    });

    // #621 — the mirror ignored the logger's level, so MCP_LOG_LEVEL bounded
    // only the process log.
    it("skips a level the logger's level check rejects, after the process log saw it", async () => {
      mockLogger.isLevelEnabled.mockImplementation((level: string) => level !== 'debug');
      try {
        const { log } = await logOnce((ctx) => {
          ctx.log.debug('below the floor', { k: 1 });
          ctx.log.info('at the floor', { k: 2 });
        });

        expect(mockLogger.isLevelEnabled).toHaveBeenCalledWith('debug');
        expect(mockLogger.debug).toHaveBeenCalledWith('below the floor', expect.anything());
        expect(log.mock.calls).toEqual([['info', { message: 'at the floor', k: 2 }]]);
      } finally {
        mockLogger.isLevelEnabled.mockImplementation(() => true);
      }
    });

    // #630 — the mirror sent the caller's data unredacted.
    it('masks sensitive fields before the payload reaches ctx.mcpReq.log', async () => {
      const { log } = await logOnce((ctx) =>
        ctx.log.info('upstream call', {
          apiKey: 'sk-live-123',
          request: { headers: { authorization: 'Bearer abc', accept: 'application/json' } },
        }),
      );

      expect(log).toHaveBeenCalledWith('info', {
        message: 'upstream call',
        apiKey: '[REDACTED]',
        request: { headers: { authorization: '[REDACTED]', accept: 'application/json' } },
      });
    });

    it('still writes to the process logger', async () => {
      await logOnce((ctx) => ctx.log.info('msg', { k: 1 }));

      expect(mockLogger.info).toHaveBeenCalledWith(
        'msg',
        expect.objectContaining({ extra: expect.objectContaining({ k: 1 }) }),
      );
    });

    it('does not fail the handler when the wire log rejects', async () => {
      // A log that cannot flush (client gone, stream never upgraded) must never
      // turn a successful tool call into an error.
      const rejecting = makeWireLog(async () => {
        throw new Error('stream closed');
      });
      const { result } = await logOnce((ctx) => ctx.log.warning('degraded'), rejecting);

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ ok: true });
    });
  });

  // -----------------------------------------------------------------------
  // Advertised vs. effective output schema (#241)
  // -----------------------------------------------------------------------

  describe('advertisedOutputSchema (#241)', () => {
    const searchTool = tool('advertised_search', {
      description: 'Search with a declared error contract.',
      input: z.object({ q: z.string().describe('q') }),
      output: z.object({
        items: z.array(z.string()).describe('matches'),
        cursor: z.string().optional().describe('next page cursor'),
      }),
      enrichment: { totalCount: z.number().describe('total before limit') },
      errors: [
        {
          reason: 'no_match',
          code: JsonRpcErrorCode.NotFound,
          when: 'No items match the query',
          recovery: 'Broaden the query and try again.',
        },
        {
          reason: 'rate_limited',
          code: JsonRpcErrorCode.RateLimited,
          when: 'Upstream rate limit hit',
          retryable: true,
          recovery: 'Wait a few seconds before retrying.',
        },
      ],
      handler: (_input, ctx) => {
        ctx.enrich.total(0);
        return { items: [] };
      },
    });

    const plainTool = tool('advertised_plain', {
      description: 'Search with no declared error contract.',
      input: z.object({ q: z.string().describe('q') }),
      output: z.object({ items: z.array(z.string()).describe('matches') }),
      handler: () => ({ items: [] }),
    });

    /** The JSON Schema a client actually receives in `tools/list`. */
    function emitted(def: AnyToolDefinition): Record<string, any> {
      return z.toJSONSchema(advertisedOutputSchema(def)) as Record<string, any>;
    }

    it('keeps the root an object rather than an anyOf-only union', () => {
      // A discriminated union emits `anyOf` with no `type`, which SEP-2106's
      // legacy projection rewrites to `{ result: … }` — breaking the success
      // path for 2025-era clients to fix the error path.
      const schema = emitted(searchTool as AnyToolDefinition);

      expect(schema.type).toBe('object');
      expect(schema.oneOf).toBeUndefined();
    });

    it('makes every success field optional so an error envelope can never be missing one', () => {
      const schema = emitted(searchTool as AnyToolDefinition);

      expect(schema.required).toBeUndefined();
      expect(Object.keys(schema.properties).sort()).toEqual([
        'cursor',
        'error',
        'items',
        'totalCount',
      ]);
    });

    it('declares the error envelope with code, message, and a loose optional data', () => {
      const error = emitted(searchTool as AnyToolDefinition).properties.error;

      expect(error.type).toBe('object');
      expect(error.required).toEqual(['code', 'message']);
      expect(error.properties.data.type).toBe('object');
      // Loose at every level — a throw site's arbitrary keys must not recreate
      // on the error path the very -32602 this envelope exists to prevent.
      expect(error.additionalProperties).toEqual({});
      expect(error.properties.data.additionalProperties).toEqual({});
      expect(error.required).not.toContain('data');
    });

    it("documents the definition's declared reasons without constraining data.reason", () => {
      const reason = emitted(searchTool as AnyToolDefinition).properties.error.properties.data
        .properties.reason;

      // Annotations, not a constraint. An enum would reject every failure a
      // service raises below the handler with its own `data.reason` — the very
      // `-32602` the widened schema exists to prevent.
      expect(reason.enum).toBeUndefined();
      expect(reason.type).toBe('string');
      expect(reason.examples).toEqual(['no_match', 'rate_limited']);
      expect(reason.description).toContain('no_match');
      expect(reason.description).toContain('No items match the query');
    });

    it('validates an envelope whose reason came from below the handler', () => {
      const validate = new AjvJsonSchemaValidator().getValidator(
        emitted(searchTool as AnyToolDefinition),
      );
      // What the SQL gate, the YAML parser, or any other service throws: a
      // `data.reason` the tool's own `errors[]` never declared.
      const envelope = buildToolErrorResult(
        JsonRpcErrorCode.ValidationError,
        'Function not permitted.',
        { reason: 'denied_function' },
      ).structuredContent;

      expect(validate(envelope).valid).toBe(true);
    });

    describe('declared-reason description punctuation (#389)', () => {
      /** The advertised `error.data.reason` description for a contract of these `when` texts. */
      function reasonDescription(...whens: string[]): string {
        const def = tool('reason_punctuation_tool', {
          description: 'Declares a contract whose `when` texts vary in punctuation.',
          input: z.object({ q: z.string().describe('q') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          errors: whens.map((when, index) => ({
            reason: `reason_${index}`,
            code: JsonRpcErrorCode.NotFound,
            when,
            recovery: 'Correct the identifier and call the tool again.',
          })),
          handler: () => ({ ok: true }),
        });
        return emitted(def as AnyToolDefinition).properties.error.properties.data.properties.reason
          .description;
      }

      const trailer = 'Other values are possible when a failure originates below the handler.';

      it('terminates an unpunctuated `when` before the trailing sentence', () => {
        expect(
          reasonDescription('Single-candidate lookup by candidate_id returned no record'),
        ).toBe(
          'Machine-readable failure mode. Declared by this tool: `reason_0`: ' +
            `Single-candidate lookup by candidate_id returned no record. ${trailer}`,
        );
      });

      it.each(['.', '?', '!'])('adds no second terminator after a trailing `%s`', (mark) => {
        expect(reasonDescription(`The lookup returned no record${mark}`)).toBe(
          'Machine-readable failure mode. Declared by this tool: `reason_0`: ' +
            `The lookup returned no record${mark} ${trailer}`,
        );
      });

      it.each([
        ['a closing backtick', 'No record for the supplied `candidate_id`'],
        ['a closing parenthesis', 'No record matched (for the current tenant)'],
      ])('puts the period after %s', (_label, when) => {
        expect(reasonDescription(when)).toBe(
          `Machine-readable failure mode. Declared by this tool: \`reason_0\`: ${when}. ${trailer}`,
        );
      });

      it('trims trailing whitespace before deciding on a terminator', () => {
        expect(reasonDescription('The lookup returned no record.   ')).toBe(
          'Machine-readable failure mode. Declared by this tool: `reason_0`: ' +
            `The lookup returned no record. ${trailer}`,
        );
      });

      it('terminates every entry of a three-reason contract', () => {
        expect(
          reasonDescription(
            'Called without any scoping filter at all',
            'min_date or max_date given without both a type and a date_kind',
            'The requested date_kind is not a date this document type records',
          ),
        ).toBe(
          'Machine-readable failure mode. Declared by this tool: ' +
            '`reason_0`: Called without any scoping filter at all. ' +
            '`reason_1`: min_date or max_date given without both a type and a date_kind. ' +
            '`reason_2`: The requested date_kind is not a date this document type records. ' +
            trailer,
        );
      });

      it('leaves the bare description in place when nothing is declared', () => {
        const empty = tool('empty_contract_tool', {
          description: 'Declares an empty contract.',
          input: z.object({ q: z.string().describe('q') }),
          output: z.object({ ok: z.boolean().describe('ok') }),
          errors: [],
          handler: () => ({ ok: true }),
        });

        expect(
          emitted(plainTool as AnyToolDefinition).properties.error.properties.data.properties.reason
            .description,
        ).toBe('Machine-readable failure mode.');
        expect(
          emitted(empty as AnyToolDefinition).properties.error.properties.data.properties.reason
            .description,
        ).toBe('Machine-readable failure mode.');
      });
    });

    it('leaves data.reason an open string when no contract is declared', () => {
      const reason = emitted(plainTool as AnyToolDefinition).properties.error.properties.data
        .properties.reason;

      expect(reason.type).toBe('string');
      expect(reason.enum).toBeUndefined();
    });

    it('carries the two-branch anyOf refinement that the dropped `required` no longer expresses', () => {
      expect(emitted(searchTool as AnyToolDefinition).anyOf).toEqual([
        { not: { required: ['error'] }, required: ['items', 'totalCount'] },
        { required: ['error'] },
      ]);
      expect(emitted(plainTool as AnyToolDefinition).anyOf).toEqual([
        { not: { required: ['error'] }, required: ['items'] },
        { required: ['error'] },
      ]);
    });

    it('accepts a real error envelope and rejects an empty result', () => {
      const validate = new AjvJsonSchemaValidator().getValidator(
        emitted(searchTool as AnyToolDefinition),
      );
      const envelope = buildToolErrorResult(JsonRpcErrorCode.NotFound, 'No items returned', {
        reason: 'no_match',
        recovery: { hint: 'Broaden the query and try again.' },
        retryable: false,
      }).structuredContent;

      expect(validate(envelope).valid).toBe(true);
      expect(validate({ items: [], totalCount: 0 }).valid).toBe(true);
      // `{}` — a handler that returned nothing — is what the success-only
      // schema never caught either.
      expect(validate({}).valid).toBe(false);
    });

    it.each([
      [
        'refine',
        z
          .object({ a: z.string().describe('a'), b: z.number().describe('b') })
          .refine((v) => v.a.length > 0, 'a must be set'),
      ],
      [
        'superRefine',
        z
          .object({ a: z.string().describe('a'), b: z.number().describe('b') })
          .superRefine(() => {}),
      ],
    ])('widens an output schema carrying a .%s() check', (_label, output) => {
      // `.refine()` / `.superRefine()` return a ZodObject, so `tool()` accepts
      // them — and Zod rejects `.partial()` on one. Widening through `.partial()`
      // therefore threw during registration and took the server down at startup.
      const refinedTool = tool('refined_output_tool', {
        description: 'Declares a refined output schema.',
        input: z.object({ q: z.string().describe('q') }),
        output: output as never,
        handler: () => ({ a: 'x', b: 1 }) as never,
      });

      const emittedSchema = z.toJSONSchema(
        advertisedOutputSchema(refinedTool as AnyToolDefinition),
        { io: 'output' },
      ) as { properties: Record<string, unknown>; required?: string[] };

      expect(Object.keys(emittedSchema.properties).sort()).toEqual(['a', 'b', 'error']);
      expect(emittedSchema.required).toBeUndefined();
    });

    it('leaves effectiveOutputSchema strict — the authoring check is unchanged', async () => {
      const strict = effectiveOutputSchema(searchTool as AnyToolDefinition);

      expect(Object.keys(strict.shape).sort()).toEqual(['cursor', 'items', 'totalCount']);
      expect(strict.safeParse({ items: [], totalCount: 0 }).success).toBe(true);
      // The advertised schema drops `required`; the parse schema does not.
      expect(strict.safeParse({ items: [] }).success).toBe(false);
      expect(strict.safeParse({ error: { code: -32001, message: 'x' } }).success).toBe(false);
    });

    it("advertises the same schemas whether or not an entry is marked thrownBy: 'service' (#462)", () => {
      // The marker is lint-only metadata — nothing that builds a wire schema
      // reads it, so a client sees a marked tool exactly as an unmarked one.
      const marked = tool('advertised_search_marked', {
        description: 'Search with a declared error contract.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({
          items: z.array(z.string()).describe('matches'),
          cursor: z.string().optional().describe('next page cursor'),
        }),
        enrichment: { totalCount: z.number().describe('total before limit') },
        errors: [
          {
            reason: 'no_match',
            code: JsonRpcErrorCode.NotFound,
            when: 'No items match the query',
            recovery: 'Broaden the query and try again.',
            thrownBy: 'service',
          },
          {
            reason: 'rate_limited',
            code: JsonRpcErrorCode.RateLimited,
            when: 'Upstream rate limit hit',
            retryable: true,
            recovery: 'Wait a few seconds before retrying.',
            thrownBy: 'service',
          },
        ],
        handler: (_input, ctx) => {
          ctx.enrich.total(0);
          return { items: [] };
        },
      });

      expect(emitted(marked as AnyToolDefinition)).toEqual(
        emitted(searchTool as AnyToolDefinition),
      );
      expect(z.toJSONSchema(marked.input)).toEqual(z.toJSONSchema(searchTool.input));
    });
  });
});
