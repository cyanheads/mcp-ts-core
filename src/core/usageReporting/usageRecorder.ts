/**
 * @fileoverview The in-memory counters behind an opt-in usage report: per tool
 * the `ok` / `failed` / `cancelled` counts, failed calls by allowed reason, and
 * latency buckets, plus one counted row per distinct kind of failure, for one
 * reporting window at a time. Built from what the measurement hooks hand over —
 * never request data — and reduced at record time to the fields a report
 * carries, so no thrown value or schema is kept past the call. Each app owns
 * one recorder, created with its reporter and handed to its own tool handlers;
 * a Worker never has one.
 * @module src/core/usageReporting/usageRecorder
 */

import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { ZodType } from 'zod';

import { type AppFrame, createAppFrameLocator } from '@/core/usageReporting/appFrame.js';
import { declaredFieldPath } from '@/core/usageReporting/fieldPath.js';
import {
  ERROR_CONSTRUCTOR_PATTERN,
  type FailureRowPayload,
  ISSUE_CODE_PATTERN,
  MAX_ERROR_CONSTRUCTOR_LENGTH,
  type ToolCountersPayload,
} from '@/core/usageReporting/usageReport.js';
import { CLIENT_CAPABILITY_MISSING_REASON } from '@/mcp-server/inputRequired.js';
import { INVALID_ARGUMENTS_REASON } from '@/mcp-server/tools/utils/arguments/rejection.js';
import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { readErrorData, readField } from '@/utils/internal/error-handler/helpers.js';
import { getErrorCategory } from '@/utils/internal/error-handler/mappings.js';
import { LATENCY_BOUNDS_MS } from '@/utils/telemetry/histogramBounds.js';

/** What the recorder reads off a tool's definition. */
interface ToolDeclarations {
  /** The tool's declared `errors[]` reasons, empty when it declares none. */
  declaredReasons: readonly string[];
  /** The tool's declared input schema, walked for an argument rejection's `fieldPath`. */
  inputSchema: ZodType;
}

/**
 * How a call settled before classification: `ok` (handler result) or
 * `input_required` (an input-required round) with no code and no thrown value,
 * or `error` (anything thrown, a pre-handler rejection included) with both.
 * The recorder maps `error` + code -32011 to `cancelled` and `error` + code
 * -32042 to `ok`.
 */
export type ToolCallSettlement =
  | { code?: never; error?: never; settled: 'ok' | 'input_required' }
  | {
      /** The JSON-RPC code the caller receives (`ErrorHandler.determineErrorCode`). */
      code: JsonRpcErrorCode;
      /** The thrown value. */
      error: unknown;
      settled: 'error';
    };

/** One settled tool call, as the measurement hooks see it. */
export type ToolCallRecord = ToolDeclarations &
  ToolCallSettlement & {
    /** Measured-region duration in ms. Absent for a pre-handler rejection. */
    durationMs?: number;
    /** Registered tool name. */
    tool: string;
  };

/** A call that settled in `error`: the only kind that can add a failure row. */
type FailedToolCall = Extract<ToolCallRecord, { settled: 'error' }>;

/**
 * What a tool's measurement hooks count its calls with: the app's recorder and
 * what the recorder reads off the tool's definition. Present only while the
 * app reports usage, and never on a Worker.
 */
export interface ToolUsage extends ToolDeclarations {
  recorder: UsageRecorder;
}

/** Accumulates one reporting window. Never throws out of `record`. */
export interface UsageRecorder {
  record(call: ToolCallRecord): void;
  /** Snapshot and reset the window. `undefined` when no tool call landed in it. */
  takeWindow(now: Date): UsageWindow | undefined;
}

/** One reporting window: `tools`, `failures`, and `failuresOverflow` are the #906 payload's fields. */
export interface UsageWindow {
  failures: FailureRowPayload[];
  failuresOverflow: number;
  tools: ToolCountersPayload[];
  windowEnd: Date;
  windowStart: Date;
}

