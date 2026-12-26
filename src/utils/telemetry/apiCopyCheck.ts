/**
 * @fileoverview Detects an install that gives the framework and the
 * OpenTelemetry SDK different copies of `@opentelemetry/api`.
 *
 * A package manager installs two when a dependency pins an older minor than the
 * framework does and hoists that one to the project root, where the SDK
 * packages resolve it. They then fail to load, importing an export the older
 * API lacks, or load and register into nothing the framework reads: the API
 * keeps its providers in one process-wide registry stamped with the version
 * that opened it, and refuses a copy of any other version, so the framework's
 * `trace` and `metrics` stay no-op while everything looks configured.
 *
 * @module src/utils/telemetry/apiCopyCheck
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { context, createContextKey, ROOT_CONTEXT } from '@opentelemetry/api';

import frameworkPackageJson from '../../../package.json' with { type: 'json' };

const API_PACKAGE = '@opentelemetry/api';

/** The range that makes a package manager install the framework's version at the project root. */
const API_RANGE = frameworkPackageJson.dependencies[API_PACKAGE];

const PROBE_KEY = createContextKey('mcp-ts-core.api-copy-probe');

/**
 * Whether the framework's API copy reaches what the SDK registered. `NodeSDK`
 * always registers a context manager, whatever it exports, so a value set for a
 * callback reads back inside it only when this copy sees that registration.
 */
function readsSdkRegistration(): boolean {
  return context.with(
    ROOT_CONTEXT.setValue(PROBE_KEY, true),
    () => context.active().getValue(PROBE_KEY) === true,
  );
}

/**
 * The version of `@opentelemetry/api` the framework loads or, given a package
 * the framework loads, the version that `dependent` does; `undefined` when
 * either cannot be resolved, which costs the warning only its version numbers.
 * The API does not export its `package.json`, so the file is found from its
 * entry point upwards.
 */
function apiVersion(dependent?: string): string | undefined {
  try {
    const framework = createRequire(import.meta.url);
    const from = dependent ? createRequire(framework.resolve(dependent)) : framework;
    let dir = dirname(from.resolve(API_PACKAGE));
    while (dir !== dirname(dir)) {
      const manifest = readManifest(dir);
      if (manifest?.name === API_PACKAGE) return manifest.version;
      dir = dirname(dir);
    }
  } catch {
    return;
  }
  return;
}

/** The `package.json` in `dir`, or `undefined` when there is none. */
function readManifest(dir: string): { name?: string; version?: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    return;
  }
}

const REMEDY = `so the spans, metrics, and logs this server records are dropped. Set "${API_PACKAGE}" to "${API_RANGE}" in the server's package.json devDependencies and reinstall, so both load one copy.`;

/**
 * What to report when the install gives the SDK another version of the API than
 * the framework's: both versions, what is lost, and the pin that leaves one
 * copy installed. `undefined` when the versions match or either is unknown.
 */
export function describeSplitApi(): string | undefined {
  const own = apiVersion();
  const sdk = apiVersion('@opentelemetry/sdk-node');
  if (own === undefined || sdk === undefined || own === sdk) return;
  return `The OpenTelemetry SDK loads ${API_PACKAGE} ${sdk} and mcp-ts-core loads ${own}, ${REMEDY}`;
}

/**
 * The warning to log once the SDK has started, or `undefined` when the
 * framework reads what it registered.
 */
export function splitApiWarning(): string | undefined {
  if (readsSdkRegistration()) return;
  return (
    describeSplitApi() ??
    `mcp-ts-core cannot read what the OpenTelemetry SDK registered, because more than one version of ${API_PACKAGE} is loaded, ${REMEDY}`
  );
}
