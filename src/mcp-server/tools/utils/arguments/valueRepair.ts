/**
 * @fileoverview What one rejected value becomes: the repair kinds, and the
 * gates that read a value beside the Zod issue it raised. Everything here is a
 * function of that value and that issue; `repair.ts` finds the values, asks the
 * schema what the issue cannot say, and writes what these give.
 * @module src/mcp-server/tools/utils/arguments/valueRepair
 */

import type { ArgumentIssue } from './issues.js';

/**
 * The repairs {@link repairRepresentations} performs, as `mcp.input.coercion`
 * labels them, in the order a call's debug log names them — paired with how
 * that log reads each one.
 */
export const COERCION_KINDS = {
  stringified_array: 'a stringified array',
  stringified_object: 'a stringified object',
  integer_as_string: 'an integer sent for a string',
  string_as_number: 'a string sent for a number',
  string_as_boolean: 'a string sent for a boolean',
  string_as_array: 'a string sent for an array',
  string_as_option: 'an option sent in another case or with surrounding whitespace',
  padded_string: 'a string sent with surrounding whitespace',
  null_as_absent: 'null sent for an optional field',
  blank_as_absent: 'an empty string sent for an optional field',
} as const;

/** One repair {@link repairRepresentations} can perform. */
export type CoercionKind = keyof typeof COERCION_KINDS;

/** The kinds that delete a key rather than replace its value. */
export type DeletionKind = 'blank_as_absent' | 'null_as_absent';

/** A repair that replaces a value — every kind but a {@link DeletionKind}. */
export interface ValueRepair {
  readonly kind: Exclude<CoercionKind, DeletionKind>;
  /** The value that replaces the one sent. */
  readonly value: unknown;
}

/**
 * The repair for one value the parse rejected, or `undefined` when none applies.
 *
 * A string is decoded only when its trimmed form opens a JSON array or object —
 * the grammar then guarantees the decoded kind — and such a string is never
 * read any other way, even when it does not parse. A number becomes a string
 * only when it is a safe integer other than `-0` (`String(-0)` is `"0"`, and an
 * unsafe integer already lost digits in `JSON.parse`), and only when the issue
 * says it failed for being a number ({@link failedAsNumber}). Any other string
 * is wrapped as a one-element array where the issue is `invalid_type`
 * expecting an array ({@link wrapsAsArray}) — never a tuple
 * (`expected: "tuple"`) or a union field (`invalid_union`) — and otherwise
 * takes the first of these that fits: the number or boolean it spells, only
 * where the issue accepts nothing but those ({@link scalarTypesAt}); the one
 * option it names, only where the issue takes no other string (#938,
 * {@link optionFromString}); itself without surrounding whitespace, only where
 * a check on its text refused it (#939, {@link refusedCheck}). So a padded
 * option is read as an option, never as a padded string.
 */
export function repairValue(value: unknown, issue: ArgumentIssue): ValueRepair | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && !Object.is(value, -0) && failedAsNumber(issue)
      ? { kind: 'integer_as_string', value: String(value) }
      : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (opensJson(trimmed)) {
    try {
      return {
        kind: trimmed.startsWith('[') ? 'stringified_array' : 'stringified_object',
        value: JSON.parse(trimmed),
      };
    } catch {
      return undefined;
    }
  }
  if (issue.code === 'invalid_type' && issue.expected === 'array') {
    return wrapsAsArray(value, trimmed) ? { kind: 'string_as_array', value: [value] } : undefined;
  }
  // A blank string names no option and holds no value; `""` can only unset its key (#933).
  if (trimmed === '') return undefined;
  return (
    scalarFromString(trimmed, scalarTypesAt(issue)) ??
    optionFromString(trimmed, issue) ??
    (trimmed !== value && refusedCheck(issue)
      ? { kind: 'padded_string', value: trimmed }
      : undefined)
  );
}

/** Whether a trimmed string opens a JSON array or object, the only way {@link repairValue} reads one that does. */
export function opensJson(trimmed: string): boolean {
  return trimmed.startsWith('[') || trimmed.startsWith('{');
}