/** The most failure rows a window keeps; failed calls of a later kind count in `failuresOverflow`. */
const MAX_FAILURE_ROWS = 50;

/** The reasons the framework raises itself, counted as themselves whether or not a tool declares them. */
const FRAMEWORK_REASONS: ReadonlySet<string> = new Set([
  INVALID_ARGUMENTS_REASON,
  CLIENT_CAPABILITY_MISSING_REASON,
]);

/** One tool's counters while its window is open. */
interface ToolTally {
  cancelled: number;
  failed: number;
  latencyBuckets: number[];
  name: string;
  ok: number;
  reasons: Map<string, number>;
}

/** A failure row without its `count`: the fields that make up its kind. */
type FailureKind = Omit<FailureRowPayload, 'count'>;

/**
 * Creates a recorder whose window opens now. `appRootDir` is the application
 * root the failure rows' stack frames are resolved against.
 */
export function createUsageRecorder(options: { appRootDir: string }): UsageRecorder {
  const locate = createAppFrameLocator(options.appRootDir);
  let windowStart = new Date();
  let tools = new Map<string, ToolTally>();
  let failures = new Map<string, FailureRowPayload>();
  let failuresOverflow = 0;

  return {
    record(call) {
      try {
        const outcome = outcomeOf(call);
        // Everything that reads the thrown value runs before the first counter moves, so a
        // failure that throws on read leaves the window as it was.
        const kind =
          outcome === 'failed' && call.settled === 'error' ? failureKind(call, locate) : undefined;

        let tally = tools.get(call.tool);
        if (tally === undefined) {
          tally = {
            cancelled: 0,
            failed: 0,
            latencyBuckets: new Array<number>(LATENCY_BOUNDS_MS.length + 1).fill(0),
            name: call.tool,
            ok: 0,
            reasons: new Map(),
          };
          tools.set(call.tool, tally);
        }
        tally[outcome]++;
        if (call.durationMs !== undefined) {
          const bucket = latencyBucket(call.durationMs);
          tally.latencyBuckets[bucket] = (tally.latencyBuckets[bucket] ?? 0) + 1;
        }
        if (kind === undefined) return;

        if (kind.reason !== null) {
          tally.reasons.set(kind.reason, (tally.reasons.get(kind.reason) ?? 0) + 1);
        }
        const key = JSON.stringify(kind);
        const row = failures.get(key);
        if (row !== undefined) row.count++;
        else if (failures.size < MAX_FAILURE_ROWS) failures.set(key, { ...kind, count: 1 });
        else failuresOverflow++;
      } catch {
        // Counting never changes a call's result.
      }
    },

    takeWindow(now) {
      const start = windowStart;
      windowStart = now;
      if (tools.size === 0) return;
      const window: UsageWindow = {
        windowStart: start,
        windowEnd: now,
        tools: [...tools.values()].map((tally) => ({
          name: tally.name,
          ok: tally.ok,
          failed: tally.failed,
          cancelled: tally.cancelled,
          reasons: Object.fromEntries(tally.reasons),
          latencyBuckets: tally.latencyBuckets,
        })),
        failures: [...failures.values()],
        failuresOverflow,
      };
      tools = new Map();
      failures = new Map();
      failuresOverflow = 0;
      return window;
    },
  };
}

/**
 * The one counter a call adds to: an `input_required` round and a URL
 * elicitation (`-32042`) count as `ok`, a `RequestCancelled` (`-32011`) as
 * `cancelled`, and every other failure, pre-handler rejections included, as
 * `failed`.
 */
