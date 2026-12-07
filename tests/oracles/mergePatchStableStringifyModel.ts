/**
 * The model of mergePatchStableStringify.oracle.ts, kept apart so a probe can use it without
 * registering the oracle's tests: the value tree and its arbitraries, real values built from a
 * tree, the tagged observation of a value, RFC 7396 MergePatch, and the preference leaf view.
 * Nothing here calls production.
 */

import fc from "fast-check";
import type { Observation } from "@tanstack/oracles";

// ---------------------------------------------------------------------------------------------
// The value tree. An object's members are a list with unique names (their order is the order the
// text lists them in); a number is its JSON text, which JSON.parse turns into a double; a patch
// object's member may also be undefined, as a caller's object literal can hold one.
// ---------------------------------------------------------------------------------------------

type Scalar =
  | { t: "null" }
  | { t: "bool"; v: boolean }
  | { t: "num"; text: string }
  | { t: "str"; v: string };
export type Json =
  | Scalar
  | { t: "arr"; items: Json[] }
  | { t: "obj"; members: Member[]; bare: boolean };
export interface Absent {
  t: "undefined";
}
type Member = [name: string, value: Json | Absent];

export const UNDEFINED: Absent = { t: "undefined" };

// Names: the RFC's examples, names Object.prototype holds, names that look like array indexes
// (an engine lists those first), and text a sort or an encoding could mangle.
export const PROTOTYPE_NAMES = [
  "constructor",
  "prototype",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "toJSON",
];
const NAMES = [
  ...["a", "b", "c", "d", "e", "f", "n", "bb", "ccc", "tags"],
  ...["title", "author", "givenName", "familyName", "phoneNumber", "content"],
  "__proto__",
  ...PROTOTYPE_NAMES,
  ...["0", "2", "10", "-1", "01", "1.5", "4294967295"],
  ...["é", "e\u0301", "\ud800", "\udc00", "\ud83d\ude00", "", " "],
];
const NUMBER_TEXTS = [
  ...["0", "-0", "1", "2", "-1", "1.5", "0.1", "1e21", "1e-7", "5e-324", "1e308"],
  ...["9007199254740993", "123456789012345678901234567890"],
];
const STRINGS = [
  ...["", "a", "b", "c", "d", "e", "g", "z", "foo", "bar", "null", "example", "sample"],
  ...["Hello!", "Goodbye!", "John", "Doe", "This will be unchanged", "+01-123-456-7890"],
  ...["\ud800", "\udc00", "\ud800\udc00", "\u0000", '"', "\\", "\u2028"],
];

/** The inverse of `String` on the texts it gives, so a constructed number takes back. */
const numberBack = (text: unknown): number => {
  if (typeof text !== "string" || String(Number(text)) !== text) {
    throw new Error(`${String(text)} is not a number text this arbitrary writes`);
  }
  return Number(text);
};
const numberText = fc.oneof(
  fc.constantFrom(...NUMBER_TEXTS),
  fc.integer({ min: -1_000_000, max: 1_000_000 }).map(String, numberBack),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map(String, numberBack)
);
export const text = fc.oneof(
  fc.constantFrom(...STRINGS),
  fc.string({ unit: "binary", maxLength: 4 }),
  // Lone surrogates, which a JSON string holds as escapes.
  fc.string({ unit: fc.constantFrom("\ud800", "\udbff", "\udc00", "\udfff", "a"), maxLength: 3 })
);
export const name = fc.oneof(
  fc.constantFrom(...NAMES),
  fc.string({ unit: "binary", maxLength: 3 })
);
export const scalar: fc.Arbitrary<Scalar> = fc.oneof(
  fc.record({ t: fc.constant("null" as const) }),
  fc.record({ t: fc.constant("bool" as const), v: fc.boolean() }),
  fc.record({ t: fc.constant("num" as const), text: numberText }),
  fc.record({ t: fc.constant("str" as const), v: text })
);
export const absent: fc.Arbitrary<Absent> = fc.record({ t: fc.constant("undefined" as const) });
// One object in ten has no prototype (Object.create(null)), which isPlainObject accepts.
export const bare = fc.oneof(
  { weight: 9, arbitrary: fc.constant(false) },
  { weight: 1, arbitrary: fc.constant(true) }
);
const MAX_MEMBERS = 4;
const objectOf = (member: fc.Arbitrary<Json | Absent>): fc.Arbitrary<Json> =>
  fc.record({
    t: fc.constant("obj" as const),
    members: fc.uniqueArray(fc.tuple(name, member), {
      selector: (entry) => entry[0],
      maxLength: MAX_MEMBERS,
    }),
    bare,
  });
