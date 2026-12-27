/**
 * @fileoverview Tests for the CanvasRegistry — id minting, sliding TTL,
 * 7-day absolute cap, per-tenant cap, reclaim at the cap, and sweeper. The
 * provider is mocked so tests run synchronously without DuckDB.
 * @module tests/unit/canvas/CanvasRegistry.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { validateDefinitions } from '@/linter/validate.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  CanvasIdSchema,
  CanvasRegistry,
  type CanvasRegistryOptions,
} from '@/services/canvas/core/CanvasRegistry.js';
import type { IDataCanvasProvider } from '@/services/canvas/core/IDataCanvasProvider.js';
import { runToolContract } from '@/testing/index.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { logger } from '@/utils/internal/logger.js';
import type { RequestContext } from '@/utils/internal/requestContext.js';
import { IdGenerator } from '@/utils/security/idGenerator.js';
import { type InstalledMetricReader, installMetricReader } from '../../../helpers/metric-reader.js';

/** Stub provider — only the lifecycle methods that CanvasRegistry calls are real. */
function makeStubProvider(): IDataCanvasProvider & {
  initCalls: string[];
  destroyCalls: string[];
} {
  const initCalls: string[] = [];
  const destroyCalls: string[] = [];
  return {
    name: 'stub',
    initCalls,
    destroyCalls,
    initCanvas: vi.fn(async (id: string) => {
      initCalls.push(id);
    }),
    destroyCanvas: vi.fn(async (id: string) => {
      destroyCalls.push(id);
    }),
    registerTable: vi.fn(),
    query: vi.fn(),
    export: vi.fn(),
    describe: vi.fn(),
    drop: vi.fn(),
    clear: vi.fn(),
    healthCheck: vi.fn(async () => true),
    shutdown: vi.fn(async () => {}),
  } as unknown as IDataCanvasProvider & {
    initCalls: string[];
    destroyCalls: string[];
  };
}

const baseContext: RequestContext = {
  requestId: 'test-req',
  timestamp: '2026-01-01T00:00:00.000Z',
  tenantId: 'tenant-a',
};

const TTL = 24 * 60 * 60 * 1000;
const ABSOLUTE_CAP = 7 * 24 * 60 * 60 * 1000;

function makeOptions(overrides: Partial<CanvasRegistryOptions> = {}): CanvasRegistryOptions {
  return {
    ttlMs: TTL,
    absoluteCapMs: ABSOLUTE_CAP,
    maxCanvasesPerTenant: 100,
    sweeperIntervalMs: 0, // disable interval; tests call sweep() directly
    ...overrides,
  };
}

describe('CanvasRegistry · acquire (new)', () => {
  it('mints a 10-char URL-safe canvas ID and calls initCanvas on the provider', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), () => 1_000_000);
    const result = await registry.acquire(undefined, 'tenant-a', baseContext);
    expect(result.canvasId).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(result.isNew).toBe(true);
    expect(result.tenantId).toBe('tenant-a');
    expect(provider.initCalls).toEqual([result.canvasId]);
    expect(new Date(result.expiresAt).getTime()).toBe(1_000_000 + TTL);
    await registry.shutdown(baseContext);
  });

  it('rolls back registry and provider state when initialization fails', async () => {
    const provider = makeStubProvider();
    vi.mocked(provider.initCanvas)
      .mockRejectedValueOnce(new Error('init failed'))
      .mockResolvedValueOnce(undefined);
    const registry = new CanvasRegistry(provider, makeOptions({ maxCanvasesPerTenant: 1 }));

    await expect(registry.acquire(undefined, 'tenant-a', baseContext)).rejects.toThrow(
      'init failed',
    );
    expect(registry.countForTenant('tenant-a')).toBe(0);
    expect(provider.destroyCalls).toHaveLength(1);

    await expect(registry.acquire(undefined, 'tenant-a', baseContext)).resolves.toMatchObject({
      isNew: true,
      tenantId: 'tenant-a',
    });
    await registry.shutdown(baseContext);
  });

  it('rolls back an initialization that is cancelled while the provider is pending', async () => {
    const provider = makeStubProvider();
    let releaseInit: (() => void) | undefined;
    vi.mocked(provider.initCanvas).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseInit = resolve;
        }),
    );
    const registry = new CanvasRegistry(provider, makeOptions());
    const controller = new AbortController();

    const acquiring = registry.acquire(undefined, 'tenant-a', baseContext, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(releaseInit).toBeTypeOf('function'));
    controller.abort(new DOMException('cancelled', 'AbortError'));
    releaseInit?.();

    await expect(acquiring).rejects.toMatchObject({ name: 'AbortError' });
    expect(registry.countForTenant('tenant-a')).toBe(0);
    expect(provider.destroyCalls).toHaveLength(1);
    await registry.shutdown(baseContext);
  });
});

describe('CanvasRegistry · acquire (existing)', () => {
  it('returns the same canvas with isNew=false and extends TTL', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);

    clock.mockReturnValue(2_000_000);
    const second = await registry.acquire(first.canvasId, 'tenant-a', baseContext);

    expect(second.canvasId).toBe(first.canvasId);
    expect(second.isNew).toBe(false);
    expect(new Date(second.expiresAt).getTime()).toBe(2_000_000 + TTL);
    expect(provider.initCalls).toEqual([first.canvasId]); // initCanvas not re-invoked
    await registry.shutdown(baseContext);
  });
});

// Issue #327 — a value that cannot be an id is an input error; only a
// well-formed id that is absent is a lookup miss. "Re-run the tool that
// produced this canvas_id" is unfollowable advice for an id no tool minted.
describe('CanvasRegistry · malformed vs missing ids (#327)', () => {
  /** Ids that fail the 10-char URL-safe format check. */
  const MALFORMED = ['x', 'not a real id', 'AAAAAAAAAAA', 'AAAAAAAA!!', ''] as const;

  /** Pins the structured malformed-input contract. */
  function expectMalformedShape(caught: unknown, canvasId: string): void {
    expect(caught).toBeInstanceOf(McpError);
    const err = caught as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).not.toMatch(/not found or expired/i);
    const data = err.data as {
      canvasId?: string;
      reason?: string;
      recovery?: { hint?: string };
    };
    expect(data.reason).toBe('canvas_id_malformed');
    expect(data.canvasId).toBe(canvasId);
    // The hint has to name the format, since re-running the producing tool
    // cannot correct a value that tool never produced.
    expect(data.recovery?.hint).toMatch(/10/);
  }

  it.each(MALFORMED)('acquire() rejects %o before any registry lookup', async (canvasId) => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      await registry.acquire(canvasId, 'tenant-a', baseContext);
    } catch (err) {
      caught = err;
    }
    expectMalformedShape(caught, canvasId);
    // The mint path never ran — no canvas was created for the bad id.
    expect(provider.initCalls).toEqual([]);
    expect(registry.countForTenant('tenant-a')).toBe(0);
    await registry.shutdown(baseContext);
  });

  it.each(MALFORMED)('drop() throws on %o instead of returning false', async (canvasId) => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      await registry.drop(canvasId, 'tenant-a', baseContext);
    } catch (err) {
      caught = err;
    }
    expectMalformedShape(caught, canvasId);
    await registry.shutdown(baseContext);
  });

  it('drop() still returns false for a well-formed id that is simply absent', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    await expect(registry.drop('AAAAAAAAAA', 'tenant-a', baseContext)).resolves.toBe(false);
    await registry.shutdown(baseContext);
  });

  it.each([
    ['missing', 'AAAAAAAAAA'],
    ['expired', 'expired'],
    ['cross-tenant', 'cross-tenant'],
  ])('acquire() keeps canvas_not_found for a well-formed but %s id', async (kind, seed) => {
    const provider = makeStubProvider();
    const clock = vi.fn(() => 1_000_000);
    const registry = new CanvasRegistry(provider, makeOptions(), clock);

    let canvasId = seed;
    let tenant = 'tenant-a';
    if (kind === 'expired') {
      canvasId = (await registry.acquire(undefined, 'tenant-a', baseContext)).canvasId;
      clock.mockReturnValue(1_000_000 + TTL + 1);
    } else if (kind === 'cross-tenant') {
      canvasId = (await registry.acquire(undefined, 'tenant-a', baseContext)).canvasId;
      tenant = 'tenant-b';
    }

    let caught: unknown;
    try {
      await registry.acquire(canvasId, tenant, baseContext);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    const err = caught as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.message).toMatch(/not found or expired/i);
    expect((err.data as { reason?: string }).reason).toBe('canvas_not_found');
    await registry.shutdown(baseContext);
  });
});

