/**
 * @fileoverview Response decoding at its own seam: which runtimes and requests it
 * takes over, and the decoded body stream over in-memory bodies, on Bun and Node
 * alike. `fetchWithTimeout.loopback.test.ts` proves the wiring against a real peer.
 * @module tests/utils/network/responseDecoding.test
 */
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import { runtimeCaps } from '@/utils/internal/runtime.js';
import { decodeBody, withManualDecoding } from '@/utils/network/responseDecoding.js';

describe('withManualDecoding', () => {
  const versionsDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'versions',
  ) as PropertyDescriptor;
  const originalIsBun = runtimeCaps.isBun;

  /** Stubs what the check reads, so every case runs on both test lanes. */
  function reportBun(bun: string | undefined): void {
    Object.defineProperty(process, 'versions', {
      ...versionsDescriptor,
      value: { ...versionsDescriptor.value, bun },
    });
    runtimeCaps.isBun = bun !== undefined;
  }

  afterEach(() => {
    Object.defineProperty(process, 'versions', versionsDescriptor);
    runtimeCaps.isBun = originalIsBun;
  });

  it.each(['1.5.0', '1.5.0-canary.12', '1.5.3', '1.10.0', '2.0.0'])(
    'takes decoding over on Bun %s',
    (version) => {
      reportBun(version);

      expect(withManualDecoding({ method: 'POST', body: 'x' })).toEqual({
        method: 'POST',
        body: 'x',
        decompress: false,
        headers: { 'Accept-Encoding': 'gzip, deflate, br, zstd' },
      });
    },
  );

  it.each([
    ['Bun 1.4.4', '1.4.4'],
    ['the last Bun 1.4', '1.4.99'],
    ['a Bun of no known version', 'nightly'],
    ['any other runtime', undefined],
  ])('leaves %s to its native decoding', (_label, version) => {
    reportBun(version);

    expect(withManualDecoding({ headers: { 'X-Test': '1' } })).toBeUndefined();
  });

  it.each([true, false])("leaves a caller's decompress: %s to the runtime", (decompress) => {
    reportBun('1.5.0');

    expect(withManualDecoding({ decompress } as RequestInit)).toBeUndefined();
  });

  it('keeps a plain headers object one, without changing it', () => {
    reportBun('1.5.0');
    const headers = { 'X-Test': '1' };

    const init = withManualDecoding({ headers });

    expect(init?.headers).toEqual({
      'X-Test': '1',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
    });
    expect(headers).toEqual({ 'X-Test': '1' });
  });

  it.each<[string, () => NonNullable<RequestInit['headers']>]>([
    ['a Headers', () => new Headers({ 'X-Test': '1' })],
    ['a list of pairs', () => [['X-Test', '1']]],
    ['a Map', () => new Map([['X-Test', '1']]) as never],
  ])('adds Accept-Encoding to %s, without changing it', (_label, make) => {
    reportBun('1.5.0');
    const headers = make();

    const sent = new Headers(withManualDecoding({ headers })?.headers);

    expect(sent.get('x-test')).toBe('1');
    expect(sent.get('accept-encoding')).toBe('gzip, deflate, br, zstd');
    expect(new Headers(headers).has('accept-encoding')).toBe(false);
  });

  it.each<[string, NonNullable<RequestInit['headers']>]>([
    ['an object', { 'aCCEPT-eNCODING': 'identity' }],
    ['a Headers', new Headers({ 'Accept-Encoding': 'identity' })],
    ['a list of pairs', [['accept-encoding', 'identity']]],
  ])('hands on %s that names its own Accept-Encoding', (_label, headers) => {
    reportBun('1.5.0');

    expect(withManualDecoding({ headers })?.headers).toBe(headers);
  });
});