const arrayOf = (item: fc.Arbitrary<Json>): fc.Arbitrary<Json> =>
  fc.record({ t: fc.constant("arr" as const), items: fc.array(item, { maxLength: 3 }) });

// Trees up to depth 4 (the probes' depth); deeper values come from the wrapping below.
export const trees = fc.letrec<{ json: Json; patch: Json; member: Json | Absent }>((tie) => ({
  json: fc.oneof(
    { maxDepth: 4, depthIdentifier: "tree" },
    scalar,
    arrayOf(tie("json")),
    objectOf(tie("json"))
  ),
  // A patch is mostly an object, and about a third of its members delete.
  patch: fc.oneof({ maxDepth: 4, depthIdentifier: "tree" }, scalar, arrayOf(tie("json")), {
    weight: 3,
    arbitrary: objectOf(tie("member")),
  }),
  member: fc.oneof(
    { weight: 3, arbitrary: fc.record({ t: fc.constant("null" as const) }) },
    { weight: 1, arbitrary: absent },
    { weight: 6, arbitrary: tie("patch") }
  ),
}));

/** Levels of wrapping that keep the deepest value within 1,000 levels. */
export const MAX_NEST = 995;
/** The depth from which a value counts as deep: far past the generated trees' four levels. */
export const DEEP = 100;
export const nest = fc.oneof(
  { weight: 8, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 8 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: MAX_NEST }) }
);
export type Wrap = "object" | "array";
export const wrap = fc.constantFrom<Wrap>("object", "array");
export const order = fc.integer({ min: 0, max: 0xffff });

/** `value` inside `levels` objects (`{"n": value}`) or arrays (`[value]`). */
export function wrapped(value: Json, levels: number, kind: Wrap): Json {
  let out = value;
  for (let level = 0; level < levels; level++) {
    out =
      kind === "object"
        ? { t: "obj", members: [["n", out]], bare: false }
        : { t: "arr", items: [out] };
  }
  return out;
}

/** A tree from JSON text, for the RFC's examples. */
function jsonOf(value: unknown): Json {
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "number") return { t: "num", text: String(value) };
  if (typeof value === "string") return { t: "str", v: value };
  if (Array.isArray(value)) return { t: "arr", items: value.map(jsonOf) };
  return {
    t: "obj",
    members: Object.entries(value as Record<string, unknown>).map(([key, member]) => [
      key,
      jsonOf(member),
    ]),
    bare: false,
  };
}
export const parsed = (source: string): Json => jsonOf(JSON.parse(source));

