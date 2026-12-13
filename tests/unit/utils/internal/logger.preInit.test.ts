/**
 * @fileoverview Unit tests for records logged before the logger has sinks.
 * Service composition — and a consumer's `setup()` hook with it — runs ahead of
 * `logger.initialize`, so these records are held and replayed rather than
 * dropped. Each case resets the module registry to get a never-initialized
 * singleton, which is the only state where the buffer is live.
 * @module tests/unit/utils/internal/logger.preInit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Logger as LoggerClass } from '@/utils/internal/logger.js';

type PinoSpy = {
  debug: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  fatal: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
};

vi.mock('pino', () => {
  const instance = {
    debug: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    flush: vi.fn((cb: (err?: Error) => void) => cb()),
    info: vi.fn(),
    level: 'debug',
    warn: vi.fn(),
  };
  const pino = vi.fn(() => instance) as unknown as {
    (): typeof instance;
    stdSerializers: { err: (err: Error) => unknown };
  };
  pino.stdSerializers = { err: (err: Error) => ({ message: err.message }) };
  return { default: pino };
});

const { configReads, configValues } = vi.hoisted(() => ({
  /** Every config field the logger read, in order. */
  configReads: [] as PropertyKey[],
  configValues: {
    environment: 'testing',
    logRateLimitThreshold: 0, // Rate limiting off: the replay asserts on every record.
    logRateLimitWindowMs: 60_000,
    logsPath: undefined,
    mcpServerVersion: '1.0.0-test',
  },
}));

vi.mock('@/config/index.js', () => ({
  config: new Proxy(configValues, {
    get(target, prop, receiver) {
      configReads.push(prop);
      return Reflect.get(target, prop, receiver);
    },
  }),
}));

/**
 * A never-initialized logger plus the pino instance it will write into. The
 * mock factory keeps one instance across module resets, so its call record is
 * cleared here rather than shared between cases.
 */
async function freshLogger(): Promise<{ logger: LoggerClass; pino: PinoSpy }> {
  vi.resetModules();
  const pinoFactory = (await import('pino')).default as unknown as () => PinoSpy;
  const pino = pinoFactory();
  for (const level of ['debug', 'error', 'fatal', 'info', 'warn'] as const) {
    pino[level].mockClear();
  }
  const { Logger } = await import('@/utils/internal/logger.js');
  return { logger: Logger.getInstance(), pino };
}

/** Messages the mock pino received at `level`, in order. */
function messagesAt(pino: PinoSpy, level: keyof PinoSpy): string[] {
  return pino[level].mock.calls.map((call) => String(call[1]));
}

let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  vi.resetModules();
});

