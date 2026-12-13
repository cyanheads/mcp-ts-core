/**
 * @fileoverview Tests for the length cap on caller-supplied strings that log
 * records and span attributes carry — a resource read's URI and a request's
 * JSON-RPC id — and the secret-stripping projection a resource URI takes first.
 * @module tests/unit/utils/internal/observabilityCap.test
 */
import { describe, expect, it } from 'vitest';

import {
  capForObservability,
  echoRejected,
  jsonRpcIdLogFields,
  OBSERVABILITY_MAX_STRING_LENGTH,
  observableUri,
} from '@/utils/internal/observabilityCap.js';

describe('capForObservability', () => {
  it('shares one 1,024-character limit', () => {
    expect(OBSERVABILITY_MAX_STRING_LENGTH).toBe(1_024);
  });

  it.each([
    ['an empty string', ''],
    ['a string under the limit', 'abc'],
    ['a string exactly at the limit', 'abcd'],
  ])('returns %s unchanged, with no length', (_label, value) => {
    expect(capForObservability(value, 4)).toEqual({ value });
  });

  it('cuts a string one past the limit to its first characters and records the uncut length', () => {
    expect(capForObservability('abcde', 4)).toEqual({ value: 'abcd', length: 5 });
  });

  it('never splits a surrogate pair, ending one unit early and recording the uncut length', () => {
    // 'ab🙂c': the emoji is the pair at units 2–3, so a 3-unit cut would end on its high half.
    const value = 'ab\u{1F642}c';

    const { value: kept, length } = capForObservability(value, 3);

    expect(kept).toBe('ab');
    expect(kept.isWellFormed()).toBe(true);
    expect(length).toBe(5);
  });

  it('keeps a whole surrogate pair that ends exactly at the limit', () => {
    expect(capForObservability('ab\u{1F642}c', 4)).toEqual({ value: 'ab\u{1F642}', length: 5 });
  });

  it('keeps a cut of a long astral string well formed at the shared limit', () => {
    const value = `${'q'.repeat(1_023)}${'\u{1F642}'.repeat(10)}`;

    const { value: kept, length } = capForObservability(value, OBSERVABILITY_MAX_STRING_LENGTH);

    expect(kept).toBe('q'.repeat(1_023));
    expect(kept.isWellFormed()).toBe(true);
    expect(length).toBe(1_043);
  });

  it('cuts a 999,000-character string at the shared limit', () => {
    const value = 'q'.repeat(999_000);

    expect(capForObservability(value, OBSERVABILITY_MAX_STRING_LENGTH)).toEqual({
      value: value.slice(0, 1_024),
      length: 999_000,
    });
  });
});

describe('echoRejected', () => {
  it.each([
    ['an empty string', '', ''],
    ['50 characters', 'x'.repeat(50), 'x'.repeat(50)],
    ['51 characters', `${'x'.repeat(50)}y`, `${'x'.repeat(50)}...`],
    ['a pair ending at the 50th unit', `${'x'.repeat(48)}🙂yz`, `${'x'.repeat(48)}🙂...`],
    ['a pair across the 50th unit', `${'x'.repeat(49)}🙂🙂`, `${'x'.repeat(49)}...`],
  ])('echoes %s', (_label, value, echoed) => {
    expect(echoRejected(value)).toBe(echoed);
  });
});

describe('jsonRpcIdLogFields', () => {
  it.each([
    ['a number', 10],
    ['null', null],
    ['a short string', 'client-string-id-19'],
    ['a 1,024-character string', 'q'.repeat(1_024)],
  ])('carries %s as sent, with no length', (_label, id) => {
    expect(jsonRpcIdLogFields(id)).toEqual({ jsonRpcId: id });
  });

  it.each([1_025, 999_000])(
    'cuts a %i-character string to 1,024 and records its length',
    (length) => {
      const id = 'q'.repeat(length);

      expect(jsonRpcIdLogFields(id)).toEqual({
        jsonRpcId: id.slice(0, 1_024),
        jsonRpcIdLength: length,
      });
    },
  );
});

describe('observableUri', () => {
  it.each([
    ['a plain custom-scheme URI', 'myscheme://items/123', 'myscheme://items/123'],
    ['userinfo', 'https://user:secret@example.com/a', 'https://example.com/a'],
    ['a query', 'myscheme://items/123?token=abc&x=1', 'myscheme://items/123'],
    ['a fragment', 'file:///notes.md#private', 'file:///notes.md'],
    ['all three', 'https://u:p@example.com/a/b?key=1#frag', 'https://example.com/a/b'],
  ])('carries a URI with %s as %s', (_label, uri, observed) => {
    expect(observableUri(uri)).toEqual({ uri: observed });
  });

  it.each([
    ['a query', 'items/123?token=abc', 'items/123'],
    ['a fragment', 'items/123#part', 'items/123'],
    ['a fragment holding a question mark', 'items/123#a?b', 'items/123'],
    ['neither', 'not a url', 'not a url'],
    [
      'userinfo on a malformed URL with a bad port',
      'https://user:secret@example.com:badport/a?token=1',
      'https://example.com:badport/a',
    ],
    [
      'userinfo containing @ on a malformed URL',
      'postgres://user:p@ss@my host/db#frag',
      'postgres://my host/db',
    ],
    [
      '@ inside the path of a malformed URL',
      'https://example.com:badport/users/a@b',
      'https://example.com:badport/users/a@b',
    ],
  ])('projects a non-URL value with %s as %s', (_label, uri, observed) => {
    expect(observableUri(uri)).toEqual({ uri: observed });
  });

  it('cuts a long URI after stripping, recording the stripped length', () => {
    const path = 'a'.repeat(2_000);
    const stripped = `myscheme://items/${path}`;

    expect(observableUri(`${stripped}?token=${'s'.repeat(5_000)}`)).toEqual({
      uri: stripped.slice(0, 1_024),
      uriLength: stripped.length,
    });
  });

  it('records no length for a URI the strip brings under the limit', () => {
    expect(observableUri(`myscheme://items/1?token=${'s'.repeat(5_000)}`)).toEqual({
      uri: 'myscheme://items/1',
    });
  });
});
