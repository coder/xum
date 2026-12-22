import * as path from "node:path";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import type { ExperimentsService } from "@/node/services/experimentsService";
import type { HistoryService } from "@/node/services/historyService";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import { WorkBudget } from "@/node/services/workBudget";
import { nodeClock } from "@/node/utils/hostClock";

/**
 * Shows the agent of an `xum run --budget` run the budget it is held to (work-budget experiment).
 * Left to set_budget, an agent that never called it learned of the limit when the run stopped.
 */
export async function startRunWorkBudget(run: {
  limitUsd: number | undefined;
  workspaceId: string;
  sessionsDir: string;
  experimentsService: Pick<ExperimentsService, "isExperimentEnabled">;
  historyService: Pick<HistoryService, "files">;
  sessionUsageService: SessionUsageService;
}): Promise<void> {
  if (!run.experimentsService.isExperimentEnabled(EXPERIMENT_IDS.WORK_BUDGET)) return;
  // `--budget 0` stops the run at its first cost: there is nothing to pace.
  if (run.limitUsd == null || run.limitUsd <= 0) return;
  const budget = new WorkBudget({
    workspaceId: run.workspaceId,
    workspaceSessionDir: path.join(run.sessionsDir, run.workspaceId),
    files: run.historyService.files,
    usage: run.sessionUsageService,
    clock: nodeClock,
  });
  await budget.set({ usd: run.limitUsd, minutes: null, enforced: true });
}
