import { ORPCError } from "@orpc/server";
import { createHash } from "node:crypto";
import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import { MINTED_SEND_ID_PREFIX } from "@/common/orpc/schemas/stream";
import type {
  CliOrigin,
  CliOutcome,
  CliRunInput,
  CliSendInput,
} from "@/common/orpc/schemas/workspaceCli";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage } from "@/common/types/message";
import type { StreamStopCause } from "@/common/types/streamStopCause";
import { resolveThinkingInput } from "@/common/utils/thinking/policy";
import { parseThinkingInput } from "@/common/types/thinking";
import {
  SEND_ADMISSION_STALE_MESSAGE,
  TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE,
  TASK_REPORT_OUTCOME_INDETERMINATE_UNSENT_MESSAGE,
} from "@/constants/agentMessaging";
import type { CliCallbacks, CliServices } from "@/node/services/cliReceipts";
import { computeSendDigest } from "./sendIds";
import type { TurnCompletion } from "./streamManager";
import type { SendMessageInternalOptions } from "./taskWorkspaceSeam";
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

// A required tool fulfills the turn. Only other stop causes leave the answer incomplete.
function incompleteStop(cause: StreamStopCause | undefined) {
  return cause?.kind === "required-tool" ? undefined : cause;
}

function savedAnswer(row: MuxMessage): string | undefined {
  const { synthetic, partial, error, stopCause } = row.metadata ?? {};
  if (
    row.role !== "assistant" ||
    // The empty row that every stream saves before its first output: the turn never ended.
    row.parts.length === 0 ||
    synthetic ||
    partial ||
    error != null ||
    incompleteStop(stopCause) != null
  )
    return undefined;
  return answerText(row.parts);
}

// Only the nearest identified user send before the assistant row can own the answer.
function sendIdsOf(row: MuxMessage): readonly string[] {
  return row.role === "user" ? (row.metadata?.sendIds ?? []) : [];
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
    (rows) =>
      rows.every((row) => {
        const sendIds = sendIdsOf(row);
        if (answer !== undefined && sendIds.length > 0) {
          verified = sendIds.includes(sendId);
          return false;
        }
        if (row.id !== messageId) return true;
        answer = savedAnswer(row);
        return answer !== undefined;
      })
  );
  return scanned.success && verified ? answer : undefined;
}

type CliIdentity = Pick<CliSendInput, "workspaceId" | "requestId">;
type CliPeer = Awaited<ReturnType<CliServices["taskService"]["prepareCliAgentMessage"]>>;

function cliPayload(message: string, peer: CliPeer | undefined) {
  if (!peer) return { trigger: message, muxMetadata: undefined, internal: {} };
  return {
    trigger: peer.trigger,
    muxMetadata: peer.muxMetadata,
    internal: {
      acceptanceOrigin: "automatic" as const,
      agentInitiated: true,
      synthetic: true,
      skipAutoResumeReset: true,
      preTurnMessages: peer.preTurnMessages,
      honorRecipientHold: true,
      workspaceTurnContinuation: peer.muxMetadata.type === "workspace-turn-task",
    },
  };
}

interface InitialSettings extends Pick<CliRunInput, "agentId" | "model" | "thinking"> {
  serviceTier?: ServiceTier;
}

function cliSendOptions(
  input: InitialSettings | undefined,
  defaults: SendMessageOptions
): SendMessageOptions {
  // A run establishes the workspace selection. A follow-up only borrows it, like a heartbeat.
  if (!input) return defaults;
  const model = input.model ?? defaults.model;
  const thinking = input.thinking != null ? parseThinkingInput(input.thinking) : undefined;
  return {
    ...defaults,
    skipAiSettingsPersistence: false,
    model,
    thinkingLevel:
      thinking != null ? resolveThinkingInput(thinking, model) : defaults.thinkingLevel,
    ...(input.serviceTier != null ? { serviceTier: input.serviceTier } : {}),
  };
}

function cliStreamEnd(
  identity: CliIdentity,
  { metadata, parts }: Extract<TurnCompletion, { status: "completed" }>["streamEnd"]
): CliOutcome {
  const stopCause = incompleteStop(metadata.stopCause);
  if (stopCause?.kind === "queued-input") {
    return { ...identity, state: "superseded", error: "A queued message interrupted this turn." };
  }
  if (stopCause != null) {
    return { ...identity, state: "failed", error: `Turn stopped at ${stopCause.kind}.` };
  }
  return { ...identity, state: "completed", answer: answerText(parts) };
}

