/**
 * @fileoverview Page footer. Two optional columns, then a row of links. The
 * first column holds what the operator sets, `landing.related` and
 * `landing.publisher`; the second is the framework credit, which
 * `landing.attribution` turns off. The links are `landing.links`, then those
 * derived from the repository and package, and the machine-readable server card.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/footer
 */

import type {
  LandingLink,
  ManifestFramework,
  ManifestLanding,
  ServerManifest,
} from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import {
  renderCode,
  renderFrameworkLink,
  renderHandle,
  renderPublisherLink,
} from '../primitives.js';

export function renderFooter({ framework, landing }: ServerManifest): SafeHtml {
  const links: LandingLink[] = [
    ...landing.links,
    ...(landing.changelogUrl ? [{ href: landing.changelogUrl, label: 'Changelog' }] : []),
    ...(landing.repoRoot ? [{ href: `${landing.repoRoot.url}/issues`, label: 'Issues' }] : []),
    ...(landing.npmPackage ? [{ href: landing.npmPackage.url, label: 'npm' }] : []),
    { href: '/.well-known/mcp.json', label: 'Server card' },
    ...(landing.sponsorUrl ? [{ href: landing.sponsorUrl, label: 'Sponsor' }] : []),
  ];
  const columns = [
    ...(landing.related.length > 0 || landing.publisher ? [renderPublisher(landing)] : []),
    ...(landing.attribution ? [renderFramework(framework)] : []),
  ];
  return html`
    <footer>
      ${columns.length > 0 ? html`<div class="credits">${columns}</div>` : ''}
      <div class="links">
        ${links.map(({ external, href, label }) =>
          external
            ? html`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
            : html`<a href="${href}" rel="noopener">${label}</a>`,
        )}
      </div>
    </footer>
  `;
}

/** The servers that pair with this one, and who makes it. */
function renderPublisher({ publisher, related }: ManifestLanding): SafeHtml {
  const author = publisher
    ? html`${renderPublisherLink(publisher)}${publisher.github ? html` (${renderHandle(publisher.github)})` : ''}`
    : '';
  if (related.length === 0) {
    return html`<section><h2>Who makes this</h2><p>${author} makes this ${
      publisher?.serversHref
        ? html`and <a href="${publisher.serversHref}" rel="noopener">other MCP servers</a>`
        : 'server'
    }.</p></section>`;
  }
  return html`<section><h2>Goes well with</h2><ul>${related.map(
    ({ description, href, name }) =>
      html`<li><a href="${href}" rel="noopener">${name}</a>${description ? html` <span>${description}</span>` : ''}</li>`,
  )}</ul>${
    publisher
      ? html`<p>${
          publisher.serversHref
            ? html`<a href="${publisher.serversHref}" rel="noopener">All servers</a> by`
            : 'Made by'
        } ${author}</p>`
      : ''
  }</section>`;
}

function renderFramework(framework: ManifestFramework): SafeHtml {
  return html`<section class="attribution"><h2>Build your own</h2><p>This server runs on ${renderFrameworkLink(framework)} ${framework.version}, an open-source TypeScript framework for MCP servers. This page comes with it.</p>${renderCode('init-command', `bunx ${framework.name} init`, 'Copy the command that starts a new server')}</section>`;
}
