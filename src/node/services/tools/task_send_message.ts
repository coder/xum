import { tool } from "ai";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  TaskSendMessageToolResultSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import type { AgentTreeTargetRelation, TaskService } from "@/node/services/taskService";
import { contextProjectSkillContentWithheld } from "@/node/services/tools/projectSkillContentGate";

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

/** Same sink rule as the task tool: the message text can carry the withheld content. */
export const TASK_MESSAGE_PROJECT_SKILL_CONTENT_WITHHELD_ERROR =
  "This turn's context holds project skill content that Project Trust does not allow to leave the workspace; it cannot be forwarded to another agent.";

type SendResult = Awaited<ReturnType<TaskService["sendAgentTreeMessage"]>>;
type SendFailure = Extract<SendResult, { success: false }>["error"];
/** The tool result of a send the service refused. */
function sendFailureResult(error: SendFailure, taskId: string) {
  return error.code === "not_found"
    ? { status: "not_found" as const, taskId }
    : error.code === "invalid_scope"
      ? { status: "invalid_scope" as const, taskId }
      : error.code === "not_active"
        ? {
            status: "not_active" as const,
            taskId,
            taskStatus: error.taskStatus,
            error: error.message ?? `Task is ${error.taskStatus} and cannot accept messages.`,
          }
        : error.code === "refused"
          ? { status: "refused" as const, taskId, reason: error.reason }
          : error.code === "rate_limited"
            ? {
                status: "rate_limited" as const,
                taskId,
                ...(error.retryAfterMs != null
                  ? { retryAfterMs: Math.ceil(error.retryAfterMs) }
                  : {}),
              }
            : { status: "error" as const, taskId, error: error.message };
}

export const createTaskSendMessageTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.task_send_message.description,
    inputSchema: TOOL_DEFINITIONS.task_send_message.schema,
    execute: async (args): Promise<unknown> => {
      const workspaceId = requireWorkspaceId(config, "task_send_message");
      const taskService = requireTaskService(config, "task_send_message");

      // The target's request is outside this turn's consent gate (see
      // contextProjectSkillContentWithheld).
      if (await contextProjectSkillContentWithheld(config)) {
        throw new Error(TASK_MESSAGE_PROJECT_SKILL_CONTENT_WITHHELD_ERROR);
      }
      // Under trust the forwarded text can restate project skill content this
      // turn's context holds: the target's rows are stamped so its own
      // provenance tracking inherits it (see TaskService.sendAgentTreeMessage).
      const contextCarriesProjectSkillContent =
        config.memoryWriteCarriesProjectSkillContent === true ||
        config.projectSkillContentInContext?.() === true;

      // The recipient's hold-until-turn-end setting can override the requested mode, which only
      // the service reads; pass the raw arg through.
      const result = contextCarriesProjectSkillContent
        ? await taskService.sendAgentTreeMessage(
            workspaceId,
            args.task_id,
            args.message,
            args.queue_dispatch_mode ?? undefined,
            { carriesProjectSkillContent: true }
          )
        : await taskService.sendAgentTreeMessage(
            workspaceId,
            args.task_id,
            args.message,
            args.queue_dispatch_mode ?? undefined
          );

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

      return parseToolResult(
        TaskSendMessageToolResultSchema,
        sendFailureResult(result.error, args.task_id),
        "task_send_message"
      );
    },
  });
};
