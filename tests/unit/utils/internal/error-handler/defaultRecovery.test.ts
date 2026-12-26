/**
 * @fileoverview The framework's default recovery mark: what counts as one, and
 * which framework throw sites a definition's declared `recovery` replaces.
 * @module tests/unit/utils/internal/error-handler/defaultRecovery.test
 */

import { describe, expect, it } from 'vitest';

import { resolveDeclaredFailure } from '@/core/context.js';
import { assertCanvasIdShape, canvasNotFound } from '@/services/canvas/core/CanvasRegistry.js';
import { type ErrorContract, JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import {
  defaultRecovery,
  isDefaultRecovery,
} from '@/utils/internal/error-handler/defaultRecovery.js';
import { requestContextService } from '@/utils/internal/requestContext.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { decodeCursor } from '@/utils/pagination/pagination.js';
import { IdGenerator } from '@/utils/security/idGenerator.js';
import { sanitization } from '@/utils/security/sanitization.js';

const ctx = requestContextService.createRequestContext({ operation: 'default-recovery' });

/** What `run` throws or rejects with, as an `McpError`. */
async function failureOf(run: () => unknown): Promise<McpError> {
  const error = await Promise.try(run).then(
    () => expect.unreachable('expected the call to fail'),
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

describe('defaultRecovery', () => {
  const HINT = 'Fetch the record again before retrying.';

  it('builds a plain { recovery: { hint } } the mark leaves no trace on', () => {
    const data = defaultRecovery(HINT);

    expect(data).toStrictEqual({ recovery: { hint: HINT } });
    expect(Reflect.ownKeys(data.recovery)).toEqual(['hint']);
    expect(JSON.stringify(data)).toBe(JSON.stringify({ recovery: { hint: HINT } }));
  });

  it('marks the recovery it built, through any copy of the data around it', () => {
    const data = { reason: 'gone', ...defaultRecovery(HINT) };

    expect(isDefaultRecovery(data.recovery)).toBe(true);
    expect(isDefaultRecovery({ ...data, retryAttempts: 3 }.recovery)).toBe(true);
  });

  it.each([
    ['an object a server wrote with the same words', { hint: HINT }],
    ['a copy of a default a server reworked', { ...defaultRecovery(HINT).recovery }],
    ['a string', HINT],
    ['null', null],
    ['undefined', undefined],
  ])('does not take %s for a default', (_label, recovery) => {
    expect(isDefaultRecovery(recovery)).toBe(false);
  });
});

describe('framework throw sites under a declared reason (#637)', () => {
  const DECLARED = 'Call the listing tool again and pass an id it returned.';
  const ids = new IdGenerator({ project: 'PROJ' });

  /** The hint a caller gets for `error` from a definition that declares its reason. */
  function hintUnderContract(error: McpError): unknown {
    const contract: ErrorContract[] = [
      {
        reason: String(error.data?.reason),
        code: JsonRpcErrorCode.ValidationError,
        when: 'The framework refused the call.',
        recovery: DECLARED,
      },
    ];
    const { failure } = resolveDeclaredFailure(contract, error);
    return (failure.data as { recovery: { hint: unknown } }).recovery.hint;
  }

  it.each<[reason: string, run: () => unknown]>([
    [
      'canvas_not_found',
      () => {
        throw canvasNotFound('AAAAAAAAAA');
      },
    ],
    ['canvas_id_malformed', () => assertCanvasIdShape('x')],
    ['invalid_cursor', () => decodeCursor('not-a-cursor', ctx)],
    ['invalid_number', () => sanitization.sanitizeNumber('1e5')],
    ['invalid_path', () => sanitization.sanitizePath('')],
    ['path_traversal', () => sanitization.sanitizePath('../../etc/passwd')],
    ['absolute_path_disallowed', () => sanitization.sanitizePath('/etc/passwd')],
    ['invalid_json', () => sanitization.sanitizeJson('{')],
    ['invalid_id_format', () => ids.getEntityType('NOPREFIX')],
    [
      'invalid_url',
      () => fetchWithTimeout('ftp://example.com/x', 1_000, ctx, { rejectPrivateIPs: true }),
    ],
    [
      'private_address_blocked',
      () => fetchWithTimeout('http://127.0.0.1/x', 1_000, ctx, { rejectPrivateIPs: true }),
    ],
  ])('%s: the declared recovery replaces the framework’s default', async (reason, run) => {
    const error = await failureOf(run);

    expect(error.data?.reason).toBe(reason);
    expect(hintUnderContract(error)).toBe(DECLARED);
    // With the reason undeclared the default is what the caller gets.
    expect(error.data).toHaveProperty('recovery.hint', expect.stringMatching(/\w/));
    expect(resolveDeclaredFailure([], error).failure).toBe(error);
  });

  it.each<[reason: string, run: () => unknown, names: string]>([
    ['json_too_large', () => sanitization.sanitizeJson('[1,2,3]', 4), '4 bytes'],
    ['unknown_entity_type', () => ids.getEntityType('NOPE_A1B2C3'), 'PROJ'],
    ['invalid_url', () => sanitization.sanitizeUrl('ftp://example.com', ['https']), 'https'],
  ])('%s: a hint worded from the call stays', async (reason, run, names) => {
    const error = await failureOf(run);

    expect(error.data?.reason).toBe(reason);
    expect(hintUnderContract(error)).toEqual(expect.stringContaining(names));
  });
});
