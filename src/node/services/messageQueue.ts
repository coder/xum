import type { CompactionReplacementCapture } from "./compactionCancellation";
import { Err, type Result } from "@/common/types/result";
import { randomUUID } from "node:crypto";
import { launchesTurnFields, launchesTurnOf } from "@/common/utils/launchesTurn";
import type { GoalSyntheticMessageKind, TaskTurnKind } from "@/constants/goals";
import assert from "@/common/utils/assert";
import type { FilePart, SendMessageOptions, WorkspaceChatMessage } from "@/common/orpc/types";
import { AGENT_PEER_MESSAGE_DEDUPE_PREFIX } from "@/constants/agentMessaging";
import { getValidAgentPeerTriggerMeta } from "@/common/utils/agentMessageEnvelope";
import type { SendMessageError } from "@/common/types/errors";
import {
  getCompactionFollowUpContent,
  type ArtifactInteractionMetadata,
  type MuxMessage,
  type MuxMessageMetadata,
} from "@/common/types/message";
import { ArtifactInteractionMetadataSchema } from "@/common/orpc/schemas/stream";
import type { ReviewNoteData } from "@/common/types/review";
import type { CliSendReceipt, TurnAcceptanceOrigin, TurnAdmissionToken } from "./taskWorkspaceSeam";
import type { SendIdentity } from "./sendIds";

/**
 * Queued metadata as fields to read. Callers hand the queue `unknown` metadata; reading a field
 * of a non-object yields undefined (`?.` covers null and undefined), so no guard needs its own
 * shape check.
 */
type MetadataFields = Readonly<Record<string, unknown>> | null | undefined;
const fieldsOf = (meta: unknown): MetadataFields => meta as MetadataFields;

// Type guard for compaction request metadata (for display text)
interface CompactionMetadata {
  type: "compaction-request";
  rawCommand: string;
}

// Display metadata describes one send to the transcript: a command the bubble shows instead of
// the text (a /compact, an agent skill, a model one-shot, a browser workflow result) or the
// question an answer closes. Batched with other sends, the row would show one send's command for
// several texts, or lose the answer and leave its question open, so these sends start and seal
// their own entry.
function hasDisplayMetadata(meta: unknown): boolean {
  const fields = fieldsOf(meta);
  return typeof fields?.rawCommand === "string" || fields?.askUserQuestionAnswer != null;
}

// The metadata types whose rawCommand is what the user typed for the send. A workflow result's
// rawCommand names the script that produced it, not text the user can send again.
const TYPED_COMMAND_TYPES: ReadonlySet<unknown> = new Set([
  "compaction-request",
  "agent-skill",
  "normal",
]);

/**
 * The command the user typed for an entry's send (a /compact, an agent skill, a model one-shot
 * such as "/opus+high <text>"), which the queued card shows and Stop gives back in place of the
 * model-facing text, so a re-send keeps its command.
 */
function typedCommandOf(meta: unknown): string | undefined {
  const fields = fieldsOf(meta);
  return typeof fields?.rawCommand === "string" && TYPED_COMMAND_TYPES.has(fields.type)
    ? fields.rawCommand
    : undefined;
}

const isNonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

// MCP prompt and inline skill refs ride on type "normal" metadata but are
// consumed only from an entry's first muxMetadata, so batching them into an
// existing entry would silently skip snapshot materialization at dispatch.
function hasSnapshotRefs(meta: unknown): boolean {
  const fields = fieldsOf(meta);
  return isNonEmptyArray(fields?.mcpPromptRefs) || isNonEmptyArray(fields?.agentSkillRefs);
}

function isCompactionMetadata(meta: unknown): meta is CompactionMetadata {
  const fields = fieldsOf(meta);
  return fields?.type === "compaction-request" && typeof fields.rawCommand === "string";
}

// Workspace-turn task metadata must stay attached to exactly one queued entry;
// otherwise a batched follow-up would leave one durable task handle with no matching stream-end.
interface WorkspaceTurnMetadata {
  type: "workspace-turn-task";
  taskHandleId: string;
  ownerWorkspaceId: string;
  turnId: string;
  /** Peer attribution nested on correlated peer triggers (see MuxMessageMetadata). */
  agentPeerMessageTrigger?: unknown;
}

function isWorkspaceTurnMetadata(meta: unknown): meta is WorkspaceTurnMetadata {
  const fields = fieldsOf(meta);
  return (
    fields?.type === "workspace-turn-task" &&
    typeof fields.taskHandleId === "string" &&
    typeof fields.ownerWorkspaceId === "string" &&
    typeof fields.turnId === "string"
  );
}

// Plan-review feedback is authentic only while its metadata and its single envelope text describe
// the same record (getAuthenticPlanReviewRecord). Batched behind an earlier message it would lose
// the metadata; batched ahead of a later message its envelope would gain trailing text — either
// way the persisted row is rejected and the submitted comments never enter review state.
const isPlanReviewMetadata = (meta: unknown): boolean => fieldsOf(meta)?.type === "plan-review";

// Peer messages are sealed single-message entries (a dedupe key seals each peer send), so
// counting entries by this metadata type is an exact count of queued peer messages.
function isAgentPeerMessageMetadata(meta: unknown): boolean {
  const fields = fieldsOf(meta);
  return fields?.type === "agent-peer-message" && typeof fields.fromWorkspaceId === "string";
}

/** The review notes a metadata carries (none when it has no review list). */
function reviewsOf(meta: unknown): ReviewNoteData[] {
  const reviews = fieldsOf(meta)?.reviews;
  return Array.isArray(reviews) ? (reviews as ReviewNoteData[]) : [];
}

type GoalInterventionPolicy = NonNullable<SendMessageOptions["goalInterventionPolicy"]>;

// Derive from the Zod schema (SendMessageOptions) to stay in sync automatically.
export type QueueDispatchMode = NonNullable<SendMessageOptions["queueDispatchMode"]>;

export type QueuedInput = Pick<
  Extract<WorkspaceChatMessage, { type: "restore-to-input" }>,
  "text" | "fileParts" | "reviews"
>;

/**
 * The original send of a manual queued entry that the dequeue gate refused (see
 * AgentSession.heldInputs): exactly what the user queued, so re-sending it later reproduces the
 * same provider message, send options, attachments and review metadata.
 */
export interface RefusedManualSend {
  message: string;
  options: SendMessageOptions & { fileParts?: FilePart[] };
  /** Display text: the authored text (or slash command), not the review-formatted message. */
  displayText: string;
  attachmentCount: number;
  reviewCount: number;
  /** The send ids of every add behind `message`: a re-send (held Retry) reuses them all. */
  sendIdentities?: SendIdentity[];
}

/**
 * The entry's send ids as `sendIdentities` when it has any (none otherwise). `forDispatch`: the
 * entry's one publication, so a minted id keeps `unpublished`; any other copy (held input, which
 * can be re-sent after a publication) drops it.
 */
function sendIdentitiesOf(
  entry: QueueEntry,
  forDispatch = false
): { sendIdentities?: SendIdentity[] } {
  return entry.sendIdentities.length === 0
    ? {}
    : {
        sendIdentities: entry.sendIdentities.map(({ id, digest, unpublished }) => ({
          id,
          digest,
          ...(forDispatch && unpublished === true ? { unpublished } : {}),
        })),
      };
}

/** onCanceled text for a send whose cancel signal fired before the turn was accepted. */
export function cancelReasonBeforeAcceptance(signal: AbortSignal): string {
  return typeof signal.reason === "string"
    ? signal.reason
    : "Queued message canceled before acceptance.";
}

/**
 * Input poised to take over a session at a queue cut (see
 * AgentSession.getQueueCutCutter). Engaged stages win over the queue head; an
 * engaged stage is reported even when its metadata is undefined (manual
 * message) so callers cannot misattribute the cut to an entry queued behind
 * the engaged one.
 */
export type QueueCutCutter =
  | { stage: "preparing"; muxMetadata: unknown }
  | { stage: "dispatching"; muxMetadata: unknown }
  | { stage: "queued"; muxMetadata: unknown; dispatchMode: QueueDispatchMode };

