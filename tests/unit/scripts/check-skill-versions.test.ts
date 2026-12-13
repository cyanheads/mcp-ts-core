/**
 * @fileoverview Tests for scripts/check-skill-versions.ts — the worktree-deleted
 * SKILL.md guard (issue #237). `git diff --name-only HEAD` lists deleted files and
 * `git show HEAD:<path>` still returns the blob, so the loop reached
 * `readFileSync` on a path no longer on disk and crashed with ENOENT. The
 * framework's own `maintenance` skill deletes upstream-pruned skills, so this is
 * hit on every such pass until committed. Spawns the real script against a temp git
 * repo reproducing the deletion — the bug is a process-level crash, so the test
 * asserts a clean exit, not a thrown stack trace.
 *
 * The other suites cover the policy itself, both directions: one step per
 * release against the last `v*` tag, and the typo/whitespace carve-outs
 * (whitespace-only edits, `devcheck.config.json` `skillVersions.ignore`).
 * @module tests/unit/scripts/check-skill-versions.test
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../scripts/check-skill-versions.ts',
);

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
}

function writeSkill(dir: string, name: string, version: string, body: string): void {
  mkdirSync(resolve(dir, 'framework-skills', name), { recursive: true });
  writeFileSync(
    resolve(dir, 'framework-skills', name, 'SKILL.md'),
    `---\nname: ${name}\nmetadata:\n  version: "${version}"\n---\n\n${body}\n`,
  );
}

/** Run the real check against `cwd` as the project root it inspects. */
function runCheck(cwd: string): { code: number; stdout: string } {
  const result = spawnSync('bun', ['run', SCRIPT], { cwd, encoding: 'utf-8' });
  return { code: result.status ?? -1, stdout: `${result.stdout}${result.stderr}` };
}

describe('check-skill-versions · worktree-deleted skill (#237)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'check-skill-versions-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips a SKILL.md deleted from the worktree instead of crashing on ENOENT', () => {
    writeSkill(dir, 'doomed', '1.0', 'Body to be pruned.');
    writeSkill(dir, 'kept', '1.0', 'Surviving body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed skills']);

    // Mirror the maintenance-skill prune: remove a tracked skill from the worktree.
    git(dir, ['rm', 'framework-skills/doomed/SKILL.md']);

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).toContain('Skill versions are in step with body changes.');
    // The pre-fix failure crashed reading the deleted file — assert no ENOENT escapes.
    expect(stdout).not.toContain('ENOENT');
  });

  it('still flags a real version-bump violation on a surviving skill', () => {
    writeSkill(dir, 'doomed', '1.0', 'Body to be pruned.');
    writeSkill(dir, 'kept', '1.0', 'Original body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed skills']);

    // Delete one (the guarded path) and change another's body without bumping.
    git(dir, ['rm', 'framework-skills/doomed/SKILL.md']);
    writeSkill(dir, 'kept', '1.0', 'Changed body, version not bumped.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('framework-skills/kept/SKILL.md');
    expect(stdout).not.toContain('framework-skills/doomed/SKILL.md');
    expect(stdout).not.toContain('ENOENT');
  });
});

