import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { ChatUsageDisplay } from "@/common/utils/tokens/usageAggregator";
import type { Config } from "@/node/config";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { SessionUsageService } from "@/node/services/sessionUsageService";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { nodeClock } from "@/node/utils/hostClock";
import { WorkBudget } from "./workBudget";

const WORKSPACE_ID = "budgeted";
const MODEL = "claude-sonnet-4-20250514";
const START_MS = 1_000_000;
const MINUTE_MS = 60_000;

function costing(usd: number): ChatUsageDisplay {
  return {
    input: { tokens: 1, cost_usd: usd },
    output: { tokens: 0 },
    cached: { tokens: 0 },
    cacheCreate: { tokens: 0 },
    reasoning: { tokens: 0 },
  };
}

describe("WorkBudget", () => {
  let config: Config;
  let usage: SessionUsageService;
  let cleanup: () => Promise<void>;
  let nowMs: number;

  beforeEach(async () => {
    const history = await createTestHistoryService();
    ({ config, cleanup } = history);
    usage = new SessionUsageService(config, history.historyService);
    nowMs = START_MS;
  });

  afterEach(() => cleanup());

  const budgetFile = () => path.join(config.sessionsDir, WORKSPACE_ID, "work-budget.json");

  /** A new instance on the same disk, as each turn (and a restart) builds one. */
  const workBudget = () =>
    new WorkBudget({
      workspaceId: WORKSPACE_ID,
      workspaceSessionDir: path.join(config.sessionsDir, WORKSPACE_ID),
      files: nodeSessionFiles,
      usage,
      clock: { ...nodeClock, nowMs: () => nowMs },
    });

  const spend = (usd: number, workspaceId = WORKSPACE_ID) =>
    usage.recordUsage(workspaceId, MODEL, costing(usd));

  const level = async () => (await workBudget().status())?.level;

  async function addWorkspace(id: string, parentWorkspaceId?: string): Promise<void> {
    const projectPath = "/tmp/mux-work-budget-test-project";
    await config.addWorkspace(projectPath, {
      id,
      name: id,
      projectName: "test-project",
      projectPath,
      runtimeConfig: { type: "local" },
      parentWorkspaceId,
    });
  }

  test("counts only what was spent since it was set, in any later instance", async () => {
    await spend(2);
    await workBudget().set({ usd: 5, minutes: null });
    expect((await workBudget().status())?.spentUsd).toBe(0);

    await spend(1.5);
    expect((await workBudget().status())?.spentUsd).toBeCloseTo(1.5, 10);

    // A replacement starts over: the $3.50 spent so far is its baseline.
    await workBudget().set({ usd: 4, minutes: null });
    await spend(0.5);
    const status = await workBudget().status();
    expect(status?.limitUsd).toBe(4);
    expect(status?.spentUsd).toBeCloseTo(0.5, 10);
  });

  test("includes the running stream and open sub-agents", async () => {
    await addWorkspace(WORKSPACE_ID);
    await addWorkspace("child", WORKSPACE_ID);
    await spend(1, "child");
    await workBudget().set({ usd: 10, minutes: null });

    await usage.recordInFlightUsage(WORKSPACE_ID, "stream", "message", MODEL, costing(0.25));
    await spend(2, "child");

    expect((await workBudget().status())?.spentUsd).toBeCloseTo(2.25, 10);
  });

  // The SDK can run a step's tools before the step ahead of it is in the ledger.
  test("counts every step the ledger does not have yet, each until it is recorded", async () => {
    const budget = workBudget();
    await budget.set({ usd: 10, minutes: null });
    const spentUsd = async () => (await budget.status())?.spentUsd;

    budget.modelCallEnded(1);
    budget.modelCallEnded(2);
    expect(await spentUsd()).toBeCloseTo(3, 10);

    await spend(1);
    budget.stepRecorded();
    expect(await spentUsd()).toBeCloseTo(3, 10);

    // A retry drops the attempt's unfinished step: no finish-step will ever record it.
    budget.attemptStarted();
    expect(await spentUsd()).toBeCloseTo(1, 10);
  });

  test("a step that enters the ledger while the spend is read counts once", async () => {
    const budget = workBudget();
    await budget.set({ usd: 10, minutes: null });
    budget.modelCallEnded(2);

    const getOpenSubagentUsage = usage.getOpenSubagentUsage.bind(usage);
    spyOn(usage, "getOpenSubagentUsage").mockImplementationOnce(async (workspaceId) => {
      await spend(2);
      budget.stepRecorded();
      return getOpenSubagentUsage(workspaceId);
    });
    expect((await budget.status())?.spentUsd).toBeCloseTo(2, 10);
  });

  test("never reports negative spend when the ledger is reset", async () => {
    await spend(3);
    await workBudget().set({ usd: 5, minutes: null });
    await usage.resetSessionUsage(WORKSPACE_ID);
    expect((await workBudget().status())?.spentUsd).toBe(0);
  });

  test.each([
    { minutesPassed: 0, expected: "ok" },
    { minutesPassed: 6.9, expected: "ok" },
    { minutesPassed: 7, expected: "low" },
    { minutesPassed: 9.9, expected: "low" },
    { minutesPassed: 10, expected: "used_up" },
    { minutesPassed: 500, expected: "used_up" },
  ] as const)(
    "is $expected after $minutesPassed of 10 minutes",
    async ({ minutesPassed, expected }) => {
      await workBudget().set({ usd: null, minutes: 10 });
      nowMs += minutesPassed * MINUTE_MS;
      expect(await level()).toBe(expected);
    }
  );

  test("with both limits, the one with the smaller share left decides", async () => {
    await workBudget().set({ usd: 10, minutes: 10 });
    await spend(8);
    expect(await level()).toBe("low");
    nowMs += 10 * MINUTE_MS;
    expect(await level()).toBe("used_up");
  });

  test("a limit that was not set never limits the work", async () => {
    await workBudget().set({ usd: null, minutes: 10 });
    await spend(1_000);
    expect(await workBudget().status()).toMatchObject({ level: "ok", limitUsd: null });

    await workBudget().set({ usd: 10, minutes: null });
    nowMs += 10_000 * MINUTE_MS;
    expect(await workBudget().status()).toMatchObject({ level: "ok", limitMinutes: null });
  });

  test("a damaged file reads as no budget, and a new budget replaces it", async () => {
    await fs.mkdir(path.dirname(budgetFile()), { recursive: true });
    const noLimit = {
      version: 1,
      limitUsd: null,
      deadlineMs: null,
      startedAtMs: START_MS,
      baselineUsd: 0,
    };
    for (const content of ["{", "null", JSON.stringify(noLimit)]) {
      await fs.writeFile(budgetFile(), content);
      expect(await workBudget().status()).toBeNull();
    }
    await workBudget().set({ usd: 5, minutes: null });
    expect(await level()).toBe("ok");
  });

  test("a record written before budgets could be enforced still loads", async () => {
    await fs.mkdir(path.dirname(budgetFile()), { recursive: true });
    const record = {
      version: 1,
      limitUsd: 5,
      startedAtMs: START_MS,
      deadlineMs: null,
      baselineUsd: 0,
    };
    await fs.writeFile(budgetFile(), JSON.stringify(record));
    await spend(2);
    expect(await workBudget().status()).toMatchObject({ spentUsd: 2, limitUsd: 5 });
    expect(await workBudget().isEnforced()).toBe(false);
  });

  // `xum run` sends an approved plan as a user message; its --budget still holds.
  test("a user message does not end a used-up budget that the run enforces", async () => {
    await workBudget().set({ usd: 5, minutes: null, enforced: true });
    await spend(5);
    await workBudget().endIfUsedUp(nowMs + MINUTE_MS);
    expect(await level()).toBe("used_up");
    expect(await workBudget().isEnforced()).toBe(true);
  });

  test("a later user message ends a used-up budget; the message that set it does not", async () => {
    const setByMessageAtMs = nowMs;
    nowMs += 1_000;
    await workBudget().set({ usd: 5, minutes: null });
    const laterMessageAtMs = nowMs + MINUTE_MS;

    await workBudget().endIfUsedUp(laterMessageAtMs);
    expect(await level()).toBe("ok");

    await spend(5);
    await workBudget().endIfUsedUp(setByMessageAtMs);
    expect(await level()).toBe("used_up");

    await workBudget().endIfUsedUp(laterMessageAtMs);
    expect(await workBudget().status()).toBeNull();
  });
});
