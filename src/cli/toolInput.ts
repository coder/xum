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

export class ToolArgsError extends Error {}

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
  const types = Array.isArray(schema.type) ? schema.type.filter((type) => type !== "null") : [];
  return types.length === 1 ? { ...schema, type: types[0] } : schema;
}

function isStringEnum(schema: Schema): boolean {
  const values = Array.isArray(schema.enum) ? schema.enum : "const" in schema ? [schema.const] : [];
  return values.length > 0 && values.every((value) => typeof value === "string");
}

const SCALAR_TYPES: Readonly<Record<string, ScalarKind>> = {
  string: "string",
  boolean: "boolean",
  number: "number",
  integer: "number",
};

function scalarKind(schema: Schema): ScalarKind | undefined {
  const kind = typeof schema.type === "string" ? SCALAR_TYPES[schema.type] : undefined;
  return kind ?? (isStringEnum(schema) ? "string" : undefined);
}

function flagOf(name: string, property: Schema, required: boolean): Flag {
  const schema = withoutNull(property);
  const scalar = scalarKind(schema);
  if (scalar !== undefined) return { name, kind: scalar, required, schema };
  const itemKind = isSchema(schema.items) ? scalarKind(withoutNull(schema.items)) : undefined;
  if (schema.type === "array" && itemKind !== undefined) {
    return { name, kind: "list", itemKind, required, schema };
  }
  return { name, kind: "json", required, schema };
}

function requiredNames(node: Schema): unknown[] {
  return Array.isArray(node.required) ? (node.required as unknown[]) : [];
}