interface QueuedMessageInternalOptions {
  /**
   * The send ids this message carries (idempotent sends): one for a new manual send, several
   * for a held batch re-sent as one message. Their row stamps them all (one publication).
   */
  sendIdentities?: SendIdentity[];
  acceptanceOrigin?: TurnAcceptanceOrigin;
  goalKind?: GoalSyntheticMessageKind;
  goalId?: string;
  /** Automatic sub-agent turn provenance; binds to exactly one dispatch like goalKind. */
  taskTurnKind?: TaskTurnKind;
  synthetic?: boolean;
  agentInitiated?: boolean;
  /** The send launches its turn (launchToolPolicy.ts); an entry launches only if every add does. */
  launchesTurn?: boolean;
  /**
   * When the sender authored this message (request entry), before any send
   * preflight awaits (pricing gate, settings persistence). Goal safety
   * compares the authoring time against goal creation, so sampling at
   * enqueue time would misclassify a message authored before a goal became
   * visible as an intervention against it (Codex P2 PRRT_kwDOPxxmWM6b-orA).
   */
  authoredAtMs?: number;
  /** True only for a report that continues an existing workspace turn. */
  workspaceTurnContinuation?: boolean;
  /** Keep this queued add isolated: later adds start a new entry instead of batching into it. */
  sealed?: boolean;
  /**
   * Enqueue this tool-end entry ahead of hidden (non-user-authored) turn-end entries queued
   * before it. Only the FIFO head's mode can cut the active stream, so a background turn-end
   * predecessor (e.g. a child's ancestor-bound peer message) would otherwise hold a tool-end
   * sub-agent progress report until the turn ends naturally. A user-authored turn-end entry
   * still governs: the user's visible "wait for turn end" choice is never pulled forward.
   */
  promoteAheadOfHiddenTurnEnd?: boolean;
  cliReceipt?: CliSendReceipt;
  onAccepted?: () => Promise<void> | void;
  onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
  onCanceled?: (reason: string) => Promise<void> | void;
  /** Mutable dispatch outcome shared with sendQueuedMessages. */
  cancelState?: { canceledBeforeAcceptance: boolean };
  /** Cancels a queued entry even after it has been dequeued into PREPARING. */
  cancelSignal?: AbortSignal;
  /**
   * Synthetic rows persisted by AgentSession.sendMessage immediately before the
   * turn's user row (agent message payloads). Deferring them with the trigger
   * keeps them out of another turn's PREPARING window, where a direct history
   * append could land between that turn's user row and its assistant response.
   */
  preTurnMessages?: MuxMessage[];
  /**
   * Caller staleness probe re-emitted at dispatch and re-checked by the session's
   * turn-admission gates. Peer agent sends use it so a Stop/task_stop landing after
   * dequeue — where queue clearing can no longer see the entry — still refuses the turn.
   */
  admissionStale?: () => boolean;
  /** See AgentSession SendMessageInternalOptions.skipOnSendCompaction (entries carrying it are sealed). */
  skipOnSendCompaction?: boolean;
  /** See AgentSession SendMessageInternalOptions.skipPromptHooks (entries carrying it are sealed). */
  skipPromptHooks?: boolean;
  /**
   * Task-attempt obligation for this send. The queue owns it from insertion (onEnqueued) until
   * the entry dispatches (the session reports admission) or is removed (disposed here). Entries
   * carrying one are sealed: the token correlates to exactly one dispatch.
   */
  turnAdmission?: TurnAdmissionToken;
  /** Stop capture shared by otherwise batchable additions; caller probes remain isolated. */
  compactionAdmissionStale?: () => boolean;
  /** The original acquired storage frontier survives preflight, batching, and queue waits. */
  readCompactionAdmission?: () => Promise<Result<CompactionReplacementCapture>>;
  /** Reauthorize this manual entry only when the user explicitly selects Send now. */
  refreshCompactionAdmission?: (
    isStale: () => boolean,
    capture?: CompactionReplacementCapture
  ) => void;
}

type QueueClearCallbacks = Pick<
  QueuedMessageInternalOptions,
  "onCanceled" | "onAcceptedPreStreamFailure"
>;

/** Cancellation notifications for one removed entry (the token is disposed by the queue itself). */
function clearCallbacksFor(entry: QueueEntry): QueueClearCallbacks {
  return {
    ...(entry.onCanceled != null ? { onCanceled: entry.onCanceled } : {}),
    ...(entry.onAcceptedPreStreamFailure != null
      ? { onAcceptedPreStreamFailure: entry.onAcceptedPreStreamFailure }
      : {}),
  };
}

/**
 * The send options an entry dispatches with: its latest add's, with the entry's goal policy, and
 * without the queue boundary, which described the queue the entry waited in (a re-send picks its
 * own).
 */
function sendOptionsOf(entry: QueueEntry, latestOptions: SendMessageOptions): SendMessageOptions {
  const options = { ...latestOptions, goalInterventionPolicy: entry.goalInterventionPolicy };
  delete options.queueDispatchMode;
  return options;
}

/** The cancellation notifications of the entries that have any, in queue order. */
function clearCallbacksOfEntries(entries: readonly QueueEntry[]): QueueClearCallbacks[] {
  return entries
    .filter((entry) => entry.onCanceled != null || entry.onAcceptedPreStreamFailure != null)
    .map(clearCallbacksFor);
}

/**
 * The texts a composer restore gets for an entry: the authored texts, without the review notes
 * formatted into its messages (those come back as structured reviews).
 */
const authoredTextsOf = (entry: QueueEntry): readonly string[] => entry.authoredMessages;

/**
 * A /compact's own follow-up: prepareCompactionMessage keeps its attachments and review notes
 * only under `parsed.followUpContent` (rawCommand already holds its text), so a composer restore
 * takes them from there (Codex PRRT_kwDOPxxmWM6r_ubq).
 */
function compactionFollowUpOf(entry: QueueEntry) {
  // getCompactionFollowUpContent reads only compaction-request metadata.
  return getCompactionFollowUpContent(entry.muxMetadata as MuxMessageMetadata | undefined);
}

/**
 * Preserve the first muxMetadata per entry (see the MessageQueue docblock for the rationale). A
 * later add's reviews still go to `batchedReviews`, so a restore gives them back (a hook blocking
 * the batch, Codex PRRT_kwDOPxxmWM6rZqyS).
 */
function recordAddMetadata(entry: QueueEntry, muxMetadata: unknown): void {
  if (entry.muxMetadata === undefined) entry.muxMetadata = muxMetadata;
  else entry.batchedReviews.push(...reviewsOf(muxMetadata));
}

/**
 * The entry's metadata with the batched adds' reviews added, for a dispatch or a held re-send: the
 * transcript row shows review blocks from `muxMetadata.reviews` (Codex PRRT_kwDOPxxmWM6s3RUw).
 */
function metadataWithBatchedReviews(entry: QueueEntry): unknown {
  const meta = entry.muxMetadata;
  if (entry.batchedReviews.length === 0 || typeof meta !== "object" || meta === null) return meta;
  return { ...meta, reviews: [...reviewsOf(meta), ...entry.batchedReviews] };
}

function belongsToComposer(entry: QueueEntry): boolean {
  return entry.userAuthored && entry.cliReceipt == null;
}

/**
 * One dispatchable unit in the queue. Plain follow-up messages batch into a single
 * entry (joined text, accumulated file parts); "special" sends (compaction requests,
 * agent-skill invocations, other display-metadata sends, workspace-turn follow-ups,
 * dedupe-keyed and callback-carrying internal sends) always start their own sealed entry
 * so their metadata/callbacks stay attached to exactly one dispatch.
 */
