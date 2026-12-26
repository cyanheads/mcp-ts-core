/**
 * @fileoverview Unified Context interface for tool and resource handlers.
 * Replaces the split `appContext` (RequestContext) + `sdkContext` (RequestHandlerExtra)
 * pattern with a single object that provides logging, storage, protocol capabilities,
 * and cancellation.
 * @module src/core/context
 */

import type {
  ClientCapabilities,
  ContentBlock,
  InputRequiredSpec,
  InputResponses,
  InputResponseView,
  LoggingLevel,
  StandardSchemaV1,
} from '@modelcontextprotocol/server';
import type { ZodObject, ZodRawShape, ZodType, z } from 'zod';

import type { StorageService } from '@/storage/core/StorageService.js';
import {
  type ErrorContract,
  type ErrorFactoryOptions,
  invalidRequest,
  JsonRpcErrorCode,
  McpError,
} from '@/types-global/errors.js';
import { isDefaultRecovery } from '@/utils/internal/error-handler/defaultRecovery.js';
import {
  errorText,
  isInstance,
  messageText,
  readErrorData,
  readField,
  UNREADABLE,
} from '@/utils/internal/error-handler/helpers.js';
import type { Logger, McpLogLevel } from '@/utils/internal/logger.js';
import { toLogValue, toMirrorValue } from '@/utils/internal/logValue.js';
import {
  type AuthContext,
  type RequestContext,
  withExtra,
} from '@/utils/internal/requestContext.js';
import { upstreamRecoveryHint } from '@/utils/network/upstreamRecovery.js';

// Re-export AuthContext so consumers can type against it from ./context
export type { AuthContext };

// ---------------------------------------------------------------------------
// Multi-round-trip input (MCP 2026-07-28)
// ---------------------------------------------------------------------------

/**
 * Suspends the handler and asks the caller for more input.
 *
 * Never returns: it throws a control-flow signal the handler factory converts
 * into the protocol's `input_required` result. The client (2026-07-28 era) or
 * the SDK's legacy shim (2025 era) fulfils the embedded requests and re-invokes
 * the handler with the same arguments plus `ctx.inputs` populated, so a handler
 * reads `ctx.inputs` first and only requests what is still missing.
 *
 * **Write it as `return ctx.requestInput(...)`.** The `never` return makes it
 * valid in return position for any output type, and it is what lets TypeScript
 * narrow away the `undefined` on the line below:
 *
 * ```ts
 * const confirmed = ctx.inputs.accepted('confirm', Confirm);
 * if (!confirmed) {
 *   return ctx.requestInput({
 *     inputRequests: {
 *       confirm: inputRequired.elicit({
 *         message: `Delete ${input.path}?`,
 *         requestedSchema: Confirm,
 *       }),
 *     },
 *   });
 * }
 * // `confirmed` is narrowed here.
 * ```
 *
 * Calling it as a bare statement works at runtime and is the only option from a
 * service-layer helper, but TypeScript will not narrow across it.
 *
 * At least one of `inputRequests` or `requestState` must be supplied.
 * `requestState` round-trips through the client and comes back on re-entry.
 * With `MCP_REQUEST_STATE_KEY` set the framework seals the string before it
 * leaves and the SDK verifies it before the handler runs, so a retry can only
 * echo state this server minted, for the same principal, within 900 s; unset,
 * it is whatever the client sent. Sealed or not, it can be replayed within its
 * lifetime — a consent gate keeps what was confirmed (operation, caller,
 * target) in a `ctx.state` record, redeemed once, and sends only that
 * record's random id.
 *
 * `options` shape only the refusal a 2025-era connection gets when its client
 * declared no matching capability — see {@link RequestInputOptions}. They never
 * reach the wire on a request the connection can serve.
 */
export type RequestInputFn = (spec: InputRequiredSpec, options?: RequestInputOptions) => never;

/** Per-call options for {@link RequestInputFn}. */
export interface RequestInputOptions {
  /**
   * A sentence appended, after a space, to the recovery hint of the
   * `client_capability_missing` refusal — for a handler whose own arguments can
   * stand in for the answer it asked for:
   *
   * ```ts
   * return ctx.requestInput(
   *   { inputRequests: { noun: inputRequired.elicit({ message: 'I need a noun.', requestedSchema: Answer }) } },
   *   { fallbackHint: 'Or call again with noun supplied.' },
   * );
   * ```
   *
   * Omit it when nothing the caller can send replaces the answer — a consent
   * gate deliberately has no input field for it, since the model would fill it
   * in — and the hint stops at reconnecting with a capable client.
   */
  fallbackHint?: string;
}

/**
 * Reader over the input responses a request carried. Populated once the client
 * (or the legacy shim) has fulfilled a prior `ctx.requestInput(...)` — but a
 * client can also send responses on a call nothing asked for, so only what its
 * declared capabilities cover reaches here, at the mode level the request
 * would need: an elicit result needs `elicitation` (`elicitation.form` when it
 * carries `content`), a sampling result `sampling` (`sampling.tools` when it
 * holds a `tool_use` or `tool_result` block), a roots result `roots`. A
 * request with no capability view (`ctx.clientCapabilities` undefined) carries
 * none.
 *
 * Responses arrive from the client and are never validated by the SDK — pass a
 * schema to {@link ContextInputs.accepted} wherever the content matters. A
 * response a capable client sends is still client-supplied: it proves a
 * prompt was answered only when the handler redeems a record it stored when
 * it asked.
 */
export interface ContextInputs {
  /**
   * Accepted form-mode elicitation content for `key`, or `undefined` when the
   * key is missing, the user declined or cancelled, the response was of another
   * kind, or (with a schema) validation failed. Handlers treat every
   * `undefined` the same way: re-issue the request, or give up.
   */
  accepted<S extends StandardSchemaV1>(
    key: string,
    schema: S,
  ): StandardSchemaV1.InferOutput<S> | undefined;
  accepted<T extends Record<string, unknown> = Record<string, unknown>>(key: string): T | undefined;
  /**
   * Keys the SDK dropped because the client sent a wrapped rather than a bare
   * response object. Re-issue those requests instead of hard-failing.
   */
  readonly dropped: readonly string[];
  /** The raw response map, for kinds the helpers do not cover. */
  readonly responses: InputResponses | Record<string, unknown> | undefined;
  /**
   * The `requestState` this round carried: the string the handler returned on
   * the previous round — verified and unsealed when `MCP_REQUEST_STATE_KEY` is
   * set, the raw wire string otherwise — or `undefined` when the round carried
   * none.
   */
  state<T = string>(): T | undefined;
  /**
   * Discriminated view of one response entry — covers decline/cancel detection
   * and the sampling / roots kinds {@link ContextInputs.accepted} does not surface.
   */
  view(key: string): InputResponseView;
}

