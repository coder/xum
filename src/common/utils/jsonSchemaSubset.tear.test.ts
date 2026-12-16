// Property tests (tear pbt under bun test) for the JSON Schema subset gate and the host check.
// Gate: validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true }) returns a result for
// any JSON value, the same on every call, and reports exactly the documented shapes ("reported").
// Host check: validateJsonSchemaSubset returns a result, a rejection names a path and a message for
// each error and lists them by kind (missing required property, enum, type, any other kind,
// additional property), and each schema text compiles at most once per module load.
// Authority: jsonSchemaSubset.ts (the result type, "$ref is not supported in workflow schemas",
// "Schema is too deeply nested", the docblock of validateJsonSchemaSubsetSchema); OpenAI
// structured outputs ("up to 5000 object properties total, with up to 10 levels of nesting", "up
// to 1000 enum values", "Root objects must not be anyOf"); the decisions by Thomas Kosiewski
// (2026-12-06: draft-07 only and the 2019 keywords; 2026-12-07 and 2026-12-10: compositions beside
// properties, undeclared required names; 2026-12-08: error order; 2026-12-14/15: compiled once).
import { expect } from "bun:test";
import Ajv from "ajv";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { validateJsonSchemaSubset, validateJsonSchemaSubsetSchema } from "./jsonSchemaSubset";
import {
  accepts,
  canonical,
  objectGen,
  objectOf,
  valueGen,
  type Json,
  type JsonObject,
} from "./tools/jsonSchemaGrammar.tearFixture";

const gate = (schema: unknown) =>
  validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true });
const obj = (properties: JsonObject, extra: JsonObject = {}): JsonObject => ({
  type: "object",
  properties,
  ...extra,
});
const nest = (levels: number): JsonObject => {
  let node: JsonObject = { type: "string" };
  for (let level = 0; level < levels; level += 1) node = obj({ a: node });
  return node;
};
const deep = (steps: number): JsonObject => {
  let node: Json = { type: "string" };
  for (let step = 0; step < steps; step += 1) node = { type: "array", items: node };
  return obj({ a: node as JsonObject });
};
const manyProperties = (count: number) =>
  obj(objectOf(Array.from({ length: count }, (_, at) => [`p${at}`, { type: "string" }])));
const manyEnum = (count: number) =>
  obj({ a: { enum: Array.from({ length: count }, (_, at) => `v${at}`) } });

const REF: JsonObject = { $ref: "#/definitions/x" };
/** A root that declares the target, so draft-07 itself accepts the reference. */
const withDefinitions = (schema: JsonObject): JsonObject => ({
  ...schema,
  definitions: {
    x: { type: "string" },
    ...(isRecordJson(schema.definitions) ? schema.definitions : {}),
  },
});
const isRecordJson = (value: Json | undefined): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** Each draft-07 keyword that holds subschemas, and a root with `inner` in it. */
const REF_POSITIONS: Array<[string, (inner: JsonObject) => JsonObject]> = [
  ["properties", (inner) => obj({ a: inner })],
  ["items", (inner) => obj({ a: { type: "array", items: inner } })],
  ["a tuple's items", (inner) => obj({ a: { type: "array", items: [inner] } })],
  [
    "additionalItems",
    (inner) => obj({ a: { type: "array", items: [{}], additionalItems: inner } }),
  ],
  ["contains", (inner) => obj({ a: { type: "array", contains: inner } })],
  ["additionalProperties", (inner) => obj({ a: { type: "object", additionalProperties: inner } })],
  ["propertyNames", (inner) => obj({ a: { type: "object", propertyNames: inner } })],
  ["not", (inner) => obj({ a: { not: inner } })],
  ["if", (inner) => obj({ a: { if: inner } })],
  ["then", (inner) => obj({ a: { if: {}, then: inner } })],
  ["else", (inner) => obj({ a: { if: {}, else: inner } })],
  ["allOf", (inner) => obj({ a: { allOf: [inner] } })],
  ["anyOf", (inner) => obj({ a: { anyOf: [inner] } })],
  ["oneOf", (inner) => obj({ a: { oneOf: [inner] } })],
  ["patternProperties", (inner) => obj({ a: { type: "object", patternProperties: { x: inner } } })],
  ["definitions", (inner) => obj({ a: {} }, { definitions: { y: inner } })],
  ["$defs", (inner) => obj({ a: {} }, { $defs: { y: inner } })],
  ["dependencies", (inner) => obj({ a: { type: "object", dependencies: { x: ["a"], y: inner } } })],
];
const UNDECLARED: JsonObject = { type: "object", properties: { x: {} }, required: ["z"] };

