/**
 * @fileoverview Tests for the HTML landing page renderer.
 * Covers the header, the connect panel's per-client snippets, the tool rows and
 * their detail, the gated page, the HTTP handler, and safety invariants (escape
 * behavior under adversarial input). Text, schema, and script behavior have
 * their own suites in `landing-page/`.
 * @module tests/mcp-server/transports/http/landing-page.test
 */

import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { parseHTML } from 'linkedom';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import type { AppConfig } from '@/config/index.js';
import type {
  ManifestPrompt,
  ManifestResource,
  ManifestTool,
  ServerManifest,
} from '@/core/serverManifest.js';
import { buildServerManifest } from '@/core/serverManifest.js';
import {
  createLandingPageHandler,
  renderLandingPage,
} from '@/mcp-server/transports/http/landing-page/index.js';
import { createServerCardHandler } from '@/mcp-server/transports/http/serverCard.js';
import { MODERN_PROTOCOL_REVISION } from '@/mcp-server/types.js';
import { ADVERSARIAL_STRINGS } from '@/testing/fuzz.js';
import { logger } from '@/utils/internal/logger.js';
import { defaultServerManifest } from '../../../../helpers/fixtures.js';

vi.mock('@/utils/internal/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock('@/utils/internal/requestContext.js', () => ({
  toCanonicalContext: (context: Record<string, unknown>) =>
    Object.fromEntries(
      [
        'auth',
        'extra',
        'operation',
        'requestId',
        'sessionId',
        'spanId',
        'tenantId',
        'timestamp',
        'traceId',
      ]
        .filter((k) => context[k] !== undefined)
        .map((k) => [k, context[k]]),
    ),
  withExtra: (ctx: { extra?: Record<string, unknown> }, fields: Record<string, unknown>) => ({
    ...ctx,
    extra: { ...ctx.extra, ...fields },
  }),
  requestContextService: {
    createRequestContext: vi.fn((x) => ({ requestId: 'test', ...x })),
  },
}));

function stubConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    mcpServerName: 'test-server',
    mcpServerVersion: '1.0.0',
    mcpServerDescription: 'A test server',
    environment: 'test',
    mcpTransportType: 'http',
    mcpHttpEndpointPath: '/mcp',
    mcpSessionMode: 'stateless',
    mcpAuthMode: 'none',
    ...overrides,
  } as AppConfig;
}

function makeTool(name: string, extra: Partial<ManifestTool> = {}): ManifestTool {
  return {
    name,
    description: `Description of ${name}`,
    isApp: false,
    requiredFields: [],
    ...extra,
  };
}

function makeResource(name: string, extra: Partial<ManifestResource> = {}): ManifestResource {
  return {
    name,
    description: `Description of ${name}`,
    uriTemplate: `example://${name}/{id}`,
    ...extra,
  };
}

function makePrompt(name: string, extra: Partial<ManifestPrompt> = {}): ManifestPrompt {
  return {
    name,
    description: `Description of ${name}`,
    args: [],
    ...extra,
  };
}

const ORIGIN = 'https://example.com';

/** `defaultServerManifest` with a replaced inventory and landing config. */
function manifestWith({
  landing,
  definitions,
  ...rest
}: Omit<Partial<ServerManifest>, 'definitions' | 'landing'> & {
  definitions?: Partial<ServerManifest['definitions']>;
  landing?: Partial<ServerManifest['landing']>;
} = {}): ServerManifest {
  return {
    ...defaultServerManifest,
    ...rest,
    definitions: { ...defaultServerManifest.definitions, ...definitions },
    landing: { ...defaultServerManifest.landing, ...landing },
  };
}

/** The page as a visitor's browser parses it. */
function renderDocument(manifest: ServerManifest, { degraded = false, origin = ORIGIN } = {}) {
  return parseHTML(renderLandingPage(manifest, origin, degraded)).document;
}

const textOf = (node: { textContent: string | null } | null | undefined): string =>
  (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('renderLandingPage — structure', () => {
  test('returns a complete HTML document', () => {
    const html = renderLandingPage(defaultServerManifest, 'https://example.com');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<head>');
    expect(html).toContain('<body>');
    expect(html).toContain('</html>');
  });

  test('includes the MCP Server Card alternate link', () => {
    const html = renderLandingPage(defaultServerManifest, 'https://example.com');
    expect(html).toContain('<link rel="alternate"');
    expect(html).toContain('/.well-known/mcp.json');
  });

  test('emits a canonical link matching the page URL', () => {
    const html = renderLandingPage(defaultServerManifest, 'https://example.com');
    // pageUrl in render.ts always has a trailing slash on the origin.
    expect(html).toContain('<link rel="canonical" href="https://example.com/" />');
  });

  test('emits og:site_name and og:locale alongside the existing OG tags', () => {
    const html = renderLandingPage(defaultServerManifest, 'https://example.com');
    expect(html).toContain('<meta property="og:site_name" content="test-mcp-server" />');
    expect(html).toContain('<meta property="og:locale" content="en_US" />');
  });

  test('emits a framework generator meta when attribution is on (default)', () => {
    const html = renderLandingPage(defaultServerManifest, 'https://example.com');
    expect(html).toContain(
      `<meta name="generator" content="${defaultServerManifest.framework.name} ${defaultServerManifest.framework.version}" />`,
    );
  });

  test('omits the generator meta when attribution is disabled', () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, attribution: false },
    };
    const html = renderLandingPage(manifest, 'https://example.com');
    expect(html).not.toContain('<meta name="generator"');
  });

  test('uses remote landing logo as Open Graph image', () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: {
        ...defaultServerManifest.landing,
        logo: 'https://cdn.example.com/logo.png',
      },
    };
    const html = renderLandingPage(manifest, 'https://example.com');
    expect(html).toContain(
      '<meta property="og:image" content="https://cdn.example.com/logo.png" />',
    );
    expect(html).not.toContain('<link rel="icon" href="https://cdn.example.com/logo.png" />');
  });

  test("previews a shared link with GitHub's card for the repository, refreshed per version", () => {
    const repoRoot = { url: 'https://github.com/acme/x', owner: 'acme', repo: 'x' };
    const metaOf = (landing: Partial<ServerManifest['landing']>, key: string) =>
      renderDocument(
        manifestWith({
          server: { ...defaultServerManifest.server, version: '2.0.0-rc.1' },
          landing,
        }),
      )
        .querySelector(`meta[property="${key}"], meta[name="${key}"]`)
        ?.getAttribute('content');

    expect(metaOf({ repoRoot }, 'og:image')).toBe(
      'https://opengraph.githubassets.com/2.0.0-rc.1/acme/x',
    );
    expect(metaOf({ repoRoot }, 'twitter:card')).toBe('summary_large_image');

    const logo = 'https://cdn.example.com/logo.png';
    expect(metaOf({ repoRoot, logo }, 'og:image')).toBe(logo);
    expect(metaOf({ repoRoot, logo }, 'twitter:card')).toBe('summary');
    expect(metaOf({}, 'og:image')).toBeUndefined();
    expect(metaOf({}, 'twitter:card')).toBe('summary');
  });

  test('uses image data URI landing logo as favicon', () => {
    const logo = 'data:image/png;base64,aGVsbG8=';
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: {
        ...defaultServerManifest.landing,
        logo,
      },
    };
    const html = renderLandingPage(manifest, 'https://example.com');
    expect(html).toContain(`<link rel="icon" href="${logo}" />`);
    expect(html).not.toContain('<meta property="og:image"');
  });

  test('falls back to the server initial on its accent color as favicon', () => {
    const document = renderDocument(
      manifestWith({
        server: { ...defaultServerManifest.server, name: '@acme/weather-mcp-server' },
        landing: { theme: { accent: '#e85d04' } },
      }),
    );
    const [scheme, svg = ''] = (
      document.querySelector('link[rel=icon]')?.getAttribute('href') ?? ''
    ).split(',');
    expect(scheme).toBe('data:image/svg+xml');
    expect(decodeURIComponent(svg)).toContain('fill="#e85d04"');
    expect(decodeURIComponent(svg)).toContain('>W</text>');
  });
});

