/**
 * @fileoverview The pre-parse stages of tool argument handling — drop
 * client-added root keys (#453) and rewrite key aliases (#452) — run drop-first,
 * again to fill what a dropped alias names (#717), or alias-first for the retry
 * (#563), either of the last two also against what a repair settled, each
 * attempt carrying what it changed for the parse to report or record. Emits
 * nothing itself.
 * @module src/mcp-server/tools/utils/arguments/prevalidation
 */

import type { ZodObject, ZodRawShape, ZodType } from 'zod';

import { isHeaderDesignated } from '../headerParam.js';
import { inputVariants, isDiscriminatedUnionSchema, zodDef } from '../schemaShape.js';
import type { AnyToolDefinition, ToolInputSchema } from '../toolDefinition.js';
import { deletionOf, type RepairGates } from './repair.js';
import type { DeletionKind } from './valueRepair.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Server-level switches for the pre-validation step, set once via
 * `createApp({ input })`. Every stage is on with no configuration; an entry
 * here either extends a stage or turns it off for the whole server. There is no
 * per-tool switch — a definition's only say is the `inputAliases` it declares.
 */
export interface InputHandlingOptions {
  /**
   * On a tool declaring `readOnlyHint: true`, delete `""` sent for an optional
   * field whose own schema refuses it, so the field reads as unset, as `null`
   * does on every tool. `false` restores the rejection for a server that refuses
   * a blank on purpose, and leaves the repairs under `coerce` on. Has no effect
   * when `coerce` is `false`. Default `true`.
   */
  blankAsUnset?: boolean;
  /**
   * Rewrite an undeclared root key whose case-folded form (`-`/`_` stripped,
   * lowercased) matches exactly one declared key, or, where it matches none,
   * a declared `inputAliases` name. `false` leaves declared aliases working as
   * spelled and restores rejection for undeclared variants. Default `true`.
   */
  caseStyleAliases?: boolean;
  /**
   * Retry a failed parse once against repaired argument *values* — a
   * JSON-stringified array or object parsed back into what it encodes, a safe
   * integer sent where a string was expected turned into its decimal string, a
   * string sent where only numbers or booleans are accepted turned into the
   * one it spells (`"15"`, `"true"`), a lone string sent where an array was
   * expected wrapped as its only element, a string that equals exactly one
   * listed option once both are trimmed and lowercased replaced by that option,
   * a string its pattern or format refused trimmed (on a tool declaring
   * `readOnlyHint: true`, one its own `.refine()` refused too), and `null` sent
   * for an optional field deleted so the field reads as unset, as `""` is under
   * {@link InputHandlingOptions.blankAsUnset}. A `headerParam()` property's
   * string is never replaced by an option, trimmed, or deleted. `false` turns
   * the repair off, so each order of the key stages is parsed once, with the
   * values as sent. Default `true`.
   */
  coerce?: boolean;
  /**
   * Additional root keys to drop when the tool does not declare them, on top of
   * the built-in client artifacts: `_meta`, `tool_call_description`, and
   * `toolCallId`, plus `intent` and `toolName` on a tool that gives the name no
   * meaning of its own (no declared key and no `inputAliases` entry case-folds
   * to it). A key listed here is dropped without that condition.
   * `false` disables the stage, so every undeclared key is rejected by name as
   * it was before. Default: the built-in list only.
   */
  ignoreKeys?: readonly string[] | false;
}

/**
 * Root keys known to be added by a client rather than written by the model, so
 * rejecting them fails a call whose arguments were all correct. `_meta` belongs
 * on `params`, not inside `arguments`; the other two are call bookkeeping.
 */
const BUILT_IN_IGNORED_KEYS: readonly string[] = ['_meta', 'tool_call_description', 'toolCallId'];

/**
 * Client bookkeeping whose names are also ordinary argument names: the
 * client's own name for the tool (#942), and the model's one-line purpose for
 * the call (#951). Dropped only where {@link namesArgument} says the tool gives
 * the name no meaning, since a tool declaring `tool_name`, or aliasing `intent`
 * to `purpose`, reads the value.
 */
