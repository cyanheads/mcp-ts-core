/**
 * @fileoverview Lint rules for Zod schema validation: type checking, `.describe()`
 * presence, JSON Schema serializability, and satisfiability of the emitted schema.
 * Covers MCP spec rules T3-T5 and framework convention for field descriptions.
 * @module src/linter/rules/schema-rules
 */

import type { ZodObject, ZodRawShape } from 'zod';

import {
  formatDesignationPath,
  scanHeaderDesignations,
} from '@/mcp-server/tools/utils/headerParam.js';
import {
  inputVariants,
  isDiscriminatedUnionSchema,
  isZodObjectSchema,
  zodDef,
} from '@/mcp-server/tools/utils/schemaShape.js';
import { readStrictenDiscard } from '@/mcp-server/tools/utils/strictenRecord.js';
import type { LintDiagnostic } from '../types.js';
import {
  lintSchemaPortability,
  type PortabilityOptions,
  type SchemaIo,
  toListedJsonSchema,
} from './portability-rules.js';

/**
 * Checks that a schema is a ZodObject (required for tool inputSchema).
 * Spec: T3-T4 — inputSchema MUST be a JSON Schema object with type: "object".
 *
 * Pass `allowDiscriminatedUnion` on a tool's `input` root, where a
 * `z.discriminatedUnion()` of object variants is also valid: it advertises as
 * `{"type":"object","oneOf":[…]}`, satisfying the spec's object requirement
 * while keeping per-variant required fields. Output roots must stay objects —
 * the 2025-era projection rewrites a non-object output root and wraps
 * `structuredContent` to match.
 */
export function checkIsZodObject(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  options: { allowDiscriminatedUnion?: boolean } = {},
): LintDiagnostic | null {
  if (isZodObjectSchema(schema)) return null;
  if (options.allowDiscriminatedUnion && isDiscriminatedUnionSchema(schema)) return null;

  const accepted = options.allowDiscriminatedUnion
    ? 'must be a z.object() or a z.discriminatedUnion() of z.object() variants'
    : 'must be a z.object()';
  return {
    rule: 'schema-is-object',
    severity: 'error',
    message:
      `${definitionType} '${definitionName}' ${fieldName} ${accepted}. ` +
      'MCP spec requires inputSchema to have type: "object".',
    definitionType,
    definitionName,
  };
}

/** What {@link lintSchemaRoot} established about a declared schema root. */
export interface SchemaRootResult {
  diagnostics: LintDiagnostic[];
  /** The root passed the object gate (`schema-is-object`). */
  isObject: boolean;
  /** …and converts to JSON Schema (`schema-serializable`), so JSON-Schema rules ran. */
  serializable: boolean;
}

/**
 * The checks every declared schema root runs, in dependency order: the object
 * gate, field descriptions, JSON Schema serializability, then — only once it
 * serializes — satisfiability and portability. Callers chain the rules that
 * apply to one root only (header designations, format parity, template
 * alignment) off `isObject` / `serializable`.
 *
 * `io` picks the side every conversion reads (see {@link SchemaIo}). The three
 * JSON Schema checks share it: a serializable failure returns before the other
 * two run, so a root converted on the wrong side would hide them too.
 */
export function lintSchemaRoot(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  options: {
    io: SchemaIo;
    allowDiscriminatedUnion?: boolean;
    portability?: PortabilityOptions | undefined;
  },
): SchemaRootResult {
  const objectCheck = checkIsZodObject(schema, fieldName, definitionType, definitionName, {
    ...(options.allowDiscriminatedUnion && { allowDiscriminatedUnion: true }),
  });
  if (objectCheck) return { diagnostics: [objectCheck], isObject: false, serializable: false };

  const diagnostics = checkFieldDescriptions(schema, fieldName, definitionType, definitionName);
  const serial = checkSchemaSerializable(
    schema,
    fieldName,
    definitionType,
    definitionName,
    options.io,
  );
  if (serial) return { diagnostics: [...diagnostics, serial], isObject: true, serializable: false };

  diagnostics.push(
    ...checkSchemaSatisfiable(schema, fieldName, definitionType, definitionName, options.io),
  );
  if (options.portability) {
    diagnostics.push(
      ...lintSchemaPortability(
        schema,
        fieldName,
        definitionType,
        definitionName,
        options.portability,
        options.io,
      ),
    );
  }
  return { diagnostics, isObject: true, serializable: true };
}

