/**
 * `xum tool <name>` input from the command line, generated from the JSON Schema the bridge
 * describes: one flag per top-level property, and `--json` for the whole object. The bridge checks
 * the input; this only shapes it, so a value it cannot read as its flag's type goes on as text.
 */
import type { BridgedToolDescription, ToolInputJsonSchema } from "@/common/types/xumToolBridge";

type Schema = Record<string, unknown>;
type ScalarKind = "string" | "number" | "boolean";

/** A flag per top-level property. `list`: an array of scalars, one flag per value. */
type Flag = {
  name: string;
  required: boolean;
  /** The property's schema with `.nullish()`'s null branch removed. */
  schema: Schema;
} & ({ kind: ScalarKind | "json" } | { kind: "list"; itemKind: ScalarKind });

/** CLI options: a property with one of these names is set through `--json`. */
const RESERVED = new Set(["json", "output", "help"]);

export type JsonSource =
  | { kind: "inline"; text: string }
  | { kind: "stdin" }
  | { kind: "file"; path: string };

export interface ParsedToolArgs {
  flags: Record<string, unknown>;
  json?: JsonSource;
  output: "text" | "json";
}

function isSchema(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaList(value: unknown): Schema[] {
  return Array.isArray(value) ? value.filter(isSchema) : [];
}

/** `anyOf: [T, {type: "null"}]` and `type: [T, "null"]` (zod's `.nullish()`) read as T. */
function withoutNull(schema: Schema): Schema {
  const branches = schemaList(schema.anyOf ?? schema.oneOf);
  const nonNull = branches.filter((branch) => branch.type !== "null");
  if (branches.length > 0 && nonNull.length === 1) {
    const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = schema;
    return { ...nonNull[0], ...rest };
  }
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((type) => type !== "null");
    if (types.length === 1) return { ...schema, type: types[0] };
  }
  return schema;
}

function scalarKind(schema: Schema): ScalarKind | undefined {
  if (schema.type === "string" || schema.type === "boolean") return schema.type;
  if (schema.type === "number" || schema.type === "integer") return "number";
  const values = Array.isArray(schema.enum) ? schema.enum : "const" in schema ? [schema.const] : [];
  return values.length > 0 && values.every((value) => typeof value === "string")
    ? "string"
    : undefined;
}

function flagOf(name: string, property: Schema, required: boolean): Flag {
  const schema = withoutNull(property);
  const scalar = scalarKind(schema);
  if (scalar !== undefined) return { name, kind: scalar, required, schema };
  if (schema.type === "array" && isSchema(schema.items)) {
    const itemKind = scalarKind(withoutNull(schema.items));
    if (itemKind !== undefined) return { name, kind: "list", itemKind, required, schema };
  }
  return { name, kind: "json", required, schema };
}

/** Top-level properties, those of root anyOf/oneOf/allOf branches included (zod unions). */
function flagsOf(schema: ToolInputJsonSchema): Flag[] {
  const requiredOf = (node: Schema): unknown[] =>
    Array.isArray(node.required) ? (node.required as unknown[]) : [];
  const required = new Set([
    ...requiredOf(schema),
    ...schemaList(schema.allOf).flatMap(requiredOf),
  ]);
  const flags = new Map<string, Flag>();
  for (const node of [
    schema,
    ...schemaList(schema.allOf),
    ...schemaList(schema.anyOf),
    ...schemaList(schema.oneOf),
  ]) {
    if (!isSchema(node.properties)) continue;
    for (const [name, property] of Object.entries(node.properties)) {
      if (!flags.has(name) && isSchema(property)) {
        flags.set(name, flagOf(name, property, required.has(name)));
      }
    }
  }
  return [...flags.values()];
}

function lookupFlag(flags: readonly Flag[], key: string): Flag | undefined {
  return (
    flags.find((flag) => flag.name === key) ??
    flags.find((flag) => flag.name === key.replace(/-/g, "_"))
  );
}

