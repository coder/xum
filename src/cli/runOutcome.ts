/**
 * How a `xum run` ended, as its exit path and its `--json` output read it.
 */
import type { GoalRecordV1 } from "@/common/types/goal";
import type { ChatUsageDisplay } from "@/common/utils/tokens/usageAggregator";

/** A goal the run drives stopped without completing (exit 3): the run asks for no result. */
export function goalStoppedIncomplete(
  drivesGoal: boolean,
  goalDriverError: unknown,
  finalGoalRecord: GoalRecordV1 | null
): boolean {
  return drivesGoal && (goalDriverError != null || finalGoalRecord?.status !== "complete");
}

/** The `--json` run-complete event: usage, cost, the goal's outcome and the structured result. */
export function runCompleteEvent(params: {
  totalUsage: ChatUsageDisplay | undefined;
  totalCost: number | undefined;
  finalGoalRecord: GoalRecordV1 | null;
  goalStopReason: string | null;
  structuredResult: unknown;
}) {
  const { totalUsage, finalGoalRecord } = params;
  return {
    type: "run-complete",
    usage: totalUsage
      ? {
          inputTokens: totalUsage.input.tokens,
          outputTokens: totalUsage.output.tokens,
          cachedTokens: totalUsage.cached.tokens,
          cacheCreateTokens: totalUsage.cacheCreate.tokens,
          reasoningTokens: totalUsage.reasoning.tokens,
        }
      : null,
    cost_usd: params.totalCost ?? null,
    goal: finalGoalRecord
      ? {
          status: finalGoalRecord.status,
          goalId: finalGoalRecord.goalId,
          completionSummary: finalGoalRecord.completionSummary ?? null,
          stopReason: params.goalStopReason,
          costCents: finalGoalRecord.costCents,
          turnsUsed: finalGoalRecord.turnsUsed,
        }
      : null,
    ...(params.structuredResult !== undefined ? { result: params.structuredResult } : {}),
  };
}