describe('check-skill-versions · one step per release', () => {
  let dir: string;

  /** Seed a repo whose last release tag holds `framework-skills/kept` at 1.0. */
  function seedRelease(packageName: string): void {
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: packageName }));
    writeSkill(dir, 'kept', '1.0', 'Released body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'release']);
    git(dir, ['tag', '--no-sign', '-a', 'v0.1.0', '-m', 'release']);
  }

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'check-skill-versions-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a single minor step past the last release tag', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.1', 'Edited body.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).toContain('Skill versions are in step with body changes.');
  });

  it('accepts a single major step to X.0', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '2.0', 'Restructured body.');

    expect(runCheck(dir).code).toBe(0);
  });

  it('flags a skill bumped more than one step since the last release tag', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.3', 'Edited three times, bumped three times.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('framework-skills/kept/SKILL.md');
    expect(stdout).toContain('"1.0" at v0.1.0');
    expect(stdout).toContain('"1.3"');
  });

  it('flags an overshoot already committed after the tag', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.1', 'First edit.');
    git(dir, ['commit', '-am', 'docs: first edit']);
    writeSkill(dir, 'kept', '1.2', 'Second edit.');
    git(dir, ['commit', '-am', 'docs: second edit']);

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('"1.2"');
  });

  it('lets a later edit share the bump an earlier commit in the cycle made', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.1', 'First edit.');
    git(dir, ['commit', '-am', 'docs: first edit']);
    writeSkill(dir, 'kept', '1.1', 'Second edit, same release.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).toContain('Skill versions are in step with body changes.');
  });

  it('still flags an unbumped edit when the skill has not moved since the tag', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.0', 'Edited body, no bump.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('metadata.version is still "1.0"');
  });

  it('lets a consumer repo take a multi-step jump from a skill sync', () => {
    seedRelease('some-mcp-server');
    writeSkill(dir, 'kept', '1.5', 'Synced from a newer framework release.');

    expect(runCheck(dir).code).toBe(0);
  });

  it('flags a major step that does not land on X.0', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '2.1', 'Restructured body.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('is "2.1", more than one step past "1.0" at v0.1.0');
  });

  it('lets a skill added since the last release tag take later edits without another bump', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'fresh', '1.0', 'New this cycle.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'docs: add fresh skill']);
    writeSkill(dir, 'fresh', '1.0', 'New this cycle, edited again.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).toContain('Skill versions are in step with body changes.');
  });

  it('skips the step check when no release tag exists', () => {
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: '@cyanheads/mcp-ts-core' }));
    writeSkill(dir, 'kept', '1.0', 'Body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);
    writeSkill(dir, 'kept', '1.4', 'Edited body.');

    expect(runCheck(dir).code).toBe(0);
  });

  it('flags a committed-but-unbumped edit since the last release tag', () => {
    seedRelease('@cyanheads/mcp-ts-core');
    writeSkill(dir, 'kept', '1.0', 'Committed edit without a bump.');
    git(dir, ['commit', '-am', 'docs: forgot to bump skill version']);

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('framework-skills/kept/SKILL.md');
    expect(stdout).toContain('metadata.version is still "1.0"');
  });

  it('requires a bump when a sibling file under framework-skills/<name>/ changes', () => {
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: '@cyanheads/mcp-ts-core' }));
    writeSkill(dir, 'kept', '1.0', 'Released body.');
    mkdirSync(resolve(dir, 'framework-skills', 'kept', 'references'), { recursive: true });
    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'references', 'patterns.md'),
      '# Original patterns\n',
    );
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'release']);
    git(dir, ['tag', '--no-sign', '-a', 'v0.1.0', '-m', 'release']);

    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'references', 'patterns.md'),
      '# Updated patterns with new rule\n',
    );

    const unbumped = runCheck(dir);
    expect(unbumped.code).toBe(1);
    expect(unbumped.stdout).toContain('framework-skills/kept/SKILL.md');
    expect(unbumped.stdout).toContain('metadata.version is still "1.0"');

    writeSkill(dir, 'kept', '1.1', 'Released body.');
    expect(runCheck(dir).code).toBe(0);
  });

  it('rejects a 3-part version like 1.5.9 as an overshoot instead of ignoring the patch segment', () => {
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: '@cyanheads/mcp-ts-core' }));
    writeSkill(dir, 'kept', '1.4', 'Released body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'release']);
    git(dir, ['tag', '--no-sign', '-a', 'v0.1.0', '-m', 'release']);

    writeSkill(dir, 'kept', '1.5.9', 'Edited body with 3-part version.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('is "1.5.9", more than one step past "1.4" at v0.1.0');
  });
});

