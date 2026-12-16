// Property tests (tear pbt under bun test) for applyMergePatch and isPlainObject, the rules the
// app's preference writers and AppConfigStore's optimistic snapshot build on.
// Authority: applyMergePatch.ts's JSDoc ("RFC 7386 JSON merge patch: objects merge recursively,
// `null` deletes, anything else replaces") and RFC 7396 §2 and Appendix A; the undefined rule from
// applyMergePatch.ts ("oRPC drops undefined properties on the wire"); maintainer decisions of
// 2026-12-06 (Thomas Kosiewski): a patch member named "__proto__" is skipped, -0 is the same JSON
// value as 0, the inputs stay as they were (AppConfigStore keeps serverSnapshot apart from the
// snapshot built over it), and applying a sequence again to its own result changes nothing (a
// refetch can land with a pending patch already stored).
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { applyMergePatch } from "./applyMergePatch";
import { isPlainObject } from "./isPlainObject";

const SEED = 1;

// Names Object.prototype holds and "__proto__" sit beside ordinary ones, so a copy loop that
// assigns members or reads inherited ones shows up.
const KEYS = ["a", "b", "c", "__proto__", "constructor", "toString", "10"] as const;
const scalar = gen.constantFrom<unknown>(null, true, false, 0, -0, 1, 1.5, "", "x", "\ud800");

/** An object with `entries` as own data members, in that order ("__proto__" included). */
function objectOf(entries: ReadonlyArray<readonly [string, unknown]>, bare: boolean): unknown {
  const out: Record<string, unknown> = bare ? (Object.create(null) as Record<string, unknown>) : {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
const objectGen = (member: ReturnType<typeof gen.constant<unknown>>) =>
  gen
    .tuple(gen.array(gen.tuple(gen.constantFrom(...KEYS), member), { maxLength: 4 }), gen.int(0, 4))
    // About one object in five has no prototype, as Object.create(null) builds it.
    .map(([entries, bare]) => objectOf(entries, bare === 0));
const json: ReturnType<typeof gen.constant<unknown>> = gen.recursive<unknown>(
  scalar,
  (self) => gen.oneOf(objectGen(self), objectGen(self), gen.array(self, { maxLength: 3 })),
  { maxDepth: 3 }
);
// A patch may also hold members set to undefined (oRPC drops them on the wire).
const patchGen: ReturnType<typeof gen.constant<unknown>> = gen.recursive<unknown>(
  gen.oneOf(scalar, gen.constant(undefined)),
  (self) => gen.oneOf(objectGen(self), objectGen(self), gen.array(json, { maxLength: 2 })),
  { maxDepth: 3 }
);

const own = (value: unknown, key: string): boolean =>
  isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key);
const member = (value: unknown, key: string): unknown =>
  own(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** JSON equality: member order ignored, -0 equal to 0, "__proto__" an ordinary name. */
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
    return typeof v === "number" && v === 0 ? 0 : v === undefined ? "<undefined>" : v;
  };
  return JSON.stringify(walk(value));
}

/** Exact form: own members in order, prototypes, -0 and undefined members all kept. */
function exact(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return ["arr", v.map(walk)];
    if (v !== null && typeof v === "object") {
      const proto: unknown = Object.getPrototypeOf(v);
      const tag = proto === null ? "bare" : proto === Object.prototype ? "plain" : "other";
      return [
        tag,
        Reflect.ownKeys(v).map((k) => [
          String(k),
          walk((v as Record<string, unknown>)[k as string]),
        ]),
      ];
    }
    if (Object.is(v, -0)) return "<-0>";
    return v === undefined ? "<undefined>" : v;
  };
  return JSON.stringify(walk(value));
}

/** Every object in `value` has Object.prototype or no prototype. */
function onlyPlainPrototypes(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(onlyPlainPrototypes);
  if (value === null || typeof value !== "object") return true;
  return isPlainObject(value) && Object.values(value).every(onlyPlainPrototypes);
}

