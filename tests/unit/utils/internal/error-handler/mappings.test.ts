/**
 * @fileoverview Test suite for error handler mappings — pattern compilation, caching,
 * and error classification via ERROR_TYPE_MAPPINGS, COMPILED_ERROR_PATTERNS, COMPILED_PROVIDER_PATTERNS.
 * @module tests/utils/internal/error-handler/mappings.test
 */

import { describe, expect, it } from 'vitest';
import { JsonRpcErrorCode } from '@/types-global/errors.js';
import { ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import {
  CANVAS_CAPACITY_EXHAUSTED_REASON,
  COMPILED_ERROR_PATTERNS,
  COMPILED_PROVIDER_PATTERNS,
  ERROR_TYPE_MAPPINGS,
  getCompiledPattern,
  getErrorCategory,
} from '@/utils/internal/error-handler/mappings.js';
import { defaultIsTransient, withRetry } from '@/utils/network/retry.js';
import { CPU_COST_TIMEOUT_MS, expectLinearCost } from '../../../../helpers/cpu-time.js';

describe('Error Handler Mappings', () => {
  describe('getErrorCategory', () => {
    it.each([
      [JsonRpcErrorCode.Timeout, 'upstream'],
      [JsonRpcErrorCode.InternalError, 'server'],
      [JsonRpcErrorCode.InvalidParams, 'client'],
      // The caller went away — neither a server fault nor an upstream one, so
      // it must not land in the bucket dashboards read as "this server broke".
      [JsonRpcErrorCode.RequestCancelled, 'client'],
    ] as const)('classifies %s as %s', (code, category) => {
      expect(getErrorCategory(code)).toBe(category);
    });

    // Issue #275 — one numeric code carries two sources. `RateLimited` is
    // upstream throttling everywhere except the canvas tenant cap, which is a
    // local capacity decision and says so through `data.reason`.
    describe('local capacity under RateLimited (#275)', () => {
      it('files the canvas capacity reason as server', () => {
        expect(
          getErrorCategory(JsonRpcErrorCode.RateLimited, {
            reason: CANVAS_CAPACITY_EXHAUSTED_REASON,
          }),
        ).toBe('server');
      });

      it.each([
        ['no data at all', undefined],
        ['data carrying no reason', { tenantId: 'default' }],
        ['an unrelated reason', { reason: 'upstream_quota_exceeded' }],
        ['a non-string reason', { reason: 42 }],
      ])('leaves RateLimited upstream for %s', (_label, data) => {
        expect(getErrorCategory(JsonRpcErrorCode.RateLimited, data)).toBe('upstream');
      });

      it('does not move a different code that carries the same reason', () => {
        // The reason is scoped to the code it disambiguates; nothing else
        // should shift bucket because a throw happens to reuse the string.
        expect(
          getErrorCategory(JsonRpcErrorCode.NotFound, {
            reason: CANVAS_CAPACITY_EXHAUSTED_REASON,
          }),
        ).toBe('client');
      });
    });
  });

  describe('getErrorCategory for an upstream that refused the server (#995)', () => {
    it.each([
      [401, JsonRpcErrorCode.Unauthorized],
      [402, JsonRpcErrorCode.Forbidden],
      [403, JsonRpcErrorCode.Forbidden],
    ])('files an upstream %i under %i as upstream', (status, code) => {
      expect(getErrorCategory(code, { status })).toBe('upstream');
    });

    it.each([
      ['a refusal with no data', JsonRpcErrorCode.Forbidden, undefined],
      ['a missing scope', JsonRpcErrorCode.Forbidden, { requiredScopes: ['tool:x:read'] }],
      ['a missing auth context', JsonRpcErrorCode.Unauthorized, {}],
      ['an upstream 400', JsonRpcErrorCode.InvalidParams, { status: 400 }],
      ['an upstream 404', JsonRpcErrorCode.NotFound, { status: 404 }],
      ['an upstream 422', JsonRpcErrorCode.ValidationError, { status: 422 }],
      ['a status that is not a number', JsonRpcErrorCode.Forbidden, { status: '403' }],
    ])('leaves %s as client', (_label, code, data) => {
      expect(getErrorCategory(code, data)).toBe('client');
    });

    // An object store without list rights answers 403 for a key that doesn't exist.
    it.each([
      ['its own configuration fault', JsonRpcErrorCode.ConfigurationError, 401, 'server'],
      ['a record that is not there', JsonRpcErrorCode.NotFound, 403, 'client'],
      ['a bad argument', JsonRpcErrorCode.InvalidParams, 403, 'client'],
    ])(
      'leaves a refusal the server gave the code for %s with that code',
      (_l, code, status, want) => {
        expect(getErrorCategory(code, { status })).toBe(want);
      },
    );
  });

  // ─── getCompiledPattern ──────────────────────────────────────────────────────

  describe('getCompiledPattern', () => {
    it('should compile string to case-insensitive RegExp', () => {
      const regex = getCompiledPattern('test-pattern');
      expect(regex).toBeInstanceOf(RegExp);
      expect(regex.flags).toContain('i');
      expect(regex.test('TEST-PATTERN')).toBe(true);
    });

    it('should strip global flag from RegExp input', () => {
      const regex = getCompiledPattern(/global-test/gi);
      expect(regex.flags).not.toContain('g');
    });

    it('should add case-insensitive flag to RegExp without it', () => {
      const regex = getCompiledPattern(/case-test/);
      expect(regex.flags).toContain('i');
    });

    it('should return cached instance for identical string input', () => {
      const key = 'unique-cache-test-mappings';
      const a = getCompiledPattern(key);
      const b = getCompiledPattern(key);
      expect(a).toBe(b);
    });

    it('should cache different entries for different inputs', () => {
      const a = getCompiledPattern('input-alpha');
      const b = getCompiledPattern('input-beta');
      expect(a).not.toBe(b);
    });

    // Issue #676 — a string pattern is a substring, its metacharacters literal.
    describe('string patterns as literal substrings (#676)', () => {
      it.each([
        ['$5', 'Charge of $5 was declined'],
        ['foo(', 'x FOO( y'],
        ['C++', 'c++ compiler crashed'],
        ['a.b', 'host A.B refused'],
        ['not found|missing', 'lookup NOT FOUND|MISSING here'],
        ['^quota', 'over ^QUOTA today'],
      ])('matches %j wherever it appears as text, in any case', (pattern, text) => {
        expect(getCompiledPattern(pattern).test(text)).toBe(true);
      });

      it.each([
        ['a.b', 'status axb'],
        ['not found|missing', 'record missing'],
        ['^quota', 'Quota exceeded today'],
        ['colou?r', 'color'],
        ['[0-9]', 'item 7'],
      ])('does not read %j as a regular expression against %j', (pattern, text) => {
        expect(getCompiledPattern(pattern).test(text)).toBe(false);
      });
    });

    describe('cache keys (#676)', () => {
      // `slashprobe/i` spells the RegExp's source, delimiter, and flags, so only
      // the key's kind prefix keeps the two apart.
      it.each([
        ['its source and flags', 'kindprobei', /kindprobe/i],
        ['its source, a slash, and its flags', 'slashprobe/i', /slashprobe/i],
      ])('keeps a string apart from a RegExp when the string spells %s', (_label, text, regExp) => {
        const fromString = getCompiledPattern(text);
        const fromRegExp = getCompiledPattern(regExp);
        const sample = `a ${regExp.source.toUpperCase()} b`;

        expect(fromRegExp).not.toBe(fromString);
        expect(fromRegExp.test(sample)).toBe(true);
        expect(fromString.test(sample)).toBe(false);
      });

      it('keeps a RegExp’s source apart from its flags', () => {
        const wide = getCompiledPattern(/delimai/);
        const narrow = getCompiledPattern(/delima/i);

        expect(narrow).not.toBe(wide);
        expect(narrow.test('DELIMA')).toBe(true);
        expect(wide.test('DELIMA')).toBe(false);
      });
    });

    it('compiles a RegExp with its own source and flags, g and y removed and i added (#676)', () => {
      const regex = getCompiledPattern(/flag-probe\d+/gmsuy);

      expect(regex.source).toBe('flag-probe\\d+');
      expect(regex.flags).toBe('imsu');
    });
  });

  // ─── ERROR_TYPE_MAPPINGS ─────────────────────────────────────────────────────

  describe('ERROR_TYPE_MAPPINGS', () => {
    it('maps exactly these constructor names, leaving TypeError to the message patterns', () => {
      expect(ERROR_TYPE_MAPPINGS).toEqual({
        SyntaxError: JsonRpcErrorCode.ValidationError,
        RangeError: JsonRpcErrorCode.ValidationError,
        URIError: JsonRpcErrorCode.ValidationError,
        ZodError: JsonRpcErrorCode.ValidationError,
        EvalError: JsonRpcErrorCode.InternalError,
        ReferenceError: JsonRpcErrorCode.InternalError,
        AggregateError: JsonRpcErrorCode.InternalError,
      });
    });
  });

  // ─── COMPILED_ERROR_PATTERNS ─────────────────────────────────────────────────

  describe('COMPILED_ERROR_PATTERNS', () => {
    it('should match "unauthorized" as Unauthorized', () => {
      const match = COMPILED_ERROR_PATTERNS.find((p) => p.compiledPattern.test('unauthorized'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Unauthorized);
    });

    it('should match "expired token" as Unauthorized', () => {
      const match = COMPILED_ERROR_PATTERNS.find((p) => p.compiledPattern.test('expired token'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Unauthorized);
    });

    it('should NOT match bare "auth" as Unauthorized', () => {
      const match = COMPILED_ERROR_PATTERNS.find((p) => p.compiledPattern.test('auth'));
      // bare "auth" should not trigger Unauthorized — it's too ambiguous
      expect(match?.errorCode).not.toBe(JsonRpcErrorCode.Unauthorized);
    });

    it('should match "zoderror" as ValidationError', () => {
      const match = COMPILED_ERROR_PATTERNS.find((p) => p.compiledPattern.test('zoderror'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ValidationError);
    });
  });

  // ─── COMPILED_PROVIDER_PATTERNS ──────────────────────────────────────────────

  describe('COMPILED_PROVIDER_PATTERNS', () => {
    // AWS patterns
    it('should match AWS AccessDenied as Forbidden', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) => p.compiledPattern.test('AccessDenied'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Forbidden);
    });

    it('should match AWS ResourceNotFoundException as NotFound', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('ResourceNotFoundException'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.NotFound);
    });

    // HTTP status patterns
    it('should match status code 403 as Forbidden', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('status code 403'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Forbidden);
    });

    it('should match status code 404 as NotFound', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('status code 404'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.NotFound);
    });

    it('should match status code 429 as RateLimited', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('status code 429'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.RateLimited);
    });

    it('should match status code 500 as ServiceUnavailable', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('status code 500'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });

    // Database patterns
    it('should match ETIMEDOUT as Timeout', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) => p.compiledPattern.test('ETIMEDOUT'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Timeout);
    });

    it('should match "unique constraint" as Conflict', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('unique constraint violation'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Conflict);
    });

    it('should match "foreign key constraint" as ValidationError', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('foreign key constraint'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ValidationError);
    });

    // Supabase patterns
    it('should match "JWT expired" as Unauthorized', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) => p.compiledPattern.test('JWT expired'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Unauthorized);
    });

    it('should match "row level security" as Forbidden', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('row level security'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.Forbidden);
    });

    // LLM patterns
    it('should match "insufficient_quota" as RateLimited', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('insufficient_quota'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.RateLimited);
    });

    it('should match "model_not_found" as NotFound', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('model_not_found'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.NotFound);
    });

    it('should match "context_length_exceeded" as ValidationError', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) =>
        p.compiledPattern.test('context_length_exceeded'),
      );
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ValidationError);
    });

    // Network patterns
    it('should match ENOTFOUND as ServiceUnavailable', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) => p.compiledPattern.test('ENOTFOUND'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });

    it('should match ECONNRESET as ServiceUnavailable', () => {
      const match = COMPILED_PROVIDER_PATTERNS.find((p) => p.compiledPattern.test('ECONNRESET'));
      expect(match?.errorCode).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });
  });

  // ─── Cloudflare binding failures ─────────────────────────────────────────────

  /**
   * The Workers bindings throw these as plain `Error`s and the storage providers
   * hand them to `ErrorHandler.tryCatch` as thrown, so the classifier alone
   * decides whether `withRetry` retries one (#841). Texts are Cloudflare's: the
   * D1 error list, workerd's `KV <method> failed: <status> <text>`, and R2's
   * `<method>: <text> (<code>)`.
   */
  describe('Cloudflare binding failures (#841)', () => {
    /** The code a thrown message classifies as, and whether the error `tryCatch` rebuilds from it is retried. */
    function classify(message: string): { code: JsonRpcErrorCode; transient: boolean } {
      const error = new Error(message);
      return {
        code: ErrorHandler.determineErrorCode(error),
        transient: defaultIsTransient(
          ErrorHandler.handleError(error, { operation: 'mappings.test' }),
        ),
      };
    }

    /** D1 failures Cloudflare says to retry. */
    const D1_RETRYABLE = [
      'D1 DB reset because its code was updated.',
      'Internal error while starting up D1 DB storage caused object to be reset.',
      'Network connection lost.',
      'Replica disconnected from primary.',
      'Internal error in D1 DB storage caused object to be reset.',
      'Cannot resolve D1 DB due to transient issue on remote node.',
    ];

    /** D1's load shedding: the three documented endings of `D1 DB is overloaded.` */
    const D1_OVERLOADED = [
      'D1 DB is overloaded. Requests queued for too long.',
      'D1 DB is overloaded. Too many requests queued.',
      'D1 DB is overloaded. Too many resources consumed within a 10 second window',
    ];

    const R2_TRANSIENT = [
      'get: We encountered an internal error. Please try again. (10001)',
      'put: Service is temporarily unavailable. (10043)',
      'createMultipartUpload: We encountered an internal error. Please try again. (10001)',
    ];

    it.each([
      ...D1_RETRYABLE.map((text) => `D1_ERROR: ${text}`),
      'Network connection lost.',
      'KV GET failed: 500 Internal Server Error',
      'KV PUT failed: 502 Bad Gateway',
      'KV DELETE failed: 503 Service Unavailable',
      'KV LIST failed: 504 Gateway Timeout',
      ...R2_TRANSIENT,
    ])('classifies %j as ServiceUnavailable, which withRetry retries', (message) => {
      expect(classify(message)).toEqual({
        code: JsonRpcErrorCode.ServiceUnavailable,
        transient: true,
      });
    });

    it.each(D1_OVERLOADED.map((text) => `D1_ERROR: ${text}`))(
      'classifies %j as RateLimited, which withRetry retries',
      (message) => {
        expect(classify(message)).toEqual({ code: JsonRpcErrorCode.RateLimited, transient: true });
      },
    );

    it('classifies a TypeError reporting a lost connection as ServiceUnavailable', () => {
      expect(ErrorHandler.determineErrorCode(new TypeError('Network connection lost.'))).toBe(
        JsonRpcErrorCode.ServiceUnavailable,
      );
    });

    /**
     * A binding failure retried until `withRetry` gives up reaches the handler
     * boundary as the framework's own message: the binding's text with the
     * attempt count appended. It classifies as the failure it carries.
     */
    it.each([
      ['D1_ERROR: Network connection lost.', JsonRpcErrorCode.ServiceUnavailable],
      ['D1_ERROR: D1 DB is overloaded. Too many requests queued.', JsonRpcErrorCode.RateLimited],
      ['KV GET failed: 500 Internal Server Error', JsonRpcErrorCode.ServiceUnavailable],
      [
        'get: We encountered an internal error. Please try again. (10001)',
        JsonRpcErrorCode.ServiceUnavailable,
      ],
      ['put: Service is temporarily unavailable. (10043)', JsonRpcErrorCode.ServiceUnavailable],
      ['Upstream KV proxy failed: 500', JsonRpcErrorCode.InternalError],
    ])('classifies %j after withRetry exhausts on it as %s', async (message, code) => {
      const exhausted = await withRetry(() => Promise.reject(new Error(message)), {
        maxRetries: 1,
        baseDelayMs: 0,
        jitter: 0,
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

      expect(exhausted?.message).toBe(`${message} (failed after 2 attempts)`);
      expect(ErrorHandler.determineErrorCode(exhausted)).toBe(code);
    });

    /**
     * Messages that only resemble a binding failure, the D1 failures Cloudflare
     * calls app actions, and messages the framework writes itself keep the code
     * they classify as today.
     */
    it.each([
      ['Upstream KV proxy failed: 500', JsonRpcErrorCode.InternalError],
      ['Proxy says KV GET failed: 500 Internal Server Error', JsonRpcErrorCode.InternalError],
      ['KV PUT failed: 429 Too Many Requests', JsonRpcErrorCode.RateLimited],
      ['KV GET failed: 404 Not Found', JsonRpcErrorCode.NotFound],
      [
        'KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.',
        JsonRpcErrorCode.InternalError,
      ],
      ['D1 DB is overloaded. Requests queued for too long.', JsonRpcErrorCode.InternalError],
      ['D1 DB is overloaded. Too many requests queued.', JsonRpcErrorCode.RateLimited],
      [
        'D1 DB is overloaded. Too many resources consumed within a 10 second window',
        JsonRpcErrorCode.InternalError,
      ],
      ['D1 DB reset because its code was updated.', JsonRpcErrorCode.InternalError],
      ['Upstream said: Network connection lost.', JsonRpcErrorCode.InternalError],
      // The runtime's own casing only: every compiled pattern also carries `i`.
      ['network connection lost.', JsonRpcErrorCode.InternalError],
      ['d1_error: D1 DB reset because its code was updated.', JsonRpcErrorCode.InternalError],
      [
        'd1_error: d1 db is overloaded. Requests queued for too long.',
        JsonRpcErrorCode.InternalError,
      ],
      ['kv get failed: 500 Internal Server Error', JsonRpcErrorCode.InternalError],
      ['Error: account not found (10001)', JsonRpcErrorCode.NotFound],
      ['ERROR: duplicate key value (10043)', JsonRpcErrorCode.Conflict],
      ['D1_ERROR: No SQL statements detected.', JsonRpcErrorCode.InternalError],
      ['D1_ERROR: Exceeded maximum DB size.', JsonRpcErrorCode.InternalError],
      [
        "D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.",
        JsonRpcErrorCode.InternalError,
      ],
      [
        "D1_ERROR: Can't read from request stream because client disconnected.",
        JsonRpcErrorCode.InternalError,
      ],
      [
        'D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.',
        JsonRpcErrorCode.Timeout,
      ],
      [
        "D1_ERROR: D1 DB's isolate exceeded its memory limit and was reset.",
        JsonRpcErrorCode.InternalError,
      ],
      [
        'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.',
        JsonRpcErrorCode.InternalError,
      ],
      [
        'D1_ERROR: D1 query result exceeded the maximum response size limit of 50 MB',
        JsonRpcErrorCode.InternalError,
      ],
      ['D1_ERROR: database is locked', JsonRpcErrorCode.InternalError],
      ['D1_ERROR: no such table: kv_store: SQLITE_ERROR', JsonRpcErrorCode.NotFound],
      ['SQLITE_ERROR: no such table: users', JsonRpcErrorCode.NotFound],
      ['no such table: users', JsonRpcErrorCode.NotFound],
      [
        'put: Your metadata headers exceed the maximum allowed metadata size. (10012)',
        JsonRpcErrorCode.InternalError,
      ],
      [
        'We encountered an internal error. Please try again. (10001)',
        JsonRpcErrorCode.InternalError,
      ],
      [
        'get: We encountered an internal error (10001) while reading',
        JsonRpcErrorCode.InternalError,
      ],
      ['Invalid pagination state structure', JsonRpcErrorCode.ValidationError],
      ['OpenTelemetry SDK shutdown timeout', JsonRpcErrorCode.Timeout],
      ['3 consecutive heartbeat failures', JsonRpcErrorCode.InternalError],
      ['Failed to bind HTTP server to 127.0.0.1:3010.', JsonRpcErrorCode.InternalError],
    ])('leaves %j classified as %s', (message, code) => {
      expect(ErrorHandler.determineErrorCode(new Error(message))).toBe(code);
    });

    /** `size` characters of `unit`, repeated. */
    const repeatTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

    /**
     * Each family's prefix before a run that its pattern's open quantifier reads
     * to the end and backs out of, an unclosed code or attempt count, a run of
     * digits after a status, and the two line-break shapes (one long line
     * ending in a break, breaks throughout) — beside a long message each family
     * still matches, so every size checks the classification too.
     */
    function bindingMessages(size: number): [message: string, code: JsonRpcErrorCode][] {
      const longLine = repeatTo('§1 x', size);
      const breaks = repeatTo('  \r\n', size);
      return [
        [`D1_ERROR: Network connection lost.${longLine}`, JsonRpcErrorCode.ServiceUnavailable],
        [`D1_ERROR: Network connection lost${longLine}`, JsonRpcErrorCode.InternalError],
        ...D1_RETRYABLE.map((text): [string, JsonRpcErrorCode] => [
          `D1_ERROR: ${text}${breaks}`,
          JsonRpcErrorCode.ServiceUnavailable,
        ]),
        [`D1_ERROR: D1 DB is overloaded.${longLine}\ny`, JsonRpcErrorCode.RateLimited],
        [`D1_ERROR: ${longLine}\ny`, JsonRpcErrorCode.InternalError],
        [`D1_ERROR: ${breaks}`, JsonRpcErrorCode.InternalError],
        [`KV ${repeatTo('GET_', size)} failed: 500`, JsonRpcErrorCode.ServiceUnavailable],
        [`KV ${repeatTo('A', size)}`, JsonRpcErrorCode.InternalError],
        [`KV GET failed: 5${repeatTo('0', size)}`, JsonRpcErrorCode.InternalError],
        [`KV GET failed: 500 ${longLine}\ny`, JsonRpcErrorCode.ServiceUnavailable],
        [`get: ${longLine} (10001)`, JsonRpcErrorCode.ServiceUnavailable],
        [`get${repeatTo('a', size)}`, JsonRpcErrorCode.InternalError],
        [`get: ${repeatTo(' (10001', size)}`, JsonRpcErrorCode.InternalError],
        [`get: ${repeatTo(' (10043) (failed after 1', size)}`, JsonRpcErrorCode.InternalError],
        [`get: x (10001) (failed after ${repeatTo('1', size)}`, JsonRpcErrorCode.InternalError],
        [`get: ${longLine}\ny (10001)`, JsonRpcErrorCode.InternalError],
        [`get: ${breaks} (10001)`, JsonRpcErrorCode.InternalError],
      ];
    }

    it(
      'classifies a binding message in time linear in its length',
      () => {
        expectLinearCost((size) => {
          const cases = bindingMessages(size);
          const errors = cases.map(([message]) => new Error(message));
          // Each message classified at this size.
          expect(errors.map((error) => ErrorHandler.determineErrorCode(error))).toEqual(
            cases.map(([, code]) => code),
          );
          return () => {
            for (const error of errors) ErrorHandler.determineErrorCode(error);
          };
        });
      },
      CPU_COST_TIMEOUT_MS,
    );
  });
});
