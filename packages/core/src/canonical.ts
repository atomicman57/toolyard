/** Canonical JSON: one byte-exact text per JSON value, so equal values hash
 * equally whatever their key order. The output matches RFC 8785 (JCS): keys sorted
 * by UTF-16 code unit, ECMAScript number formatting, minimal string escapes.
 */

/** Deeper values are refused rather than risking a stack overflow on input an
 * agent or upstream controls.
 */
export const MAX_CANONICAL_DEPTH = 128;

/** The value has no canonical JSON form. Never contains the offending value. */
export class CanonicalJsonError extends Error {
  constructor(reason: string) {
    super(`Not canonical JSON: ${reason}`);
    this.name = "CanonicalJsonError";
  }
}

function text(value: string): string {
  // A lone surrogate has no UTF-8 encoding, so two different strings could end up
  // as the same bytes once hashed.
  if (/\p{Surrogate}/u.test(value))
    throw new CanonicalJsonError("lone surrogate");
  return JSON.stringify(value);
}

function write(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new CanonicalJsonError("too deep");
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return text(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new CanonicalJsonError("non-finite number");
    // JSON.stringify writes -0 as 0, as RFC 8785 requires.
    return JSON.stringify(value);
  }
  if (typeof value !== "object")
    throw new CanonicalJsonError(`unsupported ${typeof value}`);
  // Array.from visits holes as undefined, which is refused like any other.
  if (Array.isArray(value))
    return `[${Array.from(value, (item) => write(item, depth + 1)).join(",")}]`;
  const prototype: unknown = Object.getPrototypeOf(value);
  // Dates, maps and class instances would silently lose their meaning.
  if (prototype !== Object.prototype && prototype !== null)
    throw new CanonicalJsonError("not a plain object");
  return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, item]) => `${text(key)}:${write(item, depth + 1)}`)
    .join(",")}}`;
}

/** Throws CanonicalJsonError for anything JSON can't represent exactly. As in
 * JSON.stringify, an object key whose value is undefined is the same as no key.
 * Strings are not Unicode-normalized: composed and decomposed text differ.
 */
export function canonicalJson(value: unknown): string {
  return write(value, 0);
}
