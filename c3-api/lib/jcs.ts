/*
 * The JSON Canonicalization Scheme, RFC 8785: the one byte sequence a JSON
 * value has, which a client in any language can reproduce from the value it
 * parsed. It is what a signature of served data hashes (served-form.ts), so
 * unlike canonicalJson, which keys caches and digests inside the worker, it
 * takes JSON data and nothing else: a value JSON cannot hold, such as
 * undefined, NaN, Infinity, a bigint or a string with a lone surrogate, is
 * refused rather than written as something else.
 *
 * Strings and numbers are written as ECMAScript's JSON.stringify writes them,
 * which is what RFC 8785 specifies (sections 3.2.2.2 and 3.2.2.3), and the
 * members of an object are sorted by the UTF-16 code units of their names
 * (section 3.2.3), which is how JavaScript compares strings.
 */
class JcsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JcsError';
  }
}

// a high surrogate not followed by a low one, or a low one not preceded by a high one
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function string(value: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new JcsError(`a string with a lone surrogate has no JSON form`);
  }
  return JSON.stringify(value);
}

function jcs(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof(value)) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new JcsError(`${value} has no JSON form`);
      }
      return JSON.stringify(value);
    case 'string':
      return string(value);
    case 'object':
      if (Array.isArray(value)) {
        // every index, so a hole is refused as the undefined it reads as
        return `[${Array.from(value, element => jcs(element)).join(',')}]`;
      }
      // a Date, a Map and the like are not JSON objects, whatever JSON.stringify would make of them
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        throw new JcsError(`only plain objects have a JSON form`);
      }
      return `{${Object.keys(value)
        .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
        .map(name => `${string(name)}:${jcs((value as Record<string, unknown>)[name])}`)
        .join(',')}}`;
    default:
      throw new JcsError(`a ${typeof(value)} has no JSON form`);
  }
}

export { JcsError, jcs };
