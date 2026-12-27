/**
 * @fileoverview Behavioral coverage for the public HTTP, session, and tool-contract test kit.
 * @module tests/testing/test-kit.test
 */

import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { InputHandlingOptions } from '@/mcp-server/tools/utils/arguments/index.js';
import { tool } from '@/mcp-server/tools/utils/toolDefinition.js';
import {
  createFetchMock,
  createMockSession,
  type FetchMockRoute,
  runToolContract,
} from '@/testing/index.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { fetchWithTimeout } from '@/utils/network/fetchWithTimeout.js';
import { httpErrorFromResponse } from '@/utils/network/httpError.js';

const installedHarnesses: Array<ReturnType<typeof createFetchMock>> = [];

const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;

/** A full collection on whichever runtime runs the suite. */
const collectGarbage: () => void = bun ? () => bun.gc(true) : exposedV8Gc();

/** V8's `gc()`, exposed for this process. */
function exposedV8Gc(): () => void {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc');
}

/** Collects, then yields a macrotask so cleared weak references are observable. */
async function collectAcrossTurns(turns = 3): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    collectGarbage();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  for (const harness of installedHarnesses) harness.restore();
  installedHarnesses.length = 0;
});

describe('createFetchMock', () => {
  it('matches exact URL and method routes, clones static responses, and captures requests', async () => {
    const harness = createFetchMock([
      {
        match: 'https://api.example.test/items/42',
        method: 'get',
        respond: Response.json({ id: '42' }),
      },
    ]);

    const first = await harness.fetch('https://api.example.test/items/42');
    const second = await harness.fetch('https://api.example.test/items/42');

    await expect(first.json()).resolves.toEqual({ id: '42' });
    await expect(second.json()).resolves.toEqual({ id: '42' });
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[0]?.request.method).toBe('GET');
    expect(harness.calls[0]?.route?.method).toBe('get');
  });

  it('supports regex and predicate routes, once semantics, and dynamic responders', async () => {
    const harness = createFetchMock()
      .route({
        match: /\/items\/\d+$/g,
        once: true,
        respond: new Response('first'),
      })
      .route({
        match: (request) => request.method === 'POST',
        respond: async (request) => Response.json({ body: await request.json() }),
      });

    await expect(
      harness.fetch('https://api.example.test/items/1').then((r) => r.text()),
    ).resolves.toBe('first');
    await expect(harness.fetch('https://api.example.test/items/1')).rejects.toThrow(
      'Unhandled fetch request: GET https://api.example.test/items/1',
    );
    const response = await harness.fetch('https://api.example.test/items', {
      method: 'POST',
      body: JSON.stringify({ name: 'example' }),
    });
    await expect(response.json()).resolves.toEqual({ body: { name: 'example' } });
  });

  it('uses an explicit fallback for unmatched requests and records them with no route', async () => {
    const harness = createFetchMock([], {
      onUnhandled: async (request) =>
        new Response(`fallback:${request.method}:${await request.text()}`),
    });

    await expect(
      harness
        .fetch('https://api.example.test/miss', { method: 'POST', body: 'payload' })
        .then((r) => r.text()),
    ).resolves.toBe('fallback:POST:payload');
    expect(harness.calls.map(({ route }) => route)).toStrictEqual([undefined]);
    // The entry is a clone taken before the fallback read the body.
    await expect(harness.calls[0]?.request.text()).resolves.toBe('payload');
  });

  it('treats a request whose method differs from the route as unhandled', async () => {
    const harness = createFetchMock([
      { match: 'https://api.example.test/items', method: 'GET', respond: new Response('listed') },
    ]);

    await expect(
      harness.fetch('https://api.example.test/items', { method: 'POST', body: '{}' }),
    ).rejects.toThrow('Unhandled fetch request: POST https://api.example.test/items');
    expect(
      harness.calls.map(({ request, route }) => [request.method, request.url, route]),
    ).toStrictEqual([['POST', 'https://api.example.test/items', undefined]]);
  });

  it('records every request in call order, an unmatched one with no route', async () => {
    const listed: FetchMockRoute = {
      match: 'https://api.example.test/items',
      respond: new Response('listed'),
    };
    const harness = createFetchMock([listed]);

    await harness.fetch('https://api.example.test/items').then((r) => r.text());
    await expect(harness.fetch('https://api.example.test/stray')).rejects.toThrow(
      'Unhandled fetch request: GET https://api.example.test/stray',
    );
    await harness.fetch('https://api.example.test/items').then((r) => r.text());

    expect(harness.calls.map(({ request, route }) => [request.url, route])).toStrictEqual([
      ['https://api.example.test/items', listed],
      ['https://api.example.test/stray', undefined],
      ['https://api.example.test/items', listed],
    ]);
  });

  // `fetch` reports every failure through its promise; code that writes
  // `fetch(url).catch(handle)` must see the same under the harness.
  describe('never throws synchronously', () => {
    const url = 'https://api.example.test/items';
    const cases: Array<[string, () => Promise<Response>, string | typeof TypeError]> = [
      ['an invalid URL', () => createFetchMock().fetch('not a url'), TypeError],
      [
        'a throwing match',
        () =>
          createFetchMock([
            {
              match: () => {
                throw new Error('match exploded');
              },
              respond: new Response('ok'),
            },
          ]).fetch(url),
        'match exploded',
      ],
      [
        'a throwing onUnhandled',
        () =>
          createFetchMock([], {
            onUnhandled: () => {
              throw new Error('fallback exploded');
            },
          }).fetch(url),
        'fallback exploded',
      ],
      [
        'a throwing responder',
        () =>
          createFetchMock([
            {
              match: url,
              respond: () => {
                throw new Error('responder exploded');
              },
            },
          ]).fetch(url),
        'responder exploded',
      ],
    ];

    it.each(cases)('rejects the returned promise for %s', async (_label, call, expected) => {
      let pending: Promise<Response> | undefined;
      expect(() => {
        pending = call();
      }).not.toThrow();
      await expect(pending).rejects.toThrow(expected);
    });
  });

  it('matches a global regular expression on every request, not every other one', async () => {
    const harness = createFetchMock([{ match: /\/items\/\d+$/g, respond: new Response('item') }]);

    for (const id of [1, 2, 3]) {
      await expect(
        harness.fetch(`https://api.example.test/items/${id}`).then((r) => r.text()),
      ).resolves.toBe('item');
    }
  });

  it('serves the first registered route when several match', async () => {
    const harness = createFetchMock([{ match: /\/items$/, respond: new Response('first') }]).route({
      match: 'https://api.example.test/items',
      respond: new Response('second'),
    });

    await expect(
      harness.fetch('https://api.example.test/items').then((r) => r.text()),
    ).resolves.toBe('first');
  });

  it('keeps a captured request readable after the responder consumed its body', async () => {
    const harness = createFetchMock([
      {
        match: (request) => request.method === 'POST',
        respond: async (request) => Response.json(await request.json()),
      },
    ]);

    await harness.fetch('https://api.example.test/items', {
      method: 'POST',
      body: JSON.stringify({ name: 'example' }),
    });

    await expect(harness.calls[0]?.request.json()).resolves.toEqual({ name: 'example' });
  });

  it('installs and restores global fetch idempotently and reset clears routes and calls', async () => {
    const originalFetch = globalThis.fetch;
    const harness = createFetchMock([
      { match: 'https://api.example.test/ok', respond: new Response('ok') },
    ]);
    installedHarnesses.push(harness);

    harness.install();
    harness.install();
    expect(globalThis.fetch).toBe(harness.fetch);
    await expect(
      globalThis.fetch('https://api.example.test/ok').then((response) => response.text()),
    ).resolves.toBe('ok');
    await expect(globalThis.fetch('https://api.example.test/miss')).rejects.toThrow(
      'Unhandled fetch request',
    );
    expect(harness.calls).toHaveLength(2);

    harness.reset();
    expect(harness.calls).toHaveLength(0);
    await expect(globalThis.fetch('https://api.example.test/ok')).rejects.toThrow(
      'Unhandled fetch request',
    );

    harness.restore();
    harness.restore();
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it("delivers a caller's abort to a pending responder after a garbage collection", async () => {
    const harness = createFetchMock([
      {
        match: 'https://api.example.test/slow',
        respond: (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          }),
      },
    ]);
    const caller = new AbortController();
    const reason = new Error('timed out');

    const pending = harness.fetch('https://api.example.test/slow', { signal: caller.signal });
    await collectAcrossTurns();
    caller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it('holds each request until reset() and releases it after', async () => {
    let held: WeakRef<Request> | undefined;
    const harness = createFetchMock([
      {
        match: 'https://api.example.test/ok',
        respond: (request) => {
          held = new WeakRef(request);
          return new Response('ok');
        },
      },
    ]);

    await harness.fetch('https://api.example.test/ok').then((response) => response.text());
    await collectAcrossTurns();
    expect(held?.deref()).toBeInstanceOf(Request);

    harness.reset();
    await collectAcrossTurns();
    // Bun's collector scans the stack conservatively, so only V8 promises the release.
    if (!bun) expect(held?.deref()).toBeUndefined();
  });

  it("delivers a caller's abort to the request signal after a garbage collection mid-body", async () => {
    const state = { pulled: 0, cancelled: false };
    const harness = createFetchMock([
      {
        match: 'https://api.example.test/stream',
        respond: (request) => {
          const source = new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                await new Promise((resolve) => setTimeout(resolve, 1));
                controller.enqueue(new Uint8Array(1024));
                state.pulled++;
              },
              cancel() {
                state.cancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          source.pipeTo(writable, { signal: request.signal }).catch(() => undefined);
          return new Response(readable);
        },
      },
    ]);
    const caller = new AbortController();

    const response = await harness.fetch('https://api.example.test/stream', {
      signal: caller.signal,
    });
    const reader = response.body!.getReader();
    const readUntilAborted = async () => {
      for (let chunk = 1; chunk <= 200; chunk++) {
        await reader.read();
        if (chunk === 2) collectGarbage();
        if (chunk === 3) caller.abort();
      }
    };

    await expect(readUntilAborted()).rejects.toBeDefined();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10);
  });

  // Issue #503 — a static route must not serve a tee branch: on Node, a
  // cancelled branch settles only once its sibling is drained, and the
  // registered original never is. Only the Node lane can observe the hang.
  describe('static responses survive a cancelled body (#503)', () => {
    /** Rejects instead of hanging when `promise` never settles. */
    function settles<T>(promise: Promise<T>, label: string): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} never settled`)), 1_000);
      });
      return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
    }

    const url = 'https://api.example.test/e';

    it('resolves body.cancel() on a served response', async () => {
      const harness = createFetchMock([{ match: url, respond: Response.json({ a: 1 }) }]);

      const response = await harness.fetch(url);

      await expect(settles(response.body?.cancel() ?? Promise.resolve(), 'cancel')).resolves.toBe(
        undefined,
      );
    });

    it('settles httpErrorFromResponse past its body limit', async () => {
      const harness = createFetchMock([
        { match: url, respond: new Response('x'.repeat(501), { status: 502 }) },
      ]);

      const response = await harness.fetch(url);
      const error = await settles(
        httpErrorFromResponse(response, { service: 'example' }),
        'httpErrorFromResponse',
      );

      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });

    it('settles fetchWithTimeout past its error-body scan limit', async () => {
      const harness = createFetchMock([
        { match: url, respond: new Response('x'.repeat(16_385), { status: 404 }) },
      ]);
      installedHarnesses.push(harness);
      harness.install();

      const failure = await settles(
        fetchWithTimeout(url, 5_000, {
          requestId: 'fetch-mock-503',
          timestamp: new Date().toISOString(),
        }).then(
          () => {
            throw new Error('expected fetchWithTimeout to reject');
          },
          (error: unknown) => error,
        ),
        'fetchWithTimeout',
      );

      expect(failure).toBeInstanceOf(McpError);
      expect((failure as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    });

    it('serves identical responses on repeat and concurrent first calls', async () => {
      const routes = [
        {
          match: `${url}/json`,
          respond: Response.json({ id: '42' }, { status: 201, statusText: 'Created' }),
        },
        {
          match: `${url}/text`,
          respond: new Response('plain body', {
            status: 418,
            statusText: 'Teapot',
            headers: { 'x-trace': 'abc' },
          }),
        },
      ];
      const harness = createFetchMock(routes);

      /** Everything a caller can observe about a served response. */
      const snapshot = async (response: Response) => ({
        body: await response.text(),
        headers: [...response.headers.entries()],
        status: response.status,
        statusText: response.statusText,
      });

      for (const path of ['json', 'text']) {
        const [first, second] = await Promise.all([
          harness.fetch(`${url}/${path}`),
          harness.fetch(`${url}/${path}`),
        ]);
        const third = await harness.fetch(`${url}/${path}`);
        const expected = await snapshot(first);

        expect(await snapshot(second)).toEqual(expected);
        expect(await snapshot(third)).toEqual(expected);
      }

      const json = await harness.fetch(`${url}/json`);
      expect(json.headers.get('content-type')).toMatch(/^application\/json/);
      expect(json.status).toBe(201);
      expect(json.statusText).toBe('Created');
      await expect(json.json()).resolves.toEqual({ id: '42' });

      const text = await harness.fetch(`${url}/text`);
      expect(text.headers.get('x-trace')).toBe('abc');
      await expect(text.text()).resolves.toBe('plain body');
    });

    it('still serves null-body and network-error static responses', async () => {
      const harness = createFetchMock([
        { match: `${url}/empty`, respond: new Response(null, { status: 204 }) },
        { match: `${url}/error`, respond: Response.error() },
      ]);

      for (let call = 0; call < 2; call++) {
        const empty = await settles(harness.fetch(`${url}/empty`), 'null-body route');
        expect(empty.status).toBe(204);
        expect(empty.body).toBeNull();

        const failed = await settles(harness.fetch(`${url}/error`), 'error route');
        expect(failed.type).toBe('error');
        expect(failed.status).toBe(0);
      }
    });
  });
});

describe('createMockSession', () => {
  it('binds a deterministic session ID to a handler context', () => {
    const session = createMockSession();

    expect(session.sessionId).toBe('test-session-id');
    expect(session.ctx.sessionId).toBe('test-session-id');
    expect(session.tenantId).toBe('default');
  });

  it('passes context options and tenant identity through', async () => {
    const session = createMockSession({
      requestId: 'session-request',
      sessionId: 'session-42',
      tenantId: 'tenant-a',
    });

    await session.ctx.state.set('key', 'value');
    expect(await session.ctx.state.get('key')).toBe('value');
    expect(session).toMatchObject({ sessionId: 'session-42', tenantId: 'tenant-a' });
    expect(session.ctx.requestId).toBe('session-request');
  });
});

describe('runToolContract', () => {
  it('validates schemas and applies the default content formatter', async () => {
    const definition = tool('contract_default', {
      description: 'Default formatter contract.',
      input: z.object({ value: z.string().describe('Value') }),
      output: z.object({ echoed: z.string().describe('Echoed value') }),
      handler: (input) => ({ echoed: input.value }),
    });

    const result = await runToolContract(definition, { value: 'hello' });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ echoed: 'hello' });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ echoed: 'hello' }, null, 2) },
    ]);
  });

  it('preserves custom formatting, enrichment, and collected media', async () => {
    const definition = tool('contract_rich', {
      description: 'Rich response contract.',
      input: z.object({ value: z.string().describe('Value') }),
      output: z.object({ echoed: z.string().describe('Echoed value') }),
      enrichment: {
        totalCount: z.number().describe('Total values'),
      },
      handler(input, ctx) {
        ctx.content.image('aW1hZ2U=', 'image/png');
        ctx.enrich.total(1);
        return { echoed: input.value };
      },
      format: (output) => [{ type: 'text', text: output.echoed }],
    });

    const result = await runToolContract(definition, { value: 'hello' });

    expect(result.structuredContent).toEqual({ echoed: 'hello', totalCount: 1 });
    expect(result.content).toEqual([
      { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
      { type: 'text', text: 'hello' },
      { type: 'text', text: '\n\n**1 total**' },
    ]);
  });

  it('fills a duplicated reason from the entry ctx.recoveryFor resolves (#579)', async () => {
    let resolved: unknown;
    const definition = tool('contract_duplicate_reason', {
      description: 'Error contract declaring one reason twice.',
      errors: [
        {
          reason: 'missing_item',
          code: JsonRpcErrorCode.NotFound,
          when: 'The item is missing.',
          recovery: 'Request a known item identifier and retry.',
        },
        {
          reason: 'missing_item',
          code: JsonRpcErrorCode.NotFound,
          when: 'The item is gone.',
          recovery: 'List the current items and pick one of those.',
        },
      ],
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('Success') }),
      handler(_input, ctx) {
        resolved = ctx.recoveryFor('missing_item');
        throw ctx.fail('missing_item');
      },
    });

    const result = await runToolContract(definition, {});

    expect(resolved).toEqual({
      recovery: { hint: 'List the current items and pick one of those.' },
    });
    expect(result.structuredContent).toMatchObject({ error: { data: resolved } });
  });

  it('drops a thrown data.requestId instead of rendering it as the request (#576)', async () => {
    const definition = tool('contract_upstream_id', {
      description: 'Error contract, carrying an upstream request id.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('Success') }),
      handler: () => {
        throw new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Upstream failed.', {
          reason: 'upstream_down',
          requestId: 'upstream-7f3a',
        });
      },
    });

    const result = await runToolContract(definition, {});

    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Upstream failed.',
        data: { reason: 'upstream_down' },
      },
    });
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Upstream failed.\n\n(reason upstream_down)' },
    ]);
  });

  describe("a server's input switches", () => {
    const paged = tool('contract_paged', {
      description: 'Contract with an optional page size.',
      annotations: { readOnlyHint: true },
      input: z.object({ pageSize: z.number().int().optional().describe('Page size.') }),
      output: z.object({ size: z.number().describe('Resolved page size.') }),
      handler: (input) => ({ size: input.pageSize ?? 10 }),
      format: (result) => [{ type: 'text', text: `**${result.size}** per page` }],
    });

    it.each<
      [label: string, switches: InputHandlingOptions, args: Record<string, unknown>, size: number]
    >([
      ['coerce: false', { coerce: false }, { pageSize: '5' }, 5],
      ['blankAsUnset: false', { blankAsUnset: false }, { pageSize: '' }, 10],
      ['caseStyleAliases: false', { caseStyleAliases: false }, { page_size: 5 }, 5],
      ['ignoreKeys: false', { ignoreKeys: false }, { pageSize: 5, _meta: {} }, 5],
    ])('rejects under %s a call the defaults accept', async (_label, input, args, size) => {
      const byDefault = await runToolContract(paged, args);
      const switched = await runToolContract(paged, args, { input });

      expect(byDefault.structuredContent).toEqual({ size });
      expect(byDefault.content).toEqual([{ type: 'text', text: `**${size}** per page` }]);
      expect(switched).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        },
      });
    });

    it('drops a key the server added to ignoreKeys, beside a handler context', async () => {
      const args = { pageSize: 5, clientNote: 'x' };
      const listed = await runToolContract(paged, args as never, {
        context: { tenantId: 'tenant-a' },
        input: { ignoreKeys: ['clientNote'] },
      });

      expect(listed.structuredContent).toEqual({ size: 5 });
      expect(await runToolContract(paged, args as never)).toMatchObject({ isError: true });
    });
  });

  it('turns a formatter failure into an error envelope', async () => {
    const badFormat = tool('contract_bad_format', {
      description: 'Invalid formatter contract.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('Success') }),
      handler: () => ({ ok: true }),
      format: () => {
        throw 'formatter exploded';
      },
    });

    const formatResult = await runToolContract(badFormat, {});

    expect(formatResult).toMatchObject({
      isError: true,
      structuredContent: {
        error: { message: 'Output formatting failed: formatter exploded' },
      },
    });
  });
});
