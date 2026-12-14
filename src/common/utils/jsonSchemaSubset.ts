import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from "ajv";
import { MAX_TASK_SCHEMAS_PER_AJV_INSTANCE } from "@/common/constants/jsonSchema";
import { isObjectType, listOf, requiredPropertyNames } from "@/common/utils/tools/schemaSanitizer";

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
// of Object's own function. `allErrors` collects every failure, which a model-supplied schema can
// multiply (items × required properties) into hundreds of thousands of errors, so its pool stops
// at the first one.
const createAjv = (allErrors: boolean) =>
  new Ajv({
    allErrors,
    strict: false,
    addUsedSchema: false,
    ownProperties: true,
    // checkSchema runs the one meta-schema check and reports each error it finds; compiling a
    // schema that passed it does not check it again.
    validateSchema: false,
  });

/**
 * Validators compiled on one Ajv instance, by schema text. Ajv keeps every validator it compiled
 * until the instance itself is dropped, so a pool bounds its memory by starting a new instance
 * and cache once `maxSchemas` distinct schemas are compiled.
 */
interface ValidatorPool {
  ajv: Ajv;
  readonly validators: Map<string, ValidateFunction>;
  readonly maxSchemas: number;
  readonly allErrors: boolean;
}

/**
 * Workflow and `xum run` schemas: the user writes them. Compiled once per process (the host check
 * runs on every agent_report call), and a failed check reports every error.
 */
const workflowValidators: ValidatorPool = {
  ajv: createAjv(true),
  validators: new Map(),
  maxSchemas: Number.POSITIVE_INFINITY,
  allErrors: true,
};
/** Task output schemas: a model writes them, so their validators and their errors stay bounded. */
const taskSchemaValidators: ValidatorPool = {
  ajv: createAjv(false),
  validators: new Map(),
  maxSchemas: MAX_TASK_SCHEMAS_PER_AJV_INSTANCE,
  allErrors: false,
};

/**
 * `taskOutputSchema`: the schema is a task output schema a model wrote (the task tool's
 * output_schema), not a workflow step's or `xum run --output-schema`'s.
 */
export interface JsonSchemaSourceOptions {
  taskOutputSchema?: boolean;
}

function poolFor(options: JsonSchemaSourceOptions | undefined): ValidatorPool {
  return options?.taskOutputSchema === true ? taskSchemaValidators : workflowValidators;
}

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

type SchemaFailure = Extract<JsonSchemaSubsetValidationResult, { success: false }>;

function schemaError(path: string, message: string): SchemaFailure {
  return { success: false, errors: [{ path, message }] };
}

/** The first root rule a schema breaks: an object root and no root anyOf/oneOf (workflow), draft-07. */
function rootRuleError(
  schema: Record<string, unknown>,
  workflow: boolean
): JsonSchemaValidationError | undefined {
  if (workflow && schema.type !== "object") {
    return {
      path: "$.type",
      message:
        "Workflow agent schemas must be object schemas; wrap scalar or array results in an object field",
    };
  }
  if (schema.$schema !== undefined && !DRAFT_07_SCHEMA_URIS.has(schema.$schema as string)) {
    return { path: "$.$schema", message: "Only draft-07 JSON Schema is supported" };
  }
  if (workflow && (schema.anyOf !== undefined || schema.oneOf !== undefined)) {
    return { path: "$", message: "A workflow schema root must not be anyOf or oneOf" };
  }
  return undefined;
}

/**
 * Validate a JSON Schema for the supported subset: draft-07, no `$ref`, no later-draft keywords.
 * `requireObjectSchema` (workflow agent output schemas) also requires an object root without a
 * root anyOf/oneOf, rejects what strict mode cannot send (a node holding both anyOf and oneOf,
 * a composition beside properties whose branches declare properties, an object that requires a
 * property it does not declare, itself or through a property-less anyOf/oneOf branch), and
 * applies OpenAI's size limits. Returns a result for any value; it never throws.
 */
export function validateJsonSchemaSubsetSchema(
  schema: unknown,
  options: { requireObjectSchema?: boolean } & JsonSchemaSourceOptions
): JsonSchemaSubsetValidationResult {
  const checked = checkSchema(schema, options.requireObjectSchema === true, poolFor(options));
  return "validate" in checked ? { success: true } : checked;
}

export function validateJsonSchemaSubset(
  schema: unknown,
  value: unknown,
  options?: JsonSchemaSourceOptions
): JsonSchemaSubsetValidationResult {
  const checked = checkSchema(schema, false, poolFor(options));
  if (!("validate" in checked)) {
    return checked;
  }
  const { validate } = checked;
  if (validate(value)) {
    return { success: true };
  }

  return { success: false, errors: normalizeAjvErrors(validate.errors ?? [], value) };
}

