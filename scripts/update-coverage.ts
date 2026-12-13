#!/usr/bin/env bun

/**
 * @fileoverview Update Coverage Script
 * @module scripts/update-coverage
 *
 * Runs test coverage via Istanbul provider, parses results, updates the
 * README badge, and optionally commits changes to git.
 *
 * Istanbul instruments at the AST level — no node:inspector dependency,
 * runs natively under Bun without Node.js workarounds.
 *
 * Usage:
 *   bun run scripts/update-coverage.ts           # Dry run (no commit)
 *   bun run scripts/update-coverage.ts --commit  # Run and commit changes
 *   bun run scripts/update-coverage.ts --help    # Show usage
 *
 * Exit codes:
 *   0 — Changes committed (--commit) or dry-run with changes detected
 *   1 — Error (test failure, git failure, missing file)
 *   2 — No changes detected (coverage already up to date)
 */

import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { $ } from 'bun';
import { z } from 'zod';

// Istanbul's summary uses the same line mapping and percentage precision as the gate.
const metric = z.object({
  covered: z.int().nonnegative(),
  total: z.int().positive(),
  pct: z
    .number()
    .min(0)
    .max(100)
    .transform((value) => value.toFixed(2)),
});
const summary = z.object({
  total: z.object({ statements: metric, functions: metric, branches: metric, lines: metric }),
});
type CoverageStats = z.infer<typeof summary>['total'];
type CoverageMetric = z.infer<typeof metric>;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ROOT_DIR = resolve(import.meta.dirname ?? process.cwd(), '..');
const COVERAGE_DIR = join(ROOT_DIR, 'coverage');
const COVERAGE_SUMMARY = join(COVERAGE_DIR, 'coverage-summary.json');
const COVERAGE_JSON_REL = 'coverage/coverage-final.json';
const README_PATH = join(ROOT_DIR, 'README.md');

const KNOWN_FLAGS = new Set(['--commit', '--help']);

/** Exit codes for CI differentiation */
const EXIT = { OK: 0, ERROR: 1, NO_CHANGES: 2 } as const;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log(`Usage: bun run scripts/update-coverage.ts [options]

Options:
  --commit    Commit coverage-final.json and README badge to git (default: dry run)
  --help      Show this help message

Exit codes:
  0  Changes committed or dry-run with changes detected
  1  Error (test failure, git failure, missing file)
  2  No changes detected (coverage already up to date)`);
}

