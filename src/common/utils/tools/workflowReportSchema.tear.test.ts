// Property tests (tear pbt under bun test): a workflow output schema S keeps its meaning on the
// way to a strict provider. P = sanitizeWorkflowAgentReportSchemaForOpenAI(S). OpenAI's strict
// mode sends every declared property and no undeclared one, so a value v is lifted by writing null
// for each omitted optional property and dropping the keys a strict object no longer declares.
// Laws: P accepts lift(v) ("sound"); the host (normalizeWorkflowAgentReportPayloadForHostSchema,
// then validateJsonSchemaSubset) returns v, minus undeclared keys, and accepts it ("round trip");
// for every w that P accepts, the host's lowering drops exactly the nulls of optional properties
// whose own schema rejects null, and the host accepts w exactly when S accepts that lowering
// ("faithful"); P is strict and keeps OpenAI's supported keywords ("strict shape").
// Authority: OpenAI structured outputs ("additionalProperties: false must always be set", "All
// fields must be required", "Root objects must not be anyOf", the supported and unsupported
// keyword lists; strict mode "denote optional fields by adding null as a type option"),
// workflowReportPayload.ts ("a null value for an optional non-nullable field means the model
// omitted it"; "Where the field's schema accepts null, the null is a value and stays";
// "normalized by the first branch that accepts the result"), schemaSanitizer.ts, and the decisions
// by Thomas Kosiewski (2026-12-06 to 2026-12-15) the oracle cited. The reference meaning is a
// fresh draft-07 Ajv (accepts).
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
} from "@/common/utils/jsonSchemaSubset";
import {
  accepts,
  canonical,
  copy,
  isRecord,
  objectGen,
  objectOf,
  valueGen,
  type Json,
  type JsonObject,
} from "./jsonSchemaGrammar.tearFixture";
import { sanitizeWorkflowAgentReportSchemaForOpenAI } from "./schemaSanitizer";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "./workflowReportPayload";

const isObjectType = (type: unknown) =>
  type === "object" || (Array.isArray(type) && type.includes("object"));
const branchesOf = (schema: JsonObject): Json[] => [
  ...(Array.isArray(schema.anyOf) ? schema.anyOf : []),
  ...(Array.isArray(schema.oneOf) ? schema.oneOf : []),
];
const allOfOf = (schema: JsonObject): JsonObject[] =>
  Array.isArray(schema.allOf) ? schema.allOf.filter(isRecord) : [];

/** The properties a strict provider object declares: its own merged with its allOf branches'. */
function declared(schema: JsonObject): Map<string, Json> {
  const { properties } = merged(schema);
  return new Map(isRecord(properties) ? Object.entries(properties) : []);
}
function requiredOf(schema: JsonObject): Set<string> {
  const { required } = merged(schema);
  return new Set(Array.isArray(required) ? required.map(String) : []);
}
/** Whether the provider makes this node a strict object: once merged, it declares properties or is typed object. */
const strictObject = (schema: JsonObject): boolean => {
  const node = merged(schema);
  return isRecord(node.properties) || isObjectType(node.type);
};

/** The schema of item `at`: the single items schema, or that position of a tuple. */
const itemSchema = (schema: JsonObject, at: number): Json =>
  Array.isArray(schema.items) ? (schema.items[at] ?? true) : (schema.items ?? true);

/** v as strict mode sends it: null for each omitted declared property (`withNulls`), undeclared keys dropped. */
function lift(schema: Json, value: Json, withNulls: boolean): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value))
    return value.map((item, at) => lift(itemSchema(schema, at), item, withNulls));
  const unions = branchesOf(schema);
  if (isRecord(value) && strictObject(schema)) {
    const names = declared(schema);
    return objectOf(
      [...names].flatMap(
        ([name, inner]): Array<[string, Json]> =>
          Object.hasOwn(value, name)
            ? [[name, lift(inner, value[name], withNulls)]]
            : withNulls
              ? [[name, null]]
              : []
      )
    );
  }
  const branch = unions.find((b) => accepts(b, value));
  return branch === undefined ? value : lift(branch, value, withNulls);
}