/** A tool whose only argument is a `canvas_id` declared with the exported schema. */
function canvasConsumer() {
  return tool('canvas_consumer', {
    description: 'Accepts a canvas id shaped by the exported schema.',
    input: z.object({ canvas_id: CanvasIdSchema.optional() }),
    output: z.object({ ok: z.boolean().describe('Always true.') }),
    handler: () => ({ ok: true }),
  });
}

describe('CanvasIdSchema (#327)', () => {
  it('accepts every id mintId() produces and rejects malformed values', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    for (let i = 0; i < 50; i += 1) {
      const { canvasId } = await registry.acquire(undefined, `tenant-${i}`, baseContext);
      expect(CanvasIdSchema.safeParse(canvasId).success).toBe(true);
    }
    for (const bad of ['x', 'AAAAAAAAAAA', 'AAAAAAAA!!', '']) {
      expect(CanvasIdSchema.safeParse(bad).success).toBe(false);
    }
    await registry.shutdown(baseContext);
  });

  it('emits the advertised string pattern through toJSONSchema', () => {
    expect(z.toJSONSchema(CanvasIdSchema)).toMatchObject({
      type: 'string',
      pattern: '^[A-Za-z0-9_-]{10}$',
    });
    // The pattern alone reads as noise to a model; the description is what
    // makes a schema-level rejection actionable.
    expect(z.toJSONSchema(CanvasIdSchema).description).toEqual(expect.any(String));
  });

  // #483 — a check message is not part of the JSON Schema Zod emits, so the
  // schema and a consumer's advertised inputSchema stay byte-identical:
  // `pattern` plus `description`, nothing else.
  it('emits exactly the pinned JSON Schema bytes', () => {
    expect(JSON.stringify(z.toJSONSchema(CanvasIdSchema))).toBe(
      '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","pattern":"^[A-Za-z0-9_-]{10}$","description":"Canvas ID as an earlier response on this server returned it — exactly 10 characters of letters, digits, hyphens, and underscores."}',
    );
  });

  it("leaves a consuming tool's advertised inputSchema byte-identical", () => {
    const standard = (
      canvasConsumer().input as unknown as {
        '~standard': { jsonSchema: { input: (o: { target: string }) => unknown } };
      }
    )['~standard'];
    expect(JSON.stringify(standard.jsonSchema.input({ target: 'draft-2020-12' }))).toBe(
      '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"canvas_id":{"type":"string","pattern":"^[A-Za-z0-9_-]{10}$","description":"Canvas ID as an earlier response on this server returned it — exactly 10 characters of letters, digits, hyphens, and underscores."}},"additionalProperties":false}',
    );
  });

  it('passes schema-serializable inside a tool input', () => {
    const report = validateDefinitions({ tools: [canvasConsumer()] });
    expect(
      [...report.errors, ...report.warnings].filter((d) => d.rule === 'schema-serializable'),
    ).toEqual([]);
    expect(report.passed).toBe(true);
  });
});

// Issue #483 — the regex check carries a message saying what a canvas ID is,
// so a table name or an id wrapped in prose is rejected with more than the
// bare pattern. The argument-rejection envelope renders the issue message into
// its own message and hint, so both are asserted to contain it rather than to
// equal a fixed rendering.
describe('CanvasIdSchema · rejection message (#483)', () => {
  const CANVAS_ID_MESSAGE =
    'Expected a canvas ID exactly as an earlier response on this server returned it: 10 characters of letters, digits, hyphens, and underscores. A table name is not a canvas ID.';

  interface ArgumentRejection {
    code: number;
    data: {
      issues: { code: string; message: string; path: PropertyKey[] }[];
      reason: string;
      recovery: { hint: string };
    };
    message: string;
  }

  it.each(['df_abc123', 'x', 'AbC-_12345 is the canvas', 'AAAAAAAAAAA', ''])(
    'rejects canvas_id %o as invalid_arguments naming what a canvas ID is',
    async (bad) => {
      const result = await runToolContract(canvasConsumer(), { canvas_id: bad });

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: ArgumentRejection }).error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.issues).toHaveLength(1);
      expect(error.data.issues[0]).toMatchObject({
        code: 'invalid_format',
        message: CANVAS_ID_MESSAGE,
        path: ['canvas_id'],
      });
      expect(error.message).toContain(CANVAS_ID_MESSAGE);
      expect(error.data.recovery.hint).toContain(CANVAS_ID_MESSAGE);
      // The content[] surface a format()-only client reads carries it too.
      expect((result.content[0] as { text: string }).text).toContain(CANVAS_ID_MESSAGE);
    },
  );

  it('accepts a well-formed id on the same tool', async () => {
    const result = await runToolContract(canvasConsumer(), { canvas_id: 'AbC-_12345' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ ok: true });
  });

  it('agrees with the canvas_id_malformed hint on what a canvas ID is', async () => {
    const issue = CanvasIdSchema.safeParse('df_abc123').error?.issues[0];
    expect(issue?.message).toBe(CANVAS_ID_MESSAGE);

    const registry = new CanvasRegistry(makeStubProvider(), makeOptions());
    const malformed = await registry.drop('df_abc123', 'tenant-a', baseContext).catch((e) => e);
    const hint = (malformed as McpError).data?.recovery as { hint: string };
    for (const fact of [
      'exactly as an earlier response',
      '10 characters of letters, digits, hyphens, and underscores',
    ]) {
      expect(hint.hint).toContain(fact);
      expect(CANVAS_ID_MESSAGE).toContain(fact);
    }
    await registry.shutdown(baseContext);
  });
});

