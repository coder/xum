import { tool } from "ai";
import type { z } from "zod";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  BashOnlyTaskSendMessageToolArgsSchema,
  TaskSendMessageToolResultSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import type {
  AgentTaskReport,
  AgentTreeTargetRelation,
  TaskService,
} from "@/node/services/taskService";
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

type BashOnlyTaskSendMessageToolArgs = z.infer<typeof BashOnlyTaskSendMessageToolArgsSchema>;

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
  const liveTurn = await liveTurnOf(taskService, workspaceId, taskId).catch((error: unknown) => {
    hold.release();
    throw error;
  });
  return { hold, liveTurn };
}

/** The workspace turn a reactivated child runs now, by its owner; null when it runs none. */
async function liveTurnOf(
  taskService: TaskService,
  workspaceId: string,
  taskId: string
): Promise<OwnedTurn | null> {
  const execution = await taskService.getDescendantAgentTaskExecutionSnapshot(workspaceId, taskId);
  return execution != null && isActiveWorkspaceTurnTaskStatus(execution.record.status)
    ? { ownerWorkspaceId: execution.ownerWorkspaceId, handleId: execution.record.handleId }
    : null;
}

/** A bridged wait on a child's workspace turn; consumeWake records the turn's wake as delivered. */
function waitForOwnedTurn(config: ToolConfiguration, workspaceId: string, turn: OwnedTurn) {
  const manager = requireWorkspaceTurnManager(config, "task_send_message");
  const result = manager.waitForWorkspaceTurn(turn.handleId, {
    requestingWorkspaceId: workspaceId,
    ownerWorkspaceId: turn.ownerWorkspaceId,
    backgroundOnMessageQueued: false,
    timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
  });
  result.catch(() => undefined);
  return {
    result,
    consumeWake: () =>
      consumeBridgedTurnWake(manager, { ...turn, consumingWorkspaceId: workspaceId }, result),
  };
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
  /** The held next report; its caller releases the hold. */
  report: ReturnType<TaskService["holdNextAgentReport"]>["report"];
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { config, workspaceId, taskId, turn } = params;
  const taskService = requireTaskService(config, "task_send_message");
  const turnWait = turn != null ? waitForOwnedTurn(config, workspaceId, turn) : null;
  // A turn answers alone: a report that landed between the hold and the send answers the
  // previous message, not this one. Either answer carries the report the tool returns; the
  // annotation keeps the race's type from depending on the order tsc unions the two.
  const answer: Promise<Pick<AgentTaskReport, "reportMarkdown" | "title">> =
    turnWait != null ? turnWait.result : params.report;
  const settle = async () => {
    await turnWait?.consumeWake();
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

type SendResult = Awaited<ReturnType<TaskService["sendAgentTreeMessage"]>>;
type SendFailure = Extract<SendResult, { success: false }>["error"];

/** A send's service result, or the answer a bridged send waited for. */
type BridgedSend = { kind: "sent"; result: SendResult } | { kind: "answered"; value: unknown };

/**
 * A bridged send: to the caller's own descendant it waits for the child's answer, held before
 * the send so an answer that comes at once is not missed; to anyone else it answers at once.
 */
async function sendBridged(params: {
  bridged: BridgedCall;
  config: ToolConfiguration;
  workspaceId: string;
  taskId: string;
  send: () => Promise<SendResult>;
  abortSignal: AbortSignal | undefined;
}): Promise<BridgedSend> {
  const { config, workspaceId, taskId } = params;
  const taskService = requireTaskService(config, "task_send_message");
  if (!(await taskService.isDescendantAgentTask(workspaceId, taskId))) {
    return { kind: "sent", result: await params.send() };
  }
  const held = await holdBridgedAnswer(taskService, workspaceId, taskId);
  // Every exit releases the hold (a second release does nothing): one left in place would take
  // the child's next report from the parent for good.
  try {
    // Recorded before the send: the reactivation it starts persists its turn and prepares it
    // for seconds, and a stop or crash then must find the child this call holds.
    await params.bridged.started({ kind: "tasks", taskIds: [taskId] });
    const result = await params.send();
    if (!result.success || result.data.relation !== "target_descendant") {
      return { kind: "sent", result };
    }
    await params.bridged.delivered?.();
    const value = await waitForBridgedAnswer({
      bridged: params.bridged,
      config,
      workspaceId,
      taskId,
      turn: await answeringTurn(taskService, workspaceId, taskId, {
        executionTaskId: result.data.executionTaskId,
        before: held.liveTurn,
      }),
      report: held.hold.report,
      abortSignal: params.abortSignal,
    });
    return { kind: "answered", value };
  } finally {
    held.hold.release();
  }
}

/**
 * The turn that answers a send to a reported child: the one the send started, else the one the
 * child ran before the send, else the one it runs after it. Another send can reactivate the
 * child between this send's snapshot and its send, which then joins that turn and names none.
 */
async function answeringTurn(
  taskService: TaskService,
  workspaceId: string,
  taskId: string,
  seen: { executionTaskId: string | undefined; before: OwnedTurn | null }
): Promise<OwnedTurn | null> {
  if (seen.executionTaskId != null) {
    return { ownerWorkspaceId: workspaceId, handleId: seen.executionTaskId };
  }
  return seen.before ?? (await liveTurnOf(taskService, workspaceId, taskId));
}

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

/** A flat turn waits for a descendant's answer with task_await; a bash-only turn has none. */
function inputSchemaFor(config: ToolConfiguration) {
  return config.bashVariant === "bashOnly"
    ? BashOnlyTaskSendMessageToolArgsSchema
    : TOOL_DEFINITIONS.task_send_message.schema;
}

/**
 * A message is done once it is delivered: the send answers at once and the answer reaches the
 * parent as its own wake. Only `xum tool task_send_message --wait` (bash-only) to the caller's own
 * descendant blocks until that child's answer.
 */
function waitingBridgedCall(args: BashOnlyTaskSendMessageToolArgs, options: unknown) {
  return args.wait === true ? bridgedCallOf(options) : undefined;
}

/**
 * Bash-only: the answer to a message for your own descendant reaches you only through a call that
 * prints it, so the shell can send it where the child's output goes. A send without `--wait` is
 * refused unless another open `xum tool` call holds the child's output (the `task` that runs it,
 * a waiting send). After a Xum restart no call holds any child, so the agent re-attaches first.
 */
async function unheldDescendantRefusal(
  config: ToolConfiguration,
  args: BashOnlyTaskSendMessageToolArgs,
  options: unknown,
  workspaceId: string
) {
  if (config.bashVariant !== "bashOnly" || args.wait === true) return null;
  const bridged = bridgedCallOf(options);
  if (bridged == null || bridged.isHeld(args.task_id)) return null;
  const taskService = requireTaskService(config, "task_send_message");
  if (!(await taskService.isDescendantAgentTask(workspaceId, args.task_id))) return null;
  return {
    status: "refused" as const,
    taskId: args.task_id,
    reason:
      `No \`xum tool\` call holds the output of ${args.task_id}, so nothing would print its answer to this message. ` +
      "Send it with --wait: the call wakes the sub-agent if it is idle, waits for its answer and prints it. " +
      `To keep the answer where its output goes, redirect it and run the bash call with async_after_ms 0: \`xum tool task_send_message --task_id ${args.task_id} --message '<text>' --wait >> <file> 2>&1\`.`,
  };
}

export const createTaskSendMessageTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.task_send_message.description,
    inputSchema: inputSchemaFor(config),
    execute: async (args: BashOnlyTaskSendMessageToolArgs, options): Promise<unknown> => {
      const workspaceId = requireWorkspaceId(config, "task_send_message");
      const taskService = requireTaskService(config, "task_send_message");
      const refusal = await unheldDescendantRefusal(config, args, options, workspaceId);
      if (refusal != null) {
        return parseToolResult(TaskSendMessageToolResultSchema, refusal, "task_send_message");
      }
      // The recipient's hold-until-turn-end setting can override the requested mode, which only
      // the service reads; pass the raw arg through.
      const send = () =>
        taskService.sendAgentTreeMessage(
          workspaceId,
          args.task_id,
          args.message,
          args.queue_dispatch_mode ?? undefined
        );
      const bridged = waitingBridgedCall(args, options);
      const sent: BridgedSend =
        bridged != null
          ? await sendBridged({
              bridged,
              config,
              workspaceId,
              taskId: args.task_id,
              send,
              abortSignal: options.abortSignal,
            })
          : { kind: "sent", result: await send() };
      if (sent.kind === "answered") return sent.value;
      const result = sent.result;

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
