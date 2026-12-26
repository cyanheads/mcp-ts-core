/**
 * @fileoverview `Retry-After` as the framework reads it (#613): the header's
 * two RFC 9110 §10.2.3 forms become whole seconds on `data.retryAfter`, through
 * both HTTP helpers, and anything else leaves the field off. The milliseconds
 * `withRetry` and the pacer wait are read back from that field, or from a
 * string on an error a server builds itself.
 * @module tests/unit/utils/network/retryAfter.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JsonRpcErrorCode, type McpError, rateLimited } from '@/types-global/errors.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { httpErrorFromResponse } from '@/utils/network/httpError.js';
import { withRetry } from '@/utils/network/retry.js';
import { parseRetryAfterMs, retryAfterField } from '@/utils/network/retryAfter.js';

const context: RequestContext = { requestId: 'retry-after', timestamp: '2026-06-01T00:00:00.000Z' };

const read = (header: string) => retryAfterField(new Headers({ 'retry-after': header }));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('retryAfterField', () => {
  it.each([
    ['0', 0],
    ['7', 7],
    ['007', 7],
    ['46840', 46_840],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('reads delta-seconds %s', (header, retryAfter) => {
    expect(read(header)).toEqual({ retryAfter });
  });

  it.each([
    ['IMF-fixdate', 'Mon, 01 Jun 2026 00:00:30 GMT', 30],
    ['RFC 850', 'Monday, 01-Jun-26 00:00:30 GMT', 30],
    // No zone in the text: read as UTC wherever the server runs.
    ['asctime', 'Mon Jun  1 00:00:30 2026', 30],
    ['asctime with a two-digit day', 'Wed Jun 10 00:00:00 2026', 9 * 86_400],
    ['a leap second', 'Tue, 30 Jun 2026 23:59:60 GMT', 30 * 86_400],
    ['a leap day', 'Tue, 29 Feb 2028 00:00:00 GMT', 638 * 86_400],
  ])('reads %s as the seconds until it', (_form, header, retryAfter) => {
    expect(read(header)).toEqual({ retryAfter });
  });

  it('rounds a date up, so a retry never lands before the upstream allows it', () => {
    vi.setSystemTime(new Date('2026-06-01T00:00:00.001Z'));
    expect(read('Mon, 01 Jun 2026 00:00:30 GMT')).toEqual({ retryAfter: 30 });
    vi.setSystemTime(new Date('2026-06-01T00:00:29.999Z'));
    expect(read('Mon, 01 Jun 2026 00:00:30 GMT')).toEqual({ retryAfter: 1 });
  });

  it.each([
    ['IMF-fixdate', 'Sun, 06 Nov 1994 08:49:37 GMT'],
    ['RFC 850, its two digits the last century’s', 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['asctime', 'Sun Nov  6 08:49:37 1994'],
  ])('reads a past %s as no wait left', (_form, header) => {
    expect(read(header)).toEqual({ retryAfter: 0 });
  });

  it('reads a two-digit year across a century turn', () => {
    vi.setSystemTime(new Date('2099-12-31T23:59:50Z'));
    expect(read('Friday, 01-Jan-00 00:00:00 GMT')).toEqual({ retryAfter: 10 });
  });

  it.each([
    ['a fraction', '1.5'],
    ['a negative count', '-5'],
    ['a signed count', '+5'],
    ['words', 'retry in 5'],
    ['a unit', '30s'],
    ['two values joined', '5, 10'],
    ['a count past the safe integers', '9007199254740992'],
    ['an ISO 8601 date', '2026-06-01T00:00:30Z'],
    ['a date in another zone', 'Mon, 01 Jun 2026 00:00:30 PST'],
    ['a date with no zone', 'Mon, 01 Jun 2026 00:00:30'],
    ['a one-digit day', 'Mon, 1 Jun 2026 00:00:30 GMT'],
    ['a day its month lacks', 'Tue, 31 Jun 2026 00:00:00 GMT'],
    ['a leap day in a common year', 'Sun, 29 Feb 2026 00:00:00 GMT'],
    ['an hour past 23', 'Mon, 01 Jun 2026 24:00:00 GMT'],
    ['nothing', ''],
  ])('leaves the field off for %s', (_label, header) => {
    expect(read(header)).toBeUndefined();
  });

  it('leaves the field off with no header', () => {
    expect(retryAfterField(new Headers())).toBeUndefined();
  });
});

describe('data.retryAfter from both HTTP helpers', () => {
  const answering = (header: string) =>
    new Response('slow down', { status: 429, headers: { 'retry-after': header } });
  const HELPERS: ReadonlyArray<readonly [string, (header: string) => Promise<unknown>]> = [
    ['httpErrorFromResponse', (header) => httpErrorFromResponse(answering(header))],
    [
      'fetchWithTimeout',
      (header) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(answering(header));
        return fetchWithTimeout('https://example.com', 1000, context).catch((e: unknown) => e);
      },
    ],
  ];

  it.each(HELPERS)('%s carries whole seconds for either form', async (_name, errorFor) => {
    expect(((await errorFor('46840')) as McpError).data?.retryAfter).toBe(46_840);
    const dated = (await errorFor('Mon, 01 Jun 2026 13:00:40 GMT')) as McpError;
    expect(dated.data?.retryAfter).toBe(46_840);
  });

  it.each(HELPERS)('%s leaves it off for a header in neither form', async (_name, errorFor) => {
    const error = (await errorFor('retry in 5')) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).not.toHaveProperty('retryAfter');
  });
});

describe('parseRetryAfterMs', () => {
  it.each([
    ['a number of seconds', 5, 5000],
    ['a string of digits', '5', 5000],
    ['an HTTP-date', 'Mon, 01 Jun 2026 00:00:05 GMT', 5000],
    ['another date Date.parse reads', '2026-06-01T00:00:05Z', 5000],
    ['a past date', 'Sun, 31 May 2026 23:59:00 GMT', 0],
    ['words', 'soon', undefined],
    ['a negative number', -1, undefined],
  ])('reads %s on an error a server builds itself', (_label, retryAfter, expected) => {
    expect(parseRetryAfterMs(rateLimited('slow', { retryAfter }))).toBe(expected);
  });

  it('has withRetry wait at most a second past the instant a date header names', async () => {
    vi.setSystemTime(new Date('2026-06-01T00:00:00.400Z'));
    const failure = await httpErrorFromResponse(
      new Response(null, {
        status: 429,
        headers: { 'retry-after': 'Mon, 01 Jun 2026 00:00:03 GMT' },
      }),
    );
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue('ok');

    const result = withRetry(fn, { maxRetries: 1, context });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('ok');
  });
});
