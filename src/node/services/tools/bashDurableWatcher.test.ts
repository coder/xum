import { describe, expect, test } from "bun:test";

import type { RuntimeLocation, Runtime } from "@/node/runtime/Runtime";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { WatcherArmInput } from "@/node/services/watchers/watcherReconciler";
import type { WatcherRecord } from "@/node/services/watchers/watcherStore";

import { armDurableWatcher, type ArmDurableWatcherInput } from "./bashDurableWatcher";

const INPUT: ArmDurableWatcherInput = {
  name: "ci",
  script: "echo hi",
  timeoutSecs: undefined,
  monitor: { filter: "FAIL", durable: {} },
  approval: "not-asked",
};

function configFor(location: RuntimeLocation, subAgent = false) {
  const armed: WatcherArmInput[] = [];
  const runtime: Pick<Runtime, "location"> = { location };
  const config = {
    cwd: "/repo",
    workspaceId: "ws-1",
    runtime,
    ...(subAgent ? { enableAgentReport: true } : {}),
    watchers: {
      arm: (_workspaceId: string, input: WatcherArmInput) => {
        armed.push(input);
        return Promise.resolve({
          name: input.name,
          spec: { ...input.spec, scriptFile: "x.sh", createdAt: "2026-12-01T00:00:00.000Z" },
          status: {
            state: "active",
            generation: 1,
            nextRunAt: "2026-12-01T00:00:00.000Z",
            failures: 0,
            wakeTimes: [],
            wakes: 0,
          },
        } satisfies WatcherRecord);
      },
    },
  } as unknown as ToolConfiguration;
  return { config, armed };
}

describe("armDurableWatcher", () => {
  test.each([
    ["devcontainer", false],
    ["remote", false],
    ["local", true],
  ] as const)("on a %s runtime it arms: %p", async (location, arms) => {
    const { config, armed } = configFor(location);
    const result = await armDurableWatcher(config, INPUT);

    expect(result.success).toBe(arms);
    expect(armed).toHaveLength(arms ? 1 : 0);
  });

  test("a sub-agent workspace cannot arm one", async () => {
    const { config, armed } = configFor("local", true);
    const result = await armDurableWatcher(config, INPUT);

    expect(result.success).toBe(false);
    expect(armed).toEqual([]);
  });
});
