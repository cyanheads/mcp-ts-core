/**
 * @fileoverview Verifies that a missing optional peer dependency reaches the caller as a
 * ConfigurationError naming the package to declare, not as a failure of the caller's input.
 * @module tests/unit/utils/parsing/missingPeer.test
 */
import { describe, expect, it, vi } from 'vitest';

import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { diffFormatter } from '@/utils/formatting/diffFormatter.js';
import { logger } from '@/utils/internal/logger.js';
import { csvParser } from '@/utils/parsing/csvParser.js';
import { parseDateString } from '@/utils/parsing/dateParser.js';
import { frontmatterParser } from '@/utils/parsing/frontmatterParser.js';
import { htmlExtractor } from '@/utils/parsing/htmlExtractor.js';
import { jsonParser } from '@/utils/parsing/jsonParser.js';
import { xmlParser } from '@/utils/parsing/xmlParser.js';
import { yamlParser } from '@/utils/parsing/yamlParser.js';

/**
 * Every mocked peer fails to load. A factory runs once per `import()` the module
 * registry has to attempt, so `attempts` counts real load attempts per package.
 */
const peers = vi.hoisted(() => {
  const attempts = new Map<string, number>();
  return {
    attempts,
    missing(name: string): never {
      attempts.set(name, (attempts.get(name) ?? 0) + 1);
      throw new Error(`Cannot find package "${name}"`);
    },
  };
});

vi.mock('papaparse', () => peers.missing('papaparse'));
vi.mock('defuddle/node', () => peers.missing('defuddle'));
vi.mock('linkedom', () => peers.missing('linkedom'));
vi.mock('chrono-node', () => peers.missing('chrono-node'));
vi.mock('partial-json', () => peers.missing('partial-json'));
vi.mock('js-yaml', () => peers.missing('js-yaml'));
vi.mock('fast-xml-parser', () => peers.missing('fast-xml-parser'));
vi.mock('diff', () => peers.missing('diff'));

const context = { requestId: 'missing-peer-test', timestamp: new Date().toISOString() };

const YAML_HINT =
  'YAML parsing needs the optional peer dependency "js-yaml", which is not installed. Add it to the server\'s dependencies.';
const DIFF_HINT =
  'Diff formatting needs the optional peer dependency "diff", which is not installed. Add it to the server\'s dependencies.';

/** The #679 entry points: each parses or diffs inside a `try` that must not catch its peer's failed load. */
const parseAndDiffCalls = {
  json: () => jsonParser.parse('{"a":1}'),
  yaml: () => yamlParser.parse('a: 1'),
  xml: () => xmlParser.parse('<a>1</a>'),
  diff: () => diffFormatter.diff('a', 'b'),
  diffLines: () => diffFormatter.diffLines(['a'], ['b']),
  diffWords: () => diffFormatter.diffWords('a', 'b'),
  getStats: () => diffFormatter.getStats('a', 'b'),
};

describe('missing optional peer dependency', () => {
  it.each([
    [
      'papaparse',
      () => csvParser.parse('a,b\n1,2'),
      'CSV parsing needs the optional peer dependency "papaparse", which is not installed. Add it to the server\'s dependencies.',
    ],
    [
      'defuddle',
      () => htmlExtractor.extract('<p>x</p>'),
      'HTML article extraction needs the optional peer dependencies "defuddle" and "linkedom", which are not installed. Add them to the server\'s dependencies.',
    ],
    [
      'chrono-node',
      () => parseDateString('tomorrow', context),
      'Date parsing needs the optional peer dependency "chrono-node", which is not installed. Add it to the server\'s dependencies.',
    ],
    [
      'partial-json',
      parseAndDiffCalls.json,
      'Partial JSON parsing needs the optional peer dependency "partial-json", which is not installed. Add it to the server\'s dependencies.',
    ],
    ['js-yaml', parseAndDiffCalls.yaml, YAML_HINT],
    ['js-yaml (frontmatter)', () => frontmatterParser.parse('---\na: 1\n---\nbody'), YAML_HINT],
    [
      'fast-xml-parser',
      parseAndDiffCalls.xml,
      'XML parsing needs the optional peer dependency "fast-xml-parser", which is not installed. Add it to the server\'s dependencies.',
    ],
    ['diff (diff)', parseAndDiffCalls.diff, DIFF_HINT],
    ['diff (diffLines)', parseAndDiffCalls.diffLines, DIFF_HINT],
    ['diff (diffWords)', parseAndDiffCalls.diffWords, DIFF_HINT],
    ['diff (getStats)', parseAndDiffCalls.getStats, DIFF_HINT],
  ])(
    'surfaces a missing %s as a ConfigurationError naming the package to declare, on every call',
    async (_peer, call, message) => {
      for (const attempt of ['first', 'second']) {
        const error = await call().then(
          () => new Error(`${attempt} call resolved`),
          (e: unknown) => e,
        );
        expect(error).toMatchObject({ code: JsonRpcErrorCode.ConfigurationError, message });
        expect((error as { data?: unknown }).data).toBeUndefined();
      }
    },
  );

  it('attempts each peer import once and never logs the miss as a parse or diff failure', async () => {
    const errorLog = vi.spyOn(logger, 'error');
    try {
      const frontmatter = () => frontmatterParser.parse('---\na: 1\n---\nbody');
      for (const call of [...Object.values(parseAndDiffCalls), frontmatter]) {
        await call().catch(() => undefined);
        await call().catch(() => undefined);
      }

      // Whichever test reached a peer first made its one attempt; later calls fail from cache.
      expect({
        'partial-json': peers.attempts.get('partial-json'),
        'js-yaml': peers.attempts.get('js-yaml'),
        'fast-xml-parser': peers.attempts.get('fast-xml-parser'),
        diff: peers.attempts.get('diff'),
      }).toEqual({ 'partial-json': 1, 'js-yaml': 1, 'fast-xml-parser': 1, diff: 1 });
      expect(errorLog.mock.calls.map(([message]) => message)).toEqual([]);
    } finally {
      errorLog.mockRestore();
    }
  });
});
