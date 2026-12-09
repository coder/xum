/**
 * This oracle owns the JSON merge patch and the canonical JSON string the app builds on:
 * `applyMergePatch` gives RFC 7396's result and leaves its inputs alone, the preference writers
 * keep every field a patch does not name and refuse an invalid one, saying why, and
 * `stableStringify` gives one string per JSON value. It owns `applyMergePatch` with
 * `isPlainObject`, `stableStringify`, `applyUserPreferencesPatches` (the step
 * `Config.updateUserPreferences` writes) and `AppConfigStore`'s `applyPatches`.
 *
 * ```ts
 * applyMergePatch({ a: "b", c: { d: "e", f: "g" } }, { a: "z", c: { f: null } })
 *   // → { a: "z", c: { d: "e" } }, and both arguments as they were
 * applyMergePatch(applyMergePatch(t, p), p) // → the same value as applyMergePatch(t, p)
 * await config.updateUserPreferences([{ appearance: { theme: "dark" } }])
 *   // → appearance.vimEnabled stays as stored; the client showed this result before the write
 * await config.updateUserPreferences([{ appearance: { theme: "neon" } }])
 *   // → BAD_REQUEST, its message saying the patch is invalid, config.json as it was
 * stableStringify({ b: 1, a: [2] }) === stableStringify({ a: [2], b: 1 }) // → true
 * JSON.parse(stableStringify(JSON.parse('{"__proto__":1}'))) // → {"__proto__":1} again
 * ```
 *
 * A copy loop that writes `out[key] = value` is wrong on one name: assigning `"__proto__"` sets
 * the copy's prototype instead of adding a member. Such a `stableStringify` prints
 * `{"__proto__":1,"a":1}` as `{"a":1}`, the string of `{a:1}`, so two tool schemas or chat rows
 * that differ only there hash alike. `applyMergePatch` skips a patch member of that name on
 * purpose, and a check that reads only own members cannot tell that skip from a write that
 * replaced the result's prototype, so every observation here records prototypes too.
 *
 * Three parts make the behavior. The value tree: JSON values as `JSON.parse` builds them, own data
 * members in any order, numbers compared by value with `-0` equal to `0`. MergePatch: RFC 7396 §2
 * on that tree, where `null` deletes, an object merges member by member and anything else
 * replaces. The leaf view: each preference field at its path, present with a value or absent.
 *
 * For every JSON target (or undefined) and patch, `applyMergePatch` gives MergePatch(target,
 * patch) as a JSON value, except that a member set to undefined acts as absent and a patch member
 * named `"__proto__"` changes nothing ("RFC merge patch"). Both inputs keep their exact own
 * members, prototypes and `-0` ("inputs unchanged"), applying a sequence of patches again to its
 * own result gives the same value ("applying again changes nothing"), and the call returns up to
 * depth 1,000 ("merge patch returns"). For every stored preferences and sequence of valid
 * patches, a leaf the patches do not name keeps its value, a set leaf reads back, a deleted leaf
 * or one under a deleted group is gone, and `AppConfigStore`'s optimistic snapshot is what it
 * shows once `Config` has stored the patches ("writers keep what the patch does not name"). A
 * sequence whose merged result fails the strict schema (a wrong type, an unknown enum value, a
 * value loading would discard) is refused with BAD_REQUEST, and config.json keeps every byte
 * ("writers refuse an invalid patch"), and the error's message says why: the preferences patch is
 * invalid ("a refused patch says why"; Decision by the oracle program lead under delegation from
 * Thomas Kosiewski (GitHub ThomasK33), 2026-12-09). For every JSON value, `stableStringify` gives
 * one string whatever the member order ("canonical"); parsing it gives the value back and it holds
 * no lone surrogate, so no two values share a string, and `undefined` gives `"undefined"`, which is
 * no JSON text ("round trip"); and it returns up to depth 1,000 ("stringify returns").
 *
 * The model is the generated tree itself: MergePatch folded over the patches, the leaf view
 * folded over the preference patches, and the tree as the round trip's answer. None of it calls
 * production. The histories build each value from its tree with every object's members in an
 * order a seed picks, and draw names that `Object.prototype` holds, names that look like array
 * indexes, lone surrogates, `-0`, huge and tiny numbers, null-prototype objects and up to 995
 * levels of wrapping; constructed histories put each of those edges in every campaign, and
 * RFC 7396's Appendix A cases are fixed histories. The merge driver records each result, the
 * second application and the inputs afterwards as tagged trees that keep prototypes and
 * non-data keys. The writer driver runs a real `Config` on a temporary root behind an
 * `AppConfigStore` whose patches reach it through a JSON round trip, as the wire carries them.
 *
 * Limits: numbers past a double's precision and duplicate names (RFC 7396 §2 leaves both
 * open); a result shares objects with its inputs; values that are not JSON (a Date is written
 * through its `toJSON`, as `JSON.stringify` writes it); the member order follows JavaScript's key
 * order, not RFC 8785's; a cycle, or depth past about 10,000, throws. The leaf view holds only
 * fields this build's schema knows, leaves out notification entries for workspaces the config does
 * not hold (loading drops them), and does not judge normalization's repairs or a group that a
 * delete leaves empty; an invalid value that a later patch of the same call overwrites is not
 * generated.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ORPCError } from "@orpc/server";
import { oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import type { APIClient } from "@/browser/contexts/API";
import { AppConfigStore, type UserPreferencesPatch } from "@/browser/stores/AppConfigStore";
import { normalizeUserPreferences } from "@/common/config/schemas/userPreferences";
import { applyMergePatch } from "@/common/utils/applyMergePatch";
import { stableStringify } from "@/common/utils/stableStringify";
import { Config } from "@/node/config";
import {
  DEEP,
  GROUPS,
  INDEX,
  INVALID,
  LEAVES,
  LONE_SURROGATE,
  MAX_NEST,
  NULL,
  PROTOTYPE_NAMES,
  RFC_CASES,
  UNDEFINED,
  anyNode,
  brief,
  canon,
  depthOf,
  describeError,
  differsAt,
  flatten,
  isUnder,
  leafIn,
  leavesAfter,
  memberOrders,
  mergeHistory,
  mergeModel,
  num,
  obj,
  objectFrom,
  observed,
  outcome,
  parsed,
  refusalHistory,
  resolveMerge,
  resolveRefusal,
  resolveStringify,
  resolveWriters,
  seen,
  str,
  stringifyHistory,
  toValue,
  unflatten,
  writerHistory,
  type Absent,
  type Choice,
  type Entry,
  type InvalidKind,
  type Json,
  type MergeHistory,
  type MergePlan,
  type Op,
  type Outcome,
  type PatchOps,
  type RefusalHistory,
  type RefusalPlan,
  type Row,
  type Seen,
  type Stringified,
  type StringifyHistory,
  type StringifyPlan,
  type Wrap,
  type WriterHistory,
  type WriterPlan,
} from "./mergePatchStableStringifyModel";

const DECISION_1206 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const REFUSAL_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-09";
const MERGE_AUTHORITY =
  'applyMergePatch.ts JSDoc ("RFC 7386 JSON merge patch: objects merge recursively, `null` deletes, anything else replaces"); RFC 7396 §2 ("if Value is null: if Name exists in Target: remove the Name/Value pair from Target ... else: Target[Name] = MergePatch(Target[Name], Value)") and Appendix A; api.ts updateUserPreferences ("RFC 7386 merge patches against the stored userPreferences, applied in order").';
const STRINGIFY_AUTHORITY =
  'turnEnvelope.test.ts ("must fingerprint identically", "Different schema shape must fingerprint differently", "stable across key order but tracks content"); onChatCursorFingerprint.ts ("the key-order-insensitive, timestamp-free projection of `parts`"); evaluation.ts canonicalEvaluationJson ("as used for hashing and replay identity").';

type Apply = (target: unknown, patch: unknown) => unknown;

/**
 * Applies the patches in order, then again to the result, and records each result, the second
 * application's result, and every input afterwards. Each patch has its own member order.
 */
