import { tool } from "ai";

import assert from "@/common/utils/assert";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import type { ToolFactory } from "@/common/utils/tools/tools";
import type { WorkBudgetToolContext } from "@/node/services/workBudget";

type SetBudgetRefusalCode = "not_user_turn" | "budget_enforced" | "spend_not_measurable";

const REFUSAL_MESSAGES: Record<SetBudgetRefusalCode, string> = {
  not_user_turn:
    "set_budget is not allowed here: the user's own message did not start this turn, and only the user sets or changes a budget. Continue within the current one, if any.",
  budget_enforced:
    "set_budget is not allowed here: the user started this run with a budget, and the run stops when it is used up. A new one would show more money than the run may spend. Continue within the current one; keep to a time limit from the user yourself.",
  spend_not_measurable:
    "set_budget cannot track dollars here: the current model has no pricing data, so its spend would read as $0. No budget was set. Call it again with minutes only, and tell the user that the dollar limit is not tracked.",
};

async function refusalCode(
  context: WorkBudgetToolContext,
  usd: number | null | undefined
): Promise<SetBudgetRefusalCode | null> {
  if (!context.startedByUser) return "not_user_turn";
  if (await context.budget.isEnforced()) return "budget_enforced";
  if (usd != null && !context.modelPriced) return "spend_not_measurable";
  return null;
}

export const createSetBudgetTool: ToolFactory = (config) =>
  tool({
    description: TOOL_DEFINITIONS.set_budget.description,
    inputSchema: TOOL_DEFINITIONS.set_budget.schema,
    execute: async ({ usd, minutes }) => {
      const context = config.workBudget;
      assert(context, "set_budget requires workBudget");

      const code = await refusalCode(context, usd);
      if (code != null) {
        return { success: false as const, code, error: REFUSAL_MESSAGES[code] };
      }

      await context.budget.set({ usd: usd ?? null, minutes: minutes ?? null });
      return { success: true as const };
    },
  });
