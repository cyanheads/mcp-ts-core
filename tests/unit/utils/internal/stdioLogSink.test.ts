/**
 * @fileoverview Unit tests for the stdout and stderr sink, on real descriptors:
 * a file, a pipe whose reader is gone, a full pipe with and without a reader,
 * and a descriptor no write succeeds on. Whatever the descriptor does, `end()`
 * has to be followed by `'close'`, and never from inside `end()`: pino's
 * transport worker counts its targets while it ends them, and the main thread
 * blocks until the worker is done.
 * @module tests/unit/utils/internal/stdioLogSink
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import stdioLogSink from '@/utils/internal/stdioLogSink.js';

const DRAIN_TIMEOUT_MS = 2_000;
const SINK_MODULE = resolve(process.cwd(), 'src/utils/internal/stdioLogSink.ts');

type Sink = ReturnType<typeof stdioLogSink>;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-stdio-sink-'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** One turn of the real event loop, whatever the fake clock says. */
const nextTurn = () => new Promise<void>((settle) => setImmediate(settle));

/** Only the timers the sink and its destination arm; I/O and `setImmediate` stay real. */
const useFakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

/**
 * Whether an ending sink has a write waiting for room in a full pipe. Two
 * timers are pending only then: the drain window and the wait itself.
 */
const writeWaits = () => vi.getTimerCount() === 2;

const untilWriteWaits = async () => {
  while (!writeWaits()) await nextTurn();
};

/**
 * A pipe with both ends open and non-blocking, the state Node leaves fd 2 in
 * once anything has touched `process.stderr`.
 */
function openPipe(): { readFd: number; writeFd: number } {
  const path = join(dir, 'pipe');
  execFileSync('mkfifo', [path]);
  const readFd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  return { readFd, writeFd: openSync(path, constants.O_WRONLY | constants.O_NONBLOCK) };
}

/** Everything the pipe holds right now. */
function readAvailable(readFd: number): string {
  const buffer = Buffer.alloc(64 * 1024);
  let text = '';
  for (;;) {
    try {
      const length = readSync(readFd, buffer);
      if (length === 0) return text;
      text += buffer.toString('utf8', 0, length);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EAGAIN') return text;
      throw err;
    }
  }
}

/** Ends the sink and records, in order, when `end()` returned and when `'close'` came. */
function endRecorded(sink: Sink): string[] {
  const events: string[] = [];
  sink.on('close', () => events.push('close'));
  sink.end();
  events.push('end() returned');
  return events;
}

/** `count` numbered lines of about 1 KB each. */
const numberedLines = (count: number) =>
  Array.from({ length: count }, (_, i) => `${i} ${'x'.repeat(1_000)}\n`);

const lineNumbers = (text: string) =>
  text
    .trimEnd()
    .split('\n')
    .map((line) => Number(line.split(' ', 1)[0]));

/** A sink and the destination pino built for it, so a test can wait on that destination's events. */
function sinkWithDestination(fd: number) {
  const build = vi.spyOn(pino, 'destination');
  const sink = stdioLogSink({ drainTimeoutMs: DRAIN_TIMEOUT_MS, fd });
  return {
    destination: build.mock.results[0]?.value as ReturnType<typeof pino.destination>,
    sink,
  };
}