/** Whether some node of the tree passes `test` (iterative: wrapped trees are deep). */
export function anyNode(
  root: Json | Absent,
  test: (node: Json | Absent, nameAbove?: string) => boolean
) {
  const stack: [Json | Absent, string | undefined][] = [[root, undefined]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, nameAbove] = entry;
    if (test(node, nameAbove)) return true;
    if (node.t === "arr")
      stack.push(...node.items.map((item): [Json, undefined] => [item, undefined]));
    if (node.t === "obj")
      stack.push(...node.members.map(([key, member]): [Json | Absent, string] => [member, key]));
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Real values. A history's value is built as JSON.parse builds it, member by member as own data
// properties (so "__proto__" is an own member), in an order its seed picks. The order is the
// only freedom the value tree leaves.
// ---------------------------------------------------------------------------------------------

/** mulberry32: the member order a seed picks, the same on every run. */
function shuffler(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return <T>(items: readonly T[]): T[] => {
    const out = [...items];
    if (seed === 0) return out;
    for (let index = out.length - 1; index > 0; index--) {
      const swap = Math.floor(next() * (index + 1));
      [out[index], out[swap]] = [out[swap], out[index]];
    }
    return out;
  };
}

/** Each object's member names in the order seed `seed` lists them, depth first. */
export function memberOrders(root: Json | Absent, seed: number): string[][] {
  const shuffle = shuffler(seed);
  const orders: string[][] = [];
  const visit = (node: Json | Absent) => {
    if (node.t === "arr") node.items.forEach(visit);
    if (node.t !== "obj") return;
    const members = shuffle(node.members);
    orders.push(members.map(([key]) => key));
    for (const [, member] of members) visit(member);
  };
  visit(root);
  return orders;
}

export function toValue(root: Json | Absent, seed: number): unknown {
  const shuffle = shuffler(seed);
  const build = (node: Json | Absent): unknown => {
    switch (node.t) {
      case "undefined":
        return undefined;
      case "null":
        return null;
      case "bool":
      case "str":
        return node.v;
      case "num":
        return JSON.parse(node.text) as number;
      case "arr":
        return node.items.map(build);
      case "obj": {
        const out = (node.bare ? Object.create(null) : {}) as Record<string, unknown>;
        for (const [key, member] of shuffle(node.members)) {
          Object.defineProperty(out, key, {
            value: build(member),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }
    }
  };
  return build(root);
}

// ---------------------------------------------------------------------------------------------
// Observations: a value as a tagged tree that keeps what JSON equality ignores (prototypes,
// non-data own keys, -0, undefined members), so the check decides what counts.
// ---------------------------------------------------------------------------------------------

export type Seen =
  | { t: "null" }
  | { t: "undefined" }
  | { t: "bool"; v: boolean }
  | { t: "num"; v: string }
  | { t: "str"; v: string }
  | { t: "arr"; proto: string; items: Seen[]; odd: string[] }
  | { t: "obj"; proto: string; members: [string, Seen][]; odd: string[] }
  | { t: "other"; what: string };

export const INDEX = /^(?:0|[1-9]\d*)$/;
// In unicode mode a surrogate pair is one code point, so this matches only a lone surrogate.
export const LONE_SURROGATE = /\p{Cs}/u;

export function seen(value: unknown, above = new Set<object>()): Seen {
  if (value === undefined) return { t: "undefined" };
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "number")
    return { t: "num", v: Object.is(value, -0) ? "-0" : String(value) };
  if (typeof value === "string") return { t: "str", v: value };
  if (typeof value !== "object") return { t: "other", what: typeof value };
  if (above.has(value)) return { t: "other", what: "cycle" };
  above.add(value);
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    const keys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      const items: unknown[] = value;
      return {
        t: "arr",
        proto: proto === Array.prototype ? "array" : "other",
        items: Array.from({ length: items.length }, (_, index) =>
          Object.hasOwn(items, index) ? seen(items[index], above) : { t: "other", what: "hole" }
        ),
        odd: keys.flatMap((key) =>
          key === "length" || (typeof key === "string" && INDEX.test(key)) ? [] : [String(key)]
        ),
      };
    }
    const tag = Object.prototype.toString.call(value);
    if (tag !== "[object Object]") return { t: "other", what: tag };
    const members: [string, Seen][] = [];
    const odd: string[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key === "string" && descriptor?.enumerable === true && "value" in descriptor) {
        members.push([key, seen(descriptor.value, above)]);
      } else {
        odd.push(String(key));
      }
    }
    return {
      t: "obj",
      proto: proto === Object.prototype ? "object" : proto === null ? "null" : "other",
      members,
      odd,
    };
  } finally {
    above.delete(value);
  }
}

/**
 * An observed tree as rows (parent row, member name or index, node without its children), so a
 * value 1,000 levels deep is recorded flat: the framework's encoder recurses per level.
 */
type FlatNode =
  | Exclude<Seen, { t: "arr" } | { t: "obj" }>
  | { t: "arr"; proto: string; odd: string[] }
  | { t: "obj"; proto: string; odd: string[] };
