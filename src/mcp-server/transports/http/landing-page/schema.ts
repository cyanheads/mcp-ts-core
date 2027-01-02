/**
 * @fileoverview Renders a tool's JSON Schema as readable field lists: name,
 * type, constraints, default, and description per field, with nested objects in
 * disclosures. Reads the draft 2020-12 output Zod emits. A keyword it has no
 * wording for is left out; for inputs, the raw schema beside the list has it.
 *
 * @module src/mcp-server/transports/http/landing-page/schema
 */

import { html, type SafeHtml } from '@/utils/formatting/html.js';

import { joinWith, renderIdentifier, renderProse } from './text.js';

/** The JSON Schema keywords the page reads. */
export interface JsonSchema {
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  additionalProperties?: boolean | JsonSchema;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  const?: unknown;
  default?: unknown;
  description?: string;
  enum?: unknown[];
  exclusiveMaximum?: number;
  exclusiveMinimum?: number;
  format?: string;
  items?: JsonSchema;
  maxItems?: number;
  maximum?: number;
  maxLength?: number;
  minItems?: number;
  minimum?: number;
  minLength?: number;
  oneOf?: JsonSchema[];
  pattern?: string;
  prefixItems?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  propertyNames?: JsonSchema;
  required?: string[];
  type?: string | string[];
}

type Field = [name: string, schema: JsonSchema];

/** The fields an object schema declares, in order. Empty for any other schema. */
export function fieldsOf(schema: JsonSchema): Field[] {
  return Object.entries(schema.properties ?? {});
}

/** `1 field`, `3 fields`. */
export function fieldCount(schema: JsonSchema): string {
  const count = fieldsOf(schema).length;
  return `${count} ${count === 1 ? 'field' : 'fields'}`;
}

/** A longer enum reads as a count beside the field, with its values in a disclosure. */
const MAX_INLINE_ENUM = 12;
/** A longer pattern is noise in a field list. */
const MAX_INLINE_PATTERN = 40;

/** Resolves `$ref` against one root and remembers the refs already open above it. */
interface Scope {
  openRefs: ReadonlySet<string>;
  root: JsonSchema;
}

/** A schema and the scope its own `$ref`s resolve in. */
interface ScopedSchema {
  schema: JsonSchema;
  scope: Scope;
}

const rootScope = (root: JsonSchema): Scope => ({ root, openRefs: new Set() });

/**
 * Follows a local `$ref`, which Zod writes for a schema with an `id` and for a
 * recursive one. `undefined` for one already open, which is where a recursive
 * schema stops.
 */
function resolve(schema: JsonSchema, scope: Scope): ScopedSchema | undefined {
  const ref = schema.$ref;
  if (ref === undefined) return { schema, scope };
  if (scope.openRefs.has(ref)) return undefined;
  const target = ref === '#' ? scope.root : scope.root.$defs?.[ref.slice(ref.lastIndexOf('/') + 1)];
  if (!target) return undefined;
  return resolve(target, { ...scope, openRefs: new Set([...scope.openRefs, ref]) });
}

const branchesOf = (schema: JsonSchema): JsonSchema[] | undefined => schema.anyOf ?? schema.oneOf;
const isNull = (schema: JsonSchema): boolean => schema.type === 'null' || schema.const === null;

/** The schema a field's constraints live in: in a nullable field, the one branch that isn't `null`. */
function constrained(field: JsonSchema, scope: Scope): ScopedSchema | undefined {
  const resolved = resolve(field, scope);
  if (!resolved) return undefined;
  const [only, ...others] = (branchesOf(resolved.schema) ?? []).filter((branch) => !isNull(branch));
  return only && others.length === 0 ? constrained(only, resolved.scope) : resolved;
}

