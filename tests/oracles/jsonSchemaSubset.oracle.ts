/**
 * This oracle owns the promise that a JSON Schema Xum hands a provider keeps its meaning: every
 * value the original schema accepts can still be sent, what comes back is what was meant, and a
 * schema outside the supported subset is reported or degraded in a stated way. It owns the
 * workflow `agent_report` conversion and its host check, the MCP tool conversion and argument
 * strip, and the subset gate in `jsonSchemaSubset.ts`.
 *
 * ```ts
 * createAgentReportTool({ workflowAgentOutputSchema: S }).inputSchema.jsonSchema // → P
 * accepts(P, lift(v)) // → true for every v that S accepts: an omitted optional field is null
 * host(lift(v)) // → v, undeclared keys dropped
 * host(w).success // → accepts(S, lower(w)) for every w that P accepts, lower(w) within degrade(S)
 * sanitize(sanitize(S)) // → sanitize(S)
 * validateJsonSchemaSubsetSchema(S, { requireObjectSchema: true }) // → a result, never a throw
 * validateJsonSchemaSubset(T, w, { taskOutputSchema: true }) // → at most 64 validators kept alive
 * validateJsonSchemaSubset(T, w, { taskOutputSchema: true }).errors.length // → at most 1
 * ```
 *
 * OpenAI's strict mode makes every property required, so an optional field is written as a type
 * that also admits `null`. Is `{ type: ["string", "null"], enum: ["a", "b"] }` such a field? It is
 * OpenAI's own nullable example, yet under JSON Schema its enum still rejects `null`. So the
 * provider schema must widen the enum too, and the host, given the model's `null`, must read it as
 * "omitted", because the original schema rejects it. Where the original schema accepts `null`
 * (`{}`, `{ const: null }`), the `null` is a value and stays.
 *
 * Three parts make the behavior. The reference meaning: the set of JSON values a draft-07
 * validator accepts. Lift and lower: strict mode sends every declared property, so a value is
 * lifted by writing `null` for each omitted optional property and dropping keys that a strict
 * object no longer declares, and lowered by dropping that `null` wherever the original property
 * schema rejects it. The degrade table: the keywords each path may drop, as its sanitizer states.
 *
 * For every schema the gate accepts (workflow) or a server sends (MCP), and every value it
 * accepts, the provider schema accepts the lifted value ("sound"). For every value the provider
 * schema accepts, the host accepts it exactly when the original accepts its lowering, the tool
 * receives that lowering, and the degraded original accepts it ("faithful"). The host returns a
 * lifted value as it was, minus undeclared keys ("round trip"). Every object of a workflow
 * provider schema is strict, its root is a plain object, it holds no keyword OpenAI does not
 * support, and it keeps every one OpenAI does ("strict shape"). The MCP provider schema holds no
 * keyword the MCP sanitizer strips where it walks and no propertyNames, and its root has
 * properties and is closed unless the server opens it or it holds allOf, anyOf or oneOf ("MCP
 * shape"). On both paths an optional property that states a type or an enum is made nullable in
 * place, and only the rest is wrapped. A sanitized MCP tool leads back to the tool it was copied
 * from, through a second pass and an object spread ("unsanitized link"). The gate returns a
 * verdict for any JSON value, the same on every call, and reports `$ref` in a schema position, a
 * root composition, a node holding both anyOf and oneOf, a composition beside properties whose
 * branch declares properties, a strict object that requires a property it does not declare (itself
 * or through a property-less branch), a draft other than draft-07, the 2019 keywords and OpenAI's
 * size limits ("reported"). The host check compiles each schema text once per process, validates
 * the value's lowering, returns a result, and lists a rejection's errors by kind: missing required
 * property, enum, type, any other kind, additional property ("host check"). A model writes task
 * output schemas, so for every sequence of distinct ones the validators kept alive stay at most
 * 64: no Ajv instance compiles more of them, and the cache serves no more afterwards ("bounded
 * validators"); an Ajv instance keeps what it compiled for its life. Both sanitizers are
 * idempotent and deterministic ("idempotent"). No owned
 * function throws on a JSON value, the installed OpenAI SDK builds a request from every MCP
 * provider schema, and an MCP tool takes any JSON value as arguments ("no throw").
 *
 * The model is a fresh draft-07 Ajv from node_modules, never the gate's own, plus lift, lower
 * and the degrade table, written from the documented rules alone. The histories are generated
 * object schemas (constrained scalars, nullable forms, enum and const, objects with required
 * subsets and every kind of additionalProperties, arrays, compositions, not, if/then, allOf
 * merges, minProperties, prototype-named properties) with values drawn from the schema and kept
 * when the reference accepts them, and gate inputs that put `$ref`, `$schema`, the 2019 keywords
 * and the size limits at their boundaries, and sequences of distinct task schemas past the bound.
 * The drivers build the real `agent_report` tool and the
 * MCP pipeline as `mcpClient` wires it, and record the provider schema, each host verdict and
 * value, and what the MCP server receives.
 *
 * Limits: `format` is not validated on either side. The grammar writes no `$ref`, `definitions` or
 * `$defs`; raw histories hold one of each. A value inside a composition is matched to the first
 * branch that validates. Decided limits, each in its law: on the MCP path an object-level oneOf or
 * anyOf is not lifted, and the `""` and null drops may break its branches; a property-less branch
 * beside properties stays as written; the host does not validate a field named `__proto__`; a value
 * that S accepts only through undeclared keys, or whose lowering two oneOf branches accept or
 * breaks an allOf branch's key rules, is outside the round trip; a value with an own `valueOf` or
 * `toString` key that const, enum or uniqueItems compares is outside the domain (coder/xum#8294); a
 * schema deeper than JSON.stringify can serialize is outside the domain; the gate's and the host's
 * error wording and paths, and the order within a kind, are not checked; an MCP tool without an
 * object inputSchema, which no MCP server can produce, is outside the domain, and so are an
 * inputSchema the MCP specification rules out (a properties that is not an object), MCP arguments
 * that are not an object, and a workflow schema the gate reports; a nullable form
 * that states neither a type nor an enum only has to admit null. A value that S accepts only
 * through keys lift drops is outside "sound" as well: S rejects it once they are gone, and a
 * closed object cannot carry them. So is, on the MCP path, a value that S rejects once every
 * propertyNames is gone: dropping one inside a oneOf, a not or an if can narrow the schema. On
 * the workflow path the degraded original lowers a value by its own branches: a keyword it drops
 * can keep a branch of S from matching. A value is outside "sound" and the round trip when a
 * property-less branch beside the properties rejects the null written for an omitted property:
 * the branch stays as written, and its additionalProperties rules the declared properties too.
 * A value with two items of a uniqueItems array that differ only by an omitted property and its
 * null is outside the round trip: an omission and a null look the same once every property is
 * sent. "sound" judges it, since the workflow provider schema drops uniqueItems.
 */

import fc from "fast-check";
import Ajv, { type ValidateFunction } from "ajv";
import { createOpenAI } from "@ai-sdk/openai";
import { safeValidateTypes } from "@ai-sdk/provider-utils";
import { dynamicTool, jsonSchema, type Tool } from "ai";
import { differs, oracleProperty, pass, violation, type Verdict } from "@tanstack/oracles";
import {
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
} from "@/common/utils/jsonSchemaSubset";
import {
  sanitizeJsonSchemaForOpenAI,
  sanitizeMCPToolsForOpenAI,
  sanitizeWorkflowAgentReportSchemaForOpenAI,
  unsanitizedTool,
} from "@/common/utils/tools/schemaSanitizer";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { createAgentReportTool } from "@/node/services/tools/agent_report";
import { findAgentReportArgsInParts } from "@/node/services/agentReportParts";
import { checkReportStructuredOutput } from "@/node/services/taskStructuredOutput";
import { declaredToolInputSchema } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";

// ---------------------------------------------------------------------------------------------
// Authorities.
// ---------------------------------------------------------------------------------------------

const OPENAI_STRICT =
  'OpenAI structured outputs, "Supported schemas": "`additionalProperties: false` must always be set in objects", "All fields must be `required`", "Root objects must not be `anyOf` and must be an object", "Some type-specific keywords are not yet supported" (allOf, not, dependentRequired, dependentSchemas, if, then, else) and "Supported properties" (pattern, format, multipleOf, maximum, exclusiveMaximum, minimum, exclusiveMinimum, minItems, maxItems); function calling, Strict mode: "You can denote optional fields by adding `null` as a `type` option".';
const DECISIONS =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06: the MCP path keeps the nine keywords OpenAI documents as supported; the gate reports a root anyOf/oneOf in workflow schemas and the sanitizer leaves alone a composition branch that declares no properties; an explicit null on an optional field is kept wherever the original schema accepts null; the gate admits draft-07 only and reports any other $schema and the 2019 keywords (dependentRequired, dependentSchemas, unevaluatedProperties, prefixItems), and minProperties/maxProperties are stripped from the workflow provider schema; the gate reports workflow schemas over 10 nesting levels, 5,000 properties or 1,000 enum values; $ref is rejected only in schema positions; the MCP sanitizer drops propertyNames.";
const DECIDED_0712 =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const DECIDED_0812 =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
const DECIDED_1012 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10";
const DECIDED_1112 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11";
const TOOL_SHAPE_LIMIT = `MCP tools are built as mcpClient.ts builds them: the MCP SDK's ToolSchema requires an inputSchema with type "object", and the single production caller, tools.ts, passes sanitizeMCPToolsForOpenAI only the tools mcpClient built. A tool with no object inputSchema.jsonSchema, a legacy parameters tool, and a declaredToolInputSchema call without an inputSchema are outside the domain (${DECIDED_0712}).`;
const MCP_SPEC =
  'MCP specification 2025-11-25 (schema.ts): Tool.inputSchema is "A JSON Schema object defining the expected parameters for the tool", with `properties?: { [key: string]: object }`, and CallToolRequestParams.arguments is `{ [key: string]: unknown }`';
// The MCP SDK's ToolSchema checks only `type: "object"`, so a server can still send either shape.
const MCP_SPEC_LIMIT = `An inputSchema the MCP specification rules out (a properties that is not an object) is outside the domain, and so are arguments that are not an object: what the server receives for them is not checked (${MCP_SPEC}; ${DECIDED_0812}).`;
const GATE_DOMAIN_LIMIT = `The host is promised only schemas the gate accepts: one with a properties map or a schema position that is an array is reported by the gate (the draft-07 meta-schema), and agent_report never builds a tool for it (${DECIDED_0812}).`;
const HOST_NULL =
  'workflowReportPayload.ts: "a `null` value for an optional non-nullable field means \\"the model omitted it\\""; mcpServerManager.ts sanitizeMCPToolArgs: "this null is our own artifact ... A null the schema does accept passes through" and "LLMs often fill optional parameters with \\"\\" instead of omitting them" (#2887).';
const SANITIZER_DOCS =
  'schemaSanitizer.ts: sanitizeJsonSchemaForOpenAI "unsupported keywords stripped, optional properties nullable"; makeNullable "Widen a schema so it also admits `null` ... otherwise strict-mode validation still rejects the null"; sanitizeWorkflowAgentReportSchemaForOpenAI "removes unsupported composition/annotation keys and makes object schemas strict"; mcpClient.ts: an absent additionalProperties defaults to false at the root.';

// ---------------------------------------------------------------------------------------------
// The reference meaning: a fresh draft-07 Ajv, never the gate's own. `addUsedSchema: false` keeps
// a schema's `$id` out of the instance, so one history cannot change another's verdict; the cache
// is keyed by the schema's text and holds no other state. Ajv departs from what a JSON value
// means in three places, so the reference undoes them. `ownProperties` makes an absent
// `constructor` absent (by default Ajv reads `data.constructor`, Object's own function). A key
// named `__proto__`, `valueOf` or `toString` is renamed on both sides before Ajv sees it: Ajv
// drops `__proto__` from `properties` as a prototype-pollution guard, while OpenAI and an MCP
// server read it as any other name, and Ajv's deep equality (const, enum, uniqueItems) calls an
// own `valueOf` or `toString` as a method. `allErrors` only changes how Ajv builds its code:
// without it, 5,000 properties overflow the stack while compiling.
// ---------------------------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = Record<string, Json>;

const reference = new Ajv({
  strict: false,
  allErrors: true,
  ownProperties: true,
  validateSchema: false,
  addUsedSchema: false,
  validateFormats: false,
  logger: false,
});
const referenceCache = new Map<string, ValidateFunction | null>();

const RENAMED = new Map([
  ["__proto__", "\u0000proto"],
  ["valueOf", "\u0000valueOf"],
  ["toString", "\u0000toString"],
]);
const RENAMED_TEXT = new RegExp([...RENAMED.keys()].map((name) => `"${name}"`).join("|"), "u");

/** `value` with every renamed key, and every renamed name a `required` list holds, replaced. */
function renamed(value: unknown, key?: string): unknown {
  if (Array.isArray(value))
    return value.map((item) =>
      key === "required" && typeof item === "string" ? (RENAMED.get(item) ?? item) : renamed(item)
    );
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [RENAMED.get(name) ?? name, renamed(inner, name)])
  );
}
const plain = (value: unknown): unknown =>
  RENAMED_TEXT.test(JSON.stringify(value) ?? "") ? renamed(value) : value;

function compiled(schema: unknown): ValidateFunction | null {
  const key = JSON.stringify(schema);
  if (!referenceCache.has(key)) {
    let validate: ValidateFunction | null = null;
    try {
      validate = reference.compile(plain(schema) as object | boolean);
    } catch {
      validate = null;
    }
    referenceCache.set(key, validate);
  }
  return referenceCache.get(key) ?? null;
}

/** Whether draft-07 JSON Schema accepts `value`; a schema that does not compile accepts nothing. */
function accepts(schema: unknown, value: unknown): boolean {
  return compiled(schema)?.(plain(value)) === true;
}

/** The keyword and message of each error draft-07 JSON Schema finds in `value`. */
function referenceErrors(schema: unknown, value: unknown): { keyword: string; message: string }[] {
  const validate = compiled(schema);
  if (validate === null || validate(plain(value)) === true) return [];
  return (validate.errors ?? []).map((error) => ({
    keyword: error.keyword,
    message: error.message ?? "",
  }));
}

const acceptsNull = (schema: unknown): boolean => accepts(schema, null);

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.hasOwn(value, key);
/** An object with these own entries; `Object.fromEntries` keeps a `__proto__` key as data. */
const objectOf = (entries: Iterable<readonly [string, Json]>): JsonObject =>
  Object.fromEntries(entries) as JsonObject;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Key-order-independent text of a JSON value. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

/** The driver's text of a value production returned: functions and `undefined` stay visible. */
const UNDEFINED_TEXT = "[undefined]";
const encode = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "function"
      ? `[function ${(inner as { name?: string }).name ?? ""}]`
      : inner === undefined
        ? UNDEFINED_TEXT
        : inner
  ) ?? UNDEFINED_TEXT;
const decode = (text: string): unknown => JSON.parse(text) as unknown;

// ---------------------------------------------------------------------------------------------
// The schema grammar: a tree of table indexes that `schemaOf` turns into JSON Schema. Each table
// row names a shape the probes found at a boundary, so a constructed history picks it by name.
// ---------------------------------------------------------------------------------------------

/** Scalar and leaf subschemas: constraints, OpenAI's nine keywords, annotations, data keywords. */
const LEAVES: readonly { name: string; schema: Json }[] = [
  { name: "string", schema: { type: "string" } },
  { name: "string with minLength", schema: { type: "string", minLength: 1 } },
  { name: "string with maxLength", schema: { type: "string", maxLength: 3 } },
  { name: "string with pattern", schema: { type: "string", pattern: "^a" } },
  { name: "string with format", schema: { type: "string", format: "date" } },
  { name: "string enum", schema: { type: "string", enum: ["a", "b"] } },
  { name: "bounded number", schema: { type: "number", minimum: -2, maximum: 5 } },
  { name: "number under an exclusive bound", schema: { type: "number", exclusiveMaximum: 3 } },
  { name: "positive integer", schema: { type: "integer", exclusiveMinimum: 0 } },
  { name: "even integer", schema: { type: "integer", multipleOf: 2 } },
  { name: "boolean", schema: { type: "boolean" } },
  { name: "null", schema: { type: "null" } },
  { name: "string or number", schema: { type: ["string", "number"] } },
  { name: "const string", schema: { const: "a" } },
  { name: "const number", schema: { const: 1 } },
  { name: "const null", schema: { const: null } },
  // zod's `z.literal("fast").optional()`.
  { name: "optional literal", schema: { type: "string", const: "fast" } },
  { name: "mixed enum", schema: { enum: ["a", 1] } },
  { name: "enum with null", schema: { enum: ["a", null] } },
  { name: "null enum", schema: { enum: [null] } },
  { name: "any", schema: {} },
  {
    name: "annotated string",
    schema: { type: "string", description: "d", default: "z", examples: ["e"] },
  },
  {
    name: "deprecated number",
    schema: { type: "number", deprecated: true, readOnly: true, writeOnly: false },
  },
  { name: "true schema", schema: true },
  { name: "false schema", schema: false },
  { name: "free-form object", schema: { type: "object" } },
  { name: "nullable free-form object", schema: { type: ["object", "null"] } },
  { name: "map of strings", schema: { type: "object", additionalProperties: { type: "string" } } },
  { name: "propertyNames false", schema: { type: "object", propertyNames: false } },
  { name: "integer propertyNames", schema: { type: "object", propertyNames: { type: "integer" } } },
  {
    name: "propertyNames pattern",
    schema: { type: "object", propertyNames: { pattern: "^[a-z]+$" } },
  },
  {
    name: "bounded string array",
    schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
  },
  { name: "unique items", schema: { type: "array", uniqueItems: true } },
  // Keywords whose verdict alone decides whether null passes.
  { name: "not null", schema: { not: { type: "null" } } },
  { name: "if any, then string", schema: { if: {}, then: { type: "string" } } },
  { name: "if string, else number", schema: { if: { type: "string" }, else: { type: "number" } } },
  { name: "if string, then minLength", schema: { if: { type: "string" }, then: { minLength: 1 } } },
  // Data, not a subschema: no rewrite may touch the key.
  { name: "const object with a propertyNames key", schema: { const: { a: { propertyNames: 1 } } } },
  // Branches that only constrain the object their parent describes.
  { name: "requires a", schema: { required: ["a"] } },
  { name: "requires b", schema: { required: ["b"] } },
  // A node without properties that requires a name only its anyOf branch declares.
  {
    name: "requires a, which only its anyOf branch declares",
    schema: { required: ["a"], anyOf: [{ type: "object", properties: { a: { type: "string" } } }] },
  },
];
const leafNamed = (name: string): number => LEAVES.findIndex((leaf) => leaf.name === name);

/** The nullable forms a schema author writes, around a base subschema. */
const NULLABLE = [
  "type list",
  "anyOf with a null branch",
  "oneOf with a null branch",
  "enum with null",
  // OpenAI's own example: `type` admits null, the enum does not.
  "type list beside an enum without null",
  "enum with null beside a type without null",
  "anyOf null branch beside a type without null",
] as const;
type NullableForm = (typeof NULLABLE)[number];
const nullableNamed = (name: NullableForm): number => NULLABLE.indexOf(name);

/** Keywords no provider schema carries, and composition shapes that stripping can break. */
const GUARDS = [
  "not",
  "allOf annotation",
  "allOf constraint",
  "if then",
  "oneOf of bounds that stripping empties",
  "oneOf with an any branch",
  "oneOf with a not branch",
  "if string, else number or null",
  "anyOf beside oneOf",
] as const;
type Guard = (typeof GUARDS)[number];
const guardNamed = (name: Guard): number => GUARDS.indexOf(name);

/** Property names: ordinary ones, and Object.prototype members a careless `in` finds. */
const NAMES = [
  "a",
  "b",
  "c",
  "id",
  "kind",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
] as const;
const nameNamed = (name: (typeof NAMES)[number]): number => NAMES.indexOf(name);

const OBJECT_TYPES = ["object", "object or null", "untyped"] as const;
const EXTRAS = ["absent", "false", "true", "a schema"] as const;
const ARRAY_BOUNDS = ["none", "minItems", "maxItems", "uniqueItems", "tuple"] as const;
const UNION_KEYWORDS = ["anyOf", "oneOf", "allOf"] as const;
/** What the allOf branch declares beside `m`: a name the object declares too, or a false one. */
const ALL_OF_EXTRAS = [
  "nothing more",
  "the first property again, as true",
  "an optional property n that is false",
  "a property p that only the branch declares and the object requires",
] as const;

interface PropSpec {
  name: number;
  schema: Spec;
  required: boolean;
}
interface ObjectSpec {
  kind: "object";
  props: PropSpec[];
  type: number;
  extra: number;
  /** An allOf branch that declares and requires one more property, `m`. */
  allOf: boolean;
  /** An index into ALL_OF_EXTRAS: what else that branch declares. */
  allOfExtra: number;
  minProperties: boolean;
  /** Composition at the object level: branches beside the object's own properties. */
  union: { keyword: number; branches: Spec[] } | null;
}
type Spec =
  | { kind: "leaf"; form: number }
  | { kind: "nullable"; form: number; base: Spec }
  | { kind: "guard"; form: number; leaf: number }
  | { kind: "array"; items: Spec; bound: number }
  | { kind: "union"; keyword: number; branches: Spec[] }
  | ObjectSpec;

const depthIdentifier = fc.createDepthIdentifier();
const { object: objectArb } = fc.letrec<{ spec: Spec; object: ObjectSpec }>((tie) => ({
  spec: fc.oneof(
    { depthIdentifier, maxDepth: 3, depthSize: "small" },
    fc.record({ kind: fc.constant("leaf" as const), form: fc.nat({ max: LEAVES.length - 1 }) }),
    fc.record({
      kind: fc.constant("nullable" as const),
      form: fc.nat({ max: NULLABLE.length - 1 }),
      base: tie("spec"),
    }),
    fc.record({
      kind: fc.constant("guard" as const),
      form: fc.nat({ max: GUARDS.length - 1 }),
      leaf: fc.nat({ max: LEAVES.length - 1 }),
    }),
    fc.record({
      kind: fc.constant("array" as const),
      items: tie("spec"),
      bound: fc.nat({ max: ARRAY_BOUNDS.length - 1 }),
    }),
    fc.record({
      kind: fc.constant("union" as const),
      keyword: fc.nat({ max: UNION_KEYWORDS.length - 1 }),
      branches: fc.array(tie("spec"), { minLength: 1, maxLength: 3 }),
    }),
    tie("object")
  ),
  object: fc.record({
    kind: fc.constant("object" as const),
    props: fc.array(
      fc.record({
        name: fc.nat({ max: NAMES.length - 1 }),
        schema: tie("spec"),
        required: fc.boolean(),
      }),
      { maxLength: 4 }
    ),
    type: fc.nat({ max: OBJECT_TYPES.length - 1 }),
    extra: fc.nat({ max: EXTRAS.length - 1 }),
    allOf: fc.boolean(),
    allOfExtra: fc.nat({ max: ALL_OF_EXTRAS.length - 1 }),
    minProperties: fc.boolean(),
    // One object in five carries a composition: a workflow root with one is reported.
    union: fc.oneof(
      { weight: 4, arbitrary: fc.constant(null) },
      {
        weight: 1,
        arbitrary: fc.record({
          keyword: fc.nat({ max: 1 }),
          branches: fc.array(tie("spec"), { minLength: 1, maxLength: 2 }),
        }),
      }
    ),
  }),
}));

function nullableSchema(form: NullableForm, base: Json): Json {
  const record = isRecord(base) ? base : undefined;
  const type = typeof record?.type === "string" ? record.type : undefined;
  const values = Array.isArray(record?.enum) ? record.enum : undefined;
  switch (form) {
    case "type list":
      return type !== undefined && record !== undefined
        ? { ...record, type: [type, "null"] }
        : { anyOf: [base, { type: "null" }] };
    case "anyOf with a null branch":
      return { anyOf: [base, { type: "null" }] };
    case "oneOf with a null branch":
      return { oneOf: [base, { type: "null" }] };
    case "enum with null":
      return values !== undefined && record !== undefined
        ? {
            ...record,
            ...(type === undefined ? {} : { type: [type, "null"] }),
            enum: [...values, null],
          }
        : { anyOf: [base, { type: "null" }] };
    case "type list beside an enum without null":
      return type !== undefined && record !== undefined
        ? { ...record, type: [type, "null"], enum: values ?? ["a", "b"] }
        : base;
    case "enum with null beside a type without null":
      return type !== undefined && record !== undefined
        ? { ...record, enum: [...(values ?? ["a", "b"]), null] }
        : base;
    case "anyOf null branch beside a type without null":
      return type !== undefined && record !== undefined
        ? { ...record, anyOf: [{ type: "null" }, {}] }
        : base;
  }
}

function guardSchema(form: Guard, leaf: Json): Json {
  const base = isRecord(leaf) ? leaf : {};
  switch (form) {
    case "not":
      return { ...base, not: { const: "zz" } };
    case "allOf annotation":
      return { ...base, allOf: [{ description: "x" }] };
    case "allOf constraint":
      return base.type === "string"
        ? { ...base, allOf: [{ minLength: 2 }] }
        : base.type === "number" || base.type === "integer"
          ? { ...base, allOf: [{ maximum: 3 }] }
          : { allOf: [{ type: "string" }, { maxLength: 3 }] };
    case "if then":
      return { ...base, if: { type: "string" }, then: { minLength: 1 } };
    case "oneOf of bounds that stripping empties":
      return { type: "string", oneOf: [{ maxLength: 3 }, { pattern: "^z" }] };
    case "oneOf with an any branch":
      return { oneOf: [{}, { type: "string" }] };
    case "oneOf with a not branch":
      return { oneOf: [{ not: { type: "string" } }, { type: "string", minLength: 1 }] };
    case "if string, else number or null":
      return { if: { type: "string" }, then: { minLength: 1 }, else: { type: ["number", "null"] } };
    case "anyOf beside oneOf":
      // The oneOf admits values the anyOf rejects, so which composition P sends is visible.
      return {
        anyOf: [{ type: "string" }],
        oneOf: [{ type: "integer" }, { type: "string", maxLength: 3 }],
      };
  }
}

/** The JSON Schema a spec stands for, fresh on every call. */
function schemaOf(spec: Spec): Json {
  switch (spec.kind) {
    case "leaf":
      return copy(LEAVES[spec.form].schema);
    case "nullable":
      return nullableSchema(NULLABLE[spec.form], schemaOf(spec.base));
    case "guard":
      return guardSchema(GUARDS[spec.form], copy(LEAVES[spec.leaf].schema));
    case "array": {
      const items = schemaOf(spec.items);
      switch (ARRAY_BOUNDS[spec.bound]) {
        case "none":
          return { type: "array", items };
        case "minItems":
          return { type: "array", items, minItems: 1 };
        case "maxItems":
          return { type: "array", items, maxItems: 2 };
        case "uniqueItems":
          return { type: "array", items, uniqueItems: true };
        case "tuple":
          return { type: "array", items: [items, { type: "string" }] };
      }
      throw new Error("unreachable array bound");
    }
    case "union":
      return { [UNION_KEYWORDS[spec.keyword]]: spec.branches.map(schemaOf) };
    case "object":
      return objectSchemaOf(spec);
  }
}

function objectSchemaOf(spec: ObjectSpec): JsonObject {
  // A name declared twice keeps its first declaration: a properties map has one entry per name.
  const props = spec.props.filter(
    (prop, index) => spec.props.findIndex((other) => other.name === prop.name) === index
  );
  const schema: JsonObject = {};
  const type = OBJECT_TYPES[spec.type];
  if (type === "object") schema.type = "object";
  if (type === "object or null") schema.type = ["object", "null"];
  schema.properties = objectOf(props.map((prop) => [NAMES[prop.name], schemaOf(prop.schema)]));
  const required = props.filter((prop) => prop.required).map((prop) => NAMES[prop.name]);
  if (required.length > 0) schema.required = required;
  const extra = EXTRAS[spec.extra];
  if (extra === "false") schema.additionalProperties = false;
  if (extra === "true") schema.additionalProperties = true;
  if (extra === "a schema") schema.additionalProperties = { type: "string" };
  if (spec.allOf) {
    const declared: JsonObject = { m: { type: "string" } };
    const extra = ALL_OF_EXTRAS[spec.allOfExtra];
    if (extra === "the first property again, as true" && props.length > 0)
      declared[NAMES[props[0].name]] = true;
    if (extra === "an optional property n that is false") declared.n = false;
    if (extra === "a property p that only the branch declares and the object requires") {
      declared.p = { type: "string" };
      schema.required = [...(Array.isArray(schema.required) ? schema.required : []), "p"];
    }
    schema.allOf = [{ required: ["m"], properties: declared }];
  }
  if (spec.minProperties) schema.minProperties = 1;
  if (spec.union !== null)
    schema[UNION_KEYWORDS[spec.union.keyword]] = spec.union.branches.map(schemaOf);
  return schema;
}

