/**
 * @fileoverview Tests for the canvas SQL gate. Validates its layers of
 * enforcement (function deny-lists, statement count, statement type, parse-tree
 * function check, plan-walk allowlist) and the identifier helpers. The gate
 * itself is engine-agnostic — these tests use hand-crafted parse-tree and plan
 * JSON without invoking DuckDB.
 * @module tests/unit/canvas/sqlGate.test
 */

import { describe, expect, it } from 'vitest';
import { classifyAndBuildToolErrorResult } from '@/mcp-server/tools/utils/toolResult.js';
import {
  ALLOWED_PLAN_OPERATORS,
  ALLOWED_STATEMENT_TYPES,
  assertNoDeniedFunctions,
  assertNoDeniedParsedFunctions,
  assertNoMacroSystemCatalogs,
  assertNoPivot,
  assertNoSystemCatalogs,
  assertPlanReadOnly,
  assertQueryNesting,
  assertReadOnlyQuery,
  assertSelectOnly,
  assertValidIdentifier,
  BARE_FUNCTION_KEYWORDS,
  collectDisallowedOperators,
  collectPlanViolations,
  DENIED_BARE_KEYWORDS,
  DENIED_PARSED_FUNCTIONS,
  DENIED_TABLE_FUNCTIONS,
  findFileReference,
  INTERNAL_METADATA_VIEWS,
  isReadShaped,
  MAX_QUERY_NESTING,
  quoteIdentifier,
  SQL_GATE_REASONS,
  type SqlGateReason,
} from '@/services/canvas/core/sqlGate.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { readCommonMark } from '../../../helpers/commonmark.js';
import { CPU_COST_TIMEOUT_MS, expectLinearCost } from '../../../helpers/cpu-time.js';

const validSelectPlan = {
  name: 'PROJECTION',
  children: [
    {
      name: 'FILTER',
      children: [{ name: 'SEQ_SCAN' }],
    },
  ],
};

