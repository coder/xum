/** Bound simultaneous workflow runs per caller. Workspace tasks use their own scheduler. */
import { TASK_BEST_OF_MAX } from "@/common/constants/toolLimits";

export const BRIDGED_OPEN_WORK_MAX = TASK_BEST_OF_MAX;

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
