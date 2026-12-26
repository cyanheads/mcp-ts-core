/**
 * @fileoverview Shapes the `CallToolResult` a tool call returns: `content[]`
 * from `format()` and collected media, the error envelope mirrored across
 * `content[]` and `structuredContent.error`, and the success result with its
 * enrichment merge and `content[]` trailer.
 * @module src/mcp-server/tools/utils/toolResult
 */

import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { Context, EnrichmentStore } from '@/core/context.js';
import { readContentStore, readEnrichmentStore } from '@/core/context.js';
import { type OutputContractSubject, parseOutputContract } from '@/mcp-server/outputContract.js';
import { internalError, type JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { codeFence, codeSpan } from '@/utils/formatting/codeSpan.js';
import {
  escapeMarkdownInline,
  escapeMarkdownInlineWithLiterals,
} from '@/utils/formatting/markdownInline.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import { isInstance, readWireErrorData } from '@/utils/internal/error-handler/helpers.js';
import { upstreamRecoveryHint } from '@/utils/network/upstreamRecovery.js';
import type { AnyToolDefinition } from './toolDefinition.js';
import { enrichmentSchema } from './toolOutputSchema.js';

// ---------------------------------------------------------------------------
// Default formatter
// ---------------------------------------------------------------------------

const defaultResponseFormatter = (result: unknown): ContentBlock[] => [
  { type: 'text', text: JSON.stringify(result, null, 2) },
];

/**
 * Renders `content[]` for a validated tool result: `format()` (or the JSON
 * default) over the domain payload, with any blocks collected via
 * `ctx.content` (image/audio bytes) prepended. Collected blocks ride
 * `content[]` only — never `structuredContent` — so a handler can surface
 * media for the model without the base64 duplicating into the typed output.
 *
 * A formatter failure is isolated from handler failures so it classifies as
 * an internal error, carrying the formatter's own error as `cause`.
 */
export function renderToolContent(
  def: AnyToolDefinition,
  validatedOutput: Record<string, unknown>,
  ctx: Context,
): ContentBlock[] {
  let content: ContentBlock[];
  try {
    content = (def.format ?? defaultResponseFormatter)(validatedOutput);
  } catch (formatError) {
    throw internalError(
      `Output formatting failed: ${formatError instanceof Error ? formatError.message : String(formatError)}`,
      undefined,
      { cause: formatError },
    );
  }
  const collected = readContentStore(ctx)?.blocks;
  return collected && collected.length > 0 ? [...collected, ...content] : content;
}

// ---------------------------------------------------------------------------
// Error response shaping
// ---------------------------------------------------------------------------

/**
 * Pulls `data.recovery.hint` from an error data payload when present and
 * non-empty. Returns `undefined` otherwise. Used to mirror the hint into
 * `content[]` text so format()-only clients see the same recovery guidance
 * structuredContent-only clients receive via `error.data.recovery.hint`.
 */
function extractRecoveryHint(data: Record<string, unknown> | undefined): string | undefined {
  const hint = (data?.recovery as { hint?: unknown } | undefined)?.hint;
  return typeof hint === 'string' && hint.length > 0 ? hint : undefined;
}

/**
 * The compact trailing line carrying the two `data` fields a caller branches
 * on — `reason`, the stable identifier, and `retryable`, whether a retry can
 * succeed (#458) — then `retry after <n> s`, the wait a rate-limited failure
 * names in `data.retryAfter` (#627), then `request <id>`, the `data.requestId`
 * the server's log records carry (#576). All four reach
 * `structuredContent.error.data`; without this line none reaches the text
 * surface, so a model that just failed cannot tell a deterministic rejection
 * from a transient one or how long to wait, and a failure reported from a
 * `content[]`-only client cannot be matched to its log record.
 *
 * Returns `undefined` when `data` carries none of them — an `McpError` with no
 * `data` outside a request, as `runToolContract` builds it — leaving the text
 * as it was. The numeric `code` and `data.issues` stay JSON-only on purpose:
 * the code is the one envelope field a model cannot act on, and the message
 * already renders the issues as sentences.
 */
function renderBranchableTerms(data: Record<string, unknown> | undefined): string | undefined {
  const terms: string[] = [];
  if (typeof data?.reason === 'string' && data.reason.length > 0) {
    terms.push(`reason ${escapeMarkdownInline(data.reason)}`);
  }
  if (typeof data?.retryable === 'boolean') {
    terms.push(data.retryable ? 'retryable' : 'not retryable');
  }
  const wait = retryAfterTerm(data?.retryAfter);
  if (wait !== undefined) terms.push(wait);
  if (typeof data?.requestId === 'string' && data.requestId.length > 0) {
    terms.push(`request ${data.requestId}`);
  }
  return terms.length > 0 ? `(${terms.join(' · ')})` : undefined;
}

/**
 * The `retry after` term for a `data.retryAfter` value: a finite non-negative
 * number as seconds (`retry after 30 s`), which is what the framework's own
 * errors carry, and a string, which only a server's own error does, as given in
 * a {@link codeSpan}, so a header it copied reads back exactly. Anything else
 * adds no term: another type, a negative or non-finite number, a string of
 * whitespace alone, or one holding a line break, which the one-line terms cannot
 * carry.
 */
function retryAfterTerm(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? `retry after ${value} s` : undefined;
  }
  if (typeof value === 'string' && /\S/.test(value) && !/[\r\n]/.test(value)) {
    return `retry after ${codeSpan(value)}`;
  }
  return;
}

