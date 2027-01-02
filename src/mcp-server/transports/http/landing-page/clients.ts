/**
 * @fileoverview Connection instructions per MCP client: a copy-paste command or
 * config, where it goes, and a one-click install link where the client
 * documents one. Derived from the server manifest, with operator overrides from
 * `landing.connectSnippets`.
 *
 * Every derived snippet targets the HTTP endpoint. A visitor is already talking
 * to this instance, so a command that installed a local copy would connect them
 * to a different server; only the `stdio` tab runs one.
 *
 * @module src/mcp-server/transports/http/landing-page/clients
 */

import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import {
  CONNECT_SNIPPET_TABS,
  type ConnectSnippetTab,
  type ServerManifest,
} from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { unscopedName } from './text.js';

export interface ConnectClient {
  code: string;
  /** Where the snippet goes. */
  how: SafeHtml;
  id: ConnectSnippetTab;
  /** One-click install link, in a scheme the client registers. */
  install?: { href: string; label: string };
  label: string;
}

type Snippet = Omit<ConnectClient, 'id'>;

/** Stands in for the visitor's token in the snippets of a server that takes one. */
const TOKEN_PLACEHOLDER = 'YOUR_TOKEN';
/** The environment variable the Codex snippet reads the token from; its CLI takes no literal one. */
const CODEX_TOKEN_VAR = 'MCP_BEARER_TOKEN';

const json = (value: object): string => JSON.stringify(value, null, 2);

/** `text` as one POSIX shell word, quoted only when it needs to be. */
const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The name clients list the server under. Claude Code accepts only letters,
 * digits, hyphens, and underscores in one.
 */
const aliasOf = (serverName: string): string =>
  unscopedName(serverName)
    .replace(/[^a-z\d_-]+/gi, '-')
    .replace(/^-+|-+$/g, '') || 'mcp-server';

/**
 * Instructions for every tab that applies to this server, in render order. The
 * Claude and Gemini apps reach a server from their vendor's infrastructure, so
 * their tabs need a public `https:` endpoint. The Gemini app signs in over
 * OAuth and has no field for a token, so a `jwt` server leaves it out too.
 */