const mergeDriver =
  (apply: Apply) => (plan: MergePlan, observe: (checkpoint: string, value: unknown) => void) => {
    const target = toValue(plan.target, plan.order);
    const patches = plan.patches.map((patch, index) => toValue(patch, plan.order + index + 1));
    let current = target;
    let failed = false;
    for (const [index, patch] of patches.entries()) {
      try {
        current = apply(current, patch);
        observe(`apply ${index + 1}`, { returned: flatten(seen(current)) });
      } catch (error) {
        observe(`apply ${index + 1}`, { threw: describeError(error) });
        failed = true;
        break;
      }
    }
    if (!failed) {
      observe(
        "apply again",
        outcome(() => patches.reduce((result, patch) => apply(result, patch), current))
      );
    }
    observe("inputs afterwards", {
      target: flatten(seen(target)),
      patches: patches.map((patch) => flatten(seen(patch))),
    });
  };

const MERGE_STATES = [
  "undefined target",
  "prototype name",
  "patch names __proto__",
  "own __proto__ member",
  "null-prototype object",
  "undefined member",
  "patch sequence",
  "deep value",
];

const mergeReached = (plan: MergePlan) => {
  const anywhere = (test: (node: Json | Absent, nameAbove?: string) => boolean) =>
    anyNode(plan.target, test) || plan.patches.some((patch) => anyNode(patch, test));
  const inPatches = (test: (node: Json | Absent, nameAbove?: string) => boolean) =>
    plan.patches.some((patch) => anyNode(patch, test));
  return [
    ...(plan.target.t === "undefined" ? ["undefined target"] : []),
    ...(inPatches((_, key) => key !== undefined && PROTOTYPE_NAMES.includes(key))
      ? ["prototype name"]
      : []),
    ...(inPatches((node, key) => key === "__proto__" && node.t === "obj")
      ? ["patch names __proto__"]
      : []),
    ...(anyNode(plan.target, (_, key) => key === "__proto__") ? ["own __proto__ member"] : []),
    ...(anywhere((node) => node.t === "obj" && node.bare) ? ["null-prototype object"] : []),
    ...(inPatches((node) => node.t === "undefined") ? ["undefined member"] : []),
    ...(plan.patches.length > 1 ? ["patch sequence"] : []),
    ...(plan.patches.some((patch) => depthOf(patch) >= DEEP) ? ["deep value"] : []),
  ];
};

const MERGE_HISTORIES = {
  arbitrary: mergeHistory,
  runs: 100,
  fixedSeeds: [1],
  states: MERGE_STATES,
  fixed: RFC_CASES.map(([caseName, target, patch]) => ({
    name: `RFC 7396 ${caseName}`,
    history: {
      target: parsed(target),
      patches: [parsed(patch)],
      order: 0,
      nest: 0,
      wrap: "object" as Wrap,
    },
  })),
  constructed: [
    {
      name: "an undefined target and a patch with a nested null",
      enters: ["undefined target"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: UNDEFINED,
        patches: [
          obj([
            [
              "a",
              obj([
                ["b", NULL],
                ["c", num("1")],
              ]),
            ],
          ]),
          ...base.patches.slice(0, 1),
        ],
        nest: 0,
      }),
    },
    {
      name: "every name Object.prototype holds, over a target that lacks them",
      enters: ["prototype name", "patch sequence"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([["a", num("1")]]),
        patches: [
          obj([
            ["constructor", obj([["a", num("1")]])],
            [
              "toString",
              obj([
                ["b", NULL],
                ["c", str("x")],
              ]),
            ],
            ["valueOf", num("1")],
          ]),
          obj([
            ["hasOwnProperty", obj([["d", NULL]])],
            ["prototype", { t: "arr", items: [] }],
            ["toJSON", str("x")],
          ]),
        ],
        nest: 0,
      }),
    },
    {
      name: "a patch member named __proto__ that holds an object",
      enters: ["patch names __proto__"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([["a", num("1")]]),
        patches: [
          obj([
            [
              "__proto__",
              obj([
                ["a", num("2")],
                ["b", str("x")],
              ]),
            ],
            ["c", NULL],
          ]),
        ],
        nest: 0,
      }),
    },
    {
      name: "a target with its own __proto__ member, patched beside it and on it",
      enters: ["own __proto__ member", "patch names __proto__", "patch sequence"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([
          ["__proto__", obj([["x", num("1")]])],
          ["a", num("1")],
        ]),
        patches: [
          obj([["a", num("2")]]),
          obj([["__proto__", obj([["x", NULL]])]]),
          obj([["__proto__", NULL]]),
        ],
        nest: 0,
      }),
    },
    {
      name: "a target and a patch without a prototype",
      enters: ["null-prototype object"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj(
          [
            ["a", num("1")],
            ["b", obj([["c", str("x")]], true)],
          ],
          true
        ),
        patches: [
          obj(
            [
              ["b", obj([["d", num("2")]], true)],
              ["e", obj([["f", NULL]], true)],
            ],
            true
          ),
        ],
        nest: 0,
      }),
    },
    {
      name: "patch members set to undefined",
      enters: ["undefined member"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([
          ["a", num("1")],
          ["b", obj([["c", num("2")]])],
        ]),
        patches: [
          obj([
            ["a", UNDEFINED],
            [
              "b",
              obj([
                ["c", UNDEFINED],
                ["d", UNDEFINED],
              ]),
            ],
            ["e", UNDEFINED],
          ]),
        ],
        nest: 0,
      }),
    },
    {
      name: "a patch sequence of four",
      enters: ["patch sequence"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([
          ["tags", { t: "arr", items: [str("a")] }],
          ["a", obj([["b", str("c")]])],
        ]),
        patches: [
          obj([["tags", { t: "arr", items: [str("a")] }]]),
          obj([
            [
              "a",
              obj([
                ["b", NULL],
                ["c", num("-0")],
              ]),
            ],
          ]),
          obj([
            ["a", NULL],
            ["d", obj([["e", num("1e21")]])],
          ]),
          obj([["d", obj([["e", NULL]])]]),
        ],
        nest: 0,
      }),
    },
    {
      name: `values wrapped ${MAX_NEST} levels deep in objects`,
      enters: ["deep value"],
      build: (base: MergeHistory): MergeHistory => ({
        ...base,
        target: obj([["a", num("1")]]),
        patches: [
          obj([
            ["a", NULL],
            ["b", obj([["c", str("x")]])],
          ]),
        ],
        nest: MAX_NEST,
        wrap: "object",
      }),
    },
  ],
};

