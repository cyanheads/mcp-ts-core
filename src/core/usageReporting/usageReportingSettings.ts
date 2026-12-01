/**
 * @fileoverview Decides whether usage reports are on, and where they go, from
 * the author's `createApp({ usageReporting })` option and the user's
 * environment (#906). Reporting needs both: the author names an endpoint, the
 * user sets `MCP_USAGE_REPORTING`, and `DO_NOT_TRACK` overrides either.
 *
 * The two sides fail differently. An invalid author endpoint is a bug in the
 * server and fails startup; a bad user value never does — it turns reporting
 * off and says why. That is also why this parse is separate from the core
 * config schema, where any invalid value fails the whole parse.
 * @module src/core/usageReporting/usageReportingSettings
 */
import { z } from 'zod';

import { normalizeEnv } from '@/config/envValue.js';
import { configurationError } from '@/types-global/errors.js';

/** Whether reports are sent, and where; a user value that turned them off says why. */
export type UsageReportingSettings =
  | { enabled: true; endpoint: URL }
  | { enabled: false; warning?: string };

/** `data.reason` of the `ConfigurationError` an invalid author endpoint raises. */
const INVALID_ENDPOINT_REASON = 'invalid_usage_reporting_endpoint';

/** Hosts a plain `http:` endpoint may name, spelled as `URL#hostname` normalizes them. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The `DO_NOT_TRACK` values that leave reporting to `MCP_USAGE_REPORTING`; any other disables it. */
const DO_NOT_TRACK_UNSET_VALUES = new Set(['0', 'false', 'no', 'off']);

const reportingFlag = z.stringbool();

type EndpointCheck = { valid: true; url: URL } | { valid: false; problem: string };

/**
 * Checks an endpoint against the one-way rules: it parses, carries no
 * credentials, and uses `https:` — plain `http:` only on a loopback host. The
 * problem text never repeats the raw value, which could hold a credential.
 */
function checkEndpoint(raw: string): EndpointCheck {
  const url = URL.parse(raw);
  if (!url) return { valid: false, problem: 'is not a valid URL' };
  if (url.username !== '' || url.password !== '') {
    return { valid: false, problem: 'must not carry a username or password' };
  }
  if (url.protocol === 'https:') return { valid: true, url };
  if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) return { valid: true, url };
  return {
    valid: false,
    problem: `must use https: (http: only on localhost, 127.0.0.1, or [::1]); got ${url.protocol}//${url.host}`,
  };
}

/**
 * Resolves the usage-reporting settings once, at startup, after `.env` has
 * loaded. Blank and unsubstituted `${…}` values read as unset. The user's
 * variables are read only when the author configured an endpoint, so
 * `MCP_USAGE_REPORTING_ENDPOINT` can redirect a server's reports but never
 * turn them on for a server that sends none.
 *
 * @throws {McpError} `ConfigurationError` (`data.reason`
 *   `invalid_usage_reporting_endpoint`) when `option.endpoint` is invalid,
 *   whatever the user's variables say.
 */
export function resolveUsageReporting(
  option: { endpoint: string } | undefined,
  env: NodeJS.ProcessEnv,
): UsageReportingSettings {
  if (option === undefined) return { enabled: false };

  const authored = checkEndpoint(option.endpoint);
  if (!authored.valid) {
    throw configurationError(`createApp usageReporting.endpoint ${authored.problem}.`, {
      reason: INVALID_ENDPOINT_REASON,
    });
  }

  const {
    DO_NOT_TRACK: doNotTrack,
    MCP_USAGE_REPORTING: flag,
    MCP_USAGE_REPORTING_ENDPOINT: override,
  } = normalizeEnv({
    DO_NOT_TRACK: env.DO_NOT_TRACK,
    MCP_USAGE_REPORTING: env.MCP_USAGE_REPORTING,
    MCP_USAGE_REPORTING_ENDPOINT: env.MCP_USAGE_REPORTING_ENDPOINT,
  });

  if (doNotTrack !== undefined && !DO_NOT_TRACK_UNSET_VALUES.has(doNotTrack.trim().toLowerCase())) {
    return { enabled: false };
  }
  if (flag === undefined) return { enabled: false };

  const optedIn = reportingFlag.safeParse(flag);
  if (!optedIn.success) {
    return {
      enabled: false,
      warning: `Usage reporting is off: MCP_USAGE_REPORTING=${JSON.stringify(flag)} is not a boolean (use true or false).`,
    };
  }
  if (!optedIn.data) return { enabled: false };
  if (override === undefined) return { enabled: true, endpoint: authored.url };

  const redirected = checkEndpoint(override);
  if (!redirected.valid) {
    return {
      enabled: false,
      warning: `Usage reporting is off: MCP_USAGE_REPORTING_ENDPOINT ${redirected.problem}.`,
    };
  }
  return { enabled: true, endpoint: redirected.url };
}