/** The documented table: each schema and whether the workflow gate reports it. */
const TABLE: Array<[string, Json, boolean]> = [
  ["a plain object schema", obj({ a: { type: "string" } }), false],
  ["null", null, true],
  ["a number", 1, true],
  ["an array", [], true],
  ["true", true, true],
  ["no root type", { properties: { a: {} } }, true],
  ["an array root", { type: "array", items: {} }, true],
  ["$ref in a schema position", obj({ a: { $ref: "#/definitions/x" } }), true],
  ["$ref in items", obj({ a: { type: "array", items: { $ref: "#" } } }), true],
  ["$ref in data", obj({ a: { const: { $ref: "x" } } }), false],
  ["a property named $ref", obj({ $ref: { type: "string" } }), false],
  ["a root anyOf", obj({ a: {} }, { anyOf: [{ required: ["a"] }] }), true],
  ["a root oneOf", obj({ a: {} }, { oneOf: [{ required: ["a"] }] }), true],
  ["a nested anyOf", obj({ a: { anyOf: [{ type: "string" }, { type: "number" }] } }), false],
  [
    "anyOf beside oneOf",
    obj({ a: { anyOf: [{ type: "string" }], oneOf: [{ type: "string" }] } }),
    true,
  ],
  [
    "a branch beside properties that declares properties",
    obj({ a: obj({ x: {} }, { anyOf: [{ properties: { y: {} } }] }) }),
    true,
  ],
  [
    "a nested branch beside properties that declares properties",
    obj({ a: obj({ x: {} }, { anyOf: [{ anyOf: [{ properties: { y: {} } }] }] }) }),
    true,
  ],
  [
    "a branch beside properties declaring them through allOf",
    obj({ a: obj({ x: {} }, { oneOf: [{ allOf: [{ properties: { y: {} } }] }] }) }),
    true,
  ],
  [
    "a property-less branch beside properties",
    obj({ a: obj({ x: {} }, { anyOf: [{ required: ["x"] }] }) }),
    false,
  ],
  ["a required name not declared", obj({ a: {} }, { required: ["b"] }), true],
  [
    "a required name declared through allOf",
    obj({ a: {} }, { allOf: [{ properties: { b: {} } }], required: ["b"] }),
    false,
  ],
  [
    "an allOf branch requiring an undeclared name",
    obj({ a: {} }, { allOf: [{ required: ["b"] }] }),
    true,
  ],
  [
    "a property-less branch requiring an undeclared name",
    obj({ c: obj({ a: {} }, { anyOf: [{ required: ["z"] }] }) }),
    true,
  ],
  [
    "a nested property-less branch requiring an undeclared name",
    obj({ c: obj({ a: {} }, { anyOf: [{ anyOf: [{ required: ["z"] }] }] }) }),
    true,
  ],
  [
    "an untyped node without properties that requires a name",
    obj({ c: { required: ["z"] } }),
    false,
  ],
  [
    "a requiring node whose only anyOf branch declares the name",
    obj({
      c: { required: ["a"], anyOf: [{ type: "object", properties: { a: { type: "string" } } }] },
    }),
    false,
  ],
  ["draft-07", obj({ a: {} }, { $schema: "http://json-schema.org/draft-07/schema#" }), false],
  [
    "draft-07 without #",
    obj({ a: {} }, { $schema: "http://json-schema.org/draft-07/schema" }),
    false,
  ],
  [
    "draft 2020-12",
    obj({ a: {} }, { $schema: "https://json-schema.org/draft/2020-12/schema" }),
    true,
  ],
  ["dependentRequired", obj({ a: {} }, { dependentRequired: { a: ["b"] } }), true],
  ["dependentSchemas", obj({ a: { type: "object", dependentSchemas: {} } }), true],
  ["unevaluatedProperties", obj({ a: obj({}, { unevaluatedProperties: false }) }), true],
  ["prefixItems", obj({ a: { type: "array", prefixItems: [] } }), true],
  ["a 2019 keyword as data", obj({ a: { const: { prefixItems: 1 } } }), false],
  ["10 nested properties levels", nest(10), false],
  ["11 nested properties levels", nest(11), true],
  ["5000 properties", manyProperties(5000), false],
  ["5001 properties", manyProperties(5001), true],
  ["1000 enum values", manyEnum(1000), false],
  ["1001 enum values", manyEnum(1001), true],
  ["64 subschema steps", deep(63), false],
  ["more than 64 subschema steps", deep(64), true],
  ["a properties list", { type: "object", properties: [] }, true],
  ["a type that is no type", obj({ a: { type: 5 } }), true],
  ["dependencies with a list", obj({ a: {} }, { dependencies: { a: ["a"] } }), false],
  // $ref under every keyword that holds a subschema, with a target draft-07 resolves.
  ...REF_POSITIONS.map(([keyword, at]): [string, Json, boolean] => [
    `$ref in ${keyword}`,
    withDefinitions(at(REF)),
    true,
  ]),
  ...REF_POSITIONS.map(([keyword, at]): [string, Json, boolean] => [
    `a plain schema in ${keyword}`,
    withDefinitions(at({ type: "string" })),
    false,
  ]),
  ["$ref after a plain property", withDefinitions(obj({ a: {}, b: REF })), true],
  ["a required that is no list", obj({ a: { type: "object", required: "a" } }), true],
  ["a negative minLength", obj({ a: { type: "string", minLength: -1 } }), true],
  ["a pattern that is no regex", obj({ a: { type: "string", pattern: "(" } }), true],
  ["an allOf branch that is null", obj({ a: {} }, { allOf: [null], required: ["a"] }), true],
  // Strict objects: those the sanitizer reaches through properties, items and anyOf/oneOf, allOf merged.
  [
    "an item object requiring an undeclared name",
    obj({ l: { type: "array", items: UNDECLARED } }),
    true,
  ],
  [
    "a merged branch's property requiring one",
    obj({ a: {} }, { allOf: [{ properties: { b: UNDECLARED } }] }),
    true,
  ],
  [
    "a merged branch's items requiring one",
    obj({ a: {} }, { allOf: [{ items: UNDECLARED }] }),
    false,
  ],
  [
    "an anyOf object branch requiring one",
    obj({ a: { anyOf: [UNDECLARED, { type: "string" }] } }),
    true,
  ],
  [
    "a oneOf object branch requiring one",
    obj({ a: { oneOf: [UNDECLARED, { type: "string" }] } }),
    true,
  ],
  [
    "a branch of a merged branch requiring one",
    obj({ a: {} }, { allOf: [{ anyOf: [UNDECLARED] }] }),
    false,
  ],
  ["a not requiring one", obj({ a: { not: UNDECLARED } }), false],
  [
    "typed object through allOf, requiring one",
    obj({ c: { allOf: [{ type: "object" }], required: ["z"] } }),
    true,
  ],
  ["untyped through allOf, requiring one", obj({ c: { allOf: [{}], required: ["z"] } }), false],
  [
    "properties only through allOf, requiring one",
    obj({ c: { allOf: [{ properties: { x: {} } }], required: ["z"] } }),
    true,
  ],
  [
    "a type list with object, requiring one",
    obj({ c: { type: ["object", "null"], required: ["z"] } }),
    true,
  ],
  [
    "typed object without properties, requiring one",
    obj({ c: { type: "object", required: ["z"] } }),
    true,
  ],
  [
    "untyped with properties, requiring one",
    obj({ c: { properties: { x: {} }, required: ["z"] } }),
    true,
  ],
  [
    "a name only a branch declares",
    obj({ c: { type: "object", anyOf: [{ properties: { z: {} } }], required: ["z"] } }),
    true,
  ],
  [
    "a nested branch of a typed object requiring one",
    obj({ c: { type: "object", anyOf: [{ anyOf: [UNDECLARED] }] } }),
    true,
  ],
  [
    "a property-less branch inside a branch that declares properties",
    obj({
      c: { type: "object", anyOf: [{ properties: { x: {} }, anyOf: [{ required: ["z"] }] }] },
    }),
    true,
  ],
];