interface QueueEntry {
  entryId: string;
  goalKind?: GoalSyntheticMessageKind;
  goalId?: string;
  taskTurnKind?: TaskTurnKind;
  messages: string[];
  /**
   * Same index as `messages`: the text the user authored for that message (its
   * SendMessageOptions.authoredText, else the message itself). Composer restores take this, so
   * review notes formatted into the message are restored only as structured reviews.
   */
  authoredMessages: string[];
  /**
   * Send ids of the entry's adds, in order (idempotent sends). The entry publishes as one row,
   * so its ids are accepted together or not at all.
   */
  sendIdentities: SendIdentity[];
  /** First muxMetadata added to this entry (never overwritten by later batched adds). */
  muxMetadata?: unknown;
  /** Reviews of later adds, whose metadata the entry did not adopt (see muxMetadata). */
  batchedReviews: ReviewNoteData[];
  latestOptions?: SendMessageOptions;
  fileParts: FilePart[];
  /**
   * The addOnce dedupe key of the entry's one add. A keyed add starts and seals its own entry, so
   * prefix removal takes whole entries: an entry mixing keyed and unkeyed adds would have to split
   * its joined texts, files, reviews and options per add.
   */
  dedupeKey?: string;
  goalInterventionPolicy?: GoalInterventionPolicy;
  dispatchMode: QueueDispatchMode;
  /**
   * Sealed entries never accept later batched messages: their callbacks/metadata
   * correlate to exactly one turn (workspace-turn follow-ups, agent skills).
   * Later messages queue as a new entry behind them instead.
   */
  sealed: boolean;
  /** Determines manual admission and policy, independently of who owns the draft. */
  userAuthored: boolean;
  /** True only for a report that continues an existing workspace turn. */
  workspaceTurnContinuation: boolean;
  addCount: number;
  syntheticCount: number;
  agentInitiatedCount: number;
  launchesTurnCount: number;
  // Per-add origins and Stop probes: dequeueNext folds each add's into the dispatched send's.
  acceptanceOrigins: Array<
    { origin: TurnAcceptanceOrigin } & Pick<
      QueuedMessageInternalOptions,
      "compactionAdmissionStale" | "refreshCompactionAdmission" | "readCompactionAdmission"
    >
  >;
  /**
   * Timestamp of the latest add batched into this entry. Dispatch exposes it so
   * goal safety can tell messages typed before a goal existed (queued while the
   * goal-creating turn was still streaming) from genuine interventions against
   * a goal the user has already seen.
   */
  lastAddedAtMs: number;
  onCanceled?: (reason: string) => Promise<void> | void;
  cliReceipt?: CliSendReceipt;
  onAccepted?: () => Promise<void> | void;
  onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
  cancelState?: { canceledBeforeAcceptance: boolean };
  cancelSignal?: AbortSignal;
  /** Pre-turn rows delivered with this entry (entries carrying them are sealed). */
  preTurnMessages?: MuxMessage[];
  /** Caller staleness probe re-checked at this entry's dispatch admission (entries carrying it are sealed). */
  admissionStale?: () => boolean;
  /** Dispatch without on-send compaction (sealed; see QueuedMessageInternalOptions). */
  skipOnSendCompaction?: boolean;
  /** Dispatch without the message.send prompt hooks (sealed; see QueuedMessageInternalOptions). */
  skipPromptHooks?: boolean;
  /** Task-attempt obligation owned by this entry until dispatch or removal (sealed). */
  turnAdmission?: TurnAdmissionToken;
}

/** Stale/withdrawn entries drain as no-ops or held input; they must not cut tools or background Bash. */
function isEntryDispatchable(entry: QueueEntry): boolean {
  return (
    entry.cancelSignal?.aborted !== true &&
    entry.admissionStale?.() !== true &&
    entry.turnAdmission?.admissionStale() !== true &&
    // dequeueNext folds each add's compaction staleness into the dispatched send's.
    !entry.acceptanceOrigins.some((add) => add.compactionAdmissionStale?.() === true)
  );
}

/**
 * Where a queue takes entry ids and the time of an add that carries no authoredAtMs. Production
 * takes the defaults; a test passes fixed sources so that ids and enqueuedAtMs, and with them a
 * replayed sequence, are deterministic.
 */
export interface MessageQueueDeps {
  newEntryId?: () => string;
  now?: () => number;
}

/**
 * FIFO queue of messages sent during active streaming.
 *
 * The queue holds ordered entries that dispatch one at a time (see dequeueNext):
 * - Plain messages batch into the newest open entry (texts joined, file parts
 *   accumulated, first muxMetadata preserved, latest options win).
 * - Display-metadata sends (compaction requests, agent-skill invocations, model one-shots,
 *   workflow results, question answers), workspace-turn follow-ups, plan-review feedback,
 *   dedupe-keyed sends and callback-carrying internal sends each start their own entry, so
 *   queueing one never blocks later sends — they simply dispatch after it (no enqueue errors).
 * - Those entries are sealed: later messages start a new entry instead of adopting their
 *   metadata, options or callbacks. A follow-up typed behind a pending /compact therefore
 *   runs as its own turn after the compaction, which runs with only its own options.
 * - User-authored and background/agent-initiated messages never share an entry,
 *   so renderer/restoration projections can omit background work precisely.
 * - Only the FIFO head's dispatch mode can cut the active stream. Tool-end sends flagged
 *   promoteAheadOfHiddenTurnEnd (sub-agent progress reports) therefore enqueue ahead of
 *   hidden turn-end predecessors, never ahead of a user-authored entry.
 *
 * Display logic:
 * - An entry whose send has a typed command (/compact, /{skill}, a model one-shot) shows that
 *   command, and Stop restores it; otherwise entries show their actual message texts.
 */
export class MessageQueue {
  private entries: QueueEntry[] = [];
  private readonly newEntryId: () => string;
  private readonly now: () => number;

  constructor(deps: MessageQueueDeps = {}) {
    this.newEntryId = deps.newEntryId ?? (() => randomUUID());
    this.now = deps.now ?? (() => Date.now());
  }

  /** Send now interrupts the active turn, not independent requests waiting behind it. Snapshot
   * only live entries before that interrupt; never revive a request a previous Stop withdrew. */
  captureReceiptedQueue() {
    const live = this.entries.filter(
      (entry) => entry.cliReceipt != null && isEntryDispatchable(entry)
    );
    return (isStale: () => boolean, capture: CompactionReplacementCapture) => {
      for (const entry of live) {
        for (const add of entry.acceptanceOrigins) {
          add.compactionAdmissionStale = isStale;
          add.readCompactionAdmission = () =>
            Promise.resolve({ success: true, data: { ...capture } });
        }
      }
    };
  }

  /** Carry queued work across only its own durably committed context reset. */
  advanceCompactionAdmission(
    predecessor: CompactionReplacementCapture,
    successor: CompactionReplacementCapture
  ): void {
    for (const entry of this.entries)
      for (const add of entry.acceptanceOrigins) {
        const read = add.readCompactionAdmission;
        if (read)
          add.readCompactionAdmission = async () => {
            const captured = await read();
            return captured.success &&
              captured.data.nonce === predecessor.nonce &&
              captured.data.generation === predecessor.generation &&
              captured.data.cancellationVersion === predecessor.cancellationVersion
              ? { success: true, data: { ...successor } }
              : captured;
          };
      }
  }

  /**
   * Check if the queue currently contains a compaction request.
   */
  hasCompactionRequest(): boolean {
    return this.entries.some((entry) => isCompactionMetadata(entry.muxMetadata));
  }

  hasWorkspaceTurn(handleId: string): boolean {
    return (
      handleId.length > 0 &&
      this.entries.some(
        (entry) =>
          isWorkspaceTurnMetadata(entry.muxMetadata) && entry.muxMetadata.taskHandleId === handleId
      )
    );
  }

  /** Queued intra-tree agent peer messages (sealed entries, one message each). */
  countAgentPeerMessageEntries(): number {
    // The dedupe-key prefix also matches triggers whose muxMetadata was replaced by a
    // workspace-turn correlation (upward sends into a delegated turn keep the peer count).
    return this.entries.filter(
      (entry) =>
        isAgentPeerMessageMetadata(entry.muxMetadata) ||
        entry.dedupeKey?.startsWith(AGENT_PEER_MESSAGE_DEDUPE_PREFIX) === true
    ).length;
  }

  private getDispatchMode(entries: readonly QueueEntry[]): QueueDispatchMode {
    if (entries.length === 0) {
      return "tool-end";
    }
    return entries.some((entry) => entry.dispatchMode === "tool-end") ? "tool-end" : "turn-end";
  }

  private nextDispatchableEntry(): QueueEntry | undefined {
    return this.entries.find(isEntryDispatchable);
  }

  hasDispatchableEntries(): boolean {
    return this.entries.some(isEntryDispatchable);
  }

  getNextDispatchableMode(): QueueDispatchMode | undefined {
    return this.nextDispatchableEntry()?.dispatchMode;
  }