/**
 * Shapes a `CallToolResult` for a tool error response with parity across both
 * surfaces clients forward to the agent:
 * - `content[]` — read by clients like Claude Desktop (markdown)
 * - `structuredContent.error` — read by clients like Claude Code (JSON)
 *
 * The text carries the message, the `data.recovery.hint` when it adds
 * something, and the `reason` / `retryable` / `retry after` / `request` terms
 * {@link renderBranchableTerms} renders, in that order; the numeric `code` and
 * `data.issues` stay JSON-only. A `data.retryAfter` renders as seconds, or as a
 * code span when it is a string, and a malformed one adds no term.
 *
 * The message, hint, and reason are caller or upstream text, so each is
 * rendered through {@link escapeMarkdownInline} (#760): a CommonMark parse of
 * the block reads each back exactly as `structuredContent.error` carries it,
 * rather than as emphasis, a code span, raw HTML, or a list. A handler throws
 * raw text for that reason — escaping it first would put the backslashes on
 * both surfaces. Each occurrence of a `literals` value in the message or hint —
 * what the thrown `McpError` declares the caller must send back verbatim
 * (#818) — renders as a code span instead
 * ({@link escapeMarkdownInlineWithLiterals}), so a model copying it from the
 * text carries no backslash; the parse still reads the raw strings back.
 *
 * The `Recovery:` line is dropped when the message already contains the hint
 * verbatim (#459) — `buildArgumentRecoveryHint` restates a constraint or
 * refinement issue as its own message line, and a hint made only of those is
 * the message's issue text, so repeating it costs the reader without adding a
 * next step. Containment, not equality: the argument-rejection preamble leaves
 * that text whole on screen, and so does a handler hint the message embeds.
 * `structuredContent.error.data.recovery.hint` stays populated either way, so
 * #445's guarantee holds on the JSON surface.
 *
 * Note: `_meta.error` is intentionally NOT emitted — the error code, message,
 * and data live on `structuredContent.error` instead, mirroring the success
 * path's `structuredContent` surface.
 */
export function buildToolErrorResult(
  code: JsonRpcErrorCode,
  message: string,
  data: Record<string, unknown> | undefined,
  literals: readonly string[] = [],
): CallToolResult {
  const hint = extractRecoveryHint(data);
  const blocks = [`Error: ${escapeMarkdownInlineWithLiterals(message, literals)}`];
  if (hint !== undefined && !message.trim().includes(hint.trim())) {
    blocks.push(`Recovery: ${escapeMarkdownInlineWithLiterals(hint, literals)}`);
  }
  const terms = renderBranchableTerms(data);
  if (terms !== undefined) blocks.push(terms);
  const text = blocks.join('\n\n');
  return {
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: {
      error: {
        code,
        message,
        ...(data !== undefined && { data }),
      },
    },
  };
}

