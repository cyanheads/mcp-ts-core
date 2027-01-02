/**
 * @fileoverview Inline client script for the landing page. The page reads
 * without it; it adds copy buttons, tool search and access filtering, and links
 * that open the tool they name.
 *
 * @module src/mcp-server/transports/http/landing-page/assets/script
 */

import { type SafeHtml, unsafeRaw } from '@/utils/formatting/html.js';

const SCRIPT = `
(() => {
  // ---------- Copy ----------
  const select = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  };
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button || button.dataset.busy) return;
    const source = document.getElementById(button.dataset.copy);
    let done = 'Copied';
    try {
      await navigator.clipboard.writeText(source.textContent);
    } catch {
      // No clipboard on a plain-http origin: leave the text selected for the visitor to copy.
      select(source);
      done = 'Selected';
    }
    button.dataset.busy = '1';
    button.textContent = done;
    setTimeout(() => {
      delete button.dataset.busy;
      button.textContent = 'Copy';
    }, 1500);
  });

  const tools = [...document.querySelectorAll('[data-tool]')];
  if (tools.length === 0) return;

  // ---------- Search and filter ----------
  const index = tools.map((tool) =>
    [...tool.querySelectorAll('.name, .description, .inputs .field-name code')]
      .map((node) => node.textContent)
      .join(' ')
      .toLowerCase(),
  );
  const search = document.querySelector('[data-search]');
  const empty = document.querySelector('[data-no-match]');
  let access = 'all';
  const apply = () => {
    const words = (search ? search.value : '').toLowerCase().split(/\\s+/).filter(Boolean);
    let shown = 0;
    tools.forEach((tool, i) => {
      const match =
        (access === 'all' || tool.dataset.access === access) &&
        words.every((word) => index[i].includes(word));
      tool.hidden = !match;
      if (match) shown++;
    });
    empty.hidden = shown > 0;
  };
  if (search) {
    search.addEventListener('input', apply);
    document.addEventListener('keydown', (event) => {
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.target.closest('input')) {
        event.preventDefault();
        search.focus();
      }
      if (event.key === 'Escape' && event.target === search) {
        search.value = '';
        apply();
      }
    });
  }
  for (const option of document.querySelectorAll('[name=access]')) {
    option.addEventListener('change', () => {
      access = option.value;
      apply();
    });
  }
  // On Back, a browser puts the filter back with no change event.
  addEventListener('pageshow', () => {
    const chosen = document.querySelector('[name=access]:checked');
    if (chosen) access = chosen.value;
    apply();
  });

  // ---------- Links to a tool ----------
  const openTarget = () => {
    const tool = tools.find(({ id }) => location.hash === '#' + id);
    if (!tool) return;
    if (tool.hidden) {
      // A search or filter left on would open it out of sight.
      if (search) search.value = '';
      const all = document.querySelector('[name=access][value=all]');
      if (all) all.checked = true;
      access = 'all';
      apply();
    }
    tool.open = true;
    tool.scrollIntoView();
  };
  addEventListener('hashchange', openTarget);
  openTarget();
  for (const tool of tools) {
    tool.addEventListener('toggle', () => {
      const hash = '#' + tool.id;
      if (tool.open) {
        history.replaceState(null, '', hash);
        return;
      }
      if (location.hash === hash) history.replaceState(null, '', location.pathname + location.search);
      // Closing from the pinned signature would leave the reader far down the list.
      if (tool.getBoundingClientRect().top < 0) tool.scrollIntoView();
    });
  }
})();`;

export function renderScript(): SafeHtml {
  return unsafeRaw(`<script>${SCRIPT}</script>`);
}
