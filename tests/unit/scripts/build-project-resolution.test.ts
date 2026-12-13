/**
 * @fileoverview Tests how `scripts/build.ts` resolves the tsconfig it compiles
 * (issue #440). The script ships to consumers verbatim, and the two layouts it
 * has to serve disagree: this repo keeps its project tsconfigs in `config/`
 * (#432) while the `init` scaffold writes `tsconfig.build.json` at the root, so
 * a hardcoded default fails one of them on the first `bun run build`.
 *
 * `build.ts` roots itself at the SCRIPT location and invokes
 * `node_modules/.bin/tsc` / `tsc-alias` from there, so the scaffold is a temp
 * project carrying the copied script and two recording shims — the argv they
 * capture is what the script actually asked the compiler to build.
 *
 * @module tests/unit/scripts/build-project-resolution.test
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts');

const TSCONFIG_BODY = `${JSON.stringify({ compilerOptions: { outDir: 'dist' } })}\n`;

let dir: string;

/**
 * A project carrying `build.ts` and shims for the two binaries it drives. Each
 * shim appends `<tool> <argv>` to a log and fails the way `tsc` does when the
 * `-p` path does not exist, so a wrong default is a loud failure, not a silent
 * fallback.
 */
function makeScaffold(
  options: {
    emitDist?: boolean;
    emitDir?: string;
    showConfigOutDir?: string;
    signalOnTsc?: string;
  } = {},
): string {
  const { emitDist = true, emitDir = 'dist', showConfigOutDir, signalOnTsc } = options;
  const root = mkdtempSync(resolve(tmpdir(), 'build-project-resolution-'));
  mkdirSync(resolve(root, 'scripts'));
  mkdirSync(resolve(root, 'node_modules', '.bin'), { recursive: true });
  copyFileSync(resolve(SCRIPTS_DIR, 'build.ts'), resolve(root, 'scripts', 'build.ts'));
  writeFileSync(resolve(root, 'package.json'), '{"name":"scaffold","version":"0.0.0"}\n');

  const log = resolve(root, 'invocations.log');
  for (const tool of ['tsc', 'tsc-alias']) {
    const showConfigBlock =
      tool === 'tsc'
        ? showConfigOutDir !== undefined
          ? [
              'if [ "$3" = "--showConfig" ]; then',
              `  printf '%s\\n' '${JSON.stringify({ compilerOptions: { outDir: showConfigOutDir } })}'`,
              '  exit 0',
              'fi',
            ]
          : ['if [ "$3" = "--showConfig" ]; then', '  exit 1', 'fi']
        : [];
    const signalBlock =
      tool === 'tsc' && signalOnTsc
        ? [
            'printf "partial tsc stdout\\n"',
            'printf "partial tsc stderr\\n" >&2',
            `kill -${signalOnTsc} $$`,
          ]
        : [];
    const emitLine =
      tool === 'tsc' && emitDist
        ? [`mkdir -p "${emitDir}"`, `printf 'export {};\\n' > "${emitDir}/index.js"`]
        : [];
    writeFileSync(
      resolve(root, 'node_modules', '.bin', tool),
      [
        '#!/bin/sh',
        `echo "${tool} $*" >> "${log}"`,
        'if [ ! -f "$2" ]; then',
        `  echo "error TS5058: The specified path does not exist: '$2'." >&2`,
        '  exit 2',
        'fi',
        ...showConfigBlock,
        ...signalBlock,
        ...emitLine,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
  return root;
}

function writeTsconfig(relativePath: string): void {
  const target = resolve(dir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, TSCONFIG_BODY);
}

function runBuild(args: string[] = []): { code: number; invocations: string[]; out: string } {
  const result = spawnSync('bun', ['run', 'scripts/build.ts', ...args], {
    cwd: dir,
    encoding: 'utf-8',
  });
  const logPath = resolve(dir, 'invocations.log');
  return {
    code: result.status ?? -1,
    invocations: existsSync(logPath)
      ? readFileSync(logPath, 'utf-8').split('\n').filter(Boolean)
      : [],
    out: `${result.stdout}${result.stderr}`,
  };
}

describe('build.ts tsconfig resolution (#440)', () => {
  beforeEach(() => {
    dir = makeScaffold();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('builds a scaffold that keeps tsconfig.build.json at the root', () => {
    writeTsconfig('tsconfig.build.json');
    const { code, invocations, out } = runBuild();
    expect(out).toContain('tsconfig: tsconfig.build.json');
    expect(invocations).toEqual([
      'tsc -p tsconfig.build.json',
      'tsc-alias -p tsconfig.build.json',
      'tsc -p tsconfig.build.json --showConfig',
    ]);
    expect(code).toBe(0);
  });

  it('builds a project that keeps its tsconfigs in config/', () => {
    writeTsconfig('config/tsconfig.build.json');
    const { code, invocations } = runBuild();
    expect(invocations).toEqual([
      'tsc -p config/tsconfig.build.json',
      'tsc-alias -p config/tsconfig.build.json',
      'tsc -p config/tsconfig.build.json --showConfig',
    ]);
    expect(code).toBe(0);
  });

  it('prefers config/ when a project carries both', () => {
    writeTsconfig('config/tsconfig.build.json');
    writeTsconfig('tsconfig.build.json');
    const { code, invocations } = runBuild();
    expect(invocations[0]).toBe('tsc -p config/tsconfig.build.json');
    expect(code).toBe(0);
  });

  it('fails loudly when neither location has a build tsconfig', () => {
    const { code, out } = runBuild();
    expect(code).not.toBe(0);
    expect(out).toContain('tsconfig.build.json');
  });

  it('passes an explicit --project through verbatim, over either default', () => {
    writeTsconfig('config/tsconfig.build.json');
    writeTsconfig('custom/tsconfig.release.json');
    const { code, invocations, out } = runBuild(['--project', 'custom/tsconfig.release.json']);
    expect(out).toContain('tsconfig: custom/tsconfig.release.json');
    expect(invocations).toEqual([
      'tsc -p custom/tsconfig.release.json',
      'tsc-alias -p custom/tsconfig.release.json',
      'tsc -p custom/tsconfig.release.json --showConfig',
    ]);
    expect(code).toBe(0);
  });

  it('still fails on an explicit --project naming a file that does not exist', () => {
    writeTsconfig('config/tsconfig.build.json');
    const { code, invocations, out } = runBuild(['--project', 'nope.json']);
    expect(invocations).toEqual(['tsc -p nope.json']);
    expect(out).toContain('nope.json');
    expect(code).not.toBe(0);
  });

  it.each([
    ['--project=<path>', ['--project=custom/tsconfig.release.json']],
    ['-p <path>', ['-p', 'custom/tsconfig.release.json']],
    ['-p=<path>', ['-p=custom/tsconfig.release.json']],
  ])('accepts %s flag syntax', (_label, args) => {
    writeTsconfig('config/tsconfig.build.json');
    writeTsconfig('custom/tsconfig.release.json');
    const { code, invocations, out } = runBuild(args);
    expect(out).toContain('tsconfig: custom/tsconfig.release.json');
    expect(invocations).toEqual([
      'tsc -p custom/tsconfig.release.json',
      'tsc-alias -p custom/tsconfig.release.json',
      'tsc -p custom/tsconfig.release.json --showConfig',
    ]);
    expect(code).toBe(0);
  });

  it.each([
    ['bare --project', ['--project']],
    ['bare -p', ['-p']],
    ['empty --project=', ['--project=']],
    ['empty -p=', ['-p=']],
    ['dash-prefixed --project=', ['--project=-other']],
    ['dash-prefixed -p=', ['-p=--other']],
  ])('fails with a clear error when %s has no value', (_label, args) => {
    writeTsconfig('config/tsconfig.build.json');
    const { code, invocations, out } = runBuild(args);
    expect(code).toBe(1);
    expect(invocations).toEqual([]);
    expect(out).toContain('Missing tsconfig path');
  });

  it('fails when tsc succeeds without emitting any files in dist/', () => {
    rmSync(dir, { recursive: true, force: true });
    dir = makeScaffold({ emitDist: false });
    writeTsconfig('tsconfig.build.json');

    const { code, out } = runBuild();

    expect(code).toBe(1);
    expect(out).toContain('no output files emitted');
    expect(out).not.toContain('Build complete');
  });

  it('checks the resolved custom outDir from tsc --showConfig rather than hardcoding dist/', () => {
    rmSync(dir, { recursive: true, force: true });
    dir = makeScaffold({
      emitDist: true,
      emitDir: 'custom-out',
      showConfigOutDir: '../custom-out',
    });
    writeTsconfig('custom/tsconfig.release.json');

    const ok = runBuild(['--project', 'custom/tsconfig.release.json']);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('Build complete');

    // Empty custom outDir fails even when a stale dist/ has files.
    rmSync(dir, { recursive: true, force: true });
    dir = makeScaffold({ emitDist: false, showConfigOutDir: '../custom-out' });
    writeTsconfig('custom/tsconfig.release.json');
    mkdirSync(resolve(dir, 'dist'), { recursive: true });
    writeFileSync(resolve(dir, 'dist', 'stale.js'), 'export {};\n');

    const empty = runBuild(['--project', 'custom/tsconfig.release.json']);
    expect(empty.code).toBe(1);
    expect(empty.out).toContain('no output files emitted');
    expect(empty.out).toContain('custom-out');
  });

  it('prints signal termination error even when stdout and stderr are non-empty', () => {
    rmSync(dir, { recursive: true, force: true });
    dir = makeScaffold({ signalOnTsc: 'TERM' });
    writeTsconfig('tsconfig.build.json');

    const { code, out } = runBuild();
    expect(code).toBe(1);
    expect(out).toContain('partial tsc stdout');
    expect(out).toContain('partial tsc stderr');
    expect(out).toContain('terminated by signal SIGTERM');
  });
});
