/**
 * @fileoverview Centralized error handler for the Hono HTTP transport.
 * This middleware intercepts errors that occur during request processing,
 * standardizes them using the application's ErrorHandler utility, and
 * formats them into a consistent JSON-RPC error response.
 * @module src/mcp-server/transports/http/httpErrorHandler
 */
import { trace } from '@opentelemetry/api';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { StatusCode, UnofficialStatusCode } from 'hono/utils/http-status';

import { config } from '@/config/index.js';
import type { HonoNodeBindings } from '@/mcp-server/transports/http/httpTypes.js';
import { resolvePublicOrigin } from '@/mcp-server/transports/http/publicOrigin.js';
import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { asRequestCancelled, ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import {
  isInstance,
  readWireErrorData,
  recordSpanFailure,
} from '@/utils/internal/error-handler/helpers.js';
import { logger } from '@/utils/internal/logger.js';
import { jsonRpcIdLogFields } from '@/utils/internal/observabilityCap.js';
import { requestContextService, withExtra } from '@/utils/internal/requestContext.js';
import { getProperty } from '@/utils/types/guards.js';

/**
 * A centralized error handling middleware for Hono.
 * This function is registered with `app.onError()` and will catch any errors
 * thrown from preceding middleware or route handlers.
 *
 * Generic to support different binding types (Node.js, Cloudflare Workers, etc).
 *
 * @template TBindings - The Hono binding type (defaults to HonoNodeBindings)
 * @param err - The error that was thrown.
 * @param c - The Hono context object for the request.
 * @returns A Response object containing the formatted JSON-RPC error.
 */
export const httpErrorHandler = async <TBindings extends object = HonoNodeBindings>(
  err: Error,
  c: Context<{ Bindings: TBindings }>,
): Promise<Response> => {
  // A Hono HTTPException carries a pre-built protocol response — honor it. Mark
  // the active span failed through the shared helper, which records every
  // failure the same way and never throws, then log for debugging.
  if (isInstance(err, HTTPException)) {
    const activeSpan = trace.getActiveSpan();
    if (activeSpan) recordSpanFailure(activeSpan, err);
    logger.debug(
      `Protocol error: HTTP ${err.status}`,
      requestContextService.createRequestContext({
        operation: 'httpErrorHandler',
        additionalContext: {
          status: err.status,
          message: err.message,
          path: c.req.path,
          method: c.req.method,
        },
      }),
    );
    return err.getResponse();
  }

  const context = requestContextService.createRequestContext({
    operation: 'httpErrorHandler',
    additionalContext: {
      path: c.req.path,
      method: c.req.method,
    },
  });
  logger.debug('HTTP error handler invoked.', context);

  /**
   * A caller that hangs up mid-request — most often while its body is still
   * arriving, which rejects the body-limit guard's stream read with Node's
   * `Error: aborted` — has already aborted the inbound request's signal by
   * the time Hono routes the throw here. Resolve against that signal first,
   * as the tool and resource handler factories do, so the disconnect reads as
   * `RequestCancelled` (info log, no stack, 499) rather than the `Timeout` the
   * classifier's generic abort pattern would pick for the same value (#507).
   */
  const error = asRequestCancelled(err, c.req.raw.signal);

  /**
   * Capture original McpError data before enrichment — handleError adds internal
   * details (operation context, classification fields) that must not leak. Read
   * as every client envelope reads it: guarded, since a route can throw a value
   * whose `data` throws on read (#701); without the fields marked server-only,
   * such as a captured upstream body (#590); and with every field one the
   * response can carry.
   */
  const originalData = readWireErrorData(error);

  // Pre-classify to split expected client errors (4xx) from unexpected server
  // errors (5xx). Client errors get a compact warning log without stack traces;
  // server errors go through the full ErrorHandler pipeline with stacks + OTel.
  const classified = ErrorHandler.classifyOnly(error);

  const EXPECTED_CLIENT_CODES: ReadonlySet<number> = new Set([
    JsonRpcErrorCode.Unauthorized,
    JsonRpcErrorCode.Forbidden,
    JsonRpcErrorCode.InvalidParams,
    JsonRpcErrorCode.ValidationError,
    JsonRpcErrorCode.InvalidRequest,
    JsonRpcErrorCode.NotFound,
  ]);

  const isExpectedClientError = EXPECTED_CLIENT_CODES.has(classified.code);

  if (isExpectedClientError) {
    logger.warning(
      `Client error: ${classified.message}`,
      withExtra(context, { errorCode: classified.code }),
    );
  } else {
    ErrorHandler.handleError(error, {
      operation: 'httpTransport',
      context,
    });
  }

  const errorCode = classified.code;
  let status: StatusCode = 500;
  switch (errorCode) {
    case JsonRpcErrorCode.NotFound:
      status = 404;
      break;
    case JsonRpcErrorCode.Unauthorized:
      status = 401;
      /**
       * The MCP authorization spec requires a 401 to name the Protected Resource
       * Metadata URL in `WWW-Authenticate` (RFC 9728 §5.1). That route is mounted
       * only when MCP_AUTH_MODE is not `none`; in `none` mode, emit a plain
       * `Bearer` challenge (RFC 9110 §15.5.2) rather than advertising a 404 URL.
       * https://datatracker.ietf.org/doc/html/rfc9728#section-5.1
       */
      {
        /**
         * The realm is an RFC 9110 §5.6.4 quoted-string of printable ASCII:
         * `"` and `\` become quoted-pairs and every other code point becomes
         * `?`. A Fetch `Headers` refuses CR, LF, NUL, and anything above U+00FF,
         * node:http refuses the other controls when it writes the response, and
         * Latin-1 reaches a UTF-8 reader as a stray byte.
         */
        const realm = config.mcpServerName.replace(/[^\x20-\x7E]/gu, '?').replace(/["\\]/g, '\\$&');
        if (config.mcpAuthMode !== 'none') {
          const origin = resolvePublicOrigin(config.mcpPublicUrl, c.req.url);
          const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`;
          c.header(
            'WWW-Authenticate',
            `Bearer realm="${realm}", resource_metadata="${resourceMetadataUrl}"`,
          );
          logger.debug(
            'Added WWW-Authenticate header for 401 response.',
            withExtra(context, { resourceMetadataUrl }),
          );
        } else {
          c.header('WWW-Authenticate', `Bearer realm="${realm}"`);
          logger.debug('Added WWW-Authenticate header for 401 response.', context);
        }
      }
      break;
    case JsonRpcErrorCode.Forbidden:
      status = 403;
      break;
    case JsonRpcErrorCode.InvalidParams:
    case JsonRpcErrorCode.ValidationError:
    case JsonRpcErrorCode.InvalidRequest:
      status = 400;
      break;
    case JsonRpcErrorCode.Timeout:
      status = 504;
      break;
    case JsonRpcErrorCode.ServiceUnavailable:
      status = 503;
      break;
    case JsonRpcErrorCode.Conflict:
      status = 409;
      break;
    case JsonRpcErrorCode.RateLimited:
      status = 429;
      break;
    /**
     * 499 Client Closed Request — nginx's de-facto code for a caller that hung
     * up mid-request, written for the access log since the response rarely
     * reaches anyone. The standard alternatives both misreport: a 5xx blames
     * this server for a disconnect it did not cause, and a 4xx tells the caller
     * to fix a request that was fine. 499 sits outside Hono's IANA-derived
     * union, hence the `UnofficialStatusCode` escape hatch Hono documents.
     */
    case JsonRpcErrorCode.RequestCancelled:
      status = 499 as UnofficialStatusCode;
      break;
    default:
      status = 500;
  }
  logger.debug(
    `Mapping error to HTTP status ${status}.`,
    withExtra(context, { status, errorCode }),
  );

  // Attempt to get the request ID from the body, but don't fail if it's not there or unreadable.
  // The response echoes it whole; the records carry it capped, as `jsonRpcId` (#584).
  let requestId: string | number | null = null;
  /**
   * By the time most errors arrive the body has been read — the body-limit
   * guard seeds Hono's body cache, and the dispatch route's `c.req.json()`
   * fills it — and `c.req.json()` reads from that cache. The raw stream is read
   * only when nothing has; a body consumed outside Hono leaves no id to find.
   */
  if (Object.keys(c.req.bodyCache).length > 0 || c.req.raw.bodyUsed === false) {
    try {
      const body: unknown = await c.req.json();
      const id = getProperty(body, 'id');
      requestId = typeof id === 'string' || typeof id === 'number' ? id : null;
      logger.debug(
        'Extracted JSON-RPC request ID from body.',
        withExtra(context, jsonRpcIdLogFields(requestId)),
      );
    } catch {
      logger.warning('Could not parse request body to extract JSON-RPC ID.', context);
      // Ignore parsing errors, requestId will remain null
    }
  } else {
    logger.debug('Request body already consumed, cannot extract JSON-RPC ID.', context);
  }

  c.status(status);
  /**
   * `data` carries what a thrown `McpError` declared for the client plus this
   * handler's own `requestId` (#576) — the id its `Client error:` or `Error in httpTransport`
   * record logs, so a failure reported from the client can be matched to it.
   * Set last, so it replaces a thrown `data.requestId`.
   */
  const errorResponse = {
    jsonrpc: '2.0',
    error: {
      code: errorCode,
      message: classified.message,
      data: { ...originalData, requestId: context.requestId },
    },
    id: requestId,
  };
  logger.info(
    `Sending formatted error response for request.`,
    withExtra(context, { status, errorCode, ...jsonRpcIdLogFields(requestId) }),
  );
  return c.json(errorResponse);
};
