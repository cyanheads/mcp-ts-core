/**
 * @fileoverview The stack frame a usage report's failure row names: the first
 * frame, top down, that resolves inside the server's own package. Reads the V8
 * and JavaScriptCore stack text Node and Bun print, converts `file://` URLs,
 * resolves symlinks, and keeps a frame only when its path relative to the
 * application root has no `..` and no `node_modules` segment, so a dependency
 * or the framework never names the frame and no path outside the package is
 * ever sent. The `node_modules` test runs on the relative path because an
 * installed server's own root sits inside a `node_modules/` directory.
 * @module src/core/usageReporting/appFrame
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readField } from '@/utils/internal/error-handler/helpers.js';

/** One stack frame inside the server's own package, as a failure row carries it. */
export interface AppFrame {
  /** Path relative to the application root, `/`-separated. */
  file: string;
  /** The runtime's name for the frame, or `null` when it is anonymous. */
  function: string | null;
  line: number;
}

/** Test seams: the platform's path rules and the symlink resolver. */
export interface AppFrameLocatorOptions {
  platform?: NodeJS.Platform;
  realpath?: (path: string) => string;
}

/** Resolved frame paths kept per locator; a process's source files are a small, fixed set. */
const REALPATH_CACHE_ENTRIES = 256;

/** The payload's bounds on `frame.file` and `frame.function`. */
const MAX_FILE_LENGTH = 512;
const MAX_FUNCTION_LENGTH = 256;

const DIGITS = /^\d+$/;

/**
 * Builds the frame locator for one application root. The root is resolved
 * once; each frame path is resolved once per locator, up to
 * {@link REALPATH_CACHE_ENTRIES} paths. The locator never throws and leaves
 * `Error.stackTraceLimit` alone, so a qualifying frame past the runtime's
 * default limit yields `null`.
 */
export function createAppFrameLocator(
  appRootDir: string,
  options: AppFrameLocatorOptions = {},
): (error: unknown) => AppFrame | null {
  const windows = (options.platform ?? process.platform) === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const realpath = options.realpath ?? realpathSync;
  const resolved = new Map<string, string | null>();

  const resolve = (target: string): string | null => {
    const cached = resolved.get(target);
    if (cached !== undefined) return cached;
    let real: string | null;
    try {
      real = realpath(target);
    } catch {
      real = null;
    }
    if (resolved.size >= REALPATH_CACHE_ENTRIES) {
      resolved.delete(resolved.keys().next().value as string);
    }
    resolved.set(target, real);
    return real;
  };

  let root: string | null;
  try {
    root = realpath(appRootDir);
  } catch {
    root = null;
  }

  /** The frame's path relative to the root, `/`-separated, or `undefined` when it does not qualify. */
  const appRelative = (location: string): string | undefined => {
    if (root === null) return;
    let absolute: string;
    if (location.startsWith('file://')) {
      try {
        absolute = fileURLToPath(location, { windows });
      } catch {
        return;
      }
    } else if (paths.isAbsolute(location)) {
      absolute = location;
    } else {
      // `native`, `<anonymous>`, `node:internal/…`, an eval origin: no file to resolve.
      return;
    }
    const real = resolve(absolute);
    if (real === null) return;
    const relative = paths.relative(root, real);
    if (relative === '' || paths.isAbsolute(relative)) return;
    const segments = relative.split(paths.sep);
    if (segments.some((segment) => segment === '..' || segment === 'node_modules')) return;
    const file = segments.join('/');
    return file.length <= MAX_FILE_LENGTH ? file : undefined;
  };

  return (error) => {
    try {
      const frames = framesOf(error);
      if (frames === undefined) return null;
      for (const line of frames.split('\n')) {
        const frame = parseFrameLine(line);
        if (!frame) continue;
        const file = appRelative(frame.location);
        if (file !== undefined) return { file, function: frame.function, line: frame.line };
      }
    } catch {
      // A stack that cannot be read names no frame.
    }
    return null;
  };
}

/**
 * The frame lines of an error's `stack`: the text after its header line(s).
 * Both runtimes format the header from the error's `name` and `message` on
 * the first read of `stack`, as `Error.prototype.toString` does, and the
 * message can echo caller input — including text shaped like a frame line — so
 * the header is matched exactly and cut off. A stack that does not start with
 * the header the current `name` and `message` give (one read before either
 * changed, or one an author assigned) has no known boundary and names no frame.
 */
function framesOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return;
  const stack = readField(error, 'stack');
  if (typeof stack !== 'string') return;
  const header = headerOf(readField(error, 'name'), readField(error, 'message'));
  if (header === undefined || !stack.startsWith(header)) return;
  const frames = stack.slice(header.length);
  return frames === '' || frames.startsWith('\n') ? frames : undefined;
}

/** `Error.prototype.toString` of `name` and `message`, or `undefined` when either is not a primitive it can write. */
function headerOf(name: unknown, message: unknown): string | undefined {
  const named = name === undefined ? 'Error' : primitiveText(name);
  const said = message === undefined ? '' : primitiveText(message);
  if (named === undefined || said === undefined) return;
  if (named === '') return said;
  if (said === '') return named;
  return `${named}: ${said}`;
}

function primitiveText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
    ? String(value)
    : undefined;
}

/** One parsed frame line: its location text, line number, and normalized function name. */
interface ParsedFrame {
  function: string | null;
  line: number;
  location: string;
}

/**
 * Parses one stack line. Both runtimes print `at [async ]name (location)` or
 * `at [async ]location`, where location is `path:line:column` — V8 a `file://`
 * URL for ES modules and a bare path otherwise, JavaScriptCore a bare path —
 * or something with no file (`native`, `<anonymous>`, `index 0`). A path may
 * hold ` (` itself (`C:\Program Files (x86)\…`), so the function name ends at
 * the first ` (` and the location runs to the closing parenthesis.
 */
function parseFrameLine(line: string): ParsedFrame | undefined {
  let rest = line.trimStart();
  if (!rest.startsWith('at ')) return;
  rest = rest.slice(3);
  if (rest.endsWith('\r')) rest = rest.slice(0, -1);
  if (rest.startsWith('async ')) rest = rest.slice(6);

  let name: string | undefined;
  let location = rest;
  if (rest.endsWith(')')) {
    const open = rest.indexOf(' (');
    if (open >= 0) {
      name = rest.slice(0, open);
      location = rest.slice(open + 2, -1);
    }
  }

  const columnColon = location.lastIndexOf(':');
  const lineColon = columnColon > 0 ? location.lastIndexOf(':', columnColon - 1) : -1;
  if (lineColon <= 0) return;
  const lineText = location.slice(lineColon + 1, columnColon);
  if (!DIGITS.test(lineText) || !DIGITS.test(location.slice(columnColon + 1))) return;
  const lineNumber = Number(lineText);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return;
  return {
    function: functionName(name),
    line: lineNumber,
    location: location.slice(0, lineColon),
  };
}

/**
 * The runtime's frame name without a leading `new ` or a trailing ` [as …]`
 * (`async ` is cut from the whole line before this runs); `null` for an
 * anonymous frame, and for a name past the payload's bound. V8 prints
 * `Class.method` where JavaScriptCore prints `method`.
 */
function functionName(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let name = raw;
  if (name.startsWith('new ')) name = name.slice(4);
  const alias = name.indexOf(' [as ');
  if (alias >= 0 && name.endsWith(']')) name = name.slice(0, alias);
  if (name === '' || name === '<anonymous>' || name.length > MAX_FUNCTION_LENGTH) return null;
  return name;
}
