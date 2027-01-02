/**
 * @fileoverview What a tool may do to the caller's data, read from its declared
 * annotations, and the words the landing page uses for it. Shared by the
 * header's one-sentence summary, the tool rows, and the access filter.
 *
 * @module src/mcp-server/transports/http/landing-page/access
 */

import type { ManifestTool } from '@/core/serverManifest.js';

/**
 * Access a tool's annotations declare:
 *
 * - `destructiveHint === true`      → `destructive`
 * - `readOnlyHint === true`         → `read`
 * - `readOnlyHint === false` (only) → `write` (a deliberate mutation claim)
 * - neither set                     → `unspecified` (no claim either way)
 *
 * The MCP spec defaults `destructiveHint` to `true` when `readOnlyHint` is
 * `false`, but the page reports what the author said, never an inferred hint.
 */
type DeclaredAccess = 'read' | 'write' | 'destructive' | 'unspecified';

/** Declared access, or `disabled` for a tool this deployment does not register. */
export type Access = DeclaredAccess | 'disabled';

/** Safety-ascending, with `disabled` last. The filter renders in this order. */
export const ACCESS_ORDER = [
  'read',
  'unspecified',
  'write',
  'destructive',
  'disabled',
] as const satisfies readonly Access[];

/** Row and detail wording for each access level. */
export const ACCESS_LABEL: Record<Access, string> = {
  read: 'Read-only',
  write: 'Writes',
  destructive: 'Destructive',
  unspecified: 'Access not declared',
  disabled: 'Turned off',
};

export function declaredAccess({ annotations }: ManifestTool): DeclaredAccess {
  if (annotations?.destructiveHint === true) return 'destructive';
  if (annotations?.readOnlyHint === true) return 'read';
  if (annotations?.readOnlyHint === false) return 'write';
  return 'unspecified';
}

export function toolAccess(tool: ManifestTool): Access {
  return tool.disabled ? 'disabled' : declaredAccess(tool);
}

/** How many tools sit at each access level. */
export function countAccess(tools: readonly ManifestTool[]): Record<Access, number> {
  const counts: Record<Access, number> = {
    read: 0,
    unspecified: 0,
    write: 0,
    destructive: 0,
    disabled: 0,
  };
  for (const tool of tools) counts[toolAccess(tool)]++;
  return counts;
}

/**
 * The tool inventory in a sentence or two, e.g. `All 12 tools are read-only.` or
 * `30 tools: 10 read-only, 7 that write, 13 that can delete or overwrite.`
 * Empty when the server has no tools.
 */
export function summarizeAccess(tools: readonly ManifestTool[]): string {
  const counts = countAccess(tools);
  const enabled = tools.length - counts.disabled;
  const sentences: string[] = [];

  if (enabled > 0 && counts.read === enabled) {
    sentences.push(
      enabled === 1 ? 'Its one tool is read-only.' : `All ${enabled} tools are read-only.`,
    );
  } else if (enabled > 0) {
    const parts = [
      { count: counts.read, text: 'read-only' },
      { count: counts.write, text: counts.write === 1 ? 'that writes' : 'that write' },
      { count: counts.destructive, text: 'that can delete or overwrite' },
      { count: counts.unspecified, text: 'with no declared access' },
    ].filter(({ count }) => count > 0);
    sentences.push(
      `${enabled} ${enabled === 1 ? 'tool' : 'tools'}: ${parts.map(({ count, text }) => `${count} ${text}`).join(', ')}.`,
    );
  }
  if (counts.disabled > 0) {
    const verb = counts.disabled === 1 ? 'is' : 'are';
    sentences.push(
      enabled > 0
        ? `${counts.disabled} more ${verb} turned off here.`
        : `${counts.disabled} ${counts.disabled === 1 ? 'tool is' : 'tools are'} turned off here.`,
    );
  }
  return sentences.join(' ');
}
