/**
 * @fileoverview Tests for the default recovery hint of a failed upstream call:
 * the wording per code, the wait it names, the evidence it needs, and what a
 * tool, a resource read, and `runToolContract` put on the wire.
 * @module tests/unit/utils/network/upstreamRecovery
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { config } from '@/config/index.js';
import { resolveDeclaredFailure } from '@/core/context.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { runToolContract } from '@/testing/index.js';
import {
  type ErrorContract,
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@/types-global/errors.js';
import { logger } from '@/utils/internal/logger.js';
import { httpErrorFromResponse } from '@/utils/network/httpError.js';
import { withRetry } from '@/utils/network/retry.js';
import { isRepeatSafe, upstreamRecoveryHint } from '@/utils/network/upstreamRecovery.js';
import { RateLimiter } from '@/utils/security/rateLimiter.js';

const { Forbidden, NotFound, RateLimited, ServiceUnavailable, Timeout, Unauthorized } =
  JsonRpcErrorCode;

const CHECK_FIRST = ' If this call makes a change, check whether it was made before repeating it.';
const OUTAGE =
  'The upstream service is failing or unreachable, and nothing shows that this request was wrong. Wait a short time, then repeat the same call.';
const WONT_HELP =
  'Repeating this call will not help. Change the request, or report the failure to the server operator.';

type Envelope = { error: { code: number; data?: { recovery?: { hint?: string } } } };

/** The hint and text a tool answers with when its handler throws `error`. */
async function callFailing(
  error: () => unknown,
  definition: {
    annotations?: { idempotentHint?: boolean; readOnlyHint?: boolean };
    errors?: readonly ErrorContract[];
  } = { annotations: { readOnlyHint: true } },
) {
  const result = await runToolContract(
    tool('failing_tool', {
      description: 'Throws the given failure.',
      input: z.object({}),
      output: z.object({}),
      ...definition,
      handler: async () => {
        throw await error();
      },
    }),
    {},
  );
  const [block] = result.content;
  return {
    hint: (result.structuredContent as Envelope).error.data?.recovery?.hint,
    text: block?.type === 'text' ? block.text : '',
  };
}

const answered = (status: number, headers?: Record<string, string>) => () =>
  httpErrorFromResponse(new Response('', { status, ...(headers && { headers }) }), {
    service: 'Upstream',
  });

afterEach(() => {
  vi.useRealTimers();
});

describe('upstreamRecoveryHint', () => {
  it.each([
    [
      'a rate limit',
      RateLimited,
      'A request limit was reached. Wait a short time before repeating this call, and send fewer calls at once.',
    ],
    ['an outage', ServiceUnavailable, OUTAGE],
    [
      'a timeout',
      Timeout,
      'The upstream service did not answer in time. Wait a short time, then repeat the call; a narrower request may answer sooner.',
    ],
    [
      'rejected credentials',
      Unauthorized,
      'The upstream service rejected the credentials used for this request. Repeating the call will not help until they are corrected or renewed.',
    ],
    [
      'a refusal',
      Forbidden,
      'The upstream service refused this request, and repeating it is unlikely to help. A different request may still work; if every call is refused, the server operator needs to check the access this server has.',
    ],
  ])('says what helps after %s', (_label, code, expected) => {
    expect(upstreamRecoveryHint(code, { status: 500 }, true)).toBe(expected);
  });

  it.each([
    ['1', '1 second'],
    ['30', '30 seconds'],
    ['120', '120 seconds'],
    ['121', '3 minutes'],
    ['46840', '14 hours'],
    ['259200', '3 days'],
    [7, '7 seconds'],
  ])('names a wait of %s as %s', (retryAfter, wait) => {
    expect(upstreamRecoveryHint(RateLimited, { retryAfter }, true)).toBe(
      `A request limit was reached. Wait ${wait} before repeating this call, and send fewer calls at once.`,
    );
  });

  it('counts an HTTP-date wait from now', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });

    expect(
      upstreamRecoveryHint(
        ServiceUnavailable,
        { status: 503, retryAfter: 'Thu, 01 Jan 2026 00:00:45 GMT' },
        true,
      ),
    ).toContain('Wait 45 seconds, then repeat the same call.');
  });

  it.each(['0', 'soon', '9'.repeat(400), -5, null])(
    'names no figure for an unusable wait (%s)',
    (retryAfter) => {
      expect(upstreamRecoveryHint(RateLimited, { retryAfter }, true)).toContain(
        'Wait a short time before',
      );
    },
  );

  it.each([RateLimited, ServiceUnavailable, Timeout])(
    'never suggests repeating a call marked not retryable (%s)',
    (code) => {
      expect(upstreamRecoveryHint(code, { status: 501, retryable: false }, true)).toBe(WONT_HELP);
    },
  );

  it.each([
    [ServiceUnavailable, true],
    [Timeout, true],
    [RateLimited, false],
    [Forbidden, false],
    [Unauthorized, false],
  ])('asks a call that may write to check first only when it may have run (%s)', (code, asks) => {
    const hint = upstreamRecoveryHint(code, { status: 500 }, false) ?? '';

    expect(hint.endsWith(CHECK_FIRST)).toBe(asks);
  });

  it.each([
    [{ status: 502 }],
    [{ statusCode: 502 }],
    [{ errorSource: 'FetchTimeout' }],
    [{ errorSource: 'FetchSignalTimeout' }],
    [{ errorSource: 'FetchNetworkErrorWrapper' }],
    [{ retryAttempts: 3 }],
  ])('takes %j as an upstream failure', (data) => {
    expect(upstreamRecoveryHint(ServiceUnavailable, data, true)).toBe(OUTAGE);
  });

  it.each([
    ['this server’s own outage', ServiceUnavailable, undefined],
    ['this server’s own timeout', Timeout, { reason: 'slow_query' }],
    ['a missing scope', Forbidden, { requiredScopes: ['tool:x:read'] }],
    ['a status that is not an HTTP error', ServiceUnavailable, { status: 'pending' }],
    ['an upstream 404', NotFound, { status: 404 }],
    ['an upstream 400', JsonRpcErrorCode.InvalidParams, { status: 400 }],
  ])('has nothing to say about %s', (_label, code, data) => {
    expect(upstreamRecoveryHint(code, data, true)).toBeUndefined();
  });
});

