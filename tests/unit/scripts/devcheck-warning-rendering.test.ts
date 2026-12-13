/**
 * @fileoverview Tests devcheck's per-step running-log rendering (issue #344).
 * Both the running-log renderer (`formatCheckResult`) and the summary table
 * (`printSummary`) key off the same explicit check `status` (`pass` / `warn` /
 * `fail` / `skip`), so the two surfaces cannot disagree about one outcome.
 *
 * Subprocess tests exercise the full CLI path against temp scaffolds for
 * warning-demoted, passing, and hard-failing steps; the failed-with-warning
 * renderer contract is tested directly via the exported `formatCheckResult` and
 * `evaluateOutcome` helpers.
 *
 * @module tests/unit/scripts/devcheck-warning-rendering.test
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createColors, evaluateOutcome, formatCheckResult } from '../../../scripts/devcheck.js';

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts');

const WARNING_MESSAGE = 'demo: SKILL.md body changed without a metadata.version bump';

/** A stub for one checker devcheck shells out to: print `message`, exit `code`. */
interface Stub {
  code: number;
  message: string;
}

let dir: string | undefined;

function makeScaffold(options: { stubs: Record<string, Stub> }): string {
  const root = mkdtempSync(resolve(tmpdir(), 'devcheck-warning-rendering-'));
  mkdirSync(resolve(root, 'scripts'));
  mkdirSync(resolve(root, 'framework-skills', 'demo'), { recursive: true });

  copyFileSync(resolve(SCRIPTS_DIR, 'devcheck.ts'), resolve(root, 'scripts', 'devcheck.ts'));
  writeFileSync(resolve(root, 'package.json'), '{"name":"scaffold","version":"0.0.0"}\n');
  writeFileSync(resolve(root, 'framework-skills', 'demo', 'SKILL.md'), '# demo\n');
  for (const [script, { code, message }] of Object.entries(options.stubs)) {
    writeFileSync(
      resolve(root, 'scripts', script),
      `console.log(${JSON.stringify(message)});\nprocess.exit(${code});\n`,
    );
  }
  return root;
}

/** A warning-demoted `Skill Versions` run: the stub exits 1 with clean stdout, demoted to warn. */
function skillVersionsScaffold(stub: Stub): string {
  return makeScaffold({ stubs: { 'check-skill-versions.ts': stub } });
}

function runCheck(only: string): { code: number; lines: string[]; out: string } {
  const result = spawnSync('bun', ['run', 'scripts/devcheck.ts', '--only', only, '--no-fix'], {
    cwd: dir,
    encoding: 'utf-8',
  });
  const out = `${result.stdout}${result.stderr}`.replace(/\u001b\[[0-9;]*m/g, '');
  return { code: result.status ?? -1, lines: out.split('\n'), out };
}

/** The running-log result line for a step — the one led by a status marker. */
function runningLogLine(lines: string[], checkName: string): string {
  return lines.find((line) => /^[✅❌⚠]/.test(line) && line.includes(checkName)) ?? '';
}

/** The step's summary row, which leads with the padded check name. */
function summaryRow(lines: string[], checkName: string): string {
  return lines.find((line) => line.startsWith(checkName)) ?? '';
}

/** Everything printed before the summary section — where the running log lives. */
function runningLog(out: string): string {
  return out.slice(0, out.indexOf('📊 Checkup Summary:'));
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('devcheck running-log rendering of a warning-demoted step (#344)', () => {
  it('marks the running-log line as a warning rather than a success', () => {
    dir = skillVersionsScaffold({ code: 1, message: WARNING_MESSAGE });
    const line = runningLogLine(runCheck('Skill Versions').lines, 'Skill Versions');
    expect(line).not.toContain('finished successfully');
    expect(line.startsWith('⚠')).toBe(true);
  });

  it('carries the warning message in the running log, leaving the demotion and exit code alone', () => {
    dir = skillVersionsScaffold({ code: 1, message: WARNING_MESSAGE });
    const { code, out, lines } = runCheck('Skill Versions');
    expect(runningLog(out)).toContain(WARNING_MESSAGE);
    expect(summaryRow(lines, 'Skill Versions')).toContain('WARNING');
    expect(code).toBe(0);
  });
});

describe('devcheck running-log rendering of undemoted results (#344)', () => {
  it('renders a clean pass exactly as before', () => {
    dir = skillVersionsScaffold({ code: 0, message: 'framework-skills/ is in sync.' });
    const { code, lines } = runCheck('Skill Versions');
    expect(runningLogLine(lines, 'Skill Versions')).toMatch(
      /^✅ Skill Versions finished successfully in \d+ms\.$/,
    );
    expect(code).toBe(0);
  });

  it('renders a hard failure exactly as before', () => {
    dir = makeScaffold({
      stubs: { 'lint-mcp.ts': { code: 3, message: 'definition error' } },
    });
    const { code, lines } = runCheck('MCP Definitions');
    expect(runningLogLine(lines, 'MCP Definitions')).toMatch(
      /^❌ MCP Definitions failed \(Code 3\) in \d+ms\.$/,
    );
    expect(code).toBe(1);
  });

  it('renders a failed outcome carrying a warning as a failure, matching the summary', () => {
    const plain = createColors(false);
    const evaluated = evaluateOutcome({ status: 'fail', warning: WARNING_MESSAGE }, 1);
    expect(evaluated).toEqual({ exitCode: 1, status: 'fail', warning: WARNING_MESSAGE });

    const line = formatCheckResult(
      {
        checkName: 'Skill Versions',
        duration: 12,
        ...evaluated,
      },
      plain,
    );
    expect(line).toBe('❌ Skill Versions failed (Code 1) in 12ms.');
    expect(line).not.toContain('⚠');
    expect(line).not.toContain('finished successfully');
  });
});
