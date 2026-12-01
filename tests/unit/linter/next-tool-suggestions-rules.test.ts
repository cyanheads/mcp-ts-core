/**
 * @fileoverview Tests for the canonical `nextToolSuggestions` schemas and the
 * `next-tool-suggestions-shape` lint rule: every drift the rule names, the two
 * places it looks (a depth-0 `output` field and an `enrichment` key), what it
 * leaves alone, and the canonical schema linting clean end to end through
 * `validateDefinitions` — `format-parity` included.
 * @module tests/unit/linter/next-tool-suggestions-rules.test
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { lintNextToolSuggestionsShape } from '@/linter/rules/next-tool-suggestions-rules.js';
import { validateDefinitions } from '@/linter/validate.js';
import {
  nextToolSuggestionSchema,
  nextToolSuggestionsSchema,
  tool,
} from '@/mcp-server/tools/utils/toolDefinition.js';

const RULE = 'next-tool-suggestions-shape';

/** One entry as format() reads it; the typed-args variant narrows `args` further. */
type Suggestion = z.infer<typeof nextToolSuggestionSchema>;

/** A tool definition carrying `field` as `nextToolSuggestions` in `output` or `enrichment`. */
function defWith(field: unknown, where: 'output' | 'enrichment' = 'output') {
  const result = z.string().describe('Result.');
  return {
    name: 'probe_tool',
    description: 'Probe tool.',
    input: z.object({ query: z.string().describe('Query.') }),
    output:
      where === 'output'
        ? z.object({ result, nextToolSuggestions: field as z.ZodType })
        : z.object({ result }),
    ...(where === 'enrichment' ? { enrichment: { nextToolSuggestions: field } } : {}),
    handler: async () => ({ result: 'ok' }),
  };
}

/** The `next-tool-suggestions-shape` warnings `validateDefinitions` reports for `def`. */
function shapeWarnings(def: unknown) {
  const report = validateDefinitions({ tools: [def] });
  expect(report.errors.filter((d) => d.rule === RULE)).toEqual([]);
  return report.warnings.filter((d) => d.rule === RULE);
}

/** The one warning for `field`, failing unless exactly one fired. */
function onlyWarning(field: unknown, where: 'output' | 'enrichment' = 'output'): string {
  const warnings = shapeWarnings(defWith(field, where));
  expect(warnings).toHaveLength(1);
  return warnings[0]?.message ?? '';
}

/** An entry object built from the canonical fields, with overrides and removals. */
function entry(overrides: Record<string, z.ZodType> = {}, drop: string[] = []) {
  const shape: Record<string, z.ZodType> = {
    toolName: z.string().describe('Tool.'),
    reason: z.string().describe('Reason.'),
    args: z.record(z.string(), z.unknown()).describe('Args.'),
    ...overrides,
  };
  for (const key of drop) delete shape[key];
  return z.object(shape).describe('Suggestion.');
}

/** A suggestion list of `element`. */
const listOf = (element: z.ZodType) => z.array(element).describe('Suggestions.');

describe('nextToolSuggestionsSchema', () => {
  it('advertises entries of exactly toolName, reason, and args, all required', () => {
    const json = z.toJSONSchema(nextToolSuggestionsSchema) as {
      items: { properties: Record<string, unknown>; required: string[] };
      type: string;
    };
    expect(json.type).toBe('array');
    expect(Object.keys(json.items.properties)).toEqual(['toolName', 'reason', 'args']);
    expect(json.items.required).toEqual(['toolName', 'reason', 'args']);
  });

  it('accepts {} args and an empty list, and rejects an entry without args', () => {
    expect(nextToolSuggestionsSchema.parse([])).toEqual([]);
    expect(
      nextToolSuggestionsSchema.parse([{ toolName: 'probe_get', reason: 'Next.', args: {} }]),
    ).toEqual([{ toolName: 'probe_get', reason: 'Next.', args: {} }]);
    expect(nextToolSuggestionSchema.safeParse({ toolName: 'probe_get', reason: 'r' }).success).toBe(
      false,
    );
  });
});

