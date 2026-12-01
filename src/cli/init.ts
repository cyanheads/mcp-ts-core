#!/usr/bin/env node
/**
 * @fileoverview CLI entry point for `@cyanheads/mcp-ts-core`. Dispatches subcommands.
 * Supports `init` for scaffolding new consumer projects and `app-render` (loaded on
 * demand) for rendering an app tool's view in the headless MCP Apps host.
 * @module src/cli/init
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATES_DIR = join(PACKAGE_ROOT, 'templates');
const SKILLS_DIR = join(PACKAGE_ROOT, 'framework-skills');
const SCRIPTS_DIR = join(PACKAGE_ROOT, 'scripts');
const PACKAGE_JSON = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8')) as {
  version: string;
  files?: string[];
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
/**
 * Scaffold scripts derived from `package.json` `files:` — the canonical
 * declaration of what ships to consumers. Avoids a static list that
 * silently drifts when new framework scripts are added (issues #69, #73).
 */
const SCAFFOLD_SCRIPTS = (PACKAGE_JSON.files ?? [])
  .filter((entry) => entry.startsWith('scripts/') && entry.endsWith('.ts'))
  .map((entry) => entry.slice('scripts/'.length))
  .sort();
/** Ceiling on each `git config` read; a local config read answers in milliseconds. */
const GIT_CONFIG_TIMEOUT_MS = 5_000;
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.ts',
  '.js',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.txt',
  '',
]);

// ── CLI dispatch ──────────────────────────────────────────────────────

const [subcommand] = process.argv.slice(2);

if (subcommand === 'init') {
  init();
} else if (subcommand === 'app-render') {
  const { appRender } = await import('./app-render.js');
  process.exitCode = await appRender(process.argv.slice(3));
} else {
  printUsage();
  process.exit(subcommand === undefined || subcommand === '--help' || subcommand === '-h' ? 0 : 1);
}

function printUsage(): void {
  console.log(`
  @cyanheads/mcp-ts-core v${PACKAGE_JSON.version}

  Usage:
    mcp-ts-core init [name]    Scaffold a new MCP server project
                               Without [name], scaffolds in place (upgrade flow)
    mcp-ts-core app-render ... Render an app tool's view in a headless MCP Apps host
                               and print the report (app-render --help for options)
    mcp-ts-core --help, -h     Show this help message
    mcp-ts-core init --help    Show init help (same output)

  Examples:
    bunx @cyanheads/mcp-ts-core init my-mcp-server
    bunx @cyanheads/mcp-ts-core app-render --tool my_app_tool -- bun run dist/index.js
`);
}

// ── Init command ──────────────────────────────────────────────────────

function init(): void {
  const args = process.argv.slice(3);

  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const name = args.find((a) => !a.startsWith('-'));
  const unknownFlags = args.filter((a) => a.startsWith('-') && a !== name);
  if (unknownFlags.length > 0) {
    console.error(`  Error: unknown flag(s): ${unknownFlags.join(', ')}`);
    console.error(`  Run "bunx @cyanheads/mcp-ts-core init --help" for usage.`);
    process.exit(1);
  }

  const dest = name ? join(process.cwd(), name) : process.cwd();
  const packageName = name ?? basename(dest);

  if (name) {
    if (!/^[a-zA-Z0-9_][\w.-]*$/.test(name) || name.includes('..')) {
      console.error(
        `  Error: invalid project name "${name}". Use alphanumeric, hyphens, underscores, dots.`,
      );
      process.exit(1);
    }
    mkdirSync(dest, { recursive: true });
  }

  console.log(`\n  Scaffolding${name ? ` ${name}` : ''} in ${dest}\n`);

  const author = readGitAuthor(dest);
  const substitutions: Record<string, string> = {
    PACKAGE_NAME: packageName,
    FRAMEWORK_VERSION: PACKAGE_JSON.version,
    MCP_SDK_VERSION: PACKAGE_JSON.dependencies?.['@modelcontextprotocol/server'] ?? '',
    ZOD_VERSION: PACKAGE_JSON.peerDependencies?.zod ?? '',
    // The placeholder sits inside a JSON string in package.json, so the value is
    // that string's escaped body: a `"` or `\` in a git name stays valid JSON.
    AUTHOR: JSON.stringify(author).slice(1, -1),
  };

  const created: string[] = [];
  const skipped: string[] = [];

  // Step 1: Copy templates
  copyTemplates(dest, substitutions, created, skipped);

  // Step 2: Copy scripts
  copyScripts(dest, created, skipped);

  // Step 3: Copy external skills
  copyExternalSkills(dest, created, skipped);

  // Print summary
  printSummary(created, skipped, name, author);
}

// ── Git identity ──────────────────────────────────────────────────────

/**
 * The scaffolding user's git identity as an npm `author` string: `Name <email>`,
 * `Name` alone without an email, `''` without a name or without git. Read in
 * the destination directory, so an identity set in a repository that holds it
 * wins over the global one, as it does for commits made there.
 */
function readGitAuthor(cwd: string): string {
  const name = readGitConfig('user.name', cwd);
  if (!name) return '';
  const email = readGitConfig('user.email', cwd);
  return email ? `${name} <${email}>` : name;
}

/**
 * One `git config` value, trimmed. Exit 1 (key unset), a missing `git` binary,
 * and an unreadable config all leave the identity unknown, which the summary
 * reports as an empty author — scaffolding never fails on it.
 */