export function buildClients(manifest: ServerManifest, endpoint: string): ConnectClient[] {
  const name = aliasOf(manifest.server.name);
  const url = shellWord(endpoint);
  const needsToken = manifest.auth.mode === 'jwt';
  const authorization = `Bearer ${TOKEN_PLACEHOLDER}`;
  const headers = needsToken && { headers: { Authorization: authorization } };
  const headerFlag = needsToken ? ` --header "Authorization: ${authorization}"` : '';
  const { npmPackage, envExample, connectSnippets } = manifest.landing;
  const placeToken = html`Put your token in place of <code>${TOKEN_PLACEHOLDER}</code>`;
  /** Where a command goes, after `tokenStep` if it has the `standIn` that step names. An override may not. */
  const inTerminal = (id: ConnectSnippetTab, standIn: string, tokenStep: SafeHtml): SafeHtml => {
    const override = connectSnippets[id];
    return needsToken && (!override || override.includes(standIn))
      ? html`${tokenStep}, then run in a terminal`
      : html`Run in a terminal`;
  };

  const derived: Record<ConnectSnippetTab, Snippet> = {
    claude: {
      label: 'Claude Code',
      how: inTerminal('claude', TOKEN_PLACEHOLDER, placeToken),
      code: `claude mcp add --transport http ${name} ${url}${headerFlag}`,
    },
    'claude-app': {
      label: 'Claude app',
      how: html`In Claude, open Plugins, choose Add, then Add custom connector, and paste this URL${
        needsToken &&
        html`, with <code>${authorization}</code> as the <code>authorization</code> request header`
      }`,
      code: endpoint,
    },
    codex: {
      label: 'Codex',
      how: inTerminal(
        'codex',
        CODEX_TOKEN_VAR,
        html`Put your token in the <code>${CODEX_TOKEN_VAR}</code> environment variable`,
      ),
      code: `codex mcp add ${name} --url ${url}${needsToken ? ` --bearer-token-env-var ${CODEX_TOKEN_VAR}` : ''}`,
    },
    vscode: {
      label: 'VS Code',
      how: html`Add to <code>.mcp.json</code> in your workspace`,
      code: json({
        mcpServers: { [name]: { type: 'http', url: endpoint, ...headers, tools: ['*'] } },
      }),
      install: { label: 'Add to VS Code', href: vsCodeInstallLink(name, endpoint) },
    },
    antigravity: {
      label: 'Antigravity',
      how: html`${inTerminal('antigravity', TOKEN_PLACEHOLDER, placeToken)}. The Antigravity app and IDE read the same config`,
      // Its CLI rejects a flag placed after the name.
      code: `agy mcp add${headerFlag} ${name} ${url}`,
    },
    'gemini-app': {
      label: 'Gemini app',
      how: html`On gemini.google.com, open Settings, then Connected Apps, and add a custom app with this URL`,
      code: endpoint,
    },
    http: {
      label: 'Other clients',
      how: html`Most clients that speak HTTP take a config like this`,
      code: json({ mcpServers: { [name]: { type: 'http', url: endpoint, ...headers } } }),
    },
    stdio: npmPackage
      ? {
          label: 'stdio',
          how: html`Runs the published package on your own machine`,
          code: json({
            mcpServers: {
              [name]: {
                command: 'bunx',
                args: [`${npmPackage.name}@latest`],
                ...(envExample.length > 0 && {
                  env: Object.fromEntries(envExample.map(({ key, value }) => [key, value])),
                }),
              },
            },
          }),
        }
      : {
          label: 'stdio',
          how: html`For a client that can only start local processes`,
          code: json({
            mcpServers: {
              [name]: {
                command: 'bunx',
                args: [
                  'mcp-remote',
                  endpoint,
                  ...(needsToken ? ['--header', `Authorization: ${authorization}`] : []),
                ],
              },
            },
          }),
        },
    curl: {
      label: 'curl',
      how: html`Check that the server answers`,
      code: curlInitialize(url, needsToken ? authorization : undefined),
    },
  };

  const isPublic = endpoint.startsWith('https:');
  const applies: Partial<Record<ConnectSnippetTab, boolean>> = {
    'claude-app': isPublic,
    'gemini-app': isPublic && !needsToken,
  };

  return CONNECT_SNIPPET_TABS.filter((id) => applies[id] ?? true).map((id) => {
    const { install, ...snippet } = derived[id];
    const override = connectSnippets[id];
    if (override) return { id, ...snippet, code: override };
    // A link can't carry a token the visitor has yet to fill in.
    return { id, ...snippet, ...(install && !needsToken && { install }) };
  });
}

/** VS Code's documented install link: the server entry with its name, URL-encoded. */
function vsCodeInstallLink(name: string, url: string): string {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name, type: 'http', url }))}`;
}

/**
 * A legacy `initialize` handshake pinned to the newest negotiable revision.
 * `manifest.protocol.latestVersion` is the 2026-07-28 revision, which
 * `initialize` does not accept, and which needs the `_meta` envelope plus a
 * method-matching `Mcp-Method` header on every request, too much for a paste.
 * No `MCP-Protocol-Version` header: it is only meaningful after negotiation.
 * The transport requires both accept types.
 */
function curlInitialize(url: string, authorization: string | undefined): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'curl', version: '1.0.0' },
    },
  });
  return [
    `curl -X POST ${url}`,
    ...(authorization ? [`-H "Authorization: ${authorization}"`] : []),
    `-H "Content-Type: application/json"`,
    `-H "Accept: application/json, text/event-stream"`,
    `-d '${body}'`,
  ].join(' \\\n  ');
}
