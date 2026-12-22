import * as fs from "node:fs/promises";
import * as path from "node:path";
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
    budget = nextTurnsBudget();
  });

  afterEach(() => dir[Symbol.dispose]());

  /** The workspace's budget as a later turn reads it: each turn has its own instance. */
  function nextTurnsBudget(): WorkBudget {
    return new WorkBudget({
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
  }

  /** The tools of one attempt of a turn; `turn` null is a turn with the experiment off. */
  async function turnTools(turn: Partial<WorkBudgetToolContext> | null = {}) {
    const { workspaceId, initStateManager } = getTestDeps();
    const tools = await getToolsForModel(
      "noop:model",
      {
        ...createTestToolConfig(dir.path),
        backgroundProcessManager: new BackgroundProcessManager(dir.path),
        ...(turn != null
          ? {
              workBudget: {
                budget,
                startedByUser: true,
                modelPriced: true,
                outputUsdPerToken: null,
                ...turn,
              },
            }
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

  const notes = (result: unknown) => readModelOnlyToolNotifications(result) ?? [];
  const lines = (result: unknown) => notes(result).filter((note) => note.startsWith("Budget:"));
  const guidance = (result: unknown) => notes(result).filter((note) => !note.startsWith("Budget:"));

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

  test("each turn's first line, and no later one, comes with the pacing guidance", async () => {
    const setting = await turnTools();
    const set = await setting.call("set_budget", { usd: 5 });
    expect(guidance(set)).toHaveLength(1);
    spentUsd = 1;
    const later = await setting.call("todo_read", {});
    expect([lines(later).length, guidance(later).length]).toEqual([1, 0]);

    // The next turn's agent did not set the budget, or no longer has the turn that did.
    const nextTurn = { budget: nextTurnsBudget(), startedByUser: false };
    const next = await turnTools(nextTurn);
    const first = await next.call("todo_read", {});
    expect(lines(first)).toHaveLength(1);
    expect(guidance(first)).toEqual(guidance(set));

    // A refusal fallback goes on with the same turn, whose results it still reads.
    const fallback = await turnTools(nextTurn);
    spentUsd = 2;
    const afterFallback = await fallback.call("todo_read", {});
    expect([lines(afterFallback).length, guidance(afterFallback).length]).toEqual([1, 0]);
  });

  test("the guidance for an enforced budget says more", async () => {
    await budget.set({ usd: 5, minutes: null });
    const [advisory] = guidance(await (await turnTools()).call("todo_read", {}));
    budget = nextTurnsBudget();
    await budget.set({ usd: 5, minutes: null, enforced: true });
    const [enforced] = guidance(await (await turnTools()).call("todo_read", {}));
    expect(enforced).toStartWith(advisory);
    expect(enforced.length).toBeGreaterThan(advisory.length);
  });

  test("the line says how much output the dollars left buy at the model's price", async () => {
    await budget.set({ usd: 1.2, minutes: null });
    spentUsd = 0.7;
    const outputTokens = async (outputUsdPerToken: number | null) => {
      const { call } = await turnTools({ outputUsdPerToken });
      const [line] = lines(await call("todo_read", {}));
      expect(line).toContain("of $1.20");
      return /([\d,]+) output tokens/.exec(line)?.[1];
    };
    expect(await outputTokens(20 / 1_000_000)).toBe("25,000");
    // 33,333 to two significant digits.
    expect(await outputTokens(15 / 1_000_000)).toBe("33,000");
    expect(await outputTokens(null)).toBeUndefined();
    spentUsd = 1.2;
    expect(await outputTokens(20 / 1_000_000)).toBeUndefined();
  });

  test.each([
    { limit: "dollar", input: { usd: 5 } },
    { limit: "time", input: { minutes: 60 } },
  ])(
    "refuses a $limit limit while the run enforces its budget, and changes nothing",
    async ({ input }) => {
      await budget.set({ usd: 1, minutes: null, enforced: true });
      const stored = () => fs.readFile(path.join(dir.path, "work-budget.json"), "utf-8");
      const before = await stored();
      const { call } = await turnTools();
      expect(await call("set_budget", input)).toMatchObject({
        success: false,
        code: "budget_enforced",
      });
      expect(await stored()).toBe(before);
    }
  );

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