// ---------------------------------------------------------------------------------------------
// Values: drawn from a schema by a seeded generator that tries to satisfy it, kept when the
// reference accepts them. The draw is part of the plan, so the model and driver share it.
// ---------------------------------------------------------------------------------------------

function random(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (low: number, high: number): number => low + Math.floor(next() * (high - low + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
    chance: (p: number): boolean => next() < p,
  };
}
type Random = ReturnType<typeof random>;

const JUNK: readonly Json[] = [null, true, false, 0, 3, -1, 1.5, "", "a", "zz", "abcd", [], {}];

/**
 * A value shaped by `schema`: `omit` is the chance to leave out an optional property, `nulls`
 * the chance to send null for any property, `junk` the chance of an unrelated value anywhere.
 */
function draw(
  r: Random,
  schema: unknown,
  odds: { omit: number; nulls: number; junk: number },
  depth = 0
): Json {
  if (depth > 6 || !isRecord(schema) || r.chance(odds.junk)) return r.pick(JUNK);
  if ("const" in schema && r.chance(0.9)) return copy(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && r.chance(0.9))
    return copy(r.pick(schema.enum));
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches) && branches.length > 0 && r.chance(0.85)) {
      const branch = r.pick(branches);
      const rest = objectOf(Object.entries(schema).filter(([key]) => key !== keyword));
      return draw(r, isRecord(branch) ? { ...rest, ...branch } : branch, odds, depth + 1);
    }
  }
  if (Array.isArray(schema.allOf) && r.chance(0.5)) {
    let merged: JsonObject = objectOf(Object.entries(schema).filter(([key]) => key !== "allOf"));
    for (const branch of schema.allOf)
      if (isRecord(branch))
        merged = {
          ...merged,
          ...branch,
          properties: {
            ...(isRecord(merged.properties) ? merged.properties : {}),
            ...(isRecord(branch.properties) ? branch.properties : {}),
          },
          required: [
            ...(Array.isArray(merged.required) ? merged.required : []),
            ...(Array.isArray(branch.required) ? branch.required : []),
          ],
        };
    return draw(r, merged, odds, depth + 1);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  let type = r.pick(types);
  if (typeof type !== "string")
    type = isRecord(schema.properties)
      ? "object"
      : schema.items !== undefined
        ? "array"
        : r.pick(["string", "number", "integer", "boolean", "null", "object", "array"]);
  switch (type) {
    case "null":
      return null;
    case "boolean":
      return r.chance(0.5);
    case "integer":
    case "number": {
      const low = typeof schema.minimum === "number" ? schema.minimum : -3;
      const high = typeof schema.maximum === "number" ? schema.maximum : low + 6;
      const whole = r.int(Math.ceil(low), Math.floor(high));
      if (type === "number" && r.chance(0.4)) return whole + 0.5;
      return schema.multipleOf === 2 && whole % 2 !== 0 ? whole + 1 : whole;
    }
    case "string": {
      if (schema.format === "date") return "2026-01-02";
      if (typeof schema.pattern === "string") return r.pick(["a", "abc", "b", "zz", "zzzz"]);
      const low = typeof schema.minLength === "number" ? schema.minLength : 0;
      const high = typeof schema.maxLength === "number" ? schema.maxLength : 4;
      return "abcdefgh".slice(0, r.int(low, Math.max(low, high)));
    }
    case "array": {
      const low = typeof schema.minItems === "number" ? schema.minItems : 0;
      const high = typeof schema.maxItems === "number" ? schema.maxItems : 3;
      const items = schema.items;
      return Array.from({ length: r.int(low, Math.max(low, high)) }, (_, index) =>
        draw(r, Array.isArray(items) ? items[index] : items, odds, depth + 1)
      );
    }
    default: {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const entries: [string, Json][] = [];
      for (const [name, propSchema] of Object.entries(properties)) {
        if (!required.has(name) && r.chance(odds.omit)) continue;
        entries.push([name, r.chance(odds.nulls) ? null : draw(r, propSchema, odds, depth + 1)]);
      }
      for (const name of required)
        if (typeof name === "string" && !entries.some(([key]) => key === name))
          entries.push([name, r.pick(JUNK)]);
      if (r.chance(0.1)) {
        // An undeclared key may be named after an Object.prototype member, and an open object
        // takes its null: a lookup that is not by own key finds the member's schema there.
        const extra = r.int(0, 9);
        entries.push([
          extra === 0 ? "constructor" : extra === 1 ? "toString" : `extra_${extra}`,
          isRecord(schema.additionalProperties)
            ? draw(r, schema.additionalProperties, odds, depth + 1)
            : extra === 0
              ? null
              : "x",
        ]);
      }
      return objectOf(entries);
    }
  }
}

const SCHEMA_VALUES = 6;
const VALUE_ATTEMPTS = 16;

/** Up to six distinct values that the schema accepts. */
function valuesOf(schema: Json, seed: number): Json[] {
  const r = random(seed);
  const values: Json[] = [];
  for (let attempt = 0; attempt < VALUE_ATTEMPTS && values.length < SCHEMA_VALUES; attempt++) {
    const value = draw(r, schema, { omit: 0.4, nulls: 0, junk: 0.02 });
    if (accepts(schema, value) && !values.some((other) => canonical(other) === canonical(value)))
      values.push(value);
  }
  return values;
}

/** Values the model may send in strict mode: every property present, nulls and junk mixed in. */
function candidatesOf(schema: Json, seed: number): Json[] {
  const r = random(seed ^ 0x5bd1e995);
  return Array.from({ length: SCHEMA_VALUES }, () =>
    draw(r, schema, { omit: 0.05, nulls: 0.3, junk: 0.08 })
  );
}

// ---------------------------------------------------------------------------------------------
// Lift and lower. Strict mode sends every declared property, so the model lifts a value by
// writing null for each omitted optional property and dropping the keys a strict object no
// longer declares; it lowers what the model sent by dropping that null wherever the original
// property schema rejects null. The reference decides every null and every branch.
// ---------------------------------------------------------------------------------------------

interface DeclaredObject {
  properties: Map<string, Json>;
  required: Set<string>;
}

/** Names an allOf-merged object requires: its own `required` and every allOf branch's. */
function requiredNames(schema: Json | undefined): Set<string> {
  const required = new Set<string>();
  const collect = (node: Json | undefined): void => {
    if (!isRecord(node)) return;
    if (Array.isArray(node.required))
      for (const name of node.required) if (typeof name === "string") required.add(name);
    if (Array.isArray(node.allOf)) node.allOf.forEach(collect);
  };
  collect(schema);
  return required;
}

const isObjectType = (type: Json | undefined): boolean =>
  type === "object" || (Array.isArray(type) && type.includes("object"));

/** Whether a schema accepts every value: `true` or `{}`. */
const acceptsAll = (schema: Json): boolean =>
  schema === true || (isRecord(schema) && Object.keys(schema).length === 0);

/**
 * The schema of a name that an allOf branch declares again: both schemas apply. A later one that
 * accepts every value adds nothing to an earlier one that holds keywords, which stands as it is,
 * with its items and its branches.
 */
const bothApply = (earlier: Json, later: Json): Json =>
  isRecord(earlier) && acceptsAll(later) ? earlier : { allOf: [earlier, later] };

/**
 * The object a workflow schema node describes, with the properties its allOf branches declare
 * merged in (both schemas apply to a shared name): the sanitizer keeps "object properties and
 * required" of an allOf and makes the object strict. Undefined for a node that is no object.
 */
function workflowObject(schema: JsonObject): DeclaredObject | undefined {
  const properties = new Map<string, Json>();
  let object = false;
  const collect = (node: Json): void => {
    if (!isRecord(node)) return;
    // An allOf branch typed object makes the merged node an object too.
    if (isRecord(node.properties) || isObjectType(node.type)) object = true;
    if (isRecord(node.properties)) {
      for (const [name, propSchema] of Object.entries(node.properties)) {
        const earlier = properties.get(name);
        properties.set(name, earlier === undefined ? propSchema : bothApply(earlier, propSchema));
      }
    }
    if (Array.isArray(node.allOf)) node.allOf.forEach(collect);
  };
  collect(schema);
  return object ? { properties, required: requiredNames(schema) } : undefined;
}

/** The anyOf, then oneOf, branches of a node. */
const branchesOf = (schema: JsonObject): Json[] => [
  ...(Array.isArray(schema.anyOf) ? schema.anyOf : []),
  ...(Array.isArray(schema.oneOf) ? schema.oneOf : []),
];

function mapItems(items: Json, value: Json[], each: (schema: Json, item: Json) => Json): Json[] {
  return Array.from(value, (item, index) =>
    Array.isArray(items)
      ? index < items.length
        ? each(items[index], item)
        : item
      : each(items, item)
  );
}

/** A value the original workflow schema accepts, as strict mode must send it. */
function liftWorkflow(schema: Json, value: Json): Json {
  if (!isRecord(schema)) return value;
  const object = isRecord(value) ? workflowObject(schema) : undefined;
  if (object !== undefined && isRecord(value))
    return objectOf(
      Array.from(object.properties, ([name, propSchema]): [string, Json] => [
        name,
        hasOwn(value, name) ? liftWorkflow(propSchema, value[name]) : null,
      ])
    );
  if (Array.isArray(value) && schema.items !== undefined)
    return mapItems(schema.items, value, liftWorkflow);
  // No lift goes through an allOf on a node that is no object: the sanitizer deletes allOf and
  // merges only an object's type and properties, so the provider sends such a value as written.
  const branch = branchesOf(schema).find((option) => accepts(option, value));
  return branch === undefined ? value : liftWorkflow(branch, value);
}

/** A branch as it is written, for a reader that is not the host's Ajv. */
const asWritten = (branch: Json): Json => branch;

/**
 * What the workflow host owes for a value the model sent. `view` is how the reader sees a
 * composition's branch: as the host's Ajv does, unless the caller says otherwise. `inherited`
 * names what the object a composition's branch constrains requires: a null sent there is kept.
 */
function lowerWorkflow(
  schema: Json,
  value: Json,
  view: (branch: Json) => Json = hostView,
  inherited: ReadonlySet<string> = new Set()
): Json {
  if (!isRecord(schema)) return value;
  let lowered = value;
  const object = isRecord(value) ? workflowObject(schema) : undefined;
  const required = new Set([...requiredNames(schema), ...inherited]);
  if (object !== undefined && isRecord(value))
    lowered = objectOf(
      Object.entries(value).flatMap(([name, inner]): [string, Json][] => {
        const propSchema = object.properties.get(name);
        if (propSchema === undefined) return [[name, inner]];
        if (inner === null && !required.has(name) && !acceptsNull(propSchema)) return [];
        return [[name, lowerWorkflow(propSchema, inner, view)]];
      })
    );
  else if (Array.isArray(value) && schema.items !== undefined)
    lowered = mapItems(schema.items, value, (items, item) => lowerWorkflow(items, item, view));
  // Each allOf branch applies to the same value, so its items and compositions lower it too. A
  // null on a name the object requires is sent on a required property, which the host reports
  // as sent, not as missing (DECIDED_0812).
  if (Array.isArray(schema.allOf))
    for (const part of schema.allOf) lowered = lowerWorkflow(part, lowered, view, required);
  // A value inside a composition is matched to the first branch that validates, as the reader
  // sees the branch: the host, without a property named __proto__. The branch constrains the
  // same object, so a null on a name the object requires is kept there too.
  for (const branch of branchesOf(schema)) {
    const candidate = lowerWorkflow(branch, lowered, view, required);
    if (accepts(view(branch), candidate)) return candidate;
  }
  return lowered;
}

/**
 * A value an MCP server schema accepts, as strict mode must send it: only properties maps and
 * items are widened (composition branches are left as they are), and only the root defaults to
 * `additionalProperties: false`.
 */
function liftMcp(schema: Json, value: Json, root: boolean, nulls = true): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) {
    const items = schema.items;
    return isRecord(items) ? value.map((item) => liftMcp(items, item, false, nulls)) : value;
  }
  const properties = isRecord(schema.properties) ? schema.properties : root ? {} : undefined;
  if (!isRecord(value) || properties === undefined) return value;
  const strict = root && mcpRootClosed(schema);
  // An object-level oneOf or anyOf is not lifted: OpenAI runs such a tool non-strict, and a null
  // written for an omitted field can satisfy a branch's `required` or break its
  // additionalProperties. A strict root still forbids keys it does not declare.
  if (schema.oneOf !== undefined || schema.anyOf !== undefined)
    return strict
      ? objectOf(Object.entries(value).filter(([name]) => hasOwn(properties, name)))
      : value;
  const required = requiredNames(schema);
  const kept = Object.entries(value).flatMap(([name, inner]): [string, Json][] =>
    hasOwn(properties, name)
      ? [[name, liftMcp(properties[name], inner, false, nulls)]]
      : strict
        ? []
        : [[name, inner]]
  );
  const omitted = Object.keys(properties)
    .filter((name) => nulls && !required.has(name) && !hasOwn(value, name))
    .map((name): [string, Json] => [name, null]);
  return objectOf([...kept, ...omitted]);
}

/**
 * Whether S accepts a value only through keys that lift drops: without them, and with no null
 * written, S rejects it. A closed object cannot carry those keys, so no provider schema accepts
 * such a value: a const or an enum names the keys, or a oneOf or uniqueItems tells two values
 * apart by them.
 */
const onlyThroughDroppedKeys = (plan: Pick<SchemaPlan, "path" | "schema">, value: Json): boolean =>
  !accepts(
    plan.schema,
    plan.path === "workflow"
      ? roundTrip(plan.schema, value, false)
      : liftMcp(plan.schema, value, true, false)
  );

/**
 * Whether, on the MCP path, S accepts a value only because of a propertyNames: with every one
 * gone, S rejects it. The sanitizer drops propertyNames from every position, and inside a
 * oneOf, a not or an if that narrows the schema (a second oneOf branch starts to match).
 */
const onlyThroughPropertyNames = (
  plan: Pick<SchemaPlan, "path" | "schema">,
  value: Json
): boolean => plan.path === "mcp" && !accepts(degradeMcp(plan.schema, false), value);

/**
 * Whether `test` holds at a node of S that lift passes through, with the part of the value the
 * node describes: the walk lift makes, through declared properties, items and the first branch
 * that accepts.
 */
function someLiftedNode(
  schema: Json,
  value: Json,
  test: (node: JsonObject, part: Json) => boolean
): boolean {
  if (!isRecord(schema)) return false;
  if (test(schema, value)) return true;
  const inside = (inner: Json, part: Json): boolean => someLiftedNode(inner, part, test);
  const object = isRecord(value) ? workflowObject(schema) : undefined;
  if (object !== undefined && isRecord(value))
    return Array.from(object.properties).some(
      ([name, propSchema]) => hasOwn(value, name) && inside(propSchema, value[name])
    );
  if (Array.isArray(value) && schema.items !== undefined) {
    const items = schema.items;
    return value.some((item, index) =>
      Array.isArray(items)
        ? index < items.length && inside(items[index], item)
        : inside(items, item)
    );
  }
  const branch = branchesOf(schema).find((option) => accepts(option, value));
  return branch !== undefined && inside(branch, value);
}

/** A value with its nulls: those lift writes (the provider gets them) or those the host keeps. */
type WithNulls = (schema: Json, value: Json) => Json;

/**
 * Whether a null written for an omitted property makes the composition of an object reject it:
 * the branches beside the properties (as `view` reads them) accept the object as it was, its
 * undeclared keys gone, and none accepts it with the nulls. Such a branch declares no properties
 * (the gate reports one that does) and stays as its author wrote it, so its additionalProperties
 * rules the properties the object declares too, null included. `parts` names the nodes whose
 * compositions count: the object alone for the provider, which drops an allOf branch's anyOf and
 * oneOf, and the object with its allOf branches for the host, which enforces them.
 */
const nullBreaksBranch = (
  schema: Json,
  value: Json,
  withNulls: WithNulls,
  view: (branch: Json) => Json,
  parts: (node: JsonObject) => JsonObject[] = (node) => [node]
): boolean =>
  someLiftedNode(schema, value, (node, part) => {
    if (!isRecord(part) || workflowObject(node) === undefined) return false;
    return parts(node).some((each) => {
      const branches = branchesOf(each).map(view);
      const accepted = (candidate: Json): boolean =>
        branches.some((branch) => accepts(branch, candidate));
      return (
        branches.length > 0 &&
        accepted(roundTrip(node, part, false)) &&
        !accepted(withNulls(node, part))
      );
    });
  });

/** Whether no two items of an array are equal, as uniqueItems reads them. */
const distinctItems = (items: Json): boolean =>
  !Array.isArray(items) || new Set(items.map(canonical)).size === items.length;

/**
 * Whether the nulls written for omitted properties make two items of a uniqueItems array equal:
 * the items differ as they were, their undeclared keys gone, and not with the nulls. An omitted
 * property and a null look the same once every property is sent.
 */
const nullsEqualItems = (schema: Json, value: Json, withNulls: WithNulls): boolean =>
  someLiftedNode(
    schema,
    value,
    (node, part) =>
      node.uniqueItems === true &&
      Array.isArray(part) &&
      distinctItems(roundTrip(node, part, false)) &&
      !distinctItems(withNulls(node, part))
  );

/** Whether the provider schema must reject a workflow value's lift for such a null. */
const liftBreaksBranch = (plan: Pick<SchemaPlan, "path" | "schema">, value: Json): boolean =>
  plan.path === "workflow" && nullBreaksBranch(plan.schema, value, liftWorkflow, degradeWorkflow);

/**
 * Whether a workflow value's lift makes two items of a uniqueItems array equal. The provider
 * schema drops uniqueItems, so "sound" judges such a value; the state shows the law reaches it.
 */
const liftEqualsItems = (plan: Pick<SchemaPlan, "path" | "schema">, value: Json): boolean =>
  plan.path === "workflow" && nullsEqualItems(plan.schema, value, liftWorkflow);

const NULL_ON_BRANCH_REQUIRED =
  "a null sent on a name the object requires that only a branch declares";
/**
 * Whether a value sends null on a name that a node without properties requires and only its
 * anyOf/oneOf branch declares, with exactly the keys that branch declares and none its strict
 * objects drop: strict mode could send it as it is, unless the provider schema rejects the null.
 */
const nullOnBranchRequired = (plan: Pick<SchemaPlan, "schema">, value: Json): boolean =>
  canonical(liftWorkflow(plan.schema, value)) === canonical(value) &&
  someLiftedNode(plan.schema, value, (node, part) => {
    if (!isRecord(part) || isRecord(node.properties)) return false;
    const required = [...requiredNames(node)];
    return branchesOf(node).some((branch) => {
      const declared = isRecord(branch) && isRecord(branch.properties) ? branch.properties : {};
      return (
        sortedNames(Object.keys(part)) === sortedNames(Object.keys(declared)) &&
        required.some((name) => part[name] === null && hasOwn(declared, name))
      );
    });
  });

/** What the host makes of v at a node of S: the host's lowering of the node's lift of v. */
const hostRoundTrip = (node: Json, value: Json): Json =>
  lowerWorkflow(node, liftWorkflow(node, value));

/** Whether, at some node of S that lift passes through, two branches of a oneOf accept the host's round trip. */
const oneOfMatchesTwice = (schema: Json, value: Json): boolean =>
  someLiftedNode(schema, value, (node, part) => {
    const oneOfs = allOfClosure(node).flatMap((each) =>
      Array.isArray(each.oneOf) ? [each.oneOf] : []
    );
    if (oneOfs.length === 0) return false;
    const back = hostRoundTrip(node, part);
    return oneOfs.some(
      (branches) => branches.filter((branch) => accepts(hostView(branch), back)).length > 1
    );
  });

const KEY_KEYWORDS = ["properties", "patternProperties", "additionalProperties", "propertyNames"];

/**
 * Whether, at some object of S that lift passes through, an allOf branch's propertyNames or
 * additionalProperties rejects the host's round trip: a key the lift writes, or the null it writes
 * there.
 */
const allOfBranchRejectsKeys = (schema: Json, value: Json): boolean =>
  someLiftedNode(schema, value, (node, part) => {
    const branches = allOfClosure(node)
      .slice(1)
      .filter(
        (each) => each.propertyNames !== undefined || each.additionalProperties !== undefined
      );
    if (!isRecord(part) || branches.length === 0) return false;
    const back = hostRoundTrip(node, part);
    return branches.some(
      (each) =>
        !accepts(
          hostView(
            objectOf(KEY_KEYWORDS.filter((key) => hasOwn(each, key)).map((key) => [key, each[key]]))
          ),
          back
        )
    );
  });

/**
 * What an MCP server receives for the arguments the model sent: on an optional parameter, ""
 * and a null its schema rejects are dropped, through nested objects that declare properties
 * and through array items; a free-form object keeps every value.
 */
function lowerMcp(schema: Json | undefined, value: Json): Json {
  if (!isRecord(value)) return value;
  const properties =
    isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
  const required = requiredNames(schema);
  return objectOf(
    Object.entries(value).flatMap(([name, inner]): [string, Json][] => {
      const propSchema =
        properties !== undefined && hasOwn(properties, name) ? properties[name] : undefined;
      if (!required.has(name)) {
        if (inner === "") return [];
        if (inner === null && propSchema !== undefined && !acceptsNull(propSchema)) return [];
      }
      return [[name, lowerMcpNested(propSchema, inner)]];
    })
  );
}

function lowerMcpNested(schema: Json | undefined, value: Json): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) {
    const items = schema.items;
    return isRecord(items) ? value.map((item) => lowerMcpNested(items, item)) : value;
  }
  return isRecord(schema.properties) ? lowerMcp(schema, value) : value;
}

// ---------------------------------------------------------------------------------------------
// The degrade table: the keywords each path's sanitizer states it drops. Deleting them widens the
// schema; the host still enforces the original.
// ---------------------------------------------------------------------------------------------

/**
 * Workflow: "removes unsupported composition/annotation keys"; minProperties by decision, and
 * uniqueItems by the decision of 2026-12-10, since the lift can make distinct items equal.
 */
const WORKFLOW_DEGRADED = new Set([
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "minProperties",
  "maxProperties",
  "uniqueItems",
]);

/**
 * The type an allOf merge gives a node that states none: that of its first allOf branch whose
 * type, or else whose own merged type, admits objects.
 */
function mergedObjectType(node: JsonObject): Json | undefined {
  for (const branch of Array.isArray(node.allOf) ? node.allOf : []) {
    if (!isRecord(branch)) continue;
    const type = branch.type ?? mergedObjectType(branch);
    if (isObjectType(type)) return type;
  }
  return undefined;
}

/** The workflow original with its stated degradations: allOf merged, oneOf read as anyOf. */
function degradeWorkflow(schema: Json): Json {
  if (!isRecord(schema)) return schema;
  const object = workflowObject(schema);
  const entries = Object.entries(schema).filter(
    ([key]) => !WORKFLOW_DEGRADED.has(key) && key !== "allOf" && key !== "oneOf" && key !== "anyOf"
  );
  const degraded: JsonObject = objectOf(
    entries.map(([key, value]) => [key, degradeChild(key, value)])
  );
  if (object !== undefined && Array.isArray(schema.allOf)) {
    degraded.properties = objectOf(
      Array.from(object.properties, ([name, propSchema]) => [name, degradeWorkflow(propSchema)])
    );
    if (object.required.size > 0) degraded.required = [...object.required];
    const merged = degraded.type === undefined ? mergedObjectType(schema) : undefined;
    if (merged !== undefined) degraded.type = merged;
  }
  // oneOf's exclusivity goes: its branches are sent as an anyOf (the gate reports a node that
  // holds both).
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf))
    degraded.anyOf = branchesOf(schema).map(degradeWorkflow);
  return degraded;

  function degradeChild(key: string, value: Json): Json {
    if (key === "properties" && isRecord(value))
      return objectOf(Object.entries(value).map(([name, inner]) => [name, degradeWorkflow(inner)]));
    if (key === "items")
      return Array.isArray(value) ? value.map(degradeWorkflow) : degradeWorkflow(value);
    if (key === "additionalProperties") return degradeWorkflow(value);
    return value;
  }
}

/**
 * MCP: the keywords schemaSanitizer.ts strips (OpenAI's nine supported keywords stay, and
 * propertyNames goes, by decision). Deleting one widens the schema only under properties, items,
 * additionalProperties, anyOf, allOf and $defs, so those are the positions it may go from;
 * propertyNames goes from every position the SDK reads.
 */
const MCP_DEGRADED = new Set([
  "minLength",
  "maxLength",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
]);
const SINGLE_SUBSCHEMA = [
  "additionalItems",
  "contains",
  "additionalProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
];
const LIST_SUBSCHEMAS = ["items", "allOf", "anyOf", "oneOf"];
const MAP_SUBSCHEMAS = ["properties", "patternProperties", "definitions", "$defs", "dependencies"];
const WIDENING = new Set([
  "properties",
  "items",
  "additionalProperties",
  "anyOf",
  "allOf",
  "$defs",
  "definitions",
]);

function degradeMcp(schema: Json, widening = true): Json {
  if (!isRecord(schema)) return schema;
  return objectOf(
    Object.entries(schema)
      .filter(([key]) => key !== "propertyNames" && !(widening && MCP_DEGRADED.has(key)))
      .map(([key, value]): [string, Json] => {
        const inner = widening && WIDENING.has(key);
        if (MAP_SUBSCHEMAS.includes(key) && isRecord(value))
          return [
            key,
            objectOf(
              Object.entries(value).map(([name, s]) => [
                name,
                Array.isArray(s) ? s : degradeMcp(s, inner),
              ])
            ),
          ];
        if (LIST_SUBSCHEMAS.includes(key) && Array.isArray(value))
          return [key, value.map((s) => degradeMcp(s, inner))];
        if (SINGLE_SUBSCHEMA.includes(key) || key === "items")
          return [key, degradeMcp(value, inner)];
        return [key, value];
      })
  );
}

// ---------------------------------------------------------------------------------------------
// Schema positions: the subschemas draft-07 applies. Everything else (enum, const, default,
// examples, unknown keywords, property names) is data.
// ---------------------------------------------------------------------------------------------

interface Position {
  schema: Json;
  /** Subschema steps from the root. */
  depth: number;
  /** `properties` maps on the way from the root, this node's own excluded. */
  nesting: number;
  path: string;
}

function* positions(schema: Json, depth = 0, nesting = 0, path = "$"): Generator<Position> {
  yield { schema, depth, nesting, path };
  if (!isRecord(schema)) return;
  for (const [key, value] of Object.entries(schema)) {
    if (SINGLE_SUBSCHEMA.includes(key) || (key === "items" && !Array.isArray(value)))
      yield* positions(value, depth + 1, nesting, `${path}.${key}`);
    else if (LIST_SUBSCHEMAS.includes(key) && Array.isArray(value))
      for (const [index, inner] of value.entries())
        yield* positions(inner, depth + 1, nesting, `${path}.${key}[${index}]`);
    else if (MAP_SUBSCHEMAS.includes(key) && isRecord(value))
      for (const [name, inner] of Object.entries(value))
        if (!(key === "dependencies" && Array.isArray(inner)))
          yield* positions(
            inner,
            depth + 1,
            nesting + (key === "properties" ? 1 : 0),
            `${path}.${key}.${name}`
          );
  }
}

// ---------------------------------------------------------------------------------------------
// Strict shape: OpenAI's documented rules for a strict tool, read off the provider schema.
// ---------------------------------------------------------------------------------------------