const ORDINARY_IGNORED_KEYS: readonly string[] = ['intent', 'toolName'];

/**
 * What the ignored-key counter reports for a key the underscore heuristic
 * dropped. The key itself is caller-supplied and stays in the debug log.
 */
const UNDERSCORE_RULE = 'underscore_prefix';

/** Which half of the alias stage rewrote a key. */
export type AliasKind = 'case_style' | 'declared';

/**
 * What the pre-parse stages changed that the caller wrote, reported on an
 * argument rejection (#468) so a caller can tell a bad value from a key that
 * was moved or discarded. Keys only, never values.
 */
interface PrevalidationReport {
  /** Root keys rewritten to their canonical spelling, in argument order. */
  readonly aliased: ReadonlyArray<{ readonly alias: string; readonly target: string }>;
  /**
   * Undeclared underscore-prefixed root keys the drop stage discarded, in
   * argument order. An ignore-list drop is never listed: it is a client
   * artifact, so no correction to it would change the outcome.
   */
  readonly ignored: readonly string[];
}

/**
 * One key a pre-parse stage rewrote or dropped, as {@link recordPrevalidation}
 * counts and logs it. `rule` is the ignore-list entry that matched, or
 * {@link UNDERSCORE_RULE}.
 */
export type PrevalidationChange =
  | {
      readonly alias: string;
      readonly aliasKind: AliasKind;
      readonly kind: 'aliased';
      readonly target: string;
    }
  | { readonly key: string; readonly kind: 'dropped'; readonly rule: string };

/**
 * A declared key the caller sent together with an alias of it (#639). The
 * alias stage leaves an alias in place when its target is already present, so
 * the strict root rejects it as an unknown key, or the drop discards it as an
 * undeclared underscore key — and naming it that way would send the caller
 * looking for a typo when the problem is that two names for one field arrived.
 */
export interface AliasCollision {
  /** The aliases left in place because `target` was already present, in argument order. */
  readonly declined: readonly string[];
  /**
   * Every key the caller sent for `target`, in argument order: the key itself,
   * the aliases rewritten to it, and the declined ones.
   */
  readonly keys: readonly string[];
  /** The declared key. */
  readonly target: string;
}

/** One ordering of the pre-parse stages — what {@link prevalidateToolArguments} hands the parse. */
export interface PrevalidatedArguments {
  /** The arguments to parse — the caller's own object when nothing applied. */
  readonly args: unknown;
  /**
   * Every rewrite and drop, in the order the stages made them. Nothing is
   * emitted while the stages run: the parse decides which attempt the handler
   * receives, and {@link recordPrevalidation} emits that one.
   */
  readonly changes: readonly PrevalidationChange[];
  /**
   * The aliases the alias stage declined because their target was already
   * present, grouped by target, or `undefined` when it declined none. Worked
   * out only when called: a rejection's hint is the one reader, so a call that
   * validates never pays for it. Kept off `report`, which records what the
   * stages changed: a rejection's hint names these keys, and `data.input` never
   * does.
   */
  readonly collisions?: () => readonly AliasCollision[] | undefined;
  /** Present only when a rewrite or an underscore-rule drop happened. */
  readonly report?: PrevalidationReport;
  /**
   * The deletions the alias stage made to let a key take the place of one that
   * reads as unset ({@link applyAliases}). The parse counts them with its own
   * repairs, which never see the value. Absent when it made none.
   */
  readonly unset?: readonly DeletionKind[];
}

/** What a parse that needed a repair settled, which the arguments as sent do not say. */
export interface SettledArguments {
  /** The arguments that parse accepted, its repairs written: a repaired discriminator selects the variant there. */
  readonly args: unknown;
  /** What the repair may do, which says the values it deletes. */
  readonly gates: RepairGates;
}

// ---------------------------------------------------------------------------
// Per-schema plan
// ---------------------------------------------------------------------------