propTest(
  "the gate reports exactly the documented shapes",
  { seed: 1 },
  TABLE.reduce(
    (prop, row) => prop.example([row]),
    property(gen.constantFrom(...TABLE), ([name, schema, reported]) => {
      const verdict = gate(schema);
      expect(verdict.success, `${name} is ${reported ? "reported" : "accepted"}`).toBe(!reported);
      if (!verdict.success) {
        expect(verdict.errors.length, `${name}: an error`).toBeGreaterThan(0);
        for (const error of verdict.errors) {
          expect(error.path.startsWith("$"), `${name}: a path`).toBe(true);
          expect(error.message.length, `${name}: a message`).toBeGreaterThan(0);
        }
      }
      expect(canonical(gate(schema)), `${name}: the same verdict again`).toBe(canonical(verdict));
    })
  )
);

/** Without requireObjectSchema (the host): the root rules of workflow schemas do not apply. */
propTest(
  "the host check takes any object schema but still reports $ref and later drafts",
  { seed: 1 },
  property(gen.constant(0), () => {
    expect(validateJsonSchemaSubset({ type: "string" }, "a"), "a scalar root").toEqual({
      success: true,
    });
    expect(validateJsonSchemaSubset({ anyOf: [{ type: "string" }] }, "a"), "a root anyOf").toEqual({
      success: true,
    });
    expect(
      validateJsonSchemaSubset({ properties: { a: { required: ["z"] } } }, { a: {} }).success,
      "no strict rules"
    ).toBe(false);
    expect(validateJsonSchemaSubset({ $ref: "#" }, 1).success, "$ref").toBe(false);
    expect(validateJsonSchemaSubset({ prefixItems: [] }, []).success, "prefixItems").toBe(false);
    expect(validateJsonSchemaSubset(nest(11), {}), "no nesting limit").toEqual({ success: true });
    expect(validateJsonSchemaSubset(null, 1).success, "no schema").toBe(false);
  })
);