  /**
   * Only eligible predecessors can supersede a new continuation. A promoted tool-end report
   * overtakes hidden turn-end entries; counting those would strip its correlation and settle
   * the delegated turn it is meant to continue. Retained manual input still belongs to the queue,
   * but refusal without streaming does not start an unrelated turn.
   */
  hasAllWorkspaceTurnContinuations(
    taskHandleId: string,
    ownerWorkspaceId: string,
    turnId: string,
    options?: { promoteAheadOfHiddenTurnEnd?: boolean }
  ): boolean {
    const predecessors = options?.promoteAheadOfHiddenTurnEnd
      ? this.entries.slice(0, this.promotedToolEndInsertIndex())
      : this.entries;
    return predecessors.every((entry) => {
      if (!isEntryDispatchable(entry)) return true;
      const metadata = entry.muxMetadata;
      return (
        isWorkspaceTurnMetadata(metadata) &&
        metadata.taskHandleId === taskHandleId &&
        metadata.ownerWorkspaceId === ownerWorkspaceId &&
        metadata.turnId === turnId
      );
    });
  }

  /**
   * Whether a tool-end add flagged promoteAheadOfHiddenTurnEnd would become the next dispatchable
   * entry (and so cut the active stream): every entry it stays behind is hidden and ineligible
   * under the same cancellation/admission checks as dispatch. User-authored entries are never passed.
   */
  promotedToolEndWouldLead(): boolean {
    return this.entries
      .slice(0, this.promotedToolEndInsertIndex())
      .every((entry) => !entry.userAuthored && !isEntryDispatchable(entry));
  }

  /**
   * Where a promoteAheadOfHiddenTurnEnd add goes: before the first live hidden turn-end entry
   * after the last user-authored entry, else at the end. A promoted entry must never sit behind a
   * live hidden turn-end entry (only the next dispatchable entry's mode can cut the stream),
   * except behind a user-authored entry, which it never passes: the user's choice governs.
   * Hidden tool-end and withdrawn entries between the two stay ahead (FIFO): a live hidden
   * tool-end entry there dispatches first and cuts on its own, and a withdrawn one cuts nothing.
   * Stopping at such an entry instead (the earlier trailing-run rule) left a promoted report
   * behind a hidden turn-end entry whenever a hidden tool-end or withdrawn entry followed it.
   */
  private promotedToolEndInsertIndex(): number {
    let floor = this.entries.length;
    while (floor > 0 && !this.entries[floor - 1].userAuthored) {
      floor -= 1;
    }
    const firstBlocking = this.entries.findIndex(
      (entry, index) =>
        index >= floor && entry.dispatchMode === "turn-end" && isEntryDispatchable(entry)
    );
    return firstBlocking === -1 ? this.entries.length : firstBlocking;
  }

  /**
   * Whether the next dispatchable entry continues the exact workspace turn correlation.
   */
  hasNextWorkspaceTurnContinuation(
    taskHandleId: string,
    ownerWorkspaceId: string,
    turnId: string
  ): boolean {
    const metadata = this.nextDispatchableEntry()?.muxMetadata;
    return (
      isWorkspaceTurnMetadata(metadata) &&
      metadata.taskHandleId === taskHandleId &&
      metadata.ownerWorkspaceId === ownerWorkspaceId &&
      metadata.turnId === turnId
    );
  }

  /**
   * Next dispatchable entry's cut-attribution view: its first muxMetadata plus dispatch mode.
   *
   * Soundness of metadata-based cut attribution rests on the sealing invariant
   * (see class docblock): workspace-turn entries are sealed at add time and
   * batching additionally requires matching userAuthored, so a manual user
   * message can never hide inside an entry whose muxMetadata is workspace-turn
   * metadata.
   */
  getNextQueueCutCandidate():
    | { entryId: string; muxMetadata: unknown; dispatchMode: QueueDispatchMode }
    | undefined {
    const head = this.nextDispatchableEntry();
    if (head == null) {
      return undefined;
    }
    return {
      entryId: head.entryId,
      muxMetadata: head.muxMetadata,
      dispatchMode: head.dispatchMode,
    };
  }

  /**
   * Bash-monitor wakes inherit an open delegated turn's correlation at dispatch.
   */
  isNextEntryBashMonitorWake(): boolean {
    const muxMetadata = this.nextDispatchableEntry()?.muxMetadata;
    if (typeof muxMetadata !== "object" || muxMetadata === null) return false;
    return (muxMetadata as Record<string, unknown>).type === "bash-monitor-wake";
  }

  /**
   * Effective dispatch mode across pending entries: any entry queued for tool-end
   * makes the whole queue dispatch at tool-end (sticky, matching pre-entry behavior),
   * otherwise turn-end. Empty queue reports the tool-end default.
   */
  getQueueDispatchMode(): QueueDispatchMode {
    return this.getDispatchMode(this.entries);
  }

  /**
   * Dispatch mode for user-visible entries only. Backend-initiated maintenance/wake
   * messages should not change the queue badge shown beside the user's own follow-up.
   * Derived from the entry the next drain actually sends, so a withdrawn head cannot show a
   * boundary the live message will not dispatch at.
   */
  getVisibleQueueDispatchMode(): QueueDispatchMode {
    return this.getVisibleEntries().length > 0
      ? (this.getNextDispatchableMode() ?? "tool-end")
      : "tool-end";
  }

  /**
   * Remove workspace-turn metadata from entries that now follow an unrelated predecessor.
   *
   * Queue reordering can move user input ahead of a report after the report was enqueued.
   * Clear the correlation callbacks with the metadata so the stale report cannot settle
   * the superseded workspace turn when it later dispatches.
   */
  private revalidateWorkspaceTurnCorrelations(): void {
    let hasUnrelatedPredecessor = false;
    let priorCorrelation: WorkspaceTurnMetadata | undefined;

    for (const entry of this.entries) {
      // Withdrawn entries drain as no-ops: neither predecessors nor correlation holders, as in
      // hasAllWorkspaceTurnContinuations.
      if (!isEntryDispatchable(entry)) continue;
      const metadata = isWorkspaceTurnMetadata(entry.muxMetadata) ? entry.muxMetadata : undefined;
      const matchesPriorCorrelation =
        metadata != null &&
        !hasUnrelatedPredecessor &&
        (priorCorrelation == null ||
          (metadata.taskHandleId === priorCorrelation.taskHandleId &&
            metadata.ownerWorkspaceId === priorCorrelation.ownerWorkspaceId &&
            metadata.turnId === priorCorrelation.turnId));

      if (metadata == null) {
        hasUnrelatedPredecessor = true;
      } else if (!matchesPriorCorrelation) {
        hasUnrelatedPredecessor = true;
        if (entry.workspaceTurnContinuation) {
          // Mirror WorkspaceService.stripWorkspaceTurnCorrelation for entries whose correlation
          // goes stale while QUEUED: a peer trigger keeps its machine-notification identity
          // (downgraded to plain peer attribution). Owner handle-settling callbacks are dropped.
          const peerTrigger = getValidAgentPeerTriggerMeta(metadata.agentPeerMessageTrigger);
          entry.muxMetadata =
            peerTrigger != null ? { type: "agent-peer-message", ...peerTrigger } : undefined;
          // A sender's receipt survives the downgrade; it does not settle the delegated owner.
          if (entry.cliReceipt == null) {
            entry.onCanceled = undefined;
            entry.onAcceptedPreStreamFailure = undefined;
          }
        }
      } else {
        priorCorrelation ??= metadata;
      }
    }
  }

  /**
   * Update the dispatch boundary for every user-visible queued entry represented by the
   * aggregate queued-message card. Hidden synthetic/background entries keep their own mode.
   */
  setVisibleQueueDispatchMode(mode: QueueDispatchMode): boolean {
    const visibleEntries: QueueEntry[] = [];
    const hiddenEntries: QueueEntry[] = [];
    for (const entry of this.entries) {
      if (belongsToComposer(entry)) {
        entry.dispatchMode = mode;
        visibleEntries.push(entry);
      } else {
        hiddenEntries.push(entry);
      }
    }
    if (visibleEntries.length === 0) {
      return false;
    }

    // The user explicitly chose when the aggregate visible card should dispatch. Keep those
    // entries together at the FIFO head so a hidden predecessor cannot contradict that choice.
    this.entries = [...visibleEntries, ...hiddenEntries];
    this.revalidateWorkspaceTurnCorrelations();
    return true;
  }