export type Row = [parent: number, key: string | number, node: FlatNode];

export function flatten(root: Seen): Row[] {
  const rows: Row[] = [];
  const stack: [Seen, number, string | number][] = [[root, -1, ""]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, parent, key] = entry;
    const index = rows.length;
    if (node.t === "arr") {
      rows.push([parent, key, { t: "arr", proto: node.proto, odd: node.odd }]);
      for (let item = node.items.length - 1; item >= 0; item--)
        stack.push([node.items[item], index, item]);
    } else if (node.t === "obj") {
      rows.push([parent, key, { t: "obj", proto: node.proto, odd: node.odd }]);
      for (let member = node.members.length - 1; member >= 0; member--) {
        stack.push([node.members[member][1], index, node.members[member][0]]);
      }
    } else {
      rows.push([parent, key, node]);
    }
  }
  return rows;
}

export function unflatten(rows: readonly Row[]): Seen {
  const nodes: Seen[] = [];
  for (const [parent, key, flat] of rows) {
    const node: Seen =
      flat.t === "arr"
        ? { ...flat, items: [] }
        : flat.t === "obj"
          ? { ...flat, members: [] }
          : flat;
    nodes.push(node);
    const holder = nodes[parent] as Seen | undefined;
    if (holder?.t === "arr") holder.items.push(node);
    if (holder?.t === "obj") holder.members.push([String(key), node]);
  }
  return nodes[0];
}

export const brief = (node: Seen | Json | Absent): string =>
  node.t === "num"
    ? `the number ${"text" in node ? node.text : node.v}`
    : node.t === "str"
      ? `the string ${JSON.stringify(node.v)}`
      : node.t === "bool"
        ? String(node.v)
        : node.t === "other"
          ? node.what
          : node.t === "arr"
            ? `an array of ${node.items.length}`
            : node.t === "obj"
              ? `an object of ${node.members.length} members`
              : node.t;

/**
 * Where `got` differs from `want`: as a JSON value (any plain prototype, -0 equal to 0, no
 * undefined member), or, when `exact`, as the very value the history built.
 */
export function differsAt(
  got: Seen,
  want: Json | Absent,
  exact: boolean,
  at = "$"
): string | undefined {
  const mismatch = `${at} is ${brief(got)}, not ${brief(want)}`;
  switch (want.t) {
    case "undefined":
    case "null":
      return got.t === want.t ? undefined : mismatch;
    case "bool":
    case "str":
      return got.t === want.t && got.v === want.v ? undefined : mismatch;
    case "num": {
      if (got.t !== "num") return mismatch;
      const [actual, expected] = [Number(got.v), Number(want.text)];
      return (exact ? Object.is(actual, expected) : actual === expected) ? undefined : mismatch;
    }
    case "arr": {
      if (got.t !== "arr" || got.items.length !== want.items.length) return mismatch;
      if (got.proto !== "array") return `${at} has a ${got.proto} prototype`;
      if (got.odd.length > 0) return `${at} has the own key ${JSON.stringify(got.odd[0])}`;
      for (const [index, item] of want.items.entries()) {
        const difference = differsAt(got.items[index], item, exact, `${at}[${index}]`);
        if (difference !== undefined) return difference;
      }
      return undefined;
    }
    case "obj": {
      if (got.t !== "obj") return mismatch;
      const proto = want.bare ? "null" : "object";
      if (exact ? got.proto !== proto : got.proto === "other") {
        return `${at} has a${got.proto === "other" ? " replaced" : ` ${got.proto}`} prototype`;
      }
      if (got.odd.length > 0) return `${at} has the own key ${JSON.stringify(got.odd[0])}`;
      const gotMembers = new Map(got.members);
      const wanted = new Map(want.members);
      for (const [key] of got.members) {
        if (!wanted.has(key)) return `${at} has the member ${JSON.stringify(key)}`;
      }
      for (const [key, member] of want.members) {
        const value = gotMembers.get(key);
        if (value === undefined) return `${at} lacks the member ${JSON.stringify(key)}`;
        const difference = differsAt(value, member, exact, `${at}[${JSON.stringify(key)}]`);
        if (difference !== undefined) return difference;
      }
      return undefined;
    }
  }
}

