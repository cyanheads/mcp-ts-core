/**
 * @fileoverview Which `data.recovery` values are the framework's own default
 * wording, so a definition's `errors[]` contract can replace them.
 *
 * A framework throw writes a hint for any server that may reach it. One fixed
 * at its throw site, whatever failed there, is a default: a server that declares
 * the reason knows its own tools, and its declared `recovery` is the better
 * text. A hint chosen or worded from the failure at hand — the engine's
 * error class, a function it names, the limit it passed — says more than a
 * declared sentence can, and is thrown as a plain `recovery` instead.
 *
 * @module src/utils/internal/error-handler/defaultRecovery
 */

/**
 * The `recovery` objects {@link defaultRecovery} built, held by identity: the
 * mark survives a copy of the `data` around it, such as the error `withRetry`
 * rethrows, and appears on no error, in no log record, and on no wire.
 */
const defaults = new WeakSet<object>();

/**
 * `{ recovery: { hint } }`, ready to spread into an error's `data`, marked as
 * the framework's default. `resolveDeclaredFailure` replaces it with the
 * `recovery` a definition declares for the error's reason, and reports it as
 * it is when the reason is not declared.
 */
export function defaultRecovery(hint: string): { recovery: { hint: string } } {
  const recovery = { hint };
  defaults.add(recovery);
  return { recovery };
}

/** Whether `recovery`, as read from an error's `data`, is one {@link defaultRecovery} built. */
export function isDefaultRecovery(recovery: unknown): boolean {
  return defaults.has(recovery as object);
}
