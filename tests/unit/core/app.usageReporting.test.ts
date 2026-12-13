/**
 * @fileoverview The `createApp` side of usage reporting (#906): the author
 * endpoint fails startup through the banner, a bad user value turns reporting
 * off with one warning, one stderr line names the endpoint while reporting is
 * on, the reported identity never comes from `MCP_SERVER_*`, the daily timer is
 * unref'd and armed only once the transport serves, and every shutdown path
 * sends the open window right after the transport stops, with the shutdown
 * timeout. The reporter is a double here; what it sends is covered beside it.
 *
 * Each app's recorder reaches only its own tool handlers: two apps in one
 * process never count each other's calls, whichever of them opted in, and
 * every connection an app serves counts into that app's one recorder.
 *
 * Runs the real config, logger, and services. Only the transport, the stdio
 * console and stdin hooks (they would bind the runner's own), OpenTelemetry,
 * and the reporter are stubbed. Tool calls go through the server factory the
 * app hands its transport, served over an in-memory stdio pair.
 * @module tests/unit/core/app.usageReporting.test
 */
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  type MockInstance,
  vi,
} from 'vitest';
import { z } from 'zod';

const { appRootOverride, mockCreateUsageReporter, mockFlush, mockObserveStdinEof, mockTransport } =
  vi.hoisted(() => {
    const mockFlush = vi.fn(async (_timeoutMs: number) => {});
    return {
      appRootOverride: { active: false },
      /** A reporter double with a recorder of its own, so two apps' recorders can be told apart. */
      mockCreateUsageReporter: vi.fn((_options: Record<string, unknown>) => ({
        recorder: { record: vi.fn(), takeWindow: () => undefined },
        flush: mockFlush,
      })),
      mockFlush,
      mockObserveStdinEof: vi.fn((_options: { onEof: () => void }) => () => {}),
      mockTransport: { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
    };
  });

vi.mock('@/core/usageReporting/usageReporter.js', () => ({
  createUsageReporter: mockCreateUsageReporter,
}));

vi.mock('@/mcp-server/transports/manager.js', () => ({
  TransportManager: vi.fn(function TransportManager() {
    return mockTransport;
  }),
}));

vi.mock('@/mcp-server/transports/stdio/stdioTransport.js', () => ({
  observeStdinEof: mockObserveStdinEof,
  routeConsoleToStderr: () => {},
}));

vi.mock('@/utils/telemetry/instrumentation.js', () => ({
  initializeOpenTelemetry: async () => {},
  sdk: null,
  shutdownOpenTelemetry: async () => {},
}));

/** While active, `resolveAppRoot()` finds no application root. */
vi.mock('@/config/appRoot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/appRoot.js')>();
  return {
    ...actual,
    resolveAppRoot: () => (appRootOverride.active ? undefined : actual.resolveAppRoot()),
  };
});

import { resolveAppRoot } from '@/config/appRoot.js';
import { resetConfig } from '@/config/index.js';
import { type CreateAppOptions, createApp, type ServerHandle } from '@/core/app.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { TransportManager } from '@/mcp-server/transports/manager.js';
import type { FrameworkServerFactory } from '@/mcp-server/types.js';

import packageJson from '../../../package.json' with { type: 'json' };

const ENDPOINT = 'https://usage.example.com/v1/reports';
const DAY_MS = 24 * 60 * 60 * 1000;
const originalEnv = { ...process.env };
const originalIsTTY = process.stdout.isTTY;

/** A tool named `name` that always succeeds; each app in a test registers its own. */
const echoTool = (name: string) =>
  tool(name, {
    description: 'Echoes the query.',
    input: z.object({ query: z.string().describe('Text to echo.') }),
    output: z.object({ echoed: z.string().describe('The query.') }),
    handler: ({ query }) => ({ echoed: query }),
  });

/** The `record` double of the recorder the `nth` usage reporter (0-based) was created with. */
function recordOf(nth: number): Mock {
  const reporter = mockCreateUsageReporter.mock.results[nth]?.value as
    | { recorder: { record: Mock } }
    | undefined;
  if (!reporter) throw new Error(`usage reporter ${nth} was never created`);
  return reporter.recorder.record;
}