/** What one object root — or one variant of a union root — accepts. */
interface VariantPlan {
  /** Case-folded key → the single declared key it names, or `null` when two do. */
  readonly folded: ReadonlyMap<string, string | null>;
  readonly keys: ReadonlySet<string>;
  /** The author declared `.passthrough()` / `.catchall(...)`, so extra keys are data. */
  readonly open: boolean;
  readonly shape: ZodRawShape;
}

/** Everything the step needs about a definition's `input`, derived once. */
interface InputPlan {
  /** Every variant's root keys. The drop stage's "declared" set — see {@link discardsIn}. */
  readonly allKeys: ReadonlySet<string>;
  /** Any variant left open by its author. */
  readonly anyOpen: boolean;
  readonly discriminator: string | undefined;
  /** Some declared key is underscore-prefixed, which switches the underscore rule off. */
  readonly underscoreDeclared: boolean;
  readonly variants: readonly VariantPlan[];
}

const plans = new WeakMap<object, InputPlan>();

/** Case-folded alias name → the declared key its aliases name, or `null` when they name different ones. */
type AliasFolds = ReadonlyMap<string, string | null>;

const aliasFolds = new WeakMap<object, AliasFolds>();

/**
 * `Max-Results`, `max_results`, and `maxResults` all fold to `maxresults`.
 *
 * Exported so `lint:mcp` decides alias ambiguity by the same fold the rewrite
 * uses — a rule computing its own would pass a definition the runtime declines
 * to rewrite, or fail one it rewrites happily.
 */
export function foldArgumentKey(key: string): string {
  return key.replaceAll(/[-_]/g, '').toLowerCase();
}

/** The {@link AliasFolds} of a definition's `inputAliases`, memoized on that object. */
function aliasFoldsFor({ inputAliases = NO_ALIASES }: AnyToolDefinition): AliasFolds {
  const cached = aliasFolds.get(inputAliases);
  if (cached) return cached;
  const folds = new Map<string, string | null>();
  for (const [alias, target] of Object.entries(inputAliases)) {
    const fold = foldArgumentKey(alias);
    folds.set(fold, folds.has(fold) && folds.get(fold) !== target ? null : target);
  }
  aliasFolds.set(inputAliases, folds);
  return folds;
}

/** The aliases of a definition that declares none. */
const NO_ALIASES: Record<string, string> = {};

/**
 * True when the author opened the object themselves. `.strict()` also records a
 * catchall — a `ZodNever` one — so the type of the catchall, not its presence,
 * is what separates an open root from a strict one.
 */
function isOpenObject(schema: ZodObject<ZodRawShape>): boolean {
  const catchall = schema.def.catchall;
  return catchall !== undefined && zodDef(catchall)?.type !== 'never';
}

function buildVariantPlan(schema: ZodObject<ZodRawShape>): VariantPlan {
  const keys = new Set(Object.keys(schema.shape));
  const folded = new Map<string, string | null>();
  for (const key of keys) {
    const fold = foldArgumentKey(key);
    folded.set(fold, folded.has(fold) ? null : key);
  }
  return { folded, keys, open: isOpenObject(schema), shape: schema.shape };
}

/** Derives the plan for a definition's input root, memoized on the root schema. */
function planFor(input: ToolInputSchema): InputPlan {
  const cached = plans.get(input);
  if (cached) return cached;

  const variants = inputVariants(input).map(buildVariantPlan);
  const allKeys = new Set<string>();
  for (const variant of variants) for (const key of variant.keys) allKeys.add(key);

  const discriminator = isDiscriminatedUnionSchema(input)
    ? (zodDef(input)?.discriminator as string | undefined)
    : undefined;

  const plan: InputPlan = {
    allKeys,
    anyOpen: variants.some((variant) => variant.open),
    discriminator,
    underscoreDeclared: [...allKeys].some((key) => key.startsWith('_')),
    variants,
  };
  plans.set(input, plan);
  return plan;
}

