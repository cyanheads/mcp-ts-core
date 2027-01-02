/**
 * @fileoverview Extensions section: each SEP-2133 extension the server
 * advertises, beside its configuration. Absent when there are none.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/extensions
 */

import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { renderIdentifier } from '../text.js';

export function renderExtensionsSection(extensions: Record<string, object> | undefined): SafeHtml {
  const entries = Object.entries(extensions ?? {});
  if (entries.length === 0) return html``;
  return html`
    <section aria-labelledby="section-extensions">
      <h2 id="section-extensions">Extensions</h2>
      ${entries.map(
        ([key, config]) => html`
          <article class="row plain">
            <h3 class="signature"><span class="name">${renderIdentifier(key)}</span></h3>
            <pre><code>${JSON.stringify(config, null, 2)}</code></pre>
          </article>
        `,
      )}
    </section>
  `;
}
