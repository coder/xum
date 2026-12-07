function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON text with each object's members in sorted name order, so equal JSON values give equal
 * strings and different ones never share a string. JSON.stringify calls a value's toJSON before
 * the replacer sees it (a Date writes its ISO string), and Object.fromEntries defines a
 * `"__proto__"` member as an own member, where assigning it would set the copy's prototype.
 */
export function stableStringify(value: unknown): string {
  return (
    JSON.stringify(value, (_key, member: unknown) =>
      isRecord(member)
        ? Object.fromEntries(
            Object.keys(member)
              .sort()
              .map((key) => [key, member[key]])
          )
        : member
    ) ?? "undefined"
  );
}
