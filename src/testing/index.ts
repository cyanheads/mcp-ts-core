/**
 * @fileoverview Test utilities for MCP server development.
 * Provides `createMockContext()` for testing tool and resource handlers
 * against the unified Context interface, plus `createMockLogger()` and
 * `createInMemoryStorage()` for unit-testing services in isolation.
 * @module src/testing/index
 */

import type {
  CallToolResult,
  ClientCapabilities,
  ContentBlock,
  InputRequiredResult,
  InputResponses,
} from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type {
  AuthContext,
  Context,
  ContextInputs,
  ContextLogger,
  HandlerContext,
  ReasonOf,
} from '@/core/context.js';
import {
  attachTypedFail,
  createContentCollect,
  createContentStore,
  createContextState,
  createEnrich,
  createEnrichmentStore,
  readContentStore,
  readEnrichmentStore,
  resolveDeclaredFailure,
  stashContentStore,
  stashEnrichmentStore,
} from '@/core/context.js';
import {
  contextInputsFrom,
  createRequestInput,
  declaredResponses,
  isInputRequiredSignal,
  readSignal,
} from '@/mcp-server/inputRequired.js';
import { fromProtocolError, urlElicitationHandback } from '@/mcp-server/protocolError.js';
import {
  type InputHandlingOptions,
  parseToolArguments,
} from '@/mcp-server/tools/utils/arguments/index.js';
import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  buildToolSuccessResult,
  classifyAndBuildToolErrorResult,
  parseToolOutput,
  renderToolContent,
} from '@/mcp-server/tools/utils/toolResult.js';
import { StorageService } from '@/storage/core/StorageService.js';
import {
  InMemoryProvider,
  type InMemoryProviderOptions,
} from '@/storage/providers/inMemory/inMemoryProvider.js';
import type { ErrorContract } from '@/types-global/errors.js';
import { asRequestCancelled } from '@/utils/internal/error-handler/errorHandler.js';
import { isRepeatSafe } from '@/utils/network/upstreamRecovery.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Options for {@link createMockContext} and {@link createMockSession}.
 *
 * `TErrors` is the definition's own `errors[]` contract, inferred from the
 * `errors` property. Supplying it narrows the returned context to
 * `HandlerContext<ReasonOf<TErrors>>`, which is what a definition declaring a
 * contract types its handler's `ctx` parameter as.
 */
export interface MockContextOptions<
  TErrors extends readonly ErrorContract[] | undefined = readonly ErrorContract[] | undefined,
> {
  /** Auth context. */
  auth?: AuthContext;
  /**
   * The capabilities the client declared, exposed as `ctx.clientCapabilities`
   * (`undefined` when omitted). Seeding it also applies the production filter
   * to `inputResponses`: only the response kinds these capabilities cover
   * reach `ctx.inputs`. Omitted, every seeded response reaches it.
   */
  clientCapabilities?: ClientCapabilities;
  /**
   * Error contract to attach a typed `ctx.fail` against. Pass the definition's
   * own `errors` array (`createMockContext({ errors: myTool.errors })`) so the
   * mock's `fail` matches what the production handler factory wires up. Tests
   * can then assert on `data.reason` without manually composing `createFail`.
   *
   * Typed to include `undefined` so a definition's `errors` — optional on the
   * definition, hence `readonly ErrorContract[] | undefined` — can be forwarded
   * directly under `exactOptionalPropertyTypes`.
   */
  errors?: TErrors | undefined;
  /**
   * Input responses a retried request would carry, keyed by the identifiers a
   * prior `ctx.requestInput(...)` assigned. Seeds `ctx.inputs` so a
   * multi-round-trip handler can be driven through its second round directly.
   */
  inputResponses?: InputResponses | Record<string, unknown>;
  /** Mock prompt list changed notifier. */
  notifyPromptListChanged?: () => void;
  /** Mock resource list changed notifier. */
  notifyResourceListChanged?: () => void;
  /** Mock resource updated notifier. */
  notifyResourceUpdated?: (uri: string) => void;
  /** Mock tool list changed notifier. */
  notifyToolListChanged?: () => void;
  /** Request ID override. Defaults to 'test-request-id'. */
  requestId?: string;
  /** Multi-round-trip state for this round. Seeds `ctx.inputs.state()`. */
  requestState?: unknown;
  /**
   * HTTP session ID. Defaults to undefined. Set to exercise handlers that
   * branch on `ctx.sessionId` — mirrors what a stateful HTTP request would
   * surface, or what the opt-in `exposeStatelessSessionId` path produces.
   */
  sessionId?: string;
  /** Custom AbortSignal. Defaults to a fresh AbortController's signal. */
  signal?: AbortSignal;
  /**
   * Tenant ID for `ctx.state`. Defaults to `'default'`, matching how a stdio
   * server (and HTTP with `MCP_AUTH_MODE=none`) resolves it, so state works
   * without options. Set it to exercise tenant-scoped behavior explicitly.
   */
  tenantId?: string;
  /** Resource URI for resource handler testing. */
  uri?: URL;
}

