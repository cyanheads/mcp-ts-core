/**
 * @fileoverview Tests for the `enrichment` block lint rules: shape validation,
 * the output-key collision guard, and the advisory nudge for meta-looking output
 * fields when no enrichment block is declared.
 * @module tests/unit/linter/enrichment-rules.test
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  lintCappedListTruncation,
  lintEnrichmentContract,
} from '@/linter/rules/enrichment-rules.js';
import { validateDefinitions } from '@/linter/validate.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import { formatOutline, OUTLINE_VARIANT } from '@/utils/overflow/outlineOnOverflow.js';

const output = z.object({ items: z.array(z.string()).describe('items') });

// ---------------------------------------------------------------------------
// Helpers for capped-list tests
// ---------------------------------------------------------------------------

function cappedDef(
  overrides: {
    inputExtra?: Record<string, unknown>;
    outputExtra?: Record<string, unknown>;
    enrichment?: Record<string, unknown>;
    name?: string;
  } = {},
) {
  return {
    name: overrides.name ?? 'search_results',
    input: z.object({
      limit: z.number().describe('max items'),
      ...(overrides.inputExtra ?? {}),
    }),
    output: z.object({
      items: z.array(z.string()).describe('items'),
      ...(overrides.outputExtra ?? {}),
    }),
    ...(overrides.enrichment !== undefined ? { enrichment: overrides.enrichment } : {}),
  };
}

describe('lintEnrichmentContract', () => {
  describe('no enrichment block', () => {
    it('returns no diagnostics for ordinary output', () => {
      expect(lintEnrichmentContract({ output }, 'tool', 'x')).toEqual([]);
    });

    it('advises moving a meta-looking output field into enrichment', () => {
      const withNotice = z.object({
        items: z.array(z.string()).describe('items'),
        notice: z.string().describe('empty-result notice'),
      });
      const d = lintEnrichmentContract({ output: withNotice }, 'tool', 'search');
      expect(d).toHaveLength(1);
      expect(d[0]?.rule).toBe('enrichment-prefer-block');
      expect(d[0]?.severity).toBe('warning');
      expect(d[0]?.message).toContain('notice');
    });

    it('advises on effectiveQuery too', () => {
      const withEcho = z.object({
        items: z.array(z.string()).describe('items'),
        effectiveQuery: z.string().describe('parsed query'),
      });
      const d = lintEnrichmentContract({ output: withEcho }, 'tool', 'search');
      expect(d.map((x) => x.rule)).toContain('enrichment-prefer-block');
    });

    it('does not flag legitimate domain fields like totalCount', () => {
      const withTotal = z.object({
        items: z.array(z.string()).describe('items'),
        totalCount: z.number().describe('total'),
      });
      expect(lintEnrichmentContract({ output: withTotal }, 'tool', 'x')).toEqual([]);
    });

    // #271 — the outline arm's `notice` is the re-call instruction the agent acts
    // on, main-body payload by design, so the arm's `sections` array exempts it.
    it('does not flag notice when the output declares the outline arm', () => {
      const outlineOutput = z.object({
        kind: z.enum(['full', 'outline']).describe('mode'),
        sections: OUTLINE_VARIANT.shape.sections.optional(),
        notice: OUTLINE_VARIANT.shape.notice.optional(),
      });
      expect(lintEnrichmentContract({ output: outlineOutput }, 'tool', 'x')).toEqual([]);
    });

    it('still flags notice when sections is not an array', () => {
      const d = lintEnrichmentContract(
        {
          output: z.object({
            sections: z.string().describe('section list'),
            notice: z.string().describe('notice'),
          }),
        },
        'tool',
        'x',
      );
      expect(d.map((x) => x.rule)).toEqual(['enrichment-prefer-block']);
    });

    it('still flags effectiveQuery alongside the outline arm', () => {
      const d = lintEnrichmentContract(
        {
          output: z.object({
            sections: OUTLINE_VARIANT.shape.sections.optional(),
            notice: OUTLINE_VARIANT.shape.notice.optional(),
            effectiveQuery: z.string().describe('parsed query'),
          }),
        },
        'tool',
        'x',
      );
      expect(d).toHaveLength(1);
      expect(d[0]?.message).toContain("'effectiveQuery'");
    });
  });

  describe('enrichment block present', () => {
    it('accepts a well-formed, disjoint block', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: {
            effectiveQuery: z.string().describe('parsed'),
            totalCount: z.number().describe('total'),
            notice: z.string().optional().describe('notice'),
          },
        },
        'tool',
        'search',
      );
      expect(d).toEqual([]);
    });

    it('does not run the advisory when a block is declared', () => {
      // `notice` in output would normally be advised — but a declared block means
      // the author opted in; suppress the nudge.
      const withNotice = z.object({
        items: z.array(z.string()).describe('items'),
        notice: z.string().describe('domain notice'),
      });
      const d = lintEnrichmentContract(
        { output: withNotice, enrichment: { totalCount: z.number().describe('total') } },
        'tool',
        'search',
      );
      expect(d.map((x) => x.rule)).not.toContain('enrichment-prefer-block');
    });

    it('errors when enrichment is not an object', () => {
      const d = lintEnrichmentContract({ output, enrichment: [] }, 'tool', 'x');
      expect(d).toHaveLength(1);
      expect(d[0]?.rule).toBe('enrichment-type');
      expect(d[0]?.severity).toBe('error');
    });

    it('warns on an empty enrichment block', () => {
      const d = lintEnrichmentContract({ output, enrichment: {} }, 'tool', 'x');
      expect(d).toHaveLength(1);
      expect(d[0]?.rule).toBe('enrichment-empty');
      expect(d[0]?.severity).toBe('warning');
    });

    it('errors when a field value is not a Zod schema', () => {
      const d = lintEnrichmentContract(
        { output, enrichment: { totalCount: 'not a schema' } },
        'tool',
        'x',
      );
      expect(d.map((x) => x.rule)).toContain('enrichment-field-type');
      expect(d.find((x) => x.rule === 'enrichment-field-type')?.severity).toBe('error');
    });

    it('errors when an enrichment key collides with an output key', () => {
      const d = lintEnrichmentContract(
        { output, enrichment: { items: z.array(z.string()).describe('dupe') } },
        'tool',
        'search',
      );
      const collision = d.find((x) => x.rule === 'enrichment-output-collision');
      expect(collision).toBeDefined();
      expect(collision?.severity).toBe('error');
      expect(collision?.message).toContain('items');
    });
  });

  describe('enrichmentTrailer + non-scalar render rule', () => {
    it('errors on an object enrichment field with no renderer', () => {
      const d = lintEnrichmentContract(
        { output, enrichment: { appliedFilters: z.object({ a: z.string() }).describe('f') } },
        'tool',
        'search',
      );
      const err = d.find((x) => x.rule === 'enrichment-trailer-render');
      expect(err).toBeDefined();
      expect(err?.severity).toBe('error');
      expect(err?.message).toContain('appliedFilters');
    });

    it('errors on an array enrichment field with no renderer', () => {
      const d = lintEnrichmentContract(
        { output, enrichment: { appliedSources: z.array(z.string()).describe('s') } },
        'tool',
        'search',
      );
      expect(d.map((x) => x.rule)).toContain('enrichment-trailer-render');
    });

    it('accepts a non-scalar field when a render function is supplied', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: { appliedFilters: z.object({ a: z.string() }).describe('f') },
          enrichmentTrailer: { appliedFilters: { render: (v: unknown) => String(v) } },
        },
        'tool',
        'search',
      );
      expect(d.map((x) => x.rule)).not.toContain('enrichment-trailer-render');
    });

    it('a label without a render does NOT satisfy the non-scalar rule', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: { appliedFilters: z.object({ a: z.string() }).describe('f') },
          enrichmentTrailer: { appliedFilters: { label: 'Filters' } },
        },
        'tool',
        'search',
      );
      expect(d.map((x) => x.rule)).toContain('enrichment-trailer-render');
    });

    it('does not flag scalar fields', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: {
            totalFound: z.number().describe('t'),
            effectiveQuery: z.string().describe('q'),
          },
        },
        'tool',
        'search',
      );
      expect(d).toEqual([]);
    });

    it('exempts the delta shape ({ before, after }) — rendered natively by enrich.delta', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: {
            sizeInBytes: z.object({ before: z.number(), after: z.number() }).describe('size delta'),
          },
        },
        'tool',
        'write',
      );
      expect(d.map((x) => x.rule)).not.toContain('enrichment-trailer-render');
    });

    it('errors when enrichmentTrailer is declared without an enrichment block', () => {
      const d = lintEnrichmentContract(
        { output, enrichmentTrailer: { foo: { label: 'Foo' } } },
        'tool',
        'x',
      );
      const err = d.find((x) => x.rule === 'enrichment-trailer-orphan');
      expect(err?.severity).toBe('error');
    });

    it('errors when enrichmentTrailer references an unknown enrichment field', () => {
      const d = lintEnrichmentContract(
        {
          output,
          enrichment: { totalFound: z.number().describe('t') },
          enrichmentTrailer: { notAField: { label: 'X' } },
        },
        'tool',
        'x',
      );
      const err = d.find((x) => x.rule === 'enrichment-trailer-unknown-field');
      expect(err?.severity).toBe('error');
      expect(err?.message).toContain('notAField');
    });
  });
});

// ---------------------------------------------------------------------------
// lintCappedListTruncation
// ---------------------------------------------------------------------------

describe('lintCappedListTruncation', () => {
  describe('fires on the silent-cap shape', () => {
    it('warns when input has limit + output has array + no disclosure', () => {
      const d = lintCappedListTruncation(cappedDef());
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({
        rule: 'capped-list-no-truncation',
        severity: 'warning',
        definitionName: 'search_results',
      });
    });

    it('warns for each cap-like field name variant', () => {
      for (const capField of [
        'limit',
        'per_page',
        'perPage',
        'page_size',
        'pageSize',
        'max_results',
        'maxResults',
        'max_items',
        'maxItems',
        // Shape-matched rather than enumerated: any max_<noun> / max<Noun>, and
        // any <noun>_limit / <noun>Limit, is a cap whatever the noun.
        'max_records',
        'maxRecords',
        'maxRows',
        'max_hits',
        'result_limit',
        'resultLimit',
      ]) {
        const def = {
          name: 'tool',
          input: z.object({ [capField]: z.number().describe('cap') }),
          output: z.object({ items: z.array(z.string()).describe('items') }),
        };
        const d = lintCappedListTruncation(def);
        expect(
          d.map((x) => x.rule),
          capField,
        ).toContain('capped-list-no-truncation');
      }
    });

    it('names the matched cap field in the message', () => {
      const def = {
        name: 'tool',
        input: z.object({ maxRecords: z.number().describe('cap') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
      };
      expect(lintCappedListTruncation(def)[0]?.message).toContain('maxRecords');
    });

    it('cap field match is case-insensitive', () => {
      const def = {
        name: 'tool',
        input: z.object({ Limit: z.number().describe('cap') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
      };
      const d = lintCappedListTruncation(def);
      expect(d).toHaveLength(1);
    });

    it('fires for a container-noun cap whatever the array is named', () => {
      // The generic result containers always count: a cap named for one of them
      // caps the list no matter what the domain called the array.
      for (const [capField, arrayName] of [
        ['maxRecords', 'articles'],
        ['maxResults', 'stops'],
        ['maxRows', 'observations'],
        ['max_hits', 'papers'],
        ['max_items', 'products'],
        ['maxCount', 'stops'],
        ['max_entries', 'logs'],
        ['max_matches', 'clusters'],
        ['max_docs', 'filings'],
        ['max_pages', 'sections'],
      ] as const) {
        const def = {
          name: 'tool',
          input: z.object({ [capField]: z.number().describe('cap') }),
          output: z.object({ [arrayName]: z.array(z.string()).describe('rows') }),
        };
        expect(
          lintCappedListTruncation(def).map((x) => x.rule),
          `${capField} / ${arrayName}`,
        ).toContain('capped-list-no-truncation');
      }
    });

    it('fires for a domain-noun cap that names a depth-0 array output', () => {
      for (const [capField, arrayName] of [
        ['max_articles', 'articles'],
        ['maxComments', 'comments'],
        ['max_studies', 'studies'],
        ['max_result_count', 'results'],
        ['max_matches', 'matches'],
      ] as const) {
        const def = {
          name: 'tool',
          input: z.object({ [capField]: z.number().describe('cap') }),
          output: z.object({ [arrayName]: z.array(z.string()).describe('rows') }),
        };
        expect(
          lintCappedListTruncation(def).map((x) => x.rule),
          `${capField} / ${arrayName}`,
        ).toContain('capped-list-no-truncation');
      }
    });

    it('matches a cap declared in one branch of a discriminated-union input root', () => {
      const def = {
        name: 'multi_mode',
        input: z.discriminatedUnion('mode', [
          z.object({
            mode: z.literal('search').describe('mode'),
            maxResults: z.number().describe('cap'),
          }),
          z.object({ mode: z.literal('get').describe('mode'), id: z.string().describe('id') }),
        ]),
        output: z.object({ items: z.array(z.string()).describe('items') }),
      };
      expect(lintCappedListTruncation(def).map((x) => x.rule)).toContain(
        'capped-list-no-truncation',
      );
    });

    it('still warns on a bare cursor, which can echo the one the call sent', () => {
      const d = lintCappedListTruncation(
        cappedDef({ outputExtra: { cursor: z.string().optional().describe('cursor') } }),
      );
      expect(d.map((x) => x.rule)).toEqual(['capped-list-no-truncation']);
    });

    it('still warns on a total* key other than totalCount', () => {
      const totalMatches = { totalMatches: z.number().describe('matches') };
      expect(
        lintCappedListTruncation(cappedDef({ outputExtra: totalMatches })).map((x) => x.rule),
      ).toEqual(['capped-list-no-truncation']);
      expect(
        lintCappedListTruncation(cappedDef({ enrichment: totalMatches })).map((x) => x.rule),
      ).toEqual(['capped-list-no-truncation']);
    });

    it('still warns on a continuation field nested below the output root', () => {
      const d = lintCappedListTruncation(
        cappedDef({
          outputExtra: {
            pagination: z
              .object({
                nextOffset: z.number().optional().describe('next offset'),
                hasMore: z.boolean().describe('more remain'),
              })
              .describe('paging'),
          },
        }),
      );
      expect(d.map((x) => x.rule)).toEqual(['capped-list-no-truncation']);
    });

    it('names the continuation fields as a disclosure option in the message', () => {
      const message = lintCappedListTruncation(cappedDef())[0]?.message ?? '';
      for (const key of ['nextCursor', 'nextOffset', 'nextPageToken', 'hasMore']) {
        expect(message).toContain(`\`${key}\``);
      }
    });
  });

  describe('does not fire for a max_ input that bounds something other than the list', () => {
    it('stays silent for value bounds and secondary budgets', () => {
      // `max_<noun>` is a bound on a value or on work done, not on how many
      // rows come back — the counted noun names neither a returned array nor a
      // generic result container.
      for (const [capField, arrayName] of [
        ['max_depth_km', 'nodes'],
        ['maxLat', 'nodes'],
        ['max_date', 'filings'],
        ['max_magnitude', 'events'],
        ['max_upload_mbps', 'providers'],
        ['max_ma', 'occurrences'],
        ['max_amount', 'receipts'],
        ['max_phase', 'molecules'],
        ['max_court_lookups', 'matches'],
        ['maxCharacters', 'articles'],
        ['max_tokens', 'proposals'],
      ] as const) {
        const def = {
          name: 'tool',
          input: z.object({ [capField]: z.number().describe('bound') }),
          output: z.object({ [arrayName]: z.array(z.string()).describe('rows') }),
        };
        expect(lintCappedListTruncation(def), `${capField} / ${arrayName}`).toHaveLength(0);
      }
    });

    it('accepted false negative: a domain cap naming neither an array nor a container', () => {
      // `max_studies` returning `documents` goes silent — nothing in the
      // declaration separates it from `max_depth_km`. The allowlist suppresses,
      // it never enables, so this one is a cost, not a knob.
      const def = {
        name: 'search_studies',
        input: z.object({ max_studies: z.number().describe('cap') }),
        output: z.object({ documents: z.array(z.string()).describe('documents') }),
      };
      expect(lintCappedListTruncation(def)).toHaveLength(0);
    });

    it('names only the qualifying cap fields in the message', () => {
      const def = {
        name: 'search_nodes',
        input: z.object({
          max_depth_km: z.number().describe('bound'),
          max_results: z.number().describe('cap'),
        }),
        output: z.object({ nodes: z.array(z.string()).describe('nodes') }),
      };
      const message = lintCappedListTruncation(def)[0]?.message ?? '';
      expect(message).toContain('max_results');
      expect(message).not.toContain('max_depth_km');
    });
  });

  describe('silent when disclosure is present', () => {
    it('passes when enrichment has truncated key', () => {
      const d = lintCappedListTruncation(
        cappedDef({ enrichment: { truncated: z.boolean().describe('truncated') } }),
      );
      expect(d).toHaveLength(0);
    });

    it('passes when enrichment has totalCount key (enrich.total() convention)', () => {
      const d = lintCappedListTruncation(
        cappedDef({ enrichment: { totalCount: z.number().describe('total') } }),
      );
      expect(d).toHaveLength(0);
    });

    it('passes when output has truncated key', () => {
      const d = lintCappedListTruncation(
        cappedDef({ outputExtra: { truncated: z.boolean().describe('truncated') } }),
      );
      expect(d).toHaveLength(0);
    });

    it('passes when output has totalCount key', () => {
      const d = lintCappedListTruncation(
        cappedDef({ outputExtra: { totalCount: z.number().describe('total') } }),
      );
      expect(d).toHaveLength(0);
    });

    it('passes on a continuation field at the output root or in enrichment, either case style', () => {
      for (const key of [
        'nextCursor',
        'next_cursor',
        'nextOffset',
        'next_offset',
        'nextPageToken',
        'next_page_token',
        'hasMore',
        'has_more',
      ]) {
        const field = { [key]: z.string().optional().describe('continuation') };
        expect(
          lintCappedListTruncation(cappedDef({ outputExtra: field })),
          `output.${key}`,
        ).toEqual([]);
        expect(
          lintCappedListTruncation(cappedDef({ enrichment: field })),
          `enrichment.${key}`,
        ).toEqual([]);
      }
    });

    it('passes on a cursor echo paired with has_more', () => {
      const d = lintCappedListTruncation(
        cappedDef({
          outputExtra: {
            cursor: z.string().optional().describe('cursor'),
            has_more: z.boolean().describe('more remain'),
          },
        }),
      );
      expect(d).toEqual([]);
    });

    it('passes through validateDefinitions for a paged tool with a domain total and nextOffset', () => {
      // A domain-named total is not disclosure on its own; the continuation is.
      const searchThemes = tool('search_themes', {
        description: 'Search the theme list.',
        input: z.object({
          query: z.string().describe('Theme text to match'),
          limit: z.number().describe('Themes to return'),
        }),
        output: z.object({
          themes: z.array(z.string().describe('Theme code')).describe('Matching themes'),
          totalMatches: z.number().describe('Themes matching the query'),
          nextOffset: z.number().optional().describe('Offset of the next page, while more remain'),
        }),
        handler: async () => ({ themes: [], totalMatches: 0 }),
      });
      const report = validateDefinitions({ tools: [searchThemes] });
      expect(report.warnings.map((w) => w.rule)).not.toContain('capped-list-no-truncation');
    });
  });

  describe('suppression knobs', () => {
    it('truncationAllowlist by name suppresses the rule', () => {
      const d = lintCappedListTruncation(cappedDef({ name: 'search_results' }), {
        truncationAllowlist: ['search_results'],
      });
      expect(d).toHaveLength(0);
    });

    it('false disables the rule entirely', () => {
      const d = lintCappedListTruncation(cappedDef(), { truncationAllowlist: false });
      expect(d).toHaveLength(0);
    });

    it('allowlist does not suppress other tool names', () => {
      const d = lintCappedListTruncation(cappedDef({ name: 'other_tool' }), {
        truncationAllowlist: ['search_results'],
      });
      expect(d).toHaveLength(1);
    });
  });

  describe('does not fire when shape does not match', () => {
    it('no cap-like input field → silent', () => {
      const def = {
        name: 'plain',
        input: z.object({ query: z.string().describe('q') }),
        output: z.object({ items: z.array(z.string()).describe('items') }),
      };
      expect(lintCappedListTruncation(def)).toHaveLength(0);
    });

    it('cap-like field but no array output → silent', () => {
      const def = {
        name: 'counter',
        input: z.object({ limit: z.number().describe('limit') }),
        output: z.object({ count: z.number().describe('count') }),
      };
      expect(lintCappedListTruncation(def)).toHaveLength(0);
    });

    it('leaves ordinary domain field names alone', () => {
      // Widening the shape must not sweep in generic nouns — a false positive
      // here is the failure mode that matters on this side of the rule.
      for (const plainField of [
        'count',
        'size',
        'n',
        'records',
        'rows',
        'total',
        'pageCount',
        'maximum',
        'maxwell',
        'climate',
      ]) {
        const def = {
          name: 'tool',
          input: z.object({ [plainField]: z.number().describe('not a cap') }),
          output: z.object({ items: z.array(z.string()).describe('items') }),
        };
        expect(lintCappedListTruncation(def), plainField).toHaveLength(0);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// The documented outline-on-overflow `output` shape (#271)
// ---------------------------------------------------------------------------

describe('the documented outline-on-overflow output shape', () => {
  /** A tool whose `output` copies the `OUTLINE_VARIANT` JSDoc snippet. */
  const getLabel = tool('get_label', {
    description: 'Fetch a label. Returns the full record, or a section outline when it overflows.',
    input: z.object({ query: z.string().describe('Label query') }),
    output: z.object({
      kind: z
        .enum(['full', 'outline'])
        .describe('Whether the full record or a section outline was returned'),
      id: z.string().optional().describe('Label identifier'),
      sections: z
        .array(OUTLINE_VARIANT.shape.sections.element.describe('One section of the record'))
        .optional()
        .describe('Available sections, largest first'),
      notice: OUTLINE_VARIANT.shape.notice.optional(),
    }),
    handler: async (input) => ({ kind: 'full' as const, id: input.query }),
    format: (r) => [
      { type: 'text', text: `**Mode:** ${r.kind}` },
      ...(r.id ? [{ type: 'text' as const, text: `**ID:** ${r.id}` }] : []),
      ...(r.sections
        ? formatOutline({ kind: 'outline', sections: r.sections, notice: r.notice ?? '' })
        : []),
    ],
  });

  it('lints with zero diagnostics', () => {
    const report = validateDefinitions({ tools: [getLabel] });
    expect([...report.errors, ...report.warnings]).toEqual([]);
  });

  it('still warns on a notice with no sections arm and no enrichment block', () => {
    const noticeOnly = tool('search', {
      description: 'Search records and report an empty-result notice.',
      input: z.object({ query: z.string().describe('Search query') }),
      output: z.object({
        items: z.array(z.string()).describe('Matching record names'),
        notice: z.string().optional().describe('Why the result is empty'),
      }),
      handler: async () => ({ items: [] }),
      format: (r) => [{ type: 'text', text: [...r.items, r.notice ?? ''].join('\n') }],
    });
    const report = validateDefinitions({ tools: [noticeOnly] });
    expect(report.warnings.map((d) => d.rule)).toEqual(['enrichment-prefer-block']);
  });
});

describe('malformed def entries', () => {
  it('lintEnrichmentContract returns [] instead of throwing on a null/undefined def', () => {
    expect(() => lintEnrichmentContract(null, 'tool', 'x')).not.toThrow();
    expect(lintEnrichmentContract(null, 'tool', 'x')).toEqual([]);
    expect(lintEnrichmentContract(undefined, 'tool', 'x')).toEqual([]);
  });

  it('lintCappedListTruncation returns [] instead of throwing on a null/undefined def', () => {
    expect(() => lintCappedListTruncation(null)).not.toThrow();
    expect(lintCappedListTruncation(null)).toEqual([]);
    expect(lintCappedListTruncation(undefined)).toEqual([]);
  });
});
