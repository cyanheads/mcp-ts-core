/**
 * @fileoverview Resolves the consuming application's root — the directory of
 * the nearest `package.json` at or above the process entry module. Server
 * identity (name, version, description, keywords) and relative filesystem
 * paths anchor here, so they follow the installed server rather than whatever
 * directory the launching client happened to be in.
 * @module src/config/appRoot
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

import frameworkPackageJson from '../../package.json' with { type: 'json' };
import { runtimeCaps } from '../utils/internal/runtime.js';

/** Manifest fields that list what a package needs installed to run. */
const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

/** The subset of `package.json` fields that feed server identity. */
export type PackageManifest = {
  name?: string;
  version?: string;
  description?: string;
  keywords?: string[];
  /** The first web URL in the npm `funding` field. */
  fundingUrl?: string;
};

/** A resolved application root: the manifest and the directory holding it. */
export interface AppRoot {
  /** Absolute path to the directory containing the manifest. */
  dir: string;
  /** The identity fields read from that directory's `package.json`. */
  manifest: PackageManifest;
}

/** Parses `<dir>/package.json`, or `undefined` if absent/unreadable/unparseable. */
function readPackageJson(dir: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
}

/** Reads the identity fields of `<dir>/package.json`, or `undefined` if absent/unreadable. */
function readManifest(dir: string): PackageManifest | undefined {
  const parsed = readPackageJson(dir);
  if (parsed === undefined) return undefined;
  const manifest: PackageManifest = {};
  if (typeof parsed.name === 'string') manifest.name = parsed.name;
  if (typeof parsed.version === 'string') manifest.version = parsed.version;
  if (typeof parsed.description === 'string') manifest.description = parsed.description;
  if (Array.isArray(parsed.keywords)) {
    manifest.keywords = parsed.keywords.filter((k): k is string => typeof k === 'string');
  }
  const fundingUrl = firstFundingUrl(parsed.funding);
  if (fundingUrl) manifest.fundingUrl = fundingUrl;
  return manifest;
}

