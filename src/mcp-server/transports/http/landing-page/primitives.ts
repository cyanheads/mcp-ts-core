/**
 * @fileoverview Markup shared across landing page sections: copyable code
 * blocks, source links, and links to the publisher and the framework.
 *
 * @module src/mcp-server/transports/http/landing-page/primitives
 */

import type { LandingPublisher, ManifestFramework } from '@/core/serverManifest.js';
import { type HtmlInterpolation, html, type SafeHtml } from '@/utils/formatting/html.js';

import { unscopedName } from './text.js';

/** A code block with a Copy button, which copies the text content of `id`. */
export function renderCode(id: string, code: HtmlInterpolation, copyLabel: string): SafeHtml {
  return html`<div class="code"><pre id="${id}"><code>${code}</code></pre><button type="button" class="button copy" data-copy="${id}" aria-label="${copyLabel}">Copy</button></div>`;
}

/** Link to a definition's source file, when one is known. */
export function renderSourceLink(name: string, sourceUrl: string | undefined): SafeHtml {
  return sourceUrl
    ? html`<a class="source" href="${sourceUrl}" rel="noopener" aria-label="View source for ${name}">View source</a>`
    : html``;
}

/** The publisher's GitHub profile, as `@name`. */
export function renderHandle(github: string): SafeHtml {
  return html`<a href="https://github.com/${github}" rel="noopener">@${github}</a>`;
}

export function renderPublisherLink({ href, name }: LandingPublisher): SafeHtml {
  return html`<a href="${href}" rel="noopener">${name}</a>`;
}

/** The framework by its unscoped name. */
export function renderFrameworkLink({ homepage, name }: ManifestFramework): SafeHtml {
  return html`<a href="${homepage}" rel="noopener">${unscopedName(name)}</a>`;
}
