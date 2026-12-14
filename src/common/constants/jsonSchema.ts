/**
 * How many compiled JSON Schema validators the subset checker keeps (least recently used out).
 * A model can supply schemas (the task tool's output_schema), and each compiled validator of an
 * 8 KiB schema can hold about a megabyte.
 */
export const MAX_CACHED_SCHEMA_VALIDATORS = 64;