const junk: Gen<Json> = gen.recursive(
  gen.oneOf(
    gen.constantFrom<Json>(
      null,
      true,
      false,
      0,
      -1,
      1.5,
      "",
      "object",
      "string",
      "#",
      "$ref",
      "anyOf"
    )
  ),
  (self) =>
    gen.oneOf(
      gen.array(self, { maxLength: 3 }),
      gen
        .array(
          gen.tuple(
            gen.constantFrom(
              "type",
              "properties",
              "items",
              "anyOf",
              "oneOf",
              "allOf",
              "required",
              "enum",
              "$ref",
              "not",
              "a",
              "additionalProperties",
              "$schema",
              "const"
            ),
            self
          ),
          { maxLength: 4 }
        )
        .map((entries) => objectOf(entries))
    ),
  { maxDepth: 4 }
);

propTest(
  "the gate and the host check return a result for any JSON value",
  { seed: 1, maxRuns: 200 },
  property(junk, junk, (schema, value) => {
    for (const [name, verdict] of [
      ["gate", gate(schema)],
      ["host", validateJsonSchemaSubset(schema, value)],
    ] as const) {
      expect(typeof verdict.success, `${name}: a result`).toBe("boolean");
      if (!verdict.success)
        expect(
          verdict.errors.every((e) => typeof e.path === "string" && typeof e.message === "string"),
          `${name}: errors`
        ).toBe(true);
    }
    expect(canonical(gate(schema)), "the same verdict again").toBe(canonical(gate(schema)));
  })
);

/** The kind of a host error by its message; undefined for a message of no listed kind. */
function kindOf(message: string): number {
  if (message === "Required property is missing") return 0;
  if (message.startsWith("Expected one of: ")) return 1;
  if (/^Expected .+, got (null|array|string|number|boolean|object)$/u.test(message)) return 2;
  if (message === "Additional property is not allowed") return 4;
  return 3;
}

