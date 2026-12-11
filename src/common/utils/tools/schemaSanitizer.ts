import { type Tool } from "ai";
import { isPlainObject } from "@/common/utils/isPlainObject";

/** A schema keyword read as a list: its items when it is an array, else none. */
export function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * JSON Schema keywords stripped from MCP tool schemas for OpenAI's Responses API.
 *
 * OpenAI's Structured Outputs has stricter JSON Schema validation than other providers.
 * MCP tools may have schemas with these keywords which work fine with Anthropic
 * but fail with OpenAI. The guide lists pattern, format, the numeric bounds, multipleOf,
 * minItems and maxItems as supported, so those stay (the workflow path keeps them too).
 *
 * @see https://platform.openai.com/docs/guides/structured-outputs
 * @see https://github.com/vercel/ai/discussions/5164
 */
const OPENAI_UNSUPPORTED_SCHEMA_PROPERTIES = new Set([
  // String validation
  "minLength",
  "maxLength",
  // Array validation
  "uniqueItems",
  // Object validation
  "minProperties",
  "maxProperties",
  // General
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

/**
 * Recursively strip unsupported schema properties for OpenAI compatibility.
 * This mutates the schema in place for efficiency.
 *
 * Only positions where deleting a keyword widens the schema are walked: properties, items,
 * additionalProperties, anyOf, allOf, definitions and $defs. Inside oneOf, not or if/then/else a
 * deletion can narrow it instead (two oneOf branches that differ only by a bound become equal,
 * and then accept nothing), so those stay as the server wrote them.
 */
function stripUnsupportedProperties(schema: unknown): void {
  if (!isPlainObject(schema)) {
    return;
  }
  for (const prop of OPENAI_UNSUPPORTED_SCHEMA_PROPERTIES) {
    delete schema[prop];
  }
  for (const subSchema of [
    ...Object.values(isPlainObject(schema.properties) ? schema.properties : {}),
    ...[schema.items].flat(),
    schema.additionalProperties,
    ...listOf(schema.anyOf),
    ...listOf(schema.allOf),
    ...Object.values(isPlainObject(schema.definitions) ? schema.definitions : {}),
    ...Object.values(isPlainObject(schema.$defs) ? schema.$defs : {}),
  ]) {
    stripUnsupportedProperties(subSchema);
  }
}

/**
 * Drop `propertyNames` from every subschema: @ai-sdk/openai throws
 * UnsupportedFunctionalityError for a boolean or non-string one before the request is sent,
 * which would break every OpenAI turn that offers the tool.
 */
function dropPropertyNames(schema: unknown): void {
  // A work list rather than recursion: this walk must reach as deep as JSON.stringify does.
  const pending: unknown[] = [schema];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      pending.push(...listOf(node));
      continue;
    }
    if (!isPlainObject(node)) continue;
    delete node.propertyNames;
    for (const [key, value] of Object.entries(node)) {
      if (TOOL_SUBSCHEMA_KEY.test(key)) {
        pending.push(value);
      } else if (TOOL_SCHEMA_MAP_KEY.test(key) && isPlainObject(value)) {
        pending.push(...Object.values(value));
      }
    }
  }
}

/** Whether each keyword, where a schema holds it, lets `null` through. */
const NULL_READERS: Record<string, (value: unknown, schema: Record<string, unknown>) => boolean> = {
  type: (type) => type === "null" || (Array.isArray(type) && type.includes("null")),
  enum: (values) => !Array.isArray(values) || values.includes(null),
  const: (value) => value === null,
  not: (inner) => !schemaAcceptsNull(inner),
  allOf: (branches) => !Array.isArray(branches) || branches.every(schemaAcceptsNull),
  anyOf: (branches) => !Array.isArray(branches) || branches.some(schemaAcceptsNull),
  oneOf: (branches) => !Array.isArray(branches) || branches.filter(schemaAcceptsNull).length === 1,
  if: (condition, schema) => {
    const branch = schemaAcceptsNull(condition) ? schema.then : schema.else;
    return branch === undefined || schemaAcceptsNull(branch);
  },
};

