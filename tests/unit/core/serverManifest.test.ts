/**
 * @fileoverview Tests for `buildServerManifest` and its helpers.
 * @module tests/core/serverManifest.test
 */
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { type AppConfig, FRAMEWORK_NAME, FRAMEWORK_VERSION } from '@/config/index.js';
import {
  buildServerManifest,
  deriveSourceUrl,
  detectGitHubRepo,
  GITHUB_REPO_ROOT_PATTERN,
  isSafeCssColor,
  LANDING_MAX_ENV_EXAMPLE,
  LANDING_MAX_LINKS,
  snakeToKebab,
} from '@/core/serverManifest.js';
import { appTool } from '@/mcp-server/apps/appBuilders.js';
import { prompt } from '@/mcp-server/prompts/utils/promptDefinition.js';
import { resource } from '@/mcp-server/resources/utils/resourceDefinition.js';
import { disabledTool } from '@/mcp-server/tools/utils/disabled-tool.js';
import { headerParam, tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { JsonRpcErrorCode } from '@/types-global/errors.js';

/**
 * Minimal AppConfig stub — only the fields `buildServerManifest` reads.
 * Cast once so each test can override specific fields.
 */
function stubConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    mcpServerName: 'test-server',
    mcpServerVersion: '1.0.0',
    mcpServerDescription: 'A test MCP server',
    mcpServerHomepage: 'https://github.com/acme/test-server',
    environment: 'test',
    mcpTransportType: 'http',
    mcpHttpEndpointPath: '/mcp',
    mcpSessionMode: 'stateless',
    mcpAuthMode: 'none',
    ...overrides,
  } as AppConfig;
}

describe('detectGitHubRepo', () => {
  test('parses a canonical GitHub URL', () => {
    const repo = detectGitHubRepo('https://github.com/cyanheads/mcp-ts-core');
    expect(repo).toEqual({
      url: 'https://github.com/cyanheads/mcp-ts-core',
      owner: 'cyanheads',
      repo: 'mcp-ts-core',
    });
  });

  test('strips trailing slash', () => {
    const repo = detectGitHubRepo('https://github.com/cyanheads/mcp-ts-core/');
    expect(repo?.url).toBe('https://github.com/cyanheads/mcp-ts-core');
  });

  test('returns undefined for non-github URLs', () => {
    expect(detectGitHubRepo('https://gitlab.com/x/y')).toBeUndefined();
    expect(detectGitHubRepo('https://example.com')).toBeUndefined();
  });

  test('returns undefined for URLs with extra path segments', () => {
    expect(detectGitHubRepo('https://github.com/a/b/tree/main')).toBeUndefined();
    expect(detectGitHubRepo('https://github.com/a')).toBeUndefined();
  });

  test('returns undefined for undefined/empty input', () => {
    expect(detectGitHubRepo(undefined)).toBeUndefined();
    expect(detectGitHubRepo('')).toBeUndefined();
  });

  test('validates the public regex', () => {
    expect(GITHUB_REPO_ROOT_PATTERN.test('https://github.com/a/b')).toBe(true);
    expect(GITHUB_REPO_ROOT_PATTERN.test('http://github.com/a/b')).toBe(false);
  });
});

describe('snakeToKebab', () => {
  test.each([
    ['my_tool_name', 'my-tool-name'],
    ['simple', 'simple'],
    ['SHOUTING_NAME', 'shouting-name'],
    ['', ''],
  ])('%s → %s', (input, expected) => {
    expect(snakeToKebab(input)).toBe(expected);
  });
});