  /**
   * Add a message to the queue. Plain messages batch into the newest open entry;
   * special sends start their own entry (see class docblock). Never throws.
   */
  add(
    message: string,
    options?: SendMessageOptions & { fileParts?: FilePart[] },
    internal?: QueuedMessageInternalOptions
  ): boolean {
    return this.addInternal(message, options, internal) != null;
  }

  /**
   * Whether a message queued via {@link addOnce} with this dedupe key is still pending.
   * Keys release when their entry dispatches or the queue is cleared.
   */
  hasDedupeKey(dedupeKey: string): boolean {
    return this.entries.some((entry) => entry.dedupeKey === dedupeKey);
  }

  /** Whether the entry is still queued (neither dispatched nor removed). */
  hasEntry(entryId: string): boolean {
    return this.entries.some((entry) => entry.entryId === entryId);
  }

  /** Identity of the queued entry holding this addOnce key, for the enqueuer's own bookkeeping. */
  getEntryIdByDedupeKey(dedupeKey: string): string | undefined {
    return this.entries.find((entry) => entry.dedupeKey === dedupeKey)?.entryId;
  }

  /**
   * Whether the queue's only content is the single message queued under this dedupe key (a keyed
   * add owns its entry). Used to supersede low-value scheduled entries (heartbeats) when real
   * input arrives, so the input does not wait behind a check-in turn.
   */
  holdsOnlyDedupeKey(dedupeKey: string): boolean {
    return this.entries.length === 1 && this.entries[0].dedupeKey === dedupeKey;
  }

  /**
   * Add a message to the queue once, keyed by dedupeKey.
   * Returns true if the message was queued.
   */
  addOnce(
    message: string,
    options?: SendMessageOptions & { fileParts?: FilePart[] },
    dedupeKey?: string,
    internal?: QueuedMessageInternalOptions
  ): boolean {
    if (dedupeKey !== undefined && this.hasDedupeKey(dedupeKey)) {
      return false;
    }

    return this.addInternal(message, options, internal, dedupeKey) != null;
  }

  /** Returns the entry the message landed in, or undefined when nothing was queued. */
  private addInternal(
    message: string,
    options?: SendMessageOptions & { fileParts?: FilePart[] },
    internal?: QueuedMessageInternalOptions,
    dedupeKey?: string
  ): QueueEntry | undefined {
    const trimmedMessage = message.trim();
    const hasFiles = options?.fileParts && options.fileParts.length > 0;

    // Reject if both text and file parts are empty
    if (trimmedMessage.length === 0 && !hasFiles) {
      return undefined;
    }

    // An id already queued is not queued twice: the queued copy carries it, and its row accepts it
    // once. Any other overlap with queued ids (another payload, or a re-send that is only partly
    // queued) is queued on its own, never batched into a row with the other copy: the in-lock check
    // at its publication then refuses it whole, held.
    const incomingSendIds = internal?.sendIdentities ?? [];
    const queuedDigests = new Map(
      this.entries.flatMap((queued) => queued.sendIdentities.map((x) => [x.id, x.digest] as const))
    );
    if (
      incomingSendIds.length > 0 &&
      incomingSendIds.every((identity) => queuedDigests.get(identity.id) === identity.digest)
    ) {
      return undefined;
    }
    const overlapsQueuedSendIds = incomingSendIds.some((identity) =>
      queuedDigests.has(identity.id)
    );

    const incomingHasAcceptedCallbacks =
      internal?.onAccepted != null ||
      internal?.onAcceptedPreStreamFailure != null ||
      internal?.onCanceled != null ||
      internal?.cancelSignal != null;
    const incomingIsUserAuthored =
      internal?.synthetic !== true && internal?.agentInitiated !== true;
    // Sealed entries must own their turn end-to-end: workspace-turn metadata and
    // internal callbacks correlate to exactly one dispatch, and display metadata
    // must not leak onto batched follow-ups.
    const incomingIsSealed =
      internal?.cliReceipt != null ||
      internal?.sealed === true ||
      overlapsQueuedSendIds ||
      // A keyed add owns its entry, so prefix removal takes exactly the keyed send.
      dedupeKey !== undefined ||
      // Compactions, agent skills, model one-shots, workflow results and question answers.
      hasDisplayMetadata(options?.muxMetadata) ||
      isWorkspaceTurnMetadata(options?.muxMetadata) ||
      isPlanReviewMetadata(options?.muxMetadata) ||
      hasSnapshotRefs(options?.muxMetadata) ||
      // Pre-turn rows must stay 1:1 with their triggering text: batching two
      // agent messages would join their triggers while both payload rows pile
      // onto one entry, and the payloads would then persist adjacently.
      (internal?.preTurnMessages?.length ?? 0) > 0 ||
      // A staleness probe gates exactly one dispatch; batching would let one
      // sender's stop-refusal veto unrelated queued messages.
      internal?.admissionStale != null ||
      // The on-send compaction opt-out applies to exactly the guarded send that asked for it.
      internal?.skipOnSendCompaction === true ||
      // A prompt-hook opt-out (a Stop continuation) must not lend itself to other input.
      internal?.skipPromptHooks === true ||
      internal?.turnAdmission != null ||
      internal?.goalKind != null ||
      // Task-turn provenance classifies one dispatch; batching would lend it to other messages.
      internal?.taskTurnKind != null ||
      // An ACP prompt's turn binds the one dispatch that carries its correlation (#5170):
      // batching would drop that correlation or lend it to other messages.
      options?.acpPromptId != null ||
      incomingHasAcceptedCallbacks;
    const incomingMode = options?.queueDispatchMode ?? "tool-end";

    const tail = this.entries[this.entries.length - 1];
    let entry: QueueEntry;
    if (
      tail !== undefined &&
      !tail.sealed &&
      !incomingIsSealed &&
      tail.userAuthored === incomingIsUserAuthored
    ) {
      entry = tail;
      // tool-end is sticky within an entry; turn-end never downgrades an entry
      // that something already queued for tool-end dispatch.
      if (incomingMode === "tool-end") {
        entry.dispatchMode = "tool-end";
      }
    } else {
      entry = {
        entryId: this.newEntryId(),
        messages: [],
        authoredMessages: [],
        fileParts: [],
        batchedReviews: [],
        // A keyed add is sealed, so it always creates its entry.
        dedupeKey,
        sendIdentities: [],
        dispatchMode: incomingMode,
        sealed: incomingIsSealed,
        userAuthored: incomingIsUserAuthored,
        workspaceTurnContinuation: internal?.workspaceTurnContinuation === true,
        goalKind: internal?.goalKind,
        goalId: internal?.goalId,
        taskTurnKind: internal?.taskTurnKind,
        // Each of these seals its add, so only the add that creates an entry carries one.
        onCanceled: internal?.onCanceled,
        cliReceipt: internal?.cliReceipt,
        onAccepted: internal?.onAccepted,
        onAcceptedPreStreamFailure: internal?.onAcceptedPreStreamFailure,
        cancelSignal: internal?.cancelSignal,
        admissionStale: internal?.admissionStale,
        skipOnSendCompaction: internal?.skipOnSendCompaction,
        skipPromptHooks: internal?.skipPromptHooks,
        preTurnMessages: internal?.preTurnMessages,
        turnAdmission: internal?.turnAdmission,
        addCount: 0,
        syntheticCount: 0,
        agentInitiatedCount: 0,
        launchesTurnCount: 0,
        acceptanceOrigins: [],
        // 0, not Date.now(): every add (including the entry-creating one)
        // folds its authoring time in below via max(); seeding with the
        // creation wall clock would swallow an authoredAtMs captured before
        // slow send preflight, defeating the pre-goal queue-race guard.
        lastAddedAtMs: 0,
      };
      this.entries.push(entry);
      // The queue owns a task-attempt obligation from insertion until dispatch or removal.
      entry.turnAdmission?.onEnqueued();
    }
    const createdNewEntry = entry !== tail;

    // Explicit pause is sticky within an entry (a batched steer must not unpause).
    entry.goalInterventionPolicy =
      entry.goalInterventionPolicy === "pause" || options?.goalInterventionPolicy === "pause"
        ? "pause"
        : (options?.goalInterventionPolicy ?? entry.goalInterventionPolicy);

    // Add text message if non-empty
    if (trimmedMessage.length > 0) {
      entry.messages.push(trimmedMessage);
      entry.authoredMessages.push((options?.authoredText ?? trimmedMessage).trim());
    }
    entry.sendIdentities.push(...incomingSendIds);

    if (options) {
      // authoredText describes this add only: it must not ride along as the entry's options.
      const { fileParts, authoredText, ...restOptions } = options;

      recordAddMetadata(entry, options.muxMetadata);
      entry.latestOptions = restOptions;
      entry.fileParts.push(...(fileParts ?? []));
    }
    // The dispatch outcome a later add shares does not seal it: the latest add's state wins.
    if (internal?.cancelState != null) {
      entry.cancelState = internal.cancelState;
    }
    entry.addCount += 1;
    entry.acceptanceOrigins.push({
      origin: internal?.acceptanceOrigin ?? "manual",
      compactionAdmissionStale: internal?.compactionAdmissionStale,
      readCompactionAdmission: internal?.readCompactionAdmission,
      refreshCompactionAdmission: internal?.refreshCompactionAdmission,
    });
    // Codex security P2 (PRRT_kwDOPxxmWM6b_OS9): batched sends can finish
    // preflight out of authoring order. Keep the NEWEST authoring time for
    // the entry — a plain overwrite would let an older pre-goal message mask
    // a later post-goal stop/correction, satisfying the pre-goal guard and
    // granting the agent another autonomous turn despite the intervention.
    entry.lastAddedAtMs = Math.max(entry.lastAddedAtMs, internal?.authoredAtMs ?? this.now());
    if (internal?.synthetic === true) {
      entry.syntheticCount += 1;
    }
    if (internal?.agentInitiated === true) {
      entry.agentInitiatedCount += 1;
    }
    entry.launchesTurnCount += Number(launchesTurnOf(internal));

    // Reorder only after muxMetadata/callbacks are populated: correlation revalidation must see
    // the promoted entry's own workspace-turn metadata, or skipped same-turn continuations would
    // be stripped as if an unrelated message had overtaken them.
    if (
      createdNewEntry &&
      internal?.promoteAheadOfHiddenTurnEnd === true &&
      entry.dispatchMode === "tool-end"
    ) {
      this.promoteAheadOfHiddenTurnEndPredecessors(entry);
    }

    return entry;
  }

