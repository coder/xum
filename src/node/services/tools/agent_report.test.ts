import { describe, it, expect } from "bun:test";
import { safeValidateTypes } from "@ai-sdk/provider-utils";
import type { ToolExecutionOptions } from "ai";

import { createAgentReportTool } from "./agent_report";
import { TestTempDir, createTestToolConfig } from "./testHelpers";

const mockToolCallOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "test-call-id",
  messages: [],
  context: undefined,
};

describe("agent_report tool", () => {
  it("exposes workflow output schema directly in inline agent_report input", () => {
    using tempDir = new TestTempDir("test-agent-report-tool-schema");
    const outputSchema = {
      type: "object",
      required: ["claims"],
      properties: { claims: { type: "array", items: { type: "string" } } },
      additionalProperties: false,
    };
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: outputSchema,
    });

    const inputSchema = tool.inputSchema as { jsonSchema?: unknown };
    expect(inputSchema.jsonSchema).toEqual(outputSchema);
  });

  it("sanitizes provider-facing schema while preserving host validation", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-sanitized-schema");
    const outputSchema = {
      type: "object",
      required: ["code", "score"],
      properties: {
        code: { type: "string", pattern: "^[A-Z]+$", default: "ABC" },
        score: { type: "number", minimum: 1 },
        notes: { type: "string" },
      },
      additionalProperties: { type: "string" },
      allOf: [{ required: ["notes"] }],
    };
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: outputSchema,
    });

    expect(tool.inputSchema).toHaveProperty("jsonSchema");
    const inputSchema = tool.inputSchema as { jsonSchema?: typeof outputSchema };
    expect(inputSchema.jsonSchema?.properties.code).toHaveProperty("pattern", "^[A-Z]+$");
    expect(inputSchema.jsonSchema?.properties.code).not.toHaveProperty("default");
    expect(inputSchema.jsonSchema?.properties.score).toHaveProperty("minimum", 1);
    expect(inputSchema.jsonSchema).toHaveProperty("additionalProperties", false);
    expect(inputSchema.jsonSchema).toHaveProperty("required", ["code", "score", "notes"]);
    expect(inputSchema.jsonSchema?.properties.notes).toHaveProperty("type", "string");
    expect(inputSchema.jsonSchema).not.toHaveProperty("allOf");

    const result: unknown = await Promise.resolve(
      tool.execute!({ code: "lowercase", score: 0, notes: "present" }, mockToolCallOptions)
    );

    expect(result).toEqual({
      success: false,
      message: "Structured output failed schema validation.",
      errors: [
        { path: "$.code", message: 'must match pattern "^[A-Z]+$"' },
        { path: "$.score", message: "must be >= 1" },
      ],
    });
  });

  it("treats strict-provider nulls for optional workflow fields as omitted", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-optional-null-fields");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["code", "nested"],
        properties: {
          code: { type: "string" },
          notes: { type: "string" },
          nullableNote: { type: ["string", "null"] },
          nested: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              detail: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          code: "ABC",
          notes: null,
          nullableNote: null,
          nested: { id: "nested-1", detail: null },
        },
        mockToolCallOptions
      )
    );

    expect(result).toMatchObject({ success: true });
  });

  it("treats the strict null of an optional enum as omitted when the enum rejects null", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-optional-enum-null");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["code"],
        properties: {
          code: { type: "string" },
          // OpenAI's nullable example, yet the enum still rejects null.
          status: { type: ["string", "null"], enum: ["open", "done"] },
        },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ code: "ABC", status: null }, mockToolCallOptions)
    );

    expect(result).toMatchObject({ success: true });
  });

  it("keeps an omitted field named after an Object.prototype member absent", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-prototype-named-field");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["code"],
        properties: { code: { type: "string" }, constructor: { type: "string" } },
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ code: "ABC" }, mockToolCallOptions)
    );

    expect(result).toMatchObject({ success: true });
  });

  it("treats strict-provider nulls inside union branch fields as omitted", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-union-optional-null-fields");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["payload"],
        properties: {
          payload: {
            anyOf: [
              {
                type: "object",
                required: ["id"],
                properties: {
                  id: { type: "string" },
                  note: { type: "string" },
                },
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ payload: { id: "payload-1", note: null } }, mockToolCallOptions)
    );

    expect(result).toMatchObject({ success: true });
  });

  it("preserves nullable values required by a matching union branch", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-union-required-null-field");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["payload"],
        properties: {
          payload: {
            oneOf: [
              {
                type: "object",
                required: ["kind", "value"],
                properties: {
                  kind: { const: "nullable" },
                  value: { type: ["string", "null"] },
                },
                additionalProperties: false,
              },
              {
                type: "object",
                required: ["kind"],
                properties: {
                  kind: { const: "optional" },
                  value: { type: "string" },
                },
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      },
    });

    const nullableResult: unknown = await Promise.resolve(
      tool.execute!({ payload: { kind: "nullable", value: null } }, mockToolCallOptions)
    );
    const optionalResult: unknown = await Promise.resolve(
      tool.execute!({ payload: { kind: "optional", value: null } }, mockToolCallOptions)
    );

    expect(nullableResult).toMatchObject({ success: true });
    expect(optionalResult).toMatchObject({ success: true });
  });

  it("keeps a null that a true union branch accepts", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-true-union-branch");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        properties: {
          payload: { anyOf: [true, { properties: { note: { type: "string" } } }] },
        },
      },
    });

    // The validated input is what the call persists, and what the final report reads.
    const validated = await safeValidateTypes({
      value: { payload: { note: null } },
      schema: tool.inputSchema as never,
    });

    // `true` is the first branch that accepts the value, so its null is a value, not an omission.
    expect(validated).toMatchObject({ success: true, value: { payload: { note: null } } });
  });

  it("accepts schema-shaped workflow output without markdown wrapper", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-direct-structured");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["claims"],
        properties: { claims: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ claims: ["claim"] }, mockToolCallOptions)
    );

    expect(result).toMatchObject({ success: true });
  });

  it("returns validation failure without finalizing when structured output does not match workflow schema", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-structured-invalid");
    const baseConfig = createTestToolConfig(tempDir.path, {
      workspaceId: "task-workspace",
    });

    const tool = createAgentReportTool({
      ...baseConfig,
      workflowAgentOutputSchema: {
        type: "object",
        required: ["claims"],
        properties: { claims: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ claims: [1] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      success: false,
      message: "Structured output failed schema validation.",
      errors: [{ path: "$.claims[0]", message: "Expected string, got number" }],
    });
  });

  it("reports a null on a required name that only an allOf branch declares as sent", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-allof-required-null");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["code", "note"],
        properties: { code: { type: "string" } },
        allOf: [{ properties: { note: { type: "string" } } }],
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ code: "ABC", note: null }, mockToolCallOptions)
    );

    expect(result).toEqual({
      success: false,
      message: "Structured output failed schema validation.",
      errors: [{ path: "$.note", message: "Expected string, got null" }],
    });
  });

  it("reports a null on a required name that only an anyOf branch declares as sent", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-anyof-required-null");
    const tool = createAgentReportTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "task-workspace" }),
      workflowAgentOutputSchema: {
        type: "object",
        required: ["result"],
        properties: {
          result: {
            required: ["note"],
            anyOf: [{ type: "object", properties: { note: { type: "string" } } }],
          },
        },
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ result: { note: null } }, mockToolCallOptions)
    );

    expect(result).toEqual({
      success: false,
      message: "Structured output failed schema validation.",
      errors: [
        { path: "$.result.note", message: "Expected string, got null" },
        { path: "$.result", message: "must match a schema in anyOf" },
      ],
    });
  });

  it("returns success when structured output satisfies workflow schema", async () => {
    using tempDir = new TestTempDir("test-agent-report-tool-structured-ok");
    const baseConfig = createTestToolConfig(tempDir.path, {
      workspaceId: "task-workspace",
    });

    const tool = createAgentReportTool({
      ...baseConfig,
      workflowAgentOutputSchema: {
        type: "object",
        required: ["claims"],
        properties: { claims: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ claims: ["a"] }, mockToolCallOptions)
    );

    expect(result).toMatchObject({ success: true });
  });
});