/**
 * Whether draft-07 JSON Schema accepts `null` for this schema. The one null reader for
 * makeNullable and both inverses (mcpServerManager's argument strip and the workflow host), so
 * a null the provider schema offers for an optional field is dropped exactly where the original
 * schema rejects it. A `$ref` is not resolved and reads as rejecting null.
 */
export function schemaAcceptsNull(schema: unknown): boolean {
  if (typeof schema === "boolean") {
    return schema;
  }
  return (
    isPlainObject(schema) &&
    schema.$ref === undefined &&
    Object.entries(NULL_READERS).every(
      ([keyword, accepts]) => !Object.hasOwn(schema, keyword) || accepts(schema[keyword], schema)
    )
  );
}

/**
 * A schema that also admits `null`. Every declared constraint is widened together (e.g.
 * `{ type: "string", enum }` needs both `"null"` in `type` and `null` in `enum`), otherwise
 * strict-mode validation still rejects the null; a schema that cannot be widened in place
 * (`const`, `allOf`, `not`, a oneOf whose branches already admit null) is wrapped as
 * `{ anyOf: [schema, { type: "null" }] }`.
 */
export function makeNullable(schema: unknown): unknown {
  if (schemaAcceptsNull(schema)) {
    return schema;
  }
  if (isPlainObject(schema)) {
    const widened: Record<string, unknown> = { ...schema };
    const types: unknown[] = schema.type === undefined ? [] : [schema.type].flat();
    if (types.length > 0 && !types.includes("null")) {
      widened.type = [...types, "null"];
    }
    const values: unknown[] | undefined = Array.isArray(schema.enum) ? schema.enum : undefined;
    if (values !== undefined && !values.includes(null)) {
      widened.enum = [...values, null];
    }
    for (const keyword of ["anyOf", "oneOf"] as const) {
      const options = schema[keyword];
      if (Array.isArray(options) && !options.some(schemaAcceptsNull)) {
        widened[keyword] = [...listOf(options), { type: "null" }];
      }
    }
    if (schemaAcceptsNull(widened)) {
      return widened;
    }
  }
  return { anyOf: [schema, { type: "null" }] };
}

// Recurse only into subschemas: const, enum, default and examples hold data. Draft-07
// `dependencies` is a map whose values are schemas or property-name lists; a list holds only
// strings, which a rewrite leaves alone.
const TOOL_SUBSCHEMA_KEY =
  /^(items|prefixItems|additionalItems|contains|additionalProperties|propertyNames|not|if|then|else|anyOf|allOf|oneOf|unevaluatedItems|unevaluatedProperties)$/;
const TOOL_SCHEMA_MAP_KEY =
  /^(properties|patternProperties|\$defs|definitions|dependentSchemas|dependencies)$/;

/** Rewrite every subschema of a JSON Schema bottom-up: children first, then the schema itself. */
export function mapToolSubschemas(
  node: unknown,
  rewrite: (schema: Record<string, unknown>) => Record<string, unknown>
): unknown {
  if (Array.isArray(node)) return node.map((item) => mapToolSubschemas(item, rewrite));
  if (!isPlainObject(node)) return node;
  const out = Object.fromEntries(
    Object.entries(node).map(([key, value]): [string, unknown] => {
      if (TOOL_SUBSCHEMA_KEY.test(key)) return [key, mapToolSubschemas(value, rewrite)];
      if (!TOOL_SCHEMA_MAP_KEY.test(key) || !isPlainObject(value)) return [key, value];
      const schemas = Object.entries(value).map(([name, schema]): [string, unknown] => [
        name,
        mapToolSubschemas(schema, rewrite),
      ]);
      return [key, Object.fromEntries(schemas)];
    })
  );
  return rewrite(out);
}