describe('renderLandingPage — header', () => {
  const summaryOf = (manifest: ServerManifest) =>
    textOf(renderDocument(manifest).querySelector('.summary'));

  test('names the server and dims its scope and suffix without changing the text', () => {
    const document = renderDocument(
      manifestWith({
        server: { ...defaultServerManifest.server, name: '@acme/weather-mcp-server' },
      }),
    );
    const heading = document.querySelector('h1');
    expect(heading?.textContent).toBe('@acme/weather-mcp-server');
    expect([...(heading?.querySelectorAll('.dim') ?? [])].map(textOf)).toEqual([
      '@acme/',
      '-mcp-server',
    ]);
  });

  test('opens with a publisher bar only when a publisher is set', () => {
    const barOf = (landing: Partial<ServerManifest['landing']>) =>
      renderDocument(manifestWith({ landing })).querySelector('.masthead nav');
    const publisher = {
      name: 'Ada Lovelace',
      href: 'https://ada.example.com',
      serversHref: 'https://ada.example.com/servers',
      github: 'ada',
    };
    const linksIn = (bar: ReturnType<typeof barOf>) =>
      [...(bar?.querySelectorAll('a') ?? [])].map((a) => [textOf(a), a.getAttribute('href')]);

    expect(barOf({})).toBeNull();
    expect(linksIn(barOf({ publisher }))).toEqual([
      ['Ada Lovelace', 'https://ada.example.com'],
      ['@ada', 'https://github.com/ada'],
      ['More MCP servers', 'https://ada.example.com/servers'],
      ['mcp-ts-core', defaultServerManifest.framework.homepage],
    ]);
    expect(
      linksIn(
        barOf({ attribution: false, publisher: { name: 'Acme', href: 'https://acme.example' } }),
      ),
    ).toEqual([['Acme', 'https://acme.example']]);
  });

  test('prefers the landing tagline over the server description', () => {
    const server = { ...defaultServerManifest.server, description: 'From the package.' };
    expect(textOf(renderDocument(manifestWith({ server })).querySelector('.tagline'))).toBe(
      'From the package.',
    );
    expect(
      textOf(
        renderDocument(
          manifestWith({ server, landing: { tagline: 'From the config.' } }),
        ).querySelector('.tagline'),
      ),
    ).toBe('From the config.');
  });

  test.each<[string, ManifestTool[], string]>([
    ['no tools', [], 'No account needed.'],
    [
      'one read-only tool',
      [makeTool('a', { annotations: { readOnlyHint: true } })],
      'Its one tool is read-only. No account needed.',
    ],
    [
      'every tool read-only, one of them off',
      [
        makeTool('a', { annotations: { readOnlyHint: true } }),
        makeTool('b', { annotations: { readOnlyHint: true } }),
        makeTool('c', { annotations: { destructiveHint: true }, disabled: { reason: 'Off.' } }),
      ],
      'All 2 tools are read-only. 1 more is turned off here. No account needed.',
    ],
    [
      'mixed access',
      [
        makeTool('a', { annotations: { readOnlyHint: true } }),
        makeTool('b', { annotations: { readOnlyHint: false } }),
        makeTool('c', { annotations: { readOnlyHint: false, destructiveHint: true } }),
        makeTool('d'),
      ],
      '4 tools: 1 read-only, 1 that writes, 1 that can delete or overwrite, 1 with no declared access. No account needed.',
    ],
    [
      'several of a kind',
      [
        makeTool('a', { annotations: { readOnlyHint: false } }),
        makeTool('b', { annotations: { readOnlyHint: false } }),
        makeTool('c', { disabled: { reason: 'Off.' } }),
        makeTool('d', { disabled: { reason: 'Off.' } }),
      ],
      '2 tools: 2 that write. 2 more are turned off here. No account needed.',
    ],
    [
      'only disabled tools',
      [makeTool('a', { disabled: { reason: 'Off.' } })],
      '1 tool is turned off here. No account needed.',
    ],
    [
      'several disabled tools and no other',
      [
        makeTool('a', { disabled: { reason: 'Off.' } }),
        makeTool('b', { disabled: { reason: 'Off.' } }),
      ],
      '2 tools are turned off here. No account needed.',
    ],
  ])('sums up %s', (_label, tools, expected) => {
    expect(summaryOf(manifestWith({ definitions: { tools } }))).toBe(expected);
  });

  test('says how to sign in, linking the OAuth issuer', () => {
    const oauth = manifestWith({
      auth: { mode: 'oauth', oauthIssuer: 'https://auth.example.com/realms/main' },
    });
    expect(summaryOf(oauth)).toBe('Your client will ask you to sign in at auth.example.com.');
    expect(renderDocument(oauth).querySelector('.summary a')?.getAttribute('href')).toBe(
      'https://auth.example.com/realms/main',
    );
    expect(summaryOf(manifestWith({ auth: { mode: 'oauth' } }))).toBe(
      'Your client will ask you to sign in.',
    );
    expect(summaryOf(manifestWith({ auth: { mode: 'jwt' } }))).toBe('You need a bearer token.');
  });

  test('links the version and repository when the repository is known', () => {
    const config = stubConfig({ mcpServerVersion: '2.5.0' });
    const inventory = { tools: [], resources: [], prompts: [] };
    const known = renderDocument(
      buildServerManifest({
        config: { ...config, mcpServerHomepage: 'https://github.com/acme/x' },
        ...inventory,
      }),
    );
    expect(
      [...known.querySelectorAll('.meta a, footer a')].map((a) => [
        textOf(a),
        a.getAttribute('href'),
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['Version 2.5.0', 'https://github.com/acme/x/releases/tag/v2.5.0'],
        ['Source on GitHub', 'https://github.com/acme/x'],
        ['Changelog', 'https://github.com/acme/x/blob/main/CHANGELOG.md'],
        ['Issues', 'https://github.com/acme/x/issues'],
      ]),
    );

    const unknown = renderDocument(buildServerManifest({ config, ...inventory }));
    expect(textOf(unknown.querySelector('.meta'))).toContain('Version 2.5.0');
    expect(unknown.querySelectorAll('.meta a')).toHaveLength(0);
  });
});

