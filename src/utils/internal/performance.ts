/**
 * @fileoverview Performance measurement for tool, resource, and prompt execution.
 * Wraps handler logic with OpenTelemetry spans, metric counters/histograms,
 * payload size capture, and structured logs. All three handler types get
 * symmetric instrumentation so dashboards and traces cover the full MCP surface.
 * @module src/utils/internal/performance
 */

import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';

import { config } from '@/config/index.js';
import type { ToolCallSettlement, ToolUsage } from '@/core/usageReporting/usageRecorder.js';
import { isInputRequiredSignal } from '@/mcp-server/inputRequired.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import {
  DEFAULT_PARTIAL_RESULT_KEYS,
  type PartialResultKeys,
} from '@/utils/formatting/partialResult.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import {
  isInstance,
  readErrorData,
  recordSpanFailure,
} from '@/utils/internal/error-handler/helpers.js';
import { type ErrorCategory, getErrorCategory } from '@/utils/internal/error-handler/mappings.js';
import { jsonByteLength } from '@/utils/internal/jsonByteLength.js';
import { logger } from '@/utils/internal/logger.js';
import { type RequestContext, withActiveSpan, withExtra } from '@/utils/internal/requestContext.js';
import { TELEMETRY_LOG_MESSAGES } from '@/utils/internal/telemetryMessages.js';
import {
  ATTR_CODE_FUNCTION_NAME,
  ATTR_CODE_NAMESPACE,
  ATTR_MCP_PROMPT_DURATION_MS,
  ATTR_MCP_PROMPT_ERROR_CATEGORY,
  ATTR_MCP_PROMPT_ERROR_CODE,
  ATTR_MCP_PROMPT_INPUT_BYTES,
  ATTR_MCP_PROMPT_INPUT_REQUIRED,
  ATTR_MCP_PROMPT_MESSAGE_COUNT,
  ATTR_MCP_PROMPT_NAME,
  ATTR_MCP_PROMPT_OUTPUT_BYTES,
  ATTR_MCP_PROMPT_SUCCESS,
  ATTR_MCP_RESOURCE_DURATION_MS,
  ATTR_MCP_RESOURCE_ERROR_CODE,
  ATTR_MCP_RESOURCE_INPUT_REQUIRED,
  ATTR_MCP_RESOURCE_MIME_TYPE,
  ATTR_MCP_RESOURCE_NAME,
  ATTR_MCP_RESOURCE_SIZE_BYTES,
  ATTR_MCP_RESOURCE_SUCCESS,
  ATTR_MCP_RESOURCE_URI,
  ATTR_MCP_RESOURCE_URI_LENGTH,
  ATTR_MCP_TOOL_BATCH_FAILED,
  ATTR_MCP_TOOL_BATCH_SUCCEEDED,
  ATTR_MCP_TOOL_DURATION_MS,
  ATTR_MCP_TOOL_ERROR_CATEGORY,
  ATTR_MCP_TOOL_ERROR_CODE,
  ATTR_MCP_TOOL_INPUT_BYTES,
  ATTR_MCP_TOOL_INPUT_REQUIRED,
  ATTR_MCP_TOOL_NAME,
  ATTR_MCP_TOOL_OUTCOME,
  ATTR_MCP_TOOL_OUTPUT_BYTES,
  ATTR_MCP_TOOL_PARTIAL_SUCCESS,
  ATTR_MCP_TOOL_SUCCESS,
} from '@/utils/telemetry/attributes.js';
import { LATENCY_BOUNDS_MS, PAYLOAD_BOUNDS_BYTES } from '@/utils/telemetry/histogramBounds.js';
import { createCounter, createHistogram, createUpDownCounter } from '@/utils/telemetry/metrics.js';

// OTel metric instruments for tool execution (lazy-initialized on first use)
let toolCallCounter: ReturnType<typeof createCounter> | undefined;
let toolCallDuration: ReturnType<typeof createHistogram> | undefined;
let toolCallErrors: ReturnType<typeof createCounter> | undefined;
let toolRejections: ReturnType<typeof createCounter> | undefined;
let toolInputBytes: ReturnType<typeof createHistogram> | undefined;
let toolOutputBytes: ReturnType<typeof createHistogram> | undefined;
let toolParamUsage: ReturnType<typeof createCounter> | undefined;
let activeRequests: ReturnType<typeof createUpDownCounter> | undefined;

