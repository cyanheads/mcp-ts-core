/**
 * @fileoverview Everything the framework reads as a `Retry-After` wait. A
 * response header is read once, by the HTTP helper that raises the error, into
 * whole seconds on `data.retryAfter`; `withRetry`, the pacer's cooldown gate,
 * and the default recovery hint then read that field back in milliseconds,
 * accepting a string too, for an error a server builds itself.
 * @module src/utils/network/retryAfter
 */
import { readErrorData } from '@/utils/internal/error-handler/helpers.js';

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MONTH = `(?<month>${MONTHS.join('|')})`;
const TIME = String.raw`(?<hour>[01]\d|2[0-3]):(?<minute>[0-5]\d):(?<second>[0-5]\d|60)`;

/**
 * The three RFC 9110 §5.6.7 date forms, all UTC: the current one, RFC 850's
 * with its two-digit year, and asctime's, which names no zone. Matched here
 * rather than by `Date.parse`, which reads `1.5` and `retry in 5` as dates too,
 * and asctime's form in the server's own zone.
 */
const HTTP_DATE_FORMS: readonly RegExp[] = [
  // Sun, 06 Nov 1994 08:49:37 GMT
  new RegExp(
    String.raw`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) ${MONTH} (?<year>\d{4}) ${TIME} GMT$`,
  ),
  // Sunday, 06-Nov-94 08:49:37 GMT
  new RegExp(
    String.raw`^(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (?<day>\d{2})-${MONTH}-(?<year>\d{2}) ${TIME} GMT$`,
  ),
  // Sun Nov  6 08:49:37 1994
  new RegExp(
    String.raw`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${MONTH} (?<day>[ \d]\d) ${TIME} (?<year>\d{4})$`,
  ),
];

/** The instant an RFC 9110 date names, or `undefined` for any other text and for a day its month lacks. */
function parseHttpDate(text: string, now: number): number | undefined {
  for (const form of HTTP_DATE_FORMS) {
    const parts = form.exec(text)?.groups;
    if (!parts) continue;
    const digits = Number(parts.year);
    /**
     * A two-digit year is the nearest one ending in those digits: RFC 9110
     * reads one that seems more than 50 years ahead as past.
     */
    const year =
      parts.year?.length === 2
        ? digits + 100 * Math.round((new Date(now).getUTCFullYear() - digits) / 100)
        : digits;
    const month = MONTHS.indexOf(parts.month as (typeof MONTHS)[number]);
    const day = Number(parts.day);
    if (new Date(Date.UTC(year, month, day)).getUTCDate() !== day) return;
    return Date.UTC(
      year,
      month,
      day,
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
  }
  return;
}

/**
 * The `retryAfter` field an HTTP helper puts on `error.data`: the response's
 * `Retry-After` header as whole, non-negative seconds, whichever RFC 9110
 * §10.2.3 form it came in. A date becomes the seconds until it, rounded up so
 * a retry never lands before the upstream allows one, and `0` once it is past.
 * `undefined`, so a spread adds nothing, when there is no header or it is
 * neither form (`1.5`, `-5`, `retry in 5`, a count past the safe integers).
 */
export function retryAfterField(headers: Headers): { retryAfter: number } | undefined {
  const header = headers.get('retry-after')?.trim();
  if (!header) return;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? { retryAfter: seconds } : undefined;
  }
  const now = Date.now();
  const at = parseHttpDate(header, now);
  return at === undefined ? undefined : { retryAfter: Math.max(0, Math.ceil((at - now) / 1000)) };
}

/**
 * The wait an error's `data.retryAfter` names, in milliseconds, so a retry delay
 * can honor what the upstream asked for instead of blind exponential backoff.
 * `undefined` when the error names none that can be read, and callers fall back
 * to backoff. Module-level, not public: a server reads `data.retryAfter`.
 */
export function parseRetryAfterMs(error: unknown): number | undefined {
  // Guarded reads: a `data` that throws on read carries no hint (#701).
  return retryAfterToMs(readErrorData(error)?.retryAfter);
}

/**
 * {@link parseRetryAfterMs} for a `data.retryAfter` value already read off its
 * error. A number is seconds, as {@link retryAfterField} and the framework's
 * own rate limiters write it. A string comes from a server that copied a header
 * itself: digits are seconds, and anything else `Date.parse` reads is an
 * instant, `0` once it is past.
 */
export function retryAfterToMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw * 1000 : undefined;
  }
  if (typeof raw !== 'string') return;

  const trimmed = raw.trim();
  if (trimmed === '') return;

  // Digits first: `Date.parse` would read a value like "120" as a calendar year.
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;

  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return;
  return Math.max(0, dateMs - Date.now());
}