/**
 * The variant the arguments select, or `undefined` when nothing selects one.
 *
 * An object root has exactly one. A union root has no single declared-key set
 * until the discriminator is read, so where it is absent or unrecognized the
 * rewrite stage declines rather than guessing a branch. A repair can still make
 * an unrecognized one valid, and a second run is then given the arguments that
 * parse accepted ({@link SettledArguments}).
 */
function selectVariant(plan: InputPlan, args: Record<string, unknown>): VariantPlan | undefined {
  if (plan.discriminator === undefined) return plan.variants[0];
  if (!Object.hasOwn(args, plan.discriminator)) return undefined;
  const value = args[plan.discriminator];
  for (const variant of plan.variants) {
    const field = variant.shape[plan.discriminator] as ZodType | undefined;
    if (field?.safeParse(value).success) return variant;
  }
  return undefined;
}

/**
 * Whether the tool gives `key` a meaning: some variant declares a key it
 * case-folds to, or `inputAliases` names it in any spelling. A fold two keys
 * share counts too: which one was meant is for the rejection to ask.
 */
function namesArgument(def: AnyToolDefinition, plan: InputPlan, key: string): boolean {
  const fold = foldArgumentKey(key);
  return plan.variants.some((variant) => variant.folded.has(fold)) || aliasFoldsFor(def).has(fold);
}

/**
 * The keys the drop stage discards whenever the tool does not declare them: the
 * built-in client artifacts, the {@link ORDINARY_IGNORED_KEYS} this tool gives
 * no meaning, and the server's own `input.ignoreKeys`.
 */
function ignoreListFor(
  def: AnyToolDefinition,
  plan: InputPlan,
  ignoreKeys: readonly string[] = [],
): ReadonlySet<string> {
  return new Set([
    ...BUILT_IN_IGNORED_KEYS,
    ...ORDINARY_IGNORED_KEYS.filter((key) => !namesArgument(def, plan, key)),
    ...ignoreKeys,
  ]);
}

// ---------------------------------------------------------------------------
// Stage — key aliases (#452)
// ---------------------------------------------------------------------------

/** Which pre-parse stage claims a key both would act on — see {@link applyAliases}. */
type StageOrder = 'alias-first' | 'drop-first' | 'fill-dropped';

/**
 * Rewrites root keys to their canonical spelling in passes: the definition's
 * declared `inputAliases`, then — unless `caseStyleAliases: false` — each
 * undeclared key whose case-folded form names exactly one declared key, then
 * each that folds to no declared key and to an alias (#952). A key's own
 * spelling so comes before an alias's, whatever order the caller sent them in.
 * A fold two aliases share is read only when both name the same key.
 *
 * A rewrite applies only when the target key is absent. With both present the
 * arguments pass through and the strict rejection fires, and the alias is
 * recorded as declined so the rejection can name it as an alias rather than an
 * unknown key (#639). An author-opened root is never rewritten (an unknown key
 * there is already accepted verbatim), and a `headerParam`-designated target
 * is never rewritten *to*: the SDK cross-checks the `Mcp-Param-<Name>` header
 * against the raw body before dispatch, so a later rewrite would hand the
 * handler a value no intermediary attested.
 *
 * `discards` are the keys the drop stage takes, and `order` says which of them
 * this stage may rewrite first:
 *
 * - **`drop-first`** — none.
 * - **`fill-dropped`** — a declared alias only the underscore rule takes (`_q`),
 *   after every other pass, so it fills its target only if nothing else the
 *   caller sent did (#717).
 * - **`alias-first`** — every declared alias, an ignore-listed one included,
 *   since naming it is the author's call, as declaring the key itself is (#563),
 *   and an underscore spelling of a declared key. An ignore-listed key is never
 *   folded: `_meta` stays the client's, whatever a tool declares as `meta`. Nor
 *   is an underscore spelling of an alias, which stays a client artifact.
 *
 * After a parse that needed a repair, the last two read what it `settled`. The
 * variant is the one the arguments it accepted select, since the repair can be
 * what makes the discriminator one a variant takes. And a target holding only
 * a value the repair deletes ({@link deletionOf}) counts as absent, since a key
 * declined for it would be lost beside a field that reads as unset. That value
 * goes, and `unset` names its deletion.
 *
 * Returns the rewrites in the order they were made, and again in argument order
 * for the rejection report, with each declined alias mapped to its target.
 * `heldTarget` reads the same rules for a key this stage left for the drop —
 * an underscore-rule drop of the drop-first order — and names the target the
 * key stands for when the arguments already hold it: such a key is an alias
 * sent beside its target, which the alias-first order would decline. It runs
 * only when a rejection asks ({@link collisionsIn}), since folding every key a
 * call carries that the drop discarded costs each one's length.
 */
