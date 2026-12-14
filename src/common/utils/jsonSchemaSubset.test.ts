import { describe, expect, spyOn, test } from "bun:test";
import Ajv from "ajv";
import { MAX_CACHED_SCHEMA_VALIDATORS } from "@/common/constants/jsonSchema";
import { validateJsonSchemaSubset, validateJsonSchemaSubsetSchema } from "./jsonSchemaSubset";

describe("validateJsonSchemaSubset", () => {
  test("validates schemas without requiring an example value", () => {
    expect(
      validateJsonSchemaSubsetSchema(
        {
          type: "object",
          required: ["summary"],
          properties: { summary: { type: "string" } },
          additionalProperties: false,
        },
        {}
      )
    ).toEqual({ success: true });

    expect(validateJsonSchemaSubsetSchema({ type: ["string", "null"] }, {})).toEqual({
      success: true,
    });
  });

  test("accepts nested objects that satisfy required properties and primitive types", () => {
    const result = validateJsonSchemaSubset(
      {
        type: "object",
        required: ["claims"],
        properties: {
          claims: {
            type: "array",
            items: {
              type: "object",
              required: ["text", "confidence"],
              properties: {
                text: { type: "string" },
                confidence: { type: "number" },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      { claims: [{ text: "Workflow runs are durable", confidence: 0.8 }] }
    );

    expect(result).toEqual({ success: true });
  });

  test("returns actionable paths for missing required properties and type errors", () => {
    const result = validateJsonSchemaSubset(
      {
        type: "object",
        required: ["summary", "sources"],
        properties: {
          summary: { type: "string" },
          sources: { type: "array", items: { type: "string" } },
        },
      },
      { sources: ["one", 2] }
    );

    expect(result).toEqual({
      success: false,
      errors: [
        { path: "$.summary", message: "Required property is missing" },
        { path: "$.sources[1]", message: "Expected string, got number" },
      ],
    });
  });

  test("supports richer JSON Schema keywords", () => {
    expect(validateJsonSchemaSubset({ type: "string", pattern: "^ok$" }, "ok")).toEqual({
      success: true,
    });

    expect(
      validateJsonSchemaSubset(
        {
          type: "object",
          required: ["kind", "value", "tags"],
          properties: {
            kind: { const: "answer" },
            value: {
              oneOf: [
                { type: "string", minLength: 3 },
                { type: "number", minimum: 10 },
              ],
            },
            tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } },
          },
        },
        { kind: "answer", value: "yes", tags: ["a"] }
      )
    ).toEqual({ success: true });
  });

  test("supports anyOf and allOf composition", () => {
    expect(
      validateJsonSchemaSubset(
        {
          type: "object",
          required: ["id", "label"],
          properties: {
            id: { anyOf: [{ type: "string", minLength: 2 }, { const: 0 }] },
            label: { allOf: [{ type: "string" }, { minLength: 3 }, { maxLength: 8 }] },
          },
        },
        { id: "ok", label: "valid" }
      )
    ).toEqual({ success: true });

    const result = validateJsonSchemaSubset(
      {
        type: "object",
        required: ["id", "label"],
        properties: {
          id: { anyOf: [{ type: "string", minLength: 2 }, { const: 0 }] },
          label: { allOf: [{ type: "string" }, { minLength: 3 }, { maxLength: 8 }] },
        },
      },
      { id: false, label: "xy" }
    );

    expect(result.success).toBe(false);
  });

  test("supports JSON Schema type unions", () => {
    expect(validateJsonSchemaSubset({ type: ["string", "null"] }, null)).toEqual({
      success: true,
    });

    expect(validateJsonSchemaSubset({ type: ["string", "null"] }, 42)).toEqual({
      success: false,
      errors: [{ path: "$", message: "Expected string or null, got number" }],
    });
  });

  test("accepts nulls that are included in nullable enums", () => {
    expect(
      validateJsonSchemaSubset({ type: ["string", "null"], enum: ["low", "high", null] }, null)
    ).toEqual({ success: true });
  });

  test("supports schema-valued additionalProperties", () => {
    expect(
      validateJsonSchemaSubset(
        { type: "object", additionalProperties: { type: "string" } },
        { extra: "ok" }
      )
    ).toEqual({ success: true });

    const result = validateJsonSchemaSubset(
      { type: "object", additionalProperties: { type: "string" } },
      { extra: 42 }
    );

    expect(result.success).toBe(false);
  });

  test("can require workflow tool schemas to be top-level objects", () => {
    expect(
      validateJsonSchemaSubsetSchema(
        { type: "object", properties: { summary: { type: "string" } } },
        {
          requireObjectSchema: true,
        }
      )
    ).toEqual({ success: true });

    expect(validateJsonSchemaSubsetSchema({}, { requireObjectSchema: true })).toEqual({
      success: false,
      errors: [
        {
          path: "$.type",
          message:
            "Workflow agent schemas must be object schemas; wrap scalar or array results in an object field",
        },
      ],
    });

    expect(
      validateJsonSchemaSubsetSchema({ type: "string" }, { requireObjectSchema: true })
    ).toEqual({
      success: false,
      errors: [
        {
          path: "$.type",
          message:
            "Workflow agent schemas must be object schemas; wrap scalar or array results in an object field",
        },
      ],
    });
  });

  test("rejects $ref and overly deep schemas", () => {
    expect(validateJsonSchemaSubsetSchema({ $ref: "#/defs/value" }, {})).toEqual({
      success: false,
      errors: [{ path: "$", message: "$ref is not supported in workflow schemas" }],
    });

    let schema: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 66; i += 1) {
      schema = { type: "object", properties: { nested: schema } };
    }

    const result = validateJsonSchemaSubsetSchema(schema, {});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors[0]?.message).toBe("Schema is too deeply nested");
    }
  });

  test("supports enum, integer, and additionalProperties false", () => {
    const result = validateJsonSchemaSubset(
      {
        type: "object",
        properties: {
          status: { enum: ["pass", "fail"] },
          count: { type: "integer" },
        },
        additionalProperties: false,
      },
      { status: "maybe", count: 1.5, extra: true }
    );

    expect(result).toEqual({
      success: false,
      errors: [
        { path: "$.status", message: "Expected one of: pass, fail" },
        { path: "$.count", message: "Expected integer, got number" },
        { path: "$.extra", message: "Additional property is not allowed" },
      ],
    });
  });

  const workflow = { requireObjectSchema: true };
  const verdict = (schema: unknown) => validateJsonSchemaSubsetSchema(schema, workflow).success;

  test("returns a verdict instead of throwing for a $schema it cannot load", () => {
    for (const $schema of [
      "https://json-schema.org/draft/2020-12/schema",
      "http://json-schema.org/draft-04/schema#",
      "not a schema",
    ]) {
      expect(verdict({ $schema, type: "object" })).toBe(false);
    }
    expect(verdict({ $schema: "http://json-schema.org/draft-07/schema#", type: "object" })).toBe(
      true
    );
  });

  test("gives the same verdict for a schema whose $id an earlier schema used", () => {
    const first = { $id: "result", type: "object", properties: { a: { type: "string" } } };
    const second = { $id: "result", type: "object", properties: { b: { type: "boolean" } } };
    expect([verdict(first), verdict(second), verdict(second)]).toEqual([true, true, true]);
  });

  test("rejects $ref only in schema positions", () => {
    expect(verdict({ type: "object", properties: { r: { not: { $ref: "#" } } } })).toBe(false);
    expect(verdict({ type: "object", properties: { $ref: { type: "string" } } })).toBe(true);
    expect(verdict({ type: "object", properties: { r: { const: { $ref: "x" } } } })).toBe(true);
  });

  test("reports what a strict workflow tool cannot send", () => {
    const branch = { properties: { c: { type: "string" } } };
    expect(verdict({ type: "object", anyOf: [{ type: "object" }] })).toBe(false);
    expect(
      verdict({ type: "object", properties: { b: { type: "string" } }, anyOf: [branch] })
    ).toBe(false);
    expect(verdict({ type: "object", dependentRequired: { a: ["b"] } })).toBe(false);
    // An object that requires a name it does not declare: strict mode forbids that key.
    const items = { allOf: [{ required: ["a"] }, { type: "object" }] };
    expect(verdict({ type: "object", properties: { r: { type: "array", items } } })).toBe(false);
    // So does a property-less branch, which constrains that same object.
    const object = {
      type: "object",
      properties: {},
      oneOf: [{ required: ["b"] }, { enum: [null] }],
    };
    expect(verdict({ type: "object", properties: { r: object } })).toBe(false);
  });

  test("reports a node that holds both anyOf and oneOf, with its path", () => {
    // The provider schema keeps one composition, so the model would see a looser schema.
    const value = { anyOf: [{ type: "string" }], oneOf: [{ type: "integer" }] };
    const result = validateJsonSchemaSubsetSchema(
      { type: "object", properties: { value } },
      workflow
    );
    expect(result.success ? [] : result.errors.map((error) => error.path)).toEqual([
      "$.properties.value",
    ]);
    expect(verdict({ type: "object", properties: { value: { anyOf: value.anyOf } } })).toBe(true);
    expect(verdict({ type: "object", properties: { value: { oneOf: value.oneOf } } })).toBe(true);
    // The MCP gate has no strict provider schema to keep, so it does not report the pair.
    expect(
      validateJsonSchemaSubsetSchema({ type: "object", properties: { value } }, {}).success
    ).toBe(true);
  });

  test("accepts required names declared through allOf or meant for the parent", () => {
    expect(
      verdict({
        type: "object",
        required: ["m"],
        allOf: [{ properties: { m: { type: "string" } } }],
      })
    ).toBe(true);
    // A property-less branch beside properties constrains the parent's own properties.
    expect(
      verdict({
        type: "object",
        properties: {
          r: {
            type: "object",
            properties: { b: { type: "string" } },
            anyOf: [{ type: "object", required: ["b"] }],
          },
        },
      })
    ).toBe(true);
    // `not` is not sent to the provider, so its required names constrain nothing there.
    expect(
      verdict({
        type: "object",
        properties: { r: { type: "string", not: { type: "object", required: ["x"] } } },
      })
    ).toBe(true);
  });

  test("applies OpenAI's size limits to workflow schemas", () => {
    let nested: Record<string, unknown> = {
      type: "object",
      properties: { leaf: { type: "string" } },
    };
    for (let level = 1; level < 11; level++) {
      nested = { type: "object", properties: { next: nested } };
    }
    expect(verdict(nested)).toBe(false);
    const enumValues = (count: number) => ({
      type: "object",
      properties: { e: { enum: Array.from({ length: count }, (_, i) => i) } },
    });
    expect(verdict(enumValues(1000))).toBe(true);
    expect(verdict(enumValues(1001))).toBe(false);
  });
});

