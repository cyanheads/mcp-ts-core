/**
 * @fileoverview Tests for the resource lint rules (`lintResourceDefinition`).
 * Exercises uriTemplate validation, name/description/handler requirements,
 * params/output schema checks, template↔params alignment, auth scopes, and
 * declarative error-contract wiring.
 * @module tests/unit/linter/resource-rules.test
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { lintResourceDefinition } from '@/linter/rules/resource-rules.js';
import { JsonRpcErrorCode } from '@/types-global/errors.js';

const handler = async () => ({});

/** Collects the `rule` field of every diagnostic for terse membership assertions. */
function rules(def: unknown): string[] {
  return lintResourceDefinition(def).map((d) => d.rule);
}

describe('lintResourceDefinition', () => {
  it('returns no diagnostics for a well-formed resource', () => {
    const diagnostics = lintResourceDefinition({
      uriTemplate: 'widget://{id}/data',
      name: 'widget_data',
      description: 'Fetch widget data by id.',
      params: z.object({ id: z.string().describe('Widget identifier') }),
      handler,
    });
    expect(diagnostics).toEqual([]);
  });

  describe('uriTemplate', () => {
    it('errors when uriTemplate is missing and reports the <unnamed> fallback', () => {
      const diagnostics = lintResourceDefinition({ description: 'x', handler });
      const uriReq = diagnostics.find((d) => d.rule === 'uri-template-required');
      expect(uriReq).toMatchObject({ severity: 'error', definitionName: '<unnamed>' });
    });

    it('errors on unbalanced (extra closing) braces', () => {
      expect(
        rules({ uriTemplate: 'widget://}{id}', name: 'w', description: 'x', handler }),
      ).toContain('uri-template-valid');
    });

    it('errors on an unclosed brace', () => {
      expect(
        rules({ uriTemplate: 'widget://{id', name: 'w', description: 'x', handler }),
      ).toContain('uri-template-valid');
    });

    it('errors on an empty variable name', () => {
      expect(rules({ uriTemplate: 'widget://{}', name: 'w', description: 'x', handler })).toContain(
        'uri-template-valid',
      );
    });
  });

  describe('name', () => {
    it('warns when name is omitted but a uriTemplate is present', () => {
      const diagnostics = rules({
        uriTemplate: 'widget://{id}',
        description: 'x',
        handler,
        params: z.object({ id: z.string().describe('id') }),
      });
      expect(diagnostics).toContain('resource-name-not-uri');
    });

    it('errors when an explicit name is not a non-empty string', () => {
      expect(rules({ uriTemplate: 'widget://x', name: 42, description: 'x', handler })).toContain(
        'name-required',
      );
    });
  });

  describe('description & handler', () => {
    it('warns when description is missing', () => {
      expect(rules({ uriTemplate: 'widget://x', name: 'w', handler })).toContain(
        'description-required',
      );
    });

    it('warns when description is an empty string', () => {
      expect(rules({ uriTemplate: 'widget://x', name: 'w', description: '', handler })).toContain(
        'description-required',
      );
    });

    it('errors when handler is not a function', () => {
      expect(rules({ uriTemplate: 'widget://x', name: 'w', description: 'x' })).toContain(
        'handler-required',
      );
    });
  });

  describe('params schema', () => {
    it('errors when params is not a z.object()', () => {
      expect(
        rules({
          uriTemplate: 'widget://x',
          name: 'w',
          description: 'x',
          handler,
          params: z.string(),
        }),
      ).toContain('schema-is-object');
    });

    it('warns when a params field lacks .describe()', () => {
      expect(
        rules({
          uriTemplate: 'widget://{id}',
          name: 'w',
          description: 'x',
          handler,
          params: z.object({ id: z.string() }),
        }),
      ).toContain('describe-on-fields');
    });

    it('errors when params contains a non-serializable type', () => {
      expect(
        rules({
          uriTemplate: 'widget://{when}',
          name: 'w',
          description: 'x',
          handler,
          params: z.object({ when: z.date().describe('when') }),
        }),
      ).toContain('schema-serializable');
    });

    it('converts params on the input side, so a .transform() param draws no error (#708)', () => {
      const diagnostics = lintResourceDefinition({
        uriTemplate: 'widget://{id}',
        name: 'w',
        description: 'x',
        handler,
        params: z.object({
          id: z
            .string()
            .describe('Widget identifier')
            .transform((s) => Number(s)),
        }),
      });
      expect(diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    });

    it('still errors on z.bigint() in params, without naming z.transform()', () => {
      const serial = lintResourceDefinition({
        uriTemplate: 'widget://{n}',
        name: 'w',
        description: 'x',
        handler,
        params: z.object({ n: z.bigint().describe('n') }),
      }).find((d) => d.rule === 'schema-serializable');
      expect(serial?.message).toContain("resource 'w' params");
      expect(serial?.message).not.toContain('z.transform()');
    });

    it('errors when emitted params contain an unsatisfiable field', () => {
      const diagnostics = lintResourceDefinition({
        uriTemplate: 'widget://{priority}',
        name: 'impossible_params',
        description: 'Carries impossible resource parameters.',
        handler,
        params: z.object({
          priority: z.enum([1, 2, 3] as unknown as [string, ...string[]]).describe('Priority'),
        }),
      });

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          rule: 'schema-unsatisfiable',
          definitionType: 'resource',
          definitionName: 'impossible_params',
        }),
      );
      expect(
        diagnostics.find((diagnostic) => diagnostic.rule === 'schema-unsatisfiable')?.message,
      ).toContain('params.priority');
    });

    it('errors when a uriTemplate variable has no matching params key', () => {
      expect(
        rules({
          uriTemplate: 'widget://{id}/{missing}',
          name: 'w',
          description: 'x',
          handler,
          params: z.object({ id: z.string().describe('id') }),
        }),
      ).toContain('template-params-align');
    });

    it('does not run alignment for a static uriTemplate with no variables', () => {
      expect(
        rules({
          uriTemplate: 'widget://all',
          name: 'w',
          description: 'x',
          handler,
          params: z.object({ id: z.string().describe('id') }),
        }),
      ).not.toContain('template-params-align');
    });
  });

  describe('auth, output & error contract wiring', () => {
    it('surfaces auth-scope diagnostics when auth is not an array', () => {
      expect(
        rules({ uriTemplate: 'widget://x', name: 'w', description: 'x', handler, auth: 'admin' }),
      ).toContain('auth-type');
    });

    it('errors when output is present but not a z.object()', () => {
      expect(
        rules({
          uriTemplate: 'widget://x',
          name: 'w',
          description: 'x',
          handler,
          output: z.string(),
        }),
      ).toContain('schema-is-object');
    });

    it('errors when output contains a non-serializable type', () => {
      expect(
        rules({
          uriTemplate: 'widget://x',
          name: 'w',
          description: 'x',
          handler,
          output: z.object({ when: z.date().describe('when') }),
        }),
      ).toContain('schema-serializable');
    });

    it('converts output on the output side, so a .transform() output still errors (#708)', () => {
      const serial = lintResourceDefinition({
        uriTemplate: 'widget://x',
        name: 'w',
        description: 'x',
        handler,
        output: z.object({
          size: z
            .string()
            .describe('Size')
            .transform((s) => s.length),
        }),
      }).find((d) => d.rule === 'schema-serializable');
      expect(serial?.message).toContain("resource 'w' output");
      expect(serial?.message).toContain('z.transform()');
    });

    it('errors when emitted output contains an unsatisfiable field', () => {
      const diagnostics = lintResourceDefinition({
        uriTemplate: 'widget://all',
        name: 'impossible_output',
        description: 'Carries an impossible resource output.',
        handler,
        output: z.object({ nothing: z.never().describe('Impossible value') }),
      });

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          rule: 'schema-unsatisfiable',
          definitionType: 'resource',
          definitionName: 'impossible_output',
        }),
      );
      expect(
        diagnostics.find((diagnostic) => diagnostic.rule === 'schema-unsatisfiable')?.message,
      ).toContain('output.nothing');
    });

    it('validates a declared error contract (non-array is rejected)', () => {
      expect(
        rules({ uriTemplate: 'widget://x', name: 'w', description: 'x', handler, errors: 'nope' }),
      ).toContain('error-contract-type');
    });

    it('stays silent on a bare fail site — the framework fills its recovery (#579)', () => {
      expect(
        rules({
          uriTemplate: 'widget://{id}',
          name: 'w',
          description: 'x',
          params: z.object({ id: z.string().describe('Widget identifier') }),
          handler: async (_params: unknown, ctx: { fail: (reason: string) => Error }) => {
            throw ctx.fail('no_match');
          },
          errors: [
            {
              code: JsonRpcErrorCode.NotFound,
              reason: 'no_match',
              when: 'No widget carries that id.',
              recovery: 'List the widgets and retry with a known id.',
            },
          ],
        }),
      ).toEqual([]);
    });
  });

  describe('malformed entry', () => {
    it('returns a definition-invalid diagnostic instead of throwing on null', () => {
      expect(() => lintResourceDefinition(null)).not.toThrow();
      expect(lintResourceDefinition(null)).toContainEqual(
        expect.objectContaining({
          rule: 'definition-invalid',
          definitionType: 'resource',
          severity: 'error',
        }),
      );
    });

    it('returns a definition-invalid diagnostic instead of throwing on undefined', () => {
      expect(() => lintResourceDefinition(undefined)).not.toThrow();
      expect(rules(undefined)).toContain('definition-invalid');
    });
  });
});

