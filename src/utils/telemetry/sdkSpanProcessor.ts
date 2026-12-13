/**
 * @fileoverview The span processor that enforces the framework's observability
 * bounds on caller-supplied attributes the MCP SDK's OpenTelemetry
 * instrumentation records raw when a span starts:
 * - `mcp.resource.uri` loses userinfo, query, and fragment, then is cut to the
 *   shared observability limit with `mcp.resource.uri_length` beside it when cut.
 * - `jsonrpc.request.id`, `gen_ai.tool.name`, and `gen_ai.prompt.name` are cut
 *   to the shared observability limit with their `*_length` attribute beside
 *   them when cut, so an oversized client id or unknown tool/prompt name cannot
 *   bloat exported spans.
 * @module src/utils/telemetry/sdkSpanProcessor
 */
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import { capForObservability, observableUri } from '@/utils/internal/observabilityCap.js';
import {
  ATTR_MCP_RESOURCE_URI,
  ATTR_MCP_RESOURCE_URI_LENGTH,
} from '@/utils/telemetry/attributes.js';

/** Caller-supplied string attributes the MCP SDK sets at span start, paired with their uncut-length key. */
const BOUNDED_SDK_ATTRIBUTES = [
  ['jsonrpc.request.id', 'jsonrpc.request.id_length'],
  ['gen_ai.tool.name', 'gen_ai.tool.name_length'],
  ['gen_ai.prompt.name', 'gen_ai.prompt.name_length'],
] as const;

/**
 * Projects `mcp.resource.uri` and bounds caller-supplied SDK span attributes
 * when a span starts carrying them. Install it ahead of the exporting
 * processor. Attributes set after the span starts are left as set: the
 * framework sets its own resource URI that way, already projected.
 */
export const sdkSpanProcessor: SpanProcessor = {
  onStart(span) {
    const recordedUri = span.attributes[ATTR_MCP_RESOURCE_URI];
    if (typeof recordedUri === 'string') {
      const { uri, uriLength } = observableUri(recordedUri);
      if (uri !== recordedUri) span.setAttribute(ATTR_MCP_RESOURCE_URI, uri);
      if (uriLength !== undefined) span.setAttribute(ATTR_MCP_RESOURCE_URI_LENGTH, uriLength);
    }

    for (const [attr, lengthAttr] of BOUNDED_SDK_ATTRIBUTES) {
      const recorded = span.attributes[attr];
      if (typeof recorded !== 'string') continue;
      const { value, length } = capForObservability(recorded);
      if (length !== undefined) {
        span.setAttribute(attr, value);
        span.setAttribute(lengthAttr, length);
      }
    }
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};