function getToolMetrics() {
  toolCallCounter ??= createCounter('mcp.tool.calls', 'Total MCP tool invocations', '{calls}');
  toolCallDuration ??= createHistogram(
    'mcp.tool.duration',
    'MCP tool execution duration',
    'ms',
    LATENCY_BOUNDS_MS,
  );
  toolCallErrors ??= createCounter('mcp.tool.errors', 'Total MCP tool errors', '{errors}');
  toolRejections ??= createCounter(
    'mcp.tool.rejections',
    'MCP tool calls rejected before the handler ran',
    '{calls}',
  );
  toolInputBytes ??= createHistogram(
    'mcp.tool.input_bytes',
    'Tool input payload size',
    'bytes',
    PAYLOAD_BOUNDS_BYTES,
  );
  toolOutputBytes ??= createHistogram(
    'mcp.tool.output_bytes',
    'Tool output payload size',
    'bytes',
    PAYLOAD_BOUNDS_BYTES,
  );
  toolParamUsage ??= createCounter(
    'mcp.tool.param.usage',
    'Per-parameter usage count for tool calls',
    '{uses}',
  );
  return {
    toolCallCounter,
    toolCallDuration,
    toolCallErrors,
    toolRejections,
    toolInputBytes,
    toolOutputBytes,
    toolParamUsage,
  };
}

function getActiveRequestsGauge() {
  activeRequests ??= createUpDownCounter(
    'mcp.requests.active',
    'Number of in-flight tool, resource, and prompt handler executions',
    '{requests}',
  );
  return activeRequests;
}

/**
 * Returns the current time in milliseconds using `globalThis.performance.now()`.
 *
 * Sub-millisecond resolution is guaranteed on all supported engine floors
 * (Node ≥24, Bun ≥1.4, Cloudflare Workers). The returned value is suitable for
 * computing durations but its epoch origin is implementation-defined — do not
 * treat it as a wall-clock timestamp.
 *
 * @returns Current time in milliseconds.
 */
// performance is an ambient global declared by @types/node (perf_hooks.d.ts)
// and available in all supported environments (Node ≥24, Bun ≥1.4, workerd).
export const nowMs = (): number => performance.now();

/**
 * Recursively estimates the JSON-serialized byte size of a value without
 * allocating the serialized string. Counts structural overhead (braces,
 * brackets, colons, commas, quotes) and delegates to `String.length` for
 * primitives — which is close to UTF-8 byte length for ASCII-dominant data
 * and a slight undercount for multi-byte characters (acceptable for metrics).
 * A reference back to an object or array enclosing it counts as `null`, so a
 * cycle ends there instead of recursing until the stack overflows; a value
 * reached twice without a cycle is counted both times.
 */
function estimateJsonSize(value: unknown, ancestors = new Set<object>()): number {
  if (value === null || value === undefined) return 4; // "null"

  switch (typeof value) {
    case 'string':
      return value.length + 2; // +2 for surrounding quotes
    case 'number':
    case 'bigint':
      return String(value).length;
    case 'boolean':
      return value ? 4 : 5;
    default:
      break;
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) return 4;
    ancestors.add(value);
    let bytes = 2; // []
    for (let i = 0; i < value.length; i++) {
      if (i > 0) bytes += 1; // comma
      bytes += estimateJsonSize(value[i], ancestors);
    }
    ancestors.delete(value);
    return bytes;
  }

  if (typeof value === 'object') {
    if (ancestors.has(value)) return 4;
    ancestors.add(value);
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    let bytes = 2; // {}
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      if (i > 0) bytes += 1; // comma
      bytes += key.length + 3; // "key":
      bytes += estimateJsonSize(obj[key], ancestors);
    }
    ancestors.delete(value);
    return bytes;
  }

  return 0;
}

/**
 * The UTF-8 byte length of a payload as JSON, for the `mcp.*_bytes` metrics:
 * counted by {@link jsonByteLength} without building the JSON string, else by
 * {@link serializedBytes}. `null` and `undefined` count 0.
 */
const toBytes = (payload: unknown): number => {
  if (payload == null) return 0;
  return jsonByteLength(payload) ?? serializedBytes(payload);
};

/**
 * Counts a payload the byte-counting walk declines by serializing it: exact
 * when `JSON.stringify` succeeds, the structural estimate when it throws (a
 * `BigInt`, a cycle, a `toJSON`, getter, or proxy trap that throws) or returns
 * nothing for the root, and 0 when the estimate throws too.
 */
function serializedBytes(payload: unknown): number {
  try {
    const json = JSON.stringify(payload);
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(json, 'utf8');
    }
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return json.length;
  } catch {
    try {
      return estimateJsonSize(payload);
    } catch {
      return 0;
    }
  }
}