/** Top-level properties, those of root anyOf/oneOf/allOf branches included (zod unions). */
function flagsOf(schema: ToolInputJsonSchema): Flag[] {
  const required = new Set([
    ...requiredNames(schema),
    ...schemaList(schema.allOf).flatMap(requiredNames),
  ]);
  const branches = [schema.allOf, schema.anyOf, schema.oneOf].flatMap(schemaList);
  const flags = new Map<string, Flag>();
  for (const node of [schema, ...branches]) {
    const properties = isSchema(node.properties) ? Object.entries(node.properties) : [];
    for (const [name, property] of properties) {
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
  if (kind === "boolean" && (text === "true" || text === "false")) return text === "true";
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

function tryJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function jsonFlagValue(flag: Flag, text: string): unknown {
  const parsed = tryJson(text);
  if (parsed.ok) return parsed.value;
  if (acceptsString(flag.schema)) return text;
  throw new ToolArgsError(`--${flag.name} takes JSON text: ${parsed.error}`);
}

/** A list flag's values: one scalar, or several as a JSON array. */
function listValues(itemKind: ScalarKind, text: string): unknown[] {
  const parsed = text.trimStart().startsWith("[") ? tryJson(text) : undefined;
  return parsed?.ok === true && Array.isArray(parsed.value)
    ? (parsed.value as unknown[])
    : [scalarValue(itemKind, text)];
}

/** The arguments after the tool name, one `--key[=value]` at a time. */
class ArgReader {
  private index = 0;

  constructor(private readonly args: readonly string[]) {}

  hasNext(): boolean {
    return this.index < this.args.length;
  }

  /** The next flag's key, and its `=value` if it has one. */
  nextFlag(): { key: string; inline?: string } {
    const arg = this.args[this.index++];
    if (!arg.startsWith("--") || arg === "--") {
      throw new ToolArgsError(
        `unexpected argument ${JSON.stringify(arg)}; every value follows a --flag`
      );
    }
    const equals = arg.indexOf("=");
    return equals === -1
      ? { key: arg.slice(2) }
      : { key: arg.slice(2, equals), inline: arg.slice(equals + 1) };
  }

  /** The flag's value: its `=value`, else the next argument. */
  value(key: string, inline: string | undefined): string {
    if (inline !== undefined) return inline;
    if (!this.hasNext()) throw new ToolArgsError(`--${key} needs a value`);
    return this.args[this.index++];
  }

  /** `--x`, `--x=false`, or `--x false`: a following true/false belongs to the flag. */
  booleanValue(inline: string | undefined): unknown {
    if (inline !== undefined) return scalarValue("boolean", inline);
    const next = this.args[this.index];
    if (next !== "true" && next !== "false") return true;
    this.index += 1;
    return next === "true";
  }
}

function jsonSourceOf(text: string): JsonSource {
  if (text === "-") return { kind: "stdin" };
  return text.startsWith("@") ? { kind: "file", path: text.slice(1) } : { kind: "inline", text };
}

function setOnce(values: Record<string, unknown>, flag: Flag, value: unknown): void {
  if (Object.hasOwn(values, flag.name)) {
    throw new ToolArgsError(`--${flag.name} given twice; it takes one value`);
  }
  values[flag.name] = value;
}

/** The boolean flag a `--no-<name>` turns off, if `key` is one. */
function negatedFlag(
  flags: readonly Flag[],
  arg: { key: string; inline?: string }
): Flag | undefined {
  if (!arg.key.startsWith("no-") || arg.inline !== undefined) return undefined;
  const flag = lookupFlag(flags, arg.key.slice(3));
  return flag?.kind === "boolean" ? flag : undefined;
}

function appendValues(values: Record<string, unknown>, name: string, added: unknown[]): void {
  const previous = values[name];
  values[name] = [...(Array.isArray(previous) ? (previous as unknown[]) : []), ...added];
}

/** One property flag: `--name value`, `--no-name` for a boolean, repeated for a list. */
function readFlag(
  reader: ArgReader,
  flags: readonly Flag[],
  values: Record<string, unknown>,
  arg: { key: string; inline?: string }
): void {
  const negated = negatedFlag(flags, arg);
  if (negated !== undefined) return setOnce(values, negated, false);
  const flag = lookupFlag(flags, arg.key);
  if (flag === undefined) throw new ToolArgsError(`unknown flag --${arg.key}`);
  if (flag.kind === "boolean") return setOnce(values, flag, reader.booleanValue(arg.inline));
  const text = reader.value(arg.key, arg.inline);
  if (flag.kind === "list") return appendValues(values, flag.name, listValues(flag.itemKind, text));
  setOnce(
    values,
    flag,
    flag.kind === "json" ? jsonFlagValue(flag, text) : scalarValue(flag.kind, text)
  );
}

/**
 * Reads the arguments after the tool name. Flags override the `--json` object's top-level fields
 * (the caller merges them once it read the object).
 */
export function parseToolArgs(
  description: BridgedToolDescription,
  args: readonly string[]
): ParsedToolArgs {
  const flags = flagsOf(description.inputSchema).filter((flag) => !RESERVED.has(flag.name));
  const parsed: ParsedToolArgs = { flags: {}, output: "text" };
  const reader = new ArgReader(args);
  while (reader.hasNext()) {
    const arg = reader.nextFlag();
    if (arg.key === "json") {
      if (parsed.json !== undefined) throw new ToolArgsError("--json given twice");
      parsed.json = jsonSourceOf(reader.value(arg.key, arg.inline));
    } else if (arg.key === "output") {
      parsed.output = outputFormatOf(reader.value(arg.key, arg.inline));
    } else {
      readFlag(reader, flags, parsed.flags, arg);
    }
  }
  return parsed;
}

function outputFormatOf(format: string): ParsedToolArgs["output"] {
  if (format === "json" || format === "text") return format;
  throw new ToolArgsError(`--output takes json or text, not ${JSON.stringify(format)}`);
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

function limitsNote(schema: Schema): string[] {
  const limits = LIMIT_KEYWORDS.filter((keyword) => schema[keyword] !== undefined).map(
    (keyword) => `${keyword} ${JSON.stringify(schema[keyword])}`
  );
  return limits.length > 0 ? [`Limits: ${limits.join(", ")}.`] : [];
}

/** The description as a sentence, since the notes that follow are sentences. */
function descriptionNote(description: unknown): string[] {
  const text = typeof description === "string" ? description.trim() : "";
  if (text === "") return [];
  return [/[.!?:]$/.test(text) ? text : `${text}.`];
}

function enumNote(schema: Schema): string[] {
  return Array.isArray(schema.enum) ? [`One of: ${schema.enum.map(String).join(", ")}.`] : [];
}

function flagNotes(flag: Flag): string[] {
  const { description, default: fallback, ...shape } = flag.schema;
  const defaultNote = fallback !== undefined ? [`Default: ${JSON.stringify(fallback)}.`] : [];
  if (flag.kind === "json") {
    return [
      ...descriptionNote(description),
      ...defaultNote,
      `JSON Schema: ${JSON.stringify(shape)}`,
    ];
  }
  if (flag.kind === "list") {
    const items = isSchema(flag.schema.items) ? withoutNull(flag.schema.items) : {};
    return [
      ...descriptionNote(description),
      ...enumNote(items),
      "Repeat the flag for each value.",
      ...limitsNote(flag.schema),
      ...defaultNote,
    ];
  }
  return [
    ...descriptionNote(description),
    ...enumNote(flag.schema),
    ...limitsNote(flag.schema),
    ...defaultNote,
  ];
}

function flagLines(flags: readonly Flag[], inputSchema: ToolInputJsonSchema): string[] {
  if (flags.length > 0) {
    return [
      "Flags:",
      ...flags.map((flag) => {
        const usage = `  ${flagUsage(flag)}${flag.required ? " (required)" : ""}`;
        const notes = flagNotes(flag);
        return notes.length > 0 ? `${usage}  ${notes.join(" ")}` : usage;
      }),
    ];
  }
  const exotic = ["anyOf", "oneOf", "allOf", "$ref"].some((key) => key in inputSchema);
  return [
    exotic
      ? `Input (JSON Schema, pass it with --json): ${JSON.stringify(inputSchema)}`
      : "Flags: none.",
  ];
}

/** Help lines stay short: bash output stops or clips a line over 1024 bytes. */
const HELP_WIDTH = 120;

/** Breaks a line at spaces (or commas, in JSON) before HELP_WIDTH; flag lines continue indented. */
function wrapLine(line: string): string[] {
  const indent = line.startsWith("  --") ? "      " : (/^\s*/.exec(line)?.[0] ?? "");
  const json = line.includes('{"');
  const lines: string[] = [];
  let rest = line;
  while (rest.length > HELP_WIDTH) {
    const head = rest.slice(0, HELP_WIDTH);
    const space = head.lastIndexOf(" ");
    const comma = head.lastIndexOf(",") + 1;
    // JSON breaks after a comma, so no break lands inside a string.
    const at = json && comma > indent.length ? comma : space;
    const cut = at > indent.length ? at : HELP_WIDTH;
    lines.push(rest.slice(0, cut).trimEnd());
    rest = indent + rest.slice(cut).trimStart();
  }
  return [...lines, rest];
}

/** `xum tool <name> --help`: the flags first, then `--json` and the exit codes. */
export function toolHelpText(description: BridgedToolDescription): string {
  const all = flagsOf(description.inputSchema);
  const jsonOnly = all.filter((flag) => RESERVED.has(flag.name)).map((flag) => flag.name);
  const lines = [
    `Usage: xum tool ${description.name} [flags] [--json <object|-|@file>] [--output json]`,
    "",
    description.description.trim(),
    "",
    ...flagLines(
      all.filter((flag) => !RESERVED.has(flag.name)),
      description.inputSchema
    ),
    ...(jsonOnly.length > 0 ? [`  Set through --json only: ${jsonOnly.join(", ")}.`] : []),
    "",
    "  --json <object|-|@file>  The whole input as one JSON object: inline text, - for stdin, @path for a file. Flags override its top-level fields.",
    "  --output json  Print the whole result as JSON instead of the text the model sees.",
    "",
    "Exit status: 0 done; 1 the tool failed (its error is on stderr); 2 the input is wrong (the message names the field).",
  ];
  return `${lines
    .flatMap((line) => line.split("\n"))
    .flatMap(wrapLine)
    .join("\n")}\n`;
}