function scalarValue(kind: ScalarKind, text: string): unknown {
  if (kind === "number") {
    const number = Number(text);
    return text.trim() !== "" && Number.isFinite(number) ? number : text;
  }
  if (kind === "boolean") return text === "true" ? true : text === "false" ? false : text;
  return text;
}

/** Whether a property may hold a plain string, so text that is not JSON passes as a string. */
function acceptsString(schema: Schema): boolean {
  if (schema.type === undefined && !("anyOf" in schema) && !("oneOf" in schema)) return true;
  if (schema.type === "string" || (Array.isArray(schema.type) && schema.type.includes("string"))) {
    return true;
  }
  return schemaList(schema.anyOf ?? schema.oneOf).some((branch) => acceptsString(branch));
}

export class ToolArgsError extends Error {}

/**
 * Reads the arguments after the tool name. Flags override the `--json` object's top-level fields
 * (the caller merges them once it read the object).
 */
export function parseToolArgs(
  description: BridgedToolDescription,
  args: readonly string[]
): ParsedToolArgs {
  const flags = flagsOf(description.inputSchema).filter((flag) => !RESERVED.has(flag.name));
  const values: Record<string, unknown> = {};
  let json: JsonSource | undefined;
  let output: ParsedToolArgs["output"] = "text";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--") || arg === "--") {
      throw new ToolArgsError(
        `unexpected argument ${JSON.stringify(arg)}; every value follows a --flag`
      );
    }
    const equals = arg.indexOf("=");
    const key = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      if (index >= args.length) throw new ToolArgsError(`--${key} needs a value`);
      return args[index];
    };

    if (key === "json") {
      if (json !== undefined) throw new ToolArgsError("--json given twice");
      const text = takeValue();
      json =
        text === "-"
          ? { kind: "stdin" }
          : text.startsWith("@")
            ? { kind: "file", path: text.slice(1) }
            : { kind: "inline", text };
      continue;
    }
    if (key === "output") {
      const format = takeValue();
      if (format !== "json" && format !== "text") {
        throw new ToolArgsError(`--output takes json or text, not ${JSON.stringify(format)}`);
      }
      output = format;
      continue;
    }

    const negated = key.startsWith("no-") ? lookupFlag(flags, key.slice(3)) : undefined;
    const flag = negated?.kind === "boolean" ? negated : lookupFlag(flags, key);
    if (flag === undefined) throw new ToolArgsError(`unknown flag --${key}`);
    if (flag.kind !== "list" && Object.hasOwn(values, flag.name)) {
      throw new ToolArgsError(`--${flag.name} given twice; it takes one value`);
    }
    if (flag === negated) {
      if (inline !== undefined) throw new ToolArgsError(`--${key} takes no value`);
      values[flag.name] = false;
      continue;
    }
    if (flag.kind === "boolean") {
      const next = inline ?? args[index + 1];
      if (inline === undefined && (next === "true" || next === "false")) index += 1;
      values[flag.name] = next === "true" || next === "false" ? next === "true" : (inline ?? true);
      continue;
    }
    const text = takeValue();
    values[flag.name] = flagValue(flag, text, values[flag.name]);
  }
  return { flags: values, ...(json !== undefined ? { json } : {}), output };
}

function flagValue(flag: Flag, text: string, previous: unknown): unknown {
  switch (flag.kind) {
    case "string":
    case "number":
    case "boolean":
      return scalarValue(flag.kind, text);
    case "list": {
      const list: unknown[] = Array.isArray(previous) ? previous : [];
      // A JSON array is several values at once.
      const parsed = text.trimStart().startsWith("[") ? tryJson(text).value : undefined;
      if (Array.isArray(parsed)) return [...list, ...(parsed as unknown[])];
      return [...list, scalarValue(flag.itemKind, text)];
    }
    case "json": {
      const parsed = tryJson(text);
      if (parsed.ok) return parsed.value;
      if (acceptsString(flag.schema)) return text;
      throw new ToolArgsError(`--${flag.name} takes JSON text: ${parsed.error}`);
    }
  }
}

