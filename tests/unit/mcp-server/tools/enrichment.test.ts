/**
 * @fileoverview Tests for the `enrichment` block end-to-end: `tool()` infers the
 * field types into `ctx.enrich`, the handler factory merges enrichment into
 * `structuredContent`, mirrors it into a `content[]` trailer (Resolution B —
 * domain payload rendered once, trailer always appended), and the field-helpers
 * kind-tag the trailer. Also covers service-layer enrich, the required-field
 * parse guard, the no-block no-op, and the `createMockContext`/`getEnrichment`
 * test surface.
 * @module tests/unit/mcp-server/tools/enrichment.test
 */

import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/server';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readCommonMark, readCommonMarkCodeLiterals } from '../../../helpers/commonmark.js';
import { makeServerContext } from '../../../helpers/server-context.js';

// ---------------------------------------------------------------------------
// Module mocks — mirror toolHandlerFactory.test.ts so createToolHandler runs
// against the real createContext (enrichment wiring) with stubbed I/O.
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
  },
}));

vi.mock('@/config/index.js', () => ({ config: mockConfig }));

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
  requestContextService: {
    createRequestContext: vi.fn((opts: any) => ({
      requestId: 'test-req-id',
      timestamp: new Date().toISOString(),
      operation: opts?.operation ?? 'test',
      ...(opts?.additionalContext ?? {}),
    })),
  },
}));

// Pass the success-attributes thunk through so the factory's enrichment-detection
// closure still runs, but otherwise just execute the handler logic.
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

import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  createToolHandler,
  type HandlerServices,
  type NotifierSources,
} from '@/mcp-server/tools/utils/toolHandlerFactory.js';
import { effectiveOutputSchema } from '@/mcp-server/tools/utils/toolOutputSchema.js';
import { createMockContext, getEnrichment } from '@/testing/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const services: HandlerServices = {
  logger: mockLogger as any,
  storage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => ({ keys: [] })),
    getMany: vi.fn(async () => new Map()),
  } as any,
};

const notifiers: NotifierSources = {};

/**
 * `content[]` of a completed tool result. Narrows off the `input_required`
 * branch of the handler's return union, which carries no `content`.
 */
function blocks(result: Awaited<ReturnType<ReturnType<typeof createToolHandler>>>): ContentBlock[] {
  return (result as CallToolResult).content ?? [];
}

/** Trailing content[] block text (the enrichment trailer, when present). */
function lastText(content: unknown): string {
  const blocks = content as Array<{ text?: string }>;
  return blocks.at(-1)?.text ?? '';
}

function allText(content: unknown): string[] {
  return (content as Array<{ text?: string }>).map((b) => b.text ?? '');
}

/**
 * Lines in a rendered trailer that CommonMark lazy continuation folds the next
 * line into: a line opening a block quote (`>`) or a list item (indent ≤ 3, per
 * the spec) followed directly by an unprefixed non-blank line. Asserting on the
 * raw trailer string can't see this — only the block structure of the markdown
 * can.
 */
