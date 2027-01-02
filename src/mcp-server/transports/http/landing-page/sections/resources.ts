/**
 * @fileoverview Resources section: one row per resource with its URI template,
 * name, media type, full description, and source link.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/resources
 */

import type { ManifestResource } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { renderSourceLink } from '../primitives.js';
import { renderIdentifier, renderProse } from '../text.js';

export function renderResourcesSection(resources: readonly ManifestResource[]): SafeHtml {
  if (resources.length === 0) return html``;
  return html`
    <section aria-labelledby="section-resources">
      <h2 id="section-resources">Resources</h2>
      ${resources.map(renderResource)}
    </section>
  `;
}

function renderResource({
  description,
  mimeType,
  name,
  sourceUrl,
  uriTemplate,
}: ManifestResource): SafeHtml {
  return html`
    <article class="row plain" id="resource-${slugifyUri(uriTemplate || name)}">
      <div>
        <h3 class="signature"><span class="name">${renderIdentifier(uriTemplate)}</span></h3>
        <p class="facts"><span>${name}</span>${mimeType ? html`<span>${mimeType}</span>` : ''}${renderSourceLink(name, sourceUrl)}</p>
      </div>
      <p>${renderProse(description)}</p>
    </article>
  `;
}

function slugifyUri(template: string): string {
  return template
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}