describe('sqlGate · assertReadOnlyQuery', () => {
  it('accepts a SELECT with allowlisted plan operators', () => {
    expect(() =>
      assertReadOnlyQuery({
        statementCount: 1,
        statementType: 'SELECT',
        planJson: validSelectPlan,
      }),
    ).not.toThrow();
  });

  it('rejects multi-statement input', () => {
    expect(() =>
      assertReadOnlyQuery({
        statementCount: 2,
        statementType: 'SELECT',
        planJson: validSelectPlan,
      }),
    ).toThrow(/exactly one SQL statement/i);
  });

  it.each([
    'INSERT',
    'UPDATE',
    'DELETE',
    'CREATE',
    'DROP',
    'ALTER',
    'COPY',
    'PRAGMA',
    'ATTACH',
    'DETACH',
    'LOAD',
    'EXECUTE',
    'SET',
    'VACUUM',
    'CALL',
    'MULTI',
    'UNKNOWN',
  ])('rejects non-SELECT statement type: %s', (statementType) => {
    expect(() =>
      assertReadOnlyQuery({
        statementCount: 1,
        statementType,
        planJson: validSelectPlan,
      }),
    ).toThrow(/Canvas query must be SELECT/);
  });

  it('rejects plans containing disallowed operators', () => {
    const plan = {
      name: 'PROJECTION',
      children: [{ name: 'COPY_TO_FILE' }, { name: 'INSERT' }],
    };
    let caught: unknown;
    try {
      assertReadOnlyQuery({
        statementCount: 1,
        statementType: 'SELECT',
        planJson: plan,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data;
    expect(data?.reason).toBe('plan_operator_not_allowed');
    expect(data?.operators).toEqual(['COPY_TO_FILE', 'INSERT']);
  });

  it('handles plans where operator is on `operator_type` instead of `name`', () => {
    const plan = {
      operator_type: 'projection',
      children: [{ operator_type: 'seq_scan' }],
    };
    expect(() =>
      assertReadOnlyQuery({
        statementCount: 1,
        statementType: 'SELECT',
        planJson: plan,
      }),
    ).not.toThrow();
  });
});

describe('sqlGate · collectDisallowedOperators', () => {
  it('returns empty set for a clean plan', () => {
    expect(collectDisallowedOperators(validSelectPlan).size).toBe(0);
  });

  it('walks nested children', () => {
    const plan = {
      name: 'PROJECTION',
      children: [
        {
          name: 'HASH_JOIN',
          children: [{ name: 'SEQ_SCAN' }, { name: 'INSERT' }],
        },
      ],
    };
    expect([...collectDisallowedOperators(plan)]).toEqual(['INSERT']);
  });

  it('walks `child` and `inputs` keys too', () => {
    const plan = {
      name: 'PROJECTION',
      child: { name: 'COPY_TO_FILE' },
      inputs: [{ name: 'PRAGMA' }],
    };
    expect([...collectDisallowedOperators(plan)].sort()).toEqual(['COPY_TO_FILE', 'PRAGMA']);
  });

  it('tolerates non-object/non-array nodes', () => {
    expect(() => collectDisallowedOperators(null)).not.toThrow();
    expect(() => collectDisallowedOperators('string')).not.toThrow();
    expect(() => collectDisallowedOperators(42)).not.toThrow();
  });
});

describe('sqlGate · assertValidIdentifier', () => {
  it('accepts standard SQL identifiers', () => {
    for (const name of ['users', 'germplasm', 'col_1', 'a1', '_underscore']) {
      expect(() => assertValidIdentifier(name, 'table')).not.toThrow();
    }
  });

  it('rejects empty strings', () => {
    expect(() => assertValidIdentifier('', 'table')).toThrow(/non-empty string/);
  });

  it.each(['1leading_digit', 'has space', 'has-dash', 'has.dot', 'has;semi', 'a"b'])(
    'rejects non-identifier shape: %s',
    (name) => {
      expect(() => assertValidIdentifier(name, 'table')).toThrow(/invalid/i);
    },
  );

  it('rejects reserved keywords', () => {
    expect(() => assertValidIdentifier('select', 'table')).toThrow(/reserved/i);
    expect(() => assertValidIdentifier('FROM', 'column')).toThrow(/reserved/i);
  });

  it('caps length at 63', () => {
    const atCap = 'a'.repeat(63);
    const overCap = 'a'.repeat(64);
    expect(() => assertValidIdentifier(atCap, 'table')).not.toThrow();
    expect(() => assertValidIdentifier(overCap, 'table')).toThrow(/invalid/i);
  });
});

describe('sqlGate · quoteIdentifier', () => {
  it('wraps in double quotes', () => {
    expect(quoteIdentifier('users')).toBe('"users"');
  });

  it('escapes embedded double quotes by doubling', () => {
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
  });
});

describe('sqlGate · assertNoDeniedFunctions (issue #100)', () => {
  it.each([
    'read_json',
    'read_json_auto',
    'read_json_objects',
    'read_ndjson',
    'read_parquet',
    'parquet_scan',
    'parquet_metadata',
    'read_csv',
    'read_text',
    'read_blob',
    'glob',
    'iceberg_scan',
    'delta_scan',
    'postgres_scan',
    'sqlite_scan',
  ])('rejects %s function calls', (fn) => {
    let caught: unknown;
    try {
      assertNoDeniedFunctions(`SELECT * FROM ${fn}('/etc/passwd')`);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string; function: string };
    expect(data.reason).toBe('denied_function');
    expect(data.function).toBe(fn);
  });

  it('matches case-insensitively', () => {
    expect(() => assertNoDeniedFunctions("SELECT * FROM Read_Json('/x')")).toThrow(
      /disallowed table function/,
    );
    expect(() => assertNoDeniedFunctions("SELECT * FROM READ_PARQUET('/x')")).toThrow(
      /disallowed table function/,
    );
  });

  it('tolerates whitespace between name and paren', () => {
    expect(() => assertNoDeniedFunctions("SELECT * FROM read_json   ('/x')")).toThrow(
      /disallowed table function/,
    );
    expect(() => assertNoDeniedFunctions("SELECT * FROM read_json\n('/x')")).toThrow(
      /disallowed table function/,
    );
  });

  it('blocks calls hidden behind block comments', () => {
    expect(() => assertNoDeniedFunctions("SELECT * FROM read_json /* hide */ ('/x')")).toThrow(
      /disallowed table function/,
    );
  });

  it('blocks calls preceded by line comments', () => {
    expect(() => assertNoDeniedFunctions("-- some comment\nSELECT * FROM read_json('/x')")).toThrow(
      /disallowed table function/,
    );
  });

  it('does not match the function name appearing only inside a string literal', () => {
    expect(() =>
      assertNoDeniedFunctions("SELECT 'read_json(/etc/passwd)' AS s FROM t"),
    ).not.toThrow();
  });

  it('does not match bare identifier mentions (no parens)', () => {
    expect(() => assertNoDeniedFunctions('SELECT read_json FROM t')).not.toThrow();
  });

  it('handles undefined / empty SQL gracefully', () => {
    expect(() => assertNoDeniedFunctions('')).not.toThrow();
    expect(() => assertNoDeniedFunctions(undefined as unknown as string)).not.toThrow();
  });
});

/**
 * A plan node as `EXPLAIN (FORMAT JSON)` emits it on DuckDB v1.5.6 and v2.0.0:
 * `extra_info` is an object, and a table-function scan names its function
 * under `Function`.
 */
const scanNode = (name: string, extraInfo: Record<string, unknown>, children: unknown[] = []) => ({
  name,
  children,
  extra_info: extraInfo,
});

describe('sqlGate · plan-walk denied-function rescan (issue #100)', () => {
  it('rejects plans whose extra_info names a deny-listed function bare', () => {
    const plan = {
      name: 'PROJECTION',
      children: [
        scanNode('SEQ_SCAN', {
          Function: 'READ_JSON',
          Projections: ['a'],
          'Estimated Cardinality': '1',
        }),
      ],
    };
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string; functions: string[] };
    expect(data.reason).toBe('denied_function_in_plan');
    expect(data.functions).toContain('read_json');
  });

  it('rejects plans whose function field names a deny-listed function', () => {
    const plan = {
      name: 'SEQ_SCAN',
      function: 'read_parquet',
    };
    expect(() => assertPlanReadOnly(plan)).toThrow(/disallowed table function in plan/);
  });

  it('rejects plans whose function call appears in non-metadata string fields', () => {
    const plan = {
      name: 'PROJECTION',
      // a non-metadata string field — uses call-shape regex
      description: "Computes read_json('/etc/passwd')",
    };
    expect(() => assertPlanReadOnly(plan)).toThrow(/disallowed table function in plan/);
  });

  it('does not false-positive on non-metadata string fields with bare function name', () => {
    const plan = {
      name: 'PROJECTION',
      // Bare 'read_json' in a non-metadata field — call-shape regex
      // won't match without parens, so this passes (defense is the SQL pre-scan).
      description: 'Bare mention: read_json',
      children: [{ name: 'SEQ_SCAN' }],
    };
    expect(() => assertPlanReadOnly(plan)).not.toThrow();
  });

  it('reports the denied-function violation before the operator violation', () => {
    const plan = scanNode('COPY_TO_FILE', { Function: 'READ_JSON' });
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    expect((caught as McpError).data?.reason).toBe('denied_function_in_plan');
  });
});

describe('sqlGate · collectPlanViolations', () => {
  it('returns empty sets for a clean plan', () => {
    const result = collectPlanViolations(validSelectPlan);
    expect(result.offending.size).toBe(0);
    expect(result.deniedFunctions.size).toBe(0);
  });

  it('separately reports operator and function violations on the same plan', () => {
    const plan = {
      name: 'PROJECTION',
      children: [scanNode('COPY_TO_FILE', { Function: 'READ_JSON' }), { name: 'SEQ_SCAN' }],
    };
    const result = collectPlanViolations(plan);
    expect([...result.offending]).toEqual(['COPY_TO_FILE']);
    expect([...result.deniedFunctions]).toEqual(['read_json']);
  });
});

/**
 * Plans captured from `EXPLAIN (FORMAT JSON)` on DuckDB v2.0.0 (v1.5.6 emits
 * the same nodes, except that it plans `SHOW t` as a `COLUMN_DATA_SCAN`).
 */
describe('sqlGate · the plan walk reads the function each scan names', () => {
  it.each([
    [
      'a file reader',
      [
        scanNode('READ_CSV', {
          Function: 'READ_CSV',
          Projections: ['k', 'n'],
          'Estimated Cardinality': '0',
        }),
      ],
      ['read_csv'],
      ['READ_CSV'],
    ],
    [
      'a replacement scan over a path',
      [
        scanNode('READ_CSV_AUTO', {
          Function: 'READ_CSV_AUTO',
          Projections: ['k', 'n'],
          'Estimated Cardinality': '0',
        }),
      ],
      ['read_csv_auto'],
      ['READ_CSV_AUTO'],
    ],
    [
      'a pragma metadata function',
      [scanNode('PRAGMA_VERSION', { Function: 'PRAGMA_VERSION', 'Estimated Cardinality': '1' })],
      ['pragma_version'],
      ['PRAGMA_VERSION'],
    ],
    [
      'a reader under an allowlisted scan operator',
      [scanNode('SEQ_SCAN', { Function: 'READ_PARQUET', 'Estimated Cardinality': '1' })],
      ['read_parquet'],
      [],
    ],
    [
      'a pragma function under an allowlisted operator of another name',
      [scanNode('SEQ_SCAN', { Function: 'PRAGMA_SHOW', 'Estimated Cardinality': '1' })],
      ['pragma_show'],
      [],
    ],
    [
      'a function named under a lowercase key',
      [scanNode('TABLE_SCAN', { function_name: 'read_text' })],
      ['read_text'],
      [],
    ],
  ])('reports %s', (_label, plan, functions, operators) => {
    const { deniedFunctions, offending } = collectPlanViolations(plan);
    expect([...deniedFunctions]).toEqual(functions);
    expect([...offending]).toEqual(operators);
    const err = gateRejection(() => assertPlanReadOnly(plan));
    expect(err.data?.reason).toBe('denied_function_in_plan');
    expect(err.data?.functions).toEqual(functions);
  });

  it.each([
    [
      'SHOW over a staged table',
      [scanNode('PRAGMA_SHOW', { Function: 'PRAGMA_SHOW', 'Estimated Cardinality': '1' })],
    ],
    [
      'columns aliased after deny-listed functions',
      [
        scanNode(
          'PROJECTION',
          { Projections: ['read_json', 'pragma_version'], 'Estimated Cardinality': '1' },
          [
            scanNode('SEQ_SCAN', {
              Table: 'memory.main.t',
              Type: 'Sequential Scan',
              Projections: 'x',
              'Estimated Cardinality': '1',
            }),
          ],
        ),
      ],
    ],
    [
      'a filter comparing a column to a literal that spells a call',
      [
        scanNode('FILTER', { Expression: "(s != 'read_csv(x)')", 'Estimated Cardinality': '1' }, [
          scanNode('SEQ_SCAN', {
            Table: 'memory.main.t',
            Type: 'Sequential Scan',
            Projections: ['s', 'x'],
          }),
        ]),
      ],
    ],
    [
      'non-string extra_info values',
      [scanNode('SEQ_SCAN', { Function: 42, Projections: [['read_csv']], Filters: null })],
    ],
    ['a range() series', [scanNode('RANGE', { Function: 'RANGE', 'Estimated Cardinality': '3' })]],
    [
      'a generate_series() series',
      [scanNode('GENERATE_SERIES', { Function: 'GENERATE_SERIES', 'Estimated Cardinality': '3' })],
    ],
  ])('passes %s', (_label, plan) => {
    expect(collectPlanViolations(plan)).toEqual({
      offending: new Set(),
      deniedFunctions: new Set(),
    });
    expect(() => assertPlanReadOnly(plan)).not.toThrow();
  });
});

describe('sqlGate · DENIED_TABLE_FUNCTIONS', () => {
  // Pre-staged hardening for issue #106 — block GDAL-backed file readers and
  // index-internals dumpers the moment anyone enables the spatial extension.
  it.each(['st_read', 'st_drivers', 'rtree_index_dump'])(
    'pre-stages spatial deny for %s (issue #106)',
    (fn) => {
      expect(DENIED_TABLE_FUNCTIONS.has(fn)).toBe(true);
      expect(() => assertNoDeniedFunctions(`SELECT * FROM ${fn}('/etc/passwd')`)).toThrow(
        /disallowed table function/i,
      );
    },
  );

  // File-reading table functions DuckDB v1.5.6 lists in duckdb_functions().
  it.each(['read_duckdb', 'parquet_bloom_probe', 'parquet_full_metadata'])(
    'denies the v1.5.6 file reader %s by name',
    (fn) => {
      expect(DENIED_TABLE_FUNCTIONS.has(fn)).toBe(true);
      expect(() => assertNoDeniedFunctions(`SELECT * FROM ${fn}('/etc/passwd')`)).toThrow(
        /disallowed table function/i,
      );
    },
  );

  // File-reading table functions new in DuckDB v2.0.0's duckdb_functions().
  it.each(['read_single_csv_file', 'read_single_json_file', 'read_single_parquet_file'])(
    'denies the v2.0.0 file reader %s by name',
    (fn) => {
      expect(DENIED_TABLE_FUNCTIONS.has(fn)).toBe(true);
      expect(() => assertNoDeniedFunctions(`SELECT * FROM ${fn}('/etc/passwd')`)).toThrow(
        /disallowed table function/i,
      );
      expect(ALLOWED_PLAN_OPERATORS.has(fn.toUpperCase())).toBe(false);
    },
  );
});

/**
 * Parse-tree fixtures in the shape `json_serialize_sql` emits on DuckDB
 * v1.5.6: a function call is an object with `class: 'FUNCTION'` and a
 * lowercased `function_name`; a table function wraps one under `function`.
 */
const constant = (value: string) => ({
  class: 'CONSTANT',
  type: 'VALUE_CONSTANT',
  alias: '',
  value: { type: { id: 'VARCHAR', type_info: null }, is_null: false, value },
});
const columnRef = (name: string) => ({
  class: 'COLUMN_REF',
  type: 'COLUMN_REF',
  alias: '',
  column_names: [name],
});
const call = (name: string, ...children: unknown[]) => ({
  class: 'FUNCTION',
  type: 'FUNCTION',
  function_name: name,
  schema: '',
  catalog: '',
  children,
});
const selectNode = (selectList: unknown[], fromTable: unknown = { type: 'EMPTY' }) => ({
  type: 'SELECT_NODE',
  select_list: selectList,
  from_table: fromTable,
  where_clause: null,
});
const parseTree = (node: unknown) => ({ error: false, statements: [{ node }] });

describe('sqlGate · assertNoDeniedParsedFunctions', () => {
  it.each([...DENIED_PARSED_FUNCTIONS])('refuses %s as denied_function', (fn) => {
    const err = gateRejection(() =>
      assertNoDeniedParsedFunctions(parseTree(selectNode([call(fn, columnRef('x'))]))),
    );
    expect(err.data?.reason).toBe('denied_function');
    expect(err.data?.function).toBe(fn);
    expect(err.message).toBe(
      `Canvas query references disallowed function: ${fn}. Functions that read engine settings, change engine state, or run SQL or name a table from a string, are not permitted.`,
    );
  });

  it('covers every scalar that reads a setting, the string-named runners, and the external-resource functions', () => {
    expect([...DENIED_PARSED_FUNCTIONS].sort()).toEqual([
      'create_external_resource',
      'current_schema',
      'current_schemas',
      'current_setting',
      'deregister_external_resource',
      'destroy_external_resource',
      'in_search_path',
      'index_key',
      'json_execute_serialized_sql',
      'json_serialize_plan',
      'query',
      'query_table',
      'register_external_resource',
      'register_external_resource_type',
    ]);
  });

  it.each([...DENIED_TABLE_FUNCTIONS])(
    'refuses the file reader %s by name, as the text scan does',
    (fn) => {
      const tree = parseTree(
        selectNode([{ class: 'STAR', type: 'STAR' }], {
          type: 'TABLE_FUNCTION',
          function: call(fn, constant('/x')),
        }),
      );
      const err = gateRejection(() => assertNoDeniedParsedFunctions(tree));
      expect(err.data?.reason).toBe('denied_function');
      expect(err.data?.function).toBe(fn);
      expect(err.message).toBe(
        `Canvas query references disallowed table function: ${fn}. File-reading and external-data functions are not permitted.`,
      );
    },
  );

  it('finds a call nested in a subquery inside a join, inside another call', () => {
    const tree = parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'JOIN',
        left: { type: 'BASE_TABLE', table_name: 't' },
        right: {
          type: 'SUBQUERY',
          subquery: {
            node: selectNode([
              call('upper', call('lower', call('current_setting', constant('x')))),
            ]),
          },
        },
      }),
    );
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe(
      'current_setting',
    );
  });

  it('finds query() as a table function in FROM', () => {
    const tree = parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'TABLE_FUNCTION',
        function: call('query', call('concat', constant('SELECT 1'), constant(''))),
      }),
    );
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe('query');
  });

  it('matches the function name case-insensitively', () => {
    const tree = parseTree(selectNode([call('CURRENT_SETTING', constant('x'))]));
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe(
      'current_setting',
    );
  });

  it('passes a tree that names the function only as data or as a column', () => {
    const tree = parseTree(
      selectNode([
        constant('current_setting(temp_directory)'),
        { class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: ['query'] },
        call('upper', constant('query(SELECT 1)')),
        { class: 'FUNCTION', function_name: 42 },
      ]),
    );
    expect(() => assertNoDeniedParsedFunctions(tree)).not.toThrow();
  });

  it('passes a tree of allowed calls, and tolerates degenerate input', () => {
    expect(() =>
      assertNoDeniedParsedFunctions(parseTree(selectNode([call('sum', constant('1'))]))),
    ).not.toThrow();
    expect(() => assertNoDeniedParsedFunctions(null)).not.toThrow();
    expect(() => assertNoDeniedParsedFunctions('not-a-tree')).not.toThrow();
  });
});