/** The subset check of validateJsonSchemaSubsetSchema; a schema it accepts comes back compiled. */
function checkSchema(
  schema: unknown,
  workflow: boolean,
  pool: ValidatorPool
): { validate: ValidateFunction } | SchemaFailure {
  if (!isPlainRecord(schema)) {
    return schemaError("$", "Schema must be an object");
  }
  const structureError =
    rootRuleError(schema, workflow) ?? findUnsupportedStructure(schema, workflow);
  if (structureError !== undefined) {
    return { success: false, errors: [structureError] };
  }

  try {
    // The workflow instance checks every schema against the meta-schema: it is never replaced, so
    // the meta-schema compiles once.
    const meta = workflowValidators.ajv;
    if (!meta.validateSchema(schema)) {
      // The meta-schema validated the schema itself, so the schema is the value its errors read.
      return { success: false, errors: normalizeAjvErrors(meta.errors ?? [], schema) };
    }
    return { validate: compileSchema(pool, schema) };
  } catch (error) {
    return schemaError("$", error instanceof Error ? error.message : "Invalid schema");
  }
}

function compileSchema(pool: ValidatorPool, schema: unknown): ValidateFunction {
  const key = JSON.stringify(schema);
  const cached = pool.validators.get(key);
  if (cached != null) {
    return cached;
  }
  if (pool.validators.size >= pool.maxSchemas) {
    pool.ajv = createAjv(pool.allErrors);
    pool.validators.clear();
  }
  const validate = pool.ajv.compile(schema as AnySchema);
  pool.validators.set(key, validate);
  return validate;
}

