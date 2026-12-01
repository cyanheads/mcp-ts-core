/**
 * @fileoverview The wire format of an opt-in usage report (schema version 1):
 * the strict Zod schema every report is parsed against before it is sent, and
 * the latency bucket bounds its counters use. A report that fails the parse is
 * dropped without a request, so a field the schema does not name can never
 * leave the process.
 * @module src/core/usageReporting/usageReport
 */

import { z } from 'zod';

/**
 * Latency bucket upper bounds (ms, inclusive). Bucket i counts durations in
 * (B[i-1], B[i]]: bucket 0 is <= 10, bucket 12 is > 60000.
 */
export const LATENCY_BOUNDS_MS = [
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;

/** `errorConstructor`: an identifier of at most 128 characters. */
export const ERROR_CONSTRUCTOR_PATTERN = /^[A-Za-z_$][\w$]*$/;
export const MAX_ERROR_CONSTRUCTOR_LENGTH = 128;
/** `issueCode`: a Zod issue code's shape. */
export const ISSUE_CODE_PATTERN = /^[a-z_]{1,32}$/;

const Count = z.int().nonnegative();
const Label = z.string().min(1).max(256);
const ToolName = z.string().min(1).max(128);

const FailureRow = z
  .object({
    tool: ToolName,
    // failed calls of this kind in the window
    count: z.int().positive(),
    // JSON-RPC code the caller received
    code: z.int(),
    category: z.enum(['client', 'server', 'upstream']),
    // allowed reason, 'undeclared', or null when the error carries no data.reason
    reason: Label.nullable(),
    errorConstructor: z
      .string()
      .max(MAX_ERROR_CONSTRUCTOR_LENGTH)
      .regex(ERROR_CONSTRUCTOR_PATTERN)
      .nullable(),
    frame: z
      .object({
        // relative to the package root, '/'-separated
        file: z.string().min(1).max(512),
        line: z.int().positive(),
        function: z.string().min(1).max(256).nullable(),
      })
      .strict()
      .nullable(),
    upstreamStatus: z.int().min(100).max(599).nullable(),
    // argument rejections only
    issueCode: z.string().regex(ISSUE_CODE_PATTERN).nullable(),
    // argument rejections only: declared keys, '[]', '{}'
    fieldPath: z.array(Label).max(10).nullable(),
  })
  .strict();

const ToolCounters = z
  .object({
    name: ToolName,
    // successes, input_required rounds, and URL elicitations (-32042)
    ok: Count,
    // every other non-cancelled outcome, pre-handler rejections included
    failed: Count,
    // RequestCancelled (-32011) in the measured region
    cancelled: Count,
    // failed calls by reason, 'undeclared' as one key
    reasons: z.record(Label, z.int().positive()),
    // measured calls only
    latencyBuckets: z.array(Count).length(LATENCY_BOUNDS_MS.length + 1),
  })
  .strict();

/** The strict schema of one usage report. */
export const UsageReport = z
  .object({
    schemaVersion: z.literal(1),
    // crypto.randomUUID(), one per report
    reportId: z.uuid(),
    // unpadded base64url HMAC-SHA-256
    installId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    installIdPersistent: z.boolean(),
    // Date#toISOString()
    windowStart: z.iso.datetime(),
    windowEnd: z.iso.datetime(),
    server: z
      .object({ name: z.string().min(1).max(214), version: z.string().min(1).max(256) })
      .strict(),
    // FRAMEWORK_VERSION
    frameworkVersion: z.string().min(1).max(64),
    runtime: z
      .object({ name: z.enum(['node', 'bun']), version: z.string().min(1).max(64) })
      .strict(),
    // process.platform
    os: z.string().min(1).max(32),
    // process.arch
    arch: z.string().min(1).max(32),
    transport: z.enum(['stdio', 'http']),
    // tools with at least one call in the window
    tools: z.array(ToolCounters).min(1),
    // first 50 distinct kinds in the window
    failures: z.array(FailureRow).max(50),
    // failed calls whose kind arrived after the 50th
    failuresOverflow: Count,
  })
  .strict();

/** One usage report, as the schema parses it. */
export type UsageReportPayload = z.infer<typeof UsageReport>;

/** One `failures[]` row: every field but `count` is the row's kind. */
export type FailureRowPayload = z.infer<typeof FailureRow>;

/** One `tools[]` entry. */
export type ToolCountersPayload = z.infer<typeof ToolCounters>;
