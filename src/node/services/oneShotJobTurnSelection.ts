import { SendMessageOptionsSchema } from "@/common/orpc/schemas";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage, StartupRetrySendOptions } from "@/common/types/message";
import type { HistoryService } from "@/node/services/historyService";

/** The AI fields a turn ran on. A continuation of its work runs on the same ones. */
export type TurnAiSelection = Pick<
  SendMessageOptions,
  "model" | "thinkingLevel" | "reasoningMode" | "serviceTier"
>;

// History is untrusted at rest: a persisted selection is re-parsed, and a malformed one counts
// as none (the saved selection applies).
const TURN_AI_SELECTION_SCHEMA = SendMessageOptionsSchema.pick({
  model: true,
  thinkingLevel: true,
  reasoningMode: true,
  serviceTier: true,
});

/** A send as its history row recorded it. */
interface RecordedSend {
  options: StartupRetrySendOptions;
  type: string | undefined;
  sentAtMs: number | undefined;
  /** A wake, a report or another turn Xum started on its own: it saves no selection. */
  automatic: boolean;
}

/**
 * The send a row records, or null for a row that is none: only a send writes retrySendOptions
 * (report rows and tail copies chose no selection), and compaction runs its own model as
 * bookkeeping, not as a turn of the work.
 */
function recordedSend(message: MuxMessage): RecordedSend | null {
  const { role, metadata } = message;
  if (role !== "user" || metadata?.retrySendOptions == null) return null;
  const type = metadata.muxMetadata?.type;
  if (type === "compaction-request") return null;
  return {
    options: metadata.retrySendOptions,
    type,
    sentAtMs: metadata.timestamp,
    automatic: metadata.synthetic === true && metadata.retrySendOptions.agentInitiated === true,
  };
}

/** What one send says about the selection a job's continuation runs on. */
type SendVerdict = "keep looking" | { selection: TurnAiSelection | null };

function judgeSend(send: RecordedSend, jobStartedAtMs: number): SendVerdict {
  const oneShot = send.options.skipAiSettingsPersistence === true;
  if ((send.sentAtMs ?? -Infinity) > jobStartedAtMs) {
    // Sent after the job started. A send that saved its selection is the user choosing the
    // workspace's selection since, so it wins. A one-shot side question and an automatic turn
    // save nothing. A synthetic send that is not automatic, such as the prompt re-sent after
    // on-send compaction, counts as saved, which can only fall back to the saved selection.
    return oneShot || send.automatic ? "keep looking" : { selection: null };
  }
  // The turn that started the job. A delegated workspace turn keeps its own rule: once closed,
  // its per-turn overrides do not outlive it (getDelegatedTurnContinuationSendOptions).
  if (!oneShot || send.type === "workspace-turn-task") return { selection: null };
  const parsed = TURN_AI_SELECTION_SCHEMA.safeParse(send.options);
  return { selection: parsed.success ? parsed.data : null };
}

/**
 * The selection a continuation of a job runs on when the turn that started the job ran a
 * one-shot selection, or null when the workspace's saved selection applies. A one-shot send
 * (skipAiSettingsPersistence) saves nothing for the workspace, so without this a job it started
 * would wake on the saved selection: a cheap one-shot turn's job woke on the default model.
 *
 * The turn that started the job is the newest send at or before `jobStartedAtMs`, or the newest
 * send when it is absent. A send after it that saved its selection means the user has since
 * chosen the workspace's selection (the composer's picker saves nothing until a send), so the
 * saved selection applies. Legacy rows carry no one-shot mark and read as saved sends.
 */
export async function findOneShotJobTurnSelection(
  historyService: Pick<HistoryService, "iterateFullHistory">,
  workspaceId: string,
  jobStartedAtMs: number | undefined
): Promise<TurnAiSelection | null> {
  // No start time: the job started now, so the newest send is the turn that started it.
  const startedAtMs = jobStartedAtMs ?? Infinity;
  let selection: TurnAiSelection | null = null;
  // The whole history, archive included: on-send compaction can archive the starting row.
  const result = await historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    for (const message of messages) {
      const send = recordedSend(message);
      const verdict = send == null ? "keep looking" : judgeSend(send, startedAtMs);
      if (verdict !== "keep looking") {
        selection = verdict.selection;
        return false;
      }
    }
    return true;
  });
  // Best effort: an unreadable history falls back to the saved selection.
  return result.success ? selection : null;
}
