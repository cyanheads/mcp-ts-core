/**
 * @fileoverview Worker-runtime tests for `sanitizePath`, whose `node:path` is
 * read with `process.getBuiltinModule` while the module loads.
 * Runs under `tests/config/vitest.worker.ts` (Cloudflare workerd pool via @cloudflare/vitest-plugin).
 * @module tests/worker/sanitization.worker.test
 */

import { describe, expect, it } from 'vitest';
import { sanitization } from '../../src/utils/security/sanitization.js';

describe('sanitizePath under workerd', () => {
  it('resolves a path inside its root', () => {
    expect(
      sanitization.sanitizePath('uploads/../uploads/file.txt', { rootDir: '/app/data' })
        .sanitizedPath,
    ).toBe('uploads/file.txt');
  });

  it('refuses a path that climbs out of its root', () => {
    expect(() => sanitization.sanitizePath('../secrets', { rootDir: '/app/data' })).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'path_traversal' }) }),
    );
  });
});
