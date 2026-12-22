import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { ChatUsageDisplay } from "@/common/utils/tokens/usageAggregator";
import { readModelOnlyToolNotifications } from "@/common/utils/tools/internalToolResultFields";
import { getToolsForModel } from "@/common/utils/tools/tools";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { WorkBudget, type WorkBudgetToolContext } from "@/node/services/workBudget";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { nodeClock } from "@/node/utils/hostClock";
import { createTestToolConfig, getTestDeps, TestTempDir } from "./testHelpers";

const MODEL_CALL = { toolCallId: "call-1", messages: [], context: {} };
const BRIDGED_CALL = {
  toolCallId: "xumtool-1",
  messages: [],
  context: bridgedCallContext({
    bashCall: { messageId: "message-1", toolCallId: "bash-1" },
    started: () => Promise.resolve(),
  }),
};

function costing(usd: number): ChatUsageDisplay {
  return {
    input: { tokens: 1, cost_usd: usd },
    output: { tokens: 0 },
    cached: { tokens: 0 },
    cacheCreate: { tokens: 0 },
    reasoning: { tokens: 0 },
  };
}

describe("set_budget and its status line", () => {
  let dir: TestTempDir;
  let budget: WorkBudget;
  let spentUsd: number;
  let waitedMs: number;

  beforeEach(() => {
    waitedMs = 0;
    dir = new TestTempDir("set-budget");
    spentUsd = 0;
    budget = new WorkBudget({
      workspaceId: getTestDeps().workspaceId,
      workspaceSessionDir: dir.path,
      files: nodeSessionFiles,
      usage: {
        getSessionUsage: () =>
          Promise.resolve({ byModel: { model: costing(spentUsd) }, version: 1 as const }),
        getOpenSubagentUsage: () => Promise.resolve({ children: {} }),
      },
      clock: { ...nodeClock, nowMs: () => nodeClock.nowMs() + waitedMs },
    });
  });

  afterEach(() => dir[Symbol.dispose]());

  /** The turn's tools; `turn` null is a turn with the experiment off. */
  async function turnTools(turn: Partial<Omit<WorkBudgetToolContext, "budget">> | null = {}) {
    const { workspaceId, initStateManager } = getTestDeps();
    const tools = await getToolsForModel(
      "noop:model",
      {
        ...createTestToolConfig(dir.path),
        backgroundProcessManager: new BackgroundProcessManager(dir.path),
        ...(turn != null
          ? { workBudget: { budget, startedByUser: true, modelPriced: true, ...turn } }
          : {}),
      },
      workspaceId,
      initStateManager
    );
    const call = (name: string, input: unknown, options: unknown = MODEL_CALL) => {
      const execute = tools[name]?.execute as
        | ((input: unknown, options: unknown) => Promise<unknown>)
        | undefined;
      if (execute == null) throw new Error(`${name} is not in the turn's tools`);
      return execute(input, options);
    };
    return { tools, call };
  }

  const lines = (result: unknown) => readModelOnlyToolNotifications(result) ?? [];

  test("tool results show what is left once a budget is set, and again only when it changed", async () => {
    const { call } = await turnTools();
    expect(lines(await call("todo_read", {}))).toEqual([]);

    const set = await call("set_budget", { usd: 5 });
    expect(set).toMatchObject({ success: true });
    expect(lines(set)).toHaveLength(1);
    expect(lines(await call("todo_read", {}))).toEqual([]);

    spentUsd = 2;
    const [line, ...others] = lines(await call("todo_read", {}));
    expect(others).toEqual([]);
    expect(line).toContain("$3.00 of $5.00");
    // No time limit was set, so none shows.
    expect(line).not.toContain("min left");
  });

  test("a long wait that costs nothing shows on a dollar budget", async () => {
    const { call } = await turnTools();
    await call("set_budget", { usd: 5 });
    waitedMs = 12 * 60_000;
    const [line] = lines(await call("todo_read", {}));
    expect(line).toContain("$5.00 of $5.00");
    expect(line).toContain("12 min");
  });

  // The CLI prints a bridged call's result on the command's stdout: a line there would be spent
  // on the command's output, and the engine would drop it from the bash result.
  test("a call bridged through xum tool carries no line, and the bash result around it does", async () => {
    const { call } = await turnTools();
    const set = await call("set_budget", { minutes: 30 }, BRIDGED_CALL);
    expect(set).toMatchObject({ success: true });
    expect(lines(set)).toEqual([]);
    expect(lines(await call("todo_read", {}, BRIDGED_CALL))).toEqual([]);

    const bash = await call("bash", {
      script: "true",
      timeout_secs: 10,
      run_in_background: false,
      display_name: "Do nothing",
    });
    expect(lines(bash)).toHaveLength(1);
  });

  test.each([
    { turn: { startedByUser: false }, input: { usd: 5, minutes: 60 }, code: "not_user_turn" },
    { turn: { startedByUser: false }, input: { minutes: 60 }, code: "not_user_turn" },
    { turn: { modelPriced: false }, input: { usd: 5, minutes: 60 }, code: "spend_not_measurable" },
  ])("refuses with $code and keeps the current budget", async ({ turn, input, code }) => {
    await budget.set({ usd: 1, minutes: null });
    const { call } = await turnTools(turn);
    expect(await call("set_budget", input)).toMatchObject({ success: false, code });
    expect(await budget.status()).toMatchObject({ limitUsd: 1, limitMinutes: null });
  });

  test("an unpriced model can still take a time limit", async () => {
    const { call } = await turnTools({ modelPriced: false });
    expect(await call("set_budget", { minutes: 60 })).toMatchObject({ success: true });
    expect(await budget.status()).toMatchObject({ limitUsd: null, limitMinutes: 60 });
  });

  test("with the experiment off there is no tool, and a stored budget shows no line", async () => {
    await budget.set({ usd: 5, minutes: 60 });
    const { tools, call } = await turnTools(null);
    expect(tools.set_budget).toBeUndefined();
    expect(lines(await call("todo_read", {}))).toEqual([]);
  });
});
