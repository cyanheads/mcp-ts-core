/**
 * @fileoverview Tests for Zod schema lint rules: object-shape checks,
 * `.describe()` presence/recursion, JSON Schema serializability,
 * `x-mcp-header` designation placement, and the shared schema-introspection
 * helpers (`objectShape`, `objectShapeKeys`, `unwrapWrappers`,
 * `getCoreDefType`).
 * @module tests/unit/linter/schema-rules.test
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  checkFieldDescriptions,
  checkHeaderDesignations,
  checkIsZodObject,
  checkSchemaSatisfiable,
  checkSchemaSerializable,
  getCoreDefType,
  objectShape,
  objectShapeKeys,
  unwrapWrappers,
} from '@/linter/rules/schema-rules.js';
import { lintToolDefinition } from '@/linter/rules/tool-rules.js';
import { validateDefinitions } from '@/linter/validate.js';
import { disabledTool } from '@/mcp-server/tools/utils/disabled-tool.js';
import { headerParam } from '@/mcp-server/tools/utils/headerParam.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';

// ---------------------------------------------------------------------------
// checkIsZodObject
// ---------------------------------------------------------------------------

describe('checkIsZodObject', () => {
  it('returns null for a real ZodObject', () => {
    expect(checkIsZodObject(z.object({ a: z.string() }), 'input', 'tool', 'x')).toBeNull();
  });

  it('errors when schema is a non-object Zod type', () => {
    const diagnostic = checkIsZodObject(z.string(), 'input', 'tool', 'x');
    expect(diagnostic).toMatchObject({ rule: 'schema-is-object', severity: 'error' });
    expect(diagnostic?.message).toContain('input');
  });

  it('errors when schema is undefined', () => {
    expect(checkIsZodObject(undefined, 'output', 'tool', 'x')).toMatchObject({
      rule: 'schema-is-object',
    });
  });

  it('errors when schema is a plain object that is not a Zod schema at all', () => {
    expect(checkIsZodObject({}, 'params', 'resource', 'x')).toMatchObject({
      rule: 'schema-is-object',
    });
  });
});

// ---------------------------------------------------------------------------
// checkFieldDescriptions
// ---------------------------------------------------------------------------

describe('checkFieldDescriptions', () => {
  it('returns [] when schema is not a ZodObject', () => {
    expect(checkFieldDescriptions(z.string(), 'input', 'tool', 'x')).toEqual([]);
    expect(checkFieldDescriptions(undefined, 'input', 'tool', 'x')).toEqual([]);
  });

  it('returns [] for an object with no fields', () => {
    expect(checkFieldDescriptions(z.object({}), 'input', 'tool', 'x')).toEqual([]);
  });

  it('flags a top-level field with an empty-string describe (not just a missing one)', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().describe('') }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        rule: 'describe-on-fields',
        message: expect.stringContaining('input.q'),
      }),
    );
  });

  it('flags an optional field with no describe anywhere in the wrapper chain', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().optional() }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toContainEqual(expect.objectContaining({ rule: 'describe-on-fields' }));
  });

  it('does not flag a nullable field with describe on the inner type', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().describe('q').nullable() }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toEqual([]);
  });

  it('does not flag a readonly field with describe on the inner type', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().describe('q').readonly() }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toEqual([]);
  });

  it('does not flag a defaulted field with describe on the inner type', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().describe('q').default('x') }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toEqual([]);
  });

  it('flags a defaulted field with no describe anywhere', () => {
    const diagnostics = checkFieldDescriptions(
      z.object({ q: z.string().default('x') }),
      'input',
      'tool',
      'x',
    );
    expect(diagnostics).toContainEqual(expect.objectContaining({ rule: 'describe-on-fields' }));
  });

  it('handles a field whose unwrapped core has no _zod.def without throwing (defensive fallback)', () => {
    // A schema-shaped field whose declared type is 'object' but whose shape
    // holds a plain, non-Zod value — exercises the `if (!def) return;` guard
    // in recurseIntoCompound and the equivalent branch in hasDescription.
    const fakeShape = { weird: {} };
    const fakeObject = {
      _zod: { def: { type: 'object', shape: fakeShape } },
      shape: fakeShape,
    };
    expect(() => checkFieldDescriptions(fakeObject, 'input', 'tool', 'x')).not.toThrow();
    const diagnostics = checkFieldDescriptions(fakeObject, 'input', 'tool', 'x');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('input.weird') }),
    );
  });

  it('does not crash and still flags a non-Zod primitive masquerading as a field', () => {
    const fakeShape = { broken: 'not-a-zod-schema' };
    const fakeObject = {
      _zod: { def: { type: 'object', shape: fakeShape } },
      shape: fakeShape,
    };
    const diagnostics = checkFieldDescriptions(fakeObject, 'input', 'tool', 'x');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('input.broken') }),
    );
  });

  describe('nested objects', () => {
    it('recurses into nested object fields independently of the parent describe', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({
          filter: z
            .object({ status: z.string().describe('status'), extra: z.string() })
            .describe('filter'),
        }),
        'input',
        'tool',
        'x',
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('input.filter.extra') }),
      );
      expect(diagnostics.find((d) => d.message.includes('input.filter.status'))).toBeUndefined();
    });
  });

  describe('arrays', () => {
    it('recurses into array-of-object elements', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({ items: z.array(z.object({ id: z.string() })).describe('items') }),
        'output',
        'tool',
        'x',
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('output.items[].id') }),
      );
    });

    it('does not recurse into array-of-primitive elements', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({ tags: z.array(z.string()).describe('tags') }),
        'output',
        'tool',
        'x',
      );
      expect(diagnostics).toEqual([]);
    });

    it('recurses into array-of-array (nested compound) elements', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({ grid: z.array(z.array(z.object({ v: z.string() }))).describe('grid') }),
        'output',
        'tool',
        'x',
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('output.grid[][].v') }),
      );
    });
  });

  describe('unions', () => {
    it('skips literal variants but recurses into non-literal variants', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({
          value: z.union([z.literal('none'), z.object({ v: z.string() })]).describe('value'),
        }),
        'input',
        'tool',
        'x',
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('input.value|1.v') }),
      );
      expect(diagnostics.find((d) => d.message.includes('input.value|0'))).toBeUndefined();
    });

    it('skips a literal variant even when wrapped in optional', () => {
      const diagnostics = checkFieldDescriptions(
        z.object({
          value: z
            .union([z.literal('none').optional(), z.string().describe('v')])
            .describe('value'),
        }),
        'input',
        'tool',
        'x',
      );
      expect(diagnostics.find((d) => d.message.includes('input.value|0'))).toBeUndefined();
    });
  });

  describe('reused and self-referential schemas', () => {
    const paths = (diagnostics: ReturnType<typeof checkFieldDescriptions>) =>
      diagnostics.map((d) => /' (\S+) is missing/.exec(d.message)?.[1]);

    it('reports a reused, non-recursive schema at every path that embeds it', () => {
      const Shared = z.object({ id: z.string() }).describe('shared');
      const diagnostics = checkFieldDescriptions(
        z.object({
          left: Shared,
          right: z.object({ nested: Shared }).describe('right'),
          list: z.array(Shared).describe('list'),
        }),
        'output',
        'tool',
        'x',
      );
      expect(paths(diagnostics)).toEqual([
        'output.left.id',
        'output.right.nested.id',
        'output.list[].id',
      ]);
    });

    // #491 — a Zod 4 getter makes the schema its own descendant; the walk used
    // to follow it until the stack overflowed.
    it('walks a getter-recursive schema once and reports its gaps without repeating per level', () => {
      const TreeNode: z.ZodType = z
        .object({
          name: z.string().describe('Name'),
          label: z.string(),
          get children() {
            return z.array(TreeNode).optional().describe('Child nodes');
          },
        })
        .describe('A node');
      const diagnostics = checkFieldDescriptions(
        z.object({ root: TreeNode }),
        'output',
        'tool',
        'x',
      );
      expect(paths(diagnostics)).toEqual(['output.root.label']);
    });

    it('stops at a cycle that re-enters through a freshly described clone', () => {
      const TreeNode: z.ZodType = z.object({
        id: z.string(),
        get parent() {
          return TreeNode.describe('Parent node').optional();
        },
      });
      const diagnostics = checkFieldDescriptions(
        z.object({ node: TreeNode.describe('Node') }),
        'output',
        'tool',
        'x',
      );
      expect(paths(diagnostics)).toEqual(['output.node.id']);
    });

    it('stops at a cycle behind a union option', () => {
      const TreeNode: z.ZodType = z
        .object({
          id: z.string().describe('ID'),
          get next() {
            return z.union([z.literal('end'), TreeNode]).describe('Next node, or end');
          },
          note: z.string(),
        })
        .describe('A node');
      const diagnostics = checkFieldDescriptions(
        z.object({ head: z.union([TreeNode, z.string().describe('raw')]).describe('head') }),
        'input',
        'tool',
        'x',
      );
      expect(paths(diagnostics)).toEqual(['input.head|0.note']);
    });

    it('does not re-walk a root that recurses into itself', () => {
      const Root: z.ZodType = z.object({
        title: z.string(),
        get sub() {
          return z.array(Root).describe('Sub-entries');
        },
      });
      expect(paths(checkFieldDescriptions(Root, 'output', 'tool', 'x'))).toEqual(['output.title']);
    });
  });
});

// ---------------------------------------------------------------------------
// Self-referential schemas through the whole report (#491)
// ---------------------------------------------------------------------------

describe('validateDefinitions on a self-referential schema', () => {
  const TreeNode: z.ZodType = z
    .object({
      name: z.string().describe('Name'),
      get children() {
        return z.array(TreeNode).optional().describe('Child nodes');
      },
    })
    .describe('A node');

  const recursiveTool = (placement: 'input' | 'output' | 'union') =>
    tool('tree_example', {
      description: 'Returns a tree of named nodes for the linter to walk.',
      input: z.object({
        id: z.string().describe('ID'),
        ...(placement === 'input' && { filter: TreeNode.optional() }),
        ...(placement === 'union' && {
          filter: z
            .union([TreeNode, z.string().describe('Name')])
            .optional()
            .describe('Filter'),
        }),
      }),
      output: z.object({
        root: placement === 'output' ? TreeNode : z.string().describe('Root name'),
      }),
      handler: async () => ({ root: 'a' }) as never,
      format: (r: { root: unknown }) => [{ type: 'text' as const, text: JSON.stringify(r.root) }],
    });

  it.each(['input', 'output', 'union'] as const)(
    'returns a report for the schema in tool %s',
    (placement) => {
      const report = validateDefinitions({ tools: [recursiveTool(placement)] });
      expect(report.errors).toEqual([]);
    },
  );

  it('keeps the rest of the report — format-parity depth limit and strict-mode $defs', () => {
    const report = validateDefinitions({
      tools: [recursiveTool('output')],
      portability: 'strict',
    });
    const rules = report.warnings.map((d) => d.rule);
    expect(rules).toContain('format-parity-depth-limit');
    expect(rules).toContain('schema-no-defs');
  });

  it('returns a report for the schema in resource params and prompt args', () => {
    const Branch: z.ZodType = z
      .object({
        tag: z.string(),
        get branches() {
          return z.array(Branch).describe('Sub-branches');
        },
      })
      .describe('A branch');
    const report = validateDefinitions({
      resources: [
        {
          name: 'tree-resource',
          uriTemplate: 'tree://{id}',
          description: 'A tree resource.',
          mimeType: 'application/json',
          params: z.object({ id: z.string().describe('ID'), tree: Branch.optional() }),
          handler: async () => ({}),
        },
      ],
      prompts: [
        {
          name: 'tree_prompt',
          description: 'A tree prompt.',
          args: z.object({ tree: Branch.optional() }),
          generate: () => [],
        },
      ],
    });
    const missing = report.warnings
      .filter((d) => d.rule === 'describe-on-fields')
      .map((d) => /' (\S+) is missing/.exec(d.message)?.[1]);
    expect(missing).toEqual(['params.tree.tag', 'args.tree.tag']);
  });
});

// ---------------------------------------------------------------------------
// checkSchemaSerializable
// ---------------------------------------------------------------------------

describe('checkSchemaSerializable', () => {
  it('returns null for a non-ZodObject (nothing to check at this call site)', () => {
    expect(checkSchemaSerializable(z.string(), 'input', 'tool', 'x', 'input')).toBeNull();
  });

  it('returns null for a fully serializable object schema', () => {
    expect(
      checkSchemaSerializable(
        z.object({ a: z.string().describe('a'), b: z.number().optional().describe('b') }),
        'input',
        'tool',
        'x',
        'input',
      ),
    ).toBeNull();
  });

  it('errors on z.custom()', () => {
    const diagnostic = checkSchemaSerializable(
      z.object({ x: z.custom<unknown>().describe('x') }),
      'input',
      'tool',
      'x',
      'input',
    );
    expect(diagnostic).toMatchObject({ rule: 'schema-serializable', severity: 'error' });
  });

  it('errors on z.date()', () => {
    expect(
      checkSchemaSerializable(
        z.object({ when: z.date().describe('when') }),
        'input',
        'tool',
        'x',
        'input',
      ),
    ).toMatchObject({ rule: 'schema-serializable' });
  });

  it('errors on z.bigint()', () => {
    expect(
      checkSchemaSerializable(
        z.object({ n: z.bigint().describe('n') }),
        'output',
        'tool',
        'x',
        'output',
      ),
    ).toMatchObject({ rule: 'schema-serializable', message: expect.stringContaining('output') });
  });

  describe('conversion side (#708)', () => {
    const tags = z.object({
      tags: z
        .string()
        .describe('Comma-separated tags')
        .transform((s) => s.split(',')),
    });

    it('accepts a .transform() converted on the input side, which advertises its input type', () => {
      expect(checkSchemaSerializable(tags, 'input', 'tool', 'x', 'input')).toBeNull();
    });

    it('rejects the same .transform() converted on the output side, naming z.transform()', () => {
      const diagnostic = checkSchemaSerializable(tags, 'output', 'tool', 'x', 'output');
      expect(diagnostic).toMatchObject({ rule: 'schema-serializable', severity: 'error' });
      expect(diagnostic?.message).toContain('z.transform()');
    });

    it('rejects z.date(), z.custom(), and z.bigint() on either side', () => {
      for (const [label, field] of [
        ['z.date()', z.date()],
        ['z.custom()', z.custom<unknown>()],
        ['z.bigint()', z.bigint()],
      ] as const) {
        for (const io of ['input', 'output'] as const) {
          expect(
            checkSchemaSerializable(z.object({ v: field.describe('v') }), io, 'tool', 'x', io),
            `${label} / ${io}`,
          ).toMatchObject({ rule: 'schema-serializable' });
        }
      }
    });

    it('does not name z.transform() among the non-serializable types on the input side', () => {
      const message =
        checkSchemaSerializable(
          z.object({ when: z.date().describe('when') }),
          'args',
          'prompt',
          'x',
          'input',
        )?.message ?? '';
      expect(message).toContain('z.date()');
      expect(message).not.toContain('z.transform()');
    });
  });
});

// ---------------------------------------------------------------------------
// checkSchemaSatisfiable
// ---------------------------------------------------------------------------

describe('checkSchemaSatisfiable', () => {
  it('returns [] for an ordinary schema', () => {
    expect(
      checkSchemaSatisfiable(
        z.object({
          a: z.string().describe('a'),
          b: z.enum(['x', 'y']).describe('b'),
          c: z.array(z.object({ d: z.number().describe('d') })).describe('c'),
        }),
        'input',
        'tool',
        'x',
        'input',
      ),
    ).toEqual([]);
  });

  it('errors on an empty enum', () => {
    const diagnostics = checkSchemaSatisfiable(
      z.object({ mode: z.enum([] as unknown as [string, ...string[]]).describe('mode') }),
      'input',
      'tool',
      'x',
      'input',
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ rule: 'schema-unsatisfiable', severity: 'error' });
    expect(diagnostics[0]?.message).toContain('input.mode');
  });

  it('errors on a numeric array handed to z.enum()', () => {
    // Zod keeps the five options internally but serializes to
    // {"type":"string","enum":[]} — the emitted schema is the decisive one, so
    // this must be caught even though the Zod-side option list is non-empty.
    const diagnostics = checkSchemaSatisfiable(
      z.object({
        priority: z.enum([1, 2, 3, 4, 5] as unknown as [string, ...string[]]).describe('priority'),
      }),
      'input',
      'tool',
      'x',
      'input',
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('input.priority');
  });

  it('errors on an empty union and on z.never()', () => {
    expect(
      checkSchemaSatisfiable(
        z.object({ choice: z.union([]).describe('choice') }),
        'output',
        'tool',
        'x',
        'output',
      ),
    ).toHaveLength(1);
    expect(
      checkSchemaSatisfiable(
        z.object({ nothing: z.never().describe('nothing') }),
        'output',
        'tool',
        'x',
        'output',
      ),
    ).toHaveLength(1);
  });

  it('finds an unsatisfiable node nested in arrays and objects', () => {
    const diagnostics = checkSchemaSatisfiable(
      z.object({
        rows: z
          .array(
            z.object({
              tag: z.enum([] as unknown as [string, ...string[]]).describe('tag'),
            }),
          )
          .describe('rows'),
      }),
      'output',
      'tool',
      'x',
      'output',
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('output.rows[].tag');
  });

  it('does not flag empty constraints that are merely permissive', () => {
    // `properties: {}` / `required: []` describe an object with no declared keys,
    // not an impossible one — and `allOf: []` is vacuously true.
    expect(
      checkSchemaSatisfiable(
        z.object({ meta: z.object({}).describe('meta'), tags: z.array(z.string()).describe('t') }),
        'input',
        'tool',
        'x',
        'input',
      ),
    ).toEqual([]);
  });

  it('stays silent for a non-object or non-serializable schema', () => {
    expect(checkSchemaSatisfiable(z.string(), 'input', 'tool', 'x', 'input')).toEqual([]);
    expect(
      checkSchemaSatisfiable(
        z.object({ when: z.date().describe('w') }),
        'input',
        'tool',
        'x',
        'input',
      ),
    ).toEqual([]);
  });

  it('reaches an unsatisfiable field beside an input .transform() on the input side only (#708)', () => {
    const schema = z.object({
      tags: z
        .string()
        .describe('tags')
        .transform((s) => s.split(',')),
      nothing: z.never().describe('nothing'),
    });
    const diagnostics = checkSchemaSatisfiable(schema, 'input', 'tool', 'x', 'input');
    expect(diagnostics.map((d) => d.rule)).toEqual(['schema-unsatisfiable']);
    expect(diagnostics[0]?.message).toContain('input.nothing');
    // On the output side the transform fails conversion — schema-serializable's diagnostic.
    expect(checkSchemaSatisfiable(schema, 'output', 'tool', 'x', 'output')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// objectShape / objectShapeKeys
// ---------------------------------------------------------------------------

describe('objectShape', () => {
  it('reads the shape of a real ZodObject via its direct .shape property', () => {
    const schema = z.object({ a: z.string(), b: z.number() });
    expect(Object.keys(objectShape(schema) ?? {})).toEqual(['a', 'b']);
  });

  it('returns undefined for a non-object input', () => {
    expect(objectShape(null)).toBeUndefined();
    expect(objectShape('nope')).toBeUndefined();
    expect(objectShape(42)).toBeUndefined();
  });

  it('falls back to _zod.def.shape when no direct .shape property is present', () => {
    const fake = { _zod: { def: { shape: { x: z.string() } } } };
    expect(Object.keys(objectShape(fake) ?? {})).toEqual(['x']);
  });

  it('returns undefined when neither shape location is present', () => {
    expect(objectShape({})).toBeUndefined();
  });

  it('returns undefined when a resolved "shape" is not itself an object', () => {
    const fake = { shape: 'not-an-object' };
    expect(objectShape(fake)).toBeUndefined();
  });
});

describe('objectShapeKeys', () => {
  it('returns field names for a real ZodObject', () => {
    expect(objectShapeKeys(z.object({ canvas_id: z.string(), rows: z.array(z.string()) }))).toEqual(
      ['canvas_id', 'rows'],
    );
  });

  it('returns [] when there is no shape to read', () => {
    expect(objectShapeKeys(undefined)).toEqual([]);
    expect(objectShapeKeys(z.string())).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// unwrapWrappers / getCoreDefType
// ---------------------------------------------------------------------------

describe('unwrapWrappers', () => {
  it('returns the field unchanged for non-object input', () => {
    expect(unwrapWrappers('x')).toBe('x');
    expect(unwrapWrappers(null)).toBeNull();
    expect(unwrapWrappers(undefined)).toBeUndefined();
  });

  it('returns the field unchanged when it has no _zod.def', () => {
    const fake = {};
    expect(unwrapWrappers(fake)).toBe(fake);
  });

  it('unwraps a single optional wrapper', () => {
    const inner = z.string().describe('inner');
    expect(unwrapWrappers(inner.optional())).toBe(inner);
  });

  it('unwraps a single nullable wrapper', () => {
    const inner = z.string().describe('a');
    expect(unwrapWrappers(inner.nullable())).toBe(inner);
  });

  it('unwraps a single default wrapper', () => {
    const inner = z.string().describe('b');
    expect(unwrapWrappers(inner.default('x'))).toBe(inner);
  });

  it('unwraps a single readonly wrapper', () => {
    const inner = z.string().describe('c');
    expect(unwrapWrappers(inner.readonly())).toBe(inner);
  });

  it('unwraps a nonoptional wrapper down to its base type', () => {
    const wrapped = z.string().describe('d').optional().nonoptional();
    expect(getCoreDefType(wrapped)).toBe('string');
  });

  it('recurses through multiple stacked wrappers', () => {
    const inner = z.string().describe('deep');
    expect(unwrapWrappers(inner.nullable().optional())).toBe(inner);
  });
});

describe('getCoreDefType', () => {
  it('returns the unwrapped core type for a wrapped schema', () => {
    expect(getCoreDefType(z.string().optional())).toBe('string');
    expect(getCoreDefType(z.object({}).nullable())).toBe('object');
  });

  it('returns undefined for a non-object value', () => {
    expect(getCoreDefType('x')).toBeUndefined();
    expect(getCoreDefType(null)).toBeUndefined();
  });

  it('returns undefined for a plain object with no _zod.def', () => {
    expect(getCoreDefType({})).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Discriminated-union input roots (#142)
// ---------------------------------------------------------------------------

describe('discriminated-union roots', () => {
  const union = z.discriminatedUnion('mode', [
    z.object({
      mode: z.literal('byId').describe('Look up by exact ID.'),
      id: z.string().describe('Record ID.'),
    }),
    z.object({
      mode: z.literal('byName').describe('Search by name.'),
      name: z.string().describe('Name fragment.'),
    }),
  ]);

  it('is rejected by checkIsZodObject unless explicitly allowed', () => {
    expect(checkIsZodObject(union, 'output', 'tool', 't')).toMatchObject({
      rule: 'schema-is-object',
    });
    expect(
      checkIsZodObject(union, 'input', 'tool', 't', { allowDiscriminatedUnion: true }),
    ).toBeNull();
  });

  it('rejects a bare z.union() even when unions are allowed', () => {
    // No discriminator means no key for the model to choose a branch by, and
    // every variant's `required` would apply at once.
    const bare = z.union([
      z.object({ a: z.string().describe('a') }),
      z.object({ b: z.string().describe('b') }),
    ]);
    expect(
      checkIsZodObject(bare, 'input', 'tool', 't', { allowDiscriminatedUnion: true }),
    ).toMatchObject({ rule: 'schema-is-object' });
  });

  it('walks every variant for missing .describe() instead of returning empty', () => {
    const missing = z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('byId').describe('By id.'), id: z.string() }),
      z.object({ mode: z.literal('byName').describe('By name.'), name: z.string() }),
    ]);
    const diagnostics = checkFieldDescriptions(missing, 'input', 'tool', 't');

    expect(diagnostics.map((d) => d.rule)).toEqual(['describe-on-fields', 'describe-on-fields']);
    expect(diagnostics[0]?.message).toContain('input|0.id');
    expect(diagnostics[1]?.message).toContain('input|1.name');
  });

  it('reports a fully described union as clean', () => {
    expect(checkFieldDescriptions(union, 'input', 'tool', 't')).toEqual([]);
  });

  it('checks serializability of a union root', () => {
    expect(checkSchemaSerializable(union, 'input', 'tool', 't', 'input')).toBeNull();

    const unserializable = z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('a').describe('a'), when: z.date().describe('when') }),
      z.object({ mode: z.literal('b').describe('b'), id: z.string().describe('id') }),
    ]);
    expect(checkSchemaSerializable(unserializable, 'input', 'tool', 't', 'input')).toMatchObject({
      rule: 'schema-serializable',
    });
  });

  it('finds an unsatisfiable node inside a variant', () => {
    const unsatisfiable = z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('a').describe('a'), id: z.string().describe('id') }),
      z.object({
        mode: z.literal('b').describe('b'),
        // A non-string array handed to z.enum() serializes to an empty enum.
        pick: z.enum([1, 2, 3] as unknown as [string, ...string[]]).describe('pick'),
      }),
    ]);
    const diagnostics = checkSchemaSatisfiable(unsatisfiable, 'input', 'tool', 't', 'input');

    expect(diagnostics.map((d) => d.rule)).toEqual(['schema-unsatisfiable']);
    expect(diagnostics[0]?.message).toContain('input|1.pick');
  });
});

// ---------------------------------------------------------------------------
// checkHeaderDesignations
// ---------------------------------------------------------------------------

describe('checkHeaderDesignations', () => {
  it('returns null for a schema with no designations', () => {
    const schema = z.object({ query: z.string().describe('Search query') });
    expect(checkHeaderDesignations(schema, 'input', 'tool', 't')).toBeNull();
  });

  it('returns null for a legal designation nested in an object', () => {
    const schema = z.object({
      routing: z
        .object({ region: headerParam(z.string(), 'Region').describe('Deployment region.') })
        .describe('Routing.'),
    });
    expect(checkHeaderDesignations(schema, 'input', 'tool', 't')).toBeNull();
  });

  it('reports an illegal placement at input|<i>.<field> for a union root', () => {
    const schema = z.discriminatedUnion('mode', [
      z.object({
        mode: z.literal('byId').describe('By ID.'),
        region: headerParam(z.string(), 'Region').describe('Deployment region.'),
      }),
      z.object({ mode: z.literal('byName').describe('By name.'), name: z.string().describe('N.') }),
    ]);

    const diagnostic = checkHeaderDesignations(schema, 'input', 'tool', 'multi_lookup');
    expect(diagnostic).toMatchObject({
      rule: 'header-param-designation',
      severity: 'error',
      definitionType: 'tool',
      definitionName: 'multi_lookup',
    });
    expect(diagnostic?.message).toContain('input|0.region');
    expect(diagnostic?.message).toContain('statically reachable');
  });

  it('reports an illegal placement under an array element', () => {
    const schema = z.object({
      rows: z
        .array(z.object({ region: headerParam(z.string(), 'Region').describe('R.') }))
        .describe('Rows.'),
    });

    expect(checkHeaderDesignations(schema, 'input', 'tool', 't')?.message).toContain(
      'input.rows[].region',
    );
  });

  it('reports a malformed header name', () => {
    const schema = z.object({ r: headerParam(z.string(), 'Bad Name').describe('R.') });
    expect(checkHeaderDesignations(schema, 'input', 'tool', 't')?.message).toContain(
      'RFC 9110 token',
    );
  });

  it('stays silent when the schema is not a definition root', () => {
    expect(checkHeaderDesignations(z.string(), 'input', 'tool', 't')).toBeNull();
    expect(checkHeaderDesignations(undefined, 'input', 'tool', 't')).toBeNull();
  });

  it('stays silent when the schema cannot be converted — schema-serializable owns that', () => {
    const schema = z.object({
      when: z.date().describe('When.'),
      r: headerParam(z.string(), 'Bad Name').describe('R.'),
    });
    expect(checkHeaderDesignations(schema, 'input', 'tool', 't')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// checkStrictenedRootMeta (#358, #394)
// ---------------------------------------------------------------------------

describe('checkStrictenedRootMeta', () => {
  const ok = z.object({ ok: z.boolean().describe('OK.') });
  const pass = () => ({ ok: true });

  /** The `schema-root-meta-discarded` messages a built definition produces; each must be a warning. */
  function discarded(name: string, input: unknown): string[] {
    const def = tool(name, {
      description: 'Minimal repro.',
      input: input as never,
      output: ok,
      handler: pass,
    });
    const diagnostics = lintToolDefinition(def).filter(
      (d) => d.rule === 'schema-root-meta-discarded',
    );
    for (const d of diagnostics) expect(d.severity).toBe('warning');
    return diagnostics.map((d) => d.message);
  }

  it('fires for a described object root, naming the key and the fix', () => {
    const [message] = discarded(
      'lint_described_root',
      z.object({ x: z.string().describe('x') }).describe('An object root.'),
    );

    expect(message).toContain("Tool 'lint_described_root' input declares 'description'");
    expect(message).toContain('.strict().describe(…)');
  });

  it('fires for a root carrying .meta(), naming the metadata keys', () => {
    const [message] = discarded(
      'lint_meta_root',
      z
        .object({ a: z.string().optional().describe('a') })
        .meta({ anyOf: [{ type: 'object', required: ['a'] }] }),
    );

    expect(message).toContain("declares 'anyOf'");
    expect(message).toContain('.strict().meta(…)');
  });

  it('fires once for a union root and once for each described variant', () => {
    const messages = discarded(
      'lint_union_root',
      z
        .discriminatedUnion('mode', [
          z
            .object({ mode: z.literal('a').describe('m'), a: z.string().describe('a') })
            .describe('Branch A.'),
          z.object({ mode: z.literal('b').describe('m'), b: z.string().describe('b') }),
        ])
        .describe('A union root.'),
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("'lint_union_root' input declares");
    expect(messages[1]).toContain("'lint_union_root' input|0 declares");
  });

  it.each([
    [
      'strict',
      z
        .object({ x: z.string().describe('x') })
        .strict()
        .describe('Kept.'),
    ],
    [
      'passthrough',
      z
        .object({ x: z.string().describe('x') })
        .passthrough()
        .describe('Kept.'),
    ],
    [
      'catchall',
      z
        .object({ x: z.string().describe('x') })
        .catchall(z.string())
        .describe('Kept.'),
    ],
  ])(
    'stays silent for an explicit %s root, which advertises the description today',
    (label, input) => {
      expect(discarded(`lint_${label}_root`, input)).toHaveLength(0);
    },
  );

  // #688 — a disabled tool keeps the record, so lint:mcp reports what it reports for the original.
  it.each([
    [
      'a described object root',
      z.object({ x: z.string().describe('x') }).describe('An object root.'),
    ],
    [
      'a .meta() root',
      z
        .object({ a: z.string().optional().describe('a') })
        .meta({ anyOf: [{ type: 'object', required: ['a'] }] }),
    ],
    [
      'a described union root with a described variant',
      z
        .discriminatedUnion('mode', [
          z
            .object({ mode: z.literal('a').describe('m'), a: z.string().describe('a') })
            .describe('Branch A.'),
          z.object({ mode: z.literal('b').describe('m'), b: z.string().describe('b') }),
        ])
        .describe('A union root.'),
    ],
  ])('reports the same warnings for a disabled tool with %s', (_label, input) => {
    const def = tool('lint_disabled_root', {
      description: 'Minimal repro.',
      input: input as never,
      output: ok,
      handler: pass,
    });
    const rootMeta = (definition: unknown) =>
      validateDefinitions({ tools: [definition as never] }).warnings.filter(
        (d) => d.rule === 'schema-root-meta-discarded',
      );

    const expected = rootMeta(def);
    expect(expected.length).toBeGreaterThan(0);
    expect(rootMeta(disabledTool(def, { reason: 'Off in this deployment.' }))).toEqual(expected);
  });

  it('stays silent when every union variant already declares a catchall', () => {
    const messages = discarded(
      'lint_strict_union_root',
      z
        .discriminatedUnion('mode', [
          z.object({ mode: z.literal('a').describe('m'), a: z.string().describe('a') }).strict(),
          z.object({ mode: z.literal('b').describe('m'), b: z.string().describe('b') }).strict(),
        ])
        .describe('A union root.'),
    );

    expect(messages).toHaveLength(0);
  });

  it('stays silent for a root that declared nothing', () => {
    expect(discarded('lint_plain_root', z.object({ x: z.string().describe('x') }))).toHaveLength(0);
  });

  it('stays silent for a definition assembled without the builder', () => {
    const diagnostics = lintToolDefinition({
      name: 'lint_handmade',
      description: 'Assembled by hand.',
      input: z.object({ x: z.string().describe('x') }).describe('An object root.'),
      output: ok,
      handler: pass,
    });

    expect(diagnostics.filter((d) => d.rule === 'schema-root-meta-discarded')).toHaveLength(0);
  });

  it('leaves describe-on-fields asking nothing of a root', () => {
    const diagnostics = lintToolDefinition(
      tool('lint_describe_on_fields', {
        description: 'Minimal repro.',
        input: z.object({ x: z.string().describe('x') }),
        output: ok,
        handler: pass,
      }),
    );

    expect(diagnostics.filter((d) => d.rule === 'describe-on-fields')).toHaveLength(0);
  });
});