/**
 * Checks that all fields in a ZodObject have `.describe()` set, recursing into
 * nested objects, array element types, and union/discriminatedUnion variants.
 * Framework convention: every field the LLM reads should carry a description.
 *
 * Path syntax in diagnostic messages:
 *   - `.key` for object properties
 *   - `[]` for array element types
 *   - `|<i>` for union / discriminatedUnion variant at index i
 *
 * A self-referential schema (a Zod 4 getter returning the schema itself) is
 * walked once: the walk tracks the compound schemas on its current path and
 * stops when one re-enters. The guard is per path, not global, so a
 * non-recursive schema reused at two sibling paths is reported at both.
 */
export function checkFieldDescriptions(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
): LintDiagnostic[] {
  const roots = inputVariants(schema);
  if (roots.length === 0) return [];

  const diagnostics: LintDiagnostic[] = [];
  // A root carries no `.describe()` of its own — neither an object root nor a
  // union's variant objects, which are structural branches rather than fields
  // the model reads. So walk each root's *shape*, not the root. (A union in a
  // nested position is different: there the branch is a value a field can hold,
  // and `recurseIntoCompound` does ask it to describe itself.)
  const single = roots.length === 1;
  roots.forEach((root, i) => {
    const prefix = single ? fieldName : `${fieldName}|${i}`;
    const ancestors = new Set<object>();
    const rootIdentity = schemaIdentity(root);
    if (rootIdentity) ancestors.add(rootIdentity);
    for (const [key, field] of Object.entries(root.shape)) {
      walkField(field, `${prefix}.${key}`, diagnostics, definitionType, definitionName, ancestors);
    }
  });

  return diagnostics;
}

/**
 * The identity a cycle is detected by: the schema's `_zod.def`. Not the schema
 * instance — `.describe()` clones the instance but shares the def, and a getter
 * that returns `Self.describe('…')` builds a fresh clone on every access, so an
 * instance-keyed guard would never see the re-entry.
 */
function schemaIdentity(schema: unknown): object | undefined {
  if (!schema || typeof schema !== 'object') return;
  const def = (schema as { _zod?: { def?: unknown } })._zod?.def;
  return def && typeof def === 'object' ? def : undefined;
}

/**
 * Emits a diagnostic when the field lacks a description, then recurses into
 * compound types (object, array, union) so inner fields get the same check.
 * A described container does NOT suppress checks on its children — each level
 * is evaluated independently because LLMs read the flattened JSON Schema.
 *
 * A field whose core schema is already on the current path (`ancestors`) is a
 * cycle back into a schema being walked, and is skipped whole: everything it
 * would report has been reported at its first occurrence.
 */
function walkField(
  field: unknown,
  path: string,
  diagnostics: LintDiagnostic[],
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  ancestors: Set<object>,
): void {
  const identity = schemaIdentity(unwrapWrappers(field));
  if (identity && ancestors.has(identity)) return;

  if (!hasDescription(field)) {
    diagnostics.push({
      rule: 'describe-on-fields',
      severity: 'warning',
      message:
        `${definitionType} '${definitionName}' ${path} is missing .describe(). ` +
        'Add .describe() to improve LLM tool-use quality.',
      definitionType,
      definitionName,
    });
  }

  recurseIntoCompound(field, path, diagnostics, definitionType, definitionName, ancestors);
}

/**
 * Strips optional/nullable/default/readonly/nonoptional wrappers to find the
 * core type, then recurses into object shapes, array elements, and union
 * options. Non-compound cores (primitives, literals) terminate recursion.
 * Primitive array elements are skipped — array-level describe is sufficient.
 * The core stays in `ancestors` only while its own subtree is walked.
 */
