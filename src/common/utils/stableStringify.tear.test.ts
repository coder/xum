// Property tests (tear pbt under bun test) for stableStringify, the canonical JSON the app hashes
// tool schemas, chat rows and evaluation replays with.
// Authority: stableStringify.ts's JSDoc ("equal JSON values give equal strings and different ones
// never share a string", toJSON first, a "__proto__" member kept as an own member);
// turnEnvelope.test.ts ("stable across key order but tracks content"); evaluation.ts, which calls
// two values sharing canonical content a defect; maintainer decisions of 2026-12-06 (Thomas
// Kosiewski): -0 is the same JSON value as 0, and stableStringify(undefined) is "undefined", no
// JSON text, so a missing value never hashes like null.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { stableStringify } from "./stableStringify";

const SEED = 1;
type Tree =
  | { readonly t: "leaf"; readonly v: unknown }
  | { readonly t: "arr"; readonly items: readonly Tree[] }
  | { readonly t: "obj"; readonly members: ReadonlyArray<readonly [string, Tree]> };

// Names a sort, a copy loop or an engine's key order could mangle: "__proto__", names
// Object.prototype holds, index-like names (the engine lists them first), lone surrogates.
const KEYS = [
  "a",
  "b",
  "B",
  "aa",
  "__proto__",
  "constructor",
  "toJSON",
  "0",
  "2",
  "10",
  "01",
  "\ud800",
  "é",
  "",
];
const leaf = gen
  .constantFrom<unknown>(
    null,
    true,
    false,
    0,
    -0,
    1,
    -1,
    1.5,
    1e21,
    5e-324,
    "",
    "a",
    "\ud800",
    "\udc00",
    '"',
    "\\",
    "\u2028"
  )
  .map((v): Tree => ({ t: "leaf", v }));
const tree: ReturnType<typeof gen.constant<Tree>> = gen.recursive<Tree>(
  leaf,
  (self) =>
    gen.oneOf(
      gen.array(self, { maxLength: 3 }).map((items): Tree => ({ t: "arr", items })),
      gen.array(gen.tuple(gen.constantFrom(...KEYS), self), { maxLength: 5 }).map(
        (members): Tree => ({
          t: "obj",
          // Distinct names: RFC 8259 §4 leaves duplicates open.
          members: members.filter(
            ([name], index) => members.findIndex(([other]) => other === name) === index
          ),
        })
      )
    ),
  { maxDepth: 3 }
);

/** The tree as JSON.parse builds it, each object's members in the order `reversed` picks per level. */
function build(node: Tree, reversed: boolean): unknown {
  if (node.t === "leaf") return node.v;
  if (node.t === "arr") return node.items.map((item) => build(item, !reversed));
  const members = reversed ? [...node.members].reverse() : node.members;
  const out: Record<string, unknown> = {};
  for (const [name, member] of members) {
    Object.defineProperty(out, name, {
      value: build(member, !reversed),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** JSON equality: member order ignored, -0 equal to 0. */
function canon(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return ["arr", v.map(walk)];
    if (v !== null && typeof v === "object") {
      return [
        "obj",
        Object.keys(v)
          .sort()
          .map((k) => [k, walk((v as Record<string, unknown>)[k])]),
      ];
    }
    return typeof v === "number" && v === 0 ? 0 : v;
  };
  return JSON.stringify(walk(value));
}

const LONE_SURROGATE = /\p{Cs}/u;

propTest(
  "stableStringify is order-free and parses back to its value",
  { seed: SEED },
  property(tree, tree, (a, b, cx) => {
    cx.collect(a.t);
    const value = build(a, false);
    const written = stableStringify(value);
    expect(stableStringify(build(a, true)), "member-order-free").toBe(written);
    expect(LONE_SURROGATE.test(written), "no-lone-surrogate").toBe(false);
    expect(canon(JSON.parse(written)), "parses-back-to-value").toBe(canon(value));
    // Injective: two values share a string only when they are the same JSON value.
    const other = build(b, false);
    expect(stableStringify(other) === written, "same-string-iff-same-value").toBe(
      canon(other) === canon(value)
    );
  })
    .example([
      {
        t: "obj",
        members: [
          ["__proto__", { t: "leaf", v: 1 }],
          ["a", { t: "leaf", v: 1 }],
        ],
      },
      { t: "obj", members: [["a", { t: "leaf", v: 1 }]] },
    ])
    .example([
      {
        t: "obj",
        members: [
          ["10", { t: "leaf", v: 1 }],
          ["2", { t: "leaf", v: 2 }],
          ["b", { t: "leaf", v: -0 }],
          ["a", { t: "arr", items: [] }],
        ],
      },
      {
        t: "obj",
        members: [
          ["b", { t: "leaf", v: 0 }],
          ["a", { t: "obj", members: [] }],
          ["2", { t: "leaf", v: 2 }],
          ["10", { t: "leaf", v: 1 }],
        ],
      },
    ])
    .example([
      {
        t: "obj",
        members: [
          ["\ud800", { t: "leaf", v: "\udc00" }],
          [
            "b",
            {
              t: "obj",
              members: [
                ["d", { t: "leaf", v: null }],
                ["c", { t: "leaf", v: null }],
              ],
            },
          ],
        ],
      },
      { t: "arr", items: [{ t: "leaf", v: null }] },
    ])
);

propTest(
  "stableStringify writes undefined as no JSON text and a Date through its toJSON",
  { seed: SEED },
  property(
    gen.constantFrom<unknown>(undefined, null, new Date(0), { at: new Date(1) }, [new Date(2)]),
    (value) => {
      const written = stableStringify(value);
      if (value === undefined) expect(written, "undefined-gives-undefined").toBe("undefined");
      else expect(written, "toJSON-first").toBe(JSON.stringify(value));
    }
  )
);

propTest(
  "stableStringify returns for values nested 995 levels deep",
  // Each case walks about a thousand levels; a few depths are enough.
  { seed: SEED, maxRuns: 10 },
  property(gen.int(900, 995), gen.bool(), (depth, inArrays) => {
    let value: unknown = { b: 1, a: [2] };
    for (let level = 0; level < depth; level++) value = inArrays ? [value] : { z: value, y: 0 };
    let written = "";
    expect(() => {
      written = stableStringify(value);
    }, "deep-stringify-returns").not.toThrow();
    expect(canon(JSON.parse(written)), "deep-parses-back").toBe(canon(value));
  })
);