/**
 * Builds an error `CallToolResult` from a raw thrown value. Classifies via
 * {@link ErrorHandler.classifyOnly} when the value isn't already an
 * `McpError`. Only propagates data from `McpError` (its declared `data`) or
 * `ZodError` (its `issues`, bounded by `classifyOnly` to the first 10 with
 * `issuesCount` beside a cut list, #710), so internal classification context
 * never leaks to clients.
 *
 * `requestId`, when given, is set as `data.requestId` on the envelope — after
 * the thrown data, so the framework's value replaces a thrown one, as
 * canonical fields win in log records (#550) — and closes the `content[]`
 * terms line (#576). It is the one request-context field that reaches `data`,
 * added here rather than to the thrown `McpError.data`, so the error the
 * handler threw and the log record's `errorData` stay context-free (#548).
 * `runToolContract` passes none: it has no real request, so a thrown
 * `data.requestId` is dropped rather than rendered as one.
 *
 * Never throws on the thrown value (#697): its `code`, `message`, and `data`
 * are read as {@link ErrorHandler.classifyOnly} reads them, so one that cannot
 * be read is `InternalError`, `'[Unreadable]'`, or left out, and `data` is a
 * copy of the thrown one in which every field is one the wire carries
 * ({@link readWireErrorData}). Its `literals` are read the same way
 * ({@link readLiterals}).
 *
 * Use after invoking {@link ErrorHandler.handleError} for OTel/logging side
 * effects — this helper does not log.
 */
export function classifyAndBuildToolErrorResult(
  error: unknown,
  requestId?: string,
): CallToolResult {
  const withRequestId = (data: Record<string, unknown> | undefined) => {
    if (requestId !== undefined) return { ...data, requestId };
    if (data?.requestId === undefined) return data;
    const { requestId: _thrown, ...rest } = data;
    return Object.keys(rest).length > 0 ? rest : undefined;
  };
  // `classifyOnly` returns only a `ZodError`'s bounded issues as `data`; a thrown `McpError`'s is copied here.
  const { code, message, data } = ErrorHandler.classifyOnly(error);
  /**
   * `resolveDeclaredFailure` fills an `McpError`; any other thrown value gets
   * its code only here, so a plain error classified as a rate limit takes the
   * default hint here.
   */
  const hint = isInstance(error, McpError)
    ? undefined
    : upstreamRecoveryHint(code, undefined, false);
  return buildToolErrorResult(
    code,
    message,
    withRequestId(
      hint === undefined ? (readWireErrorData(error) ?? data) : { ...data, recovery: { hint } },
    ),
    readLiterals(error),
  );
}

/**
 * The strings a thrown `McpError` declares as `literals`; none for any other
 * value, for `literals` that are not an array, and for one that cannot be read
 * — a getter or `Proxy` trap that throws, a revoked `Proxy` — so the error
 * path never throws on what was thrown (#697).
 */
