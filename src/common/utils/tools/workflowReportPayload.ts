import { validateJsonSchemaSubset } from "@/common/utils/jsonSchemaSubset";
import { requiredPropertyNames, schemaAcceptsNull } from "@/common/utils/tools/schemaSanitizer";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalizeProperties(
  value: Record<string, unknown>,
  properties: Record<string, unknown>,
  required: Set<string>
): Record<string, unknown> {
  const normalized = { ...value };
  for (const [propertyName, propertySchema] of Object.entries(properties)) {
    // Own keys only: `in` would find Object.prototype's `constructor` on an omitted field.
    if (!Object.hasOwn(normalized, propertyName)) {
      continue;
    }
    if (
      normalized[propertyName] === null &&
      !required.has(propertyName) &&
      !schemaAcceptsNull(propertySchema)
    ) {
      delete normalized[propertyName];
      continue;
    }
    normalized[propertyName] = normalizeWorkflowAgentReportPayloadForHostSchema(
      propertySchema,
      normalized[propertyName]
    );
  }
  return normalized;
}

/**
 * Whether a branch accepts a value. A boolean branch is its own verdict: the subset validator
 * refuses a schema that is no object, which would make a `true` branch match nothing.
 */
function branchAccepts(option: unknown, value: unknown): boolean {
  return typeof option === "boolean" ? option : validateJsonSchemaSubset(option, value).success;
}

/**
 * The value normalized by the first anyOf (then oneOf) branch that accepts it, if any. A branch
 * constrains the same object, so it keeps the names in `required`, the ones the object requires.
 */
function normalizeMatchingUnionBranch(
  schema: Record<string, unknown>,
  value: unknown,
  required: ReadonlySet<string>
): { value: unknown } | undefined {
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const options = schema[keyword];
    if (!Array.isArray(options)) {
      continue;
    }
    for (const option of options) {
      const normalized = normalizeForHostSchema(option, value, required);
      if (branchAccepts(option, normalized)) {
        return { value: normalized };
      }
    }
  }
  return undefined;
}

function normalizeOwnItemsAndProperties(
  schema: Record<string, unknown>,
  value: unknown,
  required: Set<string>
): unknown {
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    return value.map((item, index) =>
      normalizeWorkflowAgentReportPayloadForHostSchema(
        Array.isArray(itemSchema) ? itemSchema[index] : itemSchema,
        item
      )
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  const properties = isRecord(schema.properties) ? schema.properties : null;
  return properties == null
    ? { ...value }
    : normalizeProperties({ ...value }, properties, required);
}

function normalizeItemsAndProperties(
  schema: Record<string, unknown>,
  value: unknown,
  required: Set<string>
): unknown {
  let normalized = normalizeOwnItemsAndProperties(schema, value, required);
  // Each allOf branch constrains the same value, an array's items as much as an object's
  // properties: an array typed only by an allOf branch gets its omitted fields dropped too.
  if (Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      normalized = normalizeForHostSchema(subSchema, normalized, required);
    }
  }
  return normalized;
}

/**
 * `inherited` names what the object a composition's branch constrains requires: a null sent on
 * such a name is a value on a required property, kept so validation reports it as sent, not as
 * missing.
 */
function normalizeForHostSchema(
  schema: unknown,
  value: unknown,
  inherited: ReadonlySet<string>
): unknown {
  if (!isRecord(schema)) {
    return value;
  }
  const required = new Set([...requiredPropertyNames(schema), ...inherited]);
  const normalized = normalizeItemsAndProperties(schema, value, required);
  const match = normalizeMatchingUnionBranch(schema, normalized, required);
  return match === undefined ? normalized : match.value;
}

/**
 * OpenAI strict tool schemas require every object property and represent originally-optional
 * properties as nullable. For host validation/persistence, a `null` value for an optional
 * non-nullable field means "the model omitted it", not an explicit workflow value. Where the
 * field's schema accepts null, the null is a value and stays. A value inside anyOf/oneOf (an
 * object, an array or a scalar) is normalized by the first branch that accepts the result.
 */
export function normalizeWorkflowAgentReportPayloadForHostSchema(
  schema: unknown,
  value: unknown
): unknown {
  return normalizeForHostSchema(schema, value, new Set());
}