const apply = (target: unknown, patch: unknown) => applyMergePatch(target, patch);

/** A wrong merge for calibration: the RFC pseudocode run literally, editing the target. */
function mergeInPlace(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const result = (
    target !== null && typeof target === "object" && !Array.isArray(target) ? target : {}
  ) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || value === undefined) continue;
    if (value === null) Reflect.deleteProperty(result, key);
    else result[key] = mergeInPlace(result[key], value);
  }
  return result;
}

/** A corrupted trace: `checkpoint`'s value replaced. */
const replaced =
  (checkpoint: string, value: unknown) =>
  (trace: readonly Observation[]): Observation[] =>
    trace.map((observation) =>
      observation.checkpoint === checkpoint ? { ...observation, value } : observation
    );

/** Every array of an observed value with its items twice, as an append-merge would leave it. */
function doubled(node: Seen): Seen {
  if (node.t === "arr") return { ...node, items: [...node.items, ...node.items].map(doubled) };
  if (node.t === "obj")
    return { ...node, members: node.members.map(([key, member]) => [key, doubled(member)]) };
  return node;
}

oracleProperty({
  id: "merge-patch-rfc",
  owns: [
    "src/common/utils/applyMergePatch.ts#applyMergePatch",
    "src/common/utils/isPlainObject.ts#isPlainObject",
  ],
  law: {
    statement:
      'For every JSON target or undefined, and every JSON patch, applyMergePatch(target, patch) is RFC 7396 MergePatch(target, patch) as a JSON value (any member order, numbers by value, -0 equal to 0, no prototype but Object.prototype or null). Two exceptions: a patch member set to undefined acts as absent, and a patch member named "__proto__" changes nothing, the prototype included. Each call of a patch sequence counts, with the previous result as its target.',
    authority: `${MERGE_AUTHORITY} The undefined rule: applyMergePatch.ts ("oRPC drops undefined properties on the wire") and applyMergePatch.test.ts. ${DECISION_1206}, D1 Option B: a patch member named "__proto__" is skipped; D3 Option A: -0 is the same JSON value as 0.`,
    limits:
      "Numbers past a double's precision and duplicate member names (RFC 7396 §2: not defined). A result shares objects with its inputs (D5).",
  },
  histories: MERGE_HISTORIES,
  resolve: resolveMerge,
  reached: mergeReached,
  model: mergeModel,
  driver: mergeDriver(apply),
  check: (_plan, observations, results) => {
    for (const [index, want] of results.entries()) {
      const checkpoint = `apply ${index + 1}`;
      const got = observed<Outcome>(observations, checkpoint);
      if (got === undefined)
        return violation(checkpoint, "no result was recorded", "RFC merge patch");
      if ("threw" in got) return violation(checkpoint, `threw ${got.threw}`, "RFC merge patch");
      const difference = differsAt(unflatten(got.returned), want, false);
      if (difference !== undefined) return violation(checkpoint, difference, "RFC merge patch");
    }
    return pass;
  },
  calibrations: [
    {
      name: "a deleted member kept as null",
      law: "RFC merge patch",
      history: { fixed: "RFC 7396 Appendix A, case 3" },
      corrupt: replaced("apply 1", { returned: flatten(seen({ a: null })) }),
    },
    {
      name: "arrays merged index by index",
      law: "RFC merge patch",
      history: { fixed: "RFC 7396 §3 example" },
      corrupt: replaced("apply 1", {
        returned: flatten(
          seen({
            title: "Hello!",
            author: { givenName: "John" },
            tags: ["example", "sample"],
            content: "This will be unchanged",
            phoneNumber: "+01-123-456-7890",
          })
        ),
      }),
    },
  ],
});

