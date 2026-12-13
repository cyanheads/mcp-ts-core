/**
 * @fileoverview The privacy proof for usage reports: sentinel strings sent
 * through argument values, `z.record()` keys, `.catchall()` keys, unknown
 * keys, error messages and names, an upstream URL, undeclared reasons, and
 * `data` fields reach neither a recorder window nor a sent report — while the
 * failures they rode on still reach the report, so a recorder that dropped
 * everything could not pass.
 * @module tests/unit/core/usageReporting/sentinel.test
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createUsageRecorder } from '@/core/usageReporting/usageRecorder.js';
import { UsageReport } from '@/core/usageReporting/usageReport.js';
import { createUsageReporter } from '@/core/usageReporting/usageReporter.js';
import { recordSentinelCalls, SENTINEL, sentinelsIn } from './usageFixtures.js';

/** An application root holding one real file, which an injected frame line names. */
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-sentinel-')));
const appFile = join(root, 'dist', 'index.js');
mkdirSync(join(root, 'dist'));
writeFileSync(appFile, '');

afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});

/** What the sentinel scenario must still put in a report: the failures, minus their caller text. */
function expectFailuresReported(report: { failures: unknown[]; tools: unknown[] }): void {
  const tool = report.tools[0] as { failed: number; reasons: Record<string, number> };
  expect(tool.failed).toBe(11);
  expect(tool.reasons).toEqual({
    invalid_arguments: 5,
    undeclared: 1,
    no_match: 1,
    client_capability_missing: 1,
  });
  const rows = report.failures as Array<Record<string, unknown>>;
  // The unknown keys are dropped before the parse, so their rejections name the field that failed.
  expect(rows.map((row) => row.fieldPath).filter((path) => path !== null)).toEqual([
    ['filters', '[]', 'value'],
    ['meta', '{}', 'n'],
    ['extra', '{}'],
    ['filters'],
    ['query'],
  ]);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reason: 'undeclared', upstreamStatus: 503, category: 'upstream' }),
      expect.objectContaining({ errorConstructor: 'TypeError', frame: null }),
    ]),
  );
}

describe('usage report sentinels', () => {
  it('detects leaked caller text in both keys and values regardless of casing', () => {
    const contaminated = JSON.stringify({
      [`${SENTINEL.toUpperCase()}_key`]: `prefix-${SENTINEL}-suffix`,
      clean: 'query',
    });
    expect(sentinelsIn(contaminated)).toEqual(['zqxsentinel_key', 'prefix-zqxsentinel-suffix']);
  });

  it('reach no recorder window', () => {
    const recorder = createUsageRecorder({ appRootDir: root });
    recordSentinelCalls(recorder, appFile);
    const window = recorder.takeWindow(new Date());
    if (!window) throw new Error('expected a window');
    expect(sentinelsIn(JSON.stringify(window))).toEqual([]);
    expectFailuresReported(window);
  });

  it('reach no sent report', async () => {
    const fetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    const reporter = createUsageReporter({
      endpoint: new URL('https://reports.example.com/usage'),
      server: { name: 'probe-mcp-server', version: '1.0.0' },
      transport: 'stdio',
      appRootDir: root,
      fetch: fetch as unknown as typeof globalThis.fetch,
      installIdDir: join(root, 'config'),
    });
    recordSentinelCalls(reporter.recorder, appFile);
    await reporter.flush(5000);
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = String(fetch.mock.calls[0]?.[1]?.body);
    expect(sentinelsIn(body)).toEqual([]);
    expectFailuresReported(UsageReport.parse(JSON.parse(body)));
  });
});
