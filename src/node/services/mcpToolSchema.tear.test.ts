// Property tests (tear pbt under bun test): an MCP server's input schema S keeps its meaning on
// the OpenAI path. Tools are built as mcpClient.ts builds them (dynamicTool over
// jsonSchema(declaredToolInputSchema(S))), wrapped by wrapMCPTools (its argument strip) and
// copied by sanitizeMCPToolsForOpenAI; P is the copy's schema.
// Laws: P holds none of the ten keywords the MCP sanitizer strips where it walks and no
// propertyNames anywhere, keeps the nine OpenAI supports, and its root has properties and is
// closed unless the server opens it or composes it ("MCP shape"); P accepts lift(v) for every v
// that S accepts, with null for each omitted optional property ("sound"); for every w that P
// accepts, the server receives w without "" and without the null of each optional parameter whose
// schema rejects null, through properties and items ("faithful"); sanitizing again changes nothing
// and a tool without a schema comes back as it was ("idempotent"); unsanitizedTool leads every
// copy back to the tool ("unsanitized link"); any JSON arguments reach the server ("no throw").
// Authority: schemaSanitizer.ts (stripUnsupportedProperties "Only positions where deleting a
// keyword widens the schema are walked"; dropPropertyNames; UNSANITIZED_TOOL "Enumerable, so
// descriptor clones and object spreads keep it"), mcpClient.ts declaredToolInputSchema ("default
// to false only when absent"), mcpServerManager.ts sanitizeMCPToolArgs ("" and "null the schema
// does not accept", #2887), the MCP specification 2025-11-25, OpenAI strict mode, and the
// decisions by Thomas Kosiewski (2026-12-06 to 2026-12-15) the oracle cited.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { dynamicTool, jsonSchema, type Tool } from "ai";
import {
  sanitizeJsonSchemaForOpenAI,
  sanitizeMCPToolsForOpenAI,
  sanitizeToolSchemaForOpenAI,
  unsanitizedTool,
} from "@/common/utils/tools/schemaSanitizer";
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
} from "@/common/utils/tools/jsonSchemaGrammar.tearFixture";
import { declaredToolInputSchema } from "./mcpClient";
import { wrapMCPTools } from "./mcpServerManager";

const STRIPPED = [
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

interface Built {
  tool: Tool;
  received: unknown[];
}
/** An MCP tool as mcpClient builds it and wrapMCPTools wraps it; `received` is what the server got. */
function build(serverSchema: JsonObject): Built {
  const received: unknown[] = [];
  const tool = dynamicTool({
    description: "d",
    inputSchema: jsonSchema(declaredToolInputSchema(copy(serverSchema))),
    execute: (args: unknown) => {
      received.push(args);
      return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
    },
  });
  return { tool: wrapMCPTools({ t: tool }).t, received };
}
const schemaOfTool = (tool: Tool): Json =>
  (tool as unknown as { inputSchema: { jsonSchema: Json } }).inputSchema.jsonSchema;

/** Walked positions: root, properties, items, additionalProperties, anyOf, allOf, definitions, $defs. */
function* walked(node: Json, path: string): Generator<[JsonObject, string]> {
  if (!isRecord(node)) return;
  yield [node, path];
  if (isRecord(node.properties))
    for (const [name, inner] of Object.entries(node.properties))
      yield* walked(inner, `${path}.${name}`);
  for (const item of [node.items].flat()) yield* walked(item, `${path}[]`);
  yield* walked(node.additionalProperties, `${path}{}`);
  for (const keyword of ["anyOf", "allOf"])
    if (Array.isArray(node[keyword]))
      for (const b of node[keyword] as Json[]) yield* walked(b, `${path}|`);
  for (const keyword of ["definitions", "$defs"])
    if (isRecord(node[keyword]))
      for (const inner of Object.values(node[keyword] as JsonObject))
        yield* walked(inner, `${path}#`);
}
function* everyNode(node: Json): Generator<JsonObject> {
  if (Array.isArray(node)) for (const item of node) yield* everyNode(item);
  if (!isRecord(node)) return;
  yield node;
  for (const [key, value] of Object.entries(node))
    if (key !== "const" && key !== "enum" && key !== "default" && key !== "examples")
      yield* everyNode(value);
}

/** v as strict mode sends it: null for each omitted optional property, through properties and items; the root's undeclared keys dropped when P closes it. */
function lift(schema: Json, value: Json, root: boolean, closedRoot: boolean): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value))
    return isRecord(schema.items)
      ? value.map((item) => lift(schema.items, item, false, false))
      : value;
  if (!isRecord(value) || !isRecord(schema.properties)) return value;
  const properties = schema.properties;
  const entries = Object.entries(value).flatMap(
    ([name, inner]): Array<[string, Json]> =>
      Object.hasOwn(properties, name)
        ? [[name, lift(properties[name], inner, false, false)]]
        : root && closedRoot
          ? []
          : [[name, inner]]
  );
  for (const name of Object.keys(properties))
    if (!Object.hasOwn(value, name)) entries.push([name, null]);
  return objectOf(entries);
}