// ==========================================================================
// Shared measurement skeleton
// ==========================================================================

/*
 * Measured-region semantics, settled in #346 and shared by every
 * `measure*` export below.
 *
 * The measured region spans everything that decides the client-visible
 * outcome: the handler **and** the response pipeline that follows it
 * (output-schema validation, `format()`, the enrichment merge and its trailer
 * render). Telemetry that closed when the handler returned reported a
 * successful call while the client was handed `isError: true`.
 *
 * Two consequences of that width:
 *
 * 1. `mcp.*.duration` covers validation, formatting, and the merge, not the
 *    handler alone. It is time-to-produce-the-result, which is what the
 *    caller waited for.
 * 2. The callback's return value is the assembled client result, so it is no
 *    longer what `mcp.*.output_bytes` should measure — `content[]` re-renders
 *    the same data the structured payload carries, and counting both would
 *    silently redefine an existing series. Callers therefore designate the
 *    payload explicitly via the `recordOutput` argument, which also feeds
 *    partial-success detection. `output_bytes` keeps measuring the handler's
 *    returned domain value, unchanged from 0.12.2. When nothing is
 *    designated, the callback's return value is measured — the single-value
 *    form for callers with no assembly step.
 */

/** The span facts every kind records the same way, under its own attribute keys. */
interface MeasuredKind {
  attrs: { durationMs: string; errorCode: string; inputRequired: string; success: string };
  namespace: 'mcp-tools' | 'mcp-resources' | 'mcp-prompts';
  spanPrefix: 'tool_execution' | 'resource_read' | 'prompt_generation';
}

/** How a measured run ended, for the kind-specific metrics and completion log. */
interface MeasuredOutcome {
  /** The JSON-RPC code the caller receives for a failed run. */
  classifiedCode: JsonRpcErrorCode | undefined;
  durationMs: number;
  /** The value a failed run threw; `undefined` for a run that did not fail. */
  error: unknown;
  errorCategory: ErrorCategory | undefined;
  /** The span / completion-log code: a numeric `McpError` code, else `UNHANDLED_ERROR` / `UNKNOWN_ERROR`. */
  errorCode: string | undefined;
  /** The run ended in `input_required`: counted as a success, no output measured. */
  inputRequired: boolean;
  /** The domain value designated via `recordOutput`, else the callback's return value. */
  measuredOutput: unknown;
  ok: boolean;
  outputBytes: number;
}

interface MeasureHooks<TContext> {
  /** Metrics and the completion log, once the span has closed — on every outcome. */
  onSettled: (spanContext: TContext, outcome: MeasuredOutcome) => void;
  /** Kind-specific span attributes for a successful run, set before the span closes. */
  onSuccess: (span: Span, outcome: MeasuredOutcome) => void;
}

/**
 * Opens `<spanPrefix>:<name>`, runs `logic` inside it with `context` re-bound
 * to that span, and settles the outcome the same way for every kind: an
 * `input_required` signal is protocol control flow and counts as success
 * (recording it as a failure would mark the span ERROR, count an error, and
 * log `isSuccess: false` for every legitimate multi-round-trip request); an
 * `McpError` surfaces its numeric code; anything else is `UNHANDLED_ERROR` or
 * `UNKNOWN_ERROR`. The in-flight gauge and duration bracket the whole run.
 *
 * The error category is the origin of the code the caller receives, whatever
 * was thrown: a non-`McpError` is classified with
 * `ErrorHandler.determineErrorCode`, the same call the wire response and
 * `mcp.errors.classified` make, so the counters agree per failure (#480). The
 * span and completion-log code stay unclassified for it.
 */
