/**
 * @fileoverview Lint rules for the `enrichment` block on tool definitions.
 * Validates the block's shape, guards against `output`-key collisions (which
 * `output.extend(enrichment)` would silently override), requires a markdown
 * renderer for non-scalar fields that would otherwise JSON-blob in the content[]
 * trailer, validates the `enrichmentTrailer` config, and — when no block is
 * declared — nudges meta-looking `output` fields toward enrichment.
 *
 * Every check here is a static shape check on the declaration, not a
 * handler-source scan: enrichment is populated via `ctx.enrich(...)`, which is
 * callable from the service layer and therefore invisible to a handler-body
 * scan. "Declared but never populated" is caught at runtime instead — a required
 * enrichment field that goes unpopulated fails the effective-output parse.
 * @module src/linter/rules/enrichment-rules
 */

import { inputVariants } from '@/mcp-server/tools/utils/schemaShape.js';
import type { LintDefinitionType, LintDiagnostic } from '../types.js';
import { isDefinitionObject } from './definition-rules.js';
import { getCoreDefType, objectShape, objectShapeKeys, unwrapWrappers } from './schema-rules.js';

/** Cap-like names that carry no `max`/`limit` morpheme and must be listed outright. */
const CAP_FIELD_EXACT: ReadonlySet<string> = new Set(['limit', 'per_page', 'page_size']);

/**
 * Nouns that name a generic result container whatever the array is called, so a
 * `max_<noun>` built on one of them caps the list even when nothing in `output`
 * carries the same name — `maxRecords` against an `articles` array. Stored
 * singular; the counted noun is singularized before the lookup, so the plural
 * spellings (`results`, `records`, `items`, `rows`, `hits`, `entries`,
 * `matches`, `docs`) resolve here too.
 */
const RESULT_CONTAINER_NOUNS: ReadonlySet<string> = new Set([
  'count',
  'doc',
  'entry',
  'hit',
  'item',
  'match',
  'page',
  'record',
  'result',
  'row',
]);

