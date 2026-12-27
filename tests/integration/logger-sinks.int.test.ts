/**
 * @fileoverview Black-box tests for the logger's sink wiring: which records
 * reach stderr and each file sink at a given level (#511), what happens when a
 * file sink cannot be opened (#497), and how the logger closes when nothing
 * reads stderr (#955). Every case runs a real subprocess, because the stderr
 * sink lives in pino's transport worker and writes fd 2 directly — nothing
 * in-process can observe it.
 * @module tests/integration/logger-sinks.int.test
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseLogLines, runStdioSession } from '../helpers/stdio-session.js';

const LOGGER_FIXTURE = resolve(process.cwd(), 'tests/fixtures/logger-levels.js');
const SERVER_FIXTURE = resolve(process.cwd(), 'tests/fixtures/stdio-log-server.js');
const CLOSE_FIXTURE = resolve(process.cwd(), 'tests/fixtures/logger-close-server.js');

/** Root ignores mode bits, so a permission-based case proves nothing there. */
const RUNNING_AS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const DEBUG_AT_START = 'fixture: debug at start level';
const DEBUG_AFTER_SET = 'fixture: debug after setLevel(debug)';
const INFO_AFTER_WARNING = 'fixture: info after setLevel(warning)';
const BARRIER = 'fixture: barrier';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // A mode-555 directory cannot be emptied until its write bit is back.
    if (existsSync(dir)) chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

function readMessages(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  return parseLogLines(readFileSync(filePath, 'utf8')).map((record) => String(record.msg));
}

function readRecords(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return [];
  return parseLogLines(readFileSync(filePath, 'utf8'));
}

/** What a logger-fixture run left behind once the barrier had settled. */
interface FixtureRun {
  code: number | null;
  stderr: string;
}

/**
 * Runs the logger fixture until `settled` holds for the output so far, then
 * closes stdin so the fixture closes its logger and exits.
 */
async function runLoggerFixture(
  env: Record<string, string>,
  settled: (stderr: string) => boolean,
): Promise<FixtureRun> {
  const child = spawn(process.execPath, [LOGGER_FIXTURE], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production', ...env },
  });
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((settle) => child.once('exit', settle));

  try {
    await expect.poll(() => settled(stderr), { timeout: 10_000, interval: 50 }).toBe(true);
    child.stdin.end();
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((settle) => setTimeout(() => settle('timeout'), 10_000)),
    ]);
    expect(code, `logger fixture did not exit:\n${stderr}`).not.toBe('timeout');
    return { code: code === 'timeout' ? null : code, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      process.kill(child.pid, 'SIGKILL');
    }
  }
}

describe('logger sink levels (#511)', () => {
  it('delivers debug records to stderr and combined.log when started at debug', async () => {
    const logsDir = makeTempDir('mcp-logger-debug-');
    const combined = join(logsDir, 'combined.log');

    const run = await runLoggerFixture(
      { FIXTURE_START_LEVEL: 'debug', LOGS_DIR: logsDir },
      (stderr) => stderr.includes(BARRIER) && readMessages(combined).includes(BARRIER),
    );

    expect(run.code).toBe(0);
    const stderrRecords = parseLogLines(run.stderr);
    expect(stderrRecords).toContainEqual(
      expect.objectContaining({ msg: DEBUG_AT_START, level: 20 }),
    );
    expect(readRecords(combined)).toContainEqual(
      expect.objectContaining({ msg: DEBUG_AT_START, level: 20 }),
    );
  });

  it('keeps level-20 records off stderr and combined.log at the default info level', async () => {
    const logsDir = makeTempDir('mcp-logger-info-');
    const combined = join(logsDir, 'combined.log');

    const run = await runLoggerFixture(
      { FIXTURE_START_LEVEL: 'info', LOGS_DIR: logsDir },
      (stderr) => stderr.includes(BARRIER) && readMessages(combined).includes(BARRIER),
    );

    expect(run.code).toBe(0);
    expect(run.stderr).not.toContain(DEBUG_AT_START);
    expect(readMessages(combined)).not.toContain(DEBUG_AT_START);
  });

  it('follows setLevel() on stderr and combined.log in both directions', async () => {
    const logsDir = makeTempDir('mcp-logger-setlevel-');
    const combined = join(logsDir, 'combined.log');

    const run = await runLoggerFixture(
      { FIXTURE_START_LEVEL: 'info', LOGS_DIR: logsDir },
      (stderr) => stderr.includes(BARRIER) && readMessages(combined).includes(BARRIER),
    );

    expect(run.code).toBe(0);
    // Raised to debug after an info start: the next debug record reaches both sinks.
    expect(run.stderr).toContain(DEBUG_AFTER_SET);
    expect(readMessages(combined)).toContain(DEBUG_AFTER_SET);
    // Lowered to warning: info records stop on both.
    expect(run.stderr).not.toContain(INFO_AFTER_WARNING);
    expect(readMessages(combined)).not.toContain(INFO_AFTER_WARNING);
  });

  it('keeps error.log at level 50 and above', async () => {
    const logsDir = makeTempDir('mcp-logger-errorlog-');
    const errorLog = join(logsDir, 'error.log');

    await runLoggerFixture(
      { FIXTURE_START_LEVEL: 'debug', LOGS_DIR: logsDir },
      (stderr) => stderr.includes(BARRIER) && readMessages(errorLog).includes(BARRIER),
    );

    const levels = readRecords(errorLog).map((record) => record.level as number);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.every((level) => level >= 50)).toBe(true);
  });
});