describe('check-skill-versions · frontmatter parsing and deletion', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'check-skill-versions-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('handles CRLF frontmatter, inline comments, and ignores top-level version keys', () => {
    mkdirSync(resolve(dir, 'framework-skills', 'kept'), { recursive: true });
    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'SKILL.md'),
      '---\r\nname: kept\r\nversion: "9.9"\r\nmetadata:\r\n  version: "1.0" # released\r\n---\r\n\r\nOriginal body.\r\n',
    );
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);

    // Changing only top-level version while leaving metadata.version at 1.0 must still flag.
    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'SKILL.md'),
      '---\r\nname: kept\r\nversion: "10.0"\r\nmetadata:\r\n  version: "1.0" # still 1.0\r\n---\r\n\r\nChanged body.\r\n',
    );
    const unbumped = runCheck(dir);
    expect(unbumped.code).toBe(1);
    expect(unbumped.stdout).toContain('metadata.version is still "1.0"');

    // Bumping metadata.version (unquoted with trailing comment) passes.
    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'SKILL.md'),
      '---\r\nname: kept\r\nversion: "10.0"\r\nmetadata:\r\n  version: 1.1 # bumped\r\n---\r\n\r\nChanged body.\r\n',
    );
    expect(runCheck(dir).code).toBe(0);
  });

  it('flags deleting metadata.version as a violation instead of silently passing', () => {
    writeSkill(dir, 'kept', '1.0', 'Original body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);

    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'SKILL.md'),
      '---\nname: kept\nmetadata:\n  audience: external\n---\n\nChanged body without version.\n',
    );

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('framework-skills/kept/SKILL.md');
    expect(stdout).toContain('had metadata.version "1.0" removed');
  });

  it('treats a file-vs-directory collision on a tracked sibling as changed without crashing on EISDIR', () => {
    writeSkill(dir, 'kept', '1.0', 'Original body.');
    mkdirSync(resolve(dir, 'framework-skills', 'kept', 'references'), { recursive: true });
    writeFileSync(
      resolve(dir, 'framework-skills', 'kept', 'references', 'patterns.md'),
      '# Original patterns\n',
    );
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);

    rmSync(resolve(dir, 'framework-skills', 'kept', 'references', 'patterns.md'));
    mkdirSync(resolve(dir, 'framework-skills', 'kept', 'references', 'patterns.md'), {
      recursive: true,
    });

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).not.toContain('EISDIR');
    expect(stdout).toContain('framework-skills/kept/SKILL.md');
    expect(stdout).toContain('metadata.version is still "1.0"');
  });

  it('skips cleanly without EISDIR when SKILL.md is replaced by a directory', () => {
    writeSkill(dir, 'kept', '1.0', 'Original body.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);

    rmSync(resolve(dir, 'framework-skills', 'kept', 'SKILL.md'));
    mkdirSync(resolve(dir, 'framework-skills', 'kept', 'SKILL.md'), { recursive: true });

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).not.toContain('EISDIR');
  });
});

describe('check-skill-versions · typo and whitespace carve-outs', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'check-skill-versions-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    writeSkill(dir, 'kept', '1.0', 'Original body text.');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'seed']);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a whitespace-only body edit without a bump', () => {
    writeSkill(dir, 'kept', '1.0', 'Original   body\ntext.\n\n');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(0);
    expect(stdout).toContain('Skill versions are in step with body changes.');
  });

  it.each([
    ['the bare skill name', 'kept'],
    ['the <name>/SKILL.md path', 'kept/SKILL.md'],
  ])('skips an unbumped edit to a skill ignored by %s', (_label, pattern) => {
    writeFileSync(
      resolve(dir, 'devcheck.config.json'),
      JSON.stringify({ skillVersions: { ignore: [pattern] } }),
    );
    writeSkill(dir, 'kept', '1.0', 'Typo fixed in the body text.');

    expect(runCheck(dir).code).toBe(0);
  });

  it('still flags the edit when the ignore list names a different skill', () => {
    writeFileSync(
      resolve(dir, 'devcheck.config.json'),
      JSON.stringify({ skillVersions: { ignore: ['other-skill'] } }),
    );
    writeSkill(dir, 'kept', '1.0', 'Typo fixed in the body text.');

    const { code, stdout } = runCheck(dir);

    expect(code).toBe(1);
    expect(stdout).toContain('metadata.version is still "1.0"');
  });
});
