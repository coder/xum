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
});