  /**
   * Move a freshly pushed tool-end entry ahead of the hidden turn-end entries that would keep it
   * from cutting (see QueuedMessageInternalOptions.promoteAheadOfHiddenTurnEnd and
   * promotedToolEndInsertIndex). Never passes a user-authored entry.
   */
  private promoteAheadOfHiddenTurnEndPredecessors(entry: QueueEntry): void {
    // Only addInternal calls this, for the tool-end entry it just pushed.
    const currentIndex = this.entries.length - 1;
    // The new entry is the tail, so the insertion point is measured over its predecessors.
    this.entries.pop();
    const insertIndex = this.promotedToolEndInsertIndex();
    this.entries.splice(insertIndex, 0, entry);
    if (insertIndex === currentIndex) {
      return;
    }
    // The skipped entries now follow an unrelated predecessor (same as prioritizeNextUserEntry).
    this.revalidateWorkspaceTurnCorrelations();
  }

  /**
   * Entries containing user-originated input. Fully synthetic entries (background
   * monitor wakes, scheduled maintenance, internal follow-ups) remain dispatchable
   * but must not appear in or restore over the user's composer.
   */
  private getVisibleEntries(): QueueEntry[] {
    return this.entries.filter(belongsToComposer);
  }

  /** The entry's artifact-send metadata (Artifacts M5b); entries carrying it are sealed sends. */
  private artifactInteractionOf(entry: QueueEntry): ArtifactInteractionMetadata | undefined {
    const value = (entry.muxMetadata as { artifactInteraction?: unknown } | undefined)
      ?.artifactInteraction;
    if (value === undefined || entry.messages.length !== 1) return undefined;
    const parsed = ArtifactInteractionMetadataSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }

  private getMessagesForEntries(entries: readonly QueueEntry[]): string[] {
    return entries.flatMap((entry) => entry.messages);
  }

  private getDisplayTextForEntries(
    entries: readonly QueueEntry[],
    textsOf: (entry: QueueEntry) => readonly string[] = (entry) => entry.messages
  ): string {
    return entries
      .map((entry) => {
        // A send with a typed command is sealed, so the command speaks for the whole entry.
        const command = typedCommandOf(entry.muxMetadata);
        if (command !== undefined) return command;
        return textsOf(entry)
          .filter((text) => text.length > 0)
          .join("\n");
      })
      .filter((text) => text.length > 0)
      .join("\n");
  }

  private getFilePartsForEntries(entries: readonly QueueEntry[]): FilePart[] {
    return entries.flatMap((entry) => [
      ...(compactionFollowUpOf(entry)?.fileParts ?? []),
      ...entry.fileParts,
    ]);
  }

  private getReviewsForEntries(entries: readonly QueueEntry[]): ReviewNoteData[] | undefined {
    const reviews = entries.flatMap((entry) => [
      ...(compactionFollowUpOf(entry)?.reviews ?? []),
      ...reviewsOf(entry.muxMetadata),
      ...entry.batchedReviews,
    ]);
    return reviews.length > 0 ? reviews : undefined;
  }

  /** Get all queued message texts across entries (including synthetic entries). */
  getMessages(): string[] {
    return this.getMessagesForEntries(this.entries);
  }

  /** Get user-visible queued message texts for the renderer/composer. */
  getVisibleMessages(): string[] {
    return this.getMessagesForEntries(this.getVisibleEntries());
  }

  /**
   * Get display text for queued messages.
   * - An entry with a typed command shows it (/compact, /{skill}, a model one-shot)
   * - Otherwise entries show their actual message texts, joined with newlines
   */
  getDisplayText(): string {
    return this.getDisplayTextForEntries(this.entries);
  }

  /** Get display text for user-visible entries only. */
  getVisibleDisplayText(): string {
    // An artifact send shows the text the user confirmed, not its model-facing payload.
    return this.getDisplayTextForEntries(this.getVisibleEntries(), (entry) => {
      const interaction = this.artifactInteractionOf(entry);
      return interaction != null ? [interaction.text] : entry.messages;
    });
  }

  /**
   * Metadata of the visible queue when it is exactly one artifact send, so the renderer can show
   * it like the sent message. With other visible entries the display text covers it instead.
   */
  getVisibleArtifactInteraction(): ArtifactInteractionMetadata | undefined {
    const visible = this.getVisibleEntries();
    return visible.length === 1 ? this.artifactInteractionOf(visible[0]) : undefined;
  }

  /** Get accumulated file parts across all entries. */
  getFileParts(): FilePart[] {
    return this.getFilePartsForEntries(this.entries);
  }

  /** Get accumulated file parts for user-visible entries only. */
  getVisibleFileParts(): FilePart[] {
    return this.getFilePartsForEntries(this.getVisibleEntries());
  }

  /** Get reviews across user-visible entries' metadata only. */
  getVisibleReviews(): ReviewNoteData[] | undefined {
    return this.getReviewsForEntries(this.getVisibleEntries());
  }

  /** ACP prompt ids of all queued entries, in queue order (an ACP entry is sealed to one prompt). */
  /** Send ids of every queued add, in queue order (see AgentSession.getPendingSendIds). */
  getSendIdentities(): SendIdentity[] {
    return this.entries.flatMap((entry) => entry.sendIdentities);
  }

  /** Send ids of the user-visible entries, in queue order. */
  getVisibleSendIds(): string[] {
    return this.getVisibleEntries().flatMap((entry) => entry.sendIdentities.map(({ id }) => id));
  }

  getAcpPromptIds(): string[] {
    return this.entries.flatMap((entry) => entry.latestOptions?.acpPromptId ?? []);
  }

  /** Stop restores authored input, including an entry already dequeued into preparation. */
  getInputForRestore(): QueuedInput | undefined {
    return this.inputForRestore(this.entries);
  }