// ---------------------------------------------------------------------------
// Sub-interfaces
// ---------------------------------------------------------------------------

/**
 * Structured logger scoped to the current request.
 * Auto-includes requestId, traceId, tenantId in every log entry.
 */
export interface ContextLogger {
  debug(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, error?: Error, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  notice(msg: string, data?: Record<string, unknown>): void;
  warning(msg: string, data?: Record<string, unknown>): void;
}

/**
 * Tenant-scoped key-value storage.
 * Delegates to StorageService with the request's tenantId.
 */
export interface ContextState {
  /** Delete a key. */
  delete(key: string): Promise<void>;
  /** Delete multiple keys. Returns the number of keys deleted. */
  deleteMany(keys: string[]): Promise<number>;
  /** Get a value by key. Returns null if not found. */
  get<T = unknown>(key: string): Promise<T | null>;
  /** Get a value by key with runtime Zod validation. Returns null if not found. */
  get<T>(key: string, schema: ZodType<T>): Promise<T | null>;
  /** Get multiple values by key. Missing keys are omitted from the result. */
  getMany<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  /** List keys by prefix with pagination. */
  list(
    prefix?: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<{
    items: Array<{ key: string; value: unknown }>;
    cursor?: string;
  }>;
  /** Store a value. Accepts any JSON-serializable value; reads return its JSON form. */
  set(key: string, value: unknown, opts?: { ttl?: number }): Promise<void>;
  /** Store multiple values. */
  setMany(entries: Map<string, unknown>, opts?: { ttl?: number }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/**
 * The unified object every tool and resource handler receives.
 *
 * Extends {@link RequestContext}, so a handler's `ctx` goes straight into any
 * service, storage, or logger call that takes one — the identity and tracing
 * fields are inherited rather than redeclared, and both types stay closed.
 */
export interface Context extends RequestContext {
  /** Auth data when request is authenticated. */
  readonly auth?: AuthContext | undefined;

  // --- Client capabilities (always present; value may be undefined) ---
  /**
   * The capabilities the client declared for this request — on a 2025-era
   * connection the SDK's parsed `initialize` value, on 2026-07-28 the request's
   * own envelope as sent. `{}` when it declared none; `undefined` when no view
   * exists (a 2025-era request served per-request under
   * `MCP_SESSION_MODE=stateless`).
   *
   * Decides whether to *ask* for optional context — request roots only when
   * `roots` is declared, and fall through to another source otherwise, which a
   * 2026-07-28 request's `-32021` would not allow. Read `ctx.inputs` first so a
   * retry does not ask again. Never a reason to skip a consent prompt: a gate
   * that proceeds when `elicitation` is absent is the bypass a gate exists to
   * prevent. A bare `elicitation: {}` counts as declaring `elicitation.form`;
   * the SDK normalizes it at `initialize`, so it reads back as
   * `{ elicitation: { form: {} } }` on a 2025-era connection and as
   * `{ elicitation: {} }` on 2026-07-28.
   */
  readonly clientCapabilities: ClientCapabilities | undefined;

  // --- Content blocks (always present; no-op when unused) ---
  /**
   * Accumulates non-text content blocks (image/audio bytes) onto this request.
   * Blocks are prepended to the tool's `content[]` after `format()` runs and are
   * never placed in `structuredContent` — so a handler can emit media for the
   * calling model to see or hear without the base64 also duplicating into the
   * typed output field. Always present and callable from the handler and the
   * service layer (mirrors `ctx.enrich`); a no-op surface when never called. Call
   * `content.image(data, mimeType)` / `content.audio(data, mimeType)`, or
   * `content(block)` to push a raw {@link ContentBlock} (embedded resources,
   * resource links).
   */
  readonly content: ContentCollect;

  // --- Contract-bound resolvers (always present; no-op when no contract) ---
  /**
   * Accumulates agent-facing enrichment fields onto this request — empty-result
   * notices, query/filter echo, pagination totals. Values reach `structuredContent`
   * (merged into the validated output) and `content[]` (a trailer), exactly as the
   * error path surfaces `recovery.hint` across both surfaces. Always present and
   * callable from the handler and the service layer (mirrors `ctx.log`/`ctx.state`);
   * when the tool declares no `enrichment` block the merge is a no-op (values are
   * stripped by the effective-output parse). The strict, typed variant — keyed to
   * the declared fields — lives on `HandlerContext<R, E>`. Field-helpers
   * (`enrich.notice` / `enrich.total` / `enrich.echo`) kind-tag the content[] trailer.
   */
  readonly enrich: Enrich;

  // --- Multi-round-trip input (always present) ---
  /**
   * Input responses the request carried, limited to the kinds the client
   * declared the capability for.
   * @see {@link ContextInputs}
   */
  readonly inputs: ContextInputs;

  // --- Structured logging ---
  /** Logger scoped to this request. Auto-includes requestId, traceId, tenantId. */
  readonly log: ContextLogger;

  // --- List-changed notifications (capability-gated; present iff advertised) ---
  /** Notify clients that the prompt list has changed (prompts added/removed). */
  readonly notifyPromptListChanged?: (() => void) | undefined;
  /** Notify clients that the resource list has changed (resources added/removed). */
  readonly notifyResourceListChanged?: (() => void) | undefined;
  /** Send a resource-updated notification to subscribed clients. */
  readonly notifyResourceUpdated?: ((uri: string) => void) | undefined;
  /** Notify clients that the tool list has changed (tools added/removed). */
  readonly notifyToolListChanged?: (() => void) | undefined;

  /**
   * Resolves a contract-bound recovery hint by reason and returns it in the
   * canonical wire shape `{ recovery: { hint } }` — safe to spread directly into
   * factory `data` or `ctx.fail`'s data argument:
   *
   * ```ts
   * throw ctx.fail('partial_scan', msg, ctx.recoveryFor('rate_limited'));
   * ```
   *
   * Returns `{}` when the calling definition has no `errors[]` contract, or the
   * reason isn't declared in it. Always safe to spread — no optional chaining
   * needed at call sites. The strict, typed variant (which guarantees the
   * non-empty return) lives on `HandlerContext<R>` when a contract is declared.
   *
   * Not needed to put a declared reason's hint on the wire: the handler
   * factory fills `data.recovery` from the contract entry whenever a failure
   * carrying that reason arrives without one (#579). Reach for it when the
   * hint must travel on the thrown error itself — a test asserting the
   * handler's own throw, or another reason's entry named on purpose. Authors
   * who want runtime-context recovery (interpolating input values, IDs, queue
   * state) pass their own `recovery: { hint }` at the throw site instead.
   */
  recoveryFor(reason: string): { recovery: { hint: string } } | Record<string, never>;

  // --- Multi-round-trip input (always present) ---
  /**
   * Suspend the handler and ask the caller for more input. Never returns —
   * write it as `return ctx.requestInput(...)`.
   * @see {@link RequestInputFn}
   */
  readonly requestInput: RequestInputFn;
  /**
   * HTTP session ID — the value of the `Mcp-Session-Id` header (or a
   * server-minted ID for new sessions) when the request carries a durable
   * session. Defined for HTTP in stateful / `auto` session mode; `undefined`
   * for stdio and for stateless HTTP unless the server opts in via
   * `createApp({ context: { exposeStatelessSessionId: true } })`.
   *
   * Use as a discovery / scoping key on top of tenant-keyed `ctx.state` —
   * not as an authorization principal. In `MCP_AUTH_MODE=jwt|oauth`, hijack
   * mismatches are rejected by the SessionStore before the handler runs, so
   * possession here implies the calling identity passed identity binding.
   * Under `MCP_AUTH_MODE=none`, sessions are not identity-bound — possession
   * of the header value is the only authorization, matching the framework's
   * capability-token model.
   */
  readonly sessionId?: string | undefined;

  // --- Cancellation ---
  /** AbortSignal for request cancellation. */
  readonly signal: AbortSignal;

  // --- Tenant-scoped storage ---
  /** Key-value state scoped to the current tenant. Throws if tenantId is missing. */
  readonly state: ContextState;
  /**
   * Tenant ID. Sources, in order:
   *   - JWT `tid` claim — HTTP with `MCP_AUTH_MODE=jwt`/`oauth`
   *   - `'default'` — stdio (any auth mode) or HTTP with `MCP_AUTH_MODE=none`
   *   - `undefined` — HTTP with `jwt`/`oauth` when the token lacks `tid`
   *     (fail-closed: `ctx.state` will throw rather than silently share state)
   */
  readonly tenantId?: string | undefined;

  // --- Raw URI (present for resource handlers) ---
  /** The parsed resource URI. Only set in resource handler context. */
  readonly uri?: URL | undefined;
}

// ---------------------------------------------------------------------------
// Typed fail — drives the type-driven error contract
// ---------------------------------------------------------------------------

/**
 * Builds an `McpError` keyed by a contract reason. The reason → code mapping
 * comes from the definition's `errors[]` contract, so the resulting error
 * always carries a code consistent with what was declared.
 *
 * `R` is the union of valid reason strings extracted from the contract.
 * Tools/resources without a contract receive a context that does not include
 * `fail` at all — direct `throw new McpError(...)` is still available.
 *
 * The thrown error's `data.reason` is auto-populated, so observability and the
 * auto-classifier can branch on a stable identifier without parsing message text.
 * `options` is the error factories' own: `cause`, and `literals` the message and
 * hint quote for the caller to send back ({@link McpError.literals}).
 */
export type TypedFail<R extends string> = (
  reason: R,
  message?: string,
  data?: Record<string, unknown>,
  options?: ErrorFactoryOptions,
) => McpError;

/**
 * Extracts the union of `reason` literal strings from a const tuple of
 * `ErrorContract` entries. Returns `never` when the input is undefined, isn't
 * shaped like a contract, or is the wide `ErrorContract[]` type without literal
 * narrowing (the latter case represents the type-erased `AnyToolDefinition` —
 * collapsing it to `never` keeps factory call sites assignable).
 *
 * Used by `tool()` / `resource()` builders to derive the typed-fail signature
 * from the user's `errors: [...]` declaration. The `const` modifier on the
 * builder's type parameter preserves literal types without requiring `as const`
 * at the call site.
 */
export type ReasonOf<E> = E extends readonly { reason: infer R extends string }[]
  ? string extends R
    ? never
    : R
  : never;

/**
 * Strict, typed contract-resolver signature attached to `HandlerContext<R>`
 * when a definition declares `errors[]`. Tightens the loose `Context.recoveryFor`
 * to:
 *   - `reason` is constrained to the declared union (TS catches typos)
 *   - return is the non-empty wire shape (no fallback `{}` branch)
 */
export type TypedRecoveryFor<R extends string> = (reason: R) => { recovery: { hint: string } };

// ---------------------------------------------------------------------------
// Enrichment — typed agent-facing context on the success path
// ---------------------------------------------------------------------------

/**
 * Render kind recorded by an `enrich` field-helper, used only to format the
 * `content[]` trailer at hand-written quality:
 *   - `notice` → markdown blockquote
 *   - `total`  → "N total"
 *   - `echo`   → "Query: …"
 *   - `delta`  → "field: before → after" (raw mutation before/after state)
 * Fields populated via the bare `enrich({...})` call carry no kind and render
 * generically (`**key:** value`), optionally customized per-field by the
 * definition's `enrichmentTrailer` (`render`/`label`).
 */
export type EnrichKind = 'notice' | 'total' | 'echo' | 'delta';

/**
 * Per-request enrichment accumulator. Created in `createContext`, populated by
 * `ctx.enrich(...)` during handler/service execution, and read by the tool
 * handler factory after the handler returns to merge into `structuredContent`
 * and render the `content[]` trailer.
 *
 * @internal
 */
export interface EnrichmentStore {
  /** Per-key render kind set by the field-helpers. Absent keys render generically. */
  kinds: Map<string, EnrichKind>;
  /** Accumulated field values, insertion-ordered. Parsed, then merged onto the domain output. */
  values: Record<string, unknown>;
}

/**
 * Convenience field-helpers hanging off `ctx.enrich`. Each writes a
 * conventionally-named field and tags its trailer rendering; use the bare
 * `enrich({...})` call for any other field names.
 */
export interface EnrichHelpers {
  /**
   * Raw before/after observable state for a mutation. Writes `{ before, after }`
   * under `field` (→ `structuredContent`) and renders as "field: before → after"
   * in the `content[]` trailer. Surface raw state and let the agent judge the
   * change against intent — never synthesize a verdict (a shrink may be intended
   * truncation or a bug; only the agent knows). Declare `field` in the
   * `enrichment` block as `z.object({ before, after })` — the linter recognizes
   * the shape, so it needs no custom trailer renderer. Pass `null` for a side
   * with no value: one left `undefined` has no key on either surface, and the
   * trailer renders the object that remains.
   */
  delta(args: { field: string; before: unknown; after: unknown }): void;
  /** The query as the server actually parsed it. Writes `effectiveQuery`; renders as "Query: …". */
  echo(query: string): void;
  /** Guidance when a result set is empty (or otherwise needs a caveat). Writes `notice`; renders as a blockquote. */
  notice(text: string): void;
  /** Total matches before a limit/pagination was applied. Writes `totalCount`; renders as "N total". */
  total(count: number): void;
  /**
   * Discloses that the returned list was capped. Writes `truncated: true`, `shown`, `cap`,
   * and optionally `truncationCeiling` (the smallest shown value when the list is sorted by the
   * cap key — an upper bound on the items after the page; on a later page of a descending list,
   * items before the offset rank at or above it). Also writes a `notice` (last-wins;
   * compose multiple notice sources into one string) using `guidance` or a generated default.
   *
   * Declare the corresponding fields in the `enrichment` block:
   * ```ts
   * enrichment: {
   *   truncated: z.boolean().describe('True when the list was capped.'),
   *   shown: z.number().describe('Number of items returned.'),
   *   cap: z.number().describe('The cap that was applied.'),
   *   truncationCeiling: z.number().optional().describe('Upper bound for the items after this page.'),
   * }
   * ```
   */
  truncated(args: { shown: number; cap: number; ceiling?: number; guidance?: string }): void;
}

/**
 * The `ctx.enrich` callable: merge a partial of the declared enrichment fields
 * onto the request (accumulating across calls), plus the kind-tagging
 * {@link EnrichHelpers}. The loose form (`T = Record<string, unknown>`) sits on
 * the base {@link Context} so service-layer code can call it without the tool's
 * type; the strict {@link TypedEnrich} form is attached to `HandlerContext<R, E>`.
 */
export type Enrich<T = Record<string, unknown>> = ((fields: T) => void) & EnrichHelpers;

/**
 * Strict, typed `enrich` attached to `HandlerContext<R, E>` when a tool declares
 * an `enrichment` block. `E` is the declared `ZodRawShape`; `enrich` accepts a
 * `Partial` of the fields' *input* types — what the framework parses the
 * accumulated values against — so it can be called incrementally; the
 * enrichment parse enforces that required fields end up populated.
 */
export type TypedEnrich<E extends ZodRawShape> = Enrich<Partial<z.input<ZodObject<E>>>>;

// ---------------------------------------------------------------------------
// Content collection — non-text content blocks on the success path
// ---------------------------------------------------------------------------

/**
 * Per-request content-block accumulator. Created in `createContext`, populated by
 * `ctx.content(...)` during handler/service execution, and read by the tool
 * handler factory after the handler returns to prepend onto `content[]`. Blocks
 * collected here ride `content[]` only and never enter `structuredContent` — the
 * entire purpose, so a tool can emit image/audio bytes for the calling model
 * without the base64 also duplicating into the typed output field.
 *
 * @internal
 */
export interface ContentStore {
  /** Accumulated content blocks, insertion-ordered. Prepended to `content[]`. */
  blocks: ContentBlock[];
}

/**
 * The `ctx.content` surface: a callable that pushes a raw {@link ContentBlock},
 * plus typed helpers for the two base64 media blocks (image, audio). Mirrors the
 * `ctx.enrich` accumulator — always present and callable from the handler and the
 * service layer, a no-op when never called. Use it for binary media the calling
 * model should see or hear; data that belongs in the typed result stays on the
 * handler's return value (and thus `structuredContent`).
 */
export interface ContentCollect {
  /** Emit a base64-encoded audio block for the calling model to hear. */
  audio(data: string, mimeType: string): void;
  /** Emit a base64-encoded image block for the calling model to see. */
  image(data: string, mimeType: string): void;
  /**
   * Push a raw content block — the escape hatch for block types without a typed
   * helper (embedded resources, resource links, extra text).
   */
  (block: ContentBlock): void;
}

/**
 * Handler context. Two independent contract dimensions narrow the base
 * {@link Context}:
 *   - **Errors.** When `errors[]` is declared, `R` is the reason union and the
 *     handler gains `fail: TypedFail<R>` plus a strict `recoveryFor`. Without a
 *     contract (`R = never`), `recoveryFor` stays the loose always-`{}` resolver
 *     and the handler throws `McpError` directly.
 *   - **Enrichment.** When an `enrichment` block is declared, `E` is its
 *     `ZodRawShape` and `enrich` is typed to a `Partial` of the inferred fields.
 *     Without one (`E = undefined`), `enrich` stays the loose base form.
 *
 * Both dimensions use `Omit`-and-replace rather than intersection: intersecting
 * the loose `Context.recoveryFor(string)` / `enrich(Record)` with their strict
 * variants would create overloads that widen the parameters back, losing the
 * typo-catching and field-typing benefits. Omit-and-replace narrows cleanly.
 */
export type HandlerContext<
  R extends string = never,
  E extends ZodRawShape | undefined = undefined,
> = Omit<Context, 'recoveryFor' | 'enrich'> &
  ([R] extends [never]
    ? { recoveryFor: Context['recoveryFor'] }
    : { fail: TypedFail<R>; recoveryFor: TypedRecoveryFor<R> }) &
  (E extends ZodRawShape ? { enrich: TypedEnrich<E> } : { enrich: Context['enrich'] });

/**
 * The entry's `retryable` as the base a failure's `data` spreads over, so an
 * own `retryable` key the throw site wrote wins; `undefined` when the entry
 * declares none. One rule for {@link createFail} and
 * {@link resolveDeclaredFailure}.
 */
function retryableDefault(entry: ErrorContract): { retryable: boolean } | undefined {
  return entry.retryable !== undefined ? { retryable: entry.retryable } : undefined;
}

/**
 * @internal
 *
 * Builds a runtime `fail` function for a given contract. Looks up the entry
 * by `reason` and constructs an `McpError` with the declared code, the
 * caller's message (or the contract's `when` text as a fallback), and
 * `data.reason` auto-populated from the contract — *not* from caller-supplied
 * data, which is spread first and then overwritten so the contract reason
 * wins. This keeps `data.reason` a stable observability identifier.
 *
 * **`data.retryable` precedence.** When the contract entry declares `retryable`,
 * it is used as the base default. Caller-supplied `data.retryable` (per-occurrence
 * override) is then spread on top, so a throw site can still override the
 * contract default for that one occurrence. `reason` is always forced last.
 * Only the `retryable` key is injected when the entry actually declares it —
 * entries without the field produce no `retryable` key on `data`.
 *
 * Net effect: `withRetry`'s default predicate receives `data.retryable === false`
 * automatically for any contract entry that declares `retryable: false`, so
 * deterministic failures fail fast without a per-throw-site flag.
 *
 * If the reason isn't in the contract — a JS caller or stale contract slipping
 * past the `TypedFail` type-system guard — `createFail` returns an
 * `McpError(InternalError)` with diagnostic data (`{ reason, declaredReasons }`)
 * rather than throwing, so the call site can `throw` it like any other error.
 *
 * Either error's stack starts at the line that called `fail`, with this
 * module's frames cut, as an error factory's does (#694): the `Error in tool:`
 * or `Error in resource:` record's `stack` opens on the handler's
 * `throw ctx.fail(…)`.
 */
export function createFail(errors: readonly ErrorContract[]): TypedFail<string> {
  const byReason = new Map<string, ErrorContract>();
  for (const entry of errors) byReason.set(entry.reason, entry);

  const build: TypedFail<string> = (reason, message, data, options) => {
    const entry = byReason.get(reason);
    if (!entry) {
      // Reason isn't in the contract. The TypedFail type prevents this at
      // compile time, but a JS caller (or a stale contract) can still hit it.
      // Surface the bug clearly rather than silently picking a code.
      return new McpError(
        JsonRpcErrorCode.InternalError,
        `ctx.fail() called with unknown reason '${reason}' — not declared in errors[].`,
        { reason, declaredReasons: [...byReason.keys()] },
        options,
      );
    }
    // Precedence (last write wins):
    //   1. contract `retryable` as base default (only when the entry declares it)
    //   2. caller-supplied `data` (per-occurrence override, spread over the default)
    //   3. contract `reason` forced last (never overridable — observability invariant)
    return new McpError(
      entry.code,
      message ?? entry.when,
      { ...retryableDefault(entry), ...data, reason },
      options,
    );
  };
  const fail: TypedFail<string> = (reason, message, data, options) => {
    const error = build(reason, message, data, options);
    Error.captureStackTrace?.(error, fail);
    return error;
  };
  return fail;
}

/**
 * Builds a runtime `recoveryFor` resolver for a given contract. Looks up the
 * entry by `reason` and returns the canonical wire shape `{ recovery: { hint } }`,
 * safe to spread into factory `data` or `ctx.fail`'s data argument.
 *
 * Returns `{}` when the reason isn't declared — at runtime this protects JS
 * callers and stale contracts; at compile time `TypedRecoveryFor<R>` constrains
 * the reason to declared values. The `{}` fallback also keeps the bare-Context
 * resolver (no contract attached) safe to spread without optional chaining.
 *
 * @internal
 */
export function createRecoveryFor(
  errors: readonly ErrorContract[],
): (reason: string) => { recovery: { hint: string } } | Record<string, never> {
  const byReason = new Map<string, ErrorContract>();
  for (const entry of errors) byReason.set(entry.reason, entry);

  return (reason) => {
    const entry = byReason.get(reason);
    if (!entry) return {};
    return { recovery: { hint: entry.recovery } };
  };
}

/**
 * Resolves a thrown failure against a definition's `errors[]` contract at the
 * handler boundary (#579, #856): the entry its `data.reason` names, and the
 * failure to report — the thrown value itself, or a copy that fills what the
 * throw site left unset. Two fills, each decided on its own: `data.recovery`
 * unset, or holding the framework's own default wording
 * ({@link isDefaultRecovery}, #637), takes `{ hint: <entry.recovery> }`; unset
 * with no entry, it takes the default for a failed upstream call
 * ({@link upstreamRecoveryHint}). And `data` with no own `retryable` key takes
 * the entry's `retryable` when it declares one. The tool factory reads both
 * halves (the entry also decides the log level, #380); the resource factory and
 * `runToolContract` report the failure.
 *
 * The entry's `retryable` is spread under the thrown `data`, the precedence
 * {@link createFail} applies, so a throw-site `retryable` wins in both
 * directions, and a service throw resolves to the `data.retryable` a
 * `ctx.fail` of the same reason carries. A `recovery` of any shape a server's
 * own code set wins too, as does one the framework worded from the failure at
 * hand, and setting one never stops the `retryable` fill.
 *
 * Matched on the reason alone, as {@link createRecoveryFor} and the declared
 * severity are, so a service that raises a declared reason through a different
 * factory still gets its hint and `retryable`; a reason declared twice resolves
 * to its last entry, as `createRecoveryFor` does. A non-`McpError`, an
 * `McpError` without a string `data.reason`, and a reason the contract never
 * declared resolve to no entry, and to the thrown value as-is unless the
 * framework has a default hint for it; a cancellation reaches here already
 * replaced by the reason-less error `asRequestCancelled` builds.
 *
 * The thrown error is never mutated — the `McpError` a handler-level test gets
 * from `ctx.fail` still carries exactly what the throw site wrote, and a
 * service's own `withRetry` sees only what the service threw. The copy keeps
 * its code, message, name, stack, cause, and `literals`, so the log record and
 * the envelope built from it describe the same throw.
 *
 * Every read of the thrown value is guarded (#697): a value `instanceof` cannot
 * inspect and an `McpError` whose `data` cannot be read or copied (a getter, a
 * revoked `Proxy`, a throwing `ownKeys` trap) resolve to no entry; the copy
 * writes a `message`, `name`, or `stack` it cannot read as `'[Unreadable]'` and
 * a `message` that is not a string as text (`errorText`), takes the entry's
 * code for one it cannot read, and keeps an unreadable `cause`
 * unreadable, so the record writes it as it would the thrown error's.
 *
 * @param repeatSafe - Whether repeating the call cannot apply a change twice;
 *   words the default hint for a call that timed out or failed midway. Default: `false`.
 * @internal
 */
export function resolveDeclaredFailure<T>(
  errors: readonly ErrorContract[] | undefined,
  error: T,
  repeatSafe = false,
): { entry: ErrorContract | undefined; failure: T | McpError } {
  const thrown = isInstance(error, McpError) ? error : undefined;
  const declared = readErrorData(thrown);
  const reason = declared?.reason;
  const entry =
    typeof reason === 'string'
      ? errors?.findLast((candidate) => candidate.reason === reason)
      : undefined;
  // `data` that cannot be read is reported as thrown, never replaced by a fill.
  if (!thrown || (!declared && readField(thrown, 'data') !== undefined)) {
    return { entry, failure: error };
  }
  const code = readField(thrown, 'code');
  const thrownRecovery = declared?.recovery;
  let recovery: string | undefined;
  if (thrownRecovery === undefined) {
    recovery = entry?.recovery ?? upstreamRecoveryHint(code, declared, repeatSafe);
  } else if (isDefaultRecovery(thrownRecovery)) {
    recovery = entry?.recovery;
  }
  const fillsRetryable =
    entry?.retryable !== undefined && !Object.hasOwn(declared ?? {}, 'retryable');
  if (recovery === undefined && !fillsRetryable) return { entry, failure: error };
  const cause = readField(thrown, 'cause');
  // Carried as read: the tool error renderer reads them guarded, as it reads the thrown error's.
  const literals = readField(thrown, 'literals');
  const failure = new McpError(
    entry && code === UNREADABLE ? entry.code : (code as JsonRpcErrorCode),
    errorText(readField(thrown, 'message')),
    {
      ...(entry && retryableDefault(entry)),
      ...declared,
      ...(recovery !== undefined && { recovery: { hint: recovery } }),
    },
    {
      ...(cause !== undefined && cause !== UNREADABLE && { cause }),
      ...(literals !== undefined &&
        literals !== UNREADABLE && { literals: literals as readonly string[] }),
    },
  );
  if (cause === UNREADABLE) {
    Object.defineProperty(failure, 'cause', { configurable: true, get: () => thrown.cause });
  }
  failure.name = readField(thrown, 'name') as string;
  const stack = readField(thrown, 'stack');
  if (stack !== undefined) failure.stack = stack as string;
  return { entry, failure };
}

/**
 * Attaches a typed `fail` and `recoveryFor` helper to `ctx` when the definition
 * declares an error contract. The bare `Context.recoveryFor` (always present
 * via `createContext`) is overwritten with a contract-aware resolver. Used by
 * the tool and resource handler factories so all call sites stay identical.
 *
 * @internal
 */
export function attachTypedFail(
  ctx: Context,
  errors: readonly ErrorContract[] | undefined,
): Context {
  if (!errors || errors.length === 0) return ctx;
  return Object.assign(ctx, {
    fail: createFail(errors),
    recoveryFor: createRecoveryFor(errors),
  });
}

// ---------------------------------------------------------------------------
// Enrichment runtime — accumulator wiring (internal)
// ---------------------------------------------------------------------------

/**
 * Symbol stashing the per-request {@link EnrichmentStore} on a Context. A symbol
 * key keeps it invisible to `JSON.stringify`, `Object.keys`, and consumers — the
 * store is framework plumbing the handler factory reads, never wire data.
 * @internal
 */
const ENRICHMENT_STORE: unique symbol = Symbol('mcp.enrichmentStore');

/** Fresh, empty enrichment accumulator. @internal */
export function createEnrichmentStore(): EnrichmentStore {
  return { values: {}, kinds: new Map() };
}

/**
 * Builds the always-present `ctx.enrich` callable bound to a store. The bare
 * call merges arbitrary fields; the field-helpers write conventional keys and
 * tag their trailer render kind.
 * @internal
 */
export function createEnrich(store: EnrichmentStore): Enrich {
  const enrich = ((fields: Record<string, unknown>): void => {
    Object.assign(store.values, fields);
  }) as Enrich;
  enrich.notice = (text: string): void => {
    store.values.notice = text;
    store.kinds.set('notice', 'notice');
  };
  enrich.total = (count: number): void => {
    store.values.totalCount = count;
    store.kinds.set('totalCount', 'total');
  };
  enrich.echo = (query: string): void => {
    store.values.effectiveQuery = query;
    store.kinds.set('effectiveQuery', 'echo');
  };
  enrich.delta = ({ field, before, after }): void => {
    store.values[field] = { before, after };
    store.kinds.set(field, 'delta');
  };
  enrich.truncated = ({ shown, cap, ceiling, guidance }): void => {
    store.values.truncated = true;
    store.values.shown = shown;
    store.values.cap = cap;
    if (ceiling !== undefined) store.values.truncationCeiling = ceiling;
    // Route through notice (last-wins — callers with multiple notice sources compose one string)
    const text =
      guidance ??
      `Results capped at ${cap}; showing ${shown}. Raise the cap or narrow with filters.`;
    store.values.notice = text;
    store.kinds.set('notice', 'notice');
  };
  return enrich;
}

/** Stashes the store on a Context under the private symbol (non-enumerable). @internal */
export function stashEnrichmentStore(ctx: Context, store: EnrichmentStore): void {
  Object.defineProperty(ctx, ENRICHMENT_STORE, {
    value: store,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/**
 * Reads the enrichment store wired by `createContext` (or a test mock). Returns
 * `undefined` when none was stashed — defensive, though every factory-built
 * Context has one.
 * @internal
 */
export function readEnrichmentStore(ctx: Context): EnrichmentStore | undefined {
  return (ctx as { [ENRICHMENT_STORE]?: EnrichmentStore })[ENRICHMENT_STORE];
}

// ---------------------------------------------------------------------------
// Content runtime — accumulator wiring (internal)
// ---------------------------------------------------------------------------

/**
 * Symbol stashing the per-request {@link ContentStore} on a Context. Like the
 * enrichment store, a symbol key keeps it invisible to `JSON.stringify`,
 * `Object.keys`, and consumers — framework plumbing the handler factory reads,
 * never wire data.
 * @internal
 */
const CONTENT_STORE: unique symbol = Symbol('mcp.contentStore');

/** Fresh, empty content accumulator. @internal */
export function createContentStore(): ContentStore {
  return { blocks: [] };
}

/**
 * Builds the always-present `ctx.content` callable bound to a store. The bare
 * call pushes a raw block; the helpers push the conventional media blocks.
 * @internal
 */
export function createContentCollect(store: ContentStore): ContentCollect {
  const content = ((block: ContentBlock): void => {
    store.blocks.push(block);
  }) as ContentCollect;
  content.image = (data: string, mimeType: string): void => {
    store.blocks.push({ type: 'image', data, mimeType });
  };
  content.audio = (data: string, mimeType: string): void => {
    store.blocks.push({ type: 'audio', data, mimeType });
  };
  return content;
}

/** Stashes the store on a Context under the private symbol (non-enumerable). @internal */
export function stashContentStore(ctx: Context, store: ContentStore): void {
  Object.defineProperty(ctx, CONTENT_STORE, {
    value: store,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/**
 * Reads the content store wired by `createContext` (or a test mock). Returns
 * `undefined` when none was stashed — defensive, though every factory-built
 * Context has one.
 * @internal
 */
export function readContentStore(ctx: Context): ContentStore | undefined {
  return (ctx as { [CONTENT_STORE]?: ContentStore })[CONTENT_STORE];
}

// ---------------------------------------------------------------------------
// Context construction (internal — not part of the public consumer API)
// ---------------------------------------------------------------------------

/** @internal */
export interface ContextDeps {
  appContext: RequestContext;
  /**
   * The capabilities the request's client declared, as the instance's view
   * resolved them — forwarded onto `Context.clientCapabilities` as-is.
   * Omitted, the context has no view (`undefined`).
   */
  clientCapabilities?: ClientCapabilities | undefined;
  /**
   * Tenant used when `appContext` carries none (no `tid` claim). The caller
   * resolves it from parsed config: `'default'` where no auth pipeline can
   * supply a tenant (stdio, or HTTP with `MCP_AUTH_MODE=none`), `undefined`
   * under HTTP `jwt`/`oauth`, so a token without `tid` fails closed on
   * `ctx.state` instead of sharing state across callers.
   */
  defaultTenantId: string | undefined;
  inputs: ContextInputs;
  logger: Logger;
  notifyPromptListChanged?: Context['notifyPromptListChanged'];
  notifyResourceListChanged?: Context['notifyResourceListChanged'];
  notifyResourceUpdated?: Context['notifyResourceUpdated'];
  notifyToolListChanged?: Context['notifyToolListChanged'];
  requestInput: RequestInputFn;
  /**
   * HTTP session ID. Forwarded onto `Context.sessionId` as-is. Caller is
   * responsible for the durability gate (stateful mode / opt-in) — by the
   * time it reaches this dep, the decision has been made.
   */
  sessionId?: string | undefined;
  signal: AbortSignal;
  storage: StorageService;
  uri?: URL | undefined;
  /**
   * Mirrors `ctx.log` onto the MCP wire as `notifications/message`
   * (`ctx.mcpReq.log`) — only a record `logger.isLevelEnabled` admits, with
   * its sensitive fields masked. Absent outside a live request scope; a rejected
   * send is swallowed — a log that cannot flush must never fail the handler.
   */
  wireLog?: ((level: LoggingLevel, data: unknown) => Promise<void>) | undefined;
}

/**
 * Constructs a Context from internal dependencies.
 * Called by handler factories — not exposed to consumers.
 * @internal
 */
export function createContext(deps: ContextDeps): Context {
  const { appContext, defaultTenantId, logger: pinoLogger, storage, signal } = deps;

  // A tenant from the auth pipeline wins; otherwise the caller's default applies.
  const effectiveContext =
    appContext.tenantId || defaultTenantId === undefined
      ? appContext
      : { ...appContext, tenantId: defaultTenantId };

  const log = createContextLogger(pinoLogger, effectiveContext, deps.wireLog);
  const state = createContextState(storage, effectiveContext, signal);

  // Per-request enrichment accumulator + always-present `enrich` (mirrors
  // ctx.log/ctx.state — created here, callable from handler and service layer).
  // Stashed on ctx under a private symbol for the handler factory to read after
  // the handler returns; tools with no `enrichment` block accumulate harmlessly
  // (values are stripped by the effective-output parse).
  const enrichmentStore = createEnrichmentStore();

  // Per-request content-block accumulator + always-present `ctx.content`. Blocks
  // collected here are prepended to `content[]` by the handler factory and never
  // reach `structuredContent` (mirrors the enrichment store's stash/read wiring).
  const contentStore = createContentStore();

  const ctx: Context = {
    requestId: effectiveContext.requestId,
    timestamp: effectiveContext.timestamp,
    // Inherited from RequestContext: a handler `ctx` is passed straight into
    // `storage.get(key, ctx)` and `logger.info(msg, ctx)`, so dropping these
    // silently loses the operation and every `additionalContext` correlation
    // field the request was created with.
    operation: effectiveContext.operation,
    extra: effectiveContext.extra,
    log,
    state,
    signal,
    tenantId: effectiveContext.tenantId,
    sessionId: deps.sessionId,
    traceId: appContext.traceId,
    spanId: appContext.spanId,
    auth: appContext.auth,
    clientCapabilities: deps.clientCapabilities,
    inputs: deps.inputs,
    requestInput: deps.requestInput,
    notifyPromptListChanged: deps.notifyPromptListChanged,
    notifyResourceListChanged: deps.notifyResourceListChanged,
    notifyResourceUpdated: deps.notifyResourceUpdated,
    notifyToolListChanged: deps.notifyToolListChanged,
    uri: deps.uri,
    content: createContentCollect(contentStore),
    enrich: createEnrich(enrichmentStore),
    // No-op resolver for definitions without a contract. `attachTypedFail`
    // overwrites with a contract-aware resolver when `errors[]` is declared.
    // Always-present so service code can spread `...ctx.recoveryFor('x')`
    // without optional chaining, regardless of whether the calling tool
    // declared a contract.
    recoveryFor: () => ({}),
  };

  stashEnrichmentStore(ctx, enrichmentStore);
  stashContentStore(ctx, contentStore);
  return ctx;
}

// ---------------------------------------------------------------------------
// ContextLogger implementation
// ---------------------------------------------------------------------------

function createContextLogger(
  appLogger: Logger,
  appContext: RequestContext,
  wireLog?: ((level: LoggingLevel, data: unknown) => Promise<void>) | undefined,
): ContextLogger {
  // Build a RequestContext carrying the call's extra data. `withExtra` merges
  // into whatever the request context already accumulated rather than
  // replacing it; the logger flattens `extra` into the emitted line. Its spread
  // reads every field, so data it cannot read (a throwing getter, a revoked
  // Proxy) goes through the guarded walk instead, which writes `[Unreadable]`
  // where a read fails: a log call never fails the request.
  const enriched = (data?: Record<string, unknown>): RequestContext => {
    if (!data) return appContext;
    try {
      return withExtra(appContext, data);
    } catch {
      const readable = toLogValue(data);
      return withExtra(
        appContext,
        readable !== null && typeof readable === 'object'
          ? (readable as Record<string, unknown>)
          : { data: readable },
      );
    }
  };

  // Second sink: the MCP `notifications/message` stream. The framework
  // advertises the `logging` capability, so a `ctx.log` call reaches the client
  // that asked for it — not just the process logger — when the logger's own
  // level admits it: `MCP_LOG_LEVEL` is a floor for both sinks. The SDK then
  // filters by the client's level, which can only narrow it. Fire-and-forget:
  // the client may not have upgraded to SSE, or may already be gone.
  //
  // The client is outside the process, so the payload goes through the walk
  // the logs are written with, in its mirror mode: the same key matcher, depth
  // bound, ceiling on reads, bound on repeated content, and guarded reads, so a log call can neither leak a
  // field the logs redact nor stall or fail the handler. `message` and `error` are
  // framework-owned wire keys, written after the call-site data so a caller's
  // own `message` (an error-shaped object spread into the log data) cannot
  // replace the log line. Assigning over the spread keeps `message` first, so
  // a payload without a collision serializes exactly as `{ message, ...data }`.
  // The process logger still gets the caller's field.
  const toWire = (
    level: Extract<LoggingLevel, McpLogLevel>,
    msg: string,
    data?: Record<string, unknown>,
    error?: Error,
  ): void => {
    if (!wireLog || !appLogger.isLevelEnabled(level)) return;
    void Promise.try(() => {
      const payload: Record<string, unknown> = {
        message: msg,
        ...(data && toMirrorValue(data)),
      };
      payload.message = msg;
      // As text, guarded: an unreadable or non-string `message` still writes an `error` string,
      // and a ZodError's is its summary rather than its JSON of every issue.
      if (error) payload.error = messageText(error);
      return wireLog(level, payload);
    }).catch(() => {
      // A log that cannot be built or delivered must never fail the request.
    });
  };

  return {
    debug(msg, data) {
      appLogger.debug(msg, enriched(data));
      toWire('debug', msg, data);
    },
    info(msg, data) {
      appLogger.info(msg, enriched(data));
      toWire('info', msg, data);
    },
    notice(msg, data) {
      appLogger.notice(msg, enriched(data));
      toWire('notice', msg, data);
    },
    warning(msg, data) {
      appLogger.warning(msg, enriched(data));
      toWire('warning', msg, data);
    },
    error(msg, error, data) {
      if (error) {
        appLogger.error(msg, error, enriched(data));
      } else {
        appLogger.error(msg, enriched(data));
      }
      toWire('error', msg, data, error);
    },
  };
}

// ---------------------------------------------------------------------------
// ContextState implementation
// ---------------------------------------------------------------------------

/**
 * Builds the `ctx.state` surface over a {@link StorageService}. Exported so the
 * test kit's mock context can reuse the production implementation verbatim —
 * key validation, TTL, list pagination, and signal cancellation are then
 * identical in tests and in a running server by construction, not by a
 * hand-rolled fake that has to be kept in step.
 *
 * @internal
 */
export function createContextState(
  storage: StorageService,
  appContext: RequestContext,
  signal: AbortSignal,
): ContextState {
  const requireContext = (): RequestContext => {
    if (!appContext.tenantId) {
      throw invalidRequest(
        'tenantId required for state operations. With MCP_AUTH_MODE=jwt|oauth, the token must include a "tid" claim. Stdio and HTTP+MCP_AUTH_MODE=none default tenantId to "default" automatically.',
      );
    }
    return appContext;
  };

  return {
    async get(key: string, schema?: ZodType) {
      signal.throwIfAborted();
      const result = await storage.get<unknown>(key, requireContext());
      if (result === null || result === undefined) return null;
      return schema ? schema.parse(result) : result;
    },
    async set(key, value, opts) {
      signal.throwIfAborted();
      await storage.set(
        key,
        value,
        requireContext(),
        opts?.ttl !== undefined ? { ttl: opts.ttl } : undefined,
      );
    },
    async delete(key) {
      signal.throwIfAborted();
      await storage.delete(key, requireContext());
    },
    deleteMany(keys) {
      signal.throwIfAborted();
      return storage.deleteMany(keys, requireContext());
    },
    getMany(keys) {
      signal.throwIfAborted();
      return storage.getMany(keys, requireContext());
    },
    async setMany(entries, opts) {
      signal.throwIfAborted();
      await storage.setMany(
        entries,
        requireContext(),
        opts?.ttl !== undefined ? { ttl: opts.ttl } : undefined,
      );
    },
    async list(prefix, opts) {
      signal.throwIfAborted();
      const ctx = requireContext();
      const listOpts: { cursor?: string; limit?: number } = {};
      if (opts?.cursor) listOpts.cursor = opts.cursor;
      if (opts?.limit !== undefined) listOpts.limit = opts.limit;
      const result = await storage.list(prefix ?? '', ctx, listOpts);

      const keys = result.keys;
      const items: Array<{ key: string; value: unknown }> = [];

      if (keys.length > 0) {
        // Use pre-fetched values when the provider supplies them, otherwise fetch.
        let values: Map<string, unknown>;
        if (result.values) {
          values = result.values;
        } else {
          signal.throwIfAborted();
          values = await storage.getMany<unknown>(keys, ctx);
        }
        for (const key of keys) {
          const value = values.get(key);
          if (value !== undefined) {
            items.push({ key, value });
          }
        }
      }

      const out: { items: Array<{ key: string; value: unknown }>; cursor?: string } = { items };
      if (result.nextCursor) out.cursor = result.nextCursor;
      return out;
    },
  };
}
