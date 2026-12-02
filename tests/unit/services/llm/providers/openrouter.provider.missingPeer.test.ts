/**
 * @fileoverview OpenRouterProvider with the optional `openai` peer unresolvable: the loader's
 * install hint reaches the caller as a ConfigurationError on every call, and no request is made.
 * @module tests/unit/services/llm/providers/openrouter.provider.missingPeer.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@/config/index.js';
import { OpenRouterProvider } from '@/services/llm/providers/openrouter.provider.js';
import { createFetchMock, type FetchMockHarness } from '@/testing/index.js';
import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { logger } from '@/utils/internal/logger.js';
import { RateLimiter } from '@/utils/security/rateLimiter.js';

/** One factory run per `import('openai')` the module registry has to attempt. */
const openaiImports = vi.hoisted(() => ({ attempts: 0 }));
vi.mock('openai', () => {
  openaiImports.attempts++;
  throw new Error('Cannot find package "openai"');
});

const HINT =
  'The OpenRouter LLM provider needs the optional peer dependency "openai", which is not installed. Add it to the server\'s dependencies.';

const settings = {
  ...config,
  openrouterApiKey: 'test-api-key',
  openrouterAppUrl: 'https://example.test',
  openrouterAppName: 'Missing peer test',
  llmDefaultModel: 'test/default',
};
const context = {
  requestId: 'llm-missing-peer',
  timestamp: '2026-12-02T00:00:00Z',
  tenantId: 'tenant-a',
};
const params = { model: 'test/model', messages: [{ role: 'user' as const, content: 'hello' }] };

let fetchMock: FetchMockHarness;
let limiter: RateLimiter;
beforeEach(() => {
  fetchMock = createFetchMock();
  fetchMock.install();
  limiter = new RateLimiter(settings, logger);
});
afterEach(() => {
  fetchMock.restore();
  limiter.dispose();
  vi.restoreAllMocks();
});

describe('OpenRouter without the openai peer', () => {
  it('rejects every call with the install hint, attempts the import once, and sends nothing', async () => {
    const errorLog = vi.spyOn(logger, 'error');
    const provider = new OpenRouterProvider(limiter, settings, logger);

    const outcomes = [
      await provider.chatCompletion(params, context).then(
        () => new Error('chatCompletion resolved'),
        (e: unknown) => e,
      ),
      await provider.chatCompletion(params, context).then(
        () => new Error('chatCompletion resolved'),
        (e: unknown) => e,
      ),
      await provider.chatCompletionStream(params, context).then(
        () => new Error('chatCompletionStream resolved'),
        (e: unknown) => e,
      ),
    ];

    for (const error of outcomes) {
      expect(error).toMatchObject({ code: JsonRpcErrorCode.ConfigurationError, message: HINT });
      expect((error as { data?: unknown }).data).toBeUndefined();
    }
    expect(openaiImports.attempts).toBe(1);
    expect(fetchMock.calls).toEqual([]);
    expect(errorLog).not.toHaveBeenCalledWith(
      'Failed to construct OpenRouter client',
      expect.anything(),
    );
  });
});