/** Property names an object schema requires, including those declared in `allOf` branches. */
export function requiredPropertyNames(schema: unknown): Set<string> {
  const required = new Set<string>();
  if (!isPlainObject(schema)) {
    return required;
  }
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      // Ajv reads a non-string entry by its string form (a 1 requires "1").
      required.add(String(key));
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      for (const key of requiredPropertyNames(subSchema)) {
        required.add(key);
      }
    }
  }
  return required;
}

/**
 * Widen every optional property to accept `null`, recursing through nested
 * object properties and array items. Mutates in place.
 *
 * OpenAI's Responses API normalizes function tools into strict mode, which
 * forces every property into `required`; a model then has to fabricate a
 * value for a parameter it would otherwise omit (an enum property gets an
 * invented member, not an empty string). `null` as a type option is OpenAI's
 * documented escape hatch, and mcpServerManager drops those nulls again
 * before the call reaches the server. Composition branches (anyOf/oneOf/allOf)
 * are left as-is because that inverse could not tell which branch the model
 * chose.
 */
function widenOptionalProperties(schema: unknown): void {
  if (!isPlainObject(schema)) {
    return;
  }
  if (isPlainObject(schema.properties)) {
    const required = requiredPropertyNames(schema);
    for (const [name, propSchema] of Object.entries(schema.properties)) {
      widenOptionalProperties(propSchema);
      if (!required.has(name)) {
        schema.properties[name] = makeNullable(propSchema);
      }
    }
  }
  widenOptionalProperties(schema.items);
}

/**
 * Return a sanitized clone of a JSON Schema for OpenAI Responses API
 * compatibility: unsupported keywords stripped, optional properties nullable.
 */
export function sanitizeJsonSchemaForOpenAI<T>(schema: T): T {
  const clonedSchema = JSON.parse(JSON.stringify(schema)) as T;
  dropPropertyNames(clonedSchema);
  stripUnsupportedProperties(clonedSchema);
  widenOptionalProperties(clonedSchema);
  return clonedSchema;
}

const OPENAI_WORKFLOW_REPORT_UNSUPPORTED_SCHEMA_PROPERTIES = new Set([
  "$defs",
  "$schema",
  "allOf",
  "default",
  "definitions",
  "dependentRequired",
  "dependentSchemas",
  "deprecated",
  "else",
  "examples",
  "if",
  // The host still enforces these, and the model writes null for an omitted field, so a bound
  // on the provider schema would count fields the host then drops.
  "maxProperties",
  "minProperties",
  "not",
  "readOnly",
  "then",
  // The host still enforces it. Strict mode sends every declared property and no undeclared
  // one, so two items that differ only in an omitted field or an undeclared key arrive equal.
  "uniqueItems",
  "writeOnly",
]);

/**
 * Return an OpenAI-compatible clone of a workflow agent output schema.
 *
 * Workflow authors can use Ajv validation keywords for host-side validation; this
 * sanitizer keeps supported constraints (pattern, numeric bounds, array bounds,
 * enum, anyOf) but removes unsupported composition/annotation keys and makes
 * object schemas strict for OpenAI tool parameters.
 */
export function sanitizeWorkflowAgentReportSchemaForOpenAI<T>(schema: T): T {
  const clonedSchema = JSON.parse(JSON.stringify(schema)) as T;
  sanitizeWorkflowAgentReportSchemaNode(clonedSchema);
  return clonedSchema;
}

/**
 * The schema of a name an allOf branch declares, merged into the node's own declaration of it:
 * the branch's keywords on top of the node's, so a branch that adds nothing (`true`, `{}`) keeps
 * the node's schema and every keyword OpenAI supports on it.
 */
function mergeSchemaRecords(own: unknown, branch: unknown): unknown {
  return isPlainObject(own) ? { ...own, ...(branch as object) } : branch;
}

