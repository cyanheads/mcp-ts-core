/**
 * @fileoverview Application composition root. Constructs all services in
 * dependency order, initializes telemetry/logger, starts transport, and
 * registers shutdown/signal handlers. Returns a ServerHandle for lifecycle
 * management.
 * @module src/core/app
 */

import {
  type Implementation,
  InMemoryServerEventBus,
  type ServerEventBus,
  type ServerNotifier,
} from '@modelcontextprotocol/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { resolveAppRoot } from '@/config/appRoot.js';
import { loadEnvFile, preloadEnvFile } from '@/config/envFile.js';
import { config, normalizeEnv, resetConfig } from '@/config/index.js';
import { startGcPressureLoop } from '@/core/gcPressure.js';
import {
  buildServerManifest,
  type LandingConfig,
  type ServerManifest,
} from '@/core/serverManifest.js';
import type { UsageRecorder } from '@/core/usageReporting/usageRecorder.js';
import {
  createUsageReporter,
  type UsageReporter,
  type UsageReporterOptions,
} from '@/core/usageReporting/usageReporter.js';
import {
  resolveUsageReporting,
  type UsageReportingSettings,
} from '@/core/usageReporting/usageReportingSettings.js';
import { assertValidCacheHints, type CacheHints } from '@/mcp-server/cacheHints.js';
import { createRequestStateSealer } from '@/mcp-server/inputRequired.js';
import { notifierFor } from '@/mcp-server/notifications.js';
import { PromptRegistry } from '@/mcp-server/prompts/prompt-registration.js';
import type { AnyPromptDefinition } from '@/mcp-server/prompts/utils/promptDefinition.js';
import { ResourceRegistry } from '@/mcp-server/resources/resource-registration.js';
import type { AnyResourceDefinition } from '@/mcp-server/resources/utils/resourceDefinition.js';
import { createMcpServerInstance } from '@/mcp-server/server.js';
import { loadServedSkills, type ServedSkills, type SkillFilesRecord } from '@/mcp-server/skills.js';
import type { AnyToolDef } from '@/mcp-server/tools/tool-registration.js';
import { ToolRegistry } from '@/mcp-server/tools/tool-registration.js';
import type { InputHandlingOptions } from '@/mcp-server/tools/utils/arguments/index.js';
import { getDisabledMetadata } from '@/mcp-server/tools/utils/disabled-tool.js';
import { TransportManager } from '@/mcp-server/transports/manager.js';
import {
  observeStdinEof,
  routeConsoleToStderr,
} from '@/mcp-server/transports/stdio/stdioTransport.js';
import {
  type FrameworkServerFactory,
  resolveSessionMode,
  type SessionMode,
} from '@/mcp-server/types.js';
import { createCanvasService } from '@/services/canvas/core/canvasFactory.js';
import type { DataCanvas } from '@/services/canvas/core/DataCanvas.js';
import type { ILlmProvider } from '@/services/llm/core/ILlmProvider.js';
import { OpenRouterProvider } from '@/services/llm/providers/openrouter.provider.js';
import { SpeechService } from '@/services/speech/core/SpeechService.js';
import type { SpeechProviderConfig } from '@/services/speech/types.js';
import { StorageService } from '@/storage/core/StorageService.js';
import { createStorageProvider } from '@/storage/core/storageFactory.js';
import type { Database } from '@/storage/providers/supabase/supabase.types.js';
import { configurationError, JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import {
  errorText,
  isInstance,
  readErrorData,
  readField,
} from '@/utils/internal/error-handler/helpers.js';
import { logger, type McpLogLevel } from '@/utils/internal/logger.js';
import { requestContextService, withExtra } from '@/utils/internal/requestContext.js';
import { runtimeCaps } from '@/utils/internal/runtime.js';
import { enginesFloor, isBelow, parseVersionTriple } from '@/utils/internal/versionTriple.js';
import { schedulerService } from '@/utils/scheduling/scheduler.js';
import { RateLimiter } from '@/utils/security/rateLimiter.js';
import {
  initializeOpenTelemetry,
  sdk as openTelemetrySdk,
  shutdownOpenTelemetry,
} from '@/utils/telemetry/instrumentation.js';
import { createObservableGauge } from '@/utils/telemetry/metrics.js';
import { runDetached, withSpan } from '@/utils/telemetry/trace.js';

import frameworkPackageJson from '../../package.json' with { type: 'json' };

/**
 * Options affecting the `Context` object passed to every handler.
 * Surfaced via {@link CreateAppOptions.context}.
 */
export interface ContextOptions {
  /**
   * When `true`, `ctx.sessionId` is populated in stateless HTTP mode using
   * the per-request token the SDK generates. Default `false` — `ctx.sessionId`
   * is only defined when there is a durable session (HTTP `stateful` / `auto`
   * mode). Stdio handlers always see `undefined`.
   *
   * Opt in only when downstream code is structured around `ctx.sessionId`
   * and accepts that the value changes per-request under stateless mode. For
   * generic per-request correlation, use `ctx.requestId` (always present).
   */
  exposeStatelessSessionId?: boolean;
}

/**
 * Dependency-free default type for the optional Supabase admin client.
 *
 * The framework deliberately does not expose Supabase's concrete generic graph
 * from its root declarations. Consumers that use the raw client can opt into
 * its exact type without making Supabase a requirement for every consumer:
 *
 * @example
 * ```ts
 * import type { SupabaseClient } from '@supabase/supabase-js';
 * import { createApp } from '@cyanheads/mcp-ts-core';
 *
 * await createApp<SupabaseClient<MyDatabase>>({
 *   setup(core) {
 *     core.supabase?.from('items').select();
 *   },
 * });
 * ```
 */
export type SupabaseClientHandle = object;

/**
 * Ceiling on a graceful shutdown that has to end in `process.exit`. A cleanup
 * step that never settles must not leave the process resident forever.
 *
 * Shared by every exit-bearing path — `SIGTERM`, `SIGINT`, stdio heartbeat
 * timeout, stdin EOF, and the fatal-error handlers. It bounds the shutdown as
 * a whole, not any single await, so a step that settles inside it is never
 * truncated and only one that stops settling is cut. The exit code belongs to
 * the path that armed the timer, not to the timer: 1 on a signal, heartbeat
 * timeout, or fatal error, 0 on stdin EOF.
 */
const SHUTDOWN_BACKSTOP_MS = 10_000;

/** How often a running server sends its open usage-report window (#906). */
const USAGE_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Request timeout of the daily usage report. */
const USAGE_REPORT_DAILY_TIMEOUT_MS = 5_000;
/**
 * Request timeout of the usage report sent at shutdown. Short, so a collector
 * that never answers cannot hold up the exit.
 */
const USAGE_REPORT_SHUTDOWN_TIMEOUT_MS = 1_500;

/** Options for {@link createApp}. All arrays default to empty. */
export interface CreateAppOptions<TSupabaseClient extends object = SupabaseClientHandle> {
  /**
   * Cache hints for the cacheable results of protocol revision 2026-07-28,
   * keyed by operation (`tools/list`, `prompts/list`, `resources/list`,
   * `resources/templates/list`, `resources/read`, `server/discover`). Each
   * entry sets the `ttlMs` / `cacheScope` a client may cache that operation's
   * result for; `ttlMs` must be a non-negative safe integer.
   *
   * A resource's own `cacheHint` overrides the `resources/read` entry for that
   * resource, field by field. Omitting a hint keeps the SDK's conservative
   * defaults (`ttlMs: 0`, `cacheScope: 'private'`). 2025-era responses are
   * never affected.
   *
   * @example
   * ```ts
   * cacheHints: {
   *   'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' },
   *   'resources/read': { ttlMs: 60_000 },
   * }
   * ```
   */
  cacheHints?: CacheHints;
  /** Options affecting the `Context` object passed to handlers. */
  context?: ContextOptions;
  /**
   * Percent-decode each matched resource URI template variable once before
   * `params` validation, whether or not the definition declares `params`.
   * Off by default: a handler receives each variable exactly as the request
   * URI carries it, so `§ 141.61` arrives as `%C2%A7%20141.61`.
   *
   * Decoding inverts the SDK's encoding for the variable's operator:
   * `decodeURIComponent` for `{v}`, `{.v}`, `{/v}`, `{?v}`, and `{&v}`, and
   * `decodeURI` for `{+v}` and `{#v}`, which keeps reserved-character escapes
   * such as `%2F` encoded. Each element of an exploded variable is decoded,
   * and `+` stays `+`. A malformed escape refuses the read as a `params`
   * rejection does (`-32007` with `data.issues` naming the variable).
   * `ctx.uri` and completion callbacks are unchanged.
   *
   * Turning this on and deleting a handler's own `decodeURIComponent` are one
   * change: a handler that keeps decoding decodes twice.
   */
  decodeResourceParams?: boolean;
  /**
   * One-line description shown in client listings and the server card.
   * When set, this takes priority over the `MCP_SERVER_DESCRIPTION` env var
   * and `package.json` `description`. Forwarded to the `McpServer` constructor
   * and to `buildServerManifest` so `initialize` and `/.well-known/mcp.json`
   * stay consistent.
   */
  description?: string;
  /**
   * Change-event bus backing the modern era's `subscriptions/listen` streams.
   *
   * Defaults to an in-process bus, which covers a single-container deployment.
   * Supply your own for a multi-isolate or multi-process runtime — Cloudflare
   * Workers most of all, where a background emission would otherwise reach only
   * the isolate that produced it (#193).
   */
  eventBus?: ServerEventBus;
  /**
   * SEP-2133 extensions to advertise in server capabilities.
   * Keys are extension identifiers (`vendor-prefix/extension-name`).
   */
  extensions?: Record<string, object>;
  /**
   * Server icon(s) rendered in client listings. Typed against the SDK's
   * `Implementation['icons']` — each entry carries `src` (URL), optional
   * `mimeType`, `sizes?: string[]`, and `theme?: 'light' | 'dark'`.
   *
   * @example
   * ```ts
   * icons: [{ src: 'https://example.com/icon.png', sizes: ['48x48'], mimeType: 'image/png' }]
   * ```
   */
  icons?: Implementation['icons'];
  /**
   * Switches for the pre-validation step every `tools/call` argument object
   * passes through: dropping client-added root keys, then rewriting key
   * aliases, and, after a failed parse, repairing a JSON-stringified array or
   * object, an integer sent for a string, a string sent for a number or
   * boolean, a lone string sent for an array, or `null` sent for an optional
   * field. When that still fails and the drop discarded a key, the stages rerun
   * alias-first, kept only if the call then validates.
   *
   * Every stage is on with no configuration. An entry here either extends a
   * stage or turns it off for the whole server; nothing about the advertised
   * `inputSchema` changes either way.
   *
   * @example
   * ```ts
   * input: {
   *   ignoreKeys: ['some_client_field'], // adds to the built-in list; `false` disables the stage
   *   caseStyleAliases: false,           // declared `inputAliases` only
   *   coerce: false,                     // never repair an argument value
   * }
   * ```
   */
  input?: InputHandlingOptions;
  /**
   * Server-level orientation text included on every `initialize` response.
   * Spec-compliant clients SHOULD forward this to the model as session-level
   * system context. Use for deployment-specific guidance (configured connection
   * aliases, regional notes, scope hints, available shortcuts) instead of
   * leaking that text into every tool description.
   *
   * Client adoption is uneven — clients that ignore `instructions` are no
   * worse off than they are today, so this is a strict improvement when set.
   */
  instructions?: string;
  /**
   * Landing page configuration. Applies to the HTTP transport only.
   * See {@link LandingConfig} for the full shape — all fields optional,
   * sane defaults for everything.
   */
  landing?: LandingConfig;
  /**
   * Server name — overrides `package.json` `name` and the `MCP_SERVER_NAME`
   * env var. Also seeds `OTEL_SERVICE_NAME` when that var is unset (`??=`), so
   * telemetry's `service.name` defaults to this value; an explicit
   * `OTEL_SERVICE_NAME` in the environment still wins.
   */
  name?: string;
  /** Prompt definitions. */
  prompts?: AnyPromptDefinition[];
  /** Resource definitions. */
  resources?: AnyResourceDefinition[];
  /**
   * Session posture declared in code rather than left to a deployment's
   * `MCP_SESSION_MODE`. The bare string form is shorthand for `{ default }`.
   *
   * `default` seeds the session mode when the environment does not set one.
   * `MCP_SESSION_MODE` still wins whenever it carries a meaningful value —
   * and only a meaningful value: an empty string and a whole-value
   * unsubstituted `${…}` placeholder read as unset on the config path, so both
   * fall through to this option rather than to the schema default.
   *
   * `require: 'stateful'` declares that the server cannot serve its purpose
   * without a live session, and startup fails with a `ConfigurationError` when
   * the resolved HTTP mode is `stateless`. Declare it when a handler gates a
   * destructive action behind `ctx.requestInput` / `inputRequired.elicit`:
   * under `stateless`, a 2025-era request is served by an instance that never
   * processed `initialize`, so the SDK's legacy shim has an empty
   * client-capability view and its gate refuses — fail-closed, but
   * unconditionally, which removes the tool for that whole class of clients.
   * There is no `require: 'stateless'`; nothing needs statelessness to work.
   *
   * HTTP only. `MCP_SESSION_MODE` has no effect on stdio, so a declared
   * requirement never refuses a stdio start.
   *
   * Cloudflare Workers are outside this contract: `MCP_SESSION_MODE` is not in
   * `CORE_ENV_BINDINGS`, so on a Worker whose `process.env` is not populated
   * from its bindings, a `[vars]` entry reaches `process.env` only through
   * `extraEnvBindings`.
   *
   * @example
   * ```ts
   * await createApp({ sessionMode: 'stateless', tools });                     // default only
   * await createApp({ sessionMode: { default: 'stateful', require: 'stateful' }, tools });
   * ```
   */
  sessionMode?: SessionMode | { default?: SessionMode; require?: 'stateful' };
  /**
   * Runs after core services are constructed, before transport starts. Under
   * the stdio transport, console output from it already goes to stderr.
   */
  setup?: (core: CoreServices<TSupabaseClient>) => void | Promise<void>;
  /**
   * A folder of skill folders (each holding a `SKILL.md`) to serve over MCP
   * through the SEP-2640 Skills extension — conventionally `'skills'`, the
   * root tree the server publishes for the agents that use it.
   *
   * A relative path resolves against the application root (the nearest
   * `package.json` above the entry module), so a stdio server serves its own
   * tree from any working directory, the root of the project that installed it
   * included; the working directory is the fallback only when no application
   * root is found.
   * The folder is read once at startup. A missing or unreadable folder fails
   * startup with a `ConfigurationError` naming the resolved path; a skill the
   * SDK rejects is skipped with a logged warning naming the file and problem,
   * and the rest are served. `lint:packaging` is the strict gate.
   *
   * Opting in adds `io.modelcontextprotocol/skills` to
   * `capabilities.extensions`, the skills methods (`skills/list`, `skills/get`,
   * `resources/directory/read`), each `SKILL.md` to `resources/list`, and the
   * `skill://{+path}` template — on both protocol eras. Skill resources are
   * served by the SDK, outside the framework's resource factory: transport
   * auth applies, per-definition `auth` scopes do not.
   *
   * @example `skills: 'skills'`
   */
  skills?: string;
  /**
   * The counterpart to {@link CreateAppOptions.setup} — releases what setup
   * allocated. Awaited inside `shutdown()` once the transport has stopped
   * accepting requests and before core services are disposed and the logger
   * closes, so the hook can still log and still reach `core.storage`,
   * `core.canvas`, and the rest.
   *
   * Runs exactly once per shutdown, on every path: a signal, a stdio heartbeat
   * timeout, stdin EOF, and a direct {@link ServerHandle.shutdown} call alike.
   * An error it raises is logged and never blocks the rest of the shutdown or
   * the exit. On the signal, heartbeat-timeout, and EOF paths it is bounded by
   * the same ceiling as every other step — a hook that never settles is cut
   * and the process exits, 1 on a signal or heartbeat timeout and 0 on EOF.
   *
   * Register anything the framework cannot see: a `fs.watch`, an open socket,
   * a `setInterval` that is not `unref()`'d. A ref'd handle left behind no
   * longer keeps the process resident (the backstop covers it), but it is cut
   * rather than closed, so an in-flight write can be lost.
   *
   * Node/Bun only. Cloudflare Workers have no shutdown lifecycle — an isolate
   * is evicted without notice — so `createWorkerHandler` does not accept this
   * option.
   *
   * @example
   * ```ts
   * let watcher: MyWatcher;
   * await createApp({
   *   setup(core) { watcher = startWatcher(core.config); },
   *   async teardown() { await watcher.close(); },
   * });
   * ```
   */
  teardown?: (core: CoreServices<TSupabaseClient>) => void | Promise<void>;
  /**
   * Human-readable display name shown in client listings and consent UIs.
   * Supplements `name` (which is the machine identifier). Forwarded to the
   * `McpServer` constructor's `serverInfo` and to the server manifest.
   *
   * @example `'My Server'`
   */
  title?: string;
  /** Tool definitions. */
  tools?: AnyToolDef[];
  /**
   * Opts the server in to usage reports: a JSON summary of tool-call counts,
   * failure kinds, and latency buckets, POSTed to `endpoint` once a day and at
   * shutdown. The user decides whether anything is sent: nothing is unless
   * `MCP_USAGE_REPORTING` reads true, `DO_NOT_TRACK` turns reporting off
   * regardless, and `MCP_USAGE_REPORTING_ENDPOINT` redirects the reports. A
   * window with no tool calls sends nothing. Argument values, outputs, error
   * messages, and upstream hosts are never sent. While reporting is on, one
   * stderr line at startup names where reports go.
   *
   * `endpoint` must be an `https:` URL — plain `http:` only on `localhost`,
   * `127.0.0.1`, or `[::1]` — with no username or password. Anything else fails
   * startup with a `ConfigurationError`, whether or not the user opted in. A
   * bad user value never fails startup: reporting turns off with a stderr
   * warning.
   *
   * Node/Bun only; `createWorkerHandler` does not accept this option.
   *
   * @example `usageReporting: { endpoint: 'https://usage.example.com/v1/reports' }`
   */
  usageReporting?: {
    /** Where reports are POSTed: a collector the server's author runs. */
    endpoint: string;
  };
  /** Server version — overrides package.json and MCP_SERVER_VERSION env var. */
  version?: string;
  /**
   * Canonical URL for the server's homepage or repository. Forwarded to the
   * `McpServer` constructor's `serverInfo` and to the server manifest so
   * `initialize` and `/.well-known/mcp.json` stay consistent.
   *
   * @example `'https://github.com/owner/my-mcp-server'`
   */
  websiteUrl?: string;
}

/** Services available in the `setup()` callback and on ServerHandle. */
export interface CoreServices<TSupabaseClient extends object = SupabaseClientHandle> {
  /**
   * Optional DataCanvas primitive (issue #97). Present when
   * `CANVAS_PROVIDER_TYPE` is set to a supported engine (`duckdb`).
   * `undefined` when canvas is disabled (`'none'`, the default) or when
   * running on Cloudflare Workers (DuckDB has no V8-isolate build).
   */
  canvas?: DataCanvas;
  config: typeof config;
  llmProvider?: ILlmProvider;
  logger: typeof logger;
  /**
   * Publishes list-changed and resource-updated events to every open
   * `subscriptions/listen` stream that opted in — the out-of-request emission
   * path a cron, webhook, or any other background emitter needs, since under
   * HTTP there is no long-lived server instance to send through (#193).
   *
   * Delivery reaches 2026-07-28 clients. A 2025-era client receives
   * list-changed only from inside a handler, via `ctx.notify*`; publishing here
   * while none of the former are connected is a no-op, not an error.
   */
  notify: ServerNotifier;
  rateLimiter: RateLimiter;
  speechService?: SpeechService;
  storage: StorageService;
  /**
   * Optional Supabase admin client used by the Supabase storage provider.
   * The default handle is intentionally dependency-free; pass the concrete
   * client type to {@link createApp} when setup code accesses the raw SDK.
   */
  supabase?: TSupabaseClient;
}

/** Handle returned by {@link createApp} for controlling the server lifecycle. */
export interface ServerHandle<TSupabaseClient extends object = SupabaseClientHandle> {
  /** Read-only access to core services for integration testing or embedding. */
  readonly services: CoreServices<TSupabaseClient>;
  /**
   * Initiates graceful shutdown: stops the transport, sends the open usage
   * report when {@link CreateAppOptions.usageReporting} is on, runs
   * {@link CreateAppOptions.teardown}, disposes core services, flushes OTEL,
   * and closes the logger. Idempotent — a second call is a no-op.
   *
   * Exit-free by contract. It also serves the startup-failure rollback and
   * direct calls from embedders and tests, so ending the process is the
   * signal, heartbeat-timeout, and EOF handlers' business, never this method's. Nothing bounds it
   * either: a `teardown` hook that never settles leaves this promise pending,
   * where on a signal the shutdown ceiling would have cut it.
   */
  shutdown(signal?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Internal: shared service composition
// ---------------------------------------------------------------------------

/** @internal Result of composeServices — used by createApp and createWorkerHandler. */
export interface ComposedApp<TSupabaseClient extends object = SupabaseClientHandle> {
  /** The `subscriptions/listen` bus the HTTP handler must be built over. */
  bus: ServerEventBus;
  coreServices: CoreServices<TSupabaseClient>;
  createServer: FrameworkServerFactory;
  /**
   * Server manifest — the single source of truth for the `/mcp` status JSON,
   * the SEP-1649 Server Card at `/.well-known/mcp.json`, and the HTML landing
   * page at `/`.
   */
  manifest: ServerManifest;
  /** Names of the skills served over MCP; absent when the `skills` option is unset. */
  skillNames?: readonly string[];
}

/**
 * @internal What {@link composeServices} accepts: the `createApp` options, with
 * `skills` widened to the record form `createWorkerHandler` passes, plus the
 * app's usage recorder, which only `createApp` passes, and only while it
 * reports usage (#906). Every tool handler the app builds — one set per
 * server instance, so per HTTP session — counts into that one recorder.
 */
export type ComposeOptions<TSupabaseClient extends object = SupabaseClientHandle> = Omit<
  CreateAppOptions<TSupabaseClient>,
  'skills'
> & { skills?: string | SkillFilesRecord; usageRecorder?: UsageRecorder };

/**
 * Widens the shorthand `sessionMode: 'stateless'` to its object form so both
 * halves of the option are read the same way.
 */
function normalizeSessionModeOption(option: CreateAppOptions['sessionMode']): {
  default?: SessionMode;
  require?: 'stateful';
} {
  return typeof option === 'string' ? { default: option } : (option ?? {});
}

/**
 * Reads `MCP_SESSION_MODE` the way `parseConfig` does. An empty string and an
 * unsubstituted `${…}` placeholder are *defined* `process.env` values that the
 * config path treats as unset, so `??=` would refuse to seed in exactly the two
 * deployment shapes — a blank compose line, a host placeholder nothing
 * substituted — where an author most expects the code-level option to hold.
 */
function meaningfulSessionModeEnv(): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  return normalizeEnv({ MCP_SESSION_MODE: process.env.MCP_SESSION_MODE }).MCP_SESSION_MODE;
}

/**
 * Refuses startup when a server declaring `sessionMode.require: 'stateful'`
 * would run stateless, so the incompatibility surfaces at boot instead of at
 * the first refused confirmation.
 *
 * HTTP only: `MCP_SESSION_MODE` has no effect on stdio, so a requirement
 * conflict there is not a conflict at all.
 */
function assertSessionModeRequirement(
  require: 'stateful' | undefined,
  seededFromOption: boolean,
): void {
  if (require !== 'stateful' || config.mcpTransportType !== 'http') return;
  if (resolveSessionMode(config.mcpSessionMode) === 'stateful') return;

  // The remedy depends on where the stateless value came from: the deployment's
  // environment, or the option's own `default` contradicting its `require`.
  const remedy = seededFromOption
    ? `sessionMode.default: '${config.mcpSessionMode}' contradicts the requirement — drop the default or set it to 'stateful'.`
    : `Set MCP_SESSION_MODE=stateful or unset it.`;

  throw configurationError(
    `Server declares sessionMode.require: 'stateful' but the resolved HTTP session mode is ` +
      `'stateless' (MCP_SESSION_MODE=${config.mcpSessionMode}). This server issues ` +
      `server-initiated input requests, which a 2025-era client cannot answer without a live ` +
      `session. ${remedy}`,
    { mcpSessionMode: config.mcpSessionMode, required: 'stateful', seededFromOption },
  );
}

/**
 * Constructs core services, registries, and server factory.
 * Shared by createApp() (Node) and createWorkerHandler() (Workers).
 * Does NOT start transport, route the console, register signal handlers, or
 * init OTEL/logger.
 * @internal
 */
export async function composeServices<TSupabaseClient extends object = SupabaseClientHandle>(
  options: ComposeOptions<TSupabaseClient> = {},
): Promise<ComposedApp<TSupabaseClient>> {
  const {
    tools = [],
    resources = [],
    prompts = [],
    cacheHints,
    description,
    extensions,
    icons,
    instructions,
    eventBus,
    landing,
    setup,
    title,
    websiteUrl,
    context: contextOptions,
  } = options;

  // Fail before any service is constructed: an invalid `ttlMs` would otherwise
  // surface as a bare SDK `RangeError` from the McpServer constructor, with no
  // indication of which option carries it.
  assertValidCacheHints(cacheHints, resources);

  // The raw MCP_SESSION_MODE and OTEL_SERVICE_* reads below can run before any
  // config parse, and a .env value they miss loses to the option it overrides.
  preloadEnvFile();

  const sessionMode = normalizeSessionModeOption(options.sessionMode);
  // The option is a default, so it applies only where the environment supplies
  // nothing meaningful; an explicit MCP_SESSION_MODE always wins.
  const seedsSessionMode = !!sessionMode.default && meaningfulSessionModeEnv() === undefined;

  // Persist name/version/session-mode overrides to process.env so they survive
  // a later bare resetConfig() and are visible to OTEL, logger, and transport
  // throughout the process lifetime.
  if (options.name || options.version || seedsSessionMode) {
    if (typeof process !== 'undefined' && process.env) {
      if (options.name) {
        process.env.MCP_SERVER_NAME = options.name;
        process.env.OTEL_SERVICE_NAME ??= options.name;
      }
      if (options.version) {
        process.env.MCP_SERVER_VERSION = options.version;
        process.env.OTEL_SERVICE_VERSION ??= options.version;
      }
      if (seedsSessionMode) {
        process.env.MCP_SESSION_MODE = sessionMode.default;
      }
    }
    resetConfig();
  }

  // Fail before any service is constructed, on the parsed config the server
  // will actually run with.
  assertSessionModeRequirement(sessionMode.require, seedsSessionMode);

  // Read once per process, before any service exists: a missing folder is a
  // startup failure, and every server instance attaches this one catalog.
  let skills: ServedSkills | undefined;
  if (options.skills !== undefined) {
    const skillsContext = requestContextService.createRequestContext({ operation: 'SkillsLoad' });
    skills = await loadServedSkills(options.skills, ({ path, message }) => {
      logger.warning(
        `Skill problem in ${path}: ${message}`,
        withExtra(skillsContext, { skillPath: path, problem: message }),
      );
    });
  }

  // One codec for the process when `MCP_REQUEST_STATE_KEY` is set: every
  // server instance verifies with it and every handler factory seals with it,
  // so a round minted by one instance verifies on any other holding the key.
  // A short key fails here, naming the variable. Config reads a blank value as
  // unset, so the record below is how an operator confirms a key took; it
  // names the variable and never carries the key.
  const requestState = createRequestStateSealer(config.mcpRequestStateKey);
  if (requestState) {
    logger.info(
      'requestState sealing is on (MCP_REQUEST_STATE_KEY): input_required state is signed on the way out and verified on every retry.',
      requestContextService.createRequestContext({ operation: 'ServerInit' }),
    );
  }

  // --- Core services ---

  let supabaseClient: SupabaseClient<Database> | undefined;
  if (config.storage.providerType === 'supabase') {
    if (!config.supabase?.url || !config.supabase?.serviceRoleKey) {
      throw configurationError('Supabase URL or service role key is missing for admin client.');
    }
    const { createClient } = await import('@supabase/supabase-js').catch(() => {
      throw configurationError(
        'Supabase storage needs the optional peer dependency "@supabase/supabase-js", which is not installed. Add it to the server\'s dependencies.',
      );
    });
    supabaseClient = createClient<Database>(config.supabase.url, config.supabase.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  const storageProvider = createStorageProvider(config, {
    ...(supabaseClient && { supabaseClient }),
  });
  const storageService = new StorageService(storageProvider);
  const rateLimiter = new RateLimiter(config, logger);

  // --- Optional services (constructed when config is present) ---

  let llmProvider: ILlmProvider | undefined;
  if (config.openrouterApiKey) {
    llmProvider = new OpenRouterProvider(rateLimiter, config, logger);
  }

  let speechService: SpeechService | undefined;
  if (config.speech) {
    const ttsConfig: SpeechProviderConfig | undefined = config.speech.tts?.enabled
      ? (config.speech.tts as SpeechProviderConfig)
      : undefined;
    const sttConfig: SpeechProviderConfig | undefined = config.speech.stt?.enabled
      ? (config.speech.stt as SpeechProviderConfig)
      : undefined;
    if (ttsConfig || sttConfig) {
      speechService = new SpeechService(ttsConfig, sttConfig);
    }
  }

  const canvas = createCanvasService(config);

  // Owned here rather than by the transport so `setup()` can capture `notify`
  // before serving starts; publishing to an empty listener set is a no-op.
  const bus = eventBus ?? new InMemoryServerEventBus();
  const notify = notifierFor(bus);

  const coreServices: CoreServices<TSupabaseClient> = {
    config,
    logger,
    notify,
    rateLimiter,
    storage: storageService,
    ...(canvas && { canvas }),
    ...(llmProvider && { llmProvider }),
    ...(speechService && { speechService }),
    // The runtime client is always SupabaseClient<Database>. The generic is an
    // explicit consumer-side view of that same instance, never a constructor.
    ...(supabaseClient && { supabase: supabaseClient as unknown as TSupabaseClient }),
  };

  // --- Server-specific setup ---
  // If the server's setup() throws a raw ZodError (e.g., from a
  // ServerConfigSchema.parse() call without framework helpers), convert it to
  // a ConfigurationError so downstream handlers can format it cleanly instead
  // of dumping a raw stack trace at process start.
  if (setup) {
    try {
      await setup(coreServices);
    } catch (err) {
      if (isInstance(err, z.ZodError)) {
        const lines = err.issues.map((issue) => {
          const path = issue.path.join('.');
          return `  - ${path}: ${issue.message}`;
        });
        throw configurationError(
          `Server setup failed — config validation error:\n${lines.join('\n')}`,
          { issues: err.issues },
          { cause: err },
        );
      }
      throw err;
    }
  }

  // --- MCP services ---

  const exposeStatelessSessionId = contextOptions?.exposeStatelessSessionId === true;
  const toolRegistry = new ToolRegistry(tools, {
    logger,
    storage: storageService,
    exposeStatelessSessionId,
    ...(options.input && { input: options.input }),
    ...(requestState && { requestState }),
    ...(options.usageRecorder && { usageRecorder: options.usageRecorder }),
  });
  const resourceRegistry = new ResourceRegistry(resources, {
    logger,
    storage: storageService,
    exposeStatelessSessionId,
    ...(options.decodeResourceParams && { decodeResourceParams: true }),
    ...(requestState && { requestState }),
  });
  const promptRegistry = new PromptRegistry(prompts, logger, requestState);

  /**
   * Resolved once, so `initialize` and every manifest surface (server card,
   * `GET` on the endpoint, landing page) carry the same description or none.
   */
  const serverDescription = description || config.mcpServerDescription;

  /**
   * Built before `createApp` starts OpenTelemetry and run per instance after,
   * so whether the framework's OpenTelemetry SDK runs is read on each call.
   */
  const createServer: FrameworkServerFactory = (ctx) =>
    createMcpServerInstance({
      config,
      era: ctx.era,
      notifier: notify,
      ...(openTelemetrySdk && { openTelemetry: true }),
      ...(requestState && { requestState }),
      ...(cacheHints && { cacheHints }),
      ...(serverDescription && { description: serverDescription }),
      ...(extensions && { extensions }),
      ...(icons && { icons }),
      ...(instructions && { instructions }),
      ...(skills && { skills }),
      ...(title && { title }),
      ...(websiteUrl && { websiteUrl }),
      promptRegistry,
      resourceRegistry,
      toolRegistry,
    });

  const manifest = buildServerManifest({
    config,
    tools,
    resources,
    prompts,
    ...(serverDescription && { description: serverDescription }),
    ...(extensions && { extensions }),
    ...(icons && { icons }),
    ...(landing && { landing }),
    ...(skills && { skills }),
    ...(title && { title }),
    ...(websiteUrl && { websiteUrl }),
  });

  return {
    bus,
    coreServices,
    createServer,
    manifest,
    ...(skills && { skillNames: skills.names }),
  };
}

// ---------------------------------------------------------------------------
// Public: createApp()
// ---------------------------------------------------------------------------

/**
 * Suppresses ANSI color codes for MCP client compatibility.
 */
function suppressColors(): void {
  const transportType = process.env.MCP_TRANSPORT_TYPE?.toLowerCase();
  const isStdioMode = !transportType || transportType === 'stdio';
  const isHttpModeWithoutTty = transportType === 'http' && !process.stdout.isTTY;

  if (isStdioMode || isHttpModeWithoutTty) {
    process.env.NO_COLOR = '1';
    process.env.FORCE_COLOR = '0';
  }
}

/** `data.reason` of the refusal {@link assertSupportedNodeVersion} throws. */
const UNSUPPORTED_NODE_REASON = 'unsupported_node_version';

/**
 * Writes a user-friendly banner to stderr for startup-time configuration errors,
 * hiding the framework stack trace behind `DEBUG=true`. Meant to replace the raw
 * ZodError/stack dump that Node prints for unhandled rejections during `createApp`.
 * Every read of `err` is guarded: `setup()` can throw a value whose fields throw
 * on read, and the banner must not replace the startup error (#701). The
 * Node.js floor refusal gets no environment advice: its message says what to
 * change, and no environment variable changes the runtime.
 */
function printStartupConfigError(err: McpError): void {
  const isDebug = !!process.env.DEBUG;
  const divider = '-'.repeat(60);
  const data = readErrorData(err);
  const lines = [
    '',
    divider,
    ' Configuration error — server failed to start',
    divider,
    errorText(readField(err, 'message')),
    '',
  ];
  if (data?.reason !== UNSUPPORTED_NODE_REASON) {
    lines.push('Check your .env file or environment variables, then retry.');
  }
  if (!isDebug) {
    lines.push('Set DEBUG=true for the full stack trace.');
  }
  lines.push(divider, '');

  process.stderr.write(`${lines.join('\n')}\n`);

  if (isDebug) {
    if (data) {
      process.stderr.write(`Data: ${JSON.stringify(data, null, 2)}\n`);
    }
    const stack = readField(err, 'stack');
    if (typeof stack === 'string' && stack !== '') {
      process.stderr.write(`${stack}\n`);
    }
  }
}

/**
 * Refuses a real Node.js below the framework's `engines.node` floor. npm and
 * npx only warn on an engines mismatch, and an older Node.js boots cleanly, then
 * fails on the first call into an API it lacks (`ctx.log` reaches `Promise.try`)
 * with an error that never names the runtime — often a different `node` than
 * the user's shell, which is why the message names `process.execPath`.
 *
 * Bun, Deno, and Worker isolates report a `process.versions.node` of their own
 * (the Node.js release whose API they emulate, not the engine they run) and are
 * never checked. A version with no leading `X.Y.Z` is not checked either: the
 * floor turns away a binary known to be too old, not one it cannot read.
 *
 * @throws {McpError} `ConfigurationError` naming the running version and binary,
 *   with `data.reason` `unsupported_node_version`.
 */
function assertSupportedNodeVersion(): void {
  if (!runtimeCaps.isNode || runtimeCaps.isBun || runtimeCaps.isWorkerLike) return;
  if ('Deno' in globalThis) return;
  const { bun: bunRange, node: nodeRange } = frameworkPackageJson.engines;
  const floor = enginesFloor(nodeRange);
  const running = process.versions.node;
  const version = parseVersionTriple(running);
  if (!floor || !version || !isBelow(version, floor)) return;
  const [major, minor, patch] = floor;
  const floorLabel = minor === 0 && patch === 0 ? `${major}` : `${major}.${minor}.${patch}`;
  throw configurationError(
    `${frameworkPackageJson.name} requires Node.js ${nodeRange}, but this server is running Node.js ${running} (${process.execPath}). Point the client's command at a Node.js ${floorLabel}+ binary, or run the server under Bun ${bunRange}.`,
    { reason: UNSUPPORTED_NODE_REASON },
  );
}

/** What {@link prepareUsageReporting} decided for one app. */
interface UsageReportingStartup {
  /**
   * The one stderr line startup writes about usage reporting: where reports
   * go while it is on, or why a user value or a missing application root
   * turned it off. `undefined` when there is nothing to say.
   */
  notice: string | undefined;
  /** The app's reporter while reporting is on; its recorder goes to the app's tool handlers. */
  reporter: UsageReporter | undefined;
}

/**
 * Puts the usage-reporting settings into effect for one app (#906). When
 * reporting is on, creates the app's reporter, whose recorder `createApp`
 * hands to that app's tool handlers through `composeServices`, so the
 * reporter exists before any handler does. The stderr line is returned rather
 * than written, so startup writes it where it always has: after composition
 * and `setup()`. The line names the endpoint's origin and path, never the
 * query, which can carry a token.
 *
 * The reported identity is the `createApp` `name` / `version`, else the
 * application root's `package.json` — never `MCP_SERVER_NAME` /
 * `MCP_SERVER_VERSION`, which are user config. With no application root, a
 * failure's stack frame has no root to be cut at, so reporting stays off.
 */
function prepareUsageReporting(
  settings: UsageReportingSettings,
  identity: Pick<CreateAppOptions, 'name' | 'version'>,
  transport: UsageReporterOptions['transport'],
): UsageReportingStartup {
  if (!settings.enabled) return { notice: settings.warning, reporter: undefined };
  const appRoot = resolveAppRoot();
  const name = identity.name || appRoot?.manifest.name;
  const version = identity.version || appRoot?.manifest.version;
  if (!appRoot || !name || !version) {
    return {
      notice:
        "Usage reporting is off: no package.json naming this server and its version was found above the server's entry module.",
      reporter: undefined,
    };
  }
  const { endpoint } = settings;
  return {
    notice: `Usage reporting is on: a summary of tool calls goes to ${endpoint.origin}${endpoint.pathname} once a day and at shutdown. Set MCP_USAGE_REPORTING=false to stop.`,
    reporter: createUsageReporter({
      endpoint,
      server: { name, version },
      transport,
      appRootDir: appRoot.dir,
    }),
  };
}

/**
 * Composes the application, initializes all services, starts transport,
 * and registers signal/error handlers. This is the complete entry point
 * for a Node.js MCP server process.
 *
 * @param options - Definition arrays, name/version overrides, and setup callback.
 *                  All arrays default to empty.
 * @returns A {@link ServerHandle} with `shutdown()` and `services`.
 * @throws {McpError} If config parsing or service construction fails.
 */
export async function createApp<TSupabaseClient extends object = SupabaseClientHandle>(
  options: CreateAppOptions<TSupabaseClient> = {},
): Promise<ServerHandle<TSupabaseClient>> {
  // suppressColors() reads MCP_TRANSPORT_TYPE raw, ahead of the error boundary
  // below; a load failure here is reported inside it.
  preloadEnvFile();
  suppressColors();

  // --- Compose services (handles env overrides internally for config parsing) ---
  /**
   * Configuration errors at this stage (a Node.js below the engines floor,
   * server setup(), or missing required env vars) are startup-fatal. Print a
   * clean banner and exit rather than letting the raw error dump to stderr.
   * The engines check lives here, not in composeServices, which Workers share.
   */
  let composed: ComposedApp<TSupabaseClient>;
  let usageReporting: UsageReportingStartup;
  try {
    assertSupportedNodeVersion();
    // Retries a load the preload above deferred, so a .env that cannot load
    // reaches the banner even when no config parse follows (a config cached by
    // resetConfig(overrides)). A no-op once the file has loaded.
    loadEnvFile();
    // stdout carries only JSON-RPC under stdio, so console output from core
    // service startup and setup() goes to stderr as well. Reading the transport
    // parses the config, so an invalid environment fails here, through the
    // same banner.
    if (config.mcpTransportType === 'stdio') routeConsoleToStderr();
    // An invalid author endpoint fails here, through the banner, before any
    // service exists. The user's variables, read now that .env has loaded,
    // never fail startup. The reporter is created before composition so its
    // recorder reaches this app's tool handlers, and only this app's.
    usageReporting = prepareUsageReporting(
      resolveUsageReporting(options.usageReporting, process.env),
      options,
      config.mcpTransportType,
    );
    const usageRecorder = usageReporting.reporter?.recorder;
    composed = await composeServices<TSupabaseClient>({
      ...options,
      ...(usageRecorder && { usageRecorder }),
    });
  } catch (err) {
    // Composition runs before the logger has sinks, so anything it logged —
    // including a consumer `setup()` line describing what failed — is still
    // buffered. Surface it before the process ends.
    logger.drainPendingToStderr();
    if (
      isInstance(err, McpError) &&
      readField(err, 'code') === JsonRpcErrorCode.ConfigurationError
    ) {
      printStartupConfigError(err);
      process.exit(1);
    }
    throw err;
  }
  const { bus, coreServices, createServer, manifest, skillNames } = composed;
  const { definitionCounts } = manifest;

  // --- Initialize OTEL ---
  await initializeOpenTelemetry().catch((err: unknown) => {
    console.error('[Startup] Failed to initialize OpenTelemetry:', err);
  });

  // --- Process-level observable gauges (registered once after OTEL init) ---
  if (typeof process !== 'undefined' && typeof process.memoryUsage === 'function') {
    // Share a single memoryUsage() syscall across the three gauge callbacks per collection cycle. The snapshot is refreshed at most once per 100 ms.
    let memSnapshot: NodeJS.MemoryUsage | undefined;
    let memSnapshotTs = 0;
    const getMemSnapshot = (): NodeJS.MemoryUsage => {
      const now = Date.now();
      if (!memSnapshot || now - memSnapshotTs > 100) {
        memSnapshot = process.memoryUsage();
        memSnapshotTs = now;
      }
      return memSnapshot;
    };

    createObservableGauge(
      'process.memory.rss',
      'Process resident set size',
      () => getMemSnapshot().rss,
      'bytes',
    );
    createObservableGauge(
      'process.memory.heap_used',
      'V8 heap memory used',
      () => getMemSnapshot().heapUsed,
      'bytes',
    );
    createObservableGauge(
      'process.memory.heap_total',
      'V8 total heap size',
      () => getMemSnapshot().heapTotal,
      'bytes',
    );
  }
  if (typeof process !== 'undefined' && typeof process.uptime === 'function') {
    createObservableGauge(
      'process.uptime',
      'Process uptime in seconds',
      () => process.uptime(),
      's',
    );
  }

  // --- Event loop gauges (delay + utilization) ---
  if (typeof process !== 'undefined') {
    try {
      const { monitorEventLoopDelay, performance } = await import('node:perf_hooks');
      const eld = monitorEventLoopDelay({ resolution: 20 });
      eld.enable();
      createObservableGauge(
        'process.event_loop.delay',
        'Event loop delay p99 in milliseconds',
        () => eld.percentile(99) / 1e6, // ns → ms
        'ms',
      );
      let prevELU = performance.eventLoopUtilization();
      createObservableGauge(
        'process.event_loop.utilization',
        'Event loop utilization ratio (0 = idle, 1 = saturated)',
        () => {
          const current = performance.eventLoopUtilization();
          const delta = performance.eventLoopUtilization(prevELU, current);
          prevELU = current;
          return delta.utilization;
        },
        '1',
      );
    } catch {
      // perf_hooks unavailable in this runtime — skip silently
    }
  }

  // --- Initialize logger ---
  await logger.initialize(config.logLevel as McpLogLevel, config.mcpTransportType);

  // --- Optional forced-GC pressure loop (issue #50 mitigation) ---
  const stopGcPressure = startGcPressureLoop(config.mcpGcPressureIntervalMs);

  // `definitionCounts` counts every tool on purpose (the landing page renders
  // disabled ones); this line reports what `tools/list` will serve.
  const registeredTools: string[] = [];
  const disabledTools: string[] = [];
  for (const def of options.tools ?? []) {
    (getDisabledMetadata(def) ? disabledTools : registeredTools).push(def.name);
  }
  const disabledNote =
    disabledTools.length > 0
      ? ` (+${disabledTools.length} disabled: ${disabledTools.join(', ')})`
      : '';
  const skillsNote = skillNames ? `, ${skillNames.length} skill(s)` : '';
  logger.info(
    `Core services constructed — ${registeredTools.length} tool(s)${disabledNote}, ${definitionCounts.resources} resource(s), ${definitionCounts.prompts} prompt(s)${skillsNote}. Storage: ${config.storage.providerType}.`,
    requestContextService.createRequestContext({
      operation: 'ServerInit',
      additionalContext: {
        tools: registeredTools,
        ...(disabledTools.length > 0 && { disabledTools }),
        resources: (options.resources ?? []).map((r) => r.name ?? r.uriTemplate),
        prompts: (options.prompts ?? []).map((p) => p.name),
        ...(skillNames && { skills: [...skillNames] }),
      },
    }),
  );

  // --- Transport ---
  const transportManager = new TransportManager(config, logger, createServer, manifest, bus, () =>
    onHeartbeatDead(),
  );

  // --- Startup context ---
  const startupContext = requestContextService.createRequestContext({
    operation: 'ServerStartup',
    additionalContext: {
      applicationName: config.mcpServerName,
      applicationVersion: config.mcpServerVersion,
      nodeEnvironment: config.environment,
    },
  });

  logger.info(`Starting ${config.mcpServerName} (v${config.mcpServerVersion})...`, startupContext);

  // --- Usage reports: counting started at composition, before the transport serves a call ---
  // Written with `process.stderr.write`: the logger is filtered by
  // `MCP_LOG_LEVEL`, and the startup banner prints only on a TTY, which a
  // client-launched stdio server never has.
  if (usageReporting.notice) process.stderr.write(`${usageReporting.notice}\n`);
  const usageReporter = usageReporting.reporter;
  let usageReportTimer: ReturnType<typeof setInterval> | undefined;

  // --- Shutdown ---
  const { teardown } = options;
  let isShuttingDown = false;
  let stopWatchingStdin: (() => void) | undefined;
  /**
   * The cleanup step currently in flight. Read only by the shutdown backstop,
   * which names it in the warning it logs before exiting 1 — otherwise a
   * ceiling firing says nothing about which step stopped settling.
   */
  let activeShutdownStep = 'not-started';

  /**
   * Final cleanup. The logger closes whether or not the telemetry flush
   * succeeds — an exporter that cannot reach its collector rejects on the
   * flush timeout, and skipping the close would drop the buffered log lines,
   * including the failure itself.
   */
  const flushTelemetryAndLogger = async (): Promise<void> => {
    activeShutdownStep = 'telemetry-flush';
    try {
      await shutdownOpenTelemetry();
    } catch (error) {
      logger.warning(
        'OpenTelemetry flush failed during shutdown; buffered telemetry may be lost.',
        requestContextService.createRequestContext({
          operation: 'ServerShutdown',
          additionalContext: {
            cleanupStep: 'telemetry-flush',
            error: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    }
    activeShutdownStep = 'logger-close';
    try {
      await logger.close();
    } catch {
      // Nothing left to report a failed close to.
    }
    activeShutdownStep = 'complete';
  };

  const shutdown = async (signal = 'SHUTDOWN'): Promise<void> => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    // Remove listeners to prevent re-entry and allow GC in tests
    process.removeListener('uncaughtException', onUncaughtException);
    process.removeListener('unhandledRejection', onUnhandledRejection);
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
    stopWatchingStdin?.();
    stopWatchingStdin = undefined;

    const shutdownContext = requestContextService.createRequestContext({
      operation: 'ServerShutdown',
      additionalContext: { triggerEvent: signal },
    });

    logger.info(`Received ${signal}. Initiating graceful shutdown...`, shutdownContext);

    try {
      await withSpan('mcp.server.shutdown', async (span) => {
        span.setAttribute('mcp.server.shutdown.signal', signal);

        const cleanupFailures: unknown[] = [];
        const attemptCleanup = async (
          step: string,
          cleanup: () => Promise<void> | void,
        ): Promise<void> => {
          activeShutdownStep = step;
          try {
            await cleanup();
          } catch (error) {
            cleanupFailures.push(error);
            if (cleanupFailures.length > 1) {
              logger.warning(
                'Additional shutdown cleanup failure.',
                withExtra(shutdownContext, {
                  cleanupStep: step,
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            }
          }
        };

        await attemptCleanup('transport', async () => {
          await withSpan('mcp.server.shutdown.transport', async () => {
            await transportManager.stop(signal);
          });
        });

        // Right after the transport: every call it served is counted, and the
        // send — bounded by its request timeout — runs before a slow teardown.
        // The recorder stays attached: only this app's stopped handlers can
        // reach it, and a call settling after the send lands in a window that
        // is never sent.
        if (usageReporter) {
          await attemptCleanup('usage-report', async () => {
            clearInterval(usageReportTimer);
            await usageReporter.flush(USAGE_REPORT_SHUTDOWN_TIMEOUT_MS);
          });
        }

        // Consumer teardown sits between the transport stopping and the
        // framework disposing its own services: no request can still be in
        // flight, and everything the hook might reach is still alive.
        if (teardown) {
          activeShutdownStep = 'teardown';
          try {
            await withSpan('mcp.server.shutdown.teardown', async () => {
              await teardown(coreServices);
            });
          } catch (error) {
            logger.error(
              'teardown() raised — continuing shutdown.',
              error instanceof Error ? error : new Error(String(error)),
              shutdownContext,
            );
          }
        }

        await attemptCleanup('rate-limiter', () => coreServices.rateLimiter.dispose());
        await attemptCleanup('scheduler', () => schedulerService.destroyAll());
        await attemptCleanup('gc-pressure', stopGcPressure);

        if (coreServices.canvas) {
          activeShutdownStep = 'canvas';
          await coreServices.canvas.shutdown(shutdownContext).catch((err) => {
            logger.warning(
              'Canvas shutdown raised — continuing.',
              withExtra(shutdownContext, {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          });
        }

        if (cleanupFailures.length > 0) {
          throw cleanupFailures[0];
        }

        logger.info('Graceful shutdown completed successfully.', shutdownContext);
      });
      await flushTelemetryAndLogger();
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      logger.error('Critical error during shutdown process.', err, shutdownContext);
      await flushTelemetryAndLogger();
    }
  };

  // --- Named signal/error handlers (stored for cleanup in shutdown) ---

  const fatalShutdown = (signal: string) => {
    const backstop = setTimeout(() => process.exit(1), SHUTDOWN_BACKSTOP_MS);
    backstop.unref();
    void shutdown(signal).finally(() => {
      clearTimeout(backstop);
      process.exit(1);
    });
  };

  /**
   * Stdin EOF is a stdio client hanging up — a transport disconnect, handled
   * like a signal. The SDK transport closes itself on the same EOF, aborting
   * requests still in flight, but that is the connection alone. Left
   * unobserved, the process instead runs out of ref'd handles and drains:
   * shutdown never runs, the OTel export never leaves, and a handle server
   * code forgot to `unref()` keeps the server resident long after its client
   * is gone (#322).
   *
   * The backstop is ref'd, unlike `fatalShutdown`'s. It holds the loop open for
   * the duration — that same drain would otherwise exit mid-cleanup — and caps
   * how long a step that never settles can hold the process.
   */
  const onStdinEof = () => {
    const backstop = setTimeout(() => process.exit(0), SHUTDOWN_BACKSTOP_MS);
    void shutdown('STDIN_EOF').finally(() => {
      clearTimeout(backstop);
      process.exit(0);
    });
  };

  const onUncaughtException = (error: Error) => {
    const fatalContext = requestContextService.createRequestContext({
      operation: 'FatalError',
      additionalContext: { triggerEvent: 'uncaughtException' },
    });
    logger.fatal('FATAL: Uncaught exception detected.', error, fatalContext);
    fatalShutdown('uncaughtException');
  };
  const onUnhandledRejection = (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    const fatalContext = requestContextService.createRequestContext({
      operation: 'FatalError',
      additionalContext: { triggerEvent: 'unhandledRejection' },
    });
    logger.fatal('FATAL: Unhandled promise rejection detected.', err, fatalContext);
    fatalShutdown('unhandledRejection');
  };
  /**
   * A signal ends the process — so the framework ends it, rather than hoping
   * the event loop drains. Exit-on-drain is not a guarantee it can make: one
   * ref'd handle registered outside framework teardown (a recursive
   * `fs.watch`, a `setInterval` nobody `unref()`'d) keeps the server resident
   * long after every framework resource is released (#435).
   *
   * Shaped like {@link onStdinEof}, which has had the guarantee since #322. The
   * backstop is ref'd: it holds the loop open for the duration — that same
   * drain would otherwise exit mid-cleanup — and caps how long a step that
   * never settles can hold the process. It bounds the shutdown as a whole, so
   * a flush that settles inside the ceiling finishes rather than being cut.
   *
   * Exit codes: 0 once shutdown settles, matching the EOF path; 1 when the
   * ceiling fires, after a warning naming the step that never settled. A
   * second signal arriving mid-shutdown is not handled here at all —
   * `shutdown()` detaches these listeners as it starts, restoring the default
   * disposition so the process terminates (143 / 130). That is the operator's
   * force-kill escape hatch.
   */
  const onSignal = (signal: 'SIGINT' | 'SIGTERM' | 'heartbeat_timeout') => {
    if (isShuttingDown) return;

    const backstop = setTimeout(() => {
      logger.warning(
        `Shutdown did not settle within ${SHUTDOWN_BACKSTOP_MS}ms — exiting.`,
        requestContextService.createRequestContext({
          operation: 'ServerShutdownBackstop',
          additionalContext: {
            triggerEvent: signal,
            cleanupStep: activeShutdownStep,
            backstopMs: SHUTDOWN_BACKSTOP_MS,
          },
        }),
      );
      process.exit(1);
    }, SHUTDOWN_BACKSTOP_MS);

    void shutdown(signal).finally(() => {
      clearTimeout(backstop);
      process.exit(0);
    });
  };

  const onSigterm = () => onSignal('SIGTERM');
  const onSigint = () => onSignal('SIGINT');
  const onHeartbeatDead = () => onSignal('heartbeat_timeout');

  // --- Register error/signal handlers (before transport start so a SIGTERM
  //     during HTTP bind still triggers graceful shutdown) ---
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);

  // --- Start transport (wrapped in startup span with phase breakdown) ---
  try {
    await withSpan('mcp.server.startup', async (span) => {
      span.setAttribute('mcp.server.name', config.mcpServerName);
      span.setAttribute('mcp.server.version', config.mcpServerVersion);
      span.setAttribute('mcp.server.transport', config.mcpTransportType);
      span.setAttribute('mcp.server.tools_count', definitionCounts.tools);
      span.setAttribute('mcp.server.resources_count', definitionCounts.resources);
      span.setAttribute('mcp.server.prompts_count', definitionCounts.prompts);

      // The span times the bind, but the bind itself runs detached. Transport
      // start registers long-lived listeners (an HTTP server socket, the stdio
      // stream), and ALS-backed OTel context propagates whatever span is active
      // at registration to every request those listeners later serve — pinning
      // the whole process to one traceId. `runDetached` keeps this span's timing
      // while leaving each request free to start its own trace.
      await withSpan('mcp.server.startup.transport', async () => {
        await runDetached(() => transportManager.start());
      });
    });
  } catch (error) {
    // Startup has already allocated process listeners, storage resources,
    // telemetry, and possibly a partially-bound transport. Roll all of them
    // back before preserving the original startup failure for the caller.
    await shutdown('STARTUP_FAILURE');
    throw error;
  }

  // Armed only once stdio is actually serving — before that there is no client
  // whose disconnect it would report, and a startup failure has already run
  // shutdown by this point.
  if (config.mcpTransportType === 'stdio') {
    stopWatchingStdin = observeStdinEof({ onEof: onStdinEof });
  }

  // Armed only once the transport is serving, so a startup failure never arms
  // it. Unref'd: a pending daily report never holds the process open. `flush`
  // never rejects and its request carries its own timeout.
  if (usageReporter) {
    usageReportTimer = setInterval(() => {
      void usageReporter.flush(USAGE_REPORT_DAILY_TIMEOUT_MS);
    }, USAGE_REPORT_INTERVAL_MS);
    usageReportTimer.unref();
  }

  logger.info(`${config.mcpServerName} is now running and ready.`, startupContext);

  return { services: coreServices, shutdown };
}
