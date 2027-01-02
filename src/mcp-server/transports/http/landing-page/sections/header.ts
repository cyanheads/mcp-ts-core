/**
 * @fileoverview Page header: a bar naming the publisher when one is set, the
 * server's name, what it does, one sentence on what its tools may change and how
 * to sign in, and the connect panel.
 * `degraded` leaves out everything derived from the inventory, counts included,
 * and keeps the connect panel: the endpoint is public on the server card, and a
 * visitor who has yet to sign in is the one who needs it.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/header
 */

import type { ManifestAuth, ServerManifest } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { summarizeAccess } from '../access.js';
import { renderFrameworkLink, renderHandle, renderPublisherLink } from '../primitives.js';
import { renderServerName } from '../text.js';
import { renderConnect } from './connect.js';

export function renderHeader(
  manifest: ServerManifest,
  baseUrl: string,
  degraded: boolean,
): SafeHtml {
  const { auth, definitions, landing, protocol, server } = manifest;
  const tagline = landing.tagline ?? server.description;
  const logo = landing.logo ? html`<img class="logo" src="${landing.logo}" alt="" />` : '';
  const version = landing.repoRoot
    ? html`<a href="${landing.repoRoot.url}/releases/tag/v${server.version}" rel="noopener">Version ${server.version}</a>`
    : html`<span>Version ${server.version}</span>`;
  const repo = landing.repoRoot
    ? html`<a href="${landing.repoRoot.url}" rel="noopener">Source on GitHub</a>`
    : '';

  return html`
    <header class="masthead">
      ${renderPublisherBar(manifest)}
      <div class="wrap">
        <div>
          ${logo}
          <h1>${renderServerName(server.name)}</h1>
          ${tagline ? html`<p class="tagline">${tagline}</p>` : ''}
          <p class="summary">${degraded ? '' : html`${summarizeAccess(definitions.tools)} `}${describeSignIn(auth)}</p>
          <p class="meta">${version}<span>MCP ${protocol.latestVersion}</span>${repo}</p>
        </div>
        ${renderConnect(manifest, baseUrl)}
      </div>
    </header>
  `;
}

/**
 * Who publishes the server, across the top of the page. It names the framework
 * too, but only beside a publisher: a server that sets none opens with its own
 * name and credits the framework in the footer alone.
 */
function renderPublisherBar({ framework, landing }: ServerManifest): SafeHtml {
  const { attribution, publisher } = landing;
  if (!publisher) return html``;
  return html`<nav class="publisher" aria-label="Publisher"><div>
        <span>${renderPublisherLink(publisher)}${publisher.github ? renderHandle(publisher.github) : ''}</span>
        <span>${publisher.serversHref ? html`<a href="${publisher.serversHref}" rel="noopener">More MCP servers</a>` : ''}${attribution ? html`<span>Built with ${renderFrameworkLink(framework)}</span>` : ''}</span>
      </div></nav>`;
}

/** What a visitor needs before their client can connect. */
function describeSignIn(auth: ManifestAuth): SafeHtml {
  if (auth.mode === 'none') return html`No account needed.`;
  if (auth.mode === 'jwt') return html`You need a bearer token.`;
  return auth.oauthIssuer
    ? html`Your client will ask you to sign in at <a href="${auth.oauthIssuer}" rel="noopener">${new URL(auth.oauthIssuer).host}</a>.`
    : html`Your client will ask you to sign in.`;
}
