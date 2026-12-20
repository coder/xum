import { ORPCError } from "@orpc/server";
import { createHash } from "node:crypto";
import { MINTED_SEND_ID_PREFIX } from "@/common/orpc/schemas/stream";
import type { CliOrigin, CliRunInput, CliSendInput } from "@/common/orpc/schemas/workspaceCli";
import { resolveThinkingInput } from "@/common/utils/thinking/policy";
import { parseThinkingInput } from "@/common/types/thinking";
import {
  SEND_ADMISSION_STALE_MESSAGE,
  TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE,
  TASK_REPORT_OUTCOME_INDETERMINATE_UNSENT_MESSAGE,
} from "@/constants/agentMessaging";
import type { CliCallbacks, CliServices } from "@/node/services/cliReceipts";
import { computeSendDigest } from "./sendIds";
import { formatSendMessageError } from "./utils/sendMessageError";

// The server-only namespace prevents a composer send from claiming a CLI request. Include the
// authenticated generation, not the target or parent, so unrelated callers may reuse an ID.
export function cliSendId(requestId: string, origin: CliOrigin): string {
  const owner =
    origin.kind === "person" ? [origin.kind] : [origin.kind, origin.workspaceId, origin.generation];
  const hash = createHash("sha256")
    .update(JSON.stringify([...owner, requestId]))
    .digest("hex");
  return `${MINTED_SEND_ID_PREFIX}cli-${hash}`;
}

function answerText(parts: ReadonlyArray<{ type: string; text?: string }>): string {
  return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** Recover only the engine message recorded at dispatch, never the next workspace reply. */
export async function readCliAnswer(
  services: Pick<CliServices, "historyService">,
  input: CliSendInput,
  origin: CliOrigin,
  messageId?: string
): Promise<string | undefined> {
  if (!messageId) return undefined;
  const sendId = cliSendId(input.requestId, origin);
  let answer: string | undefined;
  let verified = false;
  const scanned = await services.historyService.iterateFullHistory(
    input.workspaceId,
    "backward",
    (rows) => {
      for (const row of rows) {
        const metadata = row.metadata;
        if (answer !== undefined && row.role === "user" && metadata?.sendIds?.length) {
          verified = metadata.sendIds.includes(sendId);
          return false;
        }
        if (row.id !== messageId) continue;
        if (
          row.role !== "assistant" ||
          metadata?.synthetic ||
          metadata?.partial ||
          metadata?.error != null ||
          metadata?.stopCause != null
        )
          return false;
        answer = answerText(row.parts);
      }
      return true;
    }
  );
  return scanned.success && verified ? answer : undefined;
}

/** A busy target retains the receipt callbacks on its sealed queue entry until dispatch or Stop. */
export async function sendCliMessage(
  services: Pick<CliServices, "config" | "workspaceService"> & {
    taskService: Pick<CliServices["taskService"], "prepareCliAgentMessage">;
  },
  input: CliSendInput & Pick<CliRunInput, "model" | "agentId" | "thinking">,
  origin: CliOrigin,
  callbacks: CliCallbacks
): Promise<"queued" | "running"> {
  const { workspaceId, requestId, message } = input;
  const identity = { workspaceId, requestId };
  const { workspaceService, taskService, config } = services;
  // Include the settings/envelope awaits in the Stop fence, before WorkspaceService takes over.
  if (!config.findWorkspace(workspaceId))
    throw new ORPCError("NOT_FOUND", { message: "Workspace not found." });
  const stopped = workspaceService
    .getOrCreateSession(workspaceId)
    .captureCompactionAdmission("automatic");
  const defaults = await workspaceService.getDefaultSendOptions(workspaceId, {
    agentId: input.agentId,
    defaultModel: config.loadConfigOrDefault().defaultModel,
  });
  const model = input.model ?? defaults.model;
  const thinking = input.thinking != null ? parseThinkingInput(input.thinking) : undefined;
  const peer =
    origin.kind === "workspace"
      ? await taskService.prepareCliAgentMessage(origin.workspaceId, workspaceId, message)
      : undefined;
  callbacks.assertActive?.();
  if (stopped()) throw new ORPCError("CONFLICT", { message: SEND_ADMISSION_STALE_MESSAGE });
  let accepted = false;
  const result = await workspaceService.sendMessage(
    workspaceId,
    peer?.trigger ?? message,
    {
      ...defaults,
      model,
      thinkingLevel:
        thinking != null ? resolveThinkingInput(thinking, model) : defaults.thinkingLevel,
      muxMetadata: peer?.muxMetadata,
      queueDispatchMode: "turn-end",
    },
    {
      assertSubmissionActive: () => callbacks.assertActive?.(),
      sendIdentities: [
        {
          id: cliSendId(requestId, origin),
          digest: computeSendDigest({ message: message.trim() }),
        },
      ],
      // A compaction summary isn't this request's answer. The send ID must reach the actual
      // trigger, alongside the peer payload for a workspace caller.
      skipOnSendCompaction: true,
      startStreamInBackground: true,
      ...(peer != null
        ? {
            acceptanceOrigin: "automatic" as const,
            agentInitiated: true,
            synthetic: true,
            skipAutoResumeReset: true,
            preTurnMessages: peer.preTurnMessages,
            workspaceTurnContinuation: peer.muxMetadata.type === "workspace-turn-task",
          }
        : {}),
      onAccepted: async () => {
        await callbacks.started(workspaceId);
        accepted = true;
      },
      onCanceled: (reason) =>
        callbacks.finish({
          ...identity,
          state:
            reason === TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE ||
            reason === TASK_REPORT_OUTCOME_INDETERMINATE_UNSENT_MESSAGE
              ? "held"
              : "stopped",
          error: reason,
        }),
      onAcceptedPreStreamFailure: (error) =>
        callbacks.finish({
          ...identity,
          state: stopped() ? "stopped" : "failed",
          error: formatSendMessageError(error).message,
        }),
      cliReceipt: {
        requestId,
        onDispatch: async (handle) => {
          await callbacks.dispatched?.(workspaceId, handle.messageId);
          const outcome = await handle.completion;
          switch (outcome.status) {
            case "completed": {
              const { metadata, parts } = outcome.streamEnd;
              if (metadata.stopCause?.kind === "queued-input") {
                return callbacks.finish({
                  ...identity,
                  state: "superseded",
                  error: "A queued message interrupted this turn.",
                });
              }
              if (metadata.stopCause != null) {
                return callbacks.finish({
                  ...identity,
                  state: "failed",
                  error: `Turn stopped at ${metadata.stopCause.kind}.`,
                });
              }
              return callbacks.finish({
                ...identity,
                state: "completed",
                answer: answerText(parts),
              });
            }
            case "failed":
              return callbacks.finish({
                ...identity,
                state: "failed",
                error: outcome.streamError.error,
              });
            case "aborted":
              return callbacks.finish({
                ...identity,
                state: outcome.abortReason === "user" || stopped() ? "stopped" : "superseded",
                error: "The turn was interrupted.",
              });
          }
        },
      },
    }
  );
  if (!result.success)
    throw new ORPCError("BAD_REQUEST", { message: formatSendMessageError(result.error).message });
  return accepted ? "running" : "queued";
}