describe("compiled validator cache", () => {
  // A model supplies task output schemas, so the validators compiled for distinct schemas must
  // not pile up: past the cap, the least recently used one is dropped from Ajv too.
  test("keeps the newest distinct schemas up to the cap and drops older ones from Ajv", () => {
    const compile = spyOn(Ajv.prototype, "compile");
    const removeSchema = spyOn(Ajv.prototype, "removeSchema");
    try {
      const marker = `cache-${Date.now()}`;
      const schemaFor = (index: number) => ({
        type: "object",
        properties: { [`${marker}-${index}`]: { type: "string" } },
      });
      const first = schemaFor(0);
      expect(validateJsonSchemaSubset(first, {}).success).toBe(true);
      for (let index = 1; index <= MAX_CACHED_SCHEMA_VALIDATORS; index++) {
        expect(validateJsonSchemaSubset(schemaFor(index), {}).success).toBe(true);
      }
      expect(removeSchema.mock.calls.at(-1)?.[0]).toBe(first);

      // The newest cap of schemas are still compiled; the dropped one compiles again and keeps
      // its verdict.
      const compiledBefore = compile.mock.calls.length;
      for (const index of [1, MAX_CACHED_SCHEMA_VALIDATORS]) {
        expect(validateJsonSchemaSubset(schemaFor(index), {}).success).toBe(true);
      }
      expect(compile.mock.calls.length).toBe(compiledBefore);
      expect(validateJsonSchemaSubset(schemaFor(0), { [`${marker}-0`]: 1 }).success).toBe(false);
      expect(compile.mock.calls.length).toBe(compiledBefore + 1);
    } finally {
      compile.mockRestore();
      removeSchema.mockRestore();
    }
  });
});
