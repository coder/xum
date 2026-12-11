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
    attach: { type: "boolean" },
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
    expect(parse(["--value", "plain words"]).flags).toEqual({ value: "plain words" });
    expect(parseError(["--options", "{depth"])).toContain("--options takes JSON text");
  });

  test("--help and -h ask for help only in a flag's place, not as a flag's value", () => {
    expect(parse(["--note", "x", "-h"]).help).toBe(true);
    expect(parse(["--help"]).help).toBe(true);
    expect(parse(["--note", "--help", "--tags", "-h"])).toMatchObject({
      help: false,
      flags: { note: "--help", tags: ["-h"] },
    });
  });

  test("kebab-case flags name snake_case and camelCase properties", () => {
    expect(parse(["--task-id", "t2"]).flags).toEqual({ task_id: "t2" });
    const camel: ToolInputJsonSchema = {
      type: "object",
      properties: { goalId: { type: "string" } },
    };
    expect(parse(["--goal-id", "g1"], camel).flags).toEqual({ goalId: "g1" });
    expect(parse(["--goalId", "g2"], camel).flags).toEqual({ goalId: "g2" });
  });

  test("--json, --output and --no-attach are the CLI's: properties of their names are set through --json", () => {
    expect(parse(["--json", "-", "--output", "json"])).toEqual({
      flags: {},
      json: { kind: "stdin" },
      output: "json",
      help: false,
      attach: true,
    });
    expect(parse(["--json=@in.json"]).json).toEqual({ kind: "file", path: "in.json" });
    expect(parse(["--no-attach"])).toMatchObject({ flags: {}, attach: false });
    expect(parseError(["--attach"])).toBe("unknown flag --attach");
    expect(toolHelpText({ name: "t", description: "", inputSchema: SCHEMA })).toContain(
      "Set through --json only: output, attach."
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

describe("toolHelpText", () => {
  test("keeps every line short enough for bash output, and JSON whole when its lines are joined", () => {
    const items = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [`field_${index}`, { type: "string" }])
      ),
    };
    const help = toolHelpText({
      name: "big",
      description: "word ".repeat(400).trim(),
      inputSchema: { type: "object", properties: { rows: { type: "array", items } } },
    });
    const lines = help.split("\n");
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(120);
    const start = lines.findIndex((line) => line.startsWith("  --rows <JSON>"));
    const end = lines.findIndex((line, index) => index > start && !line.startsWith("      "));
    const joined = lines
      .slice(start, end)
      .map((line) => line.trim())
      .join("");
    expect(JSON.parse(joined.slice(joined.indexOf("{")))).toEqual({ type: "array", items });
  });
});
