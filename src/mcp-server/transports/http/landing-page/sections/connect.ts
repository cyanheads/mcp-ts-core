/**
 * @fileoverview Connect panel: one tab per MCP client, each saying where its
 * snippet goes, above the bare endpoint. Radio inputs and `:has()` switch tabs
 * with no script. The radios already announce a mutually exclusive choice, so
 * the panel carries no ARIA tab roles, which would be a partial pattern here.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/connect
 */

import type { ServerManifest } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { buildClients, type ConnectClient } from '../clients.js';
import { renderCode } from '../primitives.js';

export function renderConnect(manifest: ServerManifest, baseUrl: string): SafeHtml {
  const endpoint = `${baseUrl}${manifest.transport.endpointPath}`;
  const clients = buildClients(manifest, endpoint);
  return html`
    <div>
      <div class="connect">
        <fieldset class="tabs">
          <legend>Connect from</legend>
          ${clients.map(renderTab)}
        </fieldset>
        ${clients.map(renderPanel)}
      </div>
      <p class="endpoint">Endpoint <code id="endpoint">${endpoint}</code> <button type="button" data-copy="endpoint" aria-label="Copy endpoint URL">Copy</button></p>
    </div>
  `;
}

function renderTab({ id, label }: ConnectClient, index: number): SafeHtml {
  return html`<label><input type="radio" name="client" value="${id}"${index === 0 ? html` checked` : ''} /><span>${label}</span></label>`;
}

function renderPanel({ id, code, how, install, label }: ConnectClient): SafeHtml {
  return html`<div class="panel" data-client="${id}">${
    install ? html`<a class="button" href="${install.href}">${install.label}</a>` : ''
  }<p class="how">${install ? 'Or do it by hand. ' : ''}${how}</p>${renderCode(`connect-snippet-${id}`, renderWords(code), `Copy the ${label} snippet`)}</div>`;
}

/** Each word in its own box, so a snippet wraps between words and never inside a `--flag` or URL that fits. */
function renderWords(code: string): SafeHtml {
  return html`${code.split(/(\s+)/).map((part, i) => (i % 2 === 0 ? html`<span>${part}</span>` : part))}`;
}
