/**
 * The work budget's status line in a running turn: the real AI SDK stream, StreamManager,
 * SessionUsageService and tools, with only the model scripted.
 */
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import * as aiSdk from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { Ok } from "@/common/types/result";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import { getTotalCost } from "@/common/utils/tokens/usageAggregator";
import { getToolsForModel } from "@/common/utils/tools/tools";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { nodeClock } from "@/node/utils/hostClock";
import { SessionUsageService } from "./sessionUsageService";
import {
  historyConfig,
  historyService,
  installStreamManagerTestHistory,
  PREPARED_FALLBACK_MODEL,
  runTurnForTests,
} from "./streamManager.suite.testHarness";
import { createStreamManagerForTests, fakeStreamText } from "./streamManager.testHarness";
import { createTestToolConfig, getTestDeps } from "./tools/testHelpers";
import { WorkBudget } from "./workBudget";

installStreamManagerTestHistory();

const MODEL = KNOWN_MODELS.SONNET.id;
const LIMIT_USD = 50;

interface Step {
  /** The tool the step calls; without one the step ends the turn. */
  tool?: { name: "set_budget" | "todo_read"; input: unknown };
  refuses?: boolean;
  input: number;
  cacheWrite: number;
}

const SET_BUDGET = { name: "set_budget", input: { usd: LIMIT_USD } } as const;
const READ_TODOS = { name: "todo_read", input: {} } as const;

function costOf(step: Step, model = MODEL): number {
  const usage = createDisplayUsage(
    { inputTokens: step.input + step.cacheWrite, outputTokens: 100, totalTokens: undefined },
    model,
    { anthropic: { cacheCreationInputTokens: step.cacheWrite } }
  );
  const cost = getTotalCost(usage);
  if (!cost) throw new Error(`expected ${model} to have prices`);
  return cost;
}

function streamParts(step: Step, id: string): LanguageModelV4StreamPart[] {
  const usage: LanguageModelV4Usage = {
    inputTokens: {
      total: step.input + step.cacheWrite,
      noCache: step.input,
      cacheRead: 0,
      cacheWrite: step.cacheWrite,
    },
    outputTokens: { total: 100, text: 100, reasoning: 0 },
  };
  if (step.refuses) {
    const finishReason = { unified: "content-filter", raw: "refusal" } as const;
    return [{ type: "finish", usage, finishReason }];
  }
  if (step.tool) {
    const { name, input } = step.tool;
    return [
      { type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) },
      { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool_use" } },
    ];
  }
  return [
    { type: "text-start", id },
    { type: "text-delta", id, delta: "done" },
    { type: "text-end", id },
    { type: "finish", usage, finishReason: { unified: "stop", raw: "end_turn" } },
  ];
}

/** Dollars left in each tool result's budget line, as the model's request carries them. */
function dollarsLeft(prompt: unknown): number[] {
  return [...JSON.stringify(prompt).matchAll(/Budget: \$([\d.]+) of/g)].map((m) => Number(m[1]));
}

async function budgetedTurn(workspaceId: string) {
  /** Resolves, for each finished step, once the ledger has it. */
  const recorded: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const recordedStep = (index: number) => (recorded[index] ??= Promise.withResolvers<void>());
  let recordedCount = 0;
  const usage = new SessionUsageService(historyConfig, historyService);
  const recordInFlightUsage = usage.recordInFlightUsage.bind(usage);
  usage.recordInFlightUsage = async (...args) => {
    await recordInFlightUsage(...args);
    recordedStep(recordedCount++).resolve();
  };

  const workspaceSessionDir = path.join(historyConfig.sessionsDir, workspaceId);
  const createBudget = () =>
    new WorkBudget({
      workspaceId,
      workspaceSessionDir,
      files: nodeSessionFiles,
      usage,
      clock: nodeClock,
    });
  const budget = createBudget();
  const allTools = await getToolsForModel(
    "noop:model",
    {
      ...createTestToolConfig(historyConfig.sessionsDir, {
        workspaceId,
        sessionsDir: workspaceSessionDir,
      }),
      workBudget: {
        budget,
        enforced: false,
        startedByUser: true,
        modelPriced: true,
        outputUsdPerToken: null,
      },
    },
    workspaceId,
    getTestDeps().initStateManager
  );
  const tools = { set_budget: allTools.set_budget, todo_read: allTools.todo_read };

  /** The dollars left that each model request showed, in request order. */
  const shown: number[][] = [];
  const model = (steps: Step[], beforeStep?: (index: number) => Promise<void>) => {
    let next = 0;
    return new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const index = next++;
        shown.push(dollarsLeft(prompt));
        await beforeStep?.(index);
        const parts = streamParts(steps[index], `call-${index}`);
        return { stream: aiSdk.simulateReadableStream({ chunks: parts }) };
      },
    });
  };
  const streamManager = createStreamManagerForTests(historyService, {
    sessionUsageService: usage,
    streamText: fakeStreamText((options) => aiSdk.streamText(options)),
  });
  return { streamManager, budget, createBudget, recordedStep, tools, shown, model };
}