// ---------------------------------------------------------------------------
// Mock implementations
// ---------------------------------------------------------------------------

/** A `ContextLogger` that records every call to an inspectable `calls` array. */
export type MockContextLogger = ContextLogger & {
  /** Every log call in insertion order. `data` is the per-call metadata argument. */
  calls: Array<{ level: string; msg: string; data?: unknown }>;
};

/**
 * Create a `ContextLogger` whose calls are recorded for inspection.
 * Useful when unit-testing code that accepts a `ContextLogger` directly.
 *
 * @example
 * ```ts
 * import { createMockLogger } from '@cyanheads/mcp-ts-core/testing';
 *
 * const log = createMockLogger();
 * log.info('started', { step: 1 });
 * expect(log.calls).toEqual([{ level: 'info', msg: 'started', data: { step: 1 } }]);
 * ```
 */
export function createMockLogger(): MockContextLogger {
  const calls: Array<{ level: string; msg: string; data?: unknown }> = [];

  const logFn = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    calls.push({ level, msg, data });
  };

  return {
    calls,
    debug: logFn('debug'),
    info: logFn('info'),
    notice: logFn('notice'),
    warning: logFn('warning'),
    error: (msg: string, _error?: Error, data?: Record<string, unknown>) => {
      calls.push({ level: 'error', msg, data });
    },
  };
}

/**
 * `ctx.inputs` over the seeded responses — filtered to the kinds `declared`
 * covers, as production filters them, only when capabilities were seeded.
 */