async function measure<TContext extends RequestContext, T>(
  kind: MeasuredKind,
  name: string,
  context: TContext,
  startAttributes: Record<string, number | string>,
  logic: (spanContext: TContext, recordOutput: (payload: unknown) => void) => Promise<T>,
  hooks: MeasureHooks<TContext>,
): Promise<T> {
  const tracer = trace.getTracer(
    config.openTelemetry.serviceName,
    config.openTelemetry.serviceVersion,
  );

  return await tracer.startActiveSpan(`${kind.spanPrefix}:${name}`, async (span) => {
    // The span is active from here down, so everything below — the handler
    // context the logic function builds and the completion log — correlates
    // to this span rather than to whatever was active when the caller built
    // `context`.
    const spanContext = withActiveSpan(context);
    const activeGauge = getActiveRequestsGauge();
    activeGauge.add(1);
    const t0 = nowMs();

    span.setAttributes({
      [ATTR_CODE_FUNCTION_NAME]: name,
      [ATTR_CODE_NAMESPACE]: kind.namespace,
      ...startAttributes,
    });

    const outcome: MeasuredOutcome = {
      classifiedCode: undefined,
      durationMs: 0,
      error: undefined,
      errorCategory: undefined,
      errorCode: undefined,
      inputRequired: false,
      measuredOutput: undefined,
      ok: false,
      outputBytes: 0,
    };
    let designatedOutput: unknown;
    let outputDesignated = false;
    const recordOutput = (payload: unknown): void => {
      designatedOutput = payload;
      outputDesignated = true;
    };

    try {
      const result = await logic(spanContext, recordOutput);
      outcome.ok = true;
      outcome.measuredOutput = outputDesignated ? designatedOutput : result;
      outcome.outputBytes = toBytes(outcome.measuredOutput);
      span.setStatus({ code: SpanStatusCode.OK });
      hooks.onSuccess(span, outcome);
      return result;
    } catch (err) {
      if (isInputRequiredSignal(err)) {
        outcome.ok = true;
        outcome.inputRequired = true;
        span.setStatus({ code: SpanStatusCode.OK });
        span.setAttribute(kind.attrs.inputRequired, true);
        throw err;
      }

      // An `McpError` keeps its own code; `data` rides along so a code shared by
      // two sources — a local capacity refusal and upstream throttling both
      // answer `-32003` — lands in the right `error_category` bucket (#275).
      // Every read is guarded: an error whose fields throw on read must leave
      // here as itself (#697), an `McpError` code it cannot read as `-32603`.
      outcome.error = err;
      outcome.classifiedCode = ErrorHandler.determineErrorCode(err);
      outcome.errorCategory = getErrorCategory(outcome.classifiedCode, readErrorData(err));
      if (isInstance(err, McpError)) outcome.errorCode = String(outcome.classifiedCode);
      else outcome.errorCode = isInstance(err, Error) ? 'UNHANDLED_ERROR' : 'UNKNOWN_ERROR';

      recordSpanFailure(span, err);
      throw err;
    } finally {
      activeGauge.add(-1);
      outcome.durationMs = Math.round((nowMs() - t0) * 100) / 100;

      span.setAttributes({
        [kind.attrs.durationMs]: outcome.durationMs,
        [kind.attrs.success]: outcome.ok,
      });
      if (outcome.errorCode) span.setAttribute(kind.attrs.errorCode, outcome.errorCode);
      span.end();

      hooks.onSettled(spanContext, outcome);
    }
  });
}

// ==========================================================================
// Tool execution measurement
// ==========================================================================

const TOOL_KIND: MeasuredKind = {
  attrs: {
    durationMs: ATTR_MCP_TOOL_DURATION_MS,
    errorCode: ATTR_MCP_TOOL_ERROR_CODE,
    inputRequired: ATTR_MCP_TOOL_INPUT_REQUIRED,
    success: ATTR_MCP_TOOL_SUCCESS,
  },
  namespace: 'mcp-tools',
  spanPrefix: 'tool_execution',
};

/**
 * Hands one settled call to the tool's usage recorder (#906), with what the
 * recorder reads off the definition: its declared `errors[]` reasons, which
 * decide the reasons it may count by name, and its input schema, which an
 * argument rejection's field path is walked against. Never throws: the hooks
 * call it from a `finally`, where a throw would replace the call's result.
 */
function recordUsage(
  { recorder, declaredReasons, inputSchema }: ToolUsage,
  call: ToolCallSettlement & { durationMs?: number; tool: string },
): void {
  try {
    recorder.record({ ...call, declaredReasons, inputSchema });
  } catch {
    // Counting never changes a call's result.
  }
}

/**
 * Batch partial-success detection: a measured payload carrying a non-empty
 * array under `keys.failed`. `batchSucceeded` is reported only when an array
 * sits under `keys.succeeded` beside it.
 */
function detectPartialSuccess(
  output: unknown,
  keys: PartialResultKeys,
): { batchFailed: number; batchSucceeded: number | undefined } | undefined {
  if (output == null || typeof output !== 'object' || Array.isArray(output)) return undefined;
  const record = output as Record<string, unknown>;
  const failed = record[keys.failed];
  const succeeded = record[keys.succeeded];
  if (!Array.isArray(failed) || failed.length === 0) return undefined;
  return {
    batchFailed: failed.length,
    batchSucceeded: Array.isArray(succeeded) ? succeeded.length : undefined,
  };
}