/**
 * Whether a string sent where an array was expected is its one element, as
 * sent (#602). Never a blank string — a form client's unset field — and never
 * one holding a comma or a line break, which may be a joined list: splitting it
 * is the server's call, and the rejection already says to send an array. A line
 * break is any Unicode mandatory break: `\n`, `\v`, `\f`, `\r`, next line
 * (U+0085), and the line and paragraph separators (U+2028, U+2029).
 */
function wrapsAsArray(value: string, trimmed: string): boolean {
  return trimmed.length > 0 && !/[,\n\v\f\r\x85\p{Zl}\p{Zp}]/u.test(value);
}

/** A JSON scalar other than a string, as {@link scalarTypesAt} names it. */
type NonStringScalar = 'boolean' | 'number';

/**
 * The number or boolean a trimmed string spells, when `accepted` takes it.
 *
 * A number only when `String(n)` gives the string back — the decimal form
 * `JSON.stringify` writes — so the repair is an exact inverse: `"15"`, `"2.5"`,
 * `"-3"` convert, while `"01"`, `"1e3"`, `"-0"`, `"1.50"`, `"0x10"`, a blank,
 * and an integer past 2^53 (it would lose digits) never do. A boolean only from
 * `"true"` or `"false"` exactly.
 */
function scalarFromString(
  trimmed: string,
  accepted: ReadonlySet<NonStringScalar>,
): ValueRepair | undefined {
  if (accepted.has('number')) {
    const number = Number(trimmed);
    if (Number.isFinite(number) && String(number) === trimmed) {
      return { kind: 'string_as_number', value: number };
    }
  }
  if (accepted.has('boolean') && (trimmed === 'true' || trimmed === 'false')) {
    return { kind: 'string_as_boolean', value: trimmed === 'true' };
  }
  return undefined;
}

/**
 * Each set {@link scalarTypesAt} returns, by the flags it is built from — 1
 * for `number`, 2 for `boolean` — shared, since a repair asks once per value.
 * `0` is what an issue that takes a string some way gets.
 */
const SCALAR_SETS: readonly ReadonlySet<NonStringScalar>[] = [
  new Set(),
  new Set(['number']),
  new Set(['boolean']),
  new Set(['number', 'boolean']),
];

/**
 * The scalar types a string could be converted into at an issue — empty unless
 * the issue says the string failed for its type where only numbers and booleans
 * are accepted, the mirror of {@link failedAsNumber}'s gate (#707):
 *
 * - `invalid_type` expecting `number` or `boolean`.
 * - `invalid_value` listing only numbers, booleans, and `null` — a numeric
 *   literal set or enum, `z.literal(true)`.
 * - `invalid_union` whose every branch failed one of those ways, or as
 *   `invalid_type` expecting `null`, at its own root.
 *
 * Anything else takes a string some way and is never read as a scalar: `"15"`
 * against `z.union([z.number(), z.literal('auto')])` fails a branch that lists a
 * string, so the field takes strings and `"15"` is a wrong one, and a branch
 * expecting an array gives the string a second reading. A discriminated
 * union's unmatched discriminator reports no branches and never passes:
 * {@link repairRepresentations} asks with the tags it lists instead
 * ({@link unmatchedDiscriminator}).
 */
function scalarTypesAt(issue: ArgumentIssue): ReadonlySet<NonStringScalar> {
  if (issue.code !== 'invalid_union')
    return SCALAR_SETS[scalarFlags(issue)] as ReadonlySet<NonStringScalar>;
  let flags = 0;
  const gated = everyBranchAtRoot(issue, (branchIssue) => {
    const admitted = scalarFlags(branchIssue);
    flags |= admitted;
    return admitted !== 0 || admitsNull(branchIssue);
  });
  return SCALAR_SETS[gated ? flags : 0] as ReadonlySet<NonStringScalar>;
}

/**
 * The {@link SCALAR_SETS} flags of the scalar types one issue says the
 * value failed for, where it accepts nothing but numbers, booleans, and
 * `null` — `0` when it takes anything else, or only `null` ({@link admitsNull}).
 */
