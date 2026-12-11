/**
 * What a Xum restart does to blocking `xum tool` calls (bash-only experiment). The bridge's tokens
 * live in memory, so after a restart no CLI process can receive the result of a call left open,
 * whether Xum shut down or crashed, and whether its bash process is still alive. Startup ends what
 * each open call started (its child tasks stop, its workflow run is interrupted), closes the call
 * in the side log, and gives each workspace that had one a single wake that says so.
 */
import * as path from "node:path";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import type { TaskService } from "@/node/services/taskService";
import { isWorkspaceTurnTaskId } from "@/node/services/taskHandleStore";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { consumeBridgedTurnWake } from "./bridgedCall";
import {
  BRIDGE_CALL_LOG_FILE,
  type BridgeCallLog,
  type OpenBridgeCall,
  type StartedWork,
} from "./bridgeCallLog";

export interface BridgeRestartDeps {
  sideLog: BridgeCallLog;
  /** Stops a child task or a workspace turn the workspace started; a finished one stays. */
  stopTask: (workspaceId: string, taskId: string) => Promise<void>;
  /** Interrupts a workflow run of the workspace; a finished one stays. */
  interruptRun: (workspaceId: string, runId: string) => Promise<void>;
}

const ENDED_BY_RESTART = "ended by a Xum restart";

/** The services that end a child task or a workspace turn a call left open. */
export interface BridgedTaskStoppers {
  taskService: Pick<TaskService, "stopDescendantAgentTask">;
  workspaceTurnManager: Pick<
    WorkspaceTurnManager,
    | "interruptWorkspaceTurn"
    | "getWorkspaceTurnRecord"
    | "markWorkspaceTurnTerminalAttentionConsumed"
  >;
}

/**
 * BridgeRestartDeps.stopTask: stops a child task, or interrupts a workspace turn. An interrupted
 * turn's wake is recorded as delivered, as the call's wait would have recorded it: the restart
 * notice already tells the workspace what ended, and no wait is left to take the turn's own wake.
 */
export async function stopTaskLeftOpen(
  stoppers: BridgedTaskStoppers,
  workspaceId: string,
  taskId: string
): Promise<void> {
  if (!isWorkspaceTurnTaskId(taskId)) {
    const stopped = await stoppers.taskService.stopDescendantAgentTask(workspaceId, taskId);
    if (!stopped.success) log.debug("[startup] bridged task already ended", { taskId });
    return;
  }
  const manager = stoppers.workspaceTurnManager;
  const interrupted = await manager.interruptWorkspaceTurn(workspaceId, taskId);
  if (!interrupted.success) log.debug("[startup] bridged turn already ended", { taskId });
  await consumeBridgedTurnWake(
    manager,
    { ownerWorkspaceId: workspaceId, consumingWorkspaceId: workspaceId, handleId: taskId },
    Promise.resolve()
  );
}

/** How a wake names a call: the tool and the task title, target or script it was given. */
function describeCall(call: OpenBridgeCall): string {
  const input = (call.input ?? {}) as Record<string, unknown>;
  const label = [input.title, input.task_id, input.script_path].find(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  return label !== undefined ? `xum tool ${call.toolName} ${label}` : `xum tool ${call.toolName}`;
}

function describeWork(work: StartedWork | null): string {
  if (work === null) return "";
  return work.kind === "tasks"
    ? ` It stopped task ${work.taskIds.join(", ")}.`
    : ` It interrupted workflow run ${work.runId}.`;
}

async function endWork(deps: BridgeRestartDeps, call: OpenBridgeCall): Promise<void> {
  const work = call.work;
  if (work === null) return;
  try {
    if (work.kind === "tasks") {
      for (const taskId of work.taskIds) await deps.stopTask(call.workspaceId, taskId);
    } else {
      await deps.interruptRun(call.workspaceId, work.runId);
    }
  } catch (error) {
    log.warn("[xum-tool-bridge] could not end the work of a call left open by a restart", {
      workspaceId: call.workspaceId,
      callId: call.callId,
      error: getErrorMessage(error),
    });
  }
}

/**
 * Ends every blocking call a previous Xum process left open. Returns the wake text of each
 * workspace that had one. Never throws: startup goes on without it.
 */
export async function endBridgeCallsLeftOpen(
  deps: BridgeRestartDeps
): Promise<Map<string, string>> {
  const lines = new Map<string, string[]>();
  let open: OpenBridgeCall[];
  try {
    open = await deps.sideLog.listOpenCalls();
  } catch (error) {
    log.warn("[xum-tool-bridge] could not list the calls a restart left open", {
      error: getErrorMessage(error),
    });
    return new Map();
  }
  for (const call of open) {
    if (call.endedByShutdown === true) {
      // The shutdown already stopped its work and closed it in the log.
      await deps.sideLog.forgetOpenCall(call);
    } else {
      await endWork(deps, call);
      await deps.sideLog.end(call, {
        input: call.input,
        output: { error: ENDED_BY_RESTART },
        ui_only: null,
        ok: false,
      });
    }
    const logPath = path.join(deps.sideLog.sessionDir(call.workspaceId), BRIDGE_CALL_LOG_FILE);
    const line = `background call \`${describeCall(call)}\` (log: ${logPath}) was ${ENDED_BY_RESTART}.${describeWork(call.work)}`;
    lines.set(call.workspaceId, [...(lines.get(call.workspaceId) ?? []), line]);
  }
  return new Map([...lines].map(([workspaceId, calls]) => [workspaceId, calls.join("\n")]));
}
