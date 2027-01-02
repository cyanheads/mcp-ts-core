/**
 * @fileoverview Provides a utility function to make fetch requests with a specified timeout,
 * redirects followed by the helper itself, compressed bodies that fail when they are cut
 * off, and optional SSRF protection including DNS resolution validation and per-hop
 * redirect checks.
 * @module src/utils/network/fetchWithTimeout
 */
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@/types-global/errors.js';
import { defaultRecovery } from '@/utils/internal/error-handler/defaultRecovery.js';
import { readField, serverOnlyFields, UNREADABLE } from '@/utils/internal/error-handler/helpers.js';
import { logger } from '@/utils/internal/logger.js';
import { type RequestContext, withExtra } from '@/utils/internal/requestContext.js';
import { runtimeCaps } from '@/utils/internal/runtime.js';
import {
  httpStatusRetryability,
  httpStatusToErrorCode,
  selectErrorHeaders,
} from '@/utils/network/httpError.js';
import { readBoundedResponseText } from '@/utils/network/responseBody.js';
import { decodeBody, withManualDecoding } from '@/utils/network/responseDecoding.js';
import { causeChainForLog } from '@/utils/network/retry.js';
import { retryAfterField } from '@/utils/network/retryAfter.js';
import { REQUEST_DURATION_BOUNDS_S } from '@/utils/telemetry/histogramBounds.js';
import { createHistogram } from '@/utils/telemetry/metrics.js';

/**
 * Default captured bytes of an upstream error response body: what server code
 * reads and the failure record writes, and — under `exposeErrorBody` — what
 * reaches the agent's context.
 */
const ERROR_BODY_LIMIT = 500;

/**
 * Bytes of an error body the capture may *read* to locate its end. Well above
 * {@link ERROR_BODY_LIMIT} so a document that wraps its diagnostic in a preamble
 * is seen whole and captured head + tail; anything still streaming at this
 * ceiling falls back to a head-only capture.
 */
const ERROR_BODY_SCAN_LIMIT = 16_384;

/**
 * Statuses the Fetch spec defines as carrying a null body. Runtimes disagree on
 * what `fetch` hands back for them — Node yields `body: null`, Bun yields an
 * empty stream — and `new Response(stream, { status })` throws on Node for
 * exactly this set, so these responses are returned untouched.
 */
const NULL_BODY_STATUS = new Set([204, 205, 304]);

let clientDurationHistogram: ReturnType<typeof createHistogram> | undefined;

function getHttpClientMetrics() {
  clientDurationHistogram ??= createHistogram(
    'http.client.request.duration',
    'Duration of outbound HTTP requests',
    's',
    REQUEST_DURATION_BOUNDS_S,
  );
  return { clientDurationHistogram };
}

/**
 * Names a URL by its origin for error messages and logs:
 * `https://host/sk-key/reverse?lat=1` reads `https://host/…?…`. Credentials
 * ride the query (`?api-key=…`, `?key=…`) and the path alike (Telegram's
 * `/bot<token>/…`, webhook URLs, `https://host/<KEY>/…`), so both are elided
 * behind a marker that still says one was there; a root URL keeps its bare
 * origin (`https://example.com`). The fragment and any `user:pass@` userinfo
 * (`URL.origin` omits it) are dropped. A caller that needs to tell endpoints
 * apart labels the call through its context —
 * `withExtra(ctx, { endpoint: 'reverse' })` — which every record carries.
 *
 * Fail-closed: an unparseable URL returns a fixed placeholder rather than
 * echoing the raw (possibly secret-bearing) string.
 *
 * Used only for log/error *text* — never for the actual `fetch` call, which
 * always receives the full URL.
 */
function redactUrl(url: string | URL): string {
  try {
    const parsed = url instanceof URL ? url : new URL(String(url));
    const path = parsed.pathname === '/' ? '' : '/…';
    const query = parsed.search ? '?…' : '';
    return `${parsed.origin}${path}${query}`;
  } catch {
    return '[unparseable URL]';
  }
}

