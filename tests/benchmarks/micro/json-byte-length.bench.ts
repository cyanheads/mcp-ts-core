/**
 * @fileoverview Counting a payload's JSON bytes by walking it, against serializing it and
 * measuring the string, on a few-KB record list and on 8 MiB object-heavy and text-heavy payloads.
 * @module tests/benchmarks/micro/json-byte-length.bench
 */
import { describe, expect, test } from 'vitest';
import { jsonByteLength } from '@/utils/internal/jsonByteLength.js';
import { runWorkload } from '../harness/workload.js';

/** The count every `mcp.*_bytes` value came from before the walk: serialize, then measure. */
const serializedBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

/** A seeded linear congruential generator in [0, 1), so every run builds the same payloads. */
const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    return state / 2 ** 32;
  };
};

const TARGET_BYTES = 8 * 2 ** 20;

/** Lowercase words of 3–10 letters. */
const words = (random: () => number) => () =>
  Array.from({ length: 3 + Math.floor(random() * 8) }, () =>
    String.fromCharCode(97 + Math.floor(random() * 26)),
  ).join('');

/** A search tool's page: 20 short records, about 3 KB. */
const recordPage = () => {
  const random = seeded(889);
  const word = words(random);
  return {
    total: 20,
    results: Array.from({ length: 20 }, (_, index) => ({
      id: `rec-${index}`,
      name: `${word()} ${word()}`,
      score: random(),
      tags: [word(), word()],
      url: `https://example.com/${word()}`,
    })),
    nextCursor: 'abc',
  };
};

/** Map elements as a raw Overpass query returns them: numbers and short tag strings. */
const mapElements = () => {
  const random = seeded(890);
  const word = words(random);
  const elements: unknown[] = [];
  for (let bytes = 0, index = 0; bytes < TARGET_BYTES; index++) {
    const tags: Record<string, string> = {};
    for (let tag = 2 + Math.floor(random() * 6); tag > 0; tag--) {
      tags[`${word()}:${word()}`] = `${word()} ${word()}`;
    }
    const element = {
      type: 'node',
      id: 1e9 + index,
      lat: 47.6 + random(),
      lon: -122.3 + random(),
      timestamp: '2026-11-01T12:00:00Z',
      version: 3,
      tags,
    };
    elements.push(element);
    bytes += serializedBytes(element) + 1;
  }
  return { version: 0.6, generator: 'Overpass API', elements };
};

/** Documents of several paragraphs, with newlines, quotes, and some non-ASCII text. */
const documents = () => {
  const random = seeded(891);
  const word = words(random);
  const docs: unknown[] = [];
  for (let bytes = 0, index = 0; bytes < TARGET_BYTES; index++) {
    let body = '';
    for (let paragraph = 3 + Math.floor(random() * 4); paragraph > 0; paragraph--) {
      for (let count = 0; count < 40; count++) {
        const roll = random();
        body += `${word()}${roll < 0.05 ? ' "quoted" ' : roll < 0.08 ? ' café ' : ' '}`;
      }
      body += '\n\n';
    }
    const doc = { id: `doc-${index}`, title: `${word()} ${word()}`, body, score: random() };
    docs.push(doc);
    bytes += serializedBytes(doc) + 1;
  }
  return { docs };
};

const payloads: Array<[string, () => unknown]> = [
  ['20-record page', recordPage],
  ['8 MiB map elements', mapElements],
  ['8 MiB text documents', documents],
];

for (const [name, build] of payloads) {
  describe(`json byte length / ${name}`, () => {
    const payload = build();
    const expected = serializedBytes(payload);
    const counters: Array<[string, (value: unknown) => number | undefined]> = [
      ['serialize and measure', serializedBytes],
      ['walk', jsonByteLength],
    ];
    for (const [counter, count] of counters) {
      test(counter, async (context) => {
        let observed: number | undefined;
        const check = () => {
          expect(observed).toBe(expected);
        };
        await runWorkload(
          context,
          {
            beforeAll: () => {
              observed = count(payload);
              check();
            },
            afterAll: check,
          },
          () => {
            observed = count(payload);
          },
        );
      });
    }
  });
}
