import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from "ajv";

export interface JsonSchemaValidationError {
  path: string;
  message: string;
}

export type JsonSchemaSubsetValidationResult =
  | { success: true }
  | { success: false; errors: JsonSchemaValidationError[] };

export function formatJsonSchemaValidationErrors(
  errors: readonly JsonSchemaValidationError[],
  options?: { maxErrors?: number }
): string {
  const visibleErrors =
    options?.maxErrors === undefined ? errors : errors.slice(0, options.maxErrors);
  return visibleErrors.map((error) => `${error.path}: ${error.message}`).join("; ");
}

// `addUsedSchema: false` keeps a schema's `$id` out of the shared instance, so a verdict never
// depends on an earlier call; `ownProperties` makes an omitted `constructor` field absent instead
// of Object's own function.
const ajv = new Ajv({
  allErrors: true,
  strict: false,
  validateSchema: true,
  addUsedSchema: false,
  ownProperties: true,
});
const validatorCache = new Map<string, ValidateFunction>();

const DRAFT_07_SCHEMA_URIS = new Set([
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema",
]);
/** Keywords of later drafts that draft-07 Ajv ignores, so the host would never enforce them. */
const LATER_DRAFT_KEYWORDS = [
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "prefixItems",
];
const MAX_SCHEMA_DEPTH = 64;
// OpenAI structured outputs: "up to 5000 object properties total, with up to 10 levels of
// nesting" and "up to 1000 enum values across all enum properties".
const MAX_PROPERTY_NESTING = 10;
const MAX_PROPERTIES = 5000;
const MAX_ENUM_VALUES = 1000;

function schemaError(path: string, message: string): JsonSchemaSubsetValidationResult {
  return { success: false, errors: [{ path, message }] };
}

/**
 * Validate a JSON Schema for the supported subset: draft-07, no `$ref`, no later-draft keywords.
 * `requireObjectSchema` (workflow agent output schemas) also requires an object root without a
 * root anyOf/oneOf, rejects a composition beside properties whose branches declare properties
 * (strict mode cannot send such a value), and applies OpenAI's size limits. Returns a result for
 * any value; it never throws.
 */
export function validateJsonSchemaSubsetSchema(
  schema: unknown,
  options?: { requireObjectSchema?: boolean }
): JsonSchemaSubsetValidationResult {
  if (!isPlainRecord(schema)) {
    return schemaError("$", "Schema must be an object");
  }
  const workflow = options?.requireObjectSchema === true;
  if (workflow && schema.type !== "object") {
    return schemaError(
      "$.type",
      "Workflow agent schemas must be object schemas; wrap scalar or array results in an object field"
    );
  }
  if (schema.$schema !== undefined && !DRAFT_07_SCHEMA_URIS.has(schema.$schema as string)) {
    return schemaError("$.$schema", "Only draft-07 JSON Schema is supported");
  }
  if (workflow && (schema.anyOf !== undefined || schema.oneOf !== undefined)) {
    return schemaError("$", "A workflow schema root must not be anyOf or oneOf");
  }
  const structureError = findUnsupportedStructure(schema, workflow);
  if (structureError != null) {
    return { success: false, errors: [structureError] };
  }

  try {
    if (!ajv.validateSchema(schema)) {
      return {
        success: false,
        errors: normalizeAjvErrors(ajv.errors ?? [], undefined, schema, { schemaErrors: true }),
      };
    }
    compileSchema(schema);
    return { success: true };
  } catch (error) {
    return schemaError("$", error instanceof Error ? error.message : "Invalid schema");
  }
}

export function validateJsonSchemaSubset(
  schema: unknown,
  value: unknown
): JsonSchemaSubsetValidationResult {
  const schemaValidation = validateJsonSchemaSubsetSchema(schema);
  if (!schemaValidation.success) {
    return schemaValidation;
  }

  const validate = compileSchema(schema);
  if (validate(value)) {
    return { success: true };
  }

  return { success: false, errors: normalizeAjvErrors(validate.errors ?? [], value, schema) };
}