/**
 * Wraps a tool's logic function with observability: an OpenTelemetry span,
 * OTel metric counters/histogram, payload size capture, and structured log.
 *
 * On success the resolved value is passed through transparently. On failure
 * the error is re-thrown after being recorded on the span and metrics;
 * `McpError` instances surface their numeric `code` as the error code
 * attribute. A failure anywhere in the callback — handler or response
 * pipeline — is recorded, and no output-size histogram is emitted for it.
 *
 * @template T - The resolved type of the tool's return value.
 * @param toolLogicFn - Async function containing the tool's business logic and
 *   the response assembly that follows it. Receives `context` re-bound to the
 *   execution span this function opens, so a handler context built from it
 *   correlates to the span the handler actually runs in rather than to the
 *   enclosing request span, plus `recordOutput` — call it with the handler's
 *   domain value to designate what `mcp.tool.output_bytes` and partial-success
 *   detection measure. Without a call, the callback's return value is measured.
 * @param context - Request context extended with `toolName`; used for span/log correlation.
 * @param inputPayload - The raw input object passed to the tool, serialized to compute byte size.
 * @param successAttributes - Optional thunk evaluated after a successful run; its
 *   returned key/value map is set on the span as extra attributes. Lets callers
 *   attach post-hoc signals (e.g. `mcp.tool.enriched`) without coupling this
 *   function to their domain. Not called on the error path.
 * @param partialResultKeys - The measured payload's failed/succeeded array keys
 *   for partial-success detection — what `resolvePartialResultKeys` reads off the
 *   tool's output schema. Defaults to the literal `failed`/`succeeded` envelope.
 * @param usage - The app's usage recorder with the tool's declared reasons and
 *   input schema (#906). With it, the settled call — its outcome, duration, and
 *   the value a failure threw — is handed to that recorder, and a recorder that
 *   throws never changes the call's result. Absent while usage reporting is
 *   off, and always on a Worker: nothing is counted.
 * @returns A promise that resolves with the tool's return value or rejects with the original error.
 */
export async function measureToolExecution<T>(
  toolLogicFn: (
    spanContext: RequestContext & { toolName: string },
    recordOutput: (payload: unknown) => void,
  ) => Promise<T>,
  context: RequestContext & { toolName: string },
  inputPayload: unknown,
  successAttributes?: () => Record<string, boolean | number | string>,
  partialResultKeys: PartialResultKeys = DEFAULT_PARTIAL_RESULT_KEYS,
  usage?: ToolUsage,
): Promise<T> {
  const { toolName } = context;
  const inputBytes = toBytes(inputPayload);
  let partial: ReturnType<typeof detectPartialSuccess>;

  return await measure(
    TOOL_KIND,
    toolName,
    context,
    { [ATTR_MCP_TOOL_INPUT_BYTES]: inputBytes },
    toolLogicFn,
    {
      onSuccess: (span, outcome) => {
        span.setAttribute(ATTR_MCP_TOOL_OUTPUT_BYTES, outcome.outputBytes);
        partial = detectPartialSuccess(outcome.measuredOutput, partialResultKeys);
        if (partial) {
          span.setAttribute(ATTR_MCP_TOOL_PARTIAL_SUCCESS, true);
          span.setAttribute(ATTR_MCP_TOOL_BATCH_FAILED, partial.batchFailed);
          if (partial.batchSucceeded !== undefined) {
            span.setAttribute(ATTR_MCP_TOOL_BATCH_SUCCEEDED, partial.batchSucceeded);
          }
        }
        if (successAttributes) {
          for (const [key, value] of Object.entries(successAttributes())) {
            span.setAttribute(key, value);
          }
        }
      },
      onSettled: (spanContext, outcome) => {
        const { durationMs, errorCategory, errorCode, inputRequired, ok, outputBytes } = outcome;
        const m = getToolMetrics();
        const metricAttrs = { [ATTR_MCP_TOOL_NAME]: toolName, [ATTR_MCP_TOOL_SUCCESS]: ok };
        const toolAttrs = { [ATTR_MCP_TOOL_NAME]: toolName };
        // Calls and errors only: `mcp.tool.duration` keeps its series (#546).
        const toolOutcome = ok
          ? 'ok'
          : outcome.classifiedCode === JsonRpcErrorCode.RequestCancelled
            ? 'cancelled'
            : 'error';
        m.toolCallCounter.add(1, { ...metricAttrs, [ATTR_MCP_TOOL_OUTCOME]: toolOutcome });
        m.toolCallDuration.record(durationMs, metricAttrs);
        m.toolInputBytes.record(inputBytes, toolAttrs);
        if (ok && !inputRequired) m.toolOutputBytes.record(outputBytes, toolAttrs);
        if (!ok) {
          m.toolCallErrors.add(1, {
            ...toolAttrs,
            ...(errorCategory && { [ATTR_MCP_TOOL_ERROR_CATEGORY]: errorCategory }),
            [ATTR_MCP_TOOL_OUTCOME]: toolOutcome,
          });
        }

        // Record which parameters were supplied (top-level keys only)
        if (inputPayload && typeof inputPayload === 'object') {
          for (const param of Object.keys(inputPayload as Record<string, unknown>)) {
            m.toolParamUsage.add(1, { [ATTR_MCP_TOOL_NAME]: toolName, 'mcp.tool.param': param });
          }
        }

        logger.info(
          TELEMETRY_LOG_MESSAGES.toolExecutionFinished,
          withExtra(spanContext, {
            toolName,
            metrics: {
              durationMs,
              isSuccess: ok,
              errorCode,
              inputBytes,
              outputBytes,
              ...(inputRequired && { inputRequired }),
              ...(partial && {
                partialSuccess: true,
                batchSucceeded: partial.batchSucceeded,
                batchFailed: partial.batchFailed,
              }),
            },
          }),
        );

        if (usage) {
          const { classifiedCode, error } = outcome;
          if (ok) {
            recordUsage(usage, {
              tool: toolName,
              settled: inputRequired ? 'input_required' : 'ok',
              durationMs,
            });
          } else if (classifiedCode !== undefined) {
            // Set together with `error` by `measure`'s catch, for every failed run.
            recordUsage(usage, {
              tool: toolName,
              settled: 'error',
              durationMs,
              code: classifiedCode,
              error,
            });
          }
        }
      },
    },
  );
}

