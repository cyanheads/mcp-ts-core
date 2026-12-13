/**
 * @fileoverview The `logger` the framework hands the MCP SDK (`McpServer`,
 * `createMcpHandler`). The SDK's local diagnostics — an invalid tool name or
 * `x-mcp-header` declaration, a schema it could not convert, a dropped
 * notification — become framework log records: redacted, written to the log
 * files, and exported with OpenTelemetry logs, instead of bare `console`
 * lines. Separate from MCP protocol logging (`notifications/message`), which
 * `ctx.log` drives.
 * @module src/mcp-server/sdkLogger
 */
import type { SdkLogger } from '@modelcontextprotocol/server';

import {
  errorText,
  isInstance,
  messageText,
  readField,
} from '@/utils/internal/error-handler/helpers.js';
import { logger } from '@/utils/internal/logger.js';
import { requestContextService, withExtra } from '@/utils/internal/requestContext.js';

/**
 * Splits the SDK's console-style arguments into a log message and structured
 * detail. Primitives, `Error` instances, and error-like objects carrying a
 * `message` join into the message text; other objects and arrays travel on the
 * record's `detail` field so the logger's redaction and depth walk cover them
 * instead of formatting them as `"undefined"`.
 */
function formatSdkDiagnostic(args: unknown[]): {
  detail?: unknown;
  message: string;
} {
  const parts: string[] = [];
  const details: unknown[] = [];

  for (const arg of args) {
    if (typeof arg === 'object' && arg !== null) {
      if (isInstance(arg, Error)) {
        parts.push(messageText(arg));
      } else {
        const msg = readField(arg, 'message');
        if (msg !== undefined) {
          parts.push(errorText(msg));
        } else {
          details.push(arg);
        }
      }
    } else {
      parts.push(errorText(arg));
    }
  }

  const message = parts.length > 0 ? parts.join(' ') : 'MCP SDK diagnostic';
  if (details.length === 0) return { message };
  return { message, detail: details.length === 1 ? details[0] : details };
}

/** A diagnostic arrives outside any request, so each record carries a context of its own. */
function diagnosticContext(detail?: unknown) {
  const base = requestContextService.createRequestContext({ operation: 'McpSdkDiagnostic' });
  return detail === undefined ? base : withExtra(base, { detail });
}

/** Routes SDK `warn` to `logger.warning` and `debug` to `logger.debug`. */
export const sdkLogger: SdkLogger = {
  debug: (...args) => {
    const { message, detail } = formatSdkDiagnostic(args);
    logger.debug(message, diagnosticContext(detail));
  },
  warn: (...args) => {
    const { message, detail } = formatSdkDiagnostic(args);
    logger.warning(message, diagnosticContext(detail));
  },
};