oracleProperty({
  id: "merge-patch-inputs-unchanged",
  owns: [
    "src/common/utils/applyMergePatch.ts#applyMergePatch",
    "src/common/utils/isPlainObject.ts#isPlainObject",
  ],
  law: {
    statement:
      "For every target and patch, applyMergePatch leaves both inputs as they were: the same own members with the same values, the same prototypes, and -0 still -0.",
    authority: `AppConfigStore.ts keeps serverSnapshot apart from the snapshot built over it ("serverSnapshot with the in-flight, then queued, preference patches applied"); AppConfigStore.test.ts ("a failed write returns to the server value"). ${DECISION_1206}: approved as L2 (the RFC pseudocode itself edits Target).`,
    limits:
      "A result shares objects with its inputs (D5), so a caller that edits a result edits an input.",
  },
  histories: MERGE_HISTORIES,
  resolve: resolveMerge,
  reached: mergeReached,
  model: (plan) => plan,
  driver: mergeDriver(apply),
  check: (_plan, observations, inputs) => {
    const got = observed<{ target: Row[]; patches: Row[][] }>(observations, "inputs afterwards");
    if (got === undefined)
      return violation("inputs afterwards", "no inputs were recorded", "inputs unchanged");
    const target = differsAt(unflatten(got.target), inputs.target, true);
    if (target !== undefined)
      return violation("inputs afterwards", `target: ${target}`, "inputs unchanged");
    for (const [index, patch] of inputs.patches.entries()) {
      const difference = differsAt(unflatten(got.patches[index]), patch, true);
      if (difference !== undefined) {
        return violation(
          "inputs afterwards",
          `patch ${index + 1}: ${difference}`,
          "inputs unchanged"
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the RFC pseudocode run in place",
      law: "inputs unchanged",
      history: { fixed: "RFC 7396 Appendix A, case 4" },
      driver: mergeDriver(mergeInPlace),
    },
  ],
});

oracleProperty({
  id: "merge-patch-applying-again",
  owns: [
    "src/common/utils/applyMergePatch.ts#applyMergePatch",
    "src/common/utils/isPlainObject.ts#isPlainObject",
  ],
  law: {
    statement:
      "For every target and every sequence of patches, applying the sequence again to its own result gives the same JSON value.",
    authority: `AppConfigStore.ts and AppConfigStore.test.ts ("a pending patch ... survives a refetch that lands before the write"): the optimistic snapshot applies pending patches over a server value that may already hold them. RFC 7396 §2 follows. ${DECISION_1206}: approved as L3.`,
    limits: "JSON equality, as the round trip law states it: member order ignored, -0 equal to 0.",
  },
  histories: MERGE_HISTORIES,
  resolve: resolveMerge,
  reached: mergeReached,
  model: (plan) => plan.patches.length,
  driver: mergeDriver(apply),
  check: (_plan, observations, count) => {
    const first = observed<Outcome>(observations, `apply ${count}`);
    const again = observed<Outcome>(observations, "apply again");
    if (first === undefined || "threw" in first) {
      return violation(
        `apply ${count}`,
        "the sequence did not return",
        "applying again changes nothing"
      );
    }
    if (again === undefined || "threw" in again) {
      return violation(
        "apply again",
        "applying the sequence again did not return",
        "applying again changes nothing"
      );
    }
    return canon(unflatten(again.returned)) === canon(unflatten(first.returned))
      ? pass
      : violation(
          "apply again",
          "the second application changed the result",
          "applying again changes nothing"
        );
  },
  calibrations: [
    {
      name: "a patch that appends its arrays",
      law: "applying again changes nothing",
      history: { constructed: "a patch sequence of four" },
      corrupt: (trace) => {
        const again = observed<Outcome>(trace, "apply again");
        return again !== undefined && "returned" in again
          ? replaced("apply again", { returned: flatten(doubled(unflatten(again.returned))) })(
              trace
            )
          : undefined;
      },
    },
  ],
});

oracleProperty({
  id: "merge-patch-returns",
  owns: [
    "src/common/utils/applyMergePatch.ts#applyMergePatch",
    "src/common/utils/isPlainObject.ts#isPlainObject",
  ],
  law: {
    statement:
      "For every JSON target and patch up to depth 1,000, applyMergePatch returns without throwing.",
    authority: `The no-throw law of a pure function over its documented domain. ${DECISION_1206}: approved as L5.`,
    limits: "A cycle, or depth past about 10,000, throws RangeError.",
  },
  histories: MERGE_HISTORIES,
  resolve: resolveMerge,
  reached: mergeReached,
  model: () => undefined,
  driver: mergeDriver(apply),
  check: (_plan, observations) => {
    const thrown = observations.find(
      (observation) =>
        typeof observation.value === "object" &&
        observation.value !== null &&
        "threw" in observation.value
    );
    return thrown === undefined
      ? pass
      : violation(
          thrown.checkpoint,
          `threw ${String((thrown.value as { threw: string }).threw)}`,
          "merge patch returns"
        );
  },
  calibrations: [
    {
      name: "a throw planted on a member named constructor",
      law: "merge patch returns",
      history: { constructed: "every name Object.prototype holds, over a target that lacks them" },
      driver: mergeDriver((target, patch) => {
        if (patch !== null && typeof patch === "object" && Object.hasOwn(patch, "constructor")) {
          throw new Error("planted");
        }
        return applyMergePatch(target, patch);
      }),
    },
  ],
});

const stringifyDriver =
  (stringify: (value: unknown) => string) =>
  (plan: StringifyPlan, observe: (checkpoint: string, value: unknown) => void) => {
    for (const [index, seed] of plan.orders.entries()) {
      const value = toValue(plan.value, seed);
      let result: { returned: string } | { threw: string };
      try {
        result = { returned: stringify(value) };
      } catch (error) {
        result = { threw: describeError(error) };
      }
      observe(index === 0 ? "first order" : "second order", result);
    }
  };

const STRINGIFY_STATES = [
  "members reordered",
  "__proto__ member",
  "index-like names",
  "lone surrogate",
  "negative zero",
  "undefined",
  "deep value",
];
const stringifyReached = (plan: StringifyPlan) => [
  ...(JSON.stringify(memberOrders(plan.value, plan.orders[0])) !==
  JSON.stringify(memberOrders(plan.value, plan.orders[1]))
    ? ["members reordered"]
    : []),
  ...(anyNode(plan.value, (_, key) => key === "__proto__") ? ["__proto__ member"] : []),
  ...(anyNode(
    plan.value,
    (node) => node.t === "obj" && node.members.filter(([key]) => INDEX.test(key)).length > 1
  )
    ? ["index-like names"]
    : []),
  ...(anyNode(
    plan.value,
    (node, key) =>
      (key !== undefined && LONE_SURROGATE.test(key)) ||
      (node.t === "str" && LONE_SURROGATE.test(node.v))
  )
    ? ["lone surrogate"]
    : []),
  ...(anyNode(plan.value, (node) => node.t === "num" && Object.is(Number(node.text), -0))
    ? ["negative zero"]
    : []),
  ...(plan.value.t === "undefined" ? ["undefined"] : []),
  ...(plan.value.t !== "undefined" && depthOf(plan.value) >= DEEP ? ["deep value"] : []),
];

const STRINGIFY_HISTORIES = {
  arbitrary: stringifyHistory,
  runs: 100,
  fixedSeeds: [1],
  states: STRINGIFY_STATES,
  constructed: [
    {
      name: "nested objects in two member orders",
      enters: ["members reordered"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: obj([
          ["b", num("1")],
          [
            "a",
            obj([
              ["d", num("2")],
              ["c", num("3")],
            ]),
          ],
          ["e", NULL],
        ]),
        orders: [0, 3],
        nest: 0,
        wrap: base.wrap,
      }),
    },
    {
      name: "a member named __proto__ beside another",
      enters: ["__proto__ member", "members reordered"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: obj([
          ["__proto__", num("1")],
          ["a", obj([["__proto__", obj([["v", num("2")]])]])],
        ]),
        orders: [0, 7],
        nest: 0,
        wrap: base.wrap,
      }),
    },
    {
      name: "names that look like array indexes",
      enters: ["index-like names", "members reordered"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: obj([
          ["10", num("1")],
          ["2", num("2")],
          ["01", num("3")],
          ["a", num("4")],
        ]),
        orders: [0, 3],
        nest: 0,
        wrap: base.wrap,
      }),
    },
    {
      name: "lone surrogates in a name and a string",
      enters: ["lone surrogate"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: obj([
          ["\ud800", str("\udc00")],
          ["a", { t: "arr", items: [str("\ud800"), str("\udbff")] }],
        ]),
        orders: base.orders,
        nest: 0,
        wrap: base.wrap,
      }),
    },
    {
      name: "negative zero beside zero",
      enters: ["negative zero"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: { t: "arr", items: [num("-0"), num("0"), obj([["a", num("-0")]])] },
        orders: base.orders,
        nest: 0,
        wrap: base.wrap,
      }),
    },
    {
      name: "undefined",
      enters: ["undefined"],
      build: (base: StringifyHistory): StringifyHistory => ({ ...base, value: UNDEFINED, nest: 0 }),
    },
    {
      name: `a value wrapped ${MAX_NEST} levels deep`,
      enters: ["deep value"],
      build: (base: StringifyHistory): StringifyHistory => ({
        value: obj([
          ["b", str("\ud800")],
          ["a", NULL],
        ]),
        orders: base.orders,
        nest: MAX_NEST,
        wrap: base.wrap,
      }),
    },
  ],
};