/**
 * Counts a tool call rejected before {@link measureToolExecution} started — the
 * inline `auth` scope check or argument validation — on `mcp.tool.rejections`
 * (#546). Such a call never reaches `mcp.tool.calls`, `mcp.tool.duration`, or
 * `mcp.tool.errors`, so this is the only per-tool trace it leaves; the code and
 * category are the ones the caller receives.
 *
 * @param toolName - Registered name of the rejected tool.
 * @param error - The value the rejection threw.
 * @param usage - The app's usage recorder with the tool's declared reasons and
 *   input schema (#906). With it, the rejection is handed to that recorder as
 *   a failed call with no duration, and a recorder that throws never changes
 *   the call's result. Absent while usage reporting is off: nothing is counted.
 */
export function recordToolRejection(toolName: string, error: unknown, usage?: ToolUsage): void {
  const code = ErrorHandler.determineErrorCode(error);
  getToolMetrics().toolRejections.add(1, {
    [ATTR_MCP_TOOL_NAME]: toolName,
    [ATTR_MCP_TOOL_ERROR_CODE]: String(code),
    [ATTR_MCP_TOOL_ERROR_CATEGORY]: getErrorCategory(code, readErrorData(error)),
  });
  if (usage) recordUsage(usage, { tool: toolName, settled: 'error', code, error });
}

// ==========================================================================
// Resource execution measurement
// ==========================================================================

let resourceReadCounter: ReturnType<typeof createCounter> | undefined;
let resourceReadDuration: ReturnType<typeof createHistogram> | undefined;
let resourceReadErrors: ReturnType<typeof createCounter> | undefined;

let resourceOutputBytes: ReturnType<typeof createHistogram> | undefined;

function getResourceMetrics() {
  resourceReadCounter ??= createCounter(
    'mcp.resource.reads',
    'Total MCP resource read invocations',
    '{reads}',
  );
  resourceReadDuration ??= createHistogram(
    'mcp.resource.duration',
    'MCP resource read execution duration',
    'ms',
    LATENCY_BOUNDS_MS,
  );
  resourceReadErrors ??= createCounter(
    'mcp.resource.errors',
    'Total MCP resource read errors',
    '{errors}',
  );
  resourceOutputBytes ??= createHistogram(
    'mcp.resource.output_bytes',
    'Resource output payload size',
    'bytes',
    PAYLOAD_BOUNDS_BYTES,
  );
  return { resourceReadCounter, resourceReadDuration, resourceReadErrors, resourceOutputBytes };
}