describe('decodeBody', () => {
  const text = Array.from({ length: 20_000 }, (_, i) => `${i},row-${i}`).join('\n');
  const gzip = gzipSync(text);
  const never = new AbortController().signal;

  /** An upstream body that hands over `chunks` and then ends, stays open, or fails. */
  function upstream(chunks: Uint8Array[], end: 'close' | 'open' | { failure: unknown } = 'close') {
    const cancelled: unknown[] = [];
    const queue = [...chunks];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = queue.shift();
        if (chunk) controller.enqueue(chunk);
        else if (end === 'close') controller.close();
        else if (end === 'open') return new Promise(() => {});
        else controller.error(end.failure);
        return;
      },
      cancel(reason) {
        cancelled.push(reason);
      },
    });
    return { body, cancelled };
  }

  const coded = (coding: string | undefined, body: ReadableStream<Uint8Array> | null) =>
    new Response(body, { headers: coding === undefined ? {} : { 'content-encoding': coding } });

  /** Decodes `chunks` under `coding`, or fails the test when nothing is there to decode. */
  function decode(
    coding: string,
    source: ReturnType<typeof upstream>,
    signal: AbortSignal = never,
  ): ReadableStream<Uint8Array> {
    const decoded = decodeBody(coded(coding, source.body), signal);
    if (!decoded) throw new Error(`${coding} was left as received`);
    return decoded;
  }

  const read = (stream: ReadableStream<Uint8Array>) => new Response(stream).text();
  const failureOf = (stream: ReadableStream<Uint8Array>) =>
    read(stream).then(
      (decoded) => new Error(`the read resolved with ${decoded.length} characters`),
      (error: unknown) => error,
    );
  const bytewise = (body: Uint8Array) => Array.from(body, (_, i) => body.subarray(i, i + 1));

  const codings: Array<[string, string, Buffer]> = [
    ['gzip', 'gzip', gzipSync('a short body')],
    ['br', 'br', brotliCompressSync('a short body')],
    ['zstd', 'zstd', zstdCompressSync('a short body')],
    ['deflate', 'deflate', deflateSync('a short body')],
    ['bare DEFLATE under deflate', 'deflate', deflateRawSync('a short body')],
  ];

  describe.each(codings)('%s', (_label, coding, body) => {
    it('reads a complete body in full, a byte at a time or whole', async () => {
      expect(await read(decode(coding, upstream([body])))).toBe('a short body');
      expect(await read(decode(coding, upstream(bytewise(body))))).toBe('a short body');
    });

    it('fails with the decoder error wherever the body is cut', async () => {
      const cuts = Array.from({ length: body.length - 1 }, (_, i) => i + 1);
      expect(cuts.length).toBeGreaterThan(10);

      const failures = await Promise.all(
        cuts.map((cut) => failureOf(decode(coding, upstream([body.subarray(0, cut)])))),
      );

      expect(failures.map((failure) => (failure as { code?: unknown }).code)).toEqual(
        cuts.map(() => 'Z_BUF_ERROR'),
      );
    });

    it('reads no bytes, or only empty chunks, as empty', async () => {
      expect(await read(decode(coding, upstream([])))).toBe('');
      expect(await read(decode(coding, upstream([new Uint8Array(0)])))).toBe('');
    });
  });

  it('yields plain Uint8Array chunks, as fetch does', async () => {
    const reader = decode('gzip', upstream([gzip])).getReader();

    const { value } = await reader.read();

    expect(value).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(value)).toBe(false);
    await reader.cancel();
  });

  it.each(['gzip, identity', 'identity,gzip', 'Identity, GZIP, identity', 'gzip,', ', gzip'])(
    'decodes the one coding %j names beside identity or an empty entry',
    async (coding) => {
      expect(await read(decode(coding, upstream([gzip])))).toBe(text);
    },
  );

  it.each([
    ['no Content-Encoding', undefined],
    ['identity', 'identity'],
    ['identity twice', 'identity, identity'],
    ['an unknown coding', 'foo'],
    ['an unknown coding beside a known one', 'aws-chunked, gzip'],
    ['stacked codings', 'gzip, br'],
    ['one coding twice', 'gzip, gzip'],
    ['a name every object inherits', 'constructor'],
  ])('leaves %s as received, with the body unlocked', async (_label, coding) => {
    const response = coded(coding, upstream([new TextEncoder().encode('as received')]).body);

    expect(decodeBody(response, never)).toBeUndefined();
    expect(await response.text()).toBe('as received');
  });

  it('leaves a response with no body as received', () => {
    expect(decodeBody(coded('gzip', null), never)).toBeUndefined();
  });

  it("fails with the upstream body's own error", async () => {
    const failure = new TypeError('terminated');

    const source = upstream([gzip.subarray(0, 1000)], { failure });

    expect(await failureOf(decode('gzip', source))).toBe(failure);
  });

  it('passes a cancel and its reason on to the upstream body', async () => {
    const source = upstream([gzip.subarray(0, 1000)], 'open');
    const reader = decode('gzip', source).getReader();
    await reader.read();

    await reader.cancel('caller is done');

    expect(source.cancelled).toEqual(['caller is done']);
  });

  it('ends an upstream body still open when the data does not decode', async () => {
    const source = upstream([Buffer.from('not a gzip body')], 'open');

    const failure = await failureOf(decode('gzip', source));

    expect((failure as { code?: unknown }).code).toBe('Z_DATA_ERROR');
    expect(source.cancelled).toEqual([failure]);
  });

  it('reads past zeros after a gzip body, and fails on any other bytes after it', async () => {
    const followedBy = (tail: Buffer) => decode('gzip', upstream([Buffer.concat([gzip, tail])]));

    expect(await read(followedBy(Buffer.alloc(16)))).toBe(text);
    expect(await failureOf(followedBy(Buffer.from('trailing')))).toMatchObject({
      code: 'Z_DATA_ERROR',
    });
  });

  it('ends an upstream body that sends more after the coding has ended', async () => {
    const body = brotliCompressSync('a short body');
    const source = upstream([Buffer.concat([body, Buffer.from('trailing')])], 'open');

    expect(await read(decode('br', source))).toBe('a short body');
    expect(source.cancelled).toHaveLength(1);
  });

  // Every compressed byte is in the decoder by then, so only the signal can end the read.
  it.each([
    ['an Error', new Error('deadline')],
    ['a string', 'client disconnected'],
    ['null', null],
  ])('fails a read of a fully arrived body aborted with %s', async (_label, reason) => {
    const caller = new AbortController();
    const zeros = gzipSync(Buffer.alloc(4_000_000));
    const reader = decode('gzip', upstream([zeros]), caller.signal).getReader();
    let decodedBytes = (await reader.read()).value?.byteLength ?? 0;
    expect(decodedBytes).toBeGreaterThan(0);

    caller.abort(reason);

    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          decodedBytes += value.byteLength;
        }
      })(),
    ).rejects.toBeDefined();
    expect(decodedBytes).toBeLessThan(4_000_000);
  });

  it('fails a body whose signal has already aborted, ending the upstream body', async () => {
    const source = upstream([gzip], 'open');

    const failure = await failureOf(decode('gzip', source, AbortSignal.abort()));

    expect((failure as Error).name).toBe('AbortError');
    expect(source.cancelled).toHaveLength(1);
  });

  it.each([
    ['a string', 'client disconnected'],
    ['null', null],
  ])('fails a pending read whose upstream rejects with %s on abort', async (_label, reason) => {
    const caller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(gzip.subarray(0, 1000));
        caller.signal.addEventListener('abort', () => controller.error(caller.signal.reason));
      },
    });
    const reader = decode('gzip', { body, cancelled: [] }, caller.signal).getReader();
    await reader.read();
    const pending = (async () => {
      while (!(await reader.read()).done);
    })().then(
      () => 'resolved',
      () => 'rejected',
    );

    caller.abort(reason);

    expect(await pending).toBe('rejected');
  });
});
