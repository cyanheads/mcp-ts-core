/**
 * @fileoverview The one sensitive-field list behind log redaction and log
 * sanitization, and the one key matcher every log sink redacts with.
 * @module tests/unit/utils/security/sensitiveFields.test
 */

import { describe, expect, it, vi } from 'vitest';

import { sanitization } from '@/utils/security/sanitization.js';
import {
  DEFAULT_SENSITIVE_FIELDS,
  isSensitiveKey,
  toPinoRedactPaths,
} from '@/utils/security/sensitiveFields.js';
import { CPU_COST_TIMEOUT_MS, cpuMs, sampleCpuMs } from '../../../helpers/cpu-time.js';

describe('sensitiveFields', () => {
  it('expands each field to top-level, one-deep, and two-deep pino paths', () => {
    expect(toPinoRedactPaths(['token', 'apiKey'])).toEqual([
      'token',
      '*.token',
      '*.*.token',
      'apiKey',
      '*.apiKey',
      '*.*.apiKey',
    ]);
  });

  it('seeds Sanitization with the shared default list', () => {
    expect(sanitization.getSensitiveFields()).toEqual([...DEFAULT_SENSITIVE_FIELDS]);
    expect(sanitization.getSensitivePinoFields()).toEqual(
      toPinoRedactPaths(DEFAULT_SENSITIVE_FIELDS),
    );
  });

  it('covers the credential-bearing names redaction depends on', () => {
    for (const field of ['password', 'token', 'secret', 'apiKey', 'authorization', 'cookie']) {
      expect(DEFAULT_SENSITIVE_FIELDS).toContain(field);
    }
  });
});

/** Added fields are permanent in a module instance. Keep both sides of the registry together. */
async function freshRegistry() {
  vi.resetModules();
  const { sanitization } = await import('@/utils/security/sanitization.js');
  const { isSensitiveKey } = await import('@/utils/security/sensitiveFields.js');
  return { sanitization, isSensitiveKey };
}