function scalarFlags(issue: ArgumentIssue): number {
  switch (issue.code) {
    case 'invalid_type':
      return issue.expected === 'number' ? 1 : issue.expected === 'boolean' ? 2 : 0;
    case 'invalid_value': {
      if (issue.values.length === 0) return 0;
      let flags = 0;
      for (const value of issue.values) {
        if (typeof value === 'number') flags |= 1;
        else if (typeof value === 'boolean') flags |= 2;
        else if (value !== null) return 0;
      }
      return flags;
    }
    default:
      return 0;
  }
}

/** Whether an issue accepts only `null` — a union branch that leaves the scalar gate open. */
function admitsNull(issue: ArgumentIssue): boolean {
  if (issue.code === 'invalid_type') return issue.expected === 'null';
  return (
    issue.code === 'invalid_value' &&
    issue.values.length > 0 &&
    issue.values.every((value) => value === null)
  );
}

/**
 * Whether an issue says its value failed for being a number, rather than for
 * failing a number's own check — the gate that keeps the integer repair from
 * laundering a number into a string branch (#487).
 *
 * - `invalid_type` — the value's type is what the schema there refused.
 * - `invalid_value` listing only strings — a `z.enum` or string literal.
 * - `invalid_union` whose every branch failed one of those two ways at its own
 *   root.
 *
 * Anything else keeps its rejection. `-1` against
 * `z.union([z.number().int().positive(), z.string()])` arrives as the number
 * branch's own `too_small` — that union takes numbers, and `"-1"` would slip
 * past the author's constraint through the string branch — and `6` against
 * `z.union([z.literal(5), z.string()])` fails a branch that lists a number. A
 * discriminated union's unmatched discriminator reports no branches and never
 * passes: {@link repairRepresentations} asks with the tags it lists instead
 * ({@link unmatchedDiscriminator}).
 */
function failedAsNumber(issue: ArgumentIssue): boolean {
  switch (issue.code) {
    case 'invalid_type':
      return true;
    case 'invalid_value':
      return issue.values.length > 0 && issue.values.every((value) => typeof value === 'string');
    case 'invalid_union':
      return everyBranchAtRoot(issue, failedAsNumber);
    default:
      return false;
  }
}

/** Whether a union has branches, and `holds` for every issue of each, all at the branch's own root. */
function everyBranchAtRoot(
  union: Extract<ArgumentIssue, { code: 'invalid_union' }>,
  holds: (issue: ArgumentIssue) => boolean,
): boolean {
  return (
    union.errors.length > 0 &&
    union.errors.every(
      (branch) =>
        branch.length > 0 && branch.every((issue) => issue.path.length === 0 && holds(issue)),
    )
  );
}

/**
 * The one option a string names once both are trimmed and lowercased (#938) —
 * `undefined` unless every string the field takes is a listed option
 * ({@link takesOnlyOptions}), exactly one of them folds to it, and its case is
 * not what it means ({@link caseIsMeaning}). A field taking strings any other
 * way gets none: `"ALL"` beside a `z.string().regex(…)` branch may be a wrong
 * value for the pattern.
 */
function optionFromString(trimmed: string, issue: ArgumentIssue): ValueRepair | undefined {
  if (!takesOnlyOptions(issue)) return;
  const named = new Set<string | null>();
  collectNamed(issue, foldOption(trimmed), named);
  const [option] = named;
  return named.size === 1 && typeof option === 'string' && !caseIsMeaning(trimmed, option)
    ? { kind: 'string_as_option', value: option }
    : undefined;
}

/** A short code that can be a unit, with or without an amount: `1m`, `MW`, `Mb/s`. */
const UNIT_CODE = /^[\d.\s]*[a-z]{1,4}(?:\/[a-z]{1,2})?$/i;

/** Two or more letters in one case, or three or more with a capital first: a word, however it is cased. */
const ONE_CASE_WORD = /^(?:[a-z]{2,}|[A-Z]{2,}|[A-Z][a-z]{2,})$/;

/**
 * Whether `sent` can be a unit other than the `option` it folds to, one the
 * list does not hold. Units differ by the case of an `m` (`1M` a month, `1m` a
 * minute; `MW`, `mW`) or, after a prefix, of a `b` (`MB`, `Mb`), and the case
 * says nothing between two words (`MAX`, `max`).
 */