const BARE_CURRENT_SCHEMA_MESSAGE =
  'Canvas query references current_schema unqualified. DuckDB reads that as the current_schema() function unless a column of that name is in scope, so the canvas refuses it either way.';
const BARE_CURRENT_SCHEMA_HINT =
  'Qualify a column named current_schema with its table (<table>.current_schema), or remove the reference — the current_schema() function is not available.';

describe('sqlGate · assertNoDeniedParsedFunctions · bare function keywords', () => {
  const baseTable = (table_name: string) => ({ type: 'BASE_TABLE', table_name });
  const qualifiedRef = (...parts: string[]) => ({
    class: 'COLUMN_REF',
    type: 'COLUMN_REF',
    alias: '',
    column_names: parts,
  });

  it('names current_schema as the one denied function DuckDB binds bare', () => {
    expect([...DENIED_BARE_KEYWORDS]).toEqual(['current_schema']);
    for (const name of DENIED_BARE_KEYWORDS) expect(DENIED_PARSED_FUNCTIONS.has(name)).toBe(true);
  });

  it('lists the names DuckDB v1.5.6 and v2.0.0 bind without parentheses', () => {
    expect([...BARE_FUNCTION_KEYWORDS].sort()).toEqual([
      'current_catalog',
      'current_date',
      'current_role',
      'current_schema',
      'current_time',
      'current_timestamp',
      'current_user',
      'localtime',
      'localtimestamp',
      'session_user',
      'user',
    ]);
  });

  it.each([
    ['lowercase', 'current_schema'],
    ['quoted uppercase', 'CURRENT_SCHEMA'],
    ['mixed case', 'Current_Schema'],
  ])(
    'refuses an unqualified %s current_schema, telling the caller to qualify a column',
    (_label, name) => {
      const err = gateRejection(() =>
        assertNoDeniedParsedFunctions(parseTree(selectNode([columnRef(name)]))),
      );
      expect(err.data?.reason).toBe('denied_function');
      expect(err.data?.function).toBe('current_schema');
      expect(err.message).toBe(BARE_CURRENT_SCHEMA_MESSAGE);
      expect((err.data?.recovery as { hint?: string } | undefined)?.hint).toBe(
        BARE_CURRENT_SCHEMA_HINT,
      );
    },
  );

  it('keeps the call message and the catalog hint for current_schema()', () => {
    const err = gateRejection(() =>
      assertNoDeniedParsedFunctions(parseTree(selectNode([call('current_schema')]))),
    );
    expect(err.data?.function).toBe('current_schema');
    expect(err.message).toBe(
      'Canvas query references disallowed function: current_schema. Functions that read engine settings, change engine state, or run SQL or name a table from a string, are not permitted.',
    );
    expect((err.data?.recovery as { hint?: string } | undefined)?.hint).toBe(
      'Remove the function the message names — only the staged tables are queryable.',
    );
  });

  it('renders the bare refusal into tool error content[] with its own Recovery line', () => {
    const err = gateRejection(() =>
      assertNoDeniedParsedFunctions(parseTree(selectNode([columnRef('current_schema')]))),
    );
    const result = classifyAndBuildToolErrorResult(err);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(readCommonMark(text)).toBe(
      `Error: ${BARE_CURRENT_SCHEMA_MESSAGE}\n\nRecovery: ${BARE_CURRENT_SCHEMA_HINT}\n\n(reason denied_function)`,
    );
  });

  it('finds a bare current_schema in a WHERE comparison under an operator', () => {
    const tree = parseTree({
      ...selectNode([columnRef('x')], baseTable('t')),
      where_clause: {
        class: 'COMPARISON',
        type: 'COMPARE_EQUAL',
        left: { class: 'OPERATOR', type: 'ARRAY_EXTRACT', children: [columnRef('current_schema')] },
        right: constant('main'),
      },
    });
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe(
      'current_schema',
    );
  });

  it('passes current_schema qualified with its table, and as data or an alias', () => {
    const tree = parseTree(
      selectNode(
        [
          qualifiedRef('c', 'current_schema'),
          qualifiedRef('main', 'c', 'current_schema'),
          constant('current_schema'),
          { ...columnRef('x'), alias: 'current_schema' },
        ],
        baseTable('c'),
      ),
    );
    expect(() => assertNoDeniedParsedFunctions(tree)).not.toThrow();
  });

  it('passes unqualified columns named after other denied functions and other bare keywords', () => {
    const names = [
      ...[...DENIED_PARSED_FUNCTIONS].filter((fn) => fn !== 'current_schema'),
      ...[...BARE_FUNCTION_KEYWORDS].filter((name) => name !== 'current_schema'),
    ];
    const tree = parseTree(selectNode(names.map(columnRef), baseTable('q')));
    expect(() => assertNoDeniedParsedFunctions(tree)).not.toThrow();
  });
});

/** `query(...)` as a FROM-clause table function, the way DuckDB v1.5.6 serializes it. */
const queryFrom = (...args: unknown[]) =>
  parseTree(
    selectNode([{ class: 'STAR', type: 'STAR' }], {
      type: 'TABLE_FUNCTION',
      function: call('query', ...args),
    }),
  );

describe('sqlGate · assertNoDeniedParsedFunctions · query() over a string literal', () => {
  it('admits query() over one plain string literal and returns the literal', () => {
    expect(assertNoDeniedParsedFunctions(queryFrom(constant('SELECT x FROM t')))).toEqual([
      'SELECT x FROM t',
    ]);
  });

  it('returns every admitted literal, in walk order, wherever the calls sit', () => {
    const tree = parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'JOIN',
        left: { type: 'TABLE_FUNCTION', function: call('QUERY', constant('SELECT 1')) },
        right: {
          type: 'SUBQUERY',
          subquery: {
            node: selectNode([{ class: 'STAR', type: 'STAR' }], {
              type: 'TABLE_FUNCTION',
              function: call('query', constant("SELECT 'it''s'")),
            }),
          },
        },
      }),
    );
    expect(assertNoDeniedParsedFunctions(tree)).toEqual(['SELECT 1', "SELECT 'it''s'"]);
  });

  it('returns no literals for a tree without query()', () => {
    expect(
      assertNoDeniedParsedFunctions(parseTree(selectNode([call('sum', constant('1'))]))),
    ).toEqual([]);
  });

  it('still refuses a denied call elsewhere in a tree that holds an admitted query()', () => {
    const tree = parseTree(
      selectNode([call('current_setting', constant('x'))], {
        type: 'TABLE_FUNCTION',
        function: call('query', constant('SELECT 1')),
      }),
    );
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe(
      'current_setting',
    );
  });

  const typedConstant = (id: string, value: unknown, isNull = false) => ({
    class: 'CONSTANT',
    type: 'VALUE_CONSTANT',
    alias: '',
    value: { type: { id, type_info: null }, is_null: isNull, value },
  });

  it.each([
    ['a concatenation', [call('concat', constant('SELECT current_'), constant('setting(1)'))]],
    [
      'the || operator',
      [
        {
          class: 'FUNCTION',
          type: 'FUNCTION',
          alias: '',
          function_name: '||',
          children: [constant('a'), constant('b')],
        },
      ],
    ],
    [
      'a cast literal',
      [{ class: 'CAST', type: 'OPERATOR_CAST', alias: '', child: constant('SELECT 1') }],
    ],
    ['a column reference', [columnRef('sql_text')]],
    ['a parameter', [{ class: 'PARAMETER', type: 'VALUE_PARAMETER', alias: '', identifier: '1' }]],
    [
      'a collated literal',
      [{ class: 'COLLATE', type: 'COLLATE', alias: '', child: constant('SELECT 1') }],
    ],
    ['a named argument', [{ ...constant('SELECT 1'), alias: 'sql' }]],
    ['an integer constant', [typedConstant('INTEGER', 1)]],
    ['a NULL constant', [typedConstant('NULL', undefined, true)]],
    ['a constant missing its alias field', [{ ...constant('SELECT 1'), alias: undefined }]],
    ['two literals', [constant('SELECT 1'), constant('SELECT 2')]],
    ['no argument', []],
  ])('refuses query() over %s with the existing message and hint', (_label, args) => {
    const err = gateRejection(() => assertNoDeniedParsedFunctions(queryFrom(...args)));
    expect(err.data?.reason).toBe('denied_function');
    expect(err.data?.function).toBe('query');
    expect(err.message).toBe(
      'Canvas query references disallowed function: query. Functions that read engine settings, change engine state, or run SQL or name a table from a string, are not permitted.',
    );
    expect((err.data?.recovery as { hint?: string } | undefined)?.hint).toBe(
      'Remove the function the message names — only the staged tables are queryable.',
    );
  });

  /**
   * `query(...)` as DuckDB v2.0.0 serializes it: each argument under
   * `arguments[]` as `{ name, expression }`, a constant carrying
   * `literal: { kind, text }` instead of `value`.
   */
  const literal = (kind: string, text: string) => ({
    class: 'CONSTANT',
    type: 'VALUE_CONSTANT',
    alias: '',
    literal: { kind, text },
  });
  const argument = (expression: unknown, name = '') => ({ name, expression });
  const v2QueryFrom = (...args: unknown[]) =>
    parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'TABLE_FUNCTION',
        function: {
          class: 'FUNCTION',
          type: 'FUNCTION',
          function_name: 'query',
          schema: '',
          catalog: '',
          arguments: args,
          qualified_name: { path: ['query'] },
        },
      }),
    );

  it('admits query() over one plain string literal in the v2.0.0 argument shape', () => {
    expect(
      assertNoDeniedParsedFunctions(v2QueryFrom(argument(literal('STRING', 'SELECT x FROM t')))),
    ).toEqual(['SELECT x FROM t']);
  });

  it.each([
    ['a NULL literal', [argument(literal('NULL_LITERAL', ''))]],
    ['an integer literal', [argument(literal('INTEGER', '1'))]],
    ['a named argument', [argument({ ...literal('STRING', 'SELECT 1'), alias: 'sql' }, 'sql')]],
    [
      'a cast literal',
      [
        argument({
          class: 'CAST',
          type: 'OPERATOR_CAST',
          alias: '',
          child: literal('STRING', 'x'),
        }),
      ],
    ],
    [
      'two literals',
      [argument(literal('STRING', 'SELECT 1')), argument(literal('STRING', 'SELECT 2'))],
    ],
    ['no argument', []],
  ])('refuses query() over %s in the v2.0.0 argument shape', (_label, args) => {
    const err = gateRejection(() => assertNoDeniedParsedFunctions(v2QueryFrom(...args)));
    expect(err.data?.reason).toBe('denied_function');
    expect(err.data?.function).toBe('query');
  });

  it('refuses query_table() over a plain string literal', () => {
    const tree = parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'TABLE_FUNCTION',
        function: call('query_table', constant('t')),
      }),
    );
    expect(gateRejection(() => assertNoDeniedParsedFunctions(tree)).data?.function).toBe(
      'query_table',
    );
  });
});