// Issue #261 — every registry not-found throw must carry a structured
// `reason: 'canvas_not_found'` and a default `recovery.hint`, so consumer
// tools that declare a `canvas_not_found` error contract surface reason and
// recovery on the wire (the throw happens inside the framework, before any
// handler code can rewrap it).
describe('CanvasRegistry · not-found error shape (#261)', () => {
  /** Pins the structured not-found contract: reason, canvasId, recovery hint. */
  function expectCanvasNotFoundShape(caught: unknown, canvasId: string): void {
    expect(caught).toBeInstanceOf(McpError);
    const err = caught as McpError;
    expect(err.message).toMatch(/not found or expired/i);
    // The default guidance must not steer agents toward omitting canvas_id —
    // omission mints a fresh empty canvas, and a tool that requires the id
    // would reject the retry, looping the agent.
    expect(err.message).not.toMatch(/omit/i);
    const data = err.data as {
      canvasId?: string;
      reason?: string;
      recovery?: { hint?: string };
    };
    expect(data.reason).toBe('canvas_not_found');
    expect(data.canvasId).toBe(canvasId);
    expect(typeof data.recovery?.hint).toBe('string');
    expect((data.recovery?.hint ?? '').length).toBeGreaterThan(0);
    expect(data.recovery?.hint).not.toMatch(/omit/i);
  }

  it('acquire() with an unknown id carries reason + recovery', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      await registry.acquire('AAAAAAAAAA', 'tenant-a', baseContext);
    } catch (err) {
      caught = err;
    }
    expectCanvasNotFoundShape(caught, 'AAAAAAAAAA');
    await registry.shutdown(baseContext);
  });

  it('touchOrThrow() carries reason + recovery', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      registry.touchOrThrow('AAAAAAAAAA', 'tenant-a');
    } catch (err) {
      caught = err;
    }
    expectCanvasNotFoundShape(caught, 'AAAAAAAAAA');
    await registry.shutdown(baseContext);
  });

  it('touchWithTable() carries reason + recovery', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      registry.touchWithTable('AAAAAAAAAA', 'tenant-a', 'my_table');
    } catch (err) {
      caught = err;
    }
    expectCanvasNotFoundShape(caught, 'AAAAAAAAAA');
    await registry.shutdown(baseContext);
  });

  it('touchWithSqlTables() carries reason + recovery', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    let caught: unknown;
    try {
      registry.touchWithSqlTables('AAAAAAAAAA', 'tenant-a', undefined, 'SELECT 1 FROM t');
    } catch (err) {
      caught = err;
    }
    expectCanvasNotFoundShape(caught, 'AAAAAAAAAA');
    await registry.shutdown(baseContext);
  });

  it('an expired canvas surfaces the same structured shape', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);

    clock.mockReturnValue(1_000_000 + TTL + 1);
    let caught: unknown;
    try {
      registry.touchOrThrow(first.canvasId, 'tenant-a');
    } catch (err) {
      caught = err;
    }
    expectCanvasNotFoundShape(caught, first.canvasId);
    await registry.shutdown(baseContext);
  });
});

describe('CanvasRegistry · sliding TTL and absolute cap', () => {
  it('enforces 7-day absolute cap even with continuous touches', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);

    // Walk forward in 1-hour steps for 8 days, touching each step.
    for (let elapsed = 0; elapsed < ABSOLUTE_CAP; elapsed += 60 * 60 * 1000) {
      clock.mockReturnValue(1_000_000 + elapsed);
      const r = await registry.acquire(first.canvasId, 'tenant-a', baseContext);
      expect(r.canvasId).toBe(first.canvasId);
    }

    // One step past the absolute cap — must reject.
    clock.mockReturnValue(1_000_000 + ABSOLUTE_CAP + 1);
    await expect(registry.acquire(first.canvasId, 'tenant-a', baseContext)).rejects.toThrow(
      /not found or expired/i,
    );
    await registry.shutdown(baseContext);
  });

  it('clamps expiresAt to the absolute cap when sliding extension would exceed it', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);

    // Walk forward in 1-hour steps to keep the canvas alive, until we're
    // within the sliding window of the absolute cap.
    const oneHour = 60 * 60 * 1000;
    let elapsed = oneHour;
    while (elapsed < ABSOLUTE_CAP - oneHour) {
      clock.mockReturnValue(1_000_000 + elapsed);
      const r = await registry.acquire(first.canvasId, 'tenant-a', baseContext);
      // Until we're inside the last 24h before the cap, sliding wins.
      if (1_000_000 + elapsed + TTL <= 1_000_000 + ABSOLUTE_CAP) {
        expect(new Date(r.expiresAt).getTime()).toBe(1_000_000 + elapsed + TTL);
      } else {
        expect(new Date(r.expiresAt).getTime()).toBe(1_000_000 + ABSOLUTE_CAP);
      }
      elapsed += oneHour;
    }
    // Touch in the last 24h before the cap — sliding would exceed the cap,
    // so expiresAt is clamped to absolute.
    clock.mockReturnValue(1_000_000 + ABSOLUTE_CAP - oneHour);
    const last = await registry.acquire(first.canvasId, 'tenant-a', baseContext);
    expect(new Date(last.expiresAt).getTime()).toBe(1_000_000 + ABSOLUTE_CAP);
    await registry.shutdown(baseContext);
  });

  // Issue #598 — `DataCanvas.acquireShared` sizes the stored id's TTL from it.
  it('exposes the configured absolute cap', async () => {
    const registry = new CanvasRegistry(makeStubProvider(), makeOptions({ absoluteCapMs: 90_500 }));
    expect(registry.absoluteCapMs).toBe(90_500);
    await registry.shutdown(baseContext);
  });
});

describe('CanvasRegistry · per-tenant cap', () => {
  it('throws RateLimited when the tenant exceeds the cap', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions({ maxCanvasesPerTenant: 2 }));
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await expect(registry.acquire(undefined, 'tenant-a', baseContext)).rejects.toThrow(
      /active canvas cap/i,
    );
    // Other tenants are unaffected.
    await expect(registry.acquire(undefined, 'tenant-b', baseContext)).resolves.toBeTruthy();
    await registry.shutdown(baseContext);
  });

  it('countForTenant tracks active count', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    expect(registry.countForTenant('tenant-a')).toBe(0);
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await registry.acquire(undefined, 'tenant-a', baseContext);
    expect(registry.countForTenant('tenant-a')).toBe(2);
    expect(registry.totalActive()).toBe(2);
    await registry.shutdown(baseContext);
  });

  // Issue #275 — the cap is a local capacity decision that shares -32003 with
  // upstream throttling. `data.reason` is what separates the two, on the wire
  // and in `mcp.tool.error_category`.
  describe('capacity refusal shape (#275)', () => {
    /** The cap refusal thrown after `maxCanvasesPerTenant` is reached. */
    async function refusal(): Promise<McpError> {
      const provider = makeStubProvider();
      const registry = new CanvasRegistry(provider, makeOptions({ maxCanvasesPerTenant: 2 }));
      await registry.acquire(undefined, 'tenant-a', baseContext);
      await registry.acquire(undefined, 'tenant-a', baseContext);
      let caught: unknown;
      try {
        await registry.acquire(undefined, 'tenant-a', baseContext);
      } catch (err) {
        caught = err;
      }
      await registry.shutdown(baseContext);
      expect(caught).toBeInstanceOf(McpError);
      return caught as McpError;
    }

    it('keeps RateLimited and carries reason, retryable, and the occupancy counts', async () => {
      const err = await refusal();

      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toMatchObject({
        reason: 'canvas_capacity_exhausted',
        retryable: true,
        tenantId: 'tenant-a',
        activeCount: 2,
        cap: 2,
      });
    });

    it('recovers through reuse, which is the one path open in every configuration', async () => {
      const hint = (await refusal()).data?.recovery as { hint?: string } | undefined;

      // Under the collapsed `default` tenant the occupied slots may belong to
      // other callers, so the hint has to lead with passing back an id the
      // caller already holds.
      expect(hint?.hint).toBe(
        'Pass a canvas_id you already hold instead of omitting it to create another, or retry once idle canvases pass their TTL.',
      );
    });

    // Issue #748 — a consumer's drop tool usually drops one table, which frees
    // no slot; the framework cannot tell which kind a server ships.
    it('names no drop tool', async () => {
      const hint = (await refusal()).data?.recovery as { hint?: string } | undefined;

      expect(hint?.hint).not.toMatch(/drop/i);
    });

    it('carries no advice in the message that the hint contradicts', async () => {
      const err = await refusal();

      expect(err.message).toBe('Tenant has reached the active canvas cap (2).');
      expect(err.message).not.toMatch(/drop unused canvases/i);
    });
  });
});