describe('deriveSourceUrl', () => {
  const repo = {
    url: 'https://github.com/acme/demo',
    owner: 'acme',
    repo: 'demo',
  };

  test('builds the canonical tool path', () => {
    const url = deriveSourceUrl(repo, 'tools', 'search_items');
    expect(url).toBe(
      'https://github.com/acme/demo/blob/main/src/mcp-server/tools/definitions/search-items.tool.ts',
    );
  });

  test('builds the canonical resource path', () => {
    const url = deriveSourceUrl(repo, 'resources', 'user_profile');
    expect(url).toBe(
      'https://github.com/acme/demo/blob/main/src/mcp-server/resources/definitions/user-profile.resource.ts',
    );
  });

  test('builds the canonical prompt path', () => {
    const url = deriveSourceUrl(repo, 'prompts', 'code_review');
    expect(url).toBe(
      'https://github.com/acme/demo/blob/main/src/mcp-server/prompts/definitions/code-review.prompt.ts',
    );
  });

  test('returns undefined without a repo', () => {
    expect(deriveSourceUrl(undefined, 'tools', 'x')).toBeUndefined();
  });

  test('returns undefined for empty name', () => {
    expect(deriveSourceUrl(repo, 'tools', '')).toBeUndefined();
  });
});

describe('buildServerManifest — baseline', () => {
  test('produces a manifest with zero definitions', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });

    expect(manifest.definitionCounts).toEqual({ tools: 0, resources: 0, prompts: 0 });
    expect(manifest.capabilities).toEqual({
      logging: true,
      tools: false,
      resources: false,
      prompts: false,
    });
    expect(manifest.definitions.tools).toEqual([]);
    expect(manifest.server.name).toBe('test-server');
  });

  test('surfaces server.keywords when configured', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerKeywords: ['health', 'medical', 'epidemiology'] }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server.keywords).toEqual(['health', 'medical', 'epidemiology']);
  });

  test('omits server.keywords when unset or empty', () => {
    const unset = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(unset.server.keywords).toBeUndefined();

    const empty = buildServerManifest({
      config: stubConfig({ mcpServerKeywords: [] }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(empty.server.keywords).toBeUndefined();
  });

  test('flips capability flags when definitions are present', () => {
    const fakeTool = {
      name: 'my_tool',
      description: 'Does things.',
      input: z.object({ q: z.string().describe('query') }),
      output: z.object({ r: z.string().describe('result') }),
      handler: async () => ({ r: '' }),
    };
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [fakeTool] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });

    expect(manifest.capabilities.tools).toBe(true);
    expect(manifest.capabilities.resources).toBe(false);
    expect(manifest.definitions.tools).toHaveLength(1);
    expect(manifest.definitions.tools[0]?.name).toBe('my_tool');
    expect(manifest.definitions.tools[0]?.requiredFields).toEqual(['q']);
    expect(manifest.definitions.tools[0]?.sourceUrl).toMatch(
      /blob\/main\/src\/mcp-server\/tools\/definitions\/my-tool\.tool\.ts$/,
    );
  });

  test('carries tool annotations and auth scopes, omitting an empty scope list', () => {
    const scoped = tool('scoped_search', {
      description: 'Searches behind a scope.',
      annotations: { readOnlyHint: true, openWorldHint: false },
      auth: ['tool:scoped_search:read'],
      input: z.object({}),
      output: z.object({}),
      handler: () => ({}),
    });
    const open = tool('open_search', {
      description: 'Searches without a scope.',
      auth: [],
      input: z.object({}),
      output: z.object({}),
      handler: () => ({}),
    });

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [scoped, open] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });

    const [scopedEntry, openEntry] = manifest.definitions.tools;
    expect(scopedEntry?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(scopedEntry?.auth).toEqual(['tool:scoped_search:read']);
    expect(openEntry).not.toHaveProperty('auth');
    expect(openEntry).not.toHaveProperty('annotations');
  });

  test('passes disabled metadata through to ManifestTool when wrapped', () => {
    const enabledDef = tool('readable', {
      description: 'Read tool',
      input: z.object({}),
      output: z.object({}),
      handler: () => ({}),
    });
    const disabledDef = disabledTool(
      tool('writable', {
        description: 'Write tool',
        input: z.object({}),
        output: z.object({}),
        handler: () => ({}),
      }),
      {
        reason: 'Writes are turned off in this deployment.',
        hint: 'BRAPI_ENABLE_WRITES=true',
      },
    );

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [enabledDef, disabledDef] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });

    expect(manifest.definitions.tools).toHaveLength(2);
    expect(manifest.definitionCounts.tools).toBe(2);
    const readable = manifest.definitions.tools.find((t) => t.name === 'readable');
    const writable = manifest.definitions.tools.find((t) => t.name === 'writable');
    expect(readable?.disabled).toBeUndefined();
    expect(writable?.disabled).toEqual({
      reason: 'Writes are turned off in this deployment.',
      hint: 'BRAPI_ENABLE_WRITES=true',
    });
  });

  test('records each headerParam designation, nested ones included, and omits the field when there are none', () => {
    const routed = tool('route_lookup', {
      description: 'Looks a record up on its shard.',
      input: z.object({
        region: headerParam(z.string(), 'Region').describe('Deployment region.'),
        routing: z
          .object({
            shard: headerParam(z.int(), 'Shard-Id').describe('Shard the record lives on.'),
          })
          .describe('Where to route the lookup.'),
      }),
      output: z.object({}),
      handler: () => ({}),
    });
    const plain = tool('plain_lookup', {
      description: 'Looks a record up.',
      input: z.object({ query: z.string().describe('Search query.') }),
      output: z.object({}),
      handler: () => ({}),
    });

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [routed, plain],
      resources: [],
      prompts: [],
    });

    const [routedEntry, plainEntry] = manifest.definitions.tools;
    expect(routedEntry?.headerParams).toEqual(['Region', 'Shard-Id']);
    expect(plainEntry).not.toHaveProperty('headerParams');
  });

  test('marks MCP App tools from UI metadata', () => {
    const dashboard = appTool('dashboard_open', {
      resourceUri: 'ui://dashboard/app.html',
      description: 'Open the dashboard.',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [dashboard],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.isApp).toBe(true);
  });

  test('materializes resource and prompt metadata for landing/server-card surfaces', () => {
    const inventoryResource = resource('inventory://items/{itemId}', {
      name: 'inventory_item',
      title: 'Inventory Item',
      description: 'Retrieve one inventory item.',
      mimeType: 'application/json',
      annotations: { priority: 0.9 },
      auth: ['inventory:read'],
      params: z.object({ itemId: z.string().describe('Item ID') }),
      handler: async () => ({}),
    });
    const reviewPrompt = prompt('code_review', {
      description: 'Review a patch.',
      args: z.object({
        diff: z.string().describe('Patch diff'),
        language: z.string().optional().describe('Programming language'),
      }),
      generate: () => [],
    });

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [inventoryResource],
      prompts: [reviewPrompt],
    });

    expect(manifest.definitions.resources[0]).toEqual({
      name: 'inventory_item',
      description: 'Retrieve one inventory item.',
      uriTemplate: 'inventory://items/{itemId}',
      mimeType: 'application/json',
      sourceUrl: expect.stringContaining('/resources/definitions/inventory-item.resource.ts'),
    });
    expect(manifest.definitions.prompts[0]).toMatchObject({
      name: 'code_review',
      description: 'Review a patch.',
      args: [
        { name: 'diff', required: true, description: 'Patch diff' },
        { name: 'language', required: false, description: 'Programming language' },
      ],
    });
  });
});

