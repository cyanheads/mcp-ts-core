/**
 * @fileoverview Format-parity lint rule. Verifies that every field in a tool's
 * `output` schema is actually rendered by its `format()` function.
 *
 * Different MCP clients forward different surfaces to the model: some (e.g.,
 * Claude Code) read `structuredContent` from `output`, others (e.g., Claude
 * Desktop) read `content[]` from `format()`. For every client to see the same
 * picture, both surfaces must be content-complete — `format()` is the
 * markdown-rendered twin of `structuredContent`, not a separate payload.
 * A field that exists in `output` but is never rendered by `format()` is
 * invisible to `content[]`-only clients, silently diverging the two surfaces.
 *
 * Approach: sentinel injection.
 *   1. Walk the output schema and build synthetic values where every leaf is a
 *      uniquely identifiable sentinel (distinctive alphanumeric string, large
 *      number, or — where the schema dictates the value — a boolean/enum member/
 *      literal, which falls back to key-name matching). Sibling fields share
 *      samples and a union adds one per branch (see `sampleCount`); together
 *      the samples reach every branch of every union at any depth.
 *   2. Invoke `def.format()` on each sample and concatenate `content[].text`.
 *   3. For each leaf path, verify either the sentinel value or the field's key
 *      name appears in the rendered text. Schema-dictated sentinels must appear
 *      as a delimited token, since a short member like `full` collides with
 *      incidental output.
 *   4. Emit one error per missing path, and one warning per subtree the depth
 *      guard could not reach.
 *
 * Deterministic, dependency-free. Runs inside `validateDefinitions()` alongside
 * every other lint rule — picked up automatically by `bun run lint:mcp` and
 * `bun run devcheck`. `createApp()` never runs it.
 *
 * @module src/linter/rules/format-parity-rules
 */

import { zodDef } from '@/mcp-server/tools/utils/schemaShape.js';
import type { LintDiagnostic } from '../types.js';

/** A single terminal leaf in the output schema and how to verify it's rendered. */
interface SentinelLeaf {
  /** Trailing key segment (no array notation) for fallback key-name matching. */
  keyName: string;
  /**
   * 'strict'     — sentinel is distinctive (string / number / untyped `any` or
   *                `unknown`); pass iff it appears anywhere in the rendered text.
   * 'permissive' — sentinel is a value the schema itself constrains (boolean /
   *                enum member / literal), so it can collide with incidental
   *                output. Matched as a delimited token rather than a bare
   *                substring, and the key name is accepted as a fallback (whole
   *                word, case insensitive, or a camelCase segment of length >= 3).
   */
  matchStrategy: 'strict' | 'permissive';
  /** Human-readable path like `articles[].journalInfo.issn` for error messages. */
  path: string;
  /** Injected sentinel value. */
  sentinel: unknown;
}

/**
 * One synthetic sample under construction: the leaves it places, in walk order,
 * and the counters that mint its string and number sentinels. Sentinels only
 * need to be unique within the sample `format()` renders, so each sample counts
 * from zero.
 */
interface SampleState {
  leaves: SentinelLeaf[];
  numberIndex: number;
  stringIndex: number;
}

/** A built synthetic sample: the value handed to `format()` and the leaves it carries. */
interface SyntheticSample {
  leaves: SentinelLeaf[];
  value: unknown;
}

/**
 * Walk-wide state shared by every sample. `counts` memoizes `sampleCount` per
 * schema node and depth. `truncatedPaths` collects every schema path the depth
 * guard declined to descend into, so the bail surfaces as "not evaluated"
 * instead of degrading into an indistinguishable resolved-to-nothing state.
 */
interface WalkContext {
  counts: Map<unknown, Map<number, number>>;
  truncatedPaths: Set<string>;
}

/**
 * Maximum schema nesting the sentinel walk descends. The bound exists because a
 * self-referential shape (Zod 4 recursive objects use getters) would otherwise
 * recurse forever. Anything past it is reported via `format-parity-depth-limit`
 * rather than passed.
 */
