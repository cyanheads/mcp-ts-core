/**
 * @fileoverview The usage report's wire format: the strict schema every report
 * is parsed against before it is sent, and the latency bucket bounds.
 * @module tests/unit/core/usageReporting/usageReport.test
 */
import { describe, expect, it } from 'vitest';

import { UsageReport } from '@/core/usageReporting/usageReport.js';
import { LATENCY_BOUNDS_MS } from '@/utils/telemetry/histogramBounds.js';

/** A report every field of which is within the schema. */
function validReport() {
  return {
    schemaVersion: 1,
    reportId: '3b241101-e2bb-4255-8caf-4136c566a962',
    installId: 'iglAAXhaWWIKLTcrgJZ7wjbAM9VI-4Wx7wcEdf9uJd8',
    installIdPersistent: true,
    windowStart: '2026-11-30T00:00:00.000Z',
    windowEnd: '2026-12-01T00:00:00.000Z',
    server: { name: 'pubmed-mcp-server', version: '2.3.1' },
    frameworkVersion: '0.13.25',
    runtime: { name: 'node', version: '26.13.1' },
    os: 'darwin',
    arch: 'arm64',
    transport: 'stdio',
    tools: [
      {
        name: 'pubmed_search',
        ok: 4,
        failed: 2,
        cancelled: 1,
        reasons: { invalid_arguments: 1, undeclared: 1 },
        latencyBuckets: [1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      },
    ],
    failures: [
      {
        tool: 'pubmed_search',
        count: 1,
        code: -32602,
        category: 'client',
        reason: 'invalid_arguments',
        errorConstructor: 'McpError',
        frame: null,
        upstreamStatus: null,
        issueCode: 'invalid_type',
        fieldPath: ['filters', '[]', 'value'],
      },
      {
        tool: 'pubmed_search',
        count: 1,
        code: -32000,
        category: 'upstream',
        reason: 'undeclared',
        errorConstructor: 'McpError',
        frame: { file: 'dist/services/eutils.js', line: 88, function: 'EUtils.fetch' },
        upstreamStatus: 503,
        issueCode: null,
        fieldPath: null,
      },
    ],
    failuresOverflow: 0,
  };
}

describe('UsageReport', () => {
  it('pins the latency bucket bounds', () => {
    expect(LATENCY_BOUNDS_MS).toEqual([
      10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
    ]);
  });

  it('accepts a report within every bound', () => {
    expect(UsageReport.safeParse(validReport()).success).toBe(true);
  });

  it.each([
    ['the report', (r: ReturnType<typeof validReport>) => Object.assign(r, { extra: 1 })],
    ['server', (r: ReturnType<typeof validReport>) => Object.assign(r.server, { host: 'h' })],
    ['runtime', (r: ReturnType<typeof validReport>) => Object.assign(r.runtime, { extra: 1 })],
    ['a tool', (r: ReturnType<typeof validReport>) => Object.assign(r.tools[0] ?? {}, { x: 1 })],
    [
      'a failure row',
      (r: ReturnType<typeof validReport>) => Object.assign(r.failures[0] ?? {}, { message: 'm' }),
    ],
    [
      'a frame',
      (r: ReturnType<typeof validReport>) =>
        Object.assign(r.failures[1]?.frame ?? {}, { column: 3 }),
    ],
  ])('rejects an unknown field on %s', (_where, mutate) => {
    const report = validReport();
    mutate(report);
    expect(UsageReport.safeParse(report).success).toBe(false);
  });

  it.each([
    [
      'a 51st failure row',
      (r: ReturnType<typeof validReport>) => {
        const row = r.failures[0] as (typeof r.failures)[number];
        r.failures = Array.from({ length: 51 }, (_, i) => ({ ...row, code: i }));
      },
    ],
    [
      'no tools',
      (r: ReturnType<typeof validReport>) => {
        r.tools = [];
      },
    ],
    [
      '12 latency buckets',
      (r: ReturnType<typeof validReport>) => {
        r.tools[0]?.latencyBuckets.pop();
      },
    ],
    [
      'a padded install ID',
      (r: ReturnType<typeof validReport>) => {
        r.installId = `${r.installId.slice(0, 42)}=`;
      },
    ],
    [
      'a zero-count reason',
      (r: ReturnType<typeof validReport>) => {
        if (r.tools[0]) r.tools[0].reasons.undeclared = 0;
      },
    ],
    [
      'an upstream status outside 100..599',
      (r: ReturnType<typeof validReport>) => {
        if (r.failures[1]) r.failures[1].upstreamStatus = 600;
      },
    ],
    [
      'an 11-step field path',
      (r: ReturnType<typeof validReport>) => {
        if (r.failures[0]) r.failures[0].fieldPath = Array.from({ length: 11 }, () => '[]');
      },
    ],
    [
      'an error constructor that is no identifier',
      (r: ReturnType<typeof validReport>) => {
        if (r.failures[0]) r.failures[0].errorConstructor = 'Not An Identifier';
      },
    ],
    [
      'a runtime other than node or bun',
      (r: ReturnType<typeof validReport>) => {
        r.runtime.name = 'deno';
      },
    ],
  ])('rejects %s', (_case, mutate) => {
    const report = validReport();
    mutate(report);
    expect(UsageReport.safeParse(report).success).toBe(false);
  });
});