function applyAliases(
  def: AnyToolDefinition,
  args: Record<string, unknown>,
  plan: InputPlan,
  options: InputHandlingOptions | undefined,
  order: StageOrder,
  discards: Discards,
  settled: SettledArguments | undefined,
): AliasRewrite {
  const changes: PrevalidationChange[] = [];
  const unset: DeletionKind[] = [];
  const declared = def.inputAliases;
  const caseStyle = options?.caseStyleAliases !== false;
  const aliasFirst = order === 'alias-first';
  const variant =
    plan.anyOpen || (!declared && !caseStyle)
      ? undefined
      : selectVariant(plan, (settled?.args ?? args) as Record<string, unknown>);
  if (!variant) {
    return { args, aliased: [], changes, declined: NO_DECLINES, heldTarget: NO_TARGET, unset };
  }

  let rewritten: Record<string, unknown> | undefined;
  const current = (): Record<string, unknown> => rewritten ?? args;
  const moved = new Map<string, string>();
  let declined: Map<string, string> | undefined;

  const reaches = (alias: string, target: string): boolean =>
    !variant.keys.has(alias) &&
    variant.keys.has(target) &&
    !isHeaderDesignated(def.input, [target]);

  const decline = (alias: string, target: string): void => {
    declined ??= new Map();
    if (!declined.has(alias)) declined.set(alias, target);
  };

  const move = (alias: string, target: string, kind: AliasKind): void => {
    /**
     * `target` is a declared key read off the Zod shape, never caller text — an
     * object literal resolves `__proto__` to the prototype setter rather than a
     * key, so a shape cannot declare one and this assignment cannot reach it.
     * `alias` is caller text, but it is only read and deleted, both own-property
     * operations. The spread defines rather than assigns, so an own `__proto__`
     * elsewhere in the arguments survives the copy.
     */
    rewritten ??= { ...args };
    rewritten[target] = rewritten[alias];
    delete rewritten[alias];
    moved.set(alias, target);
    declined?.delete(alias);
    changes.push({ kind: 'aliased', alias, target, aliasKind: kind });
  };

  const resolve = (alias: string, target: string, kind: AliasKind): void => {
    if (!Object.hasOwn(current(), alias) || !reaches(alias, target)) return;
    if (Object.hasOwn(current(), target)) {
      const field = variant.shape[target] as ZodType;
      const deletion = settled && deletionOf(field, current()[target], settled.gates);
      if (!deletion) {
        decline(alias, target);
        return;
      }
      unset.push(deletion);
    }
    move(alias, target, kind);
  };

  /** The declared key `key` spells in another case style. */
  const foldedTarget = (key: string): string | undefined =>
    variant.folded.get(foldArgumentKey(key)) ?? undefined;

  const aliases = Object.entries(declared ?? {});
  for (const [alias, target] of aliases) {
    if (aliasFirst || !discards.has(alias)) resolve(alias, target, 'declared');
  }

  if (caseStyle) {
    /**
     * Snapshot first: `move` only ever removes an undeclared key and adds a
     * declared one, so the remaining candidates are unaffected.
     */
    const undeclared = Object.keys(current()).filter((key) => !variant.keys.has(key));
    for (const key of undeclared) {
      const rule = discards.get(key);
      if (rule !== undefined && !(aliasFirst && rule === UNDERSCORE_RULE)) continue;
      const target = foldedTarget(key);
      if (target) resolve(key, target, 'case_style');
    }
    if (declared) {
      const folds = aliasFoldsFor(def);
      for (const key of undeclared) {
        const fold = foldArgumentKey(key);
        const target = variant.folded.has(fold) ? undefined : folds.get(fold);
        if (target && !discards.has(key)) resolve(key, target, 'case_style');
      }
    }
  }

  if (order === 'fill-dropped') {
    for (const [alias, target] of aliases) {
      if (discards.get(alias) === UNDERSCORE_RULE) resolve(alias, target, 'declared');
    }
  }

  const heldTarget = (key: string): string | undefined => {
    // The alias-first order tries a declared alias first, then the case fold.
    const named = declared && Object.hasOwn(declared, key) ? declared[key] : undefined;
    const folded = caseStyle ? foldedTarget(key) : undefined;
    const target = named !== undefined && reaches(key, named) ? named : folded;
    return target !== undefined && reaches(key, target) && Object.hasOwn(current(), target)
      ? target
      : undefined;
  };

  const aliased = Object.keys(args).flatMap((alias) => {
    const target = moved.get(alias);
    return target === undefined ? [] : [{ alias, target }];
  });
  return {
    args: rewritten ?? args,
    aliased,
    changes,
    declined: declined ?? NO_DECLINES,
    heldTarget,
    unset,
  };
}

