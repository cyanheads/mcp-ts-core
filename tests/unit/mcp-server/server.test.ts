/**
 * @fileoverview Test suite for createMcpServerInstance — server initialization,
 * registry wiring, declared capabilities, identity fields, and error handling.
 * Identity and capability assertions run against a real `McpServer` connected
 * to a real `Client` over a linked in-memory transport pair, so they read what
 * `initialize` actually advertises rather than constructor arguments. The SDK
 * logger and OpenTelemetry options are read the same way: from what the SDK
 * logs and the spans it records.
 * @module tests/mcp-server/server.test
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Capture the diagnostic at the logger boundary with its real request context.
vi.mock('@/utils/internal/logger.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      debug: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
    },
  };
});

import type { ResourceSubscriptionRegistry } from '@/mcp-server/resources/resourceSubscriptions.js';
import { installResourceSubscriptions } from '@/mcp-server/resources/resourceSubscriptions.js';
import { sdkLogger } from '@/mcp-server/sdkLogger.js';
import { createMcpServerInstance, type McpServerDeps } from '@/mcp-server/server.js';
import { logger } from '@/utils/internal/logger.js';
import { sdkSpanProcessor } from '@/utils/telemetry/sdkSpanProcessor.js';

/** Teardown for every connected client/server pair a test opened. */
const cleanups: Array<() => Promise<void>> = [];

/**
 * Connects a real `Client` to `server` over a linked in-memory pair and
 * registers teardown. Returns the initialized client, so
 * `getServerCapabilities()` / `getServerVersion()` read what the server
 * actually advertised on `initialize`.
 */
async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'server-test-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

