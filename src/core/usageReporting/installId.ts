/**
 * @fileoverview The install ID behind a usage report: a random UUID kept in
 * the platform config directory (`$XDG_CONFIG_HOME/mcp-ts-core/install-id`,
 * else `~/.config/mcp-ts-core/install-id` on POSIX and
 * `%LOCALAPPDATA%/mcp-ts-core/install-id` on Windows), never derived from the
 * machine. Created with an exclusive create so concurrent server processes
 * agree on one, and replaced by an ephemeral per-process ID wherever it cannot
 * be kept. Reports never carry the ID itself, only its HMAC over the
 * receiver's origin, so two receivers cannot match the same install.
 * @module src/core/usageReporting/installId
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { emptyStringAsUndefined } from '@/config/envValue.js';

/** An install ID and whether it is kept across processes. */
export interface InstallId {
  id: string;
  /** `false` for an ephemeral per-process ID, which receivers leave out of install counts. */
  persistent: boolean;
}

/** Where the install-id file is looked for. Every field defaults to the running process's. */
export interface InstallIdLocation {
  env?: Record<string, string | undefined>;
  homedir?: () => string;
  platform?: NodeJS.Platform;
}

const INSTALL_ID_FILE = 'install-id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the install ID from `dir`, creating it on first use: the directory
 * with mode `0700`, the file with an exclusive create (`wx`) and mode `0600`.
 * When another process created the file first, its content is read instead.
 * An unwritable location, a missing `dir`, or content that is not a UUID (a
 * file another process is still writing included, which is left alone) gives
 * an ephemeral ID. Never rejects.
 */
export async function readInstallId(dir: string | undefined): Promise<InstallId> {
  const id = crypto.randomUUID();
  if (dir === undefined) return { id, persistent: false };
  const file = path.join(dir, INSTALL_ID_FILE);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, id, { flag: 'wx', mode: 0o600 });
    return { id, persistent: true };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'EEXIST') return { id, persistent: false };
  }
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    return UUID.test(existing) ? { id: existing, persistent: true } : { id, persistent: false };
  } catch {
    return { id, persistent: false };
  }
}

/**
 * The directory the install-id file lives in, or `undefined` when there is
 * none to use. `$XDG_CONFIG_HOME` wins on every platform; a relative value is
 * not a valid base directory under the XDG Base Directory spec and gives no
 * directory. Blank and unsubstituted `${…}` values read as unset.
 */
export function installIdDir(location: InstallIdLocation = {}): string | undefined {
  const { env = process.env, platform = process.platform } = location;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const absolute = (value: string | undefined): value is string =>
    value !== undefined && paths.isAbsolute(value);

  const xdg = emptyStringAsUndefined(env.XDG_CONFIG_HOME) as string | undefined;
  if (xdg !== undefined) return absolute(xdg) ? paths.join(xdg, 'mcp-ts-core') : undefined;
  if (platform === 'win32') {
    const local = emptyStringAsUndefined(env.LOCALAPPDATA) as string | undefined;
    return absolute(local) ? paths.join(local, 'mcp-ts-core') : undefined;
  }
  let home: string;
  try {
    home = (location.homedir ?? homedir)();
  } catch {
    return;
  }
  return absolute(home) ? paths.join(home, '.config', 'mcp-ts-core') : undefined;
}

/**
 * The ID a report carries: base64url (unpadded) HMAC-SHA-256 keyed with the
 * install ID's UTF-8 bytes over the receiver's `URL#origin` — 43 characters.
 */
export async function endpointInstallId(installId: string, origin: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(installId),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(origin));
  return Buffer.from(signature).toString('base64url');
}