function readGitConfig(key: string, cwd: string): string {
  try {
    return execFileSync('git', ['config', '--get', key], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_CONFIG_TIMEOUT_MS,
    }).trim();
  } catch {
    return '';
  }
}

// ── Template copying ──────────────────────────────────────────────────

function copyTemplates(
  dest: string,
  substitutions: Record<string, string>,
  created: string[],
  skipped: string[],
): void {
  const entries = walkDir(TEMPLATES_DIR);

  for (const srcPath of entries) {
    let relPath = relative(TEMPLATES_DIR, srcPath);

    // Strip template naming conventions that prevent IDE auto-discovery:
    //   biome.template.json → biome.json
    //   _tsconfig.json      → tsconfig.json
    relPath = relPath.replace(/\.template\.json$/, '.json');
    relPath = relPath.replace(/(^|\/)_([^/]+)$/, '$1$2');

    const destPath = join(dest, relPath);

    if (isTextFile(srcPath)) {
      if (existsSync(destPath)) {
        skipped.push(relPath);
        continue;
      }
      mkdirSync(dirname(destPath), { recursive: true });
      let content = readFileSync(srcPath, 'utf-8');
      for (const [key, value] of Object.entries(substitutions)) {
        // A replacer function inserts the value literally; a replacement string
        // would expand `$&`, `$'`, and `$$` patterns a git name can carry.
        content = content.replaceAll(`{{${key}}}`, () => value);
      }
      writeFileSync(destPath, content);
      created.push(relPath);
    } else {
      copyIfAbsent(srcPath, destPath, relPath, created, skipped);
    }
  }
}

// ── Script copying ────────────────────────────────────────────────────

function copyScripts(dest: string, created: string[], skipped: string[]): void {
  if (!existsSync(SCRIPTS_DIR)) return;

  for (const scriptName of SCAFFOLD_SCRIPTS) {
    const srcPath = join(SCRIPTS_DIR, scriptName);
    if (!existsSync(srcPath)) continue;

    const relPath = join('scripts', scriptName);
    const destPath = join(dest, relPath);

    copyIfAbsent(srcPath, destPath, relPath, created, skipped);
  }
}

// ── Skill copying ─────────────────────────────────────────────────────

function copyExternalSkills(dest: string, created: string[], skipped: string[]): void {
  if (!existsSync(SKILLS_DIR)) return;

  const skillDirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());

  for (const dir of skillDirs) {
    const skillMdPath = join(SKILLS_DIR, dir.name, 'SKILL.md');
    if (!existsSync(skillMdPath)) continue;

    const audience = extractAudience(readFileSync(skillMdPath, 'utf-8'));
    if (audience !== 'external') continue;

    const skillFiles = walkDir(join(SKILLS_DIR, dir.name));

    for (const srcPath of skillFiles) {
      const relPath = join(
        'framework-skills',
        dir.name,
        relative(join(SKILLS_DIR, dir.name), srcPath),
      );
      const destPath = join(dest, relPath);

      copyIfAbsent(srcPath, destPath, relPath, created, skipped);
    }
  }
}

/**
 * Extract `metadata.audience` from SKILL.md YAML frontmatter.
 * Simple regex — avoids needing a YAML parser for a single field read.
 */
function extractAudience(content: string): string | undefined {
  const frontmatter = content.match(/^---\n([\s\S]*?)\n---/);
  if (!frontmatter?.[1]) return;
  // Match `audience:` indented under `metadata:` (may have sibling keys before it)
  const nested = frontmatter[1].match(/^metadata:\s*\n(?:\s+\w[\w-]*:.*\n)*\s+audience:\s*(\w+)/m);
  if (nested) return nested[1];
  return frontmatter[1].match(/^audience:\s*(\w+)/m)?.[1];
}

/** Copy a single file if the destination doesn't already exist, tracking the result. */
function copyIfAbsent(
  srcPath: string,
  destPath: string,
  relPath: string,
  created: string[],
  skipped: string[],
): boolean {
  if (existsSync(destPath)) {
    skipped.push(relPath);
    return false;
  }
  mkdirSync(dirname(destPath), { recursive: true });
  cpSync(srcPath, destPath);
  created.push(relPath);
  return true;
}

// ── Utilities ─────────────────────────────────────────────────────────

/** Recursively walk a directory, returning all file paths (no directories). */
function walkDir(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;

  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDir(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function isTextFile(filePath: string): boolean {
  return TEXT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function printSummary(
  created: string[],
  skipped: string[],
  name: string | undefined,
  author: string,
): void {
  if (created.length > 0) {
    console.log('  Created:');
    for (const f of created) {
      console.log(`    + ${f}`);
    }
  }

  if (skipped.length > 0) {
    console.log('\n  Skipped (already exist):');
    for (const f of skipped) {
      console.log(`    - ${f}`);
    }
  }

  console.log(`\n  ${created.length} created, ${skipped.length} skipped`);

  if (created.includes('package.json')) {
    console.log(
      author
        ? `\n  package.json author: ${author} (from git config)`
        : '\n  package.json author is empty: no git user.name was found. Set it to "Name <email>" before publishing.',
    );
  }

  if (created.length > 0) {
    console.log('\n  Next steps:');
    let step = 1;
    if (name) {
      console.log(`    ${step++}. cd ${name}`);
    }
    console.log(`    ${step++}. bun install`);
    console.log(`    ${step}. Run your coding agent and ask it to get started:\n`);
    console.log('       claude');
    console.log('       codex');
    console.log('       cursor\n');
    console.log('       Your agent will read CLAUDE.md/AGENTS.md and orient itself.');
    console.log();
  }
}