/** A JSON-equality key for an observed value: member order ignored, -0 read as 0. */
export function canon(node: Seen): string {
  switch (node.t) {
    case "num":
      return `n:${node.v === "-0" ? "0" : node.v}`;
    case "arr":
      return `[${node.proto}|${node.odd.join(",")}|${node.items.map(canon).join(",")}]`;
    case "obj":
      return `{${node.proto === "other" ? "other" : "plain"}|${node.odd.join(",")}|${node.members
        .map(([key, member]) => `${JSON.stringify(key)}:${canon(member)}`)
        .sort()
        .join(",")}}`;
    default:
      return JSON.stringify(node);
  }
}

export type Outcome = { returned: Row[] } | { threw: string };
export const describeError = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);
export function outcome(run: () => unknown): Outcome {
  try {
    return { returned: flatten(seen(run())) };
  } catch (error) {
    return { threw: describeError(error) };
  }
}
export function observed<T>(
  observations: readonly Observation[],
  checkpoint: string
): T | undefined {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value as
    | T
    | undefined;
}

// ---------------------------------------------------------------------------------------------
// MergePatch, as RFC 7396 §2 writes it, with this codebase's two documented exceptions.
// ---------------------------------------------------------------------------------------------

function mergePatch(target: Json | Absent, patch: Json): Json {
  if (patch.t !== "obj") return patch;
  // A target member is never undefined: only patches carry those.
  const result = new Map(target.t === "obj" ? (target.members as [string, Json][]) : []);
  for (const [key, value] of patch.members) {
    // oRPC drops an undefined member (applyMergePatch.ts), and a patch member named
    // "__proto__" changes nothing (decision D1 of 2026-12-06, Option B).
    if (value.t === "undefined" || key === "__proto__") continue;
    if (value.t === "null") result.delete(key);
    else result.set(key, mergePatch(result.get(key) ?? UNDEFINED, value));
  }
  return { t: "obj", members: [...result], bare: false };
}

export interface MergeHistory {
  target: Json | Absent;
  patches: Json[];
  order: number;
  nest: number;
  wrap: Wrap;
}
export interface MergePlan {
  target: Json | Absent;
  patches: Json[];
  order: number;
}

export const mergeHistory: fc.Arbitrary<MergeHistory> = fc.record({
  target: fc.oneof({ weight: 1, arbitrary: absent }, { weight: 9, arbitrary: trees.json }),
  patches: fc.array(
    fc.oneof(
      { weight: 4, arbitrary: objectOf(trees.member) },
      { weight: 1, arbitrary: trees.patch }
    ),
    { minLength: 1, maxLength: 4 }
  ),
  order,
  nest,
  wrap,
});

// Wrapping both sides in `{"n": ...}` makes every call recurse through the levels; wrapping in
// arrays makes a deep value that replaces whole.
export const resolveMerge = (history: MergeHistory): MergePlan => ({
  target:
    history.target.t === "undefined"
      ? history.target
      : wrapped(history.target, history.nest, history.wrap),
  patches: history.patches.map((patch) => wrapped(patch, history.nest, history.wrap)),
  order: history.order,
});

/** The result after each patch: MergePatch folded over the sequence. */
export const mergeModel = (plan: MergePlan): Json[] => {
  const results: Json[] = [];
  let current: Json | Absent = plan.target;
  for (const patch of plan.patches) {
    current = mergePatch(current, patch);
    results.push(current);
  }
  return results;
};

/** The depth along each node's first child, which is where the wrapping nests. */
export function depthOf(root: Json): number {
  let depth = 0;
  for (let node: Json | Absent | undefined = root; node !== undefined; depth++) {
    node = node.t === "arr" ? node.items[0] : node.t === "obj" ? node.members[0]?.[1] : undefined;
  }
  return depth;
}

