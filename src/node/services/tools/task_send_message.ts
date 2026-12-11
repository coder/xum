import { tool } from "ai";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  TaskSendMessageToolResultSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import type { AgentTreeTargetRelation, TaskService } from "@/node/services/taskService";
import { isActiveWorkspaceTurnTaskStatus } from "@/node/services/taskHandleStore";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import {
  BRIDGED_CALL_MAX_WAIT_MS,
  bridgedCallOf,
  consumeBridgedTurnWake,
  type BridgedCall,
} from "@/node/services/xumToolBridge/bridgedCall";

import {
  parseToolResult,
  requireTaskService,
  requireWorkspaceId,
  requireWorkspaceTurnManager,
} from "./toolUtils";

const TARGET_RELATION_LABELS: Record<
  AgentTreeTargetRelation,
  ReturnType<typeof targetRelationLabel>
> = {
  target_descendant: "descendant",
  target_ancestor: "ancestor",
  peer: "sibling",
  // Cross-tree targets still take the untrusted envelope path, exactly like siblings.
  target_unrelated: "unrelated",
  target_main_chat: "main_chat",
  target_side_chat: "side_chat",
  target_tagged: "tagged",
};

/** Routing relation → the target's relation to the sender, as shown in tool results. */
function targetRelationLabel(
  relation: AgentTreeTargetRelation
): "descendant" | "ancestor" | "sibling" | "unrelated" | "main_chat" | "side_chat" | "tagged" {
  return TARGET_RELATION_LABELS[relation];
}

/** A workspace turn by its owner, the ancestor whose message started it. */
interface OwnedTurn {
  ownerWorkspaceId: string;
  handleId: string;
}

/**
 * What answers a bridged send to the caller's own descendant, taken before the send so an
 * answer that comes at once is not missed: the child's next report, or the workspace turn the
 * child runs once reactivated. A reported child's turn publishes no report (its final text is
 * the turn's result), so a send into a turn that is already running is answered by that turn.
 */
async function holdBridgedAnswer(
  taskService: TaskService,
  workspaceId: string,
  taskId: string
): Promise<{ hold: ReturnType<TaskService["holdNextAgentReport"]>; liveTurn: OwnedTurn | null }> {
  const hold = taskService.holdNextAgentReport(taskId, workspaceId);
  const execution = await taskService
    .getDescendantAgentTaskExecutionSnapshot(workspaceId, taskId)
    .catch((error: unknown) => {
      hold.release();
      throw error;
    });
  const liveTurn =
    execution != null && isActiveWorkspaceTurnTaskStatus(execution.record.status)
      ? { ownerWorkspaceId: execution.ownerWorkspaceId, handleId: execution.record.handleId }
      : null;
  return { hold, liveTurn };
}

/**
 * The rest of a bridged send to the caller's own descendant: waits for the child's answer. A
 * wait on a turn lasts until the turn settles, and the turn's wake is then recorded as
 * delivered. When the CLI process ends first, the child is stopped (its workspace stays), as a
 * bridged `task` stops what it started.
 */
