import { describe, expect, test } from "bun:test";
import type { ToolInputJsonSchema } from "@/common/types/xumToolBridge";
import { parseToolArgs, toolHelpText, ToolArgsError } from "./toolInput";

const SCHEMA: ToolInputJsonSchema = {
  type: "object",
  properties: {
    task_id: { type: "string" },
    note: { anyOf: [{ type: "string" }, { type: "null" }], description: "From .nullish()." },
    limit: { type: "integer" },
    force: { type: "boolean" },
    tags: { type: "array", items: { type: "string" } },
    ids: { type: ["array", "null"], items: { type: "integer" } },
    options: { type: "object", properties: { depth: { type: "number" } } },
    value: {},
    output: { type: "string" },
  },
  required: ["task_id"],
};

function parse(args: string[], inputSchema: ToolInputJsonSchema = SCHEMA) {
  return parseToolArgs({ name: "t", description: "", inputSchema }, args);
}

function parseError(args: string[]): string {
  try {
    parse(args);
  } catch (error) {
    if (error instanceof ToolArgsError) return error.message;
    throw error;
  }
  throw new Error("expected a ToolArgsError");
}

describe("parseToolArgs", () => {
  test("reads each flag as its property's type, .nullish() unwrapped", () => {
    expect(
      parse([
        "--task_id",
        "t1",
        "--note=hi",
        "--limit",
        "3",
        "--tags",
        "a",
        "--tags",
        '["b","c"]',
        "--ids",
        "4",
        "--options",
        '{"depth":2}',
      ]).flags
    ).toEqual({
      task_id: "t1",
      note: "hi",
      limit: 3,
      tags: ["a", "b", "c"],
      ids: [4],
      options: { depth: 2 },
    });
  });

  test("booleans take --x, --no-x, --x=false and a following true/false", () => {
    expect(parse(["--force"]).flags).toEqual({ force: true });
    expect(parse(["--no-force"]).flags).toEqual({ force: false });
    expect(parse(["--force=false"]).flags).toEqual({ force: false });
    expect(parse(["--force", "false", "--limit", "1"]).flags).toEqual({ force: false, limit: 1 });
  });

  test("a value its flag's type cannot read goes on as text, for the bridge to name", () => {
    expect(parse(["--limit", "many"]).flags).toEqual({ limit: "many" });
    // An untyped property takes text that is not JSON as a string.
    expect(parse(["--value", "plain words"]).flags).toEqual({ value: "plain words" });
    expect(parseError(["--options", "{depth"])).toContain("--options takes JSON text");
  });

  test("kebab-case flags name snake_case properties", () => {
    expect(parse(["--task-id", "t2"]).flags).toEqual({ task_id: "t2" });
  });

  test("--json and --output are the CLI's: a property named output is set through --json", () => {
    expect(parse(["--json", "-", "--output", "json"])).toEqual({
      flags: {},
      json: { kind: "stdin" },
      output: "json",
    });
    expect(parse(["--json=@in.json"]).json).toEqual({ kind: "file", path: "in.json" });
    expect(toolHelpText({ name: "t", description: "", inputSchema: SCHEMA })).toContain(
      "Set through --json only: output."
    );
  });

  test("refuses unknown flags, bare words, repeated single values and missing values", () => {
    expect(parseError(["--colour", "red"])).toBe("unknown flag --colour");
    expect(parseError(["t1"])).toContain("unexpected argument");
    expect(parseError(["--task_id", "a", "--task_id", "b"])).toContain("given twice");
    expect(parseError(["--task_id"])).toBe("--task_id needs a value");
    expect(parseError(["--no-limit"])).toBe("unknown flag --no-limit");
  });

  test("a root union's branches give their properties as flags", () => {
    const union: ToolInputJsonSchema = {
      anyOf: [
        { type: "object", properties: { action: { const: "read" }, path: { type: "string" } } },
        { type: "object", properties: { action: { const: "list" }, depth: { type: "number" } } },
      ],
    };
    expect(parse(["--action", "list", "--depth", "2"], union).flags).toEqual({
      action: "list",
      depth: 2,
    });
  });
});
