import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";

import { AGENT_RESOURCE_LIMITS_RANGE } from "@/common/config/schemas/agentResourceLimits";
import { DEFAULT_ALLOWED_HOSTS } from "@/common/constants/agentSandbox";
import { EXPERIMENTS } from "@/common/constants/experiments";
import { SUB_EXPERIMENT_PARENTS } from "./settingsRegistry";

// The iOS app cannot import these tables, so ios/Xum/Kit keeps copies for its Settings pages; a
// stale copy hides a new experiment, nests one wrongly, or describes the wrong sandbox defaults.
function swiftSource(file: string): string {
  return readFileSync(path.join(process.cwd(), "ios", "Xum", "Kit", file), "utf8");
}
const swift = swiftSource("ExperimentSettings.swift");

describe("iOS Settings mirrors", () => {
  test("definitions match EXPERIMENTS in order", () => {
    const ios = [
      ...swift.matchAll(
        /Definition\(id: "([^"]+)", name: "([^"]+)", showInSettings: (true|false),\s*description: "((?:[^"\\]|\\.)*)"\)/g
      ),
    ].map((m) => ({ id: m[1], name: m[2], showInSettings: m[3] === "true", description: m[4] }));
    expect(ios).toEqual(
      Object.values(EXPERIMENTS).map((e) => ({
        id: e.id,
        name: e.name,
        showInSettings: e.showInSettings !== false,
        description: e.description,
      }))
    );
  });

  test("sub-experiment parents match SUB_EXPERIMENT_PARENTS", () => {
    const block = /static let parents: \[String: String\] = \[([\s\S]*?)\n {4}\]/.exec(swift)?.[1];
    expect(block).toBeDefined();
    const pairs = [...(block ?? "").matchAll(/"([^"]+)": "([^"]+)"/g)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(pairs)).toEqual(SUB_EXPERIMENT_PARENTS);
  });

  test("sandbox defaults match DEFAULT_ALLOWED_HOSTS and AGENT_RESOURCE_LIMITS_RANGE", () => {
    const sandbox = swiftSource("SandboxSettings.swift");
    const hosts = /static let defaultAllowedHosts = \[([\s\S]*?)\]/.exec(sandbox)?.[1] ?? "";
    expect([...hosts.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(DEFAULT_ALLOWED_HOSTS);
    const ranges = Object.fromEntries(
      [
        ...sandbox.matchAll(
          /field: "(\w+)", label: "[^"]+", unit: "[^"]+", range: ([\d.]+)\.\.\.([\d.]+)/g
        ),
      ].map((m) => [m[1], { min: Number(m[2]), max: Number(m[3]) }])
    );
    expect(ranges).toEqual(AGENT_RESOURCE_LIMITS_RANGE);
  });
});