// RFC 7396 Appendix A, then the examples of §1 and §3: target, patch, result.
const RFC_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ['{"a":"b"}', '{"a":"c"}', '{"a":"c"}'],
  ['{"a":"b"}', '{"b":"c"}', '{"a":"b","b":"c"}'],
  ['{"a":"b"}', '{"a":null}', "{}"],
  ['{"a":"b","b":"c"}', '{"a":null}', '{"b":"c"}'],
  ['{"a":["b"]}', '{"a":"c"}', '{"a":"c"}'],
  ['{"a":"c"}', '{"a":["b"]}', '{"a":["b"]}'],
  ['{"a":{"b":"c"}}', '{"a":{"b":"d","c":null}}', '{"a":{"b":"d"}}'],
  ['{"a":[{"b":"c"}]}', '{"a":[1]}', '{"a":[1]}'],
  ['["a","b"]', '["c","d"]', '["c","d"]'],
  ['{"a":"b"}', '["c"]', '["c"]'],
  ['{"a":"foo"}', "null", "null"],
  ['{"a":"foo"}', '"bar"', '"bar"'],
  ['{"e":null}', '{"a":1}', '{"e":null,"a":1}'],
  ["[1,2]", '{"a":"b","c":null}', '{"a":"b"}'],
  ["{}", '{"a":{"bb":{"ccc":null}}}', '{"a":{"bb":{}}}'],
  ['{"a":"b","c":{"d":"e","f":"g"}}', '{"a":"z","c":{"f":null}}', '{"a":"z","c":{"d":"e"}}'],
  [
    '{"title":"Goodbye!","author":{"givenName":"John","familyName":"Doe"},"tags":["example","sample"],"content":"This will be unchanged"}',
    '{"title":"Hello!","phoneNumber":"+01-123-456-7890","author":{"familyName":null},"tags":["example"]}',
    '{"title":"Hello!","author":{"givenName":"John"},"tags":["example"],"content":"This will be unchanged","phoneNumber":"+01-123-456-7890"}',
  ],
];

propTest(
  "applyMergePatch gives RFC 7396's result for its Appendix A cases",
  { seed: SEED },
  property(gen.int(0, RFC_CASES.length - 1), (index) => {
    const [target, patch, result] = RFC_CASES[index];
    expect(canon(applyMergePatch(JSON.parse(target), JSON.parse(patch))), `rfc-case-${index}`).toBe(
      canon(JSON.parse(result))
    );
  })
);

/** Checks the RFC 7396 §2 rule for each member of one call, then recurses into merged members. */
function expectMerged(target: unknown, patch: unknown, result: unknown, at: string): void {
  if (!isPlainObject(patch)) {
    // "anything else replaces": the patch itself, not a copy.
    expect(result, `non-object-patch-replaces${at}`).toBe(patch);
    return;
  }
  expect(
    isPlainObject(result) && Object.getPrototypeOf(result) === Object.prototype,
    `object-patch-gives-plain-object${at}`
  ).toBe(true);
  const base = isPlainObject(target) ? target : {};
  for (const key of new Set([
    ...Object.keys(base),
    ...Object.keys(patch),
    ...Object.keys(result as object),
  ])) {
    const value = member(patch, key);
    const where = `${at}.${key}`;
    if (key === "__proto__" || value === undefined) {
      // Not named (or named "__proto__", or set to undefined): the member stays as it was.
      expect(own(result, key), `unnamed-member-presence-kept${where}`).toBe(own(base, key));
      if (own(base, key))
        expect(canon(member(result, key)), `unnamed-member-value-kept${where}`).toBe(
          canon(member(base, key))
        );
    } else if (value === null) {
      expect(own(result, key), `null-deletes${where}`).toBe(false);
    } else {
      expect(own(result, key), `named-member-present${where}`).toBe(true);
      expectMerged(member(base, key), value, member(result, key), where);
    }
  }
}