async function waitForBridgedAnswer(params: {
  bridged: BridgedCall;
  config: ToolConfiguration;
  workspaceId: string;
  taskId: string;
  turn: OwnedTurn | null;
  hold: ReturnType<TaskService["holdNextAgentReport"]>;
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { config, workspaceId, taskId, turn, hold } = params;
  const taskService = requireTaskService(config, "task_send_message");
  await params.bridged.started({ kind: "tasks", taskIds: [taskId] });
  const manager = turn != null ? requireWorkspaceTurnManager(config, "task_send_message") : null;
  const turnResult =
    turn != null && manager != null
      ? manager.waitForWorkspaceTurn(turn.handleId, {
          requestingWorkspaceId: workspaceId,
          ownerWorkspaceId: turn.ownerWorkspaceId,
          backgroundOnMessageQueued: false,
          timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
        })
      : undefined;
  turnResult?.catch(() => undefined);
  const answer = turnResult != null ? Promise.race([hold.report, turnResult]) : hold.report;
  const settle = async () => {
    if (turn != null && manager != null && turnResult != null) {
      await consumeBridgedTurnWake(
        manager,
        { ...turn, consumingWorkspaceId: workspaceId },
        turnResult
      );
    }
    hold.release();
  };
  const stop = async () => {
    await taskService.stopDescendantAgentTask(workspaceId, taskId).catch(() => undefined);
    await settle();
  };
  const outcome = await raceWithAbortAndTimeout(answer, {
    signal: params.abortSignal,
    timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
  }).catch(async (error: unknown) => {
    await stop();
    throw error;
  });
  if (outcome.kind !== "ok") {
    await stop();
    throw new Error("Interrupted: the xum tool process ended, so the task was stopped");
  }
  await settle();
  return parseToolResult(
    TaskSendMessageToolResultSchema,
    {
      status: "reported",
      taskId,
      reportMarkdown: outcome.value.reportMarkdown,
      ...(outcome.value.title != null ? { title: outcome.value.title } : {}),
    },
    "task_send_message"
  );
}

export const createTaskSendMessageTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.task_send_message.description,
    inputSchema: TOOL_DEFINITIONS.task_send_message.schema,
    execute: async (args, options): Promise<unknown> => {
      const workspaceId = requireWorkspaceId(config, "task_send_message");
      const taskService = requireTaskService(config, "task_send_message");
      // `xum tool task_send_message` (bash-only) to the caller's own descendant blocks until that
      // child's next report; a send to anyone else answers at once, as here.
      const bridged = bridgedCallOf(options);
      const held =
        bridged != null && (await taskService.isDescendantAgentTask(workspaceId, args.task_id))
          ? await holdBridgedAnswer(taskService, workspaceId, args.task_id)
          : undefined;

      // The default dispatch mode depends on the target's relation (ancestors default to
      // turn-end), which only the service can compute — pass the raw arg through.
      const result = await taskService
        .sendAgentTreeMessage(
          workspaceId,
          args.task_id,
          args.message,
          args.queue_dispatch_mode ?? undefined
        )
        .catch((error: unknown) => {
          held?.hold.release();
          throw error;
        });

      const answersAtOnce = !result.success || result.data.relation !== "target_descendant";
      if (answersAtOnce) held?.hold.release();
      if (!answersAtOnce && held != null && bridged != null) {
        const { executionTaskId } = result.data;
        return await waitForBridgedAnswer({
          bridged,
          config,
          workspaceId,
          taskId: args.task_id,
          turn:
            executionTaskId != null
              ? { ownerWorkspaceId: workspaceId, handleId: executionTaskId }
              : held.liveTurn,
          hold: held.hold,
          abortSignal: options.abortSignal,
        });
      }

      if (result.success) {
        const targetRelation = targetRelationLabel(result.data.relation);
        return parseToolResult(
          TaskSendMessageToolResultSchema,
          result.data.delivery === "accepted"
            ? { status: "accepted", taskId: args.task_id, targetRelation }
            : result.data.delivery === "reactivated"
              ? { status: "reactivated", taskId: args.task_id }
              : {
                  status: "queued",
                  taskId: args.task_id,
                  targetRelation,
                  ...(result.data.queueDispatchMode != null
                    ? { queueDispatchMode: result.data.queueDispatchMode }
                    : {}),
                  ...(result.data.awaitsDelegatedTurn === true
                    ? { awaitsDelegatedTurn: true as const }
                    : {}),
                },
          "task_send_message"
        );
      }

      const error = result.error;
      const toolResult =
        error.code === "not_found"
          ? { status: "not_found" as const, taskId: args.task_id }
          : error.code === "invalid_scope"
            ? { status: "invalid_scope" as const, taskId: args.task_id }
            : error.code === "not_active"
              ? {
                  status: "not_active" as const,
                  taskId: args.task_id,
                  taskStatus: error.taskStatus,
                  error: error.message ?? `Task is ${error.taskStatus} and cannot accept messages.`,
                }
              : error.code === "refused"
                ? { status: "refused" as const, taskId: args.task_id, reason: error.reason }
                : error.code === "rate_limited"
                  ? {
                      status: "rate_limited" as const,
                      taskId: args.task_id,
                      ...(error.retryAfterMs != null
                        ? { retryAfterMs: Math.ceil(error.retryAfterMs) }
                        : {}),
                    }
                  : { status: "error" as const, taskId: args.task_id, error: error.message };

      return parseToolResult(TaskSendMessageToolResultSchema, toolResult, "task_send_message");
    },
  });
};
