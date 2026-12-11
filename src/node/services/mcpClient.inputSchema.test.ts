import { describe, expect, it } from "bun:test";
import Ajv from "ajv";

import { declaredToolInputSchema } from "./mcpClient";

const ajv = new Ajv({ strict: false });
const accepts = (schema: unknown, value: unknown): boolean => ajv.validate(schema as object, value);

describe("declaredToolInputSchema", () => {
  it("forbids undeclared arguments when the server sends no additionalProperties", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      properties: { a: { type: "string" } },
    });

    expect(accepts(schema, { a: "x" })).toBe(true);
    expect(accepts(schema, { a: "x", b: 1 })).toBe(false);
  });

  it("keeps a server-declared additionalProperties for map-style arguments", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      additionalProperties: { type: "string" },
    });

    expect(accepts(schema, { HOME: "/root" })).toBe(true);
    expect(accepts(schema, { HOME: 1 })).toBe(false);
  });

  it("accepts the keys an allOf branch declares (zod's .and())", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ properties: { b: { type: "string" } }, required: ["b"] }],
    });

    expect(accepts(schema, { a: "x", b: "y" })).toBe(true);
  });

  it.each([
    [
      "a root anyOf branch (a zod discriminated union)",
      {
        anyOf: [
          { properties: { kind: { const: "a" }, a: { type: "string" } }, required: ["kind", "a"] },
          { properties: { kind: { const: "b" } }, required: ["kind"] },
        ],
      },
      { kind: "a", a: "x" },
    ],
    [
      "a nested anyOf in a root oneOf branch",
      { oneOf: [{ anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }] }] },
      { a: "x" },
    ],
    [
      "a nested anyOf in a root allOf branch",
      { allOf: [{ anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }] }] },
      { a: "x" },
    ],
  ])("accepts the keys %s declares", (_name, composition, value) => {
    const schema = declaredToolInputSchema({ type: "object", ...composition });

    expect(accepts(schema, value)).toBe(true);
  });

  it.each([
    ["requires", { anyOf: [{ required: ["b"] }] }, { b: 1 }],
    ["pins with a const", { anyOf: [{ const: { b: 1 } }] }, { b: 1 }],
  ])(
    "accepts a key the root does not declare when a root branch %s it",
    (_how, composition, value) => {
      const schema = declaredToolInputSchema({ type: "object", properties: {}, ...composition });

      expect(accepts(schema, value)).toBe(true);
    }
  );
});
