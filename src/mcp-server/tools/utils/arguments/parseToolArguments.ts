/**
 * @fileoverview The single argument-validation path for tool calls: runs the
 * pre-parse stages, parses against the definition's `input`, repairs and
 * re-parses a failed call, fills what a dropped alias names, retries
 * alias-first, and either hands the handler its arguments or throws the
 * argument rejection.
 * @module src/mcp-server/tools/utils/arguments/parseToolArguments
 */

import type { ZodError, z } from 'zod';

import type { RequestContext } from '@/utils/internal/requestContext.js';
import { readsAsSent, type TransformCache } from '../schemaShape.js';
import type { AnyToolDefinition } from '../toolDefinition.js';
import { renderedIssues } from './issues.js';
import {
  type InputHandlingOptions,
  type PrevalidatedArguments,
  prevalidateAliasFirst,
  prevalidateFillingDropped,
  prevalidateToolArguments,
} from './prevalidation.js';
import { argumentRejection } from './rejection.js';
import {
  anyYields,
  applyRepairs,
  heldRepairs,
  inKindOrder,
  type RepairedArguments,
  type RepairGates,
  repairAsSent,
  repairRepresentations,
  sameValue,
} from './repair.js';
import { countCoerced, recordPrevalidation } from './telemetry.js';
import type { CoercionKind } from './valueRepair.js';

/** What {@link parseToolArguments} needs beyond the definition and the arguments. */
export interface ParseToolArgumentsOptions {
  /** Request context the pre-validation step's debug logs correlate to. */
  context?: RequestContext;
  /** Server-level pre-validation switches, from `createApp({ input })`. */
  input?: InputHandlingOptions;
}

/**
 * Validates raw tool arguments against the definition's `input` schema, or
 * throws the rejection a client receives on the wire: `InvalidParams`
 * (`-32602`), the message {@link formatInputValidationMessage} renders, the Zod
 * issues as `data.issues`, and — as with any other declared failure —
 * `data.reason` plus a `data.recovery.hint` {@link buildArgumentRecoveryHint}
 * synthesizes (#445). {@link buildToolErrorResult} mirrors that hint into
 * `content[]`, so it reaches format()-only clients with no extra work.
 *
 * The rejection is bounded whatever the caller sends (#648) in
 * {@link argumentRejection}, so every path here carries the bound: the message
 * and the hint render the first 10 issue lines, each cut to 1,024 characters,
 * and `data.issues` and `data.input` are `boundedProjection`s — the
 * first 10 entries of every array and own keys of every object, the first
 * 1,024 characters of every string and key, and two levels of lists and objects
 * below each issue, the uncut count or length beside each cut — with
 * `data.issues` keeping at most 30 issues in all through
 * every union's branches. `data.issuesCount`, how many issues Zod raised at
 * the top level, sits beside `data.issues` whenever it keeps fewer of them —
 * past the first 10, or sooner when that budget runs out — as `errorsCount`
 * sits beside a cut branch list. A rejection within those caps carries Zod's
 * list and the report exactly. Its cost grows
 * with the distinct issues Zod raised, not with how many branches list one:
 * every reader of the issues walks a shared one once or stops at a bound.
 *
 * An ordered pre-validation step wraps the parse. Before it,
 * {@link prevalidateToolArguments} drops client-added keys (#453) and rewrites
 * key aliases (#452); after a failure — and only then —
 * {@link repairRepresentations} undoes a stringified array or object, an
 * integer sent for a string, a string sent for a number or boolean, a lone
 * string sent for an array, an option sent in another case or padded, or
 * whitespace around a string a check on its text refused, and deletes `null`,
 * or `""` on a read-only tool, sent for an optional field, at
 * the paths {@link renderedIssues} names — inside a union field's one surviving
 * branch (#570), at a discriminator or literal tag no variant accepts (#714),
 * and inside a `z.preprocess()` output (#599) included — and the
 * arguments are parsed once more (#234, #479, #487, #707, #602, #616, #933,
 * #938, #939), the repair kept only if the author's own schema now accepts it. The repair
 * 0.13.13 made, of Zod's own issues in the arguments as sent
 * ({@link repairAsSent}), is parsed before it, so every call that repair
 * validated keeps its value. Every path the
 * repair, the message, and the hint read is walked through the input schema,
 * a transform on the way re-applied once per value for the whole call.
 * A call whose first parse fails — repaired, re-parsed, and then accepted or
 * rejected — costs a small multiple of that parse of the same arguments,
 * however many values they hold (#739).
 * When that attempt validates but its drop discarded a declared `_q` alias
 * whose target nothing fills, {@link prevalidateFillingDropped} fills it, and
 * the result takes the attempt's place, parsed and repaired the same way
 * (#717). When the attempt fails and its drop discarded a key,
 * {@link prevalidateAliasFirst} reruns the stages alias-first and the same
 * parse-then-repair runs on the result, kept only if it validates (#563).
 * Both read what a dropped key stands for off the arguments as sent, so an
 * attempt a repair validated is read once more against what that parse accepted
 * ({@link SettledArguments}): a call that needed a string respelled or a `""`
 * deleted never loses a value sent under a name the tool reads, unless another
 * name holds that key.
 * {@link recordPrevalidation} then counts and logs the attempt the handler
 * receives, so a call an earlier attempt settles is untouched by the retry.
 * When nothing validates, the last attempt's rejection is thrown — the
 * retry's when it ran, since there every key the drop discarded reached its
 * target and the issues name what is wrong with the value it carried. It is a
 * parse of that attempt's arguments with only the repairs that held applied
 * (#706, {@link repairAttempt}), rendered from those same arguments: a value
 * the schema accepted once repaired is not reported — one that held only
 * written in place below a transform that reorders or rewrites it excepted —
 * one that still fails only a size or range check of its own is reported by
 * that check (#745), and one whose repair the schema otherwise refused is
 * reported as sent, so a call no repair helped gets exactly
 * the rejection it gets under `input: { coerce: false }` — as does one the
 * held repairs alone would validate (only a union or a cross-field refinement
 * allows that), held values included. It carries the rewrites and
 * underscore-rule drops that attempt made as `data.input`, and as sentences
 * closing the hint (#468); a call with neither gains no `data.input`, and
 * nothing in it says a repair held. An alias that attempt
 * declined because its target was already present is named in the hint as an
 * alias of that target (#639), never as an unknown or a dropped key.
 *
 * The single argument-rejection path. {@link createToolHandler} and the
 * `runToolContract` test helper both route through it, so a test written to
 * the helper pins the code, message, and `content[]` text a deployment
 * actually produces (#416). A `ZodError` a handler throws from its own
 * validation classifies as `ValidationError` and does not come through here;
 * nor does the output-schema parse, which fails as `InternalError`
 * ({@link parseToolOutput}).
 */
