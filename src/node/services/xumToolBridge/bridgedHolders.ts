/**
 * The sub-agents whose output an open bridged call holds (bash-only experiment). A blocking
 * `xum tool` call (`task`, `task_send_message --wait`) prints what the children it started or
 * waits on answer, so the shell can send it to a file. While such a call runs, the child has a
 * holder; once every call that holds it ended (it printed the answer, its process died, or Xum
 * stopped), the child has none, and a message to it would make an answer no call prints.
 */
export class BridgedHolders {
  private readonly held = new Map<string, number>();

  isHeld(taskId: string): boolean {
    return this.held.has(taskId);
  }

  /**
   * One call's holds: `add` as the call records each child it holds, `drop` once the call has a
   * child's answer (a grouped `task` still waits on the others), `release` once when the call
   * settles. A child added twice by one call counts once.
   */
  open(): {
    add: (taskIds: readonly string[]) => void;
    drop: (taskId: string) => void;
    release: () => void;
  } {
    const mine = new Set<string>();
    const drop = (taskId: string) => {
      if (!mine.delete(taskId)) return;
      const left = (this.held.get(taskId) ?? 0) - 1;
      if (left > 0) this.held.set(taskId, left);
      else this.held.delete(taskId);
    };
    return {
      add: (taskIds) => {
        for (const taskId of taskIds) {
          if (mine.has(taskId)) continue;
          mine.add(taskId);
          this.held.set(taskId, (this.held.get(taskId) ?? 0) + 1);
        }
      },
      drop,
      release: () => {
        for (const taskId of [...mine]) drop(taskId);
      },
    };
  }
}
