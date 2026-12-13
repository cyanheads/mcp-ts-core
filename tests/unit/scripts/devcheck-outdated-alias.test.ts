/**
 * @fileoverview Tests devcheck's Dependency Freshness attribution for aliased
 * dependencies (issue #398). `bun outdated` prints a row under the *resolved*
 * package name before 1.4.5, and `alias@npm:target` from 1.4.5 on, so
 * `"typescript-v6": "npm:typescript@^6.0.3"` must attribute cleanly to
 * `typescript-v6` on both shapes, allowlist by declared key, and stay readable
 * even when `FORCE_COLOR=1` is set in the parent environment.
 *
 * `devcheck.ts` resolves its project root from the SCRIPT location
 * (`scripts/..`), not the cwd, so the reproduction copies the self-contained
 * script into a temp scaffold. `bun outdated` itself is replaced by a PATH shim
 * serving a fixed table: the interesting rows are ones where an update *is*
 * available in range, which a real registry cannot be made to produce on demand.
 *
 * @module tests/unit/scripts/devcheck-outdated-alias.test
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseOutdatedRows, renderOutdatedTable } from '../../../scripts/devcheck.js';

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts');

/** Absolute path to the real bun, so the outer invocation bypasses the shim. */
const REAL_BUN = (() => {
  const found = spawnSync('which', ['bun'], { encoding: 'utf-8' }).stdout.trim();
  return found || 'bun';
})();

type Row = readonly [pkg: string, current: string, update: string, latest: string];

/** Renders rows the way `bun outdated` does, borders and all. */
function outdatedTable(rows: readonly Row[]): string {
  const header = ['Package', 'Current', 'Update', 'Latest'];
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map((row) => row[index]!.length)),
  );
  const render = (cells: readonly string[]) =>
    `| ${cells.map((cell, index) => cell.padEnd(widths[index]!)).join(' | ')} |`;
  const rule = `|${widths.map((width) => '-'.repeat(width + 2)).join('|')}|`;
  const headerLine = render(header);
  return [
    'bun outdated v1.4.0 (fixture)',
    `|${'-'.repeat(headerLine.length - 2)}|`,
    headerLine,
    ...rows.flatMap((row) => [rule, render(row)]),
    rule,
  ].join('\n');
}

interface Scaffold {
  dir: string;
  shimDir: string;
}

/**
 * A non-git scaffold carrying devcheck plus a `bun` shim that answers
 * `outdated` from a fixture and delegates everything else to the real binary.
 */