describe('sqlGate · assertQueryNesting', () => {
  it('caps query() nesting at four levels', () => {
    expect(MAX_QUERY_NESTING).toBe(4);
  });

  it.each([1, 2, 3, 4])('admits a literal %i levels deep', (depth) => {
    expect(() => assertQueryNesting(depth)).not.toThrow();
  });

  it.each([5, 6, 50])('refuses a literal %i levels deep as denied_function', (depth) => {
    const err = gateRejection(() => assertQueryNesting(depth));
    expect(err.data?.reason).toBe('denied_function');
    expect(err.data?.function).toBe('query');
    expect(err.message).toBe('Canvas query nests query() more than 4 levels deep.');
  });
});

/** A `BASE_TABLE` reference as `json_serialize_sql` emits it on DuckDB v1.5.6. */
const tableRef = (table_name: string, schema_name = '', catalog_name = '') => ({
  type: 'BASE_TABLE',
  alias: '',
  schema_name,
  table_name,
  catalog_name,
});

/** A `histogram()` or `histogram_values()` table macro reading `children`. */
const macroFrom = (fn: 'histogram' | 'histogram_values', ...children: unknown[]) => ({
  type: 'TABLE_FUNCTION',
  function: call(fn, ...children),
});

describe('sqlGate · findFileReference', () => {
  it.each([
    ['a quoted path', tableRef('/srv/exports/a.csv'), '/srv/exports/a.csv'],
    ['a bare file name', tableRef('a.parquet'), 'a.parquet'],
    ['a path split into a schema and a table', tableRef('csv', 'a'), 'a.csv'],
    ['an unknown catalog', tableRef('t', 'main', 'other'), 'other.main.t'],
    ['a dotted name under a known schema', tableRef('a.csv', 'main'), 'main.a.csv'],
  ])('finds %s', (_label, from, name) => {
    expect(findFileReference(parseTree(selectNode([], from)))).toBe(name);
  });

  it('finds the subject of a DESCRIBE, nested in a subquery inside a join', () => {
    const describe = {
      type: 'SHOW_REF',
      show_type: 'DESCRIBE',
      table_name: '',
      query: selectNode([{ class: 'STAR', type: 'STAR' }], tableRef('a.json')),
    };
    const tree = parseTree(
      selectNode([], {
        type: 'JOIN',
        left: tableRef('t'),
        right: { type: 'SUBQUERY', subquery: { node: selectNode([], describe) } },
      }),
    );
    expect(findFileReference(tree)).toBe('a.json');
  });

  it('finds the subject of a SHOW the way DuckDB v2.0.0 writes it, on the SHOW_REF itself', () => {
    const show = {
      type: 'SHOW_REF',
      show_type: 'SHOW',
      table_name: '/srv/exports/a.csv',
      schema_name: '',
      catalog_name: '',
      query: null,
    };
    expect(findFileReference(parseTree(selectNode([], show)))).toBe('/srv/exports/a.csv');
    expect(
      findFileReference(parseTree(selectNode([], { ...show, table_name: 't' }))),
    ).toBeUndefined();
  });

  it.each([
    ['a staged table', tableRef('t')],
    ['a quoted name with spaces', tableRef('staged rows')],
    ['a schema-qualified table', tableRef('t', 'main')],
    ['a catalog-qualified table', tableRef('t', 'main', 'memory')],
    ['a catalog used as the schema', tableRef('t', 'memory')],
    ['a system catalog view', tableRef('tables', 'information_schema')],
    ['a pg_catalog table', tableRef('pg_class', 'pg_catalog')],
  ])('passes %s', (_label, from) => {
    expect(findFileReference(parseTree(selectNode([], from)))).toBeUndefined();
  });

  it('passes a path that appears only as data, and tolerates degenerate input', () => {
    const tree = parseTree(selectNode([constant('/srv/exports/a.csv')], tableRef('t')));
    expect(findFileReference(tree)).toBeUndefined();
    expect(findFileReference(null)).toBeUndefined();
    expect(findFileReference('not-a-tree')).toBeUndefined();
  });

  it.each([
    ['a dotted name', tableRef('a.b'), 'a.b'],
    ['a missing schema', tableRef('t', 'nos'), 'nos.t'],
    ['a missing catalog', tableRef('z', 'y', 'x'), 'x.y.z'],
  ])('passes over %s matching the skipped name', (_label, from, skip) => {
    expect(findFileReference(parseTree(selectNode([], from)), skip)).toBeUndefined();
  });

  it('still finds every other reference when one name is skipped, past the first level', () => {
    const tree = parseTree(
      selectNode([], {
        type: 'JOIN',
        left: tableRef('a.b'),
        right: { type: 'SUBQUERY', subquery: { node: selectNode([], tableRef('f.csv', 'srv')) } },
      }),
    );
    expect(findFileReference(tree, 'a.b')).toBe('srv.f.csv');
    expect(findFileReference(tree, 'srv.f.csv')).toBe('a.b');
    expect(findFileReference(tree, 'b')).toBe('a.b');
  });

  it.each(['main.t', 'main."t"', '"main".t', '"main"."t"', 'main."staged rows"', 'main.csv'])(
    'reads the macro source string %j as a table in the main schema',
    (source) => {
      const from = macroFrom('histogram', constant(source), columnRef('x'));
      expect(findFileReference(parseTree(selectNode([], from)))).toBeUndefined();
    },
  );

  it.each([
    'MAIN.t',
    'memory.t',
    'memory.main.t',
    'temp.csv',
    'main.a.csv',
    'main/t',
    '"main.t"',
    'main."say ""hi"""',
    'main.',
  ])('finds the macro source string %j as a file', (source) => {
    const from = macroFrom('histogram_values', constant(source), columnRef('x'));
    expect(findFileReference(parseTree(selectNode([], from)))).toBe(source);
  });

  it.each([
    ['main."a.csv"', 'main.a.csv'],
    ['main."a/b"', 'main.a/b'],
    ['main.a/b', 'main.a/b'],
  ])('finds the file-shaped table in the macro source string %j', (source, name) => {
    const from = macroFrom('histogram', constant(source), columnRef('x'));
    expect(findFileReference(parseTree(selectNode([], from)))).toBe(name);
  });
});

describe('sqlGate · assertNoMacroSystemCatalogs', () => {
  it.each([
    [
      'histogram positional string literal',
      macroFrom('histogram', constant('pg_am'), columnRef('amname')),
      'pg_am',
    ],
    [
      'histogram_values named source',
      macroFrom('histogram_values', columnRef('spcname'), {
        ...constant('pg_tablespace'),
        alias: 'source',
      }),
      'pg_tablespace',
    ],
    [
      'histogram over duckdb_tables',
      macroFrom('histogram', constant('DUCKDB_TABLES'), columnRef('table_name')),
      'duckdb_tables',
    ],
    [
      'histogram over a main-qualified metadata view',
      macroFrom('histogram', constant('main."duckdb_tables"'), columnRef('table_name')),
      'duckdb_tables',
    ],
    [
      'a metadata view name with quotes inside a string source',
      macroFrom('histogram', constant('"pg""_am"'), columnRef('amname')),
      'pg_am',
    ],
    [
      'a metadata view name with quotes inside an identifier source',
      macroFrom('histogram_values', columnRef('pg"_am"'), columnRef('amname')),
      'pg_am',
    ],
  ])('rejects %s as system_catalog_access', (_label, from, catalog) => {
    const err = gateRejection(() => assertNoMacroSystemCatalogs(parseTree(selectNode([], from))));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('system_catalog_access');
    expect(err.data?.catalog).toBe(catalog);
  });

  it('passes a staged table source and tolerates non-object input', () => {
    const tree = parseTree(
      selectNode([], macroFrom('histogram', constant('sales'), columnRef('x'))),
    );
    expect(() => assertNoMacroSystemCatalogs(tree)).not.toThrow();
    expect(() => assertNoMacroSystemCatalogs(null)).not.toThrow();
    expect(() => assertNoMacroSystemCatalogs('not-a-tree')).not.toThrow();
  });
});