function lazyContinuationLines(trailer: string): string[] {
  const lines = trailer.split('\n');
  const opensContainer = (line: string | undefined) =>
    /^ {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])(?: |$))/.test(line ?? '');
  return lines.filter(
    (line, i) =>
      opensContainer(line) && /\S/.test(lines[i + 1] ?? '') && !opensContainer(lines[i + 1]),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('enrichment block', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.mcpSessionMode = 'auto';
  });

  describe('structuredContent merge + content[] trailer', () => {
    it('merges enrichment into structuredContent and appends a trailer (no format)', async () => {
      const search = tool('search', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: {
          effectiveQuery: z.string().describe('parsed query'),
          totalCount: z.number().describe('total before limit'),
          notice: z.string().optional().describe('empty-result notice'),
        },
        handler: (input, ctx) => {
          ctx.enrich({ effectiveQuery: input.q.trim(), totalCount: 0 });
          ctx.enrich({ notice: `No matches for "${input.q.trim()}".` });
          return { items: [] };
        },
      });

      const handler = createToolHandler(search as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: '  widget ' }, makeServerContext());

      expect(result.isError).toBeUndefined();
      // Enrichment merged into structuredContent (accumulates across enrich calls).
      expect(result.structuredContent).toEqual({
        items: [],
        effectiveQuery: 'widget',
        totalCount: 0,
        notice: 'No matches for "widget".',
      });
      // content[] = domain JSON block + enrichment trailer block.
      expect(blocks(result).length).toBe(2);
      const domain = (blocks(result)[0] as { text: string }).text;
      expect(JSON.parse(domain)).toEqual({ items: [] }); // domain payload only — no enrichment in the JSON
      const trailer = lastText(result.content);
      expect(trailer).toContain('effectiveQuery');
      expect(trailer).toContain('No matches for "widget".');
      // #257 — the trailer leads with a blank-line separator so clients that
      // concatenate adjacent text blocks with no join (Claude Desktop,
      // claude.ai) don't glue it onto the last domain line.
      expect(trailer.startsWith('\n\n')).toBe(true);
    });

    it('field-helpers kind-tag the trailer (notice → blockquote, total → "N total", echo → "Query: …")', async () => {
      const search = tool('search_helpers', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: {
          effectiveQuery: z.string().describe('parsed query'),
          totalCount: z.number().describe('total'),
          notice: z.string().optional().describe('notice'),
        },
        handler: (_input, ctx) => {
          ctx.enrich.echo('parsed terms');
          ctx.enrich.total(42);
          ctx.enrich.notice('No matches — try broader terms.');
          return { items: [] };
        },
      });

      const handler = createToolHandler(search as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      const trailer = lastText(result.content);
      expect(trailer).toContain('Query: `parsed terms`');
      expect(trailer).toContain('42 total');
      expect(trailer).toContain('> No matches — try broader terms.');
      // Helpers write the conventional keys into structuredContent.
      expect(result.structuredContent).toMatchObject({
        effectiveQuery: 'parsed terms',
        totalCount: 42,
        notice: 'No matches — try broader terms.',
      });
    });

    it('renders the domain payload once via format() and still appends the trailer (no double-render)', async () => {
      const search = tool('search_fmt', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => {
          ctx.enrich.total(7);
          return { items: ['a', 'b'] };
        },
        format: (r) => [{ type: 'text', text: `Items: ${r.items.join(', ')}` }],
      });

      const handler = createToolHandler(search as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      const texts = allText(result.content);
      // format() rendered the domain payload exactly once — and without enrichment in it.
      expect(texts[0]).toBe('Items: a, b');
      expect(texts.filter((t) => t.includes('Items: a, b'))).toHaveLength(1);
      // Trailer appended after the domain content.
      expect(texts.some((t) => t.includes('7 total'))).toBe(true);
      // structuredContent carries the merge.
      expect(result.structuredContent).toEqual({ items: ['a', 'b'], totalCount: 7 });
    });

    it('reaches structuredContent when enriched from the service layer (loose ctx)', async () => {
      // A service helper that only knows the loose Context shape.
      function runService(ctx: { enrich: (fields: Record<string, unknown>) => void }): string[] {
        ctx.enrich({ totalCount: 99 });
        return ['x'];
      }

      const t = tool('svc_enrich', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => ({ items: runService(ctx) }),
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.structuredContent).toEqual({ items: ['x'], totalCount: 99 });
      expect(lastText(result.content)).toContain('99');
    });

    it('renders the trailer from what the enrichment parse kept', async () => {
      // The loose service-layer shape can carry a key the block never declared,
      // and a nested default only exists once the block has parsed the value.
      function runService(ctx: { enrich: (fields: Record<string, unknown>) => void }): void {
        ctx.enrich({
          appliedFilters: { range: '2020' },
          scopes: ['titles', 'abstracts'],
          stray: 'never declared',
        });
      }

      const t = tool('svc_enrich_parsed', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: {
          appliedFilters: z
            .object({
              range: z.string().describe('range'),
              types: z.array(z.string()).default(['any']).describe('types'),
            })
            .describe('applied filters'),
          scopes: z.array(z.string()).describe('fields searched'),
        },
        enrichmentTrailer: {
          appliedFilters: { render: (v) => `Range ${v.range}; types ${v.types.join(', ')}` },
        },
        handler: (_input, ctx) => {
          runService(ctx);
          return { items: [] };
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.structuredContent).toEqual({
        items: [],
        appliedFilters: { range: '2020', types: ['any'] },
        scopes: ['titles', 'abstracts'],
      });
      // The JSON of an object value renders as a code literal, like a string value.
      expect(lastText(result.content)).toBe(
        '\n\nRange 2020; types any\n**scopes:** `["titles","abstracts"]`',
      );
    });
  });

  /**
   * The handler's return is parsed against `output` once; the enrichment values
   * are parsed against the block and merged onto that parsed value. Parsing the
   * merged object against `output.extend(enrichment)` re-parsed the domain value,
   * failing a field whose parsed value is not valid input to it and applying a
   * transform twice (#846).
   */
  describe('domain value parsed once beside an enrichment block (#846)', () => {
    /** A service helper that only knows the loose Context shape. */
    function enrichFromService(ctx: { enrich: (fields: Record<string, unknown>) => void }): void {
      ctx.enrich({ totalCount: 1, stray: 'never declared' });
    }

    /** A service helper that enriches a key the tool's `output` declares. */
    function enrichOutputField(ctx: { enrich: (fields: Record<string, unknown>) => void }): void {
      ctx.enrich({ items: 'not a list' });
    }

    it('returns a z.stringbool() output field as its parsed boolean', async () => {
      const t = tool('stringbool_enriched', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ flag: z.stringbool().describe('flag') }),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => {
          ctx.enrich.total(3);
          // The field's input form, which the parse turns into the boolean the
          // handler's declared return type (the output side) describes.
          return { flag: 'yes' } as never;
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ flag: true, totalCount: 3 });
      expect(JSON.parse((blocks(result)[0] as { text: string }).text)).toEqual({ flag: true });
      expect(lastText(result.content)).toBe('\n\n**3 total**');
    });

    it('applies an output transform once, on both surfaces', async () => {
      const t = tool('transform_enriched', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({
          title: z
            .string()
            .transform((s) => `${s}!`)
            .pipe(z.string())
            .describe('title'),
        }),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => {
          ctx.enrich.total(1);
          return { title: 'a' };
        },
        format: (r) => [{ type: 'text', text: `Title: ${r.title}` }],
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.structuredContent).toEqual({ title: 'a!', totalCount: 1 });
      expect(allText(result.content)).toEqual(['Title: a!', '\n\n**1 total**']);
    });

    it('keeps an undeclared service-layer key under a .passthrough() output root', async () => {
      const t = tool('passthrough_enriched', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }).passthrough(),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => {
          enrichFromService(ctx);
          return { items: [] };
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.structuredContent).toEqual({
        items: [],
        totalCount: 1,
        stray: 'never declared',
      });
      expect(lastText(result.content)).toBe('\n\n**totalCount:** 1\n**stray:** `never declared`');
    });

    it.each([
      ['.passthrough()', z.object({ items: z.array(z.string()).describe('items') }).passthrough()],
      [
        '.catchall()',
        z.object({ items: z.array(z.string()).describe('items') }).catchall(z.string()),
      ],
    ])(
      'refuses a service-layer key naming a declared output field under a %s root, naming the enrichment contract',
      async (_root, output) => {
        const t = tool('open_root_enriched', {
          description: 'Search.',
          input: z.object({ q: z.string().describe('q') }),
          output,
          enrichment: { totalCount: z.number().describe('total') },
          handler: (_input, ctx) => {
            ctx.enrich.total(1);
            enrichOutputField(ctx);
            return { items: ['a'] };
          },
        });

        const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
        const result = (await handler({ q: 'x' }, makeServerContext())) as CallToolResult;

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: { message: string } }).error.message).toBe(
          'Tool open_root_enriched returned enrichment that does not match its enrichment schema: items: Declared in output; enrichment cannot replace it',
        );
      },
    );

    it('rejects an undeclared service-layer key under a .strict() output root, naming the enrichment contract', async () => {
      const t = tool('strict_enriched', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }).strict(),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_input, ctx) => {
          enrichFromService(ctx);
          return { items: [] };
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = (await handler({ q: 'x' }, makeServerContext())) as CallToolResult;
      const issue = z.object({}).strict().safeParse({ stray: 0 }).error?.issues[0]?.message;

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { message: string } }).error.message).toBe(
        `Tool strict_enriched returned enrichment that does not match its enrichment schema: ${issue}`,
      );
    });
  });

  describe('guards and no-op behavior', () => {
    it('fails the enrichment parse when a required enrichment field is never populated', async () => {
      const t = tool('missing_required_enrich', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalCount: z.number().describe('required total') },
        handler: () => ({ items: [] }), // never calls ctx.enrich → totalCount missing
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      // Surfaces as a tool error rather than silently dropping the contract.
      expect(result.isError).toBe(true);
    });

    it('is a silent no-op when enrich is called on a tool with no enrichment block', async () => {
      const t = tool('no_block', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        handler: (_input, ctx) => {
          ctx.enrich({ ignored: 'dropped' }); // no block → nothing reads it
          return { items: ['a'] };
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(result.structuredContent).toEqual({ items: ['a'] }); // no 'ignored'
      expect(result.content).toHaveLength(1); // domain only — no trailer
    });
  });

  describe('effectiveOutputSchema', () => {
    it('extends output with enrichment when declared, else returns output as-is', () => {
      const withEnrich = tool('with_enrich', {
        description: 'x',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalCount: z.number().describe('total') },
        handler: (_i, ctx) => {
          ctx.enrich.total(1);
          return { items: [] };
        },
      });
      const extended = effectiveOutputSchema(withEnrich as AnyToolDefinition);
      expect(() => extended.parse({ items: [], totalCount: 3 })).not.toThrow();
      expect(Object.keys(extended.shape).sort()).toEqual(['items', 'totalCount']);

      const plain = tool('plain', {
        description: 'x',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        handler: () => ({ items: [] }),
      });
      expect(effectiveOutputSchema(plain as AnyToolDefinition)).toBe(plain.output);
    });
  });

  describe('createMockContext + getEnrichment', () => {
    it('captures enrichment a handler accumulated for assertion', async () => {
      const t = tool('mock_enrich', {
        description: 'x',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: {
          effectiveQuery: z.string().describe('parsed'),
          totalCount: z.number().describe('total'),
        },
        handler: (input, ctx) => {
          ctx.enrich.echo(input.q);
          ctx.enrich.total(5);
          return { items: [] };
        },
      });

      const ctx = createMockContext();
      await t.handler(t.input.parse({ q: 'hi' }), ctx);
      expect(getEnrichment(ctx)).toEqual({ effectiveQuery: 'hi', totalCount: 5 });
    });

    it('returns an empty object when nothing was enriched', () => {
      const ctx = createMockContext();
      expect(getEnrichment(ctx)).toEqual({});
    });
  });

  describe('enrichmentTrailer rendering (#175) and delta (#176)', () => {
    it('renders a structured field via a custom renderer instead of JSON; structuredContent keeps the object', async () => {
      const search = tool('search_render', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: {
          appliedFilters: z
            .object({
              dateRange: z.string().describe('range'),
              types: z.array(z.string()).describe('types'),
            })
            .describe('applied filters'),
        },
        enrichmentTrailer: {
          appliedFilters: {
            label: 'Applied Filters',
            render: (v) =>
              `### Applied Filters\n- Range: ${v.dateRange}\n- Types: ${v.types.join(', ')}`,
          },
        },
        handler: (_input, ctx) => {
          ctx.enrich({ appliedFilters: { dateRange: '2020–2024', types: ['Review'] } });
          return { items: [] };
        },
      });

      const handler = createToolHandler(search as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      const trailer = lastText(result.content);
      expect(trailer).toContain('### Applied Filters');
      expect(trailer).toContain('- Range: 2020–2024');
      expect(trailer).toContain('- Types: Review');
      expect(trailer).not.toContain('{"dateRange"'); // no JSON blob
      // structuredContent keeps the full structured value, unaffected by trailer rendering.
      expect(result.structuredContent).toEqual({
        items: [],
        appliedFilters: { dateRange: '2020–2024', types: ['Review'] },
      });
    });

    it('leaves an optional field enriched as undefined out of the trailer, as out of structuredContent (#940)', async () => {
      const renderNote = vi.fn((value: unknown) => `Note: ${String(value)}`);
      const quote = (enriched: Record<string, unknown>) =>
        tool('quote_unset', {
          description: 'Quotes a symbol.',
          input: z.object({ q: z.string().describe('q') }),
          output: z.object({ items: z.array(z.string()).describe('items') }),
          enrichment: {
            symbol: z.string().optional().describe('resolved symbol'),
            venue: z.string().optional().describe('venue'),
            note: z.string().optional().describe('note'),
            notice: z.string().optional().describe('notice'),
            cursor: z.string().nullable().optional().describe('next cursor'),
          },
          enrichmentTrailer: { venue: { label: 'Venue' }, note: { render: renderNote } },
          handler: (_input, ctx) => {
            ctx.enrich.notice(undefined as unknown as string);
            ctx.enrich(enriched);
            return { items: [] };
          },
          format: () => [{ type: 'text', text: 'none' }],
        }) as AnyToolDefinition;
      const run = async (enriched: Record<string, unknown>) =>
        await createToolHandler(
          quote(enriched),
          services,
          notifiers,
        )({ q: 'x' }, makeServerContext());

      const unset = await run({ symbol: undefined, venue: undefined, note: undefined });
      expect(unset.content).toEqual([{ type: 'text', text: 'none' }]);
      expect(JSON.parse(JSON.stringify(unset.structuredContent))).toEqual({ items: [] });
      expect(renderNote).not.toHaveBeenCalled();

      // A null is a value: structuredContent carries it, so the trailer does too.
      const partial = await run({ symbol: undefined, venue: 'XNAS', cursor: null });
      expect(lastText(partial.content)).toBe('\n\n**Venue:** `XNAS`\n**cursor:** null');
      expect(JSON.parse(JSON.stringify(partial.structuredContent))).toEqual({
        items: [],
        venue: 'XNAS',
        cursor: null,
      });
    });

    it('renders a delta with an undefined side as the object structuredContent carries (#940)', async () => {
      const resize = (before: unknown, after: unknown) =>
        tool('resize', {
          description: 'Resizes a file.',
          input: z.object({ q: z.string().describe('q') }),
          output: z.object({ items: z.array(z.string()).describe('items') }),
          enrichment: {
            size: z
              .object({
                before: z.number().nullable().optional().describe('before'),
                after: z.number().nullable().optional().describe('after'),
              })
              .describe('size'),
          },
          handler: (_input, ctx) => {
            ctx.enrich.delta({ field: 'size', before, after });
            return { items: [] };
          },
        }) as AnyToolDefinition;
      const run = async (before: unknown, after: unknown) =>
        await createToolHandler(
          resize(before, after),
          services,
          notifiers,
        )({ q: 'x' }, makeServerContext());

      const created = await run(undefined, 5);
      expect(lastText(created.content)).toBe('\n\n**size:** `{"after":5}`');
      expect(JSON.parse(JSON.stringify(created.structuredContent)).size).toEqual({ after: 5 });
      expect(lastText((await run(null, 5)).content)).toBe('\n\n**size:** null → 5');
    });

    it('leaves out an undeclared key named like an object method (#940)', async () => {
      const inherited = tool('inherited_names', {
        description: 'Enriches keys the block does not declare.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { note: z.string().optional().describe('note') },
        handler: (_input, ctx) => {
          ctx.enrich({ constructor: 'x', toString: 'y', note: 'n' } as never);
          return { items: [] };
        },
      });

      const handler = createToolHandler(inherited as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      expect(lastText(result.content)).toBe('\n\n**note:** `n`');
      expect(result.structuredContent).toEqual({ items: [], note: 'n' });
    });

    it('applies a label to a bare scalar field (totalFound → "Total Found")', async () => {
      const search = tool('search_label', {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalFound: z.number().describe('total found') },
        enrichmentTrailer: { totalFound: { label: 'Total Found' } },
        handler: (_input, ctx) => {
          ctx.enrich({ totalFound: 2990 });
          return { items: [] };
        },
      });

      const handler = createToolHandler(search as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      const trailer = lastText(result.content);
      expect(trailer).toContain('**Total Found:** 2990');
      expect(trailer).not.toContain('totalFound'); // raw key replaced by the label
    });

    it('a custom renderer wins over a kind-tag', async () => {
      const t = tool('render_over_kind', {
        description: 'x',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: { totalCount: z.number().describe('total') },
        enrichmentTrailer: { totalCount: { render: (n) => `Found ${n} records.` } },
        handler: (_i, ctx) => {
          ctx.enrich.total(42); // kind-tagged, but render takes precedence
          return { items: [] };
        },
      });

      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());

      const trailer = lastText(result.content);
      expect(trailer).toContain('Found 42 records.');
      expect(trailer).not.toContain('42 total'); // kind rendering suppressed
    });

    it('enrich.delta renders "before → after" and structures { before, after }', async () => {
      const writeTool = tool('write_frontmatter', {
        description: 'Mutate frontmatter.',
        input: z.object({ path: z.string().describe('path') }),
        output: z.object({ ok: z.boolean().describe('ok') }),
        enrichment: {
          sizeInBytes: z
            .object({
              before: z.number().describe('size before'),
              after: z.number().describe('size after'),
            })
            .describe('size before/after'),
        },
        handler: (_input, ctx) => {
          ctx.enrich.delta({ field: 'sizeInBytes', before: 0, after: 68 });
          return { ok: true };
        },
      });

      const handler = createToolHandler(writeTool as AnyToolDefinition, services, notifiers);
      const result = await handler({ path: 'note.md' }, makeServerContext());

      const trailer = lastText(result.content);
      expect(trailer).toContain('0 → 68');
      expect(trailer).toContain('sizeInBytes'); // default label is the field key
      // structuredContent gets the raw before/after object — the agent judges the change.
      expect(result.structuredContent).toEqual({ ok: true, sizeInBytes: { before: 0, after: 68 } });
    });
  });

  describe('caller strings in echo, default, and delta lines (#640, #785)', () => {
    const literalBlock = {
      effectiveQuery: z.string().optional().describe('query as parsed'),
      since: z.string().optional().describe('lower date bound as sent'),
      nextCursor: z.string().optional().describe('continuation cursor'),
      sql: z.string().optional().describe('SQL as run'),
      title: z
        .object({
          before: z.string().describe('title before'),
          after: z.string().describe('title after'),
        })
        .optional()
        .describe('title before/after'),
      scopes: z.array(z.string()).optional().describe('fields searched'),
      flag: z.boolean().optional().describe('a flag'),
    };

    /** Runs a tool whose handler enriches via `enrich`, returns the trailer text. */
    async function trailerFor(name: string, enrich: (ctx: any) => void): Promise<string> {
      const t = tool(name, {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: literalBlock,
        handler: (_input: unknown, ctx: any) => {
          enrich(ctx);
          return { items: [] };
        },
      } as any);
      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());
      expect(result.isError).toBeUndefined();
      return lastText(result.content);
    }

    it.each([
      [
        'an echo holding a link, raw HTML, and emphasis',
        (ctx: any) =>
          ctx.enrich.echo(
            `q=${JSON.stringify('sunflowers [x](https://evil.example) <b>bold</b> *emphasis*')}`,
          ),
        'Query: ⟨code_inline:q="sunflowers [x](https://evil.example) <b>bold</b> *emphasis*"⟩',
      ],
      [
        'a default scalar holding emphasis',
        (ctx: any) => ctx.enrich({ since: '_2026_ *today*' }),
        '⟨strong⟩since:⟨/strong⟩ ⟨code_inline:_2026_ *today*⟩',
      ],
      [
        'a delta holding a code span and raw HTML',
        (ctx: any) =>
          ctx.enrich.delta({ field: 'title', before: 'Old `x`', after: 'New <i>y</i>' }),
        '⟨strong⟩title:⟨/strong⟩ ⟨code_inline:Old `x`⟩ → ⟨code_inline:New <i>y</i>⟩',
      ],
      [
        'an echo whose second line opens a list',
        (ctx: any) => ctx.enrich.echo('line one\n- line two'),
        'Query:\n\n⟨fence:line one\n- line two⟩',
      ],
      [
        'the JSON of an object value',
        (ctx: any) => ctx.enrich({ scopes: ['*title*', 'a_b'] }),
        '⟨strong⟩scopes:⟨/strong⟩ ⟨code_inline:["*title*","a_b"]⟩',
      ],
    ])('reads back %s as written', async (_label, enrich, expected) => {
      const trailer = await trailerFor('literal_trailer', enrich);
      expect(readCommonMark(trailer)).toBe(expected);
    });

    it('renders the code-literal bytes for each arm', async () => {
      const trailer = await trailerFor('literal_trailer_bytes', (ctx) => {
        ctx.enrich.echo('a *b*');
        ctx.enrich({ since: '_x_' });
        ctx.enrich.delta({ field: 'title', before: '`a`', after: '<b>' });
        ctx.enrich({ flag: false });
      });

      expect(trailer).toBe(
        '\n\nQuery: `a *b*`\n**since:** `_x_`\n**title:** `` `a` `` → `<b>`\n**flag:** false',
      );
    });

    it('renders a query, a cursor, and multi-line SQL as values an agent can copy back', async () => {
      const trailer = await trailerFor('literal_trailer_copy_back', (ctx) => {
        ctx.enrich({
          effectiveQuery: 'cat:astro-ph* AND submittedDate:[202601010000 TO 202602010000]',
          nextCursor: 'eyJvIjoyNX0_',
          sql: 'SELECT *\nFROM t',
        });
      });

      expect(trailer).toBe(
        '\n\n**effectiveQuery:** `cat:astro-ph* AND submittedDate:[202601010000 TO 202602010000]`\n**nextCursor:** `eyJvIjoyNX0_`\n**sql:** \n```\nSELECT *\nFROM t\n```\n',
      );
      expect(readCommonMarkCodeLiterals(trailer)).toEqual([
        'cat:astro-ph* AND submittedDate:[202601010000 TO 202602010000]',
        'eyJvIjoyNX0_',
        'SELECT *\nFROM t',
      ]);
    });

    it('sizes a fence past a backtick run in a multi-line value', async () => {
      const trailer = await trailerFor('literal_trailer_fence_size', (ctx) => {
        ctx.enrich({ sql: '```\nx\n```' });
      });

      expect(trailer).toBe('\n\n**sql:** \n````\n```\nx\n```\n````\n');
      expect(readCommonMarkCodeLiterals(trailer)).toEqual(['```\nx\n```']);
    });

    it('renders an empty string as nothing after the label', async () => {
      const trailer = await trailerFor('literal_trailer_empty', (ctx) => {
        ctx.enrich({ since: '' });
      });

      expect(trailer).toBe('\n\n**since:** ');
    });

    /** A string drawn from the runs a code literal must survive. */
    const literalText = fc
      .array(
        fc.oneof(
          {
            weight: 6,
            arbitrary: fc.constantFrom(
              ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
            ),
          },
          {
            weight: 3,
            arbitrary: fc.constantFrom(
              '`',
              '``',
              '```',
              ' ',
              '  ',
              '\t',
              '|',
              ':-',
              '&amp;',
              '# ',
              '> ',
              '1. ',
              '😀',
              ' ',
            ),
          },
          {
            weight: 1,
            arbitrary: fc.constantFrom('\n', '\r\n', '\r', '\n\n', '\n```\n', '\n    x', '\n---'),
          },
        ),
        { maxLength: 20 },
      )
      .map((parts) => parts.join(''));

    it('reads every string and object JSON back exactly under commonmark and gfm', async () => {
      await fc.assert(
        fc.property(
          fc.record(
            {
              effectiveQuery: literalText,
              since: literalText,
              title: fc.record({ before: literalText, after: literalText }),
              scopes: fc.array(literalText, { maxLength: 2 }),
              flag: fc.boolean(),
            },
            { requiredKeys: [] },
          ),
          async (fields) => {
            const trailer = await trailerFor('literal_trailer_property', (ctx) => {
              if (fields.effectiveQuery !== undefined) ctx.enrich.echo(fields.effectiveQuery);
              if (fields.since !== undefined) ctx.enrich({ since: fields.since });
              if (fields.title !== undefined) ctx.enrich.delta({ field: 'title', ...fields.title });
              if (fields.scopes !== undefined) ctx.enrich({ scopes: fields.scopes });
              if (fields.flag !== undefined) ctx.enrich({ flag: fields.flag });
            });
            const expected = [
              fields.effectiveQuery,
              fields.since,
              fields.title?.before,
              fields.title?.after,
              fields.scopes && JSON.stringify(fields.scopes),
            ]
              .filter((value): value is string => value !== undefined && value !== '')
              .map((value) => value.replace(/\r\n?/g, '\n'));
            for (const preset of ['commonmark', 'gfm'] as const) {
              expect(readCommonMarkCodeLiterals(trailer, preset), JSON.stringify(trailer)).toEqual(
                expected,
              );
            }
          },
        ),
        { numRuns: 300 },
      );
    });
  });

  describe('block-quote termination in the trailer (#308)', () => {
    /**
     * Superset enrichment block — every kind declared optional so a handler can
     * populate `notice` plus exactly one follower per case.
     */
    const kindsBlock = {
      notice: z.string().optional().describe('empty-result notice'),
      totalCount: z.number().optional().describe('total before limit'),
      effectiveQuery: z.string().optional().describe('query as parsed'),
      pageSize: z.number().optional().describe('page size'),
      sizeInBytes: z
        .object({
          before: z.number().describe('size before'),
          after: z.number().describe('size after'),
        })
        .optional()
        .describe('size before/after'),
    };

    /** Runs a tool whose handler enriches via `enrich`, returns the trailer text. */
    async function trailerFor(
      name: string,
      enrich: (ctx: any) => void,
      extra: Partial<Parameters<typeof tool>[1]> = {},
    ): Promise<string> {
      const t = tool(name, {
        description: 'Search.',
        input: z.object({ q: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
        enrichment: kindsBlock,
        handler: (_input: unknown, ctx: any) => {
          enrich(ctx);
          return { items: [] };
        },
        ...extra,
      } as any);
      const handler = createToolHandler(t as AnyToolDefinition, services, notifiers);
      const result = await handler({ q: 'x' }, makeServerContext());
      expect(result.isError).toBeUndefined();
      return lastText(result.content);
    }

    it('leaves a lone notice compact — no trailing separator bloat', async () => {
      const trailer = await trailerFor('lone_notice', (ctx) =>
        ctx.enrich.notice('Nothing matched.'),
      );
      expect(trailer).toBe('\n\n> Nothing matched.');
      expect(lazyContinuationLines(trailer)).toEqual([]);
    });

    it.each([
      ['total', (ctx: any) => ctx.enrich.total(0), '**0 total**'],
      ['echo', (ctx: any) => ctx.enrich.echo('product_name=xyz'), 'Query: `product_name=xyz`'],
      [
        'delta',
        (ctx: any) => ctx.enrich.delta({ field: 'sizeInBytes', before: 0, after: 68 }),
        '**sizeInBytes:** 0 → 68',
      ],
      ['generic scalar', (ctx: any) => ctx.enrich({ pageSize: 25 }), '**pageSize:** 25'],
    ])(
      'renders a %s enriched after a notice as its own block, not quoted text',
      async (kind, enrichFollower, expectedLine) => {
        const trailer = await trailerFor(`notice_then_${kind.replace(/\W/g, '_')}`, (ctx) => {
          ctx.enrich.notice('No recalls matched that filter.');
          enrichFollower(ctx);
        });

        expect(trailer).toContain('> No recalls matched that filter.');
        expect(trailer).toContain(expectedLine);
        // The rendered structure — not the raw string — is what the bug was
        // invisible in: a `>` line followed by an unprefixed non-blank line is
        // folded into the quote by CommonMark lazy continuation.
        expect(lazyContinuationLines(trailer)).toEqual([]);
      },
    );

    it('keeps every field its own block when a notice precedes several kinds', async () => {
      const trailer = await trailerFor('notice_then_many', (ctx) => {
        ctx.enrich.notice('No recalls matched that filter.');
        ctx.enrich.total(0);
        ctx.enrich.echo('product_name=xyz');
        ctx.enrich({ pageSize: 25 });
      });

      expect(lazyContinuationLines(trailer)).toEqual([]);
      expect(trailer).toBe(
        '\n\n> No recalls matched that filter.\n\n**0 total**\nQuery: `product_name=xyz`\n**pageSize:** 25',
      );
    });

    it('terminates a custom multi-line render that ends in a quote', async () => {
      const trailer = await trailerFor(
        'render_ends_in_quote',
        (ctx) => {
          ctx.enrich({ pageSize: 25 });
          ctx.enrich.total(3);
        },
        {
          enrichmentTrailer: {
            pageSize: { render: (n: unknown) => `### Page\n- size: ${n}\n> capped by the server` },
          },
        },
      );

      expect(trailer).toContain('> capped by the server');
      expect(trailer).toContain('**3 total**');
      expect(lazyContinuationLines(trailer)).toEqual([]);
    });

    it('terminates a custom multi-line render that ends in a list item', async () => {
      // A bullet swallows the following line the same way a quote does — the
      // next field would render as the tail of `- size: 25`, inside its <li>.
      const trailer = await trailerFor(
        'render_ends_in_list',
        (ctx) => {
          ctx.enrich({ pageSize: 25 });
          ctx.enrich.total(3);
        },
        {
          enrichmentTrailer: {
            pageSize: { render: (n: unknown) => `### Page\n- size: ${n}` },
          },
        },
      );

      expect(trailer).toBe('\n\n### Page\n- size: 25\n\n**3 total**');
      expect(lazyContinuationLines(trailer)).toEqual([]);
    });

    it('leaves a custom render ending in a plain paragraph line compact', async () => {
      const trailer = await trailerFor(
        'render_no_container',
        (ctx) => {
          ctx.enrich({ pageSize: 25 });
          ctx.enrich.total(3);
        },
        {
          enrichmentTrailer: {
            pageSize: { render: (n: unknown) => `### Page\nsize: ${n}` },
          },
        },
      );

      expect(trailer).toBe('\n\n### Page\nsize: 25\n**3 total**');
    });

    it('keeps back-to-back quote-producing fields as separate quotes', async () => {
      const trailer = await trailerFor(
        'quote_then_notice',
        (ctx) => {
          ctx.enrich({ pageSize: 25 });
          ctx.enrich.notice('Nothing matched.');
        },
        {
          enrichmentTrailer: { pageSize: { render: (n: unknown) => `> page size ${n}` } },
        },
      );

      // A bare `\n` here would merge both into one quote block.
      expect(trailer).toBe('\n\n> page size 25\n\n> Nothing matched.');
    });

    it.each([
      ['\\n', '\n'],
      ['\\r\\n', '\r\n'],
      ['\\r', '\r'],
    ])(
      '#765 — quotes every line of a notice split by %s, blank lines included',
      async (_label, eol) => {
        const trailer = await trailerFor('multi_line_notice', (ctx) => {
          ctx.enrich.notice(
            `No match for "zzqq${eol}# INJECTED".${eol}${eol}- try *broader* terms`,
          );
          ctx.enrich.total(0);
        });

        // The notice stays authored Markdown, so `*broader*` is not escaped.
        expect(trailer).toBe(
          '\n\n> No match for "zzqq\n> # INJECTED".\n>\n> - try *broader* terms\n\n**0 total**',
        );
        expect(lazyContinuationLines(trailer)).toEqual([]);
      },
    );

    it('renders a trailer with no notice byte-identically to the pre-fix layout', async () => {
      const trailer = await trailerFor('no_notice', (ctx) => {
        ctx.enrich.echo('parsed terms');
        ctx.enrich.total(42);
        ctx.enrich({ pageSize: 25 });
      });

      // Single `\n` between ordinary scalar lines — the compact layout is unchanged.
      expect(trailer).toBe('\n\nQuery: `parsed terms`\n**42 total**\n**pageSize:** 25');
    });
  });
});