// Issue #253 — every unauthenticated HTTP caller shares one tenant, so a full
// pool of canvases nobody is using refused callers who had staged nothing.
describe('CanvasRegistry · reclaim at the cap (#253)', () => {
  const MINUTE = 60_000;
  const refused = {
    code: JsonRpcErrorCode.RateLimited,
    data: { reason: 'canvas_capacity_exhausted' },
  };
  const gone = { code: JsonRpcErrorCode.NotFound, data: { reason: 'canvas_not_found' } };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A registry on a clock only `wait` moves, reclaiming a canvas idle for 10 minutes. */
  function setup(
    maxCanvasesPerTenant: number,
    overrides: Partial<CanvasRegistryOptions> = { reclaimIdleMs: 10 * MINUTE },
  ) {
    let now = 1_800_000_000_000;
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(
      provider,
      makeOptions({ maxCanvasesPerTenant, ...overrides }),
      () => now,
    );
    return {
      provider,
      registry,
      mint: (options?: { signal?: AbortSignal }) =>
        registry.acquire(undefined, 'default', baseContext, options),
      reuse: (canvasId: string) => registry.acquire(canvasId, 'default', baseContext),
      wait: (ms: number) => {
        now += ms;
      },
    };
  }

  /** Leave the provider's next teardown pending until the returned function is called. */
  function holdTeardown(provider: IDataCanvasProvider): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    vi.mocked(provider.destroyCanvas).mockReturnValueOnce(promise);
    return resolve;
  }

  it('evicts the least recently used canvas once it has been idle for 10 minutes, not before', async () => {
    const { provider, registry, mint, reuse, wait } = setup(2);
    const older = await mint();
    wait(MINUTE);
    const newer = await mint();
    wait(MINUTE);
    await reuse(older.canvasId); // `newer` is the one used longest ago from here

    wait(9 * MINUTE - 1);
    await expect(mint()).rejects.toMatchObject(refused);
    expect(provider.destroyCalls).toEqual([]);

    wait(1);
    const minted = await mint();
    expect(minted.isNew).toBe(true);
    expect(provider.destroyCalls).toEqual([newer.canvasId]);
    expect(registry.countForTenant('default')).toBe(2);
    await expect(reuse(older.canvasId)).resolves.toMatchObject({ isNew: false });
  });

  it('answers canvas_not_found, with its re-stage hint, for an ID that was evicted', async () => {
    const { mint, reuse, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    await mint();

    await expect(reuse(canvasId)).rejects.toMatchObject({
      ...gone,
      data: {
        ...gone.data,
        canvasId,
        recovery: {
          hint: 'Re-run the tool that produced this canvas_id to stage fresh data, or verify the id was copied correctly.',
        },
      },
    });
  });

  it('evicts nothing below the cap', async () => {
    const { provider, mint, wait } = setup(2);
    await mint();
    wait(60 * MINUTE);
    await mint();
    expect(provider.destroyCalls).toEqual([]);
  });

  it('refuses however long the canvases were idle when no idle time is set', async () => {
    const { provider, mint, wait } = setup(1, {});
    await mint();
    wait(23 * 60 * MINUTE);
    await expect(mint()).rejects.toMatchObject(refused);
    expect(provider.destroyCalls).toEqual([]);
  });

  it('tells a refused caller to retry in 10 minutes, not at the TTL', async () => {
    const { mint } = setup(1);
    await mint();
    await expect(mint()).rejects.toMatchObject({
      message: 'Tenant has reached the active canvas cap (1).',
      data: {
        retryable: true,
        activeCount: 1,
        cap: 1,
        recovery: {
          hint: 'Pass a canvas_id you already hold instead of omitting it to create another, or retry in 10 minutes, once an idle canvas can be reclaimed.',
        },
      },
    });
  });

  it('never evicts the canvas of another tenant', async () => {
    const { provider, registry, mint, wait } = setup(1);
    const other = await registry.acquire(undefined, 'tenant-b', baseContext);
    wait(5 * MINUTE);
    await mint();
    wait(6 * MINUTE); // only tenant-b's canvas is past the idle time

    await expect(mint()).rejects.toMatchObject(refused);
    expect(provider.destroyCalls).toEqual([]);
    await expect(registry.acquire(other.canvasId, 'tenant-b', baseContext)).resolves.toMatchObject({
      isNew: false,
    });
  });

  it('protects a canvas while an operation runs on it, and for 10 minutes after the last one ends', async () => {
    const { provider, registry, mint, wait } = setup(1);
    const { canvasId } = await mint();
    const first = registry.beginOperation(canvasId, 'default');
    const second = registry.beginOperation(canvasId, 'default');

    wait(30 * MINUTE);
    await expect(mint()).rejects.toMatchObject(refused);
    first[Symbol.dispose]();
    wait(30 * MINUTE);
    await expect(mint()).rejects.toMatchObject(refused);
    second[Symbol.dispose]();
    wait(10 * MINUTE - 1);
    await expect(mint()).rejects.toMatchObject(refused);
    expect(provider.destroyCalls).toEqual([]);

    wait(1);
    await mint();
    expect(provider.destroyCalls).toEqual([canvasId]);
  });

  it('passes over a busy canvas for an idle one used more recently', async () => {
    const { provider, registry, mint, wait } = setup(2);
    const busy = await mint();
    using _running = registry.beginOperation(busy.canvasId, 'default');
    wait(MINUTE);
    const idle = await mint();
    wait(10 * MINUTE);

    await mint();
    expect(provider.destroyCalls).toEqual([idle.canvasId]);
  });

  it('gives one idle canvas to one of two mints at once and refuses the other, never passing the cap', async () => {
    const { provider, registry, mint, wait } = setup(2);
    const idle = await mint();
    wait(10 * MINUTE);
    await mint();
    const release = holdTeardown(provider);

    const winner = mint();
    await expect(mint()).rejects.toMatchObject(refused);
    expect(registry.countForTenant('default')).toBe(2);
    release();
    await expect(winner).resolves.toMatchObject({ isNew: true });
    expect(registry.countForTenant('default')).toBe(2);
    expect(vi.mocked(provider.destroyCanvas).mock.calls.map(([id]) => id)).toEqual([idle.canvasId]);
  });

  it('gives two mints at once two different idle canvases', async () => {
    const { provider, registry, mint, wait } = setup(2);
    const idle = [await mint(), await mint()].map(({ canvasId }) => canvasId);
    wait(10 * MINUTE);

    const minted = await Promise.all([mint(), mint()]);
    expect(new Set(minted.map(({ canvasId }) => canvasId)).size).toBe(2);
    expect([...provider.destroyCalls].sort()).toEqual([...idle].sort());
    expect(registry.countForTenant('default')).toBe(2);
  });

  it('settles an eviction racing an acquire of the same ID for whichever came first', async () => {
    const { mint, reuse, wait } = setup(1);
    const { canvasId } = await mint();

    wait(10 * MINUTE);
    const [reused, refusedMint] = await Promise.allSettled([reuse(canvasId), mint()]);
    expect(reused).toMatchObject({ status: 'fulfilled', value: { canvasId, isNew: false } });
    expect(refusedMint).toMatchObject({ status: 'rejected', reason: refused });

    wait(10 * MINUTE);
    const [minted, lost] = await Promise.allSettled([mint(), reuse(canvasId)]);
    expect(minted).toMatchObject({ status: 'fulfilled', value: { isNew: true } });
    expect(lost).toMatchObject({ status: 'rejected', reason: gone });
  });

  it('creates the new canvas only once the evicted one is torn down', async () => {
    const { provider, mint, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    const release = holdTeardown(provider);

    const minting = mint();
    await vi.waitFor(() =>
      expect(provider.destroyCanvas).toHaveBeenCalledWith(canvasId, baseContext),
    );
    expect(provider.initCalls).toEqual([canvasId]);
    release();
    const minted = await minting;
    expect(provider.initCalls).toEqual([canvasId, minted.canvasId]);
  });

  it('logs the eviction at info with the canvas ID and its idle time', async () => {
    const { mint, wait } = setup(1);
    const { canvasId } = await mint();
    const info = vi.spyOn(logger, 'info');
    wait(12 * MINUTE);
    await mint();

    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[1]).toMatchObject({
      tenantId: 'default',
      extra: { canvasId, idleMs: 12 * MINUTE },
    });
  });

  it('mints although the teardown of the evicted canvas fails, and logs that failure', async () => {
    const { provider, registry, mint, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    vi.mocked(provider.destroyCanvas).mockRejectedValueOnce(new Error('close failed'));
    const warning = vi.spyOn(logger, 'warning');

    await expect(mint()).resolves.toMatchObject({ isNew: true });
    expect(registry.countForTenant('default')).toBe(1);
    expect(warning).toHaveBeenCalledWith(
      'Provider destroyCanvas failed during canvas cleanup.',
      expect.objectContaining({ extra: { canvasId, error: 'close failed' } }),
    );
  });

  it('evicts nothing for a mint whose signal has already aborted', async () => {
    const { provider, mint, wait } = setup(1);
    await mint();
    wait(10 * MINUTE);
    const reason = new Error('cancelled');

    await expect(mint({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(provider.destroyCalls).toEqual([]);
  });

  it('creates no canvas for a mint cancelled during the teardown, and frees its slot', async () => {
    const { provider, registry, mint, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    const release = holdTeardown(provider);
    const controller = new AbortController();
    const reason = new Error('cancelled');

    const minting = mint({ signal: controller.signal });
    controller.abort(reason);
    release();
    await expect(minting).rejects.toBe(reason);
    expect(provider.initCalls).toEqual([canvasId]);
    expect(registry.countForTenant('default')).toBe(0);
  });

  it('creates no canvas on a provider that shut down during the teardown', async () => {
    const { provider, registry, mint, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    const release = holdTeardown(provider);

    const minting = mint();
    await registry.shutdown(baseContext);
    expect(provider.shutdown).toHaveBeenCalledTimes(1);
    release();
    await expect(minting).rejects.toThrow('Canvas registry is shutting down.');
    expect(provider.initCalls).toEqual([canvasId]);
    expect(registry.totalActive()).toBe(0);
  });

  describe('while a canvas is still opening', () => {
    /** Leave the provider's next `initCanvas` pending until the returned function is called. */
    function holdOpening(provider: IDataCanvasProvider): () => void {
      const { promise, resolve } = Promise.withResolvers<void>();
      vi.mocked(provider.initCanvas).mockReturnValueOnce(promise);
      return resolve;
    }

    it('refuses a mint rather than evict it, and hands its caller a canvas that works', async () => {
      const { provider, registry, mint, reuse, wait } = setup(1);
      const opened = holdOpening(provider);
      const opening = mint();
      wait(10 * MINUTE);

      await expect(mint()).rejects.toMatchObject(refused);
      expect(provider.destroyCalls).toEqual([]);

      opened();
      const { canvasId } = await opening;
      expect(registry.countForTenant('default')).toBe(1);
      await expect(reuse(canvasId)).resolves.toMatchObject({ canvasId, isNew: false });
    });

    it('starts its idle time once it is open', async () => {
      const { provider, mint, wait } = setup(1);
      const opened = holdOpening(provider);
      const opening = mint();
      wait(10 * MINUTE);
      opened();
      const { canvasId } = await opening;

      wait(10 * MINUTE - 1);
      await expect(mint()).rejects.toMatchObject(refused);
      wait(1);
      await expect(mint()).resolves.toMatchObject({ isNew: true });
      expect(provider.destroyCalls).toEqual([canvasId]);
    });

    it('keeps it through a sweep, and gives it its full TTL once it is open', async () => {
      const { provider, registry, mint, reuse, wait } = setup(2);
      const other = await mint();
      const opened = holdOpening(provider);
      const opening = mint();
      wait(TTL);
      await registry.sweep();
      expect(provider.destroyCalls).toEqual([other.canvasId]);

      opened();
      const { canvasId, expiresAt } = await opening;
      expect(Date.parse(expiresAt)).toBe(1_800_000_000_000 + 2 * TTL);
      await expect(reuse(canvasId)).resolves.toMatchObject({ isNew: false });
    });

    it('releases its engine and refuses its caller when the registry shuts down meanwhile', async () => {
      const { provider, registry, mint } = setup(1);
      const opened = holdOpening(provider);
      const opening = mint();
      await registry.shutdown(baseContext);
      const releasedBefore = provider.destroyCalls.length;

      opened();
      await expect(opening).rejects.toThrow('Canvas registry is shutting down.');
      expect(provider.destroyCalls.length).toBe(releasedBefore + 1);
      expect(registry.totalActive()).toBe(0);
    });
  });

  it('evicts nothing when no unused canvas ID can be minted', async () => {
    const { provider, mint, reuse, wait } = setup(1);
    const { canvasId } = await mint();
    wait(10 * MINUTE);
    vi.spyOn(IdGenerator.prototype, 'generateRandomString').mockReturnValue(canvasId);

    await expect(mint()).rejects.toMatchObject({ code: JsonRpcErrorCode.Conflict });
    expect(provider.destroyCalls).toEqual([]);
    await expect(reuse(canvasId)).resolves.toMatchObject({ isNew: false });
  });
});

describe('CanvasRegistry · drop and sweep', () => {
  it('drop() destroys the canvas and decrements counts', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);
    const ok = await registry.drop(first.canvasId, 'tenant-a', baseContext);
    expect(ok).toBe(true);
    expect(provider.destroyCalls).toContain(first.canvasId);
    expect(registry.countForTenant('tenant-a')).toBe(0);
    await registry.shutdown(baseContext);
  });

  it('drop() returns false for cross-tenant canvases (no destruction leak)', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    const first = await registry.acquire(undefined, 'tenant-a', baseContext);
    const ok = await registry.drop(first.canvasId, 'tenant-b', baseContext);
    expect(ok).toBe(false);
    expect(provider.destroyCalls).not.toContain(first.canvasId);
    await registry.shutdown(baseContext);
  });

  it('sweep() destroys all expired canvases', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const a = await registry.acquire(undefined, 'tenant-a', baseContext);
    const b = await registry.acquire(undefined, 'tenant-b', baseContext);

    clock.mockReturnValue(1_000_000 + TTL + 1);
    await registry.sweep();
    expect(provider.destroyCalls.sort()).toEqual([a.canvasId, b.canvasId].sort());
    expect(registry.totalActive()).toBe(0);
    await registry.shutdown(baseContext);
  });
});

describe('CanvasRegistry · per-table TTL', () => {
  it('registerTableTtl sets expiresAt that appears in annotateDescribeResult', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 5 * 60 * 1000; // 5 min
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'my_table', TABLE_TTL);

    const raw = [
      { name: 'my_table', kind: 'table' as const, rowCount: 10, columns: [] },
      { name: 'other_table', kind: 'table' as const, rowCount: 5, columns: [] },
    ];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);

    expect(annotated[0]?.expiresAt).toBe(new Date(1_000_000 + TABLE_TTL).toISOString());
    expect(annotated[1]?.expiresAt).toBeUndefined();
    await registry.shutdown(baseContext);
  });

  it('touchWithTable slides per-table expiry on registerTable', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 5 * 60 * 1000;
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'my_table', TABLE_TTL);

    // Advance time and touch the table
    clock.mockReturnValue(2_000_000);
    registry.touchWithTable(r.canvasId, 'tenant-a', 'my_table');

    const raw = [{ name: 'my_table', kind: 'table' as const, rowCount: 0, columns: [] }];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    expect(annotated[0]?.expiresAt).toBe(new Date(2_000_000 + TABLE_TTL).toISOString());
    await registry.shutdown(baseContext);
  });

  it('touchWithSqlTables slides tables referenced in SQL text', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 5 * 60 * 1000;
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'orders', TABLE_TTL);
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'customers', TABLE_TTL);

    clock.mockReturnValue(2_000_000);
    registry.touchWithSqlTables(
      r.canvasId,
      'tenant-a',
      undefined,
      'SELECT * FROM orders JOIN customers ON orders.cid = customers.id',
    );

    const raw = [
      { name: 'orders', kind: 'table' as const, rowCount: 0, columns: [] },
      { name: 'customers', kind: 'table' as const, rowCount: 0, columns: [] },
    ];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    expect(annotated[0]?.expiresAt).toBe(new Date(2_000_000 + TABLE_TTL).toISOString());
    expect(annotated[1]?.expiresAt).toBe(new Date(2_000_000 + TABLE_TTL).toISOString());
    await registry.shutdown(baseContext);
  });

  it('sweep() drops expired table but leaves the canvas alive with remaining tables', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 10 * 60 * 1000; // 10 min
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'old_table', TABLE_TTL);
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'fresh_table', TABLE_TTL * 10);

    // Advance past old_table TTL but well within canvas TTL and fresh_table TTL
    clock.mockReturnValue(1_000_000 + TABLE_TTL + 1);
    await registry.sweep();

    // old_table should have been dropped via provider.drop
    expect(provider.drop).toHaveBeenCalledWith(r.canvasId, 'old_table', expect.any(Object));
    // Canvas itself is still alive (not destroyed)
    expect(provider.destroyCalls).not.toContain(r.canvasId);
    expect(registry.totalActive()).toBe(1);

    // Annotate — old_table is gone from bookkeeping, fresh_table still has expiresAt
    const raw = [
      { name: 'old_table', kind: 'table' as const, rowCount: 0, columns: [] },
      { name: 'fresh_table', kind: 'table' as const, rowCount: 0, columns: [] },
    ];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    expect(annotated[0]?.expiresAt).toBeUndefined(); // bookkeeping cleared
    expect(annotated[1]?.expiresAt).toBeDefined();

    await registry.shutdown(baseContext);
  });

  it('sweep ordering: table drop pass runs before canvas-level expiry check', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 10 * 60 * 1000; // 10 min
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'expiring_table', TABLE_TTL);

    // Advance past both the table TTL and the canvas TTL in one step — if the
    // canvas pass ran first, the table pass would find no record and skip the drop.
    clock.mockReturnValue(1_000_000 + TTL + 1);
    await registry.sweep();

    expect(provider.drop).toHaveBeenCalledWith(r.canvasId, 'expiring_table', expect.any(Object));
    expect(provider.destroyCalls).toEqual([r.canvasId]);
    const [dropOrder] = vi.mocked(provider.drop).mock.invocationCallOrder;
    const [destroyOrder] = vi.mocked(provider.destroyCanvas).mock.invocationCallOrder;
    expect(dropOrder).toBeLessThan(destroyOrder as number);
    await registry.shutdown(baseContext);
  });

  it('dropTableBookkeeping removes the entry so annotate returns no expiresAt', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    registry.registerTableTtl(r.canvasId, 'tenant-a', 'gone_table', 60_000);
    registry.dropTableBookkeeping(r.canvasId, 'tenant-a', 'gone_table');

    const raw = [{ name: 'gone_table', kind: 'table' as const, rowCount: 0, columns: [] }];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    expect(annotated[0]?.expiresAt).toBeUndefined();
    await registry.shutdown(baseContext);
  });

  it('sweep() keeps bookkeeping when provider.drop throws and retries next pass', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 10 * 60 * 1000;
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'stuck_table', TABLE_TTL);

    clock.mockReturnValue(1_000_000 + TABLE_TTL + 1);
    (provider.drop as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('transient'));
    await registry.sweep();

    // Drop failed — bookkeeping survives so the table is still tracked as expired.
    const raw = [{ name: 'stuck_table', kind: 'table' as const, rowCount: 0, columns: [] }];
    expect(
      registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw)[0]?.expiresAt,
    ).toBeDefined();

    // Next sweep: drop succeeds, bookkeeping cleared.
    await registry.sweep();
    expect(provider.drop).toHaveBeenCalledTimes(2);
    expect(
      registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw)[0]?.expiresAt,
    ).toBeUndefined();
    await registry.shutdown(baseContext);
  });
});

