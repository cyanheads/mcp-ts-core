/**
 * @fileoverview Runs the landing page's inline script against the rendered page
 * in a DOM: search, access filter, links to a tool, and copy.
 * @module tests/mcp-server/transports/http/landing-page/script.test
 */

import { createContext, runInContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { describe, expect, test, vi } from 'vitest';

import type { ManifestTool } from '@/core/serverManifest.js';
import { renderLandingPage } from '@/mcp-server/transports/http/landing-page/index.js';
import { defaultServerManifest } from '../../../../../helpers/fixtures.js';

const makeTool = (name: string, extra: Partial<ManifestTool> = {}): ManifestTool => ({
  name,
  description: `Description of ${name}.`,
  isApp: false,
  requiredFields: [],
  annotations: { readOnlyHint: true },
  ...extra,
});

const TOOLS = [
  makeTool('wx_forecast', {
    description: 'Hourly weather. Covers wind and rain.',
    inputSchema: { type: 'object', properties: { elevation: { type: 'number' } } },
  }),
  makeTool('wx_marine', { description: 'Waves and wind offshore.' }),
  makeTool('wx_drop', { annotations: { destructiveHint: true } }),
  makeTool('wx_save', { annotations: { readOnlyHint: false } }),
  makeTool('wx_list'),
  makeTool('wx_describe'),
];

/** The members of each element the script and these tests touch. */
interface PageElement {
  focus: () => void;
  hidden: boolean;
  id: string;
  textContent: string;
  value: string;
}
interface Row extends PageElement {
  getBoundingClientRect: () => { top: number };
  open: boolean;
  scrollIntoView: ReturnType<typeof vi.fn>;
}

/** Loads the page at `hash` and runs its script with the browser objects it reaches for. */
function load({
  hash = '',
  tools = TOOLS,
  writeText = vi.fn(async (_text: string) => {}),
}: {
  hash?: string;
  tools?: ManifestTool[];
  writeText?: (text: string) => Promise<void>;
} = {}) {
  const page = renderLandingPage(
    { ...defaultServerManifest, definitions: { tools, resources: [], prompts: [] } },
    'https://example.com',
  );
  const { document, Event } = parseHTML(page);
  const rows = [...document.querySelectorAll('[data-tool]')] as unknown as Row[];
  for (const row of rows) row.scrollIntoView = vi.fn();
  // linkedom has no `checked`. Checking one option of a radio group turns the others off.
  const filters = [...document.querySelectorAll('[name=access]')];
  const check = (chosen: unknown) => {
    for (const filter of filters) filter.toggleAttribute('checked', filter === chosen);
  };
  for (const filter of filters) {
    Object.defineProperty(filter, 'checked', { set: () => check(filter) });
  }

  const location = { hash, pathname: '/', search: '' };
  const history = {
    replaceState: vi.fn((_state: null, _title: string, url: string) => {
      location.hash = url.startsWith('#') ? url : '';
    }),
  };
  const windowListeners = new Map<string, () => void>();
  const selection = { removeAllRanges: vi.fn(), addRange: vi.fn() };
  document.createRange = (() => ({ selectNodeContents: vi.fn() })) as never;

  runInContext(
    page.slice(page.lastIndexOf('<script>') + '<script>'.length, page.lastIndexOf('</script>')),
    createContext({
      document,
      location,
      history,
      navigator: { clipboard: { writeText } },
      addEventListener: (type: string, listener: () => void) => windowListeners.set(type, listener),
      getSelection: () => selection,
      setTimeout,
    }),
  );

  const fire = (target: unknown, type: string, init: object = {}) =>
    (target as EventTarget).dispatchEvent(
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), init) as never,
    );
  /** What a browser fires when it shows the page, on load or on Back. */
  const show = () => windowListeners.get('pageshow')?.();
  return {
    document,
    fire,
    history,
    location,
    rows,
    selection,
    show,
    navigate: (to: string) => {
      location.hash = to;
      windowListeners.get('hashchange')?.();
    },
    /** What a browser does to the filter on Back: checks the option left on, fires no `change`, shows the page. */
    restoreFilter: (access: string) => {
      check(document.querySelector(`[name=access][value=${access}]`));
      show();
    },
    search: (query: string) => {
      const input = document.querySelector('[data-search]') as unknown as PageElement;
      input.value = query;
      fire(input, 'input');
      return input;
    },
    shown: () => rows.filter((row) => !row.hidden).map((row) => row.id),
  };
}

