/**
 * @fileoverview The UTF-8 byte length of `JSON.stringify(value)`, counted by walking `value`
 * instead of building the string. The walk follows ECMA-262 `SerializeJSONProperty` and
 * `QuoteJSONString` for every value it counts, and declines any value it cannot count exactly,
 * so the caller can serialize that one instead.
 * @module src/utils/internal/jsonByteLength
 */

/**
 * Containers the walk descends through before it declines. Each container's
 * cycle check scans the containers above it, so the bound also caps that scan.
 */
const MAX_DEPTH = 64;

/**
 * Strings shorter than this are counted one code unit at a time; longer ones
 * are quoted by the runtime, which is faster once the string is long enough to
 * repay the calls.
 */
const SCAN_MAX_LENGTH = 256;

/** The longest slice of a string the runtime quotes at once, which bounds what each call builds. */
const SLICE_LENGTH = 65_536;

/**
 * V8's maximum string length, the smallest among the supported runtimes.
 * `JSON.stringify` cannot build a longer result there, so a larger count is
 * declined rather than reported for a serialization that would have failed.
 */
const MAX_STRING_LENGTH = 2 ** 29 - 24;

/** A property `JSON.stringify` omits: `undefined`, a function, or a symbol. */
const OMITTED = -1;

/**
 * Abandons the walk: a value `JSON.stringify` throws on, a cycle, or nesting
 * past {@link MAX_DEPTH}. One instance, so declining captures no stack.
 */
const DECLINED = new Error('Value not counted by walking.');

const objectToString = Object.prototype.toString;
const numberValueOf = Number.prototype.valueOf;
const stringValueOf = String.prototype.valueOf;
const booleanValueOf = Boolean.prototype.valueOf;
const bigintValueOf = BigInt.prototype.valueOf;
const isRawJSON =
  'isRawJSON' in JSON && typeof JSON.isRawJSON === 'function' ? JSON.isRawJSON : undefined;

/**
 * The UTF-8 byte length of `JSON.stringify(value)`, without building the
 * string. `toJSON` methods, getters, and proxy traps run as `JSON.stringify`
 * runs them, plus reads it never makes: `Symbol.toStringTag`, twice on every
 * non-array object. A tag getter or proxy `get` trap with side effects, or one
 * that answers differently per call, can make the count differ from the
 * length of the string `JSON.stringify` returns.
 *
 * @returns The byte count, or `undefined` when the walk declines: a value
 *   `JSON.stringify` throws on (a `BigInt`, a cycle, a `toJSON`, getter, or
 *   proxy trap that throws), raw JSON, a root it serializes to nothing, nesting past 64
 *   containers, or a result longer than every supported runtime can build.
 */
export function jsonByteLength(value: unknown): number | undefined {
  try {
    const bytes = propertyBytes('', value, []);
    return bytes === OMITTED || bytes > MAX_STRING_LENGTH ? undefined : bytes;
  } catch {
    return undefined;
  }
}

/**
 * Bytes of `SerializeJSONProperty` for the value `read` under `key`, or
 * {@link OMITTED}. An array index arrives as a number; a `toJSON` receives it
 * as its string key.
 */
function propertyBytes(key: string | number, read: unknown, ancestors: object[]): number {
  const value = afterToJSON(key, read);
  if (typeof value !== 'object' || value === null) return primitiveBytes(value);
  if (Array.isArray(value)) return arrayBytes(value, ancestors);
  // The runtime writes raw JSON verbatim. Walking its enumerable rawJSON field would quote it again.
  if (isRawJSON?.(value)) throw DECLINED;
  const unwrapped = unwrapBoxed(value);
  return unwrapped === value ? objectBytes(value, ancestors) : primitiveBytes(unwrapped);
}

