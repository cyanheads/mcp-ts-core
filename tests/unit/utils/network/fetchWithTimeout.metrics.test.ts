/**
 * @fileoverview Tests for OTel metric recording in fetchWithTimeout.
 * Verifies that the `http.client.request.duration` histogram is recorded
 * in the `finally` block with correct attributes across success, timeout,
 * and network error scenarios.
 * @module tests/unit/utils/network/fetchWithTimeout.metrics.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '@/utils/internal/logger.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { REQUEST_DURATION_BOUNDS_S } from '@/utils/telemetry/histogramBounds.js';

const { createHistogramMock, mockRecord } = vi.hoisted(() => ({
  createHistogramMock: vi.fn(),
  mockRecord: vi.fn(),
}));

createHistogramMock.mockReturnValue({ record: mockRecord });

vi.mock('@/utils/telemetry/metrics.js', () => ({
  createHistogram: createHistogramMock,
}));

/** The system resolver the address check asks; the c-ares probes answer nothing. */
const lookupMock = vi.hoisted(() => vi.fn());

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
  resolve4: async () => [],
  resolve6: async () => [],
}));

describe('fetchWithTimeout – http.client.request.duration histogram', () => {
  const context = {
    requestId: 'metrics-ctx-1',
    timestamp: new Date().toISOString(),
  };

  beforeEach(() => {
    mockRecord.mockClear();
    vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the correct metric name and unit via createHistogram', async () => {
    // The histogram is created lazily once per module, even if a previous test cleared the spy.
    vi.resetModules();
    const { fetchWithTimeout: firstFetch } = await import('@/utils/network/fetchWithTimeout.js');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    await (await firstFetch('https://api.example.com/data', 5000, context)).text();

    expect(createHistogramMock).toHaveBeenCalledWith(
      'http.client.request.duration',
      'Duration of outbound HTTP requests',
      's',
      REQUEST_DURATION_BOUNDS_S,
    );
  });

  it('records duration with method, host, and status code on 2xx success', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    const response = await fetchWithTimeout('https://api.example.com/data', 5000, context);
    await response.text();

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const [durationS, attrs] = mockRecord.mock.calls[0]!;
    expect(typeof durationS).toBe('number');
    expect(durationS).toBeGreaterThanOrEqual(0);
    expect(attrs).toEqual({
      'http.request.method': 'GET',
      'server.address': 'api.example.com',
      'http.response.status_code': 200,
    });
  });

  it('records duration with explicit POST method', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('created', { status: 201 }));

    const response = await fetchWithTimeout('https://api.example.com/items', 5000, context, {
      method: 'POST',
      body: '{}',
    });
    await response.text();

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const [, attrs] = mockRecord.mock.calls[0]!;
    expect(attrs['http.request.method']).toBe('POST');
    expect(attrs['http.response.status_code']).toBe(201);
  });

  it('records duration with status code on non-2xx HTTP error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('bad', { status: 503, statusText: 'Service Unavailable' }),
    );

    await expect(fetchWithTimeout('https://api.example.com/fail', 5000, context)).rejects.toThrow();

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const [durationS, attrs] = mockRecord.mock.calls[0]!;
    expect(typeof durationS).toBe('number');
    expect(attrs).toEqual({
      'http.request.method': 'GET',
      'server.address': 'api.example.com',
      'http.response.status_code': 503,
    });
  });

  it('records duration without status code on timeout', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    await expect(fetchWithTimeout('https://slow.example.com/wait', 5, context)).rejects.toThrow();

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const [durationS, attrs] = mockRecord.mock.calls[0]!;
    expect(typeof durationS).toBe('number');
    expect(attrs).toEqual({
      'http.request.method': 'GET',
      'server.address': 'slow.example.com',
    });
    expect(attrs).not.toHaveProperty('http.response.status_code');
  });

  it('records duration without status code on network error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(fetchWithTimeout('https://down.example.com/api', 5000, context)).rejects.toThrow();

    expect(mockRecord).toHaveBeenCalledTimes(1);
    const [durationS, attrs] = mockRecord.mock.calls[0]!;
    expect(typeof durationS).toBe('number');
    expect(durationS).toBeGreaterThanOrEqual(0);
    expect(attrs).toEqual({
      'http.request.method': 'GET',
      'server.address': 'down.example.com',
    });
  });

  it('records duration in seconds (not milliseconds)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValue(2500);

    const response = await fetchWithTimeout('https://example.com', 5000, context);
    await response.text();

    const [durationS] = mockRecord.mock.calls[0]!;
    expect(durationS).toBe(1.5);
  });

  /** The histogram measures requests, so an address check that sends none adds nothing to it. */
  describe('under rejectPrivateIPs', () => {
    const ssrfOpts = { rejectPrivateIPs: true };

    it.each([
      ['a literal private address', 'http://10.0.0.1/', () => Promise.resolve([])],
      [
        'a name that resolves to one',
        'https://inside.example/',
        () => Promise.resolve([{ address: '10.0.0.9', family: 4 }]),
      ],
      ['a lookup timeoutMs cut', 'https://slow.example/', () => new Promise(() => {})],
    ])('records nothing for %s', async (_label, url, lookup) => {
      lookupMock.mockImplementation(lookup);
      const fetchMock = vi.spyOn(globalThis, 'fetch');

      await expect(fetchWithTimeout(url, 5, context, ssrfOpts)).rejects.toThrow();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it("measures from the request, not from the first URL's address check", async () => {
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      lookupMock.mockImplementation(async () => {
        now = 9000;
        return [{ address: '93.184.216.34', family: 4 }];
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        now = 9500;
        return new Response('ok');
      });

      await (await fetchWithTimeout('https://example.com', 5000, context, ssrfOpts)).text();

      expect(mockRecord.mock.calls.map(([durationS]) => durationS)).toEqual([0.5]);
    });
  });
});