describe('buildServerManifest — landing auto-derivation', () => {
  test('detects GitHub repo from mcpServerHomepage', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerHomepage: 'https://github.com/acme/demo' }),
      tools: [],
      resources: [],
      prompts: [],
    });

    expect(manifest.landing.repoRoot).toEqual({
      url: 'https://github.com/acme/demo',
      owner: 'acme',
      repo: 'demo',
    });
    expect(manifest.landing.changelogUrl).toBe(
      'https://github.com/acme/demo/blob/main/CHANGELOG.md',
    );
  });

  test('explicit landing.repoRoot overrides auto-detection', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerHomepage: 'https://example.com/docs' }),
      tools: [],
      resources: [],
      prompts: [],
      landing: { repoRoot: 'https://github.com/alt/repo' },
    });

    expect(manifest.landing.repoRoot?.url).toBe('https://github.com/alt/repo');
  });

  test('landing defaults preserve theme and attribution', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });

    expect(manifest.landing.enabled).toBe(true);
    expect(manifest.landing.attribution).toBe(true);
    expect(manifest.landing.requireAuth).toBe(false);
    expect(manifest.landing.theme.accent).toBe('#0e7490');
  });

  test('explicit landing.enabled=false is honored', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { enabled: false },
    });
    expect(manifest.landing.enabled).toBe(false);
  });

  test('truncates links beyond the maximum', () => {
    const manyLinks = Array.from({ length: 10 }, (_, i) => ({
      href: `https://example.com/${i}`,
      label: `Link ${i}`,
    }));
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { links: manyLinks },
    });
    expect(manifest.landing.links).toHaveLength(LANDING_MAX_LINKS);
  });

  test('infers `external` for https links', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: {
        links: [
          { href: 'https://external.com', label: 'Ext' },
          { href: '/docs', label: 'Internal' },
        ],
      },
    });
    expect(manifest.landing.links[0]?.external).toBe(true);
    expect(manifest.landing.links[1]?.external).toBe(false);
  });

  test('auto-links scoped npm packages', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerName: '@acme/demo-server' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.npmPackage).toEqual({
      name: '@acme/demo-server',
      url: 'https://www.npmjs.com/package/%40acme%2Fdemo-server',
    });
  });

  test('skips npm linking for unscoped internal-looking names', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerName: 'my-internal-server' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.npmPackage).toBeUndefined();
  });

  test('normalizes env examples by dropping non-strings and truncating at the cap', () => {
    const envExample = {
      BAD_NUMBER: 123,
      ...Object.fromEntries(
        Array.from({ length: LANDING_MAX_ENV_EXAMPLE + 2 }, (_, i) => [`GOOD_${i}`, `value-${i}`]),
      ),
    } as unknown as Record<string, string>;

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { envExample },
    });

    expect(manifest.landing.envExample).toHaveLength(LANDING_MAX_ENV_EXAMPLE);
    expect(manifest.landing.envExample).not.toContainEqual({
      key: 'BAD_NUMBER',
      value: 123,
    });
    expect(manifest.landing.envExample[0]).toEqual({
      key: 'GOOD_0',
      value: 'value-0',
    });
  });

  test('keeps only non-empty known connect snippet overrides', () => {
    const connectSnippets = {
      stdio: 'custom stdio',
      http: '',
      claude: 123,
      unknown: 'ignored',
    } as unknown as { claude?: string; curl?: string; http?: string; stdio?: string };

    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { connectSnippets },
    });

    expect(manifest.landing.connectSnippets).toEqual({ stdio: 'custom stdio' });
  });
});

