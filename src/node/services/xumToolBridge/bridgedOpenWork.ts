/**
 * A cap on the work that bridged calls (bash-only experiment) keep open per caller workspace. A
 * model's own `task` call starts at most TASK_BEST_OF_MAX children, and the next call takes
 * another model step. A shell loop of `xum tool task` starts any number in one command, and
 * maxParallelAgentTasks only queues the overflow, each queued child persisted. So each child a
 * bridged `task` starts (a workspace task's turn too) and each bridged workflow run holds one slot
 * of its caller workspace until its call settles, and a call that would pass the cap is refused
 * before it starts anything.
 */
import { TASK_BEST_OF_MAX } from "@/common/constants/toolLimits";
import { isPlainObject } from "@/common/utils/isPlainObject";

export const BRIDGED_OPEN_WORK_MAX = TASK_BEST_OF_MAX;

/**
 * The slots a bridged call holds while it runs, by its checked input: a `task` holds one per
 * child it starts (a workspace task rejects `n`), a workflow run one, any other call none.
 */
export function openWorkOf(toolName: string, input: unknown): number {
  if (toolName === "workflow_run" || toolName === "workflow_resume") return 1;
  if (toolName !== "task") return 0;
  const n = isPlainObject(input) ? input.n : undefined;
  return typeof n === "number" ? n : 1;
}

/** The slots each caller workspace's bridged calls hold now. */
export class BridgedOpenWork {
  private readonly open = new Map<string, number>();

  openIn(workspaceId: string): number {
    return this.open.get(workspaceId) ?? 0;
  }

  /**
   * Takes `slots` for one call, or returns undefined when they would pass the cap. The check and
   * the take are one synchronous step, so calls that race each other cannot both pass. The call
   * runs the returned release once, when it settles.
   */
  take(workspaceId: string, slots: number): (() => void) | undefined {
    const open = this.openIn(workspaceId);
    if (open + slots > BRIDGED_OPEN_WORK_MAX) return undefined;
    this.open.set(workspaceId, open + slots);
    return () => {
      const left = this.openIn(workspaceId) - slots;
      if (left > 0) this.open.set(workspaceId, left);
      else this.open.delete(workspaceId);
    };
  }
}