const MAX_WALK_DEPTH = 8;

/** Zod 4 stores the type discriminator at `_zod.def.type`. */
function zodTypeOf(schema: unknown): string {
  return zodDef(schema)?.type ?? '';
}

/**
 * Strips Optional/Nullable/Default wrappers so we can always populate the field.
 * Parity cares about "does format render this when present", so wrappers are transparent.
 */
function unwrapSchema(schema: unknown): unknown {
  let current = schema;
  for (let i = 0; i < 10; i++) {
    const type = zodTypeOf(current);
    if (type !== 'optional' && type !== 'nullable' && type !== 'default') return current;
    const inner = zodDef(current)?.innerType;
    if (!inner) return current;
    current = inner;
  }
  return current;
}

/**
 * Sentinel for string leaves — alphanumeric by construction.
 *
 * `content[]` is markdown carrying upstream text the server does not control, so
 * a correct `format()` escapes its values at the render boundary. An
 * underscore-delimited probe does not survive that: `\_\_MCP\_PARITY…` is a
 * correct escape of the sentinel and would read as an unrendered field. An
 * alphanumeric run is inert under markdown escaping, HTML escaping, and URL
 * encoding alike, so the matcher needs no branch per escaping convention.
 *
 * `index` is the leaf's position among its sample's string leaves, and `Z`
 * closes it. The prefix holds no digit and no `Z`, so one sentinel can only
 * occur inside another when the two indexes match: `MCPPARITY1Z` is not in
 * `MCPPARITY12Z`. A field therefore passes only when its own sentinel renders.
 * A path-derived sentinel could not promise that — `name`'s was a prefix of
 * `nameFull`'s.
 */
function stringSentinel(index: number): string {
  return `MCPPARITY${index}Z`;
}

/** Appends `leaf` to the sample and returns its sentinel as the synthetic value. */
function placeLeaf(state: SampleState, leaf: SentinelLeaf): unknown {
  state.leaves.push(leaf);
  return leaf.sentinel;
}

/**
 * How many samples it takes to reach every union branch under `schema`: 1 for a
 * leaf, the element's count for an array or record, the sum of branch counts for
 * a union, the largest child count for an object or tuple, and 1 past
 * `MAX_WALK_DEPTH`. Memoized per node and depth, since `buildSample` asks again
 * at every object and tuple, and the depth guard can cut one occurrence of a
 * shared node short and not another.
 */
function sampleCount(schema: unknown, ctx: WalkContext, depth: number): number {
  if (depth > MAX_WALK_DEPTH) return 1;
  const node = unwrapSchema(schema);
  const byDepth = ctx.counts.get(node) ?? new Map<number, number>();
  const memo = byDepth.get(depth);
  if (memo !== undefined) return memo;

  const n = node as Record<string, unknown>;
  const childDepth = depth + 1;
  const largest = (children: unknown[]) =>
    children.reduce<number>((max, child) => Math.max(max, sampleCount(child, ctx, childDepth)), 1);
  let count = 1;
  switch (zodTypeOf(node)) {
    case 'array':
      count = sampleCount(getDefElement(n), ctx, childDepth);
      break;
    case 'object':
      count = largest(Object.values(getShape(n)));
      break;
    case 'union':
    case 'discriminated_union': {
      const options = getDefOptions(n) ?? [];
      if (options.length > 0) {
        count = options.reduce<number>(
          (sum, option) => sum + sampleCount(option, ctx, childDepth),
          0,
        );
      }
      break;
    }
    case 'record': {
      const valueSchema = getDefValueType(n);
      if (valueSchema) count = sampleCount(valueSchema, ctx, childDepth);
      break;
    }
    case 'tuple': {
      const items = getDefItems(n);
      if (Array.isArray(items)) count = largest(items);
      break;
    }
  }

  byDepth.set(depth, count);
  ctx.counts.set(node, byDepth);
  return count;
}