describe('buildServerManifest — landing requireAuth default (issue #156)', () => {
  test('defaults requireAuth=true when auth mode is jwt', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpAuthMode: 'jwt' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.requireAuth).toBe(true);
  });

  test('defaults requireAuth=true when auth mode is oauth', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpAuthMode: 'oauth' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.requireAuth).toBe(true);
  });

  test('explicit requireAuth=false overrides the auth-enabled default (public catalog)', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpAuthMode: 'jwt' }),
      tools: [],
      resources: [],
      prompts: [],
      landing: { requireAuth: false },
    });
    expect(manifest.landing.requireAuth).toBe(false);
  });

  test('explicit requireAuth=true overrides the none default', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpAuthMode: 'none' }),
      tools: [],
      resources: [],
      prompts: [],
      landing: { requireAuth: true },
    });
    expect(manifest.landing.requireAuth).toBe(true);
  });
});

describe('buildServerManifest — auth reflection', () => {
  test('mode=none emits minimal auth block', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpAuthMode: 'none' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.auth).toEqual({ mode: 'none' });
  });

  test('mode=oauth populates issuer/audience/jwks when present', () => {
    const manifest = buildServerManifest({
      config: stubConfig({
        mcpAuthMode: 'oauth',
        oauthIssuerUrl: 'https://auth.example.com',
        oauthAudience: 'mcp-api',
        oauthJwksUri: 'https://auth.example.com/.well-known/jwks.json',
      } as Partial<AppConfig>),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.auth.mode).toBe('oauth');
    expect(manifest.auth.oauthIssuer).toBe('https://auth.example.com');
    expect(manifest.auth.oauthAudience).toBe('mcp-api');
    expect(manifest.auth.jwksUri).toBe('https://auth.example.com/.well-known/jwks.json');
  });
});