const STRICT_UNSUPPORTED = [
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "oneOf",
];
const OPENAI_SUPPORTED = [
  "pattern",
  "format",
  "multipleOf",
  "maximum",
  "exclusiveMaximum",
  "minimum",
  "exclusiveMinimum",
  "minItems",
  "maxItems",
];
const isStrictObject = (schema: JsonObject): boolean =>
  isObjectType(schema.type) || isRecord(schema.properties);
const sortedNames = (names: Iterable<Json>): string => canonical([...names].map(String).sort());

/**
 * The anyOf branches that declare no properties beside an object that does, and the property-less
 * anyOf branches inside them: they constrain that object, so they stay as their author wrote them.
 */
function openBranches(provider: Json): Set<Json> {
  const open = new Set<Json>();
  const mark = (branches: Json | undefined): void => {
    if (!Array.isArray(branches)) return;
    for (const branch of branches)
      if (isRecord(branch) && !isRecord(branch.properties)) {
        open.add(branch);
        mark(branch.anyOf);
      }
  };
  for (const { schema } of positions(provider))
    if (isRecord(schema) && isRecord(schema.properties)) mark(schema.anyOf);
  return open;
}

/** The first way the provider schema breaks a strict rule, or undefined. */
function strictShapeBreak(provider: Json, original: Json): string | undefined {
  if (!isRecord(provider) || provider.type !== "object") return "the root is not an object";
  if (provider.anyOf !== undefined) return "the root holds anyOf";
  const open = openBranches(provider);
  for (const { schema, path } of positions(provider)) {
    if (!isRecord(schema)) continue;
    const keyword = STRICT_UNSUPPORTED.find((name) => schema[name] !== undefined);
    if (keyword !== undefined) return `${path} holds ${keyword}`;
    if (!isStrictObject(schema) || open.has(schema)) continue;
    if (schema.additionalProperties !== false)
      return `${path} is an object without additionalProperties: false`;
    const names = Object.keys(isRecord(schema.properties) ? schema.properties : {});
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (sortedNames(names) !== sortedNames(required))
      return `${path} does not require every property`;
  }
  return keptKeywordLoss(original, provider, "$");
}

/** A supported keyword the original puts on a property or item that the provider schema lost. */
function keptKeywordLoss(original: Json, provider: Json, path: string): string | undefined {
  if (!isRecord(original)) return undefined;
  // makeNullable may wrap a node as `{ anyOf: [node, { type: "null" }] }`.
  const wrapped =
    isRecord(provider) &&
    Object.keys(provider).length === 1 &&
    Array.isArray(provider.anyOf) &&
    provider.anyOf.length === 2 &&
    canonical(provider.anyOf[1]) === canonical({ type: "null" }) &&
    Object.keys(original).some((key) => key !== "anyOf" && key !== "oneOf");
  const target = wrapped && Array.isArray(provider.anyOf) ? provider.anyOf[0] : provider;
  if (!isRecord(target)) return `${path} is gone`;
  for (const keyword of OPENAI_SUPPORTED)
    if (
      original[keyword] !== undefined &&
      canonical(original[keyword]) !== canonical(target[keyword])
    )
      return `${path} lost ${keyword}`;
  if (isRecord(original.properties) && isRecord(target.properties))
    for (const [name, inner] of Object.entries(original.properties)) {
      const lost = keptKeywordLoss(
        inner,
        hasOwn(target.properties, name) ? target.properties[name] : null,
        `${path}.${name}`
      );
      if (lost !== undefined) return lost;
    }
  if (isRecord(original.items))
    return keptKeywordLoss(original.items, target.items ?? null, `${path}[]`);
  return undefined;
}

// Nullable forms: how makeNullable widens an optional property, on both paths.

/** The inner schema of makeNullable's wrapper, `{ anyOf: [inner, { type: "null" }] }`. */
const wrappedInner = (node: Json): Json | undefined =>
  isRecord(node) &&
  Object.keys(node).length === 1 &&
  Array.isArray(node.anyOf) &&
  node.anyOf.length === 2 &&
  canonical(node.anyOf[1]) === canonical({ type: "null" })
    ? node.anyOf[0]
    : undefined;

/** The compositions makeNullable gives a null branch in place. */
const NULL_BRANCHED = ["anyOf", "oneOf"] as const;
type NullBranched = (typeof NULL_BRANCHED)[number];

/**
 * A schema with null added once to the type and the enum it states, as OpenAI documents, and a
 * null branch added last to each anyOf and oneOf none of whose branches admits null.
 */
function nullableInPlace(schema: JsonObject): JsonObject {
  const widened: JsonObject = { ...schema };
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.includes("null")) widened.type = [...types, "null"];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(null))
    widened.enum = [...schema.enum, null];
  for (const keyword of NULL_BRANCHED) {
    const branches = schema[keyword];
    if (Array.isArray(branches) && !branches.some(acceptsNull))
      widened[keyword] = [...branches, { type: "null" }];
  }
  return widened;
}

/**
 * A schema's anyOf and oneOf tree, each oneOf under the keyword the provider sends it as. The
 * wrapper's inner schema has the original's tree; the first branch of an in-place anyOf, which
 * looks the same when the original has one branch, has a smaller one.
 */
function compositionTree(schema: Json, oneOfAs: NullBranched): Json {
  if (!isRecord(schema)) return null;
  return objectOf(
    NULL_BRANCHED.flatMap((keyword): [string, Json][] => {
      const branches = schema[keyword];
      return Array.isArray(branches)
        ? [
            [
              keyword === "oneOf" ? oneOfAs : keyword,
              branches.map((branch) => compositionTree(branch, oneOfAs)),
            ],
          ]
        : [];
    })
  );
}

/** The inner schema when the provider node is makeNullable's wrapper of the original, or undefined. */
function wrapperOf(original: Json, node: Json, oneOfAs: NullBranched): Json | undefined {
  const inner = wrappedInner(node);
  return inner !== undefined &&
    canonical(compositionTree(inner, oneOfAs)) === canonical(compositionTree(original, oneOfAs))
    ? inner
    : undefined;
}

/**
 * How an in-place provider node breaks the null branch of the original's anyOf and oneOf: the
 * node sends each with its branches, then a {type: "null"} branch exactly when none of them
 * admits null.
 */
function nullBranchBreak(
  original: JsonObject,
  node: JsonObject,
  oneOfAs: NullBranched,
  path: string
): string | undefined {
  for (const keyword of NULL_BRANCHED) {
    const branches = original[keyword];
    if (!Array.isArray(branches)) continue;
    const at = `${path}.${keyword === "oneOf" ? oneOfAs : keyword}`;
    const sent = node[keyword === "oneOf" ? oneOfAs : keyword];
    if (
      !Array.isArray(sent) ||
      (sent.length !== branches.length && sent.length !== branches.length + 1)
    )
      return `${at} sends ${canonical(sent ?? null)} for ${branches.length} branches`;
    const added = sent.length > branches.length;
    if (added && canonical(sent[branches.length]) !== canonical({ type: "null" }))
      return `${at} adds ${canonical(sent[branches.length])}, not a null branch`;
    if (added === sent.slice(0, branches.length).some(acceptsNull))
      return added
        ? `${at} adds a null branch, though one of its branches admits null`
        : `${at} has no branch that admits null, yet gets no null branch`;
  }
  return undefined;
}

/** How the provider node of one optional property breaks the nullable forms, or undefined. */
function nullableNodeBreak(
  original: Json,
  node: Json,
  oneOfAs: NullBranched,
  path: string
): string | undefined {
  if (original === true)
    return node === true
      ? undefined
      : `${path} is true, yet the provider schema sends ${canonical(node)}`;
  if (
    !isRecord(original) ||
    (original.type === undefined &&
      original.enum === undefined &&
      !NULL_BRANCHED.some((keyword) => Array.isArray(original[keyword])))
  )
    return undefined;
  const inner = wrapperOf(original, node, oneOfAs);
  if (inner !== undefined) {
    if (acceptsNull(original)) return `${path} admits null, yet the provider schema wraps it`;
    return isRecord(inner) && acceptsNull(nullableInPlace(inner))
      ? `${path} is wrapped, though null fits in its type, enum, anyOf or oneOf`
      : undefined;
  }
  if (!isRecord(node)) return `${path} is gone`;
  const expected = acceptsNull(original) ? original : nullableInPlace(original);
  for (const keyword of ["type", "enum"])
    if (
      original[keyword] !== undefined &&
      canonical(node[keyword]) !== canonical(expected[keyword])
    )
      return `${path} has ${keyword} ${canonical(node[keyword])}, not ${canonical(expected[keyword])}`;
  return nullBranchBreak(original, node, oneOfAs, path);
}

/**
 * The first optional property, reached through properties and single items, whose provider
 * node breaks the nullable forms, or undefined.
 */
function nullableFormBreak(
  original: Json,
  provider: Json,
  oneOfAs: NullBranched,
  path = "$"
): string | undefined {
  if (!isRecord(original) || !isRecord(provider)) return undefined;
  if (isRecord(original.items)) {
    const broken = nullableFormBreak(original.items, provider.items ?? null, oneOfAs, `${path}[]`);
    if (broken !== undefined) return broken;
  }
  if (!isRecord(original.properties) || !isRecord(provider.properties)) return undefined;
  const required = requiredNames(original);
  // The workflow sanitizer merges a name an allOf branch declares again; sound reads it.
  const redeclared = new Set(
    (Array.isArray(original.allOf) ? original.allOf : []).flatMap((branch) =>
      isRecord(branch) && isRecord(branch.properties) ? Object.keys(branch.properties) : []
    )
  );
  for (const [name, inner] of Object.entries(original.properties)) {
    if (!hasOwn(provider.properties, name)) continue;
    const node = provider.properties[name];
    const optional = !required.has(name) && !redeclared.has(name);
    const broken =
      (optional ? nullableNodeBreak(inner, node, oneOfAs, `${path}.${name}`) : undefined) ??
      nullableFormBreak(
        inner,
        (optional ? wrapperOf(inner, node, oneOfAs) : undefined) ?? node,
        oneOfAs,
        `${path}.${name}`
      );
    if (broken !== undefined) return broken;
  }
  return undefined;
}

// MCP shape: what the MCP sanitizer strips and the root mcpClient declares.

/**
 * Whether mcpClient closes the server's root with additionalProperties: false: the server sends
 * none, and the root holds no allOf, anyOf or oneOf (false would forbid a key a branch declares,
 * requires or pins).
 */
const mcpRootClosed = (schema: JsonObject): boolean =>
  schema.additionalProperties === undefined &&
  ![schema.allOf, schema.anyOf, schema.oneOf].some(Array.isArray);

/**
 * The nodes the MCP sanitizer strips: the root, and every node reached from it through
 * properties, items, additionalProperties, anyOf, allOf, definitions and $defs only.
 */
function* strippedNodes(schema: Json, path = "$"): Generator<{ node: JsonObject; path: string }> {
  if (!isRecord(schema)) return;
  yield { node: schema, path };
  for (const [key, value] of Object.entries(schema)) {
    if (!WIDENING.has(key)) continue;
    const inner: [string, Json][] = MAP_SUBSCHEMAS.includes(key)
      ? isRecord(value)
        ? Object.entries(value).map(([name, node]) => [`${path}.${key}.${name}`, node])
        : []
      : LIST_SUBSCHEMAS.includes(key) && (key !== "items" || Array.isArray(value))
        ? (Array.isArray(value) ? value : []).map((node, index) => [
            `${path}.${key}[${index}]`,
            node,
          ])
        : [[`${path}.${key}`, value]];
    for (const [at, node] of inner) yield* strippedNodes(node, at);
  }
}

/** The first keyword the MCP sanitizer strips that the provider schema still holds, or undefined. */
function keptStrippedKeyword(provider: Json): string | undefined {
  for (const { node, path } of strippedNodes(provider)) {
    const kept = [...MCP_DEGRADED].find((keyword) => hasOwn(node, keyword));
    if (kept !== undefined) return `${path} keeps ${kept}, which the MCP sanitizer strips`;
  }
  return undefined;
}

/** The first way the MCP provider schema breaks "MCP shape", or undefined. */
function mcpShapeBreak(provider: Json, server: JsonObject): string | undefined {
  const kept = keptStrippedKeyword(provider);
  if (kept !== undefined) return kept;
  for (const { schema, path } of positions(provider))
    if (isRecord(schema) && hasOwn(schema, "propertyNames")) return `${path} keeps propertyNames`;
  if (!isRecord(provider) || !isRecord(provider.properties))
    return "the root has no properties map";
  if (mcpRootClosed(server) && provider.additionalProperties !== false)
    return "the root is open, though the server sends no additionalProperties and the root holds no allOf, anyOf or oneOf";
  return nullableFormBreak(server, provider, "oneOf");
}

// ---------------------------------------------------------------------------------------------
// The gate's verdict: what the decisions report, and otherwise the draft-07 meta-schema's.
// ---------------------------------------------------------------------------------------------

const DRAFT_07 = new Set([
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema",
]);
const LATER_KEYWORDS = [
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "prefixItems",
];
const MAX_DEPTH = 64;
const MAX_NESTING = 10;
const MAX_PROPERTIES = 5000;
const MAX_ENUM_VALUES = 1000;

function metaValid(schema: Json): boolean {
  try {
    return reference.validateSchema(schema as object) === true;
  } catch {
    return false;
  }
}

/** Whether a node declares properties, itself or through allOf. */
const declares = (node: Json): boolean =>
  isRecord(node) &&
  (isRecord(node.properties) || (Array.isArray(node.allOf) && node.allOf.some(declares)));
/** Whether a composition branch declares properties, itself or in a nested anyOf/oneOf. */
const branchDeclares = (branch: Json): boolean =>
  declares(branch) || (isRecord(branch) && branchesOf(branch).some(branchDeclares));

/** Whether a node is typed object, itself or, when it states no type, through an allOf branch. */
const objectTyped = (node: Json): boolean =>
  isRecord(node) &&
  (node.type !== undefined
    ? isObjectType(node.type)
    : Array.isArray(node.allOf) && node.allOf.some(objectTyped));

/** A node and its allOf branches, nested ones included: the sanitizer merges them into one. */
const allOfClosure = (node: Json): JsonObject[] =>
  isRecord(node)
    ? [node, ...(Array.isArray(node.allOf) ? node.allOf.flatMap(allOfClosure) : [])]
    : [];

/**
 * The nodes of a workflow schema its provider schema makes strict: the root and every node
 * reached through properties (an allOf branch's too, which the merge keeps), items and
 * anyOf/oneOf branches, but not a branch beside an object that declares properties, nor that
 * branch's own branches (L4's limit). Every other subschema is dropped or sent as written.
 */
function* strictNodes(node: Json, strict = true): Generator<JsonObject> {
  if (!isRecord(node)) return;
  if (strict) yield node;
  for (const merged of allOfClosure(node))
    if (isRecord(merged.properties))
      for (const inner of Object.values(merged.properties)) yield* strictNodes(inner);
  for (const item of Array.isArray(node.items) ? node.items : [node.items ?? null])
    yield* strictNodes(item);
  // oneOf is read as anyOf (the gate reports a node that holds both).
  for (const branch of branchesOf(node)) yield* strictNodes(branch, strict && !declares(node));
}

/**
 * The names an object's anyOf/oneOf branches that declare no properties require, theirs nested
 * included: such a branch stays as written and constrains the object itself.
 */
const branchRequired = (node: JsonObject): string[] =>
  branchesOf(node).flatMap((branch) =>
    isRecord(branch) && !declares(branch)
      ? [...requiredNames(branch), ...branchRequired(branch)]
      : []
  );

/**
 * Whether an object requires, itself, through allOf or through a property-less anyOf/oneOf
 * branch, a name that no merged branch declares.
 */
function requiresUndeclared(node: JsonObject): boolean {
  if (!objectTyped(node) && !declares(node)) return false;
  const declared = new Set(
    allOfClosure(node).flatMap((merged) =>
      isRecord(merged.properties) ? Object.keys(merged.properties) : []
    )
  );
  return [...requiredNames(node), ...branchRequired(node)].some((name) => !declared.has(name));
}

/** Why the gate must report a workflow output schema, or undefined when it must accept it. */
function gateReport(schema: Json): string | undefined {
  if (!isRecord(schema)) return "not an object";
  if (schema.type !== "object") return "the root is not type object";
  if (schema.$schema !== undefined && !DRAFT_07.has(schema.$schema as string))
    return "a draft other than draft-07";
  if (schema.anyOf !== undefined || schema.oneOf !== undefined) return "a root composition";
  let properties = 0;
  let enumValues = 0;
  for (const { schema: node, depth, nesting } of positions(schema)) {
    if (depth > MAX_DEPTH) return "nested too deep";
    if (!isRecord(node)) continue;
    if (node.$ref !== undefined) return "$ref in a schema position";
    const later = LATER_KEYWORDS.find((keyword) => node[keyword] !== undefined);
    if (later !== undefined) return `the 2019 keyword ${later}`;
    if (isRecord(node.properties)) {
      if (nesting + 1 > MAX_NESTING) return "over 10 nesting levels";
      properties += Object.keys(node.properties).length;
    }
    if (Array.isArray(node.enum)) enumValues += node.enum.length;
    if (node.anyOf !== undefined && node.oneOf !== undefined) return "an anyOf beside a oneOf";
    if (declares(node) && branchesOf(node).some(branchDeclares))
      return "a composition beside properties whose branch declares properties";
  }
  if ([...strictNodes(schema)].some(requiresUndeclared))
    return "a strict object that requires a property it does not declare";
  if (properties > MAX_PROPERTIES) return "over 5,000 properties";
  if (enumValues > MAX_ENUM_VALUES) return "over 1,000 enum values";
  if (!metaValid(schema)) return "invalid under the draft-07 meta-schema";
  if (compiled(schema) === null) return "does not compile";
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Drivers: the real agent_report tool, and the MCP tool as mcpClient builds it and tools.ts
// sanitizes it for OpenAI. Every observation is JSON text, so a function production writes into a
// value stays visible.
// ---------------------------------------------------------------------------------------------

type Outcome<T> = { returned: T } | { threw: string };
const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);
function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: describe(error) };
  }
}
async function attemptAsync<T>(call: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { returned: await call() };
  } catch (error) {
    return { threw: describe(error) };
  }
}

const NOTHING = "[nothing]";
type HostRecord = { accepted: false } | { accepted: true; value: string; stored: string };
interface WorkflowTool {
  provider: Json;
  host: (value: Json) => Promise<HostRecord>;
}

/**
 * The structured output TaskService takes from an agent_report call in history: the call's input
 * and result as the stream persists them, read by the final report's parser.
 */
function storedOutputOf(input: unknown, output: unknown): unknown {
  const part = {
    type: "dynamic-tool",
    toolCallId: "oracle-call",
    toolName: "agent_report",
    state: "output-available",
    input,
    output,
  };
  const report = findAgentReportArgsInParts([part], { acceptSchemaShapedWorkflowReport: true });
  return report?.structuredOutput === undefined ? NOTHING : report.structuredOutput;
}

/** createAgentReportTool for an output schema: its provider schema and its host check. */
async function workflowTool(schema: JsonObject): Promise<Outcome<WorkflowTool>> {
  const config = {
    workflowAgentOutputSchema: copy(schema),
    workspaceId: "oracle-workspace",
  } as unknown as ToolConfiguration;
  const built = attempt(() => createAgentReportTool(config));
  if ("threw" in built) return built;
  const tool = built.returned;
  const inputSchema = tool.inputSchema as { jsonSchema: unknown };
  // Read inside attempt: a provider schema that is no JSON value is an observation, not a crash.
  const provider = await attemptAsync(async () => copy((await inputSchema.jsonSchema) as Json));
  if ("threw" in provider) return provider;
  const execute = tool.execute;
  if (execute === undefined) return { threw: "agent_report has no execute" };
  return {
    returned: {
      provider: provider.returned,
      host: async (value) => {
        const result = await safeValidateTypes({
          value: copy(value),
          schema: tool.inputSchema as never,
        });
        if (!result.success) return { accepted: false };
        const output: unknown = await execute(result.value, {
          toolCallId: "oracle-call",
          messages: [],
          context: undefined,
        });
        const stored = storedOutputOf(result.value, output);
        return {
          accepted: true,
          value: encode(result.value),
          stored: stored === NOTHING ? NOTHING : encode(stored),
        };
      },
    },
  };
}

interface McpTool {
  provider: Json;
  /** What the MCP server receives when the model sends `args`, or what the tool threw. */
  send: (args: Json) => Promise<{ mcp: string; threw?: string }>;
}

/** An MCP tool built as mcpClient.ts builds it, wrapped by wrapMCPTools, sanitized for OpenAI. */
function mcpTool(schema: JsonObject): Outcome<McpTool> {
  let received: unknown = NOTHING;
  // Built inside attempt: a throw, or a provider schema that is no JSON value, is an observation.
  const built = attempt(() => {
    const raw = dynamicTool({
      description: "oracle",
      inputSchema: jsonSchema(declaredToolInputSchema(copy(schema))),
      execute: (args: unknown) => {
        received = args;
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
      },
    });
    const tool = sanitizeMCPToolsForOpenAI(wrapMCPTools({ oracle: raw as Tool })).oracle;
    return {
      tool,
      provider: copy((tool.inputSchema as unknown as { jsonSchema: Json }).jsonSchema),
    };
  });
  if ("threw" in built) return built;
  const { tool, provider } = built.returned;
  const execute = tool.execute;
  if (execute === undefined) return { threw: "the MCP tool has no execute" };
  return {
    returned: {
      provider,
      send: async (args) => {
        received = NOTHING;
        const run = await attemptAsync(
          async (): Promise<unknown> =>
            execute(copy(args), { toolCallId: "oracle-call", messages: [], context: undefined })
        );
        const mcp = received === NOTHING ? NOTHING : encode(received);
        return "threw" in run ? { mcp, threw: run.threw } : { mcp };
      },
    },
  };
}

/** The Responses request the installed @ai-sdk/openai builds for a function tool. */
async function openAIRequest(provider: Json): Promise<Outcome<string>> {
  let body: unknown = NOTHING;
  const openai = createOpenAI({
    apiKey: "oracle-not-a-key",
    fetch: ((_url: unknown, init?: { body?: unknown }) => {
      body = JSON.parse(String(init?.body)) as unknown;
      return Promise.reject(new Error("the oracle captured the request"));
    }) as unknown as typeof fetch,
  });
  const sent = await attemptAsync(async () =>
    openai.responses("gpt-5").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [
        { type: "function", name: "oracle", description: "d", inputSchema: provider as never },
      ],
    })
  );
  if (body !== NOTHING) return { returned: encode(body) };
  return "threw" in sent ? sent : { threw: "the SDK sent no request" };
}

// ---------------------------------------------------------------------------------------------
// Schema histories: one generated object schema on one path, with its values.
// ---------------------------------------------------------------------------------------------

const PATHS = ["workflow", "mcp"] as const;
type SchemaPath = (typeof PATHS)[number];
interface SchemaHistory {
  path: SchemaPath;
  root: ObjectSpec;
  seed: number;
  /** An index into RAW_SCHEMAS, used instead of `root`, or null. */
  raw: number | null;
}
interface SchemaPlan {
  path: SchemaPath;
  schema: JsonObject;
  /** Values the schema accepts. */
  values: Json[];
  /** Each value lifted the way strict mode must send it. */
  lifted: Json[];
  /** Values the model may send: kept by the check when the provider schema accepts them. */
  candidates: Json[];
  /** Why the gate must report the schema (workflow), or undefined. */
  report: string | undefined;
}

/**
 * Schemas the grammar cannot write. A constructed history names one; so does one history in 50.
 * Each enters "an optional property that rejects null" unless it names its states.
 */
const RAW_SCHEMAS: readonly { name: string; schema: JsonObject; enters?: string[] }[] = [
  {
    // The inner allOf's property and required name belong to the root too.
    name: "an allOf branch that holds an allOf",
    schema: {
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ allOf: [{ properties: { m: { type: "string" } }, required: ["m"] }] }],
    },
  },
  {
    // MCP only in effect: the gate reports $ref on the workflow path.
    name: "an optional $ref to a definition",
    schema: {
      type: "object",
      properties: { r: { $ref: "#/definitions/s" }, a: { type: "string" } },
      definitions: { s: { type: "string", minLength: 1 } },
    },
  },
  {
    // An MCP root that must stay open: its allOf's anyOf branch declares the property it needs.
    name: "a root allOf whose branch declares a property in a nested anyOf",
    schema: {
      type: "object",
      properties: { b: { type: "string" } },
      allOf: [{ anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }] }],
    },
  },
  {
    // The positions of the MCP strip no generated schema puts a stripped keyword in.
    name: "stripped keywords under additionalProperties and $defs, and maxProperties",
    enters: ["an optional property that rejects null", "a keyword the MCP sanitizer strips"],
    schema: {
      type: "object",
      properties: {
        a: { type: "object", additionalProperties: { type: "string", maxLength: 3 } },
        b: { type: "object", maxProperties: 2 },
      },
      $defs: { s: { type: "string", minLength: 1, deprecated: true } },
    },
  },
  {
    // An untyped object whose allOf branch is typed object: the merge gives it that type.
    name: "object properties whose allOf branch states an object type",
    schema: {
      type: "object",
      properties: {
        a: {
          properties: { b: { type: "string" } },
          allOf: [{ type: ["object", "null"], properties: { c: { type: "string" } } }],
        },
        id: { properties: { b: { type: "string" } }, allOf: [{ allOf: [{ type: "object" }] }] },
        // A stated type stays: the branch's wider one must not replace it.
        kind: { type: "object", allOf: [{ type: ["object", "null"] }] },
      },
      required: ["kind"],
    },
  },
  {
    // A map-style MCP tool: mcpClient gives the root the properties map it lacks.
    name: "a root with no properties map",
    enters: ["a keyword the MCP sanitizer strips"],
    schema: { type: "object", additionalProperties: { type: "string", maxLength: 3 } },
  },
];
const rawSchemaArb = fc.oneof(
  { weight: 49, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.nat({ max: RAW_SCHEMAS.length - 1 }) }
);

const schemaHistory: fc.Arbitrary<SchemaHistory> = fc.record({
  path: fc.constantFrom(...PATHS),
  root: objectArb,
  seed: fc.nat(),
  raw: rawSchemaArb,
});

function resolveSchema(history: SchemaHistory): SchemaPlan {
  const generated =
    history.raw === null ? objectSchemaOf(history.root) : copy(RAW_SCHEMAS[history.raw].schema);
  // A workflow output schema is an object schema (agent_report's requireObjectSchema), and an MCP
  // tool's inputSchema has type "object" (the MCP SDK's Tool schema).
  const schema: JsonObject = { ...generated, type: "object" };
  const report = history.path === "workflow" ? gateReport(schema) : undefined;
  const values = report === undefined ? valuesOf(schema, history.seed) : [];
  const lifted = values.map((value) =>
    history.path === "workflow" ? liftWorkflow(schema, value) : liftMcp(schema, value, true)
  );
  const candidates = report === undefined ? [...lifted, ...candidatesOf(schema, history.seed)] : [];
  return { path: history.path, schema, values, lifted, candidates, report };
}

const PROTOTYPE_NAMES = new Set([
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
]);

