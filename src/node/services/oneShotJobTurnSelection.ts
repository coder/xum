import { SendMessageOptionsSchema } from "@/common/orpc/schemas";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage } from "@/common/types/message";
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

/** What one history row says about the selection a job's continuation runs on. */
type RowVerdict = "keep looking" | { selection: TurnAiSelection | null };

function judgeRow(message: MuxMessage, jobStartedAtMs: number | undefined): RowVerdict {
  const sendOptions = message.metadata?.retrySendOptions;
  // Only a send writes retrySendOptions: report rows and tail copies chose no selection.
  if (message.role !== "user" || sendOptions == null) return "keep looking";
  const muxMetadata = message.metadata?.muxMetadata;
  // Compaction runs its own model as bookkeeping, not as a turn of the work.
  if (muxMetadata?.type === "compaction-request") return "keep looking";
  const oneShot = sendOptions.skipAiSettingsPersistence === true;
  const timestamp = message.metadata?.timestamp;
  if (jobStartedAtMs != null && typeof timestamp === "number" && timestamp > jobStartedAtMs) {
    // Sent after the job started. A send that saved its selection is the user choosing the
    // workspace's selection since, so it wins. A one-shot side question and an automatic turn
    // (a wake, a report) save nothing. Synthetic sends that are not automatic, such as the
    // re-sent prompt after on-send compaction, are counted as saved, which can only fall back
    // to the saved selection.
    const automatic = message.metadata?.synthetic === true && sendOptions.agentInitiated === true;
    return oneShot || automatic ? "keep looking" : { selection: null };
  }
  // The turn that started the job. A delegated workspace turn keeps its own rule: once closed,
  // its per-turn overrides do not outlive it (getDelegatedTurnContinuationSendOptions).
  if (!oneShot || muxMetadata?.type === "workspace-turn-task") return { selection: null };
  const parsed = TURN_AI_SELECTION_SCHEMA.safeParse(sendOptions);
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
  let selection: TurnAiSelection | null = null;
  // The whole history, archive included: on-send compaction can archive the starting row.
  const result = await historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    for (const message of messages) {
      const verdict = judgeRow(message, jobStartedAtMs);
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