function createMockInputs(
  responses: InputResponses | Record<string, unknown> | undefined,
  requestState: unknown,
  declared: ClientCapabilities | undefined,
): ContextInputs {
  return contextInputsFrom(
    declared === undefined ? responses : declaredResponses(responses, declared),
    [],
    <T>(): T | undefined => requestState as T | undefined,
  );
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Tenant used when none is supplied — the value a stdio server resolves to. */
const DEFAULT_MOCK_TENANT_ID = 'default';

/**
 * Creates a mock Context for testing tool and resource handlers.
 *
 * `ctx.state` runs on a real `StorageService` over an `InMemoryProvider`, so a
 * test sees the same key validation, TTL expiry, pagination, and JSON
 * round-trip of stored values a deployed server does — an invalid key or an
 * unencodable value fails in the test rather than in the field.
 *
 * When `errors` is supplied, the return type narrows to
 * `HandlerContext<ReasonOf<TErrors>>`: the context carries a typed `ctx.fail`
 * and is assignable to the `ctx` parameter of the handler whose contract it was
 * given.
 *
 * @example
 * ```ts
 * // Minimal — state works out of the box on tenant 'default'
 * const ctx = createMockContext();
 *
 * // Explicit tenant
 * const ctx = createMockContext({ tenantId: 'test-tenant' });
 *
 * // Typed ctx.fail against a definition's contract
 * const ctx = createMockContext({ errors: myTool.errors });
 *
 * // Second round of a multi-round-trip handler
 * const ctx = createMockContext({ inputResponses: { confirm: { action: 'accept', content: { ok: true } } } });
 *
 * // A client that declared only roots: ctx.clientCapabilities is set, and the
 * // elicit response above would be filtered out of ctx.inputs, as in production
 * const ctx = createMockContext({ clientCapabilities: { roots: {} } });
 * ```
 */
export function createMockContext<
  const TErrors extends readonly ErrorContract[] | undefined = undefined,
>(options: MockContextOptions<TErrors> = {}): HandlerContext<ReasonOf<TErrors>> {
  const log = createMockLogger();
  const requestId = options.requestId ?? 'test-request-id';
  const timestamp = new Date().toISOString();
  const tenantId = options.tenantId ?? DEFAULT_MOCK_TENANT_ID;
  const signal = options.signal ?? new AbortController().signal;
  const state = createContextState(
    createInMemoryStorage(),
    { requestId, timestamp, operation: 'createMockContext', tenantId },
    signal,
  );

  const enrichmentStore = createEnrichmentStore();
  const contentStore = createContentStore();

  const ctx: Context = {
    requestId,
    timestamp,
    log,
    state,
    signal,
    tenantId,
    sessionId: options.sessionId,
    auth: options.auth,
    clientCapabilities: options.clientCapabilities,
    inputs: createMockInputs(
      options.inputResponses,
      options.requestState,
      options.clientCapabilities,
    ),
    requestInput: createRequestInput(),
    notifyPromptListChanged: options.notifyPromptListChanged,
    notifyResourceListChanged: options.notifyResourceListChanged,
    notifyResourceUpdated: options.notifyResourceUpdated,
    notifyToolListChanged: options.notifyToolListChanged,
    uri: options.uri,
    content: createContentCollect(contentStore),
    enrich: createEnrich(enrichmentStore),
    // No-op resolver for definitions without a contract. `attachTypedFail` below
    // overwrites it with a contract-aware resolver when `options.errors` is set.
    recoveryFor: () => ({}),
  };

  // Stash the enrichment store so `getEnrichment(ctx)` can read what a handler
  // (or the service layer) accumulated via `ctx.enrich(...)` during the test.
  stashEnrichmentStore(ctx, enrichmentStore);
  // Stash the content store so `getContentBlocks(ctx)` can read what a handler
  // emitted via `ctx.content(...)` during the test.
  stashContentStore(ctx, contentStore);

  // Mirror the production handler factory: when a contract is declared, attach
  // a typed `fail` and `recoveryFor` keyed by the contract's reasons. Empty
  // contracts leave the no-op resolver in place. The assertion re-states in the
  // type system what `attachTypedFail` just did at runtime.
  return attachTypedFail(ctx, options.errors) as HandlerContext<ReasonOf<TErrors>>;
}

// ---------------------------------------------------------------------------
// Session fixtures
// ---------------------------------------------------------------------------

/**
 * A mock HTTP session and the handler context bound to it. `R` is the reason
 * union of the contract passed as `errors`, so `session.ctx` carries the same
 * typed `fail` a contract-bearing handler expects.
 */
export interface MockSession<R extends string = never> {
  /** Context carrying this session's identity. Pass it directly to a handler. */
  ctx: HandlerContext<R>;
  /** Session identifier exposed as `ctx.sessionId`. */
  sessionId: string;
  /** Tenant identifier exposed as `ctx.tenantId`. Defaults to `'default'`. */
  tenantId: string;
}

/**
 * Creates a handler context bound to a deterministic HTTP session.
 *
 * All {@link MockContextOptions} remain available, including `errors`,
 * `signal`, and notification callbacks. The default session ID is stable so
 * assertions do not depend on generated values.
 *
 * @example
 * ```ts
 * const session = createMockSession({ tenantId: 'tenant-a' });
 * const result = await myTool.handler(input, session.ctx);
 * expect(session.ctx.sessionId).toBe('test-session-id');
 * ```
 */
export function createMockSession<
  const TErrors extends readonly ErrorContract[] | undefined = undefined,
>(options: MockContextOptions<TErrors> = {}): MockSession<ReasonOf<TErrors>> {
  const sessionId = options.sessionId ?? 'test-session-id';
  const ctx = createMockContext<TErrors>({ ...options, sessionId });
  return { ctx, sessionId, tenantId: options.tenantId ?? DEFAULT_MOCK_TENANT_ID };
}

/**
 * Reads the enrichment a handler accumulated via `ctx.enrich(...)` on a mock
 * context, for assertions. Returns the merged field values (empty object when
 * nothing was enriched).
 *
 * @example
 * ```ts
 * const ctx = createMockContext();
 * await search.handler(search.input.parse({ query: 'x' }), ctx);
 * expect(getEnrichment(ctx)).toMatchObject({ effectiveQuery: 'x', totalCount: 0 });
 * ```
 */
export function getEnrichment(ctx: Context): Record<string, unknown> {
  return readEnrichmentStore(ctx)?.values ?? {};
}

/**
 * Reads the content blocks a handler emitted via `ctx.content(...)` on a mock
 * context, for assertions. Returns them in insertion order (empty array when none
 * were emitted) — the same blocks the handler factory prepends to `content[]`,
 * never placed in `structuredContent`.
 *
 * @example
 * ```ts
 * const ctx = createMockContext();
 * await render.handler(render.input.parse({ text: 'hi' }), ctx);
 * expect(getContentBlocks(ctx)).toEqual([{ type: 'image', data: '...', mimeType: 'image/png' }]);
 * ```
 */
export function getContentBlocks(ctx: Context): ContentBlock[] {
  return readContentStore(ctx)?.blocks ?? [];
}

// ---------------------------------------------------------------------------
// Fetch / HTTP harness
// ---------------------------------------------------------------------------

/** A request matcher used by {@link createFetchMock}. */
export type FetchMockMatcher = string | RegExp | ((request: Request) => boolean);

/** A response factory used by {@link createFetchMock}. */
export type FetchMockResponder = Response | ((request: Request) => Promise<Response> | Response);

/** One upstream route handled by a {@link FetchMockHarness}. */
export interface FetchMockRoute {
  /** URL string, regular expression, or request predicate. */
  match: FetchMockMatcher;
  /** Optional HTTP method constraint. Compared case-insensitively. */
  method?: string;
  /** Remove the route after its first matching request. */
  once?: boolean;
  /**
   * Static response or response factory. A static response's body is read once,
   * on the route's first match, and each call gets a fresh `Response` over those
   * bytes with the same `status`, `statusText`, and headers.
   */
  respond: FetchMockResponder;
}

/** A captured upstream request and the route that matched it, if any. */
export interface FetchMockCall {
  /** Clone of the request, safe to inspect after the responder or `onUnhandled` reads its body. */
  request: Request;
  /** The route selected for the request; `undefined` when no route matched. */
  route: FetchMockRoute | undefined;
}

/** Options for {@link createFetchMock}. */
export interface FetchMockOptions {
  /**
   * Optional fallback for unmatched requests. The default rejects with
   * `Unhandled fetch request: <METHOD> <url>`.
   */
  onUnhandled?: (request: Request) => Promise<Response> | Response;
}

/**
 * Stateful fetch fake for testing upstream HTTP boundaries without mocking
 * server-owned services. Routes are evaluated in registration order.
 */
export interface FetchMockHarness {
  /** Every request in call order, matched or not; an unmatched one carries `route: undefined`. */
  readonly calls: readonly FetchMockCall[];
  /** Fetch-compatible function for explicit dependency injection. */
  fetch: typeof globalThis.fetch;
  /** Install the harness as `globalThis.fetch`. Idempotent until restored. */
  install(): void;
  /** Drop all captured calls and registered routes. */
  reset(): void;
  /** Restore the fetch implementation captured by {@link install}. */
  restore(): void;
  /** Add one or more routes. */
  route(...routes: FetchMockRoute[]): FetchMockHarness;
}

/** Each static route's body bytes, read on its first match and shared by every call. */
const staticRouteBodies = new WeakMap<Response, Promise<ArrayBuffer>>();

/**
 * A fresh copy of a static route's response.
 *
 * Not `clone()`: that tees the body, and under the WHATWG Streams tee a
 * cancelled branch settles only once its sibling is cancelled or drained — the
 * registered original never is. On Node, which follows the spec there, a
 * consumer's `body.cancel()` then never resolves, and neither do the
 * framework's error-body readers that cancel past their cap (#503). A null body
 * or a network-error response has no tee to hang, and `new Response` rejects
 * the status-0 error response, so both keep `clone()`.
 */
async function serveStaticResponse(response: Response): Promise<Response> {
  if (response.body === null || response.type === 'error') return response.clone();
  let body = staticRouteBodies.get(response);
  if (!body) {
    body = response.arrayBuffer();
    staticRouteBodies.set(response, body);
  }
  return new Response(await body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function matchesFetchRoute(route: FetchMockRoute, request: Request): boolean {
  if (route.method && route.method.toUpperCase() !== request.method.toUpperCase()) {
    return false;
  }
  if (typeof route.match === 'string') return request.url === route.match;
  if (route.match instanceof RegExp) {
    route.match.lastIndex = 0;
    return route.match.test(request.url);
  }
  return route.match(request);
}

/**
 * Creates a strict fetch/HTTP harness for upstream API tests.
 *
 * Unmatched requests reject by default, making accidental network access loud.
 * Every request lands in `calls`, matched or not, so
 * `expect(http.calls).toHaveLength(0)` holds only when the code under test
 * fetched nothing. Like `fetch`, the harness never throws synchronously: an
 * invalid URL, or a `match`, `onUnhandled`, or responder that throws, rejects
 * the returned promise. Use `harness.fetch` as an injected dependency or call
 * `install()` and `restore()` around code that reads `globalThis.fetch`.
 *
 * @example
 * ```ts
 * const http = createFetchMock([
 *   {
 *     method: 'GET',
 *     match: 'https://api.example.test/items/42',
 *     respond: Response.json({ id: '42', name: 'Example' }),
 *   },
 * ]);
 * http.install();
 * try {
 *   await expect(loadItem('42')).resolves.toMatchObject({ id: '42' });
 *   expect(http.calls).toHaveLength(1);
 * } finally {
 *   http.restore();
 * }
 * ```
 */
export function createFetchMock(
  initialRoutes: readonly FetchMockRoute[] = [],
  options: FetchMockOptions = {},
): FetchMockHarness {
  const routes = [...initialRoutes];
  const calls: FetchMockCall[] = [];
  /**
   * Every Request built, held until `reset()`. Node's `Request` follows the caller's signal
   * through a weak reference, so a Request collected mid-response would drop a later abort;
   * a real `fetch` keeps its Request alive for the whole exchange.
   */
  const requests: Request[] = [];
  let installedFetch: typeof globalThis.fetch | undefined;

  const mockFetch: typeof globalThis.fetch = (input, init) => {
    try {
      const request = new Request(input, init);
      requests.push(request);
      const route = routes.find((candidate) => matchesFetchRoute(candidate, request));
      calls.push({ request: request.clone(), route });
      if (!route) {
        if (options.onUnhandled) return Promise.resolve(options.onUnhandled(request));
        return Promise.reject(
          new Error(`Unhandled fetch request: ${request.method} ${request.url}`),
        );
      }

      if (route.once) routes.splice(routes.indexOf(route), 1);
      return route.respond instanceof Response
        ? serveStaticResponse(route.respond)
        : Promise.resolve(route.respond(request));
    } catch (error) {
      // `fetch` reports every failure through its promise, never synchronously.
      return Promise.reject(error);
    }
  };

  const harness: FetchMockHarness = {
    calls,
    fetch: mockFetch,
    install() {
      if (installedFetch) return;
      installedFetch = globalThis.fetch;
      globalThis.fetch = mockFetch;
    },
    reset() {
      calls.length = 0;
      requests.length = 0;
      routes.length = 0;
    },
    restore() {
      if (!installedFetch) return;
      globalThis.fetch = installedFetch;
      installedFetch = undefined;
    },
    route(...newRoutes) {
      routes.push(...newRoutes);
      return harness;
    },
  };
  return harness;
}

// ---------------------------------------------------------------------------
// Tool contract runner
// ---------------------------------------------------------------------------

/** Options for {@link runToolContract}. */
export interface RunToolContractOptions {
  /** Context capabilities and identity supplied to the handler. */
  context?: MockContextOptions;
  /**
   * The switches the server passes to `createApp({ input })`, so arguments are
   * dropped, renamed, repaired, and rejected as its deployment does. Every stage
   * is on when unset, as in a server that sets none.
   */
  input?: InputHandlingOptions;
}

/**
 * Executes a tool definition through its public contract boundary.
 *
 * The runner validates input and output schemas, invokes the real handler,
 * applies `format()`, enrichment, and collected content, and converts thrown
 * values to the same dual-surface error envelope used by the production tool
 * pipeline — a declared reason thrown without a `recovery` gets the entry's
 * `recovery` as `data.recovery.hint`, as it does in production. It
 * intentionally skips transport auth and telemetry, and adds no
 * `data.requestId`: there is no real request, so the envelope and its
 * `content[]` terms line stop at `reason` / `retryable`.
 *
 * Arguments that fail the `input` schema are rejected through
 * `parseToolArguments` — the same call the production handler factory makes,
 * under the switches passed as `options.input` — and resolved against the
 * definition's `errors[]` as the factory resolves them, so the envelope is
 * `InvalidParams` (`-32602`) with the tool-naming message a client receives, not
 * a `ValidationError` the wire never carries. An output that breaks the
 * `output` or `enrichment` schema fails as the factory's `InternalError`
 * (`-32603`) naming that contract. An SDK `ProtocolError` the handler throws
 * keeps its code, message, and object `data`, as in production, except a URL
 * elicitation (`-32042`): production hands that back to the SDK as a protocol
 * error, so the runner rejects with the `ProtocolError` production hands back,
 * minus `data.requestId`.
 *
 * A `ctx.requestInput(...)` round is no failure and no `CallToolResult`:
 * production returns its `input_required` result, so the runner rejects with
 * the input-required signal, whose `result` is that value — on an aborted
 * `context.signal` too, as production returns it there. Assert a round with
 * {@link expectInputRequired} around this call. Its `requestState` stays the
 * handler's own value: the runner seals nothing, whatever
 * `MCP_REQUEST_STATE_KEY` holds. A thrown value that passes the signal's brand
 * check but whose `result` cannot be read fails as the factory's
 * `InternalError` (`-32603`) instead.
 *
 * A cancellation settles as it does in production: once `context.signal` has
 * fired, the call returns `RequestCancelled` (`-32011`) whether the handler
 * throws — whatever the thrown value's own shape — or returns, a partial
 * result included, and so does anything the success pipeline after it throws
 * (output validation, `format()`, enrichment). Argument parsing stays outside
 * that settle, so schema-invalid arguments on an aborted signal still return
 * `InvalidParams`.
 */
export async function runToolContract<TDefinition extends AnyToolDefinition>(
  definition: TDefinition,
  input: z.input<TDefinition['input']>,
  options: RunToolContractOptions = {},
): Promise<CallToolResult> {
  const ctx = createMockContext({
    ...options.context,
    ...(definition.errors && { errors: definition.errors }),
  });

  let validatedInput: z.infer<TDefinition['input']>;
  try {
    validatedInput = parseToolArguments(definition, input, {
      ...(options.input && { input: options.input }),
    });
  } catch (error) {
    // Resolved against `errors[]` as the factory resolves every failure it reports (#856).
    const { failure } = resolveDeclaredFailure(
      definition.errors,
      error,
      isRepeatSafe(definition.annotations),
    );
    return classifyAndBuildToolErrorResult(failure);
  }

  try {
    const output = await definition.handler(validatedInput, ctx);
    // As in the factory: a handler returning after the abort is cancelled (#753).
    ctx.signal.throwIfAborted();
    const validatedOutput = parseToolOutput(definition, output);
    return buildToolSuccessResult(
      definition,
      ctx,
      validatedOutput,
      renderToolContent(definition, validatedOutput, ctx),
    );
  } catch (thrown) {
    /**
     * As in the factory: the input-required signal leaves through the guarded
     * read of its `result` (the runner seals nothing), an SDK `ProtocolError`
     * as the `McpError` it stands for, and the cancellation settle exempts the
     * signal.
     */
    const error = asRequestCancelled(
      isInputRequiredSignal(thrown) ? readSignal(thrown) : fromProtocolError(thrown),
      ctx.signal,
    );
    // Control flow, not a failure: production returns its `input_required` result (#667).
    if (isInputRequiredSignal(error)) throw error;
    const { failure } = resolveDeclaredFailure(
      definition.errors,
      error,
      isRepeatSafe(definition.annotations),
    );
    const handback = urlElicitationHandback(failure);
    if (handback) throw handback;
    return classifyAndBuildToolErrorResult(failure);
  }
}

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

/**
 * Build a real `StorageService` backed by an in-memory provider, suitable for
 * unit-testing services that accept a `StorageService` dependency.
 *
 * Because this uses the production `StorageService` + `InMemoryProvider`, the
 * behavior (tenant isolation, TTL, validation, list pagination, values stored
 * and read back as JSON) matches what you'd see in a running server — no
 * hand-rolled fake required.
 *
 * @example
 * ```ts
 * import { createInMemoryStorage, createMockContext } from '@cyanheads/mcp-ts-core/testing';
 *
 * const storage = createInMemoryStorage();
 * const svc = new MyService(config, storage);
 * const ctx = createMockContext({ tenantId: 'test-tenant' });
 * await svc.doWork(input, ctx);
 * ```
 */
export function createInMemoryStorage(options?: InMemoryProviderOptions): StorageService {
  return new StorageService(new InMemoryProvider(options));
}

// ---------------------------------------------------------------------------
// Multi-round-trip input
// ---------------------------------------------------------------------------

/**
 * Runs a handler and returns the `input_required` result it asked for.
 *
 * `ctx.requestInput(...)` never returns — it throws a control-flow signal the
 * handler factory converts into the protocol result — so a unit test of a
 * multi-round-trip handler has to catch it. {@link runToolContract} lets the
 * same signal propagate, so wrapping it asserts the round through the contract
 * boundary, as wrapping `definition.handler(input, ctx)` asserts it against the
 * handler alone. Drive the next round by feeding the answers back as
 * `inputResponses` and `requestState` — `runToolContract`'s `context`, or
 * `createMockContext` for a direct handler call.
 *
 * @throws When the handler returned normally or failed for any other reason —
 *   the original error propagates untouched.
 *
 * @example
 * ```ts
 * const asked = await expectInputRequired(() => runToolContract(exportReport, { reportId }));
 * expect(asked.inputRequests?.format?.method).toBe('elicitation/create');
 *
 * const answered = await runToolContract(exportReport, { reportId }, {
 *   context: {
 *     inputResponses: { format: { action: 'accept', content: { format: 'csv' } } },
 *     requestState: asked.requestState,
 *   },
 * });
 * expect(answered.structuredContent).toMatchObject({ format: 'csv' });
 *
 * // The same round against the handler alone
 * await expectInputRequired(() => exportReport.handler(input, createMockContext()));
 * ```
 */
export async function expectInputRequired(run: () => unknown): Promise<InputRequiredResult> {
  let returned: unknown;
  try {
    returned = await run();
  } catch (error) {
    if (isInputRequiredSignal(error)) return error.result;
    throw error;
  }
  throw new Error(
    `Expected the handler to request input, but it returned: ${JSON.stringify(returned)}`,
  );
}