/** What the server receives for w: no "" and no null the parameter's schema rejects on an optional parameter, through properties and items. */
function lower(schema: Json, value: Json): Json {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value))
    return isRecord(schema.items) ? value.map((item) => lower(schema.items, item)) : value;
  if (!isRecord(value) || !isRecord(schema.properties)) return value;
  const properties = schema.properties;
  const required = new Set<string>();
  for (const node of [schema, ...(Array.isArray(schema.allOf) ? schema.allOf : [])])
    if (isRecord(node) && Array.isArray(node.required))
      for (const n of node.required) if (typeof n === "string") required.add(n);
  return objectOf(
    Object.entries(value).flatMap(([name, inner]): Array<[string, Json]> => {
      const own = Object.hasOwn(properties, name) ? properties[name] : undefined;
      if (
        !required.has(name) &&
        (inner === "" || (inner === null && own !== undefined && !accepts(own, null)))
      )
        return [];
      return [[name, own === undefined ? inner : lower(own, inner)]];
    })
  );
}

const serverGen = objectGen(2).map((schema): JsonObject => ({ ...schema, type: "object" }));
const SERVERS: JsonObject[] = [
  {
    type: "object",
    properties: {
      q: { type: "string", minLength: 1, pattern: "^a" },
      n: { type: "integer", minimum: 0, default: 1 },
    },
    required: ["q"],
  },
  {
    type: "object",
    properties: {
      tags: {
        type: "array",
        items: { type: "string", maxLength: 3 },
        uniqueItems: true,
        maxItems: 2,
      },
    },
  },
  {
    type: "object",
    properties: {
      o: {
        type: "object",
        propertyNames: { pattern: "^x" },
        properties: { x: { type: "string" } },
      },
    },
    propertyNames: false,
  },
  {
    type: "object",
    properties: { a: { type: ["string", "null"] }, b: { enum: ["a", null] }, c: { const: null } },
  },
  { type: "object", properties: { a: { oneOf: [{ minLength: 1 }, { maxLength: 0 }] } } },
  { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
  { type: "object", properties: { a: { type: "string" } }, anyOf: [{ required: ["a"] }] },
  {
    type: "object",
    properties: { a: { type: "string" } },
    $defs: { d: { type: "string", minLength: 2 } },
    definitions: { e: { default: 1 } },
  },
  { type: "object" },
];
const serverCase = serverGen.flatMap((schema) =>
  gen.tuple(gen.constant(schema), gen.array(valueGen(schema), { minLength: 3, maxLength: 3 }))
);

propTest(
  "an MCP tool's provider schema is shaped for OpenAI and accepts each lifted value",
  { seed: 1, maxRuns: 150 },
  [
    // Omitted optional properties below the root: inside an object property and in an item.
    [
      {
        type: "object",
        properties: {
          o: { type: "object", properties: { x: { type: "string" } } },
          list: { type: "array", items: { type: "object", properties: { y: { type: "number" } } } },
        },
        required: ["o", "list"],
      },
      [
        { o: {}, list: [{}] },
        { o: { x: "a" }, list: [{ y: 1 }, {}] },
        { o: {}, list: [] },
      ],
    ] as [JsonObject, Json[]],
  ].reduce(
    (prop, example) => prop.example([example]),
    SERVERS.reduce(
      (prop, server) => prop.example([[server, [{}, { a: "a", q: "a" }, { x: 1 }]]]),
      property(serverCase, ([server, values], cx) => {
        const { tool } = build(server);
        const sanitized = sanitizeMCPToolsForOpenAI({ t: tool }).t;
        const provider = schemaOfTool(sanitized);
        const declared = schemaOfTool(tool);
        expect(canonical(declared), "the original tool keeps its schema").toBe(
          canonical(declaredToolInputSchema(copy(server)))
        );
        for (const [node, path] of walked(provider, "$")) {
          for (const key of STRIPPED)
            expect(Object.hasOwn(node, key), `${path} keeps ${key}`).toBe(false);
        }
        for (const node of everyNode(provider))
          expect(Object.hasOwn(node, "propertyNames"), "no propertyNames").toBe(false);
        // The nine supported keywords survive where the server wrote them (through properties and items).
        const expectKept = (was: Json, now: Json, path: string): void => {
          if (!isRecord(was) || !isRecord(now)) return;
          const inner =
            Array.isArray(now.anyOf) && !Array.isArray(was.anyOf) && isRecord(now.anyOf[0])
              ? now.anyOf[0]
              : now;
          for (const key of SUPPORTED)
            if (Object.hasOwn(was, key))
              expect(inner[key], `${path} keeps ${key}`).toEqual(was[key]);
          if (isRecord(was.properties) && isRecord(inner.properties)) {
            for (const [name, schema] of Object.entries(was.properties))
              expectKept(schema, inner.properties[name], `${path}.${name}`);
          }
          if (isRecord(was.items)) expectKept(was.items, inner.items, `${path}[]`);
        };
        expectKept(declared, provider, "$");
        expect(isRecord(provider) && isRecord(provider.properties), "P's root has properties").toBe(
          true
        );
        const composed = ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(server[k]));
        const closed = server.additionalProperties === undefined && !composed;
        if (closed)
          expect((provider as JsonObject).additionalProperties, "P's root is closed").toBe(false);
        else
          expect(
            (provider as JsonObject).additionalProperties,
            "P's root keeps the server's additionalProperties"
          ).toEqual(server.additionalProperties);
        // Optional properties admit null, in place when they state a type or an enum.
        const required = new Set(
          (Array.isArray(server.required) ? server.required : []).map(String)
        );
        for (const [name, inner] of Object.entries(
          (provider as JsonObject).properties as JsonObject
        )) {
          if (!required.has(name))
            expect(accepts(inner, null), `optional ${name} admits null`).toBe(true);
          const was = (server.properties as JsonObject)[name];
          if (
            !required.has(name) &&
            isRecord(was) &&
            (typeof was.type === "string" || Array.isArray(was.enum)) &&
            !accepts(was, null) &&
            !Array.isArray(was.anyOf) &&
            !Array.isArray(was.oneOf) &&
            was.const === undefined &&
            !Array.isArray(was.allOf) &&
            was.not === undefined &&
            was.if === undefined
          ) {
            expect(
              Array.isArray((inner as JsonObject).anyOf) && !Array.isArray(was.anyOf),
              `optional ${name} is widened in place`
            ).toBe(false);
          }
        }
        for (const value of values) {
          if (!accepts(server, value)) continue;
          const lifted = lift(declared, value, true, closed);
          if (!accepts(server, lower(declared, lifted))) continue;
          cx.collect("judged");
          expect(accepts(provider, lifted), `P accepts lift(${canonical(value)})`).toBe(true);
        }
      })
    )
  )
);

