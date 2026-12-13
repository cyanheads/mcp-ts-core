/**
 * @fileoverview The sender of an opt-in usage report. Each flush takes the
 * recorder's open window, builds the report from it and the process identity,
 * parses it against the strict report schema (a report that fails is dropped
 * without a request), and POSTs it once to the effective endpoint: no
 * redirects, no credentials, the response body cancelled unread. Nothing in a
 * response configures the server, and a flush never rejects and never runs
 * past its timeout.
 * @module src/core/usageReporting/usageReporter
 */

import { FRAMEWORK_VERSION } from '@/config/index.js';
import {
  endpointInstallId,
  type InstallId,
  installIdDir,
  readInstallId,
} from '@/core/usageReporting/installId.js';
import { createUsageRecorder, type UsageRecorder } from '@/core/usageReporting/usageRecorder.js';
import { UsageReport } from '@/core/usageReporting/usageReport.js';
import { logger } from '@/utils/internal/logger.js';
import { requestContextService } from '@/utils/internal/requestContext.js';

export interface UsageReporterOptions {
  /** `resolveAppRoot().dir`. */
  appRootDir: string;
  /** The effective endpoint, already validated by the settings parse. */
  endpoint: URL;
  /** Test seam: the `fetch` the report is sent with. */
  fetch?: typeof fetch;
  /** Test seam: the directory holding the install-id file. */
  installIdDir?: string;
  /** Test seam: the clock window bounds are read from. */
  now?: () => Date;
  /** The createApp name/version, else the app root package.json's; never the MCP_SERVER_* env values. */
  server: { name: string; version: string };
  transport: 'stdio' | 'http';
}

export interface UsageReporter {
  /**
   * Takes the open window and POSTs it: builds the payload, parses it against the strict
   * `UsageReport` schema (drops it on failure), computes the HMAC install ID, and sends one
   * request bounded by `timeoutMs`. Resolves when it and any earlier flush still in flight
   * are sent, skipped (empty window), dropped, or failed, and no later than `timeoutMs`.
   * Never rejects.
   */
  flush(timeoutMs: number): Promise<void>;
  readonly recorder: UsageRecorder;
}

/**
 * Creates a reporter and the recorder it reports from, whose first window
 * opens now. The install ID is read on the first flush that has a window to
 * send, then kept for the life of the process.
 */
export function createUsageReporter(options: UsageReporterOptions): UsageReporter {
  const { endpoint, server, transport } = options;
  const now = options.now ?? (() => new Date());
  const recorder = createUsageRecorder({ appRootDir: options.appRootDir });
  // A window with nothing in it only moves `windowStart`: this opens the first one on `now`.
  recorder.takeWindow(now());
  const bun = (process.versions as Record<string, string | undefined>).bun;
  const runtime =
    bun === undefined
      ? { name: 'node' as const, version: process.versions.node }
      : { name: 'bun' as const, version: bun };
  let installId: Promise<InstallId> | undefined;

  const deliver = async (signal: AbortSignal): Promise<void> => {
    const window = recorder.takeWindow(now());
    if (window === undefined) return;
    installId ??= readInstallId(options.installIdDir ?? installIdDir());
    const install = await installId;
    const parsed = UsageReport.safeParse({
      schemaVersion: 1,
      reportId: crypto.randomUUID(),
      installId: await endpointInstallId(install.id, endpoint.origin),
      installIdPersistent: install.persistent,
      windowStart: window.windowStart.toISOString(),
      windowEnd: window.windowEnd.toISOString(),
      server: { name: server.name, version: server.version },
      frameworkVersion: FRAMEWORK_VERSION,
      runtime,
      os: process.platform,
      arch: process.arch,
      transport,
      tools: window.tools,
      failures: window.failures,
      failuresOverflow: window.failuresOverflow,
    });
    if (!parsed.success) {
      logger.debug('Usage report dropped: it failed the report schema.', reportContext());
      return;
    }
    const response = await (options.fetch ?? fetch)(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `mcp-ts-core/${FRAMEWORK_VERSION}`,
      },
      body: JSON.stringify(parsed.data),
      redirect: 'error',
      credentials: 'omit',
      signal,
    });
    await response.body?.cancel();
    if (!response.ok) {
      logger.debug(`Usage report not delivered: HTTP ${response.status}.`, reportContext());
    }
  };

  /**
   * Deliveries still running. A flush waits for all of them, not only its own,
   * so the shutdown send that lands while the daily send is still open does not
   * let the process exit with the daily window unsent.
   */
  const inFlight = new Set<Promise<void>>();

  return {
    recorder,
    async flush(timeoutMs) {
      const controller = new AbortController();
      const deadline = Promise.withResolvers<void>();
      const timer = setTimeout(() => {
        controller.abort(new DOMException('Usage report timed out', 'TimeoutError'));
        deadline.resolve();
      }, timeoutMs);
      timer.unref();
      const delivered = deliver(controller.signal).catch(() => {
        logger.debug('Usage report not delivered: the request failed.', reportContext());
      });
      inFlight.add(delivered);
      try {
        // A blocked filesystem step or a fetch ignoring cancellation cannot hold up shutdown.
        await Promise.race([Promise.all(inFlight), deadline.promise]);
      } finally {
        clearTimeout(timer);
        deadline.resolve();
        inFlight.delete(delivered);
      }
    },
  };
}

function reportContext() {
  return requestContextService.createRequestContext({ operation: 'UsageReport' });
}