function caseIsMeaning(sent: string, option: string): boolean {
  if (!UNIT_CODE.test(option.trim())) return false;
  const from = sent.replace(/[^a-z]/gi, '');
  const to = option.replace(/[^a-z]/gi, '');
  if (ONE_CASE_WORD.test(from) && ONE_CASE_WORD.test(to)) return false;
  const others = from.length === 1 ? /[^m]/gi : /[^mb]/gi;
  return from.replace(others, '') !== to.replace(others, '');
}

/**
 * Whether every string an issue would accept is an option it lists: an enum, a
 * literal, a type that is no string, or a union of nothing else.
 */
function takesOnlyOptions(issue: ArgumentIssue): boolean {
  switch (issue.code) {
    case 'invalid_value':
      return true;
    case 'invalid_type':
      return issue.expected !== 'string';
    case 'invalid_union':
      return everyBranchAtRoot(issue, takesOnlyOptions);
    default:
      return false;
  }
}

/**
 * Adds to `named` the option each list of an issue {@link takesOnlyOptions}
 * passed has for `folded`, or `null` where two options of one list fold to it.
 */
function collectNamed(issue: ArgumentIssue, folded: string, named: Set<string | null>): void {
  if (issue.code === 'invalid_value') {
    const option = foldedOptions(issue.values).get(folded);
    if (option !== undefined) named.add(option);
  } else if (issue.code === 'invalid_union') {
    for (const branch of issue.errors) {
      for (const branchIssue of branch) collectNamed(branchIssue, folded, named);
    }
  }
}

/**
 * The form two spellings of one option share. `toLowerCase()` reads no locale,
 * so `STRASSE` never folds to `straße` nor a dotless `ı` to `i`, on any host.
 */
function foldOption(option: string): string {
  return option.trim().toLowerCase();
}

/** Folded option → the option, or `null` when two of a list's options fold alike. */
type OptionFolds = ReadonlyMap<string, string | null>;

const optionFolds = new WeakMap<readonly unknown[], OptionFolds>();

/**
 * The {@link OptionFolds} of the values an issue lists, memoized on that list:
 * every issue an enum or literal raises carries the one list its schema holds,
 * so a long list is folded once however many values are read against it.
 */
function foldedOptions(values: readonly unknown[]): OptionFolds {
  const cached = optionFolds.get(values);
  if (cached) return cached;
  const folds = new Map<string, string | null>();
  for (const option of values) {
    if (typeof option !== 'string') continue;
    const fold = foldOption(option);
    folds.set(fold, folds.has(fold) && folds.get(fold) !== option ? null : option);
  }
  optionFolds.set(values, folds);
  return folds;
}

/**
 * Which check on a string's text refused it, when one did (#939):
 *
 * - `'format'` — a pattern or format (`.regex()`, `z.iso.date()`,
 *   `.startsWith()`). One that takes the trimmed string refused the
 *   whitespace, and nothing else.
 * - `'custom'` — an author's `.refine()` or `.superRefine()`, which does not
 *   say why it failed: one capping a message's bytes also passes once a
 *   trailing newline is cut.
 *
 * `undefined` for any other issue, a length check alone included. Any branch of
 * a union could be the one that takes the trimmed string, so a union answers
 * for its least certain one: `undefined` once a branch taking free strings
 * failed on neither, `'custom'` once one failed on an author's check alone, and
 * `'format'` otherwise, where some branch has a pattern. A branch that takes no
 * string, or only the options it lists, decides nothing.
 */
export function refusedCheck(issue: ArgumentIssue): 'custom' | 'format' | undefined {
  switch (issue.code) {
    case 'invalid_format':
      return 'format';
    case 'custom':
      return 'custom';
    case 'invalid_union': {
      let refused: 'custom' | 'format' | undefined;
      for (const branch of issue.errors) {
        const checks = branch.map((entry) =>
          entry.path.length === 0 ? refusedCheck(entry) : undefined,
        );
        // One branch's checks must all pass, so a pattern among them refused the string for its format.
        if (checks.includes('format')) refused ??= 'format';
        else if (checks.includes('custom')) refused = 'custom';
        else if (!branch.every(takesOnlyOptions)) return;
      }
      return refused;
    }
    default:
      return;
  }
}
