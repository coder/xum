/**
 * Number type guards used across compaction, history, and workspace services
 * to validate persisted metadata fields.
 */

export function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0
  );
}

export function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}

/**
 * A history sequence allocation can count: a safe non-negative integer. Beyond
 * Number.MAX_SAFE_INTEGER, n + 1 can equal n, so such a value would hand out one sequence twice.
 */
export function isSafeNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
