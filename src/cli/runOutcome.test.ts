import { describe, expect, test } from "bun:test";
import type { GoalRecordV1 } from "@/common/types/goal";
import type { ChatUsageDisplay } from "@/common/utils/tokens/usageAggregator";
import { goalStoppedIncomplete, runCompleteEvent } from "./runOutcome";

function goal(status: GoalRecordV1["status"]): GoalRecordV1 {
  const record: Partial<GoalRecordV1> = { status, goalId: "g1", costCents: 3, turnsUsed: 2 };
  return record as GoalRecordV1;
}

describe("goalStoppedIncomplete", () => {
  test.each([
    { kind: "a run without a goal", drives: false, error: null, record: null, stopped: false },
    {
      kind: "a completed goal",
      drives: true,
      error: null,
      record: goal("complete"),
      stopped: false,
    },
    {
      kind: "a goal left active",
      drives: true,
      error: null,
      record: goal("active"),
      stopped: true,
    },
    { kind: "a goal without a record", drives: true, error: null, record: null, stopped: true },
    {
      kind: "a completed goal whose driver failed",
      drives: true,
      error: new Error("driver"),
      record: goal("complete"),
      stopped: true,
    },
  ])("$kind: stopped $stopped", (row) => {
    expect(goalStoppedIncomplete(row.drives, row.error, row.record)).toBe(row.stopped);
  });
});

describe("runCompleteEvent", () => {
  const base = {
    totalUsage: undefined,
    totalCost: undefined,
    finalGoalRecord: null,
    goalStopReason: null,
  };

  test("carries the run's structured result only when the run has one", () => {
    expect(runCompleteEvent({ ...base, structuredResult: { answer: "yes" } })).toMatchObject({
      result: { answer: "yes" },
    });
    expect(runCompleteEvent({ ...base, structuredResult: undefined })).not.toHaveProperty("result");
  });

  test("a run without usage, cost or goal reports each as null", () => {
    expect(runCompleteEvent({ ...base, structuredResult: undefined })).toMatchObject({
      usage: null,
      cost_usd: null,
      goal: null,
    });
  });

  test("a run with usage and a goal reports their totals", () => {
    const tokens = (n: number) => ({ tokens: n, cost_usd: undefined });
    const usage: Partial<ChatUsageDisplay> = {
      input: tokens(10),
      output: tokens(5),
      cached: tokens(3),
      cacheCreate: tokens(2),
      reasoning: tokens(1),
    };
    const event = runCompleteEvent({
      ...base,
      totalUsage: usage as ChatUsageDisplay,
      totalCost: 0.5,
      finalGoalRecord: goal("complete"),
      goalStopReason: "done",
      structuredResult: undefined,
    });
    expect(event).toMatchObject({
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 3,
        cacheCreateTokens: 2,
        reasoningTokens: 1,
      },
      cost_usd: 0.5,
      goal: { status: "complete", goalId: "g1", completionSummary: null, stopReason: "done" },
    });
  });
});