/** What {@link applyAliases} did to one attempt's arguments. */
interface AliasRewrite {
  aliased: PrevalidationReport['aliased'];
  args: Record<string, unknown>;
  changes: PrevalidationChange[];
  /** Each alias left in place because its target was present, mapped to that target. */
  declined: ReadonlyMap<string, string>;
  /** The target a key the stage left for the drop stands for, when the arguments hold it. */
  heldTarget: (key: string) => string | undefined;
  /** The deletion of each value a key took the place of because its field read it as unset. */
  unset: DeletionKind[];
}

/** No alias declined. */
const NO_DECLINES: ReadonlyMap<string, string> = new Map();

/** No key stands for a target. */
const NO_TARGET = (): undefined => undefined;

/**
 * Groups an attempt's declined aliases by target, each with every key the
 * caller sent for that target in argument order — `undefined` when none was
 * declined. `args` is the caller's own object, so a key the drop discarded
 * keeps its place. `dropped` are the attempt's underscore-rule drops, each
 * declined when it stands for a target the arguments hold.
 */
function collisionsIn(
  args: Record<string, unknown>,
  rewrite: AliasRewrite,
  dropped: readonly string[],
): readonly AliasCollision[] | undefined {
  const { aliased, heldTarget } = rewrite;
  const declined = new Map(rewrite.declined);
  for (const key of dropped) {
    const target = heldTarget(key);
    if (target !== undefined) declined.set(key, target);
  }
  if (declined.size === 0) return;
  const moved = new Map(aliased.map(({ alias, target }) => [alias, target]));
  const byTarget = new Map<string, { declined: string[]; keys: string[] }>();
  for (const target of declined.values()) byTarget.set(target, { declined: [], keys: [] });
  for (const key of Object.keys(args)) {
    const collision = byTarget.get(declined.get(key) ?? moved.get(key) ?? key);
    if (!collision) continue;
    collision.keys.push(key);
    if (declined.has(key)) collision.declined.push(key);
  }
  return [...byTarget].map(([target, collision]) => ({ ...collision, target }));
}

// ---------------------------------------------------------------------------
// Stage — drop client-added keys (#453)
// ---------------------------------------------------------------------------

/**
 * Root keys the drop stage takes, in argument order, each with the rule it
 * reports: the ignore-list entry that matched, or {@link UNDERSCORE_RULE}.
 */
type Discards = ReadonlyMap<string, string>;

