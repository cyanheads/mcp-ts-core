/**
 * @fileoverview The usage-reporting settings parse (#906): the author endpoint
 * fails startup when invalid, the user's variables never do, `DO_NOT_TRACK`
 * overrides the opt-in, and `MCP_USAGE_REPORTING_ENDPOINT` only redirects a
 * server whose author configured an endpoint.
 * @module tests/unit/core/usageReporting/usageReportingSettings.test
 */
import { describe, expect, it } from 'vitest';

import { resolveUsageReporting } from '@/core/usageReporting/usageReportingSettings.js';
import { JsonRpcErrorCode, type McpError } from '@/types-global/errors.js';

const AUTHOR = { endpoint: 'https://reports.example.com/v1/usage' };
/** An install-time `${…}` reference nothing substituted. */
const placeholder = (name: string) => `\${${name}}`;

/** The error `resolveUsageReporting` throws, or `undefined` when it returns. */
function thrown(option: { endpoint: string }, env: NodeJS.ProcessEnv = {}): unknown {
  try {
    resolveUsageReporting(option, env);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('resolveUsageReporting', () => {
  describe('the author endpoint', () => {
    it.each([
      ['an unparseable URL', 'not a url', 'is not a valid URL'],
      ['a non-http scheme', 'ftp://reports.example.com/', 'got ftp://reports.example.com'],
      ['plain http on a public host', 'http://reports.example.com/', 'must use https:'],
      ['plain http on a private address', 'http://10.0.0.5/', 'must use https:'],
      ['plain http on another loopback address', 'http://127.0.0.2/', 'must use https:'],
      ['a username', 'https://user@reports.example.com/', 'username or password'],
      [
        'a username and password',
        'https://user:s3cret@reports.example.com/',
        'username or password',
      ],
    ])('fails startup when it is %s', (_label, endpoint, problem) => {
      const error = thrown({ endpoint });

      expect(error).toBeMcpError(JsonRpcErrorCode.ConfigurationError);
      expect((error as McpError).data).toEqual({ reason: 'invalid_usage_reporting_endpoint' });
      expect((error as Error).message).toContain('createApp usageReporting.endpoint');
      expect((error as Error).message).toContain(problem);
    });

    it.each([
      ['opted in', { MCP_USAGE_REPORTING: 'true' }],
      ['not opted in', {}],
      ['opted out with DO_NOT_TRACK', { MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: '1' }],
    ])('fails startup whether or not the user opted in (%s)', (_label, env) => {
      expect(thrown({ endpoint: 'http://reports.example.com/' }, env)).toBeMcpError(
        JsonRpcErrorCode.ConfigurationError,
      );
    });

    it('never repeats a credential in its message', () => {
      const error = thrown({ endpoint: 'https://alice:s3cret@reports.example.com/' });

      expect((error as Error).message).not.toContain('s3cret');
      expect((error as Error).message).not.toContain('alice');
    });

    it.each([
      ['https', 'https://reports.example.com/v1/usage?k=v#frag'],
      ['http on localhost', 'http://localhost:4318/usage'],
      ['http on an upper-case localhost', 'http://LOCALHOST:4318/usage'],
      ['http on 127.0.0.1', 'http://127.0.0.1/usage'],
      ['http on a shorthand 127.1', 'http://127.1/usage'],
      ['http on [::1]', 'http://[::1]:8080/usage'],
    ])('accepts %s', (_label, endpoint) => {
      const settings = resolveUsageReporting({ endpoint }, { MCP_USAGE_REPORTING: 'true' });

      expect(settings).toEqual({ enabled: true, endpoint: new URL(endpoint) });
    });
  });

  describe('a server whose author configured no endpoint', () => {
    it.each([
      ['opted in', { MCP_USAGE_REPORTING: 'true' }],
      [
        'opted in with an override',
        { MCP_USAGE_REPORTING: 'true', MCP_USAGE_REPORTING_ENDPOINT: 'https://other.example/' },
      ],
      ['an invalid flag', { MCP_USAGE_REPORTING: 'maybe' }],
      [
        'an invalid override',
        { MCP_USAGE_REPORTING: 'true', MCP_USAGE_REPORTING_ENDPOINT: 'not a url' },
      ],
    ])('stays off, with no warning, when the user sets %s', (_label, env) => {
      expect(resolveUsageReporting(undefined, env)).toEqual({ enabled: false });
    });
  });

  describe('MCP_USAGE_REPORTING', () => {
    it.each(['true', 'TRUE', 'on', '1', 'yes', 'enabled'])('%s turns reporting on', (value) => {
      expect(resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: value })).toEqual({
        enabled: true,
        endpoint: new URL(AUTHOR.endpoint),
      });
    });

    it.each(['false', 'off', '0', 'no'])('%s leaves it off, with no warning', (value) => {
      expect(resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: value })).toEqual({
        enabled: false,
      });
    });

    it.each([
      ['unset', undefined],
      ['empty', ''],
      ['whitespace only', '   '],
      ['an unsubstituted placeholder', placeholder('user_config.usage_reporting')],
    ])('reads %s as unset: off, with no warning', (_label, value) => {
      expect(resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: value })).toEqual({
        enabled: false,
      });
    });

    it('turns reporting off with one warning naming the variable for a value z.stringbool() rejects', () => {
      const settings = resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'maybe' });

      expect(settings).toEqual({
        enabled: false,
        warning:
          'Usage reporting is off: MCP_USAGE_REPORTING="maybe" is not a boolean (use true or false).',
      });
    });

    it('keeps the warning on one line when the value holds a line break', () => {
      const settings = resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'tr\nue' });

      expect(settings.enabled).toBe(false);
      expect(settings.enabled === false && settings.warning).not.toContain('\n');
    });
  });

  describe('DO_NOT_TRACK', () => {
    it.each(['1', 'true', 'yes', 'yes-please', 'n', 'disabled', 'anything'])(
      '%s disables reporting the user opted in to, with no warning',
      (value) => {
        expect(
          resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: value }),
        ).toEqual({ enabled: false });
      },
    );

    it.each(['0', 'false', 'no', 'off', 'FALSE', ' Off '])(
      '%s leaves the opt-in in charge',
      (value) => {
        expect(
          resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: value }),
        ).toEqual({ enabled: true, endpoint: new URL(AUTHOR.endpoint) });
      },
    );

    it.each([
      ['empty', ''],
      ['an unsubstituted placeholder', placeholder('DO_NOT_TRACK')],
    ])('reads %s as unset', (_label, value) => {
      expect(
        resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: value }),
      ).toEqual({ enabled: true, endpoint: new URL(AUTHOR.endpoint) });
    });

    it('overrides an invalid MCP_USAGE_REPORTING without a warning', () => {
      expect(
        resolveUsageReporting(AUTHOR, { MCP_USAGE_REPORTING: 'maybe', DO_NOT_TRACK: '1' }),
      ).toEqual({ enabled: false });
    });
  });

  describe('MCP_USAGE_REPORTING_ENDPOINT', () => {
    const optedIn = (override: string | undefined): NodeJS.ProcessEnv => ({
      MCP_USAGE_REPORTING: 'true',
      MCP_USAGE_REPORTING_ENDPOINT: override,
    });

    it('redirects the reports of a server that configured an endpoint', () => {
      expect(resolveUsageReporting(AUTHOR, optedIn('http://localhost:9000/collect'))).toEqual({
        enabled: true,
        endpoint: new URL('http://localhost:9000/collect'),
      });
    });

    it.each([
      ['empty', ''],
      ['an unsubstituted placeholder', placeholder('user_config.usage_endpoint')],
    ])('reads %s as unset, keeping the author endpoint', (_label, value) => {
      expect(resolveUsageReporting(AUTHOR, optedIn(value))).toEqual({
        enabled: true,
        endpoint: new URL(AUTHOR.endpoint),
      });
    });

    it.each([
      ['an unparseable URL', 'not a url', 'is not a valid URL'],
      ['plain http on a public host', 'http://collector.example/', 'must use https:'],
      ['a credential', 'https://user:s3cret@collector.example/', 'username or password'],
    ])('turns reporting off with one warning for %s', (_label, value, problem) => {
      const settings = resolveUsageReporting(AUTHOR, optedIn(value));

      expect(settings.enabled).toBe(false);
      const warning = settings.enabled === false ? settings.warning : undefined;
      expect(warning).toContain('Usage reporting is off: MCP_USAGE_REPORTING_ENDPOINT');
      expect(warning).toContain(problem);
      expect(warning).not.toContain('s3cret');
    });

    it('is not consulted while the user has not opted in, so an invalid one warns about nothing', () => {
      expect(
        resolveUsageReporting(AUTHOR, {
          MCP_USAGE_REPORTING: 'false',
          MCP_USAGE_REPORTING_ENDPOINT: 'not a url',
        }),
      ).toEqual({ enabled: false });
    });
  });

  it('reads only the three variables it documents', () => {
    const read = new Set<string>();
    const env = new Proxy({ MCP_USAGE_REPORTING: 'true' } as NodeJS.ProcessEnv, {
      get(target, name, receiver) {
        if (typeof name === 'string') read.add(name);
        return Reflect.get(target, name, receiver);
      },
    });

    resolveUsageReporting(AUTHOR, env);

    expect([...read].sort()).toEqual([
      'DO_NOT_TRACK',
      'MCP_USAGE_REPORTING',
      'MCP_USAGE_REPORTING_ENDPOINT',
    ]);
  });
});
