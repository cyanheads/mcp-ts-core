/**
 * @fileoverview Tests for the span processor that strips and caps caller-supplied
 * MCP SDK span attributes (`mcp.resource.uri`, `jsonrpc.request.id`,
 * `gen_ai.tool.name`, `gen_ai.prompt.name`), run in a real tracer provider ahead
 * of an in-memory exporter, as the framework installs it ahead of the OTLP one.
 * @module tests/unit/utils/telemetry/sdkSpanProcessor.test
 */
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ATTR_MCP_RESOURCE_URI,
  ATTR_MCP_RESOURCE_URI_LENGTH,
} from '@/utils/telemetry/attributes.js';
import { sdkSpanProcessor } from '@/utils/telemetry/sdkSpanProcessor.js';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({
  spanProcessors: [sdkSpanProcessor, new SimpleSpanProcessor({ exporter })],
});
// The scope the MCP SDK records its spans under.
const tracer = provider.getTracer('@modelcontextprotocol/server');

/** Starts and ends one span with `attributes`, returning what was exported. */
function exported(attributes: Record<string, string | number>) {
  tracer.startSpan('resources/read', { attributes }).end();
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0]!.attributes;
}

describe('sdkSpanProcessor', () => {
  beforeEach(() => {
    exporter.reset();
  });

  afterAll(async () => {
    await provider.shutdown();
  });

  it('strips userinfo, query, and fragment from the URI a span starts with', () => {
    const attributes = exported({
      'mcp.method.name': 'resources/read',
      [ATTR_MCP_RESOURCE_URI]: 'https://user:secret@example.com/items/1?token=abc#frag',
    });

    expect(attributes[ATTR_MCP_RESOURCE_URI]).toBe('https://example.com/items/1');
    expect(attributes).not.toHaveProperty(ATTR_MCP_RESOURCE_URI_LENGTH);
    expect(attributes['mcp.method.name']).toBe('resources/read');
  });

  it('cuts a long URI to the shared limit and records its stripped length', () => {
    const stripped = `myscheme://items/${'a'.repeat(3_000)}`;

    const attributes = exported({ [ATTR_MCP_RESOURCE_URI]: `${stripped}?key=1` });

    expect(attributes[ATTR_MCP_RESOURCE_URI]).toBe(stripped.slice(0, 1_024));
    expect(attributes[ATTR_MCP_RESOURCE_URI_LENGTH]).toBe(stripped.length);
  });

  it('leaves a URI that carries nothing to strip as it was', () => {
    expect(exported({ [ATTR_MCP_RESOURCE_URI]: 'myscheme://items/1' })).toEqual({
      [ATTR_MCP_RESOURCE_URI]: 'myscheme://items/1',
    });
  });

  it.each([
    ['jsonrpc.request.id', 'jsonrpc.request.id_length'],
    ['gen_ai.tool.name', 'gen_ai.tool.name_length'],
    ['gen_ai.prompt.name', 'gen_ai.prompt.name_length'],
  ] as const)('cuts an oversized %s to the shared limit and records %s', (attr, lengthAttr) => {
    const oversized = 'x'.repeat(2_500);

    const attributes = exported({ [attr]: oversized });

    expect(attributes[attr]).toBe(oversized.slice(0, 1_024));
    expect(attributes[lengthAttr]).toBe(2_500);
  });

  it('leaves short caller attributes untouched with no length sibling', () => {
    expect(
      exported({
        'mcp.method.name': 'tools/call',
        'jsonrpc.request.id': 'req-42',
        'gen_ai.tool.name': 'search_items',
      }),
    ).toEqual({
      'mcp.method.name': 'tools/call',
      'jsonrpc.request.id': 'req-42',
      'gen_ai.tool.name': 'search_items',
    });
  });

  it('leaves a URI set after the span starts as set', () => {
    const span = tracer.startSpan('resource_read:item');
    span.setAttribute(ATTR_MCP_RESOURCE_URI, 'myscheme://items/1?already=projected-by-caller');
    span.end();

    expect(exporter.getFinishedSpans()[0]?.attributes[ATTR_MCP_RESOURCE_URI]).toBe(
      'myscheme://items/1?already=projected-by-caller',
    );
  });
});