function makeScaffold(pkg: Record<string, unknown>, allowlist: string[], table: string): Scaffold {
  const dir = mkdtempSync(resolve(tmpdir(), 'devcheck-outdated-alias-'));
  mkdirSync(resolve(dir, 'scripts'));
  const shimDir = resolve(dir, 'pm-shim');
  mkdirSync(shimDir);
  copyFileSync(resolve(SCRIPTS_DIR, 'devcheck.ts'), resolve(dir, 'scripts', 'devcheck.ts'));
  writeFileSync(
    resolve(dir, 'package.json'),
    `${JSON.stringify({ name: 'scaffold', version: '0.0.0', ...pkg }, null, 2)}\n`,
  );
  writeFileSync(
    resolve(dir, 'devcheck.config.json'),
    `${JSON.stringify({ outdated: { allowlist } }, null, 2)}\n`,
  );
  writeFileSync(resolve(dir, 'outdated.txt'), `${table}\n`);
  writeFileSync(
    resolve(shimDir, 'bun'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "1.4.0" ;;',
      '  outdated)',
      '    if [ "$FORCE_COLOR" = "1" ] && [ "$NO_COLOR" != "1" ]; then',
      `      sed 's/|/│/g' "${resolve(dir, 'outdated.txt')}"`,
      '    else',
      `      cat "${resolve(dir, 'outdated.txt')}"`,
      '    fi ;;',
      `  *) exec "${REAL_BUN}" "$@" ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { dir, shimDir };
}

function runOutdatedCheck(
  { dir, shimDir }: Scaffold,
  extraEnv: Record<string, string> = {},
): { code: number; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ''}` };
  delete env.NO_COLOR;
  delete env.FORCE_COLOR;
  delete env.HUSKY;
  delete env.GIT_PARAMS;
  Object.assign(env, extraEnv);
  const result = spawnSync(
    REAL_BUN,
    ['run', 'scripts/devcheck.ts', '--only', 'Outdated', '--no-fix'],
    {
      cwd: dir,
      encoding: 'utf-8',
      env,
    },
  );
  return {
    code: result.status ?? -1,
    out: `${result.stdout}${result.stderr}`.replace(/\u001b\[[0-9;]*m/g, ''),
  };
}

/** The step's own summary row, isolated from the `--only` skip notices. */
function summaryLine(out: string): string {
  return out.split('\n').find((line) => line.startsWith('Dependencies (Outdated)')) ?? '';
}

describe('devcheck outdated attribution for aliased dependencies (#398)', () => {
  const scaffolds: Scaffold[] = [];

  const scaffold = (pkg: Record<string, unknown>, allowlist: string[], rows: readonly Row[]) => {
    const made = makeScaffold(pkg, allowlist, outdatedTable(rows));
    scaffolds.push(made);
    return made;
  };

  beforeEach(() => {
    scaffolds.length = 0;
  });

  afterEach(() => {
    for (const { dir } of scaffolds) rmSync(dir, { recursive: true, force: true });
  });

  it('matches an allowlisted alias that has an in-range update available', () => {
    const { code, out } = runOutdatedCheck(
      scaffold(
        { devDependencies: { 'typescript-v6': 'npm:typescript@^6.0.3' } },
        ['typescript-v6'],
        [['typescript (dev)', '6.0.3', '6.0.4', '7.0.2']],
      ),
    );

    expect(summaryLine(out)).toContain('PASSED');
    expect(code).toBe(0);
    // The range-hold branch cannot be what passed it: 6.0.4 !== 6.0.3.
    expect(out).toContain('typescript-v6 (dev)');
  });

  it('fails an unallowlisted alias with an in-range update', () => {
    const { code, out } = runOutdatedCheck(
      scaffold(
        { devDependencies: { 'typescript-v6': 'npm:typescript@^6.0.3' } },
        [],
        [['typescript (dev)', '6.0.3', '6.0.4', '7.0.2']],
      ),
    );

    expect(summaryLine(out)).toContain('FAILED');
    expect(code).toBe(1);
    expect(out).toContain('typescript-v6 (dev)');
  });

  it('resolves an alias whose target is scoped', () => {
    const { code, out } = runOutdatedCheck(
      scaffold(
        { devDependencies: { 'pdf-v1': 'npm:@acme/pdf-toolkit@^1.2.0' } },
        ['pdf-v1'],
        [['@acme/pdf-toolkit (dev)', '1.2.0', '1.3.0', '2.0.0']],
      ),
    );

    expect(summaryLine(out)).toContain('PASSED');
    expect(code).toBe(0);
    expect(out).toContain('pdf-v1 (dev)');
    expect(out).not.toContain('@acme/pdf-toolkit');
  });

  it('reports ambiguity instead of applying an alias exemption to a shared target', () => {
    const { code, out } = runOutdatedCheck(
      scaffold(
        {
          devDependencies: {
            typescript: '^6.0.0',
            'typescript-v6': 'npm:typescript@^6.0.3',
          },
        },
        ['typescript-v6'],
        [['typescript (dev)', '6.0.3', '6.0.4', '7.0.2']],
      ),
    );

    expect(summaryLine(out)).toContain('FAILED');
    expect(code).toBe(1);
    expect(out).toContain('attribution is ambiguous');
    expect(out).toContain('typescript and typescript-v6');
  });

  it('keeps a direct dependency and an alias on the same target distinct', () => {
    const { code, out } = runOutdatedCheck(
      scaffold(
        {
          devDependencies: {
            typescript: '^7.0.0',
            'typescript-v6': 'npm:typescript@^6.0.3',
          },
        },
        ['typescript-v6'],
        [
          ['typescript (dev)', '6.0.3', '6.0.4', '7.0.2'],
          ['typescript (dev)', '7.0.1', '7.0.2', '7.0.2'],
        ],
      ),
    );

    // The alias is exempt; the direct dependency's own finding still fails.
    expect(summaryLine(out)).toContain('FAILED');
    expect(code).toBe(1);
    expect(out).toContain('| typescript-v6 (dev) | 6.0.3');
    expect(out).toContain('| typescript (dev)    | 7.0.1');
    expect(out).not.toContain('attribution is ambiguous');
  });

  it('attributes an unmarked row to the prod block when a peer declares the same target', () => {
    // `bun outdated` prints the prod row bare and the peer row as `(peer)`;
    // the bare row must not be read as "any block" and reported ambiguous.
    const { code, out } = runOutdatedCheck(
      scaffold(
        { dependencies: { zod: '^4.5.4' }, peerDependencies: { zod: '^4.0.0' } },
        ['zod'],
        [
          ['zod', '4.5.4', '4.6.0', '4.6.0'],
          ['zod (peer)', '4.5.4', '4.6.0', '4.6.0'],
        ],
      ),
    );

    expect(summaryLine(out)).toContain('PASSED');
    expect(code).toBe(0);
    expect(out).not.toContain('attribution is ambiguous');
  });

  it('preserves peer exclusion, range holds, and unallowlisted findings', () => {
    const held = scaffold(
      {
        dependencies: { hono: '^4.13.7' },
        devDependencies: { vitest: '^4.1.11' },
        peerDependencies: { vitest: '^4.1.0' },
      },
      [],
      [
        // Peer row: the range declares a floor, not the version to track.
        ['vitest (peer)', '4.1.11', '5.0.0', '5.0.0'],
        // Range hold: nothing to adopt without a deliberate range change.
        ['vitest (dev)', '4.1.11', '4.1.11', '5.0.0'],
        ['hono', '4.13.7', '4.13.7 *', '4.13.8 *'],
      ],
    );
    expect(summaryLine(runOutdatedCheck(held).out)).toContain('PASSED');

    const behind = scaffold(
      { dependencies: { hono: '^4.13.7' } },
      [],
      [['hono', '4.13.7', '4.13.8', '4.13.8']],
    );
    expect(summaryLine(runOutdatedCheck(behind).out)).toContain('FAILED');
  });

  it('handles Bun 1.4.5 alias@npm:target (dev) rows for allowlisting and rendering', () => {
    const allowed = scaffold(
      {
        devDependencies: {
          typescript: '^6.0.0',
          'typescript-v6': 'npm:typescript@^6.0.3',
        },
      },
      ['typescript-v6'],
      [['typescript-v6@npm:typescript (dev)', '6.0.3', '6.0.4', '7.0.2']],
    );
    const passRun = runOutdatedCheck(allowed);
    expect(summaryLine(passRun.out)).toContain('PASSED');
    expect(passRun.code).toBe(0);
    expect(passRun.out).toContain('typescript-v6 (dev)');
    expect(passRun.out).not.toContain('@npm:');

    const unallowed = scaffold(
      { devDependencies: { 'pdf-v1': 'npm:@acme/pdf-toolkit@^1.2.0' } },
      [],
      [['pdf-v1@npm:@acme/pdf-toolkit (dev)', '1.2.0', '1.3.0', '2.0.0']],
    );
    const failRun = runOutdatedCheck(unallowed);
    expect(summaryLine(failRun.out)).toContain('FAILED');
    expect(failRun.code).toBe(1);
    expect(failRun.out).toContain('pdf-v1 (dev)');
    expect(failRun.out).not.toContain('@acme/pdf-toolkit');
  });

  it('isolates child env from FORCE_COLOR=1 so bun outdated stays ASCII pipe-delimited', () => {
    const behind = scaffold(
      { dependencies: { hono: '^4.13.7' } },
      [],
      [['hono', '4.13.7', '4.13.8', '4.13.8']],
    );
    const { code, out } = runOutdatedCheck(behind, { FORCE_COLOR: '1' });
    expect(summaryLine(out)).toContain('FAILED');
    expect(code).toBe(1);
  });

  it('parses and renders CRLF-delimited Bun 1.4.5 alias tables directly', () => {
    const crlfTable = outdatedTable([
      ['typescript-v6@npm:typescript (dev)', '6.0.3', '6.0.4', '7.0.2'],
    ]).replaceAll('\n', '\r\n');
    const rows = parseOutdatedRows(crlfTable);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      candidates: ['typescript-v6'],
      current: '6.0.3',
      declaredKey: 'typescript-v6',
      group: 'dev',
      target: 'typescript',
      update: '6.0.4',
    });
    expect(renderOutdatedTable(crlfTable)).toContain('typescript-v6 (dev)');
  });
});
