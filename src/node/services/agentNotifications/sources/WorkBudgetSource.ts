import type { WorkBudgetToolContext } from "@/node/services/workBudget";

import type {
  AgentNotification,
  NotificationPollContext,
  NotificationSource,
} from "@/node/services/agentNotifications/NotificationEngine";

/** Shows the model what is left of its work budget. The engine drops a line that did not change. */
export class WorkBudgetSource implements NotificationSource {
  constructor(
    private readonly context: Pick<WorkBudgetToolContext, "budget" | "outputUsdPerToken">
  ) {}

  async poll(ctx: NotificationPollContext): Promise<AgentNotification[]> {
    // The engine counts a returned line as shown, so return one only where the model reads it. A
    // bridged call's result goes to its command's stdout: the bash result carries the line.
    const reachesModel =
      ctx.toolSucceeded && ctx.resultCanCarryNotifications !== false && ctx.bridged !== true;
    if (!reachesModel) return [];

    const notes = await this.context.budget.notes(this.context.outputUsdPerToken);
    return notes.map((content) => ({ source: "work_budget", content }));
  }
}