const RESOURCE_KIND: MeasuredKind = {
  attrs: {
    durationMs: ATTR_MCP_RESOURCE_DURATION_MS,
    errorCode: ATTR_MCP_RESOURCE_ERROR_CODE,
    inputRequired: ATTR_MCP_RESOURCE_INPUT_REQUIRED,
    success: ATTR_MCP_RESOURCE_SUCCESS,
  },
  namespace: 'mcp-resources',
  spanPrefix: 'resource_read',
};

/**
 * Wraps a resource handler with observability: OTel span, metric counters/histogram,
 * and a structured log. Mirrors {@link measureToolExecution} but tuned for resource reads,
 * including the measured-region semantics documented above.
 *
 * @template T - The resolved type of the resource handler's return value.
 * @param resourceLogicFn - Async function containing the resource handler and the
 *   response assembly that follows it. Receives `context` re-bound to the execution
 *   span this function opens, plus `recordOutput` — call it with the handler's domain
 *   value to designate what `mcp.resource.output_bytes` measures. Without a call, the
 *   callback's return value is measured.
 * @param context - Request context extended with `resourceName`; used for span/log correlation.
 * @param meta - Resource metadata for span attributes: the URI as recorded, its
 *   uncut length when the recorded URI was cut (`mcp.resource.uri_length`), and the MIME type.
 * @returns A promise that resolves with the handler's return value or rejects with the original error.
 */
export async function measureResourceExecution<T>(
  resourceLogicFn: (
    spanContext: RequestContext & { resourceName: string },
    recordOutput: (payload: unknown) => void,
  ) => Promise<T>,
  context: RequestContext & { resourceName: string },
  meta: { uri: string; uriLength?: number; mimeType: string },
): Promise<T> {
  const { resourceName } = context;

  return await measure(
    RESOURCE_KIND,
    resourceName,
    context,
    {
      [ATTR_MCP_RESOURCE_URI]: meta.uri,
      ...(meta.uriLength !== undefined && { [ATTR_MCP_RESOURCE_URI_LENGTH]: meta.uriLength }),
      [ATTR_MCP_RESOURCE_MIME_TYPE]: meta.mimeType,
    },
    resourceLogicFn,
    {
      onSuccess: (span, outcome) => {
        span.setAttribute(ATTR_MCP_RESOURCE_SIZE_BYTES, outcome.outputBytes);
      },
      onSettled: (spanContext, outcome) => {
        const { durationMs, errorCode, inputRequired, ok, outputBytes } = outcome;
        const m = getResourceMetrics();
        const metricAttrs = {
          [ATTR_MCP_RESOURCE_NAME]: resourceName,
          [ATTR_MCP_RESOURCE_SUCCESS]: ok,
        };
        const resourceAttrs = { [ATTR_MCP_RESOURCE_NAME]: resourceName };
        m.resourceReadCounter.add(1, metricAttrs);
        m.resourceReadDuration.record(durationMs, metricAttrs);
        if (ok && !inputRequired) m.resourceOutputBytes.record(outputBytes, resourceAttrs);
        if (!ok) m.resourceReadErrors.add(1, resourceAttrs);

        logger.info(
          TELEMETRY_LOG_MESSAGES.resourceReadFinished,
          withExtra(spanContext, {
            resourceName,
            metrics: {
              durationMs,
              isSuccess: ok,
              errorCode,
              outputBytes,
              ...(inputRequired && { inputRequired }),
              uri: meta.uri,
              mimeType: meta.mimeType,
            },
          }),
        );
      },
    },
  );
}

// ==========================================================================
// Prompt generation measurement
// ==========================================================================

let promptGenCounter: ReturnType<typeof createCounter> | undefined;
let promptGenDuration: ReturnType<typeof createHistogram> | undefined;
let promptGenErrors: ReturnType<typeof createCounter> | undefined;
let promptInputBytes: ReturnType<typeof createHistogram> | undefined;
let promptOutputBytes: ReturnType<typeof createHistogram> | undefined;
let promptMessageCount: ReturnType<typeof createHistogram> | undefined;

