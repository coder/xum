import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  applyToolPolicyToNames,
  boundToolPolicy,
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
// Overlapping patterns, anchored and not, as agent definitions write them.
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
];

const policyArb: fc.Arbitrary<ToolPolicy> = fc.array(
  fc.record({
    regex_match: fc.constantFrom(...PATTERNS),
    action: fc.constantFrom("enable" as const, "disable" as const, "require" as const),
  }),
  { maxLength: 7 }
);

const enabled = (policy: ToolPolicy | undefined) => applyToolPolicyToNames(TOOL_NAMES, policy);
const required = (policy: ToolPolicy | undefined) => {
  const patterns = buildRequiredToolPatterns(policy);
  return TOOL_NAMES.filter((name) => patterns.some((pattern) => pattern.test(name)));
};
const sorted = (names: string[]) => [...names].sort();

describe("boundToolPolicy", () => {
  test("enables exactly the tools both policies enable", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const bounded = enabled(boundToolPolicy(policy, bound));
        const both = enabled(policy).filter((name) => enabled(bound).includes(name));
        expect(sorted(bounded)).toEqual(sorted(both));
      }),
      { numRuns: 3000 }
    );
  });

  test("is the bound where the policy is wider, and the policy where it is narrower", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const bounded = sorted(enabled(boundToolPolicy(policy, bound)));
        const ofPolicy = enabled(policy);
        const ofBound = enabled(bound);
        if (ofBound.every((name) => ofPolicy.includes(name)))
          expect(bounded).toEqual(sorted(ofBound));
        if (ofPolicy.every((name) => ofBound.includes(name)))
          expect(bounded).toEqual(sorted(ofPolicy));
      }),
      { numRuns: 3000 }
    );
  });

  test("requires a tool only where the policy requires it and the bound enables it", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (policy, bound) => {
        const ofBound = enabled(bound);
        expect(sorted(required(boundToolPolicy(policy, bound)))).toEqual(
          sorted(required(policy).filter((name) => ofBound.includes(name)))
        );
      }),
      { numRuns: 3000 }
    );
  });

  test("a required tool the bound disables is neither offered nor required", () => {
    const policy: ToolPolicy = [
      { regex_match: ".*", action: "enable" },
      { regex_match: "^propose_plan$", action: "require" },
    ];
    const bound: ToolPolicy = [
      { regex_match: ".*", action: "enable" },
      { regex_match: "propose_plan", action: "disable" },
    ];
    const bounded = boundToolPolicy(policy, bound);
    expect(enabled(bounded)).not.toContain("propose_plan");
    expect(required(bounded)).toEqual([]);
  });

  test("a bound that disables nothing leaves the policy as it is", () => {
    const policy: ToolPolicy = [{ regex_match: "bash", action: "disable" }];
    expect(boundToolPolicy(policy, [{ regex_match: ".*", action: "enable" }])).toEqual(policy);
  });
});
