/**
 * @fileoverview Text handling for the landing page: descriptions split into
 * sentences, inline code spans, and identifiers whose shared part is dimmed so
 * the distinctive part leads. Every `render*` helper keeps the full text; only
 * its presentation changes.
 *
 * @module src/mcp-server/transports/http/landing-page/text
 */

import { type HtmlInterpolation, html, type SafeHtml } from '@/utils/formatting/html.js';

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/**
 * What the segmenter reads as a sentence end when a capital or digit follows: a
 * common abbreviation, or the number that opens a list item (`1. Search`).
 */
const FALSE_END = /(?:^|[\s("'])(?:e\.g|i\.e|cf|vs|approx|No|U\.S)\.$|^\d+\.$/;

/**
 * Splits a description into its sentences, one per entry; an author's line
 * break always ends one. A boundary inside a `code span`, after a common
 * abbreviation, or after a list number is not taken.
 */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const line of text.split(/\n+/)) {
    let open = '';
    for (const { segment } of segmenter.segment(line)) {
      open += segment;
      const sentence = open.trim();
      const insideCode = (sentence.match(/`/g)?.length ?? 0) % 2 === 1;
      if (sentence === '' || insideCode || FALSE_END.test(sentence)) continue;
      sentences.push(sentence);
      open = '';
    }
    const rest = open.trim();
    if (rest) sentences.push(rest);
  }
  return sentences;
}

/** Author prose with `` `code` `` spans rendered as `<code>`. */
export function renderProse(text: string): SafeHtml {
  return html`${text
    .split(/(`[^`\n]+`)/)
    .map((part, i) => (i % 2 === 1 ? html`<code>${part.slice(1, -1)}</code>` : part))}`;
}

/** `Array#join` for markup. */
export function joinWith(
  parts: readonly HtmlInterpolation[],
  separator: HtmlInterpolation,
): SafeHtml {
  return html`${parts.map((part, i) => (i > 0 ? html`${separator}${part}` : part))}`;
}

/** An identifier or URI that may wrap after a separator instead of mid-word. */
export function renderIdentifier(text: string): SafeHtml {
  return joinWith(text.split(/(?<=[_/.:-])/), html`<wbr>`);
}

/** A package name without its npm scope: `@scope/pkg-name` → `pkg-name`. */
export function unscopedName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

/** Longest `prefix_` every name starts with; empty for fewer than two names. */
export function sharedPrefix(names: readonly string[]): string {
  const [first, ...rest] = names;
  if (first === undefined || rest.length === 0) return '';
  let prefix = first;
  for (const name of rest) {
    while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return prefix.slice(0, prefix.lastIndexOf('_') + 1);
}

/** A definition name with the prefix its siblings share dimmed. */
export function renderName(name: string, prefix: string): SafeHtml {
  return prefix
    ? html`<span class="dim">${renderIdentifier(prefix)}</span>${renderIdentifier(name.slice(prefix.length))}`
    : renderIdentifier(name);
}

/** The server name with its npm scope and `-mcp-server` suffix dimmed. */
export function renderServerName(name: string): SafeHtml {
  const [, scope = '', stem = name, suffix = ''] =
    /^(@[^/]+\/)?(.+?)(-mcp-server)?$/s.exec(name) ?? [];
  const dim = (part: string) => (part ? html`<span class="dim">${part}</span>` : '');
  return html`${dim(scope)}${stem}${dim(suffix)}`;
}
