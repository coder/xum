/**
 * Generated JSON Schemas and values for the tear property tests of the JSON Schema subset
 * (jsonSchemaSubset.ts, schemaSanitizer.ts, workflowReportPayload.ts, the MCP tool path). The
 * shapes follow the oracle program's grammar: constrained scalars, the nullable forms an author
 * writes, enum and const, objects with required subsets and every kind of additionalProperties,
 * arrays, compositions, not and if/then, allOf merges and prototype-named properties.
 *
 * The reference meaning of a schema is a fresh draft-07 Ajv from node_modules, never the gate's
 * own instance: `accepts` is what JSON Schema says, independent of the code under test.
 */
import Ajv, { type ValidateFunction } from "ajv";
import { gen, type Gen } from "@anomaly/tear/pbt";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = Record<string, Json>;

const reference = new Ajv({
  strict: false,
  allErrors: true,
  ownProperties: true,
  validateSchema: false,
  addUsedSchema: false,
  validateFormats: false,
  logger: false,
});
const compiledByText = new Map<string, ValidateFunction | null>();

function compiled(schema: unknown): ValidateFunction | null {
  const key = JSON.stringify(schema);
  if (!compiledByText.has(key)) {
    let validate: ValidateFunction | null = null;
    try {
      validate = reference.compile(schema as object | boolean);
    } catch {
      validate = null;
    }
    compiledByText.set(key, validate);
  }
  return compiledByText.get(key) ?? null;
}

/** Whether draft-07 JSON Schema accepts the value; a schema that does not compile accepts nothing. */
export function accepts(schema: unknown, value: unknown): boolean {
  return compiled(schema)?.(value) === true;
}

export const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** An object with these own entries (a `__proto__` key stays data). */
export const objectOf = (entries: Iterable<readonly [string, Json]>): JsonObject =>
  Object.fromEntries(entries) as JsonObject;
