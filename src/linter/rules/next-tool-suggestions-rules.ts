/**
 * @fileoverview `next-tool-suggestions-shape`: a depth-0 `output` field or an
 * `enrichment` key named `nextToolSuggestions` must keep the canonical shape
 * `nextToolSuggestionsSchema` declares — an always-present array of entries
 * that are exactly `{ toolName, reason, args }`, with `toolName` and `reason`
 * required strings and `args` a required object or record. Per-server spellings
 * (`tool`, `rationale`, `suggestedArgs`, an extra `server` key) make every
 * client that executes suggestions special-case the server. A field of that
 * name below the output root is not checked.
 * @module src/linter/rules/next-tool-suggestions-rules
 */

import { zodDef } from '@/mcp-server/tools/utils/schemaShape.js';
import type { LintDiagnostic } from '../types.js';
import { isDefinitionObject } from './definition-rules.js';
import { objectShape } from './schema-rules.js';

const FIELD = 'nextToolSuggestions';

/** The canonical entry keys, in declaration order. */
const ENTRY_KEYS: readonly string[] = ['toolName', 'reason', 'args'];

/** Wrappers that change a value's presence or nothing a reader sees; the type below them is what counts. */
const PRESENCE_WRAPPERS: ReadonlySet<string> = new Set([
  'catch',
  'default',
  'nonoptional',
  'nullable',
  'optional',
  'prefault',
  'readonly',
]);

/** A schema with its presence wrappers stripped. */
interface Unwrapped {
  core: unknown;
  /** True when a `nullable` wrapper sits anywhere in the chain. */
  nullable: boolean;
  /** True when the parsed value may be absent, read from Zod's own `optout`. */
  optional: boolean;
  /** The core schema's Zod 4 `def.type`; undefined for a non-Zod value. */
  type: string | undefined;
}

/**
 * Strips presence wrappers. Optionality comes from `_zod.optout` rather than
 * the wrapper names, so `.default([])` (present after every parse) counts as
 * required and `.nullish()` as optional, exactly as the output parse treats them.
 */
function unwrap(schema: unknown): Unwrapped {
  const optional =
    (schema as { _zod?: { optout?: unknown } } | null | undefined)?._zod?.optout === 'optional';
  let nullable = false;
  let core = schema;
  let def = zodDef(core);
  while (def?.type && PRESENCE_WRAPPERS.has(def.type) && def.innerType) {
    if (def.type === 'nullable') nullable = true;
    core = def.innerType;
    def = zodDef(core);
  }
  return { core, nullable, optional, type: def?.type };
}

/** The type name a message shows for a core schema. */
const typeName = (value: Unwrapped): string => value.type ?? 'none (not a Zod schema)';

/** True when every value the core schema accepts is a string. */
function isStringTyped(value: Unwrapped): boolean {
  const def = zodDef(value.core);
  switch (value.type) {
    case 'string':
    case 'template_literal':
      return true;
    case 'enum':
      return Object.values(def?.entries ?? {}).every((entry) => typeof entry === 'string');
    case 'literal':
      return (def?.values ?? []).every((literal) => typeof literal === 'string');
    default:
      return false;
  }
}

/** `missing key 'a'` / `missing keys 'a', 'b'`. */
const keyList = (label: string, keys: readonly string[]): string =>
  `${label} key${keys.length > 1 ? 's' : ''} ${keys.map((key) => `'${key}'`).join(', ')}`;

/** Presence drift of one named part of the shape. */
function presenceDrift(subject: string, value: Unwrapped, verb: 'is' | 'are' = 'is'): string[] {
  const drift: string[] = [];
  if (value.optional) drift.push(`${subject} ${verb} optional`);
  if (value.nullable) drift.push(`${subject} ${verb} nullable`);
  return drift;
}

/** Every way an entry object's shape differs from `{ toolName, reason, args }`. */
function entryDrift(shape: Record<string, unknown>): string[] {
  const keys = Object.keys(shape);
  const missing = ENTRY_KEYS.filter((key) => !keys.includes(key));
  const extra = keys.filter((key) => !ENTRY_KEYS.includes(key));
  const drift: string[] = [];
  if (missing.length > 0) drift.push(keyList('missing', missing));
  if (extra.length > 0) drift.push(keyList('unexpected', extra));

  for (const key of ['toolName', 'reason']) {
    if (!Object.hasOwn(shape, key)) continue;
    const value = unwrap(shape[key]);
    drift.push(...presenceDrift(`'${key}'`, value));
    if (!isStringTyped(value)) drift.push(`'${key}' has type ${typeName(value)}, not string`);
  }
  if (Object.hasOwn(shape, 'args')) {
    const args = unwrap(shape.args);
    drift.push(...presenceDrift(`'args'`, args));
    if (args.type !== 'object' && args.type !== 'record') {
      drift.push(`'args' has type ${typeName(args)}, not object or record`);
    }
  }
  return drift;
}

/** Every way a `nextToolSuggestions` schema differs from `nextToolSuggestionsSchema`. */
function suggestionsDrift(schema: unknown): string[] {
  const field = unwrap(schema);
  const drift = presenceDrift('the field', field);
  if (field.type !== 'array') {
    drift.push(`the field has type ${typeName(field)}, not an array of objects`);
    return drift;
  }
  const entry = unwrap(zodDef(field.core)?.element);
  drift.push(...presenceDrift('its entries', entry, 'are'));
  if (entry.type !== 'object') {
    drift.push(`its entries have type ${typeName(entry)}, not object`);
    return drift;
  }
  drift.push(...entryDrift(objectShape(entry.core) ?? {}));
  return drift;
}

/**
 * Warns once per drifted `nextToolSuggestions` declaration — the depth-0
 * `output` field and the `enrichment` key are checked independently — naming
 * every difference from the canonical shape in one message.
 */
export function lintNextToolSuggestionsShape(
  def: { name?: unknown; output?: unknown; enrichment?: unknown } | null | undefined,
): LintDiagnostic[] {
  if (!isDefinitionObject(def)) return [];
  const name = typeof def.name === 'string' ? def.name : '<unnamed>';

  const declared: Array<[location: string, schema: unknown]> = [];
  const outputShape = objectShape(def.output);
  if (outputShape && Object.hasOwn(outputShape, FIELD)) {
    declared.push(['output field', outputShape[FIELD]]);
  }
  const enrichment = def.enrichment;
  if (
    enrichment &&
    typeof enrichment === 'object' &&
    !Array.isArray(enrichment) &&
    Object.hasOwn(enrichment, FIELD)
  ) {
    declared.push(['enrichment key', (enrichment as Record<string, unknown>)[FIELD]]);
  }

  const diagnostics: LintDiagnostic[] = [];
  for (const [location, schema] of declared) {
    // A non-Zod enrichment value is `enrichment-field-type`'s error, not shape drift.
    if (zodDef(schema) === undefined) continue;
    const drift = suggestionsDrift(schema);
    if (drift.length === 0) continue;
    diagnostics.push({
      rule: 'next-tool-suggestions-shape',
      severity: 'warning',
      message: `Tool '${name}' ${location} '${FIELD}' drifts from the canonical suggestion shape: ${drift.join('; ')}. Declare it as \`nextToolSuggestionsSchema\` from \`@cyanheads/mcp-ts-core/tools\`: each entry is exactly { toolName, reason, args }, and \`args\` and the array are always present (\`{}\` and \`[]\` when empty).`,
      definitionType: 'tool',
      definitionName: name,
    });
  }
  return diagnostics;
}