/** The states a schema history enters, read off the plan alone. */
function schemaStates(plan: SchemaPlan): string[] {
  const states = new Set<string>([`a ${plan.path} schema`]);
  if (plan.report !== undefined) states.add("a schema the gate reports");
  if (plan.values.some((value, index) => canonical(value) !== canonical(plan.lifted[index])))
    states.add("a lifted value differs from its original");
  if (plan.values.some((value) => onlyThroughDroppedKeys(plan, value)))
    states.add("a value accepted only through keys that lift drops");
  if (plan.values.some((value) => onlyThroughPropertyNames(plan, value)))
    states.add("a value accepted only through a propertyNames the MCP sanitizer drops");
  if (plan.values.some((value) => liftBreaksBranch(plan, value)))
    states.add("a lift whose null a branch beside the properties rejects");
  if (plan.values.some((value) => liftEqualsItems(plan, value)))
    states.add("a lift that makes two unique items equal");
  if (
    plan.path === "workflow" &&
    plan.candidates.some((value) => nullOnBranchRequired(plan, value))
  )
    states.add(NULL_ON_BRANCH_REQUIRED);
  for (const { schema, depth } of positions(plan.schema)) {
    if (!isRecord(schema)) continue;
    if (depth > 0 && isRecord(schema.properties) && branchesOf(schema).length > 0)
      states.add("a composition beside properties below the root");
    if (!isRecord(schema.properties)) continue;
    const required = requiredNames(schema);
    for (const [name, inner] of Object.entries(schema.properties)) {
      if (required.has(name)) continue;
      if (PROTOTYPE_NAMES.has(name)) states.add("an optional prototype-named property");
      if (isRecord(inner) && inner.const !== undefined) states.add("an optional const");
      if (acceptsNull(inner)) states.add("an optional property that admits null");
      else states.add("an optional property that rejects null");
    }
  }
  return [...states];
}
const SCHEMA_STATES = [
  "a workflow schema",
  "a mcp schema",
  "a schema the gate reports",
  "a lifted value differs from its original",
  "a value accepted only through keys that lift drops",
  "a value accepted only through a propertyNames the MCP sanitizer drops",
  "a lift whose null a branch beside the properties rejects",
  "a lift that makes two unique items equal",
  NULL_ON_BRANCH_REQUIRED,
  "a composition beside properties below the root",
  "an optional prototype-named property",
  "an optional const",
  "an optional property that admits null",
  "an optional property that rejects null",
];
const measuredBesides = (states: readonly string[]): string[] =>
  SCHEMA_STATES.filter((state) => !states.includes(state));

/** The observation at `checkpoint`. */
function observed<T>(
  observations: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string
): T | undefined {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value as
    | T
    | undefined;
}

/**
 * The provider schema the driver recorded, once the gate verdict agrees with the model: a
 * workflow schema the gate must report makes agent_report throw, and one it must accept builds.
 */
function providerOrVerdict(
  plan: SchemaPlan,
  observations: readonly { checkpoint: string; value: unknown }[]
): { provider: Json } | { verdict: Verdict } | { skip: true } {
  const outcome = observed<Outcome<string>>(observations, "provider schema");
  if (outcome === undefined)
    return {
      verdict: violation("provider schema", "the driver recorded no provider schema", "no throw"),
    };
  if (plan.report !== undefined)
    return "threw" in outcome
      ? { skip: true }
      : {
          verdict: violation(
            "provider schema",
            `the gate accepted a schema it must report (${plan.report})`,
            "reported"
          ),
        };
  if ("threw" in outcome)
    return {
      verdict: violation(
        "provider schema",
        `building the tool threw ${outcome.threw}`,
        plan.path === "workflow" && outcome.threw.includes("Invalid workflow agent output schema")
          ? "reported"
          : "no throw"
      ),
    };
  return { provider: decode(outcome.returned) as Json };
}

async function driveProvider(
  plan: SchemaPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<WorkflowTool | McpTool | undefined> {
  const tool = plan.path === "workflow" ? await workflowTool(plan.schema) : mcpTool(plan.schema);
  observe("provider schema", "threw" in tool ? tool : { returned: encode(tool.returned.provider) });
  return "threw" in tool ? undefined : tool.returned;
}

// ---------------------------------------------------------------------------------------------
// Constructed shapes: each boundary the probes found, as an object spec the grammar can generate.
// ---------------------------------------------------------------------------------------------

const leaf = (name: string): Spec => ({ kind: "leaf", form: leafNamed(name) });
const nullable = (form: NullableForm, base: Spec): Spec => ({
  kind: "nullable",
  form: nullableNamed(form),
  base,
});
const guard = (form: Guard, leafName = "string"): Spec => ({
  kind: "guard",
  form: guardNamed(form),
  leaf: leafNamed(leafName),
});
const optional = (name: (typeof NAMES)[number], schema: Spec): PropSpec => ({
  name: nameNamed(name),
  schema,
  required: false,
});
const required = (name: (typeof NAMES)[number], schema: Spec): PropSpec => ({
  name: nameNamed(name),
  schema,
  required: true,
});
const object = (
  props: PropSpec[],
  options: Partial<Omit<ObjectSpec, "kind" | "props">> = {}
): ObjectSpec => ({
  kind: "object",
  props,
  type: 0,
  extra: 0,
  allOf: false,
  allOfExtra: 0,
  minProperties: false,
  union: null,
  ...options,
});

/** An array of objects under a name that the object's allOf branch declares again, as true. */
const REDECLARED_ARRAY_ROOT = object(
  [required("a", { kind: "array", items: object([optional("b", leaf("string"))]), bound: 0 })],
  { allOf: true, allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true") }
);

interface Shape {
  name: string;
  enters: string[];
  root: ObjectSpec;
  /** An index into RAW_SCHEMAS, used instead of `root`. */
  raw?: number;
  /** The paths the shape is built on; every path when absent. */
  paths?: readonly SchemaPath[];
}

const SHAPES: readonly Shape[] = [
  {
    name: "nullable forms of an enum on optional properties",
    enters: [
      "an optional property that admits null",
      "an optional property that rejects null",
      "a lifted value differs from its original",
      "an MCP root mcpClient closes",
    ],
    root: object([
      required("id", leaf("string")),
      optional("a", nullable("type list", leaf("string enum"))),
      optional("b", nullable("anyOf with a null branch", leaf("string enum"))),
      optional("c", nullable("oneOf with a null branch", leaf("string enum"))),
    ]),
  },
  {
    name: "nullable forms that admit null in one keyword only",
    enters: ["an optional property that rejects null"],
    root: object([
      optional("a", nullable("type list beside an enum without null", leaf("string enum"))),
      optional("b", nullable("enum with null beside a type without null", leaf("string enum"))),
      optional("c", nullable("anyOf null branch beside a type without null", leaf("string"))),
      optional("kind", nullable("enum with null", leaf("string enum"))),
    ]),
  },
  {
    name: "an optional literal, consts and a false schema",
    enters: ["an optional const", "an optional property that admits null"],
    root: object([
      optional("kind", leaf("optional literal")),
      optional("a", leaf("const string")),
      optional("b", leaf("const null")),
      optional("c", leaf("false schema")),
    ]),
  },
  {
    name: "oneOf shapes that stripping or widening breaks",
    enters: ["an optional property that admits null", "an optional property that rejects null"],
    root: object([
      optional("a", guard("oneOf with an any branch")),
      optional("b", guard("oneOf with a not branch")),
      optional("c", guard("oneOf of bounds that stripping empties")),
      optional("id", leaf("any")),
    ]),
  },
  {
    // Each composition constrains the value: the provider schema must keep both. The workflow
    // gate reports this shape, so it is built on the MCP path only.
    name: "an anyOf beside a oneOf",
    enters: ["an optional property that rejects null"],
    paths: ["mcp"],
    root: object([
      optional("a", guard("anyOf beside oneOf")),
      required("b", guard("anyOf beside oneOf")),
    ]),
  },
  {
    name: "an if/then/else that admits null through else",
    enters: ["an optional property that admits null"],
    root: object([optional("kind", guard("if string, else number or null"))]),
  },
  {
    name: "optional properties named after Object.prototype members",
    enters: ["an optional prototype-named property"],
    root: object([
      optional("constructor", leaf("string")),
      optional("toString", leaf("string")),
      optional("valueOf", leaf("bounded number")),
      optional("hasOwnProperty", leaf("boolean")),
    ]),
  },
  {
    name: "an optional __proto__ property",
    enters: ["an optional prototype-named property"],
    root: object([required("a", leaf("string")), optional("__proto__", leaf("string"))]),
  },
  {
    name: "a free-form object branch beside properties below the root",
    enters: ["a composition beside properties below the root"],
    root: object([
      required(
        "a",
        object([optional("b", leaf("string")), required("c", leaf("boolean"))], {
          union: { keyword: 1, branches: [leaf("free-form object")] },
        })
      ),
    ]),
  },
  {
    // Values a closed object cannot carry: two free-form items that differ by an undeclared key,
    // and a const whose keys the object beside it does not declare.
    name: "unique free-form items, and a const object beside an empty properties map",
    enters: [
      "an optional property that rejects null",
      "a composition beside properties below the root",
    ],
    root: object([
      optional("a", {
        kind: "array",
        items: leaf("free-form object"),
        bound: ARRAY_BOUNDS.indexOf("uniqueItems"),
      }),
      optional(
        "b",
        object([], {
          type: OBJECT_TYPES.indexOf("object or null"),
          union: {
            keyword: UNION_KEYWORDS.indexOf("anyOf"),
            branches: [leaf("const object with a propertyNames key")],
          },
        })
      ),
    ]),
  },
  {
    // Without its propertyNames the second branch matches every object, and the oneOf none.
    name: "a oneOf that a propertyNames keeps exclusive",
    enters: ["an optional property that admits null"],
    root: object([
      optional("a", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("oneOf"),
        branches: [leaf("any"), leaf("propertyNames false")],
      }),
    ]),
  },
  {
    name: "an anyOf branch that declares a property below the root",
    enters: ["a composition beside properties below the root"],
    root: object([
      optional(
        "a",
        object([optional("b", leaf("string"))], {
          union: { keyword: 0, branches: [object([optional("c", leaf("string"))])] },
        })
      ),
    ]),
  },
  {
    name: "free-form and nullable free-form objects",
    enters: ["an optional property that admits null"],
    root: object([
      optional("a", leaf("nullable free-form object")),
      optional("b", leaf("free-form object")),
      optional("c", leaf("map of strings")),
    ]),
  },
  {
    name: "a root oneOf of required lists",
    enters: [],
    root: object([optional("a", leaf("string")), optional("b", leaf("string"))], {
      union: { keyword: 1, branches: [leaf("requires a"), leaf("requires b")] },
    }),
  },
  // Root compositions whose branches declare the properties: an additionalProperties: false
  // beside them would forbid every key a branch requires. MCP only: the default under test is
  // mcpClient's.
  {
    name: "a root anyOf whose branches declare properties",
    enters: [],
    paths: ["mcp"],
    root: object([], {
      union: {
        keyword: 0,
        branches: [
          object([required("a", leaf("string"))]),
          object([required("b", leaf("bounded number"))]),
        ],
      },
    }),
  },
  {
    name: "a root oneOf whose branch declares properties in a nested anyOf",
    enters: [],
    paths: ["mcp"],
    root: object([], {
      union: {
        keyword: 1,
        branches: [
          { kind: "union", keyword: 0, branches: [object([required("a", leaf("string"))])] },
        ],
      },
    }),
  },
  {
    name: "true and false subschemas",
    enters: ["an optional property that admits null"],
    root: object([
      optional("a", leaf("true schema")),
      optional("b", leaf("false schema")),
      required("c", { kind: "array", items: leaf("true schema"), bound: 0 }),
    ]),
  },
  {
    // `true` accepts every value, so it is the branch that matches: a null inside stays.
    name: "a true branch before an object branch",
    enters: ["an optional property that admits null"],
    root: object(
      (["a", "b", "c"] as const).map((name) =>
        optional(name, {
          kind: "union",
          keyword: 0,
          branches: [leaf("true schema"), object([optional("b", leaf("string"))])],
        })
      )
    ),
  },
  {
    name: "propertyNames false and integer-typed",
    enters: ["an optional property that rejects null", "a propertyNames"],
    root: object([
      optional("a", leaf("propertyNames false")),
      optional("b", leaf("integer propertyNames")),
      optional("c", leaf("propertyNames pattern")),
    ]),
  },
  {
    name: "OpenAI's supported string and number keywords",
    enters: ["an optional property that rejects null"],
    root: object([
      optional("a", leaf("string with pattern")),
      optional("b", leaf("string with format")),
      optional("c", leaf("bounded number")),
      optional("id", leaf("number under an exclusive bound")),
    ]),
  },
  {
    name: "OpenAI's supported integer and array keywords",
    enters: ["an optional property that rejects null", "a keyword the MCP sanitizer strips"],
    root: object([
      optional("a", leaf("positive integer")),
      optional("b", leaf("even integer")),
      optional("c", leaf("bounded string array")),
      optional("id", leaf("string with minLength")),
    ]),
  },
  {
    name: "minProperties with only optional properties",
    enters: ["an optional property that rejects null"],
    root: object([optional("a", leaf("string")), optional("b", leaf("boolean"))], {
      minProperties: true,
    }),
  },
  {
    // {} and { a: null } differ in S; sent with every property, both are { a: null }.
    name: "unique items that differ only by an omitted nullable property",
    enters: ["an optional property that admits null", "a lift that makes two unique items equal"],
    root: object([
      required("a", {
        kind: "array",
        items: object([optional("a", nullable("type list", leaf("string")))]),
        bound: ARRAY_BOUNDS.indexOf("uniqueItems"),
      }),
    ]),
    paths: ["workflow"],
  },
  {
    // The branch stays as written, so its additionalProperties rules the declared `a` too: the
    // null that stands for an omitted `a` is no string.
    name: "a map of strings beside an optional property",
    enters: [
      "an optional property that rejects null",
      "a composition beside properties below the root",
    ],
    root: object([
      required(
        "a",
        object([optional("a", leaf("string"))], {
          union: { keyword: UNION_KEYWORDS.indexOf("anyOf"), branches: [leaf("map of strings")] },
        })
      ),
    ]),
    paths: ["workflow"],
  },
  {
    // The host's Ajv reads the null kept under __proto__ as an undeclared key, so it does not
    // match the branch and the null that stands for the omitted `b` stays.
    name: "a strict union branch whose optional __proto__ admits null",
    enters: ["an optional property that admits null", "an optional prototype-named property"],
    root: object([
      required("a", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("anyOf"),
        branches: [
          object(
            [
              optional("__proto__", nullable("type list", leaf("string"))),
              optional("b", leaf("string")),
            ],
            { extra: EXTRAS.indexOf("false") }
          ),
        ],
      }),
    ]),
    paths: ["workflow"],
  },
  {
    // minProperties is dropped, so in what the provider schema accepts a null under the branch
    // still stands for an omission, though the branch itself rejects the object without it.
    name: "a union branch that only minProperties keeps from matching",
    enters: ["an optional property that admits null", "an optional property that rejects null"],
    root: object([
      optional("a", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("anyOf"),
        branches: [object([optional("a", leaf("string"))], { minProperties: true }), leaf("null")],
      }),
    ]),
    paths: ["workflow"],
  },
  {
    name: "an allOf that declares a property",
    enters: ["an optional property that rejects null"],
    root: object(
      [optional("a", leaf("string")), required("b", guard("allOf constraint", "string"))],
      { allOf: true }
    ),
  },
  {
    // `true` adds nothing: each name keeps the object's own schema and its supported keywords.
    name: "an allOf branch that declares a property again, as true",
    enters: ["an optional property that rejects null"],
    root: object(
      [optional("a", leaf("bounded number")), required("b", leaf("string with pattern"))],
      { allOf: true, allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true") }
    ),
  },
  {
    name: "an allOf branch that declares a nested object again, as true",
    enters: ["an optional property that rejects null"],
    root: object([optional("a", object([required("c", leaf("string with pattern"))]))], {
      allOf: true,
      allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true"),
    }),
  },
  {
    // The array keeps its items under the name, so a null inside them is still lifted and lowered.
    name: "an allOf branch that declares an array of objects again, as true",
    enters: ["an optional property that rejects null"],
    root: REDECLARED_ARRAY_ROOT,
  },
  {
    name: "an allOf branch that declares an optional false property",
    enters: ["an optional property that rejects null"],
    root: object([optional("a", leaf("string"))], {
      allOf: true,
      allOfExtra: ALL_OF_EXTRAS.indexOf("an optional property n that is false"),
    }),
  },
  ...RAW_SCHEMAS.map((raw, index) => ({
    name: raw.name,
    enters: raw.enters ?? ["an optional property that rejects null"],
    root: object([]),
    raw: index,
  })),
  {
    // The sanitizer widens an optional property at every depth, not only at the root.
    name: "nested objects and items with optional properties",
    enters: ["an optional property that rejects null", "a lifted value differs from its original"],
    root: object([
      optional("a", object([optional("b", leaf("string")), required("c", leaf("boolean"))])),
      required("id", object([optional("b", leaf("bounded number"))])),
      required("c", { kind: "array", items: object([optional("b", leaf("string"))]), bound: 0 }),
      required("kind", {
        kind: "array",
        items: object([optional("b", leaf("string"))]),
        bound: ARRAY_BOUNDS.indexOf("tuple"),
      }),
    ]),
  },
  {
    name: "optional properties whose null a type list, not or if decides",
    enters: ["an optional property that rejects null"],
    root: object([
      optional("a", leaf("string or number")),
      optional("b", leaf("not null")),
      optional("c", leaf("if any, then string")),
      optional("id", leaf("if string, else number")),
    ]),
  },
  {
    name: "an optional if without else, and const data that holds propertyNames",
    enters: ["an optional property that admits null", "an optional const"],
    root: object([
      optional("a", leaf("if string, then minLength")),
      optional("b", leaf("const object with a propertyNames key")),
    ]),
  },
  {
    // The first branch keeps the null and still fails: the second one decides, and drops it.
    name: "union branches that read the same null differently",
    enters: ["an optional property that rejects null"],
    root: object(
      (["a", "b", "c"] as const).map((name) =>
        optional(name, {
          kind: "union",
          keyword: 0,
          branches: [
            object([
              required("a", leaf("const string")),
              optional("b", nullable("type list", leaf("string"))),
            ]),
            object([optional("b", leaf("string"))]),
          ],
        })
      )
    ),
  },
  {
    name: "a nullable array of objects with optional properties",
    enters: ["an optional property that admits null"],
    root: object([
      optional(
        "a",
        nullable("anyOf with a null branch", {
          kind: "array",
          items: object([optional("b", leaf("string")), required("c", leaf("string"))]),
          bound: 0,
        })
      ),
    ]),
  },
];

/**
 * Shapes the random campaign found (coder/xum#8525). They come after every other constructed
 * history of a property, so the bases of the ones before them do not move.
 */
const UNION_ONE_OF = UNION_KEYWORDS.indexOf("oneOf");
const CAMPAIGN_SHAPES: readonly Shape[] = [
  {
    // An object matches only the second branch, until the drop leaves the first one {type: object}.
    name: "oneOf branches that propertyNames false tells apart",
    enters: [
      "an optional property that rejects null",
      "a value accepted only through a propertyNames the MCP sanitizer drops",
    ],
    paths: ["mcp"],
    root: object(
      (["a", "c", "id", "kind"] as const).map((name) =>
        optional(name, {
          kind: "union",
          keyword: UNION_ONE_OF,
          branches: [leaf("propertyNames false"), object([required("b", leaf("string"))])],
        })
      )
    ),
  },
  {
    // Every value holds b, a name the root does not declare.
    name: "a root anyOf branch that requires a name the root does not declare",
    enters: [],
    paths: ["mcp"],
    root: object([], { union: { keyword: 0, branches: [leaf("requires b")] } }),
  },
  {
    // The root of seed -431231141: the const pins a key the root does not declare.
    name: "a root anyOf branch whose const holds a key the root does not declare",
    enters: [],
    paths: ["mcp"],
    root: object([], {
      union: { keyword: 0, branches: [guard("not", "const object with a propertyNames key")] },
    }),
  },
  {
    // The root of seed -380687648.
    name: "a root anyOf of a const object and a nullable string",
    enters: [],
    paths: ["mcp"],
    root: object([], {
      union: {
        keyword: 0,
        branches: [
          leaf("const object with a propertyNames key"),
          nullable("type list", { kind: "union", keyword: 0, branches: [leaf("string")] }),
        ],
      },
    }),
  },
  {
    // Items that differ only in a key the first branch does not declare lift to the same item.
    name: "unique items that the lift makes equal",
    enters: [],
    paths: ["workflow"],
    root: object(
      (["a", "c", "kind"] as const).map((name) =>
        required(name, {
          kind: "array",
          items: {
            kind: "union",
            keyword: 0,
            branches: [
              object([optional("b", leaf("string"))]),
              object([required("c", leaf("string"))]),
            ],
          },
          bound: ARRAY_BOUNDS.indexOf("uniqueItems"),
        })
      )
    ),
  },
  {
    name: "a property-less oneOf branch that requires a name its object does not declare",
    enters: ["a composition beside properties below the root"],
    paths: ["workflow"],
    root: object([
      required(
        "a",
        object([], {
          union: { keyword: UNION_ONE_OF, branches: [leaf("requires b"), leaf("null enum")] },
        })
      ),
    ]),
  },
  {
    // The branch's additionalProperties judges the null written for an omitted b or c.
    name: "a property-less anyOf branch beside properties that rejects a written null",
    enters: [
      "a lift whose null a branch beside the properties rejects",
      "a composition beside properties below the root",
      "an optional property that admits null",
    ],
    paths: ["workflow"],
    root: object([
      required(
        "a",
        object(
          [
            optional("b", nullable("type list", leaf("string"))),
            optional("c", nullable("type list", leaf("string"))),
          ],
          { union: { keyword: 0, branches: [leaf("map of strings")] } }
        )
      ),
    ]),
  },
  {
    // The branch's propertyNames rejects the key itself, so S accepts a value only without it.
    name: "a property-less anyOf branch beside properties whose propertyNames rejects a written key",
    enters: [
      "a lift whose null a branch beside the properties rejects",
      "a composition beside properties below the root",
      "an optional property that admits null",
      "an optional prototype-named property",
      "a lifted value differs from its original",
    ],
    paths: ["workflow"],
    root: object([
      required(
        "a",
        object([optional("hasOwnProperty", nullable("type list", leaf("string")))], {
          union: { keyword: 0, branches: [leaf("propertyNames pattern")] },
        })
      ),
    ]),
  },
  {
    // The root's allOf declares a again, so the branch beside a's properties sits in an allOf.
    name: "a property-less anyOf branch, merged through allOf, that rejects a written null",
    enters: [
      "a composition beside properties below the root",
      "an optional property that admits null",
    ],
    paths: ["workflow"],
    root: object(
      [
        required(
          "a",
          object(
            [
              optional("b", nullable("type list", leaf("string"))),
              optional("c", nullable("type list", leaf("string"))),
            ],
            { union: { keyword: 0, branches: [leaf("map of strings")] } }
          )
        ),
      ],
      { allOf: true, allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true") }
    ),
  },
  {
    // The sanitizer drops the allOf branch's anyOf, so the provider accepts the lift (no state of
    // the lift's limit), and the host still enforces it.
    name: "a property-less anyOf branch inside an allOf branch that rejects a written null",
    enters: [
      "a composition beside properties below the root",
      "an optional property that admits null",
    ],
    paths: ["workflow"],
    root: object([
      required("a", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("allOf"),
        branches: [
          object(
            [
              optional("b", nullable("type list", leaf("string"))),
              optional("c", nullable("type list", leaf("string"))),
            ],
            { union: { keyword: 0, branches: [leaf("map of strings")] } }
          ),
        ],
      }),
    ]),
  },
  {
    // The host's Ajv does not validate the root field __proto__, and reads the branch's own
    // __proto__ key as one its additionalProperties: false forbids, so it matches no branch and
    // keeps the null written for constructor (seed 99 of the round trip's campaign).
    name: "an optional __proto__ in a oneOf branch that forbids undeclared keys",
    enters: [
      "an optional prototype-named property",
      "an optional property that admits null",
      "an optional property that rejects null",
    ],
    paths: ["workflow"],
    root: object([
      required("__proto__", {
        kind: "union",
        keyword: UNION_ONE_OF,
        branches: [
          object(
            [
              required("id", leaf("string")),
              optional("__proto__", leaf("enum with null")),
              optional("constructor", leaf("bounded number")),
            ],
            { extra: EXTRAS.indexOf("false") }
          ),
          leaf("null"),
        ],
      }),
    ]),
  },
  {
    // Only the second branch accepts {c: null}; once the host drops c's null, both branches
    // accept what is left, and oneOf rejects it (seed 2024 of the round trip's campaign).
    name: "oneOf branches that both accept what a dropped null leaves",
    enters: ["an optional property that admits null", "an optional property that rejects null"],
    paths: ["workflow"],
    root: object([
      required("b", {
        kind: "union",
        keyword: UNION_ONE_OF,
        branches: [object([optional("c", leaf("string"))]), object([optional("c", leaf("null"))])],
      }),
    ]),
  },
  {
    // The host keeps the null the lift writes for an omitted b (its schema accepts null), so
    // [{}, {b: null}] comes back as two equal items (seed 2024 of the round trip's campaign).
    name: "unique items that a kept null makes equal",
    enters: ["an optional property that admits null", "a lift that makes two unique items equal"],
    paths: ["workflow"],
    root: object(
      (["a", "c"] as const).map((name) =>
        required(name, {
          kind: "array",
          items: object([optional("b", leaf("null enum"))]),
          bound: ARRAY_BOUNDS.indexOf("uniqueItems"),
        })
      )
    ),
  },
  {
    // The allOf branch that declares no properties judges the null written for c as an
    // additional property (seed 2024 of the round trip's campaign).
    name: "a property-less allOf branch whose additionalProperties rejects a written null",
    enters: ["an optional property that admits null"],
    paths: ["workflow"],
    root: object([
      required("b", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("allOf"),
        branches: [
          object([optional("c", nullable("type list", leaf("string")))]),
          leaf("map of strings"),
        ],
      }),
    ]),
  },
  {
    // The branch's minProperties, a keyword the workflow path drops, rejects what dropping
    // kind's null leaves, so the lowering keeps the null (seed 7 of the faithful campaign).
    name: "an anyOf branch whose minProperties rejects what the null drop leaves",
    enters: ["an optional property that rejects null"],
    paths: ["workflow"],
    root: object([
      required("a", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("anyOf"),
        branches: [object([optional("kind", leaf("string"))], { minProperties: true })],
      }),
    ]),
  },
  {
    // The root's allOf declares toString again as true: the provider merges that into toString's
    // own anyOf, whose object branch strict mode closes, so the lift writes null for its omitted
    // b (seed 53 of the sound campaign).
    name: "an anyOf property that a root allOf branch declares again as true",
    enters: ["an optional property that rejects null"],
    paths: ["workflow"],
    root: object(
      [
        optional("toString", {
          kind: "union",
          keyword: UNION_KEYWORDS.indexOf("anyOf"),
          branches: [object([optional("b", leaf("free-form object"))]), leaf("null")],
        }),
        required("constructor", leaf("bounded number")),
      ],
      { allOf: true, allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true") }
    ),
  },
  {
    // c is an array typed only by an allOf: the sanitizer deletes the allOf and merges nothing
    // into a node that is no object, so the provider sends c as written (an open {}), the free-form
    // items keep their keys and arrive distinct (seed 61 of the round trip's campaign).
    name: "unique free-form items in an array an allOf types",
    enters: ["a lifted value differs from its original"],
    paths: ["workflow"],
    root: object([
      required("c", {
        kind: "union",
        keyword: UNION_KEYWORDS.indexOf("allOf"),
        branches: [
          {
            kind: "array",
            items: leaf("free-form object"),
            bound: ARRAY_BOUNDS.indexOf("uniqueItems"),
          },
        ],
      }),
    ]),
  },
  {
    // c requires a, which only its anyOf branch declares: a null the model sends on a is no
    // omission, so the provider schema must not admit it (seeds 7 and 61 of the faithful campaign).
    name: "a name the object requires that only its anyOf branch declares",
    enters: [NULL_ON_BRANCH_REQUIRED],
    paths: ["workflow"],
    root: object([required("c", leaf("requires a, which only its anyOf branch declares"))]),
  },
];

/** How many seeds after a base's own a constructed history tries to reach its named states. */
const SEED_TRIES = 64;

/**
 * The constructed histories of `shapes` on each of `paths`, entering the `states` they declare.
 * A base whose drawn values miss a named state (as `reached` reads the plan) moves to the next
 * seed that enters them all: a schema that admits few values can draw none in VALUE_ATTEMPTS
 * tries on a rare seed, and a constructed history must enter its states on every base (#8525's
 * seed sweep).
 */