export function parseToolArguments<TDefinition extends AnyToolDefinition>(
  def: TDefinition,
  input: unknown,
  options: ParseToolArgumentsOptions = {},
): z.infer<TDefinition['input']> {
  const first = prevalidateToolArguments(def, input, options.input);
  const parsed = def.input.safeParse(first.args);
  if (!parsed.success || first.changes.length > 0) {
    return settle(def, input, first, parsed, options);
  }
  return accept(
    def,
    first,
    { success: true, args: first.args, data: parsed.data, coerced: NO_COERCIONS },
    options.context,
  );
}

/** No repair applied. */
const NO_COERCIONS: readonly CoercionKind[] = [];

/**
 * {@link parseToolArguments} once the first parse has failed, or the stages
 * changed something: the repair, the alias a drop lost, the alias-first retry,
 * the second reading a repair calls for, and the rejection. Kept out of the
 * function nearly every call runs, which then allocates nothing past the parse.
 */
function settle<TDefinition extends AnyToolDefinition>(
  def: TDefinition,
  input: unknown,
  first: PrevalidatedArguments,
  firstParse: InputParse,
  options: ParseToolArgumentsOptions,
): z.infer<TDefinition['input']> {
  /**
   * One cache for the whole call: the repair, the message, and the hint each
   * read paths through the same transforms, which then run once per value (#599).
   */
  const transforms: TransformCache = new Map();
  const gates = repairGates(def, options.input);
  const parseAttempt = (
    { args, unset }: PrevalidatedArguments,
    parse = def.input.safeParse(args),
  ): ParsedAttempt => {
    const parsed: ParsedAttempt = parse.success
      ? { success: true, args, data: parse.data, coerced: NO_COERCIONS }
      : repairAttempt(def, args, parse.error, gates, transforms);
    return parsed.success && unset
      ? { ...parsed, coerced: inKindOrder(new Set([...unset, ...parsed.coerced])) }
      : parsed;
  };

  let attempt = first;
  let parsed = parseAttempt(first, firstParse);
  const filled = parsed.success && prevalidateFillingDropped(def, input, first, options.input);
  if (filled) {
    attempt = filled;
    parsed = parseAttempt(filled);
  }
  const retry = !parsed.success && prevalidateAliasFirst(def, input, attempt, options.input);
  if (retry) {
    attempt = retry;
    parsed = parseAttempt(retry);
  }
  if (gates && parsed.success && parsed.coerced.length > 0) {
    /**
     * What a dropped key stands for was read from the arguments as sent, and
     * the repair can change that. A call only a respelled string or a deleted
     * `""` makes valid would have failed without it, so it is retried
     * alias-first and gets that answer. One another repair makes valid only has
     * its declared aliases filled, and keeps the value it has when that fails.
     */
    const settled = { args: parsed.args, gates };
    const yielding = anyYields(parsed.coerced);
    const reread = yielding
      ? prevalidateAliasFirst(def, input, attempt, options.input, settled)
      : !retry && prevalidateFillingDropped(def, input, attempt, options.input, settled);
    const reparsed = reread && parseAttempt(reread);
    if (reparsed && (yielding || reparsed.success)) {
      attempt = reread;
      parsed = reparsed;
    }
  }
  if (parsed.success) return accept(def, attempt, parsed, options.context);

  recordPrevalidation(def, attempt, options.context);
  throw argumentRejection(def, attempt, parsed.args, parsed.error, transforms);
}