/** Whether a JSON Schema `type` admits objects. */
export const isObjectType = (type: unknown): boolean =>
  type === "object" || (Array.isArray(type) && type.includes("object"));

/** Merge one allOf branch's object type and properties into the node the branch constrains. */
function mergeAllOfBranch(schema: Record<string, unknown>, branch: Record<string, unknown>): void {
  mergeAllOfObjectProperties(branch);
  if (isObjectType(branch.type) && schema.type == null) {
    schema.type = branch.type;
  }
  if (!isPlainObject(branch.properties)) {
    return;
  }
  schema.properties ??= {};
  if (!isPlainObject(schema.properties)) {
    return;
  }
  const properties = schema.properties;
  for (const [propertyName, propertySchema] of Object.entries(branch.properties)) {
    // Own keys only, and defined rather than assigned: a property named `__proto__` would
    // otherwise read Object.prototype and set the map's prototype instead of a key.
    Object.defineProperty(properties, propertyName, {
      value: mergeSchemaRecords(
        Object.hasOwn(properties, propertyName) ? properties[propertyName] : undefined,
        propertySchema
      ),
      enumerable: true,
      writable: true,
    });
  }
}

/**
 * Merge each allOf branch into the node. Required names are not merged: the caller reads them
 * through requiredPropertyNames, which already walks allOf.
 */
function mergeAllOfObjectProperties(schema: Record<string, unknown>): void {
  if (!Array.isArray(schema.allOf)) {
    return;
  }
  for (const branch of schema.allOf) {
    if (isPlainObject(branch)) {
      mergeAllOfBranch(schema, branch);
    }
  }
}

/**
 * Sanitize one node in place. `strict: false` leaves the node itself as open as its author wrote
 * it: a composition branch that declares no properties, beside an object that does (or inside
 * such a branch), constrains that same object, and making it strict would forbid the parent's
 * own properties. The gate reports a branch there that declares properties. `inherited` names
 * what the object a branch constrains requires: such a name stays non-nullable in the branch,
 * since a null there is no omission and the host rejects it.
 */
function sanitizeWorkflowAgentReportSchemaNode(
  schema: unknown,
  strict = true,
  inherited: ReadonlySet<string> = new Set()
): void {
  if (typeof schema !== "object" || schema === null) {
    return;
  }

  const obj = schema as Record<string, unknown>;
  mergeAllOfObjectProperties(obj);
  const requiredBeforeSanitizing = new Set([...requiredPropertyNames(obj), ...inherited]);
  for (const prop of OPENAI_WORKFLOW_REPORT_UNSUPPORTED_SCHEMA_PROPERTIES) {
    delete obj[prop];
  }

  // Strict mode has no oneOf; the gate reports a node that also holds an anyOf.
  if (Array.isArray(obj.oneOf)) {
    obj.anyOf = obj.oneOf;
    delete obj.oneOf;
  }

  const properties = isPlainObject(obj.properties) ? obj.properties : null;
  if (properties != null) {
    const originallyRequired = new Set(
      [...requiredBeforeSanitizing].filter((key) => Object.hasOwn(properties, key))
    );
    obj.additionalProperties = false;
    obj.required = Object.keys(properties);
    for (const [propertyName, propSchema] of Object.entries(properties)) {
      sanitizeWorkflowAgentReportSchemaNode(propSchema);
      if (!originallyRequired.has(propertyName)) {
        properties[propertyName] = makeNullable(propSchema);
      }
    }
  } else if (strict && isObjectType(obj.type)) {
    // No properties, so nothing to require: the gate reports a strict object that requires a
    // name it does not declare.
    obj.additionalProperties = false;
    obj.required = [];
  }

  for (const itemSchema of [obj.items].flat()) {
    sanitizeWorkflowAgentReportSchemaNode(itemSchema);
  }

  if (Array.isArray(obj.anyOf)) {
    for (const subSchema of obj.anyOf) {
      sanitizeWorkflowAgentReportSchemaNode(
        subSchema,
        strict && properties == null,
        requiredBeforeSanitizing
      );
    }
  }
}