describe('buildServerManifest — server identity fields (#213)', () => {
  test('title surfaces on manifest.server when provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      title: 'My Server',
    });
    expect(manifest.server.title).toBe('My Server');
  });

  test('title is absent from manifest.server when not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server).not.toHaveProperty('title');
  });

  test('websiteUrl surfaces on manifest.server when provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      websiteUrl: 'https://github.com/owner/my-server',
    });
    expect(manifest.server.websiteUrl).toBe('https://github.com/owner/my-server');
  });

  test('websiteUrl is absent from manifest.server when not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server).not.toHaveProperty('websiteUrl');
  });

  test('icons surface on manifest.server when provided', () => {
    const icons = [{ src: 'https://example.com/icon.png', mimeType: 'image/png' }] as const;
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      icons: [...icons],
    });
    expect(manifest.server.icons).toEqual(icons);
  });

  test('icons are absent from manifest.server when not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server).not.toHaveProperty('icons');
  });

  test('explicit description option wins over config.mcpServerDescription', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerDescription: 'from config' }),
      tools: [],
      resources: [],
      prompts: [],
      description: 'from option',
    });
    expect(manifest.server.description).toBe('from option');
  });

  test('takes the description as given, never from config.mcpServerDescription', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerDescription: 'from config' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server).not.toHaveProperty('description');
  });

  test('description is absent when neither explicit option nor config value is set', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerDescription: undefined }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.server).not.toHaveProperty('description');
  });
});

describe('buildServerManifest — per-definition sourceUrl override', () => {
  test('respects sourceUrl override on tool definitions', () => {
    const myTool = tool('my_tool', {
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
      sourceUrl: 'https://gitlab.com/custom/tool.ts',
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [myTool],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.sourceUrl).toBe('https://gitlab.com/custom/tool.ts');
  });

  test('respects sourceUrl override on resource definitions', () => {
    const myResource = resource('myscheme://{id}/data', {
      name: 'my_resource',
      description: 'x',
      params: z.object({ id: z.string().describe('id') }),
      handler: async () => ({}),
      sourceUrl: 'https://gitlab.com/custom/resource.ts',
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [myResource],
      prompts: [],
    });
    expect(manifest.definitions.resources[0]?.sourceUrl).toBe(
      'https://gitlab.com/custom/resource.ts',
    );
  });

  test('respects sourceUrl override on prompt definitions', () => {
    const myPrompt = prompt('my_prompt', {
      description: 'x',
      generate: () => [],
      sourceUrl: 'https://gitlab.com/custom/prompt.ts',
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [myPrompt],
    });
    expect(manifest.definitions.prompts[0]?.sourceUrl).toBe('https://gitlab.com/custom/prompt.ts');
  });

  test('falls back to repoRoot-derived URL when override absent', () => {
    const myTool = tool('plain_tool', {
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
    });
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerHomepage: 'https://github.com/acme/demo' }),
      tools: [myTool],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.sourceUrl).toBe(
      'https://github.com/acme/demo/blob/main/src/mcp-server/tools/definitions/plain-tool.tool.ts',
    );
  });
});