/** npm's `funding` is a URL, an object with a `url`, or an array of either. */
function firstFundingUrl(funding: unknown): string | undefined {
  const entries: unknown[] = Array.isArray(funding) ? funding : [funding];
  return entries
    .map((entry) =>
      typeof entry === 'object' && entry !== null && 'url' in entry ? entry.url : entry,
    )
    .find((url): url is string => typeof url === 'string' && /^https?:\/\//i.test(url));
}

/** Walks up from `startDir` and returns the first directory holding a readable `package.json`. */
function findManifestUpward(startDir: string): AppRoot | undefined {
  let dir = startDir;
  for (;;) {
    const manifest = readManifest(dir);
    if (manifest) return { dir, manifest };
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Returns the directory that owns the outermost `node_modules` tree containing
 * `dir`, or `undefined` when `dir` is not inside one.
 *
 * The *first* segment is the one that matters: a transitive dependency
 * (`…/node_modules/a/node_modules/b`) and every pnpm isolated layout
 * (`…/node_modules/.pnpm/<pkg>@<v>/node_modules/<pkg>`) nest, and the innermost
 * owner is itself inside `node_modules` — never the installing project.
 */
function nodeModulesOwner(dir: string): string | undefined {
  const segments = dir.split(sep);
  const index = segments.indexOf('node_modules');
  if (index <= 0) return undefined;
  return segments.slice(0, index).join(sep) || sep;
}

/**
 * True when `dir` declares a package workspace — a `workspaces` field in its
 * manifest (npm, Bun, Yarn) or a `pnpm-workspace.yaml` beside it.
 *
 * This is the discriminator that separates "the process runs from a package of
 * this workspace" from "the process happens to run somewhere under this
 * directory": a cache prefix and a plain project root are both ancestors of a
 * working directory inside them, exactly as a workspace root is.
 */
function declaresWorkspace(dir: string): boolean {
  if (existsSync(resolve(dir, 'pnpm-workspace.yaml'))) return true;
  return readPackageJson(dir)?.workspaces !== undefined;
}

/**
 * True when `dir`'s manifest declares this framework as a runtime dependency.
 * A package that runs the framework is a server, so it is the application
 * wherever it is installed. `devDependencies` do not count: they are never
 * installed for a dependency, so a package listing the framework only there
 * never runs it as an installed entry.
 */
function runsFramework(dir: string): boolean {
  const manifest = readPackageJson(dir);
  return RUNTIME_DEPENDENCY_FIELDS.some((field) => {
    const deps = manifest?.[field];
    return (
      typeof deps === 'object' && deps !== null && Object.hasOwn(deps, frameworkPackageJson.name)
    );
  });
}

/** True when `ancestor` strictly contains `dir`. */
function contains(ancestor: string, dir: string): boolean {
  return dir.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

/** Absolute, symlink-resolved path, or `undefined` when it cannot be read. */
function realPath(path: string): string | undefined {
  try {
    return realpathSync(resolve(path));
  } catch {
    return undefined;
  }
}

/**
 * Directory of the process entry module. `process.argv[1]` may name a file, a
 * directory (`node .`), or a symlinked bin shim, so the path is resolved
 * through the filesystem before its directory is taken.
 */
function entryDirectory(): string | undefined {
  const entry = process.argv[1];
  if (!entry) return undefined;
  const real = realPath(entry);
  if (!real) return undefined;
  try {
    return statSync(real).isDirectory() ? real : dirname(real);
  } catch {
    return dirname(real);
  }
}

/**
 * Resolves the application root without consulting the cache.
 *
 * Resolution order:
 *
 * 1. The nearest `package.json` at or above the entry module (`process.argv[1]`).
 *    This is the installed server's own package on every stdio launch path —
 *    `npx`, `.mcpb` bundles, a client config naming `dist/index.js` — none of
 *    which run from the package root.
 * 2. When that manifest belongs to a tool installed under a `node_modules` tree
 *    and the process runs from the owning directory — or from a package of a
 *    workspace that directory declares, which is where a hoisted runner puts a
 *    monorepo — the nearest manifest at or above the working directory wins. A
 *    test runner spawning the process is the common case, and a dependency's
 *    manifest is never the application's identity. The workspace declaration is
 *    what keeps a cache prefix or a plain project root, both equally ancestors of
 *    the working directory, from claiming an installed package's identity. A
 *    package declaring this framework in `dependencies`, `optionalDependencies`,
 *    or `peerDependencies` is not a tool but an installed server, and keeps rule
 *    1 from every working directory, the installing project's root included.
 * 3. The nearest `package.json` at or above `process.cwd()`, when there is no
 *    entry module to anchor on (`node -e`, an embedded host).
 */
function computeAppRoot(): AppRoot | undefined {
  if (!runtimeCaps.isNode || !runtimeCaps.hasProcess || runtimeCaps.isWorkerLike) return undefined;

  const cwd = realPath(process.cwd());
  const entryDir = entryDirectory();
  const fromEntry = entryDir ? findManifestUpward(entryDir) : undefined;
  if (!fromEntry) return cwd ? findManifestUpward(cwd) : undefined;

  const owner = nodeModulesOwner(fromEntry.dir);
  if (
    cwd &&
    owner &&
    (owner === cwd || (contains(owner, cwd) && declaresWorkspace(owner))) &&
    !runsFramework(fromEntry.dir)
  ) {
    const fromCwd = findManifestUpward(cwd);
    if (fromCwd) return fromCwd;
  }
  return fromEntry;
}

let _appRoot: AppRoot | undefined;
let _resolved = false;

/**
 * Resolves the consuming application's root, cached after the first call — the
 * install location does not change at runtime. See {@link computeAppRoot} for
 * the resolution order.
 *
 * @returns The resolved root, or `undefined` in Workers and when no manifest is found.
 */
export function resolveAppRoot(): AppRoot | undefined {
  if (!_resolved) {
    _appRoot = computeAppRoot();
    _resolved = true;
  }
  return _appRoot;
}

/**
 * Clears the cached root so the next {@link resolveAppRoot} call re-resolves.
 * Exists for tests that move the entry module or working directory.
 */
export function resetAppRootCache(): void {
  _appRoot = undefined;
  _resolved = false;
}