describe('renderLandingPage — footer', () => {
  test('opens external links in a new tab and same-origin ones in place', () => {
    const document = renderDocument(
      manifestWith({
        landing: {
          links: [
            { href: 'https://status.example.com', label: 'Status', external: true },
            { href: '/docs', label: 'Docs', external: false },
          ],
        },
      }),
    );
    const [status, docs] = [...document.querySelectorAll('footer .links a')];
    expect(status?.getAttribute('target')).toBe('_blank');
    expect(status?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(docs?.getAttribute('href')).toBe('/docs');
    expect(docs?.hasAttribute('target')).toBe(false);
  });

  test('links the npm page of a scoped package', () => {
    const manifest = buildServerManifest({
      config: stubConfig({ mcpServerName: '@acme/demo' }),
      tools: [],
      resources: [],
      prompts: [],
    });
    expect(renderLandingPage(manifest, ORIGIN)).toContain('npmjs.com/package/%40acme%2Fdemo');
  });

  test('says what the framework is and how to start with it, unless attribution is off', () => {
    const { framework } = defaultServerManifest;
    const credited = renderDocument(defaultServerManifest).querySelector('.attribution');
    expect(textOf(credited)).toContain(`This server runs on mcp-ts-core ${framework.version}`);
    expect(credited?.querySelector('a')?.getAttribute('href')).toBe(framework.homepage);
    expect(credited?.querySelector('pre')?.textContent).toBe('bunx @cyanheads/mcp-ts-core init');
    expect(credited?.querySelector('[data-copy]')?.getAttribute('data-copy')).toBe(
      credited?.querySelector('pre')?.id,
    );

    const uncredited = renderDocument(manifestWith({ landing: { attribution: false } }));
    expect(textOf(uncredited.body)).not.toContain('mcp-ts-core');
    expect(uncredited.querySelector('.credits')).toBeNull();
  });

  const creditsOf = (landing: Partial<ServerManifest['landing']>) =>
    renderDocument(manifestWith({ landing: { attribution: false, ...landing } })).querySelector(
      '.credits',
    );
  const linksOf = (element: ReturnType<typeof creditsOf>) =>
    [...(element?.querySelectorAll('a') ?? [])].map((a) => [textOf(a), a.getAttribute('href')]);
  const related = [
    { name: 'tides', href: 'https://tides.example.com/', description: 'Tide tables' },
    { name: 'maps', href: 'https://maps.example.com/' },
  ];
  const publisher = {
    name: 'Ada Lovelace',
    href: 'https://ada.example.com',
    serversHref: 'https://ada.example.com/servers',
  };

  test('lists the related servers, then who makes them', () => {
    const credits = creditsOf({ related, publisher });
    expect(textOf(credits?.querySelector('h2'))).toBe('Goes well with');
    expect([...(credits?.querySelectorAll('li') ?? [])].map(textOf)).toEqual([
      'tides Tide tables',
      'maps',
    ]);
    expect(linksOf(credits)).toEqual([
      ['tides', 'https://tides.example.com/'],
      ['maps', 'https://maps.example.com/'],
      ['All servers', 'https://ada.example.com/servers'],
      ['Ada Lovelace', 'https://ada.example.com'],
    ]);
  });

  test('names the publisher with no related servers, and related servers with no publisher', () => {
    expect(textOf(creditsOf({ publisher })?.querySelector('p'))).toBe(
      'Ada Lovelace makes this and other MCP servers.',
    );
    const { serversHref: _, ...soloPublisher } = publisher;
    expect(textOf(creditsOf({ publisher: soloPublisher })?.querySelector('p'))).toBe(
      'Ada Lovelace makes this server.',
    );
    expect(textOf(creditsOf({ related, publisher: soloPublisher })?.querySelector('p'))).toBe(
      'Made by Ada Lovelace',
    );
    expect(creditsOf({ related })?.querySelector('p')).toBeNull();
  });

  test('puts the publisher handle after the name', () => {
    const credits = creditsOf({ related, publisher: { ...publisher, github: 'ada' } });
    expect(textOf(credits?.querySelector('p'))).toBe('All servers by Ada Lovelace (@ada)');
    expect(linksOf(credits)).toContainEqual(['@ada', 'https://github.com/ada']);
  });

  test('links sponsorship only for a server that declares funding', () => {
    const footerLinks = (sponsorUrl?: string) =>
      linksOf(
        renderDocument(
          manifestWith({ landing: { ...(sponsorUrl && { sponsorUrl }) } }),
        ).querySelector('footer .links'),
      );
    expect(footerLinks('https://github.com/sponsors/acme')).toContainEqual([
      'Sponsor',
      'https://github.com/sponsors/acme',
    ]);
    expect(footerLinks().map(([label]) => label)).not.toContain('Sponsor');
  });
});

describe('renderLandingPage — connect panel', () => {
  const snippetOf = (document: ReturnType<typeof renderDocument>, id: string) =>
    document.getElementById(`connect-snippet-${id}`)?.textContent ?? '';
  const installOf = (document: ReturnType<typeof renderDocument>, id: string) =>
    document.querySelector(`[data-client="${id}"] a.button`)?.getAttribute('href') ?? undefined;
  const howOf = (document: ReturnType<typeof renderDocument>, id: string) =>
    textOf(document.querySelector(`[data-client="${id}"] .how`));
  const tabsOf = (document: ReturnType<typeof renderDocument>) =>
    [...document.querySelectorAll('[name=client]')].map((tab) => tab.getAttribute('value'));

  const published = manifestWith({
    landing: {
      envExample: [
        { key: 'API_KEY', value: 'your-api-key' },
        { key: 'ADMIN_EMAIL', value: 'you@example.com' },
      ],
      npmPackage: {
        name: '@acme/my-server',
        url: 'https://www.npmjs.com/package/@acme/my-server',
      },
    },
  });

  test('pairs every tab with a panel, selects the first, and styles each pair', () => {
    const html = renderLandingPage(defaultServerManifest, ORIGIN);
    const { document } = parseHTML(html);
    const tabs = tabsOf(document);
    expect(tabs).toEqual([
      'claude',
      'claude-app',
      'codex',
      'vscode',
      'antigravity',
      'gemini-app',
      'http',
      'stdio',
      'curl',
    ]);
    expect(
      [...document.querySelectorAll('[data-client]')].map((panel) =>
        panel.getAttribute('data-client'),
      ),
    ).toEqual(tabs);
    expect(
      [...document.querySelectorAll('[name=client][checked]')].map((tab) =>
        tab.getAttribute('value'),
      ),
    ).toEqual(['claude']);
    for (const id of tabs) {
      expect(html).toContain(`.connect:has([value="${id}"]:checked) [data-client="${id}"]`);
    }
  });

  test('derives each client command and config from the endpoint', () => {
    const document = renderDocument(published);
    const url = 'https://example.com/mcp';
    expect(document.getElementById('endpoint')?.textContent).toBe(url);
    expect(snippetOf(document, 'claude')).toBe(
      `claude mcp add --transport http test-mcp-server ${url}`,
    );
    expect(snippetOf(document, 'claude-app')).toBe(url);
    expect(snippetOf(document, 'codex')).toBe(`codex mcp add test-mcp-server --url ${url}`);
    expect(snippetOf(document, 'antigravity')).toBe(`agy mcp add test-mcp-server ${url}`);
    expect(snippetOf(document, 'gemini-app')).toBe(url);
    expect(JSON.parse(snippetOf(document, 'vscode'))).toEqual({
      mcpServers: { 'test-mcp-server': { type: 'http', url, tools: ['*'] } },
    });
    expect(JSON.parse(snippetOf(document, 'http'))).toEqual({
      mcpServers: { 'test-mcp-server': { type: 'http', url } },
    });
  });

  test('runs the published package over stdio with its env, and bridges otherwise', () => {
    expect(JSON.parse(snippetOf(renderDocument(published), 'stdio'))).toEqual({
      mcpServers: {
        'test-mcp-server': {
          command: 'bunx',
          args: ['@acme/my-server@latest'],
          env: { API_KEY: 'your-api-key', ADMIN_EMAIL: 'you@example.com' },
        },
      },
    });
    expect(JSON.parse(snippetOf(renderDocument(defaultServerManifest), 'stdio'))).toEqual({
      mcpServers: {
        'test-mcp-server': { command: 'bunx', args: ['mcp-remote', 'https://example.com/mcp'] },
      },
    });
  });

  test('offers one-click install in the scheme VS Code registers', () => {
    const document = renderDocument(defaultServerManifest);

    const [scheme, query = ''] = (installOf(document, 'vscode') ?? '').split('?');
    expect(scheme).toBe('vscode:mcp/install');
    expect(JSON.parse(decodeURIComponent(query))).toEqual({
      name: 'test-mcp-server',
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  test('leaves the Claude and Gemini apps out when their servers cannot reach the endpoint', () => {
    const document = renderDocument(defaultServerManifest, { origin: 'http://localhost:3010' });
    expect(tabsOf(document)).toEqual([
      'claude',
      'codex',
      'vscode',
      'antigravity',
      'http',
      'stdio',
      'curl',
    ]);
  });

  test.each([
    { mode: 'none', shown: true },
    { mode: 'oauth', shown: true },
    { mode: 'jwt', shown: false },
  ] as const)('offers the Gemini app on a $mode server: $shown', ({ mode, shown }) => {
    const tabs = tabsOf(renderDocument(manifestWith({ auth: { mode } })));
    expect(tabs.includes('gemini-app')).toBe(shown);
    expect(tabs).toContain('claude-app');
  });

  test('carries a token placeholder on a bearer-token server, with no one-click install', () => {
    const document = renderDocument(manifestWith({ auth: { mode: 'jwt' } }));
    const url = 'https://example.com/mcp';
    const header = '--header "Authorization: Bearer YOUR_TOKEN"';
    expect(snippetOf(document, 'claude')).toBe(
      `claude mcp add --transport http test-mcp-server ${url} ${header}`,
    );
    // The CLI rejects a flag placed after the name.
    expect(snippetOf(document, 'antigravity')).toBe(`agy mcp add ${header} test-mcp-server ${url}`);
    expect(snippetOf(document, 'codex')).toBe(
      `codex mcp add test-mcp-server --url ${url} --bearer-token-env-var MCP_BEARER_TOKEN`,
    );
    expect(howOf(document, 'codex')).toContain('MCP_BEARER_TOKEN');
    expect(howOf(document, 'claude-app')).toContain(
      'Bearer YOUR_TOKEN as the authorization request header',
    );
    for (const id of ['vscode', 'http']) {
      expect(JSON.parse(snippetOf(document, id)).mcpServers['test-mcp-server']).toMatchObject({
        url,
        headers: { Authorization: 'Bearer YOUR_TOKEN' },
      });
    }
    expect(JSON.parse(snippetOf(document, 'stdio')).mcpServers['test-mcp-server'].args).toEqual([
      'mcp-remote',
      url,
      '--header',
      'Authorization: Bearer YOUR_TOKEN',
    ]);
    expect(snippetOf(document, 'curl')).toContain('-H "Authorization: Bearer YOUR_TOKEN"');
    expect(document.querySelectorAll('.panel a.button')).toHaveLength(0);
  });

  test.each([
    ['My Catalog', 'My-Catalog'],
    ['@acme/io.acme.catalog', 'io-acme-catalog'],
    [`Ada's "best" $(id)`, 'Ada-s-best-id'],
    ['天気', 'mcp-server'],
  ])('lists a server named %s under letters, digits, hyphens, and underscores', (name, alias) => {
    const document = renderDocument(
      manifestWith({ server: { ...defaultServerManifest.server, name } }),
    );
    const url = 'https://example.com/mcp';
    expect(snippetOf(document, 'claude')).toBe(`claude mcp add --transport http ${alias} ${url}`);
    expect(snippetOf(document, 'codex')).toBe(`codex mcp add ${alias} --url ${url}`);
    expect(Object.keys(JSON.parse(snippetOf(document, 'http')).mcpServers)).toEqual([alias]);
  });

  test('quotes an endpoint a shell would not read as one word', () => {
    const document = parseHTML(
      renderLandingPage(manifestWith({}), "http://[::1]:3010/it's$(id)"),
    ).document;
    const quoted = `'http://[::1]:3010/it'\\''s$(id)/mcp'`;
    expect(snippetOf(document, 'claude')).toBe(
      `claude mcp add --transport http test-mcp-server ${quoted}`,
    );
    expect(snippetOf(document, 'codex')).toBe(`codex mcp add test-mcp-server --url ${quoted}`);
    expect(snippetOf(document, 'antigravity')).toBe(`agy mcp add test-mcp-server ${quoted}`);
    expect(snippetOf(document, 'curl')).toContain(`curl -X POST ${quoted} `);
  });

  test('uses an operator override verbatim and drops that tab one-click install', () => {
    const document = renderDocument(
      manifestWith({
        landing: { connectSnippets: { vscode: '{"custom":  "shape"}', curl: 'curl-custom' } },
      }),
    );
    expect(snippetOf(document, 'vscode')).toBe('{"custom":  "shape"}');
    expect(installOf(document, 'vscode')).toBeUndefined();
    expect(snippetOf(document, 'curl')).toBe('curl-custom');
    // An unset tab still derives its own.
    expect(snippetOf(document, 'codex')).toContain('codex mcp add test-mcp-server');
  });

  test.each([
    {
      id: 'claude',
      standIn: 'YOUR_TOKEN',
      sentence: 'Put your token in place of YOUR_TOKEN, then run in a terminal',
      after: '',
    },
    {
      id: 'codex',
      standIn: 'MCP_BEARER_TOKEN',
      sentence:
        'Put your token in the MCP_BEARER_TOKEN environment variable, then run in a terminal',
      after: '',
    },
    {
      id: 'antigravity',
      standIn: 'YOUR_TOKEN',
      sentence: 'Put your token in place of YOUR_TOKEN, then run in a terminal',
      after: '. The Antigravity app and IDE read the same config',
    },
  ] as const)(
    'says where the token goes in the $id command, unless an override leaves $standIn out',
    ({ id, standIn, sentence, after }) => {
      const howWith = (override?: string, mode: 'jwt' | 'none' = 'jwt') =>
        howOf(
          renderDocument(
            manifestWith({
              auth: { mode },
              landing: { connectSnippets: override ? { [id]: override } : {} },
            }),
          ),
          id,
        );
      expect(howWith()).toBe(`${sentence}${after}`);
      expect(howWith(`custom --token ${standIn}`)).toBe(`${sentence}${after}`);
      expect(howWith('custom --token $DEMO_KEY')).toBe(`Run in a terminal${after}`);
      expect(howWith(undefined, 'none')).toBe(`Run in a terminal${after}`);
    },
  );

  test('curl sends a legacy initialize handshake, never the modern per-request revision', () => {
    // What the real manifest advertises: the modern revision leads the ladder
    // and is `latestVersion`, but `initialize` does not accept it.
    const curl = snippetOf(
      renderDocument(
        manifestWith({
          protocol: {
            supportedVersions: [MODERN_PROTOCOL_REVISION, ...SUPPORTED_PROTOCOL_VERSIONS],
            latestVersion: MODERN_PROTOCOL_REVISION,
          },
        }),
      ),
      'curl',
    );
    expect(curl).toContain('curl -X POST https://example.com/mcp');
    expect(curl).toContain('-H "Accept: application/json, text/event-stream"');
    expect(curl).toContain(`"protocolVersion":"${LATEST_PROTOCOL_VERSION}"`);
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(LATEST_PROTOCOL_VERSION);
    expect(curl).not.toContain(MODERN_PROTOCOL_REVISION);
    expect(curl).not.toContain('MCP-Protocol-Version');
  });

  test('keeps the whole body inside one Cloudflare email_off pair', () => {
    const html = renderLandingPage(published, ORIGIN);
    const start = html.indexOf('<!--email_off-->');
    const end = html.indexOf('<!--/email_off-->');
    expect(html.split('email_off-->')).toHaveLength(3);
    expect(html.slice(start, end)).toContain('you@example.com');
    expect(html.slice(start, end)).toContain('<footer>');
  });

  test('tabs do not advertise a partial ARIA tab pattern', () => {
    expect(renderDocument(defaultServerManifest).querySelectorAll('[role^=tab]')).toHaveLength(0);
  });
});

describe('renderLandingPage — tools', () => {
  const rowOf = (tool: ManifestTool, siblings: ManifestTool[] = []) => {
    const document = renderDocument(manifestWith({ definitions: { tools: [tool, ...siblings] } }));
    const row = document.getElementById(`tool-${tool.name}`);
    if (!row) throw new Error(`no row for ${tool.name}`);
    return row;
  };
  const codeOf = (row: ReturnType<typeof rowOf>, id: string) =>
    row.querySelector(`pre[id="${id}"]`)?.textContent ?? '';

  test('writes each tool as a signature, in registration order', () => {
    const input = (...names: string[]) => ({
      type: 'object',
      properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
    });
    const document = renderDocument(
      manifestWith({
        definitions: {
          tools: [
            makeTool('wx_zulu', {
              inputSchema: input('lat', 'lon', 'days', 'units'),
              requiredFields: ['lat', 'lon'],
            }),
            makeTool('wx_alpha', { inputSchema: input('query'), requiredFields: [] }),
            makeTool('wx_ping', { inputSchema: input() }),
          ],
        },
      }),
    );
    expect([...document.querySelectorAll('[data-tool] .signature')].map(textOf)).toEqual([
      'wx_zulu(lat, lon, 2 optional)',
      'wx_alpha(1 optional)',
      'wx_ping()',
    ]);
    expect(
      [...document.querySelectorAll('[data-tool] .name .dim')].map((dim) => dim.textContent),
    ).toEqual(['wx_', 'wx_', 'wx_']);
  });

  test('shows the whole description when open, and only its first sentence when closed', () => {
    const row = rowOf(makeTool('t', { description: 'Finds a thing. Takes `id` only. Slow.' }));
    expect(textOf(row.querySelector('.brief'))).toContain('Finds a thing.');
    expect(textOf(row.querySelector('.brief'))).not.toContain('Slow.');
    expect([...row.querySelectorAll('.description p')].map(textOf)).toEqual([
      'Finds a thing.',
      'Takes id only.',
      'Slow.',
    ]);
    expect(row.querySelector('.description code')?.textContent).toBe('id');
  });

  test.each<[string, ManifestTool['annotations'], string, string | undefined]>([
    ['readOnlyHint', { readOnlyHint: true }, 'read', undefined],
    ['readOnlyHint: false', { readOnlyHint: false }, 'write', 'Writes'],
    [
      'destructiveHint',
      { readOnlyHint: false, destructiveHint: true },
      'destructive',
      'Destructive',
    ],
    // No claim either way: neither `write` nor the spec's destructive default.
    ['no annotations', undefined, 'unspecified', 'Access not declared'],
  ])(
    'labels a closed row for %s only when it is not read-only',
    (_l, annotations, access, label) => {
      const row = rowOf(makeTool('t', annotations ? { annotations } : {}));
      expect(row.getAttribute('data-access')).toBe(access);
      expect(row.querySelector('.brief .access')?.textContent).toBe(label);
      expect(textOf(row.querySelector('.facts'))).toBe(label ?? 'Read-only');
    },
  );

  test('states the other facts a caller weighs', () => {
    const row = rowOf(
      makeTool('t', {
        annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
        auth: ['tool:t:read', 'tool:t:write'],
        isApp: true,
      }),
    );
    expect([...row.querySelectorAll('.facts > span')].map(textOf)).toEqual([
      'Writes',
      'Safe to repeat',
      'Reaches outside services',
      'MCP App',
      'Needs scope tool:t:read, tool:t:write',
    ]);
  });

  test('says nothing of repeating a read, or of the undeclared access of a disabled tool', () => {
    const factsOf = (tool: ManifestTool) =>
      [...rowOf(tool).querySelectorAll('.facts > span')].map(textOf);
    expect(
      factsOf(makeTool('t', { annotations: { readOnlyHint: true, idempotentHint: true } })),
    ).toEqual(['Read-only']);
    expect(factsOf(makeTool('t', { disabled: { reason: 'Off.' } }))).toEqual(['Turned off']);
  });

  test('explains a disabled tool and how to turn it on, without an example call', () => {
    const row = rowOf(
      makeTool('submit', {
        annotations: { readOnlyHint: false },
        disabled: {
          reason: 'Writes are turned off in this deployment.',
          hint: 'BRAPI_ENABLE_WRITES=true',
          since: 'v2.1',
        },
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      }),
    );
    expect(row.getAttribute('data-access')).toBe('disabled');
    expect(textOf(row.querySelector('.brief .access'))).toBe('Turned off');
    expect([...row.querySelectorAll('.facts > span')].map(textOf)).toEqual([
      'Turned off',
      'Writes when on',
    ]);
    expect([...row.querySelectorAll('.notice p')].map(textOf)).toEqual([
      'Writes are turned off in this deployment. Since v2.1.',
      'To turn it on: BRAPI_ENABLE_WRITES=true',
    ]);
    expect(row.querySelector('pre[id="call-submit"]')).toBeNull();
    expect(row.querySelector('pre[id="schema-submit"]')).not.toBeNull();
  });

  test('offers the access filter only when callable tools differ', () => {
    const read = makeTool('a', { annotations: { readOnlyHint: true } });
    const write = makeTool('b', { annotations: { readOnlyHint: false } });
    const off = makeTool('c', { disabled: { reason: 'Off.' } });
    const filterOf = (...tools: ManifestTool[]) =>
      [
        ...renderDocument(manifestWith({ definitions: { tools } })).querySelectorAll(
          '.filter label',
        ),
      ].map(textOf);
    expect(filterOf(read, off)).toEqual([]);
    expect(filterOf(read, write, off)).toEqual(['All', 'Read-only 1', 'Writes 1', 'Turned off 1']);
  });

  test('offers search once the list is long enough to need it', () => {
    const tools = Array.from({ length: 6 }, (_, i) => makeTool(`t${i}`));
    const hasSearch = (count: number) =>
      renderDocument(manifestWith({ definitions: { tools: tools.slice(0, count) } })).querySelector(
        '[data-search]',
      ) !== null;
    expect(hasSearch(5)).toBe(false);
    expect(hasSearch(6)).toBe(true);
  });

  test('gives an example call with every required input', () => {
    const row = rowOf(makeTool('my_action', { requiredFields: ['target', 'mode'] }));
    expect(JSON.parse(codeOf(row, 'call-my_action'))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'my_action', arguments: { target: '<target>', mode: '<mode>' } },
    });
  });

  // `requiredFields` for a discriminated union is the intersection across
  // variants (the discriminator alone), a call no variant accepts.
  test('shows each variant of a discriminated-union input, and the first as the example', () => {
    const [entry] = buildServerManifest({
      config: stubConfig(),
      tools: [
        {
          name: 'record_lookup',
          description: 'x',
          input: z.discriminatedUnion('mode', [
            z.object({ mode: z.literal('by_id'), id: z.string(), verbose: z.boolean().optional() }),
            z.object({ mode: z.literal('by_name'), name: z.string() }),
          ]),
          output: z.object({ r: z.string() }),
          handler: async () => ({ r: '' }),
        },
      ] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    }).definitions.tools;
    const row = rowOf(entry as ManifestTool);
    expect(textOf(row.querySelector('.signature'))).toBe('record_lookup(mode, 2 variants)');
    expect([...row.querySelectorAll('.inputs h5')].map(textOf)).toEqual([
      'With mode "by_id", required',
      'With mode "by_id", optional',
      'With mode "by_name", required',
    ]);
    expect(JSON.parse(codeOf(row, 'call-record_lookup')).params.arguments).toEqual({
      mode: 'by_id',
      id: '<id>',
    });
  });

  test('reads the variants of a union whose options are shared schemas', () => {
    const [entry] = buildServerManifest({
      config: stubConfig(),
      tools: [
        {
          name: 'shared_lookup',
          description: 'x',
          input: z.discriminatedUnion('mode', [
            z
              .object({ mode: z.literal('by_id'), id: z.string() })
              .meta({ id: 'LandingLookupById' }),
            z
              .object({ mode: z.literal('by_name'), name: z.string() })
              .meta({ id: 'LandingLookupByName' }),
          ]),
          output: z.object({ r: z.string() }),
          handler: async () => ({ r: '' }),
        },
      ] as Parameters<typeof buildServerManifest>[0]['tools'],
      resources: [],
      prompts: [],
    }).definitions.tools;
    const row = rowOf(entry as ManifestTool);
    expect([...row.querySelectorAll('.inputs h5, .inputs .field-name')].map(textOf)).toEqual([
      'With mode "by_id", required',
      'mode',
      'id',
      'With mode "by_name", required',
      'mode',
      'name',
    ]);
    expect(JSON.parse(codeOf(row, 'call-shared_lookup')).params.arguments).toEqual({
      mode: 'by_id',
      id: '<id>',
    });
  });

  test('carries the input schema whole, and lists the fields it returns', () => {
    const inputSchema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
    const row = rowOf(
      makeTool('t', {
        inputSchema,
        requiredFields: ['q'],
        outputSchema: {
          type: 'object',
          properties: { total: { type: 'number' }, items: { type: 'array' } },
        },
      }),
    );
    expect(JSON.parse(codeOf(row, 'schema-t'))).toEqual(inputSchema);
    expect([...row.querySelectorAll('.more > summary')].map(textOf)).toEqual([
      'Returns2 fields',
      'Example callJSON-RPC',
      'Input schemaJSON Schema',
    ]);
  });

  test('links the source when it is known', () => {
    const sourceUrl = 'https://github.com/acme/x/blob/main/tool.ts';
    expect(rowOf(makeTool('x', { sourceUrl })).querySelector('.source')?.getAttribute('href')).toBe(
      sourceUrl,
    );
    expect(rowOf(makeTool('x')).querySelector('.source')).toBeNull();
  });
});

describe('renderLandingPage — resources, prompts, and extensions', () => {
  test('leaves out the sections a server has nothing for', () => {
    const document = renderDocument(defaultServerManifest);
    expect(document.querySelectorAll('main > section')).toHaveLength(0);
  });

  test('lists a resource with its URI, name, media type, source, and stable anchor', () => {
    const sourceUrl = 'https://github.com/acme/demo/blob/main/inventory.resource.ts';
    const document = renderDocument(
      manifestWith({
        definitions: {
          resources: [
            makeResource('inventory_items', {
              description: 'Inventory item lookup. Refreshed nightly.',
              mimeType: 'application/json',
              sourceUrl,
              uriTemplate: 'inventory://items/{itemId}/details',
            }),
            makeResource('plain_resource', { uriTemplate: 'plain://{id}' }),
          ],
        },
      }),
    );
    const row = document.getElementById('resource-inventory-items-itemid-details');
    expect(textOf(row?.querySelector('.signature'))).toBe('inventory://items/{itemId}/details');
    expect([...(row?.querySelectorAll('.facts > *') ?? [])].map(textOf)).toEqual([
      'inventory_items',
      'application/json',
      'View source',
    ]);
    expect(row?.querySelector('.source')?.getAttribute('href')).toBe(sourceUrl);
    expect(textOf(row)).toContain('Inventory item lookup. Refreshed nightly.');

    const plain = document.getElementById('resource-plain-id');
    expect([...(plain?.querySelectorAll('.facts > *') ?? [])].map(textOf)).toEqual([
      'plain_resource',
    ]);
  });

  test('lists a prompt with its required and optional arguments', () => {
    const document = renderDocument(
      manifestWith({
        definitions: {
          prompts: [
            makePrompt('code_review', {
              description: 'Review a patch.',
              args: [
                { name: 'language', required: false },
                { name: 'diff', required: true, description: 'Patch diff to review.' },
              ],
            }),
            makePrompt('summarize'),
          ],
        },
      }),
    );
    const row = document.getElementById('prompt-code_review');
    expect([...(row?.querySelectorAll('h5, .field-name') ?? [])].map(textOf)).toEqual([
      'Required',
      'diff',
      'Optional',
      'language',
    ]);
    expect(textOf(row)).toContain('Patch diff to review.');
    expect(document.getElementById('prompt-summarize')?.querySelector('.fields')).toBeNull();
  });

  test('shows each extension beside its configuration', () => {
    const document = renderDocument(
      manifestWith({ extensions: { 'vendor/widget': { mode: 'advanced' } } }),
    );
    const section = document.querySelector('[aria-labelledby=section-extensions]');
    expect(textOf(section?.querySelector('h3'))).toBe('vendor/widget');
    expect(JSON.parse(section?.querySelector('pre')?.textContent ?? '')).toEqual({
      mode: 'advanced',
    });
  });

  test('escapes adversarial resource and prompt fields', () => {
    const evil = '"><img src=x onerror=alert(1)>';
    const document = renderDocument(
      manifestWith({
        definitions: {
          resources: [
            makeResource(evil, { description: evil, uriTemplate: `evil://${evil}/{id}` }),
          ],
          prompts: [
            makePrompt(evil, {
              description: evil,
              args: [{ name: evil, required: true, description: evil }],
            }),
          ],
        },
      }),
    );
    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(textOf(document.querySelector('.field-name'))).toBe(evil);
  });
});

describe('renderLandingPage — gated page', () => {
  test('keeps the connect panel and leaves out the inventory and its counts', () => {
    const document = renderDocument(
      manifestWith({
        auth: { mode: 'oauth', oauthIssuer: 'https://auth.example.com' },
        definitions: {
          tools: [makeTool('hidden_tool', { annotations: { readOnlyHint: true } })],
          resources: [makeResource('hidden_resource')],
          prompts: [makePrompt('hidden_prompt')],
        },
        extensions: { 'vendor/hidden': {} },
      }),
      { degraded: true },
    );
    expect(textOf(document.querySelector('.summary'))).toBe(
      'Your client will ask you to sign in at auth.example.com.',
    );
    expect(document.getElementById('connect-snippet-claude')?.textContent).toContain(
      'https://example.com/mcp',
    );
    expect(textOf(document.querySelector('main'))).toContain(
      "The tools aren't listed here. Connect a client to see them.",
    );
    expect(document.toString()).not.toMatch(/hidden_(tool|resource|prompt)|vendor\/hidden/);
  });

  test('shows the snippets and env values the operator set', () => {
    const document = renderDocument(
      manifestWith({
        landing: {
          connectSnippets: { claude: 'claude mcp add custom' },
          envExample: [{ key: 'API_KEY', value: 'your-api-key' }],
          npmPackage: { name: '@acme/x', url: 'https://www.npmjs.com/package/@acme/x' },
        },
      }),
      { degraded: true },
    );
    expect(document.getElementById('connect-snippet-claude')?.textContent).toBe(
      'claude mcp add custom',
    );
    expect(document.getElementById('connect-snippet-stdio')?.textContent).toContain(
      '"API_KEY": "your-api-key"',
    );
  });
});

describe('createLandingPageHandler — HTTP behavior', () => {
  test('serves HTML with proper headers (public mode)', async () => {
    const app = new Hono();
    app.get('/', createLandingPageHandler(defaultServerManifest));
    const response = await app.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.get('vary')).toBeNull();
  });

  test('emits private Cache-Control + Vary when requireAuth is set', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));
    const response = await app.fetch(new Request('https://example.com/'));
    expect(response.headers.get('cache-control')).toBe('private, max-age=60');
    expect(response.headers.get('vary')).toBe('Authorization');
  });

  test('serves full body only when bearer token validates', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
      definitions: {
        tools: [makeTool('hidden_tool')],
        resources: [],
        prompts: [],
      },
    };
    const authStrategy = {
      verify: vi.fn(async (token: string) => {
        if (token !== 'valid-token') throw new Error('invalid token');
        return { clientId: 'c', scopes: [], subject: 's' } as any;
      }),
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest, authStrategy));

    const response = await app.fetch(
      new Request('https://example.com/', {
        headers: { Authorization: 'Bearer valid-token' },
      }),
    );
    const body = await response.text();
    expect(body).toContain('tool-hidden_tool');
    expect(authStrategy.verify).toHaveBeenCalledWith('valid-token');
  });

  test('serves degraded body when bearer token fails verification', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
      definitions: {
        tools: [makeTool('hidden_tool')],
        resources: [],
        prompts: [],
      },
    };
    const authStrategy = {
      verify: vi.fn(async () => {
        throw new Error('invalid token');
      }),
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest, authStrategy));

    const response = await app.fetch(
      new Request('https://example.com/', {
        headers: { Authorization: 'Bearer anything' },
      }),
    );
    const body = await response.text();
    expect(body).not.toContain('tool-hidden_tool');
    expect(body).not.toContain('Description of hidden_tool');
  });

  test('serves degraded body to unauthenticated callers when gated', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
      definitions: {
        tools: [makeTool('hidden_tool')],
        resources: [],
        prompts: [],
      },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));
    const response = await app.fetch(new Request('https://example.com/'));
    const body = await response.text();
    // The tool's row anchor shouldn't render when degraded.
    expect(body).not.toContain('tool-hidden_tool');
    expect(body).not.toContain('Description of hidden_tool');
  });

  test('serves degraded body for everyone when requireAuth is set but no auth strategy is configured', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
      definitions: {
        tools: [makeTool('hidden_tool')],
        resources: [],
        prompts: [],
      },
    };
    const app = new Hono();
    // No auth strategy passed — header-presence alone must not unlock.
    app.get('/', createLandingPageHandler(manifest));
    const response = await app.fetch(
      new Request('https://example.com/', {
        headers: { Authorization: 'Bearer any-token-here' },
      }),
    );
    const body = await response.text();
    expect(body).not.toContain('tool-hidden_tool');
    expect(body).not.toContain('Description of hidden_tool');
  });

  test('uses manifest.transport.publicUrl when set (proxied deployment)', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      transport: {
        ...defaultServerManifest.transport,
        publicUrl: 'https://mcp.example.com',
      },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));

    // Inbound request arrives over http (simulating proxy → container hop)
    const response = await app.fetch(new Request('http://internal.container/'));
    const body = await response.text();

    expect(body).toContain('https://mcp.example.com/mcp');
    expect(body).not.toContain('http://internal.container');
  });
});