describe('isSafeCssColor', () => {
  test.each([
    ['#6366f1', true],
    ['#fff', true],
    ['red', true],
    ['rgb(99 102 241)', true],
    ['oklch(0.7 0.2 280)', true],
    ['', false],
    ['   ', false],
    ['123red', false],
    ['red;background:url(x)', false],
    ['red{}', false],
    ['red/*comment*/', false],
    ['red<script>', false],
    ['a'.repeat(129), false],
  ])('%s → %s', (value, expected) => {
    expect(isSafeCssColor(value)).toBe(expected);
  });

  test('accepts a value at exactly the max length', () => {
    expect(isSafeCssColor(`#${'a'.repeat(127)}`)).toBe(true);
  });
});

describe('buildServerManifest — theme.accent safety', () => {
  const withAccent = (accent: string) =>
    buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { theme: { accent } },
    });

  test.each([
    ['hex (short)', '#fff'],
    ['hex (long)', '#6366f1'],
    ['hex with alpha', '#6366f1cc'],
    ['named color', 'indigo'],
    ['rgb()', 'rgb(99, 102, 241)'],
    ['rgb() with spaces', 'rgb(99 102 241)'],
    ['hsl() with slash-alpha', 'hsl(180 50% 50% / 0.5)'],
    ['oklch()', 'oklch(0.7 0.2 280)'],
    ['oklab()', 'oklab(0.7 0.1 0.1)'],
    ['currentcolor', 'currentcolor'],
  ])('accepts %s and publishes it unchanged: %s', (_label, accent) => {
    expect(withAccent(accent).landing.theme.accent).toBe(accent);
  });

  test.each([
    ['semicolon breakout', 'red; } body { background: url(evil)'],
    ['brace injection', 'red) } body { color: red'],
    ['angle brackets', '<script>alert(1)</script>'],
    ['block comment open', 'red /* attack'],
    ['block comment close', 'red */ x'],
    ['backslash escape', 'red\\00003b'],
    ['leading digit', '123'],
    ['leading at-rule', '@import url(x)'],
    ['empty string', ''],
    ['whitespace-only', '   '],
    ['over the 128-character cap', `#${'a'.repeat(200)}`],
  ])('rejects %s as a ConfigurationError naming the field', (_label, accent) => {
    let thrown: unknown;
    try {
      withAccent(accent);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeMcpError(JsonRpcErrorCode.ConfigurationError);
    expect((thrown as Error).message).toMatch(
      /^landing\.theme\.accent ".*" contains characters that are unsafe to interpolate into CSS\./s,
    );
  });
});