describe('CanvasRegistry · shutdown', () => {
  let registry: CanvasRegistry | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  beforeEach(() => {
    timer = undefined;
    registry = undefined;
  });
  afterEach(async () => {
    if (registry) await registry.shutdown(baseContext);
    if (timer) clearInterval(timer);
  });

  it('destroys all canvases and tears down the provider', async () => {
    const provider = makeStubProvider();
    registry = new CanvasRegistry(provider, makeOptions());
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await registry.shutdown(baseContext);
    expect(provider.destroyCalls.length).toBe(2);
    expect(provider.shutdown).toHaveBeenCalled();
    registry = undefined;
  });

  it('rejects acquire() after shutdown with a registry-shutting-down error', async () => {
    const provider = makeStubProvider();
    registry = new CanvasRegistry(provider, makeOptions());
    await registry.shutdown(baseContext);
    await expect(registry.acquire(undefined, 'tenant-a', baseContext)).rejects.toThrow(
      /shutting down/i,
    );
    // #548 — the request's tenant is log context, not client-visible data.
    await expect(registry.acquire(undefined, 'tenant-a', baseContext)).rejects.toMatchObject({
      data: undefined,
    });
    registry = undefined;
  });

  it('[Symbol.asyncDispose] shuts down the registry using a synthetic context', async () => {
    const provider = makeStubProvider();
    registry = new CanvasRegistry(provider, makeOptions());
    await registry.acquire(undefined, 'tenant-a', baseContext);

    await expect(
      (registry as unknown as { [Symbol.asyncDispose](): Promise<void> })[Symbol.asyncDispose](),
    ).resolves.toBeUndefined();

    expect(provider.destroyCalls.length).toBe(1);
    expect(provider.shutdown).toHaveBeenCalled();
    registry = undefined;
  });

  it('a second shutdown() call does not re-invoke provider.shutdown()', async () => {
    const provider = makeStubProvider();
    registry = new CanvasRegistry(provider, makeOptions());
    await registry.acquire(undefined, 'tenant-a', baseContext);

    await registry.shutdown(baseContext);
    expect(provider.shutdown).toHaveBeenCalledTimes(1);

    // Idempotent — the isShuttingDown guard short-circuits before re-tearing
    // down the provider or re-destroying (already-empty) canvases.
    await registry.shutdown(baseContext);
    expect(provider.shutdown).toHaveBeenCalledTimes(1);
    expect(provider.destroyCalls.length).toBe(1);
  });
});