/** `value` after its `toJSON`, which `JSON.stringify` looks up on objects, functions, and BigInts. */
function afterToJSON(key: string | number, value: unknown): unknown {
  const type = typeof value;
  if ((type !== 'object' && type !== 'function' && type !== 'bigint') || value === null) {
    return value;
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? Reflect.apply(toJSON, value, [String(key)]) : value;
}

/** Bytes of a primitive's JSON text, or {@link OMITTED} for one `JSON.stringify` drops. */
function primitiveBytes(value: unknown): number {
  switch (typeof value) {
    case 'string':
      return quotedBytes(value);
    case 'number':
      return numberBytes(value);
    case 'boolean':
      return value ? 4 : 5;
    case 'bigint':
      throw DECLINED;
    case 'object':
      return 4; // null
    default:
      return OMITTED; // undefined, a symbol, or a function
  }
}

/**
 * The primitive `JSON.stringify` serializes in place of a Number, String,
 * Boolean, or BigInt object — one holding that internal slot, whatever its
 * prototype — else `value` itself. `Object.prototype.toString` names the slot
 * unless a `Symbol.toStringTag` hides it, and only then is each slot probed.
 */
function unwrapBoxed(value: object): unknown {
  const tag = objectToString.call(value);
  if (typeof (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] !== 'string') {
    switch (tag) {
      case '[object Number]':
        return +value;
      case '[object String]':
        return String(value);
      case '[object Boolean]':
        return booleanValueOf.call(value);
      default:
        return value;
    }
  }
  if (holdsSlot(numberValueOf, value)) return +value;
  if (holdsSlot(stringValueOf, value)) return String(value);
  if (holdsSlot(booleanValueOf, value)) return booleanValueOf.call(value);
  if (holdsSlot(bigintValueOf, value)) throw DECLINED;
  return value;
}

/** Whether `value` holds the internal slot `read` reads — a builtin `valueOf`, which throws without it. */
function holdsSlot(read: () => unknown, value: object): boolean {
  try {
    read.call(value);
    return true;
  } catch {
    return false;
  }
}

/** Bytes of `SerializeJSONObject`: the members kept, with braces, colons, and commas. */
function objectBytes(value: object, ancestors: object[]): number {
  enter(value, ancestors);
  let bytes = 2;
  let members = 0;
  for (const key of Object.keys(value)) {
    const valueBytes = propertyBytes(key, (value as Record<string, unknown>)[key], ancestors);
    if (valueBytes === OMITTED) continue;
    bytes += quotedBytes(key) + 1 + valueBytes;
    members++;
  }
  ancestors.pop();
  return members > 1 ? bytes + members - 1 : bytes;
}

/** Bytes of `SerializeJSONArray`: every element, an omitted one as `null`, with brackets and commas. */
function arrayBytes(value: readonly unknown[], ancestors: object[]): number {
  enter(value, ancestors);
  const { length } = value;
  let bytes = length > 1 ? length + 1 : 2;
  for (let index = 0; index < length; index++) {
    const elementBytes = propertyBytes(index, value[index], ancestors);
    bytes += elementBytes === OMITTED ? 4 : elementBytes;
  }
  ancestors.pop();
  return bytes;
}

/** Adds a container to the path, declining a cycle or nesting past {@link MAX_DEPTH}. */
function enter(value: object, ancestors: object[]): void {
  if (ancestors.length === MAX_DEPTH || ancestors.includes(value)) throw DECLINED;
  ancestors.push(value);
}

/** Bytes of a number's JSON text: `null` for a non-finite one, else `Number::toString`. */
function numberBytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  if (!Number.isSafeInteger(value)) return String(value).length;
  let bytes = value < 0 ? 2 : 1;
  for (let rest = Math.abs(value); rest >= 10; rest = Math.floor(rest / 10)) bytes++;
  return bytes;
}

/**
 * UTF-8 bytes of `QuoteJSONString(value)`, quotes included. A long string is
 * quoted by the runtime a slice at a time. Every slice is shorter than the
 * string, so a payload that is itself a string is never serialized whole, and
 * no slice ends between the halves of a surrogate pair, which would each be
 * escaped on their own.
 */
function quotedBytes(value: string): number {
  const { length } = value;
  if (length < SCAN_MAX_LENGTH || typeof Buffer === 'undefined') return scannedQuotedBytes(value);
  const step = Math.min(SLICE_LENGTH, Math.ceil(length / 2));
  let bytes = 2;
  for (let start = 0; start < length; ) {
    let end = Math.min(start + step, length);
    const last = value.charCodeAt(end - 1);
    if (end < length && last >= 0xd800 && last <= 0xdbff) end--;
    bytes += Buffer.byteLength(JSON.stringify(value.slice(start, end)), 'utf8') - 2;
    start = end;
  }
  return bytes;
}

/** {@link quotedBytes} one UTF-16 code unit at a time, for short strings and runtimes without `Buffer`. */
function scannedQuotedBytes(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 0x20) {
      // \b \t \n \f \r (0x08–0x0d, less 0x0b) have two-character escapes; other controls are \u00XX.
      bytes += unit >= 0x08 && unit <= 0x0d && unit !== 0x0b ? 2 : 6;
    } else if (unit < 0x80) {
      bytes += unit === 0x22 || unit === 0x5c ? 2 : 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit < 0xd800 || unit > 0xdfff) {
      bytes += 3;
    } else if (unit <= 0xdbff && isLowSurrogate(value.charCodeAt(index + 1))) {
      bytes += 4;
      index++;
    } else {
      bytes += 6; // a lone surrogate, written \uXXXX
    }
  }
  return bytes;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}