oracleProperty({
  id: "stable-stringify-canonical",
  owns: ["src/common/utils/stableStringify.ts#stableStringify"],
  law: {
    statement:
      "For every JSON value, stableStringify gives the same string whatever the member order of each object at every level.",
    authority: `${STRINGIFY_AUTHORITY} ${DECISION_1206}: approved as L6.`,
    limits:
      "The order is JavaScript's key order over sorted names (index-like names first), not RFC 8785's.",
  },
  histories: STRINGIFY_HISTORIES,
  resolve: resolveStringify,
  reached: stringifyReached,
  model: () => undefined,
  driver: stringifyDriver(stableStringify),
  check: (_plan, observations) => {
    const first = observed<Stringified>(observations, "first order");
    const second = observed<Stringified>(observations, "second order");
    if (first === undefined || second === undefined || "threw" in first || "threw" in second) {
      return violation(
        "first order",
        "stableStringify did not return for both orders",
        "canonical"
      );
    }
    return first.returned === second.returned
      ? pass
      : violation(
          "second order",
          `${JSON.stringify(second.returned.slice(0, 80))} differs from the first order's string`,
          "canonical"
        );
  },
  calibrations: [
    {
      name: "plain JSON.stringify, which keeps insertion order",
      law: "canonical",
      history: { constructed: "nested objects in two member orders" },
      driver: stringifyDriver((value) => JSON.stringify(value) ?? "undefined"),
    },
  ],
});

oracleProperty({
  id: "stable-stringify-round-trip",
  owns: ["src/common/utils/stableStringify.ts#stableStringify"],
  law: {
    statement:
      'For every JSON value v, JSON.parse(stableStringify(v)) is v again as a JSON value (-0 equal to 0), and the string holds no lone surrogate (each is escaped), so no two different values share a string even hashed as UTF-8. stableStringify(undefined) is "undefined", which is no JSON text, so it is distinct from every JSON value\'s string, "null" included.',
    authority: `${STRINGIFY_AUTHORITY} evaluation.ts, which calls two values sharing canonical content a defect; the sha256 callers (componentConsent.ts, turnEnvelope.ts hashToolSchema). ${DECISION_1206}: approved as L7, with D2 Option A (a "__proto__" member is kept, toJSON is called) and D3 Option A (-0 is 0). The undefined case: ${LEAD_DECISION} (turnEnvelope.ts hashes a missing providerOptions, autoThinkingEscalation.ts a missing tool input).`,
    limits:
      "Values that are not JSON other than undefined: a Date is written through its toJSON, as JSON.stringify writes it. The order is not RFC 8785's.",
  },
  histories: STRINGIFY_HISTORIES,
  resolve: resolveStringify,
  reached: stringifyReached,
  model: (plan) => plan.value,
  driver: stringifyDriver(stableStringify),
  check: (_plan, observations, value) => {
    const first = observed<Stringified>(observations, "first order");
    if (first === undefined || "threw" in first) {
      return violation("first order", "stableStringify did not return", "round trip");
    }
    const written = first.returned;
    if (value.t === "undefined") {
      return written === "undefined"
        ? pass
        : violation("first order", `undefined gives ${JSON.stringify(written)}`, "round trip");
    }
    if (LONE_SURROGATE.test(written))
      return violation("first order", "the string holds a lone surrogate", "round trip");
    let back: unknown;
    try {
      back = JSON.parse(written);
    } catch (error) {
      return violation(
        "first order",
        `the string is not JSON text: ${describeError(error)}`,
        "round trip"
      );
    }
    const difference = differsAt(seen(back), value, false);
    return difference === undefined
      ? pass
      : violation("first order", `parsed back, ${difference}`, "round trip");
  },
  calibrations: [
    {
      name: "a stringify that drops null members",
      law: "round trip",
      history: { constructed: "nested objects in two member orders" },
      driver: stringifyDriver((value) =>
        stableStringify(
          JSON.parse(
            JSON.stringify(value, (_key, member: unknown) => member ?? undefined) ?? "null"
          )
        )
      ),
    },
    {
      name: "undefined written as null",
      law: "round trip",
      history: { constructed: "undefined" },
      driver: stringifyDriver((value) => (value === undefined ? "null" : stableStringify(value))),
    },
  ],
});