function tryJson(
  text: string
): { ok: true; value: unknown } | { ok: false; error: string; value?: undefined } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The `--json` object, from its text. */
export function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = tryJson(text);
  if (!parsed.ok) throw new ToolArgsError(`--json is not JSON: ${parsed.error}`);
  if (!isSchema(parsed.value)) throw new ToolArgsError("--json must be one JSON object");
  return parsed.value;
}

function flagUsage(flag: Flag): string {
  switch (flag.kind) {
    case "boolean":
      return `--${flag.name}, --no-${flag.name}`;
    case "list":
      return `--${flag.name} <${flag.itemKind}>`;
    case "json":
      return `--${flag.name} <JSON>`;
    default:
      return `--${flag.name} <${flag.schema.type === "integer" ? "integer" : flag.kind}>`;
  }
}

/** Keywords a value must meet that the flag's type does not say. */
const LIMIT_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
] as const;

function limitsNote(schema: Schema): string | undefined {
  const limits = LIMIT_KEYWORDS.filter((keyword) => schema[keyword] !== undefined).map(
    (keyword) => `${keyword} ${JSON.stringify(schema[keyword])}`
  );
  return limits.length > 0 ? `Limits: ${limits.join(", ")}.` : undefined;
}

function flagNotes(flag: Flag): string[] {
  const { description, default: fallback, ...shape } = flag.schema;
  const text = typeof description === "string" ? description.trim() : "";
  // The notes that follow are sentences: end the description as one.
  const notes = text === "" ? [] : [/[.!?:]$/.test(text) ? text : `${text}.`];
  const values =
    flag.kind === "list" && isSchema(flag.schema.items)
      ? withoutNull(flag.schema.items).enum
      : flag.schema.enum;
  if (Array.isArray(values)) notes.push(`One of: ${values.map(String).join(", ")}.`);
  if (flag.kind === "list") notes.push("Repeat the flag for each value.");
  const limits = flag.kind === "json" ? undefined : limitsNote(flag.schema);
  if (limits !== undefined) notes.push(limits);
  if (fallback !== undefined) notes.push(`Default: ${JSON.stringify(fallback)}.`);
  if (flag.kind === "json") notes.push(`JSON Schema: ${JSON.stringify(shape)}`);
  return notes;
}

/** `xum tool <name> --help`: the flags first, then `--json` and the exit codes. */
export function toolHelpText(description: BridgedToolDescription): string {
  const all = flagsOf(description.inputSchema);
  const flags = all.filter((flag) => !RESERVED.has(flag.name));
  const jsonOnly = all.filter((flag) => RESERVED.has(flag.name)).map((flag) => flag.name);
  const lines = [
    `Usage: xum tool ${description.name} [flags] [--json <object|-|@file>] [--output json]`,
    "",
    description.description.trim(),
    "",
  ];
  if (flags.length > 0) {
    lines.push("Flags:");
    for (const flag of flags) {
      const usage = `  ${flagUsage(flag)}${flag.required ? " (required)" : ""}`;
      const notes = flagNotes(flag);
      lines.push(notes.length > 0 ? `${usage}  ${notes.join(" ")}` : usage);
    }
  } else if (["anyOf", "oneOf", "allOf", "$ref"].some((key) => key in description.inputSchema)) {
    lines.push(
      `Input (JSON Schema, pass it with --json): ${JSON.stringify(description.inputSchema)}`
    );
  } else {
    lines.push("Flags: none.");
  }
  if (jsonOnly.length > 0) {
    lines.push(`  Set through --json only: ${jsonOnly.join(", ")}.`);
  }
  lines.push(
    "",
    "  --json <object|-|@file>  The whole input as one JSON object: inline text, - for stdin, @path for a file. Flags override its top-level fields.",
    "  --output json  Print the whole result as JSON instead of the text the model sees.",
    "",
    "Exit status: 0 done; 1 the tool failed (its error is on stderr); 2 the input is wrong (the message names the field)."
  );
  return `${lines.join("\n")}\n`;
}
