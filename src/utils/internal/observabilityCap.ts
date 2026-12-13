/**
 * @fileoverview The length cap on caller-supplied strings that log records and
 * span attributes carry. A client sets the length of a resource URI, a JSON-RPC
 * id, or a tool argument's key, so a record carrying one whole is as large as
 * the client makes it; each such value is cut to a shared limit, with its uncut
 * length recorded beside it whenever the cut removed something. A resource URI
 * also loses the parts that carry secrets before it is cut.
 * @module src/utils/internal/observabilityCap
 */

/** The longest caller-supplied string a log record or span attribute carries. */
export const OBSERVABILITY_MAX_STRING_LENGTH = 1024;

/**
 * Bounds a caller-supplied string for a log record or span attribute: its first
 * `maxLength` characters (UTF-16 code units; the shared
 * {@link OBSERVABILITY_MAX_STRING_LENGTH} by default), and `length` — the uncut
 * length — only when the cut removed something. A cut never splits a surrogate
 * pair: when the last unit it would keep is a pair's high half, it ends one
 * unit earlier. The caller records `length` beside the value under its own
 * field name (`resourceUriLength`, `jsonRpcIdLength`).
 */
export function capForObservability(
  value: string,
  maxLength = OBSERVABILITY_MAX_STRING_LENGTH,
): { value: string; length?: number } {
  if (value.length <= maxLength) return { value };
  const end = isHighSurrogate(value.charCodeAt(maxLength - 1)) ? maxLength - 1 : maxLength;
  return { value: value.slice(0, end), length: value.length };
}

/**
 * Text a message carries whatever the caller sends: its first
 * {@link OBSERVABILITY_MAX_STRING_LENGTH} characters, ending `…` when that cut
 * removed something. An argument rejection cuts each issue line and hint
 * sentence (#648), since a line grows with the caller's keys and paths, a
 * union's branches, and an author's enum list; every other `ZodError`'s
 * one-line summary cuts only its first issue's rendered path and keeps the
 * message whole (#710).
 */
export function cutLine(text: string): string {
  if (text.length <= OBSERVABILITY_MAX_STRING_LENGTH) return text;
  return `${capForObservability(text).value}…`;
}

/**
 * A rejected caller value — a pagination cursor, a storage key or prefix — as
 * an error's `data` and its log record echo it: whole up to 50 characters, past
 * that its first 50 and `...`. The cut ends a unit early rather than split a
 * surrogate pair, since a lone half serializes to an escape strict JSON parsers
 * reject.
 */
export function echoRejected(value: string): string {
  return value.length > 50 ? `${capForObservability(value, 50).value}...` : value;
}

/** Whether `unit` is the high (leading) half of a UTF-16 surrogate pair. */
function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * A request's JSON-RPC id as log records carry it: `jsonRpcId` holds a number
 * or `null` as sent, and a string cut to its first
 * {@link OBSERVABILITY_MAX_STRING_LENGTH} characters, with `jsonRpcIdLength`
 * holding the uncut length when the cut removed something. Log fields only on
 * framework telemetry — no framework span or metric attribute carries it (MCP
 * SDK request spans carry `jsonrpc.request.id`, bounded by `sdkSpanProcessor`)
 * — and the response `id` stays whole.
 */
export function jsonRpcIdLogFields(id: string | number | null): {
  jsonRpcId: string | number | null;
  jsonRpcIdLength?: number;
} {
  if (typeof id !== 'string') return { jsonRpcId: id };
  const { value, length } = capForObservability(id);
  return { jsonRpcId: value, ...(length !== undefined && { jsonRpcIdLength: length }) };
}

/**
 * A resource URI as log records and span attributes carry it: userinfo, query,
 * and fragment stripped — they commonly carry credentials or caller secrets —
 * then cut to its first {@link OBSERVABILITY_MAX_STRING_LENGTH} characters,
 * since a client sets its length. `uriLength` is the uncut projection's length,
 * present only when the cut removed something. A value that does not parse as
 * a URL keeps what precedes its first `?` or `#` and still strips any
 * `scheme://userinfo@` authority prefix before the first `/`.
 * Observability-only: the request and the response keep the original URI.
 */
export function observableUri(uri: string): { uri: string; uriLength?: number } {
  const parsed = URL.parse(uri);
  let projection: string;
  if (parsed) {
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    projection = parsed.href;
  } else {
    const end = uri.search(/[?#]/);
    const beforeQuery = end === -1 ? uri : uri.slice(0, end);
    projection = beforeQuery.replace(/^([a-zA-Z][a-zA-Z\d+.-]*:\/\/)[^/]*@/, '$1');
  }
  const { value, length } = capForObservability(projection);
  return { uri: value, ...(length !== undefined && { uriLength: length }) };
}
