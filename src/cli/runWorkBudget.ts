import * as path from "node:path";
import type { HistoryService } from "@/node/services/historyService";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import { WorkBudget } from "@/node/services/workBudget";
import { nodeClock } from "@/node/utils/hostClock";

/**
 * Shows the agent of an `xum run --budget` run the budget it is held to. Otherwise it learns of
 * the limit when the run stops, which can be between two writes of a program.
 */
export async function startRunWorkBudget(run: {
  limitUsd: number | undefined;
  workspaceId: string;
  sessionsDir: string;
  historyService: Pick<HistoryService, "files">;
  sessionUsageService: SessionUsageService;
}): Promise<void> {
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