/** w without the null of each optional property whose own schema rejects null; a composition by its first branch that accepts. */
function lower(schema: Json, value: Json): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) return value.map((item, at) => lower(itemSchema(schema, at), item));
  let lowered = value;
  if (isRecord(value) && strictObject(schema)) {
    const names = declared(schema);
    const required = requiredOf(schema);
    lowered = objectOf(
      Object.entries(value).flatMap(([name, inner]): Array<[string, Json]> => {
        if (!names.has(name)) return [[name, inner]];
        const own = names.get(name) as Json;
        if (inner === null && !required.has(name) && !accepts(own, null)) return [];
        return [[name, lower(own, inner)]];
      })
    );
  }
  for (const branch of branchesOf(schema)) {
    const candidate = lower(branch, lowered);
    if (accepts(branch, candidate)) return candidate;
  }
  return lowered;
}

const FORBIDDEN = [
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "oneOf",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$schema",
  "$defs",
  "definitions",
];
const SUPPORTED = [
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

/** The keywords the workflow path states it drops; allOf is merged and a oneOf is sent as an anyOf. */
const DROPPED = FORBIDDEN.filter((key) => key !== "allOf" && key !== "oneOf");

/**
 * A node with its allOf branches merged in, as schemaSanitizer.ts states: only a branch's object
 * type (when the node states none), its properties (the branch's keywords on top of the node's
 * own declaration of the name) and its required names survive.
 */
function merged(node: JsonObject): JsonObject {
  const out: JsonObject = { ...node };
  delete out.allOf;
  for (const branch of allOfOf(node).map(merged)) {
    if (isObjectType(branch.type) && out.type == null) out.type = branch.type;
    if (isRecord(branch.properties)) {
      const own = out.properties === undefined ? {} : out.properties;
      if (isRecord(own))
        out.properties = objectOf([
          ...Object.entries(own).filter(
            ([name]) => !Object.hasOwn(branch.properties as JsonObject, name)
          ),
          ...Object.entries(branch.properties).map(([name, inner]): [string, Json] => [
            name,
            Object.hasOwn(own, name) && isRecord(own[name]) && isRecord(inner)
              ? { ...own[name], ...inner }
              : inner,
          ]),
        ]);
    }
    if (Array.isArray(branch.required))
      out.required = [
        ...new Set([...(Array.isArray(out.required) ? out.required : []), ...branch.required]),
      ];
  }
  return out;
}

/** degrade(S): S without the keywords its path drops (law "faithful"). */
function degrade(schema: Json): Json {
  if (!isRecord(schema)) return schema;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(merged(schema))) {
    if (DROPPED.includes(key)) continue;
    if (key === "properties" && isRecord(value))
      out.properties = objectOf(
        Object.entries(value).map(([name, inner]) => [name, degrade(inner)])
      );
    else if ((key === "anyOf" || key === "oneOf") && Array.isArray(value))
      out.anyOf = value.map((branch) => degrade(branch));
    else if (key === "items" && Array.isArray(value)) out.items = value.map(degrade);
    else if (key === "items" || key === "additionalProperties") out[key] = degrade(value);
    else out[key] = value;
  }
  return out;
}

const NULL: Json = { type: "null" };
const isNullBranch = (branch: Json) => canonical(branch) === canonical(NULL);
/** Whether a schema admits null, read on what the provider sends of it (after stripping). */
const admitsNull = (schema: Json) => accepts(degrade(schema), null);

/**
 * The nullable forms of law "strict shape" for an optional property written as X and sent as P:
 * null is added once to the type and the enum X states, and an anyOf or oneOf none of whose
 * branches admits null gets one {type: "null"} branch, last; an X that admits null keeps its type
 * and enum; the wrapper {anyOf: [Y, {type: "null"}]} appears only where widening in place still
 * rejects null. An X that states none of type, enum, anyOf and oneOf only has to admit null.
 */