/**
 * Builds sample `i` (`0 <= i < sampleCount`) of `schema`, placing every leaf it
 * reaches into `state`. An object or tuple gives each child its sample
 * `i mod count(child)`; a union hands `i` to the branch whose range of indexes
 * holds it. So every node receives every index below its own count, and the
 * samples together reach every branch of every union at any depth.
 */
function buildSample(
  schema: unknown,
  i: number,
  path: string,
  keyName: string,
  state: SampleState,
  ctx: WalkContext,
  depth = 0,
): unknown {
  if (depth > MAX_WALK_DEPTH) {
    ctx.truncatedPaths.add(path || keyName || '<root>');
    return null;
  }

  const node = unwrapSchema(schema);
  const n = node as Record<string, unknown>;
  const childDepth = depth + 1;

  switch (zodTypeOf(node)) {
    // An untyped value reaches content[] however format() renders it
    // (`JSON.stringify`, `String()`), so it takes a string sentinel like a
    // string leaf — a null sample could only ever pass on its key name.
    case 'any':
    case 'unknown':
    case 'string': {
      const sentinel = stringSentinel(state.stringIndex++);
      return placeLeaf(state, { path, keyName, sentinel, matchStrategy: 'strict' });
    }
    case 'number':
    case 'int':
    case 'bigint': {
      const sentinel = 900_000_001 + state.numberIndex++;
      return placeLeaf(state, { path, keyName, sentinel, matchStrategy: 'strict' });
    }
    case 'boolean':
      return placeLeaf(state, { path, keyName, sentinel: true, matchStrategy: 'permissive' });
    case 'enum': {
      // Zod 4 exposes options as array on the schema itself.
      const options = (n.options as unknown[] | undefined) ?? getDefOptions(n);
      const value = Array.isArray(options) && options.length > 0 ? options[0] : '';
      return placeLeaf(state, { path, keyName, sentinel: value, matchStrategy: 'permissive' });
    }
    case 'literal': {
      // Read the def, never the instance getter: Zod 4's `.value` throws on a
      // multi-value literal (`z.literal([1, 2, 3])`, the idiomatic way to
      // advertise a closed non-string set as one schema node), and the instance
      // `.values` is a Set, so an index read on it yields undefined. `_zod.def.values`
      // is a plain array for single- and multi-value literals alike.
      const value = getDefValue(n);
      return placeLeaf(state, { path, keyName, sentinel: value, matchStrategy: 'permissive' });
    }
    case 'array':
      return [buildSample(getDefElement(n), i, `${path}[]`, keyName, state, ctx, childDepth)];
    case 'object':
      return Object.fromEntries(
        Object.entries(getShape(n)).map(([key, child]) => [
          key,
          buildSample(
            child,
            i % sampleCount(child, ctx, childDepth),
            path ? `${path}.${key}` : key,
            key,
            state,
            ctx,
            childDepth,
          ),
        ]),
      );
    case 'union':
    case 'discriminated_union': {
      const options = getDefOptions(n) ?? [];
      if (options.length === 0) return null;
      // Each branch owns the next `count(branch)` indexes; the last takes the rest.
      let rest = i;
      for (const option of options.slice(0, -1)) {
        const count = sampleCount(option, ctx, childDepth);
        if (rest < count) return buildSample(option, rest, path, keyName, state, ctx, childDepth);
        rest -= count;
      }
      return buildSample(options.at(-1), rest, path, keyName, state, ctx, childDepth);
    }
    case 'record': {
      const valueSchema = getDefValueType(n);
      if (!valueSchema) return {};
      return {
        parity_key: buildSample(valueSchema, i, `${path}.<key>`, keyName, state, ctx, childDepth),
      };
    }
    case 'tuple': {
      const items = getDefItems(n);
      if (!Array.isArray(items)) return [];
      return items.map((item, k) =>
        buildSample(
          item,
          i % sampleCount(item, ctx, childDepth),
          `${path}[${k}]`,
          keyName,
          state,
          ctx,
          childDepth,
        ),
      );
    }
    default:
      // Unknown/unsupported type — emit leaf with permissive fallback so the
      // rule still asks "did format render this field's key somehow?"
      return placeLeaf(state, { path, keyName, sentinel: null, matchStrategy: 'permissive' });
  }
}

