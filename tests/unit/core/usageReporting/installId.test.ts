/**
 * @fileoverview The install ID behind a usage report: where it lives, how it
 * is created and shared between processes, when it falls back to an
 * ephemeral one, and the per-receiver HMAC a report carries instead of it.
 * @module tests/unit/core/usageReporting/installId.test
 */
import { createHmac } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { endpointInstallId, installIdDir, readInstallId } from '@/core/usageReporting/installId.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const posix = process.platform !== 'win32';
const root = typeof process.getuid === 'function' && process.getuid() === 0;

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-install-id-')));
});

afterEach(() => {
  chmodSync(base, 0o700);
  rmSync(base, { force: true, recursive: true });
});

describe('readInstallId', () => {
  it('creates the ID on first use and reads the same one back', async () => {
    const dir = join(base, 'config', 'mcp-ts-core');
    const first = await readInstallId(dir);
    expect(first.persistent).toBe(true);
    expect(first.id).toMatch(UUID);
    expect(readFileSync(join(dir, 'install-id'), 'utf8')).toBe(first.id);
    await expect(readInstallId(dir)).resolves.toEqual(first);
  });

  it.runIf(posix)('creates the file with mode 0600 and its directory with mode 0700', async () => {
    const dir = join(base, 'mcp-ts-core');
    await readInstallId(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'install-id')).mode & 0o777).toBe(0o600);
  });

  it('reads an ID another process created first, surrounding whitespace aside', async () => {
    const id = '3b241101-e2bb-4255-8caf-4136c566a962';
    writeFileSync(join(base, 'install-id'), `${id}\n`);
    await expect(readInstallId(base)).resolves.toEqual({ id, persistent: true });
  });

  it('agrees on one ID across concurrent first uses', async () => {
    const dir = join(base, 'race');
    const results = await Promise.all(Array.from({ length: 8 }, () => readInstallId(dir)));
    const kept = readFileSync(join(dir, 'install-id'), 'utf8');
    for (const result of results) {
      // A reader that caught the file before its first write gets an ephemeral ID.
      if (result.persistent) expect(result.id).toBe(kept);
      else expect(result.id).not.toBe(kept);
    }
    expect(results.filter((result) => result.persistent).length).toBeGreaterThan(0);
  });

  it.each([
    ['content that is not a UUID', 'zqx-not-a-uuid'],
    ['an empty file another process is still writing', ''],
  ])('gives an ephemeral ID for %s and leaves the file alone', async (_case, content) => {
    writeFileSync(join(base, 'install-id'), content);
    const result = await readInstallId(base);
    expect(result.persistent).toBe(false);
    expect(result.id).toMatch(UUID);
    expect(readFileSync(join(base, 'install-id'), 'utf8')).toBe(content);
  });

  it.runIf(posix && !root)(
    'gives an ephemeral ID where the directory cannot be written',
    async () => {
      chmodSync(base, 0o500);
      const result = await readInstallId(join(base, 'mcp-ts-core'));
      expect(result.persistent).toBe(false);
      expect(result.id).toMatch(UUID);
    },
  );

  it('gives an ephemeral ID below a regular file, and with no directory at all', async () => {
    writeFileSync(join(base, 'file'), '');
    await expect(readInstallId(join(base, 'file', 'mcp-ts-core'))).resolves.toMatchObject({
      persistent: false,
    });
    const none = await readInstallId(undefined);
    expect(none.persistent).toBe(false);
    expect(none.id).toMatch(UUID);
  });

  it('gives a different ephemeral ID per call', async () => {
    const [a, b] = await Promise.all([readInstallId(undefined), readInstallId(undefined)]);
    expect(a.id).not.toBe(b.id);
  });
});

describe('installIdDir', () => {
  const home = () => '/home/u';
  // Built without a template-literal-shaped string so Biome's noTemplateCurlyInString stays quiet.
  const placeholder = ['$', '{', 'XDG_CONFIG_HOME', '}'].join('');

  it.each([
    ['an absolute XDG_CONFIG_HOME', { XDG_CONFIG_HOME: '/xdg' }, 'linux', '/xdg/mcp-ts-core'],
    ['no XDG_CONFIG_HOME', {}, 'darwin', '/home/u/.config/mcp-ts-core'],
    ['a blank XDG_CONFIG_HOME', { XDG_CONFIG_HOME: '  ' }, 'linux', '/home/u/.config/mcp-ts-core'],
    [
      'an unsubstituted placeholder',
      { XDG_CONFIG_HOME: placeholder },
      'linux',
      '/home/u/.config/mcp-ts-core',
    ],
    ['a relative XDG_CONFIG_HOME', { XDG_CONFIG_HOME: 'relative/config' }, 'linux', undefined],
    [
      'Windows',
      { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      'win32',
      'C:\\Users\\u\\AppData\\Local\\mcp-ts-core',
    ],
    [
      'Windows with XDG_CONFIG_HOME',
      { XDG_CONFIG_HOME: 'D:\\xdg' },
      'win32',
      'D:\\xdg\\mcp-ts-core',
    ],
    ['Windows without LOCALAPPDATA', {}, 'win32', undefined],
  ] as const)('resolves %s', (_case, env, platform, expected) => {
    expect(installIdDir({ env, homedir: home, platform })).toBe(expected);
  });

  it('has no directory when the home directory is unknown', () => {
    expect(installIdDir({ env: {}, homedir: () => '', platform: 'linux' })).toBeUndefined();
    expect(
      installIdDir({
        env: {},
        homedir: () => {
          throw new Error('no home');
        },
        platform: 'linux',
      }),
    ).toBeUndefined();
  });
});

describe('endpointInstallId', () => {
  const id = '3b241101-e2bb-4255-8caf-4136c566a962';

  it('is the unpadded base64url HMAC-SHA-256 of the origin keyed with the install ID', async () => {
    const expected = createHmac('sha256', id)
      .update('https://reports.example.com')
      .digest('base64url');
    const sent = await endpointInstallId(id, 'https://reports.example.com');
    expect(sent).toBe(expected);
    expect(sent).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('differs per receiver origin', async () => {
    expect(await endpointInstallId(id, 'https://a.example')).not.toBe(
      await endpointInstallId(id, 'https://b.example'),
    );
  });
});