describe('buildServerManifest — schema conversion edge cases', () => {
  test('produces inputSchema/outputSchema JSON Schema for a real Zod tool definition', () => {
    const realTool = tool('typed_tool', {
      description: 'x',
      input: z.object({ q: z.string().describe('query') }),
      output: z.object({ r: z.string().describe('result') }),
      handler: async () => ({ r: '' }),
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [realTool],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { q: { type: 'string', description: 'query' } },
      required: ['q'],
    });
    expect(manifest.definitions.tools[0]?.outputSchema).toMatchObject({
      type: 'object',
      properties: { r: { type: 'string', description: 'result' } },
      required: ['r'],
    });
  });

  test('leaves a defaulted input out of required, as tools/list advertises it', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [
        tool('defaulted', {
          description: 'x',
          input: z.object({
            q: z.string().describe('query'),
            limit: z.int().default(10).describe('page size'),
          }),
          output: z.object({}),
          handler: async () => ({}),
        }),
      ],
      resources: [],
      prompts: [],
    });
    const entry = manifest.definitions.tools[0];
    expect(entry?.inputSchema).toHaveProperty('required', ['q']);
    expect(entry?.requiredFields).toEqual(['q']);
  });

  test('reports enrichment fields beside the output fields', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [
        tool('enriched', {
          description: 'x',
          input: z.object({}),
          output: z.object({ r: z.string().describe('result') }),
          enrichment: { notice: z.string().optional().describe('Why the result is empty') },
          handler: async () => ({ r: '' }),
        }),
      ],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.outputSchema).toMatchObject({
      properties: {
        r: { type: 'string', description: 'result' },
        notice: { type: 'string', description: 'Why the result is empty' },
      },
      required: ['r'],
    });
  });

  test('omits inputSchema/outputSchema and reports no required fields when the schema is not a real Zod object', () => {
    const fakeTool = {
      name: 'not_really_zod',
      description: 'x',
      input: {},
      output: {},
      handler: async () => ({}),
    };
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [fakeTool] as unknown as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });
    const entry = manifest.definitions.tools[0];
    expect(entry).not.toHaveProperty('inputSchema');
    expect(entry).not.toHaveProperty('outputSchema');
    expect(entry?.requiredFields).toEqual([]);
  });

  test('requires the fields the advertised input schema does', () => {
    const wrapped = tool('wrapped_inputs', {
      description: 'x',
      input: z.object({
        plain: z.string().describe('p'),
        caught: z.string().catch('x').describe('c'),
        preprocessed: z.preprocess((value) => value, z.string()).describe('q'),
        nullablePreprocessed: z
          .preprocess((value) => value, z.string())
          .nullable()
          .describe('n'),
        defaulted: z.string().default('d').describe('d'),
      }),
      output: z.object({}),
      handler: async () => ({}),
    });
    const entry = buildServerManifest({
      config: stubConfig(),
      tools: [wrapped],
      resources: [],
      prompts: [],
    }).definitions.tools[0];
    expect(entry?.requiredFields).toEqual(['plain', 'caught', 'preprocessed']);
    expect(entry?.inputSchema).toMatchObject({ required: ['plain', 'caught', 'preprocessed'] });
  });

  test('reports an empty requiredFields array when every input field is optional', () => {
    const allOptionalTool = tool('all_optional', {
      description: 'x',
      input: z.object({ q: z.string().optional().describe('optional query') }),
      output: z.object({}),
      handler: async () => ({}),
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [allOptionalTool],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.requiredFields).toEqual([]);
  });
});

describe('buildServerManifest — isApp detection edge cases', () => {
  test('isApp is false for a tool with no _meta at all', () => {
    const plainTool = tool('plain', {
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [plainTool],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.isApp).toBe(false);
  });

  test('isApp is false when _meta.ui.resourceUri is an empty string', () => {
    const almostAppTool = {
      name: 'almost_app',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
      _meta: { ui: { resourceUri: '' } },
    };
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [almostAppTool] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.isApp).toBe(false);
  });

  test('isApp is false when _meta is present but has no ui field', () => {
    const noUiTool = {
      name: 'no_ui',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
      _meta: { other: true },
    };
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [noUiTool] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    });
    expect(manifest.definitions.tools[0]?.isApp).toBe(false);
  });
});

describe('buildServerManifest — landing.links edge cases', () => {
  test('defaults to an empty links array when landing.links is not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.links).toEqual([]);
  });

  test('respects an explicit external:false override on an https link', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: {
        links: [{ href: 'https://example.com', label: 'Ext', external: false }],
      },
    });
    expect(manifest.landing.links[0]?.external).toBe(false);
  });
});

describe('buildServerManifest — landing publisher, related servers, and sponsorship', () => {
  const inventory = { tools: [], resources: [], prompts: [] };

  test('names no one and lists nothing when the server sets nothing', () => {
    const { landing } = buildServerManifest({ config: stubConfig(), ...inventory });
    expect(landing.related).toEqual([]);
    expect(landing).not.toHaveProperty('publisher');
    expect(landing).not.toHaveProperty('sponsorUrl');
  });

  test('carries the publisher and funding, and keeps the first four related servers', () => {
    const publisher = { name: 'Acme', href: 'https://acme.example.com' };
    const related = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      name,
      href: `https://${name}.example.com`,
    }));
    const { landing } = buildServerManifest({
      config: stubConfig({ mcpServerFundingUrl: 'https://github.com/sponsors/acme' }),
      ...inventory,
      landing: { publisher, related },
    });
    expect(landing.publisher).toEqual(publisher);
    expect(landing.related.map(({ name }) => name)).toEqual(['a', 'b', 'c', 'd']);
    expect(landing.sponsorUrl).toBe('https://github.com/sponsors/acme');
  });
});