/**
 * Builds the `sampleCount(output)` synthetic samples `format()` is checked
 * against. Together they reach every branch of every union in the schema.
 */
function buildSamples(output: unknown, ctx: WalkContext): SyntheticSample[] {
  return Array.from({ length: sampleCount(output, ctx, 0) }, (_, i) => {
    const state: SampleState = { leaves: [], numberIndex: 0, stringIndex: 0 };
    const value = buildSample(output, i, '', '', state, ctx);
    return { value, leaves: state.leaves };
  });
}

function getDefOptions(node: Record<string, unknown>): unknown[] | undefined {
  const def = zodDef(node);
  if (Array.isArray(def?.options)) return def.options;
  // Zod 4 enum stores values in `entries` as { label: value }
  const entries = def?.entries;
  if (entries && typeof entries === 'object') return Object.values(entries);
  return;
}

/** A literal's first value; Zod 4 stores literals as a `values` list. */
function getDefValue(node: Record<string, unknown>): unknown {
  const values = zodDef(node)?.values;
  return Array.isArray(values) && values.length > 0 ? values[0] : '';
}

function getDefElement(node: Record<string, unknown>): unknown {
  return (node.element as unknown) ?? zodDef(node)?.element;
}

/** An object's field schemas; an object node without a shape has no fields. */
function getShape(node: Record<string, unknown>): Record<string, unknown> {
  return (node.shape as Record<string, unknown> | undefined) ?? {};
}

function getDefValueType(node: Record<string, unknown>): unknown {
  return (node.valueType as unknown) ?? zodDef(node)?.valueType;
}

function getDefItems(node: Record<string, unknown>): unknown[] | undefined {
  return zodDef(node)?.items;
}

// ---------------------------------------------------------------------------
// Rendering + matching
// ---------------------------------------------------------------------------

/**
 * Collects every string/number/boolean value reachable inside `content[]` so
 * the sentinel check works for any ContentBlock variant — text, image, audio,
 * resource — not just text. Image/audio blocks render sentinels inside
 * `data`/`mimeType`; resource blocks inside `uri`/`text`/`blob`.
 */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) collectPrimitives(block, parts);
  return parts.join('\n');
}

function collectPrimitives(value: unknown, out: string[]): void {
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectPrimitives(v, out);
    return;
  }
  if (t === 'object') {
    for (const v of Object.values(value as object)) collectPrimitives(v, out);
  }
}

/**
 * Common digit-group separators across locales, plus underscore (template-literal
 * style). Used both inside the `THOUSANDS_GROUP_PATTERN` character class and as
 * the post-match strip pattern that collapses separators within an identified
 * thousands-group run:
 *   - `,`          — en-US, hi-IN, others
 *   - `.`          — de-DE, tr-TR, pt-BR, nl-NL, id-ID, es-ES
 *   - `'` `’`      — de-CH (apostrophe or right single quote)
 *   - ` ` variants — fr-FR, sv-SE (space, no-break, narrow no-break, thin)
 *   - `٬`          — Arabic thousands separator (U+066C)
 *   - `_`          — not a locale separator, but some template literals use it
 */