describe('renderLandingPage — safety', () => {
  test.each(ADVERSARIAL_STRINGS)('survives adversarial string: %s', (evil) => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      server: { ...defaultServerManifest.server, name: evil, description: evil },
      landing: { ...defaultServerManifest.landing, tagline: evil },
      definitions: {
        tools: [makeTool(evil || 'x', { description: evil })],
        resources: [],
        prompts: [],
      },
    };
    const html = renderLandingPage(manifest, 'https://example.com');

    /**
     * The framework emits exactly two script elements: the JSON-LD block in
     * the head, then the page script at the end of the body. Any injected
     * `<script` adds to this list — scrubbing every `<script>…</script>`
     * block instead would erase the injection along with our own.
     */
    expect(html.match(/<script[\s>]/gi)).toEqual(['<script ', '<script>']);
    expect(html).toContain('<script type="application/ld+json">');
    const scrubbed = html.replace(/<script\b[\s\S]*?<\/script>/g, '');

    // When the adversarial payload contains `<`, it must be escaped in the
    // rendered output — no literal `<img`, `<svg`, … injection.
    if (/<(script|img|iframe|svg|object|embed)/i.test(evil)) {
      expect(scrubbed).not.toMatch(/<(script|img|iframe|svg|object|embed)[\s>]/i);
    }

    // Document structure is preserved.
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  test('drops a CSS-injection accent for the default one', () => {
    // Direct ServerManifest construction bypasses buildServerManifest's
    // validation, so renderStyles is the last line of defense. Expect the
    // malicious payload to be fully dropped and the default accent used instead.
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: {
        ...defaultServerManifest.landing,
        theme: { accent: `red; } body { background: red; /* attack */` },
      },
    };
    const html = renderLandingPage(manifest, 'https://example.com');
    // Check inside the <style> block only — the raw payload still appears
    // (escaped) inside `<meta name="theme-color" content="...">` as a
    // stringly-attribute, which is safe but would false-positive a naive
    // substring match against the whole document.
    const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    expect(styleBlock).not.toContain('red; } body');
    expect(styleBlock).not.toContain('/* attack */');
    expect(styleBlock).not.toContain('background: red');
    expect(styleBlock).toContain('--accent: oklch(from #0e7490 l c h / 1);');
  });
});