function cliTurnOutcome(
  identity: CliIdentity,
  outcome: TurnCompletion,
  stopped: () => boolean
): CliOutcome {
  switch (outcome.status) {
    case "completed":
      return cliStreamEnd(identity, outcome.streamEnd);
    case "failed":
      return { ...identity, state: "failed", error: outcome.streamError.error };
    case "aborted":
      return {
        ...identity,
        state: outcome.abortReason === "user" || stopped() ? "stopped" : "superseded",
        error: "The turn was interrupted.",
      };
  }
}

function cliReceiptCallbacks(
  identity: CliIdentity,
  callbacks: CliCallbacks,
  slots: CliServices["taskService"]["cliSlots"],
  stopped: () => boolean
): Pick<
  SendMessageInternalOptions,
  "assertSubmissionActive" | "onCanceled" | "onAcceptedPreStreamFailure" | "cliReceipt"
> {
  let release: (() => void) | undefined;
  const finish = async (outcome: CliOutcome) => {
    try {
      await callbacks.finish(outcome);
    } finally {
      release?.();
    }
  };
  return {
    assertSubmissionActive: () => callbacks.assertActive?.(),
    onCanceled: (reason) =>
      finish({
        ...identity,
        state:
          reason === TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE ||
          reason === TASK_REPORT_OUTCOME_INDETERMINATE_UNSENT_MESSAGE
            ? "held"
            : "stopped",
        error: reason,
      }),
    onAcceptedPreStreamFailure: (error) =>
      finish({
        ...identity,
        state: stopped() ? "stopped" : "failed",
        error: formatSendMessageError(error).message,
      }),
    cliReceipt: {
      requestId: identity.requestId,
      beforeStart: async (signal) => {
        release = await slots.acquireCliSlot(identity.workspaceId, signal);
        if (!signal.aborted) await callbacks.started(identity.workspaceId);
      },
      onDispatch: async (handle) => {
        try {
          await callbacks.dispatched?.(identity.workspaceId, handle.messageId);
        } finally {
          // A failed receipt write doesn't stop the model. Keep its slot until the actual
          // engine outcome, then still try to publish that outcome to the waiting caller.
          const outcome = await handle.completion.finally(release);
          await callbacks.finish(cliTurnOutcome(identity, outcome, stopped));
        }
      },
    },
  };
}

/** A busy target retains the receipt callbacks on its sealed queue entry until dispatch or Stop. */
export async function sendCliMessage(
  services: Pick<CliServices, "config" | "workspaceService"> & {
    taskService: Pick<CliServices["taskService"], "prepareCliAgentMessage" | "cliSlots">;
  },
  input: CliSendInput & { initialSettings?: InitialSettings },
  origin: CliOrigin,
  callbacks: CliCallbacks
): Promise<"queued" | "running"> {
  const { workspaceId, requestId, message, initialSettings } = input;
  const identity = { workspaceId, requestId };
  const { workspaceService, taskService, config } = services;
  // Include the settings/envelope awaits in the Stop fence, before WorkspaceService takes over.
  if (!config.findWorkspace(workspaceId))
    throw new ORPCError("NOT_FOUND", { message: "Workspace not found." });
  const stopped = workspaceService
    .getOrCreateSession(workspaceId)
    .captureCompactionAdmission("automatic");
  const defaults = await workspaceService.getDefaultSendOptions(workspaceId, {
    agentId: initialSettings?.agentId,
    defaultModel: config.loadConfigOrDefault().defaultModel,
  });
  // Only submitRun supplies initial settings, even when the caller chose all defaults.
  const launchesTurn = initialSettings != null;
  const peer =
    origin.kind === "workspace"
      ? await taskService.prepareCliAgentMessage(
          origin.workspaceId,
          workspaceId,
          message,
          launchesTurn ? "run" : "send"
        )
      : undefined;
  callbacks.assertActive?.();
  if (stopped()) throw new ORPCError("CONFLICT", { message: SEND_ADMISSION_STALE_MESSAGE });
  const payload = cliPayload(message, peer);
  let accepted = false;
  const result = await workspaceService.sendMessage(
    workspaceId,
    payload.trigger,
    {
      ...cliSendOptions(initialSettings, defaults),
      muxMetadata: payload.muxMetadata,
      // WorkspaceService checks the recipient's hold setting at the actual enqueue point.
      queueDispatchMode: peer ? "tool-end" : "turn-end",
    },
    {
      ...cliReceiptCallbacks(identity, callbacks, taskService.cliSlots, stopped),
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
      launchesTurn,
      ...payload.internal,
      onAccepted: () => {
        accepted = true;
      },
    }
  );
  if (!result.success)
    throw new ORPCError("BAD_REQUEST", { message: formatSendMessageError(result.error).message });
  return accepted && !taskService.cliSlots.isCliQueued(workspaceId) ? "running" : "queued";
}