function normalizeAjvErrors(
  errors: readonly ErrorObject[],
  rootValue: unknown
): JsonSchemaValidationError[] {
  return errors
    .map((error) => ({
      path: getErrorPath(error),
      message: getErrorMessage(error, rootValue),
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

function getErrorPath(error: ErrorObject): string {
  const path = toDollarPath(error.instancePath);
  // Ajv's required and additionalProperties errors name their property, a string, in params.
  if (error.keyword === "required") {
    return `${path}.${error.params.missingProperty as string}`;
  }
  if (error.keyword === "additionalProperties") {
    return `${path}.${error.params.additionalProperty as string}`;
  }
  return path;
}

function getErrorMessage(error: ErrorObject, rootValue: unknown): string {
  switch (error.keyword) {
    case "required":
      return "Required property is missing";
    case "type": {
      const expected = Array.isArray(error.params.type)
        ? error.params.type.join(" or ")
        : String(error.params.type);
      return `Expected ${expected}, got ${getJsonType(getValueAtPointer(rootValue, error.instancePath))}`;
    }
    case "enum":
      // Ajv's enum error carries the enum it checked, an array the meta-schema already required.
      return `Expected one of: ${(error.params.allowedValues as unknown[]).map(String).join(", ")}`;
    case "additionalProperties":
      return "Additional property is not allowed";
    default:
      return error.message ?? `JSON Schema validation failed: ${error.keyword}`;
  }
}

/**
 * The value at an Ajv instancePath. Each segment names a key or an index of an object or array
 * the validator walked into, so every step reads a container (an array index reads as its key).
 */
function getValueAtPointer(rootValue: unknown, pointer: string): unknown {
  return pointer
    .split("/")
    .slice(1)
    .map(unescapePointer)
    .reduce<unknown>((current, part) => (current as Record<string, unknown>)[part], rootValue);
}

function toDollarPath(pointer: string): string {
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

/** A keyword's subschemas: each one's path suffix and value. */
type SubschemaReader = (key: string, value: unknown) => Array<[string, unknown]>;
const single: SubschemaReader = (key, value) => [[`.${key}`, value]];
const list: SubschemaReader = (key, value) =>
  Array.isArray(value)
    ? value.map((item, index): [string, unknown] => [`.${key}[${index}]`, item])
    : [];
const map: SubschemaReader = (key, value) =>
  isPlainRecord(value)
    ? Object.entries(value).map(([name, item]): [string, unknown] => [`.${key}.${name}`, item])
    : [];

/** Where draft-07 applies subschemas under a node; enum, const, default and examples hold data. */
const SUBSCHEMA_READERS: Record<string, SubschemaReader> = {
  additionalItems: single,
  contains: single,
  additionalProperties: single,
  propertyNames: single,
  not: single,
  if: single,
  then: single,
  else: single,
  items: (key, value) => (Array.isArray(value) ? list(key, value) : single(key, value)),
  allOf: list,
  anyOf: list,
  oneOf: list,
  properties: map,
  patternProperties: map,
  definitions: map,
  $defs: map,
  // A dependencies entry is a schema or a list of property names.
  dependencies: (key, value) => map(key, value).filter(([, item]) => !Array.isArray(item)),
};

/**
 * How the workflow sanitizer reaches a node: made strict when it is an object, sent as its author
 * wrote it ("open": a composition branch beside an object that declares properties), merged into
 * its parent (an allOf branch: only its type, properties and required survive), or not sent.
 */
type Reach = "strict" | "open" | "merged" | "outside";
const branchReach = (parent: Reach, node: Record<string, unknown>): Reach =>
  parent === "strict" && !declaresProperties(node) ? "strict" : "open";
// The sanitizer sends a oneOf as an anyOf (the rules report a node that holds both).
const unionReach = (parent: Reach, node: Record<string, unknown>): Reach =>
  parent === "merged" ? "outside" : branchReach(parent, node);
/** The reach of a child under each keyword the sanitizer recurses through; any other is not sent. */
const CHILD_REACH: Record<string, (parent: Reach, node: Record<string, unknown>) => Reach> = {
  properties: () => "strict",
  allOf: () => "merged",
  items: (parent) => (parent === "merged" ? "outside" : "strict"),
  anyOf: unionReach,
  oneOf: unionReach,
};

function childReach(parent: Reach, keyword: string, node: Record<string, unknown>): Reach {
  return parent === "outside" || !Object.hasOwn(CHILD_REACH, keyword)
    ? "outside"
    : CHILD_REACH[keyword](parent, node);
}

interface SchemaChild {
  keyword: string;
  path: string;
  schema: unknown;
}

function subschemaEntries(node: Record<string, unknown>): SchemaChild[] {
  return Object.entries(node).flatMap(([keyword, value]) =>
    Object.hasOwn(SUBSCHEMA_READERS, keyword)
      ? SUBSCHEMA_READERS[keyword](keyword, value).map(([path, schema]) => ({
          keyword,
          path,
          schema,
        }))
      : []
  );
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
  return [...listOf(node.anyOf), ...listOf(node.oneOf)];
}

/** Whether a composition branch declares properties, itself or in a nested anyOf/oneOf. */
function branchDeclaresProperties(branch: unknown): boolean {
  return (
    declaresProperties(branch) ||
    (isPlainRecord(branch) && unionBranches(branch).some(branchDeclaresProperties))
  );
}

/** Whether a node is typed object, itself or, when it states no type, through an allOf branch. */
function objectTyped(node: unknown): boolean {
  return (
    isPlainRecord(node) &&
    (node.type !== undefined
      ? isObjectType(node.type)
      : Array.isArray(node.allOf) && node.allOf.some(objectTyped))
  );
}

/** Property names a node declares, itself and through allOf. */
function declaredPropertyNames(node: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const collect = (inner: unknown): void => {
    if (!isPlainRecord(inner)) return;
    if (isPlainRecord(inner.properties)) {
      for (const name of Object.keys(inner.properties)) names.add(name);
    }
    if (Array.isArray(inner.allOf)) inner.allOf.forEach(collect);
  };
  collect(node);
  return names;
}

/**
 * Names a node's property-less anyOf/oneOf branches require, theirs nested included. Such a
 * branch constrains the node's own object, which strict mode closes (#8525).
 */
function branchRequiredNames(node: Record<string, unknown>): string[] {
  return unionBranches(node).flatMap((branch) =>
    isPlainRecord(branch) && !declaresProperties(branch)
      ? [...requiredPropertyNames(branch), ...branchRequiredNames(branch)]
      : []
  );
}

/**
 * A name a strict object requires (itself, through allOf or through a property-less anyOf/oneOf
 * branch) that it does not declare.
 */
function undeclaredRequiredName(node: Record<string, unknown>): string | undefined {
  if (!objectTyped(node) && !declaresProperties(node)) return undefined;
  const declared = declaredPropertyNames(node);
  return [...requiredPropertyNames(node), ...branchRequiredNames(node)].find(
    (name) => !declared.has(name)
  );
}

interface StructureWalk {
  workflow: boolean;
  properties: number;
  enumValues: number;
}

interface SchemaPosition {
  path: string;
  /** Subschema steps from the root. */
  depth: number;
  /** `properties` maps on the way from the root, this node's own excluded. */
  nesting: number;
  reach: Reach;
}

/** The first rule a node breaks on its own: `$ref`, a later-draft keyword. */
function nodeError(
  node: Record<string, unknown>,
  path: string
): JsonSchemaValidationError | undefined {
  if (Object.hasOwn(node, "$ref")) {
    return { path, message: "$ref is not supported in workflow schemas" };
  }
  const later = LATER_DRAFT_KEYWORDS.find((keyword) => Object.hasOwn(node, keyword));
  return later === undefined
    ? undefined
    : { path: `${path}.${later}`, message: `${later} is not supported (draft-07 only)` };
}

/**
 * The first workflow rule a node breaks: properties nested too deep, a composition strict mode
 * cannot send, a strict object requiring an undeclared name. Counts the node's properties and
 * enum values into the walk.
 */
function workflowNodeError(
  walk: StructureWalk,
  node: Record<string, unknown>,
  at: SchemaPosition
): JsonSchemaValidationError | undefined {
  return (
    countedNestingError(walk, node, at) ??
    compositionError(node, at.path) ??
    undeclaredRequiredError(node, at)
  );
}

/** Counts the node's properties and enum values; properties nested too deep are an error. */
function countedNestingError(
  walk: StructureWalk,
  node: Record<string, unknown>,
  at: SchemaPosition
): JsonSchemaValidationError | undefined {
  if (isPlainRecord(node.properties)) {
    if (at.nesting + 1 > MAX_PROPERTY_NESTING) {
      return { path: at.path, message: "Schema nests properties more than 10 levels deep" };
    }
    walk.properties += Object.keys(node.properties).length;
  }
  if (Array.isArray(node.enum)) {
    walk.enumValues += node.enum.length;
  }
  return undefined;
}

/**
 * An anyOf beside a oneOf (strict mode has no oneOf, and one anyOf cannot carry both), or a
 * composition beside properties whose branch declares properties.
 */
function compositionError(
  node: Record<string, unknown>,
  path: string
): JsonSchemaValidationError | undefined {
  if (Array.isArray(node.anyOf) && Array.isArray(node.oneOf)) {
    return { path, message: "A schema must not hold both anyOf and oneOf" };
  }
  if (declaresProperties(node) && unionBranches(node).some(branchDeclaresProperties)) {
    return {
      path,
      message:
        "An anyOf/oneOf beside properties must not declare properties; move them into the object",
    };
  }
  return undefined;
}

function undeclaredRequiredError(
  node: Record<string, unknown>,
  at: SchemaPosition
): JsonSchemaValidationError | undefined {
  const undeclared = at.reach === "strict" ? undeclaredRequiredName(node) : undefined;
  return undeclared === undefined
    ? undefined
    : {
        path: `${at.path}.required`,
        message: `Required property "${undeclared}" must be declared in properties`,
      };
}

function structureError(
  walk: StructureWalk,
  node: unknown,
  at: SchemaPosition
): JsonSchemaValidationError | undefined {
  if (at.depth > MAX_SCHEMA_DEPTH) {
    return { path: at.path, message: "Schema is too deeply nested" };
  }
  if (!isPlainRecord(node)) {
    return undefined;
  }
  const error =
    nodeError(node, at.path) ?? (walk.workflow ? workflowNodeError(walk, node, at) : undefined);
  return error ?? childStructureError(walk, node, at);
}

function childStructureError(
  walk: StructureWalk,
  node: Record<string, unknown>,
  at: SchemaPosition
): JsonSchemaValidationError | undefined {
  for (const child of subschemaEntries(node)) {
    const error = structureError(walk, child.schema, {
      path: at.path + child.path,
      depth: at.depth + 1,
      nesting: child.keyword === "properties" ? at.nesting + 1 : at.nesting,
      reach: childReach(at.reach, child.keyword, node),
    });
    if (error !== undefined) return error;
  }
  return undefined;
}

/**
 * The first unsupported structure in any schema position: too deep, `$ref`, a later-draft
 * keyword, and for workflow schemas the rules of workflowNodeError and OpenAI's totals of 5,000
 * properties and 1,000 enum values.
 */
function findUnsupportedStructure(
  root: Record<string, unknown>,
  workflow: boolean
): JsonSchemaValidationError | undefined {
  const walk: StructureWalk = { workflow, properties: 0, enumValues: 0 };
  const error = structureError(walk, root, { path: "$", depth: 0, nesting: 0, reach: "strict" });
  if (error !== undefined) {
    return error;
  }
  if (walk.properties > MAX_PROPERTIES) {
    return { path: "$", message: "Schema has more than 5000 properties" };
  }
  if (walk.enumValues > MAX_ENUM_VALUES) {
    return { path: "$", message: "Schema has more than 1000 enum values" };
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function getJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