function expectNullable(sent: Json, written: Json, path: string): void {
  if (written === true) {
    expect(sent, `${path}: true stays true`).toBe(true);
    return;
  }
  if (!isRecord(written) || !isRecord(sent)) return;
  if (admitsNull(written)) {
    for (const key of ["type", "enum"])
      if (Object.hasOwn(written, key))
        expect(sent[key], `${path} admits null and keeps its ${key}`).toEqual(written[key]);
    return;
  }
  const keyword = Array.isArray(written.anyOf)
    ? "anyOf"
    : Array.isArray(written.oneOf)
      ? "oneOf"
      : null;
  if (written.type === undefined && !Array.isArray(written.enum) && keyword === null) return;
  const types = written.type === undefined ? [] : [written.type].flat();
  const branches = keyword === null ? [] : (written[keyword] as Json[]);
  const branchAdmitsNull = branches.some(admitsNull);
  const widened: JsonObject = { ...written };
  if (types.length > 0 && !types.includes("null")) widened.type = [...types, "null"];
  if (Array.isArray(written.enum) && !written.enum.includes(null))
    widened.enum = [...written.enum, null];
  if (keyword !== null && !branchAdmitsNull) widened[keyword] = [...branches, NULL];
  if (!admitsNull(widened)) {
    expect(
      Array.isArray(sent.anyOf) &&
        sent.anyOf.length === 2 &&
        isNullBranch(sent.anyOf[1]) &&
        !admitsNull(sent.anyOf[0]),
      `${path} is wrapped`
    ).toBe(true);
    return;
  }
  for (const key of ["type", "enum"])
    if (Object.hasOwn(written, key))
      expect(sent[key], `${path}: null added once to its ${key}`).toEqual(widened[key]);
  if (keyword !== null) {
    const sentBranches = sent.anyOf as Json[];
    expect(sentBranches.length, `${path}: one null branch, only when none admits null`).toBe(
      branches.length + (branchAdmitsNull ? 0 : 1)
    );
    if (!branchAdmitsNull)
      expect(
        isNullBranch(sentBranches[sentBranches.length - 1]),
        `${path}: the null branch last`
      ).toBe(true);
  }
}

/**
 * Law "strict shape" on every node the provider sends (properties, items, anyOf). An `open` node
 * is a property-less composition branch beside an object that declares properties, or inside
 * such a branch: it stays as its author wrote it.
 */
function expectStrict(provider: Json, original: Json, path: string, open = false): void {
  if (!isRecord(provider)) return;
  for (const key of FORBIDDEN)
    expect(Object.hasOwn(provider, key), `${path} keeps ${key}`).toBe(false);
  const properties = isRecord(provider.properties) ? provider.properties : null;
  const typedObject = isObjectType(provider.type) || (isRecord(original) && strictObject(original));
  if (properties !== null || (!open && typedObject)) {
    expect(provider.additionalProperties, `${path} is closed`).toBe(false);
    expect([...(provider.required as string[])].sort(), `${path} requires every property`).toEqual(
      Object.keys(properties ?? {}).sort()
    );
  }
  if (properties !== null) {
    const own = isRecord(original) ? declared(original) : new Map<string, Json>();
    const required = isRecord(original) ? requiredOf(original) : new Set<string>();
    const redeclared = new Set(
      (isRecord(original) ? allOfOf(original) : []).flatMap((branch) =>
        isRecord(branch.properties) ? Object.keys(branch.properties) : []
      )
    );
    for (const [name, inner] of Object.entries(properties)) {
      const was = own.get(name);
      // A property an allOf branch declares again is judged by "sound" only.
      if (was !== undefined && !required.has(name) && !redeclared.has(name))
        expectNullable(inner, was, `${path}.${name}`);
      // An optional property is made nullable in place, or wrapped as anyOf [schema, null].
      const node =
        isRecord(inner) &&
        Array.isArray(inner.anyOf) &&
        inner.anyOf.length === 2 &&
        isNullBranch(inner.anyOf[1]) &&
        !(isRecord(was) && (Array.isArray(was.anyOf) || Array.isArray(was.oneOf)))
          ? inner.anyOf[0]
          : inner;
      if (isRecord(was) && isRecord(node)) {
        for (const key of SUPPORTED)
          if (Object.hasOwn(was, key))
            expect(node[key], `${path}.${name} keeps ${key}`).toEqual(was[key]);
      }
      expectStrict(node, was ?? {}, `${path}.${name}`);
    }
  }
  if (isRecord(provider.items))
    expectStrict(provider.items, isRecord(original) ? (original.items ?? {}) : {}, `${path}[]`);
  if (Array.isArray(provider.items))
    provider.items.forEach((item, at) =>
      expectStrict(item, isRecord(original) ? itemSchema(original, at) : {}, `${path}[${at}]`)
    );
  if (Array.isArray(provider.anyOf))
    provider.anyOf.forEach((branch) =>
      expectStrict(branch, {}, `${path}|`, open || properties !== null)
    );
}