/** degrade(S) on the MCP path: S without the keywords P strips where the SDK reads them, and propertyNames. */
function degrade(node: Json): Json {
  if (!isRecord(node)) return node;
  const mapped = (value: Json) =>
    isRecord(value)
      ? objectOf(Object.entries(value).map(([name, inner]) => [name, degrade(inner)]))
      : value;
  return objectOf(
    Object.entries(node).flatMap(([key, value]): Array<[string, Json]> => {
      if (STRIPPED.includes(key) || key === "propertyNames") return [];
      if (key === "properties" || key === "definitions" || key === "$defs")
        return [[key, mapped(value)]];
      if (key === "items" || key === "anyOf" || key === "allOf")
        return [[key, Array.isArray(value) ? value.map(degrade) : degrade(value)]];
      if (key === "additionalProperties") return [[key, degrade(value)]];
      return [[key, value]];
    })
  );
}

const sentCase = serverGen.flatMap((schema) => {
  const provider = schemaOfTool(sanitizeMCPToolsForOpenAI({ t: build(schema).tool }).t);
  return gen.tuple(
    gen.constant(schema),
    gen.array(valueGen(provider), { minLength: 3, maxLength: 3 })
  );
});

propTest(
  "the server receives what the model sent without the provider's nulls and empty strings",
  { seed: 1, maxRuns: 120 },
  SERVERS.reduce(
    (prop, server) =>
      prop.example([
        [
          server,
          [
            { q: "", n: null },
            { a: null, b: null, c: null },
            { tags: ["", null], o: { x: "" } },
          ],
        ],
      ]),
    SERVERS.reduce(
      (prop, server) =>
        prop.example([
          [
            server,
            [
              { q: null, n: 1 },
              { q: "a", n: null, o: { x: null }, tags: null },
              { a: 1, q: "a" },
            ],
          ],
        ]),
      property(sentCase, async ([server, sent], cx) => {
        const { tool, received } = build(server);
        const declared = schemaOfTool(tool);
        const sanitized = sanitizeMCPToolsForOpenAI({ t: tool }).t;
        const provider = schemaOfTool(sanitized);
        const composed = ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(server[k]));
        for (const w of sent) {
          cx.collect(isRecord(w) ? "object" : "other");
          // Law "faithful": what P accepts lowers to a value degrade(S) accepts. An object-level
          // composition is outside it: OpenAI runs such a tool non-strict.
          if (isRecord(w) && !composed && accepts(provider, w))
            expect(
              accepts(degrade(declared), lower(declared, w)),
              `degrade(S) accepts the lowering of ${canonical(w)}`
            ).toBe(true);
          received.length = 0;
          await sanitized.execute?.(copy(w), {
            toolCallId: "call",
            messages: [],
            context: undefined,
          });
          expect(received.length, "the server got one call").toBe(1);
          // Arguments that are not an object are outside the MCP domain: only that they arrive is checked.
          if (isRecord(w))
            expect(canonical(received[0]), `the server receives ${canonical(w)} lowered`).toBe(
              canonical(lower(declared, w))
            );
        }
      })
    )
  )
);