/**
 * The root keys the drop stage takes: those the tool does not declare that are
 * either underscore-prefixed or on the ignore list. Three boundaries:
 *
 * - **A declared key is never dropped**, including a declared underscore-prefixed
 *   one. On a union root "declared" is every variant's root keys, since the
 *   matching variant is unknown until the discriminator is read.
 * - **An author-opened root is untouched** — its extra keys reach the handler
 *   today, and dropping them would delete data the author accepts on purpose.
 * - **The underscore rule is off for a tool declaring any underscore-prefixed
 *   key.** Otherwise a misspelled `_cursor` would be silently dropped instead of
 *   rejected by name, which is the failure #232 removed. The ignore list still
 *   applies there.
 */
function discardsIn(
  def: AnyToolDefinition,
  args: Record<string, unknown>,
  plan: InputPlan,
  options: InputHandlingOptions | undefined,
): Discards {
  const discards = new Map<string, string>();
  const ignoreKeys = options?.ignoreKeys;
  if (ignoreKeys === false || plan.anyOpen) return discards;

  const ignoreList = ignoreListFor(def, plan, ignoreKeys);
  for (const key of Object.keys(args)) {
    if (plan.allKeys.has(key)) continue;
    if (ignoreList.has(key)) discards.set(key, key);
    else if (!plan.underscoreDeclared && key.startsWith('_')) discards.set(key, UNDERSCORE_RULE);
  }
  return discards;
}

/**
 * Drops each of `discards` the alias stage left in `args`.
 *
 * Returns every drop in argument order, and the underscore-rule drops again for
 * the rejection report — an ignore-list drop is a client artifact and is never
 * reported.
 */
function dropKeys(
  args: Record<string, unknown>,
  discards: Discards,
): { args: Record<string, unknown>; changes: PrevalidationChange[]; ignored: string[] } {
  const changes: PrevalidationChange[] = [];
  const ignored: string[] = [];
  let kept: Record<string, unknown> | undefined;
  for (const [key, rule] of discards) {
    if (!Object.hasOwn(args, key)) continue;
    /**
     * Spread copies own properties by definition, so a caller's own `__proto__`
     * survives as a key instead of re-prototyping the copy; `delete` on that own
     * property is equally safe.
     */
    kept ??= { ...args };
    delete kept[key];
    if (rule === UNDERSCORE_RULE) ignored.push(key);
    changes.push({ kind: 'dropped', key, rule });
  }
  return { args: kept ?? args, changes, ignored };
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Runs both pre-parse stages under one order and collects what they changed.
 * The keys the drop takes are settled first, so the alias stage can leave them
 * to it, or claim them, as `order` and `settled` say ({@link applyAliases}).
 * Emits nothing: the parse has not yet decided which attempt the handler
 * receives.
 */
function runStages(
  def: AnyToolDefinition,
  args: unknown,
  options: InputHandlingOptions | undefined,
  order: StageOrder,
  settled?: SettledArguments,
): PrevalidatedArguments {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { args, changes: [] };
  }

  const plan = planFor(def.input);
  if (plan.variants.length === 0) return { args, changes: [] };

  const record = args as Record<string, unknown>;
  if (namesOnlyDeclaredKeys(plan, record)) return { args, changes: NO_CHANGES };

  const discards = discardsIn(def, record, plan, options);
  const rewrite = applyAliases(def, record, plan, options, order, discards, settled);
  const drop = dropKeys(rewrite.args, discards);
  const { aliased, unset } = rewrite;
  const { ignored } = drop;
  return {
    args: drop.args,
    changes: [...rewrite.changes, ...drop.changes],
    collisions: () => collisionsIn(record, rewrite, ignored),
    ...((aliased.length > 0 || ignored.length > 0) && { report: { aliased, ignored } }),
    ...(unset.length > 0 && { unset }),
  };
}

/** No key rewritten or dropped. */
const NO_CHANGES: readonly PrevalidationChange[] = [];

/**
 * Whether every key of `args` is one the variant they select declares — the
 * shape of nearly every call. Neither stage then has anything to do: the drop
 * skips a declared key, and an alias, declared or case-style, is a key the
 * variant does not declare. Checked first, so such a call allocates nothing
 * here and runs neither stage.
 */