/** The schemas a field holds without being an object itself: list items, map keys and values, union members. */
function partsOf(schema: JsonSchema): JsonSchema[] {
  return [
    schema.items,
    schema.propertyNames,
    typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined,
    ...(schema.prefixItems ?? []),
    ...(branchesOf(schema) ?? []),
    ...(schema.allOf ?? []),
  ].filter((part) => part !== undefined);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const literal = (value: unknown): SafeHtml =>
  html`<span class="lit">${JSON.stringify(value)}</span>`;

/** A field's type in TypeScript-like notation. `compound` marks one that needs parentheses before `[]` or beside `&`. */
function describeType(schema: JsonSchema, scope: Scope): { compound: boolean; text: SafeHtml } {
  const simple = (text: string | SafeHtml) => ({ compound: false, text: html`${text}` });
  const union = (parts: readonly SafeHtml[], separator = ' | ') => {
    const unique = [...new Map(parts.map((part) => [part.value, part])).values()];
    return { compound: unique.length > 1, text: joinWith(unique, separator) };
  };
  const wrapped = ({ compound, text }: ReturnType<typeof describeType>) =>
    compound ? html`(${text})` : text;

  const resolved = resolve(schema, scope);
  if (!resolved) return simple('object');
  if (resolved.schema !== schema) return describeType(resolved.schema, resolved.scope);

  if (schema.const !== undefined) return simple(literal(schema.const));
  if (schema.enum) {
    return schema.enum.length > MAX_INLINE_ENUM ? simple('enum') : union(schema.enum.map(literal));
  }
  const branches = branchesOf(schema);
  if (branches) return union(branches.map((branch) => describeType(branch, scope).text));
  // Beside a `type`, `allOf` holds a string's patterns, not the types of an intersection.
  if (schema.allOf && !schema.type)
    return union(
      schema.allOf.map((part) => wrapped(describeType(part, scope))),
      ' & ',
    );
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => html`${type}`));
  if (schema.type === 'array') {
    if (schema.prefixItems) {
      const required = schema.minItems ?? 0;
      const members = schema.prefixItems.map((item, i) => {
        const member = describeType(item, scope);
        return i < required ? member.text : html`${wrapped(member)}?`;
      });
      if (schema.items) members.push(html`...${wrapped(describeType(schema.items, scope))}[]`);
      return simple(html`[${joinWith(members, ', ')}]`);
    }
    return simple(html`${schema.items ? wrapped(describeType(schema.items, scope)) : 'any'}[]`);
  }
  if (!schema.properties && typeof schema.additionalProperties === 'object') {
    const key = describeType(schema.propertyNames ?? { type: 'string' }, scope).text;
    const value = describeType(schema.additionalProperties, scope).text;
    return simple(html`Record&lt;${key}, ${value}&gt;`);
  }
  return simple(schema.type ?? (schema.properties ? 'object' : 'any'));
}

// ---------------------------------------------------------------------------
// Constraints
// ---------------------------------------------------------------------------

const formatNumber = (value: number): string =>
  value.toLocaleString('en-US', { maximumFractionDigits: 20 }).replace(/^-/, '−');

/** Zod bounds every `z.int()` at the safe-integer limits, which say nothing to a reader. */
const isStated = (bound: number | undefined): bound is number =>
  bound !== undefined && Math.abs(bound) < Number.MAX_SAFE_INTEGER;

function describeCount(
  min: number | undefined,
  max: number | undefined,
  unit: string,
): string | undefined {
  const units = (count: number) => (count === 1 ? unit : `${unit}s`);
  if (max !== undefined && min === max) return `exactly ${formatNumber(max)} ${units(max)}`;
  if (max !== undefined) {
    return min
      ? `${formatNumber(min)} to ${formatNumber(max)} ${units(max)}`
      : `up to ${formatNumber(max)} ${units(max)}`;
  }
  return min ? `at least ${formatNumber(min)} ${units(min)}` : undefined;
}

function describeRange(schema: JsonSchema): string | undefined {
  const { minimum: min, maximum: max, exclusiveMinimum: above, exclusiveMaximum: below } = schema;
  if (isStated(min) && isStated(max)) return `${formatNumber(min)} to ${formatNumber(max)}`;
  const bounds = [
    isStated(min) && `${formatNumber(min)} or more`,
    isStated(above) && `more than ${formatNumber(above)}`,
    isStated(max) && `up to ${formatNumber(max)}`,
    isStated(below) && `less than ${formatNumber(below)}`,
  ].filter((bound) => typeof bound === 'string');
  return bounds.length > 0 ? bounds.join(', ') : undefined;
}

/** Limits on a field's value, in words. Empty when the schema states none. */
function describeConstraints(field: JsonSchema, scope: Scope): SafeHtml[] {
  const resolved = constrained(field, scope);
  if (!resolved) return [];
  const { schema, scope: inner } = resolved;
  const limits: SafeHtml[] = [];
  const add = (text: string | undefined) => {
    if (text) limits.push(html`${text}`);
  };
  add(describeRange(schema));
  add(describeCount(schema.minLength, schema.maxLength, 'character'));
  // A tuple's type already spells out its length.
  if (!schema.prefixItems) add(describeCount(schema.minItems, schema.maxItems, 'item'));
  if (schema.items) {
    for (const limit of describeConstraints(schema.items, inner)) limits.push(html`each ${limit}`);
  }
  if (schema.format) {
    add(schema.format);
    return limits;
  }
  // Zod writes a second pattern on one string as `allOf`.
  for (const { pattern } of [schema, ...(schema.allOf ?? [])]) {
    if (pattern && pattern.length <= MAX_INLINE_PATTERN) {
      limits.push(html`matches <code>${pattern}</code>`);
    }
  }
  return limits;
}

// ---------------------------------------------------------------------------
// Nested detail
// ---------------------------------------------------------------------------

/** The values of every enum in a field that is too long for its type line. */
function longEnums(field: JsonSchema, scope: Scope): unknown[][] {
  const resolved = resolve(field, scope);
  // An object's own fields list theirs.
  if (!resolved || resolved.schema.properties) return [];
  const { schema, scope: inner } = resolved;
  if (schema.enum) return schema.enum.length > MAX_INLINE_ENUM ? [schema.enum] : [];
  return partsOf(schema).flatMap((part) => longEnums(part, inner));
}