function constructedSchemas(
  paths: readonly SchemaPath[],
  states: readonly string[],
  reached: (plan: SchemaPlan) => string[],
  shapes: readonly Shape[] = SHAPES
) {
  return paths.flatMap((path) =>
    shapes
      .filter((shape) => shape.paths?.includes(path) ?? true)
      .map((shape) => {
        const enters = [
          `a ${path} schema`,
          ...shape.enters.filter((state) => states.includes(state)),
        ];
        const at = (seed: number): SchemaHistory => ({
          path,
          root: shape.root,
          seed,
          raw: shape.raw ?? null,
        });
        const entersAll = (history: SchemaHistory): boolean => {
          const entered = reached(resolveSchema(history));
          return enters.every((state) => entered.includes(state));
        };
        return {
          name: `${shape.name} (${path})`,
          enters,
          build: (generated: SchemaHistory): SchemaHistory => {
            for (let k = 0; k < SEED_TRIES; k++) {
              const history = at((generated.seed + k) % 2 ** 31);
              if (entersAll(history)) return history;
            }
            return at(generated.seed);
          },
        };
      })
  );
}

// ---------------------------------------------------------------------------------------------
// "sound": every value the original accepts can be sent.
// ---------------------------------------------------------------------------------------------

const SOUND_STATES = [
  "a workflow schema",
  "a mcp schema",
  "a value accepted only through a propertyNames the MCP sanitizer drops",
  "a lift whose null a branch beside the properties rejects",
  // Since #8563 took liftEqualsItems out of the model's null filter, only histories in this state
  // show uniqueItems back in the workflow provider schema (the C2 decision undone).
  "a lift that makes two unique items equal",
  "an optional property that admits null",
  "an optional property that rejects null",
  "an optional const",
  "an optional prototype-named property",
  "a composition beside properties below the root",
];

