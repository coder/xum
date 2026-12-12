import { SendMessageOptionsSchema } from "@/common/orpc/schemas";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage, StartupRetrySendOptions } from "@/common/types/message";
import { normalizeAgentId } from "@/common/utils/agentIds";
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
  sentAtMs: number | undefined;
  /**
   * A turn Xum started on its own (synthetic and agentInitiated): a wake, a report, a goal or
   * context-budget continuation. It saves no selection.
   */
  automatic: boolean;
}

/**
 * The send a row records, or null for a row that is none: only a send writes retrySendOptions
 * (report rows and tail copies chose no selection).
 */
function recordedSend(message: MuxMessage): RecordedSend | null {
  const { role, metadata } = message;
  if (role !== "user" || metadata?.retrySendOptions == null) return null;
  return {
    options: metadata.retrySendOptions,
    sentAtMs: metadata.timestamp,
    automatic: metadata.synthetic === true && metadata.retrySendOptions.agentInitiated === true,
  };
}

/** What one send says about the selection a job's continuation runs on. */
type SendVerdict = "keep looking" | { selection: TurnAiSelection | null };

/** A job, and the agent its continuation runs under. */
interface JobContinuation {
  jobStartedAtMs: number;
  agentId: string | undefined;
}

function judgeSend(send: RecordedSend, { jobStartedAtMs, agentId }: JobContinuation): SendVerdict {
  const oneShot = send.options.skipAiSettingsPersistence === true;
  if ((send.sentAtMs ?? -Infinity) > jobStartedAtMs) {
    // Sent after the job started. A send that saved its selection is the user choosing the
    // workspace's selection since, so it wins. A one-shot side question saves nothing, and
    // neither does an automatic turn or a heartbeat (marked one-shot). A synthetic send that is
    // not automatic must count: the prompt a user's send re-sends after on-send compaction has
    // that shape, and the send saved before it compacted. A stop or todo continuation of a
    // user's normal turn has it too and counts, which changes nothing: it runs right after
    // that saved turn.
    return oneShot || send.automatic ? "keep looking" : { selection: null };
  }
  // The turn that started the job. A closed delegated turn counts like any other: its job
  // continues on its model, under the workspace's saved agent.
  if (!oneShot) return { selection: null };
  return { selection: oneShotTurnSelection(send.options, agentId) };
}

/**
 * The one-shot turn's selection, for a continuation under the same agent and without caller
 * restrictions. Security: a model picked for a turn never runs with more tools than that turn
 * had, so the saved selection applies instead
 * - under another agent: a restricted agent's one-shot turn, continued after a wake made Exec the
 *   conversation's agent;
 * - after a turn that ran under restrictions the send path enforces (a tool policy, workspace
 *   agents disabled, or a strict agent pin), such as a workflow result continuation or an
 *   explicit-agent turn: a continuation does not carry them.
 */
function oneShotTurnSelection(
  options: StartupRetrySendOptions,
  agentId: string | undefined
): TurnAiSelection | null {
  const turnAgentId = normalizeAgentId(options.agentId, "");
  if (turnAgentId === "" || turnAgentId !== normalizeAgentId(agentId, "")) return null;
  if (hasCallerRestrictions(options)) return null;
  const parsed = TURN_AI_SELECTION_SCHEMA.safeParse(options);
  return parsed.success ? parsed.data : null;
}

function hasCallerRestrictions(options: StartupRetrySendOptions): boolean {
  return (
    options.toolPolicy != null ||
    options.disableWorkspaceAgents === true ||
    (options.strictAgentResolution ?? false) !== false
  );
}

/**
 * The selection a continuation of a job runs on when the turn that started the job ran a
 * one-shot selection, or null when the workspace's saved selection applies. A one-shot send
 * (skipAiSettingsPersistence) saves nothing for the workspace, so without this a job it started
 * would wake on the saved selection: a cheap one-shot turn's job woke on the default model.
 *
 * The turn that started the job is the newest send at or before `jobStartedAtMs`. A send after
 * it that saved its selection means the user has since chosen the workspace's selection (the
 * composer's picker saves nothing until a send), so the saved selection applies. Legacy rows
 * carry no one-shot mark and read as saved sends. The selection applies only when the
 * continuation runs under `agentId`, the agent the one-shot turn ran under, and that turn ran
 * without caller restrictions (oneShotTurnSelection).
 */
export async function findOneShotJobTurnSelection(
  historyService: Pick<HistoryService, "iterateFullHistory">,
  workspaceId: string,
  jobStartedAtMs: number,
  agentId: string | undefined
): Promise<TurnAiSelection | null> {
  let selection: TurnAiSelection | null = null;
  // The whole history: a compaction after the job started can hide the row that started it.
  const result = await historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    for (const message of messages) {
      const send = recordedSend(message);
      const verdict = send == null ? "keep looking" : judgeSend(send, { jobStartedAtMs, agentId });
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
