/**
 * @fileoverview Helpers for converting HTTP `Response` objects into properly
 * classified `McpError` instances. Replaces the hand-rolled status → code ladder
 * that consumer servers tend to write (and get wrong, especially for 401/403/408).
 * @module src/utils/network/httpError
 */

import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { serverOnlyFields } from '@/utils/internal/error-handler/helpers.js';
import { readBoundedResponseText } from '@/utils/network/responseBody.js';
import { retryAfterField } from '@/utils/network/retryAfter.js';

/**
 * Maps an HTTP status code to a `JsonRpcErrorCode`. Covers the full client/server
 * 4xx/5xx range, with specific mappings for the codes most upstream APIs use to
 * signal authoritative outcomes (auth failures, conflicts, validation, rate limits).
 *
 * Returns `undefined` when the status is in the 1xx/2xx range — those are not
 * errors and the caller should not be invoking error mapping on them.
 *
 * A 3xx does reach error mapping whenever it is not followed, and `!response.ok`
 * then throws. From a native `fetch`: under `redirect: 'manual'` the caller gets
 * the redirect back rather than the followed response, a 300 or 304 comes back
 * under every redirect mode, and a 301, 302, 303, 307, or 308 with no `Location`
 * comes back under `follow` too (`redirect: 'error'` rejects one as a network
 * error). `fetchWithTimeout` follows redirects itself and hands a 3xx on in every
 * mode when it has no `Location`, is a status native following leaves alone (a
 * 300, a 304), or answers a stream body with anything but a 303; without
 * `rejectPrivateIPs`, also under `manual` and `error` alike. It maps like an unlisted
 * 4xx — the request as sent cannot be served at this URL — which also keeps it
 * out of `withRetry`'s transient set, since re-issuing it returns the same redirect.
 *
 * | Status | Code |
 * |:-------|:-----|
 * | 3xx | `InvalidRequest` |
 * | 400 | `InvalidParams` |
 * | 401 | `Unauthorized` |
 * | 402 | `Forbidden` (payment-required, treated as access denial) |
 * | 403 | `Forbidden` |
 * | 404 | `NotFound` |
 * | 405, 406, 410, 415 | `InvalidRequest` |
 * | 408 | `Timeout` |
 * | 409 | `Conflict` |
 * | 412, 416, 417 | `InvalidRequest` |
 * | 422 | `ValidationError` |
 * | 423, 424 | `Conflict` |
 * | 425 | `Timeout` |
 * | 428 | `InvalidRequest` |
 * | 429 | `RateLimited` |
 * | 431, 451 | `InvalidRequest` |
 * | 4xx (other) | `InvalidRequest` |
 * | 504 | `Timeout` |
 * | 5xx (other) | `ServiceUnavailable` |
 *
 * No status maps to `InternalError` — that code means *this* server failed, and
 * a remote status can never establish that. A 5xx is an upstream-origin failure,
 * so it also picks up the default `withRetry` transient policy. The one 5xx that
 * retry cannot help is 501 Not Implemented, which is permanent; that is expressed
 * out of band via {@link httpStatusRetryability} rather than by giving it a
 * non-transient code.
 */
export function httpStatusToErrorCode(status: number): JsonRpcErrorCode | undefined {
  if (status < 300) return;
  if (status < 400) return JsonRpcErrorCode.InvalidRequest;

  switch (status) {
    case 400:
      return JsonRpcErrorCode.InvalidParams;
    case 401:
      return JsonRpcErrorCode.Unauthorized;
    case 402:
    case 403:
      return JsonRpcErrorCode.Forbidden;
    case 404:
      return JsonRpcErrorCode.NotFound;
    case 408:
      return JsonRpcErrorCode.Timeout;
    case 409:
      return JsonRpcErrorCode.Conflict;
    case 422:
      return JsonRpcErrorCode.ValidationError;
    case 423:
    case 424:
      return JsonRpcErrorCode.Conflict;
    case 425:
      return JsonRpcErrorCode.Timeout;
    case 429:
      return JsonRpcErrorCode.RateLimited;
    case 504:
      return JsonRpcErrorCode.Timeout;
    default:
      return status >= 500 ? JsonRpcErrorCode.ServiceUnavailable : JsonRpcErrorCode.InvalidRequest;
  }
}

/**
 * The retryability an HTTP status settles on its own, as a fragment to spread
 * into an `McpError`'s `data`. `undefined` when the status carries no verdict,
 * so the spread adds nothing and `withRetry`'s code-based classification decides.
 *
 * Only 501 Not Implemented qualifies: the upstream is declaring the method
 * absent, so every retry returns the same answer. It still classifies as
 * `ServiceUnavailable`, which is in `withRetry`'s transient set, so
 * `data.retryable: false` is what keeps it out of the loop. A 500 gets no
 * verdict — the upstream may well recover. Both HTTP helpers route through here
 * so the two cannot drift apart.
 */
export function httpStatusRetryability(status: number): { retryable: false } | undefined {
  return status === 501 ? { retryable: false } : undefined;
}

