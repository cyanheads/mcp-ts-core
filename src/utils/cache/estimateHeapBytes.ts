/**
 * @fileoverview Estimates what a plain value costs in memory without serializing it.
 * @module src/utils/cache/estimateHeapBytes
 */

/**
 * An object with more fields than this is a lookup table, whose field names are data. Below it they
 * are taken to be a record's, which engines store once for every object of the same shape.
 */
const MAX_RECORD_FIELDS = 64;

/** What a string costs: a header, then two bytes a character. */
const stringBytes = (text: string): number => 16 + 2 * text.length;

/**
 * What a number costs beside its field: V8 keeps a 32-bit integer in the field itself, and boxes any
 * other. An array of numbers holds them unboxed.
 */
const boxedNumberBytes = (value: unknown): number =>
  typeof value === 'number' && (value | 0) !== value ? 16 : 0;

/** Whether `value` is an `ArrayBuffer` or a `SharedArrayBuffer`, which not every runtime has. */
const isBuffer = (value: object): value is ArrayBufferLike =>
  value instanceof ArrayBuffer ||
  (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer);

/**
 * About how many bytes `value` holds. A string costs 16 plus 2 a character; an object, array, `Map`
 * or `Set` 32; each field or element 8, and 16 more for a field holding a number that is no 32-bit
 * integer; each `Map` entry 48 and `Set` entry 32; a buffer, shared or not, its length, and a typed
 * array that of the whole buffer under it. Each object counts once however often it is reached, so a
 * cyclic value ends.
 *
 * Not seen: the document a short string was cut from, a class's private fields, closures, and the
 * body of a stream or `Response`.
 *
 * @param limitBytes - Counting stops once past it, so the result is then only a lower bound.
 */
export function estimateHeapBytes(value: unknown, limitBytes: number): number {
  let bytes = 0;
  const seen = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0 && bytes <= limitBytes) {
    const next = pending.pop();
    if (typeof next === 'string') {
      bytes += stringBytes(next);
      continue;
    }
    if (typeof next !== 'object' || next === null || seen.has(next)) continue;
    seen.add(next);
    bytes += 32;
    // Each collection is charged before it is walked, so one past the limit costs no walk.
    if (ArrayBuffer.isView(next)) {
      pending.push(next.buffer);
    } else if (isBuffer(next)) {
      bytes += next.byteLength;
    } else if (next instanceof Map) {
      bytes += 48 * next.size;
      if (bytes > limitBytes) break;
      for (const [key, item] of next) pending.push(key, item);
    } else if (next instanceof Set) {
      bytes += 32 * next.size;
      if (bytes > limitBytes) break;
      for (const item of next) pending.push(item);
    } else if (Array.isArray(next)) {
      bytes += 8 * next.length;
      if (bytes > limitBytes) break;
      for (const item of next) pending.push(item);
    } else {
      const names = Object.keys(next);
      bytes += 8 * names.length;
      if (bytes > limitBytes) break;
      const namesAreData = names.length > MAX_RECORD_FIELDS;
      for (const name of names) {
        if (namesAreData) bytes += stringBytes(name);
        const held = (next as Record<string, unknown>)[name];
        bytes += boxedNumberBytes(held);
        pending.push(held);
      }
    }
  }
  return bytes;
}