describe("StreamManager - work budget", () => {
  test("a tool result counts its own step, and no step is counted twice", async () => {
    const workspaceId = "work-budget-turn";
    const turn = await budgetedTurn(workspaceId);
    const steps: Step[] = [
      { tool: SET_BUDGET, input: 1_000, cacheWrite: 900_000 },
      { tool: READ_TODOS, input: 2_000, cacheWrite: 300_000 },
      { tool: READ_TODOS, input: 3_000, cacheWrite: 500_000 },
      { input: 4_000, cacheWrite: 100_000 },
    ];
    const costs = steps.map((step) => costOf(step));

    // What a reader outside the tool loop sees while the next model call still runs.
    const spentBetweenSteps: Array<number | null | undefined> = [];
    const model = turn.model(steps, async (index) => {
      if (index === 0) return;
      await turn.recordedStep(index - 1).promise;
      spentBetweenSteps.push((await turn.budget.status())?.spentUsd);
    });
    const { completion } = await runTurnForTests(turn.streamManager, {
      workspaceId,
      model,
      modelString: MODEL,
      tools: turn.tools,
      stepCosts: turn.budget,
    });
    expect(completion.status).toBe("completed");

    // The step that set the budget is part of its baseline, not of its spend.
    const left = (spentUsd: number) => Number((LIMIT_USD - spentUsd).toFixed(2));
    expect(turn.shown.at(-1)).toEqual([left(0), left(costs[1]), left(costs[1] + costs[2])]);

    const between = [0, costs[1], costs[1] + costs[2]];
    expect(spentBetweenSteps).toHaveLength(between.length);
    between.forEach((usd, index) => expect(spentBetweenSteps[index]).toBeCloseTo(usd, 8));

    const total = costs[1] + costs[2] + costs[3];
    expect((await turn.budget.status())?.spentUsd).toBeCloseTo(total, 8);
    expect((await turn.createBudget().status())?.spentUsd).toBeCloseTo(total, 8);
  });

  test("after a refusal, the fallback's step is priced as the fallback model", async () => {
    const workspaceId = "work-budget-fallback";
    const turn = await budgetedTurn(workspaceId);
    await turn.budget.set({ usd: LIMIT_USD, minutes: null });
    const refused: Step = { refuses: true, input: 200_000, cacheWrite: 0 };
    const answered: Step = { tool: READ_TODOS, input: 150_000, cacheWrite: 0 };

    const { completion } = await runTurnForTests(turn.streamManager, {
      workspaceId,
      model: turn.model([refused]),
      modelString: MODEL,
      tools: turn.tools,
      stepCosts: turn.budget,
      modelFallback: {
        chain: [PREPARED_FALLBACK_MODEL],
        prepare: (modelString) =>
          Promise.resolve(
            Ok({
              model: turn.model([answered, { input: 1_000, cacheWrite: 0 }]),
              modelString,
              messages: [{ role: "user" as const, content: "hello" }],
              system: undefined,
              tools: turn.tools,
            })
          ),
      },
    });
    expect(completion.status).toBe("completed");

    const spentUsd = costOf(refused) + costOf(answered, PREPARED_FALLBACK_MODEL);
    expect(turn.shown.at(-1)).toEqual([Number((LIMIT_USD - spentUsd).toFixed(2))]);
  });
});