describe('createLandingPageHandler — security headers', () => {
  test('sets a strict Content-Security-Policy', async () => {
    const app = new Hono();
    app.get('/', createLandingPageHandler(defaultServerManifest));
    const response = await app.fetch(new Request('https://example.com/'));
    const csp = response.headers.get('content-security-policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain("img-src 'self' data: https:");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  test('CSP is present on degraded responses too', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      landing: { ...defaultServerManifest.landing, requireAuth: true },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));
    const response = await app.fetch(new Request('https://example.com/'));
    expect(response.headers.get('content-security-policy')).toBeTruthy();
  });
});

describe('createLandingPageHandler — memoization when publicUrl is set', () => {
  beforeEach(() => {
    vi.mocked(logger.debug).mockClear();
  });

  test('reuses precomputed HTML across requests', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      transport: {
        ...defaultServerManifest.transport,
        publicUrl: 'https://mcp.example.com',
      },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));

    const [r1, r2] = await Promise.all([
      app.fetch(new Request('https://mcp.example.com/')),
      app.fetch(new Request('http://whatever.internal/')),
    ]);
    const [b1, b2] = await Promise.all([r1.text(), r2.text()]);

    expect(b1).toBe(b2);
    expect(b1).toContain('https://mcp.example.com/mcp');
    // Debug log records that the cache path was taken.
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ extra: expect.objectContaining({ cached: true }) }),
    );
  });

  test('renders per-request when publicUrl is unset', async () => {
    // defaultServerManifest.transport has no publicUrl, so no override needed.
    const app = new Hono();
    app.get('/', createLandingPageHandler(defaultServerManifest));
    await app.fetch(new Request('https://example.com/'));
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ extra: expect.objectContaining({ cached: false }) }),
    );
  });

  test.each([
    ['https://例え.jp/prefix', 'https://xn--r8jz45g.jp/prefix'],
    ['https://API.Example.com:443/p"q', 'https://api.example.com/p%22q'],
    ['https://mcp.example.com/prefix/', 'https://mcp.example.com/prefix'],
  ])(
    'renders publicUrl %j as the serialized URL the server card carries',
    async (publicUrl, origin) => {
      const manifest: ServerManifest = {
        ...defaultServerManifest,
        transport: { ...defaultServerManifest.transport, publicUrl },
      };
      const app = new Hono();
      app.get('/', createLandingPageHandler(manifest));
      app.get('/.well-known/mcp.json', createServerCardHandler(manifest));

      const page = await (await app.fetch(new Request('http://internal.container/'))).text();
      const cardResponse = await app.fetch(
        new Request('http://internal.container/.well-known/mcp.json'),
      );
      const card = (await cardResponse.json()) as { endpoints: { streamable_http: string } };

      expect(card.endpoints.streamable_http).toBe(`${origin}/mcp`);
      expect(page).toContain(`${origin}/mcp`);
      expect(page).toContain(`<link rel="canonical" href="${origin}/" />`);
    },
  );

  test('precomputed degraded body still omits tool inventory', async () => {
    const manifest: ServerManifest = {
      ...defaultServerManifest,
      transport: {
        ...defaultServerManifest.transport,
        publicUrl: 'https://mcp.example.com',
      },
      landing: { ...defaultServerManifest.landing, requireAuth: true },
      definitions: {
        tools: [makeTool('hidden_tool')],
        resources: [],
        prompts: [],
      },
    };
    const app = new Hono();
    app.get('/', createLandingPageHandler(manifest));
    const response = await app.fetch(new Request('https://mcp.example.com/'));
    const body = await response.text();
    expect(body).not.toContain('hidden_tool');
    expect(body).toContain('https://mcp.example.com/mcp');
  });
});
