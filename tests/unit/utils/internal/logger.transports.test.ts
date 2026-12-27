/**
 * @fileoverview Unit tests for the output targets the logger builds per
 * environment and transport. In stdio mode stdout carries the JSON-RPC stream,
 * so no environment may point a log target at it; colored pretty output is for
 * an HTTP server in development only. Each case reads the `transport.targets`
 * the logger hands to pino.
 * @module tests/unit/utils/internal/logger.transports
 */
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockConfig, pinoFactory, streamSym, stream, instance } = vi.hoisted(() => {
  const streamSym = Symbol('stream');
  const errorListeners: Array<(err: unknown) => void> = [];
  const stream = {
    worker: {},
    end: vi.fn(),
    on(event: string, listener: (err: unknown) => void) {
      if (event === 'error') errorListeners.push(listener);
      return stream;
    },
    listenerCount(event: string) {
      return event === 'error' ? errorListeners.length : 0;
    },
    emit(event: string, err: unknown) {
      if (event !== 'error') return false;
      if (errorListeners.length === 0) throw err;
      for (const listener of errorListeners) listener(err);
      return true;
    },
    removeAllListeners() {
      errorListeners.length = 0;
    },
  };
  const instance = {
    [streamSym]: stream,
    debug: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    flush: vi.fn((cb: (err?: Error) => void) => cb()),
    info: vi.fn(),
    level: 'info',
    warn: vi.fn(),
  };
  return {
    instance,
    streamSym,
    stream,
    mockConfig: {
      environment: 'development',
      logRateLimitThreshold: 0,
      logRateLimitWindowMs: 60_000,
      logsPath: undefined as string | undefined,
      mcpServerVersion: '1.0.0-test',
    },
    pinoFactory: vi.fn((_options: unknown) => instance),
  };
});

vi.mock('pino', () => {
  const pino = Object.assign(pinoFactory, {
    symbols: { streamSym },
    stdSerializers: { err: (err: Error) => ({ message: err.message }) },
  });
  return { default: pino };
});

vi.mock('@/config/index.js', () => ({ config: mockConfig }));

interface Target {
  level: string;
  options: Record<string, unknown>;
  target: string;
}

/**
 * The target for stdout (1) or stderr (2): the sink beside the logger, by
 * absolute path because pino's worker loads it, with the logger's 2 s drain window.
 */
const stdioTarget = (fd: 1 | 2): Target => ({
  level: 'debug',
  target: resolve(process.cwd(), 'src/utils/internal/stdioLogSink.ts'),
  options: { drainTimeoutMs: 2_000, fd },
});

/** The stderr target every non-pretty, non-test configuration writes to. */
const STDERR_TARGET = stdioTarget(2);

/** Initializes a fresh logger and returns the transport targets it gave pino. */
async function targetsFor(environment: string, transportType: 'stdio' | 'http'): Promise<Target[]> {
  mockConfig.environment = environment;
  vi.resetModules();
  const { Logger } = await import('@/utils/internal/logger.js');
  const logger = Logger.getInstance();
  await logger.initialize('info', transportType);
  await logger.close();

  const options = pinoFactory.mock.calls[0]?.[0] as { transport: { targets: Target[] } };
  return options.transport.targets;
}

beforeEach(() => {
  vi.clearAllMocks();
  stream.removeAllListeners();
  stream.end.mockReset();
  instance.flush.mockImplementation((cb: (err?: Error) => void) => cb());
  vi.stubEnv('IS_SERVERLESS', '');
  vi.stubEnv('NO_COLOR', '');
  vi.stubEnv('FORCE_COLOR', '');
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('node:module');
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('logger output targets', () => {
  it('ends the worker transport after flushing the final records', async () => {
    await targetsFor('production', 'stdio');
    const created = pinoFactory.mock.results[0]?.value;
    expect(created.flush).toHaveBeenCalledOnce();
    expect(stream.end).toHaveBeenCalledOnce();
    expect(created.flush).toHaveBeenCalledBefore(stream.end);
  });

  it('ends the worker transport once when flush times out and ignores a late callback', async () => {
    vi.useFakeTimers();
    try {
      let lateCallback: (() => void) | undefined;
      instance.flush.mockImplementationOnce((cb: (err?: Error) => void) => {
        lateCallback = () => cb();
      });
      mockConfig.environment = 'production';
      vi.resetModules();
      const { Logger } = await import('@/utils/internal/logger.js');
      const logger = Logger.getInstance();
      await logger.initialize('info', 'stdio');

      const closing = logger.close();
      await vi.advanceTimersByTimeAsync(2_000);
      await closing;

      expect(stream.end).toHaveBeenCalledOnce();
      lateCallback?.();
      expect(stream.end).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches stream error events emitted while ending the worker transport', async () => {
    stream.end.mockImplementationOnce(() => {
      stream.emit('error', new Error('end() failed'));
    });

    await expect(targetsFor('production', 'stdio')).resolves.toEqual([STDERR_TARGET]);
    expect(stream.end).toHaveBeenCalledOnce();
  });

  it('writes stdio-mode records to stderr alone in development', async () => {
    expect(await targetsFor('development', 'stdio')).toEqual([STDERR_TARGET]);
  });

  it('writes colored pretty output for an HTTP server in development', async () => {
    const targets = await targetsFor('development', 'http');

    expect(targets).toHaveLength(1);
    expect(targets[0]?.target).toContain('pino-pretty');
    expect(targets[0]?.options).toMatchObject({ colorize: true });
  });

  it('writes plain stdout for an HTTP server in development without pino-pretty', async () => {
    vi.doMock('node:module', () => ({
      createRequire: () => ({
        resolve() {
          throw new Error("Cannot find module 'pino-pretty'");
        },
      }),
    }));

    expect(await targetsFor('development', 'http')).toEqual([stdioTarget(1)]);
  });

  it('writes stderr through pino/file when the sink module is not on disk, as in a bundled server', async () => {
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs')>()),
      existsSync: () => false,
    }));

    expect(await targetsFor('production', 'stdio')).toEqual([
      { level: 'debug', target: 'pino/file', options: { destination: 2 } },
    ]);
  });

  it.each([
    ['NO_COLOR', '1'],
    ['FORCE_COLOR', '0'],
  ])('writes plain stderr for an HTTP server in development when %s=%s', async (name, value) => {
    vi.stubEnv(name, value);

    expect(await targetsFor('development', 'http')).toEqual([STDERR_TARGET]);
  });

  it.each(['stdio', 'http'] as const)(
    'writes %s-mode records to stderr in production',
    async (transport) => {
      expect(await targetsFor('production', transport)).toEqual([STDERR_TARGET]);
    },
  );
});