/** Fields of every kind: a missing required one, an enum, a type, a bound, an undeclared key. */
const EVERY_KIND: JsonObject = obj(
  {
    a: { type: "string", enum: ["a", "b"] },
    b: { type: "string", minLength: 1 },
    c: { type: "string" },
    n: { type: "array", items: { type: "integer" } },
  },
  { required: ["a", "c"], additionalProperties: false }
);
const hostSchemas = gen.frequency([
  { weight: 1, gen: gen.constant(EVERY_KIND) },
  { weight: 3, gen: objectGen(2) },
]);

propTest(
  "a rejection lists each error with a path and a message, by kind",
  { seed: 1, maxRuns: 200 },
  [
    { a: "x", b: "", x: 1 },
    { b: 3, c: null, n: [1, "2"] },
    { a: "a", c: "s", n: [1.5] },
    [],
    "s",
  ].reduce(
    (prop, value) => prop.example([[EVERY_KIND, value as Json]]),
    property(
      hostSchemas.flatMap((schema) => gen.tuple(gen.constant(schema), valueGen(schema))),
      ([schema, value]) => {
        const verdict = validateJsonSchemaSubset(schema, value);
        // The host's verdict is draft-07's.
        expect(verdict.success, `verdict on ${canonical(value)}`).toBe(accepts(schema, value));
        if (verdict.success) return;
        const reference = new Ajv({
          strict: false,
          allErrors: true,
          ownProperties: true,
          validateFormats: false,
          validateSchema: false,
          logger: false,
        }).compile(schema as object);
        reference(value);
        // allErrors: one host error per reference error.
        expect(verdict.errors.length, "an error per violation").toBe(reference.errors?.length ?? 0);
        const kinds = verdict.errors.map((error) => kindOf(error.message));
        expect(kinds, "errors by kind").toEqual([...kinds].sort((x, y) => x - y));
        const byKind = (keyword: string) =>
          keyword === "required"
            ? 0
            : keyword === "enum"
              ? 1
              : keyword === "type"
                ? 2
                : keyword === "additionalProperties"
                  ? 4
                  : 3;
        expect(kinds, "each error's kind").toEqual(
          (reference.errors ?? []).map((e) => byKind(e.keyword)).sort((x, y) => x - y)
        );
        for (const [at, error] of verdict.errors.entries()) {
          expect(error.path.startsWith("$"), `error ${at} names a path`).toBe(true);
          expect(error.message.length, `error ${at} has a message`).toBeGreaterThan(0);
        }
        // Each error's path: the instance path, and the missing or undeclared name for those kinds.
        const toPath = (e: {
          instancePath: string;
          keyword: string;
          params: Record<string, unknown>;
        }) =>
          "$" +
          e.instancePath
            .split("/")
            .filter(Boolean)
            .map((part) =>
              /^\d+$/u.test(part)
                ? `[${part}]`
                : `.${part.replaceAll("~1", "/").replaceAll("~0", "~")}`
            )
            .join("") +
          (e.keyword === "required"
            ? `.${String(e.params.missingProperty)}`
            : e.keyword === "additionalProperties"
              ? `.${String(e.params.additionalProperty)}`
              : "");
        expect([...verdict.errors.map((e) => e.path)].sort(), "error paths").toEqual(
          (reference.errors ?? []).map(toPath).sort()
        );
      }
    )
  )
);

propTest(
  "the host check compiles each schema text at most once",
  { seed: 1, maxRuns: 30 },
  property(objectGen(1), (schema) => {
    const prototype = Ajv.prototype as unknown as {
      compile: (this: Ajv, ...args: unknown[]) => unknown;
    };
    const original = prototype.compile;
    let compiles = 0;
    prototype.compile = function (this: Ajv, ...args: unknown[]) {
      compiles += 1;
      return original.apply(this, args);
    };
    try {
      for (let call = 0; call < 3; call += 1) {
        validateJsonSchemaSubset(JSON.parse(JSON.stringify(schema)), {});
        gate({ ...schema, type: "object" });
      }
    } finally {
      prototype.compile = original;
    }
    expect(compiles, "compiles for one schema text").toBeLessThanOrEqual(2);
  })
);