describe('createMcpServerInstance', () => {
  let mockToolRegistry: { registerAll: ReturnType<typeof vi.fn> };
  let mockResourceRegistry: { registerAll: ReturnType<typeof vi.fn> };
  let mockPromptRegistry: { registerAll: ReturnType<typeof vi.fn> };
  let deps: McpServerDeps;

  beforeEach(() => {
    vi.clearAllMocks();

    mockToolRegistry = { registerAll: vi.fn().mockResolvedValue(undefined) };
    mockResourceRegistry = { registerAll: vi.fn().mockResolvedValue(undefined) };
    mockPromptRegistry = { registerAll: vi.fn() };

    deps = {
      config: {
        mcpServerName: 'test-server',
        mcpServerVersion: '1.0.0',
      } as McpServerDeps['config'],
      toolRegistry: mockToolRegistry as unknown as McpServerDeps['toolRegistry'],
      resourceRegistry: mockResourceRegistry as unknown as McpServerDeps['resourceRegistry'],
      promptRegistry: mockPromptRegistry as unknown as McpServerDeps['promptRegistry'],
    };
  });

  afterEach(async () => {
    while (cleanups.length) {
      try {
        await cleanups.pop()?.();
      } catch {
        // Pair may already be closed.
      }
    }
  });

  /** The per-instance capability view a registry receives (#580). */
  const view = (era: 'legacy' | 'modern') =>
    expect.objectContaining({ era, capabilities: expect.any(Function) });

  it('should call ToolRegistry.registerAll with the server and the subscription registry', async () => {
    const server = await createMcpServerInstance(deps);
    expect(mockToolRegistry.registerAll).toHaveBeenCalledTimes(1);
    expect(mockToolRegistry.registerAll).toHaveBeenCalledWith(
      server,
      expect.objectContaining({ has: expect.any(Function) }),
      undefined,
      view('legacy'),
    );
  });

  it('should call ResourceRegistry.registerAll with the server and the subscription registry', async () => {
    const server = await createMcpServerInstance(deps);
    expect(mockResourceRegistry.registerAll).toHaveBeenCalledTimes(1);
    expect(mockResourceRegistry.registerAll).toHaveBeenCalledWith(
      server,
      expect.objectContaining({ has: expect.any(Function) }),
      undefined,
      view('legacy'),
    );
  });

  describe('resource-subscription mechanism by era (#354)', () => {
    it('installs the 2025 registry for a legacy instance', async () => {
      const server = await createMcpServerInstance({ ...deps, era: 'legacy' });
      expect(mockToolRegistry.registerAll).toHaveBeenCalledWith(
        server,
        expect.objectContaining({ has: expect.any(Function) }),
        undefined,
        view('legacy'),
      );
    });

    it('passes no registry for a modern instance, so updates are not gated on it', async () => {
      // `resources/subscribe` does not exist on 2026-07-28 — the client opts in
      // through `subscriptions/listen`. Handing a modern instance the 2025
      // registry leaves it permanently empty, and every
      // `ctx.notifyResourceUpdated(uri)` is silently dropped.
      const server = await createMcpServerInstance({ ...deps, era: 'modern' });
      expect(mockToolRegistry.registerAll).toHaveBeenCalledWith(
        server,
        undefined,
        undefined,
        view('modern'),
      );
      expect(mockResourceRegistry.registerAll).toHaveBeenCalledWith(
        server,
        undefined,
        undefined,
        view('modern'),
      );
    });

    it('defaults to the legacy registry when no era is supplied', async () => {
      const server = await createMcpServerInstance(deps);
      expect(mockToolRegistry.registerAll).toHaveBeenCalledWith(
        server,
        expect.objectContaining({ has: expect.any(Function) }),
        undefined,
        view('legacy'),
      );
    });

    it('hands the listen-bus notifier only to a modern instance (#193)', async () => {
      // A legacy instance delivers over its live session; publishing to the
      // 2026-era bus there would route `ctx.notify*` away from the only
      // channel that can reach the client.
      const notifier = {
        toolsChanged: vi.fn(),
        promptsChanged: vi.fn(),
        resourcesChanged: vi.fn(),
        resourceUpdated: vi.fn(),
      };

      const modern = await createMcpServerInstance({ ...deps, era: 'modern', notifier });
      expect(mockToolRegistry.registerAll).toHaveBeenLastCalledWith(
        modern,
        undefined,
        notifier,
        view('modern'),
      );

      const legacy = await createMcpServerInstance({ ...deps, era: 'legacy', notifier });
      expect(mockToolRegistry.registerAll).toHaveBeenLastCalledWith(
        legacy,
        expect.objectContaining({ has: expect.any(Function) }),
        undefined,
        view('legacy'),
      );
    });
  });

  describe('client-capability view by era (#580, #379)', () => {
    /** The view the last registered tool registry received. */
    const lastView = () =>
      mockToolRegistry.registerAll.mock.lastCall?.[3] as {
        capabilities: (mcpReq: unknown) => unknown;
        era: string;
      };

    it('hands the same view to the tool and resource registries', async () => {
      await createMcpServerInstance({ ...deps, era: 'legacy' });
      expect(mockResourceRegistry.registerAll.mock.lastCall?.[3]).toBe(lastView());
    });

    it('reads the connection capabilities through a legacy instance, not a snapshot', async () => {
      // Bound once per registerAll, but evaluated per call — an `initialize`
      // that lands after registration still has to be visible to the view.
      const server = await createMcpServerInstance({ ...deps, era: 'legacy' });
      const legacyView = lastView();

      expect(legacyView.capabilities(undefined)).toBeUndefined();

      vi.spyOn(server.server, 'getClientCapabilities').mockReturnValue({
        elicitation: { form: {} },
      });
      expect(legacyView.capabilities(undefined)).toEqual({ elicitation: { form: {} } });
    });

    it('ignores an envelope capabilities key on a legacy instance', async () => {
      const server = await createMcpServerInstance({ ...deps, era: 'legacy' });
      vi.spyOn(server.server, 'getClientCapabilities').mockReturnValue({});

      expect(
        lastView().capabilities({
          envelope: { 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } },
        }),
      ).toEqual({});
    });

    it('reads the request envelope on a modern instance, never the instance', async () => {
      const server = await createMcpServerInstance({ ...deps, era: 'modern' });
      const instance = vi
        .spyOn(server.server, 'getClientCapabilities')
        .mockReturnValue({ roots: {} });
      const modernView = lastView();

      expect(
        modernView.capabilities({
          envelope: { 'io.modelcontextprotocol/clientCapabilities': { sampling: {} } },
        }),
      ).toEqual({ sampling: {} });
      expect(
        modernView.capabilities({ envelope: { 'io.modelcontextprotocol/clientCapabilities': {} } }),
      ).toEqual({});
      expect(instance).not.toHaveBeenCalled();
    });
  });

  it('should call PromptRegistry.registerAll', async () => {
    await createMcpServerInstance(deps);
    expect(mockPromptRegistry.registerAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['tool', () => mockToolRegistry],
    ['resource', () => mockResourceRegistry],
    ['prompt', () => mockPromptRegistry],
  ] as const)('should rethrow and log when %s registration fails', async (kind, registry) => {
    const regError = new Error(`${kind} registration failed`);
    registry().registerAll.mockRejectedValue(regError);

    await expect(createMcpServerInstance(deps)).rejects.toBe(regError);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to register MCP capabilities',
      regError,
      expect.any(Object),
    );
  });

  it('should handle non-Error throws during registration', async () => {
    mockToolRegistry.registerAll.mockRejectedValue('string error');

    await expect(createMcpServerInstance(deps)).rejects.toBe('string error');
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to register MCP capabilities',
      expect.objectContaining({ message: 'string error' }),
      expect.any(Object),
    );
  });

  // -------------------------------------------------------------------------
  // Declared capabilities
  // -------------------------------------------------------------------------

  describe('declared capabilities', () => {
    it('advertises logging, subscribable resources, and list-changed for every primitive', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerCapabilities()).toMatchObject({
        logging: {},
        resources: { listChanged: true, subscribe: true },
        tools: { listChanged: true },
        prompts: { listChanged: true },
      });
    });

    it('advertises no tasks capability', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerCapabilities()).not.toHaveProperty('tasks');
    });

    it('forwards declared extensions into server capabilities', async () => {
      const client = await connect(
        await createMcpServerInstance({ ...deps, extensions: { 'io.example/thing': {} } }),
      );

      expect(client.getServerCapabilities()?.extensions).toEqual({ 'io.example/thing': {} });
    });
  });

  // -------------------------------------------------------------------------
  // Resource subscriptions (#354)
  // -------------------------------------------------------------------------

  describe('resource subscriptions (#354)', () => {
    /** A bare server carrying only the subscribe capability under test. */
    function subscribableServer(name: string): {
      server: McpServer;
      subscriptions: ResourceSubscriptionRegistry;
    } {
      const server = new McpServer(
        { name, version: '0.0.0' },
        { capabilities: { resources: { listChanged: true, subscribe: true } } },
      );
      return { server, subscriptions: installResourceSubscriptions(server) };
    }

    it('answers resources/subscribe and resources/unsubscribe with an empty result', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      await expect(client.subscribeResource({ uri: 'items://1' })).resolves.toEqual({});
      await expect(client.unsubscribeResource({ uri: 'items://1' })).resolves.toEqual({});
    });

    it('tracks exactly the subscribed URIs in the returned registry', async () => {
      const { server, subscriptions } = subscribableServer('subs');
      const client = await connect(server);

      await client.subscribeResource({ uri: 'items://1' });
      await client.subscribeResource({ uri: 'items://2' });

      expect(subscriptions.has('items://1')).toBe(true);
      expect(subscriptions.has('items://2')).toBe(true);
      expect(subscriptions.has('items://3')).toBe(false);
      expect(subscriptions.size).toBe(2);

      await client.unsubscribeResource({ uri: 'items://1' });

      expect(subscriptions.has('items://1')).toBe(false);
      expect(subscriptions.has('items://2')).toBe(true);
      expect(subscriptions.size).toBe(1);
    });

    it('treats a repeat subscribe and an unknown unsubscribe as no-op successes', async () => {
      const { server, subscriptions } = subscribableServer('subs-idempotent');
      const client = await connect(server);

      await client.subscribeResource({ uri: 'items://1' });
      await expect(client.subscribeResource({ uri: 'items://1' })).resolves.toEqual({});
      expect(subscriptions.size).toBe(1);

      await expect(client.unsubscribeResource({ uri: 'items://never' })).resolves.toEqual({});
      expect(subscriptions.size).toBe(1);
      expect(subscriptions.has('items://1')).toBe(true);
    });

    it('scopes the subscription set to one McpServer instance', async () => {
      const first = subscribableServer('subs-a');
      const second = subscribableServer('subs-b');
      const firstClient = await connect(first.server);
      await connect(second.server);

      await firstClient.subscribeResource({ uri: 'items://1' });

      expect(first.subscriptions.has('items://1')).toBe(true);
      expect(second.subscriptions.has('items://1')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // SDK diagnostics and OpenTelemetry instrumentation
  // -------------------------------------------------------------------------

  describe('SDK diagnostics', () => {
    it('formats mixed debug arguments and gives each diagnostic its own context', () => {
      sdkLogger.debug?.('Dropped', 2, new Error('disconnected'), null);
      sdkLogger.debug?.('Cause', {
        get message() {
          throw new Error('unreadable detail');
        },
      });

      const context = expect.objectContaining({
        operation: 'McpSdkDiagnostic',
        requestId: expect.any(String),
      });
      expect(logger.debug).toHaveBeenNthCalledWith(1, 'Dropped 2 disconnected null', context);
      expect(logger.debug).toHaveBeenNthCalledWith(2, 'Cause [Unreadable]', context);
      const [first, second] = vi.mocked(logger.debug).mock.calls;
      expect(first?.[1]?.requestId).not.toBe(second?.[1]?.requestId);
    });

    it('carries plain object and array arguments on structured detail instead of "undefined"', () => {
      sdkLogger.warn?.('Dropped notification', { method: 'notifications/foo', apiKey: 'secret' });
      sdkLogger.debug?.({ step: 1 }, ['a', 'b']);

      expect(logger.warning).toHaveBeenCalledWith(
        'Dropped notification',
        expect.objectContaining({
          operation: 'McpSdkDiagnostic',
          extra: { detail: { method: 'notifications/foo', apiKey: 'secret' } },
        }),
      );
      expect(logger.debug).toHaveBeenCalledWith(
        'MCP SDK diagnostic',
        expect.objectContaining({
          operation: 'McpSdkDiagnostic',
          extra: { detail: [{ step: 1 }, ['a', 'b']] },
        }),
      );
    });

    it('reaches the framework logger as a warning, never the console', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const server = await createMcpServerInstance(deps);

        // The SDK validates every registered name and warns on one outside the MCP format.
        server.registerTool('bad name!', { description: 'Probe.' }, () => ({ content: [] }));

        expect(logger.warning).toHaveBeenCalledWith(
          expect.stringContaining('Tool name validation warning for "bad name!"'),
          expect.objectContaining({ operation: 'McpSdkDiagnostic', requestId: expect.any(String) }),
        );
        expect(consoleWarn).not.toHaveBeenCalled();
      } finally {
        consoleWarn.mockRestore();
      }
    });
  });

  describe('openTelemetry option', () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [sdkSpanProcessor, new SimpleSpanProcessor({ exporter })],
    });

    /** Names of the finished spans the MCP SDK recorded under its server scope. */
    const sdkSpanNames = () =>
      exporter
        .getFinishedSpans()
        .filter((span) => span.instrumentationScope.name === '@modelcontextprotocol/server')
        .map((span) => span.name);

    beforeEach(() => {
      exporter.reset();
      trace.setGlobalTracerProvider(provider);
    });

    afterEach(() => {
      trace.disable();
    });

    afterAll(async () => {
      await provider.shutdown();
    });

    it('records the SDK server span for each request when set', async () => {
      const client = await connect(await createMcpServerInstance({ ...deps, openTelemetry: true }));

      await client.ping();

      expect(sdkSpanNames()).toEqual(expect.arrayContaining(['initialize', 'ping']));
    });

    it('delivers the original resource URI but exports only the safe URI on the SDK span', async () => {
      const server = await createMcpServerInstance({ ...deps, openTelemetry: true });
      const uri = 'https://user:password@example.org/item?token=private#part';
      server.registerResource('item', uri, {}, (requested) => ({
        contents: [{ uri: requested.href, text: 'item' }],
      }));
      const client = await connect(server);
      const result = await client.readResource({ uri });
      expect(result.contents).toEqual([{ uri, text: 'item' }]);

      await provider.forceFlush();
      const read = exporter
        .getFinishedSpans()
        .find(
          (span) =>
            span.instrumentationScope.name === '@modelcontextprotocol/server' &&
            span.name === 'resources/read',
        );
      expect(read?.attributes['mcp.resource.uri']).toBe('https://example.org/item');
      expect(read?.attributes).not.toHaveProperty('mcp.resource.uri_length');
    });

    it('records no SDK spans when unset', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      await client.ping();

      expect(sdkSpanNames()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Server identity and instructions
  // -------------------------------------------------------------------------

  describe('instructions option (#91)', () => {
    it('threads instructions into the initialize result when provided', async () => {
      const client = await connect(
        await createMcpServerInstance({
          ...deps,
          instructions: 'Use shortcut alpha for the most common case.',
        }),
      );

      expect(client.getInstructions()).toBe('Use shortcut alpha for the most common case.');
    });

    it('omits instructions when the option is unset', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getInstructions()).toBeUndefined();
    });

    it('does not pass through an empty string (falsy guard)', async () => {
      const client = await connect(await createMcpServerInstance({ ...deps, instructions: '' }));

      expect(client.getInstructions()).toBeUndefined();
    });
  });

  describe('server identity fields (#213)', () => {
    it('forwards title to serverInfo when provided', async () => {
      const client = await connect(await createMcpServerInstance({ ...deps, title: 'My Server' }));

      expect(client.getServerVersion()?.title).toBe('My Server');
    });

    it('omits title from serverInfo when not provided', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerVersion()).not.toHaveProperty('title');
    });

    it('forwards websiteUrl to serverInfo when provided', async () => {
      const client = await connect(
        await createMcpServerInstance({
          ...deps,
          websiteUrl: 'https://github.com/owner/my-server',
        }),
      );

      expect(client.getServerVersion()?.websiteUrl).toBe('https://github.com/owner/my-server');
    });

    it('omits websiteUrl from serverInfo when not provided', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerVersion()).not.toHaveProperty('websiteUrl');
    });

    it('forwards description to serverInfo when provided', async () => {
      const client = await connect(
        await createMcpServerInstance({ ...deps, description: 'My server description.' }),
      );

      expect(client.getServerVersion()?.description).toBe('My server description.');
    });

    it('omits description from serverInfo when not provided', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerVersion()).not.toHaveProperty('description');
    });

    it('forwards icons to serverInfo when provided', async () => {
      const icons = [{ src: 'https://example.com/icon.png', mimeType: 'image/png' }];
      const client = await connect(await createMcpServerInstance({ ...deps, icons }));

      expect(client.getServerVersion()?.icons).toEqual(icons);
    });

    it('omits icons from serverInfo when not provided', async () => {
      const client = await connect(await createMcpServerInstance(deps));

      expect(client.getServerVersion()).not.toHaveProperty('icons');
    });

    it('always includes name and version in serverInfo', async () => {
      const client = await connect(
        await createMcpServerInstance({ ...deps, title: 'T', websiteUrl: 'https://x.com' }),
      );

      expect(client.getServerVersion()).toMatchObject({
        name: 'test-server',
        version: '1.0.0',
      });
    });
  });
});