export const obj = (members: Member[], isBare = false): Json => ({
  t: "obj",
  members,
  bare: isBare,
});
export const num = (value: string): Json => ({ t: "num", text: value });
export const str = (value: string): Json => ({ t: "str", v: value });
export const NULL: Json = { t: "null" };

// RFC 7396 Appendix A, then the examples of §1 and §3: target, patch.
export const RFC_CASES: [string, string, string][] = [
  ["Appendix A, case 1", '{"a":"b"}', '{"a":"c"}'],
  ["Appendix A, case 2", '{"a":"b"}', '{"b":"c"}'],
  ["Appendix A, case 3", '{"a":"b"}', '{"a":null}'],
  ["Appendix A, case 4", '{"a":"b","b":"c"}', '{"a":null}'],
  ["Appendix A, case 5", '{"a":["b"]}', '{"a":"c"}'],
  ["Appendix A, case 6", '{"a":"c"}', '{"a":["b"]}'],
  ["Appendix A, case 7", '{"a":{"b":"c"}}', '{"a":{"b":"d","c":null}}'],
  ["Appendix A, case 8", '{"a":[{"b":"c"}]}', '{"a":[1]}'],
  ["Appendix A, case 9", '["a","b"]', '["c","d"]'],
  ["Appendix A, case 10", '{"a":"b"}', '["c"]'],
  ["Appendix A, case 11", '{"a":"foo"}', "null"],
  ["Appendix A, case 12", '{"a":"foo"}', '"bar"'],
  ["Appendix A, case 13", '{"e":null}', '{"a":1}'],
  ["Appendix A, case 14", "[1,2]", '{"a":"b","c":null}'],
  ["Appendix A, case 15", "{}", '{"a":{"bb":{"ccc":null}}}'],
  ["§1 example", '{"a":"b","c":{"d":"e","f":"g"}}', '{"a":"z","c":{"f":null}}'],
  [
    "§3 example",
    '{"title":"Goodbye!","author":{"givenName":"John","familyName":"Doe"},"tags":["example","sample"],"content":"This will be unchanged"}',
    '{"title":"Hello!","phoneNumber":"+01-123-456-7890","author":{"familyName":null},"tags":["example"]}',
  ],
];

// ---------------------------------------------------------------------------------------------
// stableStringify: one value in two member orders.
// ---------------------------------------------------------------------------------------------

export interface StringifyHistory {
  value: Json | Absent;
  orders: [number, number];
  nest: number;
  wrap: Wrap;
}
export interface StringifyPlan {
  value: Json | Absent;
  orders: [number, number];
}

export const stringifyHistory: fc.Arbitrary<StringifyHistory> = fc.record({
  // undefined, an absent value as callers hash it (round trip law).
  value: fc.oneof({ weight: 19, arbitrary: trees.json }, { weight: 1, arbitrary: absent }),
  orders: fc.tuple(order, order),
  nest,
  wrap,
});
export const resolveStringify = (history: StringifyHistory): StringifyPlan => ({
  value:
    history.value.t === "undefined"
      ? history.value
      : wrapped(history.value, history.nest, history.wrap),
  orders: history.orders,
});

export type Stringified = { returned: string } | { threw: string };

// ---------------------------------------------------------------------------------------------
// The preference writers, through the leaf view. Each leaf is a valid field with two values that
// normalization keeps as they are; record keys include one that Object.prototype holds and one
// that looks like an array index. Notification entries are left out: loading drops entries for
// workspaces the config does not hold (config/index.ts dropRemovedWorkspaceNotifications).
// ---------------------------------------------------------------------------------------------

