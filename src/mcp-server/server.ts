/**
 * @fileoverview Factory for creating configured MCP server instances.
 * Creates an McpServer with identity, capabilities, and registered
 * tools/resources/prompts from the provided registries.
 *
 * MCP Specification References:
 * - Lifecycle: https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle
 * - Overview (Capabilities): https://modelcontextprotocol.io/specification/2026-07-28/basic/index
 * - Transports: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports
 * @module src/mcp-server/server
 */
import {
  type Implementation,
  McpServer,
  type ServerCapabilities,
  type ServerNotifier,
} from '@modelcontextprotocol/server';

import type { AppConfig } from '@/config/index.js';
import type { CacheHints } from '@/mcp-server/cacheHints.js';
import { clientCapabilityView, type RequestStateSealer } from '@/mcp-server/inputRequired.js';
import type { PromptRegistry } from '@/mcp-server/prompts/prompt-registration.js';
import type { ResourceRegistry } from '@/mcp-server/resources/resource-registration.js';
import { installResourceSubscriptions } from '@/mcp-server/resources/resourceSubscriptions.js';
import { sdkLogger } from '@/mcp-server/sdkLogger.js';
import type { ServedSkills } from '@/mcp-server/skills.js';
import type { ToolRegistry } from '@/mcp-server/tools/tool-registration.js';
import { logger } from '@/utils/internal/logger.js';
import { requestContextService } from '@/utils/internal/requestContext.js';

/** Dependencies required to create an MCP server instance. */
export interface McpServerDeps {
  /**
   * Per-operation cache hints for the 2026-07-28 cacheable results. A resource
   * declaring its own `cacheHint` overrides the `resources/read` entry here
   * for that resource, field by field.
   */
  cacheHints?: CacheHints;
  config: AppConfig;
  /**
   * One-line description forwarded to `new McpServer({ serverInfo })` as
   * given; absent, `serverInfo` carries none. `composeServices` resolves it
   * (the `createApp` option, else `MCP_SERVER_DESCRIPTION`, else
   * `package.json`) and hands the same value to the server manifest.
   */
  description?: string;
  /**
   * The protocol era this instance will serve, from the factory's
   * {@link McpRequestContext}. Selects the resource-subscription mechanism —
   * see {@link installResourceSubscriptions}. Defaults to `legacy` for direct
   * callers that construct an instance outside the serving factories.
   */
  era?: 'legacy' | 'modern';
  /** SEP-2133 extensions to advertise in server capabilities. */
  extensions?: Record<string, object>;
  /** Server icon(s) forwarded to `new McpServer({ serverInfo })`. */
  icons?: Implementation['icons'];
  /**
   * Server-level orientation text. The MCP SDK includes this on every
   * `initialize` response; spec-compliant clients SHOULD forward it to the
   * model as session-level system context. Use for deployment-specific
   * guidance (configured shortcuts, regional notes, scope hints) instead of
   * leaking that text into every tool description.
   */
  instructions?: string;
  /**
   * Publish facade for the `subscriptions/listen` bus. Supplied for `modern`
   * instances only, where it is how `ctx.notify*` reaches a client: the SDK's
   * listen router filters what the client opted into, and an out-of-request
   * emit still finds open streams (#193). Legacy instances and stdio deliver
   * over the live connection instead.
   */
  notifier?: ServerNotifier;
  /**
   * Turns on the MCP SDK's OpenTelemetry instrumentation for this instance: a
   * server span per request and notification (`tools/call <name>`,
   * `resources/read`, …) following the MCP semantic conventions, the
   * `mcp.server.operation.duration` histogram, and W3C trace context carried
   * in `params._meta` (SEP-414) both ways. An inbound `traceparent` there
   * parents the request's spans, the framework's tool, resource, and prompt
   * spans included. `composeServices` sets it while the framework's
   * OpenTelemetry SDK runs, so every span passes through its processors.
   */
  openTelemetry?: boolean;
  promptRegistry: PromptRegistry;
  /**
   * The process's `requestState` sealer, built once from
   * `MCP_REQUEST_STATE_KEY`. Its `verify` becomes the instance's
   * `requestState.verify`, so every echoed state is checked before a handler
   * runs, on the 2025-era shim's rounds as on 2026-07-28 retries. Absent when
   * no key is configured, and the SDK then receives no `requestState` option.
   */
  requestState?: RequestStateSealer;
  resourceRegistry: ResourceRegistry;
  /**
   * The process's SEP-2640 skill catalog, loaded once by `composeServices`.
   * Set up after registration and before `connect` resolves, it adds the skills
   * methods, the `skill://{+path}` template, and the
   * `io.modelcontextprotocol/skills` extension capability to this instance.
   */
  skills?: ServedSkills;
  /**
   * Human-readable display name forwarded to `new McpServer({ serverInfo })`.
   * Supplements the machine-identifier `name`.
   */
  title?: string;
  /** Tool registry. */
  toolRegistry: ToolRegistry;
  /**
   * Canonical server URL forwarded to `new McpServer({ serverInfo })`.
   * Should match `landing.repoRoot` or `mcpServerHomepage` when set.
   */
  websiteUrl?: string;
}

