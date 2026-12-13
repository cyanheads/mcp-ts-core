/**
 * @fileoverview Verifies that a handler's `ctx.traceId` / `ctx.spanId` name the
 * execution span the handler runs in, on every transport (#296), and that the
 * execution span nests under the MCP SDK's request span, itself parented on a
 * caller's `params._meta.traceparent` (SEP-414). Runs against a
 * real OpenTelemetry tracer provider and the unmocked handler factories — the
 * defect this covers is an ordering between two real subsystems, so a mocked
 * tracer or a mocked `measure*Execution` would assert the fix rather than the
 * behavior.
 * @module tests/unit/utils/internal/execution-span-context.test
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  context as otelContext,
  propagation,
  type TextMapPropagator,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { config } from '@/config/index.js';
import type { Context } from '@/core/context.js';
import { PromptRegistry } from '@/mcp-server/prompts/prompt-registration.js';
import { ResourceRegistry } from '@/mcp-server/resources/resource-registration.js';
import {
  type AnyResourceDefinition,
  resource,
} from '@/mcp-server/resources/utils/resourceDefinition.js';
import { createResourceHandler } from '@/mcp-server/resources/utils/resourceHandlerFactory.js';
import { createMcpServerInstance } from '@/mcp-server/server.js';
import { ToolRegistry } from '@/mcp-server/tools/tool-registration.js';
import { type AnyToolDefinition, tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { createToolHandler } from '@/mcp-server/tools/utils/toolHandlerFactory.js';
import { logger } from '@/utils/internal/logger.js';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

const noopStorage = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => ({ keys: [] }),
  getMany: async () => new Map(),
} as never;

const services = { logger: logger as never, storage: noopStorage };

/** The single exported span whose name starts with `prefix`. */
function exportedSpan(prefix: string) {
  const spans = exporter.getFinishedSpans().filter((s) => s.name.startsWith(prefix));
  expect(spans).toHaveLength(1);
  return spans[0]!;
}