/** Every object shape a field holds, directly or through a list, map, or union. */
function nestedObjects(field: JsonSchema, scope: Scope): ScopedSchema[] {
  const resolved = resolve(field, scope);
  if (!resolved) return [];
  if (resolved.schema.properties) return [resolved];
  return partsOf(resolved.schema).flatMap((part) => nestedObjects(part, resolved.scope));
}

/** The literal-valued fields that tell one union variant from another, e.g. `mode "by_id"`. */
function variantTags(schema: JsonSchema): SafeHtml[] {
  return fieldsOf(schema)
    .filter(([, field]) => field.const !== undefined)
    .map(([name, field]) => html`<code>${name}</code> ${literal(field.const)}`);
}

function renderNested(field: JsonSchema, scope: Scope): SafeHtml[] {
  const objects = nestedObjects(field, scope).filter(({ schema }) => fieldsOf(schema).length > 0);
  return [
    ...longEnums(field, scope).map(
      (values) =>
        html`<details class="sub"><summary>${values.length} allowed values</summary><p class="values">${joinWith(values.map(literal), ', ')}</p></details>`,
    ),
    ...objects.map(({ schema, scope: inner }) => {
      const tags = objects.length > 1 ? variantTags(schema) : [];
      const label =
        tags.length > 0 ? html`${joinWith(tags, ', ')}: ${fieldCount(schema)}` : fieldCount(schema);
      return html`<details class="sub"><summary>${label}</summary>${renderObjectFields(schema, inner)}</details>`;
    }),
  ];
}

// ---------------------------------------------------------------------------
// Field lists
// ---------------------------------------------------------------------------

/** `optional` marks a field that may be left out where no heading above it says so. */
function renderField([name, schema]: Field, scope: Scope, optional: boolean): SafeHtml {
  const limits = describeConstraints(schema, scope);
  const description = schema.description ?? resolve(schema, scope)?.schema.description;
  const fallback =
    schema.default !== undefined
      ? html`<span class="default">= ${JSON.stringify(schema.default)}</span>`
      : optional && html`<span class="default">optional</span>`;
  return html`<div class="field"><div class="field-name"><code>${renderIdentifier(name)}</code>${fallback}</div><div class="field-about"><p class="type"><span>${describeType(schema, scope).text}</span>${
    limits.length > 0 ? html` <span class="limits">${joinWith(limits, ', ')}</span>` : ''
  }</p>${description ? html`<p>${renderProse(description)}</p>` : ''}${renderNested(schema, scope)}</div></div>`;
}

const renderFieldList = (
  fields: readonly Field[],
  scope: Scope,
  isOptional = (_name: string): boolean => false,
): SafeHtml =>
  html`<div class="fields">${fields.map((field) => renderField(field, scope, isOptional(field[0])))}</div>`;

/** Every field of one object in declared order, each that may be left out marked. */
function renderObjectFields(schema: JsonSchema, scope: Scope): SafeHtml {
  const required = new Set(schema.required);
  return renderFieldList(fieldsOf(schema), scope, (name) => !required.has(name));
}

/** A root's fields as `Required` then `Optional` groups, each under a heading. */
function renderGroups(schema: JsonSchema, scope: Scope, variant?: SafeHtml): SafeHtml {
  const required = new Set(schema.required);
  const fields = fieldsOf(schema);
  const group = (label: string, members: readonly Field[]) =>
    members.length > 0
      ? html`<h5>${variant ? html`${variant}, ${label.toLowerCase()}` : label}</h5>${renderFieldList(members, scope)}`
      : '';
  return html`${group(
    'Required',
    fields.filter(([name]) => required.has(name)),
  )}${group(
    'Optional',
    fields.filter(([name]) => !required.has(name)),
  )}`;
}

/** The variants of a discriminated-union input root; `undefined` for a single object. */
export function inputVariants(input: JsonSchema | undefined): JsonSchema[] | undefined {
  if (!input?.oneOf?.length) return undefined;
  const scope = rootScope(input);
  return input.oneOf.map((variant) => resolve(variant, scope)?.schema ?? variant);
}

/** Input fields, required first; a union root lists the fields of each variant. */
export function renderInputFields(input: JsonSchema): SafeHtml {
  const scope = rootScope(input);
  const variants = inputVariants(input);
  if (variants) {
    return html`${variants.map((variant, i) => {
      const tags = variantTags(variant);
      const label = tags.length > 0 ? html`With ${joinWith(tags, ', ')}` : html`Form ${i + 1}`;
      return renderGroups(variant, scope, label);
    })}`;
  }
  return fieldsOf(input).length > 0
    ? renderGroups(input, scope)
    : html`<p class="none">Takes no inputs.</p>`;
}

/** Output fields in declared order, each that may be absent marked. */
export function renderOutputFields(output: JsonSchema): SafeHtml {
  return renderObjectFields(output, rootScope(output));
}
