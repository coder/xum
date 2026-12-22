import { tool } from "ai";

import assert from "@/common/utils/assert";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import type { ToolFactory } from "@/common/utils/tools/tools";
import type { WorkBudgetToolContext } from "@/node/services/workBudget";

type SetBudgetRefusalCode = "not_user_turn" | "spend_not_measurable";

const REFUSAL_MESSAGES: Record<SetBudgetRefusalCode, string> = {
  not_user_turn:
    "set_budget is not allowed here: the user's own message did not start this turn, and only the user sets or changes a budget. Continue within the current one, if any.",
  spend_not_measurable:
    "set_budget cannot track dollars here: the current model has no pricing data, so its spend would read as $0. No budget was set. Call it again with minutes only, and tell the user that the dollar limit is not tracked.",
};

// "A ceiling, not a target": told to go on while budget remains, live runs kept tuning finished work
// for up to 40 minutes at no gain.
const PACING_GUIDANCE =
  "Tool results now show what is left. The budget is a ceiling, not a target. Get a working version early, then improve it only while that clearly helps. To fit, cut scope, not correctness. Finish what was asked, check it, and say what you cut.";

function refusalCode(
  context: WorkBudgetToolContext,
  usd: number | null | undefined
): SetBudgetRefusalCode | null {
  if (!context.startedByUser) return "not_user_turn";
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

      const code = refusalCode(context, usd);
      if (code != null) {
        return { success: false as const, code, error: REFUSAL_MESSAGES[code] };
      }

      await context.budget.set({ usd: usd ?? null, minutes: minutes ?? null });
      return { success: true as const, guidance: PACING_GUIDANCE };
    },
  });