function recurseIntoCompound(
  field: unknown,
  path: string,
  diagnostics: LintDiagnostic[],
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  ancestors: Set<object>,
): void {
  const core = unwrapWrappers(field);
  if (!core || typeof core !== 'object') return;

  const def = (core as { _zod?: { def?: { type?: string } } })._zod?.def;
  if (!def) return;

  const walk = (inner: unknown, innerPath: string) =>
    walkField(inner, innerPath, diagnostics, definitionType, definitionName, ancestors);

  ancestors.add(def);

  if (def.type === 'object') {
    const shape = (core as ZodObject<ZodRawShape>).shape;
    for (const [key, inner] of Object.entries(shape)) walk(inner, `${path}.${key}`);
  } else if (def.type === 'array') {
    const element = (def as { element?: unknown }).element;
    if (element && isCompound(element)) walk(element, `${path}[]`);
  } else if (def.type === 'union') {
    const options = (def as { options?: unknown[] }).options;
    if (Array.isArray(options)) {
      options.forEach((option, i) => {
        // Skip z.literal(...) variants — structural markers (e.g. form-client
        // blank-tolerance sentinels like z.literal('')) carry no independent
        // semantic content. The outer union describe is sufficient; a describe
        // on the literal variant would ship to JSON Schema as clutter.
        if (!isLiteralVariant(option)) walk(option, `${path}|${i}`);
      });
    }
  }

  ancestors.delete(def);
}

/** True when the (unwrapped) field is a `z.literal(...)` — not a compound variant. */
function isLiteralVariant(field: unknown): boolean {
  return getCoreDefType(field) === 'literal';
}

/** Recursively strips optional/nullable/default/readonly/nonoptional wrappers. */
export function unwrapWrappers(field: unknown): unknown {
  if (!field || typeof field !== 'object') return field;
  const def = (field as { _zod?: { def?: { type?: string; innerType?: unknown } } })._zod?.def;
  if (!def) return field;
  const wrapperTypes = new Set(['optional', 'nullable', 'default', 'readonly', 'nonoptional']);
  if (def.type && wrapperTypes.has(def.type) && def.innerType) {
    return unwrapWrappers(def.innerType);
  }
  return field;
}

/** True if the (unwrapped) field is an object, array, or union — a compound type worth recursing into. */
function isCompound(field: unknown): boolean {
  const type = getCoreDefType(field);
  return type === 'object' || type === 'array' || type === 'union';
}

/** Unwrap optional/nullable/default and return the Zod 4 `_zod.def.type` discriminator. */
export function getCoreDefType(field: unknown): string | undefined {
  const core = unwrapWrappers(field);
  if (!core || typeof core !== 'object') return;
  return (core as { _zod?: { def?: { type?: string } } })._zod?.def?.type;
}

/**
 * Checks that a Zod schema can be converted to JSON Schema on the side the SDK
 * lists it (see {@link SchemaIo}). Types like `z.custom()`, `z.date()`, and
 * `z.bigint()` throw on either side, and `z.transform()` on the output side,
 * causing a hard runtime failure for any client that enumerates tools. On the
 * input side a `.transform()` converts as its input type, which is what lists.
 */
export function checkSchemaSerializable(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  io: SchemaIo,
): LintDiagnostic | null {
  if (!isSchemaRoot(schema)) return null;

  try {
    toListedJsonSchema(schema, io);
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Schema contains non-serializable types';
    const examples =
      io === 'input'
        ? 'z.custom(), z.date(), z.bigint()'
        : 'z.custom(), z.date(), z.transform(), z.bigint()';
    return {
      rule: 'schema-serializable',
      severity: 'error',
      message: `${definitionType} '${definitionName}' ${fieldName} cannot be converted to JSON Schema: ${message}. Replace non-serializable types (${examples}, etc.) with structural Zod types.`,
      definitionType,
      definitionName,
    };
  }
}

/**
 * Checks that no node in the schema the SDK advertises describes an empty value
 * set — a field no input can ever satisfy.
 *
 * Evaluated on the emitted JSON Schema rather than on Zod internals, because the
 * two disagree in exactly the case that matters: `z.enum([1, 2, 3])` (a numeric
 * array handed to a string-only constructor) keeps its five options on the Zod
 * side but serializes to `{"type":"string","enum":[]}`. The emitted form is what
 * reaches the model, so it is the decisive one.
 *
 * Unsatisfiable: `enum: []`, `anyOf: []`, `oneOf: []`, `type: []`, and `not: {}`
 * / `not: true`. Explicitly NOT unsatisfiable: `allOf: []` (vacuously true —
 * matches everything), and empty `required` / `properties` / `prefixItems`,
 * which are absent constraints rather than impossible ones.
 *
 * Converts on the same `io` side as `checkSchemaSerializable`, whose diagnostic
 * a conversion failure is, so this check stays silent when conversion throws.
 */
