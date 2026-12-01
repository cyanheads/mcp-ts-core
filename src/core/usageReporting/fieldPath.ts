/**
 * @fileoverview The field path a usage report's argument-rejection row
 * carries: the rejection's first Zod issue path, walked against the tool's
 * declared input schema alone, never the caller's arguments. A key some object
 * in the schema declares is kept, a numeric step becomes `[]`, a `z.record()`
 * key or a key an author's typed `.catchall()` takes becomes `{}`, and the
 * path ends before any other key, so caller-chosen key text is never sent.
 * @module src/core/usageReporting/fieldPath
 */

import {
  childAt,
  lazyInner,
  type WalkedDef,
  zodDef,
} from '@/mcp-server/tools/utils/schemaShape.js';

/** The payload's bounds on `fieldPath`: at most 10 entries, each 1–256 characters. */
const MAX_SEGMENTS = 10;
const MAX_KEY_LENGTH = 256;

/**
 * `path` as the declared schema names it. Wrappers, `z.lazy()`, both sides of
 * a pipe, every union option, and both sides of an intersection are looked
 * through, so a key counts as declared when any schema the path can reach
 * declares it. Ends early at a key nothing declares or takes, at a declared
 * key outside the payload's length bounds, at a step that is neither a string
 * nor a number, and at a schema getter that throws.
 */
export function declaredFieldPath(schema: unknown, path: readonly unknown[]): string[] {
  const named: string[] = [];
  let reached: unknown[] = [schema];
  try {
    for (const step of path.slice(0, MAX_SEGMENTS)) {
      const nodes = lookThrough(reached);
      const label = labelFor(nodes, step);
      if (label === undefined) break;
      named.push(label);
      reached = [];
      for (const node of nodes) {
        const child = childAt(zodDef(node) as WalkedDef | undefined, step as PropertyKey);
        if (child !== undefined) reached.push(child);
      }
    }
  } catch {
    // A `z.lazy()` or shape getter that throws ends the path where it stands.
  }
  return named;
}

/** What one step is sent as, or `undefined` when the path ends before it. */
function labelFor(nodes: readonly unknown[], step: unknown): string | undefined {
  if (typeof step === 'number') return '[]';
  if (typeof step !== 'string') return;
  if (nodes.some((node) => declares(node, step))) {
    return step.length >= 1 && step.length <= MAX_KEY_LENGTH ? step : undefined;
  }
  // No object declares the key, so a schema below it is a record's value or a typed catchall.
  const taken = nodes.some((node) => childAt(zodDef(node) as WalkedDef | undefined, step));
  return taken ? '{}' : undefined;
}

/** Whether `node` is a `z.object()` whose shape declares `key`. */
function declares(node: unknown, key: string): boolean {
  const def = zodDef(node);
  return def?.type === 'object' && def.shape !== undefined && Object.hasOwn(def.shape, key);
}

/**
 * Every schema below `roots` that holds a path step itself — an object,
 * record, array, tuple, or leaf — reached through the schemas that only wrap
 * others, each visited once.
 */
function lookThrough(roots: readonly unknown[]): unknown[] {
  const holders: unknown[] = [];
  const seen = new Set<unknown>();
  const pending = [...roots];
  while (pending.length > 0) {
    const node = pending.pop();
    const def = zodDef(node) as WalkedDef | undefined;
    if (!def || seen.has(node)) continue;
    seen.add(node);
    switch (def.type) {
      case 'lazy':
        pending.push(lazyInner(node));
        break;
      case 'pipe':
        pending.push(def.in, def.out);
        break;
      case 'union':
        pending.push(...(def.options ?? []));
        break;
      case 'intersection':
        pending.push(def.left, def.right);
        break;
      default:
        if (def.innerType === undefined) holders.push(node);
        else pending.push(def.innerType);
    }
  }
  return holders;
}