function getPromptMetrics() {
  promptGenCounter ??= createCounter(
    'mcp.prompt.generations',
    'Total MCP prompt generations',
    '{generations}',
  );
  promptGenDuration ??= createHistogram(
    'mcp.prompt.duration',
    'MCP prompt generation duration',
    'ms',
    LATENCY_BOUNDS_MS,
  );
  promptGenErrors ??= createCounter('mcp.prompt.errors', 'Total MCP prompt errors', '{errors}');
  promptInputBytes ??= createHistogram(
    'mcp.prompt.input_bytes',
    'Prompt argument payload size',
    'bytes',
    PAYLOAD_BOUNDS_BYTES,
  );
  promptOutputBytes ??= createHistogram(
    'mcp.prompt.output_bytes',
    'Prompt generated messages payload size',
    'bytes',
    PAYLOAD_BOUNDS_BYTES,
  );
  promptMessageCount ??= createHistogram(
    'mcp.prompt.message_count',
    'Number of messages returned by a prompt generate call',
    '{messages}',
  );
  return {
    promptGenCounter,
    promptGenDuration,
    promptGenErrors,
    promptInputBytes,
    promptOutputBytes,
    promptMessageCount,
  };
}

const PROMPT_KIND: MeasuredKind = {
  attrs: {
    durationMs: ATTR_MCP_PROMPT_DURATION_MS,
    errorCode: ATTR_MCP_PROMPT_ERROR_CODE,
    inputRequired: ATTR_MCP_PROMPT_INPUT_REQUIRED,
    success: ATTR_MCP_PROMPT_SUCCESS,
  },
  namespace: 'mcp-prompts',
  spanPrefix: 'prompt_generation',
};

/**
 * Wraps a prompt generate function with observability: an OpenTelemetry span,
 * OTel metric counters/histograms, payload size capture, and structured log.
 *
 * Prompts can perform meaningful work (conditional logic, async data fetches,
 * multi-message assembly), so they get the same instrumentation depth as tools
 * and resources — including the completion record, written at `info` for a
 * failed generation too.
 *
 * @template T - The resolved type of the prompt generate function's return value.
 * @param promptLogicFn - Zero-argument async function containing the prompt's generate logic.
 * @param context - Request context extended with `promptName`; used for span/log correlation.
 * @param inputPayload - The validated args object passed to the prompt, serialized to compute
 *   byte size; `undefined` for a prompt that declares no arguments, which measures 0.
 * @returns A promise that resolves with the generate result or rejects with the original error.
 */
export async function measurePromptGeneration<T>(
  promptLogicFn: () => Promise<T>,
  context: RequestContext & { promptName: string },
  inputPayload: unknown,
): Promise<T> {
  const { promptName } = context;
  const inputBytes = toBytes(inputPayload);
  let messageCount = 0;

  return await measure(
    PROMPT_KIND,
    promptName,
    context,
    { [ATTR_MCP_PROMPT_INPUT_BYTES]: inputBytes },
    promptLogicFn,
    {
      onSuccess: (span, outcome) => {
        if (Array.isArray(outcome.measuredOutput)) messageCount = outcome.measuredOutput.length;
        span.setAttribute(ATTR_MCP_PROMPT_OUTPUT_BYTES, outcome.outputBytes);
        span.setAttribute(ATTR_MCP_PROMPT_MESSAGE_COUNT, messageCount);
      },
      onSettled: (spanContext, outcome) => {
        const { durationMs, errorCategory, errorCode, inputRequired, ok, outputBytes } = outcome;
        const m = getPromptMetrics();
        const metricAttrs = { [ATTR_MCP_PROMPT_NAME]: promptName, [ATTR_MCP_PROMPT_SUCCESS]: ok };
        const promptAttrs = { [ATTR_MCP_PROMPT_NAME]: promptName };
        m.promptGenCounter.add(1, metricAttrs);
        m.promptGenDuration.record(durationMs, metricAttrs);
        m.promptInputBytes.record(inputBytes, promptAttrs);
        if (ok && !inputRequired) {
          m.promptOutputBytes.record(outputBytes, promptAttrs);
          m.promptMessageCount.record(messageCount, promptAttrs);
        }
        if (!ok) {
          m.promptGenErrors.add(1, {
            ...promptAttrs,
            ...(errorCategory && { [ATTR_MCP_PROMPT_ERROR_CATEGORY]: errorCategory }),
          });
        }

        // `info` whatever the outcome, as tools and resources log theirs: a
        // failure's one `error` record is the caller's `Error in prompt:` line,
        // and `metrics.isSuccess` / `errorCode` carry the outcome here (#582).
        logger.info(
          TELEMETRY_LOG_MESSAGES.promptGenerationFinished,
          withExtra(spanContext, {
            promptName,
            metrics: {
              durationMs,
              isSuccess: ok,
              errorCode,
              inputBytes,
              outputBytes,
              messageCount,
              ...(inputRequired && { inputRequired }),
            },
          }),
        );
      },
    },
  );
}