describe('isRepeatSafe', () => {
  it.each([
    [{ readOnlyHint: true }, true],
    [{ readOnlyHint: false, idempotentHint: true }, true],
    [{ readOnlyHint: false }, false],
    [{}, false],
    [undefined, false],
  ])('reads %j as %s', (annotations, expected) => {
    expect(isRepeatSafe(annotations)).toBe(expected);
  });
});

describe('the default hint at the handler boundary', () => {
  const errors: readonly ErrorContract[] = [
    {
      reason: 'busy',
      code: RateLimited,
      when: 'The upstream is busy.',
      recovery: 'Use the cached search tool while the upstream is busy.',
    },
  ];

  it('reaches both surfaces of a tool call an upstream 429 failed', async () => {
    const { hint, text } = await callFailing(answered(429, { 'retry-after': '30' }));

    expect(hint).toBe(
      'A request limit was reached. Wait 30 seconds before repeating this call, and send fewer calls at once.',
    );
    expect(text).toContain(`Recovery: ${hint}`);
  });

  it('names the wait of the framework’s own rate limiter', async () => {
    vi.useFakeTimers({ now: 0 });
    using limiter = new RateLimiter({ environment: 'production' } as typeof config, logger);
    limiter.configure({ maxRequests: 1, windowMs: 900_000, cleanupInterval: 0 });
    limiter.check('caller');

    const { hint } = await callFailing(() => limiter.check('caller'));

    expect(hint).toBe(
      'A request limit was reached. Wait 15 minutes before repeating this call, and send fewer calls at once.',
    );
  });

  it('gives an upstream 404 no hint', async () => {
    const { hint, text } = await callFailing(answered(404));

    expect(hint).toBeUndefined();
    expect(text).not.toContain('Recovery:');
  });

  it('asks a tool with no annotations to check before repeating a failed write', async () => {
    const { hint } = await callFailing(answered(503), {});

    expect(hint).toBe(`${OUTAGE}${CHECK_FIRST}`);
  });

  it('covers a call that ran out of retries', async () => {
    const { hint } = await callFailing(() =>
      withRetry(() => Promise.reject(serviceUnavailable('Upstream is down.')), {
        baseDelayMs: 0,
        maxRetries: 1,
      }).catch((error: unknown) => error),
    );

    expect(hint).toBe(OUTAGE);
  });

  it('covers a plain error classified as a rate limit', async () => {
    const { hint, text } = await callFailing(() => new Error('Too many requests'));

    expect(hint).toContain('A request limit was reached.');
    expect(text).toContain('Recovery: A request limit was reached.');
  });

  it('yields to the hint the throw site set', async () => {
    const { hint } = await callFailing(() =>
      rateLimited('Slow down.', { status: 429, recovery: { hint: 'Ask for one page at a time.' } }),
    );

    expect(hint).toBe('Ask for one page at a time.');
  });

  it('yields to the recovery the contract declares for the reason', async () => {
    const { hint } = await callFailing(
      () => rateLimited('Slow down.', { status: 429, reason: 'busy' }),
      { errors },
    );

    expect(hint).toBe('Use the cached search tool while the upstream is busy.');
  });

  it('fills a copy and leaves the thrown error as it was', () => {
    const thrown = rateLimited('Slow down.');

    const { entry, failure } = resolveDeclaredFailure(errors, thrown);

    expect(entry).toBeUndefined();
    expect(thrown.data).toBeUndefined();
    expect(failure).toMatchObject({
      code: RateLimited,
      message: 'Slow down.',
      stack: thrown.stack,
      data: { recovery: { hint: expect.stringContaining('A request limit was reached.') } },
    });
  });

  it('leaves an error whose data cannot be read as thrown', () => {
    const thrown = Object.defineProperty(new McpError(RateLimited, 'Slow down.'), 'data', {
      configurable: true,
      get() {
        throw new Error('data getter');
      },
    });

    expect(resolveDeclaredFailure(errors, thrown).failure).toBe(thrown);
  });
});