function readLiterals(error: unknown): readonly string[] {
  if (!isInstance(error, McpError)) return [];
  try {
    const literals: unknown = error.literals;
    return Array.isArray(literals)
      ? literals.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Success response shaping — enrichment merge + trailer
// ---------------------------------------------------------------------------

/**
 * Refuses a present top-level `error` key, whatever its value, and passes every
 * other key through. Only ever parsed against a value that carries the key.
 */
const RESERVED_ERROR_KEY = z.looseObject({
  error: z
    .never({ error: 'Reserved for the failure envelope; a successful result cannot carry it' })
    .optional(),
});

/**
 * Fails a parsed success value carrying a top-level `error` key as a violation
 * of `subject`'s contract. `structuredContent.error` is the failure envelope on
 * the wire, so a success carrying one — envelope-shaped or not — reads as a
 * failure to clients. `tool()` refuses an `error` field declared in `output` or
 * `enrichment`; this catches the key an open root (`.passthrough()`,
 * `.catchall()`) keeps undeclared.
 */
function refuseErrorKey(value: Record<string, unknown>, subject: OutputContractSubject): void {
  if (Object.hasOwn(value, 'error')) parseOutputContract(RESERVED_ERROR_KEY, value, subject);
}

/**
 * Parses a handler's returned value against the tool's `output` schema. A value
 * that breaks it, or carries a top-level `error` key ({@link refuseErrorKey}),
 * fails as `InternalError` naming the tool and the output contract — a server
 * fault, never the caller's `ValidationError` (#480). {@link createToolHandler}
 * and the `runToolContract` test helper both route through it.
 */
export function parseToolOutput(def: AnyToolDefinition, value: unknown): Record<string, unknown> {
  const subject = { kind: 'Tool', name: def.name, contract: 'output' } as const;
  const parsed = parseOutputContract(def.output, value, subject) as Record<string, unknown>;
  refuseErrorKey(parsed, subject);
  return parsed;
}

/**
 * `value` as a code literal a CommonMark parse reads back exactly: a
 * {@link codeSpan} for one line (nothing for the empty string), and for a value
 * holding a line break a {@link codeFence} on lines of its own — a code span
 * reads a line break back as a space, and a closing fence with text after it on
 * its line does not close. CR and CRLF read back as LF.
 */
function codeLiteral(value: string): string {
  if (!/[\r\n]/.test(value)) return codeSpan(value);
  return `\n${codeFence(value.replace(/\r\n?/g, '\n'))}\n`;
}

/**
 * Renders an enrichment value as compact trailer text for the echo, delta, and
 * default arms. A string, and the JSON of an object, is caller or upstream data
 * an agent may copy into its next call — a query, a cursor, SQL — so it renders
 * as a {@link codeLiteral}, which reads back as written with no escape to carry
 * along (#785); a number, boolean, or `null` renders as itself.
 */
function formatEnrichmentScalar(value: unknown): string {
  if (value == null) return String(value);
  if (typeof value === 'object') return codeLiteral(JSON.stringify(value));
  if (typeof value === 'string') return codeLiteral(value);
  return String(value);
}

/**
 * True when a rendered field's last line leaves open a CommonMark container that
 * lazy continuation would pull the next field into — a block quote (`>`) or a
 * list item (`-`, `+`, `*`, `1.`, `1)`), each indented up to three spaces.
 *
 * Keyed on the line, not the field kind: a custom `enrichmentTrailer.render` can
 * emit multi-line markdown whose final line is a quote or a bullet, and either
 * one swallows what follows exactly as a `notice` does.
 *
 * A list marker must be followed by a space or end the line, so `**0 total**`
 * and a `***` rule are not mistaken for bullets.
 */
function opensLazyContainer(text: string): boolean {
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  return /^ {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])(?: |$))/.test(lastLine);
}

/**
 * Joins rendered fields into the trailer body, closing any open container before
 * the next field. CommonMark lazy continuation folds an unprefixed paragraph line
 * that follows a block quote or list item *into* it, so a bare `\n` would render
 * server-authored facts (totals, query echoes) as quoted text attributed to the
 * notice, or as the tail of somebody's last bullet. Emitting the blank line only
 * after those lines keeps the compact single-`\n` layout everywhere else.
 */
function joinTrailerFields(fields: string[]): string {
  let text = '';
  for (const field of fields) {
    if (text.length > 0) text += opensLazyContainer(text) ? '\n\n' : '\n';
    text += field;
  }
  return text;
}

/**
 * Renders accumulated enrichment as a single `content[]` trailer block, so
 * `content[]`-only clients see the same context `structuredContent` clients get
 * from the merged output. Per field, rendering resolves in order:
 *   1. a per-field `enrichmentTrailer.render` (the author's full control; wins
 *      over everything — the escape hatch for structured fields that would
 *      otherwise JSON-blob),
 *   2. the kind-tag set by a field-helper (notice → blockquote, total →
 *      "N total", echo → "Query: …", delta → "field: before → after"),
 *   3. the generic `**key:** value` fallback (key overridable via `label`),
 *      `JSON.stringify`-ing non-scalars.
 *
 * Echo, delta, and default values are data, rendered through
 * {@link formatEnrichmentScalar} as code literals, so their Markdown-active
 * characters read back literally and carry no escapes into a call that reuses
 * them. Authored text stays live Markdown: a `render` result, a `label`, the
 * `total` line, and the `notice` blockquote, whose author escapes any untrusted
 * text embedded in it.
 *
 * `parsed` is the parsed enrichment, so renderers receive the typed, post-parse
 * value rather than the raw accumulator entry. The rendered markdown is
 * appended to `content[]` only — `structuredContent` is built separately from
 * the parsed values and never carries this trailer text. The trailer text
 * leads with a blank-line separator so it stands off the preceding block on
 * clients that concatenate adjacent text blocks with no join (#257); markdown
 * collapses consecutive blank lines, so clients that do insert their own
 * separator render at most one blank line either way. Fields are joined by
 * {@link joinTrailerFields}, which terminates block quotes so a following field
 * renders as its own block (#308). A field enriched as `undefined` has no line
 * and reaches no renderer (#940). Returns `[]` when no field has a value.
 */