describe('sqlGate · pragma_* deny-list (issue #210)', () => {
  it.each([
    'pragma_table_info',
    'pragma_database_list',
    'pragma_storage_info',
    'pragma_table_structure',
    'pragma_version',
    'pragma_user_agent',
    'pragma_some_future_function',
  ])('assertNoDeniedFunctions rejects %s call', (fn) => {
    let caught: unknown;
    try {
      assertNoDeniedFunctions(`SELECT * FROM ${fn}('t')`);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string; function: string };
    expect(data.reason).toBe('denied_function');
    expect(data.function).toBe(fn);
  });

  it('assertNoDeniedFunctions rejects pragma_* calls case-insensitively', () => {
    expect(() => assertNoDeniedFunctions("SELECT * FROM PRAGMA_TABLE_INFO('t')")).toThrow(
      /disallowed table function/i,
    );
  });

  it('plan-walk rejects pragma_table_info in function metadata field', () => {
    const plan = {
      name: 'SEQ_SCAN',
      function_name: 'pragma_table_info',
    };
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string; functions: string[] };
    expect(data.reason).toBe('denied_function_in_plan');
    expect(data.functions).toContain('pragma_table_info');
  });

  it('plan-walk rejects pragma_storage_info in extra_info field', () => {
    const plan = {
      name: 'PROJECTION',
      children: [scanNode('SEQ_SCAN', { Function: 'PRAGMA_STORAGE_INFO' })],
    };
    expect(() => assertPlanReadOnly(plan)).toThrow(/disallowed table function in plan/);
  });

  it.each([
    ['pragma_show', 'pragma_show'],
    ['an uppercase PRAGMA_VERSION', 'PRAGMA_VERSION'],
    ['a pragma function DuckDB may add later', 'pragma_some_future_function'],
  ])('assertNoDeniedParsedFunctions refuses a call to %s by name', (_label, name) => {
    const tree = parseTree(
      selectNode([{ class: 'STAR', type: 'STAR' }], {
        type: 'TABLE_FUNCTION',
        function: call(name, constant('t')),
      }),
    );
    const fn = name.toLowerCase();
    const err = gateRejection(() => assertNoDeniedParsedFunctions(tree));
    expect(err.data?.reason).toBe('denied_function');
    expect(err.data?.function).toBe(fn);
    expect(err.message).toBe(
      `Canvas query references disallowed table function: ${fn}. PRAGMA metadata functions are not permitted.`,
    );
    expect((err.data?.recovery as { hint?: string } | undefined)?.hint).toBe(
      'Remove the function the message names — only the staged tables are queryable.',
    );
  });

  it('assertNoDeniedParsedFunctions passes the pragma_database_list view, which is a table reference', () => {
    expect(() =>
      assertNoDeniedParsedFunctions(
        parseTree(selectNode([{ class: 'STAR', type: 'STAR' }], tableRef('pragma_database_list'))),
      ),
    ).not.toThrow();
  });

  it('assertNoDeniedFunctions does not false-positive on pragma_ in a string literal', () => {
    expect(() => assertNoDeniedFunctions("SELECT 'pragma_table_info' AS s FROM t")).not.toThrow();
  });
});

// Issue #224 — opt-in system-catalog denial
describe('sqlGate · assertNoSystemCatalogs (issue #224)', () => {
  it('rejects information_schema reference', () => {
    let caught: unknown;
    try {
      assertNoSystemCatalogs('SELECT * FROM information_schema.tables');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string; catalog: string };
    expect(data.reason).toBe('system_catalog_access');
    expect(data.catalog).toContain('information_schema');
  });

  it('rejects pg_catalog reference', () => {
    expect(() => assertNoSystemCatalogs('SELECT * FROM pg_catalog.pg_tables')).toThrow(
      /system catalog/i,
    );
  });

  it('rejects sqlite_master reference', () => {
    expect(() => assertNoSystemCatalogs('SELECT * FROM sqlite_master')).toThrow(/system catalog/i);
  });

  it('rejects duckdb_tables() call', () => {
    let caught: unknown;
    try {
      assertNoSystemCatalogs('SELECT * FROM duckdb_tables()');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const data = (caught as McpError).data as { reason: string };
    expect(data.reason).toBe('system_catalog_access');
  });

  it('rejects duckdb_columns() call', () => {
    expect(() => assertNoSystemCatalogs('SELECT * FROM duckdb_columns()')).toThrow(
      /system catalog/i,
    );
  });

  it('does not reject catalog name appearing only in a string literal', () => {
    expect(() => assertNoSystemCatalogs("SELECT 'information_schema' AS s FROM t")).not.toThrow();
  });

  it('does not reject clean SELECT against a user table', () => {
    expect(() =>
      assertNoSystemCatalogs('SELECT id, name FROM germplasm WHERE id = 1'),
    ).not.toThrow();
  });

  it('handles empty / undefined SQL gracefully', () => {
    expect(() => assertNoSystemCatalogs('')).not.toThrow();
    expect(() => assertNoSystemCatalogs(undefined as unknown as string)).not.toThrow();
  });
});

describe('sqlGate · exported allowlists', () => {
  it('SELECT is the only allowed statement type', () => {
    expect([...ALLOWED_STATEMENT_TYPES]).toEqual(['SELECT']);
  });

  // Issue #236 — invalid_sql classifies SELECT-shaped statements that fail to
  // prepare (bad column/function), kept distinct from non_select_statement.
  it('SQL_GATE_REASONS includes invalid_sql distinct from non_select_statement', () => {
    expect(SQL_GATE_REASONS.invalidSql).toBe('invalid_sql');
    expect(SQL_GATE_REASONS.nonSelectStatement).toBe('non_select_statement');
  });

  it('plan operator allowlist contains read-only families', () => {
    expect(ALLOWED_PLAN_OPERATORS.has('SEQ_SCAN')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('PROJECTION')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('HASH_JOIN')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('LIMIT')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('WINDOW')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('UNNEST')).toBe(true);
  });

  // DuckDB v1.5.x stringifies operator names that the older long-form list
  // did not cover. Pinning each one here keeps the audit explicit if someone
  // later trims the allowlist.
  it.each([
    'TABLE_SCAN',
    'CTE_SCAN',
    'DELIM_SCAN',
    'POSITIONAL_SCAN',
    'REC_CTE_SCAN',
    'REC_REC_CTE_SCAN',
    'LEFT_DELIM_JOIN',
    'RIGHT_DELIM_JOIN',
    'STREAMING_WINDOW',
    'REC_CTE',
    'REC_KEY_CTE',
    'LIMITED_DISTINCT',
  ])('allowlist covers v1.5.x operator name: %s', (op) => {
    expect(ALLOWED_PLAN_OPERATORS.has(op)).toBe(true);
  });

  // Pre-staged hardening for the future spatial-extension opt-in (issue #106).
  // Dormant until the extension is loaded — the operator can't surface in a
  // plan without it.
  it('allowlist pre-stages RTREE_INDEX_SCAN for issue #106', () => {
    expect(ALLOWED_PLAN_OPERATORS.has('RTREE_INDEX_SCAN')).toBe(true);
  });

  it('allowlist admits PRAGMA_SHOW, the operator DuckDB v2.0 plans SHOW <table> as', () => {
    expect(ALLOWED_PLAN_OPERATORS.has('PRAGMA_SHOW')).toBe(true);
    for (const op of ['PRAGMA_VERSION', 'PRAGMA_TABLE_INFO', 'PRAGMA_STORAGE_INFO']) {
      expect(ALLOWED_PLAN_OPERATORS.has(op)).toBe(false);
    }
  });

  it('allowlist admits the RANGE and GENERATE_SERIES scans a constant-argument call plans as', () => {
    expect(ALLOWED_PLAN_OPERATORS.has('RANGE')).toBe(true);
    expect(ALLOWED_PLAN_OPERATORS.has('GENERATE_SERIES')).toBe(true);
  });

  // `SELECT * FROM t, range(t.x)` on DuckDB v1.5.6: a column argument plans the
  // series as INOUT_FUNCTION, which stays off the allowlist.
  it('refuses a series called with a column argument as INOUT_FUNCTION', () => {
    const plan = [
      scanNode('LEFT_DELIM_JOIN', { 'Join Type': 'INNER' }, [
        scanNode('SEQ_SCAN', { Table: 'memory.main.t', Projections: 'x' }),
        scanNode('HASH_JOIN', { 'Join Type': 'INNER' }, [
          scanNode('COLUMN_DATA_SCAN', { 'Estimated Cardinality': '1' }),
          scanNode('INOUT_FUNCTION', { Name: 'range', 'Estimated Cardinality': '0' }, [
            scanNode('PROJECTION', { Projections: ['x', 'x'] }, [
              scanNode('DELIM_SCAN', { 'Delim Index': '1' }),
            ]),
          ]),
        ]),
        scanNode('HASH_GROUP_BY', { Groups: '#0' }),
      ]),
    ];
    expect(collectPlanViolations(plan)).toEqual({
      offending: new Set(['INOUT_FUNCTION']),
      deniedFunctions: new Set(),
    });
    expect(gateRejection(() => assertPlanReadOnly(plan)).data?.operators).toEqual([
      'INOUT_FUNCTION',
    ]);
  });

  it('plan operator allowlist explicitly excludes write/external operators', () => {
    expect(ALLOWED_PLAN_OPERATORS.has('INSERT')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('UPDATE')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('DELETE')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('MERGE_INTO')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('COPY_TO_FILE')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('COPY_DATABASE')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('READ_CSV')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('READ_PARQUET')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('READ_SINGLE_CSV_FILE')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('DUCKDB_EXTERNAL_RESOURCES')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('PRAGMA')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('ATTACH')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('INOUT_FUNCTION')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('CREATE_TABLE_AS')).toBe(false);
    expect(ALLOWED_PLAN_OPERATORS.has('CREATE_VIEW')).toBe(false);
  });
});

describe('sqlGate · readOperatorName key fallback (name/operator_type/operator/type)', () => {
  it('reads operator identity from the `operator` key', () => {
    const plan = { operator: 'PROJECTION', children: [{ operator: 'SEQ_SCAN' }] };
    expect(() => assertPlanReadOnly(plan)).not.toThrow();
  });

  it('reads operator identity from the `type` key', () => {
    const plan = { type: 'PROJECTION', children: [{ type: 'SEQ_SCAN' }] };
    expect(() => assertPlanReadOnly(plan)).not.toThrow();
  });

  it('rejects a disallowed operator reported only via the `operator` key', () => {
    const plan = { operator: 'PROJECTION', children: [{ operator: 'INSERT' }] };
    expect(() => assertPlanReadOnly(plan)).toThrow(/disallowed operators/);
  });

  it('rejects a disallowed operator reported only via the `type` key', () => {
    const plan = { type: 'PROJECTION', children: [{ type: 'COPY_TO_FILE' }] };
    expect(() => assertPlanReadOnly(plan)).toThrow(/disallowed operators/);
  });

  it('skips an empty-string `name` and falls through to `operator_type`', () => {
    const plan = {
      name: '',
      operator_type: 'PROJECTION',
      children: [{ name: '', operator_type: 'SEQ_SCAN' }],
    };
    expect(() => assertPlanReadOnly(plan)).not.toThrow();
  });
});

describe('sqlGate · collectPlanViolations multi-function detection', () => {
  it('collects distinct denied functions surfaced under different metadata keys', () => {
    const plan = {
      name: 'PROJECTION',
      children: [
        { name: 'SEQ_SCAN', function: 'read_parquet' },
        scanNode('SEQ_SCAN', { Function: 'READ_JSON', Projections: ['a'] }),
      ],
    };
    const result = collectPlanViolations(plan);
    expect([...result.deniedFunctions].sort()).toEqual(['read_json', 'read_parquet']);
    expect(result.offending.size).toBe(0); // SEQ_SCAN itself is allowlisted
  });

  it('dedupes the same denied function appearing more than once', () => {
    const plan = {
      name: 'PROJECTION',
      children: [
        { name: 'SEQ_SCAN', function: 'read_parquet' },
        { name: 'SEQ_SCAN', function_name: 'read_parquet' },
      ],
    };
    const result = collectPlanViolations(plan);
    expect([...result.deniedFunctions]).toEqual(['read_parquet']);
  });

  it('reports multiple denied functions sorted alphabetically on the thrown error', () => {
    const plan = scanNode('SEQ_SCAN', { Function: 'READ_PARQUET' }, [
      { name: 'SEQ_SCAN', function: 'read_json' },
    ]);
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    const data = (caught as McpError).data as { functions: string[] };
    expect(data.functions).toEqual(['read_json', 'read_parquet']);
  });
});

describe('sqlGate · FUNCTION_METADATA_KEYS coverage (table_function, source)', () => {
  it('rejects a denied function named in the `table_function` field', () => {
    const plan = { name: 'SEQ_SCAN', table_function: 'read_csv' };
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).data?.functions).toContain('read_csv');
  });

  it('rejects a denied function named in the `source` field', () => {
    const plan = { name: 'SEQ_SCAN', source: 'read_ndjson' };
    let caught: unknown;
    try {
      assertPlanReadOnly(plan);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).data?.functions).toContain('read_ndjson');
  });

  it('tolerates non-string metadata field values without crashing', () => {
    const plan = {
      name: 'SEQ_SCAN',
      extra_info: 12345,
      function: null,
      children: [{ name: 'PROJECTION' }],
    };
    expect(() => collectPlanViolations(plan)).not.toThrow();
  });
});