function compileSchema(schema: unknown): ValidateFunction {
  const key = JSON.stringify(schema);
  const cached = validatorCache.get(key);
  if (cached != null) {
    return cached;
  }
  const validate = ajv.compile(schema as AnySchema);
  validatorCache.set(key, validate);
  return validate;
}

function normalizeAjvErrors(
  errors: readonly ErrorObject[],
  rootValue?: unknown,
  rootSchema?: unknown,
  options?: { schemaErrors?: boolean }
): JsonSchemaValidationError[] {
  return errors
    .map((error) => ({
      path: getErrorPath(error, options),
      message: getErrorMessage(error, rootValue, rootSchema),
      keyword: error.keyword,
    }))
    .sort((a, b) => getErrorSortWeight(a.keyword) - getErrorSortWeight(b.keyword))
    .map(({ path, message }) => ({ path, message }));
}

function getErrorSortWeight(keyword: string): number {
  if (keyword === "required") return 0;
  if (keyword === "enum") return 1;
  if (keyword === "type") return 2;
  if (keyword === "additionalProperties") return 99;
  return 10;
}

function getErrorPath(error: ErrorObject, options?: { schemaErrors?: boolean }): string {
  if (error.keyword === "required" && typeof error.params.missingProperty === "string") {
    return `${toDollarPath(error.instancePath)}.${error.params.missingProperty}`;
  }
  if (
    error.keyword === "additionalProperties" &&
    typeof error.params.additionalProperty === "string"
  ) {
    return `${toDollarPath(error.instancePath)}.${error.params.additionalProperty}`;
  }
  if (error.instancePath.length > 0) {
    return toDollarPath(error.instancePath);
  }
  if (options?.schemaErrors === true && error.schemaPath.length > 0) {
    return toDollarPath(error.schemaPath.replace(/^#\/?/u, "/"));
  }
  return "$";
}

function getErrorMessage(error: ErrorObject, rootValue?: unknown, rootSchema?: unknown): string {
  switch (error.keyword) {
    case "required":
      return "Required property is missing";
    case "type": {
      const expected = Array.isArray(error.params.type)
        ? error.params.type.join(" or ")
        : String(error.params.type);
      return `Expected ${expected}, got ${getJsonType(getValueAtPointer(rootValue, error.instancePath))}`;
    }
    case "enum": {
      const enumSchema =
        (error as ErrorObject & { schema?: unknown; parentSchema?: { enum?: unknown } }).schema ??
        (error as ErrorObject & { parentSchema?: { enum?: unknown } }).parentSchema?.enum ??
        getValueAtPointer(rootSchema, error.schemaPath.replace(/^#\/?/u, "/"));
      const allowedValues = Array.isArray(enumSchema)
        ? enumSchema.map(String).join(", ")
        : "the allowed values";
      return `Expected one of: ${allowedValues}`;
    }
    case "additionalProperties":
      return "Additional property is not allowed";
    default:
      return error.message ?? `JSON Schema validation failed: ${error.keyword}`;
  }
}

function getValueAtPointer(rootValue: unknown, pointer: string): unknown {
  let current = rootValue;
  for (const part of pointer.split("/").filter(Boolean).map(unescapePointer)) {
    if (Array.isArray(current) && /^\d+$/u.test(part)) {
      current = current[Number(part)];
      continue;
    }
    if (current != null && typeof current === "object") {
      current = (current as Record<string, unknown>)[part];
      continue;
    }
    return undefined;
  }
  return current;
}

function toDollarPath(pointer: string): string {
  if (pointer === "" || pointer === "/") {
    return "$";
  }
  return (
    "$" +
    pointer
      .split("/")
      .filter(Boolean)
      .map((part) => (/^\d+$/u.test(part) ? `[${part}]` : `.${unescapePointer(part)}`))
      .join("")
  );
}

function unescapePointer(part: string): string {
  return part.replaceAll("~1", "/").replaceAll("~0", "~");
}

const SINGLE_SUBSCHEMA_KEYWORDS = [
  "additionalItems",
  "contains",
  "additionalProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
];
const LIST_SUBSCHEMA_KEYWORDS = ["items", "allOf", "anyOf", "oneOf"];
const MAP_SUBSCHEMA_KEYWORDS = [
  "properties",
  "patternProperties",
  "definitions",
  "$defs",
  "dependencies",
];

/** The subschemas draft-07 applies under a node; enum, const, default and examples hold data. */
function subschemaEntries(node: Record<string, unknown>): Array<[string, string, unknown]> {
  const entries: Array<[string, string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    if (SINGLE_SUBSCHEMA_KEYWORDS.includes(key) || (key === "items" && !Array.isArray(value))) {
      entries.push([key, `.${key}`, value]);
    } else if (LIST_SUBSCHEMA_KEYWORDS.includes(key) && Array.isArray(value)) {
      for (const [index, item] of value.entries()) entries.push([key, `.${key}[${index}]`, item]);
    } else if (MAP_SUBSCHEMA_KEYWORDS.includes(key) && isPlainRecord(value)) {
      for (const [name, item] of Object.entries(value)) {
        if (key !== "dependencies" || !Array.isArray(item)) {
          entries.push([key, `.${key}.${name}`, item]);
        }
      }
    }
  }
  return entries;
}

/** Whether a node declares properties, itself or through allOf. */
function declaresProperties(node: unknown): boolean {
  return (
    isPlainRecord(node) &&
    (isPlainRecord(node.properties) ||
      (Array.isArray(node.allOf) && node.allOf.some(declaresProperties)))
  );
}

function unionBranches(node: Record<string, unknown>): unknown[] {
  return [
    ...(Array.isArray(node.anyOf) ? node.anyOf : []),
    ...(Array.isArray(node.oneOf) ? node.oneOf : []),
  ];
}

/** Whether a composition branch declares properties, itself or in a nested anyOf/oneOf. */
function branchDeclaresProperties(branch: unknown): boolean {
  return (
    declaresProperties(branch) ||
    (isPlainRecord(branch) && unionBranches(branch).some(branchDeclaresProperties))
  );
}

/**
 * The first unsupported structure in any schema position: too deep, `$ref`, a later-draft
 * keyword, and for workflow schemas a composition beside properties whose branch declares
 * properties, more than 10 nested properties levels, 5,000 properties or 1,000 enum values.
 */
function findUnsupportedStructure(
  root: Record<string, unknown>,
  workflow: boolean
): JsonSchemaValidationError | null {
  let properties = 0;
  let enumValues = 0;
  const visit = (
    node: unknown,
    path: string,
    depth: number,
    nesting: number
  ): JsonSchemaValidationError | null => {
    if (depth > MAX_SCHEMA_DEPTH) {
      return { path, message: "Schema is too deeply nested" };
    }
    if (!isPlainRecord(node)) {
      return null;
    }
    if (Object.hasOwn(node, "$ref")) {
      return { path, message: "$ref is not supported in workflow schemas" };
    }
    const later = LATER_DRAFT_KEYWORDS.find((keyword) => Object.hasOwn(node, keyword));
    if (later !== undefined) {
      return { path: `${path}.${later}`, message: `${later} is not supported (draft-07 only)` };
    }
    if (workflow) {
      if (isPlainRecord(node.properties)) {
        if (nesting + 1 > MAX_PROPERTY_NESTING) {
          return { path, message: "Schema nests properties more than 10 levels deep" };
        }
        properties += Object.keys(node.properties).length;
      }
      if (Array.isArray(node.enum)) {
        enumValues += node.enum.length;
      }
      if (declaresProperties(node) && unionBranches(node).some(branchDeclaresProperties)) {
        return {
          path,
          message:
            "An anyOf/oneOf beside properties must not declare properties; move them into the object",
        };
      }
    }
    for (const [keyword, childPath, child] of subschemaEntries(node)) {
      const error = visit(
        child,
        path + childPath,
        depth + 1,
        nesting + (keyword === "properties" ? 1 : 0)
      );
      if (error != null) return error;
    }
    return null;
  };
  const error = visit(root, "$", 0, 0);
  if (error != null) {
    return error;
  }
  if (workflow && properties > MAX_PROPERTIES) {
    return { path: "$", message: "Schema has more than 5000 properties" };
  }
  if (workflow && enumValues > MAX_ENUM_VALUES) {
    return { path: "$", message: "Schema has more than 1000 enum values" };
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function getJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