/** camelCase → snake_case, lowercased, so `maxRecords` and `max_records` are one case. */
function snakeCase(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Singularizes on a bounded suffix set — `articles` → `article`, `studies` →
 * `study`, `matches` → `match`. Not a general English pluralizer: it only has to
 * make an input's counted noun and an output array's name meet in the middle.
 */
function singularize(noun: string): string {
  if (noun.endsWith('ies')) return `${noun.slice(0, -3)}y`;
  if (/(?:s|x|ch|sh)es$/.test(noun)) return noun.slice(0, -2);
  if (noun.endsWith('s') && !noun.endsWith('ss')) return noun.slice(0, -1);
  return noun;
}

/**
 * The noun a `max_*` field counts: the name minus the `max_` prefix, minus a
 * trailing `_count` (`max_result_count` → `result`), reduced to its last
 * underscore segment and singularized.
 */
function countedNoun(key: string): string {
  const stem = snakeCase(key)
    .replace(/^max_/, '')
    .replace(/_count$/, '');
  return singularize(stem.split('_').pop() ?? stem);
}

/**
 * True for a depth-0 input field name that is cap-*shaped*.
 *
 * Matched by shape, not by an enumeration: an allowlist turns every new cap noun
 * (`maxRecords`, `maxRows`, `resultLimit`) into a silent gap where the rule never
 * runs at all, which is the same defect class the rule exists to catch.
 *
 *   - `limit`, and any `<noun>_limit` / `<noun>Limit`
 *   - any `max_<noun>` / `max<Noun>`
 *   - the page-size idioms `per_page`/`perPage` and `page_size`/`pageSize`
 *
 * Deliberately NOT matched: bare `count`, `size`, `n`, `rows`, `records`, and
 * words that merely start with the letters (`maximum`).
 *
 * Shape alone cannot separate a cap on *how many* from an upper bound on a
 * *value* or a budget on work done, so the `max_` arm is narrowed further by
 * `capsTheList`.
 */
function isCapFieldName(key: string): boolean {
  const normalized = snakeCase(key);
  return (
    CAP_FIELD_EXACT.has(normalized) ||
    normalized.startsWith('max_') ||
    normalized.endsWith('_limit')
  );
}

/**
 * True when a cap-shaped input field plausibly caps the returned list.
 *
 * `limit` / `<noun>_limit` / the page-size idioms say what they bound in the
 * name itself and always qualify. `max_<noun>` does not: the same spelling
 * carries value bounds (`max_depth_km`, `maxLat`, `max_date`) and budgets on
 * secondary work (`max_court_lookups`, `maxCharacters`), none of which slice the
 * array. So the counted noun has to name something the tool returns — a depth-0
 * array in `output`, or a generic result container.
 *
 * Accepted false negative: a domain cap naming neither, `max_studies` against a
 * `documents` array, goes silent. Nothing in the declaration separates it from a
 * value bound, and `truncationAllowlist` only suppresses — it cannot re-enable.
 */
function capsTheList(key: string, arrayNouns: ReadonlySet<string>): boolean {
  if (!snakeCase(key).startsWith('max_')) return true;
  const noun = countedNoun(key);
  return RESULT_CONTAINER_NOUNS.has(noun) || arrayNouns.has(noun);
}

/**
 * Output field names that almost always indicate agent-facing context rather
 * than domain payload. Kept deliberately tiny to avoid false positives —
 * `totalCount`, for instance, is legitimate domain data in many tools and is NOT
 * listed. Compared case-insensitively.
 */
const META_FIELD_HINTS: ReadonlySet<string> = new Set(['notice', 'effectivequery', 'queryecho']);

/** Heuristic: a value is a Zod schema if it carries the Zod 4 `_zod` marker. */
function isZodSchema(value: unknown): boolean {
  return !!value && typeof value === 'object' && '_zod' in value;
}

/**
 * Core Zod types whose runtime value is a JS object/array (`typeof === 'object'`),
 * which `JSON.stringify` into a one-line blob in the content[] enrichment trailer
 * unless the author supplies an `enrichmentTrailer.render`.
 */
const NON_SCALAR_CORE_TYPES: ReadonlySet<string> = new Set([
  'object',
  'array',
  'tuple',
  'record',
  'map',
  'set',
]);

/** True when the field's core (unwrapped) Zod type renders as a JSON blob in the trailer. */
function isNonScalarSchema(schema: unknown): boolean {
  const type = getCoreDefType(schema);
  return type !== undefined && NON_SCALAR_CORE_TYPES.has(type);
}

/**
 * True when the field is the recognized `delta` shape — a `z.object({ before, after })`
 * populated via `ctx.enrich.delta()`, which renders natively as "key: before → after".
 * Exempt from the non-scalar renderer requirement.
 */
function isDeltaShape(schema: unknown): boolean {
  const core = unwrapWrappers(schema);
  if (getCoreDefType(core) !== 'object') return false;
  const keys = objectShapeKeys(core);
  return keys.length === 2 && keys.includes('before') && keys.includes('after');
}

/**
 * Validates the `enrichment` block and its `enrichmentTrailer` config on a tool
 * definition.
 *
 * When `enrichment` is declared:
 *   - it must be an object mapping field names to Zod schemas (a `ZodRawShape`)
 *   - each field value must be a Zod schema
 *   - keys must be disjoint from `output` keys (`.extend` silently overrides
 *     collisions — this one is an error)
 *   - a non-scalar (object/array) field must declare an `enrichmentTrailer.render`
 *     (or be the `delta` shape) so it renders as markdown, not a JSON blob, in
 *     `content[]`
 *   - `enrichmentTrailer` keys must reference declared enrichment fields
 *
 * When `enrichment` is absent: emits an advisory nudge for any `output` field
 * whose name strongly signals agent-facing context (e.g. `notice`,
 * `effectiveQuery`) that would be better expressed as enrichment — except a
 * `notice` beside an outline-on-overflow `sections` array — and errors if an
 * `enrichmentTrailer` is declared with no block to attach to.
 */
export function lintEnrichmentContract(
  def: { enrichment?: unknown; output?: unknown; enrichmentTrailer?: unknown } | null | undefined,
  definitionType: LintDefinitionType,
  definitionName: string,
): LintDiagnostic[] {
  if (!isDefinitionObject(def)) return [];
  const diagnostics: LintDiagnostic[] = [];
  const outputKeys = objectShapeKeys(def.output);

  if (def.enrichment === undefined) {
    if (def.enrichmentTrailer !== undefined) {
      diagnostics.push({
        rule: 'enrichment-trailer-orphan',
        severity: 'error',
        message:
          `${definitionType} '${definitionName}' declares 'enrichmentTrailer' without an 'enrichment' ` +
          'block. Trailer config only renders enrichment fields — add the block or drop the config.',
        definitionType,
        definitionName,
      });
    }
    // An output carrying the outline-on-overflow arm (a `sections` array) owns its
    // `notice`: the re-call instruction is main-body payload by design, and it
    // replaces the document rather than annotating it, which enrichment cannot do.
    const hasOutlineArm = getCoreDefType(objectShape(def.output)?.sections) === 'array';
    for (const key of outputKeys) {
      if (hasOutlineArm && key.toLowerCase() === 'notice') continue;
      if (META_FIELD_HINTS.has(key.toLowerCase())) {
        diagnostics.push({
          rule: 'enrichment-prefer-block',
          severity: 'warning',
          message:
            `${definitionType} '${definitionName}' output field '${key}' looks like agent-facing ` +
            'context (empty-result notice, query echo) rather than domain payload. Consider an ' +
            '`enrichment` block populated via `ctx.enrich()` — enrichment fields are advertised in ' +
            "`tools/list` and mirrored into content[] without a format() entry. (Advisory; ignore if '" +
            `${key}' is genuinely domain data.)`,
          definitionType,
          definitionName,
        });
      }
    }
    return diagnostics;
  }

  if (
    typeof def.enrichment !== 'object' ||
    def.enrichment === null ||
    Array.isArray(def.enrichment)
  ) {
    diagnostics.push({
      rule: 'enrichment-type',
      severity: 'error',
      message: `${definitionType} '${definitionName}' 'enrichment' must be an object mapping field names to Zod schemas (a ZodRawShape).`,
      definitionType,
      definitionName,
    });
    return diagnostics;
  }

  const entries = Object.entries(def.enrichment as Record<string, unknown>);

  if (entries.length === 0) {
    diagnostics.push({
      rule: 'enrichment-empty',
      severity: 'warning',
      message:
        `${definitionType} '${definitionName}' declares an empty 'enrichment: {}' block — a no-op. ` +
        'Drop the field, or declare the agent-facing fields ctx.enrich() will populate.',
      definitionType,
      definitionName,
    });
    return diagnostics;
  }

  const outputKeySet = new Set(outputKeys);
  const enrichmentKeys = new Set(entries.map(([key]) => key));
  const trailerByKey =
    def.enrichmentTrailer && typeof def.enrichmentTrailer === 'object'
      ? (def.enrichmentTrailer as Record<string, { label?: unknown; render?: unknown } | undefined>)
      : undefined;

  for (const [key, schema] of entries) {
    if (!isZodSchema(schema)) {
      diagnostics.push({
        rule: 'enrichment-field-type',
        severity: 'error',
        message: `${definitionType} '${definitionName}' enrichment field '${key}' must be a Zod schema.`,
        definitionType,
        definitionName,
      });
    }
    if (outputKeySet.has(key)) {
      diagnostics.push({
        rule: 'enrichment-output-collision',
        severity: 'error',
        message:
          `${definitionType} '${definitionName}' enrichment field '${key}' collides with an 'output' field ` +
          'of the same name. The effective output schema is output.extend(enrichment); a collision silently ' +
          'overrides the output field. Rename one so enrichment keys are disjoint from output keys.',
        definitionType,
        definitionName,
      });
    }
    // Non-scalar fields render as a one-line JSON blob in the content[] trailer
    // unless the author supplies a renderer. The `delta` shape is exempt —
    // ctx.enrich.delta() renders it natively as "key: before → after".
    if (
      isZodSchema(schema) &&
      isNonScalarSchema(schema) &&
      !isDeltaShape(schema) &&
      typeof trailerByKey?.[key]?.render !== 'function'
    ) {
      diagnostics.push({
        rule: 'enrichment-trailer-render',
        severity: 'error',
        message:
          `${definitionType} '${definitionName}' enrichment field '${key}' holds a non-scalar ` +
          '(object/array) value, which renders as a one-line JSON blob in the content[] trailer ' +
          '(structuredContent keeps the full value). Supply a markdown renderer — ' +
          `enrichmentTrailer: { ${key}: { render: (v) => ... } } — use ctx.enrich.delta() for ` +
          'before/after state, or opt into JSON explicitly with render: (v) => JSON.stringify(v).',
        definitionType,
        definitionName,
      });
    }
  }

  // Trailer config must reference declared enrichment fields (catches drift /
  // typos that the keyof-typed config rejects at compile time for TS authors).
  if (trailerByKey) {
    for (const key of Object.keys(trailerByKey)) {
      if (!enrichmentKeys.has(key)) {
        diagnostics.push({
          rule: 'enrichment-trailer-unknown-field',
          severity: 'error',
          message:
            `${definitionType} '${definitionName}' enrichmentTrailer references '${key}', which is not a ` +
            'declared enrichment field. Trailer keys must match enrichment field names.',
          definitionType,
          definitionName,
        });
      }
    }
  }

  return diagnostics;
}

/** Options for the capped-list-no-truncation rule. */
export interface TruncationOptions {
  /** Tool names exempt from the rule. `false` disables the rule entirely. */
  truncationAllowlist?: ReadonlyArray<string> | false;
}

/**
 * Warns when a tool takes a cap-like input field (`limit`, `per_page`,
 * `maxRecords`, … — see `isCapFieldName`) that plausibly caps the returned list
 * (see `capsTheList`) and returns an array output, but declares no disclosure
 * at depth 0 of `output` or as an `enrichment` key — see `isDisclosureKey`.
 *
 * The established `enrich.total()` convention (`totalCount`), a `truncated`
 * flag, and a continuation field all count as honest disclosure — the rule
 * fires only on a genuinely silent cap.
 */
export function lintCappedListTruncation(
  def:
    | { name?: unknown; input?: unknown; output?: unknown; enrichment?: unknown }
    | null
    | undefined,
  truncationOptions?: TruncationOptions,
): LintDiagnostic[] {
  if (!isDefinitionObject(def)) return [];

  // Rule disabled via knob
  if (truncationOptions?.truncationAllowlist === false) return [];

  const name = typeof def.name === 'string' ? def.name : '<unnamed>';

  // Check allowlist
  const allowlist = truncationOptions?.truncationAllowlist;
  if (Array.isArray(allowlist) && allowlist.includes(name)) return [];

  // Check input for a cap-like field. A multi-mode tool declares its arguments
  // per variant, so a cap in any branch counts — the rule asks whether the tool
  // can be capped at all, not whether every branch caps.
  const inputKeys = inputVariants(def.input).flatMap((variant) => objectShapeKeys(variant));
  const capShapedKeys = inputKeys.filter(isCapFieldName);
  if (capShapedKeys.length === 0) return [];

  // Check output for at least one array-typed field. The array names are also
  // what a `max_<noun>` cap has to correlate with to count as a list cap.
  const arrayNouns = topLevelArrayNouns(def.output);
  if (arrayNouns.size === 0) return [];

  const capKeys = capShapedKeys.filter((key) => capsTheList(key, arrayNouns));
  if (capKeys.length === 0) return [];

  if (hasTruncationDisclosure(def.enrichment, def.output)) return [];

  return [
    {
      rule: 'capped-list-no-truncation',
      severity: 'warning',
      message: `Tool '${name}' accepts a cap-like input (${capKeys.join(', ')}) and returns an array, but discloses no truncation. A silently capped list leaves the agent unaware that results were cut off. Disclose via \`ctx.enrich.truncated({ shown, cap })\` and declare \`truncated\`, \`shown\`, \`cap\` in the \`enrichment\` block; or call \`ctx.enrich.total(n)\` when the upstream total is known; or add \`truncated\` / \`totalCount\` to the \`output\` schema; or declare a continuation field set while more results remain (\`nextCursor\`, \`nextOffset\`, \`nextPageToken\`, or \`hasMore\`, camelCase or snake_case) at the \`output\` root or in the \`enrichment\` block. To suppress for this tool, add its name to \`truncationAllowlist\` in \`LintInput\` or \`MCP_LINT_TRUNCATION_ALLOWLIST\` in the environment.`,
      definitionType: 'tool',
      definitionName: name,
    },
  ];
}

/**
 * The singularized names of every depth-0 field whose core Zod type is `array`.
 * Empty means the tool returns no list at all, which is the rule's array
 * precondition; non-empty is also what a `max_<noun>` cap correlates against.
 */
function topLevelArrayNouns(schema: unknown): ReadonlySet<string> {
  const shape = objectShape(schema);
  if (!shape) return new Set();
  return new Set(
    Object.entries(shape)
      .filter(([, field]) => getCoreDefType(unwrapWrappers(field)) === 'array')
      .map(([key]) => singularize(snakeCase(key).split('_').pop() ?? key)),
  );
}

/** A truncation flag, or the count `ctx.enrich.total()` writes. Matched exactly. */
const TRUNCATION_KEYS: ReadonlySet<string> = new Set(['truncated', 'totalCount']);

/**
 * Continuation fields, compared after `snakeCase()` so `nextCursor` and
 * `next_cursor` are one case. Set while more results remain, each says the list
 * is partial and how to reach the rest. A bare `cursor` is not one: an output can
 * echo the cursor it was called with.
 */
const CONTINUATION_KEYS: ReadonlySet<string> = new Set([
  'next_cursor',
  'next_offset',
  'next_page_token',
  'has_more',
]);

/** True for a key that discloses a capped list. Reads the name only, never the type. */
function isDisclosureKey(key: string): boolean {
  return TRUNCATION_KEYS.has(key) || CONTINUATION_KEYS.has(snakeCase(key));
}

/**
 * True when the cap is already disclosed — by an `enrichment` key or a depth-0
 * `output` key. A key nested below the output root does not count.
 */
function hasTruncationDisclosure(enrichment: unknown, output: unknown): boolean {
  const enrichKeys =
    enrichment && typeof enrichment === 'object' && !Array.isArray(enrichment)
      ? Object.keys(enrichment)
      : [];
  return [...enrichKeys, ...objectShapeKeys(output)].some(isDisclosureKey);
}