describe('search', () => {
  test.each([
    ['a name', 'marine', ['tool-wx_marine']],
    ['a word past the first sentence', 'rain', ['tool-wx_forecast']],
    ['an input', 'elevation', ['tool-wx_forecast']],
    ['several words in any order and case', 'WIND wx_mar', ['tool-wx_marine']],
  ])('finds a tool by %s', (_label, query, expected) => {
    const page = load();
    page.search(query);
    expect(page.shown()).toEqual(expected);
  });

  test('says when nothing matches, and Escape brings everything back', () => {
    const page = load();
    const empty = page.document.querySelector('[data-no-match]') as unknown as PageElement;
    const input = page.search('nonesuch');
    expect(page.shown()).toEqual([]);
    expect(empty.hidden).toBe(false);

    page.fire(input, 'keydown', { key: 'Escape' });
    expect(input.value).toBe('');
    expect(page.shown()).toHaveLength(TOOLS.length);
    expect(empty.hidden).toBe(true);
  });

  test('narrows with the access filter', () => {
    const page = load();
    page.search('description');
    page.fire(page.document.querySelector('[name=access][value=destructive]'), 'change');
    expect(page.shown()).toEqual(['tool-wx_drop']);
  });

  test('applies the filter a browser puts back on Back', () => {
    const page = load();
    page.restoreFilter('write');
    expect(page.shown()).toEqual(['tool-wx_save']);

    page.restoreFilter('all');
    expect(page.shown()).toHaveLength(TOOLS.length);
  });

  test('runs on a page too small for a search box or filter, and on one with no tools', () => {
    const small = load({ tools: [makeTool('only')] });
    expect(small.document.querySelector('[data-search], [name=access]')).toBeNull();
    small.show();
    small.navigate('#tool-only');
    expect(small.shown()).toEqual(['tool-only']);
    expect(small.rows[0]?.open).toBe(true);

    expect(() => load({ tools: [] }).show()).not.toThrow();
  });

  test('focuses the search box on "/", except while typing in it', () => {
    const page = load();
    const input = page.document.querySelector('[data-search]') as unknown as PageElement;
    input.focus = vi.fn();

    // `dispatchEvent` returns false for a key the page took.
    expect(page.fire(input, 'keydown', { key: '/' })).toBe(true);
    expect(input.focus).not.toHaveBeenCalled();
    expect(page.fire(page.rows[0], 'keydown', { key: '/' })).toBe(false);
    expect(input.focus).toHaveBeenCalledOnce();
  });
});

describe('links to a tool', () => {
  test('opens the tool the page was loaded with, and one navigated to later', () => {
    const page = load({ hash: '#tool-wx_marine' });
    const [forecast, marine] = page.rows;
    expect(marine?.open).toBe(true);
    expect(marine?.scrollIntoView).toHaveBeenCalledOnce();
    expect(forecast?.open).toBeFalsy();

    page.navigate('#tool-wx_forecast');
    expect(forecast?.open).toBe(true);
  });

  test('shows the tool it names when a search or filter hides it', () => {
    const page = load();
    const input = page.search('offshore');
    page.fire(page.document.querySelector('[name=access][value=read]'), 'change');

    page.navigate('#tool-wx_drop');

    expect(page.rows.find((row) => row.id === 'tool-wx_drop')?.open).toBe(true);
    expect(page.shown()).toHaveLength(TOOLS.length);
    expect(input.value).toBe('');
  });

  test('takes the filter off for the tool it names, so showing the page again keeps it in view', () => {
    const page = load();
    page.restoreFilter('write');
    page.navigate('#tool-wx_drop');
    page.show();
    expect(page.shown()).toHaveLength(TOOLS.length);
  });

  test('keeps the address on the open tool and clears it on close', () => {
    const page = load();
    const row = page.rows[0] as Row;
    row.getBoundingClientRect = () => ({ top: 200 });

    row.open = true;
    page.fire(row, 'toggle');
    expect(page.location.hash).toBe('#tool-wx_forecast');

    // Closing some other tool leaves the address alone.
    const other = page.rows[1] as Row;
    other.getBoundingClientRect = () => ({ top: 200 });
    page.fire(other, 'toggle');
    expect(page.location.hash).toBe('#tool-wx_forecast');

    row.open = false;
    page.fire(row, 'toggle');
    expect(page.history.replaceState).toHaveBeenLastCalledWith(null, '', '/');
    expect(row.scrollIntoView).not.toHaveBeenCalled();
  });

  test('returns to the row when a tool is closed from below its start', () => {
    const page = load();
    const row = page.rows[0] as Row;
    row.getBoundingClientRect = () => ({ top: -900 });
    row.open = false;
    page.fire(row, 'toggle');
    expect(row.scrollIntoView).toHaveBeenCalledOnce();
  });
});

describe('copy', () => {
  const copyButton = (page: ReturnType<typeof load>) =>
    page.document.querySelector('[data-copy="connect-snippet-claude"]') as unknown as PageElement;

  test('copies the snippet as plain text and says so', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    const page = load({ writeText });
    page.fire(copyButton(page), 'click');
    await vi.waitFor(() => expect(copyButton(page).textContent).toBe('Copied'));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      'claude mcp add --transport http test-mcp-server https://example.com/mcp',
    );
  });

  test('selects the text when the clipboard is unavailable', async () => {
    const page = load({
      writeText: async () => {
        throw new Error('NotAllowedError');
      },
    });
    page.fire(copyButton(page), 'click');
    await vi.waitFor(() => expect(copyButton(page).textContent).toBe('Selected'));
    expect(page.selection.addRange).toHaveBeenCalledOnce();
  });
});