/**
 * Sanitize a tool's parameter schema for OpenAI Responses API compatibility.
 *
 * OpenAI's Responses API has stricter JSON Schema validation than other providers.
 * This function creates a new tool with sanitized parameters that strips
 * unsupported schema properties like minLength, maximum, default, etc.
 *
 * Tools can have schemas in two places:
 * - `parameters`: Used by tools created with ai SDK's `tool()` function
 * - `inputSchema`: Used by MCP tools created with `dynamicTool()` (see mcpClient.ts)
 *
 * @param tool - The original tool to sanitize
 * @returns A new tool with sanitized parameter schema
 */
export function sanitizeToolSchemaForOpenAI(tool: Tool): Tool {
  // Access tool internals - the AI SDK tool structure varies:
  // - Regular tools have `parameters` (Zod schema)
  // - MCP/dynamic tools have `inputSchema` (JSON Schema wrapper with getter)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
  const toolRecord = tool as any as Record<string, unknown>;

  // Check for inputSchema first (MCP tools use this)
  // The inputSchema is a wrapper object with a jsonSchema getter
  if (toolRecord.inputSchema && typeof toolRecord.inputSchema === "object") {
    const inputSchemaWrapper = toolRecord.inputSchema as Record<string, unknown>;

    // Get the actual JSON Schema - it's exposed via a getter
    const rawJsonSchema = inputSchemaWrapper.jsonSchema;
    if (rawJsonSchema && typeof rawJsonSchema === "object") {
      // Deep clone and sanitize
      const clonedSchema = sanitizeJsonSchemaForOpenAI(rawJsonSchema) as Record<string, unknown>;

      // Create a new inputSchema wrapper that returns our sanitized schema
      const sanitizedInputSchema = {
        ...inputSchemaWrapper,
        // Override the jsonSchema getter with our sanitized version
        get jsonSchema() {
          return clonedSchema;
        },
      };

      // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
      return {
        ...tool,
        inputSchema: sanitizedInputSchema,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any as Tool;
    }
  }

  // Fall back to parameters (regular AI SDK tools)
  if (!toolRecord.parameters) {
    return tool;
  }

  // Deep clone and sanitize the parameters to avoid mutating the original
  const clonedParams = sanitizeJsonSchemaForOpenAI(toolRecord.parameters);

  // Create a new tool with sanitized parameters
  // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
  return {
    ...tool,
    parameters: clonedParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as Tool;
}

/**
 * The tool a sanitized copy came from. Hook rewrites are checked against its full schema: the
 * sanitized one drops constraints (minLength, pattern, bounds) the MCP server still enforces.
 * Enumerable, so descriptor clones and object spreads keep it.
 */
export const UNSANITIZED_TOOL = Symbol.for("xum.unsanitizedTool");

/** The tool before sanitizeToolSchemaForOpenAI, or the tool itself. */
export function unsanitizedTool(tool: Tool): unknown {
  return UNSANITIZED_TOOL in tool ? (tool as Record<symbol, unknown>)[UNSANITIZED_TOOL] : tool;
}

/**
 * Sanitize all MCP tools for OpenAI compatibility.
 *
 * @param mcpTools - Record of MCP tools to sanitize
 * @returns Record of sanitized tools
 */
export function sanitizeMCPToolsForOpenAI(mcpTools: Record<string, Tool>): Record<string, Tool> {
  const sanitized: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(mcpTools)) {
    const copy = sanitizeToolSchemaForOpenAI(tool);
    if (copy !== tool) {
      Object.defineProperty(copy, UNSANITIZED_TOOL, {
        value: unsanitizedTool(tool),
        enumerable: true,
      });
    }
    sanitized[name] = copy;
  }
  return sanitized;
}