describe('records logged before initialize', () => {
  it('reach the sink once it exists', async () => {
    const { logger, pino } = await freshLogger();

    logger.info('Scheduling refresh');
    logger.warning('Could not schedule refresh; serving with fallback');
    expect(pino.info).not.toHaveBeenCalled();

    await logger.initialize('info');

    expect(messagesAt(pino, 'info')).toEqual([
      'Logger initialized. MCP level: info.',
      'Scheduling refresh',
    ]);
    expect(messagesAt(pino, 'warn')).toEqual(['Could not schedule refresh; serving with fallback']);
  });

  it('carry their context and error through the replay', async () => {
    const { logger, pino } = await freshLogger();
    const failure = new Error('mirror unreachable');

    logger.error('Mirror refresh failed', failure, {
      operation: 'MirrorRefresh',
      requestId: 'req-1',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    await logger.initialize('info');

    expect(pino.error).toHaveBeenCalledTimes(1);
    const [payload, message] = pino.error.mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toBe('Mirror refresh failed');
    expect(payload.operation).toBe('MirrorRefresh');
    expect(payload.requestId).toBe('req-1');
    expect(payload.err).toBe(failure);
  });

  it('are filtered against the level the logger is initialized with', async () => {
    const { logger, pino } = await freshLogger();

    logger.debug('Verbose boot detail');
    await logger.initialize('info');

    expect(messagesAt(pino, 'debug')).toEqual([]);
  });

  it('are emitted when the initialized level admits them', async () => {
    const { logger, pino } = await freshLogger();

    logger.debug('Verbose boot detail');
    await logger.initialize('debug');

    expect(messagesAt(pino, 'debug')).toEqual(['Verbose boot detail']);
  });

  it('report how many were lost once the buffer is full', async () => {
    const { logger, pino } = await freshLogger();

    // 253 records against a 250-record buffer: the last three have nowhere to go.
    for (let index = 0; index < 253; index++) logger.info(`Boot step ${index}`);

    await logger.initialize('info');

    const infos = messagesAt(pino, 'info');
    expect(infos).toContain('Boot step 249');
    expect(infos).not.toContain('Boot step 250');
    expect(messagesAt(pino, 'warn')).toEqual([
      'Dropped 3 record(s) logged before initialization — the pre-init buffer holds 250.',
    ]);
  });

  it('go to stderr when the process ends before the logger starts', async () => {
    const { logger, pino } = await freshLogger();

    logger.warning('Could not schedule refresh; serving with fallback');
    logger.error('Boot aborted', new Error('config invalid'));
    logger.drainPendingToStderr();

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toBe(
      '[pre-init warning] Could not schedule refresh; serving with fallback\n' +
        '[pre-init error] Boot aborted — config invalid\n',
    );

    // Drained records are gone: initializing later must not replay them twice.
    await logger.initialize('info');
    expect(messagesAt(pino, 'warn')).toEqual([]);
    expect(messagesAt(pino, 'info')).toEqual(['Logger initialized. MCP level: info.']);
  });

  it('drain an error whose message cannot be read as [Unreadable], without throwing', async () => {
    const { logger } = await freshLogger();
    const unreadable = Object.defineProperty(new Error('hidden'), 'message', {
      get() {
        throw new Error('message getter threw');
      },
    });

    logger.error('Boot aborted', unreadable);

    expect(() => logger.drainPendingToStderr()).not.toThrow();
    expect(String(stderr.mock.calls[0]?.[0])).toBe(
      '[pre-init error] Boot aborted — [Unreadable]\n',
    );
  });

  it('drain a function-shaped Error, which has no message the walk writes, without throwing', async () => {
    const { logger } = await freshLogger();
    const shaped = Object.setPrototypeOf(function shaped() {}, Error.prototype) as Error;

    logger.warning('Retrying config load');
    logger.error('Boot aborted', shaped);

    expect(() => logger.drainPendingToStderr()).not.toThrow();
    expect(String(stderr.mock.calls[0]?.[0])).toBe(
      '[pre-init warning] Retrying config load\n[pre-init error] Boot aborted\n',
    );
  });

  it('reports overflow once on a failed boot and clears the dropped count before replay', async () => {
    const { logger, pino } = await freshLogger();
    for (let index = 0; index < 252; index++) logger.info(`Step ${index}`);
    logger.drainPendingToStderr();
    logger.drainPendingToStderr();
    expect(stderr).toHaveBeenCalledOnce();
    const lines = String(stderr.mock.calls[0]?.[0]).trimEnd().split('\n');
    expect(lines).toHaveLength(251);
    expect(lines.slice(-2)).toEqual([
      '[pre-init info] Step 249',
      '[pre-init] 2 further record(s) dropped — buffer holds 250.',
    ]);
    await logger.initialize('info');
    expect(messagesAt(pino, 'warn')).toEqual([]);
    expect(messagesAt(pino, 'info')).toEqual(['Logger initialized. MCP level: info.']);
  });

  it('drain nothing when no record was held', async () => {
    const { logger } = await freshLogger();

    logger.drainPendingToStderr();

    expect(stderr).not.toHaveBeenCalled();
  });

  it('pass the level check at every level until the level is known', async () => {
    const { logger } = await freshLogger();
    const levels = [
      'debug',
      'info',
      'notice',
      'warning',
      'error',
      'crit',
      'alert',
      'emerg',
    ] as const;

    expect(levels.filter((level) => !logger.isLevelEnabled(level))).toEqual([]);

    await logger.initialize('warning');

    expect(levels.filter((level) => !logger.isLevelEnabled(level))).toEqual([
      'debug',
      'info',
      'notice',
    ]);
  });

  it('are written by a logger whose module read no config when it loaded (#746)', async () => {
    configReads.length = 0;

    const { logger, pino } = await freshLogger();

    // Loading the module must not parse config: a bad framework variable would
    // otherwise throw at import, before createApp() can report it.
    expect(configReads).toEqual([]);
    logger.info('Boot step');
    await logger.initialize('info');
    expect(messagesAt(pino, 'info')).toContain('Boot step');
  });

  it('carry the configured environment and version on every line', async () => {
    const { logger } = await freshLogger();
    const pinoFactory = (await import('pino')).default as unknown as ReturnType<typeof vi.fn>;
    pinoFactory.mockClear();

    await logger.initialize('info');

    expect(pinoFactory.mock.calls[0]?.[0]).toMatchObject({
      base: { env: 'testing', version: '1.0.0-test' },
    });
  });

  it('are rate limited by the threshold and window config holds at initialize', async () => {
    const { logger, pino } = await freshLogger();
    // Set after the module loaded and before initialize: the limiter must take these.
    configValues.logRateLimitThreshold = 2;
    configValues.logRateLimitWindowMs = 1_000;
    try {
      await logger.initialize('info');
      for (let index = 0; index < 5; index++) logger.info('Repeated line');

      expect(messagesAt(pino, 'info').filter((message) => message === 'Repeated line')).toEqual([
        'Repeated line',
        'Repeated line',
      ]);
      await logger.close();
      expect(messagesAt(pino, 'warn')).toEqual([
        'Suppressed 3 occurrences of "info:Repeated line" — rate limit is 2 per 1000ms.',
      ]);
    } finally {
      configValues.logRateLimitThreshold = 0;
      configValues.logRateLimitWindowMs = 60_000;
    }
  });

  it('are dropped rather than buffered after the logger has been closed', async () => {
    const { logger, pino } = await freshLogger();

    await logger.initialize('info');
    await logger.close();
    logger.info('Logged after shutdown');
    pino.info.mockClear();

    await logger.initialize('info');

    expect(messagesAt(pino, 'info')).toEqual(['Logger initialized. MCP level: info.']);
  });
});
