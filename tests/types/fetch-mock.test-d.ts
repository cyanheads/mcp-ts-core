/**
 * @fileoverview Typecheck suite for the `/testing` fetch harness. Pins that a
 * captured call's `route` admits `undefined`, since the harness records a
 * request no route matched, so an unguarded `call.route.<field>` read fails to
 * compile instead of crashing on an unmatched entry.
 * @module tests/types/fetch-mock.test-d
 */

import { describe, expectTypeOf, it } from 'vitest';
import type { FetchMockCall, FetchMockRoute } from '@/testing/index.js';

describe('FetchMockCall', () => {
  it('types route as the matched route or undefined', () => {
    expectTypeOf<FetchMockCall['route']>().toEqualTypeOf<FetchMockRoute | undefined>();
  });
});