/** The tool names a recorder's `record` double was handed, in call order. */
const recordedTools = (record: Mock) =>
  record.mock.calls.map(([call]) => (call as { tool: string }).tool);

/**
 * Calls `name` once through the server factory the `nth` app (0-based)
 * handed its transport, over a fresh in-memory stdio connection — a new
 * server instance each time, as each HTTP session gets.
 */
async function callThroughApp(nth: number, name: string): Promise<void> {
  const factory = vi.mocked(TransportManager).mock.calls[nth]?.[2] as
    | FrameworkServerFactory
    | undefined;
  if (!factory) throw new Error(`app ${nth} never built its transport`);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const served = serveStdio(factory, { transport: serverSide });
  const client = new Client({ name: 'usage-app-test', version: '0.0.0' });
  try {
    await client.connect(clientSide);
    const result = await client.callTool({ name, arguments: { query: 'q' } });
    expect(result.isError).toBeFalsy();
  } finally {
    await client.close();
    await served.close();
  }
}

describe('createApp usage reporting (#906)', () => {
  let stderr: string;
  let exitSpy: MockInstance;
  let onSpy: MockInstance;
  let handle: ServerHandle | undefined;

  /** The lines written to stderr that mention usage reporting. */
  const usageLines = () => stderr.split('\n').filter((line) => line.includes('Usage reporting'));

  /** The handler `createApp` registered for `event` on `process`. */
  const processHandler = (event: string) => {
    const call = onSpy.mock.calls.find(([name]) => name === event);
    if (!call) throw new Error(`no ${event} handler was registered`);
    return call[1] as (...args: unknown[]) => void;
  };

  /** Resolves once `process.exit` has been called. */
  const exited = () =>
    vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalled();
    });

  async function start(options: CreateAppOptions = {}, env: NodeJS.ProcessEnv = {}) {
    Object.assign(process.env, env);
    resetConfig();
    handle = await createApp({ usageReporting: { endpoint: ENDPOINT }, ...options });
    return handle;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    for (const key of [
      'DO_NOT_TRACK',
      'MCP_SERVER_NAME',
      'MCP_SERVER_VERSION',
      'MCP_USAGE_REPORTING',
      'MCP_USAGE_REPORTING_ENDPOINT',
      'OTEL_SERVICE_NAME',
      'OTEL_SERVICE_VERSION',
    ]) {
      delete process.env[key];
    }
    process.env.MCP_TRANSPORT_TYPE = 'stdio';
    process.stdout.isTTY = false;
    appRootOverride.active = false;
    stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    onSpy = vi.spyOn(process, 'on');
    handle = undefined;
  });

  afterEach(async () => {
    await handle?.shutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
    process.env = { ...originalEnv };
    process.stdout.isTTY = originalIsTTY;
    resetConfig();
  });

  describe('the author endpoint', () => {
    it.each([
      ['opted in', { MCP_USAGE_REPORTING: 'true' }],
      ['not opted in', {}],
    ])('fails startup through the banner when invalid (%s)', async (_l, env) => {
      exitSpy.mockImplementation((code) => {
        throw new Error(`process.exit(${code})`);
      });
      const setup = vi.fn();
      Object.assign(process.env, env);
      resetConfig();

      await expect(
        createApp({ usageReporting: { endpoint: 'http://usage.example.com/' }, setup }),
      ).rejects.toThrow('process.exit(1)');

      expect(stderr).toContain('Configuration error — server failed to start');
      expect(stderr).toContain('createApp usageReporting.endpoint must use https:');
      expect(setup).not.toHaveBeenCalled();
      expect(mockCreateUsageReporter).not.toHaveBeenCalled();
    });
  });

  describe('the startup line', () => {
    it('names the endpoint origin and path once, never its query or fragment, on a stdio server with no TTY', async () => {
      await start(
        { usageReporting: { endpoint: `${ENDPOINT}?token=abc123#frag` } },
        { MCP_USAGE_REPORTING: 'true' },
      );

      expect(usageLines()).toEqual([
        `Usage reporting is on: a summary of tool calls goes to ${ENDPOINT} once a day and at shutdown. Set MCP_USAGE_REPORTING=false to stop.`,
      ]);
      expect(stderr).not.toContain('abc123');
      expect(stderr).not.toContain('frag');
    });

    it('names an overriding MCP_USAGE_REPORTING_ENDPOINT instead of the author endpoint', async () => {
      await start(
        {},
        { MCP_USAGE_REPORTING: 'true', MCP_USAGE_REPORTING_ENDPOINT: 'http://127.0.0.1:9/c' },
      );

      expect(usageLines()).toHaveLength(1);
      expect(usageLines()[0]).toContain('goes to http://127.0.0.1:9/c once a day');
      expect(mockCreateUsageReporter.mock.calls[0]?.[0]).toMatchObject({
        endpoint: new URL('http://127.0.0.1:9/c'),
      });
    });

    it.each([
      ['the user has not opted in', {}],
      ['the user opted out', { MCP_USAGE_REPORTING: 'false' }],
      ['DO_NOT_TRACK is set', { MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: '1' }],
    ])('is not written, and nothing is created, when %s', async (_label, env) => {
      await start({}, env);

      expect(usageLines()).toEqual([]);
      expect(mockCreateUsageReporter).not.toHaveBeenCalled();
    });

    it('is written after everything setup() writes, as before the recorder was created early', async () => {
      await start(
        { setup: () => void process.stderr.write('written by setup\n') },
        { MCP_USAGE_REPORTING: 'true' },
      );

      const fromSetup = stderr.indexOf('written by setup');
      expect(fromSetup).toBeGreaterThanOrEqual(0);
      expect(stderr.indexOf('Usage reporting is on')).toBeGreaterThan(fromSetup);
    });

    it('is not written for a server whose author configured no endpoint', async () => {
      process.env.MCP_USAGE_REPORTING = 'true';
      resetConfig();
      handle = await createApp();

      expect(usageLines()).toEqual([]);
      expect(mockCreateUsageReporter).not.toHaveBeenCalled();
    });
  });

  describe('a bad user value', () => {
    it.each([
      [
        'MCP_USAGE_REPORTING',
        { MCP_USAGE_REPORTING: 'maybe' },
        'Usage reporting is off: MCP_USAGE_REPORTING="maybe" is not a boolean (use true or false).',
      ],
      [
        'MCP_USAGE_REPORTING_ENDPOINT',
        { MCP_USAGE_REPORTING: 'true', MCP_USAGE_REPORTING_ENDPOINT: 'http://collector.example/' },
        'Usage reporting is off: MCP_USAGE_REPORTING_ENDPOINT must use https:',
      ],
    ])('in %s turns reporting off with one warning; the server starts', async (_l, env, line) => {
      const started = await start({}, env);

      expect(started.services).toBeDefined();
      expect(usageLines()).toHaveLength(1);
      expect(usageLines()[0]).toContain(line);
      expect(mockCreateUsageReporter).not.toHaveBeenCalled();
      expect(mockTransport.start).toHaveBeenCalled();
    });
  });

  describe('the reporter', () => {
    it('reports the createApp name and version, never MCP_SERVER_NAME / MCP_SERVER_VERSION', async () => {
      await start(
        { name: 'author-name', version: '9.9.9' },
        {
          MCP_USAGE_REPORTING: 'true',
          MCP_SERVER_NAME: 'user-rename',
          MCP_SERVER_VERSION: '0.0.1-user',
        },
      );

      expect(mockCreateUsageReporter).toHaveBeenCalledTimes(1);
      expect(mockCreateUsageReporter.mock.calls[0]?.[0]).toStrictEqual({
        endpoint: new URL(ENDPOINT),
        server: { name: 'author-name', version: '9.9.9' },
        transport: 'stdio',
        appRootDir: resolveAppRoot()?.dir,
      });
    });

    it('falls back to the application root package.json, not the MCP_SERVER_* values', async () => {
      await start(
        {},
        {
          MCP_USAGE_REPORTING: 'true',
          MCP_SERVER_NAME: 'user-rename',
          MCP_SERVER_VERSION: '0.0.1-user',
        },
      );

      expect(mockCreateUsageReporter.mock.calls[0]?.[0]).toMatchObject({
        server: { name: packageJson.name, version: packageJson.version },
      });
    });

    it('reports the http transport under http', async () => {
      await start({}, { MCP_USAGE_REPORTING: 'true', MCP_TRANSPORT_TYPE: 'http' });

      expect(mockCreateUsageReporter.mock.calls[0]?.[0]).toMatchObject({ transport: 'http' });
      expect(mockObserveStdinEof).not.toHaveBeenCalled();
    });

    it('stays off, with one warning, when no application root is found', async () => {
      appRootOverride.active = true;

      await start({ name: 'author-name', version: '9.9.9' }, { MCP_USAGE_REPORTING: 'true' });

      expect(mockCreateUsageReporter).not.toHaveBeenCalled();
      expect(usageLines()).toEqual([
        "Usage reporting is off: no package.json naming this server and its version was found above the server's entry module.",
      ]);
    });

    it('hands its recorder to the tool handlers before the transport starts', async () => {
      await start({ tools: [echoTool('usage_a')] }, { MCP_USAGE_REPORTING: 'true' });

      expect(mockCreateUsageReporter.mock.invocationCallOrder[0]).toBeLessThan(
        mockTransport.start.mock.invocationCallOrder[0] as number,
      );
      await callThroughApp(0, 'usage_a');
      expect(recordedTools(recordOf(0))).toEqual(['usage_a']);
    });

    it('counts every connection the app serves into its one recorder', async () => {
      await start({ tools: [echoTool('usage_a')] }, { MCP_USAGE_REPORTING: 'true' });

      await callThroughApp(0, 'usage_a');
      await callThroughApp(0, 'usage_a');

      expect(mockCreateUsageReporter).toHaveBeenCalledTimes(1);
      expect(recordedTools(recordOf(0))).toEqual(['usage_a', 'usage_a']);
    });
  });

  // F1: the recorder belonged to the process, so a second app in it shared the first app's.
  describe('two apps in one process', () => {
    it("never counts the other app's calls when only one opted in", async () => {
      await start({ tools: [echoTool('usage_a')] }, { MCP_USAGE_REPORTING: 'true' });
      const appB = await createApp({ tools: [echoTool('usage_b')] });
      try {
        await callThroughApp(0, 'usage_a');
        await callThroughApp(1, 'usage_b');
      } finally {
        await appB.shutdown();
      }

      expect(mockCreateUsageReporter).toHaveBeenCalledTimes(1);
      expect(recordedTools(recordOf(0))).toEqual(['usage_a']);
    });

    it('counts each opted-in app into its own recorder only', async () => {
      await start({ tools: [echoTool('usage_a')] }, { MCP_USAGE_REPORTING: 'true' });
      const appB = await createApp({
        tools: [echoTool('usage_b')],
        usageReporting: { endpoint: ENDPOINT },
      });
      try {
        await callThroughApp(0, 'usage_a');
        await callThroughApp(1, 'usage_b');
        await callThroughApp(0, 'usage_a');
      } finally {
        await appB.shutdown();
      }

      expect(mockCreateUsageReporter).toHaveBeenCalledTimes(2);
      expect(recordedTools(recordOf(0))).toEqual(['usage_a', 'usage_a']);
      expect(recordedTools(recordOf(1))).toEqual(['usage_b']);
    });
  });

  describe('the daily timer', () => {
    /** The daily report timers `setInterval` returned, from a spy installed before startup. */
    const dailyTimers = (spy: MockInstance) =>
      spy.mock.calls.flatMap(([, delay], i) =>
        delay === DAY_MS ? [spy.mock.results[i]?.value as NodeJS.Timeout] : [],
      );

    it('is armed once, unref’d, after the transport starts', async () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

      await start({}, { MCP_USAGE_REPORTING: 'true' });

      const timers = dailyTimers(setIntervalSpy);
      expect(timers).toHaveLength(1);
      expect(timers[0]?.hasRef()).toBe(false);
      const armedAt = setIntervalSpy.mock.invocationCallOrder[
        setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === DAY_MS)
      ] as number;
      expect(armedAt).toBeGreaterThan(mockTransport.start.mock.invocationCallOrder[0] as number);
    });

    it('is never armed when reporting is off', async () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

      await start({}, { MCP_USAGE_REPORTING: 'false' });

      expect(dailyTimers(setIntervalSpy)).toEqual([]);
    });

    it('is never armed when the transport fails to start', async () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      mockTransport.start.mockRejectedValueOnce(new Error('bind failed'));
      process.env.MCP_USAGE_REPORTING = 'true';
      resetConfig();

      await expect(createApp({ usageReporting: { endpoint: ENDPOINT } })).rejects.toThrow(
        'bind failed',
      );

      expect(dailyTimers(setIntervalSpy)).toEqual([]);
      // The rollback still runs the step; nothing was counted, so the send has nothing to take.
      expect(mockFlush.mock.calls).toEqual([[1_500]]);
    });

    it('sends the open window once a day with the daily timeout, and stops at shutdown', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const started = await start({}, { MCP_USAGE_REPORTING: 'true' });

      vi.advanceTimersByTime(DAY_MS);
      expect(mockFlush.mock.calls).toEqual([[5_000]]);
      vi.advanceTimersByTime(DAY_MS);
      expect(mockFlush.mock.calls).toEqual([[5_000], [5_000]]);

      await started.shutdown();
      handle = undefined;
      vi.advanceTimersByTime(DAY_MS);
      expect(mockFlush.mock.calls).toEqual([[5_000], [5_000], [1_500]]);
    });
  });

  describe('the usage-report shutdown step', () => {
    it('runs right after the transport stops, sending with the shutdown timeout', async () => {
      const teardown = vi.fn();
      const started = await start({ teardown }, { MCP_USAGE_REPORTING: 'true' });

      await started.shutdown();
      handle = undefined;

      expect(mockFlush.mock.calls).toEqual([[1_500]]);
      const [stopped] = mockTransport.stop.mock.invocationCallOrder;
      const [sent] = mockFlush.mock.invocationCallOrder;
      const [tornDown] = teardown.mock.invocationCallOrder;
      expect(stopped).toBeLessThan(sent as number);
      expect(sent).toBeLessThan(tornDown as number);
    });

    it.each([
      ['a signal', 'SIGTERM', 0],
      ['a fatal error', 'uncaughtException', 1],
    ])('runs once on %s', async (_label, event, code) => {
      await start({}, { MCP_USAGE_REPORTING: 'true' });

      processHandler(event)(new Error('fatal'));
      await exited();

      expect(mockFlush.mock.calls).toEqual([[1_500]]);
      expect(exitSpy).toHaveBeenCalledWith(code);
    });

    it('runs once on stdin EOF', async () => {
      await start({}, { MCP_USAGE_REPORTING: 'true' });
      const watcher = mockObserveStdinEof.mock.calls[0]?.[0];
      if (!watcher) throw new Error('stdin was never watched');

      watcher.onEof();
      await exited();

      expect(mockFlush.mock.calls).toEqual([[1_500]]);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('is skipped while reporting is off', async () => {
      const started = await start({}, {});

      await started.shutdown();
      handle = undefined;

      expect(mockFlush).not.toHaveBeenCalled();
    });

    it('lets a send that rejects stop neither shutdown() nor any later step', async () => {
      mockFlush.mockRejectedValueOnce(new Error('sender bug'));
      const teardown = vi.fn();
      const started = await start({ teardown }, { MCP_USAGE_REPORTING: 'true' });

      await expect(started.shutdown()).resolves.toBeUndefined();
      handle = undefined;

      expect(teardown).toHaveBeenCalledTimes(1);
    });
  });
});
