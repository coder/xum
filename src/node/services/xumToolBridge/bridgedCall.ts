/**
 * How a tool knows it runs for `xum tool` (bash-only experiment): the bridge passes a BridgedCall
 * in the tool options' `context`. A bridged call blocks until it has a result, and the CLI process
 * owns its lifetime: the call's abort signal fires when that process dies or its bash call is revoked,
 * and the tool then stops what it started. Hooks and the other tool wrappers pass the options
 * through unchanged, so the tool sees the context the bridge set.
 */
import type { TimelineAnchor } from "@/common/orpc/schemas/timeline";
import type { BridgedBashCall } from "@/common/types/stream";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import type { StartedWork } from "./bridgeCallLog";

export interface BridgedCall {
  /** Records the child tasks or the workflow run the call started, before it waits on them. */
  readonly started: (work: StartedWork) => Promise<void>;
  /**
   * Whether an open bridged call (this one or another) holds the sub-agent's output: it prints
   * what the child answers (bridgedHolders.ts).
   */
  readonly isHeld: (taskId: string) => boolean;
  /** The call has this child's answer: it no longer holds the child, though it may still run. */
  readonly answered: (taskId: string) => void;
  /**
   * A waiting send's message reached the child it recorded with `started`: a report before this
   * answered an earlier message (lostHolders.ts). Absent outside the bridge's side log.
   */
  readonly delivered?: () => Promise<void>;
  /** The bash call that runs this call: the transcript row its timeline entries link to. */
  readonly bashCall: BridgedBashCall;
  /** A background `xum tool task_await` must not wait for its own shell. */
  readonly processIds?: ReadonlySet<string>;
  /**
   * Prints a line on the CLI's stderr while the call still runs, such as its place in line for a
   * parallel slot. The call has no card of its own, so this is what the bash card shows.
   */
  readonly notice?: (text: string) => void;
}

const BRIDGED_CALL_CONTEXT_KEY = "xumBridgedCall";

/**
 * The longest a bridged call waits on a child or a run (the workflow runner's own limit). The CLI
 * process decides the lifetime: `timeout` in the shell is the usual bound.
 */
export const BRIDGED_CALL_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

export function bridgedCallContext(call: BridgedCall): Record<string, unknown> {
  return { [BRIDGED_CALL_CONTEXT_KEY]: call };
}

function isBridgedCall(value: unknown): value is BridgedCall {
  return (
    isPlainObject(value) &&
    typeof value.started === "function" &&
    typeof value.isHeld === "function" &&
    typeof value.answered === "function"
  );
}

/** The bridged call the tool options carry; undefined for a call the model made. */
export function bridgedCallOf(options: unknown): BridgedCall | undefined {
  if (!isPlainObject(options) || !isPlainObject(options.context)) return undefined;
  const call = options.context[BRIDGED_CALL_CONTEXT_KEY];
  return isBridgedCall(call) ? call : undefined;
}

/** The bash call that runs a bridged call; undefined for a call the model made. */
export function bridgedBashCallOf(options: unknown): BridgedBashCall | undefined {
  return bridgedCallOf(options)?.bashCall;
}

/**
 * Where a timeline entry of a tool call links: the call's own tool row, or for a bridged call,
 * which has no row, the bash call that ran it. An entry anchored to a
 * bridged call's own id would preview nothing and reveal nothing.
 */
export function toolCallTimelineAnchor(options: {
  toolCallId: string;
}): Pick<TimelineAnchor, "messageId" | "toolCallId"> {
  return bridgedBashCallOf(options) ?? { toolCallId: options.toolCallId };
}

/**
 * How long a bridged call waits, once it has its answer or stopped its child, for the workspace
 * turn to settle: the turn ends with the same stream, so this is only a bound.
 */
const TURN_SETTLE_TIMEOUT_MS = 10_000;

/**
 * Records the wake of a workspace turn a bridged call waited on as delivered: its CLI process
 * printed the answer. A wait consumes the wake only in memory, so without this record a restart
 * would wake the turn's owner for it. `settled` is the call's wait on the turn.
 */
export async function consumeBridgedTurnWake(
  manager: Pick<
    WorkspaceTurnManager,
    "getWorkspaceTurnRecord" | "markWorkspaceTurnTerminalAttentionConsumed"
  >,
  turn: {
    ownerWorkspaceId: string;
    consumingWorkspaceId: string;
    handleId: string;
    /** The call prints every candidate of the turn's best-of group. */
    returnedWholeGroup?: boolean;
  },
  settled: Promise<unknown>
): Promise<void> {
  await raceWithAbortAndTimeout(
    settled.then(
      () => undefined,
      () => undefined
    ),
    { timeoutMs: TURN_SETTLE_TIMEOUT_MS }
  );
  try {
    const record = await manager.getWorkspaceTurnRecord(turn.ownerWorkspaceId, turn.handleId);
    if (record == null) return;
    await manager.markWorkspaceTurnTerminalAttentionConsumed({
      ...turn,
      status: record.status,
      updatedAt: record.updatedAt,
    });
  } catch (error) {
    log.warn("[xum-tool-bridge] could not record a bridged turn's wake as delivered", {
      handleId: turn.handleId,
      error: getErrorMessage(error),
    });
  }
}