export function checkSchemaSatisfiable(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
  io: SchemaIo,
): LintDiagnostic[] {
  if (!isSchemaRoot(schema)) return [];

  let json: unknown;
  try {
    json = toListedJsonSchema(schema, io);
  } catch {
    return [];
  }

  const paths: string[] = [];
  collectUnsatisfiablePaths(json, fieldName, paths, new Set());

  return paths.map((path) => ({
    rule: 'schema-unsatisfiable',
    severity: 'error' as const,
    message:
      `${definitionType} '${definitionName}' ${path} describes an empty value set — no value can ` +
      'satisfy it, so the field can never be populated and nothing downstream reports the gap. ' +
      'Common cause: a non-string array passed to z.enum(), which serializes to ' +
      '{"type":"string","enum":[]}; use z.literal([1, 2, 3]) for a closed set of non-string ' +
      'values. Also produced by z.enum([]), z.union([]), and z.never().',
    definitionType,
    definitionName,
  }));
}

/**
 * Checks every `x-mcp-header` designation on a tool's input root against the
 * constraints protocol revision 2026-07-28 places on them: a non-empty RFC 9110
 * token, case-insensitively unique across the schema, on a primitive-typed
 * property statically reachable through a chain of `properties` keys.
 *
 * An illegal placement is not a soft failure. The SDK only `console.warn`s,
 * registers the tool anyway, and conforming Streamable HTTP clients then drop
 * it from `tools/list` — a tool that silently disappears with nothing reporting
 * the gap. `tool()` already rejects it at definition time; this rule is the
 * same verdict for a definition assembled without the builder, and the
 * documented diagnostic for the error a consumer sees at startup.
 *
 * Evaluated on the emitted JSON Schema, which is what the SDK scans — so the
 * rule and the runtime cannot disagree. Silent when conversion fails; that is
 * `checkSchemaSerializable`'s diagnostic.
 */
export function checkHeaderDesignations(
  schema: unknown,
  fieldName: string,
  definitionType: LintDiagnostic['definitionType'],
  definitionName: string,
): LintDiagnostic | null {
  if (!isSchemaRoot(schema)) return null;

  const scan = scanHeaderDesignations(schema);
  if (scan === undefined || scan.valid) return null;

  return {
    rule: 'header-param-designation',
    severity: 'error',
    message:
      `${definitionType} '${definitionName}' ${formatDesignationPath(scan.path, fieldName)}: ` +
      `${scan.reason} Designate a field with headerParam(schema, 'Name') on a top-level or ` +
      'nested object property; an array element, a z.record() value, and any field of a ' +
      'discriminated-union input root are all unreachable.',
    definitionType,
    definitionName,
  };
}

/**
 * Reports a root `.describe()` or `.meta()` that `tool()` discarded when it
 * strictened the input (#358, #394).
 *
 * Zod 4 keys both calls to the schema **instance**; `.strict()` clones without
 * a `_zod.parent` link, so the stored schema inherits neither. The loss is
 * otherwise silent in every direction: the advertised `inputSchema` simply has
 * no `description` / `anyOf`, `describe-on-fields` never asks a root to
 * describe itself, and `schema-anyof-needs-type` reports on the metadata that
 * *survived*, so a dropped `anyOf` reads as no `anyOf` at all. The registry
 * entry is one record and both calls write to it, so one rule covers both.
 *
 * Reads the record `tool()` left on the definition rather than the schema:
 * by lint time the definition holds the strictened clone, which carries no
 * registry entry, no `description`, and no link back to the authored schema.
 * A definition assembled without the builder carries no record and is silent
 * here — nothing strictened it, so nothing was discarded.
 */
export function checkStrictenedRootMeta(
  definition: unknown,
  definitionName: string,
): LintDiagnostic[] {
  const discards = readStrictenDiscard(definition);
  if (!discards || discards.length === 0) return [];

  return discards.map((discard) => ({
    rule: 'schema-root-meta-discarded' as const,
    severity: 'warning' as const,
    message:
      `Tool '${definitionName}' ${discard.scope} declares ${discard.keys
        .map((key) => `'${key}'`)
        .join(', ')} on its root, which strictening discarded — the advertised inputSchema ` +
      'does not carry it. Zod keys .describe() / .meta() to the schema instance and .strict() ' +
      'clones without it, so declare .strict() first: ' +
      `z.object({ … }).strict().${discard.keys.includes('description') ? 'describe' : 'meta'}(…).`,
    definitionType: 'tool' as const,
    definitionName,
  }));
}