const DIGIT_SEPARATOR_PATTERN = /[,._'    ’٬]/g;

/**
 * Matches a thousands-group run: 1-3 leading digits followed by one or more
 * groups of `(separator + exactly 3 digits)`. Context-aware — only collapses
 * separators flanked by the canonical digit-grouping shape, leaving decimal marks
 * and other non-grouping uses of `,` / `.` intact.
 *
 * Why context-aware: a global strip of `,` and `.` collapses both thousands
 * separators (`900,000,001`) and decimal marks (`90,000,000.1` from a lossy
 * `value / 10` transform) into the same digit run, falsely matching the sentinel.
 * Restricting collapse to the `\d{1,3}(SEP\d{3})+` shape preserves locale support
 * while rejecting digit-shift transforms — `90,000,000.1` collapses only the
 * leading group to `90000000.1`, which does not contain `900000001`.
 *
 * Compact (`1.5K`), scientific (`9e8`), and other lossy transforms still fail —
 * their digit sequences don't contain the sentinel's digits in order.
 *
 * Known weakness: non-standard thousands groupings — Indian lakh/crore
 * (`90,00,00,001` — groups of 2 after the initial 3) — don't fit the `\d{3}`
 * shape and won't be normalized. `hi-IN` `toLocaleString` output therefore fails
 * parity. Acceptable tradeoff: mainstream locales are preserved and lossy
 * transforms are correctly rejected.
 */
const THOUSANDS_GROUP_PATTERN = /\b\d{1,3}(?:[,._'    ’٬]\d{3})+\b/g;

function normalizeDigitGroups(text: string): string {
  return text.replace(THOUSANDS_GROUP_PATTERN, (match) =>
    match.replace(DIGIT_SEPARATOR_PATTERN, ''),
  );
}

/**
 * How a sentinel is looked for in the rendered text.
 *   'substring' — anywhere. Safe for the distinctive string/number sentinels the
 *                 walker mints, which cannot occur by accident.
 *   'delimited' — only as a standalone token, i.e. not flanked by another
 *                 alphanumeric or `_`. Required for values the schema dictates
 *                 (enum members, literals, booleans): a short natural-word member
 *                 like `full` or `all` otherwise matches incidental output —
 *                 including the rendered text of a *sibling* leaf's sentinel —
 *                 and an unrendered field reads as present.
 */
type MatchMode = 'substring' | 'delimited';

function occursIn(value: string, text: string, mode: MatchMode): boolean {
  if (mode === 'substring') return text.includes(value);
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(value)}(?![A-Za-z0-9_])`).test(text);
}

function sentinelAppears(sentinel: unknown, text: string, mode: MatchMode): boolean {
  if (sentinel === null || sentinel === undefined) return false;
  const asString = typeof sentinel === 'string' ? sentinel : String(sentinel);
  if (asString.length === 0) return false;
  if (occursIn(asString, text, mode)) return true;
  // Numeric sentinels may be rendered with locale-aware digit-group separators —
  // collapse separators only inside well-formed thousands-group runs and retry.
  // Context-aware matching avoids false positives from decimal marks (e.g. a
  // `total / 10` lossy transform rendered as `90,000,000.1` would otherwise
  // collapse to `900000001` and falsely satisfy the sentinel match).
  if (typeof sentinel === 'number' || typeof sentinel === 'bigint') {
    return occursIn(asString, normalizeDigitGroups(text), mode);
  }
  return false;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive whole-word match. Returns false for keys shorter than 3. */
function wholeWordMatch(word: string, text: string): boolean {
  if (word.length < 3) return false;
  return new RegExp(`\\b${escapeRegex(word)}\\b`, 'i').test(text);
}

/** Splits camelCase/snake_case into lowercase segments. */
function splitKey(key: string): string[] {
  return key
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .split(/[_-]/)
    .map((s) => s.toLowerCase())
    .filter(Boolean);
}

function keyNameAppears(keyName: string, text: string): boolean {
  if (!keyName) return false;
  if (wholeWordMatch(keyName, text)) return true;
  for (const segment of splitKey(keyName)) {
    if (wholeWordMatch(segment, text)) return true;
  }
  return false;
}

function leafIsRendered(leaf: SentinelLeaf, text: string): boolean {
  const mode: MatchMode = leaf.matchStrategy === 'permissive' ? 'delimited' : 'substring';
  if (sentinelAppears(leaf.sentinel, text, mode)) return true;
  if (leaf.matchStrategy === 'permissive') {
    return keyNameAppears(leaf.keyName, text);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Public rule
// ---------------------------------------------------------------------------

/**
 * Verifies that `def.format()` renders every field present in `def.output`.
 *
 * Preconditions (caller must check): `def.output` is a valid ZodObject and
 * `def.format` is a function. Skipped entirely otherwise — the default
 * JSON-stringify fallback renders everything by construction.
 */
export function lintFormatParity(def: unknown, displayName: string): LintDiagnostic[] {
  const d = def as Record<string, unknown>;
  const output = d.output;
  const format = d.format;

  if (zodTypeOf(output) !== 'object') return [];
  if (typeof format !== 'function') return [];

  // Build synthetic samples. Together they reach every union branch, so
  // list/detail variants are checked against their own formatter path.
  const walkContext: WalkContext = { counts: new Map(), truncatedPaths: new Set() };
  let samples: SyntheticSample[];
  try {
    samples = buildSamples(output, walkContext);
  } catch (err) {
    return [
      {
        rule: 'format-parity-walk-failed',
        severity: 'warning',
        message:
          `Tool '${displayName}' output schema could not be walked to build a synthetic ` +
          `sample (${err instanceof Error ? err.message : String(err)}). ` +
          'Format parity could not be verified.',
        definitionType: 'tool',
        definitionName: displayName,
      },
    ];
  }

  // Paths the depth guard refused to descend into are unknowns, not passes —
  // report them so the coverage gap is visible instead of reading as enforcement.
  const depthDiagnostics: LintDiagnostic[] = [...walkContext.truncatedPaths].map((path) => ({
    rule: 'format-parity-depth-limit',
    severity: 'warning',
    message:
      `Tool '${displayName}' output field '${path}' is nested deeper than the format-parity ` +
      `walker's depth limit (${MAX_WALK_DEPTH}), so it and anything under it were NOT evaluated. ` +
      'Parity for that subtree is unknown, not verified.\n' +
      'Fix: flatten the output shape so the field sits within the limit, or verify by hand that ' +
      'format() renders it.',
    definitionType: 'tool',
    definitionName: displayName,
  }));

  if (samples.every((sample) => sample.leaves.length === 0)) return depthDiagnostics;

  // Run format() and verify each leaf for every sample.
  const diagnosticsByPath = new Map<string, LintDiagnostic>();
  for (const sample of samples) {
    let rendered: string;
    try {
      const result = (format as (r: unknown) => unknown)(sample.value);
      rendered = extractText(result);
    } catch (err) {
      return [
        {
          rule: 'format-parity-threw',
          severity: 'warning',
          message:
            `Tool '${displayName}' format() threw on a synthetic sample ` +
            `(${err instanceof Error ? err.message : String(err)}). ` +
            'format() should be total — render any valid value of the output schema.',
          definitionType: 'tool',
          definitionName: displayName,
        },
      ];
    }

    for (const leaf of sample.leaves) {
      if (leafIsRendered(leaf, rendered)) continue;
      const displayPath = leaf.path || leaf.keyName || '<root>';
      if (diagnosticsByPath.has(displayPath)) continue;
      diagnosticsByPath.set(displayPath, {
        rule: 'format-parity',
        severity: 'error',
        message:
          `Tool '${displayName}' format() does not render output field '${displayPath}'.\n` +
          'Different MCP clients forward different surfaces to the model — both must be content-complete:\n' +
          '  • structuredContent (from `output`)   — forwarded by clients like Claude Code\n' +
          '  • content[] (from `format()`)         — forwarded by clients like Claude Desktop\n' +
          'format() is the markdown-rendered twin of structuredContent, not a separate payload. Parity failure means one set of clients sees less than another.\n' +
          'Primary fix: render the field in format(). For list/detail variants, declare one flat z.object with a `kind` discriminator and optional arms — tool() rejects a z.discriminatedUnion output — and render each arm on presence with independent if-blocks, never else-if, since the synthetic sample populates every arm at once.\n' +
          'Escape hatch: if the output schema was over-typed for a genuinely dynamic upstream API, relax it (z.object({}).passthrough()) rather than maintaining aspirational typing — passthrough still flows data to structuredContent without declaring each field.',
        definitionType: 'tool',
        definitionName: displayName,
      });
    }
  }
  return [...depthDiagnostics, ...diagnosticsByPath.values()];
}