describe('CanvasRegistry · mintId collision handling', () => {
  it('throws Conflict after 5 failed attempts to mint a unique canvas ID', async () => {
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions());
    // Force every mint attempt to collide by pinning the generator's output.
    const spy = vi
      .spyOn(IdGenerator.prototype, 'generateRandomString')
      .mockReturnValue('AAAAAAAAAA');
    try {
      const first = await registry.acquire(undefined, 'tenant-a', baseContext);
      expect(first.canvasId).toBe('AAAAAAAAAA');
      // Every subsequent mint attempt collides with the id already claimed above.
      await expect(registry.acquire(undefined, 'tenant-a', baseContext)).rejects.toThrow(
        /unique canvas ID/i,
      );
    } finally {
      spy.mockRestore();
      await registry.shutdown(baseContext);
    }
  });
});

// Every other suite here disables the interval and calls sweep() directly;
// these drive the timer a deployment actually runs on.
describe('CanvasRegistry · periodic sweeper', () => {
  const INTERVAL = 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('destroys an expired canvas on the next interval tick, and only then', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(
      provider,
      makeOptions({ sweeperIntervalMs: INTERVAL }),
      clock,
    );
    const { canvasId } = await registry.acquire(undefined, 'tenant-a', baseContext);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(provider.destroyCalls).toEqual([]);

    clock.mockReturnValue(1_000_000 + TTL + 1);
    expect(provider.destroyCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(provider.destroyCalls).toEqual([canvasId]);
    expect(registry.totalActive()).toBe(0);
    await registry.shutdown(baseContext);
  });

  it('owns exactly one interval, and shutdown clears it', async () => {
    const before = vi.getTimerCount();
    const registry = new CanvasRegistry(
      makeStubProvider(),
      makeOptions({ sweeperIntervalMs: INTERVAL }),
    );
    expect(vi.getTimerCount()).toBe(before + 1);
    await registry.shutdown(baseContext);
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe('CanvasRegistry · sweep() after shutdown', () => {
  it('sweep() is a no-op once the registry is shutting down', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    await registry.acquire(undefined, 'tenant-a', baseContext);
    await registry.shutdown(baseContext);
    const destroyCountAfterShutdown = provider.destroyCalls.length;

    // Even with the clock walked far past every expiry, a post-shutdown sweep
    // must not touch the (already-empty) canvas map or the provider again.
    clock.mockReturnValue(1_000_000 + TTL + ABSOLUTE_CAP);
    await registry.sweep();
    expect(provider.destroyCalls.length).toBe(destroyCountAfterShutdown);
  });
});

describe('CanvasRegistry · metrics and capacity logs (#969)', () => {
  const MINUTE = 60_000;
  const NOW = 1_800_000_000_000;
  let reader: InstalledMetricReader;

  beforeEach(() => {
    reader = installMetricReader();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await reader.uninstall();
  });

  /** A registry on a clock only `wait` moves, whose provider reads each canvas's engine as 100 bytes. */
  function setup(overrides: Partial<CanvasRegistryOptions> = {}) {
    let now = NOW;
    const provider = makeStubProvider();
    const readEngine = vi.fn(async (_canvasId: string) => 100);
    provider.memoryBytes = readEngine;
    const registry = new CanvasRegistry(provider, makeOptions(overrides), () => now);
    return {
      provider,
      readEngine,
      registry,
      drop: (canvasId: string) => registry.drop(canvasId, 'tenant-a', baseContext),
      mint: (signal?: AbortSignal) =>
        registry.acquire(undefined, 'tenant-a', baseContext, signal && { signal }),
      wait: (ms: number) => {
        now += ms;
      },
    };
  }

  /** Every `mcp.canvas.events` total so far, by event. */
  async function events(): Promise<Record<string, number>> {
    const metric = (await reader.collect()).get('mcp.canvas.events');
    return Object.fromEntries(
      (metric?.points ?? []).map(({ attributes, value }) => {
        expect(Object.keys(attributes)).toEqual(['mcp.canvas.event']);
        return [attributes['mcp.canvas.event'], value];
      }),
    );
  }

  describe('mcp.canvas.events', () => {
    it('counts each mint as created and each ending once, whichever way the canvas ends', async () => {
      const { registry, drop, mint, wait } = setup({ maxCanvasesPerTenant: 2, reclaimIdleMs: 1 });
      const first = await mint();
      expect(await events()).toEqual({ created: 1 });

      await drop(first.canvasId);
      await expect(drop(first.canvasId)).resolves.toBe(false);
      expect(await events()).toEqual({ created: 1, dropped: 1 });

      await mint();
      await mint();
      wait(1);
      await mint();
      expect(await events()).toEqual({ created: 4, dropped: 1, evicted: 1 });

      wait(TTL);
      await registry.sweep();
      await registry.sweep();
      expect(await events()).toEqual({ created: 4, dropped: 1, evicted: 1, expired: 2 });

      await mint();
      await registry.shutdown(baseContext);
      await registry.shutdown(baseContext);
      expect(await events()).toEqual({ created: 5, dropped: 2, evicted: 1, expired: 2 });
    });

    it('counts a refused mint as refused and nothing else', async () => {
      const { mint } = setup({ maxCanvasesPerTenant: 1 });
      await mint();
      await expect(mint()).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      expect(await events()).toEqual({ created: 1, refused: 1 });
    });

    it('counts an ending whose teardown fails', async () => {
      const { provider, drop, mint } = setup();
      const { canvasId } = await mint();
      vi.mocked(provider.destroyCanvas).mockRejectedValueOnce(new Error('close failed'));
      await drop(canvasId);
      expect(await events()).toEqual({ created: 1, dropped: 1 });
    });

    it.each([
      [
        'initCanvas fails',
        async ({ provider, mint }: ReturnType<typeof setup>) => {
          vi.mocked(provider.initCanvas).mockRejectedValueOnce(new Error('init failed'));
          await expect(mint()).rejects.toThrow('init failed');
        },
      ],
      [
        'its caller aborts during the teardown',
        async ({ provider, mint }: ReturnType<typeof setup>) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          vi.mocked(provider.destroyCanvas).mockReturnValueOnce(promise);
          const controller = new AbortController();
          const minting = mint(controller.signal);
          controller.abort(new Error('cancelled'));
          resolve();
          await expect(minting).rejects.toThrow('cancelled');
        },
      ],
      [
        'the registry shuts down during the teardown',
        async ({ provider, registry, mint }: ReturnType<typeof setup>) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          vi.mocked(provider.destroyCanvas).mockReturnValueOnce(promise);
          const minting = mint();
          await registry.shutdown(baseContext);
          resolve();
          await expect(minting).rejects.toThrow('shutting down');
        },
      ],
    ])('counts the evicted canvas and not the new one when %s', async (_label, fail) => {
      const harness = setup({ maxCanvasesPerTenant: 1, reclaimIdleMs: 1 });
      await harness.mint();
      harness.wait(1);
      await fail(harness);
      expect(await events()).toEqual({ created: 1, evicted: 1 });
    });

    it('counts nothing for a canvas a shutdown removes while its engine is starting', async () => {
      const { provider, registry, mint } = setup();
      await mint();
      const { promise, resolve } = Promise.withResolvers<void>();
      vi.mocked(provider.initCanvas).mockReturnValueOnce(promise);
      const minting = mint();
      expect(registry.totalActive()).toBe(2);
      await registry.shutdown(baseContext);
      resolve();
      await expect(minting).rejects.toThrow('shutting down');
      expect(await events()).toEqual({ created: 1, dropped: 1 });
    });
  });

  describe('engine memory', () => {
    it('is off without a sweep to read it, or a provider that can', () => {
      const { provider, registry } = setup({ sweeperIntervalMs: 0 });
      expect(registry.measuresMemory).toBe(false);

      vi.useFakeTimers();
      const swept = makeOptions({ sweeperIntervalMs: MINUTE });
      expect(new CanvasRegistry(provider, swept).measuresMemory).toBe(true);
      expect(new CanvasRegistry(makeStubProvider(), swept).measuresMemory).toBe(false);
      vi.useRealTimers();
    });

    it('reads no engine until something asks for the total, and then only in a sweep', async () => {
      const { readEngine, registry, mint } = setup();
      const { canvasId } = await mint();
      await registry.sweep();
      expect(readEngine).not.toHaveBeenCalled();

      expect(registry.memoryBytes()).toBe(0);
      expect(readEngine).not.toHaveBeenCalled();
      await registry.sweep();
      expect(readEngine.mock.calls).toEqual([[canvasId]]);
      expect(registry.memoryBytes()).toBe(100);
    });

    it('sums the open canvases, follows each up and down, and returns to 0', async () => {
      const { readEngine, registry, drop, mint } = setup();
      const a = await mint();
      const b = await mint();
      const held: Record<string, number> = { [a.canvasId]: 300, [b.canvasId]: 40 };
      readEngine.mockImplementation(async (canvasId) => held[canvasId] ?? Number.NaN);
      registry.memoryBytes();
      await registry.sweep();
      expect(registry.memoryBytes()).toBe(340);

      held[a.canvasId] = 5;
      await registry.sweep();
      expect(registry.memoryBytes()).toBe(45);

      await drop(a.canvasId);
      expect(registry.memoryBytes()).toBe(40);
      await drop(b.canvasId);
      expect(registry.memoryBytes()).toBe(0);
    });

    it('keeps the last reading of a canvas whose read fails, and still reads the others', async () => {
      const { readEngine, registry, mint } = setup();
      const failing = await mint();
      await mint();
      registry.memoryBytes();
      await registry.sweep();
      expect(registry.memoryBytes()).toBe(200);

      readEngine.mockImplementation(async (canvasId) => {
        if (canvasId === failing.canvasId) throw new Error('engine out of memory');
        return 7;
      });
      await registry.sweep();
      expect(registry.memoryBytes()).toBe(107);
    });

    it('reads one canvas at a time, and none whose engine is still starting', async () => {
      const { provider, readEngine, registry, mint } = setup();
      await mint();
      await mint();
      await mint();
      const starting = Promise.withResolvers<void>();
      vi.mocked(provider.initCanvas).mockReturnValueOnce(starting.promise);
      const minting = mint();
      let running = 0;
      let most = 0;
      readEngine.mockImplementation(async () => {
        running += 1;
        most = Math.max(most, running);
        await Promise.resolve();
        running -= 1;
        return 1;
      });
      registry.memoryBytes();
      await registry.sweep();
      expect(readEngine).toHaveBeenCalledTimes(3);
      expect(most).toBe(1);
      starting.resolve();
      await minting;
    });

    it('holds up no expiry and starts no second pass while a read waits', async () => {
      const { provider, readEngine, registry, mint, wait } = setup();
      const expiring = await mint();
      wait(1);
      const lasting = await mint();
      const stuck = Promise.withResolvers<number>();
      readEngine.mockReturnValueOnce(stuck.promise);
      registry.memoryBytes();
      const waiting = registry.sweep();
      await vi.waitFor(() => expect(readEngine).toHaveBeenCalledTimes(1));

      wait(TTL - 1);
      await registry.sweep();
      expect(provider.destroyCalls).toEqual([expiring.canvasId]);
      expect(readEngine).toHaveBeenCalledTimes(1);

      stuck.resolve(1);
      await waiting;
      expect(readEngine.mock.calls).toEqual([[expiring.canvasId], [lasting.canvasId]]);
      // The canvas that expired mid-read adds nothing.
      expect(registry.memoryBytes()).toBe(100);
      await registry.sweep();
      expect(readEngine).toHaveBeenCalledTimes(3);
    });

    it('is not a use: it moves neither the expiry nor the idle time', async () => {
      const { provider, registry, mint, wait } = setup({
        maxCanvasesPerTenant: 1,
        reclaimIdleMs: 10 * MINUTE,
      });
      const { canvasId } = await mint();
      registry.memoryBytes();
      wait(10 * MINUTE - 1);
      await registry.sweep();
      expect(registry.memoryBytes()).toBe(100);
      await expect(mint()).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      wait(1);
      const second = await mint();
      expect(provider.destroyCalls).toEqual([canvasId]);

      wait(TTL - 1);
      await registry.sweep();
      expect(registry.totalActive()).toBe(1);
      wait(1);
      await registry.sweep();
      expect(provider.destroyCalls).toEqual([canvasId, second.canvasId]);
    });

    it('stops a pass that a shutdown overtakes', async () => {
      const { readEngine, registry, mint } = setup();
      await mint();
      await mint();
      const stuck = Promise.withResolvers<number>();
      readEngine.mockReturnValueOnce(stuck.promise);
      registry.memoryBytes();
      const waiting = registry.sweep();
      await vi.waitFor(() => expect(readEngine).toHaveBeenCalledTimes(1));
      await registry.shutdown(baseContext);
      stuck.resolve(1);
      await waiting;
      expect(readEngine).toHaveBeenCalledTimes(1);
    });
  });

  describe('logs', () => {
    it('logs one line at info for a sweep that closed canvases, with how many remain', async () => {
      const { registry, mint, wait } = setup();
      await mint();
      await mint();
      wait(1);
      await mint();
      const info = vi.spyOn(logger, 'info');
      await registry.sweep();
      expect(info).not.toHaveBeenCalled();

      wait(TTL - 1);
      await registry.sweep();
      expect(info.mock.calls.map(([message, context]) => [message, context?.extra])).toEqual([
        ['Canvas sweeper destroyed expired canvases.', { activeCount: 1, destroyedCount: 2 }],
      ]);
    });

    it('warns of refusals at most once a minute, with those since the last line and the cap', async () => {
      const { mint, wait } = setup({ maxCanvasesPerTenant: 1 });
      await mint();
      const warning = vi.spyOn(logger, 'warning');
      const refuse = async () => {
        await expect(mint()).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      };

      await refuse();
      await refuse();
      wait(MINUTE - 1);
      await refuse();
      expect(warning).toHaveBeenCalledTimes(1);
      wait(1);
      await refuse();
      expect(warning.mock.calls).toEqual([
        [
          'Canvas refused: its tenant is at the canvas cap.',
          { ...baseContext, extra: { cap: 1, refusedCount: 1 } },
        ],
        [
          'Canvas refused: its tenant is at the canvas cap.',
          { ...baseContext, extra: { cap: 1, refusedCount: 3 } },
        ],
      ]);
    });
  });
});

describe('CanvasRegistry · wordBoundaryMatch correctness', () => {
  it('does not slide a table whose name is a substring of another word in the SQL', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 5 * 60 * 1000;
    // 'order' is a substring of 'orders' — a naive substring match would
    // falsely slide it; the word-boundary regex must not.
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'order', TABLE_TTL);

    clock.mockReturnValue(2_000_000);
    registry.touchWithSqlTables(r.canvasId, 'tenant-a', undefined, 'SELECT * FROM orders');

    const raw = [{ name: 'order', kind: 'table' as const, rowCount: 0, columns: [] }];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    // Still the ORIGINAL expiry set by registerTableTtl (clock was 1_000_000
    // at that call) — touchWithSqlTables must not have slid it.
    expect(annotated[0]?.expiresAt).toBe(new Date(1_000_000 + TABLE_TTL).toISOString());
    await registry.shutdown(baseContext);
  });

  it('leaves a registered table untouched when it never appears in the SQL text', async () => {
    const clock = vi.fn(() => 1_000_000);
    const provider = makeStubProvider();
    const registry = new CanvasRegistry(provider, makeOptions(), clock);
    const r = await registry.acquire(undefined, 'tenant-a', baseContext);

    const TABLE_TTL = 5 * 60 * 1000;
    registry.registerTableTtl(r.canvasId, 'tenant-a', 'unrelated_table', TABLE_TTL);

    clock.mockReturnValue(2_000_000);
    registry.touchWithSqlTables(r.canvasId, 'tenant-a', undefined, 'SELECT * FROM orders');

    const raw = [{ name: 'unrelated_table', kind: 'table' as const, rowCount: 0, columns: [] }];
    const annotated = registry.annotateDescribeResult(r.canvasId, 'tenant-a', raw);
    expect(annotated[0]?.expiresAt).toBe(new Date(1_000_000 + TABLE_TTL).toISOString());
    await registry.shutdown(baseContext);
  });
});
