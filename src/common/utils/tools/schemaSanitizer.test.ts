/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import Ajv from "ajv";
import {
  makeNullable,
  sanitizeJsonSchemaForOpenAI,
  sanitizeToolSchemaForOpenAI,
  sanitizeMCPToolsForOpenAI,
  sanitizeWorkflowAgentReportSchemaForOpenAI,
  schemaAcceptsNull,
} from "./schemaSanitizer";
import type { Tool } from "ai";

const ajv = new Ajv({ strict: false });
const accepts = (schema: unknown, value: unknown): boolean => ajv.validate(schema as object, value);

// Test helper to access tool parameters
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getParams(tool: Tool): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (tool as any).parameters;
}

// Test helper to access tool inputSchema (MCP tools)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getInputSchema(tool: Tool): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inputSchema = (tool as any).inputSchema;
  // inputSchema has a jsonSchema getter
  return inputSchema?.jsonSchema;
}

describe("schemaSanitizer", () => {
  describe("sanitizeToolSchemaForOpenAI", () => {
    it("should strip minLength from string properties", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1 },
          },
          required: ["content"],
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.properties.content).toEqual({ type: "string" });
      expect(params.properties.content.minLength).toBeUndefined();
    });

    it("strips unsupported keywords and keeps the ones OpenAI supports", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 100, pattern: "^[a-z]+$" },
            age: { type: "number", minimum: 0, maximum: 150, default: 25 },
          },
          required: ["name", "age"],
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.properties.name).toEqual({ type: "string", pattern: "^[a-z]+$" });
      expect(params.properties.age).toEqual({ type: "number", minimum: 0, maximum: 150 });
    });

    it("should handle nested objects", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            user: {
              type: "object",
              properties: {
                email: { type: "string", format: "email", minLength: 5 },
              },
              required: ["email"],
            },
          },
          required: ["user"],
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.properties.user.properties.email).toEqual({ type: "string", format: "email" });
    });

    it("should handle array items", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            tags: {
              type: "array",
              items: { type: "string", minLength: 1 },
              minItems: 1,
              maxItems: 10,
            },
          },
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.properties.tags.items).toEqual({ type: "string" });
      expect(params.properties.tags.minItems).toBe(1);
      expect(params.properties.tags.maxItems).toBe(10);
    });

    it("strips inside anyOf branches but leaves oneOf branches as written", () => {
      // Stripping inside oneOf can narrow it: branches that differ only by a dropped bound
      // become equal, and a oneOf of equal branches accepts nothing.
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            either: {
              anyOf: [
                { type: "string", minLength: 1 },
                { type: "number", minimum: 0 },
              ],
            },
            exactlyOne: {
              oneOf: [
                { type: "string", maxLength: 3 },
                { type: "string", minLength: 4 },
              ],
            },
          },
          required: ["either", "exactlyOne"],
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.properties.either.anyOf).toEqual([
        { type: "string" },
        { type: "number", minimum: 0 },
      ]);
      expect(params.properties.exactlyOne.oneOf).toEqual([
        { type: "string", maxLength: 3 },
        { type: "string", minLength: 4 },
      ]);
    });

    it("should preserve required and type properties", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1 },
          },
          required: ["content"],
        },
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(sanitized);

      expect(params.type).toBe("object");
      expect(params.required).toEqual(["content"]);
    });

    it("widens optional properties to nullable so strict mode can omit them", () => {
      // Linear-style: statusUpdateType is an optional enum. Without a null
      // option, OpenAI strict mode forces the model to invent a member.
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            statusUpdateType: { type: "string", enum: ["onTrack", "atRisk", "offTrack"] },
            priority: { type: "integer", description: "1-4" },
            assignee: { type: ["string", "null"] },
            labels: {
              type: "array",
              items: {
                type: "object",
                properties: { name: { type: "string" }, color: { type: "string" } },
                required: ["name"],
              },
            },
            project: {
              type: "object",
              properties: { id: { type: "string" }, slug: { type: "string" } },
              required: ["id"],
            },
            filter: {
              anyOf: [{ type: "string" }, { type: "number" }],
            },
            either: {
              anyOf: [
                { type: "object", properties: { a: { type: "string" } } },
                { type: "string" },
              ],
            },
          },
          required: ["title"],
        },
      } as unknown as Tool;

      const params = getParams(sanitizeToolSchemaForOpenAI(tool));

      expect(params.required).toEqual(["title"]);
      expect(params.properties.title).toEqual({ type: "string" });
      expect(params.properties.statusUpdateType).toEqual({
        type: ["string", "null"],
        enum: ["onTrack", "atRisk", "offTrack", null],
      });
      expect(params.properties.priority).toEqual({ type: ["integer", "null"], description: "1-4" });
      // Already nullable: unchanged, no duplicate "null".
      expect(params.properties.assignee).toEqual({ type: ["string", "null"] });
      // Nested object properties and array item properties get the same treatment.
      expect(params.properties.labels.items.properties).toEqual({
        name: { type: "string" },
        color: { type: ["string", "null"] },
      });
      expect(params.properties.project.properties).toEqual({
        id: { type: "string" },
        slug: { type: ["string", "null"] },
      });
      expect(params.properties.filter).toEqual({
        anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }],
      });
      // Properties inside composition branches are left alone: the argument
      // strip could not tell which branch the model chose.
      expect(params.properties.either.anyOf[0].properties.a).toEqual({ type: "string" });
    });

    it("treats properties required via allOf as required when widening", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          allOf: [{ required: ["a"] }],
        },
      } as unknown as Tool;

      const params = getParams(sanitizeToolSchemaForOpenAI(tool));

      expect(params.properties.a).toEqual({ type: "string" });
      expect(params.properties.b).toEqual({ type: ["string", "null"] });
    });

    it("should return tool as-is if no parameters", () => {
      const tool = {
        description: "Test tool",
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(tool);

      expect(sanitized).toEqual(tool);
    });

    it("should not mutate the original tool", () => {
      const tool = {
        description: "Test tool",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1 },
          },
        },
      } as unknown as Tool;

      sanitizeToolSchemaForOpenAI(tool);
      const params = getParams(tool);

      // Original should still have minLength
      expect(params.properties.content.minLength).toBe(1);
    });

    it("should sanitize MCP tools with inputSchema", () => {
      // MCP tools use inputSchema with a jsonSchema getter instead of parameters
      const jsonSchema = {
        type: "object",
        properties: {
          content: { type: "string", minLength: 1, maxLength: 100 },
          count: { type: "number", minimum: 0, maximum: 10 },
        },
        required: ["content", "count"],
      };

      const mcpTool = {
        type: "dynamic",
        description: "MCP test tool",
        inputSchema: {
          // Simulate the jsonSchema getter that the MCP tool adapter creates
          get jsonSchema() {
            return jsonSchema;
          },
        },
        execute: () => Promise.resolve({}),
      } as unknown as Tool;

      const sanitized = sanitizeToolSchemaForOpenAI(mcpTool);
      const schema = getInputSchema(sanitized);

      // Unsupported keywords are stripped; OpenAI's supported bounds stay
      expect(schema.properties.content).toEqual({ type: "string" });
      expect(schema.properties.count).toEqual({ type: "number", minimum: 0, maximum: 10 });
      // Supported properties should be preserved
      expect(schema.type).toBe("object");
      expect(schema.required).toEqual(["content", "count"]);
    });

    it("should not mutate the original MCP tool inputSchema", () => {
      const jsonSchema = {
        type: "object",
        properties: {
          content: { type: "string", minLength: 1 },
        },
      };

      const mcpTool = {
        type: "dynamic",
        description: "MCP test tool",
        inputSchema: {
          get jsonSchema() {
            return jsonSchema;
          },
        },
        execute: () => Promise.resolve({}),
      } as unknown as Tool;

      sanitizeToolSchemaForOpenAI(mcpTool);

      // Original should still have minLength
      expect(jsonSchema.properties.content.minLength).toBe(1);
    });
  });

  describe("sanitizeWorkflowAgentReportSchemaForOpenAI", () => {
    it("preserves useful validation constraints while making objects OpenAI-strict", () => {
      const schema = {
        type: "object",
        required: ["code"],
        additionalProperties: { type: "string" },
        allOf: [
          {
            required: ["score", "summary"],
            properties: { summary: { type: "string", minLength: 1 } },
          },
        ],
        properties: {
          code: { type: "string", pattern: "^[A-Z]+$", default: "ABC" },
          score: { type: "number", minimum: 1, maximum: 5 },
          tags: {
            type: "array",
            minItems: 1,
            maxItems: 3,
            items: {
              oneOf: [
                { type: "string", minLength: 2 },
                { type: "number", minimum: 0 },
              ],
            },
          },
        },
      };

      const sanitized = sanitizeWorkflowAgentReportSchemaForOpenAI(schema);

      expect(sanitized).toEqual({
        type: "object",
        required: ["code", "score", "tags", "summary"],
        additionalProperties: false,
        properties: {
          code: { type: "string", pattern: "^[A-Z]+$" },
          score: { type: "number", minimum: 1, maximum: 5 },
          summary: { type: "string", minLength: 1 },
          tags: {
            type: ["array", "null"],
            minItems: 1,
            maxItems: 3,
            items: {
              anyOf: [
                { type: "string", minLength: 2 },
                { type: "number", minimum: 0 },
              ],
            },
          },
        },
      });
      expect(schema.properties.code.default).toBe("ABC");
    });
  });

  describe("sanitizeMCPToolsForOpenAI", () => {
    it("should sanitize all tools in a record", () => {
      const tools = {
        tool1: {
          description: "Tool 1",
          parameters: {
            type: "object",
            properties: {
              content: { type: "string", minLength: 1 },
            },
            required: ["content"],
          },
        },
        tool2: {
          description: "Tool 2",
          parameters: {
            type: "object",
            properties: {
              count: { type: "number", minimum: 0 },
            },
            required: ["count"],
          },
        },
      } as unknown as Record<string, Tool>;

      const sanitized = sanitizeMCPToolsForOpenAI(tools);

      expect(getParams(sanitized.tool1).properties.content).toEqual({
        type: "string",
      });
      expect(getParams(sanitized.tool2).properties.count).toEqual({
        type: "number",
        minimum: 0,
      });
    });
  });

  describe("schemaAcceptsNull and makeNullable", () => {
    const forms: unknown[] = [
      {},
      true,
      false,
      { type: "string" },
      { type: ["string", "null"], enum: ["a", "b"] },
      { type: "string", const: "a" },
      { const: null },
      { enum: [null] },
      { not: { type: "string" } },
      { allOf: [{ type: "string" }, { minLength: 1 }] },
      { anyOf: [{ type: "string" }, { type: "null" }] },
      { oneOf: [{}, { type: "null" }] },
      { oneOf: [{ type: "string" }, { type: "null" }] },
      { if: { type: "null" }, then: false },
      { if: { type: "string" }, else: { type: "number" } },
    ];

    it("reads null the way draft-07 validation does", () => {
      for (const schema of forms) {
        expect({ schema, acceptsNull: schemaAcceptsNull(schema) }).toEqual({
          schema,
          acceptsNull: accepts(schema, null),
        });
      }
    });

    it("widens every form to admit null and keeps the values it accepted", () => {
      for (const schema of forms) {
        const widened = makeNullable(schema);
        expect({ schema, acceptsNull: accepts(widened, null) }).toEqual({
          schema,
          acceptsNull: true,
        });
        for (const value of ["a", "", 1, true, {}, []]) {
          if (accepts(schema, value)) {
            expect({ schema, value, accepted: accepts(widened, value) }).toEqual({
              schema,
              value,
              accepted: true,
            });
          }
        }
      }
    });
  });

  describe("workflow strict schema", () => {
    it("leaves a property-less branch beside properties as written", () => {
      const sanitized = sanitizeWorkflowAgentReportSchemaForOpenAI({
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" } },
        anyOf: [{ required: ["a"] }, { type: "object", required: ["b"] }],
      });

      // Strict branches would forbid the parent's own properties a and b.
      expect(sanitized.anyOf).toEqual([{ required: ["a"] }, { type: "object", required: ["b"] }]);
      expect(accepts(sanitized, { a: "x", b: null })).toBe(true);
    });

    it("keeps a name the node requires non-nullable in the anyOf branch that declares it", () => {
      const sanitized = sanitizeWorkflowAgentReportSchemaForOpenAI({
        required: ["a"],
        anyOf: [{ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } }],
      });

      // A null on a is no omission (the host rejects it), so strict mode must not offer it.
      expect(sanitized.anyOf).toEqual([
        {
          type: "object",
          properties: { a: { type: "string" }, b: { type: ["string", "null"] } },
          additionalProperties: false,
          required: ["a", "b"],
        },
      ]);
      expect(accepts(sanitized, { a: null, b: null })).toBe(false);
    });

    it("makes type-list objects strict and drops object size bounds", () => {
      const sanitized = sanitizeWorkflowAgentReportSchemaForOpenAI({
        type: "object",
        properties: { meta: { type: ["object", "null"] } },
        required: ["meta"],
        minProperties: 1,
      });

      expect(sanitized).toEqual({
        type: "object",
        properties: {
          meta: { type: ["object", "null"], additionalProperties: false, required: [] },
        },
        required: ["meta"],
        additionalProperties: false,
      });
    });

    it("keeps a property's own schema when an allOf branch declares it again as true", () => {
      const sanitized = sanitizeWorkflowAgentReportSchemaForOpenAI({
        type: "object",
        properties: { count: { type: "number", minimum: 1 } },
        required: ["count"],
        allOf: [{ properties: { count: true } }],
      });

      expect((sanitized.properties as Record<string, unknown>).count).toEqual({
        type: "number",
        minimum: 1,
      });
    });

    it("merges an allOf property named __proto__ as an own key", () => {
      const schema = JSON.parse(
        '{"type":"object","allOf":[{"properties":{"__proto__":{"type":"string"}}}]}'
      ) as Record<string, unknown>;

      const properties = sanitizeWorkflowAgentReportSchemaForOpenAI(schema).properties as object;

      expect(Object.hasOwn(properties, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    });
  });

  it("drops propertyNames, which @ai-sdk/openai refuses unless it is a string schema", () => {
    const sanitized = sanitizeJsonSchemaForOpenAI({
      type: "object",
      properties: { labels: { type: "object", propertyNames: false } },
      propertyNames: { type: "integer" },
    });

    expect(JSON.stringify(sanitized)).not.toContain("propertyNames");
  });
});