describe('sqlGate · assertNoSystemCatalogs · the internal metadata views', () => {
  it('lists the views DuckDB v1.5.6 and v2.0.0 resolve without a schema', () => {
    expect([...INTERNAL_METADATA_VIEWS].sort()).toEqual([
      'duckdb_columns',
      'duckdb_constraints',
      'duckdb_databases',
      'duckdb_indexes',
      'duckdb_logs',
      'duckdb_schemas',
      'duckdb_tables',
      'duckdb_types',
      'duckdb_views',
      'pg_am',
      'pg_attrdef',
      'pg_attribute',
      'pg_class',
      'pg_collation',
      'pg_constraint',
      'pg_database',
      'pg_depend',
      'pg_description',
      'pg_enum',
      'pg_index',
      'pg_indexes',
      'pg_namespace',
      'pg_prepared_statements',
      'pg_proc',
      'pg_sequence',
      'pg_sequences',
      'pg_settings',
      'pg_tables',
      'pg_tablespace',
      'pg_type',
      'pg_views',
      'pragma_database_list',
      'sqlite_master',
      'sqlite_schema',
      'sqlite_temp_master',
      'sqlite_temp_schema',
    ]);
  });

  it.each([...INTERNAL_METADATA_VIEWS])('refuses DESCRIBE %s, naming the view', (view) => {
    const err = gateRejection(() => assertNoSystemCatalogs(`DESCRIBE ${view}`));
    expect(err.data?.reason).toBe('system_catalog_access');
    expect(err.data?.catalog).toBe(view);
    expect(err.message).toBe(
      `Canvas query references a system catalog: ${view}. System catalogs are not permitted.`,
    );
  });

  it.each([
    ['unqualified', (view: string) => `SELECT * FROM ${view} WHERE false`],
    ['quoted in another case', (view: string) => `SELECT * FROM "${view.toUpperCase()}" LIMIT 0`],
    ['schema-qualified', (view: string) => `DESCRIBE system.main.${view}`],
    ['as a SHOW subject', (view: string) => `SHOW ${view}`],
    ['in a DESCRIBE subquery', (view: string) => `SELECT column_name FROM (DESCRIBE ${view})`],
    ['after a comment', (view: string) => `SELECT * FROM /* x */${view}`],
    ['as a column', (view: string) => `SELECT ${view} FROM t`],
    ['as a quoted column', (view: string) => `SELECT "${view}" FROM t`],
    ['as an alias', (view: string) => `SELECT x AS ${view} FROM t`],
  ])('refuses the views %s, as it refuses sqlite_master', (_label, sqlOf) => {
    for (const view of ['sqlite_master', 'duckdb_tables', 'pg_class', 'pragma_database_list']) {
      const err = gateRejection(() => assertNoSystemCatalogs(sqlOf(view)));
      expect(err.data?.catalog).toBe(view);
    }
  });

  it.each([
    ['inside a string literal', (view: string) => `SELECT '${view}' AS s FROM t`],
    ['inside a comment', (view: string) => `SELECT x FROM t -- ${view}`],
    ['as the prefix of a longer name', (view: string) => `SELECT ${view}_id FROM t`],
    ['as the suffix of a longer name', (view: string) => `SELECT my_${view} FROM t`],
  ])('passes a view name %s, as it passes sqlite_master', (_label, sqlOf) => {
    for (const view of ['sqlite_master', 'duckdb_tables', 'pg_class', 'pragma_database_list']) {
      expect(() => assertNoSystemCatalogs(sqlOf(view))).not.toThrow();
    }
  });

  it('still names a duckdb_<name>() call as the catalog', () => {
    expect(
      gateRejection(() => assertNoSystemCatalogs('SELECT * FROM duckdb_tables ()')).data?.catalog,
    ).toBe('duckdb_tables');
  });

  it.each([
    repeated('pg_'),
    repeated('pg_ '),
    repeated('pg_indexe '),
    repeated('duckdb_'),
    repeated('duckdb_x '),
    [
      '"duckdb_" then "x" repeated then " " repeated',
      (size: number) => `duckdb_${fill('x', size)}${fill(' ', size)}`,
    ],
    repeated('sqlite_temp_maste '),
    ['"§1 x" repeated then a line', (size: number) => `${fill('§1 x', size)}\ny`],
    repeated('  \r\n'),
    repeated("'"),
    repeated('/*'),
  ])(
    'scans %s in time linear in the SQL length',
    (_label, sqlAt) => {
      expectLinearCost((size) => {
        const sql = sqlAt(size);
        // The scan reads the input to its end at this size: a reference after it is found.
        expect(
          gateRejection(() => assertNoSystemCatalogs(`${sql}\nSELECT * FROM sqlite_master`)).data
            ?.catalog,
        ).toBe('sqlite_master');
        return () => assertNoSystemCatalogs(sql);
      });
    },
    CPU_COST_TIMEOUT_MS,
  );
});

describe('sqlGate · assertNoSystemCatalogs case/whitespace tolerance', () => {
  it('rejects uppercase INFORMATION_SCHEMA', () => {
    expect(() => assertNoSystemCatalogs('SELECT * FROM INFORMATION_SCHEMA.TABLES')).toThrow(
      /system catalog/i,
    );
  });

  it('rejects mixed-case duckdb_tables() with whitespace before the paren', () => {
    expect(() => assertNoSystemCatalogs('SELECT * FROM DuckDB_Tables ()')).toThrow(
      /system catalog/i,
    );
  });
});

describe('sqlGate · assertReadOnlyQuery tolerates degenerate planJson', () => {
  it('does not throw for a null planJson (no operators to violate)', () => {
    expect(() =>
      assertReadOnlyQuery({ statementCount: 1, statementType: 'SELECT', planJson: null }),
    ).not.toThrow();
  });

  it('does not throw for a scalar (non-object) planJson', () => {
    expect(() =>
      assertReadOnlyQuery({ statementCount: 1, statementType: 'SELECT', planJson: 'not-a-plan' }),
    ).not.toThrow();
  });
});

describe('sqlGate · layer ordering (multi-statement / statement-type beat the plan-walk)', () => {
  it('rejects on the multi-statement layer even when the plan would also fail', () => {
    const badPlan = { name: 'INSERT' };
    expect(() =>
      assertReadOnlyQuery({ statementCount: 2, statementType: 'SELECT', planJson: badPlan }),
    ).toThrow(/exactly one SQL statement/i);
  });

  it('rejects on the statement-type layer even when the plan would also fail', () => {
    const badPlan = { name: 'INSERT' };
    expect(() =>
      assertReadOnlyQuery({ statementCount: 1, statementType: 'INSERT', planJson: badPlan }),
    ).toThrow(/Canvas query must be SELECT/);
  });
});

describe('sqlGate · assertValidIdentifier defensive runtime-type checks', () => {
  it('rejects non-string values at runtime, bypassing TS static types', () => {
    expect(() => assertValidIdentifier(undefined as unknown as string, 'table')).toThrow(
      /non-empty string/,
    );
    expect(() => assertValidIdentifier(123 as unknown as string, 'column')).toThrow(
      /non-empty string/,
    );
  });
});

describe('sqlGate · quoteIdentifier with multiple embedded quotes', () => {
  it('escapes every embedded quote, not just the first', () => {
    expect(quoteIdentifier('a"b"c')).toBe('"a""b""c"');
  });
});

describe('sqlGate · statement-type matching is exact-case', () => {
  it('rejects lowercase "select" — only the exact uppercase form is allowed', () => {
    expect(() => assertSelectOnly({ statementCount: 1, statementType: 'select' })).toThrow(
      /Canvas query must be SELECT/,
    );
  });
});

describe('sqlGate · assertNoDeniedFunctions reports the first match by position', () => {
  it('reports the first denied function when the SQL references two', () => {
    let caught: unknown;
    try {
      assertNoDeniedFunctions("SELECT * FROM read_csv('/a') JOIN read_json('/b') ON true");
    } catch (err) {
      caught = err;
    }
    const data = (caught as McpError).data as { function: string };
    expect(data.function).toBe('read_csv');
  });
});

// ---------------------------------------------------------------------------
// Comment stripping — linear-time scanner (#431)
// ---------------------------------------------------------------------------

/**
 * `stripCommentsAndLiterals` is module-private; the deny-list scan runs over its output,
 * so whether a `read_json(` call survives stripping is the observable pin on
 * what the stripper did. Each case below is a shape where a different stripping
 * rule would flip the outcome.
 */