function namesOnlyDeclaredKeys(plan: InputPlan, args: Record<string, unknown>): boolean {
  const variant = plan.variants.length === 1 ? plan.variants[0] : selectVariant(plan, args);
  if (!variant) return false;
  for (const key in args) {
    if (!variant.keys.has(key)) return false;
  }
  return true;
}

/**
 * Runs the pre-parse half of the step in its first order — a key the drop takes
 * is dropped, and the rest are read as aliases — and returns the arguments to
 * parse, with what the two stages changed.
 *
 * `args` is the caller's own object when nothing applied. Non-object arguments
 * are handed straight back: the schema's own rejection already says what
 * arrived.
 */
export function prevalidateToolArguments(
  def: AnyToolDefinition,
  args: unknown,
  options: InputHandlingOptions | undefined,
): PrevalidatedArguments {
  return runStages(def, args, options, 'drop-first');
}

/**
 * The attempt that replaces one the parse accepted after dropping a declared
 * `_q` alias (#717): the same stages, with that alias filling its target. The
 * value would otherwise be lost without a word, since the call validates
 * without it. Every other key the first order dropped stays dropped, as the
 * call never needed it. `settled` is given for a second reading of an attempt
 * that needed a repair ({@link applyAliases}).
 *
 * `undefined` when that attempt dropped no such alias, or none that this order
 * fills: something else the caller sent holds the target, or the selected
 * variant declares none.
 */
export function prevalidateFillingDropped(
  def: AnyToolDefinition,
  args: unknown,
  accepted: PrevalidatedArguments,
  options: InputHandlingOptions | undefined,
  settled?: SettledArguments,
): PrevalidatedArguments | undefined {
  const { inputAliases } = def;
  const dropsAlias =
    inputAliases !== undefined &&
    accepted.changes.some(
      (change) =>
        change.kind === 'dropped' &&
        change.rule === UNDERSCORE_RULE &&
        Object.hasOwn(inputAliases, change.key),
    );
  return dropsAlias ? rerun(def, args, accepted, options, 'fill-dropped', settled) : undefined;
}

/**
 * The retry for a call whose attempt failed (#563): the same stages with the
 * alias stage first, so a key the drop discarded — an underscore spelling of a
 * declared key, a key a declared alias names — reaches the rewrite. An
 * underscore-prefixed key the alias stage cannot resolve is still dropped after
 * it. An attempt only a respelled string or a deleted `""` made valid is
 * retried the same way, on what that parse `settled` ({@link applyAliases}).
 *
 * `undefined` when there is nothing to retry: the attempt dropped no key, or
 * this order hands the parse the same arguments, which would only repeat the
 * attempt.
 */
export function prevalidateAliasFirst(
  def: AnyToolDefinition,
  args: unknown,
  previous: PrevalidatedArguments,
  options: InputHandlingOptions | undefined,
  settled?: SettledArguments,
): PrevalidatedArguments | undefined {
  return previous.changes.some((change) => change.kind === 'dropped')
    ? rerun(def, args, previous, options, 'alias-first', settled)
    : undefined;
}

/** The stages run again in `order`, or `undefined` when that hands the parse the arguments `previous` did. */
function rerun(
  def: AnyToolDefinition,
  args: unknown,
  previous: PrevalidatedArguments,
  options: InputHandlingOptions | undefined,
  order: StageOrder,
  settled: SettledArguments | undefined,
): PrevalidatedArguments | undefined {
  const next = runStages(def, args, options, order, settled);
  // `previous` dropped a key, so the arguments were an object, and every order hands back one.
  const same = sameArguments(
    next.args as Record<string, unknown>,
    previous.args as Record<string, unknown>,
  );
  return same ? undefined : next;
}

/**
 * Whether two orderings of the stages produced the same arguments. Both only
 * move and delete keys of one caller object, never touching a value, so the
 * same key set holding the same values is the same parse.
 */
function sameArguments(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
}
