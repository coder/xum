/**
 * Type guard that checks whether a value is a plain object (created via `{}`,
 * `Object.create(null)`, or `new Object()`).  Rejects arrays, class instances,
 * `null`, and primitives. It reads only the prototype, so an array whose
 * prototype was set to `Object.prototype` or `null` would pass; neither JSON nor
 * structuredClone makes one.
 *
 * Duplicated across many files in the codebase — prefer importing this shared
 * version for new code.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  // Only an object has a prototype to read: an array's is Array.prototype and a class
  // instance's is its class's, so the prototype alone tells a plain object apart.
  const proto: unknown =
    typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
  return proto === Object.prototype || proto === null;
}