describe('sqlGate · comment stripping (#431)', () => {
  const denied = (sql: string) => () => assertNoDeniedFunctions(sql);

  it('closes a block comment at the first terminator, not the last', () => {
    // Lazy, not greedy: two separate comments, so the call between them survives.
    expect(denied("SELECT 1 /* a */ read_json('/x') /* b */ FROM t")).toThrow(
      /disallowed table function/,
    );
  });

  it('treats a nested opener as ordinary comment text', () => {
    expect(denied("SELECT 1 /* a /* read_json('/x') */ FROM t")).not.toThrow();
  });

  it('nests block comments the way the engine does, when the engine closes them', () => {
    expect(denied("SELECT 1 /* a /* read_json('/x') */ b */ FROM t")).not.toThrow();
    expect(denied("SELECT 1 /* a /* b */ */ read_json('/x') FROM t")).toThrow(
      /disallowed table function/,
    );
  });

  it('leaves an unterminated block comment — and everything after it — in place', () => {
    expect(denied("SELECT 1 /* unterminated read_json('/x')")).toThrow(/disallowed table function/);
  });

  it('strips block comments before line comments, so `--` inside a block is gone with it', () => {
    // Line-comment-first would swallow the block terminator and hide the call.
    expect(denied("SELECT 1 /* -- */ read_json('/x') FROM t")).toThrow(/disallowed table function/);
  });

  it('does not open a block comment from an opener inside a line comment', () => {
    expect(denied("SELECT 1 -- /* read_json('/x')\nFROM t")).not.toThrow();
  });

  it('leaves a block terminator with no opener untouched', () => {
    expect(denied("SELECT 1 */ read_json('/x') FROM t")).toThrow(/disallowed table function/);
  });

  it('scans a 1 MiB unterminated-comment payload in bounded time', () => {
    // The issue's reproduction at the default MCP_HTTP_MAX_BODY_BYTES cap.
    const sql = `/*${'a/*'.repeat(Math.floor((1024 * 1024 - 2) / 3))}`;
    expect(sql.length).toBeGreaterThan(1_000_000);

    const started = performance.now();
    assertNoDeniedFunctions(sql);
    assertNoSystemCatalogs(sql);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

/**
 * The text scans read code the way DuckDB's tokenizer does: a string literal or
 * comment ends exactly where the engine ends it, so text the engine reads as
 * code is always scanned and text it reads as data never is. The smoke suite
 * checks the same forms against the engine's own parse.
 */
describe('sqlGate · the text scans read string literals and comments as the engine does', () => {
  const B = '\\';
  const denied = (sql: string) => () => assertNoDeniedFunctions(sql);
  const catalog = (sql: string) => () => assertNoSystemCatalogs(sql);

  it.each([
    ['after an escape string ending in an escaped quote', `SELECT E'a${B}'' AS q, read_text('x')`],
    ['after a lowercase escape string', `SELECT e'${B}'' AS q, read_text('x')`],
    [
      'after an escape string ending in an escaped backslash',
      `SELECT E'${B}${B}' AS q, read_text('x')`,
    ],
    ['after a dollar-quoted string holding a quote', `SELECT $$it's$$ AS q, read_text('x')`],
    ['after a tagged dollar-quoted string', `SELECT $t$it's$t$ AS q, read_text('x')`],
    ['after a string holding a line-comment opener', `SELECT '--' AS q, read_text('x')`],
    ['after a string holding a block-comment opener', `SELECT '/*' AS q, read_text('x'), '*/'`],
    ['after a line comment ended by a carriage return', `SELECT 1 -- note\r, read_text('x')`],
    [
      'after a nested comment holding a quote',
      `SELECT 1 /* a /* b */ it's */, read_text('x'), 'y'`,
    ],
    ['after a quoted name holding a quote', `SELECT "it's", read_text('x'), 'y'`],
    ['after a backtick-quoted name holding a quote', "SELECT `it's`, read_text('x'), 'y'"],
    [
      'after an escape string continued on the next line',
      `SELECT E'a'\n'${B}'' AS q, read_text('x')`,
    ],
  ])('scans a call %s', (_label, sql) => {
    expect(denied(sql)).toThrow(/disallowed table function/);
  });

  it.each([
    ['a doubled quote', `SELECT 'read_text(''x'')' AS q`],
    ['an escaped quote in an escape string', `SELECT E'it${B}'s read_text(x)' AS q`],
    ['a dollar-quoted string', `SELECT $$read_text('x')$$ AS q`],
    ['a dollar-quoted string whose tag differs in case', `SELECT $T$ $t$ read_text('x') $T$ AS q`],
    ['a closed nested comment', `SELECT 1 /* a /* read_text('x') */ b */ AS q`],
    ['a line comment', `SELECT 1 -- read_text('x')`],
    ['a string after a name holding dollar signs', `SELECT 1 AS a$$b, 'read_text(x)' AS q`],
    ['a string after a parameter', `SELECT $1, 'read_text(x)' AS q`],
    ['a typed string after a name ending in E', `SELECT xE'${B}' AS q, 'read_text(x)' AS r`],
    [
      'a string after a quoted name holding a doubled quote',
      `SELECT 1 AS "a""b", 'read_text(x)' AS q`,
    ],
    ['a string continued on the next line', `SELECT 'a'\n'read_text(x)' AS q`],
    ['a string ending in a backslash', `SELECT 'C:${B}' AS p, 'read_text(x)' AS q`],
    ['a string after a plain backtick-quoted name', "SELECT `name`, 'read_text(x)' AS q FROM t"],
  ])('passes a call inside %s', (_label, sql) => {
    expect(denied(sql)).not.toThrow();
  });

  it.each([
    ['an escape string', `SELECT E'${B}'' AS q, table_name FROM information_schema.tables`],
    ['a dollar-quoted string', `SELECT $q$'$q$ AS q FROM information_schema.tables`],
    ['a string holding a comment opener', `SELECT '--' AS q FROM information_schema.tables`],
    ['a carriage-return-ended comment', `SELECT 1 -- note\rFROM information_schema.tables`],
    ['a quoted name', `SELECT "it's" FROM information_schema.tables, (SELECT 'x') s`],
  ])('scans a system catalog reference after %s', (_label, sql) => {
    expect(catalog(sql)).toThrow(/references a system catalog/);
  });

  it.each([
    ['an unterminated string', "SELECT 'abc read_text(x)"],
    ['an unterminated escape string', `SELECT E'abc${B}' read_text(x)`],
    ['an unterminated dollar-quoted string', `SELECT $q$ read_text('x')`],
    ['an unterminated quoted name', `SELECT "abc read_text('x')`],
    ['an unterminated backtick-quoted name', "SELECT `abc read_text('x')"],
  ])('scans the rest as written after %s', (_label, sql) => {
    expect(denied(sql)).toThrow(/disallowed table function/);
  });

  it.each([
    repeated('/*'),
    ['"/*" repeated then "*/"', (size: number) => `${fill('/*', size)}*/`],
    repeated('/* /* */'),
    repeated('/* */'),
    repeated("'"),
    repeated("''x"),
    repeated(`E'${B}`),
    repeated(`E'a' `),
    [`"E'a'" then " \\n-- x\\n" repeated`, (size: number) => `E'a'${fill(' \n-- x\n', size)}`],
    repeated('$a$'),
    repeated('$a'),
    repeated('$$x'),
    repeated('--\r'),
    repeated('"'),
    repeated('`a`'),
    repeated("`'"),
    ['"§1 x" repeated then a line', (size: number) => `${fill('§1 x', size)}\ny`],
    repeated('  \r\n'),
  ])(
    'scans %s in time linear in the SQL length',
    (_label, sqlAt) => {
      expectLinearCost((size) => {
        const sql = sqlAt(size);
        // The scan reads the input to its end at this size: a call after it is found.
        expect(
          gateRejection(() => assertNoDeniedFunctions(`${sql}\nSELECT * FROM read_text(x)`)).data
            ?.function,
        ).toBe('read_text');
        return () => {
          assertNoDeniedFunctions(sql);
          assertNoSystemCatalogs(sql);
        };
      });
    },
    CPU_COST_TIMEOUT_MS,
  );

  it(
    'matches denied calls in time linear in the SQL length',
    () => {
      const sqlAt = (size: number) => [
        fill('pragma_', size),
        `pragma_${fill('x', size)}${fill(' ', size)}`,
        fill('read_text ', size),
      ];
      expectLinearCost((size) => {
        const inputs = sqlAt(size);
        // The scan reads each input to its end at this size: a call after it is found.
        for (const sql of inputs) {
          expect(
            gateRejection(() => assertNoDeniedFunctions(`${sql}\nSELECT * FROM read_text(x)`)).data
              ?.function,
          ).toBe('read_text');
        }
        return () => {
          for (const sql of inputs) assertNoDeniedFunctions(sql);
        };
      });
    },
    CPU_COST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Statements DuckDB could not parse, or could not take as one SELECT (#597)
// ---------------------------------------------------------------------------

/** The `non_select_statement` recovery for a statement holding a PIVOT. */
const PIVOT_HINT =
  'A PIVOT runs as one SELECT only when it lists its values, as ON column IN (value, ...): list them, or rewrite as a single SELECT — this surface is read-only and cannot create, alter, or drop tables.';

/**
 * A statement DuckDB cannot parse has no parse tree to say whether it is a
 * read, so its opening decides: past the comments, whitespace, and opening
 * parentheses DuckDB skips, read as the text scans read it.
 */
describe('sqlGate · isReadShaped', () => {
  it.each([
    'SELECT 1',
    'select 1',
    'SELECT* FROM t',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'FROM t',
    'VALUES (1)',
    'TABLE t',
    "PIVOT t ON c IN ('a') USING sum(v)",
    'PIVOT_WIDER t ON c USING sum(v)',
    'UNPIVOT t ON v INTO NAME k VALUE val',
    'PIVOT_LONGER t ON v INTO NAME k VALUE val',
    'SUMMARIZE t',
    'DESCRIBE t',
    'SHOW t',
    '(SELECT 1)',
    '((SELECT 1))',
    '( (\n\tSELECT 1 ) )',
    '\n\t SELECT 1',
    '/* c */ SELECT 1',
    '/* c */SELECT 1',
    '-- c\nSELECT 1',
    '-- c\r\nSELECT 1',
    '/* a /* b */ c */ SELECT 1',
    '/* a */ ( -- b\n SELECT 1)',
    "/* c */ SELECT 'unterminated",
    // The engine never closes the outer comment; past that, each closes at its first terminator.
    '/* a /* b */ SELECT 1',
  ])('reads %j as a read', (sql) => {
    expect(isReadShaped(sql)).toBe(true);
  });

  it.each([
    '',
    'DELETE FROM t',
    'INSERT INTO t SELECT 1',
    'CREATE TABLE x AS SELECT 1',
    "COPY t TO 'x.csv'",
    'EXPLAIN SELECT 1',
    'PRAGMA version',
    'SELECTED 1',
    'WITHOUT 1',
    'TABLES',
    '/* SELECT */ DELETE FROM t',
    '-- SELECT\nDELETE FROM t',
    '-- SELECT 1',
    '/* SELECT 1',
    "'SELECT' 1",
    '"select" FROM t',
    '$$SELECT$$',
    '(DELETE FROM t)',
  ])('does not read %j as a read', (sql) => {
    expect(isReadShaped(sql)).toBe(false);
  });

  it(
    'reads past a run of whitespace, parentheses, or comments in time linear in its length',
    () => {
      // Whole units, so a run of comments ends closed.
      const wholeUnits = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
      const runsAt = (size: number) => [
        wholeUnits(' ', size),
        wholeUnits('(', size),
        wholeUnits('( \n', size),
        wholeUnits('\r\n', size),
        wholeUnits('/* */', size),
        wholeUnits('/* /* */ */', size),
        wholeUnits('-- x\n', size),
      ];
      // Openers the engine never closes: the rest is read as written, so no read follows.
      const unclosedAt = (size: number) => [wholeUnits('/*', size), `/*${wholeUnits('x', size)}`];
      expectLinearCost((size) => {
        const runs = runsAt(size);
        const unclosed = unclosedAt(size);
        // At this size the check reads past each run to the keyword after it.
        for (const sql of runs) expect(isReadShaped(`${sql}SELECT 1`)).toBe(true);
        for (const sql of unclosed) expect(isReadShaped(`${sql} SELECT 1`)).toBe(false);
        const refused = [...runs, ...unclosed].map((sql) => `${sql}!`);
        return () => {
          for (const sql of refused) isReadShaped(sql);
        };
      });
    },
    CPU_COST_TIMEOUT_MS,
  );
});

/**
 * A PIVOT without an IN list creates an enum type before its SELECT runs, so
 * DuckDB v1.5 extracts it as two statements and v2.0 as one its serializer
 * cannot represent. Either way it is refused, naming the list.
 */
describe('sqlGate · assertNoPivot', () => {
  it.each([
    'PIVOT t ON c USING sum(v)',
    'pivot t on c using sum(v)',
    'PIVOT_WIDER t ON c USING sum(v)',
    'SELECT * FROM (PIVOT t ON c USING sum(v))',
    'WITH p AS (PIVOT t ON c USING sum(v)) SELECT * FROM p',
    '/* c */ PIVOT t ON c USING sum(v);',
  ])('refuses %j as non_select_statement, naming the IN list', (sql) => {
    const err = gateRejection(() => assertNoPivot(sql));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe('Canvas query must be SELECT.');
    expect(err.data).toEqual({
      reason: SQL_GATE_REASONS.nonSelectStatement,
      statementType: 'UNKNOWN',
      recovery: { hint: PIVOT_HINT },
    });
  });

  it.each([
    'SELECT 1; SELECT 2',
    'UNPIVOT t ON v INTO NAME k VALUE val',
    'PIVOT_LONGER t ON v INTO NAME k VALUE val',
    'SELECT * FROM pivot_t',
    'SELECT * FROM t_pivot',
    "SELECT 'PIVOT t ON c USING sum(v)' AS q",
    'SELECT 1 -- PIVOT t ON c USING sum(v)',
    '/* PIVOT */ DELETE FROM t',
    'DELETE FROM t',
  ])('passes %j, which holds no PIVOT keyword', (sql) => {
    expect(() => assertNoPivot(sql)).not.toThrow();
  });

  it.each([
    'SELECT 1; SELECT 2 AS pivot',
    'PIVOT t ON c USING sum(v); SELECT 1',
    'SELECT 1; PIVOT t ON c USING sum(v)',
    'DELETE FROM "pivot"',
    'DELETE FROM t WHERE "my pivot" = 1',
    'DELETE FROM t WHERE t.pivot = 1',
    'EXPLAIN SELECT 1 AS pivot',
    "COPY (SELECT 1 AS PIVOT_WIDER) TO 'x.csv'",
  ])('passes %j, whose PIVOT is a name or one of several statements', (sql) => {
    expect(() => assertNoPivot(sql)).not.toThrow();
  });

  it.each([
    'SELECT x AS pivot FROM (PIVOT t ON c USING sum(v))',
    'WITH p AS(PIVOT t ON c USING sum(v)) SELECT * FROM p',
    'PIVOT t ON c USING sum(v); -- done',
  ])('refuses %j, which holds a PIVOT keyword beside a name', (sql) => {
    expect(gateRejection(() => assertNoPivot(sql)).data).toEqual(
      expect.objectContaining({ recovery: { hint: PIVOT_HINT } }),
    );
  });

  it(
    'finds a PIVOT keyword in time linear in the SQL length',
    () => {
      const sqlAt = (size: number) => [
        fill('pivot_', size),
        fill('unpivot ', size),
        fill('pivo', size),
        fill('/*', size),
        fill(' ', size),
      ];
      expectLinearCost((size) => {
        const inputs = sqlAt(size);
        // The scan reads each input to its end at this size: a PIVOT after it is found.
        for (const sql of inputs) {
          expect(
            gateRejection(() => assertNoPivot(`${sql} PIVOT t ON c USING sum(v)`)).data,
          ).toEqual(expect.objectContaining({ recovery: { hint: PIVOT_HINT } }));
        }
        return () => {
          for (const sql of inputs) assertNoPivot(sql);
        };
      });
    },
    CPU_COST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Recovery hints (#299)
// ---------------------------------------------------------------------------

/** `unit` repeated to exactly `size` characters. */
function fill(unit: string, size: number): string {
  return unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
}

/** A scan-cost case of `unit` repeated to the size measured, named for its unit. */
function repeated(unit: string): [string, (size: number) => string] {
  return [`${JSON.stringify(unit)} repeated`, (size) => fill(unit, size)];
}

/** Run a gate assertion expected to reject, and hand back the thrown McpError. */
function gateRejection(trigger: () => void): McpError {
  try {
    trigger();
  } catch (err) {
    if (err instanceof McpError) return err;
    throw err;
  }
  throw new Error('Expected the gate to reject.');
}

/**
 * One case per reason the gate itself throws, pinning the exact hint text. The
 * hint is what a model reads and acts on, so it is behavior: a reword here is a
 * wire change, not a cosmetic one. `invalid_sql` is absent because its only
 * throw site is the DuckDB provider's prepare-failure branch — the smoke suites
 * cover it end to end.
 */
const GATE_HINT_CASES: [SqlGateReason, () => void, string][] = [
  [
    SQL_GATE_REASONS.multiStatement,
    () => assertSelectOnly({ statementCount: 2, statementType: 'SELECT' }),
    'Send exactly one SELECT statement; split multi-statement SQL into separate calls.',
  ],
  [
    SQL_GATE_REASONS.nonSelectStatement,
    () => assertSelectOnly({ statementCount: 1, statementType: 'DROP' }),
    'Rewrite as a single SELECT — this surface is read-only and cannot create, alter, or drop tables.',
  ],
  [
    SQL_GATE_REASONS.nonSelectStatement,
    () => assertNoPivot('PIVOT t ON c USING sum(v)'),
    PIVOT_HINT,
  ],
  [
    SQL_GATE_REASONS.planOperatorNotAllowed,
    () => assertPlanReadOnly({ name: 'PROJECTION', children: [{ name: 'INSERT' }] }),
    'Rewrite using read-only SELECT constructs — joins, aggregates, window functions, and CTEs are supported.',
  ],
  [
    SQL_GATE_REASONS.deniedFunction,
    () => assertNoDeniedFunctions("SELECT * FROM read_json('/etc/passwd')"),
    'Remove the function the message names — only the staged tables are queryable.',
  ],
  [
    SQL_GATE_REASONS.deniedFunction,
    () =>
      assertNoDeniedParsedFunctions(
        parseTree(selectNode([call('current_setting', constant('x'))])),
      ),
    'Remove the function the message names — only the staged tables are queryable.',
  ],
  [
    SQL_GATE_REASONS.deniedFunctionInPlan,
    () => assertPlanReadOnly({ name: 'SEQ_SCAN', function: 'read_parquet' }),
    'Remove the file-reading or external-data function — only the staged tables are queryable.',
  ],
  [
    SQL_GATE_REASONS.identifierEmpty,
    () => assertValidIdentifier('', 'table'),
    'Use a name of letters, digits, and underscores starting with a letter or underscore, 63 characters or fewer.',
  ],
  [
    SQL_GATE_REASONS.identifierShape,
    () => assertValidIdentifier('bad-name!', 'table'),
    'Use a name of letters, digits, and underscores starting with a letter or underscore, 63 characters or fewer.',
  ],
  [
    SQL_GATE_REASONS.identifierReserved,
    () => assertValidIdentifier('select', 'table'),
    'Choose a name that is not a SQL keyword — for example, prefix it with the dataset name.',
  ],
  [
    SQL_GATE_REASONS.systemCatalogAccess,
    () => assertNoSystemCatalogs('SELECT * FROM information_schema.tables'),
    "Query only the staged dataframe tables; use this server's dataframe-describe tool to list them.",
  ],
];

describe('sqlGate · recovery hints (#299)', () => {
  it.each(GATE_HINT_CASES)(
    '%s carries its recovery hint on the wire',
    (reason, trigger, expectedHint) => {
      const err = gateRejection(trigger);
      const data = err.data as { reason?: string; recovery?: { hint?: string } };
      expect(data.reason).toBe(reason);
      expect(data.recovery?.hint).toBe(expectedHint);
    },
  );

  it('covers every gate-thrown reason, leaving only provider-thrown invalid_sql', () => {
    const covered = new Set<string>(GATE_HINT_CASES.map(([reason]) => reason));
    covered.add(SQL_GATE_REASONS.invalidSql);
    expect([...covered].sort()).toEqual([...Object.values(SQL_GATE_REASONS)].sort());
  });

  it('drops the unobservable denySystemCatalogs flag from the catalog message', () => {
    const err = gateRejection(() => assertNoSystemCatalogs('SELECT * FROM duckdb_tables()'));
    expect(err.message).toMatch(/references a system catalog/i);
    expect(err.message).not.toMatch(/denySystemCatalogs/);
  });

  it('drops the framework-method remedy from the non-SELECT message', () => {
    const err = gateRejection(() => assertSelectOnly({ statementCount: 1, statementType: 'DROP' }));
    expect(err.message).toBe('Canvas query must be SELECT; got DROP.');
  });
});
