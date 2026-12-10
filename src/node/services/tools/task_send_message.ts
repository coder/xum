import { tool } from "ai";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  TaskSendMessageToolResultSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import type { AgentTreeTargetRelation, TaskService } from "@/node/services/taskService";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import {
  BRIDGED_CALL_MAX_WAIT_MS,
  bridgedCallOf,
  type BridgedCall,
} from "@/node/services/xumToolBridge/bridgedCall";

import { parseToolResult, requireTaskService, requireWorkspaceId } from "./toolUtils";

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

/**
 * The rest of a bridged send to the caller's own descendant: waits for the child's next report.
 * A reactivated child runs a workspace turn owned by the caller, whose settlement would wake the
 * caller; a wait on it by its owner consumes that wake. When the CLI process ends first, the
 * child is stopped (its workspace stays), as a bridged `task` stops what it started.
 */
async function waitForBridgedReport(params: {
  bridged: BridgedCall;
  config: ToolConfiguration;
  workspaceId: string;
  taskId: string;
  executionTaskId: string | undefined;
  hold: ReturnType<TaskService["holdNextAgentReport"]>;
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { config, workspaceId, taskId, hold } = params;
  const taskService = requireTaskService(config, "task_send_message");
  await params.bridged.started({ kind: "tasks", taskIds: [taskId] });
  const turn =
    params.executionTaskId != null
      ? config.workspaceTurnManager?.waitForWorkspaceTurn(params.executionTaskId, {
          requestingWorkspaceId: workspaceId,
          ownerWorkspaceId: workspaceId,
          backgroundOnMessageQueued: false,
          timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
        })
      : undefined;
  // The report is the answer. The turn wait, held until the turn settles, only consumes its wake.
  turn?.catch(() => undefined);
  const stop = async () => {
    await taskService.stopDescendantAgentTask(workspaceId, taskId).catch(() => undefined);
    hold.release();
  };
  const outcome = await raceWithAbortAndTimeout(hold.report, {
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
      const hold =
        bridged != null && (await taskService.isDescendantAgentTask(workspaceId, args.task_id))
          ? taskService.holdNextAgentReport(args.task_id, workspaceId)
          : undefined;

      // The default dispatch mode depends on the target's relation (ancestors default to
      // turn-end), which only the service can compute — pass the raw arg through.
      const result = await taskService.sendAgentTreeMessage(
        workspaceId,
        args.task_id,
        args.message,
        args.queue_dispatch_mode ?? undefined
      );

      if (!result.success || result.data.relation !== "target_descendant") hold?.release();
      if (result.success && hold != null && bridged != null) {
        return await waitForBridgedReport({
          bridged,
          config,
          workspaceId,
          taskId: args.task_id,
          executionTaskId: result.data.executionTaskId,
          hold,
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
