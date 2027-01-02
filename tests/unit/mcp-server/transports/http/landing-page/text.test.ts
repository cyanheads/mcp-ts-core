/**
 * @fileoverview Tests for the landing page's text helpers: sentence splitting,
 * code spans, and dimmed name prefixes.
 * @module tests/mcp-server/transports/http/landing-page/text.test
 */

import { describe, expect, test } from 'vitest';

import {
  renderIdentifier,
  renderName,
  renderProse,
  renderServerName,
  sharedPrefix,
  splitSentences,
} from '@/mcp-server/transports/http/landing-page/text.js';

const stripTags = (markup: { value: string }) => markup.value.replace(/<[^>]+>/g, '');

describe('splitSentences', () => {
  test.each<[string, string, string[]]>([
    ['plain sentences', 'One thing. Two things! Three?', ['One thing.', 'Two things!', 'Three?']],
    [
      'an abbreviation before a capital',
      'Pass a code (e.g. US, FR). See No. 5 for more.',
      ['Pass a code (e.g. US, FR).', 'See No. 5 for more.'],
    ],
    [
      'a period inside a code span',
      'Use `a. B` to join. Then stop.',
      ['Use `a. B` to join.', 'Then stop.'],
    ],
    ['author line breaks', 'Heading\n- first\n\n- second', ['Heading', '- first', '- second']],
    [
      'a numbered list',
      'Steps:\n1. Search first. Then stop.\n12. Fetch each of the 10. Done.',
      ['Steps:', '1. Search first.', 'Then stop.', '12. Fetch each of the 10.', 'Done.'],
    ],
    ['a decimal and a version', 'Needs 0.05 or v1.2 here.', ['Needs 0.05 or v1.2 here.']],
    ['an unclosed backtick', 'Broken `span. Next one.', ['Broken `span. Next one.']],
    ['nothing', '', []],
  ])('handles %s', (_label, text, expected) => {
    expect(splitSentences(text)).toEqual(expected);
  });
});

describe('renderProse', () => {
  test('renders code spans and escapes everything else', () => {
    expect(renderProse('Set `a<b` or <i>c</i>.').value).toBe(
      'Set <code>a&lt;b</code> or &lt;i&gt;c&lt;/i&gt;.',
    );
  });

  test('leaves an unpaired backtick as written', () => {
    expect(renderProse('a ` b').value).toBe('a ` b');
  });
});

describe('names', () => {
  test.each<[string[], string]>([
    [['git_add', 'git_commit'], 'git_'],
    [['wx_get_now', 'wx_get_past'], 'wx_get_'],
    [['echo', 'echo_app'], ''],
    [['a_b', 'a_b_c'], 'a_'],
    [['alpha', 'beta'], ''],
    [['only_one'], ''],
    [[], ''],
  ])('finds the prefix %j shares', (names, prefix) => {
    expect(sharedPrefix(names)).toBe(prefix);
  });

  test('breaks after separators and keeps the text', () => {
    expect(renderIdentifier('a_b://c').value).toBe('a_<wbr>b:<wbr>/<wbr>/<wbr>c');
    expect(stripTags(renderName('git_cherry_pick', 'git_'))).toBe('git_cherry_pick');
  });

  test.each([
    ['weather-mcp-server', ['-mcp-server']],
    ['@acme/weather', ['@acme/']],
    ['@acme/weather-mcp-server', ['@acme/', '-mcp-server']],
    ['weather', []],
    ['-mcp-server', []],
    ['', []],
  ])('dims what %j shares with other servers', (name, dimmed) => {
    const rendered = renderServerName(name);
    expect(stripTags(rendered)).toBe(name);
    expect([...rendered.value.matchAll(/class="dim">([^<]+)</g)].map((match) => match[1])).toEqual(
      dimmed,
    );
  });
});
