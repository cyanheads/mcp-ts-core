/**
 * @fileoverview The stack frame a usage report's failure row names: the first
 * frame inside the server's own package. The parser is tabled against V8 and
 * JavaScriptCore stack text with a stubbed resolver (POSIX and Windows paths),
 * then run against stacks the running runtime prints for real fixture
 * packages, launched as child processes so the stack text is the runtime's own.
 * @module tests/unit/core/usageReporting/appFrame.test
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAppFrameLocator } from '@/core/usageReporting/appFrame.js';
import { CPU_COST_TIMEOUT_MS, expectLinearCost } from '../../../helpers/cpu-time.js';

/** A resolver over a fixed table: a path it does not hold does not exist. */
function resolverOf(table: Record<string, string>) {
  return vi.fn((target: string) => {
    const real = table[target];
    if (real === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return real;
  });
}

/** An error whose stack is `frames` under the header its name and message give. */
function errorWithFrames(frames: readonly string[], message = 'boom'): Error {
  const error = new Error(message);
  error.stack = [`Error: ${message}`, ...frames].join('\n');
  return error;
}

const POSIX_FILES = {
  '/srv': '/srv',
  '/srv/dist/index.js': '/srv/dist/index.js',
  '/srv/dist/tools/thing.js': '/srv/dist/tools/thing.js',
  '/srv/node_modules/dep/index.js': '/srv/node_modules/dep/index.js',
  '/srv/node_modules/@cyanheads/mcp-ts-core/dist/x.js':
    '/srv/node_modules/@cyanheads/mcp-ts-core/dist/x.js',
  '/srvx/dist/a.js': '/srvx/dist/a.js',
  '/link/dist/tools/thing.js': '/srv/dist/tools/thing.js',
  '/srv/dist/escapes.js': '/elsewhere/escapes.js',
};

describe('createAppFrameLocator — V8 stack text', () => {
  const locate = createAppFrameLocator('/srv', { realpath: resolverOf(POSIX_FILES) });

  it('names the first frame inside the root, skipping dependencies and the framework', () => {
    const error = errorWithFrames([
      '    at depFetch (file:///srv/node_modules/dep/index.js:3:16)',
      '    at McpError.wrap (file:///srv/node_modules/@cyanheads/mcp-ts-core/dist/x.js:9:2)',
      '    at async Service.run (file:///srv/dist/tools/thing.js:3:18)',
      '    at async main (file:///srv/dist/index.js:3:9)',
    ]);
    expect(locate(error)).toEqual({
      file: 'dist/tools/thing.js',
      line: 3,
      function: 'Service.run',
    });
  });

  it('reads an anonymous frame, a bare-path frame, and an anonymous async frame', () => {
    expect(locate(errorWithFrames(['    at file:///srv/dist/tools/thing.js:9:60']))).toEqual({
      file: 'dist/tools/thing.js',
      line: 9,
      function: null,
    });
    expect(locate(errorWithFrames(['    at handler (/srv/dist/index.js:12:1)']))).toEqual({
      file: 'dist/index.js',
      line: 12,
      function: 'handler',
    });
    expect(locate(errorWithFrames(['    at async file:///srv/dist/index.js:7:1']))).toEqual({
      file: 'dist/index.js',
      line: 7,
      function: null,
    });
  });

  it.each([
    ['async Service.run', 'Service.run'],
    ['new C2', 'C2'],
    ['Object.named [as meth]', 'Object.named'],
    ['get g', 'get g'],
    ['<anonymous>', null],
  ])('normalizes the function name %j', (raw, expected) => {
    const frame = locate(errorWithFrames([`    at ${raw} (file:///srv/dist/index.js:1:1)`]));
    expect(frame?.function).toBe(expected);
  });

  it('skips frames with no file, eval origins, and node internals without touching the disk', () => {
    const realpath = resolverOf(POSIX_FILES);
    const withDisk = createAppFrameLocator('/srv', { realpath });
    const error = errorWithFrames([
      '    at Array.map (<anonymous>)',
      '    at eval (eval at <anonymous> (file:///srv/dist/index.js:26:7), <anonymous>:1:7)',
      '    at listOnTimeout (node:internal/timers:685:17)',
      '    at async Promise.all (index 0)',
      '    at main (/srv/dist/index.js:4:9)',
    ]);
    expect(withDisk(error)).toEqual({ file: 'dist/index.js', line: 4, function: 'main' });
    expect(realpath.mock.calls.map(([target]) => target)).toEqual(['/srv', '/srv/dist/index.js']);
  });

  it('keeps a symlinked path that resolves inside the root and drops one that resolves outside', () => {
    expect(locate(errorWithFrames(['    at run (/link/dist/tools/thing.js:2:2)']))?.file).toBe(
      'dist/tools/thing.js',
    );
    expect(locate(errorWithFrames(['    at run (/srv/dist/escapes.js:2:2)']))).toBeNull();
  });

  it('drops a sibling directory that shares the root as a prefix', () => {
    expect(locate(errorWithFrames(['    at a (/srvx/dist/a.js:1:1)']))).toBeNull();
  });

  it('drops a frame whose file does not exist, a line 0, and a path past 512 characters', () => {
    const long = `/srv/${'d/'.repeat(260)}x.js`;
    const realpath = resolverOf({ ...POSIX_FILES, [long]: long });
    const withLong = createAppFrameLocator('/srv', { realpath });
    expect(withLong(errorWithFrames(['    at gone (/srv/dist/deleted.js:1:1)']))).toBeNull();
    expect(withLong(errorWithFrames(['    at zero (/srv/dist/index.js:0:1)']))).toBeNull();
    expect(withLong(errorWithFrames([`    at deep (${long}:1:1)`]))).toBeNull();
  });

  it('resolves each frame path once per locator', () => {
    const realpath = resolverOf(POSIX_FILES);
    const cached = createAppFrameLocator('/srv', { realpath });
    const error = errorWithFrames(['    at main (/srv/dist/index.js:4:9)']);
    cached(error);
    cached(error);
    expect(realpath).toHaveBeenCalledTimes(2);
  });

  it('names no frame when none qualifies, for a non-error, and when the root cannot be resolved', () => {
    expect(locate(errorWithFrames(['    at depFetch (/srv/node_modules/dep/index.js:3:16)']))).toBe(
      null,
    );
    expect(locate('a thrown string')).toBeNull();
    expect(locate({ stack: 42 })).toBeNull();
    const rootless = createAppFrameLocator('/gone', { realpath: resolverOf(POSIX_FILES) });
    expect(rootless(errorWithFrames(['    at main (/srv/dist/index.js:4:9)']))).toBeNull();
  });
});

describe('createAppFrameLocator — JavaScriptCore stack text', () => {
  const locate = createAppFrameLocator('/srv', { realpath: resolverOf(POSIX_FILES) });

  it('reads bare paths, <anonymous>, and native frames', () => {
    const error = errorWithFrames([
      '    at depFetch (/srv/node_modules/dep/index.js:3:20)',
      '    at map (native:1:11)',
      '    at <anonymous> (/srv/dist/tools/thing.js:7:11)',
      '    at main (/srv/dist/index.js:3:15)',
    ]);
    expect(locate(error)).toEqual({ file: 'dist/tools/thing.js', line: 7, function: null });
  });

  it('prints `method` where V8 prints `Class.method`', () => {
    expect(locate(errorWithFrames(['    at async run (/srv/dist/tools/thing.js:3:24)']))).toEqual({
      file: 'dist/tools/thing.js',
      line: 3,
      function: 'run',
    });
  });
});

describe('createAppFrameLocator — an installed server', () => {
  const root = '/home/u/.npm/_npx/abc/node_modules/probe-srv';
  const files = {
    [root]: root,
    [`${root}/dist/index.js`]: `${root}/dist/index.js`,
    [`${root}/node_modules/dep/index.js`]: `${root}/node_modules/dep/index.js`,
    '/home/u/.npm/_npx/abc/node_modules/@cyanheads/mcp-ts-core/dist/x.js':
      '/home/u/.npm/_npx/abc/node_modules/@cyanheads/mcp-ts-core/dist/x.js',
  };
  const locate = createAppFrameLocator(root, { realpath: resolverOf(files) });

  it('tests node_modules on the relative path only, so the root inside node_modules still qualifies', () => {
    const error = errorWithFrames([
      `    at dep (file://${root}/node_modules/dep/index.js:1:1)`,
      '    at wrap (file:///home/u/.npm/_npx/abc/node_modules/@cyanheads/mcp-ts-core/dist/x.js:2:2)',
      `    at main (file://${root}/dist/index.js:5:3)`,
    ]);
    expect(locate(error)).toEqual({ file: 'dist/index.js', line: 5, function: 'main' });
  });
});

describe('createAppFrameLocator — Windows paths', () => {
  const files = {
    'C:\\srv': 'C:\\srv',
    'C:\\srv\\dist\\x.js': 'C:\\srv\\dist\\x.js',
    'C:\\srv\\dist\\tools\\t.js': 'C:\\srv\\dist\\tools\\t.js',
    'C:\\srv\\node_modules\\dep\\i.js': 'C:\\srv\\node_modules\\dep\\i.js',
    'D:\\other\\x.js': 'D:\\other\\x.js',
    'C:\\Program Files (x86)\\srv': 'C:\\Program Files (x86)\\srv',
    'C:\\Program Files (x86)\\srv\\dist\\x.js': 'C:\\Program Files (x86)\\srv\\dist\\x.js',
  };
  const locate = createAppFrameLocator('C:\\srv', {
    platform: 'win32',
    realpath: resolverOf(files),
  });

  it('converts a file URL and a backslash path to a /-separated relative file', () => {
    expect(locate(errorWithFrames(['    at fn (file:///C:/srv/dist/x.js:3:5)']))?.file).toBe(
      'dist/x.js',
    );
    expect(locate(errorWithFrames(['    at fn (C:\\srv\\dist\\tools\\t.js:9:1)']))).toEqual({
      file: 'dist/tools/t.js',
      line: 9,
      function: 'fn',
    });
  });

  it('skips a dependency and another drive', () => {
    const error = errorWithFrames([
      '    at dep (C:\\srv\\node_modules\\dep\\i.js:1:1)',
      '    at other (D:\\other\\x.js:1:1)',
      '    at fn (C:\\srv\\dist\\x.js:2:2)',
    ]);
    expect(locate(error)).toEqual({ file: 'dist/x.js', line: 2, function: 'fn' });
  });

  it('reads a path holding " (" with and without a function name', () => {
    const programFiles = createAppFrameLocator('C:\\Program Files (x86)\\srv', {
      platform: 'win32',
      realpath: resolverOf(files),
    });
    expect(
      programFiles(errorWithFrames(['    at fn (C:\\Program Files (x86)\\srv\\dist\\x.js:4:1)'])),
    ).toEqual({ file: 'dist/x.js', line: 4, function: 'fn' });
    expect(
      programFiles(errorWithFrames(['    at C:\\Program Files (x86)\\srv\\dist\\x.js:4:1'])),
    ).toEqual({ file: 'dist/x.js', line: 4, function: null });
  });
});

describe('createAppFrameLocator — the message is never read as frames', () => {
  const locate = createAppFrameLocator('/srv', { realpath: resolverOf(POSIX_FILES) });
  const injected = 'bad input\n    at zqxinjectedfn (/srv/dist/index.js:1:1)';

  it('skips frame-shaped lines a message carries', () => {
    const error = new Error(injected);
    error.stack = `Error: ${injected}\n    at real (/srv/dist/tools/thing.js:5:5)`;
    expect(locate(error)).toEqual({ file: 'dist/tools/thing.js', line: 5, function: 'real' });
  });

  it('skips frame-shaped lines a custom name carries', () => {
    const error = new Error('m');
    error.name = 'Custom\n    at zqxinjectedfn (/srv/dist/index.js:1:1)';
    error.stack = `${error.name}: m\n    at real (/srv/dist/tools/thing.js:5:5)`;
    expect(locate(error)?.function).toBe('real');
  });

  it('names no frame when the stack was written under an earlier message', () => {
    const error = new Error(injected);
    error.stack = `Error: ${injected}\n    at real (/srv/dist/tools/thing.js:5:5)`;
    error.message = '';
    expect(locate(error)).toBeNull();
    error.message = 'replaced';
    expect(locate(error)).toBeNull();
  });

  it('reads the header as the runtime formats it, on a real error', () => {
    const error = new TypeError(injected);
    // The runtime formats `stack` on first read from the current name and message.
    error.message = `context: ${error.message}`;
    expect(error.stack?.startsWith(`TypeError: context: ${injected}`)).toBe(true);
    // The real frames sit outside the stubbed root, so only the injected line could qualify.
    expect(locate(error)).toBeNull();
  });

  it(
    'stays linear in the message length',
    () => {
      const live = createAppFrameLocator(process.cwd());
      for (const unit of ['§1 x', '  \r\n']) {
        expectLinearCost((size) => {
          const body = unit.repeat(size / unit.length);
          const error = new Error(unit === '§1 x' ? `${body}\ny` : body);
          expect(error.stack?.length).toBeGreaterThan(size);
          return () => {
            live(error);
          };
        });
      }
    },
    CPU_COST_TIMEOUT_MS,
  );
});

describe('createAppFrameLocator — stacks the running runtime prints', () => {
  const runtime = typeof (process.versions as { bun?: string }).bun === 'string' ? 'bun' : 'node';
  let base: string;

  /** Writes a fixture server under `root` and a launcher that throws through it. */
  function writeServer(root: string, depDir: string): string {
    mkdirSync(join(root, 'dist', 'tools'), { recursive: true });
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"name":"probe-srv","version":"1.0.0"}');
    writeFileSync(
      join(depDir, 'index.mjs'),
      [
        'export async function depFetch() { await null; throw new TypeError("dep failed"); }',
        // Not a tail call: JavaScriptCore runs proper tail calls in strict code and would drop the frames.
        'export function deep(n) { if (n === 0) throw new Error("deep"); return 1 + deep(n - 1); }',
      ].join('\n'),
    );
    const depUrl = pathToFileURL(join(depDir, 'index.mjs')).href;
    writeFileSync(
      join(root, 'dist', 'tools', 'thing.mjs'),
      [
        `import { depFetch, deep } from ${JSON.stringify(depUrl)};`,
        'export class Service { async run() { return await depFetch(); } }',
        'export async function handler() { return await new Service().run(); }',
        'export function deepThrow() { return 1 + deep(15); }',
      ].join('\n'),
    );
    const launcher = join(root, 'dist', 'index.mjs');
    writeFileSync(
      launcher,
      [
        "import { deepThrow, handler } from './tools/thing.mjs';",
        'const out = {};',
        'try { await handler(); } catch (e) { out.async = { stack: e.stack, name: e.name, message: e.message }; }',
        'try { deepThrow(); } catch (e) { out.deep = { stack: e.stack, name: e.name, message: e.message }; }',
        'process.stdout.write(JSON.stringify(out));',
      ].join('\n'),
    );
    return launcher;
  }

  /** Runs `launcher` with the runtime running this test and returns the errors it caught. */
  function run(
    launcher: string,
  ): Record<'async' | 'deep', { message: string; name: string; stack: string }> {
    const child = spawnSync(process.execPath, [launcher], { encoding: 'utf8', timeout: 30_000 });
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout);
  }

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-frame-')));
  });

  afterAll(() => {
    rmSync(base, { force: true, recursive: true });
  });

  it(`names the server frame below a dependency throw (${runtime})`, () => {
    const root = join(base, 'checkout');
    const errors = run(writeServer(root, join(root, 'node_modules', 'dep')));
    const frame = createAppFrameLocator(root)(errors.async);
    expect(frame).toEqual({
      file: 'dist/tools/thing.mjs',
      line: 2,
      function: runtime === 'bun' ? 'run' : 'Service.run',
    });
  });

  it(`resolves a server launched through a symlinked root (${runtime})`, () => {
    const root = join(base, 'real-root');
    const link = join(base, 'link-root');
    writeServer(root, join(root, 'node_modules', 'dep'));
    symlinkSync(root, link);
    const errors = run(join(link, 'dist', 'index.mjs'));
    expect(createAppFrameLocator(link)(errors.async)?.file).toBe('dist/tools/thing.mjs');
  });

  it(`skips a sibling dependency outside an npx-style root (${runtime})`, () => {
    const modules = join(base, '_npx', 'abc123', 'node_modules');
    const root = join(modules, 'probe-srv');
    const errors = run(writeServer(root, join(modules, 'dep')));
    expect(createAppFrameLocator(root)(errors.async)).toEqual({
      file: 'dist/tools/thing.mjs',
      line: 2,
      function: runtime === 'bun' ? 'run' : 'Service.run',
    });
  });

  it(`names no frame when the server frame lies past the default stack limit (${runtime})`, () => {
    const root = join(base, 'deep');
    const errors = run(writeServer(root, join(root, 'node_modules', 'dep')));
    expect(
      errors.deep.stack.split('\n').filter((line) => line.trimStart().startsWith('at ')),
    ).toHaveLength(10);
    expect(createAppFrameLocator(root)(errors.deep)).toBeNull();
  });
});