interface Leaf {
  path: readonly string[];
  values: readonly [unknown, unknown];
}
export const LEAVES: readonly Leaf[] = [
  { path: ["appearance", "theme"], values: ["dark", "light"] },
  { path: ["appearance", "vimEnabled"], values: [true, false] },
  { path: ["appearance", "powerModeEnabled"], values: [true, false] },
  { path: ["appearance", "terminalFontConfig", "fontSize"], values: [12, 16] },
  { path: ["appearance", "terminalFontConfig", "fontFamily"], values: ["Menlo", "Fira Code"] },
  { path: ["navigation", "launchBehavior"], values: ["dashboard", "new-chat"] },
  { path: ["navigation", "projectOrder"], values: [["/a", "/b"], ["/c"]] },
  { path: ["review", "includeUncommitted"], values: [true, false] },
  { path: ["review", "defaultBaseByProject", "constructor"], values: ["main", "dev"] },
  { path: ["review", "defaultBaseByProject", "10"], values: ["main", "dev"] },
  { path: ["review", "defaultBaseByProject", "/repo/a"], values: ["main", "dev"] },
  { path: ["ui", "sidebarFlatMode"], values: [true, false] },
  { path: ["ui", "tutorialState", "completed", "creation"], values: [true, true] },
  { path: ["memory", "dreamRunTimeoutMinutes"], values: [0, 30] },
  { path: ["ai", "autoCompactionThresholdByModel", "anthropic:claude-x"], values: [50, 80] },
  {
    path: ["workspaceCreation", "byProject", "/repo/a", "notifyOnResponseAutoEnable"],
    values: [true, false],
  },
  {
    path: ["workspaceCreation", "byProject", "/repo/a", "lastRuntimeConfig", "type"],
    values: ["local", "ssh"],
  },
];
export const GROUPS: readonly (readonly string[])[] = [
  ["appearance"],
  ["appearance", "terminalFontConfig"],
  ["review", "defaultBaseByProject"],
  ["workspaceCreation", "byProject", "/repo/a"],
];

export type Choice = 0 | 1 | null;
export type Op = "keep" | "delete" | 0 | 1;
export interface PatchOps {
  ops: Op[];
  group: number | null;
}
export interface WriterHistory {
  stored: Choice[];
  patches: PatchOps[];
}
/** One field a patch names: a value sets it, null deletes it (a leaf, or a whole group). */
export interface Entry {
  path: readonly string[];
  value: unknown;
}
export interface WriterPlan {
  stored: Entry[];
  patches: Entry[][];
}

const choice = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constantFrom<0 | 1>(0, 1) }
);
const op = fc.oneof(
  { weight: 7, arbitrary: fc.constant<Op>("keep") },
  { weight: 1, arbitrary: fc.constant<Op>("delete") },
  { weight: 2, arbitrary: fc.constantFrom<Op>(0, 1) }
);
const patchOps: fc.Arbitrary<PatchOps> = fc.record({
  ops: fc.array(op, { minLength: LEAVES.length, maxLength: LEAVES.length }),
  group: fc.oneof(
    { weight: 4, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: GROUPS.length - 1 }) }
  ),
});
const storedLeaves = fc.array(choice, { minLength: LEAVES.length, maxLength: LEAVES.length });
export const writerHistory: fc.Arbitrary<WriterHistory> = fc.record({
  stored: storedLeaves,
  patches: fc.array(patchOps, { maxLength: 3 }),
});

export const isUnder = (at: readonly string[], prefix: readonly string[]) =>
  prefix.every((key, index) => at[index] === key);

/**
 * A patch's entries: each leaf it sets or deletes, then its group delete. One patch object cannot
 * both delete a group and name a field under it, so a group delete beside such a leaf is left out.
 */
function entriesOf(patch: PatchOps): Entry[] {
  const entries = patch.ops.flatMap((leafOp, index): Entry[] =>
    leafOp === "keep"
      ? []
      : [
          {
            path: LEAVES[index].path,
            value: leafOp === "delete" ? null : LEAVES[index].values[leafOp],
          },
        ]
  );
  const group = patch.group === null ? undefined : GROUPS[patch.group];
  return group === undefined || entries.some((entry) => isUnder(entry.path, group))
    ? entries
    : [...entries, { path: group, value: null }];
}
const storedEntries = (stored: Choice[]): Entry[] =>
  stored.flatMap((value, index) =>
    value === null ? [] : [{ path: LEAVES[index].path, value: LEAVES[index].values[value] }]
  );
export const resolveWriters = (history: WriterHistory): WriterPlan => ({
  stored: storedEntries(history.stored),
  patches: history.patches.map(entriesOf),
});

