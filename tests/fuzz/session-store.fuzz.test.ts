/**
 * @fileoverview Property-based security coverage for HTTP session identity
 * binding, capacity, and staleness expiry.
 * @module tests/fuzz/session-store.fuzz.test
 */

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type SessionConnection, SessionStore } from '@/mcp-server/transports/http/sessionStore.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';

/**
 * The protocol pair a session holds, reduced to what the store touches: a
 * `close()` on each half, counted so double-close regressions surface.
 */
interface FakeConnection extends SessionConnection {
  closes: { server: number; transport: number };
}

function fakeConnection(): FakeConnection {
  const closes = { server: 0, transport: 0 };
  return {
    closes,
    server: {
      close: vi.fn(async () => {
        closes.server += 1;
      }),
    },
    transport: {
      close: vi.fn(async () => {
        closes.transport += 1;
      }),
    },
  } as unknown as FakeConnection;
}

const hexIdArbitrary = fc
  .array(fc.constantFrom(...'0123456789abcdef'), { minLength: 64, maxLength: 64 })
  .map((characters) => characters.join(''));

const identityArbitrary = fc.record({
  tenantId: fc.string({ minLength: 1, maxLength: 40 }),
  clientId: fc.string({ minLength: 1, maxLength: 40 }),
  subject: fc.string({ minLength: 1, maxLength: 80 }),
});

describe('SessionStore fuzzing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts valid IDs only for the identity snapshot that created them', async () => {
    await fc.assert(
      fc.asyncProperty(hexIdArbitrary, identityArbitrary, async (sessionId, identity) => {
        const store = new SessionStore(30_000);
        try {
          store.register(sessionId, fakeConnection(), identity);
          expect(store.isValidForIdentity(sessionId, identity)).toBe(true);
          expect(
            store.isValidForIdentity(sessionId, {
              ...identity,
              tenantId: `${identity.tenantId}-other`,
            }),
          ).toBe(false);
          // An identity-bound session is never reachable without an identity.
          expect(store.isValidForIdentity(sessionId)).toBe(false);
        } finally {
          await store.destroy();
        }
      }),
      { numRuns: 100, seed: 20_260_805 },
    );
  });

  it('rejects arbitrary non-session strings with InvalidParams', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string().filter((value) => !/^[a-f0-9]{64}$/.test(value)),
          hexIdArbitrary.map((id) => id.slice(1)),
          hexIdArbitrary.map((id) => `${id}0`),
          hexIdArbitrary.map((id) => `g${id.slice(1)}`),
        ),
        async (sessionId) => {
          const store = new SessionStore(30_000);
          try {
            expect(() => store.register(sessionId, fakeConnection())).toThrow(
              expect.objectContaining({
                constructor: McpError,
                code: JsonRpcErrorCode.InvalidParams,
              }),
            );
            expect(store.getSessionCount()).toBe(0);
          } finally {
            await store.destroy();
          }
        },
      ),
      { numRuns: 100, seed: 20_260_806 },
    );
  });

  it('never registers past the configured capacity', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.uniqueArray(hexIdArbitrary, { minLength: 8, maxLength: 12 }),
        async (maxSessions, sessionIds) => {
          const store = new SessionStore(30_000, maxSessions);
          try {
            let rejected = 0;
            for (const sessionId of sessionIds) {
              try {
                store.register(sessionId, fakeConnection());
              } catch (error) {
                expect(error).toBeInstanceOf(McpError);
                expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
                rejected += 1;
              }
              expect(store.getSessionCount()).toBeLessThanOrEqual(maxSessions);
            }
            expect(store.getSessionCount()).toBe(maxSessions);
            expect(rejected).toBe(sessionIds.length - maxSessions);
          } finally {
            await store.destroy();
          }
        },
      ),
      { numRuns: 60, seed: 20_260_807 },
    );
  });

  it('expires a stale session and closes its connection exactly once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await fc.assert(
      fc.asyncProperty(hexIdArbitrary, identityArbitrary, async (sessionId, identity) => {
        vi.setSystemTime(0);
        const store = new SessionStore(1);
        const connection = fakeConnection();
        try {
          store.register(sessionId, connection, identity);
          vi.setSystemTime(1);
          expect(store.isValidForIdentity(sessionId, identity)).toBe(true);
          vi.setSystemTime(2);
          expect(store.isValidForIdentity(sessionId, identity)).toBe(false);
          expect(store.getSessionCount()).toBe(0);
          expect(store.getConnection(sessionId)).toBeUndefined();
          expect(connection.closes).toEqual({ server: 1, transport: 1 });
        } finally {
          await store.destroy();
        }
        // destroy() must not re-close a session it already terminated.
        expect(connection.closes).toEqual({ server: 1, transport: 1 });
      }),
      { numRuns: 25, seed: 20_260_808 },
    );
  });
});