/** An absolute `http:`/`https:` URL inside free text, up to the first quote, bracket, or space. */
const EMBEDDED_URL = /https?:\/\/[^\s"'`<>]+/gi;

/**
 * Applies {@link redactUrl} to every URL inside a runtime's rejection text. The
 * runtime's message is the one part of a network-error record this helper does
 * not compose, and it can quote the request whole — Bun 1.4 rejects a malformed
 * response with `Malformed_HTTP_Response fetching "<full URL>"`.
 */
function redactEmbeddedUrls(text: string): string {
  return text.replace(EMBEDDED_URL, (match) => redactUrl(match));
}

/**
 * `error` with its `message` set to `message`, written in place so the
 * runtime's identity and transport `code` survive. A rejection that refuses
 * the write — frozen, a getter-only or non-writable `message`, a
 * `DOMException` — is replaced by an `Error` carrying its `name`, `message`,
 * `cause`, and string `code`, so the redaction holds and the failure still
 * classifies as a network error.
 */
function withRedactedMessage(error: Error, message: string): Error {
  if (error.message === message) return error;
  try {
    error.message = message;
  } catch {
    // A read-only `message` throws in a module; the stand-in below takes over.
  }
  if (error.message === message) return error;
  const standIn = new Error(
    message,
    error.cause === undefined ? undefined : { cause: error.cause },
  );
  standIn.name = error.name;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? Object.assign(standIn, { code }) : standIn;
}

/**
 * Options for the `fetchWithTimeout` utility.
 *
 * Extends the standard `RequestInit` type, omitting `signal` (which is managed
 * internally via `AbortController`) and adding SSRF protection and caller-supplied
 * cancellation options.
 */
export interface FetchWithTimeoutOptions extends Omit<RequestInit, 'signal'> {
  /**
   * Bytes of a non-2xx response body captured into `error.data.body` and the
   * failure log. The cap bounds how much upstream text server code and the log
   * receive, and the agent's context under
   * {@link FetchWithTimeoutOptions.exposeErrorBody}; it is not a judgement
   * about which part of the body is diagnostic, so an over-budget document is
   * captured from both ends around an elision marker rather than head-truncated.
   *
   * Raise it for an upstream whose error documents are larger than the useful
   * window (a verbose HTML or XML fault wrapper). Default: `500`.
   */
  errorBodyLimit?: number;
  /**
   * Response headers to copy onto `error.data.headers` under lowercase keys on a
   * non-2xx — provider budget headers (`x-ratelimit-remaining-usd`), a quota
   * reset, a request ID. Omitted or empty, no `headers` key is emitted.
   * `set-cookie` is never captured. Selection semantics are shared with
   * `httpErrorFromResponse`; see {@link selectErrorHeaders}.
   *
   * Every selected value reaches the client alongside the rest of `error.data`,
   * so never name a header that carries a credential — and note that a
   * `Location` can itself carry a sensitive path, query, or token.
   *
   * `location` is selectable on a 3xx the helper does not follow: under
   * `redirect: 'manual'`, which is how a caller validates a redirect target
   * before re-issuing, under `'error'`, or for a status native following leaves
   * alone (a 300, a 304). A followed 3xx never reaches the throw path, so under
   * {@link FetchWithTimeoutOptions.rejectPrivateIPs}, which follows whatever the
   * `redirect` mode, only such a status or a non-303 answering a stream body
   * throws with one.
   */
  errorHeaders?: string[];
  /**
   * HTTP status codes the caller treats as an *expected* outcome rather than a
   * failure — e.g. a service that maps `404` to an empty result set. A non-2xx
   * response whose status is listed is logged at `debug` instead of `error`;
   * the status-mapped `McpError` is still thrown, unchanged, so the caller's
   * catch and classification stay byte-identical — only the log severity drops.
   *
   * Default: empty — every non-2xx response is logged at `error`.
   */
  expectedStatuses?: number[];
  /**
   * Send a non-2xx response's captured body to the client with the rest of
   * `error.data`, as `structuredContent.error.data.body` and `responseBody`.
   * Default: `false`: the body stays on the server, readable on `error.data` and
   * written to the failure record, and every client envelope — a tool's
   * `structuredContent.error`, a resource read's or prompt's JSON-RPC
   * `error.data`, the HTTP transport's error response — leaves it out, because
   * an upstream's error text is written for its own operators rather than for
   * every caller. Opt in per call for an upstream whose error text is safe and
   * useful to the agent. Never forwarded to `fetch`.
   */
  exposeErrorBody?: boolean;
  /**
   * When `true`, rejects requests to non-global/reserved IP ranges and localhost.
   *
   * Use this when fetching user-controlled URLs to reduce the SSRF blast radius
   * against internal services (e.g., cloud metadata endpoints, internal APIs).
   * Covered ranges include private/shared space, loopback, link-local, unspecified,
   * protocol assignments, documentation/benchmarking ranges, multicast, reserved,
   * broadcast, and known internal hostnames (e.g., `metadata.google.internal`).
   *
   * DNS is resolved (via `node:dns/promises`) and every answer is validated
   * against those ranges before the request is sent. Both resolvers are queried
   * — `resolve4`/`resolve6` and `lookup` — because runtimes differ in which one
   * the connection itself uses; a non-global answer from either rejects the
   * request, and a resolver missing from the runtime is skipped rather than
   * fatal. See {@link assertDnsNotPrivate}. Available in Node, Bun, and
   * Cloudflare Workers under `nodejs_compat`.
   *
   * When enabled, a redirect carrying a `Location` is followed whatever the
   * `redirect` mode, up to {@link MAX_SSRF_REDIRECTS} hops, and each target is
   * validated as the initial URL is; one without it, and any other 3xx (a 300, a
   * 304), fails as a non-2xx status.
   * Each hop is otherwise rewritten by the rules every followed hop follows
   * (see {@link fetchWithTimeout}).
   *
   * The request's `timeoutMs` and {@link FetchWithTimeoutOptions.signal} cover the
   * check of the first URL and of every redirect. One that ends a check fails the
   * call as it would during the fetch, and nothing is sent to that target.
   *
   * **Best-effort, not a hard guarantee — DNS rebinding / TOCTOU still applies.**
   * The pre-validation lookup and the native `fetch` call's own DNS resolution
   * are independent. A malicious authoritative DNS server (or a low-TTL record
   * racing with cache eviction) can return a public IP at validation time and a
   * private IP at fetch time. This helper does not pin the validated address to
   * the connection.
   *
   * For strong SSRF isolation, layer this with network egress controls
   * (Cloudflare egress rules, k8s NetworkPolicy, host firewall), a fetch proxy
   * that performs DNS pinning, or an HTTP client that resolves once and connects
   * to the validated address.
   *
   * Default: `false` (no restriction).
   */
  rejectPrivateIPs?: boolean;
  /**
   * An optional external `AbortSignal` (e.g., `ctx.signal` from the request context)
   * to combine with the internal timeout signal. If this signal aborts before the
   * timeout fires, the fetch is cancelled immediately. An abort whose reason is a
   * `TimeoutError` — `AbortSignal.timeout()`, or an `AbortSignal.any` whose timeout
   * member fired — throws `Timeout` with `data.errorSource: 'FetchSignalTimeout'`
   * and the message `<operation>: <reason message>` (`<operation> timed out.` when
   * the reason's message is empty or unreadable), logged at `info`, and not retried
   * by `withRetry`'s default predicate, since a
   * retry would reuse the fired signal. Any other abort is the caller going away and throws
   * `RequestCancelled` — logged at `info`, and never retried by `withRetry`. Either
   * holds in every phase: during the `rejectPrivateIPs` address check, before the
   * headers, during a 2xx body read, and while a non-2xx body is still being
   * captured, where the abort is reported in place of the status. A capture that
   * completed before the abort reports its status.
   */
  signal?: AbortSignal;
}

/**
 * Parse a dotted-decimal IPv4 address. URL parsing canonicalizes unusual IPv4
 * spellings (integer, octal, hexadecimal) before this point; DNS answers are
 * already dotted decimal.
 */
function parseIpv4(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return;
  return octets as [number, number, number, number];
}

/**
 * IPv4 destinations that are not globally routable unicast. Includes private,
 * shared, loopback, link-local, protocol-assignment, documentation,
 * benchmarking, multicast, reserved, and limited-broadcast space.
 */
function isNonGlobalIpv4(ip: string): boolean {
  const octets = parseIpv4(ip);
  if (!octets) return false;
  const [a, b, c, d] = octets;

  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 shared/CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return d !== 9 && d !== 10;
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return d !== 2; // Deprecated 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return a >= 224; // Multicast (224/4), reserved (240/4), limited broadcast
}

/** Convert a conventional or compressed IPv6 address to a 128-bit integer. */
function ipv6ToBigInt(ip: string): bigint | undefined {
  let lower = ip.toLowerCase();
  if (!lower.includes(':') || lower.includes('%')) return;

  // DNS APIs may retain dotted-decimal notation in an IPv4-embedded address,
  // while URL parsing canonicalizes it to two hexadecimal segments.
  if (lower.includes('.')) {
    const finalColon = lower.lastIndexOf(':');
    const embedded = parseIpv4(lower.slice(finalColon + 1));
    if (!embedded) return;
    const [a, b, c, d] = embedded;
    lower = `${lower.slice(0, finalColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = lower.split('::');
  if (halves.length > 2) return;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return;

  const segments = [...head, ...Array.from({ length: missing }, () => '0'), ...tail];
  if (segments.length !== 8 || segments.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return;

  return segments.reduce((value, part) => (value << 16n) | BigInt(`0x${part}`), 0n);
}

function isInIpv6Cidr(value: bigint, network: string, prefixLength: number): boolean {
  const networkValue = ipv6ToBigInt(network);
  if (networkValue === undefined) return false;
  const shift = 128n - BigInt(prefixLength);
  return value >> shift === networkValue >> shift;
}

/** Non-global/reserved ranges within the otherwise globally routed 2000::/3 block. */
const NON_GLOBAL_IPV6_CIDRS: ReadonlyArray<readonly [network: string, prefixLength: number]> = [
  ['2001::', 32], // Teredo transition space
  ['2001:2::', 48], // Benchmarking
  ['2001:10::', 28], // ORCHID
  ['2001:20::', 28], // ORCHIDv2
  ['2001:db8::', 32], // Documentation
  ['2002::', 16], // Deprecated 6to4 transition space
  ['3fff::', 20], // Documentation
];

function isNonGlobalIpv6(ip: string): boolean {
  const value = ipv6ToBigInt(ip);
  if (value === undefined) return false;

  // Current globally routable IPv6 unicast allocation. This rejects unspecified,
  // loopback, IPv4-compatible, discard-only, ULA, site/link-local, and multicast.
  if (!isInIpv6Cidr(value, '2000::', 3)) return true;
  return NON_GLOBAL_IPV6_CIDRS.some(([network, prefix]) => isInIpv6Cidr(value, network, prefix));
}

const PRIVATE_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata.internal']);

/**
 * Maximum number of redirects to follow without `rejectPrivateIPs`. At least
 * what either runtime's native following reaches (Node stops at 20, Bun short
 * of 127), so every chain followed natively still follows.
 */
const MAX_REDIRECTS = 127;

/**
 * Maximum number of redirects to follow when rejectPrivateIPs is enabled: the
 * Fetch Standard's own limit, rather than {@link MAX_REDIRECTS}, since a guarded
 * URL is untrusted.
 */
const MAX_SSRF_REDIRECTS = 20;

/** The statuses a followed `Location` comes with: the Fetch Standard's redirect statuses. */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/**
 * Headers that describe a request body, dropped with it when a hop continues as a
 * `GET`: the Fetch Standard's four, plus a caller-set `Content-Length`, which
 * Node's native following drops too.
 */
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
];

/**
 * Headers dropped once a chain leaves the origin it was sent to: the credentials,
 * and a caller-set `Host`, which names the old origin. Node's native following
 * drops the same four.
 */
const CROSS_ORIGIN_DROPPED_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'host'];

/** `data` for a target that is not an absolute `http:`/`https:` URL. */
const INVALID_URL_DATA = {
  reason: 'invalid_url',
  ...defaultRecovery('Pass an absolute http:// or https:// URL.'),
};

/** `data` for a target the SSRF guard refused — by name, literal IP, or DNS answer. */
const PRIVATE_ADDRESS_DATA = {
  reason: 'private_address_blocked',
  ...defaultRecovery(
    'Use a publicly routable host — private, loopback, link-local, and cloud-metadata addresses are blocked.',
  ),
};

/**
 * Extracts the embedded IPv4 from an IPv4-mapped IPv6 address. Accepts both
 * the dotted-decimal form (`::ffff:127.0.0.1`) and the all-hex form
 * (`::ffff:7f00:1`) that URL parsers canonicalize the dotted form into.
 *
 * @returns Dotted-decimal IPv4 string, or `undefined` if not an IPv4-mapped form.
 */
function extractMappedIpv4(lower: string): string | undefined {
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const high = Number.parseInt(hex[1] ?? '0', 16);
    const low = Number.parseInt(hex[2] ?? '0', 16);
    return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
  }
  return;
}

/**
 * Checks whether an IP address (v4 or v6, including IPv4-mapped IPv6) is not a
 * globally routable unicast destination.
 *
 * IPv4-mapped IPv6 addresses are unwrapped and run through the IPv4 check, so
 * the full RFC 1918 / CGNAT / link-local space is covered automatically without
 * duplicating the ranges.
 *
 * @param ip - The IP address string to check (bare, no brackets).
 * @returns `true` if the address is not globally routable unicast, `false` otherwise.
 */
function isNonGlobalIP(ip: string): boolean {
  if (isNonGlobalIpv4(ip)) return true;
  const lower = ip.toLowerCase();
  const mapped = extractMappedIpv4(lower);
  if (mapped !== undefined) return isNonGlobalIpv4(mapped);
  return isNonGlobalIpv6(lower);
}

/** Parses a URL, rejecting anything that isn't a well-formed `http:`/`https:` target. */
function parseHttpUrl(urlString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    // Don't echo the raw string — it failed to parse and may carry a secret query.
    throw validationError('Invalid URL: could not be parsed.', INVALID_URL_DATA);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError('Only HTTP and HTTPS URLs are allowed.', INVALID_URL_DATA);
  }
  return parsed;
}

/** A URL's hostname without the brackets around an IPv6 literal. */
function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/**
 * Validates that an HTTP(S) URL does not name non-global or reserved IP space:
 * known private hostnames (`localhost`, `metadata.google.internal`, etc.) and
 * literal IPv4/IPv6 addresses. {@link assertDnsNotPrivate} completes the check for
 * every other name.
 *
 * @param url - The URL to validate.
 * @throws {McpError} `ValidationError` if the hostname is a known internal name or a
 *   non-global literal IP.
 */
function assertNotPrivateHost(url: URL): void {
  const hostname = bareHostname(url);

  // Check known private hostnames
  if (PRIVATE_HOSTNAMES.has(hostname.toLowerCase())) {
    throw validationError(
      `Request to private/internal hostname blocked: ${hostname}`,
      PRIVATE_ADDRESS_DATA,
    );
  }

  // Check literal IP (v4, v6, or IPv4-mapped IPv6)
  if (isNonGlobalIP(hostname)) {
    throw validationError(
      `Request to non-global/reserved IP blocked: ${hostname}`,
      PRIVATE_ADDRESS_DATA,
    );
  }
}

/**
 * Settles as `work()` does, or rejects with the reason of `signal` once it aborts.
 * `work` is not started for a signal that has already aborted, and whatever it
 * settles to after an abort is dropped, a rejection included.
 */
async function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([aborted.promise, work()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Runs one DNS probe and reduces it to the addresses it produced. A probe that
 * rejects — or that is absent from the runtime and throws synchronously on the
 * call — yields no addresses rather than failing the whole check, so it cannot
 * suppress the answers another resolver did return.
 */
async function probeAddresses(probe: () => Promise<Iterable<string>>): Promise<string[]> {
  try {
    return [...(await probe())];
  } catch {
    return [];
  }
}

/**
 * Every address either resolver gives for `hostname`: none when both fail, or
 * when the runtime has no `node:dns/promises`.
 */
async function resolveAddresses(hostname: string): Promise<string[]> {
  const dns = await import('node:dns/promises').catch(() => undefined);
  if (!dns) return [];

  const resolved = await Promise.all([
    probeAddresses(() => dns.resolve4(hostname)),
    probeAddresses(() => dns.resolve6(hostname)),
    probeAddresses(async () =>
      (await dns.lookup(hostname, { all: true })).map((entry) => entry.address),
    ),
  ]);
  return resolved.flat();
}

/**
 * Resolves a URL's hostname through **both** resolvers available to the runtime and
 * confirms that no answer from either falls within private or reserved ranges.
 * Skipped in pure-browser environments, which have no resolver to ask.
 *
 * - `dns.resolve4` / `dns.resolve6` query DNS directly (c-ares).
 * - `dns.lookup(hostname, { all: true })` goes through the system resolver
 *   (`getaddrinfo`), which is what consults `/etc/hosts`, `systemd-resolved`
 *   split DNS, and NSS modules.
 *
 * The two have different views of the namespace, and which one the connection
 * itself uses is runtime-specific — Bun 1.4 moved `dns.lookup()` and
 * `net.connect()` on Linux to `getaddrinfo` while leaving `dns.resolve*()` on
 * c-ares. Check only one and the guard can resolve nothing, pass, and let the
 * connection reach the internal address through the other. Each probe settles
 * independently, so a resolver that is absent (Workers under `nodejs_compat`
 * may not implement every `node:dns` function) or that fails for this name
 * never masks another's answer; failure across the board is not an SSRF signal
 * and is left for the native `fetch` to surface.
 *
 * An abort is not such a failure. It rejects the whole check, never a single
 * probe, whose failure reads as "no address" and would clear the target.
 *
 * **Best-effort guard, not a hard SSRF boundary (TOCTOU):** the resolved addresses
 * are not pinned to the subsequent `fetch` connection — the native fetch resolves
 * again and may receive a different answer (DNS rebinding, low-TTL race). This is a
 * distinct failure from the resolver split above, and strong SSRF isolation requires
 * out-of-band controls — see {@link FetchWithTimeoutOptions.rejectPrivateIPs}.
 *
 * @param url - The URL whose hostname to resolve.
 * @param signal - The request's signal: `timeoutMs` and the caller's own, combined.
 * @throws {McpError} `ValidationError` if any resolved address is non-global.
 * @throws The reason of `signal`, once it aborts.
 */
async function assertDnsNotPrivate(url: URL, signal: AbortSignal): Promise<void> {
  // `node:dns/promises` is available in Node, Bun, and Workers under
  // `nodejs_compat`. `isNode` covers all three.
  if (!runtimeCaps.isNode) return;
  const hostname = bareHostname(url);

  for (const ip of await untilAborted(() => resolveAddresses(hostname), signal)) {
    if (isNonGlobalIP(ip)) {
      throw validationError(
        `DNS resolved ${hostname} to non-global IP ${ip} — SSRF blocked`,
        PRIVATE_ADDRESS_DATA,
      );
    }
  }
}

/**
 * A body `fetch` reads once — a stream or an async iterable — and so cannot
 * resend, unlike a string, `Blob`, `FormData`, or buffer, which each request
 * extracts afresh.
 */
function isStreamBody(body: RequestInit['body']): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body instanceof ReadableStream || Symbol.asyncIterator in body)
  );
}

/**
 * Checks a redirect target as the initial URL is checked: for an `http:`/`https:`
 * scheme, and under `rejectPrivateIPs` by the SSRF guard.
 */
async function assertRedirectTarget(
  target: URL,
  rejectPrivate: boolean,
  signal: AbortSignal,
): Promise<void> {
  parseHttpUrl(target.href);
  if (!rejectPrivate) return;
  assertNotPrivateHost(target);
  await assertDnsNotPrivate(target, signal);
}

/**
 * The request a followed hop sends, by the Fetch Standard's HTTP-redirect fetch,
 * which Node's and Bun's native following apply: a 301 or 302 for a `POST`, and a
 * 303 for any method but `GET` or `HEAD`, continue as a bodiless `GET` without the
 * headers that describe the body; a hop to another origin drops the credential
 * headers, and since each hop starts from the last one's request they stay
 * dropped for the rest of the chain. Returns `init` itself when neither applies.
 */
function redirectInit(init: RequestInit, status: number, from: URL, to: URL): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  const asGet =
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD');
  const crossOrigin = from.origin !== to.origin;
  if (!asGet && !crossOrigin) return init;

  const headers = new Headers(init.headers);
  if (asGet) for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
  if (crossOrigin) for (const name of CROSS_ORIGIN_DROPPED_HEADERS) headers.delete(name);
  return { ...init, headers, ...(asGet && { method: 'GET', body: null }) };
}

/**
 * Marks a response reached through one or more followed hops as native following
 * would: `redirected` set, and `url` the final hop's without its fragment. A
 * `manual` fetch reports neither.
 */
function markRedirected(response: Response, finalUrl: URL): void {
  const url = new URL(finalUrl);
  url.hash = '';
  Object.defineProperty(response, 'url', { value: url.href, configurable: true });
  Object.defineProperty(response, 'redirected', { value: true, configurable: true });
}

/**
 * Re-wraps a 2xx response so the request deadline keeps covering the body.
 *
 * `fetch` resolves once headers arrive, so a deadline disarmed at that point
 * leaves the caller's `.text()`/`.json()` unbounded — a peer that answers
 * promptly and then stalls the stream holds the exchange open indefinitely.
 * The returned response streams through a passthrough that reports back when
 * the body closes, errors, or is cancelled, which is what disarms the deadline;
 * until then an expiring deadline aborts the stream mid-read and the caller's
 * body read rejects with the classified failure from `classify`. A cancelled
 * body is the caller's own outcome and writes no record.
 *
 * `new Response` cannot carry `url`/`redirected`/`type` across, so they are
 * restored onto the wrapper — a caller following redirects still sees the final
 * URL, and the response reports the same kind it did before the passthrough.
 */
function withBodyDeadline(
  response: Response,
  body: NonNullable<Response['body']>,
  deadline: { settle: () => void; classify: (error: unknown) => McpError },
): Response {
  const source = body.getReader();
  /**
   * Set by `cancel()`. A source read in flight when the caller cancels settles
   * afterwards — done, with a chunk already in hand, or rejected — on a stream
   * that is already closed, so `pull()` must not touch the controller or
   * classify anything once it is set: there is no reader left to receive it.
   */
  let cancelled = false;
  const monitored = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await source.read();
        if (cancelled) return;
        if (done) {
          deadline.settle();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (cancelled) return;
        deadline.settle();
        controller.error(deadline.classify(error));
      }
    },
    cancel(reason) {
      cancelled = true;
      deadline.settle();
      return source.cancel(reason);
    },
  });

  const wrapped = new Response(monitored, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperty(wrapped, 'url', { value: response.url, configurable: true });
  Object.defineProperty(wrapped, 'redirected', { value: response.redirected, configurable: true });
  Object.defineProperty(wrapped, 'type', { value: response.type, configurable: true });
  return wrapped;
}

/**
 * Fetches a resource with a configurable timeout and optional SSRF protection.
 *
 * Internally manages an `AbortController` that fires after `timeoutMs`. An optional
 * external `signal` (e.g., `ctx.signal`) can be passed via `options` to support
 * early cancellation by the caller. The two signals are composed — whichever fires
 * first wins.
 *
 * `timeoutMs` bounds the **whole exchange**: the `rejectPrivateIPs` address check,
 * headers, and body. `fetch` resolves once headers arrive, so on a 2xx the
 * deadline is handed to the response body: the returned `Response` streams
 * through a passthrough that disarms the deadline when the body closes, errors,
 * or is cancelled. A body still pending
 * when the deadline expires is aborted mid-read and the caller's
 * `.text()`/`.json()` rejects with the same `Timeout` `McpError` the header
 * phase would have thrown. A caller that never reads the body has its stream
 * aborted at the deadline rather than held open. A body that fails mid-stream
 * with neither signal behind it — a dropped connection — rejects the read with
 * the `ServiceUnavailable` a network failure before the headers raises.
 *
 * A compressed body that is cut off while its HTTP message ends normally rejects
 * the read the same way, with the decoder's error as `cause`. On Bun 1.5 and later,
 * whose `fetch` would resolve it short, the helper decodes gzip, deflate, Brotli,
 * and zstd itself: it fetches with `decompress: false` and sends Bun's default
 * `Accept-Encoding` unless the caller set one. A `decompress` of the caller's own
 * keeps Bun's behavior. Bun 1.4 rejects a cut-off body natively, as workerd does
 * for the gzip and Brotli it decodes. **On Node only a zstd body rejects:** `fetch`
 * there resolves a cut-off gzip, deflate, or Brotli body with whatever decoded, and
 * has no switch that turns decoding off, so check a format that parses when short
 * (CSV, NDJSON, plain text) against a count or an end marker of its own.
 *
 * Redirects are followed here, not by the runtime: every hop is fetched under
 * `redirect: 'manual'`, so Node, Bun, and workerd follow a chain alike. A 301,
 * 302, 303, 307, or 308 carrying a `Location` is followed, up to 127 hops, to that
 * `Location` resolved against the current URL, by the Fetch Standard's rules: a
 * 301 or 302 for a `POST`, and a 303 for any method but `GET` or `HEAD`, continue
 * as a bodiless `GET` without `Content-Type`, `Content-Encoding`,
 * `Content-Language`, `Content-Location`, or `Content-Length`; a 307 or 308 keeps
 * the method and body; a hop to another origin drops `Authorization`, `Cookie`,
 * and `Proxy-Authorization`, and a caller-set `Host`, for the rest of the chain.
 * A followed hop's body is cancelled before the next request, a target that is
 * not `http:`/`https:` throws `invalid_url`, and the response a chain ends on
 * reports `redirected: true` and the final `url`. A non-303 is never followed when
 * the body is a stream, which cannot be sent twice, and without the guard nothing
 * is followed under `redirect: 'manual'` or `'error'`. `timeoutMs` bounds the
 * whole chain.
 *
 * When `options.rejectPrivateIPs` is `true`, the target URL is validated before the
 * request is sent, redirects are followed whatever the `redirect` mode, and each
 * hop's target is validated the same way, up to 20 hops.
 * A hop the guard rejects throws the `ValidationError` the initial URL would, with
 * no record here.
 *
 * Non-2xx responses are treated as errors. The response body is captured under a
 * byte budget (`options.errorBodyLimit`, default {@link ERROR_BODY_LIMIT}), logged,
 * and kept on the server — every client envelope leaves it out unless
 * `options.exposeErrorBody` is set — on a `McpError` whose code is mapped from the
 * HTTP status via {@link httpStatusToErrorCode} (e.g. 400 → `InvalidParams`,
 * 403 → `Forbidden`, 404 → `NotFound`, 429 → `RateLimited`, 504 → `Timeout`,
 * other 5xx → `ServiceUnavailable`).
 * A 501 additionally carries `data.retryable: false`, so `withRetry` fails it
 * fast instead of re-attempting a method the upstream does not implement. A 3xx
 * reaches this path when it is not followed — with no `Location` header, for a
 * status outside the five above (a 300, a 304), for a non-303 when the body is a
 * stream, or, without `rejectPrivateIPs`, under `redirect: 'manual'` or `'error'`
 * — and maps to `InvalidRequest`, which `withRetry` does not retry.
 *
 * @param url - The URL to fetch (string or `URL` instance).
 * @param timeoutMs - Maximum duration in milliseconds before the exchange is aborted.
 * @param context - Log bindings for correlated logging (`requestId`, `operation`, etc.).
 *   Accepts the handler `Context` as well as a `RequestContext` bag — the logger
 *   strips non-serializable fields such as `signal`, `log`, `state`, and protocol
 *   method handles. Pass `options.signal = ctx.signal` explicitly to wire cancellation.
 * @param options - Optional fetch configuration extending `RequestInit`.
 *   - `rejectPrivateIPs`: Block requests to private/internal IP space (SSRF protection).
 *   - `signal`: External `AbortSignal` to cancel the request independently of the timeout.
 *   - `errorBodyLimit`: Bytes of a non-2xx body captured into `error.data.body`.
 *   - `exposeErrorBody`: Send that captured body to the client; it stays server-side by default.
 *   - `errorHeaders`: Response headers copied onto `error.data.headers` on a non-2xx.
 *   - All other standard `RequestInit` fields (method, headers, body, etc.) are forwarded.
 * @returns A promise resolving to the `Response` object on HTTP 2xx. On a response
 *   carrying a body this is a wrapper around the original: status, statusText,
 *   headers, `url`, `redirected`, and `type` are preserved, and the body streams
 *   through unchanged under the deadline.
 * @throws {McpError} `ValidationError` for a URL or redirect target that is not
 *   `http:`/`https:` (`invalid_url`), for a redirect chain past 127 hops, or 20
 *   under `rejectPrivateIPs` (`too_many_redirects`, with `data.maxRedirects`), and,
 *   under `rejectPrivateIPs`, for a URL or redirect target at a non-global/reserved
 *   address (`private_address_blocked`). Thrown with no record here; the caller logs it.
 * @throws {McpError} `Timeout` if the exchange exceeds `timeoutMs`, logged at `info`
 *   since the caller decides whether it is a failure. Raised from the call itself
 *   when the deadline expires during an address check under `rejectPrivateIPs` or
 *   before headers, and from the body read when it expires during the stream. A
 *   deadline that expires while a non-2xx body is being captured cuts only the
 *   diagnostic text: the status-mapped error below is thrown instead.
 * @throws {McpError} `Timeout` with `data.errorSource: 'FetchSignalTimeout'` if the
 *   external signal aborts with a `TimeoutError` reason (a caller-side deadline),
 *   in any phase — a non-2xx body capture it cuts included, reported in place of the
 *   status. Outside `withRetry`'s default transient set, like `RequestCancelled`.
 * @throws {McpError} `RequestCancelled` if the request is cancelled via the external
 *   signal for any other reason — likewise from the body read when the cancellation
 *   lands mid-stream, and in place of the status when it cuts a non-2xx body capture.
 *   Logged at `info` and outside `withRetry`'s transient set.
 * @throws {McpError} A status-mapped code (`InvalidParams`/`Unauthorized`/`Forbidden`/
 *   `NotFound`/`RateLimited`/`ServiceUnavailable`/...) if the server returns a non-2xx
 *   status. `error.data` carries `{ status, statusText, body, retryAfter?, headers? }` —
 *   plus the legacy aliases `statusCode` (= `status`) and `responseBody` (= `body`), kept
 *   for existing consumers and slated for consolidation in a future major. `retryAfter` is
 *   the `Retry-After` header as whole seconds, whichever form it came in. `body` is
 *   `'Could not read response body'` when the capture failed or `timeoutMs` cut it.
 *   `body` and `responseBody` stay server-side: readable here and in the failure record,
 *   and left out of every client envelope unless `options.exposeErrorBody` is set. List a
 *   status in `options.expectedStatuses` to log it at `debug` rather than `error` (still thrown).
 * @throws {McpError} `ServiceUnavailable` if a network-level error occurs — before the
 *   headers, or from the body read when a 2xx body fails mid-stream, a compressed one
 *   that is cut off or corrupt included; so do an unparseable redirect `Location` and
 *   an `AbortError` neither signal raised — chaining the runtime's or the decoder's
 *   error as `cause` so its `code` (`ECONNREFUSED`, `ConnectionRefused`,
 *   `Z_BUF_ERROR`) survives; the failure record, at `info`, carries it as
 *   `causeChain`. A cancelled 2xx body writes no record.
 * @example
 * ```ts
 * // Basic GET with a 5-second timeout
 * const response = await fetchWithTimeout(
 *   'https://api.example.com/data',
 *   5000,
 *   ctx,
 * );
 * const data = await response.json();
 *
 * // POST with SSRF protection and caller-cancellable signal
 * const response = await fetchWithTimeout(
 *   userProvidedUrl,
 *   10_000,
 *   ctx,
 *   {
 *     method: 'POST',
 *     headers: { 'Content-Type': 'application/json' },
 *     body: JSON.stringify(payload),
 *     rejectPrivateIPs: true,
 *     signal: ctx.signal,
 *   },
 * );
 * ```
 */
export async function fetchWithTimeout(
  url: string | URL,
  timeoutMs: number,
  context: RequestContext,
  options?: FetchWithTimeoutOptions,
): Promise<Response> {
  // Strip custom options before passing to native fetch
  const {
    rejectPrivateIPs: rejectPrivate = false,
    signal: externalSignal,
    expectedStatuses,
    errorBodyLimit = ERROR_BODY_LIMIT,
    errorHeaders,
    exposeErrorBody = false,
    ...fetchInit
  } = options ?? {};

  // A private name or literal address is refused before a signal is read or a timer
  // armed. DNS is checked in the `try` below, under the request's own signal.
  const parsedUrl = parseHttpUrl(url.toString());
  if (rejectPrivate) assertNotPrivateHost(parsedUrl);

  const operationDescription = `fetch ${fetchInit.method || 'GET'} ${redactUrl(parsedUrl)}`;

  // Use AbortController instead of AbortSignal.timeout() for cross-runtime compatibility
  // (AbortSignal.timeout() can fail in Bun's stdio transport due to realm mismatch)
  const controller = new AbortController();
  /**
   * Abort with a real exception, not a string. `fetch` rejects with the abort
   * reason *value*, so a string reason produces a rejection that no
   * `instanceof Error` branch can classify — the timeout then falls through to
   * the generic network-error wrapper. A `TimeoutError` DOMException is what
   * `AbortSignal.timeout()` itself raises, and holding the instance lets the
   * catch block identity-match it: a caller signal that aborts with its own
   * `TimeoutError` is the caller's deadline (`FetchSignalTimeout`), never
   * mistaken for this helper's `timeoutMs` (`FetchTimeout`).
   */
  const timeoutReason = new DOMException(
    `${operationDescription} timed out after ${timeoutMs}ms.`,
    'TimeoutError',
  );
  const timeoutId = setTimeout(() => controller.abort(timeoutReason), timeoutMs);

  // Compose the timeout signal with any caller-supplied signal. AbortSignal.any
  // is available on all supported floors (Node ≥24, Bun ≥1.4, workerd).
  const fetchSignal = externalSignal
    ? AbortSignal.any([controller.signal, externalSignal])
    : controller.signal;

  /**
   * Set once the deadline has been handed to the response body, so the `finally`
   * below leaves it armed for the caller's read instead of disarming it at return.
   */
  let deadlineFollowsBody = false;
  /**
   * Every failure below logs `context`; its thrown `data` reaches the client, a
   * captured body aside (#590), and carries no request metadata (#548). A
   * timeout, a cancellation, and a network failure are recorded at `info`: the
   * caller decides whether one is a failure — it may retry into a success or
   * keep a partial body — and a tool, resource, or prompt handler that lets one
   * escape gets its `error` record, `causeChain` included, from its factory.
   */
  const timeoutFailure = (): McpError => {
    logger.info(
      `${operationDescription} timed out after ${timeoutMs}ms.`,
      withExtra(context, { errorSource: 'FetchTimeout' }),
    );
    return timeout(`${operationDescription} timed out.`, { errorSource: 'FetchTimeout' });
  };
  const abortedFailure = (): McpError => {
    /**
     * A caller signal carrying a `TimeoutError` reason — `AbortSignal.timeout()`,
     * or an `AbortSignal.any` one of whose members is — fired on a deadline, not
     * because anyone withdrew the request. The name is matched rather than
     * `instanceof DOMException`, which a cross-realm reason can fail, and both
     * fields are read with `readField`, since a reason's getter can throw.
     */
    const reason: unknown = externalSignal?.reason;
    if (
      typeof reason === 'object' &&
      reason !== null &&
      readField(reason, 'name') === 'TimeoutError'
    ) {
      /**
       * The deadline's own words name the budget it enforced, and attribute it
       * to no one: the client reading the message is not "the caller". The
       * reason is server-authored text, so a URL in it is reduced like any
       * runtime text quoted here.
       */
      const reasonMessage = readField(reason, 'message');
      const message =
        typeof reasonMessage === 'string' &&
        reasonMessage !== UNREADABLE &&
        reasonMessage.trim() !== ''
          ? `${operationDescription}: ${redactEmbeddedUrls(reasonMessage)}`
          : `${operationDescription} timed out.`;
      logger.info(message, withExtra(context, { errorSource: 'FetchSignalTimeout' }));
      return timeout(message, { errorSource: 'FetchSignalTimeout' });
    }
    logger.info(
      `${operationDescription} aborted by caller.`,
      withExtra(context, { errorSource: 'FetchAborted' }),
    );
    // The caller went away — this server did nothing wrong, and there is nobody
    // left to retry for. `RequestCancelled` is deliberately outside
    // `withRetry`'s transient set.
    return requestCancelled(`${operationDescription} was aborted.`, {
      errorSource: 'FetchAborted',
    });
  };
  /**
   * The failure an aborted request ends in, `undefined` while neither signal has
   * fired. Read from the signals, not from the rejection: `fetch`, a body read,
   * and the address check each reject with the abort *reason*, which may be any
   * value — a string, a plain object — so an `instanceof Error` gate would drop
   * both our own timeout and a caller's custom reason into `networkFailure`.
   */
  const signalFailure = (): McpError | undefined => {
    if (controller.signal.reason === timeoutReason) return timeoutFailure();
    // A client disconnect, or a caller deadline, told apart by its reason.
    return fetchSignal.aborted ? abortedFailure() : undefined;
  };
  /**
   * A failure of the exchange that neither signal raised — before the headers,
   * or partway through a 2xx body. An `AbortError` lands here too when neither
   * signal aborted: nobody withdrew the request, so it is an upstream or runtime
   * failure like any other, inside `withRetry`'s transient set.
   */
  const networkFailure = (error: unknown): McpError => {
    const errorMessage = redactEmbeddedUrls(error instanceof Error ? error.message : String(error));
    /**
     * The runtime's rejection is chained as the wrapper's `cause`, where
     * `handleError` reads its message into the logged `rootCause` and cause
     * chain. A URL it quotes is redacted on the rejection itself first; its
     * identity, `code`, and every other field stay as the runtime set them. A
     * rejection whose `message` cannot be written is chained as a stand-in instead.
     */
    const cause =
      error instanceof Error && !(error instanceof McpError)
        ? withRedactedMessage(error, errorMessage)
        : error;
    const originalErrorName = error instanceof Error ? error.name : 'UnknownError';
    const causeChain = causeChainForLog(cause);
    logger.info(
      `Network error during ${operationDescription}: ${errorMessage}`,
      withExtra(context, {
        originalErrorName,
        errorSource: 'FetchNetworkError',
        ...(causeChain && { causeChain }),
      }),
    );

    if (error instanceof McpError) return error;

    // A non-`Error` rejection carries no transport code, and chaining its raw
    // text would put back the URL `errorMessage` redacted.
    return serviceUnavailable(
      `Network error during ${operationDescription}: ${errorMessage}`,
      { originalErrorName, errorSource: 'FetchNetworkErrorWrapper' },
      cause instanceof Error ? { cause } : undefined,
    );
  };

  /** When the first request went out; `undefined` until then, and nothing is measured without one. */
  let startTime: number | undefined;
  const method = (fetchInit.method ?? 'GET').toUpperCase();
  let statusCode = 0;
  /**
   * What a target's check rejected with, or the refusal of a hop past the limit,
   * held so the catch below can tell it from a `fetch` rejection by identity
   * rather than by type.
   */
  let refusal: unknown;
  const holdRefusal = (check: Promise<void>): Promise<void> =>
    check.catch((rejection: unknown) => {
      refusal = rejection;
      throw rejection;
    });
  /**
   * The failure the non-2xx branch already classified and logged — the
   * status-mapped error, or the caller abort that cut its body capture — held
   * so the catch below rethrows it by identity instead of classifying it again
   * against signals that may have fired since.
   */
  let responseFailure: McpError | undefined;

  try {
    if (rejectPrivate) await holdRefusal(assertDnsNotPrivate(parsedUrl, fetchSignal));

    logger.debug(`Attempting ${operationDescription} with ${timeoutMs}ms timeout.`, context);

    const maxRedirects = rejectPrivate ? MAX_SSRF_REDIRECTS : MAX_REDIRECTS;
    /**
     * Without the guard a caller's `redirect: 'manual'` or `'error'` opts out of
     * following; the guard follows under every mode, as it always has.
     */
    const follows = rejectPrivate || (fetchInit.redirect ?? 'follow') === 'follow';
    /**
     * Every hop is fetched under `manual`, so the runtime never follows on its own
     * (each one refuses different chains) and this loop decides every redirect.
     * The caller's `url` goes to `fetch` as given; each later hop is the
     * previous one's `init` rewritten by {@link redirectInit}.
     */
    const undecodedInit = withManualDecoding(fetchInit);
    let init: RequestInit = {
      ...(undecodedInit ?? fetchInit),
      redirect: 'manual',
      signal: fetchSignal,
    };
    let target: string | URL = url;
    let currentUrl = parsedUrl;
    let redirectCount = 0;

    startTime = performance.now();
    for (;;) {
      const response = await fetch(target, init);
      const { status } = response;

      /**
       * Follow a redirect status that names its target, unless the body is a
       * stream, which only a 303 can follow, since it drops the body. Anything
       * else is a final response, as native following returns it (a 3xx with no
       * `Location`, a 300, a 304), and fails below like any other non-2xx.
       */
      const location =
        follows && REDIRECT_STATUS.has(status) && (status === 303 || !isStreamBody(init.body))
          ? response.headers.get('location')
          : null;
      if (location) {
        await response.body?.cancel().catch(() => undefined);
        redirectCount++;
        if (redirectCount > maxRedirects) {
          refusal = validationError(
            `Too many redirects (${maxRedirects}) — possible redirect loop`,
            {
              maxRedirects,
              reason: 'too_many_redirects',
              recovery: {
                hint: `Request the final URL directly instead of one that redirects more than ${maxRedirects} times.`,
              },
            },
          );
          throw refusal;
        }

        // An unparseable `Location` is a malformed response, not a refusal of its target.
        const next = new URL(location, currentUrl);
        await holdRefusal(assertRedirectTarget(next, rejectPrivate, fetchSignal));

        logger.debug(
          `Following ${rejectPrivate ? 'validated ' : ''}redirect ${redirectCount}: ${redactUrl(next)}`,
          context,
        );
        init = redirectInit(init, status, currentUrl, next);
        currentUrl = next;
        target = next.href;
        continue;
      }

      statusCode = response.status;

      // A null-body response is returned untouched below, so its stream stays unlocked.
      const decodedBody =
        undecodedInit && !NULL_BODY_STATUS.has(status)
          ? decodeBody(response, fetchSignal)
          : undefined;

      if (!response.ok) {
        const responseBody = await readBoundedResponseText(
          decodedBody ? new Response(decodedBody) : response,
          errorBodyLimit,
          { scanBytes: ERROR_BODY_SCAN_LIMIT },
        ).catch(() => {
          /**
           * A caller signal that cut the capture outranks the status: the
           * caller withdrew the exchange, or its own deadline fired, before the
           * failure could be reported, and a retry could only reuse the fired
           * signal. `AbortSignal.any` keeps the reason of whichever signal
           * fired first, so `timeoutMs` firing ahead of the caller leaves its
           * own reason. A capture `timeoutMs` cut, or one that failed on its
           * own, still reports the status: the upstream already answered, and
           * `Retry-After`, a 501's opt-out, and `expectedStatuses` hang on it.
           */
          if (fetchSignal.aborted && fetchSignal.reason !== timeoutReason) {
            responseFailure = abortedFailure();
            throw responseFailure;
          }
          return 'Could not read response body';
        });
        // Callers that treat a status as expected (e.g. 404 → empty result) get a
        // debug line instead of error; the thrown McpError below is unchanged.
        const logMessage = `Fetch failed for ${redactUrl(currentUrl)} with status ${response.status}.`;
        const logPayload = withExtra(context, {
          statusCode: response.status,
          statusText: response.statusText,
          responseBody,
          errorSource: 'FetchHttpError',
        });
        if (expectedStatuses?.includes(response.status)) {
          logger.debug(logMessage, logPayload);
        } else {
          logger.error(logMessage, logPayload);
        }
        const code = httpStatusToErrorCode(response.status) ?? JsonRpcErrorCode.InternalError;
        responseFailure = new McpError(
          code,
          `Fetch failed for ${redactUrl(currentUrl)}. Status: ${response.status}`,
          {
            // Canonical (Fetch `Response`-aligned) field names.
            status: response.status,
            statusText: response.statusText,
            body: responseBody,
            // Legacy aliases — kept for consumers reading the original shape;
            // slated for consolidation onto `status`/`body` in a future major.
            statusCode: response.status,
            responseBody,
            ...retryAfterField(response.headers),
            ...httpStatusRetryability(response.status),
            ...selectErrorHeaders(response.headers, errorHeaders),
            errorSource: 'FetchHttpError',
            // The upstream's own text stays server-side unless the call opts in (#590).
            ...(!exposeErrorBody && serverOnlyFields(['body', 'responseBody'])),
          },
        );
        throw responseFailure;
      }

      logger.debug(
        `Successfully fetched ${redactUrl(currentUrl)}. Status: ${response.status}`,
        context,
      );

      if (redirectCount > 0) markRedirected(response, currentUrl);

      // Nothing left to read (HEAD, 204, …) — the exchange is over, disarm at return.
      if (!response.body || NULL_BODY_STATUS.has(response.status)) return response;

      deadlineFollowsBody = true;
      /**
       * The deadline now outlives this call, so it must stop holding the event
       * loop open: a caller that reads the status and drops the response would
       * otherwise pin the runtime for the rest of `timeoutMs`. Unref'd, the
       * abort still fires in any process with work left to do — a server, which
       * is where a stalled socket actually needs closing.
       */
      (timeoutId as { unref?: () => void }).unref?.();
      return withBodyDeadline(response, decodedBody ?? response.body, {
        settle: () => clearTimeout(timeoutId),
        classify: (error) => signalFailure() ?? networkFailure(error),
      });
    }
  } catch (error: unknown) {
    // The non-OK branch already classified and logged its failure — a status
    // at the severity the caller asked for (`expectedStatuses` → debug), or the
    // caller abort that cut the capture. Re-throw it as-is instead of
    // relabeling it and logging it again.
    if (responseFailure && error === responseFailure) throw error;

    // A rejection named `AbortError` with neither signal aborted is no abort of
    // ours, and falls through to the network failure below.
    const aborted = signalFailure();
    if (aborted) throw aborted;

    /**
     * A target's refusal — one the guard blocks, a redirect's non-HTTP scheme, too
     * many hops — is a policy refusal, not a failed exchange: thrown with no record
     * here, so the caller logs it at the severity its own contract declares. A
     * deadline that fired first still reports the deadline, above.
     */
    if (refusal !== undefined && error === refusal) throw error;

    throw networkFailure(error);
  } finally {
    if (!deadlineFollowsBody) clearTimeout(timeoutId);
    if (startTime !== undefined) {
      const durationS = (performance.now() - startTime) / 1000;
      const attrs: Record<string, string | number> = {
        'http.request.method': method,
        'server.address': parsedUrl.hostname,
      };
      if (statusCode > 0) {
        attrs['http.response.status_code'] = statusCode;
      }
      getHttpClientMetrics().clientDurationHistogram.record(durationS, attrs);
    }
  }
}
