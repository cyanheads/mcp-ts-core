/**
 * @fileoverview pino transport target for stdout and stderr. The logger hands
 * its path to pino, whose transport worker loads it, so it imports nothing
 * through the `@/` alias: that resolves in the build, not in a worker running
 * the TypeScript source.
 * @module src/utils/internal/stdioLogSink
 */
import { EventEmitter } from 'node:events';
import pino from 'pino';

/**
 * How soon a write the pipe had no room for is tried again once the sink is
 * ending. The destination's own wait is 100 ms: in a 2 s drain window it would
 * refill the pipe 20 times at most, however fast the reader empties it, and
 * drop the rest of a longer queue.
 */
const DRAIN_RETRY_MS = 1;

/** What the logger passes to the sink through pino. */
export interface StdioLogSinkOptions {
  /** How long `end()` waits for the reader to take the records still queued. */
  drainTimeoutMs: number;
  /** The file descriptor to write: 1 for stdout, 2 for stderr. */
  fd: number;
}

/** The part of a stream pino's transport worker uses on each of its targets. */
interface StdioLogSink extends EventEmitter {
  end(): void;
  write(line: string): void;
}

/**
 * Builds the sink. It emits `'close'` after every `end()`: once the queued
 * records are written, when a write fails, or when `drainTimeoutMs` is up.
 * pino's worker waits for that event from each of its targets, and the main
 * thread blocks on the worker for up to 10 seconds. `pino/file` never emits it
 * for a pipe whose reader is gone (pino turns the destination's `end` into a
 * no-op on `EPIPE`) or never reads (the last write stays pending).
 *
 * A failed write stops this sink alone. The worker's other targets keep
 * writing, and nothing reaches the main thread as a stream error.
 */
export default function stdioLogSink({ drainTimeoutMs, fd }: StdioLogSinkOptions): StdioLogSink {
  const sink = new EventEmitter();
  let ending = false;
  let failed = false;
  let closed = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const destination = pino.destination({
    dest: fd,
    sync: false,
    // Until the sink ends, a full pipe is the destination's to wait out.
    retryEAGAIN: () => !ending,
  });

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(drainTimer);
    clearTimeout(retryTimer);
    // Deferred, because the worker is still counting its targets while it ends them.
    setImmediate(() => sink.emit('close'));
  };

  const retry = () => {
    retryTimer = undefined;
    destination.write(''); // Resumes the pending write; `flush()` does nothing at `minLength` 0.
  };

  destination.on('close', close);
  destination.on('error', (err: NodeJS.ErrnoException) => {
    if (closed) return;
    if (ending && (err.code === 'EAGAIN' || err.code === 'EBUSY')) {
      // pino re-emits an error it does not filter, so one failure can arrive twice.
      retryTimer ??= setTimeout(retry, DRAIN_RETRY_MS);
      return;
    }
    failed = true;
    if (ending) close();
  });

  return Object.assign(sink, {
    write(line: string) {
      if (!failed) destination.write(line);
    },
    end() {
      ending = true;
      if (failed) {
        close();
        return;
      }
      drainTimer = setTimeout(close, drainTimeoutMs);
      destination.end();
    },
  });
}