describe('buildServerManifest — npm package link edge cases', () => {
  test('links an unscoped but slashed package name', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerName: 'owner/repo-style-name' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.npmPackage).toEqual({
      name: 'owner/repo-style-name',
      url: 'https://www.npmjs.com/package/owner%2Frepo-style-name',
    });
  });

  test('skips npm linking when mcpServerName is an empty string', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerName: '' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.npmPackage).toBeUndefined();
  });
});

describe('buildServerManifest — landing.envExample edge cases', () => {
  test('defaults to an empty envExample array when not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.envExample).toEqual([]);
  });

  test('skips an entry with an empty-string key', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      landing: { envExample: { '': 'should-be-skipped', GOOD_KEY: 'good-value' } },
    });
    expect(manifest.landing.envExample).toEqual([{ key: 'GOOD_KEY', value: 'good-value' }]);
  });
});

describe('buildServerManifest — landing.connectSnippets edge cases', () => {
  test('defaults to an empty object when connectSnippets is not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.landing.connectSnippets).toEqual({});
  });
});

describe('buildServerManifest — prompt args edge cases', () => {
  test('reports an empty args array for a prompt with no args schema', () => {
    const noArgsPrompt = prompt('no_args_prompt', {
      description: 'A prompt with no args.',
      generate: () => [],
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [noArgsPrompt],
    });
    expect(manifest.definitions.prompts[0]?.args).toEqual([]);
  });

  test('omits the description key for an arg field with no .describe() text', () => {
    const undocumentedArgPrompt = prompt('undocumented_prompt', {
      description: 'x',
      args: z.object({ topic: z.string() }),
      generate: () => [],
    });
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [undocumentedArgPrompt],
    });
    const arg = manifest.definitions.prompts[0]?.args[0];
    expect(arg).toEqual({ name: 'topic', required: true });
    expect(arg).not.toHaveProperty('description');
  });
});

describe('buildServerManifest — extensions and public URL passthrough', () => {
  test('surfaces extensions on the manifest when provided', () => {
    const extensions = { 'vendor/my-extension': { enabled: true } };
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
      extensions,
    });
    expect(manifest.extensions).toEqual(extensions);
  });

  test('omits extensions from the manifest when not provided', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest).not.toHaveProperty('extensions');
  });

  test('surfaces transport.publicUrl when config.mcpPublicUrl is set', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpPublicUrl: 'https://mcp.example.com' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.transport.publicUrl).toBe('https://mcp.example.com');
  });

  test('omits transport.publicUrl when config.mcpPublicUrl is unset', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.transport).not.toHaveProperty('publicUrl');
  });

  test('reports the framework identity block', () => {
    const manifest = buildServerManifest({
      config: stubConfig(),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(manifest.framework).toEqual({
      name: FRAMEWORK_NAME,
      version: FRAMEWORK_VERSION,
      homepage: 'https://github.com/cyanheads/mcp-ts-core',
    });
  });
});

describe('buildServerManifest — transport.sessionMode resolution (#357)', () => {
  const manifestFor = (mcpSessionMode: AppConfig['mcpSessionMode'], http = true) =>
    buildServerManifest({
      config: stubConfig({ mcpSessionMode, mcpTransportType: http ? 'http' : 'stdio' }),
      tools: [],
      resources: [],
      prompts: [],
    });

  test('resolves auto to the mode the HTTP transport actually runs in', () => {
    expect(manifestFor('auto').transport.sessionMode).toBe('stateful');
  });

  test('passes an explicitly configured mode through unchanged', () => {
    expect(manifestFor('stateful').transport.sessionMode).toBe('stateful');
    expect(manifestFor('stateless').transport.sessionMode).toBe('stateless');
  });

  test('never advertises auto under stdio either', () => {
    expect(manifestFor('auto', false).transport.sessionMode).toBe('stateful');
    expect(manifestFor('stateless', false).transport.sessionMode).toBe('stateless');
  });
});
