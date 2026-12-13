/**
 * @fileoverview Integration lane: real server subprocesses over stdio and HTTP.
 * @module tests/config/vitest.integration
 */
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = resolve(import.meta.dirname, '../..');

export default defineConfig({
  root: repoRoot,
  resolve: { tsconfigPaths: true },
  ssr: {
    noExternal: ['zod'],
  },
  test: {
    allowOnly: false,
    expect: {
      requireAssertions: true,
    },
    globals: true,
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    exclude: ['tests/integration/package-consumer.int.test.ts'],
    globalSetup: ['./tests/integration/setup.ts'],
    pool: 'forks',
    // Each fork owns its children and loopback ports. Keep cases sharing a server serial.
    maxWorkers: 3,
    isolate: true,
    testTimeout: 30_000, // Longer timeout for subprocess startup
    hookTimeout: 30_000, // Server subprocess needs time to start
  },
});