describe('handler context binds to its execution span (#296)', () => {
  beforeAll(() => {
    // The global tracer provider *and* an async context manager: the context
    // manager is what makes the active span propagate across the awaits
    // between the factory and the handler.
    trace.setGlobalTracerProvider(provider);
    otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  });

  afterAll(async () => {
    exporter.reset();
    await provider.shutdown();
    trace.disable();
    otelContext.disable();
  });

  beforeEach(() => {
    exporter.reset();
  });

  describe('tools', () => {
    let captured: Context | undefined;

    const def = tool('span_probe', {
      description: 'Captures the context it is handed.',
      input: z.object({ n: z.number().describe('A number.') }),
      output: z.object({ n: z.number().describe('The same number.') }),
      handler: (input, ctx) => {
        captured = ctx;
        return { n: input.n };
      },
    });

    beforeEach(() => {
      captured = undefined;
    });

    it('supplies both IDs with no enclosing transport span (stdio)', async () => {
      const handler = createToolHandler(def as AnyToolDefinition, services, {});
      await handler({ n: 1 }, {} as never);

      const execution = exportedSpan('tool_execution:');
      expect(captured?.traceId).toBe(execution.spanContext().traceId);
      expect(captured?.spanId).toBe(execution.spanContext().spanId);
    });

    it('keeps the request trace ID and exposes the child execution span ID (HTTP)', async () => {
      const handler = createToolHandler(def as AnyToolDefinition, services, {});
      const requestSpan = provider.getTracer('test').startSpan('request');
      await otelContext.with(trace.setSpan(otelContext.active(), requestSpan), () =>
        handler({ n: 2 }, {} as never),
      );
      requestSpan.end();

      const execution = exportedSpan('tool_execution:');
      const request = requestSpan.spanContext();

      expect(captured?.traceId).toBe(request.traceId);
      expect(captured?.spanId).toBe(execution.spanContext().spanId);
      expect(captured?.spanId).not.toBe(request.spanId);
    });

    it('binds the handler-scoped logger to the execution span, not the request span', async () => {
      const handler = createToolHandler(def as AnyToolDefinition, services, {});
      const requestSpan = provider.getTracer('test').startSpan('request');
      await otelContext.with(trace.setSpan(otelContext.active(), requestSpan), () =>
        handler({ n: 3 }, {} as never),
      );
      requestSpan.end();

      const execution = exportedSpan('tool_execution:');
      // `ctx.log` closes over the context it was built from, so a context that
      // was correct only on `ctx` would still emit the request span's ID.
      const emitted: Record<string, unknown>[] = [];
      const original = logger.info.bind(logger);
      try {
        (logger as { info: typeof logger.info }).info = ((
          _msg: string,
          c?: Record<string, unknown>,
        ) => {
          emitted.push({ ...c });
        }) as typeof logger.info;
        captured?.log.info('probe');
      } finally {
        (logger as { info: typeof logger.info }).info = original;
      }

      expect(emitted[0]?.spanId).toBe(execution.spanContext().spanId);
    });
  });

  describe('resources', () => {
    let captured: Context | undefined;

    const def = resource('probe://span/{id}', {
      name: 'span_probe_resource',
      description: 'Captures the context it is handed.',
      mimeType: 'application/json',
      handler: (_params, ctx) => {
        captured = ctx;
        return { ok: true };
      },
    });

    beforeEach(() => {
      captured = undefined;
    });

    it('supplies both IDs with no enclosing transport span (stdio)', async () => {
      const handler = createResourceHandler(def as AnyResourceDefinition, services, {});
      await handler(new URL('probe://span/1'), { id: '1' }, {} as never);

      const execution = exportedSpan('resource_read:');
      expect(captured?.traceId).toBe(execution.spanContext().traceId);
      expect(captured?.spanId).toBe(execution.spanContext().spanId);
    });

    it('keeps the request trace ID and exposes the child execution span ID (HTTP)', async () => {
      const handler = createResourceHandler(def as AnyResourceDefinition, services, {});
      const requestSpan = provider.getTracer('test').startSpan('request');
      await otelContext.with(trace.setSpan(otelContext.active(), requestSpan), () =>
        handler(new URL('probe://span/2'), { id: '2' }, {} as never),
      );
      requestSpan.end();

      const execution = exportedSpan('resource_read:');
      const request = requestSpan.spanContext();

      expect(captured?.traceId).toBe(request.traceId);
      expect(captured?.spanId).toBe(execution.spanContext().spanId);
      expect(captured?.spanId).not.toBe(request.spanId);
    });
  });

  describe('under the MCP SDK request span (SEP-414)', () => {
    let captured: Context | undefined;

    const def = tool('span_probe', {
      description: 'Captures the context it is handed.',
      input: z.object({ n: z.number().describe('A number.') }),
      output: z.object({ n: z.number().describe('The same number.') }),
      handler: (input, ctx) => {
        captured = ctx;
        return { n: input.n };
      },
    });

    /** W3C `traceparent` alone, the trace context a caller puts in `params._meta`. */
    const traceparentPropagator: TextMapPropagator = {
      inject: (ctx, carrier, setter) => {
        const span = trace.getSpanContext(ctx);
        if (!span) return;
        const flags = span.traceFlags.toString(16).padStart(2, '0');
        setter.set(carrier, 'traceparent', `00-${span.traceId}-${span.spanId}-${flags}`);
      },
      extract: (ctx, carrier, getter) => {
        const value = getter.get(carrier, 'traceparent');
        const match =
          typeof value === 'string'
            ? /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value)
            : null;
        if (!match) return ctx;
        return trace.setSpanContext(ctx, {
          traceId: match[1]!,
          spanId: match[2]!,
          traceFlags: Number.parseInt(match[3]!, 16),
          isRemote: true,
        });
      },
      fields: () => ['traceparent'],
    };

    beforeAll(() => {
      propagation.setGlobalPropagator(traceparentPropagator);
    });

    afterAll(() => {
      propagation.disable();
    });

    it('parents the SDK server span on the caller traceparent and the execution span on it', async () => {
      const callerTraceId = '0af7651916cd43dd8448eb211c80319c';
      const callerSpanId = 'b7ad6b7169203331';
      const server = await createMcpServerInstance({
        config,
        openTelemetry: true,
        promptRegistry: new PromptRegistry([], logger),
        resourceRegistry: new ResourceRegistry([], services),
        toolRegistry: new ToolRegistry([def as AnyToolDefinition], services),
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'span-test-client', version: '0.0.0' });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await client.callTool({
          name: 'span_probe',
          arguments: { n: 4 },
          _meta: { traceparent: `00-${callerTraceId}-${callerSpanId}-01` },
        });
      } finally {
        await client.close();
        await server.close();
      }

      const request = exportedSpan('tools/call span_probe');
      const execution = exportedSpan('tool_execution:span_probe');

      expect(request.instrumentationScope.name).toBe('@modelcontextprotocol/server');
      expect(request.spanContext().traceId).toBe(callerTraceId);
      expect(request.parentSpanContext?.spanId).toBe(callerSpanId);
      expect(execution.spanContext().traceId).toBe(callerTraceId);
      expect(execution.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
      expect(captured?.traceId).toBe(callerTraceId);
    });
  });
});