describe('isSensitiveKey', () => {
  it.each([
    'password',
    'apiKey',
    'apikey',
    'API_KEY',
    'Api-Key',
    'accessToken',
    'refresh_token',
    'Authorization',
    'set-cookie',
    'client_secret',
    'ClientSecret',
    // #696 — a name spanning two words, with another word beside it.
    'x-api-key',
    'X-Api-Key',
    'X_API_KEY',
    'xApiKey',
    'upstream_private_key',
    'privateKeyPem',
    'clientSecretHash',
    'pass_word',
    // An acronym run ends where a capitalized word starts.
    'APIKey',
    'XApiKey',
    'HTTPSecret',
    'OAuthToken',
    'isSSNValid',
    'AWS_SECRET_ACCESS_KEY',
    'x-amz-security-token',
    // A run of digits is a word of its own.
    'apiKey2',
    'cvv2',
    'password1',
    'token2',
    'jwt2',
    'secret2',
    'privateKey2',
    'SSN_LAST4',
    'api_key_2',
    'X-API-KEY-2',
    // #702 — a name run into the word before it: a word ending with a name, or ending in `key`
    // with a name before that `key`.
    'DBPASSWORD',
    'XAPIKEY',
    'OPENAIAPIKEY',
    'GITHUBTOKEN',
    'JWTSECRET',
    'SESSIONCOOKIE',
    'USERSSN',
    'AWSSECRETACCESSKEY',
    'SECRETKEY',
    'X_DBPASSWORD',
    'DBPASSWORD_2',
    'accesstoken',
    'userpassword',
    // A trailing `keys` reads as `key`, in a run and in a single word alike.
    'api_keys',
    'apiKeys',
    'APIKEYS',
    'X-API-KEYS',
    'private_keys',
    'XAPIKEYS',
    'SECRETKEYS',
    // The plural of every name but `token`, as a run and as a word ending.
    'secrets',
    'api_secrets',
    'DBPASSWORDS',
    'passwords',
    'credentials',
    'cookies',
    'clientSecrets',
    'CLIENT_SECRETS',
    'privateKeys',
    'authorizations',
    'jwts',
    'USER_SSNS',
    'cvvs',
    // A list of credential tokens, though `tokens` alone is a count.
    'accessTokens',
    'refresh_tokens',
    'ACCESSTOKENS',
    'X_REFRESHTOKENS',
    'idTokens',
    'bearer_tokens',
    'sessionTokens',
    'oauthTokens',
    'apiTokens',
    'authTokens',
    // #987 — `ssn` beside an `i` of another word, and an `issn` beside a real secret.
    'ssn',
    'SSN',
    'userSSN',
    'taxiSSN',
    'i_ssn',
    'SSNs',
    'issn_token',
    // One word, so the `i` belongs to what comes before it.
    'PIISSN',
    'apissn',
    'multissns',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    'max_tokens',
    'maxTokens',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'input_tokens',
    'tokenizer',
    'passwordless',
    'secretariat',
    'publicKey',
    'keyId',
    'apiVersion',
    '',
    // An all-caps word is one word, never a run of letters.
    'MAX_TOKENS',
    'PROMPT_TOKENS',
    'NUM_TOKENS',
    'TOKENIZER',
    'PASSWORDLESS',
    'SECRETARIAT',
    'SECRETARY_NAME',
    'CLASS_NAME',
    'ADDRESS_NAME',
    'BUSINESS_NAME',
    'PROCESS_NAME',
    'ACCESS_NUMBER',
    // Digits split a word without joining a name.
    'sha256',
    'utf8',
    'base64',
    'oauth2',
    'http2',
    's3Bucket',
    'v2Tokens',
    'tokens2',
    // A word that starts with a name, or ends with something other than a name or a `key`.
    'PASSWORDLESS',
    'TOKENIZER',
    'SECRETARY',
    'MAXTOKENS',
    'NUMTOKENS',
    'CLASSNAME',
    'BUSINESSNAME',
    'ADDRESSNUMBER',
    'KEYBOARD',
    'MONKEY',
    'TURKEY',
    'MONKEYS',
    'AUTHOR',
    'TOKENEXPIRY',
    'APIKEYID',
    'keys',
    'publicKeys',
    // A name followed by another word cannot be told from `PASSWORDLESS` without a dictionary.
    'PASSWORDHASH',
    'PRIVATEKEYPEM',
    // `tokens` names a token count, so the plural of `token` is the one plural left as written.
    'tokens',
    'TOKENS',
    'TOTALTOKENS',
    'secretariats',
    // #987 — a journal's serial number ends in `ssn` too.
    'issn',
    'ISSN',
    'issns',
    'ISSNs',
    'issnL',
    'eissn',
    'pISSN',
    'EISSN',
    'print_issn',
    'printissn',
    'onlineissn',
    'electronicissn',
    'journalissns',
    'peer_review_issn',
  ])('leaves %s unredacted', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });

  it('logs ISSN values as written', () => {
    const record = {
      issn: '0028-0836',
      issns: ['0028-0836'],
      eissn: '1476-4687',
      ssn: '000-00-0000',
    };

    expect(sanitization.sanitizeForLogging(record)).toEqual({ ...record, ssn: '[REDACTED]' });
  });

  it('matches issn once a server adds it as a name of its own', async () => {
    const { sanitization, isSensitiveKey } = await freshRegistry();

    sanitization.setSensitiveFields(['issn']);

    expect(isSensitiveKey('print_issn')).toBe(true);
    expect(isSensitiveKey('EISSNS')).toBe(true);
  });

  it('matches a name added through setSensitiveFields across words, after answering for it once', async () => {
    const { sanitization, isSensitiveKey } = await freshRegistry();
    // Asked first, so a remembered verdict would survive the list change if the memo were not reset.
    expect(isSensitiveKey('upstream_session_id')).toBe(false);

    sanitization.setSensitiveFields(['sessionId']);

    expect(isSensitiveKey('upstream_session_id')).toBe(true);
    expect(isSensitiveKey('X-Session-Id')).toBe(true);
    expect(isSensitiveKey('sessionIdle')).toBe(false);
  });

  /** One per worst case of the word split. Keys this long are never memoized. */
  it.each([
    ['one all-caps word', 'A'],
    ['one-letter words', 'a_'],
    ['a hump at every character', 'aB'],
    ['an acronym end at every character', 'ABc'],
    ['alternating letters and digits', 'a1'],
    ['one word ending in key', 'akey'],
  ])(
    'scans a key of %s in time linear in its length',
    (_label, unit) => {
      /** A match of `unit` repeated to `length` characters. */
      const runAt = (length: number) => {
        const key = unit.repeat(length / unit.length);
        return () => isSensitiveKey(key);
      };

      sampleCpuMs(runAt(5_000));
      const at5k = cpuMs(runAt(5_000), 5);
      const at20k = cpuMs(runAt(20_000), 5, (ms) => ms / at5k < 12);
      const at80k = cpuMs(runAt(80_000), 5, (ms) => ms / at5k < 48);

      // 16× the characters: linear is ~16×, a scan over every run of words would be ~256×.
      expect(at80k / at5k).toBeLessThan(48);
      expect(at20k / at5k).toBeLessThan(12);
    },
    CPU_COST_TIMEOUT_MS,
  );

  it('matches a short added name as the ending of any word', async () => {
    const { sanitization, isSensitiveKey } = await freshRegistry();
    expect(isSensitiveKey('monkey')).toBe(false);

    sanitization.setSensitiveFields(['key']);

    expect(isSensitiveKey('monkey')).toBe(true);
    expect(isSensitiveKey('TURKEY')).toBe(true);
    expect(isSensitiveKey('keyboard')).toBe(false);
  });
});