function parseArgs(argv: string[]): { shouldCommit: boolean } | null {
  let shouldCommit = false;

  for (const arg of argv) {
    if (arg === '--help') {
      printHelp();
      return null;
    } else if (arg === '--commit') {
      shouldCommit = true;
    } else if (arg.startsWith('--')) {
      if (!KNOWN_FLAGS.has(arg)) {
        console.warn(`Unknown flag '${arg}' — ignoring. Run with --help for usage.`);
      }
    }
  }

  return { shouldCommit };
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

async function changedPaths(): Promise<string[]> {
  const changed = await $`git diff --name-only -z HEAD -- ${COVERAGE_JSON_REL} README.md`
    .cwd(ROOT_DIR)
    .text();
  return changed.split('\0').filter(Boolean);
}

// ---------------------------------------------------------------------------
// Coverage execution
// ---------------------------------------------------------------------------

function cleanCoverageDir(): void {
  rmSync(COVERAGE_DIR, { recursive: true, force: true });
}

async function runCoverage(): Promise<boolean> {
  console.log('Running test coverage (Istanbul provider)...\n');

  try {
    // Istanbul instruments at the AST level — runs natively under Bun
    // without the node:inspector dependency that V8 coverage requires.
    await $`bunx vitest run --coverage`.cwd(ROOT_DIR);
    console.log('\nCoverage generation complete\n');
    return true;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`\nCoverage generation failed: ${msg}\n`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Stats parsing
// ---------------------------------------------------------------------------

async function getCoverageStats(): Promise<CoverageStats> {
  return summary.parse(await Bun.file(COVERAGE_SUMMARY).json()).total;
}

// ---------------------------------------------------------------------------
// README badge update
// ---------------------------------------------------------------------------

/**
 * Pick a shields.io color based on the coverage percentage.
 */
function badgeColor(pct: number): string {
  if (pct >= 80) return 'brightgreen';
  if (pct >= 70) return 'green';
  if (pct >= 60) return 'yellowgreen';
  if (pct >= 50) return 'yellow';
  if (pct >= 40) return 'orange';
  return 'red';
}

async function updateReadmeBadge(stats: CoverageStats): Promise<boolean> {
  const readmeFile = Bun.file(README_PATH);
  if (!(await readmeFile.exists())) {
    console.warn('README.md not found — skipping badge update');
    return false;
  }

  const content = await readmeFile.text();
  const pct = parseFloat(stats.statements.pct);
  const color = badgeColor(pct);
  const newBadge = `[![Code Coverage](https://img.shields.io/badge/Coverage-${stats.statements.pct}%25-${color}.svg?style=flat-square)](./coverage/index.html)`;

  // Match any existing coverage badge (any percentage, any color)
  const badgePattern =
    /\[!\[Code Coverage\]\(https:\/\/img\.shields\.io\/badge\/Coverage-[\d.]+%25-\w+\.svg\?style=flat-square\)\]\(\.\/coverage\/index\.html\)/;

  if (!badgePattern.test(content)) {
    console.warn('Coverage badge not found in README.md — skipping update');
    return false;
  }

  const updated = content.replace(badgePattern, newBadge);
  if (updated === content) {
    console.log('README badge already up to date');
    return false;
  }

  await Bun.write(README_PATH, updated);
  console.log(`README badge updated → ${stats.statements.pct}% (${color})\n`);
  return true;
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

function formatMetricLine(label: string, metric: CoverageMetric, delta?: CoverageMetric): string {
  const pctStr = metric.pct.padStart(7);
  const counts = `(${metric.covered}/${metric.total})`;
  let line = `  ${label} ${pctStr}%  ${counts}`;

  if (delta) {
    const prev = parseFloat(delta.pct);
    const curr = parseFloat(metric.pct);
    const diff = curr - prev;
    if (Math.abs(diff) >= 0.01) {
      const sign = diff > 0 ? '+' : '';
      line += `  ${sign}${diff.toFixed(2)}%`;
    }
  }

  return line;
}

function printStats(stats: CoverageStats, previous?: CoverageStats | null): void {
  console.log('Coverage:');
  console.log(formatMetricLine('Statements:', stats.statements, previous?.statements));
  console.log(formatMetricLine('Functions: ', stats.functions, previous?.functions));
  console.log(formatMetricLine('Branches:  ', stats.branches, previous?.branches));
  console.log(formatMetricLine('Lines:     ', stats.lines, previous?.lines));
  console.log();
}

async function commitChanges(stats: CoverageStats, paths: string[]): Promise<void> {
  const message = `chore(coverage): update test coverage reports\n\nStatements: ${stats.statements.pct}% | Functions: ${stats.functions.pct}% | Branches: ${stats.branches.pct}% | Lines: ${stats.lines.pct}%`;
  await $`git commit --only -m ${message} -- ${paths}`.cwd(ROOT_DIR);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) process.exit(EXIT.OK);

  const { shouldCommit } = parsed;
  const dryRun = !shouldCommit;

  console.log('Update Coverage Script\n');
  console.log(`Mode: ${dryRun ? 'DRY RUN (no commit)' : 'COMMIT'}\n`);
  console.log(`${'\u2500'.repeat(50)}\n`);

  if (shouldCommit && (await changedPaths()).length > 0) {
    throw new Error('Separate existing README and coverage changes before using --commit.');
  }
  const previousStats = (await Bun.file(COVERAGE_SUMMARY).exists())
    ? await getCoverageStats()
    : null;

  cleanCoverageDir();
  if (!(await runCoverage())) process.exit(EXIT.ERROR);

  const stats = await getCoverageStats();
  printStats(stats, previousStats);
  const badgeChanged = await updateReadmeBadge(stats);
  const paths = await changedPaths();
  if (!badgeChanged && !paths.includes(COVERAGE_JSON_REL)) {
    console.log('No tracked coverage changes.');
    process.exit(EXIT.NO_CHANGES);
  }

  if (dryRun) {
    console.log('DRY RUN: Changes not committed');
    return;
  }

  await commitChanges(stats, paths);
}

main().catch((error) => {
  console.error('Unexpected error:', error);
  process.exit(EXIT.ERROR);
});