describe('unwritable file sinks (#497)', () => {
  /** The single warning naming every dropped file sink. */
  function droppedSinkWarnings(stderr: string): Array<Record<string, unknown>> {
    return parseLogLines(stderr).filter(
      (record) => record.level === 40 && String(record.msg).includes('File logging disabled'),
    );
  }

  it.skipIf(RUNNING_AS_ROOT)(
    'serves tools/call and exits 0 when LOGS_DIR is an existing read-only directory',
    async () => {
      const logsDir = makeTempDir('mcp-logger-ro-');
      chmodSync(logsDir, 0o555);

      const run = await runStdioSession({
        entry: SERVER_FIXTURE,
        env: { LOGS_DIR: logsDir, MCP_LOG_LEVEL: 'info', NODE_ENV: 'production' },
        requests: [
          { method: 'tools/call', params: { name: 'echo_logged', arguments: { message: 'hi' } } },
        ],
      });

      expect(run.responses[0]?.result).toMatchObject({ structuredContent: { message: 'hi' } });
      expect(run.stillAlive).toBe(false);
      expect(run.code).toBe(0);
      expect(run.stderr).toContain('echo_logged handler ran');

      const warnings = droppedSinkWarnings(run.stderr);
      expect(warnings).toHaveLength(1);
      for (const file of ['combined.log', 'error.log', 'interactions.log']) {
        expect(warnings[0]?.msg).toContain(join(logsDir, file));
      }
      expect(warnings[0]?.msg).toContain('EACCES');
    },
  );

  it('serves tools/call and exits 0 when LOGS_DIR sits under a file', async () => {
    const logsDir = '/dev/null/mcp-logger-test';

    const run = await runStdioSession({
      entry: SERVER_FIXTURE,
      env: { LOGS_DIR: logsDir, MCP_LOG_LEVEL: 'info', NODE_ENV: 'production' },
      requests: [
        { method: 'tools/call', params: { name: 'echo_logged', arguments: { message: 'hi' } } },
      ],
    });

    expect(run.responses[0]?.result).toMatchObject({ structuredContent: { message: 'hi' } });
    expect(run.stillAlive).toBe(false);
    expect(run.code).toBe(0);

    const warnings = droppedSinkWarnings(run.stderr);
    expect(warnings).toHaveLength(1);
    for (const file of ['combined.log', 'error.log', 'interactions.log']) {
      expect(warnings[0]?.msg).toContain(join(logsDir, file));
    }
    expect(warnings[0]?.msg).toContain('ENOTDIR');
  });

  it.skipIf(RUNNING_AS_ROOT)(
    'drops only a read-only error.log and keeps the other file sinks writing',
    async () => {
      const logsDir = makeTempDir('mcp-logger-ro-file-');
      const errorLog = join(logsDir, 'error.log');
      writeFileSync(errorLog, '');
      chmodSync(errorLog, 0o444);
      const combined = join(logsDir, 'combined.log');
      const interactions = join(logsDir, 'interactions.log');

      const run = await runLoggerFixture(
        { FIXTURE_START_LEVEL: 'info', LOGS_DIR: logsDir },
        (stderr) =>
          stderr.includes(BARRIER) &&
          readMessages(combined).includes(BARRIER) &&
          readRecords(interactions).some((r) => r.interactionName === 'fixture-interaction'),
      );

      expect(run.code).toBe(0);
      expect(readFileSync(errorLog, 'utf8')).toBe('');
      const warnings = droppedSinkWarnings(run.stderr);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.msg).toContain(errorLog);
      expect(warnings[0]?.msg).toContain('EACCES');
      expect(warnings[0]?.msg).not.toContain(combined);
      expect(warnings[0]?.msg).not.toContain(interactions);
    },
  );

  it('creates and writes all three files when the directory is writable', async () => {
    const logsDir = join(makeTempDir('mcp-logger-rw-'), 'nested', 'logs');
    const combined = join(logsDir, 'combined.log');
    const errorLog = join(logsDir, 'error.log');
    const interactions = join(logsDir, 'interactions.log');

    const run = await runLoggerFixture(
      { FIXTURE_START_LEVEL: 'info', LOGS_DIR: logsDir },
      (stderr) =>
        stderr.includes(BARRIER) &&
        readMessages(combined).includes(BARRIER) &&
        readMessages(errorLog).includes(BARRIER) &&
        readRecords(interactions).some((r) => r.interactionName === 'fixture-interaction'),
    );

    expect(run.code).toBe(0);
    expect(droppedSinkWarnings(run.stderr)).toHaveLength(0);
  });
});