const rootGen = objectGen(2).map((schema): JsonObject => ({ ...schema, type: "object" }));
/** Root schemas the oracle constructed at the documented boundaries. */
const ROOTS: JsonObject[] = [
  { type: "object", properties: { a: { type: ["string", "null"], enum: ["a", "b"] } } },
  { type: "object", properties: { a: { const: null }, b: {} } },
  {
    type: "object",
    properties: {
      a: { type: "string", enum: ["a", null] },
      b: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
  },
  {
    type: "object",
    properties: { a: { type: "object", properties: { b: { type: "integer" } }, required: ["b"] } },
    required: ["a"],
  },
  {
    type: "object",
    properties: {
      list: {
        type: "array",
        items: { type: "object", properties: { x: { type: "string", pattern: "^a" } } },
        minItems: 1,
      },
    },
  },
  {
    type: "object",
    properties: {
      a: {
        oneOf: [{ type: "object", properties: { k: { type: "string" } } }, { type: "integer" }],
      },
    },
  },
  {
    type: "object",
    properties: { a: { type: "string" } },
    allOf: [{ properties: { m: { type: "string" } }, required: ["m"] }],
  },
  {
    type: "object",
    properties: { constructor: { type: "string" }, hasOwnProperty: { type: "number" } },
    additionalProperties: true,
  },
  {
    type: "object",
    properties: {
      a: { not: { type: "null" } },
      b: { if: { type: "string" }, then: { minLength: 1 } },
    },
    minProperties: 1,
  },
  {
    type: "object",
    properties: { map: { type: "object", additionalProperties: { type: "string" } } },
  },
];

const objectBranch: JsonObject = { type: "object", properties: { k: { type: "string" } } };
/** Roots with the values that reach their allOf merges, compositions and tuple items. */
const VALUED: Array<[JsonObject, Json[]]> = [
  [
    {
      type: "object",
      properties: { a: { type: "string", maxLength: 2 } },
      allOf: [{ properties: { a: { type: "string" } } }],
    },
    [{ a: "xyz" }, { a: "x" }, { a: null }],
  ],
  [
    {
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ allOf: [{ properties: { n: { type: "string" } }, required: ["n"] }] }],
    },
    [{ a: "a", n: "x" }, { n: "y" }, { a: null, n: null }],
  ],
  [
    { type: "object", properties: { o: { allOf: [{ type: "object" }] } } },
    [{ o: {} }, { o: { z: 1 } }, { o: null }],
  ],
  [
    {
      type: "object",
      properties: {
        a: {
          anyOf: [
            { type: "object", properties: { k: { type: "integer" } }, required: ["k"] },
            { type: "object", properties: { j: { type: "string" } } },
          ],
        },
      },
    },
    [{ a: { j: null } }, { a: { k: null } }, { a: { j: "s" } }],
  ],
  [
    { type: "object", properties: { a: { anyOf: [objectBranch, { type: "integer" }] } } },
    [{ a: { k: null } }, { a: 1 }, { a: { k: "x" } }],
  ],
  [
    { type: "object", properties: { a: { anyOf: [false, true, objectBranch] } } },
    [{ a: { k: null } }, { a: null }, { a: "s" }],
  ],
  [
    {
      type: "object",
      properties: {
        list: {
          type: "array",
          items: { type: "object", properties: { x: { type: "string" } } },
        },
      },
    },
    [{ list: [{ x: null }, { x: "a" }] }, { list: null }, { list: [] }],
  ],
  [
    {
      type: "object",
      properties: {
        o: {
          properties: {},
          allOf: [{ type: "object", properties: { z: { type: "number" } } }],
        },
      },
      allOf: [{ properties: { m: { type: "string" } } }],
    },
    [
      { m: null, o: { z: null } },
      { m: "x", o: null },
      { m: null, o: { z: 1 } },
    ],
  ],
  [
    {
      type: "object",
      properties: {
        t: { type: "array", items: [{ type: "object", properties: { x: { type: "string" } } }] },
      },
      required: ["t"],
    },
    [{ t: [{ x: null }] }, { t: [{}] }, { t: [] }],
  ],
  [
    {
      type: "object",
      properties: {
        f: false,
        i: { if: { type: "null" }, then: { const: null }, else: { type: "string" } },
        e: { if: { type: "string" }, then: { minLength: 1 }, else: { type: "null" } },
      },
    },
    [
      { i: null, e: null },
      { f: "s", i: null, e: null },
      { f: null, i: "s", e: "t" },
    ],
  ],
  [
    {
      type: "object",
      properties: {
        // Rejects null by its type while a branch admits it: widened in place, no null branch added.
        s: { type: "string", anyOf: [{ type: "null" }, { minLength: 1 }] },
        // A property-less branch beside properties stays open, so the object keeps its own names.
        o: {
          type: "object",
          properties: { a: { type: "string" } },
          anyOf: [{ type: "object", required: ["a"] }],
        },
      },
    },
    [{ s: "x", o: { a: "y" } }, { s: null, o: null }, { o: { a: null } }],
  ],
];

