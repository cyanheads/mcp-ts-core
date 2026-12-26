/**
 * @fileoverview The warning for an install that gives the framework and the
 * OpenTelemetry SDK different copies of `@opentelemetry/api`, over a fixture
 * `node_modules` laid out as Bun lays out a split install.
 * @module tests/unit/utils/telemetry/apiCopyCheck.test
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { type ContextManager, context, ROOT_CONTEXT } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeSplitApi, splitApiWarning } from '@/utils/telemetry/apiCopyCheck.js';

/** The fixture file the check resolves packages from, in place of its own. */
const fixture = vi.hoisted(() => ({ frameworkUrl: '' }));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (from: string | URL) =>
      actual.createRequire(String(from).includes('apiCopyCheck') ? fixture.frameworkUrl : from),
  };
});

/** The range the framework itself depends on, read independently of the module under test. */
const API_RANGE = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../../package.json'), 'utf8'),
).dependencies['@opentelemetry/api'];

const REMEDY = `so the spans, metrics, and logs this server records are dropped. Set "@opentelemetry/api" to "${API_RANGE}" in the server's package.json devDependencies and reinstall, so both load one copy.`;

const UNNAMED = `mcp-ts-core cannot read what the OpenTelemetry SDK registered, because more than one version of @opentelemetry/api is loaded, ${REMEDY}`;

describe('splitApiWarning (#936)', () => {
  let root: string;

  /** Installs a package under `parent`'s node_modules, its entry in a `dist` that has a nameless package.json. */
  function install(parent: string, name: string, version: string): void {
    const dir = join(parent, 'node_modules', name);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name, version, exports: { '.': './dist/index.js' } }),
    );
    writeFileSync(join(dir, 'dist', 'package.json'), JSON.stringify({ type: 'commonjs' }));
    writeFileSync(join(dir, 'dist', 'index.js'), '');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'api-copy-check-'));
    const framework = join(root, 'node_modules', '@cyanheads', 'mcp-ts-core');
    mkdirSync(framework, { recursive: true });
    fixture.frameworkUrl = pathToFileURL(join(framework, 'dist', 'check.js')).href;
  });

  afterEach(() => {
    context.disable();
    rmSync(root, { recursive: true, force: true });
  });

  it('is silent when the framework reads the SDK’s context manager', () => {
    let current = ROOT_CONTEXT;
    const manager: ContextManager = {
      active: () => current,
      bind: (_ctx, target) => target,
      disable: () => manager,
      enable: () => manager,
      with: (ctx, fn, thisArg, ...args) => {
        current = ctx;
        return fn.call(thisArg, ...args);
      },
    };
    context.setGlobalContextManager(manager);

    expect(splitApiWarning()).toBeUndefined();
  });

  it('names the version each side loads and the pin that leaves one', () => {
    install(root, '@opentelemetry/api', '1.9.1');
    install(root, '@opentelemetry/sdk-node', '0.303.0');
    install(
      join(root, 'node_modules', '@cyanheads', 'mcp-ts-core'),
      '@opentelemetry/api',
      '1.10.0',
    );

    const named = `The OpenTelemetry SDK loads @opentelemetry/api 1.9.1 and mcp-ts-core loads 1.10.0, ${REMEDY}`;
    expect(splitApiWarning()).toBe(named);
    expect(describeSplitApi()).toBe(named);
  });

  it('names no version when both sides load the same one', () => {
    install(root, '@opentelemetry/api', '1.10.0');
    install(root, '@opentelemetry/sdk-node', '0.303.0');

    expect(splitApiWarning()).toBe(UNNAMED);
    // A failure to start under one version is not the install's doing.
    expect(describeSplitApi()).toBeUndefined();
  });

  it('still warns when neither version can be resolved', () => {
    expect(splitApiWarning()).toBe(UNNAMED);
  });
});