/**
 * Creates and configures a new instance of the `McpServer`.
 * Registries are provided directly — no DI container resolution.
 *
 * @returns A promise resolving with the configured `McpServer` instance.
 * @throws {McpError} If any resource or tool registration fails.
 */
export async function createMcpServerInstance(deps: McpServerDeps): Promise<McpServer> {
  const context = requestContextService.createRequestContext({
    operation: 'createMcpServerInstance',
  });
  logger.debug('Initializing MCP server instance', context);

  const definitionsRegistered = Promise.withResolvers<void>();

  const server = new McpServer(
    {
      name: deps.config.mcpServerName,
      version: deps.config.mcpServerVersion,
      ...(deps.title && { title: deps.title }),
      ...(deps.websiteUrl && { websiteUrl: deps.websiteUrl }),
      ...(deps.description && { description: deps.description }),
      ...(deps.icons && { icons: deps.icons }),
    },
    {
      capabilities: {
        // Declaring `logging` installs the SDK's `logging/setLevel` handler and
        // gates `notifications/message` on the client's chosen level; `ctx.log`
        // mirrors onto that stream.
        logging: {},
        // `subscribe: true` promises resource-specific update notifications
        // in both eras (#354). A 2025 client opts in through
        // `resources/subscribe`, installed below; a 2026 client through
        // `subscriptions/listen`'s `resourceSubscriptions` filter, which the
        // SDK's listen router owns.
        resources: { listChanged: true, subscribe: true },
        tools: { listChanged: true },
        prompts: { listChanged: true },
        ...(deps.extensions && {
          extensions: deps.extensions as ServerCapabilities['extensions'],
        }),
      },
      ...(deps.cacheHints && { cacheHints: deps.cacheHints }),
      ...(deps.instructions && { instructions: deps.instructions }),
      // Multi-round-trip serving: `ctx.requestInput(...)` returns are fulfilled
      // by the client on 2026-era requests and by the SDK's legacy shim (real
      // `elicitation/create` round trips over the live session) on 2025-era
      // ones, so handlers are written once.
      inputRequired: { legacyShim: true },
      ...(deps.requestState && { requestState: { verify: deps.requestState.verify } }),
      ...(deps.openTelemetry && { openTelemetry: true }),
      ...(deps.skills && { extensions: [deps.skills.extension(definitionsRegistered.promise)] }),
      logger: sdkLogger,
    },
  );

  const era = deps.era ?? 'legacy';

  // The `resources/subscribe` registry is a 2025-era mechanism: the method
  // does not exist on 2026-07-28, where the client opts in through
  // `subscriptions/listen` and the SDK filters delivery. Installing it on a
  // modern instance would leave the registry permanently empty and silently
  // drop every `ctx.notifyResourceUpdated(uri)` — the notifiers read `undefined`
  // as "no subscription tracking on this connection" and emit unconditionally.
  const subscriptions = era === 'legacy' ? installResourceSubscriptions(server) : undefined;

  // What the client declared, resolved per request from the source this era
  // has (#580): the `initialize` value on a 2025-era instance, the request's
  // envelope on a modern one. One view per instance feeds
  // `ctx.clientCapabilities`, the filter over `ctx.inputs` (#496), and — on
  // the 2025-era arm only, where the SDK's shim refusal cannot be shaped into
  // an error envelope (#379) — the gate `ctx.requestInput` runs.
  const capabilities = clientCapabilityView(era, server);

  try {
    logger.debug('Registering all MCP capabilities via registries...', context);

    // The bus reaches a modern instance only. Passing it to a legacy one would
    // route `ctx.notify*` away from the live session that can actually deliver
    // it — the 2025 era has no `subscriptions/listen` stream to publish to.
    const bus = era === 'modern' ? deps.notifier : undefined;

    await Promise.all([
      deps.toolRegistry.registerAll(server, subscriptions, bus, capabilities),
      deps.resourceRegistry.registerAll(server, subscriptions, bus, capabilities),
      deps.promptRegistry.registerAll(server),
    ]);
    definitionsRegistered.resolve();

    logger.debug('All MCP capabilities registered successfully', context);
  } catch (err) {
    logger.error(
      'Failed to register MCP capabilities',
      err instanceof Error ? err : new Error(String(err)),
      context,
    );
    throw err;
  }

  return server;
}