/** The leaf view after the patches: each leaf's value, or undefined when it is absent. */
export function leavesAfter(plan: WriterPlan): unknown[] {
  const leaves: unknown[] = LEAVES.map(() => undefined);
  const named = (entry: Entry, index: number) => isUnder(LEAVES[index].path, entry.path);
  for (const entry of [...plan.stored, ...plan.patches.flat()]) {
    for (const index of LEAVES.keys()) {
      if (named(entry, index)) leaves[index] = entry.value ?? undefined;
    }
  }
  return leaves;
}

/** A preferences object holding `entries`, each name an own member, as JSON.parse builds it. */
export function objectFrom(entries: readonly Entry[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    let at = out;
    for (const key of entry.path.slice(0, -1)) {
      const next = Object.hasOwn(at, key) ? at[key] : undefined;
      if (next === null || typeof next !== "object") {
        Object.defineProperty(at, key, {
          value: {},
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      at = at[key] as Record<string, unknown>;
    }
    Object.defineProperty(at, entry.path[entry.path.length - 1], {
      value: entry.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export function leafIn(node: Seen, at: readonly string[]): Seen | undefined {
  let current: Seen | undefined = node;
  for (const key of at) {
    current =
      current?.t === "obj" ? current.members.find(([member]) => member === key)?.[1] : undefined;
  }
  return current;
}

// ---------------------------------------------------------------------------------------------
// The refusal: one invalid value in the last patch of a call, beside valid fields. Nothing after
// it overwrites it, so the merged result fails the strict schema.
// ---------------------------------------------------------------------------------------------

export type InvalidKind = "wrong type" | "unknown enum value" | "value loading discards";
export const INVALID: readonly { path: readonly string[]; value: unknown; kind: InvalidKind }[] = [
  { path: ["appearance"], value: true, kind: "wrong type" },
  { path: ["appearance", "vimEnabled"], value: "yes", kind: "wrong type" },
  { path: ["navigation", "projectOrder"], value: "/a", kind: "wrong type" },
  { path: ["memory", "dreamRunTimeoutMinutes"], value: "30", kind: "wrong type" },
  { path: ["appearance", "theme"], value: "neon", kind: "unknown enum value" },
  { path: ["navigation", "launchBehavior"], value: "sometimes", kind: "unknown enum value" },
  { path: ["appearance", "transcriptDensity"], value: "bogus", kind: "unknown enum value" },
  // router.test.ts "refuses values that loading would discard".
  { path: ["navigation", "projectOrder"], value: ["/a", " "], kind: "value loading discards" },
  {
    path: ["appearance", "terminalFontConfig", "fontFamily"],
    value: " ",
    kind: "value loading discards",
  },
  {
    path: ["review", "defaultBaseByProject", "/repo/a"],
    value: " ",
    kind: "value loading discards",
  },
  { path: ["ai", "globalDefaults", "agentId"], value: " ", kind: "value loading discards" },
  { path: ["memory", "dreamRunTimeoutMinutes"], value: -1, kind: "value loading discards" },
];

export interface RefusalHistory {
  stored: Choice[];
  before: PatchOps[];
  beside: PatchOps;
  invalid: number;
}
export interface RefusalPlan extends WriterPlan {
  kind: InvalidKind;
}
export const refusalHistory: fc.Arbitrary<RefusalHistory> = fc.record({
  stored: storedLeaves,
  before: fc.array(patchOps, { maxLength: 2 }),
  beside: patchOps,
  invalid: fc.integer({ min: 0, max: INVALID.length - 1 }),
});
export const resolveRefusal = (history: RefusalHistory): RefusalPlan => {
  const invalid = INVALID[history.invalid];
  const beside = entriesOf(history.beside).filter(
    (entry) => !isUnder(entry.path, invalid.path) && !isUnder(invalid.path, entry.path)
  );
  return {
    stored: storedEntries(history.stored),
    patches: [
      ...history.before.map(entriesOf),
      [...beside, { path: invalid.path, value: invalid.value }],
    ],
    kind: invalid.kind,
  };
};