  /**
   * {@link getInputForRestore} per restorable entry, with the entry's send ids (one entry
   * publishes as one row, so its ids go together).
   */
  getInputsForRestore(): Array<{
    text: string;
    fileParts?: FilePart[];
    reviews?: ReviewNoteData[];
    sendIds: string[];
  }> {
    return this.restorableEntries(this.entries).map((entry) => {
      const reviews = this.getReviewsForEntries([entry]);
      const fileParts = this.getFilePartsForEntries([entry]);
      return {
        text: this.getDisplayTextForEntries([entry], authoredTextsOf),
        ...(fileParts.length > 0 ? { fileParts } : {}),
        ...(reviews ? { reviews } : {}),
        sendIds: entry.sendIdentities.map(({ id }) => id),
      };
    });
  }

  /**
   * Each restorable entry's send (see {@link manualSend}), for the same entries and at the same
   * moment as {@link getInputForRestore}: Stop keeps them as held input until a composer takes
   * the restored input (AgentSession.restoreQueueToInput, #4448).
   */
  getRestorableManualSends(): RefusedManualSend[] {
    return this.restorableEntries(this.entries).flatMap((entry) => this.manualSend(entry) ?? []);
  }

  /** The user's own manual input that Stop may restore. */
  private restorableEntries(entries: readonly QueueEntry[]): QueueEntry[] {
    return entries.filter(
      (entry) =>
        belongsToComposer(entry) &&
        this.getAcceptanceOrigin(entry) === "manual" &&
        !entry.cancelSignal?.aborted &&
        entry.admissionStale?.() !== true &&
        // A task-stale entry is kept as held input instead (getTaskStaleManualSends): never both.
        entry.turnAdmission?.admissionStale() !== true
    );
  }

  private inputForRestore(entries: readonly QueueEntry[]): QueuedInput | undefined {
    const restorable = this.restorableEntries(entries);
    return restorable.length > 0
      ? {
          // Authored text, not the provider-facing message: reviews formatted into a message
          // come back as `reviews` below, so the composer would otherwise hold them twice.
          text: this.getDisplayTextForEntries(restorable, authoredTextsOf),
          fileParts: this.getFilePartsForEntries(restorable),
          reviews: this.getReviewsForEntries(restorable),
        }
      : undefined;
  }

  /** Whether a user-visible queued entry is a compaction request. */
  hasVisibleCompactionRequest(): boolean {
    return this.getVisibleEntries().some((entry) => isCompactionMetadata(entry.muxMetadata));
  }

  /**
   * Cancellation callbacks for every pending entry, in queue order.
   * Callers must notify each one when clearing the queue.
   */
  getClearCallbacks(): QueueClearCallbacks[] {
    return clearCallbacksOfEntries(this.entries);
  }

  /** Editing the visible card withdraws only the sends whose text the composer gets back. */
  clearComposer(): QueueClearCallbacks[] {
    const removed = this.getVisibleEntries();
    this.entries = this.entries.filter((entry) => !belongsToComposer(entry));
    for (const entry of removed) entry.turnAdmission?.onDisposed("canceled-before-admission");
    return clearCallbacksOfEntries(removed);
  }

  /**
   * Remove only the entry pinned to this workspace-turn handle, leaving unrelated
   * queued messages intact (interrupting a queued turn must not drop user input).
   * Returns the removed entry's cancellation callbacks, or null when no entry matches.
   */
  removeWorkspaceTurn(handleId: string): QueueClearCallbacks | null {
    if (handleId.length === 0) {
      return null;
    }
    const index = this.entries.findIndex(
      (entry) =>
        isWorkspaceTurnMetadata(entry.muxMetadata) && entry.muxMetadata.taskHandleId === handleId
    );
    if (index === -1) {
      return null;
    }
    const [entry] = this.entries.splice(index, 1);
    entry.turnAdmission?.onDisposed("canceled-before-admission");
    return clearCallbacksFor(entry);
  }

  /**
   * Remove exactly the queued entry identified by a {@link peekNext} capture (the dequeue gate
   * refusing a stale task-attempt obligation before any turn is claimed); its token is disposed
   * as refused. Returns the entry's cancellation callbacks, or null when the head moved since
   * the capture.
   */
  removeEntry(identity: unknown): QueueClearCallbacks | null {
    const index = this.entries.findIndex((entry) => entry === identity);
    if (index === -1) return null;
    const [entry] = this.entries.splice(index, 1);
    entry.turnAdmission?.onDisposed("refused");
    return clearCallbacksFor(entry);
  }

  /**
   * Remove the queued entries whose dedupe key has the given prefix. A keyed add owns its entry,
   * so each match removes exactly that send.
   */
  removeByDedupeKeyPrefix(prefix: string): {
    removedCount: number;
    callbacks: QueueClearCallbacks[];
  } {
    if (prefix.length === 0) {
      return { removedCount: 0, callbacks: [] };
    }
    const removed = this.entries.filter((entry) => entry.dedupeKey?.startsWith(prefix) === true);
    this.entries = this.entries.filter((entry) => !removed.includes(entry));
    for (const entry of removed) {
      entry.turnAdmission?.onDisposed("canceled-before-admission");
    }
    return { removedCount: removed.length, callbacks: clearCallbacksOfEntries(removed) };
  }

  /**
   * Move the oldest user-authored entry to the head so an explicit user "Send now"
   * action cannot be blocked by hidden synthetic/background work queued before it.
   * Returns false when no user-authored entry is pending.
   */
  prioritizeNextUserEntry(): boolean {
    const index = this.entries.findIndex(belongsToComposer);
    if (index === -1) {
      return false;
    }
    if (index > 0) {
      const [entry] = this.entries.splice(index, 1);
      this.entries.unshift(entry);
      this.revalidateWorkspaceTurnCorrelations();
    }
    return true;
  }

  private getAcceptanceOrigin(entry: QueueEntry): TurnAcceptanceOrigin {
    return entry.acceptanceOrigins.every((add) => add.origin === "automatic")
      ? "automatic"
      : "manual";
  }

  /** Capture before admission publication; observers may remove or reorder the head. */
  peekNext():
    | {
        identity: object;
        muxMetadata: unknown;
        acceptanceOrigin: TurnAcceptanceOrigin;
        inputForRestore: () => QueuedInput | undefined;
        /** The send behind {@link inputForRestore}, when it has one (Stop holds it, #4448). */
        sendForRestore: () => RefusedManualSend | undefined;
        /** The entry's original send when it is the user's manual input (the dequeue gate holds it). */
        refusedManualSend: () => RefusedManualSend | undefined;
        /** The entry's task-attempt obligation, checked by the dequeue gate before admission. */
        turnAdmission: TurnAdmissionToken | undefined;
      }
    | undefined {
    const entry = this.entries[0];
    return entry
      ? {
          identity: entry,
          muxMetadata: entry.muxMetadata,
          acceptanceOrigin: this.getAcceptanceOrigin(entry),
          inputForRestore: () => this.inputForRestore([entry]),
          sendForRestore: () =>
            this.restorableEntries([entry]).length > 0 ? this.manualSend(entry) : undefined,
          refusedManualSend: () => this.refusedManualSend(entry),
          turnAdmission: entry.turnAdmission,
        }
      : undefined;
  }

  /**
   * Manual user input whose task-attempt admission went stale while it waited (its attempt was
   * released, closed or superseded). Stop's composer restore skips stale entries, because that
   * staleness refuses their EXECUTION; the input still belongs to the user, so the session keeps
   * it as held input (see AgentSession.restoreQueueToInput). Each comes with the dequeue gate's
   * refusal for it when the token names one (read-only consultation).
   */
  getTaskStaleManualSends(): Array<{ send: RefusedManualSend; refusal: string | undefined }> {
    return this.entries.flatMap((entry) => {
      if (entry.turnAdmission?.admissionStale() !== true) return [];
      const send = this.refusedManualSend(entry);
      if (send == null) return [];
      const decision = entry.turnAdmission.resolveDispatch?.();
      return [{ send, refusal: typeof decision === "object" ? decision.refuse : undefined }];
    });
  }

  private refusedManualSend(entry: QueueEntry): RefusedManualSend | undefined {
    // Same selection as a Stop restore minus the staleness probe (that probe is what refused it):
    // only the user's own manual input is held; automatic and synthetic sends are just refused.
    if (
      !belongsToComposer(entry) ||
      this.getAcceptanceOrigin(entry) !== "manual" ||
      entry.cancelSignal?.aborted === true
    ) {
      return undefined;
    }
    // Only token-carrying entries are refused at dispatch, and those are sealed: one add per
    // entry, so its latest options are exactly the options of the one send it holds.
    assert(entry.turnAdmission != null, "only task-attempt entries are refused at dispatch");
    assert(entry.addCount === 1, "a refused task-attempt entry holds exactly one send");
    assert(entry.latestOptions != null, "a manual queued send keeps its send options");
    return this.manualSend(entry);
  }