export const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Key-order-independent text of a JSON value. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export const LEAVES: readonly Json[] = [
  { type: "string" },
  { type: "string", minLength: 1 },
  { type: "string", maxLength: 3 },
  { type: "string", pattern: "^a" },
  { type: "string", format: "date" },
  { type: "string", enum: ["a", "b"] },
  { type: "number", minimum: -2, maximum: 5 },
  { type: "number", exclusiveMaximum: 3 },
  { type: "integer", exclusiveMinimum: 0 },
  { type: "integer", multipleOf: 2 },
  { type: "boolean" },
  { type: "null" },
  { type: ["string", "number"] },
  { const: "a" },
  { const: null },
  { type: "string", const: "fast" },
  { enum: ["a", 1] },
  { enum: ["a", null] },
  {},
  { type: "string", description: "d", default: "z", examples: ["e"] },
  { type: "number", deprecated: true, readOnly: true, writeOnly: false },
  true,
  { type: "object" },
  { type: ["object", "null"] },
  { type: "object", additionalProperties: { type: "string" } },
  { type: "object", propertyNames: { pattern: "^[a-z]+$" } },
  { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
  { type: "array", uniqueItems: true },
  { not: { type: "null" } },
  { if: { type: "string" }, then: { minLength: 1 } },
  { if: { type: "string" }, else: { type: "number" } },
  { const: { a: { propertyNames: 1 } } },
];

/** The nullable forms an author writes around a base. */
function nullable(form: number, base: Json): Json {
  const record = isRecord(base) ? base : {};
  const type = typeof record.type === "string" && record.type !== "null" ? record.type : undefined;
  switch (form) {
    case 0:
      return type === undefined
        ? { anyOf: [base, { type: "null" }] }
        : { ...record, type: [type, "null"] };
    case 1:
      return { anyOf: [base, { type: "null" }] };
    case 2:
      return { oneOf: [base, { type: "null" }] };
    case 3:
      // OpenAI's own example: type admits null, the enum does not.
      return { type: ["string", "null"], enum: ["a", "b"] };
    default:
      return { type: "string", enum: ["a", null] };
  }
}

export const NAMES = ["a", "b", "c", "constructor", "hasOwnProperty"] as const;

/** A subschema of depth at most `depth`. */
export function schemaGen(depth: number): Gen<Json> {
  const leaf = gen.constantFrom(...LEAVES);
  if (depth <= 0) return leaf;
  const inner = schemaGen(depth - 1);
  return gen.frequency([
    { weight: 6, gen: leaf },
    {
      weight: 2,
      gen: gen
        .tuple(gen.int({ min: 0, max: 4 }), inner)
        .map(([form, base]) => nullable(form, base)),
    },
    {
      weight: 2,
      gen: gen.tuple(inner, gen.int({ min: 0, max: 3 })).map(
        ([items, bound]): Json => ({
          type: "array",
          items,
          ...(bound === 1
            ? { minItems: 1 }
            : bound === 2
              ? { maxItems: 2 }
              : bound === 3
                ? { uniqueItems: true }
                : {}),
        })
      ),
    },
    {
      weight: 1,
      gen: gen
        .tuple(
          gen.constantFrom("anyOf", "oneOf", "allOf"),
          gen.array(inner, { minLength: 1, maxLength: 3 })
        )
        .map(([keyword, branches]): Json => ({ [keyword]: branches })),
    },
    { weight: 3, gen: objectGen(depth - 1) },
  ]);
}

/** An object schema whose properties are of depth at most `depth`. */
export function objectGen(depth: number): Gen<JsonObject> {
  return gen
    .record({
      props: gen.array(gen.tuple(gen.constantFrom(...NAMES), schemaGen(depth), gen.bool()), {
        maxLength: 4,
      }),
      type: gen.constantFrom("object", "object or null", "untyped"),
      extra: gen.constantFrom("absent", "false", "true", "a schema"),
      allOf: gen.bool(),
      minProperties: gen.bool(),
    })
    .map(({ props, type, extra, allOf, minProperties }) => {
      const unique = props.filter(
        ([name], at) => props.findIndex(([other]) => other === name) === at
      );
      const node: JsonObject = {};
      if (type === "object") node.type = "object";
      if (type === "object or null") node.type = ["object", "null"];
      node.properties = objectOf(unique.map(([name, schema]) => [name, schema]));
      const required = unique.filter(([, , req]) => req).map(([name]) => name);
      if (required.length > 0) node.required = required;
      if (extra === "false") node.additionalProperties = false;
      if (extra === "true") node.additionalProperties = true;
      if (extra === "a schema") node.additionalProperties = { type: "number" };
      if (allOf) node.allOf = [{ properties: { m: { type: "string" } }, required: ["m"] }];
      if (minProperties) node.minProperties = 1;
      return node;
    });
}

const SCALARS: readonly Json[] = [
  null,
  true,
  false,
  0,
  1,
  2,
  3,
  -1,
  1.5,
  6,
  "",
  "a",
  "ab",
  "fast",
  "b",
  "abcd",
  "2020-01-01",
];

/** Values shaped by the schema, plus stray scalars: the reference decides which it accepts. */
export function valueGen(schema: Json, depth = 4): Gen<Json> {
  const scalar = gen.constantFrom(...SCALARS);
  if (depth <= 0 || !isRecord(schema)) return scalar;
  const branches: Array<{ weight: number; gen: Gen<Json> }> = [{ weight: 1, gen: scalar }];
  if (Array.isArray(schema.enum))
    branches.push({ weight: 4, gen: gen.constantFrom(...(schema.enum as Json[])) });
  if (schema.const !== undefined) branches.push({ weight: 4, gen: gen.constant(schema.const) });
  for (const keyword of ["anyOf", "oneOf", "allOf"]) {
    const list = schema[keyword];
    if (Array.isArray(list) && list.length > 0) {
      branches.push({
        weight: 4,
        gen: gen.oneOf(list.map((branch) => valueGen(branch, depth - 1))),
      });
    }
  }
  const types = [schema.type].flat();
  if (types.includes("null")) branches.push({ weight: 1, gen: gen.constant(null) });
  if (isRecord(schema.properties) || types.includes("object")) {
    const properties: JsonObject = isRecord(schema.properties) ? { ...schema.properties } : {};
    if (Array.isArray(schema.allOf)) {
      for (const branch of schema.allOf)
        if (isRecord(branch) && isRecord(branch.properties))
          Object.assign(properties, branch.properties);
    }
    const names = Object.keys(properties);
    branches.push({
      weight: 6,
      gen: gen
        .tuple(
          gen.tuple(
            ...names.map((name) =>
              gen.tuple(
                gen.frequency([
                  { weight: 3, gen: gen.constant(true) },
                  { weight: 1, gen: gen.constant(false) },
                ]),
                valueGen(properties[name], depth - 1)
              )
            )
          ),
          gen.frequency([
            { weight: 4, gen: gen.constant(null) },
            { weight: 1, gen: gen.tuple(gen.constantFrom("x", "a", "zz"), scalar) },
          ])
        )
        .map(([fields, stray]) => {
          const entries: Array<[string, Json]> = [];
          fields.forEach(([present, value], at) => {
            if (present) entries.push([names[at], value]);
          });
          if (stray !== null && !entries.some(([name]) => name === stray[0]))
            entries.push([stray[0], stray[1]]);
          return objectOf(entries);
        }),
    });
  }
  if (types.includes("array") || schema.items !== undefined) {
    branches.push({
      weight: 4,
      gen: gen.array(valueGen(schema.items ?? {}, depth - 1), { maxLength: 3 }),
    });
  }
  return gen.frequency(branches);
}
