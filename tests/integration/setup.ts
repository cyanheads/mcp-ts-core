/**
 * @fileoverview Integration-suite build precondition.
 * Fails collection when required package outputs are absent or stale.
 * @module tests/integration/setup
 */

import { assertBuildFresh } from '../helpers/server-process.js';

/** Check the shared build once, before any fixture process can start. */
export default function setup(): void {
  assertBuildFresh();
}