describe('the canonical schema through validateDefinitions', () => {
  /** A tool emitting suggestions whose format() prints args as JSON, the way a client sees them. */
  const suggestingTool = (suggestions: z.ZodType) =>
    tool('probe_instructions', {
      description: 'Return guidance with pre-filled follow-up calls.',
      annotations: { readOnlyHint: true },
      input: z.object({ topic: z.string().describe('Playbook topic.') }),
      output: z.object({
        guidance: z.string().describe('Markdown guidance.'),
        nextToolSuggestions: suggestions,
      }),
      handler: async () => ({ guidance: 'Do the thing.', nextToolSuggestions: [] }),
      format: (s) => [
        {
          type: 'text',
          text: [
            s.guidance,
            ...(s.nextToolSuggestions as Suggestion[]).map(
              (n) => `- ${n.toolName}: ${n.reason} ${JSON.stringify(n.args)}`,
            ),
          ].join('\n'),
        },
      ],
    });

  it('lints clean when format() renders JSON.stringify(args)', () => {
    const report = validateDefinitions({ tools: [suggestingTool(nextToolSuggestionsSchema)] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('lints clean with typed args: z.object({ … })', () => {
    const typed = listOf(
      entry({ args: z.object({ id: z.string().describe('Record ID.') }).describe('Args.') }),
    );
    const report = validateDefinitions({ tools: [suggestingTool(typed)] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });
});

describe('next-tool-suggestions-shape', () => {
  describe('one warning per drifted declaration, naming the difference', () => {
    it('a renamed key', () => {
      const message = onlyWarning(listOf(entry({ tool: z.string().describe('T.') }, ['toolName'])));
      expect(message).toContain("missing key 'toolName'");
      expect(message).toContain("unexpected key 'tool'");
    });

    it('an extra server key', () => {
      const message = onlyWarning(listOf(entry({ server: z.string().describe('Server.') })));
      expect(message).toContain("unexpected key 'server'");
      expect(message).not.toContain('missing');
    });

    it('an optional args', () => {
      const args = z.record(z.string(), z.unknown()).optional().describe('Args.');
      expect(onlyWarning(listOf(entry({ args })))).toContain("'args' is optional");
    });

    it('an optional field', () => {
      expect(onlyWarning(nextToolSuggestionsSchema.optional())).toContain('the field is optional');
    });

    it('an array of strings', () => {
      expect(onlyWarning(listOf(z.string().describe('Name.')))).toContain(
        'its entries have type string, not object',
      );
    });

    it('several differences at once, still in one warning', () => {
      const message = onlyWarning(
        z
          .array(
            entry(
              {
                rationale: z.string().describe('Why.'),
                suggestedArgs: z.record(z.string(), z.unknown()).describe('Args.'),
              },
              ['reason', 'args'],
            ),
          )
          .nullish()
          .describe('Suggestions.'),
      );
      expect(message).toContain('the field is optional; the field is nullable');
      expect(message).toContain("missing keys 'reason', 'args'");
      expect(message).toContain("unexpected keys 'rationale', 'suggestedArgs'");
    });

    it('names the location and links the rule reference', () => {
      const message = onlyWarning(nextToolSuggestionsSchema.optional());
      expect(message).toContain("Tool 'probe_tool' output field 'nextToolSuggestions' drifts");
      expect(message).toContain('nextToolSuggestionsSchema');
      expect(message).toMatch(
        /See: framework-skills\/api-linter\/SKILL\.md#next-tool-suggestions-shape$/,
      );
    });
  });

  describe('every drift the rule reads', () => {
    it.each([
      ['a nullable field', nextToolSuggestionsSchema.nullable(), 'the field is nullable'],
      ['a non-array field', entry(), 'the field has type object, not an array of objects'],
      ['nullable entries', listOf(nextToolSuggestionSchema.nullable()), 'its entries are nullable'],
      ['optional entries', listOf(nextToolSuggestionSchema.optional()), 'its entries are optional'],
      [
        'a non-string toolName',
        listOf(entry({ toolName: z.number().describe('Tool.') })),
        "'toolName' has type number, not string",
      ],
      [
        'an optional reason',
        listOf(entry({ reason: z.string().optional().describe('Reason.') })),
        "'reason' is optional",
      ],
      [
        'a nullable toolName',
        listOf(entry({ toolName: z.string().nullable().describe('Tool.') })),
        "'toolName' is nullable",
      ],
      [
        'a nullable args',
        listOf(entry({ args: z.record(z.string(), z.unknown()).nullable().describe('Args.') })),
        "'args' is nullable",
      ],
      [
        'an array-typed args',
        listOf(entry({ args: z.array(z.unknown()).describe('Args.') })),
        "'args' has type array, not object or record",
      ],
      ['a missing args', listOf(entry({}, ['args'])), "missing key 'args'"],
    ])('%s', (_label, field, difference) => {
      expect(onlyWarning(field)).toContain(difference);
    });
  });

  describe('what passes', () => {
    it.each([
      ['the canonical schema', nextToolSuggestionsSchema],
      ['a structural copy of it', listOf(entry())],
      // Present after every parse: the output parse fills [] when the handler omits it.
      ['a defaulted field', nextToolSuggestionsSchema.default([])],
      ['a string-enum toolName', listOf(entry({ toolName: z.enum(['a', 'b']).describe('Tool.') }))],
      [
        'a string-literal reason',
        listOf(entry({ reason: z.literal('Next.').describe('Reason.') })),
      ],
    ])('%s', (_label, field) => {
      expect(shapeWarnings(defWith(field))).toEqual([]);
    });
  });

  describe('where the rule looks', () => {
    it('checks an enrichment key the same way', () => {
      const message = onlyWarning(listOf(z.string().describe('Name.')), 'enrichment');
      expect(message).toContain("Tool 'probe_tool' enrichment key 'nextToolSuggestions' drifts");
      expect(message).toContain('its entries have type string, not object');
      expect(shapeWarnings(defWith(nextToolSuggestionsSchema, 'enrichment'))).toEqual([]);
    });

    it('leaves a nested field of the same name alone', () => {
      const def = {
        ...defWith(undefined),
        output: z.object({
          result: z
            .object({ nextToolSuggestions: z.array(z.string()).describe('Names.') })
            .describe('Result.'),
        }),
      };
      expect(shapeWarnings(def)).toEqual([]);
    });

    it('leaves a non-Zod enrichment value to enrichment-field-type', () => {
      const def = defWith('not a schema', 'enrichment');
      expect(lintNextToolSuggestionsShape(def)).toEqual([]);
      expect(validateDefinitions({ tools: [def] }).errors.map((d) => d.rule)).toContain(
        'enrichment-field-type',
      );
    });

    it('ignores a tool without the field, a nullish definition, and an unnamed one', () => {
      expect(
        lintNextToolSuggestionsShape({ name: 'plain', output: z.object({ a: z.string() }) }),
      ).toEqual([]);
      expect(lintNextToolSuggestionsShape(null)).toEqual([]);
      expect(lintNextToolSuggestionsShape(undefined)).toEqual([]);
      const [unnamed] = lintNextToolSuggestionsShape({
        output: z.object({ nextToolSuggestions: z.array(z.string()) }),
      });
      expect(unnamed?.definitionName).toBe('<unnamed>');
    });
  });
});