oracleProperty({
  id: "stable-stringify-returns",
  owns: ["src/common/utils/stableStringify.ts#stableStringify"],
  law: {
    statement: "For every JSON value up to depth 1,000, stableStringify returns without throwing.",
    authority: `The no-throw law of a pure function over its documented domain; JSON.stringify writes every JSON value. ${DECISION_1206}: approved as L8.`,
    limits:
      "A cycle throws, a BigInt throws TypeError, and depth near 50,000 throws as JSON.stringify does.",
  },
  histories: STRINGIFY_HISTORIES,
  resolve: resolveStringify,
  reached: stringifyReached,
  model: () => undefined,
  driver: stringifyDriver(stableStringify),
  check: (_plan, observations) => {
    const thrown = observations.find(
      (observation) => "threw" in (observation.value as Stringified)
    );
    return thrown === undefined
      ? pass
      : violation(
          thrown.checkpoint,
          `threw ${(thrown.value as { threw: string }).threw}`,
          "stringify returns"
        );
  },
  calibrations: [
    {
      name: "a throw planted on a lone surrogate",
      law: "stringify returns",
      history: { constructed: "lone surrogates in a name and a string" },
      driver: stringifyDriver((value) => {
        const written = stableStringify(value);
        if (/\\ud[89ab]/.test(written)) throw new Error("planted");
        return written;
      }),
    },
  ],
});

const CONFIG_FILE = "config.json";

