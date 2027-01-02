/**
 * @fileoverview Server manifest — the single source of truth consumed by the
 * HTTP transport's three surfaces: the bespoke `/mcp` status JSON, the
 * SEP-1649 Server Card at `/.well-known/mcp.json`, and the HTML landing page
 * at `/`. `buildServerManifest()` is a pure function: feed it config + the
 * definition arrays that were already passed to `createApp()` and it produces
 * everything the surfaces need to render without re-reading registries or
 * inspecting Zod schemas a second time.
 *
 * Landing-page content limits (tagline/logo/links/repoRoot shape) are
 * enforced at build time here and surfaced through the definition linter —
 * surprising input fails loudly at startup instead of quietly at render.
 * @module src/core/serverManifest
 */

import { type Implementation, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';

import type { ZodObject, ZodRawShape } from 'zod';
import { toJSONSchema } from 'zod/v4/core';

import type { AppConfig } from '@/config/index.js';
import { FRAMEWORK_NAME, FRAMEWORK_VERSION } from '@/config/index.js';
import type { AnyPromptDefinition } from '@/mcp-server/prompts/utils/promptDefinition.js';
import type { AnyResourceDefinition } from '@/mcp-server/resources/utils/resourceDefinition.js';
import type { ServedSkills } from '@/mcp-server/skills.js';
import type { AnyToolDef } from '@/mcp-server/tools/tool-registration.js';
import {
  type DisabledMetadata,
  getDisabledMetadata,
} from '@/mcp-server/tools/utils/disabled-tool.js';
import { scanHeaderDesignations } from '@/mcp-server/tools/utils/headerParam.js';
import { inputVariants, isOptionalField } from '@/mcp-server/tools/utils/schemaShape.js';
import type { AnyToolDefinition } from '@/mcp-server/tools/utils/toolDefinition.js';
import { effectiveOutputSchema } from '@/mcp-server/tools/utils/toolOutputSchema.js';
import {
  MODERN_PROTOCOL_REVISION,
  type ResolvedSessionMode,
  resolveSessionMode,
} from '@/mcp-server/types.js';
import { configurationError } from '@/types-global/errors.js';

// ---------------------------------------------------------------------------
// Public config surface (accepted by createApp({ landing }))
// ---------------------------------------------------------------------------

/** Entry in `landing.links` — rendered in the footer link cluster. */
export interface LandingLink {
  /** When true, opens with `target="_blank" rel="noopener noreferrer"`. */
  external?: boolean;
  /** Absolute URL or same-origin path. */
  href: string;
  /** Visible label. */
  label: string;
}

/** Entry in `landing.related`: another server a visitor could pair with this one. */
export interface LandingRelatedServer {
  /** What it covers, in a few words. */
  description?: string;
  /** Absolute `http(s)` URL. */
  href: string;
  name: string;
}

/** Who makes the server, for `landing.publisher`. */
export interface LandingPublisher {
  /** GitHub username, without the `@`. Shown after the name and linked. */
  github?: string;
  /** The publisher's own site, an absolute `http(s)` URL. */
  href: string;
  name: string;
  /** A page that lists the publisher's servers, an absolute `http(s)` URL. */
  serversHref?: string;
}

/**
 * Tab IDs for the landing page's connect panel; each has a derived snippet an
 * operator can override. Order here is the render order, and the first tab is
 * the one selected on load: named clients, then the shapes any other client
 * takes (`http`, `stdio`), then `curl`.
 */
export const CONNECT_SNIPPET_TABS = [
  'claude',
  'claude-app',
  'codex',
  'vscode',
  'antigravity',
  'gemini-app',
  'http',
  'stdio',
  'curl',
] as const;
export type ConnectSnippetTab = (typeof CONNECT_SNIPPET_TABS)[number];

/** Consumer-supplied landing page configuration. */
export interface LandingConfig {
  /**
   * When true (default), the footer says what the framework is and how to start
   * a server with it, and a `generator` meta tag names it.
   */
  attribution?: boolean;
  /**
   * Full URL to the changelog. Defaults to `${repoRoot}/blob/main/CHANGELOG.md`
   * when `repoRoot` is known. Override for projects with a non-standard location.
   */
  changelogUrl?: string;
  /**
   * Per-tab override for the connect panel's snippets. When a tab's value is
   * set, the renderer uses it verbatim, skips derivation for that tab, and
   * drops the tab's one-click install link, which would install the derived
   * shape; unset tabs fall back to the derived default. Use to express client
   * shapes the derivation doesn't produce (custom `env` merging, Docker /
   * in-process launchers, alternate commands). Shown to unauthenticated
   * callers too, so keep private values out.
   *
   * @example
   * ```ts
   * connectSnippets: {
   *   stdio: JSON.stringify({
   *     mcpServers: {
   *       'my-server': {
   *         command: 'docker',
   *         args: ['run', '-i', '--rm', '-e', 'MY_KEY', 'my/image'],
   *         env: { MY_KEY: 'your-key' },
   *       },
   *     },
   *   }, null, 2),
   * }
   * ```
   */
  connectSnippets?: Partial<Record<ConnectSnippetTab, string>>;
  /** Default: true when HTTP transport is active. */
  enabled?: boolean;
  /**
   * Example env vars to surface in the `stdio` connect snippet, the one tab
   * whose client starts the server process. Left out on a server with no npm
   * link, where that tab bridges to this instance instead. Values are
   * placeholders shown to the user; never put real secrets here — the config
   * renders verbatim in the page HTML, for unauthenticated callers too. Max 12
   * entries.
   *
   * @example
   * ```ts
   * envExample: {
   *   MAILCHIMP_API_KEY: 'your-api-key',
   *   MAILCHIMP_SERVER_PREFIX: 'us1',
   * }
   * ```
   */
  envExample?: Record<string, string>;
  /** Footer link cluster. Max 6 entries. */
  links?: LandingLink[];
  /** Data URI (`data:image/...`) or same-origin path. ≤24KB when data URI. */
  logo?: string;
  /**
   * Who makes the server: a bar across the top of the page and a line in the
   * footer. Unset, the page names no one and has no bar.
   */
  publisher?: LandingPublisher;
  /** Servers listed in the footer as going well with this one. Max 4 entries. */
  related?: LandingRelatedServer[];
  /**
   * Canonical GitHub repository root, e.g. `https://github.com/owner/repo`.
   * Unlocks per-definition "View source" links, the version's release link, the
   * repository, changelog, and issues links, and GitHub's card for the repository
   * as the image a shared link previews with.
   * Auto-derived from `mcpServerHomepage` when that URL matches the pattern.
   */
  repoRoot?: string;
  /**
   * Gate the landing page inventory (every tool, resource, prompt, and
   * extension, and any count of them) behind authentication. When true,
   * unauthenticated callers see what the server is and how to connect, with
   * the inventory left out.
   *
   * Defaults to `true` when `MCP_AUTH_MODE` is `jwt` or `oauth`, and `false`
   * when auth is `none` — an auth-gated server shouldn't disclose more through
   * the marketing surface than through `GET /mcp` (which already hides
   * metadata when auth is enabled). Set to `false` explicitly to serve the
   * full inventory on an authenticated deployment (public catalog), or `true`
   * to force the reduced body even without auth.
   */
  requireAuth?: boolean;
  /** One-line tagline under the server name. ≤120 chars. */
  tagline?: string;
  /**
   * Brand accent, any CSS color. Its hue and chroma tint the whole page in light
   * and dark; each tone sets its own lightness, so text stays readable on any accent.
   */
  theme?: { accent?: string };
}

// ---------------------------------------------------------------------------
// Content limits (enforced by the linter)
// ---------------------------------------------------------------------------

/** Max tagline length. Longer strings crowd the page header. */
export const LANDING_MAX_TAGLINE_LENGTH = 120;
/** Max logo size when supplied as a data URI (bytes). */
export const LANDING_MAX_LOGO_BYTES = 24 * 1024;
/** Max footer link count. Beyond this the cluster wraps unreadably. */
export const LANDING_MAX_LINKS = 6;
/** Max `related` entries. Beyond this the list outgrows the column beside it. */
export const LANDING_MAX_RELATED = 4;
/** Max `envExample` entries. Beyond this the connect panel grows awkwardly tall. */
export const LANDING_MAX_ENV_EXAMPLE = 12;
/** `repoRoot` must match `https://github.com/{owner}/{repo}` with no trailing path. */
export const GITHUB_REPO_ROOT_PATTERN = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s?#]+?)\/?$/;
/** `landing.theme.accent` when the server sets none. */
export const DEFAULT_LANDING_ACCENT = '#0e7490';
/** Max length for `landing.theme.accent`. Anything longer is almost certainly an injection attempt. */
export const LANDING_ACCENT_MAX_LENGTH = 128;

/**
 * Reject CSS values that could escape the custom-property declaration context
 * (`--accent: ${value};`). The renderer HTML-escapes the value, but that's the
 * wrong escape for a CSS context — `;`, `{`, `}`, comment markers, and
 * backslash escapes all survive HTML escaping and can break out. This is the
 * real defense; it's a content shape check, not a full CSS color parser, so
 * new color spaces (`oklch`, `color-mix`, future additions) pass through
 * without regex churn.
 */
export function isSafeCssColor(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > LANDING_ACCENT_MAX_LENGTH) return false;
  if (/[;{}\\<>]/.test(trimmed)) return false;
  if (trimmed.includes('/*') || trimmed.includes('*/')) return false;
  return /^[#a-zA-Z]/.test(trimmed);
}

// ---------------------------------------------------------------------------
// Manifest shape (the thing consumed by `/mcp`, Server Card, landing page)
// ---------------------------------------------------------------------------

export interface ManifestServer {
  description?: string;
  environment: string;
  homepage?: string;
  /** Server icon(s) forwarded from `createApp({ icons })`. */
  icons?: Implementation['icons'];
  keywords?: string[];
  name: string;
  /** Human-readable display name forwarded from `createApp({ title })`. */
  title?: string;
  version: string;
  /** Canonical server URL forwarded from `createApp({ websiteUrl })`. */
  websiteUrl?: string;
}

export interface ManifestTransport {
  endpointPath: string;
  /**
   * Public-facing origin override (from `MCP_PUBLIC_URL`). When set, the
   * landing page and Server Card render this as the base URL instead of
   * deriving it from the inbound request — required behind TLS-terminating
   * reverse proxies where the container sees `http://` but users reach it
   * over `https://`.
   */
  publicUrl?: string;
  /**
   * The mode the server actually runs in. `MCP_SESSION_MODE=auto` is resolved
   * here, so a client reading the server card never has to resolve it itself.
   */
  sessionMode: ResolvedSessionMode;
  type: 'http' | 'stdio';
}

export interface ManifestProtocol {
  latestVersion: string;
  supportedVersions: readonly string[];
}

export interface ManifestCapabilities {
  logging: boolean;
  prompts: boolean;
  resources: boolean;
  tools: boolean;
}

export interface ManifestAuth {
  /** JWKS URI, when configured. */
  jwksUri?: string;
  mode: 'none' | 'jwt' | 'oauth';
  /** OAuth audience, when mode = 'oauth'. */
  oauthAudience?: string;
  /** OAuth issuer URL, when mode = 'oauth'. */
  oauthIssuer?: string;
  /** Resource identifier for RFC 9728 discovery. */
  resourceIdentifier?: string;
}

export interface ManifestFramework {
  homepage: string;
  name: string;
  version: string;
}

/** Detected GitHub repository. */
export interface GitHubRepo {
  owner: string;
  repo: string;
  url: string;
}

export interface DefinitionCounts {
  prompts: number;
  resources: number;
  tools: number;
}

export interface ManifestTool {
  annotations?: Record<string, unknown>;
  /** Auth scopes required by the tool, if any. */
  auth?: string[];
  description: string;
  /**
   * Present when the definition was wrapped with `disabledTool()` — the tool
   * is in the manifest but skipped during MCP server registration. The landing
   * page marks it as turned off, with the operator-facing reason and optional
   * hint.
   */
  disabled?: DisabledMetadata;
  /**
   * Header names the input designates with `headerParam()`, each mirrored in an
   * `Mcp-Param-<Name>` request header. Absent when there are none. The HTTP
   * transport's CORS preflight allows these headers.
   */
  headerParams?: string[];
  /**
   * JSON Schema for the input as a caller writes it, so a `.default()` field is
   * not in `required` (when Zod → JSON Schema succeeds).
   */
  inputSchema?: unknown;
  /** True when `_meta.ui.resourceUri` is set (MCP Apps). */
  isApp: boolean;
  name: string;
  /**
   * JSON Schema for a successful result: `output` plus the `enrichment` block
   * (when Zod → JSON Schema succeeds).
   */
  outputSchema?: unknown;
  /**
   * Required field names from the input schema — used for tool signatures and
   * example calls.
   * For a multi-mode tool this is the intersection across variants; the
   * per-variant lists are in `inputSchema.oneOf[i].required`.
   */
  requiredFields: string[];
  /** View-source URL; auto-derived from `landing.repoRoot` or per-definition override. */
  sourceUrl?: string;
}

export interface ManifestResource {
  description: string;
  mimeType?: string;
  name: string;
  sourceUrl?: string;
  uriTemplate: string;
}

export interface ManifestPromptArg {
  description?: string;
  name: string;
  required: boolean;
}

export interface ManifestPrompt {
  args: ManifestPromptArg[];
  description: string;
  name: string;
  sourceUrl?: string;
}

export interface ManifestDefinitions {
  prompts: ManifestPrompt[];
  resources: ManifestResource[];
  tools: ManifestTool[];
}

/** Derived landing state — what the renderer actually consumes. */
export interface ManifestLanding {
  attribution: boolean;
  changelogUrl?: string;
  /** Operator-supplied per-tab connect snippet overrides; empty object when unset. */
  connectSnippets: Partial<Record<ConnectSnippetTab, string>>;
  enabled: boolean;
  /** Ordered key/value pairs for the `stdio` snippet's env block. */
  envExample: Array<{ key: string; value: string }>;
  links: Array<Required<Pick<LandingLink, 'href' | 'label' | 'external'>>>;
  logo?: string;
  /** Registry / scoped npm package auto-link, when derivable. */
  npmPackage?: { name: string; url: string };
  publisher?: LandingPublisher;
  related: LandingRelatedServer[];
  repoRoot?: GitHubRepo;
  requireAuth: boolean;
  /** First URL in the server's own `package.json` `funding`. */
  sponsorUrl?: string;
  tagline?: string;
  theme: { accent: string };
}

/**
 * Full server manifest — the single source of truth for every HTTP surface.
 * Built once at startup, passed to the transport, consumed by `/mcp`,
 * `/.well-known/mcp.json`, and `/`.
 */
export interface ServerManifest {
  auth: ManifestAuth;
  /** Timestamp the manifest was built (ISO 8601). Informational only. */
  builtAt: string;
  capabilities: ManifestCapabilities;
  definitionCounts: DefinitionCounts;
  definitions: ManifestDefinitions;
  extensions?: Record<string, object>;
  framework: ManifestFramework;
  landing: ManifestLanding;
  protocol: ManifestProtocol;
  server: ManifestServer;
  transport: ManifestTransport;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Parses `https://github.com/{owner}/{repo}` into structured form. */
export function detectGitHubRepo(url: string | undefined): GitHubRepo | undefined {
  if (!url) return;
  const match = GITHUB_REPO_ROOT_PATTERN.exec(url.trim());
  if (!match) return;
  const [, owner, repo] = match;
  if (!owner || !repo) return;
  return { url: `https://github.com/${owner}/${repo}`, owner, repo };
}

/** snake_case → kebab-case (for source-link path derivation). */
export function snakeToKebab(name: string): string {
  return name.replace(/_/g, '-').toLowerCase();
}

/**
 * Safe Zod → JSON Schema, on the side `tools/list` converts: `input` for what a
 * caller sends, `output` for what comes back. Returns undefined if the schema
 * isn't serializable.
 */
function safeToJsonSchema(schema: unknown, io: 'input' | 'output'): unknown {
  if (!schema || typeof schema !== 'object') return;
  try {
    return toJSONSchema(schema as ZodObject<ZodRawShape>, { io });
  } catch {
    return;
  }
}

/**
 * Extract required field names from a tool's input root. Silent on failure.
 *
 * For a discriminated union this is the *intersection* across variants — the
 * fields required no matter which branch a caller picks, which for the usual
 * shape is the discriminator alone. A union of every variant's required fields
 * would claim a call needs keys that belong to branches it is not making. The
 * per-variant lists are not lost: they ride the advertised `inputSchema` as
 * `oneOf[i].required`, which is where a renderer showing one branch reads them.
 */
function extractRequiredFields(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  try {
    const perVariant = inputVariants(schema).map(requiredShapeKeys);
    const first = perVariant[0];
    if (!first) return [];
    return first.filter((key) => perVariant.every((keys) => keys.includes(key)));
  } catch {
    return [];
  }
}

/** Top-level field names of a single ZodObject that its advertised `required` lists. */
function requiredShapeKeys({ shape }: ZodObject<ZodRawShape>): string[] {
  return Object.keys(shape).filter((key) => !isOptionalField(shape[key]));
}

/** Detect whether a tool's `_meta.ui.resourceUri` flags it as an MCP App tool. */
function isMcpAppTool(def: AnyToolDef): boolean {
  const meta = (def as unknown as Record<string, unknown>)._meta as
    | { ui?: { resourceUri?: string } }
    | undefined;
  return typeof meta?.ui?.resourceUri === 'string' && meta.ui.resourceUri.length > 0;
}

/**
 * Build a canonical source-link URL for a definition by convention:
 *   `${repoRoot}/blob/main/src/mcp-server/<kind>/definitions/<kebab-name>.<suffix>.ts`
 *
 * Returns undefined if `repoRoot` isn't set or the name is empty.
 */
export function deriveSourceUrl(
  repoRoot: GitHubRepo | undefined,
  kind: 'tools' | 'resources' | 'prompts',
  name: string,
): string | undefined {
  if (!repoRoot || !name) return;
  const suffix = kind === 'tools' ? 'tool' : kind === 'resources' ? 'resource' : 'prompt';
  const fileName = `${snakeToKebab(name)}.${suffix}.ts`;
  return `${repoRoot.url}/blob/main/src/mcp-server/${kind}/definitions/${fileName}`;
}

/** Normalize `landing.links` to a concrete array with `external` defaulted. */
function normalizeLinks(links: LandingLink[] | undefined): ManifestLanding['links'] {
  if (!Array.isArray(links) || links.length === 0) return [];
  return links.slice(0, LANDING_MAX_LINKS).map((link) => ({
    href: link.href,
    label: link.label,
    external: link.external ?? /^https?:\/\//i.test(link.href),
  }));
}

/** Discover an npm package auto-link from consumer package.json metadata. */
function detectNpmPackage(pkgName: string | undefined): ManifestLanding['npmPackage'] {
  if (!pkgName) return;
  // Only link scoped packages or names that look like published packages.
  // Avoids false-positive links for internal `my-mcp-server`-style names.
  if (!pkgName.startsWith('@') && !pkgName.includes('/')) return;
  return {
    name: pkgName,
    url: `https://www.npmjs.com/package/${encodeURIComponent(pkgName)}`,
  };
}

/**
 * Normalize `landing.envExample` into the ordered array shape the renderer
 * consumes. Preserves insertion order (important for the rendered JSON block),
 * truncates to {@link LANDING_MAX_ENV_EXAMPLE}, and drops non-string entries
 * silently — the linter surfaces structural issues separately.
 */
function normalizeEnvExample(
  envExample: Record<string, string> | undefined,
): ManifestLanding['envExample'] {
  if (!envExample || typeof envExample !== 'object') return [];
  const entries: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(envExample)) {
    if (typeof key !== 'string' || key.length === 0) continue;
    if (typeof value !== 'string') continue;
    entries.push({ key, value });
    if (entries.length >= LANDING_MAX_ENV_EXAMPLE) break;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// buildServerManifest
// ---------------------------------------------------------------------------

export interface BuildServerManifestInput {
  config: AppConfig;
  /**
   * The server's description, used as given and never read from `config`:
   * `composeServices` resolves it once (the `createApp` option, else
   * `config.mcpServerDescription`) and hands the same value to
   * `initialize`, so the two cannot disagree. Absent, the manifest has none.
   */
  description?: string;
  extensions?: Record<string, object>;
  /** Server icon(s) forwarded from `createApp({ icons })`. */
  icons?: Implementation['icons'];
  landing?: LandingConfig;
  prompts: AnyPromptDefinition[];
  resources: AnyResourceDefinition[];
  /**
   * Skills served over SEP-2640. Adds the extension's capability key to
   * `extensions`, and turns `capabilities.resources` on: skill files are
   * resources, so a skills-only server serves them.
   */
  skills?: Pick<ServedSkills, 'extensions'>;
  /** Human-readable display name forwarded from `createApp({ title })`. */
  title?: string;
  tools: AnyToolDef[];
  /** Canonical server URL forwarded from `createApp({ websiteUrl })`. */
  websiteUrl?: string;
}

/**
 * Build the server manifest. Pure — same inputs produce the same output.
 * Called once at startup from `composeServices()`.
 */
export function buildServerManifest(input: BuildServerManifestInput): ServerManifest {
  const {
    config,
    description,
    extensions,
    icons,
    landing = {},
    prompts,
    resources,
    skills,
    title,
    tools,
    websiteUrl,
  } = input;
  const allExtensions = skills ? { ...extensions, ...skills.extensions } : extensions;

  // The SDK's `SUPPORTED_PROTOCOL_VERSIONS` covers only the revisions that are
  // negotiated through `initialize` — the 2025 era. Revision 2026-07-28 is
  // selected per request by the `_meta` envelope rather than negotiated, so it
  // is absent from that list even though every HTTP endpoint the framework
  // builds serves it. Advertise it first: it is the newest revision on offer.
  const protocolVersions = [MODERN_PROTOCOL_REVISION, ...SUPPORTED_PROTOCOL_VERSIONS];
  const latestProtocol = protocolVersions[0] ?? MODERN_PROTOCOL_REVISION;

  // Auto-derive repoRoot from homepage when the consumer didn't set it explicitly.
  const repoRoot = detectGitHubRepo(landing.repoRoot ?? config.mcpServerHomepage);

  const accent = landing.theme?.accent ?? DEFAULT_LANDING_ACCENT;
  if (!isSafeCssColor(accent)) {
    throw configurationError(
      `landing.theme.accent "${accent}" contains characters that are unsafe to interpolate into CSS. Use a hex color (e.g. "#0e7490"), a named color (e.g. "teal"), or a functional notation like "rgb(14 116 144)" or "oklch(0.52 0.09 223)".`,
      { field: 'landing.theme.accent', value: accent },
    );
  }
  const attribution = landing.attribution ?? true;
  // Default the inventory gate to auth presence: an auth-enabled server
  // shouldn't disclose more through the landing page than through GET /mcp.
  // Explicit landing.requireAuth (true or false) always wins.
  const requireAuth = landing.requireAuth ?? config.mcpAuthMode !== 'none';

  // Source URL resolution order: per-definition override → repo-convention derivation.
  const toolList: ManifestTool[] = tools.map((def) => {
    const d = def as AnyToolDefinition;
    const name = d.name ?? '';
    const inputSchema = safeToJsonSchema(d.input, 'input');
    const outputSchema = safeToJsonSchema(d.output && effectiveOutputSchema(d), 'output');
    const requiredFields = extractRequiredFields(d.input);
    const sourceUrl = d.sourceUrl ?? deriveSourceUrl(repoRoot, 'tools', name);
    const disabled = getDisabledMetadata(def);
    // `tool()` has already rejected an invalid designation, so a failed scan
    // here only means there is nothing to list.
    const scan = scanHeaderDesignations(d.input);
    const headerParams = scan?.valid ? scan.designations.map((entry) => entry.headerName) : [];

    return {
      name,
      description: d.description ?? '',
      ...(d.annotations && { annotations: d.annotations as Record<string, unknown> }),
      isApp: isMcpAppTool(def),
      ...(d.auth && d.auth.length > 0 && { auth: d.auth }),
      ...(headerParams.length > 0 && { headerParams }),
      ...(inputSchema !== undefined && { inputSchema }),
      ...(outputSchema !== undefined && { outputSchema }),
      requiredFields,
      ...(sourceUrl && { sourceUrl }),
      ...(disabled && { disabled }),
    };
  });

  const resourceList: ManifestResource[] = resources.map((def) => {
    const name = def.name ?? def.uriTemplate ?? '';
    const sourceUrl = def.sourceUrl ?? deriveSourceUrl(repoRoot, 'resources', name);

    return {
      name,
      description: def.description ?? '',
      uriTemplate: def.uriTemplate ?? '',
      ...(def.mimeType && { mimeType: def.mimeType }),
      ...(sourceUrl && { sourceUrl }),
    };
  });

  const promptList: ManifestPrompt[] = prompts.map((def) => {
    const name = def.name ?? '';
    const sourceUrl = def.sourceUrl ?? deriveSourceUrl(repoRoot, 'prompts', name);
    const args = extractPromptArgs(def.args);

    return {
      name,
      description: def.description ?? '',
      args,
      ...(sourceUrl && { sourceUrl }),
    };
  });

  return {
    server: {
      name: config.mcpServerName,
      version: config.mcpServerVersion,
      ...(description && { description }),
      ...(config.mcpServerKeywords?.length && { keywords: config.mcpServerKeywords }),
      ...(config.mcpServerHomepage && { homepage: config.mcpServerHomepage }),
      ...(title && { title }),
      ...(websiteUrl && { websiteUrl }),
      ...(icons && { icons }),
      environment: config.environment,
    },
    transport: {
      type: config.mcpTransportType,
      endpointPath: config.mcpHttpEndpointPath,
      sessionMode: resolveSessionMode(config.mcpSessionMode),
      ...(config.mcpPublicUrl && { publicUrl: config.mcpPublicUrl }),
    },
    protocol: {
      supportedVersions: protocolVersions,
      latestVersion: latestProtocol,
    },
    definitionCounts: {
      tools: tools.length,
      resources: resources.length,
      prompts: prompts.length,
    },
    capabilities: {
      logging: true,
      tools: tools.length > 0,
      resources: resources.length > 0 || skills !== undefined,
      prompts: prompts.length > 0,
    },
    ...(allExtensions && { extensions: allExtensions }),
    framework: {
      name: FRAMEWORK_NAME,
      version: FRAMEWORK_VERSION,
      homepage: 'https://github.com/cyanheads/mcp-ts-core',
    },
    auth: {
      mode: config.mcpAuthMode,
      ...(config.oauthIssuerUrl && { oauthIssuer: config.oauthIssuerUrl }),
      ...(config.oauthAudience && { oauthAudience: config.oauthAudience }),
      ...(config.oauthJwksUri && { jwksUri: config.oauthJwksUri }),
      ...(config.mcpServerResourceIdentifier && {
        resourceIdentifier: config.mcpServerResourceIdentifier,
      }),
    },
    definitions: {
      tools: toolList,
      resources: resourceList,
      prompts: promptList,
    },
    landing: buildManifestLanding({
      landing,
      accent,
      repoRoot,
      requireAuth,
      attribution,
      // mcpServerName is derived from the consumer's package.json > MCP_SERVER_NAME > options.name.
      // detectNpmPackage filters to scoped/slashed names, so unscoped server names yield no link.
      packageName: config.mcpServerName,
      sponsorUrl: config.mcpServerFundingUrl,
    }),
    builtAt: new Date().toISOString(),
  };
}

/** Build the derived `landing` branch of the manifest, respecting exactOptionalPropertyTypes. */
function buildManifestLanding(input: {
  landing: LandingConfig;
  accent: string;
  repoRoot: GitHubRepo | undefined;
  requireAuth: boolean;
  attribution: boolean;
  packageName: string | undefined;
  sponsorUrl: string | undefined;
}): ManifestLanding {
  const { landing, accent, repoRoot, requireAuth, attribution, packageName, sponsorUrl } = input;
  const npmPackage = detectNpmPackage(packageName);
  const changelogUrl =
    landing.changelogUrl ?? (repoRoot ? `${repoRoot.url}/blob/main/CHANGELOG.md` : undefined);

  return {
    enabled: landing.enabled !== false,
    ...(landing.tagline && { tagline: landing.tagline }),
    ...(landing.logo && { logo: landing.logo }),
    links: normalizeLinks(landing.links),
    related: (landing.related ?? []).slice(0, LANDING_MAX_RELATED),
    ...(landing.publisher && { publisher: landing.publisher }),
    ...(sponsorUrl && { sponsorUrl }),
    envExample: normalizeEnvExample(landing.envExample),
    connectSnippets: normalizeConnectSnippets(landing.connectSnippets),
    theme: { accent },
    ...(repoRoot && { repoRoot }),
    ...(changelogUrl && { changelogUrl }),
    requireAuth,
    attribution,
    ...(npmPackage && { npmPackage }),
  };
}

/**
 * Filter operator-supplied connect snippet overrides to known tab IDs with
 * string values. Unknown keys and non-string values are dropped silently —
 * the linter surfaces structural issues separately.
 */
function normalizeConnectSnippets(
  overrides: LandingConfig['connectSnippets'],
): ManifestLanding['connectSnippets'] {
  if (!overrides || typeof overrides !== 'object') return {};
  const out: Partial<Record<ConnectSnippetTab, string>> = {};
  for (const tab of CONNECT_SNIPPET_TABS) {
    const value = overrides[tab];
    if (typeof value === 'string' && value.length > 0) out[tab] = value;
  }
  return out;
}

/** Extract prompt args (name/description/required) from a Zod object. */
function extractPromptArgs(schema: unknown): ManifestPromptArg[] {
  if (!schema || typeof schema !== 'object') return [];
  try {
    const asObj = schema as {
      shape?: Record<string, { isOptional?: () => boolean; description?: string }>;
    };
    if (!asObj.shape) return [];
    const args: ManifestPromptArg[] = [];
    for (const [name, field] of Object.entries(asObj.shape)) {
      const required = typeof field?.isOptional === 'function' ? !field.isOptional() : true;
      const description = field?.description;
      args.push({ name, required, ...(description && { description }) });
    }
    return args;
  } catch {
    return [];
  }
}