propTest(
  "applyMergePatch merges member by member, keeps its inputs, and applying again changes nothing",
  { seed: SEED },
  property(
    gen.oneOf(json, json, gen.constant(undefined)),
    gen.array(patchGen, { minLength: 1, maxLength: 3 }),
    (target, patches, cx) => {
      cx.collect(isPlainObject(patches[0]) ? "object patch" : "replacing patch");
      const targetBefore = exact(target);
      const patchesBefore = patches.map(exact);
      let current: unknown = target;
      for (const [index, patch] of patches.entries()) {
        const next = applyMergePatch(current, patch);
        expectMerged(current, patch, next, `#${index}`);
        expect(
          onlyPlainPrototypes(next) || !isPlainObject(patch),
          `no-foreign-prototype#${index}`
        ).toBe(true);
        current = next;
      }
      expect(exact(target), "target-unchanged").toBe(targetBefore);
      expect(patches.map(exact), "patches-unchanged").toEqual(patchesBefore);
      const again = patches.reduce<unknown>(
        (result, patch) => applyMergePatch(result, patch),
        current
      );
      expect(canon(again), "applying-again-changes-nothing").toBe(canon(current));
    }
  )
    // A patch member named "__proto__" over a target with its own "__proto__" member (JSON.parse
    // makes one): neither the member nor the result's prototype changes.
    .example([
      JSON.parse('{"__proto__":{"x":1},"a":1}'),
      [JSON.parse('{"__proto__":{"x":null,"y":2},"a":2}'), JSON.parse('{"__proto__":null}')],
    ])
    // Every name Object.prototype holds, over a target that lacks them.
    .example([
      { a: 1 },
      [
        JSON.parse('{"constructor":{"a":1},"toString":{"b":null,"c":"x"},"valueOf":1}'),
        JSON.parse('{"hasOwnProperty":{"d":null},"toJSON":"x"}'),
      ],
    ])
    // Null-prototype target and patch, and members set to undefined.
    .example([
      objectOf(
        [
          ["a", 1],
          ["b", objectOf([["c", "x"]], true)],
        ],
        true
      ),
      [
        objectOf(
          [
            ["b", objectOf([["d", 2]], true)],
            ["e", objectOf([["f", null]], true)],
            ["a", undefined],
          ],
          true
        ),
      ],
    ])
    // -0 in a sequence of four, which the inputs must keep.
    .example([
      { tags: ["a"], a: { b: "c" } },
      [{ tags: ["a"] }, { a: { b: null, c: -0 } }, { a: null, d: { e: 1e21 } }, { d: { e: null } }],
    ])
);

propTest(
  "applyMergePatch returns for values nested 995 levels deep",
  // Each case walks about a thousand levels; a few depths are enough.
  { seed: SEED, maxRuns: 10 },
  property(gen.int(900, 995), gen.bool(), (depth, inArrays) => {
    let target: unknown = { a: 1 };
    let patch: unknown = { a: null, b: { c: "x" } };
    for (let level = 0; level < depth; level++) {
      target = inArrays ? { n: [target] } : { n: target };
      patch = { n: patch };
    }
    let result: unknown;
    expect(() => {
      result = applyMergePatch(target, patch);
    }, "deep-merge-returns").not.toThrow();
    let at = result;
    for (let level = 0; level < depth; level++) at = member(at, "n");
    // An array in the target is no object to merge into, so the patch's own tree takes its place.
    expect(canon(at), "deep-merge-result").toBe(canon({ b: { c: "x" } }));
  })
);

propTest(
  "isPlainObject accepts exactly the objects whose prototype is Object.prototype or null",
  { seed: SEED },
  property(
    gen.constantFrom<() => unknown>(
      () => ({}),
      () => Object.create(null),
      () => JSON.parse('{"__proto__":1}'),
      () => [],
      () => null,
      () => undefined,
      () => 0,
      () => "s",
      () => true,
      () => new Date(0),
      () => new Map(),
      () => () => 1,
      () => Object.create({}),
      () => new (class Point {})()
    ),
    (make) => {
      const value = make();
      const proto: unknown =
        typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
      expect(isPlainObject(value), "plain-iff-object-or-null-prototype").toBe(
        proto === Object.prototype || proto === null
      );
    }
  )
);
