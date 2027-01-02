/**
 * @fileoverview Top-level landing page composition: `<head>`, header, the
 * tools, resources, prompts, and extensions sections, and footer as one HTML
 * document string.
 *
 * @module src/mcp-server/transports/http/landing-page/render
 */

import type { ServerManifest } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { renderScript } from './assets/script.js';
import { renderStyles } from './assets/styles.js';
import { renderExtensionsSection } from './sections/extensions.js';
import { renderFooter } from './sections/footer.js';
import { renderHead } from './sections/head.js';
import { renderHeader } from './sections/header.js';
import { renderPromptsSection } from './sections/prompts.js';
import { renderResourcesSection } from './sections/resources.js';
import { renderToolsSection } from './sections/tools.js';

/** The sections a manifest renders, which don't depend on the request. A manifest is built once per process. */
const inventories = new WeakMap<ServerManifest, SafeHtml>();

function renderInventory(manifest: ServerManifest): SafeHtml {
  const rendered = inventories.get(manifest);
  if (rendered) return rendered;
  const { prompts, resources, tools } = manifest.definitions;
  const inventory = html`${renderToolsSection(tools)}${renderResourcesSection(resources)}${renderPromptsSection(prompts)}${renderExtensionsSection(manifest.extensions)}`;
  inventories.set(manifest, inventory);
  return inventory;
}

/**
 * Render the landing page. `baseUrl` is the public origin, with no trailing
 * slash (e.g. `https://pubmed.example.com`) — used in connect snippets and OG
 * meta. `degraded` leaves the inventory out, for a caller `requireAuth` gates.
 *
 * The body sits in one `<!--email_off-->` pair: Cloudflare's Email Address
 * Obfuscation otherwise rewrites any email-shaped text at the edge, which
 * breaks a snippet's placeholder (`you@example.com`) for every visitor behind
 * it. Anywhere else the directive is a comment.
 */
export function renderLandingPage(
  manifest: ServerManifest,
  baseUrl: string,
  degraded = false,
): string {
  const inventory = degraded
    ? html`<section aria-labelledby="section-tools"><h2 id="section-tools">Tools</h2><p class="withheld">The tools aren't listed here. Connect a client to see them.</p></section>`
    : renderInventory(manifest);

  return html`<!DOCTYPE html>
<html lang="en">
  <head>
    ${renderHead(manifest, `${baseUrl}/`)}
    ${renderStyles(manifest.landing.theme.accent)}
  </head>
  <body>
    <!--email_off-->
    ${renderHeader(manifest, baseUrl, degraded)}
    <main class="wrap">
      ${inventory}
      ${renderFooter(manifest)}
    </main>
    <!--/email_off-->
    ${renderScript()}
  </body>
</html>`.toString();
}