/** True when a JSON Schema node's own keywords admit no value at all. */
function isUnsatisfiableNode(node: Record<string, unknown>): boolean {
  if (Array.isArray(node.enum) && node.enum.length === 0) return true;
  if (Array.isArray(node.anyOf) && node.anyOf.length === 0) return true;
  if (Array.isArray(node.oneOf) && node.oneOf.length === 0) return true;
  if (Array.isArray(node.type) && node.type.length === 0) return true;
  // `not: {}` / `not: true` negates the always-true schema.
  if (node.not === true) return true;
  if (
    typeof node.not === 'object' &&
    node.not !== null &&
    !Array.isArray(node.not) &&
    Object.keys(node.not).length === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Walks the emitted JSON Schema collecting the path of every unsatisfiable node.
 * Never descends into `not` — an unsatisfiable subschema *there* makes the parent
 * match everything, the opposite finding. `seen` breaks `$ref` cycles from
 * recursive schemas.
 */
function collectUnsatisfiablePaths(
  node: unknown,
  path: string,
  out: string[],
  seen: Set<object>,
): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  if (seen.has(node)) return;
  seen.add(node);

  const n = node as Record<string, unknown>;
  if (isUnsatisfiableNode(n)) {
    out.push(path);
    return;
  }

  const properties = n.properties;
  if (properties && typeof properties === 'object') {
    for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
      collectUnsatisfiablePaths(child, `${path}.${key}`, out, seen);
    }
  }

  collectUnsatisfiablePaths(n.items, `${path}[]`, out, seen);
  collectUnsatisfiablePaths(n.additionalProperties, `${path}.<key>`, out, seen);

  for (const [i, item] of (Array.isArray(n.prefixItems) ? n.prefixItems : []).entries()) {
    collectUnsatisfiablePaths(item, `${path}[${i}]`, out, seen);
  }

  for (const keyword of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = n[keyword];
    if (!Array.isArray(branches)) continue;
    for (const [i, branch] of branches.entries()) {
      collectUnsatisfiablePaths(branch, `${path}|${i}`, out, seen);
    }
  }

  for (const keyword of ['$defs', 'definitions'] as const) {
    const defs = n[keyword];
    if (!defs || typeof defs !== 'object') continue;
    for (const [key, def] of Object.entries(defs as Record<string, unknown>)) {
      collectUnsatisfiablePaths(def, `${path}.$defs.${key}`, out, seen);
    }
  }
}

/**
 * True for either root a definition may declare: a `z.object()` or a
 * `z.discriminatedUnion()` of object variants.
 *
 * The per-node rules below evaluate the emitted JSON Schema, and both walkers
 * already descend `oneOf`, so a union root needs no traversal of its own — only
 * for the root gate to let it through. Whether a union root is *allowed* on a
 * given field is `checkIsZodObject`'s call, made once per field; a rule that
 * runs after it should not re-litigate the decision by skipping the schema.
 */
function isSchemaRoot(value: unknown): boolean {
  return isZodObjectSchema(value) || isDiscriminatedUnionSchema(value);
}

/** Reads a ZodObject's raw shape from `.shape`, or `_zod.def.shape` on a partial object. */
export function objectShape(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object') return;
  const shape = (schema as { shape?: Record<string, unknown> }).shape ?? zodDef(schema)?.shape;
  return shape && typeof shape === 'object' ? shape : undefined;
}

/** Reads the top-level field names of a ZodObject. */
export function objectShapeKeys(schema: unknown): string[] {
  const shape = objectShape(schema);
  return shape ? Object.keys(shape) : [];
}

/**
 * Checks whether a Zod schema (possibly wrapped in optional/nullable/default)
 * has a `.describe()` set at any level.
 */
function hasDescription(field: unknown): boolean {
  if (!field || typeof field !== 'object') return false;
  const f = field as { description?: string; _zod?: { def?: { innerType?: unknown } } };

  // Direct description on this schema
  if (typeof f.description === 'string' && f.description.length > 0) return true;

  // Walk through wrappers (optional, nullable, default, etc.)
  const inner = f._zod?.def?.innerType;
  if (inner) return hasDescription(inner);

  return false;
}