/** A parse of arguments against a definition's `input`. */
type InputParse = ReturnType<AnyToolDefinition['input']['safeParse']>;

/** What {@link repairAttempt} decided for one ordering of the pre-parse stages. */
type ParsedAttempt =
  | {
      /** The arguments the schema accepted, repairs written. */
      readonly args: unknown;
      readonly coerced: readonly CoercionKind[];
      readonly data: unknown;
      readonly success: true;
    }
  | {
      /** The arguments `error` came from, which the message and the hint read. */
      readonly args: unknown;
      readonly error: ZodError;
      readonly success: false;
    };

/** What the definition and the server's switches let a repair do, or `undefined` when the repair is off. */
function repairGates(
  def: AnyToolDefinition,
  options: InputHandlingOptions | undefined,
): RepairGates | undefined {
  if (options?.coerce === false) return;
  const readOnly = def.annotations?.readOnlyHint === true;
  return { blankAsUnset: readOnly && options?.blankAsUnset !== false, readOnly };
}

/**
 * Repairs one attempt's arguments, whose parse failed with `error`, once and
 * re-parses, keeping the repair only if the schema then accepts it. The
 * original repair — Zod's own issues read and written at their paths in the
 * arguments as sent ({@link repairAsSent}) — is parsed first, so a call it
 * validated validates with the same value. A repair below a transform is then
 * parsed written in place (#599, {@link repairRepresentations}), and the
 * substitution last — with the original repairs no rendered issue reached,
 * then, when that fails, without them; arguments equal to the original
 * repair's are not parsed again, and a substitution every transform refused,
 * which leaves the arguments as sent, is not parsed at all. A string respelled
 * beside another repair is left as sent for a first run of the last two steps:
 * a union branch can refuse a string that the branch the other repairs select
 * takes, and a string they alone make valid is never changed (#938, #939). A
 * `""` that would be deleted is left as sent for that run and for one with the
 * respelled strings, so deleting blanks changes no call valid without it (#933).
 * Only the substitution that holds every repair can be the rejection, since
 * only its repairs sit where the issues name values.
 *
 * A call that still fails is rejected from the attempt's arguments with only
 * the repairs that held applied (#706) — those {@link heldRepairs} finds no
 * re-parse issue at or below but a size or range check at the repaired value
 * itself (#745). Every repair held: the re-parse is the
 * rejection. None did: the first parse is, exactly as under `coerce: false`.
 * Some did: one more parse, of the arguments with those written. It only
 * reports, never admits: when it validates — possible only where the schema
 * judges one value by another, as a union or a cross-field refinement does —
 * the first parse is the rejection, so which calls validate never rests on
 * it. Short of that fallback, no reported issue names a value the caller sent
 * and the schema accepted once repaired, a value that still fails only its own
 * size or range check is reported by that check, as a call sending the
 * repaired type gets it, and a value whose repair the schema otherwise
 * refused is reported as sent — but a value that held only written in place,
 * below a transform that reorders or rewrites it, is judged here by the
 * substitution, whose issues name positions in the transform's output, and is
 * reported as sent too. A re-parse the author's schema throws on discards the
 * repairs it carried, like a failed one.
 */
