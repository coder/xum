import { ORPCError } from "@orpc/server";
import type {
  CliOrigin,
  CliOutcome,
  CliReceipt,
  CliRunInput,
} from "@/common/orpc/schemas/workspaceCli";
import assert from "@/common/utils/assert";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import { isCliOutcome } from "@/node/services/cliReceipts";
import { log } from "@/node/services/log";
import {
  TerminalAttentionStore,
  type TerminalAttentionNotification,
} from "@/node/services/terminalAttentionStore";

/** A detached `xum run` that ended, and the wake its source workspace is owed for it. */
export interface CliRunWake {
  readonly notification: TerminalAttentionNotification;
  readonly outcome: CliOutcome;
}

/** A call that reads a run's answer itself; its run does not also wake the caller. */
export interface CliRunWakeHold extends Disposable {
  delivered(): Promise<void>;
}

interface CliRunWakesDeps {
  store: () => TerminalAttentionStore;
  scheduleDrain: (ownerWorkspaceId: string) => void;
}

const wakeId = (requestId: string) => TerminalAttentionStore.notificationId("cli_run", requestId);
// By owner: another workspace that waits for the same run must not keep the source's wake back.
const holdKey = (ownerWorkspaceId: string, requestId: string) =>
  `${ownerWorkspaceId}\0${requestId}`;

/**
 * The wakes that detached `xum run` requests owe the workspace whose agent started them, so that
 * agent needs no process that waits. A wake is stored before the work starts and stays pending
 * until its receipt is terminal: a restart while the run works, or between its end and the wake,
 * loses nothing, because each drain derives the outcome from the receipt again.
 */
export class CliRunWakes {
  private readReceipt?: (requestId: string) => Promise<CliReceipt>;
  /** Requests whose answer the owner itself waits for (holdKey), by how many of its calls wait. */
  private readonly holds = new Map<string, number>();

  constructor(private readonly deps: CliRunWakesDeps) {}

  setReceiptReader(read: (requestId: string) => Promise<CliReceipt>): void {
    this.readReceipt = read;
  }

  /** The wake of a run that asked for one. Only a workspace can be woken, never a person. */
  forRun({ requestId, detach, notify }: CliRunInput, origin: CliOrigin) {
    if (!detach || !notify || origin.kind !== "workspace") return undefined;
    const { workspaceId } = origin;
    return {
      expect: () => this.expect(workspaceId, requestId),
      cancel: () => this.cancel(workspaceId, requestId),
    };
  }

  async expect(ownerWorkspaceId: string, requestId: string): Promise<void> {
    await this.deps.store().enqueueIfAbsent({
      ownerWorkspaceId,
      sourceKind: "cli_run",
      sourceId: requestId,
    });
  }

  /** The caller already learned how the run ended, from the command that started it. */
  async cancel(ownerWorkspaceId: string, requestId: string): Promise<void> {
    await this.deps.store().markSuperseded(ownerWorkspaceId, wakeId(requestId));
  }

  settled(ownerWorkspaceId: string): void {
    this.deps.scheduleDrain(ownerWorkspaceId);
  }

  hold(ownerWorkspaceId: string, requestId: string): CliRunWakeHold {
    const key = holdKey(ownerWorkspaceId, requestId);
    this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
    let delivered = false;
    return {
      delivered: async () => {
        try {
          await this.deps.store().markDelivered(ownerWorkspaceId, wakeId(requestId));
          delivered = true;
        } catch (error) {
          // The caller must still get its answer. The worst case is one redundant wake.
          log.warn("Could not record that a detached run's answer was read", { requestId, error });
        }
      },
      [Symbol.dispose]: () => {
        const count = (this.holds.get(key) ?? 1) - 1;
        if (count > 0) this.holds.set(key, count);
        else this.holds.delete(key);
        // The run may have ended while the hold kept its wake back.
        if (!delivered) this.deps.scheduleDrain(ownerWorkspaceId);
      },
    };
  }

  private isHeld({ ownerWorkspaceId, sourceId }: TerminalAttentionNotification): boolean {
    return this.holds.has(holdKey(ownerWorkspaceId, sourceId));
  }

  /**
   * The wakes of `wakes` that a drain can still send: the owner's own `xum wait` read none of them
   * since the drain's first read, and reads none now.
   */
  selectUnread(
    wakes: readonly CliRunWake[],
    stillPendingNotificationIds: ReadonlySet<string>
  ): CliRunWake[] {
    return wakes.filter(
      ({ notification }) =>
        stillPendingNotificationIds.has(notification.id) && !this.isHeld(notification)
    );
  }

  /** The runs among an owner's pending wakes that ended. The others stay pending. */
  async listEnded(pending: readonly TerminalAttentionNotification[]): Promise<CliRunWake[]> {
    const wakes = await Promise.all(pending.map((notification) => this.readWake(notification)));
    return wakes.filter((wake) => wake != null);
  }

  private async readWake(notification: TerminalAttentionNotification): Promise<CliRunWake | null> {
    const { ownerWorkspaceId, sourceId: requestId } = notification;
    if (!this.readReceipt || this.isHeld(notification)) return null;
    try {
      const receipt = await this.readReceipt(requestId);
      return isCliOutcome(receipt) ? { notification, outcome: receipt } : null;
    } catch (error) {
      log.warn("Could not read the outcome of a detached run", { requestId, error });
      // No receipt ever named a workspace, so there is nothing the wake could point at. Other
      // errors (an unreadable file) can pass: the sweep tries again.
      if (error instanceof ORPCError) await this.cancel(ownerWorkspaceId, requestId);
      return null;
    }
  }
}

/**
 * Names the runs and not their answers: another workspace's output must reach the agent as the
 * result of a command it ran, not inside a turn prompt.
 */
export function cliRunWakePrompt(wakes: readonly CliRunWake[]): string {
  assert(wakes.length > 0, "cliRunWakePrompt requires at least one run");
  const runs = wakes.map(({ outcome }) => `${outcome.workspaceId} (${outcome.state})`);
  return (
    `${BACKGROUND_WORK_WAKE_OPENINGS.cliRunsTerminal} ${runs.join(", ")}. ` +
    "Read each answer with `xum wait <workspace>`, which returns at once now, then integrate it " +
    "into your work."
  );
}