oracleProperty({
  id: "json-schema-subset-sound",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#makeNullable",
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubsetSchema",
    "src/node/services/mcpClient.ts#declaredToolInputSchema",
  ],
  law: {
    statement:
      "For every schema S that the gate accepts (workflow) or that a server sends (MCP), and every value v that S accepts, the provider schema P accepts lift(v): v with null written for each omitted optional property reachable through properties and items, and without the keys a strict object no longer declares. So every optional field can be omitted by sending null.",
    authority: `${SANITIZER_DOCS} ${OPENAI_STRICT} Commit bad3c4f2f (#4206). ${DECISIONS}`,
    limits: `Properties inside composition branches and in $defs are not widened on the MCP path (schemaSanitizer.ts widenOptionalProperties). lift drops undeclared keys under a strict object: every workflow object, and the MCP root when the server sends no additionalProperties and the root holds no allOf, anyOf or oneOf (mcpClient.ts declaredToolInputSchema; ${DECIDED_1012}). An object-level oneOf or anyOf is not lifted on the MCP path: OpenAI runs such a tool non-strict (${DECIDED_0712}). A value that S accepts only through keys lift drops is outside the domain: S rejects it once they are gone (a const or an enum names them, or a oneOf or uniqueItems tells two values apart by them), and a closed object cannot carry them (coder/xum#8500). On the MCP path a value that S rejects once every propertyNames is gone is outside the domain too: the sanitizer drops propertyNames from every position the SDK reads, and inside a oneOf, a not or an if that can narrow the schema (a second oneOf branch starts to match) (coder/xum#8500; ${DECIDED_1012}). On the workflow path a value is outside the domain when a branch beside the properties accepts its object but rejects the lifted one for a null that lift writes: the branch declares no properties and stays as its author wrote it ("strict shape"), so its additionalProperties rules the declared properties too, and OpenAI runs that tool non-strict (coder/xum#8500; ${DECIDED_1012}). A workflow value with two items of a uniqueItems array that differ only by an omitted optional property and its null is inside the law: lifted they are equal, and the workflow provider schema drops uniqueItems (${DECIDED_1012}), so the limit coder/xum#8500 stated for it is gone (${DECIDED_1112}). Generated MCP schemas hold no $ref or $defs; one constructed history holds an optional $ref into definitions, which the sanitizer wraps as nullable. ${TOOL_SHAPE_LIMIT}`,
  },
  histories: {
    arbitrary: schemaHistory,
    runs: 60,
    fixedSeeds: [1],
    states: SOUND_STATES,
    measured: measuredBesides(SOUND_STATES),
    constructed: [
      ...constructedSchemas(PATHS, SOUND_STATES, schemaStates),
      ...constructedSchemas(PATHS, SOUND_STATES, schemaStates, CAMPAIGN_SHAPES),
    ],
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  // Outside the law (null): a value that S accepts only through keys that lift drops, or only
  // through a propertyNames that the MCP sanitizer drops, and a lift whose null a branch beside
  // the properties rejects.
  model: (plan) =>
    plan.values.map((value, index) =>
      onlyThroughDroppedKeys(plan, value) ||
      onlyThroughPropertyNames(plan, value) ||
      liftBreaksBranch(plan, value)
        ? null
        : plan.lifted[index]
    ),
  driver: async (plan, observe) => {
    await driveProvider(plan, observe);
  },
  check: (plan, observations, lifted) => {
    const provider = providerOrVerdict(plan, observations);
    if ("verdict" in provider) return provider.verdict;
    if ("skip" in provider) return pass;
    const index = lifted.findIndex((value) => value !== null && !accepts(provider.provider, value));
    return index === -1
      ? pass
      : violation(
          "provider schema",
          `the provider schema rejects ${canonical(lifted[index])}, the lift of ${canonical(plan.values[index])}`,
          "sound",
          { actual: provider.provider, expected: lifted[index] }
        );
  },
  calibrations: [
    {
      name: "the provider schema is the original, so an omitted optional field cannot be null",
      law: "sound",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "provider schema"
            ? { ...observation, value: { returned: encode(plan.schema) } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "faithful": what the model may send reaches the tool as its lowering, the host judges that
// lowering by the original, and only a degraded keyword lets a sendable value fail there.
// ---------------------------------------------------------------------------------------------

type Sent = { workflow: HostRecord } | { mcp: string; threw?: string };

const FAITHFUL_STATES = [
  "a workflow schema",
  "a mcp schema",
  "an optional property that admits null",
  "an optional property that rejects null",
  "an optional prototype-named property",
  NULL_ON_BRANCH_REQUIRED,
];

/** The schema as the host's Ajv reads it: a property named __proto__ is not declared. */
function hostView(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(hostView);
  if (!isRecord(schema)) return schema;
  return objectOf(
    Object.entries(schema).map(([key, value]): [string, Json] => [
      key,
      key === "properties" && isRecord(value)
        ? objectOf(
            Object.entries(value)
              .filter(([name]) => name !== "__proto__")
              .map(([name, inner]) => [name, hostView(inner)])
          )
        : hostView(value),
    ])
  );
}

/** Whether an object node of S (the root, or one that declares properties) holds anyOf or oneOf. */
const composedObject = (schema: Json): boolean =>
  [...positions(schema)].some(
    ({ schema: node, depth }) =>
      isRecord(node) &&
      (depth === 0 || isRecord(node.properties)) &&
      // An allOf branch constrains the same object, so its anyOf or oneOf is object-level too.
      [node, ...(Array.isArray(node.allOf) ? node.allOf : [])].some(
        (part) => isRecord(part) && (part.anyOf !== undefined || part.oneOf !== undefined)
      )
  );

/** A key Ajv's deep equality calls as a method when it is an object's own (coder/xum#8294). */
const hasMethodKey = (value: Json): boolean =>
  Array.isArray(value)
    ? value.some(hasMethodKey)
    : isRecord(value) &&
      (hasOwn(value, "valueOf") ||
        hasOwn(value, "toString") ||
        Object.values(value).some(hasMethodKey));

/** Whether Ajv may compare an object of the value that has an own valueOf or toString key. */
const comparesMethodKey = (schema: Json, value: Json): boolean =>
  hasMethodKey(value) &&
  [...positions(schema)].some(
    ({ schema: node }) =>
      isRecord(node) && (hasOwn(node, "const") || hasOwn(node, "enum") || node.uniqueItems === true)
  );
const METHOD_KEY_LIMIT = `A value with an own valueOf or toString key that a const, enum or uniqueItems compares is outside the domain: Ajv's deep equality (fast-deep-equal) calls them as methods and throws (${DECIDED_0712}; coder/xum#8294).`;

/** The first candidate whose host verdict, host value or received arguments break "faithful". */
function faithfulBreak(plan: SchemaPlan, provider: Json, sent: readonly Sent[]): Verdict {
  for (const [index, candidate] of plan.candidates.entries()) {
    if (!accepts(provider, candidate)) continue;
    const record = sent[index];
    const shown = canonical(candidate);
    if (record === undefined)
      return violation("sent", `the driver did not send ${shown}`, "faithful");
    if ("mcp" in record) {
      const lowered = lowerMcp(plan.schema, candidate);
      if (record.threw !== undefined)
        return violation("sent", `the MCP tool threw ${record.threw} for ${shown}`, "faithful");
      if (record.mcp === NOTHING)
        return violation("sent", `the server received nothing for ${shown}`, "faithful");
      const received = decode(record.mcp) as Json;
      const differ = differs(
        "sent",
        "faithful",
        received,
        lowered,
        `the server received ${canonical(received)} for ${shown}`
      );
      if (differ !== undefined) return differ;
      // On an object-level oneOf or anyOf, the "" and null drops can leave a value no branch
      // accepts: the limit decided for that shape.
      const dropped = canonical(received) !== canonical(candidate);
      if (!accepts(degradeMcp(plan.schema), received) && !(dropped && composedObject(plan.schema)))
        return violation(
          "sent",
          `the degraded server schema rejects ${canonical(received)}, sent as ${shown}`,
          "faithful"
        );
      continue;
    }
    if (comparesMethodKey(plan.schema, candidate)) continue;
    const lowered = lowerWorkflow(plan.schema, candidate);
    const owed = accepts(hostView(plan.schema), lowered);
    if (record.workflow.accepted !== owed)
      return violation(
        "sent",
        `the host ${record.workflow.accepted ? "accepted" : "rejected"} ${shown}, whose lowering ${canonical(lowered)} the schema ${owed ? "accepts" : "rejects"}`,
        "faithful"
      );
    if (record.workflow.accepted) {
      const value = decode(record.workflow.value) as Json;
      const stored =
        record.workflow.stored === NOTHING ? NOTHING : (decode(record.workflow.stored) as Json);
      const differ =
        differs(
          "sent",
          "faithful",
          value,
          lowered,
          `the host returned ${canonical(value)} for ${shown}`
        ) ??
        differs(
          "sent",
          "faithful",
          stored,
          lowered,
          `agent_report stored ${canonical(stored)} for ${shown}`
        );
      if (differ !== undefined) return differ;
    }
    // The degraded schema lowers the value by its own branches, as written: one that only a
    // dropped keyword (minProperties, not, if) or an own __proto__ key keeps from matching still
    // says which nulls stand for an omission.
    const degraded = degradeWorkflow(plan.schema);
    const within = lowerWorkflow(degraded, candidate, asWritten);
    if (!accepts(degraded, within))
      return violation(
        "sent",
        `the provider schema accepts ${shown}, whose lowering ${canonical(within)} even the degraded schema rejects`,
        "faithful"
      );
  }
  return pass;
}

oracleProperty({
  id: "json-schema-subset-faithful",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
    "src/common/utils/tools/workflowReportPayload.ts#normalizeWorkflowAgentReportPayloadForHostSchema",
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubset",
    "src/node/services/mcpServerManager.ts#sanitizeMCPToolArgs",
    "src/node/services/mcpServerManager.ts#rawInputSchema",
    "src/node/services/mcpClient.ts#declaredToolInputSchema",
  ],
  law: {
    statement:
      'For every S and every value w that the provider schema P accepts, the tool receives lower(w): w without the null of each optional property whose original schema rejects null (and, on the MCP path, without "" on an optional parameter), through properties and items, a value inside a composition matched to the first branch that validates. degrade(S), the original without the keywords its path states it drops, accepts lower(w) (on the workflow path, w lowered against degrade(S) itself), and the workflow host accepts w exactly when S accepts lower(w).',
    authority: `${HOST_NULL} ${SANITIZER_DOCS} OpenAI structured outputs, "Some type-specific keywords are not yet supported". ${DECISIONS}`,
    limits: `format is not validated (no format validator is installed). The MCP server is not run: what it receives is the observation. The workflow degrade table: allOf beyond object type, properties and required (${DECIDED_0812}), not, if/then/else, dependentRequired, dependentSchemas, minProperties, maxProperties, uniqueItems (${DECIDED_1012}) and oneOf's exclusivity (the gate reports a node that holds both anyOf and oneOf, ${DECIDED_0712}); the MCP table: minLength, maxLength, uniqueItems, minProperties, maxProperties, default, examples, deprecated, readOnly, writeOnly under properties, items, additionalProperties, anyOf, allOf and $defs, and propertyNames anywhere. On the workflow path degrade(S) lowers w by its own branches: a branch of S that only a dropped keyword (minProperties, not, if) keeps from validating still says which nulls stand for an omission (coder/xum#8500; ${DECIDED_1012}). The workflow host does not validate a field named __proto__: Ajv drops that name from properties as a prototype-pollution guard, so the host verdict reads S without it (${DECIDED_0712}). On the MCP path, an object-level oneOf or anyOf (on the object or in one of its allOf branches) can reject what the "" and null drops leave when a branch requires a dropped name (${DECIDED_0712}). The host's error wording and paths are not checked, only its verdict (${DECIDED_0712}). ${GATE_DOMAIN_LIMIT} ${TOOL_SHAPE_LIMIT} ${MCP_SPEC_LIMIT} ${METHOD_KEY_LIMIT}`,
  },
  histories: {
    arbitrary: schemaHistory,
    runs: 60,
    fixedSeeds: [1],
    states: FAITHFUL_STATES,
    measured: measuredBesides(FAITHFUL_STATES),
    constructed: [
      ...constructedSchemas(PATHS, FAITHFUL_STATES, schemaStates),
      ...constructedSchemas(PATHS, FAITHFUL_STATES, schemaStates, CAMPAIGN_SHAPES),
    ],
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  model: (plan) => plan.candidates,
  driver: async (plan, observe) => {
    const tool = await driveProvider(plan, observe);
    if (tool === undefined) return;
    const sent: Sent[] = [];
    for (const candidate of plan.candidates)
      sent.push(
        "host" in tool ? { workflow: await tool.host(candidate) } : await tool.send(candidate)
      );
    observe("sent", sent);
  },
  check: (plan, observations) => {
    const provider = providerOrVerdict(plan, observations);
    if ("verdict" in provider) return provider.verdict;
    if ("skip" in provider) return pass;
    return faithfulBreak(plan, provider.provider, observed<Sent[]>(observations, "sent") ?? []);
  },
  calibrations: [
    {
      name: "the host keeps the null of an optional enum field that the original rejects",
      law: "faithful",
      history: { constructed: "nullable forms that admit null in one keyword only (workflow)" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "sent"
            ? {
                ...observation,
                value: (observation.value as Sent[]).map(
                  (): Sent => ({ workflow: { accepted: false } })
                ),
              }
            : observation
        ),
    },
    {
      name: "the MCP strip passes the null of an optional string on",
      law: "faithful",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "sent"
            ? {
                ...observation,
                value: plan.candidates.map((candidate): Sent => ({ mcp: encode(candidate) })),
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "round trip": the host gives back what was meant.
// ---------------------------------------------------------------------------------------------

/**
 * A value the workflow schema accepts, as the host owes it back after the model sent its lift:
 * undeclared keys of strict objects gone, every declared value kept, and an omitted optional
 * property whose schema accepts null present as null (an explicit null and an omission look the
 * same in strict mode, and the null is kept wherever the original accepts it).
 */
function roundTrip(schema: Json, value: Json, nulls = true): Json {
  if (!isRecord(schema)) return value;
  const object = isRecord(value) ? workflowObject(schema) : undefined;
  if (object !== undefined && isRecord(value))
    return objectOf(
      Array.from(object.properties).flatMap(([name, propSchema]): [string, Json][] =>
        hasOwn(value, name)
          ? [[name, roundTrip(propSchema, value[name], nulls)]]
          : nulls && !object.required.has(name) && acceptsNull(propSchema)
            ? [[name, null]]
            : []
      )
    );
  if (Array.isArray(value) && schema.items !== undefined)
    return mapItems(schema.items, value, (items, item) => roundTrip(items, item, nulls));
  const branch = branchesOf(schema).find((option) => accepts(option, value));
  return branch === undefined ? value : roundTrip(branch, value, nulls);
}

const workflowHistory: fc.Arbitrary<SchemaHistory> = fc.record({
  path: fc.constant("workflow" as const),
  root: objectArb,
  seed: fc.nat(),
  raw: rawSchemaArb,
});
const ROUND_TRIP_STATES = [
  "a workflow schema",
  "a lifted value differs from its original",
  "a lift whose null a branch beside the properties rejects",
  "an optional property that admits null",
  "an optional prototype-named property",
];

oracleProperty({
  id: "json-schema-subset-round-trip",
  owns: [
    "src/common/utils/tools/workflowReportPayload.ts#normalizeWorkflowAgentReportPayloadForHostSchema",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubset",
  ],
  law: {
    statement:
      "For every workflow output schema S the gate accepts and every value v that S accepts, the host accepts lift(v) and returns v: undeclared keys dropped, every declared value kept, and an explicit null kept where S accepts it.",
    authority: `${HOST_NULL} agent_report.test.ts (strict-provider nulls for optional fields, nullable branch values kept). ${DECISIONS}`,
    limits: `A value inside a composition is matched to the first branch that validates (workflowReportPayload.ts), so the host may give back that branch's lowering. An omitted optional property whose schema accepts null comes back as null. A value that S accepts only because of undeclared keys (minProperties met by them) is outside the round trip (${DECIDED_0712}). So is a value that a branch beside the properties (on the object or in one of its allOf branches) accepts but rejects once an omitted optional property comes back as the null its schema accepts: the branch declares no properties and stays as its author wrote it ("strict shape"), so its additionalProperties rules the declared properties too (coder/xum#8500; ${DECIDED_1012}). So is a value with two items of a uniqueItems array that differ only by an omitted optional property and the null its schema accepts: both come back with the null, equal (coder/xum#8500; ${DECIDED_1012}). So is a value whose lowering keeps an own __proto__ key where its object forbids undeclared keys: the host's Ajv drops that name from properties and reads the key as undeclared (${DECIDED_0712}). Strict mode writes every declared property, null for an omitted one, and the host drops the null where the property's schema rejects it; two more limits follow (${DECIDED_1012}). For every v whose lift the host lowers to a value that two branches of a oneOf accept (the drop leaves what both read alike), v is outside the round trip. For every v whose lift the host lowers to an object whose allOf branch rejects a key or the null written for it through propertyNames or additionalProperties, v is outside the round trip. The faithful law still judges the host's verdict on each of these. ${GATE_DOMAIN_LIMIT} ${METHOD_KEY_LIMIT}`,
  },
  histories: {
    arbitrary: workflowHistory,
    runs: 60,
    fixedSeeds: [1],
    states: ROUND_TRIP_STATES,
    measured: measuredBesides(ROUND_TRIP_STATES),
    constructed: [
      ...constructedSchemas(["workflow"], ROUND_TRIP_STATES, schemaStates).filter(
        (history) => history.enters.length > 1
      ),
      ...constructedSchemas(["workflow"], ROUND_TRIP_STATES, schemaStates, CAMPAIGN_SHAPES),
    ],
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  // Outside the round trip: a value that S accepts only because of keys a strict object does not
  // declare (the host rejects what remains once they are dropped), a value whose kept null a
  // branch beside the properties rejects or makes two unique items equal, a lowering that keeps an own
  // __proto__ key where the object forbids undeclared ones (the host's Ajv reads it as one), a
  // lowering that two oneOf branches accept or whose keys an allOf branch rejects, and a value
  // whose own valueOf or toString key Ajv may compare.
  model: (plan) =>
    plan.values.map((value, index) => {
      const lowered = lowerWorkflow(plan.schema, plan.lifted[index]);
      // The lowering by S's own branches counts too: a branch whose kept __proto__ key the host
      // reads as undeclared is one the host does not match, so its lowering stops short of it.
      const keepsProtoKey = [
        lowered,
        lowerWorkflow(plan.schema, plan.lifted[index], asWritten),
      ].some(
        (lowering) => accepts(plan.schema, lowering) && !accepts(hostView(plan.schema), lowering)
      );
      const outside =
        !accepts(hostView(plan.schema), roundTrip(plan.schema, value, false)) ||
        nullBreaksBranch(plan.schema, value, roundTrip, hostView, allOfClosure) ||
        nullsEqualItems(plan.schema, value, roundTrip) ||
        keepsProtoKey ||
        oneOfMatchesTwice(plan.schema, value) ||
        allOfBranchRejectsKeys(plan.schema, value) ||
        comparesMethodKey(plan.schema, plan.lifted[index]);
      return outside ? null : [canonical(roundTrip(plan.schema, value)), canonical(lowered)];
    }),
  driver: async (plan, observe) => {
    const tool = await driveProvider(plan, observe);
    if (tool === undefined || !("host" in tool)) return;
    const sent: HostRecord[] = [];
    for (const value of plan.lifted) sent.push(await tool.host(value));
    observe("returned", sent);
  },
  check: (plan, observations, owed) => {
    const provider = providerOrVerdict(plan, observations);
    if ("verdict" in provider) return provider.verdict;
    if ("skip" in provider) return pass;
    const sent = observed<HostRecord[]>(observations, "returned") ?? [];
    for (const [index, allowed] of owed.entries()) {
      if (allowed === null) continue;
      const record = sent[index];
      const shown = canonical(plan.lifted[index]);
      if (!record?.accepted)
        return violation(
          "returned",
          `the host rejected ${shown}, the lift of ${canonical(plan.values[index])}`,
          "round trip"
        );
      for (const [what, text] of [
        ["returned", record.value],
        ["stored", record.stored],
      ] as const) {
        const got = text === NOTHING ? NOTHING : canonical(decode(text));
        if (!allowed.includes(got))
          return violation("returned", `the host ${what} ${got} for ${shown}`, "round trip", {
            actual: got,
            expected: allowed[0],
          });
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "an absent constructor field comes back as Object's constructor",
      law: "round trip",
      history: {
        constructed: "optional properties named after Object.prototype members (workflow)",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "returned"
            ? {
                ...observation,
                value: (observation.value as HostRecord[]).map(
                  (record): HostRecord =>
                    record.accepted
                      ? {
                          accepted: true,
                          value: encode({
                            ...(decode(record.value) as JsonObject),
                            constructor: "[function Object]",
                          }),
                          stored: record.stored,
                        }
                      : record
                ),
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "strict shape": the workflow provider schema follows OpenAI's documented strict rules.
// ---------------------------------------------------------------------------------------------

const STRICT_STATES = ["a workflow schema", "a composition beside properties below the root"];

const NULLABLE_FORMS =
  'Nullable forms: an optional property, reached through properties and single items, whose schema X states a type, an enum, an anyOf or a oneOf is made nullable in place: null is added once to the type and to the enum X states, and an anyOf or oneOf with no branch that admits null gets a {type: "null"} branch in place, not the wrapper (one branch, last, and none when a branch admits null; the workflow sends a oneOf as an anyOf); an X that already admits null keeps its type and enum as written (and the schema true stays true); and the wrapper {anyOf: [Y, {type: "null"}]} appears only where widening Y that way still leaves it rejecting null.';
const NULLABLE_FORMS_AUTHORITY = `Nullable forms: ${DECIDED_0812}; OpenAI's strict-mode rule on null as a type option (above); schemaSanitizer.ts makeNullable: "Every declared constraint is widened together ... a schema that cannot be widened in place ... is wrapped". The null branch in place: #4206 (bad3c4f2f, "preserve optional MCP arguments under OpenAI strict mode") and its test in schemaSanitizer.test.ts, where an optional filter {anyOf: [string, number]} is sent as {anyOf: [{type: "string"}, {type: "number"}, {type: "null"}]}; ${DECIDED_0812}.`;
const NULLABLE_FORMS_LIMIT = `Nullable forms: a schema that states none of type, enum, anyOf and oneOf (const, not, if, allOf) only has to admit null ("sound"). Whether a branch admits null is read on the branch the provider schema sends, after stripping. A property an allOf branch declares again is read by "sound" only.`;

/** The trace with its provider schema decoded, changed by `edit`, and encoded again. */
function withProvider<T extends { checkpoint: string; value: unknown }>(
  trace: readonly T[],
  edit: (provider: JsonObject) => void
): T[] {
  return trace.map((observation) => {
    if (
      observation.checkpoint !== "provider schema" ||
      !("returned" in (observation.value as Outcome<string>))
    )
      return observation;
    const provider = decode((observation.value as { returned: string }).returned) as JsonObject;
    edit(provider);
    return { ...observation, value: { returned: encode(provider) } };
  });
}

/** The nullable-form calibrations: a needless wrapper, a wrapped true, and a doubled null. */
function nullableFormCalibrations(law: string, path: SchemaPath) {
  // Property a is an optional "string with pattern": made nullable in place, as {type: ["string", "null"]}.
  const history = { constructed: `OpenAI's supported string and number keywords (${path})` };
  const property = (provider: JsonObject): JsonObject =>
    (provider.properties as JsonObject).a as JsonObject;
  return [
    {
      name: `the provider schema wraps an optional string whose type could take null (${path})`,
      law,
      history,
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        withProvider(trace, (provider) => {
          (provider.properties as JsonObject).a = {
            anyOf: [{ ...property(provider), type: "string" }, { type: "null" }],
          };
        }),
    },
    {
      // Property a of this shape is the schema true.
      name: `the provider schema wraps the schema true (${path})`,
      law,
      history: { constructed: `true and false subschemas (${path})` },
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        withProvider(trace, (provider) => {
          (provider.properties as JsonObject).a = { anyOf: [true, { type: "null" }] };
        }),
    },
    {
      name: `the provider schema adds null to a type twice (${path})`,
      law,
      history,
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        withProvider(trace, (provider) => {
          property(provider).type = ["string", "null", "null"];
        }),
    },
    {
      // Property a is an optional anyOf of two objects: it gets a null branch, in place.
      name: `the provider schema wraps an optional anyOf that could take a null branch (${path})`,
      law,
      history: { constructed: `union branches that read the same null differently (${path})` },
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        withProvider(trace, (provider) => {
          const branches = property(provider).anyOf as Json[];
          (provider.properties as JsonObject).a = {
            anyOf: [{ anyOf: branches.slice(0, -1) }, { type: "null" }],
          };
        }),
    },
    {
      // Property c is an optional string whose anyOf already has a null branch.
      name: `the provider schema adds a null branch to an anyOf that admits null (${path})`,
      law,
      history: { constructed: `nullable forms that admit null in one keyword only (${path})` },
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        withProvider(trace, (provider) => {
          const c = (provider.properties as JsonObject).c as JsonObject;
          c.anyOf = [...(c.anyOf as Json[]), { type: "null" }];
        }),
    },
  ];
}

oracleProperty({
  id: "json-schema-subset-strict-shape",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#makeNullable",
  ],
  law: {
    statement: `For every workflow output schema S the gate accepts, every object in the provider schema P (type "object", a type list holding "object", or a properties map) has additionalProperties: false and requires exactly its property names; P holds no allOf, not, if, then, else, dependentRequired, dependentSchemas or oneOf; P's root is an object without anyOf; and every keyword on OpenAI's supported list that S puts on a property survives into P. ${NULLABLE_FORMS}`,
    authority: `${OPENAI_STRICT} schemaSanitizer.ts sanitizeWorkflowAgentReportSchemaForOpenAI: "keeps supported constraints (pattern, numeric bounds, array bounds, enum, anyOf) but removes unsupported composition/annotation keys and makes object schemas strict". ${DECISIONS} ${NULLABLE_FORMS_AUTHORITY}`,
    limits: `The workflow path only: the MCP path sends strict omitted and relies on OpenAI's own normalization ("MCP shape" reads its provider schema). The size limits are the gate's ("reported"). An anyOf branch that declares no properties, beside an object that does (and a property-less anyOf branch inside it), stays as its author wrote it, so OpenAI runs that tool non-strict (${DECIDED_0712}). ${NULLABLE_FORMS_LIMIT}`,
  },
  histories: {
    arbitrary: workflowHistory,
    runs: 60,
    fixedSeeds: [1],
    states: STRICT_STATES,
    measured: measuredBesides(STRICT_STATES),
    constructed: constructedSchemas(["workflow"], STRICT_STATES, schemaStates),
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  model: () => undefined,
  driver: async (plan, observe) => {
    await driveProvider(plan, observe);
  },
  check: (plan, observations) => {
    const provider = providerOrVerdict(plan, observations);
    if ("verdict" in provider) return provider.verdict;
    if ("skip" in provider) return pass;
    const broken =
      strictShapeBreak(provider.provider, plan.schema) ??
      nullableFormBreak(plan.schema, provider.provider, "anyOf");
    return broken === undefined ? pass : violation("provider schema", broken, "strict shape");
  },
  calibrations: [
    {
      name: "a nested object keeps additionalProperties open",
      law: "strict shape",
      history: { constructed: "a nullable array of objects with optional properties (workflow)" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "provider schema" &&
          "returned" in (observation.value as Outcome<string>)
            ? {
                ...observation,
                value: {
                  returned: (observation.value as { returned: string }).returned.replaceAll(
                    '"additionalProperties":false',
                    '"additionalProperties":true'
                  ),
                },
              }
            : observation
        ),
    },
    ...nullableFormCalibrations("strict shape", "workflow"),
  ],
});

// ---------------------------------------------------------------------------------------------
// "MCP shape": the MCP provider schema holds nothing the sanitizer strips, and the root mcpClient
// declares.
// ---------------------------------------------------------------------------------------------

const MCP_SHAPE_STATES = [
  "a mcp schema",
  "a keyword the MCP sanitizer strips",
  "a propertyNames",
  "an MCP root mcpClient closes",
];

function mcpShapeStates(plan: SchemaPlan): string[] {
  const states = schemaStates(plan);
  if (keptStrippedKeyword(plan.schema) !== undefined)
    states.push("a keyword the MCP sanitizer strips");
  if (
    [...positions(plan.schema)].some(
      ({ schema }) => isRecord(schema) && hasOwn(schema, "propertyNames")
    )
  )
    states.push("a propertyNames");
  if (mcpRootClosed(plan.schema)) states.push("an MCP root mcpClient closes");
  return states;
}

const mcpHistory: fc.Arbitrary<SchemaHistory> = fc.record({
  path: fc.constant("mcp" as const),
  root: objectArb,
  seed: fc.nat(),
  raw: rawSchemaArb,
});

oracleProperty({
  id: "json-schema-subset-mcp-shape",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#makeNullable",
    "src/node/services/mcpClient.ts#declaredToolInputSchema",
  ],
  law: {
    statement: `For every MCP server schema S, the provider schema P holds none of the ten keywords the MCP sanitizer strips (${[...MCP_DEGRADED].join(", ")}) at its root or under properties, items, additionalProperties, anyOf, allOf, definitions and $defs, and no propertyNames in any schema position; P's root has a properties map and, when S sends no additionalProperties and its root holds no allOf, anyOf or oneOf, additionalProperties: false. ${NULLABLE_FORMS}`,
    authority: `schemaSanitizer.ts stripUnsupportedProperties: "Only positions where deleting a keyword widens the schema are walked: properties, items, additionalProperties, anyOf, allOf, definitions and $defs"; dropPropertyNames: "@ai-sdk/openai throws UnsupportedFunctionalityError for a boolean or non-string one"; mcpClient.ts declaredToolInputSchema: "default to false only when absent, matching the previous @ai-sdk/mcp behavior for strict providers". ${OPENAI_STRICT} ${DECISIONS} The law itself: ${DECIDED_0812}. A root that holds allOf, anyOf or oneOf stays open: ${DECIDED_1012}. ${NULLABLE_FORMS_AUTHORITY}`,
    limits: `The strip leaves oneOf, not, if/then/else, patternProperties, dependencies, contains and additionalItems as the server wrote them (a deletion there can narrow the schema), so only the walked positions are read. A server-declared additionalProperties is sent as written, and a root that holds allOf, anyOf or oneOf stays open: "sound" judges the values each admits. Tuple items are not widened on the MCP path. ${NULLABLE_FORMS_LIMIT} ${TOOL_SHAPE_LIMIT}`,
  },
  histories: {
    arbitrary: mcpHistory,
    runs: 60,
    fixedSeeds: [1],
    states: MCP_SHAPE_STATES,
    measured: measuredBesides(MCP_SHAPE_STATES),
    constructed: [
      ...constructedSchemas(["mcp"], MCP_SHAPE_STATES, mcpShapeStates),
      ...constructedSchemas(["mcp"], MCP_SHAPE_STATES, mcpShapeStates, CAMPAIGN_SHAPES),
    ],
  },
  resolve: resolveSchema,
  reached: mcpShapeStates,
  model: () => undefined,
  driver: async (plan, observe) => {
    await driveProvider(plan, observe);
  },
  check: (plan, observations) => {
    const provider = providerOrVerdict(plan, observations);
    if ("verdict" in provider) return provider.verdict;
    if ("skip" in provider) return pass;
    const broken = mcpShapeBreak(provider.provider, plan.schema);
    return broken === undefined ? pass : violation("provider schema", broken, "MCP shape");
  },
  calibrations: [
    {
      // Property id is an optional "string with minLength".
      name: "the driver skips the strip",
      law: "MCP shape",
      history: { constructed: "OpenAI's supported integer and array keywords (mcp)" },
      corrupt: (trace, plan) =>
        withProvider(trace, (provider) => {
          const restore = (into: Json, from: Json): void => {
            const target = wrappedInner(into) ?? into;
            if (!isRecord(target) || !isRecord(from)) return;
            for (const keyword of MCP_DEGRADED)
              if (from[keyword] !== undefined) target[keyword] = from[keyword];
          };
          restore(provider, plan.schema);
          const servers = isRecord(plan.schema.properties) ? plan.schema.properties : {};
          for (const [name, inner] of Object.entries(servers))
            restore((provider.properties as JsonObject)[name], inner);
        }),
    },
    {
      name: "the provider schema keeps propertyNames",
      law: "MCP shape",
      history: { constructed: "propertyNames false and integer-typed (mcp)" },
      corrupt: (trace) =>
        withProvider(trace, (provider) => {
          provider.propertyNames = { pattern: "^[a-z]+$" };
        }),
    },
    {
      name: "the client leaves the root open",
      law: "MCP shape",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace) =>
        withProvider(trace, (provider) => {
          delete provider.additionalProperties;
        }),
    },
    {
      name: "the root loses its properties map",
      law: "MCP shape",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace) =>
        withProvider(trace, (provider) => {
          delete provider.properties;
        }),
    },
    ...nullableFormCalibrations("MCP shape", "mcp"),
  ],
});

// ---------------------------------------------------------------------------------------------
// "reported": the gate's verdict for any JSON value given as a workflow output schema.
// ---------------------------------------------------------------------------------------------

const GATE_FEATURES = [
  "none",
  "$ref keyword",
  "$ref under not",
  "$ref under dependencies",
  "$ref as a property name",
  "$ref in enum data",
  "$ref in const data",
  "$ref in default data",
  "$ref in examples data",
  "$ref inside an unknown keyword",
  "draft-07 $schema",
  "draft-07 $schema without #",
  "2019-09 $schema",
  "2020-12 $schema",
  "draft-04 $schema",
  "garbage $schema",
  "root anyOf",
  "root oneOf",
  "an anyOf beside a oneOf on a property",
  "an anyOf beside a oneOf under not",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "prefixItems",
  "a 2019 keyword as a property name",
  "a shared $id",
  "10 nesting levels",
  "11 nesting levels",
  "31 nesting levels",
  "32 nesting levels",
  "64 subschemas deep",
  "65 subschemas deep",
  "a property-name list 65 subschemas deep",
  "5,000 properties",
  "5,001 properties",
  "1,000 enum values",
  "1,001 enum values",
  "a root type list",
  "an untyped root",
  "a branch declaring properties beside properties",
  "a nested branch declaring properties beside properties",
  "a property-less branch beside properties",
  "a required name the object does not declare",
  "a required name declared through allOf",
  "a typed branch requiring a name beside properties",
  "a required name under not",
  "an invalid keyword value",
  "an invalid keyword value that still compiles",
  "a pattern that does not compile",
  "$ref under additionalItems",
  "$ref under contains",
  "$ref under additionalProperties",
  "$ref under propertyNames",
  "$ref under if",
  "$ref under then",
  "$ref under else",
  "$ref under tuple items",
  "$ref under patternProperties",
  "$ref under definitions",
  "$ref under $defs",
  "null subschemas",
  "an anyOf branch requiring a name it does not declare",
  "a oneOf branch requiring a name it does not declare",
  "an allOf property requiring a name it does not declare",
  "an untyped object requiring a name it does not declare",
  "a root requiring a name it does not declare",
  "a JSON value",
] as const;
type GateFeature = (typeof GATE_FEATURES)[number];
const featureNamed = (name: GateFeature): number => GATE_FEATURES.indexOf(name);

interface GateInput {
  root: ObjectSpec;
  feature: number;
  value: Json;
}
interface GateHistory {
  inputs: GateInput[];
}

/** Objects nested `levels` deep through `properties`, the root included. */
function nestedObjects(levels: number): JsonObject {
  let schema: JsonObject = { type: "object", properties: { leaf: { type: "string" } } };
  for (let level = 1; level < levels; level++)
    schema = { type: "object", properties: { next: schema } };
  return schema;
}
/** A root whose deepest subschema is `depth` steps down a chain of `items`. */
function deepItems(depth: number, innermost: Json = { type: "string" }): JsonObject {
  let schema: Json = innermost;
  for (let step = 1; step < depth; step++) schema = { type: "array", items: schema };
  return { type: "object", properties: { chain: schema } };
}

const SCHEMA_URIS: Partial<Record<GateFeature, string>> = {
  "draft-07 $schema": "http://json-schema.org/draft-07/schema#",
  "draft-07 $schema without #": "http://json-schema.org/draft-07/schema",
  "2019-09 $schema": "https://json-schema.org/draft/2019-09/schema",
  "2020-12 $schema": "https://json-schema.org/draft/2020-12/schema",
  "draft-04 $schema": "http://json-schema.org/draft-04/schema#",
  "garbage $schema": "not a schema",
};

/** A $ref into the root's definitions, which `resolvable` adds. */
const REF: JsonObject = { $ref: "#/definitions/x" };
const resolvable = (schema: JsonObject): JsonObject => ({
  ...schema,
  definitions: { x: { type: "string" } },
});

function gateSchemaOf(input: GateInput): Json {
  const feature = GATE_FEATURES[input.feature];
  const base: JsonObject = { ...objectSchemaOf(input.root), type: "object" };
  const withProperty = (name: string, schema: Json): JsonObject => ({
    ...base,
    properties: { ...(isRecord(base.properties) ? base.properties : {}), [name]: schema },
  });
  const uri = SCHEMA_URIS[feature];
  if (uri !== undefined) return { $schema: uri, ...base };
  switch (feature) {
    case "none":
      return base;
    case "$ref keyword":
      return {
        ...withProperty("r", { $ref: "#/definitions/x" }),
        definitions: { x: { type: "string" } },
      };
    // These two resolve too, so only the gate's own rule can report them.
    case "$ref under not":
      return resolvable(withProperty("r", { not: REF }));
    case "$ref under dependencies":
      return resolvable(withProperty("r", { type: "object", dependencies: { a: REF, b: ["a"] } }));
    case "$ref as a property name":
      return withProperty("$ref", { type: "string" });
    case "$ref in enum data":
      return withProperty("r", { enum: [{ $ref: "x" }, "a"] });
    case "$ref in const data":
      return withProperty("r", { const: { $ref: "x" } });
    case "$ref in default data":
      return withProperty("r", { type: "object", default: { $ref: "x" } });
    case "$ref in examples data":
      return withProperty("r", { type: "string", examples: [{ $ref: "x" }] });
    case "$ref inside an unknown keyword":
      return withProperty("r", { type: "string", "x-meta": { $ref: "x" } });
    case "root anyOf":
      return { ...base, anyOf: [{ type: "object" }] };
    case "root oneOf":
      return { ...base, oneOf: [{ required: [] }] };
    case "an anyOf beside a oneOf on a property":
      return withProperty("r", { anyOf: [{ type: "string" }], oneOf: [{ type: "integer" }] });
    case "an anyOf beside a oneOf under not":
      // A schema position the provider schema drops: the gate reports the node anyway.
      return withProperty("r", {
        type: "string",
        not: { anyOf: [{ maxLength: 1 }], oneOf: [{ minLength: 3 }] },
      });
    case "dependentRequired":
      return { ...base, dependentRequired: { a: ["b"] } };
    case "dependentSchemas":
      return withProperty("r", { type: "object", dependentSchemas: { a: { required: ["b"] } } });
    case "unevaluatedProperties":
      return { ...base, unevaluatedProperties: false };
    case "prefixItems":
      return withProperty("r", { type: "array", prefixItems: [{ type: "string" }] });
    case "a 2019 keyword as a property name":
      return withProperty("dependentRequired", { type: "string" });
    case "a shared $id":
      return { $id: "result", ...base };
    case "10 nesting levels":
      return nestedObjects(10);
    case "11 nesting levels":
      return nestedObjects(11);
    case "31 nesting levels":
      return nestedObjects(31);
    case "32 nesting levels":
      return nestedObjects(32);
    case "64 subschemas deep":
      return deepItems(64);
    case "65 subschemas deep":
      return deepItems(65);
    case "a property-name list 65 subschemas deep":
      // A dependencies list holds property names, not a schema: it adds no depth.
      return deepItems(64, { dependencies: { a: ["b"] } });
    case "5,000 properties":
    case "5,001 properties": {
      const count = feature === "5,000 properties" ? 5000 : 5001;
      return {
        type: "object",
        properties: objectOf(
          Array.from({ length: count }, (_, i) => [`p${i}`, { type: "string" }])
        ),
      };
    }
    case "1,000 enum values":
    case "1,001 enum values": {
      const count = feature === "1,000 enum values" ? 1000 : 1001;
      return {
        type: "object",
        properties: { e: { enum: Array.from({ length: count }, (_, i) => i) } },
      };
    }
    case "a root type list":
      return { ...base, type: ["object", "null"] };
    case "a branch declaring properties beside properties":
      return withProperty("r", {
        type: "object",
        properties: { b: { type: "string" } },
        anyOf: [{ type: "object", properties: { c: { type: "string" } } }],
      });
    case "a nested branch declaring properties beside properties":
      return withProperty("r", {
        type: "object",
        allOf: [{ properties: { b: { type: "string" } } }],
        oneOf: [{ anyOf: [{ properties: { c: { type: "string" } } }] }, { type: "object" }],
      });
    case "a property-less branch beside properties":
      return withProperty("r", {
        type: "object",
        properties: { b: { type: "string" } },
        anyOf: [{ type: "object" }, { required: ["b"] }],
      });
    case "a required name the object does not declare":
      return withProperty("r", {
        type: "array",
        items: { allOf: [{ required: ["a"] }, { type: "object" }] },
      });
    case "a required name declared through allOf":
      return withProperty("r", {
        type: "object",
        required: ["m"],
        allOf: [{ properties: { m: { type: "string" } } }],
      });
    case "a typed branch requiring a name beside properties":
      return withProperty("r", {
        type: "object",
        properties: { b: { type: "string" } },
        anyOf: [{ type: "object", required: ["b"] }],
      });
    case "a required name under not":
      return withProperty("r", { type: "string", not: { type: "object", required: ["x"] } });
    case "an untyped root":
      return objectOf(Object.entries(base).filter(([key]) => key !== "type"));
    case "an invalid keyword value":
      return withProperty("v", { type: "nope" });
    case "an invalid keyword value that still compiles":
      // The meta-schema rejects a negative minLength; Ajv compiles it without that check.
      return withProperty("v", { type: "string", minLength: -1 });
    case "a pattern that does not compile":
      return withProperty("v", { type: "string", pattern: "(" });
    // Each $ref below resolves, so only the gate's own rule can report it: Ajv compiles it.
    case "$ref under additionalItems":
      return resolvable(withProperty("r", { type: "array", items: [{}], additionalItems: REF }));
    case "$ref under contains":
      return resolvable(withProperty("r", { type: "array", contains: REF }));
    case "$ref under additionalProperties":
      return resolvable(withProperty("r", { type: "object", additionalProperties: REF }));
    case "$ref under propertyNames":
      return resolvable(withProperty("r", { type: "object", propertyNames: REF }));
    case "$ref under if":
      return resolvable(withProperty("r", { if: REF }));
    case "$ref under then":
      return resolvable(withProperty("r", { if: {}, then: REF }));
    case "$ref under else":
      return resolvable(withProperty("r", { if: {}, else: REF }));
    case "$ref under tuple items":
      return resolvable(withProperty("r", { type: "array", items: [REF] }));
    case "$ref under patternProperties":
      return resolvable(withProperty("r", { type: "object", patternProperties: { "^x": REF } }));
    case "$ref under definitions":
      return { ...base, definitions: { d: REF, x: { type: "string" } } };
    case "$ref under $defs":
      return resolvable({ ...base, $defs: { d: REF } });
    case "null subschemas":
      // Each helper that walks subschemas meets a null: the gate must still return a result.
      return withProperty("r", { properties: { s: null }, allOf: [null], required: ["s"] });
    case "an anyOf branch requiring a name it does not declare":
      return withProperty("r", { anyOf: [{ type: "object", required: ["x"] }] });
    case "a oneOf branch requiring a name it does not declare":
      return withProperty("r", { oneOf: [{ type: "object", required: ["x"] }] });
    case "an allOf property requiring a name it does not declare":
      return withProperty("r", {
        type: "object",
        allOf: [{ properties: { s: { type: "object", required: ["x"] } } }],
      });
    case "an untyped object requiring a name it does not declare":
      return withProperty("r", { properties: { s: {} }, required: ["x"] });
    case "a root requiring a name it does not declare":
      return { ...base, required: ["x"] };
    case "a JSON value":
      return input.value;
  }
  throw new Error(`unreachable gate feature ${feature}`);
}

const gateInput: fc.Arbitrary<GateInput> = fc.record({
  root: objectArb,
  // Most draws keep the generated schema as it is, so the meta-schema and compile paths run too.
  feature: fc.oneof(
    { weight: 3, arbitrary: fc.constant(featureNamed("none")) },
    { weight: 2, arbitrary: fc.nat({ max: GATE_FEATURES.length - 1 }) }
  ),
  value: fc.jsonValue({ maxDepth: 3 }) as fc.Arbitrary<Json>,
});
const gateHistory: fc.Arbitrary<GateHistory> = fc.record({
  inputs: fc.array(gateInput, { minLength: 1, maxLength: 3 }),
});

const GATE_STATES = [
  "a schema the gate accepts",
  "a schema the gate reports",
  "a $schema other than draft-07",
  "$ref in data or a property name",
  "two schemas share an $id",
  "a size limit",
  "a composition beside properties",
  "an anyOf beside a oneOf",
];
function gateStates(plan: GateHistory): string[] {
  const states = new Set<string>();
  const features = plan.inputs.map((input) => GATE_FEATURES[input.feature]);
  for (const input of plan.inputs)
    states.add(
      gateReport(gateSchemaOf(input)) === undefined
        ? "a schema the gate accepts"
        : "a schema the gate reports"
    );
  if (features.some((feature) => feature.endsWith("$schema") && !feature.startsWith("draft-07")))
    states.add("a $schema other than draft-07");
  if (
    features.some(
      (feature) =>
        feature.startsWith("$ref") &&
        feature !== "$ref keyword" &&
        !feature.startsWith("$ref under")
    )
  )
    states.add("$ref in data or a property name");
  if (features.filter((feature) => feature === "a shared $id").length > 1)
    states.add("two schemas share an $id");
  if (features.some((feature) => feature.endsWith("beside properties")))
    states.add("a composition beside properties");
  if (features.some((feature) => feature.startsWith("an anyOf beside a oneOf")))
    states.add("an anyOf beside a oneOf");
  if (
    features.some((feature) =>
      /^[\d,]+ (properties|enum values|nesting levels|subschemas deep)$/u.test(feature)
    )
  )
    states.add("a size limit");
  return [...states];
}

/** The plain object schema a constructed gate history puts its feature on. */
const GATE_ROOT = object([optional("a", leaf("string"))]);
const gateConstructed = [
  ...GATE_FEATURES.filter((feature) => feature !== "none" && feature !== "a JSON value").map(
    (feature) => ({
      name: `the gate on ${feature}`,
      enters: gateStates({
        inputs: [{ root: GATE_ROOT, feature: featureNamed(feature), value: null }],
      }),
      build: (): GateHistory => ({
        inputs: [{ root: GATE_ROOT, feature: featureNamed(feature), value: null }],
      }),
    })
  ),
  {
    name: "two different schemas that share an $id",
    enters: ["two schemas share an $id", "a schema the gate accepts"],
    build: (): GateHistory => ({
      inputs: [
        {
          root: object([optional("a", leaf("string"))]),
          feature: featureNamed("a shared $id"),
          value: null,
        },
        {
          root: object([optional("b", leaf("boolean"))]),
          feature: featureNamed("a shared $id"),
          value: null,
        },
      ],
    }),
  },
  {
    // A strict object one step below the root, a depth the items history above skips. The
    // provider schema keeps items under any node and makes it strict.
    name: "the gate on root items that require a name they do not declare",
    enters: ["a schema the gate reports"],
    build: (): GateHistory => ({
      inputs: [
        {
          root: GATE_ROOT,
          feature: featureNamed("a JSON value"),
          value: { type: "object", items: { type: "object", required: ["x"] } },
        },
      ],
    }),
  },
  ...[true, false, null, [], 0, "object"].map((value) => ({
    name: `the gate on the JSON value ${JSON.stringify(value)}`,
    enters: ["a schema the gate reports"],
    build: (): GateHistory => ({
      inputs: [{ root: GATE_ROOT, feature: featureNamed("a JSON value"), value }],
    }),
  })),
  {
    // A property-less branch constrains its strict object, which can never hold x (#8525).
    name: "the gate on a property-less branch that requires a name its object does not declare",
    enters: ["a schema the gate reports"],
    build: (): GateHistory => ({
      inputs: [
        {
          root: object([
            required(
              "a",
              object([optional("b", leaf("string"))], {
                union: {
                  keyword: UNION_KEYWORDS.indexOf("anyOf"),
                  branches: [
                    { kind: "union", keyword: 0, branches: [leaf("requires a")] },
                    leaf("requires b"),
                  ],
                },
              })
            ),
          ]),
          feature: featureNamed("none"),
          value: null,
        },
      ],
    }),
  },
];

/**
 * A verdict, and for a rejection how many of its errors name a path and a message; or what the
 * gate returned instead of a result (`{ success: true }`, or `{ success: false }` with errors).
 */
type GateCall = { success: boolean; named: number } | { threw: string } | { malformed: string };
const isGateResult = (value: unknown): value is { success: boolean; errors?: unknown[] } =>
  isRecord(value) &&
  typeof value.success === "boolean" &&
  (value.success || Array.isArray(value.errors));
/** Whether an error, as the driver encoded it, names a path and a message (an undefined one is text). */
const namesPathAndMessage = (error: unknown): boolean =>
  isRecord(error) &&
  [error.path, error.message].every(
    (part) => typeof part === "string" && part !== "" && part !== UNDEFINED_TEXT
  );

oracleProperty({
  id: "json-schema-subset-reported",
  owns: ["src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubsetSchema"],
  law: {
    statement:
      "For every JSON value given as a workflow output schema, validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true }) returns a result and never throws, gives the same verdict on every call in a process, and reports: anything but an object schema, $ref in a schema position (not in data or a property name), a root anyOf or oneOf, a node in a schema position that holds both anyOf and oneOf, an anyOf or oneOf beside properties whose branch declares properties (itself, through allOf or in a nested anyOf/oneOf) at any depth, an object the provider schema makes strict whose required list (its own, an allOf branch's, or that of an anyOf or oneOf branch beside it that declares no properties, nested ones included) names a property it does not declare, a $schema other than draft-07, dependentRequired, dependentSchemas, unevaluatedProperties or prefixItems in a schema position, more than 10 nested properties levels, more than 5,000 properties, more than 1,000 enum values, a schema more than 64 subschemas deep, and a schema the draft-07 meta-schema rejects. It accepts every other schema.",
    authority: `jsonSchemaSubset.ts: the result type JsonSchemaSubsetValidationResult, the try/catch around compileSchema, "$ref is not supported in workflow schemas", "Schema is too deeply nested"; AGENTS.md ("never allowed to brick a workspace"); OpenAI structured outputs: "A schema may have up to 5000 object properties total, with up to 10 levels of nesting", "up to 1000 enum values across all enum properties", "Root objects must not be anyOf". ${DECISIONS} The composition beside properties, the undeclared required name and the anyOf beside a oneOf: ${DECIDED_0712}. The undeclared name a property-less branch requires: ${DECIDED_1012}.`,
    limits: `Nesting counts properties maps on a path, the root's own included. Enum values count every enum array in a schema position. $schema is read at the root only. The strict objects are those the sanitizer reaches through properties, items and anyOf/oneOf, allOf branches merged into their node; a branch beside an object that declares properties stays as written. A report is a rejection with at least one error that names a path and a message; the wording, and which path an error names, are not checked (${DECIDED_0712}). How many times Ajv checks a schema the gate accepts against the meta-schema is not checked: a repeat check of an accepted schema finds nothing, and a work bound counts no work inside Ajv (${DECIDED_0812}).`,
  },
  histories: {
    arbitrary: gateHistory,
    runs: 60,
    fixedSeeds: [1],
    bases: 2,
    states: GATE_STATES,
    constructed: gateConstructed,
  },
  reached: (plan) => gateStates(plan),
  model: (plan) => plan.inputs.map((input) => gateReport(gateSchemaOf(input)) ?? null),
  driver: (plan, observe) => {
    const schemas = plan.inputs.map(gateSchemaOf);
    const call = (schema: Json): GateCall => {
      const result = attempt(() =>
        validateJsonSchemaSubsetSchema(copy(schema), { requireObjectSchema: true })
      );
      if ("threw" in result) return result;
      const verdict: unknown = result.returned;
      if (!isGateResult(verdict)) return { malformed: JSON.stringify(verdict) ?? String(verdict) };
      const named = verdict.success ? 0 : (verdict.errors ?? []).filter(namesPathAndMessage).length;
      return { success: verdict.success, named };
    };
    // Every schema once, then every schema again: a verdict may not depend on an earlier call.
    observe("verdicts", [...schemas.map(call), ...schemas.map(call)]);
  },
  check: (plan, observations, reports) => {
    const calls = observed<GateCall[]>(observations, "verdicts") ?? [];
    for (const [index, call] of calls.entries()) {
      const report = reports[index % reports.length];
      const round = index < reports.length ? "first" : "second";
      const feature = GATE_FEATURES[plan.inputs[index % reports.length].feature];
      if ("threw" in call)
        return violation(
          "verdicts",
          `the gate threw ${call.threw} on the ${round} call (${feature})`,
          "reported"
        );
      if ("malformed" in call)
        return violation(
          "verdicts",
          `the gate returned ${call.malformed} on the ${round} call (${feature}), not a result`,
          "reported"
        );
      if (call.success !== (report === null))
        return violation(
          "verdicts",
          `the gate ${call.success ? "accepted" : "rejected"} a schema (${feature}) on the ${round} call; it must ${report === null ? "accept it" : `report it: ${report}`}`,
          "reported"
        );
      // A report is a rejection with a reason: at least one error with a path and a message.
      if (!call.success && call.named === 0)
        return violation(
          "verdicts",
          `the gate rejected a schema (${feature}) on the ${round} call without an error that names a path and a message`,
          "reported"
        );
    }
    return calls.length === reports.length * 2
      ? pass
      : violation("verdicts", "the driver recorded too few calls", "reported");
  },
  calibrations: [
    {
      name: "the gate returns a rejection without its errors list",
      law: "reported",
      history: { constructed: "the gate on $ref keyword" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (): GateCall => ({ malformed: '{"success":false}' })
          ),
        })),
    },
    {
      name: "the gate throws on a 2020-12 $schema",
      law: "reported",
      history: { constructed: "the gate on 2020-12 $schema" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (): GateCall => ({ threw: "Error: no schema with key or ref" })
          ),
        })),
    },
    {
      name: "the gate accepts an anyOf branch that declares c beside properties { b }",
      law: "reported",
      history: { constructed: "the gate on a branch declaring properties beside properties" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (): GateCall => ({ success: true, named: 0 })
          ),
        })),
    },
    {
      name: "the gate accepts items that require a name no allOf branch declares",
      law: "reported",
      history: { constructed: "the gate on a required name the object does not declare" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (): GateCall => ({ success: true, named: 0 })
          ),
        })),
    },
    {
      name: "the gate rejects a schema the meta-schema rejects without an error",
      law: "reported",
      history: { constructed: "the gate on an invalid keyword value" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (): GateCall => ({ success: false, named: 0 })
          ),
        })),
    },
    {
      name: "the second schema with a reused $id is rejected once",
      law: "reported",
      history: { constructed: "two different schemas that share an $id" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: (observation.value as GateCall[]).map(
            (call, index): GateCall => (index === 1 ? { success: false, named: 1 } : call)
          ),
        })),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "host check": the host compiles each schema text once, and lists a rejection's errors by kind.
// ---------------------------------------------------------------------------------------------

/** The error kinds, in the order the host must list them. */
const ERROR_KINDS = [
  "missing required property",
  "enum",
  "type",
  "any other kind",
  "additional property",
] as const;
const OTHER_KIND = ERROR_KINDS.indexOf("any other kind");
const KEYWORD_KINDS: Record<string, number> = {
  required: 0,
  enum: 1,
  type: 2,
  additionalProperties: 4,
};
const keywordKind = (keyword: string): number =>
  hasOwn(KEYWORD_KINDS, keyword) ? KEYWORD_KINDS[keyword] : OTHER_KIND;

/**
 * The kind of a host error, read from its message: the four kinds the host words itself, or a
 * message the reference gives for another keyword on the same value. Undefined for a message
 * that says neither, so a reworded error drops out of the order instead of being misread.
 */
function hostErrorKind(message: string, others: ReadonlySet<string>): number | undefined {
  if (message === "Required property is missing") return 0;
  if (message.startsWith("Expected one of: ")) return 1;
  if (/^Expected [a-z ]+, got [a-z]+$/u.test(message)) return 2;
  if (message === "Additional property is not allowed") return 4;
  return others.has(message) ? OTHER_KIND : undefined;
}

interface HostHistory {
  root: ObjectSpec;
  seed: number;
  /** Values to check besides the drawn ones: a constructed history names them. */
  values: Json[];
}
interface HostPlan {
  schema: JsonObject;
  /** Values the host check sees: none when the gate reports the schema (agent_report refuses it). */
  values: Json[];
}
/** What the host check returned for one value, both as the driver's text. */
interface HostCall {
  normalized: string;
  result: string;
}

const hostHistory: fc.Arbitrary<HostHistory> = fc.record({
  root: objectArb,
  seed: fc.nat(),
  values: fc.array(fc.jsonValue({ maxDepth: 3 }) as fc.Arbitrary<Json>, { maxLength: 3 }),
});

function resolveHost(history: HostHistory): HostPlan {
  const schema: JsonObject = { ...objectSchemaOf(history.root), type: "object" };
  if (gateReport(schema) !== undefined) return { schema, values: [] };
  // Junk, nulls and omissions everywhere: a value the host rejects with several errors.
  const r = random(history.seed ^ 0x2c1b3c6d);
  const drawn = Array.from({ length: SCHEMA_VALUES }, () =>
    draw(r, schema, { omit: 0.3, nulls: 0.3, junk: 0.3 })
  );
  return { schema, values: [...history.values, ...drawn] };
}

/** The kinds of the errors the reference finds in each value, as the host would normalize it. */
const referenceKinds = (plan: HostPlan): Set<number>[] =>
  plan.values.map(
    (value) =>
      new Set(
        referenceErrors(plan.schema, lowerWorkflow(plan.schema, value)).map((error) =>
          keywordKind(error.keyword)
        )
      )
  );

const HOST_STATES = [
  "a value rejected with errors of several kinds",
  "a value rejected with an enum and a type error",
  "a value rejected with errors of one kind only",
];
function hostStates(plan: HostPlan): string[] {
  const states = new Set<string>();
  for (const kinds of referenceKinds(plan)) {
    if (kinds.size > 1) states.add("a value rejected with errors of several kinds");
    if (kinds.has(1) && kinds.has(2)) states.add("a value rejected with an enum and a type error");
    if (kinds.size === 1) states.add("a value rejected with errors of one kind only");
  }
  return [...states];
}

/** A strict object with one property per error kind: a value can break all five at once. */
const EVERY_KIND_ROOT = object(
  [
    required("a", leaf("string enum")),
    optional("b", leaf("string with minLength")),
    required("c", leaf("string")),
    optional("kind", object([required("id", leaf("bounded number"))])),
  ],
  { extra: EXTRAS.indexOf("false") }
);
/**
 * A root whose allOf declares b again (so b's items sit in an allOf), whose kind holds an anyOf
 * inside an allOf, and whose c is an array typed only by an allOf: the host lowers through all.
 */
const ALL_OF_LOWERING_ROOT = object(
  [
    optional("b", {
      kind: "array",
      items: object([optional("id", leaf("string enum"))]),
      bound: ARRAY_BOUNDS.indexOf("none"),
    }),
    optional("kind", {
      kind: "union",
      keyword: UNION_KEYWORDS.indexOf("allOf"),
      branches: [
        {
          kind: "union",
          keyword: UNION_KEYWORDS.indexOf("anyOf"),
          branches: [
            object([optional("a", leaf("bounded number"))], { minProperties: true }),
            leaf("null"),
          ],
        },
      ],
    }),
    optional("c", {
      kind: "union",
      keyword: UNION_KEYWORDS.indexOf("allOf"),
      branches: [
        {
          kind: "array",
          items: object([optional("id", leaf("string enum"))]),
          bound: ARRAY_BOUNDS.indexOf("none"),
        },
      ],
    }),
  ],
  { allOf: true, allOfExtra: ALL_OF_EXTRAS.indexOf("the first property again, as true") }
);
/** A union branch whose __proto__ property is the only one that rejects a value. */
const PROTO_BRANCH_ROOT = object([
  required("a", {
    kind: "union",
    keyword: UNION_KEYWORDS.indexOf("anyOf"),
    branches: [
      object([optional("b", leaf("string")), optional("__proto__", leaf("bounded number"))]),
    ],
  }),
]);
const HOST_VALUES: readonly {
  name: string;
  values: Json[];
  enters?: string[];
  /** The schema the values are checked against; EVERY_KIND_ROOT when absent. */
  root?: ObjectSpec;
}[] = [
  {
    name: "a value that breaks every kind of rule",
    // The second value: Ajv finds the other kind (minLength on b) before the type error on c.
    values: [
      { a: 3, b: "", x: 1 },
      { a: "a", b: "", c: 5 },
    ],
  },
  {
    // Ajv finds a nested object's missing property after the errors of earlier properties.
    name: "a nested missing property after errors of other kinds",
    values: [
      { a: 3, c: "s", kind: {} },
      { a: "a", b: "", c: "s", kind: {} },
      { a: "a", c: "s", kind: { id: 9 }, x: 1 },
    ],
  },
  {
    // A rejection of one kind: its errors are the only ones that can name a path and a message.
    name: "values that break one kind of rule each",
    enters: ["a value rejected with errors of one kind only"],
    values: [{ a: "z", c: "s" }, { a: "a", c: 5 }, { a: "a" }],
  },
  {
    // The model sent null for a required property: the host must validate it as sent.
    name: "a null on a required property",
    values: [
      { a: null, c: "s" },
      { a: "a", c: null, kind: { id: null } },
    ],
  },
  {
    name: "values that break one other kind of rule each",
    enters: ["a value rejected with errors of one kind only"],
    values: [
      { a: "a", b: "", c: "s" },
      { a: "a", c: "s", x: 1 },
      { a: 3, c: "s" },
    ],
  },
  {
    // Both declarations apply to `a`, so the host lowers the items by the array's own schema.
    name: "a null inside the items of an array that an allOf branch declares again, as true",
    enters: [],
    root: REDECLARED_ARRAY_ROOT,
    values: [{ a: [{ b: null }, {}], m: "s" }],
  },
  {
    // The host's Ajv does not read the 9 under __proto__, so the branch matches and lowers b.
    name: "a union branch that only its __proto__ property keeps from matching",
    enters: [],
    root: PROTO_BRANCH_ROOT,
    values: [
      {
        a: objectOf([
          ["__proto__", 9],
          ["b", null],
        ]),
      },
    ],
  },
  {
    // The null of an optional property declared in items or a branch that an allOf holds
    // (seed 7 of the host check's campaign); the last value breaks an enum and a type.
    name: "nulls to drop through an allOf",
    root: ALL_OF_LOWERING_ROOT,
    values: [
      { b: [{ id: null }], m: "a" },
      { kind: { a: null, x: "s" }, m: "a" },
      { b: [{ id: "z" }], c: [{ id: null }], m: 3 },
    ],
  },
  {
    // Only the allOf branch declares p, and the object requires it: the null sent there is
    // reported as sent (a type error), not as a missing property.
    name: "a null on a name the object requires and only its allOf branch declares",
    enters: [],
    root: object([optional("a", leaf("string"))], {
      allOf: true,
      allOfExtra: ALL_OF_EXTRAS.indexOf(
        "a property p that only the branch declares and the object requires"
      ),
    }),
    values: [
      { m: "s", p: null },
      { a: "s", m: "s", p: null },
    ],
  },
  {
    // c requires a and only its anyOf branch declares it: the null sent there is reported as
    // sent (a type error beside the anyOf's), not as a missing property.
    name: "a null on a name the object requires and only its anyOf branch declares",
    enters: ["a value rejected with errors of several kinds"],
    root: object([required("c", leaf("requires a, which only its anyOf branch declares"))]),
    values: [{ c: { a: null } }, { c: { a: null, b: "s" } }],
  },
];
const hostConstructed = HOST_VALUES.map(({ name, values, enters, root }) => ({
  name,
  enters: enters ?? HOST_STATES.slice(0, 2),
  build: (generated: HostHistory): HostHistory => ({
    root: root ?? EVERY_KIND_ROOT,
    seed: generated.seed,
    values,
  }),
}));

/** The first rejection the host check returned that is no result, or that lists a kind late. */
function hostCheckBreak(plan: HostPlan, calls: readonly Outcome<HostCall>[]): Verdict {
  for (const [index, call] of calls.entries()) {
    const shown = canonical(plan.values[index]);
    if ("threw" in call) {
      if (comparesMethodKey(plan.schema, plan.values[index])) continue;
      return violation(
        "host results",
        `the host check threw ${call.threw} on ${shown}`,
        "no throw"
      );
    }
    const result = decode(call.returned.result);
    if (!isGateResult(result))
      return violation(
        "host results",
        `the host check returned ${call.returned.result} for ${shown}, not a result`,
        "host result"
      );
    const value = plan.values[index];
    const lowered = canonical(lowerWorkflow(plan.schema, value));
    const validated = canonical(decode(call.returned.normalized));
    if (validated !== lowered && !comparesMethodKey(plan.schema, value))
      return violation(
        "host results",
        `the host validated ${validated} for ${shown}, not its lowering ${lowered}`,
        "host lowering"
      );
    if (result.success) continue;
    const errors = result.errors ?? [];
    if (!errors.some(namesPathAndMessage))
      return violation(
        "host results",
        `the host check rejected ${shown} without an error that names a path and a message`,
        "host result"
      );
    const others = new Set(
      referenceErrors(plan.schema, decode(call.returned.normalized))
        .filter((error) => keywordKind(error.keyword) === OTHER_KIND)
        .map((error) => error.message)
    );
    let latest: { kind: number; message: string } | undefined;
    for (const error of errors) {
      const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
      const kind = hostErrorKind(message, others);
      if (kind === undefined) continue;
      if (latest !== undefined && kind < latest.kind)
        return violation(
          "host results",
          `the host check listed "${message}" (${ERROR_KINDS[kind]}) after "${latest.message}" (${ERROR_KINDS[latest.kind]}) for ${shown}`,
          "error order"
        );
      latest = { kind, message };
    }
  }
  return calls.length === plan.values.length
    ? pass
    : violation("host results", "the driver recorded too few calls", "host result");
}

/** Each host result's errors reordered by `rank` (a kind's place); a calibration's corruption. */
function reorderedErrors(trace: readonly { checkpoint: string; value: unknown }[], rank: number[]) {
  return trace.map((observation) =>
    observation.checkpoint === "host results"
      ? {
          ...observation,
          value: (observation.value as Outcome<HostCall>[]).map((call): Outcome<HostCall> => {
            if ("threw" in call) return call;
            const result = decode(call.returned.result) as { errors?: { message: string }[] };
            const kind = (error: { message: string }): number =>
              rank[hostErrorKind(error.message, new Set()) ?? OTHER_KIND];
            const errors = result.errors && [...result.errors].sort((a, b) => kind(a) - kind(b));
            return { returned: { ...call.returned, result: encode({ ...result, errors }) } };
          }),
        }
      : observation
  );
}

/** Each host call's validated value without the root's required nulls; a calibration's corruption. */
function droppedRequiredNulls(
  trace: readonly { checkpoint: string; value: unknown }[],
  required: ReadonlySet<string>
) {
  return trace.map((observation) =>
    observation.checkpoint === "host results"
      ? {
          ...observation,
          value: (observation.value as Outcome<HostCall>[]).map((call): Outcome<HostCall> => {
            if ("threw" in call) return call;
            const validated = decode(call.returned.normalized);
            if (!isRecord(validated)) return call;
            const kept = Object.entries(validated).filter(
              ([name, inner]) => inner !== null || !required.has(name)
            );
            return { returned: { ...call.returned, normalized: encode(objectOf(kept)) } };
          }),
        }
      : observation
  );
}

oracleProperty({
  id: "json-schema-subset-host-check",
  owns: [
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubset",
    "src/common/utils/tools/workflowReportPayload.ts#normalizeWorkflowAgentReportPayloadForHostSchema",
  ],
  law: {
    statement:
      'For every workflow schema S the gate accepts and every value w, the host check (normalizeWorkflowAgentReportPayloadForHostSchema, then validateJsonSchemaSubset, as taskService.ts and agent_report.ts call them) compiles each schema text at most once per process ("compiled once"). It validates the lowering of w: normalizeWorkflowAgentReportPayloadForHostSchema(S, w) equals lower(w), w without the null of each optional property whose schema rejects null, so the errors of a rejection are about what the model sent ("host lowering"). It returns a result: { success: true }, or { success: false } with at least one error that names a path and a message ("host result"). For every value it rejects with more than one error, the errors are ordered by kind: missing required property, then enum, then type, then any other kind, then additional property ("error order").',
    authority: `Compiled once: the compile cache's purpose, since the host check runs on every agent_report call (${DECIDED_0812}). Error order: ${DECIDED_0812}, and the recovery prompt's cut, which makes the order decide what the model reads when it retries: taskService.ts formatStructuredOutputValidationMessage shows the first five errors (formatJsonSchemaValidationErrors maxErrors: 5) and the completion prompt cuts that line to TASK_RECOVERY_DIAGNOSTIC_MAX_CHARS. Host result: the result type JsonSchemaSubsetValidationResult, read as the reported law reads the gate's. Host lowering: ${HOST_NULL} The recovery prompt shows the model the errors of the value the host validated, so a null sent on a required property is reported as sent, not as missing (${DECIDED_0812}).`,
    limits: `The order within a kind is not checked, nor the wording or paths (${DECIDED_0712}). lower matches a value inside a composition to the first branch that validates and lowers it through each allOf branch, as the host does. ${GATE_DOMAIN_LIMIT} An error's kind is read from its message: the host's own wording for the missing required property, enum, type and additional property errors, and the reference's message for any other keyword on the value the host validated; an error whose message says neither is left out of the order. Compile calls are counted on every Ajv instance but the reference's, while the driver runs; a schema text compiled by an earlier history counts zero. ${METHOD_KEY_LIMIT}`,
  },
  histories: {
    arbitrary: hostHistory,
    runs: 40,
    fixedSeeds: [1],
    states: HOST_STATES,
    constructed: hostConstructed,
  },
  resolve: resolveHost,
  reached: hostStates,
  model: (plan) => referenceKinds(plan).map((kinds) => [...kinds].sort((a, b) => a - b)),
  driver: (plan, observe) => {
    const compiles = new Map<string, number>();
    // Every Ajv instance compiles through the prototype; the reference's calls are not the host's.
    const prototype = Ajv.prototype as unknown as {
      compile: (this: Ajv, ...args: unknown[]) => unknown;
    };
    const compile = prototype.compile;
    prototype.compile = function (this: Ajv, ...args: unknown[]) {
      if (this !== reference) {
        const text = encode(args[0]);
        compiles.set(text, (compiles.get(text) ?? 0) + 1);
      }
      return compile.apply(this, args);
    };
    try {
      // agent_report checks the schema before it builds the tool, then each report.
      attempt(() =>
        validateJsonSchemaSubsetSchema(copy(plan.schema), { requireObjectSchema: true })
      );
      observe(
        "host results",
        plan.values.map((value) =>
          attempt((): HostCall => {
            const normalized = normalizeWorkflowAgentReportPayloadForHostSchema(
              copy(plan.schema),
              copy(value)
            );
            return {
              normalized: encode(normalized),
              result: encode(validateJsonSchemaSubset(copy(plan.schema), normalized)),
            };
          })
        )
      );
    } finally {
      prototype.compile = compile;
    }
    observe(
      "compiles",
      [...compiles].flatMap(([text, count]) => (count > 1 ? [{ text, count }] : []))
    );
  },
  check: (plan, observations) => {
    const twice = observed<{ text: string; count: number }[]>(observations, "compiles");
    if (twice === undefined)
      return violation("compiles", "the driver recorded no compile count", "compiled once");
    if (twice.length > 0)
      return violation(
        "compiles",
        `the host compiled ${twice[0].text.slice(0, 200)} ${twice[0].count} times`,
        "compiled once"
      );
    return hostCheckBreak(plan, observed<Outcome<HostCall>[]>(observations, "host results") ?? []);
  },
  calibrations: [
    {
      name: "the host lists its errors in reverse",
      law: "error order",
      history: { constructed: "a value that breaks every kind of rule" },
      corrupt: (trace) => reorderedErrors(trace, [4, 3, 2, 1, 0]),
    },
    {
      name: "the host lists a type error before an enum error",
      law: "error order",
      history: { constructed: "a value that breaks every kind of rule" },
      corrupt: (trace) => reorderedErrors(trace, [0, 2, 1, 3, 4]),
    },
    {
      name: "the host drops a null on a required property",
      law: "host lowering",
      history: { constructed: "a null on a required property" },
      corrupt: (trace, plan) => droppedRequiredNulls(trace, requiredNames(plan.schema)),
    },
    {
      name: "the host compiles the schema on every check",
      law: "compiled once",
      history: { constructed: "a value that breaks every kind of rule" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "compiles"
            ? { ...observation, value: [{ text: JSON.stringify(plan.schema), count: 2 }] }
            : observation
        ),
    },
    {
      // The driver writes an undefined path as text; that text names no path.
      name: "the host rejects without naming a path",
      law: "host result",
      history: { constructed: "a value that breaks every kind of rule" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "host results"
            ? {
                ...observation,
                value: (observation.value as Outcome<HostCall>[]).map((call): Outcome<HostCall> => {
                  if ("threw" in call) return call;
                  const result = decode(call.returned.result) as { errors?: JsonObject[] };
                  const errors = result.errors?.map((error) => ({
                    ...error,
                    path: UNDEFINED_TEXT,
                  }));
                  return { returned: { ...call.returned, result: encode({ ...result, errors }) } };
                }),
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "idempotent": a sanitizer normalizes, so a second pass changes nothing, and every entry point
// gives the same provider schema.
// ---------------------------------------------------------------------------------------------

/** Each entry point's sanitization of the plan's schema, as the driver's text. */
function sanitizations(plan: SchemaPlan): Record<string, string> {
  if (plan.path === "workflow") {
    const once = sanitizeWorkflowAgentReportSchemaForOpenAI(copy(plan.schema));
    return {
      once: encode(once),
      again: encode(sanitizeWorkflowAgentReportSchemaForOpenAI(copy(plan.schema))),
      twice: encode(sanitizeWorkflowAgentReportSchemaForOpenAI(once)),
    };
  }
  const declared = declaredToolInputSchema(copy(plan.schema));
  const once = sanitizeJsonSchemaForOpenAI(copy(declared));
  const tool = dynamicTool({
    description: "oracle",
    inputSchema: jsonSchema(copy(declared) as never),
    execute: () => Promise.resolve(null),
  });
  const first = sanitizeMCPToolsForOpenAI({ oracle: tool as Tool }).oracle;
  const second = sanitizeMCPToolsForOpenAI({ oracle: first }).oracle;
  const legacy = sanitizeMCPToolsForOpenAI({
    oracle: { parameters: copy(declared) } as unknown as Tool,
  }).oracle;
  return {
    once: encode(once),
    again: encode(sanitizeJsonSchemaForOpenAI(copy(declared))),
    twice: encode(sanitizeJsonSchemaForOpenAI(once)),
    tool: encode((first.inputSchema as { jsonSchema: unknown }).jsonSchema),
    "tool twice": encode((second.inputSchema as { jsonSchema: unknown }).jsonSchema),
    parameters: encode((legacy as unknown as { parameters: unknown }).parameters),
  };
}

const IDEMPOTENT_STATES = [
  "a workflow schema",
  "a mcp schema",
  "an optional property that admits null",
];

oracleProperty({
  id: "json-schema-subset-idempotent",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeJsonSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeToolSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
  ],
  law: {
    statement:
      "For every schema S and both sanitizers, sanitizing the provider schema P again returns P, and two sanitizations of S are equal, through every entry point (sanitizeJsonSchemaForOpenAI, sanitizeToolSchemaForOpenAI on an inputSchema or a parameters tool, sanitizeMCPToolsForOpenAI once or twice).",
    authority:
      "The law for a normalizer: it is idempotent and deterministic. schemaSanitizer.ts sanitizeToolSchemaForOpenAI: MCP tools carry the schema in inputSchema, regular tools in parameters.",
    limits: "Equality is JSON equality: key order does not count.",
  },
  histories: {
    arbitrary: schemaHistory,
    runs: 60,
    fixedSeeds: [1],
    states: IDEMPOTENT_STATES,
    measured: measuredBesides(IDEMPOTENT_STATES),
    constructed: constructedSchemas(PATHS, IDEMPOTENT_STATES, schemaStates, SHAPES.slice(0, 4)),
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  model: () => undefined,
  driver: (plan, observe) => {
    // A throw is an observation too: an entry point that throws has no sanitization to compare.
    const sanitized = attempt(() => sanitizations(plan));
    observe("sanitized", "threw" in sanitized ? { threw: sanitized.threw } : sanitized.returned);
  },
  check: (_plan, observations) => {
    const sanitized = observed<Record<string, string>>(observations, "sanitized");
    if (sanitized === undefined)
      return violation("sanitized", "the driver recorded nothing", "idempotent");
    if (sanitized.threw !== undefined)
      return violation("sanitized", `a sanitization threw ${sanitized.threw}`, "idempotent");
    const once = decode(sanitized.once);
    for (const [entry, text] of Object.entries(sanitized)) {
      const differ = differs(
        "sanitized",
        "idempotent",
        decode(text),
        once,
        `the ${entry} sanitization differs from the first`
      );
      if (differ !== undefined) return differ;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a sanitization throws",
      law: "idempotent",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: { threw: "TypeError: Cannot read properties of undefined (reading 'jsonSchema')" },
        })),
    },
    {
      name: "a repeat run appends a second null branch",
      law: "idempotent",
      history: { constructed: "nullable forms of an enum on optional properties (mcp)" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sanitized = observation.value as Record<string, string>;
          return {
            ...observation,
            value: { ...sanitized, twice: sanitized.twice.replace('"null"', '"null","null"') },
          };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "unsanitized link": a sanitized MCP tool leads back to the tool it was copied from.
// ---------------------------------------------------------------------------------------------

/** What unsanitizedTool returns, named against the built tool and the tool it read. */
const linkOf = (built: Tool, read: Tool): string => {
  const found = unsanitizedTool(read);
  return found === built ? "the built tool" : found === read ? "itself" : "another value";
};

oracleProperty({
  id: "json-schema-subset-unsanitized-link",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#unsanitizedTool",
  ],
  law: {
    statement:
      "For every MCP tool T as mcpClient builds it and wrapMCPTools wraps it, unsanitizedTool returns T for T itself, for the copy sanitizeMCPToolsForOpenAI makes of T, for the copy a second sanitizeMCPToolsForOpenAI pass makes of that copy, and for an object spread of the copy; and the sanitized copy's own string keys are the tool's own string keys, after either pass.",
    authority: `withHooks.ts runs a tool's hooks against extractToolJsonSchema(unsanitizedTool(tool)) and toolInputParser(unsanitizedTool(tool)): "The full schema: OpenAI requests carry a sanitized copy that drops constraints". schemaSanitizer.ts UNSANITIZED_TOOL: "The tool a sanitized copy came from ... Enumerable, so descriptor clones and object spreads keep it"; unsanitizedTool: "The tool before sanitizeToolSchemaForOpenAI, or the tool itself". The law: ${DECIDED_0812}. The string keys: sanitizeToolSchemaForOpenAI returns {...tool, inputSchema}, the tool's own keys with its inputSchema replaced, and ${DECIDED_0812}.`,
    limits: `Only the link is read: what hooks do with the full schema is withHooks' own contract. The key the link lives under is not checked, beyond being no string key. ${TOOL_SHAPE_LIMIT}`,
  },
  histories: {
    arbitrary: mcpHistory,
    runs: 20,
    fixedSeeds: [1],
    states: ["a mcp schema"],
    measured: measuredBesides(["a mcp schema"]),
    constructed: constructedSchemas(["mcp"], ["a mcp schema"], schemaStates).slice(0, 1),
  },
  resolve: resolveSchema,
  reached: (plan) => schemaStates(plan),
  model: () => undefined,
  driver: (plan, observe) => {
    observe(
      "links",
      attempt(() => {
        const raw = dynamicTool({
          description: "oracle",
          inputSchema: jsonSchema(declaredToolInputSchema(copy(plan.schema))),
          execute: () => Promise.resolve({ content: [] }),
        });
        const built = wrapMCPTools({ oracle: raw as Tool }).oracle;
        const first = sanitizeMCPToolsForOpenAI({ oracle: built }).oracle;
        const second = sanitizeMCPToolsForOpenAI({ oracle: first }).oracle;
        observe(
          "string keys",
          objectOf(
            (
              [
                ["the built tool", built],
                ["its sanitized copy", first],
                ["a second pass", second],
              ] as const
            ).map(([name, tool]) => [name, Object.getOwnPropertyNames(tool).sort()])
          )
        );
        return {
          "the built tool": linkOf(built, built),
          "its sanitized copy": linkOf(built, first),
          "a second pass": linkOf(built, second),
          "an object spread": linkOf(built, { ...first }),
        };
      })
    );
  },
  check: (_plan, observations) => {
    const links = observed<Outcome<Record<string, string>>>(observations, "links");
    if (links === undefined) return violation("links", "the driver recorded nothing", "link");
    if ("threw" in links)
      return violation("links", `building the tool threw ${links.threw}`, "link");
    const broken = Object.entries(links.returned).find(([, link]) => link !== "the built tool");
    if (broken !== undefined)
      return violation("links", `unsanitizedTool of ${broken[0]} is ${broken[1]}`, "link");
    const keys = observed<Record<string, string[]>>(observations, "string keys") ?? {};
    const own = canonical(keys["the built tool"] ?? null);
    const added = ["its sanitized copy", "a second pass"].find(
      (copied) => canonical(keys[copied] ?? null) !== own
    );
    return added === undefined
      ? pass
      : violation(
          "string keys",
          `the own string keys of ${added} are ${canonical(keys[added] ?? null)}, not the tool's ${own}`,
          "link"
        );
  },
  calibrations: [
    ...(
      [
        ["the link is lost in an object spread", "an object spread", "itself"],
        ["a second pass links to the first copy", "a second pass", "another value"],
      ] as const
    ).map(([name, entry, link]) => ({
      name,
      law: "link",
      history: { constructed: constructedSchemas(["mcp"], ["a mcp schema"], schemaStates)[0].name },
      corrupt: <T extends { checkpoint: string; value: unknown }>(trace: readonly T[]) =>
        trace.map((observation) => {
          const value = observation.value as Outcome<Record<string, string>>;
          return observation.checkpoint === "links" && "returned" in value
            ? { ...observation, value: { returned: { ...value.returned, [entry]: link } } }
            : observation;
        }),
    })),
    {
      name: "the link adds a string key to the sanitized copy",
      law: "link",
      history: { constructed: constructedSchemas(["mcp"], ["a mcp schema"], schemaStates)[0].name },
      corrupt: (trace) =>
        trace.map((observation) => {
          const keys = observation.value as Record<string, string[]>;
          return observation.checkpoint === "string keys"
            ? {
                ...observation,
                value: {
                  ...keys,
                  "its sanitized copy": [...keys["its sanitized copy"], "undefined"],
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "no throw": the sanitizers and the normalizer return on any JSON value, the installed OpenAI
// SDK builds a request from every MCP provider schema, and the MCP tool takes any arguments.
// ---------------------------------------------------------------------------------------------

const SIZES = ["as drawn", "2,000 levels deep", "5,001 properties"] as const;
interface ThrowHistory {
  /** 0: an arbitrary JSON value as the schema, 1: a generated object schema. */
  kind: number;
  value: Json;
  root: ObjectSpec;
  size: number;
  seed: number;
}
interface ThrowPlan {
  size: (typeof SIZES)[number];
  schema: Json;
  mcp: JsonObject;
  values: Json[];
}

function sizedSchema(size: (typeof SIZES)[number], schema: Json): Json {
  if (size === "2,000 levels deep") {
    let deep: JsonObject = { type: "object", properties: { leaf: { type: "string" } } };
    for (let level = 1; level < 2000; level++)
      deep = { type: "object", properties: { next: deep } };
    return deep;
  }
  if (size === "5,001 properties")
    return {
      type: "object",
      properties: objectOf(Array.from({ length: 5001 }, (_, i) => [`p${i}`, { type: "string" }])),
    };
  return schema;
}

/**
 * Schemas deeper than the JSON-value draw writes, which constructed histories name by reference (a
 * constant takes back only the same object).
 */
const DEEP_THROW_VALUES: readonly Json[] = [
  // properties that are no object, beside an allOf branch that declares one.
  { type: "object", properties: 5, allOf: [{ properties: { a: {} } }] },
  // A branch the meta-schema rejects: the normalizer still tests every value against it.
  { anyOf: [{ type: "nope" }] },
  // An allOf branch that is null, beside properties: each allOf walk meets it.
  { type: "object", allOf: [null], properties: { a: {} } },
];
const throwHistory: fc.Arbitrary<ThrowHistory> = fc.record({
  kind: fc.nat({ max: 1 }),
  value: fc.oneof(
    { weight: 30, arbitrary: fc.jsonValue({ maxDepth: 3 }) as fc.Arbitrary<Json> },
    { weight: 1, arbitrary: fc.constantFrom(...DEEP_THROW_VALUES) }
  ),
  root: objectArb,
  // Huge schemas are rare in random draws: the runner takes about a second over each.
  size: fc.oneof(
    { weight: 30, arbitrary: fc.constant(0) },
    { weight: 1, arbitrary: fc.nat({ max: SIZES.length - 1 }) }
  ),
  seed: fc.nat(),
});
const THROW_STATES = [
  "a JSON value as the schema",
  "an object schema",
  "a huge schema",
  "a propertyNames the SDK refuses",
];

oracleProperty({
  id: "json-schema-subset-no-throw",
  owns: [
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeWorkflowAgentReportSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeJsonSchemaForOpenAI",
    "src/common/utils/tools/schemaSanitizer.ts#sanitizeMCPToolsForOpenAI",
    "src/common/utils/tools/workflowReportPayload.ts#normalizeWorkflowAgentReportPayloadForHostSchema",
    "src/node/services/mcpServerManager.ts#sanitizeMCPToolArgs",
    "src/node/services/mcpServerManager.ts#rawInputSchema",
  ],
  law: {
    statement:
      "For every JSON value used as a schema, sanitizeWorkflowAgentReportSchemaForOpenAI, sanitizeJsonSchemaForOpenAI and normalizeWorkflowAgentReportPayloadForHostSchema return. For every MCP server schema, the installed @ai-sdk/openai builds a Responses request from the provider schema without an UnsupportedFunctionalityError, and for every JSON value as arguments, the MCP tool's execute, with its argument strip, returns.",
    authority: `AGENTS.md: invalid persisted state is "never allowed to brick a workspace". The SDK rule is observed in installed code: node_modules/@ai-sdk/openai/dist/index.js normalizeOpenAIJsonSchema throws on a boolean or non-string propertyNames. MCP arguments: ${DECIDED_0812}; mcpClient builds the tool with jsonSchema() and no validate, so @ai-sdk/provider-utils safeValidateTypes passes any value through and the model's arguments reach sanitizeMCPToolArgs unchecked. ${DECISIONS}`,
    limits: `Cyclic and non-JSON values are outside the domain: schemas arrive as JSON. So is a schema deeper than this process's JSON.stringify can serialize (2,045 properties levels under Vitest): no request can carry it (${DECIDED_0712}). For the normalizer: ${METHOD_KEY_LIMIT}`,
  },
  histories: {
    arbitrary: throwHistory,
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: THROW_STATES,
    constructed: [
      ...[true, false, null, [], "object", 3].map((value) => ({
        name: `the JSON value ${JSON.stringify(value)} as a schema`,
        enters: ["a JSON value as the schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 0,
          value,
          size: 0,
        }),
      })),
      ...[1, 2].map((size) => ({
        name: `a schema ${SIZES[size]}`,
        enters: ["a huge schema", "an object schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({ ...generated, size }),
      })),
      {
        name: "a property schema that is null",
        enters: ["an object schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 0,
          size: 0,
          value: { type: "object", properties: { a: null }, required: [] },
        }),
      },
      {
        name: "properties that are no object beside an allOf that declares one",
        enters: ["an object schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 0,
          size: 0,
          value: DEEP_THROW_VALUES[0],
        }),
      },
      {
        name: "an anyOf branch the meta-schema rejects",
        enters: ["a JSON value as the schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 0,
          size: 0,
          value: DEEP_THROW_VALUES[1],
        }),
      },
      {
        name: "an allOf branch that is null",
        enters: ["an object schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 0,
          size: 0,
          value: DEEP_THROW_VALUES[2],
        }),
      },
      {
        name: "propertyNames the SDK refuses on an MCP schema",
        enters: ["a propertyNames the SDK refuses", "an object schema"],
        build: (generated: ThrowHistory): ThrowHistory => ({
          ...generated,
          kind: 1,
          root:
            SHAPES.find((shape) => shape.name === "propertyNames false and integer-typed")?.root ??
            generated.root,
        }),
      },
    ],
  },
  resolve: (history): ThrowPlan => {
    const mcp = objectSchemaOf(history.root);
    const schema = sizedSchema(SIZES[history.size], history.kind === 0 ? history.value : mcp);
    return {
      size: SIZES[history.size],
      schema,
      mcp,
      // A huge schema keeps its values small: the runner compares plans, and one 5,001-key value
      // costs it seconds.
      values: [
        null,
        {},
        [],
        history.value,
        ...(history.size === 0 ? candidatesOf(schema, history.seed).slice(0, 3) : []),
      ],
    };
  },
  reached: (plan) => [
    isRecord(plan.schema) && plan.schema.type === "object"
      ? "an object schema"
      : "a JSON value as the schema",
    ...(plan.size === "as drawn" ? [] : ["a huge schema"]),
    ...([...positions(plan.mcp)].some(
      ({ schema }) =>
        isRecord(schema) &&
        (schema.propertyNames === false ||
          (isRecord(schema.propertyNames) && schema.propertyNames.type === "integer"))
    )
      ? ["a propertyNames the SDK refuses"]
      : []),
  ],
  model: () => undefined,
  driver: async (plan, observe) => {
    const outcome = <T>(result: Outcome<T>): Outcome<null> =>
      "threw" in result ? result : { returned: null };
    observe(
      "workflow sanitizer",
      outcome(attempt(() => sanitizeWorkflowAgentReportSchemaForOpenAI(copy(plan.schema))))
    );
    observe(
      "MCP sanitizer",
      outcome(attempt(() => sanitizeJsonSchemaForOpenAI(copy(plan.schema))))
    );
    observe(
      "normalizer",
      plan.values.map((value) =>
        outcome(
          attempt(() =>
            normalizeWorkflowAgentReportPayloadForHostSchema(copy(plan.schema), copy(value))
          )
        )
      )
    );
    const tool = mcpTool(plan.mcp);
    observe(
      "OpenAI request",
      "threw" in tool ? tool : outcome(await openAIRequest(tool.returned.provider))
    );
    const sent: Outcome<null>[] = [];
    if (!("threw" in tool))
      for (const value of plan.values) {
        const record = await tool.returned.send(value);
        sent.push(record.threw === undefined ? { returned: null } : { threw: record.threw });
      }
    observe("MCP arguments", sent);
  },
  check: (plan, observations) => {
    for (const { checkpoint, value } of observations) {
      const results = Array.isArray(value) ? (value as Outcome<null>[]) : [value as Outcome<null>];
      for (const [index, result] of results.entries())
        if (
          "threw" in result &&
          !(checkpoint === "normalizer" && comparesMethodKey(plan.schema, plan.values[index]))
        )
          return violation(checkpoint, `${checkpoint} threw ${result.threw}`, "no throw");
    }
    return observations.length === 5
      ? pass
      : violation("OpenAI request", "the driver recorded too few calls", "no throw");
  },
  calibrations: [
    {
      name: "the provider schema keeps propertyNames: false",
      law: "no throw",
      history: { constructed: "propertyNames the SDK refuses on an MCP schema" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "OpenAI request"
            ? {
                ...observation,
                value: {
                  threw:
                    "AI_UnsupportedFunctionalityError: 'JSON Schema propertyNames that does not use a string schema' functionality not supported.",
                },
              }
            : observation
        ),
    },
    {
      // The first value sent is null.
      name: "the MCP tool throws on null arguments",
      law: "no throw",
      history: { constructed: "the JSON value null as a schema" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "MCP arguments"
            ? {
                ...observation,
                value: (observation.value as Outcome<null>[]).map((result, index) =>
                  index === 0
                    ? { threw: "TypeError: Cannot convert undefined or null to object" }
                    : result
                ),
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "bounded validators": a model writes task output schemas, so their compiled validators stay
// bounded. An Ajv instance holds every validator it compiled for the instance's life
// (removeSchema frees no generated code), and the checker reaches an instance through its cache.
// So the validators kept alive are at least the most any one instance compiled, and at least the
// schemas the cache still serves.
// ---------------------------------------------------------------------------------------------

/** The bound: an instance restarts after this many distinct task schemas. */
const TASK_SCHEMA_BOUND = 64;
const DECIDED_1412 = `Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14: model-supplied task output schemas compile on their own bounded Ajv instance, which restarts after ${TASK_SCHEMA_BOUND} distinct schemas; workflow schemas keep the compile-once cache. The restart costs no check (approved with the same decision)`;

/** The leaf property schemas the task tool admits (its keyword allowlist, no composition). */
const TASK_LEAVES: readonly JsonObject[] = [
  { type: "string", maxLength: 40 },
  { type: "number", minimum: 0 },
  { type: "integer", maximum: 9 },
  { type: "boolean" },
  { enum: ["a", "b"] },
  { const: 1 },
  { type: "array", items: { type: "string" }, maxItems: 3 },
  { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
];

interface TaskSchemaHistory {
  /** How many distinct schemas the sequence holds. */
  length: number;
  /** The leaf each schema's property uses, in turn. */
  leaves: number[];
  /** Whether each schema requires its property. */
  required: boolean;
}
interface TaskSchemaPlan {
  /** The sequence's schemas, each with its own property name `${prefix}${index}`. */
  leaves: JsonObject[];
  required: boolean;
}
/** Each driver run names its properties anew, so no schema of a sequence is cached before it. */
let taskSchemaRun = 0;

const taskSchemaHistory: fc.Arbitrary<TaskSchemaHistory> = fc.record({
  length: fc.integer({ min: 1, max: 2 * TASK_SCHEMA_BOUND + 8 }),
  leaves: fc.array(fc.nat({ max: TASK_LEAVES.length - 1 }), { minLength: 1, maxLength: 4 }),
  required: fc.boolean(),
});
const resolveTaskSchemas = (history: TaskSchemaHistory): TaskSchemaPlan => ({
  leaves: Array.from(
    { length: history.length },
    (_, index) => TASK_LEAVES[history.leaves[index % history.leaves.length]]
  ),
  required: history.required,
});
const taskSchemaOf = (plan: TaskSchemaPlan, name: string, index: number): JsonObject => ({
  type: "object",
  properties: { [name]: copy(plan.leaves[index]) },
  ...(plan.required ? { required: [name] } : {}),
  additionalProperties: false,
});

const TASK_SCHEMA_STATES = [
  "a sequence longer than the bound",
  "a sequence that fills a fresh instance past the bound",
];
function taskSchemaStates(plan: TaskSchemaPlan): string[] {
  const states: string[] = [];
  if (plan.leaves.length > TASK_SCHEMA_BOUND) states.push(TASK_SCHEMA_STATES[0]);
  // Whatever the cache held before, an instance starts within the first bound's worth of
  // schemas, and the next bound + 1 fill it past the bound unless it restarts.
  if (plan.leaves.length > 2 * TASK_SCHEMA_BOUND) states.push(TASK_SCHEMA_STATES[1]);
  return states;
}

/** How far the sequence's live validators went past the bound; null where they stayed within it. */
interface TaskSchemaUse {
  /** The most schemas of the sequence one Ajv instance compiled. */
  instance: number | null;
  /** The schemas of the sequence the cache still served afterwards, newest first. */
  cached: number | null;
}
/** The first schema of the sequence a check did not apply: it refused the schema, or threw. */
interface TaskSchemaRefusal {
  index: number;
  check: "task tool" | "agent_report" | "report check";
  detail: string;
}
interface TaskSchemaExpectation {
  use: TaskSchemaUse;
  refused: TaskSchemaRefusal | null;
}

/** No task schema declares this property and each sets additionalProperties false, so a value holding it fails every one. */
const UNDECLARED_VALUE: JsonObject = { oracle_undeclared: true };

/**
 * How the task tool's check, agent_report and the task's report check treat one admitted schema:
 * each must apply it, so the value with an undeclared property fails each check. A refusal or a
 * throw is recorded, not raised, so a bound that breaks a check is a verdict, not a crash.
 */
async function taskSchemaRefusal(
  schema: JsonObject
): Promise<Omit<TaskSchemaRefusal, "index"> | null> {
  const spawn = attempt(() =>
    validateJsonSchemaSubsetSchema(copy(schema), {
      requireObjectSchema: true,
      taskOutputSchema: true,
    })
  );
  if ("threw" in spawn) return { check: "task tool", detail: spawn.threw };
  if (!spawn.returned.success) return { check: "task tool", detail: encode(spawn.returned) };
  const report = await attemptAsync(async () => {
    const tool = createAgentReportTool({
      workflowAgentOutputSchema: copy(schema),
      workflowAgentOutputSchemaFromTask: true,
      workspaceId: "oracle-workspace",
    } as unknown as ToolConfiguration);
    return (await tool.execute?.(copy(UNDECLARED_VALUE), {
      toolCallId: "oracle-call",
      messages: [],
      context: undefined,
    })) as unknown;
  });
  if ("threw" in report) return { check: "agent_report", detail: report.threw };
  if (!isRecord(report.returned) || report.returned.success !== false)
    return { check: "agent_report", detail: `accepted the value: ${encode(report.returned)}` };
  const final = attempt(() =>
    checkReportStructuredOutput(
      { taskOutputSchema: copy(schema) },
      { structuredOutput: copy(UNDECLARED_VALUE) },
      false
    )
  );
  if ("threw" in final) return { check: "report check", detail: final.threw };
  if (final.returned.validationMessage == null)
    return { check: "report check", detail: "accepted the value" };
  return null;
}

oracleProperty({
  id: "json-schema-subset-task-schemas-bounded",
  owns: [
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubset",
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubsetSchema",
  ],
  law: {
    statement: `For every sequence of distinct task schemas the task tool admits, checked with taskOutputSchema as the task tool, agent_report and the task's report check do, the compiled validators kept alive stay at most ${TASK_SCHEMA_BOUND}: no Ajv instance compiles more than ${TASK_SCHEMA_BOUND} of them, and the cache serves at most ${TASK_SCHEMA_BOUND} of them afterwards. The restart costs no check: each of the three still applies every schema of the sequence ("bounded validators").`,
    authority: `${DECIDED_1412}. Codex security review of coder/xum#8673 (PRRT_kwDOPxxmWM7D1bFf): an unbounded cache grew RSS by 199 MB for 200 accepted schemas. Ajv keeps every validator an instance compiled for the instance's life; removeSchema frees no generated code.`,
    limits: `Live validators are read through Ajv's compile calls and the cache, not the heap: an instance holds what it compiled, and the checker reaches it through its cache. A validator a caller still holds keeps its instance alive; the checks hold none past their return. The schemas use the task tool's keywords, so the host lowering compiles no branch. Workflow schemas are the host check's law ("compiled once").`,
  },
  histories: {
    arbitrary: taskSchemaHistory,
    runs: 10,
    fixedSeeds: [1],
    states: TASK_SCHEMA_STATES,
    constructed: [
      {
        name: "a sequence one past the bound",
        enters: [TASK_SCHEMA_STATES[0]],
        build: (generated: TaskSchemaHistory): TaskSchemaHistory => ({
          ...generated,
          length: TASK_SCHEMA_BOUND + 1,
        }),
      },
      {
        name: "a sequence twice the bound and more",
        enters: TASK_SCHEMA_STATES,
        build: (generated: TaskSchemaHistory): TaskSchemaHistory => ({
          ...generated,
          length: 2 * TASK_SCHEMA_BOUND + 2,
        }),
      },
    ],
  },
  resolve: resolveTaskSchemas,
  reached: taskSchemaStates,
  // Within the bound, nothing goes past it, and every check applies every admitted schema.
  model: (): TaskSchemaExpectation => ({ use: { instance: null, cached: null }, refused: null }),
  driver: async (plan, observe) => {
    const prefix = `task_schema_${(taskSchemaRun += 1)}_`;
    const schemas = plan.leaves.map((_, index) => taskSchemaOf(plan, `${prefix}${index}`, index));
    const texts = new Set(schemas.map((schema) => encode(schema)));
    let compiled = 0;
    const byInstance = new Map<object, number>();
    const prototype = Ajv.prototype as unknown as {
      compile: (this: Ajv, ...args: unknown[]) => unknown;
    };
    const compile = prototype.compile;
    prototype.compile = function (this: Ajv, ...args: unknown[]) {
      if (texts.has(encode(args[0]))) {
        compiled += 1;
        byInstance.set(this, (byInstance.get(this) ?? 0) + 1);
      }
      return compile.apply(this, args);
    };
    try {
      let refused: TaskSchemaRefusal | null = null;
      for (const [index, schema] of schemas.entries()) {
        // The task tool's check at spawn, the child's agent_report call, the report check.
        const refusal = await taskSchemaRefusal(schema);
        if (refusal != null) {
          refused = { index, ...refusal };
          break;
        }
      }
      observe("task schema checks", refused);
      const most = Math.max(0, ...byInstance.values());
      // Newest first, until a schema compiles again: the ones before it were still cached.
      let cached = 0;
      for (const schema of [...schemas].reverse()) {
        const before = compiled;
        validateJsonSchemaSubset(copy(schema), {}, { taskOutputSchema: true });
        if (compiled !== before) break;
        cached += 1;
      }
      observe("task schema use", {
        instance: most > TASK_SCHEMA_BOUND ? most : null,
        cached: cached > TASK_SCHEMA_BOUND ? cached : null,
      } satisfies TaskSchemaUse);
    } finally {
      prototype.compile = compile;
    }
  },
  check: (_plan, observations, expected) => {
    const refused = observed<TaskSchemaRefusal | null>(observations, "task schema checks");
    if (refused === undefined)
      return violation("task schema checks", "the driver recorded no checks", "bounded validators");
    const use = observed<TaskSchemaUse>(observations, "task schema use");
    if (use === undefined)
      return violation("task schema use", "the driver recorded no use", "bounded validators");
    return (
      differs(
        "task schema checks",
        "bounded validators",
        refused,
        expected.refused,
        "a check did not apply an admitted task schema"
      ) ??
      differs(
        "task schema use",
        "bounded validators",
        use,
        expected.use,
        `the sequence's live validators went past ${TASK_SCHEMA_BOUND}`
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "an unbounded cache serves every schema of the sequence again",
      law: "bounded validators",
      history: { constructed: "a sequence twice the bound and more" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "task schema use"
            ? { ...observation, value: { instance: null, cached: plan.leaves.length } }
            : observation
        ),
    },
    {
      name: "one instance compiles the whole sequence",
      law: "bounded validators",
      history: { constructed: "a sequence one past the bound" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "task schema use"
            ? { ...observation, value: { instance: plan.leaves.length, cached: null } }
            : observation
        ),
    },
    {
      name: "the restarted instance cannot compile, so agent_report refuses the next schema",
      law: "bounded validators",
      history: { constructed: "a sequence one past the bound" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "task schema checks"
            ? {
                ...observation,
                value: {
                  index: TASK_SCHEMA_BOUND,
                  check: "agent_report",
                  detail: "Error: Invalid workflow agent output schema for agent_report.",
                } satisfies TaskSchemaRefusal,
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Task errors bounded: a check of a model-supplied schema stops at its first error.
// ---------------------------------------------------------------------------------------------

const DECIDED_ERRORS = `Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14: the model-schema Ajv pool runs with allErrors false; workflow and xum run schemas keep allErrors true`;

/** For each TASK_LEAVES entry, a value it rejects. */
const TASK_LEAF_MISSES: readonly Json[] = [1, "x", 1.5, "x", "c", 2, "x", 1];

const TASK_ERROR_VALUES = ["empty", "wrong types", "undeclared", "items"] as const;
interface TaskErrorsHistory {
  /** The leaf of each property, `p0`, `p1`, …. */
  leaves: number[];
  required: boolean;
  value: number;
  /** How many array items the "items" value holds. */
  items: number;
}
interface TaskErrorsPlan {
  schema: JsonObject;
  value: Json;
}
const taskErrorsHistory: fc.Arbitrary<TaskErrorsHistory> = fc.record({
  leaves: fc.array(fc.nat({ max: TASK_LEAVES.length - 1 }), { minLength: 1, maxLength: 8 }),
  required: fc.boolean(),
  value: fc.nat({ max: TASK_ERROR_VALUES.length - 1 }),
  items: fc.integer({ min: 1, max: 6 }),
});
function resolveTaskErrors(history: TaskErrorsHistory): TaskErrorsPlan {
  const names = history.leaves.map((_, index) => `p${index}`);
  const item: JsonObject = {
    type: "object",
    properties: objectOf(
      names.map((name, index) => [name, copy(TASK_LEAVES[history.leaves[index]])])
    ),
    ...(history.required ? { required: names } : {}),
    additionalProperties: false,
  };
  const kind = TASK_ERROR_VALUES[history.value];
  const undeclared = objectOf(names.map((name) => [`${name}_undeclared`, 1]));
  switch (kind) {
    case "empty":
      return { schema: item, value: {} };
    case "wrong types":
      return {
        schema: item,
        value: objectOf(
          names.map((name, index) => [name, TASK_LEAF_MISSES[history.leaves[index]]])
        ),
      };
    case "undeclared":
      return { schema: item, value: undeclared };
    case "items":
      // The Codex case: array items that each miss every required property.
      return {
        schema: {
          type: "object",
          properties: { list: { type: "array", items: item } },
          required: ["list"],
          additionalProperties: false,
        },
        value: { list: Array.from({ length: history.items }, () => copy(undeclared)) },
      };
  }
}

const TASK_ERROR_STATES = ["a value that fails two or more times", "array items that each fail"];
function taskErrorStates(plan: TaskErrorsPlan): string[] {
  const states: string[] = [];
  if (referenceErrors(plan.schema, plan.value).length >= 2) states.push(TASK_ERROR_STATES[0]);
  const list = isRecord(plan.value) ? plan.value.list : undefined;
  if (Array.isArray(list) && list.length >= 2) states.push(TASK_ERROR_STATES[1]);
  return states;
}

/** The errors a check reported, or what it threw. */
type ErrorCount = { errors: number } | { threw: string };
const countOf = (result: unknown): ErrorCount =>
  isRecord(result) && Array.isArray(result.errors)
    ? { errors: result.errors.length }
    : { errors: 0 };

oracleProperty({
  id: "json-schema-subset-task-errors-bounded",
  owns: [
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubset",
    "src/common/utils/jsonSchemaSubset.ts#validateJsonSchemaSubsetSchema",
  ],
  law: {
    statement:
      'For every task schema the task tool admits and every value, the check with taskOutputSchema reports at most one validation error, so its work does not grow with the number of failures in the value ("task errors bounded").',
    authority: `${DECIDED_ERRORS}. Codex security review of coder/xum#8673 (PRRT_kwDOPxxmWM7D7gT-): with allErrors, an admitted 8,185-byte schema and a 3,008-byte result built 621,000 errors, blocked the event loop for 2.9 s and reached 393 MiB RSS.`,
    limits:
      "Judged on validateJsonSchemaSubset with taskOutputSchema and on agent_report for a task's schema; the report check formats the same errors. Which single error a check reports is not judged. Workflow and xum run schemas report every error, and the host check's laws judge them.",
  },
  histories: {
    arbitrary: taskErrorsHistory,
    runs: 40,
    fixedSeeds: [1],
    states: TASK_ERROR_STATES,
    constructed: [
      {
        name: "array items that each miss every required property",
        enters: TASK_ERROR_STATES,
        build: (generated: TaskErrorsHistory): TaskErrorsHistory => ({
          leaves: [0, 1, 2, 3, 4, 5, 6, 7],
          required: true,
          value: TASK_ERROR_VALUES.indexOf("items"),
          items: Math.max(generated.items, 3),
        }),
      },
    ],
  },
  resolve: resolveTaskErrors,
  reached: taskErrorStates,
  model: () => ({ most: 1 }),
  driver: async (plan, observe) => {
    const direct = attempt(() =>
      validateJsonSchemaSubset(copy(plan.schema), copy(plan.value), { taskOutputSchema: true })
    );
    const report = await attemptAsync(async () => {
      const tool = createAgentReportTool({
        workflowAgentOutputSchema: copy(plan.schema),
        workflowAgentOutputSchemaFromTask: true,
        workspaceId: "oracle-workspace",
      } as unknown as ToolConfiguration);
      return (await tool.execute?.(copy(plan.value), {
        toolCallId: "oracle-call",
        messages: [],
        context: undefined,
      })) as unknown;
    });
    observe("task check errors", {
      check: "threw" in direct ? { threw: direct.threw } : countOf(direct.returned),
      agentReport: "threw" in report ? { threw: report.threw } : countOf(report.returned),
    } satisfies Record<string, ErrorCount>);
  },
  check: (_plan, observations, expected) => {
    const counts = observed<Record<string, ErrorCount>>(observations, "task check errors");
    if (counts === undefined)
      return violation("task check errors", "the driver recorded no check", "task errors bounded");
    for (const [check, count] of Object.entries(counts)) {
      if ("threw" in count)
        return violation(
          "task check errors",
          `${check} threw: ${count.threw}`,
          "task errors bounded"
        );
      if (count.errors > expected.most)
        return violation(
          "task check errors",
          `${check} reported ${count.errors} errors, more than ${expected.most}`,
          "task errors bounded"
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "a check that reports every error",
      law: "task errors bounded",
      history: { constructed: "array items that each miss every required property" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "task check errors"
            ? {
                ...observation,
                value: { check: { errors: 2 }, agentReport: { errors: 2 } },
              }
            : observation
        ),
    },
  ],
});
