/**
 * @fileoverview A warning for a limit that is refusing work, held to one line a minute, since a limit
 * once reached can refuse every call that follows.
 * @module src/utils/internal/refusalLog
 */
import { logger } from '@/utils/internal/logger.js';
import { type RequestContext, withExtra } from '@/utils/internal/requestContext.js';

/** Shortest time between two lines. */
const LOG_INTERVAL_MS = 60_000;

/** One limit's refusals. Each instance keeps its own count and its own minute. */
export class RefusalLog {
  readonly #message: string;
  readonly #now: () => number;
  #lastLoggedAt = Number.NEGATIVE_INFINITY;
  #refusedCount = 0;

  /**
   * @param message - The line to log.
   * @param now - The clock, in epoch milliseconds.
   */
  constructor(message: string, now: () => number = () => Date.now()) {
    this.#message = message;
    this.#now = now;
  }

  /**
   * Counts a refusal, and logs it unless a line went out within the last minute. The line carries
   * `cap` and the refusals since the one before it, in the context of the call refused last.
   */
  record(cap: number, context: RequestContext): void {
    this.#refusedCount += 1;
    const now = this.#now();
    if (now - this.#lastLoggedAt < LOG_INTERVAL_MS) return;
    logger.warning(this.#message, withExtra(context, { cap, refusedCount: this.#refusedCount }));
    this.#lastLoggedAt = now;
    this.#refusedCount = 0;
  }
}