propTest(
  "sanitizing is idempotent, and every copy leads back to its tool",
  { seed: 1, maxRuns: 80 },
  SERVERS.reduce(
    (prop, server) => prop.example([server]),
    property(serverGen, (server) => {
      const { tool } = build(server);
      const once = sanitizeMCPToolsForOpenAI({ t: tool }).t;
      const twice = sanitizeMCPToolsForOpenAI({ t: once }).t;
      const provider = schemaOfTool(once);
      expect(canonical(schemaOfTool(twice)), "a second pass changes nothing").toBe(
        canonical(provider)
      );
      expect(canonical(sanitizeJsonSchemaForOpenAI(copy(provider))), "sanitizing P again").toBe(
        canonical(provider)
      );
      expect(canonical(sanitizeJsonSchemaForOpenAI(copy(server))), "two sanitizations agree").toBe(
        canonical(sanitizeJsonSchemaForOpenAI(copy(server)))
      );
      expect(
        canonical(schemaOfTool(sanitizeToolSchemaForOpenAI(tool))),
        "the entry points agree"
      ).toBe(canonical(provider));
      const parameters = sanitizeToolSchemaForOpenAI({
        parameters: copy(server),
      } as unknown as Tool) as unknown as { parameters: Json };
      expect(canonical(parameters.parameters), "a parameters tool").toBe(
        canonical(sanitizeJsonSchemaForOpenAI(copy(server)))
      );
      for (const [name, copyOf] of [
        ["itself", tool],
        ["the copy", once],
        ["the second copy", twice],
        ["a spread", { ...once }],
      ] as const) {
        expect(unsanitizedTool(copyOf as Tool), `${name} leads back to the tool`).toBe(tool);
      }
      expect(Object.keys(once).sort(), "the copy's own string keys").toEqual(
        Object.keys(tool).sort()
      );
      expect(Object.keys(twice).sort(), "the second copy's own string keys").toEqual(
        Object.keys(tool).sort()
      );
    })
  )
);

propTest(
  "a tool without a schema comes back as it was, and any arguments reach the server",
  { seed: 1 },
  property(gen.constant(0), async () => {
    const bare = {
      description: "d",
      execute: () => Promise.resolve({ content: [] }),
    } as unknown as Tool;
    const keys = Reflect.ownKeys(bare);
    for (const result of [
      sanitizeToolSchemaForOpenAI(bare),
      sanitizeMCPToolsForOpenAI({ t: bare }).t,
      sanitizeMCPToolsForOpenAI(sanitizeMCPToolsForOpenAI({ t: bare })).t,
    ]) {
      expect(result, "the same tool").toBe(bare);
    }
    expect(Reflect.ownKeys(bare), "no key added").toEqual(keys);
    const { tool, received } = build({ type: "object", properties: { a: { type: "string" } } });
    for (const args of [null, 1, "s", [], [null, ""], { a: "" }, { a: null }, { b: "" }]) {
      await tool.execute?.(args, { toolCallId: "call", messages: [], context: undefined });
    }
    expect(received, "what the server receives").toEqual([
      null,
      1,
      "s",
      [],
      [null, ""],
      {},
      {},
      {},
    ]);
  })
);