/**
 * Response headers no selector can reach. `set-cookie` is credential-bearing,
 * and `Headers.get()` joins its values into a string that is not a valid
 * reconstruction of the field, so capturing it would leak a secret and misreport
 * it at the same time.
 */
const NEVER_CAPTURED_HEADERS = new Set(['set-cookie']);

/**
 * The selected response headers as a fragment to spread into an `McpError`'s
 * `data`, mirroring {@link httpStatusRetryability}'s shape: `undefined` when
 * nothing was captured, so the spread adds no `headers` key at all.
 *
 * Selection is case-insensitive and keys are lowercased, so `['X-Request-Id']`
 * and `['x-request-id']` collapse to one `headers['x-request-id']` entry.
 * Presence follows `Headers.has()` — a header carried with an empty value is
 * captured as `''`, one the response does not carry adds no key — and a
 * multi-valued field is captured comma-joined, as `Headers.get()` returns it.
 *
 * Every captured value reaches the MCP client as `structuredContent.error.data`,
 * which is why capture is an explicit allowlist rather than a redacted copy of
 * every header: an arbitrary upstream header name can carry a secret, so no
 * field-name redactor can make the default safe. Both HTTP helpers route through
 * here so the two cannot drift apart.
 */
export function selectErrorHeaders(
  headers: Headers,
  selector: readonly string[] | undefined,
): { headers: Record<string, string> } | undefined {
  if (!selector?.length) return;

  const captured: Record<string, string> = {};
  for (const name of selector) {
    const key = name.toLowerCase();
    if (NEVER_CAPTURED_HEADERS.has(key) || !headers.has(key)) continue;
    captured[key] = headers.get(key) ?? '';
  }

  return Object.keys(captured).length > 0 ? { headers: captured } : undefined;
}

/** Configuration for {@link httpErrorFromResponse}. */
export interface HttpErrorFromResponseOptions {
  /**
   * Maximum number of bytes captured from the response body when `captureBody`
   * is enabled. Larger bodies are truncated. Default: `500`.
   */
  bodyLimit?: number;
  /**
   * Read the response body and include it (truncated) in `error.data.body` and
   * `error.data.responseBody`, where server code reads it and the log record
   * writes it; the client receives it only under
   * {@link HttpErrorFromResponseOptions.exposeBody}. Default: `true`. Set `false`
   * if the body has already been consumed elsewhere, for binary responses where
   * text capture is not useful, or to keep the body out of the logs as well.
   */
  captureBody?: boolean;
  /**
   * Underlying cause for the `cause` chain. Useful when wrapping a fetch error
   * that already has its own context.
   */
  cause?: unknown;
  /**
   * Override the default status → code mapping for specific cases. Return
   * `undefined` to fall through to the default mapping.
   */
  codeOverride?: (status: number) => JsonRpcErrorCode | undefined;
  /**
   * Additional fields merged into `error.data`. Always includes
   * `{ status, statusText, body? }` from the response itself, plus the legacy
   * aliases `statusCode` (= `status`) and `responseBody` (= `body`) for
   * consumers reading `fetchWithTimeout`'s shape — slated for consolidation in a
   * future major. A status whose failure is permanent also carries
   * `retryable: false` (see {@link httpStatusRetryability}). Fields passed here
   * override the defaults on key collision.
   *
   * `error.data` is forwarded to the client as `structuredContent.error.data`,
   * the captured body aside, so treat everything put here as client-visible — a
   * `body` or `responseBody` included, which replaces the captured one and
   * reaches the client as given.
   */
  data?: Record<string, unknown>;
  /**
   * Response headers to copy onto `error.data.headers` under lowercase keys —
   * provider budget headers (`x-ratelimit-remaining-usd`), a quota reset, a
   * request ID. Omitted or empty, no `headers` key is emitted. `set-cookie` is
   * never captured. See {@link selectErrorHeaders} for the selection semantics.
   *
   * Every selected value reaches the client alongside the rest of `error.data`,
   * so never name a header that carries a credential — and note that a
   * `Location` can itself carry a sensitive path, query, or token.
   */
  errorHeaders?: string[];
  /**
   * Send the captured body to the client with the rest of `error.data`, as
   * `structuredContent.error.data.body` and `responseBody`. Default: `false`:
   * the body stays on the server, readable on `error.data` and written to the
   * log record, and every client envelope — a tool's `structuredContent.error`,
   * a resource read's or prompt's JSON-RPC `error.data`, the HTTP transport's
   * error response — leaves it out, because an upstream's error text is written
   * for its own operators rather than for every caller. Opt in per call for an
   * upstream whose error text is safe and useful to the agent, such as a
   * validation message naming the rejected parameter. `content[]` never carries
   * the body either way.
   */
  exposeBody?: boolean;
  /**
   * Put the full `response.url` — path and query string included — on
   * `error.data.url`. Default: `false`, because `error.data` reaches the client
   * and an upstream request URL routinely carries user input, internal
   * identifiers, or an API key in its query string. The error message still
   * names the host either way. No key is added when `response.url` is empty.
   */
  includeUrl?: boolean;
  /**
   * Logical service name included in the error message
   * (e.g., `'NCBI'` → `"NCBI returned HTTP 429"`). When omitted, the message
   * uses the response URL host.
   */
  service?: string;
}

