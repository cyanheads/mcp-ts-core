/**
 * @fileoverview Response decoding for Bun 1.5 and later, whose own `fetch` hands
 * back a cut-off compressed body as a complete one. Every other runtime keeps its
 * native decoding: Bun 1.4 and workerd reject such a body themselves, and Node's
 * `fetch`, which rejects it only for zstd, has no switch that turns decoding off.
 * @module src/utils/network/responseDecoding
 */
import type { Transform } from 'node:stream';

import { runtimeCaps } from '@/utils/internal/runtime.js';
import { isBelow, parseVersionTriple, type VersionTriple } from '@/utils/internal/versionTriple.js';

/** The first Bun whose `fetch` resolves a cut-off compressed body. */
const RESOLVES_CUT_OFF_BODIES_SINCE: VersionTriple = [1, 5, 0];

/** What Bun's `fetch` sends by default, and leaves out under `decompress: false`. */
const ACCEPT_ENCODING = 'gzip, deflate, br, zstd';

/** Bun's `fetch` option that hands a compressed body over as received. */
interface DecompressInit extends RequestInit {
  decompress?: boolean;
}

type Zlib = typeof import('node:zlib');

/**
 * A decoder per `Content-Encoding`. Each fails on input that ends before its
 * coding does, and reads past padding after the end, which `DecompressionStream`
 * rejects.
 */
const DECODERS = new Map<string, (zlib: Zlib, firstByte: number | undefined) => Transform>([
  ['gzip', (zlib) => zlib.createGunzip()],
  ['x-gzip', (zlib) => zlib.createGunzip()],
  ['br', (zlib) => zlib.createBrotliDecompress()],
  ['zstd', (zlib) => zlib.createZstdDecompress()],
  /**
   * RFC 9110 defines `deflate` as a zlib stream, and some servers send bare
   * DEFLATE. A zlib header holds the method, 8, in the low half of its first
   * byte; no DEFLATE encoder starts a stream that way.
   */
  [
    'deflate',
    (zlib, firstByte = 0) =>
      (firstByte & 0x0f) === 8 ? zlib.createInflate() : zlib.createInflateRaw(),
  ],
]);

function resolvesCutOffBodies(): boolean {
  if (!runtimeCaps.isBun) return false;
  const version = parseVersionTriple(process.versions.bun ?? '');
  return version !== undefined && !isBelow(version, RESOLVES_CUT_OFF_BODIES_SINCE);
}

/**
 * `headers` with the default `Accept-Encoding`, unless they name one. A plain
 * object stays a plain object, so a stubbed `fetch` can still read it by key.
 */
function withAcceptEncoding(
  headers: NonNullable<RequestInit['headers']>,
): NonNullable<RequestInit['headers']> {
  const sent = new Headers(headers);
  if (sent.has('accept-encoding')) return headers;
  if (Symbol.iterator in headers) {
    sent.set('Accept-Encoding', ACCEPT_ENCODING);
    return sent;
  }
  return { ...headers, 'Accept-Encoding': ACCEPT_ENCODING };
}

/**
 * The `init` that asks for a body as received, to be read through
 * {@link decodeBody}. `undefined` where the runtime's own decoding stands: on
 * every runtime but Bun 1.5 and later, and for a caller that set `decompress`.
 *
 * @throws {TypeError} For a header name or value `fetch` itself would reject.
 */
export function withManualDecoding(init: RequestInit): RequestInit | undefined {
  if (!resolvesCutOffBodies() || (init as DecompressInit).decompress !== undefined) return;
  const undecoded: DecompressInit = {
    ...init,
    headers: withAcceptEncoding(init.headers ?? {}),
    decompress: false,
  };
  return undecoded;
}

/**
 * The decoded body of a response received under {@link withManualDecoding}. A
 * body that ends before its coding does fails the read with the decoder's error.
 * `undefined` leaves the response as received: one without a body, and one whose
 * `Content-Encoding` is absent, unknown, or a stack of several. An `identity` or
 * an empty entry changes nothing, so `gzip, identity` is gzip, as it is to Bun's
 * own decoding.
 *
 * Locks `response.body`. Decoding starts with the first byte, so this returns at
 * once, a body with no bytes reads as empty, and `node:zlib` loads only when
 * there is something to decode. An abort of `signal` fails the read even after
 * every byte has arrived. Finishing, failing, and cancelling each end the
 * upstream body, so a peer that is still sending loses its connection.
 */
export function decodeBody(
  response: Response,
  signal: AbortSignal,
): ReadableStream<Uint8Array> | undefined {
  if (!response.body) return;
  const [coding = '', ...stacked] = (response.headers.get('content-encoding') ?? '')
    .toLowerCase()
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && entry !== 'identity');
  const createDecoder = stacked.length === 0 ? DECODERS.get(coding) : undefined;
  if (!createDecoder) return;

  const upstream = response.body.getReader();
  let decoder: Transform | undefined;
  let decoded: AsyncIterator<Uint8Array> | undefined;

  /** Reads up to the first byte and builds the decoder for it; `undefined` when none comes. */
  const start = async (): Promise<AsyncIterator<Uint8Array> | undefined> => {
    let first = await upstream.read();
    while (!first.done && first.value.byteLength === 0) first = await upstream.read();
    if (first.done) return;
    const head = first.value;
    const [zlib, { addAbortSignal, pipeline }] = await Promise.all([
      import('node:zlib'),
      import('node:stream'),
    ]);
    const received = async function* () {
      yield head;
      for (;;) {
        const { done, value } = await upstream.read();
        if (done) return;
        yield value;
      }
    };
    decoder = addAbortSignal(signal, createDecoder(zlib, head[0]));
    // A failure on either side destroys the decoder, whose iterator rethrows it.
    pipeline(received(), decoder, () => undefined);
    return decoder[Symbol.asyncIterator]();
  };

  const release = async (reason?: unknown): Promise<void> => {
    decoder?.destroy();
    await upstream.cancel(reason);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        decoded ??= await start();
        const next = await decoded?.next();
        if (next && !next.done) {
          // `node:zlib` yields a `Buffer`; `fetch` yields a plain `Uint8Array`.
          const { buffer, byteOffset, byteLength } = next.value;
          controller.enqueue(new Uint8Array(buffer, byteOffset, byteLength));
          return;
        }
        controller.close();
        await release();
      } catch (error) {
        await release(error).catch(() => undefined);
        throw error;
      }
    },
    cancel: release,
  });
}
