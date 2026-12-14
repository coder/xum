/**
 * The work that bridged calls (bash-only experiment) keep open per caller workspace. A model's
 * own `task` call starts at most TASK_BEST_OF_MAX children, and the next call takes another model
 * step. A shell loop of `xum tool task` starts any number in one command, and
 * maxParallelAgentTasks only queues the overflow, each queued child persisted. So each child a
 * bridged `task` starts (a workspace task's turn too) and each bridged workflow run holds one slot
 * of its caller workspace until its call settles, and a call that would pass the cap is refused
 * before it starts anything.
 *
 * The open calls also say which children each background job holds: a job that runs
 * `xum tool task … > report.md &` prints nothing until its child reports, so Xum judges whether
 * it still works by that child (TaskService's report hold).
 */
import { TASK_BEST_OF_MAX } from "@/common/constants/toolLimits";
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { BridgeCall } from "./tokenRegistry";

export const BRIDGED_OPEN_WORK_MAX = TASK_BEST_OF_MAX;

/**
 * The slots a bridged call holds while it runs, by its checked input: a `task` holds one per
 * child it starts (a workspace task rejects `n`), a workflow run one, any other call none.
 */
export function openWorkOf(toolName: string, input: unknown): number {
  if (toolName === "workflow_run") return 1;
  if (toolName !== "task") return 0;
  const n = isPlainObject(input) ? input.n : undefined;
  return typeof n === "number" ? n : 1;
}

/** One open call: its bash call and the children it started or waits on. */
interface OpenCall {
  readonly call: Pick<BridgeCall, "workspaceId" | "processIds">;
  taskIds: readonly string[];
}

/** One call's share of its workspace's open work, from take until release. */
export interface OpenWorkTake {
  /** The children the call started or waits on (BridgedCall.started), all of them so far. */
  hold(taskIds: readonly string[]): void;
  /** Runs once, when the call settles. */
  release(): void;
}

/** The slots each caller workspace's bridged calls hold now, and the children they hold. */
export class BridgedOpenWork {
  private readonly open = new Map<string, number>();
  private readonly calls = new Set<OpenCall>();

  openIn(workspaceId: string): number {
    return this.open.get(workspaceId) ?? 0;
  }

  /**
   * Takes `slots` for one call, or returns undefined when they would pass the cap. The check and
   * the take are one synchronous step, so calls that race each other cannot both pass.
   */
  take(call: OpenCall["call"], slots: number): OpenWorkTake | undefined {
    const { workspaceId } = call;
    const open = this.openIn(workspaceId);
    if (open + slots > BRIDGED_OPEN_WORK_MAX) return undefined;
    this.open.set(workspaceId, open + slots);
    const entry: OpenCall = { call, taskIds: [] };
    this.calls.add(entry);
    return {
      hold: (taskIds) => {
        entry.taskIds = taskIds;
      },
      release: () => {
        this.calls.delete(entry);
        const left = this.openIn(workspaceId) - slots;
        if (left > 0) this.open.set(workspaceId, left);
        else this.open.delete(workspaceId);
      },
    };
  }

  /**
   * The children that the open calls of the bash call running as background process `processId`
   * hold: the call's process set is read now, since a command moves to the background after its
   * `xum tool` call started.
   */
  tasksHeldBy(workspaceId: string, processId: string): string[] {
    const held = new Set<string>();
    for (const { call, taskIds } of this.calls) {
      if (call.workspaceId !== workspaceId || !call.processIds.has(processId)) continue;
      for (const taskId of taskIds) held.add(taskId);
    }
    return [...held];
  }
}