describe('stdioLogSink', () => {
  it('writes the queued lines in order, then closes', async () => {
    const path = join(dir, 'out.log');
    const sink = stdioLogSink({ drainTimeoutMs: DRAIN_TIMEOUT_MS, fd: openSync(path, 'a') });
    for (const line of numberedLines(500)) sink.write(line);

    const events = endRecorded(sink);
    await once(sink, 'close');

    expect(events).toEqual(['end() returned', 'close']);
    expect(lineNumbers(readFileSync(path, 'utf8'))).toEqual(
      Array.from({ length: 500 }, (_, i) => i),
    );
  });

  it('closes when nothing was ever written', async () => {
    const path = join(dir, 'out.log');
    const sink = stdioLogSink({ drainTimeoutMs: DRAIN_TIMEOUT_MS, fd: openSync(path, 'a') });

    const events = endRecorded(sink);
    await once(sink, 'close');

    expect(events).toEqual(['end() returned', 'close']);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it.each([
    [
      'EPIPE',
      'the reader is gone',
      () => {
        const { readFd, writeFd } = openPipe();
        closeSync(readFd);
        return writeFd;
      },
    ],
    [
      'EBADF',
      'the descriptor is not open for writing',
      () => {
        const path = join(dir, 'read-only');
        writeFileSync(path, '');
        return openSync(path, 'r');
      },
    ],
  ])('stops writing after %s because %s, and still closes', async (code, _why, openFd) => {
    const fd = openFd();
    const { destination, sink } = sinkWithDestination(fd);
    const failure = once(destination, 'error');
    sink.write('lost\n');
    expect((await failure)[0]).toMatchObject({ code });

    const written = vi.spyOn(destination, 'write');
    sink.write('dropped\n');
    expect(written).not.toHaveBeenCalled();

    const events = endRecorded(sink);
    await once(sink, 'close');
    expect(events).toEqual(['end() returned', 'close']);
    closeSync(fd);
  });

  it('closes when a write fails after end()', async () => {
    const { readFd, writeFd } = openPipe();
    closeSync(readFd);
    const sink = stdioLogSink({ drainTimeoutMs: DRAIN_TIMEOUT_MS, fd: writeFd });
    useFakeTimeouts(); // The clock never moves, so the drain window cannot be what closes it.
    sink.write('lost\n');

    const events = endRecorded(sink);
    await once(sink, 'close');

    expect(events).toEqual(['end() returned', 'close']);
    closeSync(writeFd);
  });

  it('closes when the drain window ends if nothing reads a full pipe', async () => {
    const { readFd, writeFd } = openPipe();
    useFakeTimeouts();
    const { destination, sink } = sinkWithDestination(writeFd);
    for (const line of numberedLines(500)) sink.write(line);

    const events = endRecorded(sink);
    await untilWriteWaits();
    vi.advanceTimersByTime(DRAIN_TIMEOUT_MS - 1);
    await untilWriteWaits();
    expect(events).toEqual(['end() returned']);

    // The waiting write is due at the same instant, and the closed sink leaves it.
    const written = vi.spyOn(destination, 'write');
    vi.advanceTimersByTime(1);
    await once(sink, 'close');
    expect(events).toEqual(['end() returned', 'close']);
    expect(written).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    closeSync(readFd);
    closeSync(writeFd);
  });

  it('leaves a full pipe alone when a write comes back after the drain window ended', async () => {
    const { readFd, writeFd } = openPipe();
    useFakeTimeouts();
    const { destination, sink } = sinkWithDestination(writeFd);
    for (const line of numberedLines(500)) sink.write(line);

    const events = endRecorded(sink);
    await untilWriteWaits();
    const cameBack = once(destination, 'error');
    // Sends the waiting write, then ends the window before that write can come back.
    vi.advanceTimersByTime(DRAIN_TIMEOUT_MS);
    await once(sink, 'close');
    expect((await cameBack)[0]).toMatchObject({ code: 'EAGAIN' });

    expect(events).toEqual(['end() returned', 'close']);
    expect(vi.getTimerCount()).toBe(0);
    closeSync(readFd);
    closeSync(writeFd);
  });

  // 4 MB is over 60 fills of a 64 KB pipe, so a wait of 100 ms on each would outlast the window.
  it('delivers every line inside the drain window to a reader that empties the pipe each time it fills', async () => {
    const { readFd, writeFd } = openPipe();
    useFakeTimeouts();
    const sink = stdioLogSink({ drainTimeoutMs: DRAIN_TIMEOUT_MS, fd: writeFd });
    for (const line of numberedLines(4_000)) sink.write(line);

    const events = endRecorded(sink);
    let received = '';
    while (!events.includes('close')) {
      if (writeWaits()) {
        received += readAvailable(readFd);
        vi.advanceTimersToNextTimer();
      }
      await nextTurn();
    }
    received += readAvailable(readFd);

    expect(lineNumbers(received)).toEqual(Array.from({ length: 4_000 }, (_, i) => i));
    closeSync(readFd);
  });

  it('loads by path in pino’s transport worker and closes with it', async () => {
    const path = join(dir, 'out.log');
    const transport = pino.transport({
      targets: [
        {
          level: 'debug',
          target: SINK_MODULE,
          options: { drainTimeoutMs: DRAIN_TIMEOUT_MS, fd: openSync(path, 'a') },
        },
      ],
    });
    const log = pino({ level: 'debug' }, transport);
    log.debug('first');
    log.info('second');
    await once(transport, 'ready');
    transport.end();
    await once(transport, 'close');

    // Missing from thread-stream's types.
    expect(Reflect.get(transport, 'writableErrored')).toBeNull();
    const messages = readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect(messages).toEqual(['first', 'second']);
  });
});
