/**
 * Schema and value shapes whose Ajv check costs more than linear time or memory. Each takes a
 * size, so a test can pick one past the check's time limit.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A schema and the value checked against it; a schema-only shape has no value. */
export interface CostlyShape {
  schema: Record<string, Json>;
  value?: Json;
}

/** A nested-quantifier regex: matching `a`×size then `!` backtracks (exponentially in V8). */
export function regexShape(size: number): CostlyShape {
  return {
    schema: {
      type: "object",
      properties: { a: { type: "string", pattern: "^(a+)+$" } },
      required: ["a"],
    },
    value: { a: `${"a".repeat(size)}!` },
  };
}

/** uniqueItems over `size` distinct two-element arrays: a pairwise deep compare. */
export function uniqueItemsShape(size: number): CostlyShape {
  return {
    schema: {
      type: "object",
      properties: { list: { type: "array", items: { type: "array" }, uniqueItems: true } },
      required: ["list"],
    },
    value: { list: Array.from({ length: size }, (_, i) => [i, -i]) },
  };
}

/** A tuple `items` list of `size` schemas: compiling it costs time and memory per entry. */
export function tupleShape(size: number): CostlyShape {
  return {
    schema: {
      type: "object",
      properties: {
        t: { type: "array", items: Array.from({ length: size }, () => ({ type: "string" })) },
      },
    },
  };
}

/**
 * One of many distinct object schemas, each about 7.8 KB: a compile cache that never evicts keeps
 * a validator for every one (`salt` makes it distinct).
 */
export function distinctSchemaShape(salt: number): CostlyShape {
  const properties: Record<string, Json> = {};
  for (let i = 0; i < 150; i++)
    properties[`field_${salt}_${i}`] = { type: "string", maxLength: 40 };
  return { schema: { type: "object", properties }, value: {} };
}

/** `size` empty objects whose schema requires 300 properties: errors grow as items × required. */
export function errorAmplificationShape(size: number): CostlyShape {
  const names = Array.from({ length: 300 }, (_, i) => `p${i}`);
  return {
    schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
            required: names,
          },
        },
      },
      required: ["items"],
    },
    value: { items: Array.from({ length: size }, () => ({})) },
  };
}

/** 600 one-key object enum entries against an object of `size` keys: a deep compare per entry. */
export function objectEnumShape(size: number): CostlyShape {
  return {
    schema: {
      type: "object",
      properties: { e: { enum: Array.from({ length: 600 }, (_, i) => ({ [`k${i}`]: i })) } },
      required: ["e"],
    },
    value: { e: Object.fromEntries(Array.from({ length: size }, (_, i) => [`key${i}`, i])) },
  };
}