const workflowCase = rootGen.flatMap((schema) =>
  gen.tuple(gen.constant(schema), gen.array(valueGen(schema), { minLength: 3, maxLength: 3 }))
);

propTest(
  "a workflow schema's provider copy is strict, accepts each lifted value, and the host returns it",
  { seed: 1, maxRuns: 150 },
  VALUED.reduce(
    (prop, example) => prop.example([example]),
    ROOTS.reduce(
      (prop, root) => prop.example([[root, [{}, { a: "a" }, { a: null, b: 1 }]]]),
      property(workflowCase, ([schema, values], cx) => {
        // The grammar writes only shapes inside the subset.
        expect(
          validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true }),
          "the gate accepts the schema"
        ).toEqual({ success: true });
        const before = canonical(schema);
        const provider = sanitizeWorkflowAgentReportSchemaForOpenAI(schema) as Json;
        expect(canonical(schema), "the sanitizer leaves its input alone").toBe(before);
        expect(
          isRecord(provider) && provider.type === "object" && !Object.hasOwn(provider, "anyOf"),
          "P's root is an object without anyOf"
        ).toBe(true);
        expectStrict(provider, schema, "$");
        expect(
          canonical(sanitizeWorkflowAgentReportSchemaForOpenAI(copy(provider))),
          "sanitizing P again changes nothing"
        ).toBe(canonical(provider));
        for (const value of values) {
          if (!accepts(schema, value)) continue;
          const lifted = lift(schema, value, true);
          // What the host owes: the lowering of the lift, which is v without undeclared keys,
          // with a null kept where the property's schema accepts it.
          const returned = lower(schema, lifted);
          // Outside the domain: a value S accepts only through keys lift drops.
          if (!accepts(schema, returned)) continue;
          cx.collect("judged");
          expect(accepts(provider, lifted), `P accepts lift(${canonical(value)})`).toBe(true);
          const host = normalizeWorkflowAgentReportPayloadForHostSchema(schema, lifted) as Json;
          expect(canonical(host), `the host returns ${canonical(value)}`).toBe(canonical(returned));
          expect(validateJsonSchemaSubset(schema, host), "the host accepts it").toEqual({
            success: true,
          });
        }
      })
    )
  )
);

const providerCase = rootGen.flatMap((schema) => {
  const provider = sanitizeWorkflowAgentReportSchemaForOpenAI(schema) as Json;
  return gen.tuple(
    gen.constant(schema),
    gen.array(valueGen(provider), { minLength: 3, maxLength: 3 })
  );
});

propTest(
  "the host lowers what the provider sends and judges it by the original schema",
  { seed: 1, maxRuns: 150 },
  VALUED.reduce(
    (prop, example) => prop.example([example]),
    ROOTS.reduce(
      (prop, root) =>
        prop.example([
          [
            root,
            [{ a: null }, { a: "a", b: null }, { a: null, b: null, m: "x", constructor: null }],
          ],
        ]),
      property(providerCase, ([schema, sent], cx) => {
        const provider = sanitizeWorkflowAgentReportSchemaForOpenAI(schema) as Json;
        for (const w of sent) {
          if (!accepts(provider, w)) continue;
          const expected = lower(schema, w);
          cx.collect(accepts(schema, expected) ? "accepted" : "rejected");
          const degraded = degrade(schema);
          expect(
            accepts(degraded, lower(degraded, w)),
            `degrade(S) accepts the lowering of ${canonical(w)}`
          ).toBe(true);
          const host = normalizeWorkflowAgentReportPayloadForHostSchema(schema, w) as Json;
          expect(canonical(host), `the host lowers ${canonical(w)}`).toBe(canonical(expected));
          expect(
            validateJsonSchemaSubset(schema, host).success,
            `the host's verdict on ${canonical(w)}`
          ).toBe(accepts(schema, expected));
        }
      })
    )
  )
);