function outcomeOf(call: ToolCallRecord): 'cancelled' | 'failed' | 'ok' {
  if (call.settled !== 'error') return 'ok';
  // Widened: the `McpError` a thrown SDK `ProtocolError` converts to keeps the
  // SDK's code, so `-32042` arrives typed as a `JsonRpcErrorCode`.
  const code: number = call.code;
  if (code === JsonRpcErrorCode.RequestCancelled) return 'cancelled';
  if (code === ProtocolErrorCode.UrlElicitationRequired) return 'ok';
  return 'failed';
}

/** The index of the bucket `durationMs` falls in: the first bound it does not exceed, else the last. */
function latencyBucket(durationMs: number): number {
  const index = LATENCY_BOUNDS_MS.findIndex((bound) => durationMs <= bound);
  return index === -1 ? LATENCY_BOUNDS_MS.length : index;
}

/**
 * The kind of a failed call. `reason`, `upstreamStatus`, and the issue fields
 * read only an `McpError`'s `data`; `reason` keeps only a declared or
 * framework reason, so a reason the thrown value made up — which can carry
 * caller input — is never sent.
 */
function failureKind(
  call: FailedToolCall,
  locate: (error: unknown) => AppFrame | null,
): FailureKind {
  const { code } = call;
  const data = readErrorData(call.error);
  const reason = reasonOf(data, call.declaredReasons);
  const issue = reason === INVALID_ARGUMENTS_REASON ? firstIssue(data) : undefined;
  return {
    tool: call.tool,
    code,
    category: getErrorCategory(code, data),
    reason,
    errorConstructor: constructorName(call.error),
    frame: locate(call.error),
    upstreamStatus: upstreamStatus(data),
    issueCode: issue === undefined ? null : issueCode(issue),
    fieldPath: issue === undefined ? null : issueFieldPath(issue, call.inputSchema),
  };
}

/**
 * A string `data.reason` the tool declares, or one of the framework's own, as
 * itself; any other string as `undeclared`; `null` when there is none.
 */
function reasonOf(
  data: Record<string, unknown> | undefined,
  declared: readonly string[],
): string | null {
  const reason = data?.reason;
  if (typeof reason !== 'string') return null;
  return FRAMEWORK_REASONS.has(reason) || declared.includes(reason) ? reason : 'undeclared';
}

/** The integer HTTP status in `100..599` an `McpError` carries as `data.status`, else `null`. */
function upstreamStatus(data: Record<string, unknown> | undefined): number | null {
  const status = data?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

/**
 * The name of the function that constructed `error`, read off its prototype
 * so an own `constructor` field — one `Object.assign` copied from parsed JSON —
 * is never what is sent; `null` for a primitive, a value with no constructor,
 * or a name that is not an identifier within the payload's bound.
 */
function constructorName(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  try {
    const maker = (Object.getPrototypeOf(error) as { constructor?: unknown } | null)?.constructor;
    const name = typeof maker === 'function' ? maker.name : undefined;
    return typeof name === 'string' &&
      name.length <= MAX_ERROR_CONSTRUCTOR_LENGTH &&
      ERROR_CONSTRUCTOR_PATTERN.test(name)
      ? name
      : null;
  } catch {
    return null;
  }
}

/** The argument rejection's first issue (`data.issues[0]`), or `undefined` when it has none. */
function firstIssue(data: Record<string, unknown> | undefined): object | undefined {
  try {
    const issues = data?.issues;
    const first: unknown = Array.isArray(issues) ? issues[0] : undefined;
    return first !== null && typeof first === 'object' ? first : undefined;
  } catch {
    return;
  }
}

/** The first issue's Zod code when it has the shape of one, else `null`. */
function issueCode(issue: object): string | null {
  const code = readField(issue, 'code');
  return typeof code === 'string' && ISSUE_CODE_PATTERN.test(code) ? code : null;
}

/** The first issue's path through the declared schema ({@link declaredFieldPath}), else `null`. */
function issueFieldPath(issue: object, schema: ZodType): string[] | null {
  const path = readField(issue, 'path');
  return Array.isArray(path) ? declaredFieldPath(schema, path) : null;
}
