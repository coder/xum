import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  applyBoundedToolPolicyToNames,
  applyToolPolicyToNames,
  buildBoundedRequiredToolPatterns,
  buildRequiredToolPatterns,
  type ToolPolicy,
} from "./toolPolicy";

const TOOL_NAMES = [
  "bash",
  "bash_output",
  "file_read",
  "file_edit_replace_string",
  "task",
  "task_await",
  "propose_plan",
  "agent_report",
];
// Overlapping patterns, anchored and not, as agent definitions write them, plus the regex forms
// that break when two policies' sources are merged into one: a backreference and a named group.
const PATTERNS = [
  ".*",
  "bash",
  "bash_.*",
  "file_.*",
  "file_edit_.*",
  "task",
  "task_.*",
  "^propose_plan$",
  "agent_report",
  "(?:bash|task)",
  "(task)(?:_await|\\1?)",
  "(?<tool>bash)(?:_output)?",
];

const policyArb: fc.Arbitrary<ToolPolicy> = fc.array(
  fc.record({
    regex_match: fc.constantFrom(...PATTERNS),
    action: fc.constantFrom("enable" as const, "disable" as const, "require" as const),
  }),
  { maxLength: 7 }
);

const enabled = (policy: ToolPolicy | undefined) => applyToolPolicyToNames(TOOL_NAMES, policy);
const bounded = (policy: ToolPolicy | undefined, bound: ToolPolicy | undefined) =>
  applyBoundedToolPolicyToNames(TOOL_NAMES, policy, bound);
const sorted = (names: string[]) => [...names].sort();

describe("applyBoundedToolPolicyToNames", () => {
  test("enables exactly the tools both policies enable", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const both = enabled(policy).filter((name) => enabled(bound).includes(name));
        expect(sorted(bounded(policy, bound))).toEqual(sorted(both));
      }),
      { numRuns: 3000 }
    );
  });

  test("is the bound where the policy is wider, and the policy where it is narrower", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const policyNames = enabled(policy);
        const boundNames = enabled(bound);
        if (boundNames.every((name) => policyNames.includes(name)))
          expect(sorted(bounded(policy, bound))).toEqual(sorted(boundNames));
        if (policyNames.every((name) => boundNames.includes(name)))
          expect(sorted(bounded(policy, bound))).toEqual(sorted(policyNames));
      }),
      { numRuns: 3000 }
    );
  });

  test("no bound leaves the policy as it is", () => {
    fc.assert(
      fc.property(policyArb, (policy) => {
        expect(bounded(policy, undefined)).toEqual(enabled(policy));
      }),
      { numRuns: 1000 }
    );
  });

  // The verifier's bound (PR #8763): on its own it enables only file_edit_*. Merged into one regex,
  // its `\\1` would refer to `(ba)` and enable bash.
  test("a backreference in the bound keeps its own meaning: an allow-all policy gains no bash", () => {
    const bound: ToolPolicy = [
      { regex_match: ".*", action: "disable" },
      { regex_match: "(ba)", action: "enable" },
      { regex_match: "ba\\1sh", action: "enable" },
      { regex_match: "file_edit_.*", action: "enable" },
    ];
    expect(bounded([{ regex_match: ".*", action: "enable" }], bound)).toEqual([
      "file_edit_replace_string",
    ]);
  });

  test("two bound rules that share a named group apply without throwing", () => {
    const bound: ToolPolicy = [
      { regex_match: ".*", action: "disable" },
      { regex_match: "(?<tool>file_read)", action: "enable" },
      { regex_match: "(?<tool>task)", action: "enable" },
    ];
    expect(sorted(bounded(undefined, bound))).toEqual(["file_read", "task"]);
  });

  test("a bound with a rule that does not compile enables no tool, and nothing throws", () => {
    const bound: ToolPolicy = [{ regex_match: "(", action: "disable" }];
    expect(bounded(undefined, bound)).toEqual([]);
    const policy: ToolPolicy = [{ regex_match: "agent_report", action: "require" }];
    expect(buildBoundedRequiredToolPatterns(policy, bound, TOOL_NAMES)).toEqual([]);
  });
});

describe("buildBoundedRequiredToolPatterns", () => {
  test("keeps exactly the policy's require patterns that name a tool both policies enable", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const callable = bounded(policy, bound);
        const kept = buildBoundedRequiredToolPatterns(policy, bound, TOOL_NAMES).map(String);
        for (const pattern of buildRequiredToolPatterns(policy))
          expect(kept.includes(String(pattern))).toBe(callable.some((name) => pattern.test(name)));
      }),
      { numRuns: 3000 }
    );
  });

  test("a required tool the bound disables is neither offered nor required", () => {
    const policy: ToolPolicy = [{ regex_match: "agent_report", action: "require" }];
    const bound: ToolPolicy = [{ regex_match: "agent_report", action: "disable" }];
    expect(bounded(policy, bound)).not.toContain("agent_report");
    expect(buildBoundedRequiredToolPatterns(policy, bound, TOOL_NAMES)).toEqual([]);
  });

  test("without a bound it is buildRequiredToolPatterns", () => {
    fc.assert(
      fc.property(policyArb, (policy) => {
        expect(buildBoundedRequiredToolPatterns(policy, undefined, TOOL_NAMES).map(String)).toEqual(
          buildRequiredToolPatterns(policy).map(String)
        );
      }),
      { numRuns: 1000 }
    );
  });
});