function repairAttempt(
  def: AnyToolDefinition,
  args: unknown,
  error: ZodError,
  gates: RepairGates | undefined,
  transforms: TransformCache,
): ParsedAttempt {
  const asSent = { success: false, args, error } as const;
  if (!gates) return asSent;

  const original = repairAsSent(args, error.issues);
  const originalParse = original && reparse(def, original.args);
  if (original && originalParse?.success) {
    return acceptedAs(original, originalParse.data);
  }
  // A repair that writes the same arguments as the original one fails the same way.
  const parseRepaired = (repaired: unknown) =>
    original && sameValue(repaired, original.args) ? originalParse : reparse(def, repaired);

  // The original repair, when it is every repair the substitution would make, is the substitution.
  const repair: RepairedArguments =
    original?.exhaustive && readsAsSent(def.input)
      ? original
      : repairRepresentations(
          args,
          renderedIssues(error.issues),
          def.input,
          transforms,
          gates,
          original,
        );
  for (const asSpelled of repair.asSpelled ?? []) {
    const parsed = parsePlacements(asSpelled, args, parseRepaired);
    if (parsed?.success) return parsed;
  }
  const repaired = parsePlacements(repair, args, parseRepaired);
  if (!repaired) return asSent;
  if (repaired.success) return repaired;

  const held = heldRepairs(repair.repairs, repaired.error.issues);
  if (held.length === repair.repairs.length) return repaired;
  if (held.length === 0) return asSent;
  const reported = applyRepairs(args, held);
  const reparsed = reparse(def, reported);
  return !reparsed || reparsed.success
    ? asSent
    : { success: false, args: reported, error: reparsed.error };
}

/**
 * Parses one repair's placements of `sent`, in the order {@link repairAttempt}
 * gives, and returns the first the schema accepts, or else the substitution's
 * failure — `undefined` when the schema threw on it, or when it leaves the
 * arguments as sent, which the first parse already read: nothing was repaired,
 * or every repair sits below a transform that refused it.
 */
function parsePlacements(
  repair: RepairedArguments,
  sent: unknown,
  parse: (args: unknown) => InputParse | undefined,
): ParsedAttempt | undefined {
  const { inPlace, repairs, unaided } = repair;
  const placed = inPlace && parse(inPlace.args);
  if (inPlace && placed?.success) return acceptedAs(inPlace, placed.data);
  if (repairs.length === 0 || sameValue(repair.args, sent)) return;
  const substituted = parse(repair.args);
  if (substituted?.success) return acceptedAs(repair, substituted.data);
  const alone = unaided && parse(unaided.args);
  if (unaided && alone?.success) return acceptedAs(unaided, alone.data);
  return substituted && { success: false, args: repair.args, error: substituted.error };
}

/** The attempt a parse of one repair's arguments accepted. */
function acceptedAs(
  { args, kinds }: Pick<RepairedArguments, 'args' | 'kinds'>,
  data: unknown,
): ParsedAttempt {
  return { success: true, args, data, coerced: kinds };
}

/**
 * Parses repaired arguments, or `undefined` when the author's schema throws on
 * them: a check written for the values a valid call carries can throw on a
 * repaired one, such as an optional field's `undefined` once its `null` or `""`
 * is deleted.
 */
function reparse(def: AnyToolDefinition, args: unknown): InputParse | undefined {
  try {
    return def.input.safeParse(args);
  } catch {
    return;
  }
}

/** Emits the winning attempt's telemetry and hands its arguments to the handler. */
function accept<TDefinition extends AnyToolDefinition>(
  def: TDefinition,
  attempt: PrevalidatedArguments,
  parsed: Extract<ParsedAttempt, { success: true }>,
  context: RequestContext | undefined,
): z.infer<TDefinition['input']> {
  recordPrevalidation(def, attempt, context);
  if (parsed.coerced.length > 0) countCoerced(def.name, parsed.coerced, context);
  return parsed.data as z.infer<TDefinition['input']>;
}