describe('closing the logger whatever state stderr is in (#955)', () => {
  /**
   * What happens to the server's stderr: read throughout, its reader gone
   * before the records are logged, held open by a reader that never reads, or
   * a descriptor no write succeeds on.
   */
  type StderrState = 'read' | 'reader gone' | 'unread' | 'not writable';
  type Trigger = 'EOF' | 'SIGTERM' | 'SIGINT' | 'heartbeat' | 'process.exit()';

  /** What one server run left behind. */
  interface CloseRun {
    code: number | null;
    combined: string[];
    signal: NodeJS.Signals | null;
    stderr: string;
    /** How the logger's transport stream ended, as the fixture saw it on exit. */
    transport: unknown;
  }

  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  /** The numbers of the fixture's own records among `messages`, in the order written. */
  const recordNumbers = (messages: readonly string[]) =>
    messages.flatMap((message) => {
      const number = /^record (\d+) /.exec(message)?.[1];
      return number === undefined ? [] : [Number(number)];
    });

  /** The record numbers a complete, ordered run of `count` leaves. */
  const everyRecord = (count: number) => Array.from({ length: count }, (_, i) => i);

  /** Has the server log `count` records with stderr in `state`, then ends it with `trigger`. */
  async function runToExit(state: StderrState, trigger: Trigger, count: number): Promise<CloseRun> {
    const logsDir = makeTempDir('mcp-logger-close-');
    const readOnly = join(logsDir, 'read-only-stderr');
    writeFileSync(readOnly, '');
    const readOnlyFd = openSync(readOnly, 'r');
    const child = spawn(process.execPath, [CLOSE_FIXTURE], {
      stdio: ['pipe', 'pipe', state === 'not writable' ? readOnlyFd : 'pipe'],
      env: {
        ...process.env,
        LOGS_DIR: logsDir,
        MCP_LOG_LEVEL: 'info',
        MCP_TRANSPORT_TYPE: 'stdio',
        NODE_ENV: 'production',
        ...(trigger === 'heartbeat' && {
          MCP_HEARTBEAT_INTERVAL_MS: '60',
          MCP_HEARTBEAT_MISS_THRESHOLD: '2',
        }),
      },
    });
    closeSync(readOnlyFd);
    children.push(child);
    const { stderr: childStderr, stdin, stdout } = child;
    if (!stdin || !stdout) throw new Error('the server was spawned without stdio pipes');

    let stderr = '';
    if (state === 'read') {
      childStderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
    }

    let output = '';
    const waiting = new Map<number, () => void>();
    const answeredPings = new Set<unknown>();
    stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      for (const { id, method, ...message } of parseLogLines(output)) {
        // Only a response settles a request: the server's own heartbeat pings carry ids too.
        if ('result' in message) waiting.get(id as number)?.();
        // Alive while it waits for an answer, silent after, so the heartbeat ends no slow start.
        if (method !== 'ping' || waiting.size === 0 || answeredPings.has(id)) continue;
        answeredPings.add(id);
        stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`);
      }
    });
    const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    const drained = Promise.all([
      once(stdout, 'end'),
      ...(state === 'read' && childStderr ? [once(childStderr, 'end')] : []),
    ]);

    /** Writes `messages` in one chunk and waits for the answer to request `id`. */
    const send = async (id: number, ...messages: object[]) => {
      const answered = new Promise<void>((settle) => waiting.set(id, settle));
      stdin.write(messages.map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join(''));
      await Promise.race([
        answered,
        exited.then(([code]) => {
          throw new Error(`server exited (code ${code}) before answering request ${id}`);
        }),
      ]);
      waiting.delete(id);
    };

    await send(1, {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'logger-close', version: '0.0.0' },
      },
    });
    if (state === 'reader gone') childStderr?.destroy();
    await send(
      2,
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'log_records', arguments: { count } } },
    );

    if (trigger === 'EOF') stdin.end();
    else if (trigger === 'process.exit()') child.kill('SIGUSR2');
    else if (trigger !== 'heartbeat') child.kill(trigger);

    const [code, signal] = await exited;
    await drained;
    const lastLine = output.trimEnd().split('\n').at(-1) ?? '';
    return {
      code,
      combined: readMessages(join(logsDir, 'combined.log')),
      signal,
      stderr,
      transport: (JSON.parse(lastLine) as { transport: unknown }).transport,
    };
  }

  it.each([
    ['reader gone', 'EOF'],
    ['reader gone', 'SIGTERM'],
    ['reader gone', 'SIGINT'],
    ['reader gone', 'heartbeat'],
    ['unread', 'EOF'],
    ['unread', 'SIGTERM'],
    ['not writable', 'EOF'],
  ] as const)(
    'finishes the transport and keeps every combined.log record with stderr %s, on %s',
    async (state, trigger) => {
      const run = await runToExit(state, trigger, 2_000);

      expect(run.transport).toEqual({ errored: null, finished: true });
      expect({ code: run.code, signal: run.signal }).toEqual({ code: 0, signal: null });
      expect(recordNumbers(run.combined)).toEqual(everyRecord(2_000));
      expect(run.combined.at(-1)).toBe('Logger shutting down.');
    },
  );

  // `finished` is set a tick after the transport ends, and no tick follows an exit handler.
  it.each(['reader gone', 'unread'] as const)(
    'ends the transport without an error on process.exit() with stderr %s',
    async (state) => {
      const run = await runToExit(state, 'process.exit()', 2_000);

      expect(run.transport).toMatchObject({ errored: null });
      expect({ code: run.code, signal: run.signal }).toEqual({ code: 0, signal: null });
      expect(recordNumbers(run.combined)).toEqual(everyRecord(2_000));
    },
  );

  it('writes every record to stderr and combined.log, in order, for a reader that keeps reading', async () => {
    const run = await runToExit('read', 'EOF', 20_000);

    expect(run.transport).toEqual({ errored: null, finished: true });
    expect(run.code).toBe(0);
    const written = parseLogLines(run.stderr).map((record) => String(record.msg));
    expect(recordNumbers(written)).toEqual(everyRecord(20_000));
    expect(written.at(-1)).toBe('Logger shutting down.');
    expect(recordNumbers(run.combined)).toEqual(everyRecord(20_000));
    expect(run.combined.at(-1)).toBe('Logger shutting down.');
  });
});