function renderEnrichmentTrailer(
  store: EnrichmentStore,
  trailer: AnyToolDefinition['enrichmentTrailer'],
  parsed: Record<string, unknown>,
): ContentBlock[] {
  const fields: string[] = [];
  for (const key of Object.keys(store.values)) {
    // The trailer mirrors structuredContent, which carries neither a key the
    // enrichment parse stripped (undeclared, `constructor` included) nor one
    // whose value is undefined.
    const value = Object.hasOwn(parsed, key) ? parsed[key] : undefined;
    if (value === undefined) continue;
    const cfg = trailer?.[key];
    if (cfg?.render) {
      fields.push(cfg.render(value));
      continue;
    }
    switch (store.kinds.get(key)) {
      case 'notice':
        // Every line is quoted: one left bare ends the quote, and the rest of
        // the notice renders as top-level Markdown (#765).
        fields.push(
          String(value)
            .split(/\r\n|\r|\n/)
            .map((line) => (line === '' ? '>' : `> ${line}`))
            .join('\n'),
        );
        break;
      case 'total':
        fields.push(`**${String(value)} total**`);
        break;
      case 'echo':
        fields.push(`Query: ${formatEnrichmentScalar(value)}`);
        break;
      case 'delta': {
        const { after, before } = (value ?? {}) as { after?: unknown; before?: unknown };
        // A side that is undefined has no key in structuredContent either, so
        // the pair renders as the object it is there.
        const change =
          before === undefined || after === undefined
            ? formatEnrichmentScalar(value)
            : `${formatEnrichmentScalar(before)} → ${formatEnrichmentScalar(after)}`;
        fields.push(`**${cfg?.label ?? key}:** ${change}`);
        break;
      }
      default:
        fields.push(`**${cfg?.label ?? key}:** ${formatEnrichmentScalar(value)}`);
    }
  }
  return fields.length > 0 ? [{ type: 'text', text: `\n\n${joinTrailerFields(fields)}` }] : [];
}

/**
 * Shapes the success `CallToolResult` surfaces from the validated domain payload
 * plus any accumulated enrichment:
 * - `structuredContent` — the domain output with the enrichment merged onto it;
 *   the bare domain output when no enrichment block.
 * - `content[]` — the caller-rendered domain content (from `format()` or the
 *   JSON-stringify default, applied to the **domain payload only**) with the
 *   enrichment trailer always appended. Rendering the domain payload — never the
 *   merged object — keeps enrichment out of the JSON blob and avoids double-render.
 *
 * Only the enrichment values are parsed here, against {@link enrichmentSchema}:
 * `domainValidated` is already the parse of the handler's return against
 * `output`, and parsing it again would refuse a field whose parsed value is not
 * valid input to it and apply a transform twice (#846). A required enrichment
 * field the handler never populated fails that parse, surfacing the authoring
 * bug as a loud `InternalError` naming the enrichment contract rather than
 * dropping it silently (#480); so does an undeclared `error` key an open root
 * kept ({@link refuseErrorKey}), and, under an open root, an enriched key
 * naming a declared `output` field, which the merge would otherwise put over
 * that field's parsed value.
 */
export function buildToolSuccessResult(
  def: AnyToolDefinition,
  ctx: Context,
  domainValidated: Record<string, unknown>,
  domainContent: ContentBlock[],
): Pick<CallToolResult, 'content' | 'structuredContent'> {
  if (!def.enrichment) {
    return { structuredContent: domainValidated, content: domainContent };
  }
  const store = readEnrichmentStore(ctx);
  const values = store?.values ?? {};
  const subject = { kind: 'Tool', name: def.name, contract: 'enrichment' } as const;
  const enrichment = parseOutputContract(
    enrichmentSchema(def, def.enrichment),
    values,
    subject,
  ) as Record<string, unknown>;
  refuseErrorKey(enrichment, subject);
  const trailer =
    store && Object.keys(values).length > 0
      ? renderEnrichmentTrailer(store, def.enrichmentTrailer, enrichment)
      : [];
  return {
    structuredContent: { ...domainValidated, ...enrichment },
    content: trailer.length > 0 ? [...domainContent, ...trailer] : domainContent,
  };
}
