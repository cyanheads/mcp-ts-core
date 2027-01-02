/**
 * @fileoverview Tools section: one row per tool in registration order, each a
 * call signature beside its first sentence, opening in place to the full
 * description, inputs, returns, an example call, and the raw input schema.
 * Only a tool that isn't read-only carries an access label, so the ones that
 * change something stand out. The search box and access filter are wired by the
 * inline script.
 *
 * @module src/mcp-server/transports/http/landing-page/sections/tools
 */

import type { ManifestTool } from '@/core/serverManifest.js';
import { html, type SafeHtml } from '@/utils/formatting/html.js';

import {
  ACCESS_LABEL,
  ACCESS_ORDER,
  type Access,
  countAccess,
  declaredAccess,
  toolAccess,
} from '../access.js';
import { renderCode, renderSourceLink } from '../primitives.js';
import {
  fieldCount,
  fieldsOf,
  inputVariants,
  type JsonSchema,
  renderInputFields,
  renderOutputFields,
} from '../schema.js';
import { joinWith, renderName, renderProse, sharedPrefix, splitSentences } from '../text.js';

/** A shorter list is scanned faster than it is searched. */
const MIN_SEARCHABLE_TOOLS = 6;

export function renderToolsSection(tools: readonly ManifestTool[]): SafeHtml {
  if (tools.length === 0) return html``;
  const prefix = sharedPrefix(tools.map((tool) => tool.name));
  return html`
    <section aria-labelledby="section-tools">
      <div class="bar">
        <h2 id="section-tools">Tools</h2>
        ${renderAccessFilter(tools)}
        ${
          tools.length >= MIN_SEARCHABLE_TOOLS
            ? html`<input type="search" data-search placeholder="Search tools" aria-label="Search tools by name, description, or input" aria-keyshortcuts="/" autocomplete="off" spellcheck="false" />`
            : ''
        }
      </div>
      ${tools.map((tool) => renderTool(tool, prefix))}
      <p class="no-match" role="status" data-no-match hidden>No tools match.</p>
    </section>
  `;
}

/** Access filter, shown when the tools a client can call differ in what they may do. */
function renderAccessFilter(tools: readonly ManifestTool[]): SafeHtml {
  const counts = countAccess(tools);
  const present = ACCESS_ORDER.filter((access) => counts[access] > 0);
  if (present.filter((access) => access !== 'disabled').length < 2) return html``;
  const option = (value: string, label: string, checked = false) =>
    html`<label><input type="radio" name="access" value="${value}"${checked ? html` checked` : ''} /><span>${label}</span></label>`;
  return html`<fieldset class="filter"><legend class="visually-hidden">Filter by access</legend>${option('all', 'All', true)}${present.map((access) => option(access, `${ACCESS_LABEL[access]} ${counts[access]}`))}</fieldset>`;
}

function renderTool(tool: ManifestTool, prefix: string): SafeHtml {
  const access = toolAccess(tool);
  const [lead = '', ...rest] = splitSentences(tool.description);
  const input = tool.inputSchema as JsonSchema | undefined;
  const output = tool.outputSchema as JsonSchema | undefined;

  return html`
    <details class="row" id="tool-${tool.name}" data-tool data-access="${access}">
      <summary>
        <h3 class="signature"><span class="name">${renderName(tool.name, prefix)}</span>(${renderParameters(tool, input)})</h3>
        <div class="brief">${access === 'read' ? '' : renderAccess(access)}<p>${renderProse(lead)}</p></div>
      </summary>
      <p class="facts">${renderFacts(tool)}${renderSourceLink(tool.name, tool.sourceUrl)}</p>
      <div class="columns">
        <div class="description">
          <p class="lead">${renderProse(lead)}</p>
          ${renderDisabledNotice(tool)}
          ${rest.map((sentence) => html`<p>${renderProse(sentence)}</p>`)}
        </div>
        <div>
          ${input ? html`<section class="inputs"><h4>Inputs</h4>${renderInputFields(input)}</section>` : ''}
          ${
            output && fieldsOf(output).length > 0
              ? html`<details class="more"><summary><h4>Returns</h4><span>${fieldCount(output)}</span></summary>${renderOutputFields(output)}</details>`
              : ''
          }
          ${
            tool.disabled
              ? ''
              : html`<details class="more"><summary><h4>Example call</h4><span>JSON-RPC</span></summary>${renderCode(`call-${tool.name}`, buildExampleCall(tool, input), `Copy an example ${tool.name} call`)}</details>`
          }
          ${
            input
              ? html`<details class="more"><summary><h4>Input schema</h4><span>JSON Schema</span></summary>${renderCode(`schema-${tool.name}`, JSON.stringify(input, null, 2), `Copy the ${tool.name} input schema`)}</details>`
              : ''
          }
        </div>
      </div>
    </details>
  `;
}