// ---------------------------------------------------------------------------
// extractTemplateVariables — non-nesting expression match (#431)
// ---------------------------------------------------------------------------

/**
 * Variable extraction is module-private; `template-params-align` fires on every
 * extracted name missing from the params shape, so the diagnostics are the
 * observable pin on what was extracted.
 */
describe('lintResourceDefinition · template variable extraction (#431)', () => {
  /** Names `template-params-align` reports as absent from an empty params shape. */
  const extracted = (uriTemplate: string): string[] =>
    lintResourceDefinition({
      uriTemplate,
      name: 'probe',
      description: 'Probe template variable extraction.',
      params: z.object({}),
      handler,
    })
      .filter((d) => d.rule === 'template-params-align')
      .map((d) => /variable '\{([^}]+)\}'/.exec(d.message)?.[1] ?? d.message);

  it.each([
    ['probe://{id}', ['id']],
    ['probe://{a}{b}', ['a', 'b']],
    ['probe://{a}/{b}', ['a', 'b']],
    ['probe://{+path}', ['path']],
    ['probe://{#frag}', ['frag']],
    ['probe://{.ext}', ['ext']],
    ['probe://{/segs}', ['segs']],
    ['probe://{;p}', ['p']],
    ['probe://{?q}', ['q']],
    ['probe://{&r}', ['r']],
    ['probe://{a,b}', ['a', 'b']],
    ['probe://{a:3}', ['a']],
    ['probe://{a*}', ['a']],
    ['probe://{unclosed', []],
  ])('extracts %s as %j', (uriTemplate, expected) => {
    expect(extracted(uriTemplate as string)).toEqual(expected);
  });
});