/** Runs `run` on a Config over a fresh root whose config.json holds `stored`, then removes it. */
async function withConfig(
  stored: readonly Entry[],
  run: (config: Config, file: string) => Promise<void>
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-patch-oracle-"));
  try {
    const file = path.join(root, CONFIG_FILE);
    fs.writeFileSync(file, JSON.stringify({ projects: [], userPreferences: objectFrom(stored) }));
    await run(new Config(root), file);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const errorCode = (error: unknown) =>
  error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : describeError(error);
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : describeError(error);
/** How a write settled: the code and the message of a rejection. */
type Settled = { resolved: true } | { rejected: string; message: string };
const settled = (promise: Promise<unknown>): Promise<Settled> =>
  promise.then(
    () => ({ resolved: true }),
    (error: unknown) => ({ rejected: errorCode(error), message: errorMessage(error) })
  );

type Write = (config: Config, patches: unknown[]) => Promise<void>;
const serverWrite: Write = (config, patches) => config.updateUserPreferences(patches);

/** The client a store talks to: Config behind a JSON round trip, held until `held` settles. */
function clientOf(config: Config, write: Write, held: Promise<void>): APIClient {
  const api = {
    config: {
      getConfig: () =>
        Promise.resolve({
          userPreferences: structuredClone(config.loadConfigOrDefault().userPreferences),
        }),
      updateUserPreferences: async (input: { patches: unknown[] }) => {
        await held;
        await write(config, JSON.parse(JSON.stringify(input.patches)) as unknown[]);
      },
      onConfigChanged: () => Promise.reject(new Error("this oracle sends no config changes")),
    },
  };
  return api as unknown as APIClient;
}

/**
 * Queues every patch on an AppConfigStore while the first write is held, records the optimistic
 * snapshot, then lets the writes land (the first patch alone, then the rest in one call) and
 * records what the store shows and what config.json holds. With no patch the server alone takes
 * the empty list, which no client sends.
 */
const writerDriver =
  (write: Write) =>
  async (plan: WriterPlan, observe: (checkpoint: string, value: unknown) => void) => {
    await withConfig(plan.stored, async (config, file) => {
      if (plan.patches.length === 0) {
        observe("write", await settled(write(config, [])));
      } else {
        let release = () => undefined as void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        // A failed first read would retry on this wait; it never ends, so no timer runs.
        const store = new AppConfigStore(() => new Promise<void>(() => undefined));
        store.setClient(clientOf(config, write, held));
        await store.refresh();
        for (const patch of plan.patches) {
          store.updateUserPreferences(objectFrom(patch) as UserPreferencesPatch);
        }
        observe("optimistic", seen(store.getSnapshot()?.userPreferences));
        release();
        observe("write", await settled(store.flushUserPreferences()));
        observe("shown", seen(store.getSnapshot()?.userPreferences));
        store.setClient(null);
      }
      observe("stored", seen(new Config(path.dirname(file)).loadConfigOrDefault().userPreferences));
    });
  };

const WRITER_STATES = [
  "unnamed leaf kept",
  "group delete",
  "batched patches",
  "prototype-named record key",
  "preferences emptied",
  "no patches",
];
const writerReached = (plan: WriterPlan, _trace: readonly Observation[], leaves: unknown[]) => {
  const named = plan.patches.flat();
  return [
    ...(plan.stored.some((entry) => !named.some((patch) => isUnder(entry.path, patch.path)))
      ? ["unnamed leaf kept"]
      : []),
    ...(named.some((entry) => GROUPS.some((group) => group === entry.path))
      ? ["group delete"]
      : []),
    ...(plan.patches.length > 2 ? ["batched patches"] : []),
    ...([...plan.stored, ...named].some((entry) => entry.path.includes("constructor"))
      ? ["prototype-named record key"]
      : []),
    ...(plan.patches.length > 0 && leaves.every((leaf) => leaf === undefined)
      ? ["preferences emptied"]
      : []),
    ...(plan.patches.length === 0 ? ["no patches"] : []),
  ];
};

const leafPath = (dotted: string) => {
  const index = LEAVES.findIndex((leaf) => leaf.path.join(".") === dotted);
  if (index < 0) throw new Error(`no leaf ${dotted}`);
  return index;
};
const storedWith = (named: Record<string, 0 | 1>): Choice[] =>
  LEAVES.map((leaf) => named[leaf.path.join(".")] ?? null);
const opsWith = (named: Record<string, Op>, group: number | null = null): PatchOps => {
  for (const dotted of Object.keys(named)) leafPath(dotted);
  return { ops: LEAVES.map((leaf) => named[leaf.path.join(".")] ?? "keep"), group };
};
const EMPTY_SEEN: Seen = { t: "obj", proto: "object", members: [], odd: [] };

oracleProperty({
  id: "preference-writers-keep-unnamed-fields",
  owns: [
    "src/node/config/userPreferencesPatch.ts#applyUserPreferencesPatches",
    "src/browser/stores/AppConfigStore.ts#applyPatches",
  ],
  law: {
    statement:
      "For every valid stored preferences and every sequence of valid patches, sent through AppConfigStore to Config.updateUserPreferences: every leaf the patches do not name keeps its stored value, every leaf a patch sets reads back from config.json, every leaf a patch deletes (or that sits under a deleted group) is gone, and the store's optimistic snapshot is the snapshot it shows once Config has stored the patches, which is what Config stored (no stored preferences read as none).",
    authority:
      'api.ts updateUserPreferences ("RFC 7386 merge patches against the stored userPreferences, applied in order"); router.test.ts ("merges patches from separate clients and null deletes a key"); AppConfigStore.test.ts ("a pending patch ... survives a refetch"); TerminalEditorSection.tsx ("a merge patch keeps omitted fields"). ' +
      `${DECISION_1206}: approved as L4. The server's step is applyUserPreferencesPatches, moved out of Config.updateUserPreferences so that owning it does not own Config's edit queue: ${LEAD_DECISION}.`,
    limits:
      "Only fields this build's schema knows (D4: a newer build's unknown key is the config loader's). Notification entries for workspaces the config does not hold are dropped on load. Normalization's repairs are not judged, and a group a delete leaves empty disappears. Only valid patches: the refusal law owns invalid ones.",
  },
  histories: {
    arbitrary: writerHistory,
    runs: 20,
    fixedSeeds: [1],
    bases: 1,
    states: WRITER_STATES,
    constructed: [
      {
        name: "a theme set over a stored vim mode",
        enters: ["unnamed leaf kept"],
        build: (): WriterHistory => ({
          stored: storedWith({ "appearance.theme": 0, "appearance.vimEnabled": 0 }),
          patches: [opsWith({ "appearance.theme": 1 })],
        }),
      },
      {
        name: "fields from separate clients merge, and null deletes one",
        enters: ["batched patches"],
        build: (): WriterHistory => ({
          stored: storedWith({}),
          patches: [
            opsWith({ "appearance.vimEnabled": 0 }),
            opsWith({ "appearance.theme": 0, "navigation.launchBehavior": 1 }),
            opsWith({ "appearance.vimEnabled": "delete" }),
          ],
        }),
      },
      {
        name: "a font group deleted beside the rest of appearance",
        enters: ["group delete", "unnamed leaf kept"],
        build: (): WriterHistory => ({
          stored: storedWith({
            "appearance.theme": 0,
            "appearance.terminalFontConfig.fontSize": 0,
            "appearance.terminalFontConfig.fontFamily": 0,
            "review.includeUncommitted": 1,
          }),
          patches: [opsWith({}, 1)],
        }),
      },
      {
        name: "record keys named constructor and 10",
        enters: ["prototype-named record key", "unnamed leaf kept"],
        build: (): WriterHistory => ({
          stored: storedWith({
            "review.defaultBaseByProject.constructor": 0,
            "review.defaultBaseByProject.10": 1,
          }),
          patches: [
            opsWith({
              "review.defaultBaseByProject./repo/a": 0,
              "review.defaultBaseByProject.10": "delete",
            }),
          ],
        }),
      },
      {
        name: "a theme set, then deleted, over no preferences",
        enters: ["preferences emptied"],
        build: (): WriterHistory => ({
          stored: storedWith({}),
          patches: [opsWith({ "appearance.theme": 1 }), opsWith({ "appearance.theme": "delete" })],
        }),
      },
      {
        name: "no patch over no preferences",
        enters: ["no patches"],
        build: (): WriterHistory => ({ stored: storedWith({}), patches: [] }),
      },
    ],
  },
  resolve: resolveWriters,
  reached: writerReached,
  model: leavesAfter,
  driver: writerDriver(serverWrite),
  check: (plan, observations, leaves) => {
    const law = "writers keep what the patch does not name";
    const write = observed<Settled>(observations, "write");
    if (write === undefined || "rejected" in write) {
      return violation(
        "write",
        `the write failed: ${write === undefined ? "not recorded" : write.rejected}`,
        law
      );
    }
    const stored = observed<Seen>(observations, "stored") ?? { t: "undefined" };
    for (const [index, leaf] of LEAVES.entries()) {
      const got = leafIn(stored, leaf.path);
      const want = leaves[index];
      const same =
        want === undefined
          ? got === undefined
          : got !== undefined && canon(got) === canon(seen(want));
      if (!same) {
        return violation(
          "stored",
          `${leaf.path.join(".")} is ${got === undefined ? "absent" : brief(got)}, not ${want === undefined ? "absent" : JSON.stringify(want)}`,
          law
        );
      }
    }
    if (plan.patches.length === 0) return pass;
    const optimistic = observed<Seen>(observations, "optimistic");
    const shown = observed<Seen>(observations, "shown");
    if (optimistic === undefined || shown === undefined || canon(optimistic) !== canon(shown)) {
      return violation(
        "optimistic",
        "the optimistic snapshot differs from the one the store shows once Config stored the patches",
        law
      );
    }
    return canon(shown) === canon(stored.t === "undefined" ? EMPTY_SEEN : stored)
      ? pass
      : violation("shown", "the store shows other preferences than Config stored", law);
  },
  calibrations: [
    {
      name: "a shallow writer that replaces a whole group",
      law: "writers keep what the patch does not name",
      history: { constructed: "a theme set over a stored vim mode" },
      driver: writerDriver((config, patches) =>
        config.editConfig((current) => ({
          ...current,
          userPreferences: patches.reduce<Record<string, unknown>>(
            (prefs, patch) => ({ ...prefs, ...(patch as Record<string, unknown>) }),
            current.userPreferences ?? {}
          ),
        }))
      ),
    },
  ],
});

/** Writes the stored preferences through Config once, then sends the whole call to Config. */
const refusalDriver =
  (write: Write) =>
  async (plan: RefusalPlan, observe: (checkpoint: string, value: unknown) => void) => {
    await withConfig(plan.stored, async (config, file) => {
      // The first edit rewrites a hand-written config.json in Config's own form (the load-time
      // migration persist), so the bytes the law keeps are the ones Config last wrote.
      await config.editConfig((current) => current);
      const before = fs.readFileSync(file);
      observe("write", await settled(write(config, plan.patches.map(objectFrom))));
      observe("config.json", { unchanged: fs.readFileSync(file).equals(before) });
    });
  };

const invalidAt = (kind: InvalidKind) => INVALID.findIndex((invalid) => invalid.kind === kind);

oracleProperty({
  id: "preference-writers-refuse-invalid",
  owns: ["src/node/config/userPreferencesPatch.ts#applyUserPreferencesPatches"],
  law: {
    statement:
      "For every valid stored preferences and every patch sequence whose merged result fails the strict UserPreferencesSchema (a wrong type, an unknown enum value, or a value loading would discard), Config.updateUserPreferences rejects with BAD_REQUEST and config.json keeps every byte.",
    authority: `userPreferencesPatch.ts ("Normalization drops invalid fields, so an invalid patch would silently delete the stored value; refuse it instead"); router.test.ts ("refuses an invalid value and keeps the stored one", "refuses values that loading would discard"). ${LEAD_DECISION}: adopted as its own law.`,
    limits:
      "The invalid value sits in the call's last patch: a later patch that overwrites it makes the merged result valid, and the writers' law owns valid results.",
  },
  histories: {
    arbitrary: refusalHistory,
    runs: 15,
    fixedSeeds: [1],
    bases: 1,
    states: [
      "wrong type",
      "unknown enum value",
      "value loading discards",
      "valid patches first",
      "group replaced by a scalar",
    ],
    constructed: [
      ...(["wrong type", "unknown enum value", "value loading discards"] as const).map((kind) => ({
        name: `${kind}, beside a valid field`,
        enters: [kind],
        build: (base: RefusalHistory): RefusalHistory => ({
          ...base,
          before: [],
          beside: opsWith({ "review.includeUncommitted": 0 }),
          invalid: invalidAt(kind),
        }),
      })),
      {
        name: "a group replaced by a scalar after valid patches",
        enters: ["wrong type", "valid patches first", "group replaced by a scalar"],
        build: (base: RefusalHistory): RefusalHistory => ({
          stored: storedWith({
            "appearance.theme": 0,
            "appearance.vimEnabled": 1,
            "ui.sidebarFlatMode": 0,
          }),
          before: [
            opsWith({ "appearance.powerModeEnabled": 0 }),
            opsWith({ "navigation.launchBehavior": 1 }),
          ],
          beside: base.beside,
          invalid: 0,
        }),
      },
    ],
  },
  resolve: resolveRefusal,
  reached: (plan) => [
    plan.kind,
    ...(plan.patches.length > 1 ? ["valid patches first"] : []),
    ...(plan.patches.some((patch) =>
      patch.some((entry) => entry.path.length === 1 && entry.value === true)
    )
      ? ["group replaced by a scalar"]
      : []),
  ],
  model: () => "BAD_REQUEST",
  driver: refusalDriver(serverWrite),
  check: (_plan, observations, code) => {
    const law = "writers refuse an invalid patch";
    const write = observed<Settled>(observations, "write");
    if (write === undefined || !("rejected" in write) || write.rejected !== code) {
      return violation(
        "write",
        `the call ${write === undefined ? "was not recorded" : "rejected" in write ? `rejected with ${write.rejected}` : "resolved"}, not with ${code}`,
        law
      );
    }
    return observed<{ unchanged: boolean }>(observations, "config.json")?.unchanged === true
      ? pass
      : violation("config.json", "config.json changed", law);
  },
  calibrations: [
    {
      name: "a writer that stores the normalized result without the check",
      law: "writers refuse an invalid patch",
      history: { constructed: "unknown enum value, beside a valid field" },
      driver: refusalDriver((config, patches) =>
        config.editConfig((current) => ({
          ...current,
          userPreferences: normalizeUserPreferences(
            patches.reduce<unknown>(
              (prefs, patch) => applyMergePatch(prefs, patch),
              current.userPreferences
            )
          ),
        }))
      ),
    },
  ],
});

// The words that say why a patch is refused: the patch, or the preferences it makes, is invalid
// (RegExp sources, read without case).
const REFUSAL_WORDS = ["\\binvalid\\b", "\\bpreferences?\\b|\\bpatch(es)?\\b"];

oracleProperty({
  id: "preference-writers-refusal-says-why",
  owns: ["src/node/config/userPreferencesPatch.ts#applyUserPreferencesPatches"],
  law: {
    statement:
      "For every valid stored preferences and every patch sequence whose merged result fails the strict UserPreferencesSchema, Config.updateUserPreferences rejects with an error whose message is not empty and says why: the preferences patch is invalid.",
    authority: `${REFUSAL_DECISION}: for every patch the writers refuse, the error is non-empty and names the cause the caller can act on. router.test.ts "the size refusal reaches the client with its message, so it is not retried" and "a structural mutation's refusal reaches the client with its message (#4476)"; workflowOrpcError.test.ts "preserves workflow bad-request messages".`,
    limits:
      "Only the words that say the preferences patch is invalid are read: which field broke the schema is not named, and the code is the refusal law's.",
  },
  histories: {
    arbitrary: refusalHistory,
    runs: 15,
    fixedSeeds: [1],
    bases: 1,
    states: ["wrong type", "unknown enum value", "value loading discards"],
    constructed: (["wrong type", "unknown enum value", "value loading discards"] as const).map(
      (kind) => ({
        name: `${kind}, beside a valid field`,
        enters: [kind],
        build: (base: RefusalHistory): RefusalHistory => ({
          ...base,
          before: [],
          beside: opsWith({ "review.includeUncommitted": 0 }),
          invalid: invalidAt(kind),
        }),
      })
    ),
  },
  resolve: resolveRefusal,
  reached: (plan) => [plan.kind],
  model: () => REFUSAL_WORDS,
  driver: refusalDriver(serverWrite),
  check: (_plan, observations, words) => {
    const law = "a refused patch says why";
    const write = observed<Settled>(observations, "write");
    if (write === undefined || !("rejected" in write))
      return violation(
        "write",
        `the call ${write === undefined ? "was not recorded" : "resolved"}`,
        law
      );
    const unnamed = words.filter((word) => !new RegExp(word, "i").test(write.message));
    return unnamed.length === 0
      ? pass
      : violation(
          "write",
          `the refusal's message ${JSON.stringify(write.message)} does not say why: no ${unnamed.join(", no ")}`,
          law
        );
  },
  calibrations: [
    {
      // The refusal userPreferencesPatch.ts throws, without its message.
      name: "a refusal without its message",
      law: "a refused patch says why",
      history: { constructed: "unknown enum value, beside a valid field" },
      driver: refusalDriver(() => Promise.reject(new ORPCError("BAD_REQUEST"))),
    },
    {
      name: "a refusal with an empty message",
      law: "a refused patch says why",
      history: { constructed: "wrong type, beside a valid field" },
      driver: refusalDriver(() => Promise.reject(new ORPCError("BAD_REQUEST", { message: "" }))),
    },
    {
      name: "a refusal with a generic message",
      law: "a refused patch says why",
      history: { constructed: "value loading discards, beside a valid field" },
      driver: refusalDriver(() => Promise.reject(new Error("Request failed"))),
    },
    {
      name: "a refusal that rejects with undefined",
      law: "a refused patch says why",
      history: { constructed: "unknown enum value, beside a valid field" },
      driver: refusalDriver(() => {
        // The wrong answer is a reason that is no Error, so it is planted through a deferred.
        const refusal = Promise.withResolvers<void>();
        refusal.reject(undefined);
        return refusal.promise;
      }),
    },
  ],
});