const renderAccess = (access: Access, suffix = ''): SafeHtml =>
  html`<span class="access ${access}">${ACCESS_LABEL[access]}${suffix}</span>`;

/** The signature's parameters: required inputs by name, then how many more there are. */
function renderParameters(
  { requiredFields }: ManifestTool,
  input: JsonSchema | undefined,
): SafeHtml {
  const variants = inputVariants(input);
  const optional = (input ? fieldsOf(input).length : 0) - requiredFields.length;
  const parameters = requiredFields.map((name) => ({ style: 'parameter', text: name }));
  if (variants) parameters.push({ style: 'rest', text: `${variants.length} variants` });
  else if (optional > 0) parameters.push({ style: 'rest', text: `${optional} optional` });
  // The comma sits inside its parameter, so a wrapped line never starts with one.
  return joinWith(
    parameters.map(
      ({ style, text }, i) =>
        html`<span class="${style}">${text}${i < parameters.length - 1 ? ',' : ''}</span>`,
    ),
    ' ',
  );
}

/** Everything the annotations, scopes, and metadata say about calling this tool. */
function renderFacts(tool: ManifestTool): SafeHtml {
  const { annotations } = tool;
  const access = toolAccess(tool);
  const declared = declaredAccess(tool);
  return html`${renderAccess(access)}${
    access === 'disabled' && declared !== 'unspecified' ? renderAccess(declared, ' when on') : ''
  }${
    // A read is safe to repeat anyway.
    annotations?.idempotentHint && declared !== 'read' ? html`<span>Safe to repeat</span>` : ''
  }${annotations?.openWorldHint ? html`<span>Reaches outside services</span>` : ''}${
    tool.isApp ? html`<span>MCP App</span>` : ''
  }${
    tool.auth && tool.auth.length > 0
      ? html`<span>Needs scope ${joinWith(
          tool.auth.map((scope) => html`<code>${scope}</code>`),
          ', ',
        )}</span>`
      : ''
  }`;
}

/** Why a disabled tool is off and how the operator turns it on. */
function renderDisabledNotice({ disabled }: ManifestTool): SafeHtml {
  if (!disabled) return html``;
  return html`<div class="notice"><p>${disabled.reason}${disabled.since ? ` Since ${disabled.since}.` : ''}</p>${
    disabled.hint ? html`<p>To turn it on: <code>${disabled.hint}</code></p>` : ''
  }</div>`;
}

/**
 * A `tools/call` request with every required input in place. A multi-variant
 * tool shows its first variant whole: `requiredFields` is the intersection
 * across variants, a call none of them accepts.
 */
function buildExampleCall(tool: ManifestTool, input: JsonSchema | undefined): string {
  const variant = inputVariants(input)?.[0];
  const fields = (variant ?? input)?.properties;
  const args = Object.fromEntries(
    (variant?.required ?? tool.requiredFields).map((name) => [
      name,
      fields?.[name]?.const ?? `<${name}>`,
    ]),
  );
  return JSON.stringify(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: args } },
    null,
    2,
  );
}
