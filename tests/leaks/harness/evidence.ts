/** @fileoverview Fail-closed schema and completeness checks for local lifecycle reports. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { EXPIRY_SWEEP_OWNER, expirySweepOwner } from './observer.js';

const Resource = z.object({
  id: z.number().int().nonnegative(),
  type: z.string().min(1),
  stack: z.string().min(1),
  owner: z.string().nullable(),
});
const Evidence = z.object({
  identity: z.string(),
  runtime: z.string().regex(/^v\d+\./),
  captured: z.number().int().nonnegative(),
  findings: z.array(Resource),
  startup: z.array(Resource),
});
const Manifest = z.object({
  identities: z.array(z.string()).min(1),
  reason: z.literal('passed'),
  unhandledErrors: z.literal(0),
});

/** Suites that load DuckDB's native binding in their test worker. */
export function usesDuckDb(identity: string): boolean {
  return /\/tests\/(?:smoke\/services\/canvas-[^/]+|unit\/services\/canvas\/canvasFactory)\.test\.ts$/.test(
    identity,
  );
}

/** Stable project/file identity prevents overwrites and missing-file false greens. */
export function evidenceFilename(identity: string): string {
  return `${createHash('sha256').update(identity).digest('hex')}.json`;
}

/** Read every selected runtime file's evidence, rejecting malformed, incomplete, or failing runs. */
export function verifyEvidence(directory: string) {
  const manifest = Manifest.parse(
    JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')),
  );
  if (new Set(manifest.identities).size !== manifest.identities.length)
    throw new Error('Duplicate file identities');
  const reports = manifest.identities.map((identity) => {
    const report = Evidence.parse(
      JSON.parse(readFileSync(join(directory, evidenceFilename(identity)), 'utf8')),
    );
    if (report.identity !== identity) throw new Error(`Mismatched evidence: ${identity}`);
    if (report.findings.length) throw new Error(`Retained operation resources: ${identity}`);
    for (const resource of report.startup) {
      // This is an owner contract checked by native-lifetime.mjs, not a type ignore:
      // the same resource allocated during a test operation remains a failure.
      const dnsOwner =
        resource.owner === 'node:dns: Node environment' && resource.type === 'DNSCHANNEL';
      const streamsOwner =
        resource.owner === 'node:stream/web: Node environment' &&
        resource.type === 'PROMISE' &&
        resource.stack.includes('node:internal/webstreams/util:');
      const duckdbOwner =
        usesDuckDb(identity) &&
        resource.owner === '@duckdb/node-api: Node environment' &&
        resource.type === 'DuckDBNapiRefReaper';
      const sweepOwner =
        resource.owner === EXPIRY_SWEEP_OWNER &&
        expirySweepOwner(resource.type, resource.stack) === EXPIRY_SWEEP_OWNER;
      if (!dnsOwner && !streamsOwner && !duckdbOwner && !sweepOwner)
        throw new Error(`Unclassified startup resource: ${resource.type}`);
    }
    // A suite that resets modules loads the sweep more than once; a native module loads once.
    const native = report.startup.filter((r) => r.owner !== EXPIRY_SWEEP_OWNER);
    if (new Set(native.map((r) => r.owner)).size !== native.length) {
      throw new Error(`Repeated native environment allocation: ${identity}`);
    }
    const lifetime = z
      .object({
        identity: z.literal(identity),
        code: z.literal(0),
        signal: z.null(),
        timedOut: z.literal(false),
      })
      .parse(
        JSON.parse(readFileSync(join(directory, `lifetime-${evidenceFilename(identity)}`), 'utf8')),
      );
    return { ...report, lifetime };
  });
  return reports;
}
