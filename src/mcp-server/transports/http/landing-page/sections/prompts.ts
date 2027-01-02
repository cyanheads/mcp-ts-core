/**
 * @fileoverview Prompts section: one row per prompt as a call signature beside
 * its description, with its arguments listed underneath.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/prompts
 */

import type { ManifestPrompt } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { renderSourceLink } from '../primitives.js';
import { type JsonSchema, renderInputFields } from '../schema.js';
import { renderIdentifier, renderProse } from '../text.js';

export function renderPromptsSection(prompts: readonly ManifestPrompt[]): SafeHtml {
  if (prompts.length === 0) return html``;
  return html`
    <section aria-labelledby="section-prompts">
      <h2 id="section-prompts">Prompts</h2>
      ${prompts.map(renderPrompt)}
    </section>
  `;
}

function renderPrompt({ args, description, name, sourceUrl }: ManifestPrompt): SafeHtml {
  // Every prompt argument is a string on the wire.
  const schema: JsonSchema = {
    properties: Object.fromEntries(
      args.map((arg) => [
        arg.name,
        { type: 'string', ...(arg.description && { description: arg.description }) },
      ]),
    ),
    required: args.filter((arg) => arg.required).map((arg) => arg.name),
  };
  return html`
    <article class="row plain" id="prompt-${name}">
      <div>
        <h3 class="signature"><span class="name">${renderIdentifier(name)}</span></h3>
        ${sourceUrl ? html`<p class="facts">${renderSourceLink(name, sourceUrl)}</p>` : ''}
      </div>
      <div><p>${renderProse(description)}</p>${args.length > 0 ? renderInputFields(schema) : ''}</div>
    </article>
  `;
}