const DEFAULT_BODY_LIMIT = 500;

/**
 * Builds an `McpError` from an HTTP `Response`, with status-aware classification
 * and optional body capture.
 *
 * Reads the response body (consuming it) when `captureBody` is true, so callers
 * must `response.clone()` first if they intend to read the body elsewhere. The
 * `Retry-After` header is on `error.data.retryAfter` as whole seconds. The
 * captured body stays on the server: `error.data.body` and
 * `error.data.responseBody` read it, the log record writes it, and every client
 * envelope leaves it out unless `exposeBody` is set.
 *
 * Always returns an `McpError` even for 1xx/2xx — the caller is expected to have
 * verified `!response.ok` first, but the helper falls back to a sensible code
 * (`InternalError`) instead of silently producing nothing. A 3xx is a real
 * outcome here rather than a fallback: see {@link httpStatusToErrorCode}.
 *
 * @example
 * ```ts
 * const response = await fetch(url);
 * if (!response.ok) {
 *   throw await httpErrorFromResponse(response, {
 *     service: 'NCBI',
 *     data: { endpoint: 'esearch' },
 *   });
 * }
 * ```
 *
 * @example Wrapping a network failure
 * ```ts
 * try {
 *   const response = await fetch(url);
 *   if (!response.ok) {
 *     throw await httpErrorFromResponse(response, { service: 'NCBI' });
 *   }
 *   return await response.text();
 * } catch (error) {
 *   if (error instanceof McpError) throw error;
 *   throw serviceUnavailable('NCBI request failed', { endpoint: 'esearch' }, { cause: error });
 * }
 * ```
 */
export async function httpErrorFromResponse(
  response: Response,
  options: HttpErrorFromResponseOptions = {},
): Promise<McpError> {
  /**
   * The caller's frames, taken before the body read: past that `await` the
   * engine resumes this function from its task queue, with the caller no longer
   * on the stack. The error's stack starts at the caller's line, as an error
   * factory's does (#694).
   */
  const callSite: { stack?: string } = {};
  Error.captureStackTrace?.(callSite, httpErrorFromResponse);

  const {
    captureBody = true,
    bodyLimit = DEFAULT_BODY_LIMIT,
    includeUrl = false,
    service,
    data: extraData,
    cause,
    codeOverride,
    errorHeaders,
    exposeBody = false,
  } = options;

  const code =
    codeOverride?.(response.status) ??
    httpStatusToErrorCode(response.status) ??
    JsonRpcErrorCode.InternalError;

  const subject = service ?? safeHost(response.url) ?? 'Upstream';
  const statusText = response.statusText ? ` ${response.statusText}` : '';

  let body: string | undefined;
  if (captureBody) {
    try {
      body = await readBoundedResponseText(response, bodyLimit);
    } catch {
      /* body unreadable (already consumed, network error mid-stream) */
    }
  }

  /**
   * The captured body's keys, kept off the wire unless the call opts in. A key
   * the caller's `data` replaces holds the caller's own value, which reaches the
   * client as any caller field does.
   */
  const serverOnly =
    body === undefined || exposeBody
      ? []
      : ['body', 'responseBody'].filter((key) => !Object.hasOwn(extraData ?? {}, key));

  const data: Record<string, unknown> = {
    // The full URL is opt-in: `error.data` reaches the client, and a request URL
    // routinely carries user input or an API key in its query string.
    ...(includeUrl && response.url && { url: response.url }),
    // Canonical (Fetch `Response`-aligned) field names.
    status: response.status,
    statusText: response.statusText || undefined,
    ...(body !== undefined && { body }),
    // Legacy aliases — mirror fetchWithTimeout's original shape so a consumer can
    // classify either helper's error without knowing which raised it; slated for
    // consolidation onto `status`/`body` in a future major.
    statusCode: response.status,
    ...(body !== undefined && { responseBody: body }),
    ...retryAfterField(response.headers),
    ...httpStatusRetryability(response.status),
    ...selectErrorHeaders(response.headers, errorHeaders),
    ...serverOnlyFields(serverOnly),
    ...extraData,
  };

  const error = new McpError(
    code,
    `${subject} returned HTTP ${response.status}${statusText}.`,
    data,
    cause !== undefined ? { cause } : undefined,
  );
  // The call site's stack is a one-line header, then the caller's frames.
  const { stack: siteStack = '' } = callSite;
  const framesAt = siteStack.indexOf('\n');
  if (framesAt !== -1) error.stack = `${String(error)}${siteStack.slice(framesAt)}`;
  return error;
}

/** Returns the hostname from a URL string, or `undefined` if it can't be parsed. */
function safeHost(url: string): string | undefined {
  if (!url) return;
  try {
    return new URL(url).host;
  } catch {
    return;
  }
}
