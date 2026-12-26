/**
 * @fileoverview The recovery hint a failed upstream call carries when neither
 * the throw site nor the definition's `errors[]` contract supplies one: whether
 * repeating the call can help, how long to wait, and who has to act when it
 * cannot. Applied at the handler boundary, never to the thrown error.
 * @module src/utils/network/upstreamRecovery
 */
import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { retryAfterToMs } from '@/utils/network/retryAfter.js';

/** `fetchWithTimeout`'s `data.errorSource` values for an exchange the upstream failed. */
const UPSTREAM_ERROR_SOURCES = new Set<unknown>([
  'FetchHttpError',
  'FetchNetworkErrorWrapper',
  'FetchSignalTimeout',
  'FetchTimeout',
]);

const WONT_HELP =
  'Repeating this call will not help. Change the request, or report the failure to the server operator.';

/** The annotation hints that settle whether repeating a call is safe. */
interface RepeatHints {
  readonly idempotentHint?: boolean | undefined;
  readonly readOnlyHint?: boolean | undefined;
}

/**
 * Whether a call can be repeated without applying a change twice. An
 * unannotated tool counts as one that may write, the protocol's own default.
 */
export function isRepeatSafe(annotations: RepeatHints | undefined): boolean {
  return annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
}

function isErrorStatus(value: unknown): boolean {
  return typeof value === 'number' && value >= 400 && value < 600;
}

/** A wait as a reader takes it: seconds up to two minutes, then rounded up to a larger unit. */
function describeWait(waitMs: number): string {
  const inUnits = (unitMs: number, unit: string) => {
    const count = Math.ceil(waitMs / unitMs);
    return `${count} ${unit}${count === 1 ? '' : 's'}`;
  };
  if (waitMs <= 120_000) return inUnits(1_000, 'second');
  if (waitMs <= 7_200_000) return inUnits(60_000, 'minute');
  if (waitMs <= 172_800_000) return inUnits(3_600_000, 'hour');
  return inUnits(86_400_000, 'day');
}

/**
 * The default hint for a failure with `code` and `data`, or `undefined` when the
 * framework cannot say what would help.
 *
 * `RateLimited` gets one from the code alone. The rest need evidence in `data`
 * that an upstream call failed (a 4xx/5xx `status`, a `fetchWithTimeout`
 * `errorSource`, `withRetry`'s `retryAttempts`), because the same codes also
 * report failures of this server, where waiting changes nothing. A 404 gets
 * none: a missing record and a wrong endpoint look alike from here.
 *
 * `repeatSafe: false` adds a check before repeating a call that timed out or
 * failed midway, since the change it asked for may already have been made.
 */
export function upstreamRecoveryHint(
  code: unknown,
  data: Record<string, unknown> | undefined,
  repeatSafe: boolean,
): string | undefined {
  const fromUpstream =
    isErrorStatus(data?.status) ||
    isErrorStatus(data?.statusCode) ||
    UPSTREAM_ERROR_SOURCES.has(data?.errorSource) ||
    typeof data?.retryAttempts === 'number';
  if (!fromUpstream && code !== JsonRpcErrorCode.RateLimited) return;

  const waitMs = retryAfterToMs(data?.retryAfter);
  // No wait named, one already over, or a string of digits too long to be a number.
  const wait = waitMs && Number.isFinite(waitMs) ? describeWait(waitMs) : 'a short time';
  const checkFirst = repeatSafe
    ? ''
    : ' If this call makes a change, check whether it was made before repeating it.';

  switch (code) {
    case JsonRpcErrorCode.RateLimited:
      if (data?.retryable === false) return WONT_HELP;
      return `A request limit was reached. Wait ${wait} before repeating this call, and send fewer calls at once.`;
    case JsonRpcErrorCode.ServiceUnavailable:
      if (data?.retryable === false) return WONT_HELP;
      return `The upstream service is failing or unreachable, and nothing shows that this request was wrong. Wait ${wait}, then repeat the same call.${checkFirst}`;
    case JsonRpcErrorCode.Timeout:
      if (data?.retryable === false) return WONT_HELP;
      return `The upstream service did not answer in time. Wait ${wait}, then repeat the call; a narrower request may answer sooner.${checkFirst}`;
    case JsonRpcErrorCode.Unauthorized:
      return 'The upstream service rejected the credentials used for this request. Repeating the call will not help until they are corrected or renewed.';
    case JsonRpcErrorCode.Forbidden:
      return 'The upstream service refused this request, and repeating it is unlikely to help. A different request may still work; if every call is refused, the server operator needs to check the access this server has.';
    default:
      return;
  }
}