  /**
   * The send an entry holds, as {@link dequeueNext} would send it (joined texts with the latest
   * options, first metadata, all file parts), plus its display data. Undefined when it has no
   * send options to re-send with. Every entry has something to send: an add with neither text
   * nor files is refused, and removals take whole entries.
   */
  private manualSend(entry: QueueEntry): RefusedManualSend | undefined {
    if (entry.latestOptions == null) return undefined;
    const options = sendOptionsOf(entry, entry.latestOptions);
    const authoredText = entry.authoredMessages.join("\n");
    return {
      message: entry.messages.join("\n"),
      options: {
        ...options,
        muxMetadata: metadataWithBatchedReviews(entry),
        ...(entry.fileParts.length > 0 ? { fileParts: entry.fileParts } : {}),
        // Kept so a re-send that is queued and refused again is held with the same display text.
        ...(authoredText !== entry.messages.join("\n") ? { authoredText } : {}),
      },
      displayText: this.getDisplayTextForEntries([entry], authoredTextsOf),
      attachmentCount: entry.fileParts.length,
      reviewCount: this.getReviewsForEntries([entry])?.length ?? 0,
      ...sendIdentitiesOf(entry),
    };
  }

  /**
   * Remove the first entry and return its combined message and options for sending.
   * Later entries stay queued and dispatch on subsequent drains (FIFO).
   * Caller must check {@link isEmpty} first.
   */
  dequeueNext(): {
    /** Identity of the dispatched entry (matches the queue-cut receipt keyed at cut time). */
    entryId?: string;
    message: string;
    options?: SendMessageOptions & { fileParts?: FilePart[] };
    internal?: QueuedMessageInternalOptions;
    /** Timestamp of the latest add batched into this entry (see QueueEntry.lastAddedAtMs). */
    enqueuedAtMs?: number;
  } {
    const entry = this.entries.shift();
    if (entry === undefined) {
      return { message: "" };
    }

    const joinedMessages = entry.messages.join("\n");
    const options = entry.latestOptions
      ? {
          ...sendOptionsOf(entry, entry.latestOptions),
          // First metadata takes precedence (display-metadata sends are sealed, so it is theirs
          // alone). Later adds' reviews join it: the transcript draws review cards from it
          // (Codex PRRT_kwDOPxxmWM6s3-n2).
          muxMetadata: metadataWithBatchedReviews(entry),
          fileParts: entry.fileParts.length > 0 ? entry.fileParts : undefined,
        }
      : undefined;

    // Every queued entry holds at least the add that created it.
    const allAddsAreSynthetic = entry.syntheticCount === entry.addCount;
    const allAddsAreAgentInitiated = entry.agentInitiatedCount === entry.addCount;
    const automaticAcceptance = this.getAcceptanceOrigin(entry) === "automatic";
    // Stop fences every add without sealing ordinary follow-ups: the dispatched send is stale
    // when any add's probe reads stale.
    const admissionStale = entry.acceptanceOrigins.some((add) => add.compactionAdmissionStale)
      ? () =>
          entry.admissionStale?.() === true ||
          entry.acceptanceOrigins.some((add) => add.compactionAdmissionStale?.() === true)
      : entry.admissionStale;
    const readCompactionAdmission = entry.acceptanceOrigins.some(
      (add) => add.readCompactionAdmission
    )
      ? async (): Promise<Result<CompactionReplacementCapture>> => {
          const captures = await Promise.all(
            entry.acceptanceOrigins.map(
              (add) => add.readCompactionAdmission?.() ?? Promise.resolve(undefined)
            )
          );
          const first = captures.find((capture) => capture !== undefined);
          if (!first?.success) return first ?? Err("Queued admission has no captured frontier.");
          // A batch cannot promote an older add into a newer add's replacement authority.
          if (
            captures.some(
              (capture) =>
                capture &&
                (!capture.success ||
                  capture.data.nonce !== first.data.nonce ||
                  capture.data.generation !== first.data.generation ||
                  capture.data.cancellationVersion !== first.data.cancellationVersion)
            )
          )
            return Err("Queued admission spans different Stop frontiers.");
          return first;
        }
      : undefined;
    const refreshCompactionAdmission =
      readCompactionAdmission ||
      entry.acceptanceOrigins.some(
        (add) => add.origin === "manual" && add.refreshCompactionAdmission
      )
        ? (isStale: () => boolean, capture?: CompactionReplacementCapture) => {
            for (const add of entry.acceptanceOrigins) {
              if (add.origin !== "manual") continue;
              if (capture)
                add.readCompactionAdmission = () =>
                  Promise.resolve({ success: true, data: capture });
              add.refreshCompactionAdmission?.(isStale, capture);
            }
          }
        : undefined;
    const internal: QueuedMessageInternalOptions = {
      ...sendIdentitiesOf(entry, true),
      ...(automaticAcceptance ? { acceptanceOrigin: "automatic" as const } : {}),
      ...(allAddsAreSynthetic ? { synthetic: true } : {}),
      ...(allAddsAreAgentInitiated ? { agentInitiated: true } : {}),
      // A batch that mixes a launch with other input runs within the last launch's tools.
      ...launchesTurnFields(entry.launchesTurnCount === entry.addCount),
      ...(entry.goalKind != null ? { goalKind: entry.goalKind, goalId: entry.goalId } : {}),
      ...(entry.taskTurnKind != null ? { taskTurnKind: entry.taskTurnKind } : {}),
      ...(entry.onCanceled != null ? { onCanceled: entry.onCanceled } : {}),
      ...(entry.cancelState != null ? { cancelState: entry.cancelState } : {}),
      ...(entry.cancelSignal != null ? { cancelSignal: entry.cancelSignal } : {}),
      ...(entry.cliReceipt != null ? { cliReceipt: entry.cliReceipt } : {}),
      ...(entry.onAccepted != null ? { onAccepted: entry.onAccepted } : {}),
      ...(entry.onAcceptedPreStreamFailure != null
        ? { onAcceptedPreStreamFailure: entry.onAcceptedPreStreamFailure }
        : {}),
      ...(entry.preTurnMessages != null && entry.preTurnMessages.length > 0
        ? { preTurnMessages: entry.preTurnMessages }
        : {}),
      ...(admissionStale != null ? { admissionStale } : {}),
      ...(entry.skipOnSendCompaction === true ? { skipOnSendCompaction: true } : {}),
      ...(entry.skipPromptHooks === true ? { skipPromptHooks: true } : {}),
      ...(entry.turnAdmission != null ? { turnAdmission: entry.turnAdmission } : {}),
      ...(readCompactionAdmission != null ? { readCompactionAdmission } : {}),
      ...(refreshCompactionAdmission != null ? { refreshCompactionAdmission } : {}),
    };

    return {
      entryId: entry.entryId,
      message: joinedMessages,
      options,
      // A plain user send dispatches with no internal options.
      internal: Object.keys(internal).length > 0 ? internal : undefined,
      enqueuedAtMs: entry.lastAddedAtMs,
    };
  }

  /**
   * Clear all queued entries. Callers that need to notify canceled entries must
   * capture {@link getClearCallbacks} beforehand.
   */
  clear(): void {
    for (const entry of this.entries) {
      entry.turnAdmission?.onDisposed("canceled-before-admission");
    }
    this.entries = [];
  }

  /**
   * Check if queue is empty (no pending entries).
   */
  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /**
   * Whether the user's own manual input is queued, including an entry whose admission already
   * reads stale (the dequeue gate will refuse it into held input, not drop it).
   */
  hasManualUserInput(): boolean {
    return this.entries.some(
      (entry) =>
        entry.userAuthored &&
        this.getAcceptanceOrigin(entry) === "manual" &&
        entry.cancelSignal?.aborted !== true
    );
  }

  /**
   * Number of pending entries, including synthetic/internal ones. Archive admission uses
   * this to compare the queue against the delegated turns it is about to interrupt, so it
   * must count every entry — a "visible" count could hide user work behind synthetic
   * entries.
   */
  entryCount(): number {
    return this.entries.length;
  }
}
