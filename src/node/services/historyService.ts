import {
  HistoryAppendProvenance,
  HISTORY_PROVENANCE_MAX_RECEIPT_BYTES,
  historyAppendReceiptKey,
  invalidateHistoryAppendProvenance,
} from "./historyAppendProvenance";
import {
  SESSION_HISTORY_MAX_SCAN_BYTES,
  SESSION_HISTORY_MAX_LINE_BYTES,
  SESSION_HISTORY_COMPACTION_BOUNDARY_NEEDLE,
} from "@/common/constants/contextBudget";
import {
  hasRawResetMarker,
  hasAmbiguousResetKeys,
  hasUnreadableHistoryResetEvidence,
  isReadableHistoryMessage,
  scanHistoryFilesBounded,
  readProviderHistory,
  readProviderHistoryFromSnapshot,
  readProviderHistoryFromLatestBoundary,
  readProviderHistoryPage,
  readProviderHistorySince,
  readProviderHistoryWindow,
  type HistoryPage,
  type HistorySinceRange,
  type HistoryWindow,
  type HistoryWindowCaps,
  openHistorySnapshot,
  readStatusHistorySuffix,
  type OpenHistorySnapshot,
  readCompactionPendingHistoryBoundary,
  readCompactionPendingHistoryObservation,
  readHistoryControlEvidenceFromLatestBoundary,
  type HistoryControlRow,
  type BoundedHistoryScanOptions,
} from "./historyScanner";
import {
  scanHistoryReplacementRows,
  equalHistoryReplacementRows,
  type HistoryReplacementRow,
} from "./historyReplacementRows";
import { projectStatusHistoryRow } from "./historyStatusProjection";
import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import type { HistoryEditPrecondition } from "@/common/orpc/types";
import {
  buildHistoryEditPrecondition,
  getEditTruncateTargetFromMessages,
} from "@/common/utils/history/editTruncation";
import { getRequestPreludeMessageIds } from "@/common/utils/messages/requestPrelude";
import { isManualHistoryReset } from "@/common/utils/messages/contextWindows";
import { createContextBudgetRejectedMessage } from "@/common/utils/messages/contextBudgetRejection";
import * as path from "path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as fs from "fs/promises";
import type {
  CompactionPendingHistory,
  CompactionPendingHistoryView,
} from "./compactionPendingState";
import {
  ContinuousCompactionJournalStore,
  publishCompactionFile,
  type ContinuousCompactionPublication,
} from "./continuousCompactionJournal";
import { CONTINUOUS_COMPACTION_JOURNAL_FILE } from "@/constants/continuousCompaction";
import {
  FileCompactionCancellationStorage,
  type CompactionCancellationReplacementWitness,
  type CompactionReplacementCapture,
  type CompactionReplacementOperation,
  type CompactionReplacementOutcome,
} from "./compactionCancellation";
import assert from "node:assert";
import type { CompactionCompletionMetadata } from "@/common/types/compaction";
import type { Result } from "@/common/types/result";
import { Ok, Err } from "@/common/types/result";
import {
  isCompactionSummaryMetadata,
  isSyntheticSnapshotUserMessage,
  type MuxMessage,
  type MuxMetadata,
} from "@/common/types/message";
import type { WorkspaceSessionLocator } from "@/node/config";
import type { AIService } from "@/node/services/aiService";
import type { TaskService } from "@/node/services/taskService";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import { isErrnoWithCode } from "@/node/utils/fs";
import { isPathInsideDir } from "@/node/utils/pathUtils";
import { unlockedHistoryScans } from "./unlockedHistoryScans";
import {
  decideSendIdsFromHistory,
  readSendIdEvidence,
  type SendIdDecision,
  type SendIdEvidence,
  type SendIdentity,
} from "./sendIds";
import { log } from "./log";
import { getTokenizerForModel } from "@/node/utils/main/tokenizer";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { safeStringifyForCounting } from "@/common/utils/tokens/safeStringifyForCounting";
import { normalizePersistedMessage } from "@/node/utils/messages/normalizePersistedMessage";
import { CONTEXT_BOUNDARY_KINDS } from "@/common/constants/contextBoundary";
import {
  getContextBoundaryKind,
  hasProviderEligibleMessages,
  isDurableCompactedMarker,
  isDurableContextBoundaryMarker,
  leavesCompactionFollowUpPending,
} from "@/common/utils/messages/compactionBoundary";
import { filterWorkflowDisplayOnlyMessages } from "@/common/utils/workflowRunMessages";
import {
  CHAT_FILE_NAME,
  CHAT_ARCHIVE_FILE_NAME,
  HISTORY_SEQUENCE_FLOOR_FILE_NAME,
} from "@/common/constants/paths";
import { coerceThinkingLevel, type ThinkingLevel } from "@/common/types/thinking";
import {
  readSubagentTranscriptArtifactsFile,
  type SubagentTranscriptArtifactIndexEntry,
} from "@/node/services/subagentTranscriptArtifacts";
import { isRefusalFinishReason } from "@/common/utils/messages/refusalFinishReason";
import { getErrorMessage } from "@/common/utils/errors";
import { isNonNegativeInteger, isPositiveInteger } from "@/common/utils/numbers";
import {
  historyWriteLockPath,
  isWorkspaceRemovalTombstoned,
} from "@/node/services/workspaceRemoval";

/**
 * Generous bound on waiting for a foreign backend's write: legitimate holds
 * are one append or one read+replace of the active file (ms). A timeout
 * fails the mutation visibly instead of corrupting history. The lockfile
 * itself lives OUTSIDE the session directory (r63, historyWriteLockPath) so
 * workspace removal can hold it across its tombstone+delete critical section.
 */
const HISTORY_WRITE_LOCK_TIMEOUT_MS = 10_000;
/** `{ "next": N }` is a few dozen bytes; anything larger is not a floor this build wrote. */
const HISTORY_SEQUENCE_FLOOR_MAX_BYTES = 256;

/** The floor file's `next`; malformed, negative or fractional values read as 0 (self-healing). */
function parseHistorySequenceFloor(text: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 0;
  }
  const next = typeof parsed === "object" && parsed !== null && "next" in parsed && parsed.next;
  return isNonNegativeInteger(next) ? next : 0;
}

const STATUS_SUFFIX_ERROR_PREFIX = "Failed to read history suffix from boundary";
// Windows: libuv's rename (MoveFileExW + MOVEFILE_REPLACE_EXISTING) fails with EPERM while any
// handle has the destination open. In-process publications wait for unlocked scans
// (unlockedHistoryScans), but another backend's (XUM_ALLOW_MULTIPLE_INSTANCES) synchronous
// publications cannot, so Windows keeps the cross-process lock for the whole token-stats read.
const TOKEN_STATS_SCAN_RELEASES_HISTORY_LOCK = process.platform !== "win32";

export type CompactionFollowUpCleanupOutcome = "applied" | "skipped";

interface HistoryTruncateHashes {
  finalArchiveHash: string | null;
  finalChatHash: string | null;
}

interface HistoryTruncateTransaction extends HistoryTruncateHashes {
  rawHashes?: HistoryTruncateHashes & { version: 1 };
}

interface CompactionReplacementEdit {
  capture: CompactionReplacementCapture;
  isCurrent: () => boolean;
  onGenerationAdvanced: (generation: string) => undefined;
}

interface HistoryPublicationObserver {
  assertStillOwned: () => Promise<void>;
  isCurrent: () => boolean;
  // Observable JSON prevents replay even when the durability barrier fails. It grants no receipt.
  onPublished?: () => undefined;
  onGenerationAdvanced?: (generation: string) => undefined;
  // Returning undefined excludes async callbacks: receipt capture must not yield after publication.
  onCommitted: () => undefined;
}

/** Timing hooks for onChat replay instrumentation (#4504). Observes only; never alters the read. */
export interface HistoryReadObserver {
  /** Called first thing inside the workspace file-lock critical section. */
  onLockAcquired?: () => void;
  /** Raw bytes of the active epoch read from disk (called once per file read). */
  onBytesRead?: (bytes: number) => void;
}

interface HistoryRewriteRow {
  raw: Buffer;
  message: MuxMessage | undefined;
  protectedMessage?: MuxMessage;
}

interface ReplacementHistoryRow extends HistoryReplacementRow {
  artifact: "chat" | "archive";
}
type ReplacementHistoryScan = (
  visit: (row: ReplacementHistoryRow) => boolean | void | Promise<boolean | void>,
  nonce?: string
) => Promise<void>;

function replacementIdKey(
  id: string | NonNullable<HistoryReplacementRow["identity"]>["id"]
): string {
  return typeof id === "string"
    ? `${id.length}:${createHash("sha256").update(id, "utf16le").digest("hex")}`
    : `${id.length}:${id.sha256}`;
}

function splitHistoryLines(raw: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  for (let start = 0; start < raw.length; ) {
    const newline = raw.indexOf(10, start);
    const end = newline < 0 ? raw.length : newline + 1;
    lines.push(raw.subarray(start, end));
    start = end;
  }
  return lines;
}

function hasDurableCompactionBoundary(metadata: MuxMetadata | undefined): boolean {
  if (metadata?.compactionBoundary !== true) {
    return false;
  }

  // Self-healing read path: malformed boundary markers should be ignored.
  if (!isDurableCompactedMarker(metadata.compacted)) {
    return false;
  }

  return isPositiveInteger(metadata.compactionEpoch);
}

function tailCutChangesProviderContext(removedMessages: MuxMessage[]): boolean {
  // Even an empty boundary can hide older context. Removing it changes the
  // provider view; unreadable reset evidence is preserved outside this parsed tail.
  return (
    removedMessages.some(isDurableContextBoundaryMarker) ||
    // Shared history may be replayed with Anthropic thinking enabled.
    hasProviderEligibleMessages(filterWorkflowDisplayOnlyMessages(removedMessages), {
      preserveReasoningOnly: true,
    })
  );
}

/**
 * Follow-up dispatch persists no marker: the rows after a summary prove its pendingFollowUp was
 * consumed (see leavesCompactionFollowUpPending). A cut that removes that proof and exposes the
 * summary again must retire the handoff in the same locked write, or startup recovery (or a
 * sibling backend) re-sends an already-dispatched follow-up, e.g. after the user edits it and
 * the edited row never lands. Returns the retained-row sanitizer.
 */
function retireReexposedCompactionFollowUp(
  retained: readonly MuxMessage[],
  removed: readonly MuxMessage[]
): (message: MuxMessage) => MuxMessage {
  const exposed = retained.findLast((message) => !leavesCompactionFollowUpPending(message));
  const metadata = exposed?.metadata?.muxMetadata;
  if (
    exposed?.role !== "assistant" ||
    !isCompactionSummaryMetadata(metadata) ||
    metadata.pendingFollowUp === undefined ||
    // Only tail copies / hidden rows were cut: the handoff was already exposed and unconsumed.
    removed.every(leavesCompactionFollowUpPending)
  )
    return (message) => message;
  const { pendingFollowUp: _consumed, ...remaining } = metadata;
  const retired = { ...exposed, metadata: { ...exposed.metadata, muxMetadata: remaining } };
  return (message) => (message === exposed ? retired : message);
}

function deletionCreatesRawReset(
  rows: readonly HistoryRewriteRow[],
  deletedIds: ReadonlySet<string>,
  activeRemoved: ReadonlySet<MuxMessage>
): boolean {
  let originalRun: Buffer[] = [];
  let joinedRun: Buffer[] = [];
  let existingReset = false;
  let removedActive = false;
  const createdReset = () =>
    removedActive &&
    !existingReset &&
    !hasUnreadableHistoryResetEvidence(originalRun) &&
    hasUnreadableHistoryResetEvidence(joinedRun);
  // Readable rows break the raw reset probe, even when provider-ineligible.
  // Removing such a separator can seal captured context without removing it.
  for (const row of rows) {
    if (!row.message) {
      originalRun.push(row.raw);
      joinedRun.push(row.raw);
    } else if (deletedIds.has(row.message.id)) {
      existingReset ||= hasUnreadableHistoryResetEvidence(originalRun);
      originalRun = [];
      removedActive ||= activeRemoved.has(row.message);
    } else {
      if (createdReset()) return true;
      originalRun = [];
      joinedRun = [];
      existingReset = false;
      removedActive = false;
    }
  }
  return createdReset();
}

/**
 * #5886: the Anthropic thinking-replay receipt (MuxMetadata.anthropicThinkingReplay) must
 * outlive a turn that produced no output, or the next turn replays the removed thinking and
 * pays one more 400. Returns the stored row with only the partial's receipt added (its parts
 * stay as they are, and an empty row never reaches the provider or shows as a reply), or
 * undefined when there is nothing to add. A later strip of the same turn moves the receipt's
 * point, so a changed point is copied too.
 */
function withPartialReplayReceipt(
  existing: MuxMessage,
  partial: MuxMessage
): MuxMessage | undefined {
  const receipt = partial.metadata;
  if (receipt?.anthropicThinkingReplay !== "off") return undefined;
  const stored = existing.metadata;
  if (
    stored?.anthropicThinkingReplay === "off" &&
    stored.anthropicThinkingReplayFromStep === receipt.anthropicThinkingReplayFromStep
  ) {
    return undefined;
  }
  return {
    ...existing,
    metadata: {
      ...stored,
      anthropicThinkingReplay: "off",
      anthropicThinkingReplayFromStep: receipt.anthropicThinkingReplayFromStep,
    },
  };
}

function stripContextUsage(message: MuxMessage): MuxMessage {
  if (!message.metadata) {
    return message;
  }
  return {
    ...message,
    metadata: {
      ...message.metadata,
      contextUsage: undefined,
      contextProviderMetadata: undefined,
    },
  };
}

function getCompactionMetadataToPreserve(
  workspaceId: string,
  existingMessage: MuxMessage,
  incomingMessage: MuxMessage
): Partial<MuxMetadata> | null {
  const existingMetadata = existingMessage.metadata;
  if (existingMetadata?.compactionBoundary !== true) {
    return null;
  }

  if (existingMessage.role !== "assistant") {
    // Self-healing read path: boundary metadata on non-assistant rows is invalid.
    log.warn("Skipping malformed persisted compaction boundary during history update", {
      workspaceId,
      messageId: existingMessage.id,
      reason: "compactionBoundary set on non-assistant message",
    });
    return null;
  }

  if (incomingMessage.role !== "assistant") {
    return null;
  }

  if (!hasDurableCompactionBoundary(existingMetadata)) {
    // Self-healing read path: malformed boundary metadata should not be propagated.
    log.warn("Skipping malformed persisted compaction boundary during history update", {
      workspaceId,
      messageId: existingMessage.id,
      reason: "compactionBoundary missing valid compacted+compactionEpoch metadata",
    });
    return null;
  }

  if (hasDurableCompactionBoundary(incomingMessage.metadata)) {
    return incomingMessage.metadata?.compactionPublicationId === undefined &&
      existingMetadata.compactionPublicationId
      ? { compactionPublicationId: existingMetadata.compactionPublicationId }
      : null;
  }

  const preserved: Partial<MuxMetadata> = {
    compacted: existingMetadata.compacted,
    compactionBoundary: true,
    compactionEpoch: existingMetadata.compactionEpoch,
    compactionPublicationId: existingMetadata.compactionPublicationId,
  };

  if (
    isCompactionSummaryMetadata(existingMetadata.muxMetadata) &&
    !isCompactionSummaryMetadata(incomingMessage.metadata?.muxMetadata)
  ) {
    preserved.muxMetadata = existingMetadata.muxMetadata;
  }

  return preserved;
}

function getReplacementMetadataToPreserve(
  existing: MuxMessage,
  incoming: MuxMessage
): Partial<MuxMetadata> {
  // A stale finalizer cannot replace the receipt of this exact accepted occurrence.
  const nonce = existing.metadata?.compactionReplacementNonce;
  return existing.id === incoming.id &&
    // Readable legacy roles can be arrays deserialized separately by a later finalizer.
    String(existing.role) === String(incoming.role) &&
    typeof nonce === "string" &&
    nonce.length > 0
    ? { compactionReplacementNonce: nonce }
    : {};
}

/**
 * Whether a partial message's parts are durable enough to commit to
 * chat.jsonl. Exported so StreamManager's abort path can apply the SAME
 * predicate commitPartial uses: aborted turns whose partial will be dropped
 * (e.g. only an input-available tool call) must route their billed usage
 * through the headless-usage sidecar instead — exactly one of {chat row,
 * sidecar row} may carry a turn's usage.
 */
export function hasCommitWorthyParts(parts: MuxMessage["parts"] | undefined): boolean {
  return (parts ?? []).some((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return part.text.trim().length > 0;
    }

    if (part.type === "file") {
      return true;
    }

    if (part.type === "dynamic-tool") {
      // Incomplete tool calls (input-available) are dropped during provider request
      // conversion. Persisting tool-only incomplete partials can brick future requests.
      return part.state === "output-available";
    }

    return false;
  });
}

type HistorySessionLocation = Pick<WorkspaceSessionLocator, "rootDir"> &
  (Pick<WorkspaceSessionLocator, "sessionsDir"> | Pick<WorkspaceSessionLocator, "getSessionDir">);

/**
 * HistoryService - Manages chat history persistence and sequence numbering
 *
 * Responsibilities:
 * - Read/write chat history to disk (JSONL format)
 * - Read/write partial message staging state (partial.json)
 * - Assign sequence numbers to messages (single source of truth)
 * - Track next sequence number per workspace
 *
 * On-disk layout (per session dir):
 * - chat.jsonl         — the ACTIVE epoch: latest durable context boundary onward.
 * - chat-archive.jsonl — sealed pre-boundary history, append-only, oldest→newest.
 * - partial.json       — in-flight assistant message staging.
 *
 * Invariant: full history = chat-archive.jsonl ++ chat.jsonl, and every
 * historySequence in the archive is older than every sequence in chat.jsonl.
 * Rotation (see rotateSealedHistoryUnlocked) moves the sealed prefix of
 * chat.jsonl into the archive whenever a durable boundary lands, so hot-path
 * reads and full-file rewrites (updateHistory on every stream end) scale with
 * the active epoch instead of lifetime history.
 */
interface SubagentTranscriptDependencies {
  taskService: Pick<TaskService, "isDescendantAgentTask" | "listDescendantAgentTasks">;
  aiService: Pick<AIService, "getWorkspaceMetadata">;
}

/**
 * Overlay partial.json onto persisted history rows. The partial's own row (same message id AND
 * historySequence, the rule commitPartial applies) is the in-flight turn's placeholder; the
 * partial replaces it only when it carries more parts. The partial and history are read without
 * a shared lock, so a partial read just before commitPartial can be staler than the durable row
 * the history read then sees; the part-count guard keeps the fuller durable row in that window.
 *
 * A partial whose id already has a row elsewhere, or whose sequence a row at or after it has
 * moved past, is orphaned (an edit truncation, crash, or second backend left it behind) and
 * stays on disk until the next commitPartial retires it. Showing it would put the discarded
 * reply over a newer row that reused its sequence, or between newer rows, so skip it.
 */
export function mergeTranscriptPartial(
  messages: MuxMessage[],
  partial: MuxMessage | null
): MuxMessage[] {
  if (!partial) return messages;

  const partialSeq = partial.metadata?.historySequence;
  if (partialSeq === undefined) return [...messages, partial];

  const ownIndex = messages.findIndex(
    (message) => message.id === partial.id && message.metadata?.historySequence === partialSeq
  );
  if (ownIndex >= 0) {
    const own = messages[ownIndex];
    if ((partial.parts?.length ?? 0) <= (own.parts?.length ?? 0)) return messages;
    const next = [...messages];
    next[ownIndex] = partial;
    return next;
  }

  const orphaned = messages.some((message) => {
    const sequence = message.metadata?.historySequence;
    return message.id === partial.id || (typeof sequence === "number" && sequence >= partialSeq);
  });
  return orphaned ? messages : [...messages, partial];
}

/**
 * Whether partial.json holds a turn the provider finished whose final history write failed
 * (#5322). Self-healing and downgrade-safe: only a literal `true` counts. An absent, unknown or
 * malformed flag (and any build that predates it) keeps today's reading of the partial as an
 * interrupted turn, which startup recovery may retry.
 */
export function isStreamFinalizedPartial(partial: MuxMessage | null | undefined): boolean {
  return partial?.metadata?.streamFinalized === true;
}

/**
 * Error prefix for an edit refused because its history precondition no longer matched under
 * the write lock. The session maps it to the typed `history-changed` send error.
 */
export const HISTORY_EDIT_PRECONDITION_MISMATCH = "History edit precondition mismatch";

export function isHistoryEditPreconditionMismatch(error: string): boolean {
  return error.startsWith(HISTORY_EDIT_PRECONDITION_MISMATCH);
}

/**
 * The projection of a persisted row the client actually receives: oRPC validates every replayed
 * row against the wire schema, which drops keys it does not know (a persisted user text part
 * carries `state: "done"`, the wire part does not) and skips rows that fail it entirely.
 * Evidence is built over this projection so it matches what the client can compute; which of
 * these rows count as evidence is `buildHistoryEditPrecondition`'s business, shared with the
 * client.
 */
function toWireProjection(rows: readonly MuxMessage[]): MuxMessage[] {
  return rows.flatMap((row) => {
    const parsed = MuxMessageSchema.safeParse(row);
    return parsed.success ? [parsed.data as MuxMessage] : [];
  });
}

const HISTORY_EDIT_PRECONDITION_FIELDS = [
  "rangeStartMessageId",
  "rangeStartHistorySequence",
  "newestMessageId",
  "newestHistorySequence",
  "rangeRowCount",
  "rangeFingerprint",
] as const satisfies ReadonlyArray<keyof HistoryEditPrecondition>;

/**
 * Verifies an edit's content evidence. Runs under the history write lock. `messagesInScope`
 * are every readable row the truncation can see (archive + active epoch for a pre-boundary
 * target); `removedReadable` are the rows about to be deleted, in order.
 *
 * The server cuts from the target it derives over every readable row (`truncateTargetId`,
 * recomputed here so a stale caller cannot fence one cut and apply another). The evidence is
 * then rebuilt with the client's own builder over the wire projection of the same rows and
 * compared field by field, so client and server agree by construction — including how rows
 * with a malformed sequence separate snapshots from the edited row without being evidence. A
 * readable-but-unparseable snapshot directly before the edited message extends the server's
 * cut without ever reaching the client; it is deleted with the edited turn and is not evidence
 * either. Finally the rows actually removed must lie inside the fenced range: the evidence has
 * to cover what is deleted, not merely agree about history.
 */
function verifyHistoryEditPrecondition(
  precondition: HistoryEditPrecondition,
  messagesInScope: readonly MuxMessage[],
  removedReadable: readonly MuxMessage[],
  truncateTargetId: string
): Result<void> {
  assert(precondition.rangeStartHistorySequence >= 0, "range start sequence must be >= 0");
  assert(
    precondition.newestHistorySequence >= precondition.rangeStartHistorySequence,
    "range start must not be newer than the newest row"
  );
  const mismatch = (detail: string) => Err(`${HISTORY_EDIT_PRECONDITION_MISMATCH}: ${detail}`);

  const actualTarget = getEditTruncateTargetFromMessages(
    messagesInScope,
    precondition.editMessageId
  );
  if (actualTarget === undefined) return mismatch("edited message is no longer in history");
  if (actualTarget !== truncateTargetId) return mismatch("truncation target differs");

  const expected = buildHistoryEditPrecondition(
    toWireProjection(messagesInScope),
    precondition.editMessageId
  );
  if (expected === undefined) return mismatch("edited message cannot be fenced");
  // Field identities in the detail make a refusal diagnosable from the log alone.
  for (const field of HISTORY_EDIT_PRECONDITION_FIELDS) {
    if (expected[field] !== precondition[field]) {
      return mismatch(
        `${field} differs (client ${precondition[field]}, history ${expected[field]})`
      );
    }
  }
  const removedBelowRange = toWireProjection(removedReadable).find((row) => {
    const sequence = row.metadata?.historySequence;
    return isNonNegativeInteger(sequence) && sequence < expected.rangeStartHistorySequence;
  });
  if (removedBelowRange !== undefined) {
    return mismatch(
      `removed row ${removedBelowRange.id}@${String(removedBelowRange.metadata?.historySequence)} precedes the fenced range`
    );
  }
  return Ok(undefined);
}

/**
 * Truncate recovery failed inside rotation. Rotation is best-effort, but recovery is not:
 * the lazy read path must fail (like withRecoveredHistoryLock) instead of reading a
 * half-recovered archive/chat pair, so ensureSealedHistoryRotatedUnlocked rethrows it.
 */
class TruncateRecoveryError extends Error {}

/** Size of each chunk when scanning the file in reverse (256KB covers typical post-compaction content). */
const REVERSE_READ_CHUNK_SIZE = 256 * 1024;

/** String-search needles for context boundary lines. */
const BOUNDARY_NEEDLES = [
  // Shared with the provider scanner so rotation and provider reads recognize the same rows.
  SESSION_HISTORY_COMPACTION_BOUNDARY_NEEDLE,
  `"contextBoundaryKind":"${CONTEXT_BOUNDARY_KINDS.RESET}"`,
] as const;

export class HistoryService {
  private getAppendProvenance(workspaceId: string): HistoryAppendProvenance {
    return new HistoryAppendProvenance(this.getSessionDir(workspaceId), this.files);
  }

  /**
   * Hold a workspace's history locks across a composite read-only operation, e.g. a descendant
   * read that must keep the caller's privacy floor frozen while a separate target scan runs.
   * Nested scans inside `operation` must target DESCENDANT workspaces only, so lock order
   * always follows the task tree and cannot deadlock with another caller's composite read.
   */
  async withHistoryScanLocks<T>(
    workspaceId: string,
    operation: () => Promise<T>,
    abortSignal?: AbortSignal
  ): Promise<T> {
    assert(workspaceId.trim().length > 0, "history scan locks require workspaceId");
    abortSignal?.throwIfAborted();
    try {
      return await this.fileLocks.withLock(workspaceId, () => {
        abortSignal?.throwIfAborted();
        return this.withHistoryWriteFileLock(workspaceId, async () => {
          // Acquisition itself may wait; never start a scan after a cancelled wait.
          abortSignal?.throwIfAborted();
          const result = await operation();
          abortSignal?.throwIfAborted();
          return result;
        });
      });
    } catch (error) {
      abortSignal?.throwIfAborted();
      throw error;
    }
  }

  /** One bounded page under both history locks; never performs mutation recovery. */
  scanHistoryBounded(
    workspaceId: string,
    options: Parameters<HistoryService["scanHistoryBoundedUnderLocks"]>[1]
  ) {
    return this.withHistoryScanLocks(
      workspaceId,
      () => this.scanHistoryBoundedUnderLocks(workspaceId, options),
      options.abortSignal
    );
  }

  /** The page itself; the caller must already hold `withHistoryScanLocks(workspaceId)`. */
  async scanHistoryBoundedUnderLocks(
    workspaceId: string,
    options: BoundedHistoryScanOptions & {
      /**
       * Foreign (descendant) targets must already have retained history: fail with
       * `session_unavailable` instead of creating a session directory for them.
       * Removal publishes its tombstone under this same history lock before
       * deleting files, so this check cannot race a concurrent removal.
       */
      requireExistingHistory?: boolean;
      /** Remaining page budget when one tool call chains several scans (authorization + target). */
      budget?: { maxBytes: number; maxRows: number };
    }
  ) {
    assert(workspaceId.trim().length > 0, "history scan requires workspaceId");
    options.abortSignal?.throwIfAborted();
    {
      {
        if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files))
          throw new Error(options.requireExistingHistory ? "session_unavailable" : "stale_cursor");
        if (options.requireExistingHistory) {
          // Either artifact counts as retained history (mirrors hasHistory): an archive-only
          // session is a recoverable state the scanner already reads.
          const isFile = (file: string) =>
            this.files.promises.stat(file).then(
              (stat) => stat.isFile(),
              (error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
                return false;
              }
            );
          const retained =
            (await isFile(this.getChatHistoryPath(workspaceId))) ||
            (await isFile(this.getChatArchivePath(workspaceId)));
          if (!retained) throw new Error("session_unavailable");
        }
        // Recovery rewrites history and takes the write lock. This read-only tool
        // must instead fail closed while a truncate transaction is unresolved.
        const assertNoTruncate = async () => {
          for (const marker of this.getTruncateMarkerPaths(workspaceId)) {
            const exists = await this.files.promises.stat(marker).then(
              () => true,
              (error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
                return false;
              }
            );
            if (exists) throw new Error("stale_cursor");
          }
        };
        await assertNoTruncate();
        const provenance = this.getAppendProvenance(workspaceId);
        options.abortSignal?.throwIfAborted();
        const { receipt, bytesRead } = await provenance.forScan(options.cursor?.provenanceEpoch);
        options.abortSignal?.throwIfAborted();
        const result = await scanHistoryFilesBounded(
          {
            chat: this.getChatHistoryPath(workspaceId),
            archive: this.getChatArchivePath(workspaceId),
          },
          options,
          receipt.epoch,
          this.files,
          Math.max(
            0,
            (options.budget?.maxBytes ?? SESSION_HISTORY_MAX_SCAN_BYTES) -
              2 * HISTORY_PROVENANCE_MAX_RECEIPT_BYTES
          ),
          options.budget?.maxRows
        );
        result.bytesRead += bytesRead + (await provenance.validatePage(receipt));
        await assertNoTruncate();
        options.abortSignal?.throwIfAborted();
        return result;
      }
    }
  }

  private getTruncateMarkerPaths(workspaceId: string): string[] {
    return [
      this.getTruncateTransactionPath(workspaceId),
      `${this.getChatArchivePath(workspaceId)}.truncate`,
    ];
  }

  /** Token-stats cache identity of the history files under both history locks (like the
   * bounded scan: no cooperating writer mid-write, no recovery). Null means untrusted. */
  async captureTokenStatsReceiptKey(
    workspaceId: string,
    /** Only for a caller that already holds both history locks (getHistoryForTokenStats). */
    locksHeld = false
  ): Promise<string | null> {
    try {
      const capture = async () => {
        if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files))
          return null;
        for (const marker of this.getTruncateMarkerPaths(workspaceId)) {
          // Any error but ENOENT rethrows, which also yields null below.
          const marked = await this.files.promises
            .stat(marker)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          if (marked) return null;
        }
        const provenance = this.getAppendProvenance(workspaceId);
        // Either artifact counts as retained history (as requireExistingHistory); a non-file
        // artifact makes stamps() throw. Checked first so a missing session is never created.
        const files = await provenance.stamps();
        if (files.chat === null && files.archive === null) return null;
        return historyAppendReceiptKey((await provenance.forScan()).receipt);
      };
      return await (locksHeld ? capture() : this.withHistoryScanLocks(workspaceId, capture));
    } catch {
      return null;
    }
  }

  /**
   * getHistoryFromLatestBoundary(workspaceId, 0) for a token-stats miss (#5301) and the Context
   * tab's edited-file list (#5315), with the receipt
   * key certifying those rows (null: no history or an untrusted receipt; never cached). Locks
   * cover recovery + receipt + open and the final receipt check, not the scan, which runs on the
   * pinned descriptors (safe as in getStatusHistorySuffix; any cooperating write also changes the
   * receipt). No rotation, as in the window reads (#5321): the skip-0 scan is correct on
   * unrotated and crash-replayed files, and a first rotation is a whole-file scan under the lock.
   * A stale snapshot is retried once, then Err; a removed workspace is Err.
   */
  async getHistoryForTokenStats(
    workspaceId: string
  ): Promise<Result<{ messages: MuxMessage[]; receiptKey: string | null }>> {
    const paths = {
      chat: this.getChatHistoryPath(workspaceId),
      archive: this.getChatArchivePath(workspaceId),
    };
    // Same order as withHistoryScanLocks (mutex, then the cross-process lock), with the
    // read-path truncate recovery of every other full read first. On Windows an open handle
    // breaks rewrites (TOKEN_STATS_SCAN_RELEASES_HISTORY_LOCK), so the whole attempt stays locked.
    const underLocks = <T>(operation: () => Promise<T>) =>
      this.withRecoveredHistoryLock(workspaceId, () =>
        this.withHistoryWriteFileLock(workspaceId, async () => {
          if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files)) {
            throw new Error("workspace was removed");
          }
          return operation();
        })
      );
    const locked = <T>(operation: () => Promise<T>) =>
      TOKEN_STATS_SCAN_RELEASES_HISTORY_LOCK ? underLocks(operation) : operation();
    const attempt = async () => {
      const opened = await locked(async () => ({
        receiptKey: await this.captureTokenStatsReceiptKey(workspaceId, true),
        snapshot: await openHistorySnapshot(paths, this.files),
      }));
      try {
        const messages = await readProviderHistoryFromSnapshot(opened.snapshot);
        const after = await locked(() => this.captureTokenStatsReceiptKey(workspaceId, true));
        if (after !== opened.receiptKey) throw new Error("History changed during token stats read");
        return { messages, receiptKey: after };
      } finally {
        await opened.snapshot.close();
      }
    };
    const run = () => (TOKEN_STATS_SCAN_RELEASES_HISTORY_LOCK ? attempt() : underLocks(attempt));
    try {
      try {
        return Ok(await run());
      } catch {
        // Exactly one retry: never a loop, and never a fallback to a locked full read.
        return Ok(await run());
      }
    } catch (error) {
      return Err(`Failed to read history for token stats: ${getErrorMessage(error)}`);
    }
  }

  private readonly CHAT_FILE = CHAT_FILE_NAME;
  private readonly CHAT_ARCHIVE_FILE = CHAT_ARCHIVE_FILE_NAME;
  private readonly PARTIAL_FILE = "partial.json";
  // Track next sequence number per workspace in memory
  private sequenceCounters = new Map<string, number>();
  // Workspaces whose chat.jsonl was already checked for a sealed (pre-boundary)
  // prefix this process. Guards the lazy one-time migration of legacy files;
  // new boundaries rotate eagerly at write time.
  private sealedRotationChecked = new Set<string>();
  // Shared file operation lock across all workspace file services
  // This prevents deadlocks when operations compose while touching the same workspace files.
  private readonly fileLocks: SessionLocks["workspaceFiles"];
  private readonly config: HistorySessionLocation;
  /** Every host file call of this class goes through here (node:fs in the app). */
  readonly files: SessionFiles;
  /**
   * Every session lock of this class goes through here (today's lock functions in the app).
   * Phase 4: the other owners of session locks take them from here.
   */
  readonly locks: SessionLocks;

  constructor(
    config: HistorySessionLocation,
    files: SessionFiles = nodeSessionFiles,
    locks: SessionLocks = nodeSessionLocks
  ) {
    this.config = config;
    this.files = files;
    this.locks = locks;
    this.fileLocks = locks.workspaceFiles;
  }

  private readonly emptyErroredReplyDeletedListeners = new Set<
    (workspaceId: string, historySequences: number[]) => void
  >();

  /**
   * Called after commitPartial deleted the history rows of a reply that failed with no output
   * (one row, or every duplicate of its id in corrupted history).
   * No caller asked for that delete, so no caller tells the client. A client that keeps the row
   * sends it as evidence with its next edit, and the edit is refused (#6116).
   * Returns the unsubscribe function.
   */
  onEmptyErroredReplyDeleted(
    listener: (workspaceId: string, historySequences: number[]) => void
  ): () => void {
    this.emptyErroredReplyDeletedListeners.add(listener);
    return () => this.emptyErroredReplyDeletedListeners.delete(listener);
  }

  /** Test-visible: how many onEmptyErroredReplyDeleted listeners are subscribed. */
  get emptyErroredReplyDeletedListenerCount(): number {
    return this.emptyErroredReplyDeletedListeners.size;
  }

  private readonly continuousJournals = new Map<string, ContinuousCompactionJournalStore>();

  getContinuousCompactionJournal(workspaceId: string): ContinuousCompactionJournalStore {
    let journal = this.continuousJournals.get(workspaceId);
    if (!journal) {
      journal = new ContinuousCompactionJournalStore(
        path.join(this.getSessionDir(workspaceId), CONTINUOUS_COMPACTION_JOURNAL_FILE),
        workspaceId,
        (operation) =>
          this.withHistoryWriteFileLock(workspaceId, async () => {
            if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files))
              throw new Error(`workspace ${workspaceId} was removed; refusing journal mutation`);
            await this.files.ensurePrivateDir(this.getSessionDir(workspaceId));
            return operation();
          }),
        this.files
      );
      this.continuousJournals.set(workspaceId, journal);
    }
    return journal;
  }

  /** Inactive G1 adapter: pending-file I/O must finish before either history lock is released. */
  getCompactionPendingHistory(workspaceId: string): CompactionPendingHistory {
    return {
      cleanupHeartbeat: (summary, isCurrent, onCommitted, reconcileUnderLock, beforeRollback) =>
        this.cleanupCompactionFollowUp(
          workspaceId,
          summary,
          "rollback-heartbeat",
          isCurrent,
          onCommitted,
          reconcileUnderLock,
          beforeRollback
        ),
      withLock: (operation) =>
        this.fileLocks.withLock(workspaceId, () =>
          this.withCrossProcessWriteLock(workspaceId, async (assertStillOwned) => {
            return await operation(
              await this.compactionPendingViewUnderLock(workspaceId, assertStillOwned)
            );
          })
        ),
    };
  }

  private async compactionPendingViewUnderLock(
    workspaceId: string,
    assertStillOwned: () => Promise<void>,
    activeRows?: HistoryRewriteRow[],
    skippedBoundaries = 0
  ): Promise<CompactionPendingHistoryView> {
    const journal = this.getContinuousCompactionJournal(workspaceId);
    const paths = {
      chat: this.getChatHistoryPath(workspaceId),
      archive: this.getChatArchivePath(workspaceId),
    };
    const { boundary, boundaryPublicationId } = await readCompactionPendingHistoryObservation(
      paths,
      skippedBoundaries,
      this.files
    );
    const rows = activeRows ?? (await this.readHistoryForRewrite(paths.chat)).rows;
    const identityCounts = new Map<string, number>();
    for (const row of rows) {
      const message = row.message ?? row.protectedMessage;
      if (message) identityCounts.set(message.id, (identityCounts.get(message.id) ?? 0) + 1);
    }
    let reachableBoundaryIds: Set<string | undefined> | undefined = new Set();
    let suffix = 0;
    for (const row of rows.toReversed()) {
      if (!row.message) {
        // Corruption cannot justify dropping a potentially rollbackable warm owner.
        reachableBoundaryIds = undefined;
        break;
      }
      if (!isDurableContextBoundaryMarker(row.message)) continue;
      if (identityCounts.get(row.message.id) !== 1) {
        reachableBoundaryIds = undefined;
        break;
      }
      const metadata = row.message.metadata?.muxMetadata;
      if (row.message.metadata?.compacted !== "heartbeat") break;
      if (
        !isCompactionSummaryMetadata(metadata) ||
        (metadata.pendingFollowUp !== undefined &&
          (!metadata.pendingFollowUp ||
            typeof metadata.pendingFollowUp !== "object" ||
            typeof metadata.pendingFollowUp.text !== "string" ||
            typeof metadata.pendingFollowUp.model !== "string" ||
            typeof metadata.pendingFollowUp.agentId !== "string"))
      ) {
        reachableBoundaryIds = undefined;
        break;
      }
      if (metadata.pendingFollowUp === undefined) break;
      reachableBoundaryIds.add(row.message.id);
      suffix++;
    }
    if (reachableBoundaryIds) {
      // One verified lookup finds the base, including when successful rotation archived it.
      const base = suffix
        ? await readCompactionPendingHistoryBoundary(paths, suffix + skippedBoundaries, this.files)
        : boundary;
      if (base.kind === "identified") reachableBoundaryIds.add(base.messageId);
      if (base.kind === "none") reachableBoundaryIds.add(undefined);
      // unreadable-reset is a verified raw reset floor, not an I/O failure: older
      // boundaries cannot be exposed through it. Failed scans throw and prove no horizon.
    }
    const generation = await journal.captureGenerationUnderHistoryLock();
    await assertStillOwned();
    return {
      generation,
      assertStillOwned,
      boundary,
      boundaryPublicationId,
      reachableBoundaryIds,
      isPublicationCurrent: (publication) =>
        journal.isPublicationCurrentUnderHistoryLock(publication),
      publishBoundary: async (input, onCommitted) => {
        // The public partial reader treats errors as absence. Admission must refuse
        // unreadable state, and cannot re-enter the history reader's lazy rotation.
        const raw = await this.files.promises
          .readFile(this.getPartialPath(workspaceId), "utf8")
          .catch((error: unknown) => {
            if (isErrnoWithCode(error, "ENOENT")) return undefined;
            throw error;
          });
        let partial: MuxMessage | null = null;
        if (raw !== undefined) {
          const parsed: unknown = JSON.parse(raw);
          if (!isReadableHistoryMessage(parsed))
            throw new Error("Compaction partial is unreadable");
          partial = normalizePersistedMessage(parsed);
        }
        // Preparation uses provider history, including archive rows exposed by a
        // heartbeat rollback. Compare that same privacy-filtered view under the locks;
        // active chat rows alone would reject an unchanged archive-backed source.
        const providerMessages = await readProviderHistoryFromLatestBoundary(
          paths,
          0,
          undefined,
          this.files
        );
        return this.persistBoundaryWithTailCopiesUnderWriteLock(
          workspaceId,
          input.summaryMessage,
          input.tailCopies,
          input.updateExisting,
          () => input.shouldPersist(providerMessages, partial),
          { publication: input.publication, onCommitted },
          assertStillOwned
        );
      },
    };
  }

  private getSessionDir(workspaceId: string): string {
    return "getSessionDir" in this.config
      ? this.config.getSessionDir(workspaceId)
      : path.join(this.config.sessionsDir, workspaceId);
  }

  /** Stop must remain publishable even when transcript recovery fails. */
  withCompactionStorageLock<T>(
    workspaceId: string,
    operation: (sessionDir: string, assertStillOwned: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    return this.fileLocks.withLock(workspaceId, () =>
      this.withHistoryWriteFileLock(workspaceId, async (assertStillOwned) => {
        if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files))
          throw new Error(`workspace ${workspaceId} was removed; refusing compaction mutation`);
        const sessionDir = this.getSessionDir(workspaceId);
        await assertStillOwned();
        await this.files.ensurePrivateDir(sessionDir);
        const result = await operation(sessionDir, assertStillOwned);
        // The receipt tracks visible bytes; success clears debt only after directory sync.
        // Match append provenance's platform policy: Windows cannot sync directory handles.
        if (process.platform !== "win32") {
          const directory = await this.files.promises.open(sessionDir, "r");
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        }
        return result;
      })
    );
  }

  /** Caller holds both history locks and has already fenced obsolete journal publication. */
  async neutralizeCompactionRecoveryUnderHistoryLock(
    workspaceId: string,
    isCurrent: () => boolean,
    assertStillOwned: () => Promise<void>
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    return this.getAppendProvenance(workspaceId).runMutation(async () => {
      if (!isCurrent()) return false;
      invalidateHistoryAppendProvenance();
      await this.recoverTruncateTransactionUnlocked(workspaceId, assertStillOwned);
      const clearFollowUp = (row: MuxMessage): MuxMessage => {
        const metadata = row.metadata?.muxMetadata;
        if (!isCompactionSummaryMetadata(metadata) || metadata.pendingFollowUp === undefined)
          return row;
        const { pendingFollowUp: _followUp, ...rest } = metadata;
        return { ...row, metadata: { ...row.metadata, muxMetadata: rest } };
      };
      // A partial summary can later be committed into history. Capture it under
      // the same locks as partial writers and preserve its other recovery fields.
      const partialPath = this.getPartialPath(workspaceId);
      const partialBytes = await this.readExistingFileBytes(partialPath);
      if (partialBytes !== null) {
        const text = partialBytes.toString("utf8");
        let partial: MuxMessage | null = null;
        try {
          partial = this.normalizeTranscriptMessage(JSON.parse(text));
        } catch {
          // A torn partial cannot be recovered; Stop must not leave every manual send retrying it.
        }
        if (hasRawResetMarker(text) && hasAmbiguousResetKeys(text))
          throw new Error("Cannot safely neutralize malformed partial summary");
        if (!isReadableHistoryMessage(partial) || !Buffer.from(text).equals(partialBytes)) {
          // Match guarded cancellation cleanup: no await between the final ownership check and
          // deletion, so a displaced Stop cannot erase a valid successor's partial.
          await assertStillOwned();
          if (!isCurrent()) return false;
          this.files.rmSync(partialPath, { force: true });
        } else {
          const cleared = clearFollowUp(partial);
          if (
            cleared !== partial &&
            !(await publishCompactionFile(
              partialPath,
              JSON.stringify(cleared),
              isCurrent,
              this.files,
              undefined,
              assertStillOwned
            ))
          )
            return false;
        }
      }
      // Repair every recoverable epoch, including summaries restored by truncate
      // recovery. Raw rewrite helpers retain malformed/ambiguous privacy floors.
      for (const filePath of [
        this.getChatArchivePath(workspaceId),
        this.getChatHistoryPath(workspaceId),
      ]) {
        if (!isCurrent()) return false;
        const { rows } = await this.readHistoryForRewrite(filePath);
        for (const row of rows) {
          if (row.message) continue;
          let damaged: MuxMessage | null;
          try {
            damaged = this.normalizeTranscriptMessage(JSON.parse(row.raw.toString("utf8")));
          } catch {
            continue;
          }
          const metadata = damaged?.metadata?.muxMetadata;
          // Legacy recovery reads more permissively than rewrite. Keep the
          // cancellation fence if clearing that intent could erase a raw floor.
          if (isCompactionSummaryMetadata(metadata) && metadata.pendingFollowUp !== undefined)
            throw new Error("Cannot safely neutralize malformed compaction summary");
        }
        let changed = false;
        const contents = this.serializeHistoryRewrite(rows, workspaceId, (row) => {
          const cleared = clearFollowUp(row);
          changed ||= cleared !== row;
          return cleared;
        });
        if (
          changed &&
          !(await publishCompactionFile(
            filePath,
            contents,
            isCurrent,
            this.files,
            undefined,
            assertStillOwned
          ))
        )
          return false;
      }
      return isCurrent();
    }, assertStillOwned);
  }

  /** Full Clear has already retired external wakes and fenced the journal under these locks. */
  async clearCompactionHistoryUnderHistoryLock(
    workspaceId: string,
    percentage: number,
    isCurrent: () => boolean,
    assertStillOwned: () => Promise<void>,
    onCommitted: (deletedSequences: number[]) => undefined
  ): Promise<boolean> {
    return this.getAppendProvenance(workspaceId).runMutation(async () => {
      if (!isCurrent()) return false;
      await this.recoverTruncateTransactionUnlocked(workspaceId, assertStillOwned);
      const archive = await this.readHistoryForRewrite(this.getChatArchivePath(workspaceId));
      const chat = await this.readHistoryForRewrite(this.getChatHistoryPath(workspaceId));
      const messages = [...archive.messages, ...chat.messages];
      if (
        percentage < 1 &&
        messages.length > 0 &&
        (await this.computeTruncationRemoveCount(messages, percentage)) < messages.length
      )
        throw new Error(
          "Truncation classified as a full clear would leave messages; retry to re-run it."
        );
      const sequences = messages
        .map((row) => row.metadata?.historySequence)
        .filter((sequence): sequence is number => isNonNegativeInteger(sequence));
      const nextSequence = await this.reserveRemovedHistorySequencesUnderWriteLock(
        workspaceId,
        messages
      );
      await assertStillOwned();
      if (!isCurrent()) return false;
      // A foreign partial may arrive after workspace preflight; it must not restore the
      // deleted transcript on downgrade. Full deletion also authorizes malformed bytes.
      this.files.rmSync(this.getPartialPath(workspaceId), { force: true });
      await this.rewriteHistoryFilesUnlocked(workspaceId, null, null, {
        isCurrent,
        assertStillOwned,
        onCommitted: () => {
          this.sequenceCounters.set(workspaceId, nextSequence);
          onCommitted(sequences);
          return undefined;
        },
      });
      return isCurrent();
    }, assertStillOwned);
  }

  async getSubagentTranscript(
    input: { taskId: string; requestingWorkspaceId?: string | null },
    dependencies: SubagentTranscriptDependencies
  ): Promise<{ messages: MuxMessage[]; model?: string; thinkingLevel?: ThinkingLevel }> {
    const taskId = input.taskId.trim();
    assert(taskId.length > 0, "workspace.getSubagentTranscript: taskId must be non-empty");
    const trimmedRequestingId = input.requestingWorkspaceId?.trim() ?? "";
    const requestingWorkspaceId = trimmedRequestingId.length > 0 ? trimmedRequestingId : null;
    const tryLoadFromWorkspace = async (
      workspaceId: string
    ): Promise<{
      workspaceId: string;
      entry: SubagentTranscriptArtifactIndexEntry;
    } | null> => {
      const artifacts = await readSubagentTranscriptArtifactsFile(
        this.getSessionDir(workspaceId),
        this.files
      );
      const entry = artifacts.artifactsByChildTaskId[taskId] ?? null;
      return entry ? { workspaceId, entry } : null;
    };

    let isDescendant = false;
    if (requestingWorkspaceId) {
      try {
        isDescendant = await dependencies.taskService.isDescendantAgentTask(
          requestingWorkspaceId,
          taskId
        );
      } catch (error: unknown) {
        log.warn("workspace.getSubagentTranscript: descendant check failed", {
          requestingWorkspaceId,
          taskId,
          error: getErrorMessage(error),
        });
      }
    }

    let resolved: {
      workspaceId: string;
      entry: SubagentTranscriptArtifactIndexEntry;
    } | null = null;
    let hasArtifactInRequestingTree = false;

    if (requestingWorkspaceId !== null) {
      resolved = await tryLoadFromWorkspace(requestingWorkspaceId);
      if (!resolved) {
        // Grandchild transcripts may still live in the immediate parent session until cleanup
        // rolls them into the requesting workspace. Prefer shallower owners first.
        const descendants = dependencies.taskService
          .listDescendantAgentTasks(requestingWorkspaceId)
          .sort((a, b) => a.depth - b.depth);
        for (const descendant of descendants) {
          resolved = await tryLoadFromWorkspace(descendant.taskId);
          if (resolved) break;
        }
      }
      hasArtifactInRequestingTree = resolved !== null;
    } else {
      resolved = await this.findSubagentTranscriptByScanningSessions(taskId);
    }

    // Pending artifacts still have a live task session, so read it directly while it exists.
    if (!resolved) {
      if (requestingWorkspaceId && isDescendant) {
        const taskSessionDir = this.getSessionDir(taskId);
        const messages = await this.readTranscriptFromPaths({
          workspaceId: taskId,
          chatPath: path.join(taskSessionDir, CHAT_FILE_NAME),
          chatArchivePath: path.join(taskSessionDir, CHAT_ARCHIVE_FILE_NAME),
          partialPath: path.join(taskSessionDir, this.PARTIAL_FILE),
          logLabel: taskId + "/chat.jsonl",
        });
        const metaResult = await dependencies.aiService.getWorkspaceMetadata(taskId);
        const model =
          metaResult.success &&
          typeof metaResult.data.taskModelString === "string" &&
          metaResult.data.taskModelString.trim().length > 0
            ? metaResult.data.taskModelString.trim()
            : undefined;
        const thinkingLevel = metaResult.success
          ? coerceThinkingLevel(metaResult.data.taskThinkingLevel)
          : undefined;
        return { messages, model, thinkingLevel };
      }

      throw new Error(
        requestingWorkspaceId
          ? "No transcript found for task " + taskId + " in workspace " + requestingWorkspaceId
          : "No transcript found for task " + taskId
      );
    }

    if (requestingWorkspaceId && !isDescendant && !hasArtifactInRequestingTree) {
      throw new Error("Task is not a descendant of this workspace");
    }

    const messages = await this.readTranscriptFromPaths({
      workspaceId: resolved.workspaceId,
      chatPath: resolved.entry.chatPath,
      partialPath: resolved.entry.partialPath,
      logLabel: resolved.workspaceId + "/subagent-transcripts/" + taskId + "/chat.jsonl",
    });
    const model =
      typeof resolved.entry.model === "string" && resolved.entry.model.trim().length > 0
        ? resolved.entry.model.trim()
        : undefined;
    const thinkingLevel = coerceThinkingLevel(resolved.entry.thinkingLevel);
    return { messages, model, thinkingLevel };
  }

  private normalizeTranscriptMessage(value: unknown): MuxMessage | null {
    if (!value || typeof value !== "object") {
      return null;
    }

    const obj = value as { createdAt?: unknown };
    if (typeof obj.createdAt === "string") {
      const parsed = new Date(obj.createdAt);
      if (Number.isFinite(parsed.getTime())) {
        obj.createdAt = parsed;
      } else {
        delete obj.createdAt;
      }
    }

    return normalizePersistedMessage(value as MuxMessage);
  }

  private parseMessages(
    data: string,
    logLabel: string,
    normalize: (value: unknown) => MuxMessage | null
  ): MuxMessage[] {
    const lines = data.split("\n").filter((line) => line.trim());
    const messages: MuxMessage[] = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        const message = normalize(JSON.parse(lines[i]) as unknown);
        if (message) messages.push(message);
      } catch (parseError) {
        log.warn(
          "Skipping malformed JSON at line " + (i + 1) + " in " + logLabel + ":",
          getErrorMessage(parseError),
          "\nLine content:",
          lines[i].substring(0, 100) + (lines[i].length > 100 ? "..." : "")
        );
      }
    }
    return messages;
  }

  private async readTranscriptMessages(
    chatPath: string,
    logLabel: string
  ): Promise<MuxMessage[] | null> {
    const data = await this.readExistingFile(chatPath);
    return data === null
      ? null
      : this.parseMessages(data, logLabel, (value) => this.normalizeTranscriptMessage(value));
  }

  private async readTranscriptPartial(partialPath: string): Promise<MuxMessage | null> {
    try {
      const raw = await this.files.promises.readFile(partialPath, "utf-8");
      return this.normalizeTranscriptMessage(JSON.parse(raw) as unknown);
    } catch (error: unknown) {
      if (isErrnoWithCode(error, "ENOENT")) return null;
      log.warn("Failed to read partial.json for transcript", {
        partialPath,
        error: getErrorMessage(error),
      });
      return null;
    }
  }

  private async readTranscriptFromPaths(params: {
    workspaceId: string;
    chatPath?: string;
    chatArchivePath?: string;
    partialPath?: string;
    logLabel: string;
  }): Promise<MuxMessage[]> {
    const workspaceSessionDir = this.getSessionDir(params.workspaceId);
    // Refuse path traversal from a corrupted transcript index.
    if (params.chatPath && !isPathInsideDir(workspaceSessionDir, params.chatPath)) {
      throw new Error("Refusing to read transcript outside workspace session dir");
    }
    if (params.chatArchivePath && !isPathInsideDir(workspaceSessionDir, params.chatArchivePath)) {
      throw new Error("Refusing to read transcript archive outside workspace session dir");
    }
    if (params.partialPath && !isPathInsideDir(workspaceSessionDir, params.partialPath)) {
      throw new Error("Refusing to read partial outside workspace session dir");
    }

    const [archivedMessages, messages, partial] = await Promise.all([
      params.chatArchivePath
        ? this.readTranscriptMessages(params.chatArchivePath, params.logLabel + " (archive)")
        : null,
      params.chatPath ? this.readTranscriptMessages(params.chatPath, params.logLabel) : null,
      params.partialPath ? this.readTranscriptPartial(params.partialPath) : null,
    ]);
    if (!messages && !archivedMessages && !partial) {
      throw new Error("Transcript not found (missing " + params.logLabel + ")");
    }
    return mergeTranscriptPartial([...(archivedMessages ?? []), ...(messages ?? [])], partial);
  }

  private async findSubagentTranscriptByScanningSessions(taskId: string): Promise<{
    workspaceId: string;
    entry: SubagentTranscriptArtifactIndexEntry;
  } | null> {
    const sessionsDir = path.join(this.config.rootDir, "sessions");
    let dirents: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      dirents = await this.files.promises.readdir(sessionsDir, { withFileTypes: true });
    } catch (error: unknown) {
      if (isErrnoWithCode(error, "ENOENT")) return null;
      throw error;
    }

    let best: { workspaceId: string; entry: SubagentTranscriptArtifactIndexEntry } | null = null;
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || !dirent.name) continue;
      const artifacts = await readSubagentTranscriptArtifactsFile(
        path.join(sessionsDir, dirent.name),
        this.files
      );
      const entry = artifacts.artifactsByChildTaskId[taskId];
      if (entry && (!best || entry.updatedAtMs > best.entry.updatedAtMs)) {
        best = { workspaceId: dirent.name, entry };
      }
    }
    return best;
  }

  private getChatHistoryPath(workspaceId: string): string {
    return path.join(this.getSessionDir(workspaceId), this.CHAT_FILE);
  }

  private getChatArchivePath(workspaceId: string): string {
    return path.join(this.getSessionDir(workspaceId), this.CHAT_ARCHIVE_FILE);
  }

  private getTruncateTransactionPath(workspaceId: string): string {
    return `${this.getChatArchivePath(workspaceId)}.truncate.json`;
  }

  private async readExistingFile(filePath: string): Promise<string | null> {
    return (await this.readExistingFileBytes(filePath))?.toString("utf8") ?? null;
  }

  private async readExistingFileBytes(filePath: string): Promise<Buffer | null> {
    try {
      return await this.files.promises.readFile(filePath);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  private historyContentsHash(contents: string | Buffer): string {
    return createHash("sha256").update(contents).digest("hex");
  }

  private parseTruncateTransaction(contents: string): HistoryTruncateTransaction | null {
    try {
      const parsed: unknown = JSON.parse(contents);
      if (parsed === null || typeof parsed !== "object") {
        return null;
      }
      const marker = parsed as Record<string, unknown>;
      const finalArchiveHash = marker.finalArchiveHash;
      const finalChatHash = marker.finalChatHash;
      const isHash = (value: unknown): value is string | null =>
        value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
      if (!isHash(finalArchiveHash) || !isHash(finalChatHash)) return null;
      const result: HistoryTruncateTransaction = { finalArchiveHash, finalChatHash };
      if ("rawHashes" in marker) {
        const raw = marker.rawHashes;
        // An invalid extension is not a legacy marker: never downgrade its
        // verification to decoded hashes, which can hide changed invalid bytes.
        if (
          !raw ||
          typeof raw !== "object" ||
          !("version" in raw) ||
          raw.version !== 1 ||
          !("finalArchiveHash" in raw) ||
          !isHash(raw.finalArchiveHash) ||
          !("finalChatHash" in raw) ||
          !isHash(raw.finalChatHash)
        )
          return null;
        result.rawHashes = {
          version: 1,
          finalArchiveHash: raw.finalArchiveHash,
          finalChatHash: raw.finalChatHash,
        };
      }
      return result;
    } catch {
      return null;
    }
  }

  private historyContentsMatch(
    contents: Buffer | null,
    hash: string | null,
    rawHash?: string | null
  ): boolean {
    if (hash === null) return contents === null && (rawHash === undefined || rawHash === null);
    return (
      contents !== null &&
      this.historyContentsHash(contents.toString("utf8")) === hash &&
      (rawHash === undefined || this.historyContentsHash(contents) === rawHash)
    );
  }

  private async recoverTruncateTransactionUnlocked(
    workspaceId: string,
    assertStillOwned?: () => Promise<void>
  ): Promise<boolean> {
    const archivePath = this.getChatArchivePath(workspaceId);
    const archiveTombstonePath = `${archivePath}.truncate`;
    const tombstoneExists = await this.files.promises.stat(archiveTombstonePath).then(
      () => true,
      (error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return false;
        }
        throw error;
      }
    );
    const markerPath = this.getTruncateTransactionPath(workspaceId);
    const markerContents = await this.readExistingFile(markerPath);
    if (markerContents === null) {
      if (!tombstoneExists) {
        return false;
      }
      const archiveExists = (await this.readExistingFileBytes(archivePath)) !== null;
      if (assertStillOwned) await assertStillOwned();
      if (archiveExists) {
        await this.files.promises.rm(archiveTombstonePath);
      } else {
        await this.files.promises.rename(archiveTombstonePath, archivePath);
      }
      return false;
    }

    const marker = this.parseTruncateTransaction(markerContents);
    if (!tombstoneExists) {
      if (assertStillOwned) await assertStillOwned();
      await this.files.promises.rm(markerPath, { force: true });
      if (marker === null) {
        return false;
      }
      const archiveContents = await this.readExistingFileBytes(archivePath);
      const chatContents = await this.readExistingFileBytes(this.getChatHistoryPath(workspaceId));
      return (
        this.historyContentsMatch(
          archiveContents,
          marker.finalArchiveHash,
          marker.rawHashes?.finalArchiveHash
        ) &&
        this.historyContentsMatch(
          chatContents,
          marker.finalChatHash,
          marker.rawHashes?.finalChatHash
        )
      );
    }

    if (marker !== null) {
      const archiveContents = await this.readExistingFileBytes(archivePath);
      const chatContents = await this.readExistingFileBytes(this.getChatHistoryPath(workspaceId));
      const committed =
        this.historyContentsMatch(
          archiveContents,
          marker.finalArchiveHash,
          marker.rawHashes?.finalArchiveHash
        ) &&
        this.historyContentsMatch(
          chatContents,
          marker.finalChatHash,
          marker.rawHashes?.finalChatHash
        );
      if (committed) {
        if (assertStillOwned) await assertStillOwned();
        await this.files.promises.rm(archiveTombstonePath);
        if (assertStillOwned) await assertStillOwned();
        await this.files.promises.rm(markerPath, { force: true });
        return true;
      }
    }

    if (assertStillOwned) await assertStillOwned();
    await this.files.promises.rm(archivePath, { force: true });
    if (assertStillOwned) await assertStillOwned();
    await this.files.promises.rename(archiveTombstonePath, archivePath);
    if (assertStillOwned) await assertStillOwned();
    await this.files.promises.rm(markerPath, { force: true });
    return false;
  }

  /**
   * Cheap unlocked probe for truncation-recovery artifacts. Recovery only
   * MUTATES files when the marker or the archive tombstone exists, so a
   * clean probe lets read paths stay lock-free (r64).
   */
  private async truncateRecoveryArtifactsPresent(workspaceId: string): Promise<boolean> {
    const exists = (p: string) =>
      this.files.promises.stat(p).then(
        () => true,
        (error: unknown) => {
          if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
            return false;
          }
          throw error;
        }
      );
    const [tombstone, marker] = await Promise.all([
      exists(`${this.getChatArchivePath(workspaceId)}.truncate`),
      exists(this.getTruncateTransactionPath(workspaceId)),
    ]);
    return tombstone || marker;
  }

  /**
   * Read-path truncation recovery (r64). Recovery mutates the archive, chat
   * file, and marker — and an UNLOCKED recovery cannot distinguish a crashed
   * truncation from a LIVE rewriteHistoryFilesUnlocked() in another backend
   * (XUM_ALLOW_MULTIPLE_INSTANCES=1): rolling back a live transaction can
   * restore the old archive between the foreign writer's archive and chat
   * writes, letting discarded history reappear with mismatched archive/chat
   * state. Probe without the lock (no artifacts ⇒ nothing to mutate ⇒ reads
   * stay lock-free); when artifacts exist, take the cross-process write lock
   * and re-run recovery inside it — recovery re-stats its inputs, so a live
   * foreign transaction that commits while we wait leaves nothing to do.
   * Skips recovery for removal-tombstoned workspaces: recovery must never
   * resurrect files inside a session directory removal is deleting; the read
   * proceeds against whatever remains.
   */
  private async recoverTruncateTransactionForReads(workspaceId: string): Promise<void> {
    if (!(await this.truncateRecoveryArtifactsPresent(workspaceId))) {
      return;
    }
    await this.withHistoryWriteFileLock(workspaceId, async (assertStillOwned) => {
      if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files)) {
        return;
      }
      await this.getAppendProvenance(workspaceId).runMutation(async () => {
        invalidateHistoryAppendProvenance();
        await this.recoverTruncateTransactionUnlocked(workspaceId, assertStillOwned);
      }, assertStillOwned);
    });
  }

  private async withRecoveredHistoryLock<T>(
    workspaceId: string,
    operation: () => Promise<T>,
    onLockAcquired?: () => void
  ): Promise<T> {
    return this.fileLocks.withLock(workspaceId, async () => {
      onLockAcquired?.();
      await this.recoverTruncateTransactionForReads(workspaceId);
      return operation();
    });
  }

  private async withRecoveredHistoryResultLock<T>(
    workspaceId: string,
    errorPrefix: string,
    operation: () => Promise<Result<T>>
  ): Promise<Result<T>> {
    try {
      return await this.withRecoveredHistoryLock(workspaceId, operation);
    } catch (error) {
      return Err(`${errorPrefix}: ${getErrorMessage(error)}`);
    }
  }

  private async rewriteHistoryFilesUnlocked(
    workspaceId: string,
    finalArchiveContents: Buffer | null,
    finalChatContents: Buffer | null,
    publication?: HistoryPublicationObserver
  ): Promise<void> {
    invalidateHistoryAppendProvenance();
    const archivePath = this.getChatArchivePath(workspaceId);
    const archiveTombstonePath = `${archivePath}.truncate`;
    const markerPath = this.getTruncateTransactionPath(workspaceId);
    // An unlocked scan's open handle can make Windows fail these unlinks and renames, or a later
    // create at a delete-pending name. Callers hold the history mutex, so no scan opens before
    // the transaction ends.
    await unlockedHistoryScans.waitForClose(this.getChatHistoryPath(workspaceId));
    await unlockedHistoryScans.waitForClose(archivePath);
    const archiveExists = await this.files.promises.stat(archivePath).then(
      () => true,
      (error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return false;
        }
        throw error;
      }
    );
    if (!archiveExists) {
      assert(finalArchiveContents === null, "cannot replace a missing history archive");
      if (finalChatContents === null) {
        if (publication) {
          await using directory = await this.openHistoryPublicationDirectory(
            this.getChatHistoryPath(workspaceId)
          );
          await publication.assertStillOwned();
          if (!publication.isCurrent()) throw new Error("History publication no longer owned");
          this.files.rmSync(this.getChatHistoryPath(workspaceId), { force: true });
          if (directory) this.files.fsyncSync(directory.fd);
          publication.onCommitted();
          return;
        }
        await this.files.promises.rm(this.getChatHistoryPath(workspaceId), { force: true });
      } else {
        await this.publishHistoryUnderWriteLock(
          this.getChatHistoryPath(workspaceId),
          finalChatContents,
          publication
        );
      }
      return;
    }

    const markerContents = JSON.stringify({
      // Older builds hash decoded UTF-8. Keep these fields compatible so a
      // downgrade cannot roll back a committed byte-preserving truncation.
      finalArchiveHash:
        finalArchiveContents === null
          ? null
          : this.historyContentsHash(finalArchiveContents.toString("utf8")),
      finalChatHash:
        finalChatContents === null
          ? null
          : this.historyContentsHash(finalChatContents.toString("utf8")),
      rawHashes: {
        version: 1,
        finalArchiveHash:
          finalArchiveContents === null ? null : this.historyContentsHash(finalArchiveContents),
        finalChatHash:
          finalChatContents === null ? null : this.historyContentsHash(finalChatContents),
      },
    });
    if (publication) {
      return this.publishTruncationUnderWriteLock(
        workspaceId,
        finalArchiveContents,
        finalChatContents,
        markerContents,
        publication
      );
    }
    await this.files.writeFileAtomic(markerPath, markerContents);
    try {
      await this.files.promises.rename(archivePath, archiveTombstonePath);
    } catch (error) {
      await this.files.promises.rm(markerPath, { force: true });
      throw error;
    }

    try {
      if (finalArchiveContents !== null) {
        await this.files.writeFileAtomic(archivePath, finalArchiveContents);
      }
      if (finalChatContents === null) {
        await this.files.promises.rm(this.getChatHistoryPath(workspaceId), { force: true });
      } else {
        await this.files.writeFileAtomic(this.getChatHistoryPath(workspaceId), finalChatContents);
      }
    } catch (error) {
      let committed = false;
      try {
        committed = await this.recoverTruncateTransactionUnlocked(workspaceId);
      } catch (recoveryError) {
        log.error("Failed to recover history truncation after write failure", {
          workspaceId,
          error: recoveryError,
        });
      }
      if (!committed) {
        throw error;
      }
      return;
    }

    try {
      await this.files.promises.rm(archiveTombstonePath);
      await this.files.promises.rm(markerPath, { force: true });
    } catch (error) {
      this.sealedRotationChecked.delete(workspaceId);
      log.warn("History truncation cleanup deferred to the next operation", {
        workspaceId,
        error,
      });
    }
  }

  private async publishTruncationUnderWriteLock(
    workspaceId: string,
    archive: Buffer | null,
    chat: Buffer | null,
    marker: string,
    publication: HistoryPublicationObserver
  ): Promise<void> {
    const archivePath = this.getChatArchivePath(workspaceId);
    const chatPath = this.getChatHistoryPath(workspaceId);
    const markerPath = this.getTruncateTransactionPath(workspaceId);
    const outputs: Array<[string, Buffer | null]> = [
      [markerPath, Buffer.from(marker)],
      [archivePath, archive],
      [chatPath, chat],
    ];
    const staged = new Map<string, string>();
    let committed = false;
    try {
      // Stop may win throughout staging. No live marker, archive, or chat changes yet.
      for (const [target, bytes] of outputs) {
        if (bytes === null) continue;
        const stagedPath = `${target}.publication-${randomUUID()}`;
        staged.set(target, stagedPath);
        await this.files.writeFileAtomic(stagedPath, bytes, { mode: 0o600 });
      }
      await using directory = await this.openHistoryPublicationDirectory(chatPath);
      await publication.assertStillOwned();
      if (!publication.isCurrent()) throw new Error("History publication no longer owned");
      try {
        // Preserve the existing recovery hashes and tombstone protocol, but leave no await
        // between the final ownership check and the complete destructive transaction.
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        this.files.renameSync(staged.get(markerPath)!, markerPath);
        this.files.renameSync(archivePath, `${archivePath}.truncate`);
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        if (archive !== null) this.files.renameSync(staged.get(archivePath)!, archivePath);
        if (chat === null) this.files.rmSync(chatPath, { force: true });
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        else this.files.renameSync(staged.get(chatPath)!, chatPath);
        committed = true;
      } catch (error) {
        // Lease loss forbids recovery over a successor. The next owner can reconcile
        // an interrupted transaction using the same marker format as earlier builds.
        committed = await this.recoverTruncateTransactionUnlocked(
          workspaceId,
          publication.assertStillOwned
        );
        if (!committed) throw error;
      }
      // Rename/remove durability is part of the edit receipt. A recovered transaction must
      // pass the same barrier; observing its new contents alone cannot accept the edit.
      if (directory) this.files.fsyncSync(directory.fd);
      publication.onCommitted();
      try {
        await this.recoverTruncateTransactionUnlocked(workspaceId, publication.assertStillOwned);
      } catch (error) {
        log.warn("History truncation cleanup deferred to the next owner", { workspaceId, error });
      }
    } finally {
      for (const stagedPath of staged.values()) {
        await this.files.promises.rm(stagedPath, { force: true }).catch((error: unknown) => {
          if (!committed) throw error;
          log.warn("History truncated but staging cleanup failed", { error });
        });
      }
    }
  }

  private getPartialPath(workspaceId: string): string {
    return path.join(this.getSessionDir(workspaceId), this.PARTIAL_FILE);
  }

  // ── Reverse-read infrastructure ─────────────────────────────────────────────
  // Reads a history JSONL file from the tail to avoid O(total-history) parsing on
  // hot paths. \n (0x0A) never appears inside multi-byte UTF-8 sequences, so
  // chunked reverse reading is byte-safe. JSON.stringify escapes prevent false
  // positives for the needle inside user-content strings.
  // These helpers take a file path so they work on both chat.jsonl and
  // chat-archive.jsonl.

  /**
   * Scan a history file in reverse to find the byte offset of a durable compaction boundary.
   * Returns `null` when no (matching) boundary exists.
   *
   * @param skip How many boundaries to skip before returning. 0 = last boundary,
   *             1 = second-to-last (penultimate), etc.
   *
   * Byte offsets are computed from raw \n positions in the buffer (not from decoded string
   * lengths) so that chunk boundaries splitting multi-byte UTF-8 sequences don't corrupt
   * the returned offset.
   */
  private async findLastBoundaryByteOffset(filePath: string, skip = 0): Promise<number | null> {
    let fileSize: number;
    try {
      const stat = await this.files.promises.stat(filePath);
      fileSize = stat.size;
    } catch {
      return null;
    }
    if (fileSize === 0) return null;

    const fh = await this.files.promises.open(filePath, "r");
    try {
      let readEnd = fileSize;
      // Raw bytes of the incomplete first line from the previous (rightward) chunk.
      // Kept as Buffer (not string) so multi-byte chars split at chunk boundaries
      // don't corrupt byte offsets via UTF-8 replacement characters.
      let carryoverBytes = Buffer.alloc(0);
      let skipped = 0;

      while (readEnd > 0) {
        const readStart = Math.max(0, readEnd - REVERSE_READ_CHUNK_SIZE);
        const chunkSize = readEnd - readStart;
        const rawChunk = Buffer.alloc(chunkSize);
        await fh.read(rawChunk, 0, chunkSize, readStart);

        // Combine with carryover (the start of a line whose tail was in the previous chunk).
        // The combined buffer represents contiguous file bytes [readStart, readStart + buffer.length).
        const buffer =
          carryoverBytes.length > 0 ? Buffer.concat([rawChunk, carryoverBytes]) : rawChunk;

        // Find \n byte positions in the raw buffer for accurate byte offsets.
        // 0x0A never appears inside multi-byte UTF-8 sequences, so this is byte-safe
        // even when a chunk boundary splits a multibyte character.
        const newlinePositions: number[] = [];
        for (let b = 0; b < buffer.length; b++) {
          if (buffer[b] === 0x0a) {
            newlinePositions.push(b);
          }
        }

        if (newlinePositions.length === 0) {
          // No newlines — entire buffer is one partial line, carry it all forward
          carryoverBytes = Buffer.from(buffer);
          readEnd = readStart;
          continue;
        }

        // Bytes before the first \n are an incomplete line — carry forward
        carryoverBytes = Buffer.from(buffer.subarray(0, newlinePositions[0]));

        // Scan complete lines in reverse. Each line occupies
        // [newlinePositions[nl] + 1, nextNewline) in the buffer.
        for (let nl = newlinePositions.length - 1; nl >= 0; nl--) {
          const lineStart = newlinePositions[nl] + 1;
          const lineEnd =
            nl < newlinePositions.length - 1 ? newlinePositions[nl + 1] : buffer.length;
          if (lineEnd <= lineStart) continue; // empty line

          const line = buffer.subarray(lineStart, lineEnd).toString("utf-8");
          if (BOUNDARY_NEEDLES.some((needle) => line.includes(needle))) {
            try {
              const msg = JSON.parse(line) as MuxMessage;
              if (isDurableContextBoundaryMarker(msg)) {
                if (skipped < skip) {
                  skipped++;
                } else {
                  return readStart + lineStart;
                }
              }
            } catch {
              // Malformed line — not a real boundary, skip
            }
          }
        }

        readEnd = readStart;
      }

      // Check the very first line (accumulated in carryover)
      if (carryoverBytes.length > 0) {
        const line = carryoverBytes.toString("utf-8");
        if (BOUNDARY_NEEDLES.some((needle) => line.includes(needle))) {
          try {
            const msg = JSON.parse(line) as MuxMessage;
            if (isDurableContextBoundaryMarker(msg)) {
              if (skipped < skip) {
                // Not enough boundaries in the file to satisfy skip
                return null;
              }
              return 0;
            }
          } catch {
            // skip
          }
        }
      }

      return null;
    } finally {
      await fh.close();
    }
  }

  /**
   * Read and parse messages from a byte offset to the end of a history file.
   * Self-healing: skips malformed JSON lines the same way readChatHistory does.
   */
  private async readHistoryFromOffset(filePath: string, byteOffset: number): Promise<MuxMessage[]> {
    const stat = await this.files.promises.stat(filePath);
    const tailSize = stat.size - byteOffset;
    if (tailSize <= 0) return [];

    const fh = await this.files.promises.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(tailSize);
      await fh.read(buffer, 0, tailSize, byteOffset);
      const lines = buffer
        .toString("utf-8")
        .split("\n")
        .filter((l) => l.trim());
      const messages: MuxMessage[] = [];
      for (const line of lines) {
        try {
          messages.push(normalizePersistedMessage(JSON.parse(line) as MuxMessage));
        } catch {
          // Skip malformed lines — same self-healing behavior as readChatHistory
        }
      }
      return messages;
    } finally {
      await fh.close();
    }
  }

  /**
   * Read the last N messages from a history file by scanning it in reverse.
   * Much cheaper than a full read when only the tail is needed.
   *
   * Uses raw byte scanning for \n positions (same approach as findLastBoundaryByteOffset)
   * so that chunk boundaries splitting multi-byte UTF-8 sequences don't corrupt lines.
   */
  private async readLastMessagesFromFile(filePath: string, n: number): Promise<MuxMessage[]> {
    let fileSize: number;
    try {
      const stat = await this.files.promises.stat(filePath);
      fileSize = stat.size;
    } catch {
      return [];
    }
    if (fileSize === 0) return [];

    const fh = await this.files.promises.open(filePath, "r");
    try {
      const collected: MuxMessage[] = [];
      let readEnd = fileSize;
      let carryoverBytes = Buffer.alloc(0);

      while (readEnd > 0 && collected.length < n) {
        const readStart = Math.max(0, readEnd - REVERSE_READ_CHUNK_SIZE);
        const chunkSize = readEnd - readStart;
        const rawChunk = Buffer.alloc(chunkSize);
        await fh.read(rawChunk, 0, chunkSize, readStart);

        const buffer =
          carryoverBytes.length > 0 ? Buffer.concat([rawChunk, carryoverBytes]) : rawChunk;

        const newlinePositions: number[] = [];
        for (let b = 0; b < buffer.length; b++) {
          if (buffer[b] === 0x0a) {
            newlinePositions.push(b);
          }
        }

        if (newlinePositions.length === 0) {
          carryoverBytes = Buffer.from(buffer);
          readEnd = readStart;
          continue;
        }

        carryoverBytes = Buffer.from(buffer.subarray(0, newlinePositions[0]));

        // Parse complete lines in reverse, stopping once we have enough
        for (let nl = newlinePositions.length - 1; nl >= 0 && collected.length < n; nl--) {
          const lineStart = newlinePositions[nl] + 1;
          const lineEnd =
            nl < newlinePositions.length - 1 ? newlinePositions[nl + 1] : buffer.length;
          if (lineEnd <= lineStart) continue;

          const line = buffer.subarray(lineStart, lineEnd).toString("utf-8").trim();
          if (line.length === 0) continue;
          try {
            collected.push(normalizePersistedMessage(JSON.parse(line) as MuxMessage));
          } catch {
            // Skip malformed lines
          }
        }

        readEnd = readStart;
      }

      // Check the very first line if we still need more
      if (collected.length < n && carryoverBytes.length > 0) {
        const line = carryoverBytes.toString("utf-8").trim();
        if (line.length > 0) {
          try {
            collected.push(normalizePersistedMessage(JSON.parse(line) as MuxMessage));
          } catch {
            // skip
          }
        }
      }

      // Reverse to restore chronological order
      collected.reverse();
      return collected;
    } finally {
      await fh.close();
    }
  }

  /**
   * Read raw messages from a history JSONL file.
   * Returns empty array if the file doesn't exist.
   * Skips malformed JSON lines to prevent data loss from corruption.
   */
  private async readMessagesFromFile(filePath: string, logLabel: string): Promise<MuxMessage[]> {
    const data = await this.readExistingFile(filePath);
    return data === null
      ? []
      : this.parseMessages(data, logLabel, (value) =>
          normalizePersistedMessage(value as MuxMessage)
        );
  }

  /**
   * Read raw messages from the active chat.jsonl (does not include partial.json
   * or the sealed archive).
   */
  private async readChatHistory(workspaceId: string): Promise<MuxMessage[]> {
    return this.readMessagesFromFile(
      this.getChatHistoryPath(workspaceId),
      `${workspaceId}/${this.CHAT_FILE}`
    );
  }

  /**
   * Read raw messages from the sealed chat-archive.jsonl (pre-boundary history).
   */
  private async readArchivedHistory(workspaceId: string): Promise<MuxMessage[]> {
    return this.readMessagesFromFile(
      this.getChatArchivePath(workspaceId),
      `${workspaceId}/${this.CHAT_ARCHIVE_FILE}`
    );
  }

  // ── Forward/backward iteration infrastructure ────────────────────────────
  // Chunked iteration over a history JSONL file that yields messages to a
  // visitor callback. Supports early exit (return false) and reduces memory
  // pressure vs. loading the entire file into an array.

  /**
   * Read a history file from start to end in chunks, calling visitor with each
   * batch of parsed messages and the original trimmed lines. Uses raw byte scanning for \n to handle
   * multi-byte UTF-8 safely at chunk boundaries.
   *
   * Returns false when the visitor stopped iteration early, true otherwise —
   * so multi-file iteration (archive + chat.jsonl) can honor early exits.
   */
  private async iterateForward(
    filePath: string,
    visitor: (
      messages: MuxMessage[],
      rawLines: readonly string[],
      rawBytes: Buffer
    ) => boolean | void | Promise<boolean | void>
  ): Promise<boolean> {
    let fileSize: number;
    try {
      const stat = await this.files.promises.stat(filePath);
      fileSize = stat.size;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return true; // No history
      }
      throw error;
    }
    if (fileSize === 0) return true;

    const fh = await this.files.promises.open(filePath, "r");
    try {
      let readPos = 0;
      // Incomplete last line from the previous chunk, kept as Buffer to
      // preserve split multi-byte UTF-8 sequences.
      let carryoverBytes = Buffer.alloc(0);

      while (readPos < fileSize) {
        const remaining = fileSize - readPos;
        const toRead = Math.min(REVERSE_READ_CHUNK_SIZE, remaining);
        const allocation = Buffer.alloc(toRead);
        const { bytesRead } = await fh.read(allocation, 0, toRead, readPos);
        if (bytesRead === 0) throw new Error("History ended before its captured size");
        const rawChunk = allocation.subarray(0, bytesRead);
        readPos += bytesRead;

        const buffer =
          carryoverBytes.length > 0 ? Buffer.concat([carryoverBytes, rawChunk]) : rawChunk;

        // Find the last \n to split complete lines from the trailing incomplete line.
        // 0x0A is byte-safe (never inside multi-byte UTF-8 sequences).
        let lastNewline = -1;
        for (let b = buffer.length - 1; b >= 0; b--) {
          if (buffer[b] === 0x0a) {
            lastNewline = b;
            break;
          }
        }

        if (lastNewline === -1) {
          // No newline in entire buffer — carry everything forward
          carryoverBytes = Buffer.from(buffer);
          continue;
        }

        // Decode only complete lines (up to and including the last \n)
        const completeText = buffer.subarray(0, lastNewline).toString("utf-8");
        carryoverBytes = Buffer.from(buffer.subarray(lastNewline + 1));

        const messages: MuxMessage[] = [];
        const rawLines = completeText
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        for (const trimmed of rawLines) {
          try {
            messages.push(normalizePersistedMessage(JSON.parse(trimmed) as MuxMessage));
          } catch {
            // Skip malformed lines — same self-healing behavior as readChatHistory
          }
        }

        if (messages.length > 0) {
          const shouldContinue = await visitor(
            messages,
            rawLines,
            buffer.subarray(0, lastNewline + 1)
          );
          if (shouldContinue === false) return false;
        }
      }

      // Handle remaining carryover (last line without trailing newline)
      if (carryoverBytes.length > 0) {
        const line = carryoverBytes.toString("utf-8").trim();
        if (line.length > 0) {
          let msg: MuxMessage;
          try {
            msg = normalizePersistedMessage(JSON.parse(line) as MuxMessage);
          } catch {
            return true; // Skip malformed JSON, but never swallow a visitor's I/O failure.
          }
          const shouldContinue = await visitor([msg], [line], carryoverBytes);
          if (shouldContinue === false) return false;
        }
      }
      return true;
    } finally {
      await fh.close();
    }
  }

  /**
   * Read a history file from end to start in chunks, calling visitor with each
   * batch of parsed messages (newest first within each chunk). Uses the same
   * raw-byte \n scanning as findLastBoundaryByteOffset.
   *
   * Returns false when the visitor stopped iteration early, true otherwise.
   */
  private async iterateBackward(
    filePath: string,
    visitor: (messages: MuxMessage[]) => boolean | void | Promise<boolean | void>
  ): Promise<boolean> {
    let fileSize: number;
    try {
      const stat = await this.files.promises.stat(filePath);
      fileSize = stat.size;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return true; // No history
      }
      throw error;
    }
    if (fileSize === 0) return true;

    const fh = await this.files.promises.open(filePath, "r");
    try {
      let readEnd = fileSize;
      let carryoverBytes = Buffer.alloc(0);

      while (readEnd > 0) {
        const readStart = Math.max(0, readEnd - REVERSE_READ_CHUNK_SIZE);
        const chunkSize = readEnd - readStart;
        const rawChunk = Buffer.alloc(chunkSize);
        await fh.read(rawChunk, 0, chunkSize, readStart);

        const buffer =
          carryoverBytes.length > 0 ? Buffer.concat([rawChunk, carryoverBytes]) : rawChunk;

        const newlinePositions: number[] = [];
        for (let b = 0; b < buffer.length; b++) {
          if (buffer[b] === 0x0a) {
            newlinePositions.push(b);
          }
        }

        if (newlinePositions.length === 0) {
          carryoverBytes = Buffer.from(buffer);
          readEnd = readStart;
          continue;
        }

        carryoverBytes = Buffer.from(buffer.subarray(0, newlinePositions[0]));

        // Parse complete lines in reverse (newest → oldest for backward iteration)
        const messages: MuxMessage[] = [];
        for (let nl = newlinePositions.length - 1; nl >= 0; nl--) {
          const lineStart = newlinePositions[nl] + 1;
          const lineEnd =
            nl < newlinePositions.length - 1 ? newlinePositions[nl + 1] : buffer.length;
          if (lineEnd <= lineStart) continue;

          const line = buffer.subarray(lineStart, lineEnd).toString("utf-8").trim();
          if (line.length === 0) continue;
          try {
            messages.push(normalizePersistedMessage(JSON.parse(line) as MuxMessage));
          } catch {
            // Skip malformed lines
          }
        }

        if (messages.length > 0) {
          const shouldContinue = await visitor(messages);
          if (shouldContinue === false) return false;
        }

        readEnd = readStart;
      }

      // Check the very first line (accumulated in carryover)
      if (carryoverBytes.length > 0) {
        const line = carryoverBytes.toString("utf-8").trim();
        if (line.length > 0) {
          try {
            const msg = normalizePersistedMessage(JSON.parse(line) as MuxMessage);
            const shouldContinue = await visitor([msg]);
            if (shouldContinue === false) return false;
          } catch {
            // Skip malformed line
          }
        }
      }
      return true;
    } finally {
      await fh.close();
    }
  }

  /**
   * Iterate over ALL messages in history (sealed archive + active chat.jsonl) —
   * O(total-history) I/O + parse.
   *
   * ⚠️  Prefer targeted alternatives for hot paths:
   *   - getHistoryFromLatestBoundary() — for provider-request assembly
   *   - getLastMessages(n)            — when only the tail matters
   *   - hasHistory()                  — for emptiness checks
   *
   * Yields chunks of parsed messages to the visitor callback. The visitor may
   * return `false` to stop iteration early (e.g., after finding a target message).
   *
   * @param direction - 'forward' reads oldest→newest, 'backward' reads newest→oldest
   * @param visitor - Called with each chunk of messages. Return false to stop early.
   */
  async iterateFullHistory(
    workspaceId: string,
    direction: "forward" | "backward",
    visitor: (messages: MuxMessage[]) => boolean | void | Promise<boolean | void>
  ): Promise<Result<void>> {
    return this.withRecoveredHistoryResultLock(workspaceId, "Failed to iterate history", () =>
      this.iterateFullHistoryUnlocked(workspaceId, direction, visitor)
    );
  }

  /**
   * Call only while holding workspaceFileLocks for this workspace (and NOT
   * the cross-process history write lock — recovery acquires it on demand).
   */
  async iterateFullHistoryUnderLock(
    workspaceId: string,
    direction: "forward" | "backward",
    visitor: (messages: MuxMessage[]) => boolean | void | Promise<boolean | void>
  ): Promise<Result<void>> {
    try {
      await this.recoverTruncateTransactionForReads(workspaceId);
      return await this.iterateFullHistoryUnlocked(workspaceId, direction, visitor);
    } catch (error) {
      return Err(`Failed to iterate history: ${getErrorMessage(error)}`);
    }
  }

  async copyHistorySnapshotToNewWorkspace(
    sourceWorkspaceId: string,
    targetWorkspaceId: string
  ): Promise<Result<void>> {
    assert(
      sourceWorkspaceId !== targetWorkspaceId,
      "history snapshot target must be a new workspace"
    );
    const snapshot = await this.withRecoveredHistoryWriteResultLock(
      sourceWorkspaceId,
      "Failed to read history snapshot",
      async () =>
        Ok({
          archive: await this.readExistingFile(this.getChatArchivePath(sourceWorkspaceId)),
          chat: await this.readExistingFile(this.getChatHistoryPath(sourceWorkspaceId)),
        })
    );
    if (!snapshot.success) {
      return snapshot;
    }

    return this.withRecoveredHistoryWriteResultLock(
      targetWorkspaceId,
      "Failed to copy history snapshot",
      async () => {
        invalidateHistoryAppendProvenance();
        for (const [targetPath, contents] of [
          [this.getChatArchivePath(targetWorkspaceId), snapshot.data.archive],
          [this.getChatHistoryPath(targetWorkspaceId), snapshot.data.chat],
        ] as const) {
          if (contents === null) {
            await this.files.promises.rm(targetPath, { force: true });
          } else {
            await this.files.writeFileAtomic(targetPath, contents);
          }
        }
        return Ok(undefined);
      }
    );
  }

  /** The append preconditions of acceptCompactionReplacement; call under the write lock. */
  private async admitsAppendUnlocked(
    workspaceId: string,
    observer: {
      admitsFullHistory?: (messages: MuxMessage[]) => boolean;
      maxHistorySequence?: number;
    }
  ): Promise<Result<boolean>> {
    const { admitsFullHistory, maxHistorySequence } = observer;
    if (maxHistorySequence != null) {
      const newer = await this.hasRowAboveSequenceUnlocked(workspaceId, maxHistorySequence);
      if (!newer.success || newer.data) return newer.success ? Ok(false) : newer;
    }
    if (!admitsFullHistory) return Ok(true);
    const rows: MuxMessage[] = [];
    const scanned = await this.iterateFullHistoryUnlocked(workspaceId, "forward", (chunk) => {
      rows.push(...chunk);
    });
    return scanned.success ? Ok(admitsFullHistory(rows)) : scanned;
  }

  /**
   * Whether a row has a historySequence above `max`, read back from the tail (#5286).
   * Precondition: sequences never decrease in file order, active file after archive
   * (appendToHistory assigns them in order). So the first chunk that holds a sequenced row
   * decides: every row in it is checked, and no older chunk is read. A chunk whose rows break
   * that order fails closed: it reports a newer row, so the caller's append is skipped.
   */
  private async hasRowAboveSequenceUnlocked(
    workspaceId: string,
    max: number
  ): Promise<Result<boolean>> {
    let newer = false;
    const scanned = await this.iterateFullHistoryUnlocked(workspaceId, "backward", (chunk) => {
      // Newest first: each sequence must be at most the one before it.
      let previous = Number.POSITIVE_INFINITY;
      for (const message of chunk) {
        const sequence = message.metadata?.historySequence;
        if (sequence == null) continue;
        if (sequence > max || sequence > previous) newer = true;
        previous = sequence;
      }
      return previous === Number.POSITIVE_INFINITY;
    });
    return scanned.success ? Ok(newer) : scanned;
  }

  private async iterateFullHistoryUnlocked(
    workspaceId: string,
    direction: "forward" | "backward",
    visitor: (messages: MuxMessage[]) => boolean | void | Promise<boolean | void>
  ): Promise<Result<void>> {
    const chatPath = this.getChatHistoryPath(workspaceId);
    const archivePath = this.getChatArchivePath(workspaceId);
    try {
      if (direction === "forward") {
        // Archived rows are strictly older than active rows.
        const completed = await this.iterateForward(archivePath, visitor);
        if (completed) {
          await this.iterateForward(chatPath, visitor);
        }
      } else {
        const completed = await this.iterateBackward(chatPath, visitor);
        if (completed) {
          await this.iterateBackward(archivePath, visitor);
        }
      }
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to iterate history: ${message}`);
    }
  }

  private getOldestHistorySequence(messages: readonly MuxMessage[]): number | undefined {
    let oldest: number | undefined;

    for (const message of messages) {
      const sequence = message.metadata?.historySequence;
      if (!isNonNegativeInteger(sequence)) {
        continue;
      }

      if (oldest === undefined || sequence < oldest) {
        oldest = sequence;
      }
    }

    return oldest;
  }

  private getNewestHistorySequence(messages: readonly MuxMessage[]): number | undefined {
    let newest: number | undefined;

    for (const message of messages) {
      const sequence = message.metadata?.historySequence;
      if (!isNonNegativeInteger(sequence)) {
        continue;
      }

      if (newest === undefined || sequence > newest) {
        newest = sequence;
      }
    }

    return newest;
  }

  /**
   * Newest sequence any row ever held: the persisted rows and the durable no-reuse floor.
   * Allocation starts above it (getNextHistorySequence, refreshSequenceCounterUnderWriteLock).
   */
  private async getMaxHistorySequence(workspaceId: string): Promise<number> {
    const rowMax = await this.getMaxRowHistorySequence(workspaceId);
    return Math.max(rowMax, (await this.readHistorySequenceFloor(workspaceId)) - 1);
  }

  /**
   * Sequences are never reused in a workspace. User rationale: memory files cite transcript
   * rows as `<workspaceId>:<historySequence>`, and `[id: N]` markers and session_history
   * item_ids name rows by sequence. A citation must keep naming the same row forever, or fail
   * as missing; a reused sequence would silently point it at an unrelated message (a saved
   * `a1:0` citation resolving to the first message after `/clear`).
   *
   * Removed rows no longer witness their sequences, so every path that removes rows calls this
   * under the write lock BEFORE its rewrite commits: it persists the next free sequence in the
   * floor file (persist before the visible state changes) and returns it for the post-removal
   * counter. A crash between the floor write and the rewrite only leaves a gap. Appends never
   * write the floor; their rows witness their own sequences. Older builds ignore the file and
   * may still reuse after their own removals, so keep the defenses against reused sequences.
   */
  private async reserveRemovedHistorySequencesUnderWriteLock(
    workspaceId: string,
    removed: readonly MuxMessage[]
  ): Promise<number> {
    const floor = await this.readHistorySequenceFloor(workspaceId);
    // `removed` covers rows the scanners skip (oversized lines) but a rewrite still removes.
    const next = Math.max(
      this.sequenceCounters.get(workspaceId) ?? 0,
      (await this.getMaxRowHistorySequence(workspaceId)) + 1,
      (this.getNewestHistorySequence(removed) ?? -1) + 1,
      floor
    );
    if (next > floor) {
      const sessionDir = this.getSessionDir(workspaceId);
      await this.files.ensurePrivateDir(sessionDir);
      await this.files.writeFileAtomic(
        path.join(sessionDir, HISTORY_SEQUENCE_FLOOR_FILE_NAME),
        JSON.stringify({ next }),
        { mode: 0o600 }
      );
    }
    return next;
  }

  /** Self-healing: a missing, unreadable or malformed floor file reads as 0 and never throws. */
  private async readHistorySequenceFloor(workspaceId: string): Promise<number> {
    let handle: fs.FileHandle | undefined;
    try {
      // Like the append-provenance receipt: never follow a link or block on a FIFO.
      handle = await this.files.promises.open(
        path.join(this.getSessionDir(workspaceId), HISTORY_SEQUENCE_FLOOR_FILE_NAME),
        this.files.constants.O_RDONLY |
          (this.files.constants.O_NOFOLLOW ?? 0) |
          (this.files.constants.O_NONBLOCK ?? 0)
      );
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > HISTORY_SEQUENCE_FLOOR_MAX_BYTES) return 0;
      const buffer = Buffer.alloc(HISTORY_SEQUENCE_FLOOR_MAX_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return parseHistorySequenceFloor(buffer.subarray(0, bytesRead).toString("utf8"));
    } catch {
      return 0;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async getMaxRowHistorySequence(workspaceId: string): Promise<number> {
    let maxSequence = -1;

    // Full scan of the active file (cheap post-rotation; see getNextHistorySequence
    // for why we don't trust the tail alone).
    await this.iterateForward(this.getChatHistoryPath(workspaceId), (messages) => {
      const newest = this.getNewestHistorySequence(messages);
      if (newest !== undefined && newest > maxSequence) {
        maxSequence = newest;
      }
    });

    // The archive holds strictly-older sequences than chat.jsonl, so it only
    // decides the counter when chat.jsonl is missing/hand-edited.
    const archiveMax = await this.getArchiveTailMaxSequence(workspaceId);

    return Math.max(maxSequence, archiveMax);
  }

  /**
   * Newest sequenced row in the sealed archive, or -1 when none. Scans the
   * archive tail until a sequenced row is found instead of parsing the whole
   * file (archived appends are sequence-ordered).
   */
  private async getArchiveTailMaxSequence(workspaceId: string): Promise<number> {
    let archiveMax = -1;
    await this.iterateBackward(this.getChatArchivePath(workspaceId), (messages) => {
      const newest = this.getNewestHistorySequence(messages);
      if (newest !== undefined && newest > archiveMax) {
        archiveMax = newest;
      }
      return archiveMax === -1; // keep scanning until any sequence is found
    });
    return archiveMax;
  }

  async hasHistoryBeforeSequence(
    workspaceId: string,
    beforeHistorySequence: number
  ): Promise<boolean> {
    assert(
      typeof workspaceId === "string" && workspaceId.trim().length > 0,
      "workspaceId is required"
    );
    assert(
      isNonNegativeInteger(beforeHistorySequence),
      "hasHistoryBeforeSequence requires a non-negative integer"
    );

    return this.withRecoveredHistoryLock(workspaceId, () =>
      this.hasHistoryBeforeSequenceUnlocked(workspaceId, beforeHistorySequence)
    );
  }

  private async hasHistoryBeforeSequenceUnlocked(
    workspaceId: string,
    beforeHistorySequence: number
  ): Promise<boolean> {
    // No non-negative sequence is below 0. Replay of an uncompacted chat usually
    // starts at sequence 0, so this skips parsing the whole file (#4655).
    if (beforeHistorySequence === 0) {
      return false;
    }

    let hasOlder = false;
    const visitor = (messages: MuxMessage[]): boolean | void => {
      for (const message of messages) {
        const sequence = message.metadata?.historySequence;
        if (!isNonNegativeInteger(sequence)) {
          continue;
        }

        if (sequence < beforeHistorySequence) {
          hasOlder = true;
          return false;
        }
      }
    };

    // Order does not change this existence check, only its cost. The archive's
    // newest rows are usually already older than the replayed active epoch, so
    // its last chunk answers; chat.jsonl rows are mostly >= the replay's oldest
    // sequence and would be parsed in full before reaching the archive.
    // An unreadable archive must not fail a check that chat.jsonl alone answers
    // (reading chat.jsonl first never opened the archive then), so its error is
    // rethrown only when chat.jsonl has no older row either.
    let archiveError: Error | undefined;
    const scanArchive = async () => {
      archiveError = undefined;
      try {
        await this.iterateBackward(this.getChatArchivePath(workspaceId), visitor);
      } catch (error) {
        archiveError = error instanceof Error ? error : new Error(String(error));
      }
    };
    await scanArchive();
    if (!hasOlder) {
      await this.iterateBackward(this.getChatHistoryPath(workspaceId), visitor);
    }
    // A rotation by another backend can move an older row out of chat.jsonl after
    // the archive read above. Rotation appends the sealed prefix to the archive
    // before it rewrites chat.jsonl, so reading the archive once more after
    // chat.jsonl sees that row. Only a "no" answer pays for the second read.
    if (!hasOlder) {
      await scanArchive();
    }
    if (!hasOlder && archiveError !== undefined) {
      throw archiveError;
    }

    return hasOlder;
  }

  /**
   * Read one compaction-epoch history window older than `beforeHistorySequence`.
   *
   * Returns messages whose historySequence is strictly less than `beforeHistorySequence`
   * and belong to the nearest-older boundary window.
   */
  async getHistoryBoundaryWindow(
    workspaceId: string,
    beforeHistorySequence: number
  ): Promise<Result<{ messages: MuxMessage[]; hasOlder: boolean }>> {
    assert(
      typeof workspaceId === "string" && workspaceId.trim().length > 0,
      "workspaceId is required"
    );
    assert(
      isNonNegativeInteger(beforeHistorySequence),
      "getHistoryBoundaryWindow requires beforeHistorySequence to be a non-negative integer"
    );

    const operation = async (): Promise<Result<{ messages: MuxMessage[]; hasOlder: boolean }>> => {
      // Crossing into older epochs needs the rotated layout: a crash between the archive append
      // and the chat.jsonl rewrite leaves the sealed prefix in both files, which this read would
      // return twice. The windowed chat-open reads skip this check (#5300); paging older pays it.
      await this.ensureSealedHistoryRotatedUnlocked(workspaceId);
      // Scan boundaries newest→oldest and pick the first window that has rows older
      // than the cursor. Boundaries newer than the rotation point live in chat.jsonl;
      // older ones live in the sealed archive.
      for (const filePath of [
        this.getChatHistoryPath(workspaceId),
        this.getChatArchivePath(workspaceId),
      ]) {
        for (let skip = 0; ; skip++) {
          const boundaryOffset = await this.findLastBoundaryByteOffset(filePath, skip);
          if (boundaryOffset === null) {
            break;
          }

          const tailMessages = await this.readHistoryFromOffset(filePath, boundaryOffset);
          const windowMessages = tailMessages.filter((message) => {
            const sequence = message.metadata?.historySequence;
            return isNonNegativeInteger(sequence) && sequence < beforeHistorySequence;
          });

          if (windowMessages.length === 0) {
            continue;
          }

          const oldestWindowSequence = this.getOldestHistorySequence(windowMessages);
          assert(
            oldestWindowSequence !== undefined,
            "window messages filtered by historySequence must include a sequence"
          );

          const hasOlder = await this.hasHistoryBeforeSequenceUnlocked(
            workspaceId,
            oldestWindowSequence
          );
          return Ok({ messages: windowMessages, hasOlder });
        }
      }

      // No older boundary window found. Fall back to pre-boundary rows (or empty on uncompacted history).
      const allMessages = [
        ...(await this.readArchivedHistory(workspaceId)),
        ...(await this.readChatHistory(workspaceId)),
      ];
      const preBoundaryMessages = allMessages.filter((message) => {
        const sequence = message.metadata?.historySequence;
        return isNonNegativeInteger(sequence) && sequence < beforeHistorySequence;
      });

      if (preBoundaryMessages.length === 0) {
        return Ok({ messages: [], hasOlder: false });
      }

      const oldestWindowSequence = this.getOldestHistorySequence(preBoundaryMessages);
      assert(
        oldestWindowSequence !== undefined,
        "pre-boundary messages filtered by historySequence must include a sequence"
      );

      const hasOlder = await this.hasHistoryBeforeSequenceUnlocked(
        workspaceId,
        oldestWindowSequence
      );
      return Ok({ messages: preBoundaryMessages, hasOlder });
    };

    try {
      return await this.withRecoveredHistoryLock(workspaceId, operation);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to read history boundary window: ${message}`);
    }
  }

  async getMessagesForCompactionEpoch(
    workspaceId: string,
    metadata: CompactionCompletionMetadata
  ): Promise<Result<{ messages: MuxMessage[]; summary: MuxMessage }>> {
    assert(
      typeof workspaceId === "string" && workspaceId.trim().length > 0,
      "workspaceId is required"
    );
    assert(
      metadata.workspaceId === workspaceId,
      "compaction metadata workspace must match request"
    );
    assert(
      isNonNegativeInteger(metadata.summaryHistorySequence),
      "summaryHistorySequence must be a non-negative integer"
    );

    try {
      const messages: MuxMessage[] = [];
      let summary: MuxMessage | undefined;
      const lowerBound = metadata.previousBoundaryHistorySequence;
      const seenHistorySequences = new Set<number>();

      // The just-compacted epoch can straddle chat-archive.jsonl and chat.jsonl after
      // sealed-history rotation, so scan the full logical history under the workspace
      // lock; otherwise a concurrent boundary rotation can move rows between files mid-scan.
      const iteration = await this.withRecoveredHistoryLock(workspaceId, () =>
        this.iterateFullHistoryUnlocked(workspaceId, "forward", (chunk) => {
          for (const message of chunk) {
            const sequence = message.metadata?.historySequence;
            if (!isNonNegativeInteger(sequence)) continue;
            if (seenHistorySequences.has(sequence)) continue;
            seenHistorySequences.add(sequence);

            if (
              sequence === metadata.summaryHistorySequence &&
              message.id === metadata.summaryMessageId
            ) {
              summary = message;
              continue;
            }

            if (sequence >= metadata.summaryHistorySequence) continue;
            if (lowerBound !== undefined && sequence <= lowerBound) continue;
            if (message.id === metadata.compactionRequestMessageId) continue;
            if (isDurableContextBoundaryMarker(message)) continue;
            messages.push(message);
          }
        })
      );
      if (!iteration.success) {
        return Err(`Failed to read compaction epoch messages: ${iteration.error}`);
      }

      if (summary === undefined) {
        return Err(`Compaction summary not found: ${metadata.summaryMessageId}`);
      }

      return Ok({ messages, summary });
    } catch (error) {
      return Err(`Failed to read compaction epoch messages: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Read messages from a compaction boundary onward.
   * Falls back to full history if no boundary exists (new/uncompacted workspace).
   * Unreadable reset evidence is a provider privacy floor that skip/fallback cannot cross.
   *
   * @param skip How many boundaries to skip (counting from the latest, across
   *             chat.jsonl and the sealed archive). 0 = read from the latest
   *             boundary, 1 = from the penultimate, etc. When the requested
   *             boundary doesn't exist, falls back to the next-available
   *             boundary, then to full history.
   *
   * Prefer this over iterateFullHistory() for provider-request assembly and any path
   * that only needs the active compaction epoch.
   */
  async getHistoryFromLatestBoundary(
    workspaceId: string,
    skip = 0,
    observer?: HistoryReadObserver
  ): Promise<Result<MuxMessage[]>> {
    try {
      return await this.withRecoveredHistoryLock(
        workspaceId,
        () => this.getHistoryFromLatestBoundaryUnlocked(workspaceId, skip, observer?.onBytesRead),
        observer?.onLockAcquired
      );
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to read history from boundary: ${message}`);
    }
  }

  /**
   * The newest rows of getHistoryFromLatestBoundary(workspaceId) for windowed onChat replay
   * (#4961), or "not-windowable" when the caller must use that full read. The contract is
   * documented at readProviderHistoryWindow.
   */
  async getHistoryWindowFromLatestBoundary(
    workspaceId: string,
    caps: HistoryWindowCaps
  ): Promise<Result<HistoryWindow>> {
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      "Failed to read history window",
      async () => {
        // No ensureSealedHistoryRotatedUnlocked (#5300), as in getStatusHistorySuffix: a legacy
        // file with no boundary in its active epoch made that check scan the whole of chat.jsonl
        // (~1 s at 524 MB) inside chat-open. The bounded read needs rotation neither for
        // correctness (readActiveEpochTail stops at the epoch start, so a sealed prefix is never
        // returned) nor for boundedness. The same holds for the page and since reads below. The
        // next full read (provider request, commitPartial) still rotates lazily.
        return Ok(
          await readProviderHistoryWindow(
            {
              chat: this.getChatHistoryPath(workspaceId),
              archive: this.getChatArchivePath(workspaceId),
            },
            caps,
            this.files
          )
        );
      }
    );
  }

  /** In-epoch page before `beforeHistorySequence` (#4961); see readProviderHistoryPage. */
  async getHistoryPageFromLatestBoundary(
    workspaceId: string,
    caps: HistoryWindowCaps,
    beforeHistorySequence: number
  ): Promise<Result<HistoryPage>> {
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      "Failed to read history page",
      async () => {
        // No rotation check: see getHistoryWindowFromLatestBoundary.
        const paths = {
          chat: this.getChatHistoryPath(workspaceId),
          archive: this.getChatArchivePath(workspaceId),
        };
        return Ok(await readProviderHistoryPage(paths, caps, beforeHistorySequence, this.files));
      }
    );
  }

  /** Since reconnect range of a windowed client (#4961); see readProviderHistorySince. */
  async getHistorySinceFromLatestBoundary(
    workspaceId: string,
    caps: HistoryWindowCaps,
    since: { floor: number; anchor: number }
  ): Promise<Result<HistorySinceRange>> {
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      "Failed to read history since range",
      async () => {
        // No rotation check: see getHistoryWindowFromLatestBoundary.
        const paths = {
          chat: this.getChatHistoryPath(workspaceId),
          archive: this.getChatArchivePath(workspaceId),
        };
        return Ok(await readProviderHistorySince(paths, caps, since, this.files));
      }
    );
  }

  /**
   * Sidebar status read (#4720, #4790): a suffix of getHistoryFromLatestBoundary(workspaceId)
   * holding at least `minMatching` rows that satisfy `matches` (or the whole read when it has
   * fewer), so the status tick never parses the whole active epoch.
   *
   * Rows over SESSION_HISTORY_MAX_LINE_BYTES are status-grade, never provider-grade: tool
   * payloads come back null and file URLs "" (readStatusHistorySuffix).
   *
   * Lock scope: only truncate recovery, open and fstat run under the history lock; the
   * scan and the final stamp check run on the pinned descriptors after it is released, so
   * partial writes and chat opens no longer wait behind a giant-row scan. Why that is safe:
   * - Every in-process mutation holds the same mutex for its whole read+replace (see
   *   withCrossProcessWriteLock, always nested inside it), so the captured chat/archive pair
   *   never sits between two steps of a transaction.
   * - No production writer shrinks or rewrites history bytes in place: appends use O_APPEND
   *   (appendHistoryUnderWriteLock, rotation's archive "a+"), torn tails are delimited by
   *   APPENDING a newline (historyAppendProvenance, rotation), every rewrite goes through
   *   writeFileAtomic / rename, and truncate recovery only removes or renames the archive, its
   *   tombstone and the marker. The pinned inodes therefore keep the snapshot bytes, and every
   *   read stays within the captured sizes.
   * - A foreign in-place shrink makes a positional read come back short, which fails closed;
   *   any append, rotation or replacement fails the stamp check.
   * - A failed unlocked scan falls back once to the fully locked read (today's cost, paid only
   *   on a conflict), so an in-process writer never makes status skip a tick. If that read
   *   fails too, Err: the status tick keeps the current status and retries at its normal
   *   interval, the path cross-process races already take today.
   * - On Windows an async replacement retries in writeFileAtomic until the scan closes its
   *   descriptors, and synchronous publications and truncations wait for in-flight scans first
   *   (unlockedHistoryScans).
   */
  async getStatusHistorySuffix(
    workspaceId: string,
    minMatching: number,
    matches: (message: MuxMessage) => boolean
  ): Promise<Result<MuxMessage[]>> {
    // No ensureSealedHistoryRotatedUnlocked: the bounded read needs rotation neither for
    // correctness nor for boundedness, and a background tick must stay read-only instead of
    // paying a one-time full-file scan under the cross-process write lock. Boundary writes,
    // replay and provider requests still rotate.
    const paths = {
      chat: this.getChatHistoryPath(workspaceId),
      archive: this.getChatArchivePath(workspaceId),
    };
    const read = async (snapshot: OpenHistorySnapshot) => {
      try {
        return Ok(await readStatusHistorySuffix(snapshot, minMatching, matches));
      } finally {
        await snapshot.close();
      }
    };
    const lockedRead = () =>
      this.withRecoveredHistoryResultLock(workspaceId, STATUS_SUFFIX_ERROR_PREFIX, async () =>
        read(await openHistorySnapshot(paths, this.files))
      );
    // Only truncate recovery + open + fstat need the lock (see the doc comment). read() closes
    // the snapshot before any lockedRead() fallback: a writer waiting for this scan holds
    // the mutex that fallback needs.
    let snapshot: OpenHistorySnapshot;
    try {
      snapshot = await this.withRecoveredHistoryLock(workspaceId, async () => {
        const opened = await openHistorySnapshot(paths, this.files);
        const release = unlockedHistoryScans.track([paths.chat, paths.archive]);
        return { ...opened, close: () => opened.close().finally(release) };
      });
    } catch (error) {
      return Err(`${STATUS_SUFFIX_ERROR_PREFIX}: ${getErrorMessage(error)}`);
    }
    try {
      return await read(snapshot);
    } catch {
      // A writer changed history mid-scan. Skipping made status miss 7/50 ticks under
      // continuous appends (#4790 UAT), so fall back once to the whole-read lock: base's cost,
      // paid only on a conflict, and in-process writers cannot change the files under it.
      return lockedRead();
    }
  }

  /** Lifecycle decisions retain malformed IDs/parts without bypassing the raw privacy floor. */
  async getControlEvidenceFromLatestBoundary(
    workspaceId: string
  ): Promise<Result<HistoryControlRow[]>> {
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      "Failed to read history control evidence",
      async () => {
        await this.ensureSealedHistoryRotatedUnlocked(workspaceId);
        return Ok(
          await readHistoryControlEvidenceFromLatestBoundary(
            {
              chat: this.getChatHistoryPath(workspaceId),
              archive: this.getChatArchivePath(workspaceId),
            },
            0,
            this.files
          )
        );
      }
    );
  }

  private async getHistoryFromLatestBoundaryUnlocked(
    workspaceId: string,
    skip: number,
    onBytesRead?: (bytes: number) => void,
    /** Write-lock ownership check when the caller already holds the history write lock. */
    assertStillOwned?: () => Promise<void>
  ): Promise<Result<MuxMessage[]>> {
    // One-time lazy migration: seal any pre-boundary prefix left in chat.jsonl
    // by older builds so this read (and every later one) stays O(active epoch).
    await this.ensureSealedHistoryRotatedUnlocked(workspaceId, assertStillOwned);

    // Provider and control-evidence reads share raw privacy floors. UI browsing
    // and archival rotation keep the durable-boundary locator and the full log.
    const paths = {
      chat: this.getChatHistoryPath(workspaceId),
      archive: this.getChatArchivePath(workspaceId),
    };
    // Skip 0 (every provider request and replay) reads the active epoch once (#4655); older
    // epochs keep the two-pass reader, whose clamp-to-oldest fallback needs the full location.
    return Ok(
      skip === 0
        ? await readProviderHistory(paths, { onBytesRead }, this.files)
        : await readProviderHistoryFromLatestBoundary(paths, skip, { onBytesRead }, this.files)
    );
  }

  // ── Sealed-history rotation ─────────────────────────────────────────────
  // Compaction (and /clear --soft) appends a durable context boundary but, by
  // itself, never shrinks chat.jsonl. Rotation moves the sealed prefix —
  // everything before the latest durable boundary — into chat-archive.jsonl so
  // hot-path reads and the per-turn updateHistory rewrite stay O(active epoch).
  // Pre-boundary history remains fully accessible (Load More, exports, usage
  // rebuilds) through the archive-aware read paths above.

  /**
   * One-time-per-process check that seals any pre-boundary prefix left in
   * chat.jsonl. Newly written boundaries rotate eagerly at write time; this
   * lazily migrates files produced before rotation existed (or by crashes
   * between boundary write and rotation). Only full reads, older-epoch paging,
   * control evidence and boundary writes run it; the bounded chat-open and
   * status reads skip it because they stay correct on unrotated files (#5300).
   */
  private async ensureSealedHistoryRotatedUnlocked(
    workspaceId: string,
    assertStillOwned?: () => Promise<void>
  ): Promise<void> {
    if (this.sealedRotationChecked.has(workspaceId)) {
      return;
    }

    try {
      const provenance = this.getAppendProvenance(workspaceId);
      if (!provenance.inTransaction()) {
        // Pass the lock's ownership check through, like the eager path after a boundary
        // write: a reclaimed stale lock must stop rotation before its destructive steps.
        await this.withHistoryWriteFileLock(workspaceId, async (assertLockOwned) => {
          if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files))
            return;
          await this.files.ensurePrivateDir(this.getSessionDir(workspaceId));
          await provenance.runMutation(
            () => this.ensureSealedHistoryRotatedUnlocked(workspaceId, assertLockOwned),
            assertLockOwned
          );
        });
        return;
      }
      const offset = await this.findLastBoundaryByteOffset(this.getChatHistoryPath(workspaceId));
      if (offset !== null && offset !== 0) {
        await this.rotateSealedHistoryUnlocked(workspaceId, assertStillOwned);
      }
      this.sealedRotationChecked.add(workspaceId);
    } catch (error) {
      this.sealedRotationChecked.delete(workspaceId);
      if (error instanceof TruncateRecoveryError) throw error;
      // A caller that holds the write lock must not continue its own writes after losing it:
      // only a still-owned lock lets a failed rotation pass as best effort.
      if (assertStillOwned) await assertStillOwned();
      // Rotation is an optimization — reads remain correct on unrotated files.
      log.warn("Failed to rotate sealed chat history", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Move the sealed prefix of chat.jsonl (everything before the latest durable
   * context boundary) into chat-archive.jsonl. Must be called while holding the
   * workspace file lock.
   *
   * Crash safety: archived lines are fsynced before chat.jsonl is rewritten, so
   * a crash in between leaves duplicated rows in archive + chat.jsonl. The next
   * rotation deduplicates sequence-covered prefix rows only after verifying
   * that the archive contains the same complete row identity.
   */
  private async rotateSealedHistoryUnlocked(
    workspaceId: string,
    assertStillOwned?: () => Promise<void>
  ): Promise<void> {
    const chatPath = this.getChatHistoryPath(workspaceId);
    const archivePath = this.getChatArchivePath(workspaceId);

    // Re-verify truncation recovery under THIS lock hold before touching the archive.
    // The lazy read path recovers under an earlier hold of the lock and then re-acquires
    // it to rotate; a foreign backend can truncate and crash in that gap (marker +
    // tombstone, no archive). Appending would then create an archive that the next
    // recovery cannot match to the marker, so recovery deletes it with the rotated rows.
    // Rolling back first restores the tombstoned archive, and rotation appends to it. Two
    // stats when there is nothing to do.
    // The artifact probe is part of recovery: a failed stat must not pass as a rotation error.
    try {
      if (await this.truncateRecoveryArtifactsPresent(workspaceId)) {
        invalidateHistoryAppendProvenance();
        await this.recoverTruncateTransactionUnlocked(workspaceId, assertStillOwned);
      }
    } catch (error) {
      throw new TruncateRecoveryError(getErrorMessage(error), { cause: error });
    }

    const boundaryOffset = await this.findLastBoundaryByteOffset(chatPath);
    if (boundaryOffset === null || boundaryOffset === 0) {
      return; // Nothing sealed — boundary already starts the file (or no boundary).
    }

    invalidateHistoryAppendProvenance();
    const fileBuffer = await this.files.promises.readFile(chatPath);
    const sealedPrefix = fileBuffer.subarray(0, boundaryOffset);
    const activeTail = fileBuffer.subarray(boundaryOffset);

    // Sequence coverage only identifies possible crash-replay copies. A repaired
    // row (especially a reset) may reuse an old sequence without being archived.
    const archivedMaxSequence = await this.getArchiveTailMaxSequence(workspaceId);
    const candidates = new Set<string>();
    // Parsed equality loses duplicate-key reset markers. Compare exact bytes,
    // including whitespace and invalid UTF-8, before discarding a replayed row.
    const fingerprint = (line: Buffer) => createHash("sha256").update(line).digest("hex");
    const prefixRows = splitHistoryLines(sealedPrefix).map((line) => {
      try {
        const message = JSON.parse(line.toString("utf8")) as MuxMessage;
        const sequence = message.metadata?.historySequence;
        if (isNonNegativeInteger(sequence) && sequence <= archivedMaxSequence) {
          const key = fingerprint(line);
          candidates.add(key);
          return { line, fingerprint: key };
        }
      } catch {
        // Malformed reset fragments must survive rotation byte-for-byte.
      }
      return { line, fingerprint: undefined };
    });
    const verifiedCopies = new Set<string>();
    if (candidates.size > 0) {
      await this.iterateForward(archivePath, (_messages, _rawLines, rawBytes) => {
        for (const line of splitHistoryLines(rawBytes)) {
          const key = fingerprint(line);
          if (candidates.delete(key)) verifiedCopies.add(key);
        }
        return candidates.size > 0;
      });
    }
    const linesToArchive = prefixRows
      .filter((row) => row.fingerprint === undefined || !verifiedCopies.has(row.fingerprint))
      .map((row) => row.line);

    if (linesToArchive.length > 0) {
      // Append + fsync BEFORE rewriting chat.jsonl: a crash must never lose
      // sealed rows, only (at worst) duplicate them, which the dedupe above heals.
      if (assertStillOwned) await assertStillOwned();
      const fh = await this.files.promises.open(archivePath, "a+");
      try {
        // A failed archive write can leave a torn tail while chat still contains
        // the complete rows. Delimit that evidence before replaying those rows.
        const { size } = await fh.stat();
        if (size > 0) {
          const tail = Buffer.alloc(1);
          const read = await fh.read(tail, 0, 1, size - 1);
          assert(read.bytesRead === 1, "archive tail must remain readable under the history lock");
          if (tail[0] !== 10) {
            if (assertStillOwned) await assertStillOwned();
            await fh.writeFile("\n");
          }
        }
        if (assertStillOwned) await assertStillOwned();
        await fh.writeFile(Buffer.concat(linesToArchive));
        await fh.sync();
      } finally {
        await fh.close();
      }
    }

    if (assertStillOwned)
      await publishCompactionFile(
        chatPath,
        activeTail,
        () => true,
        this.files,
        undefined,
        assertStillOwned
      );
    else await this.files.writeFileAtomic(chatPath, activeTail);

    log.debug("Rotated sealed chat history into archive", {
      workspaceId,
      sealedBytes: boundaryOffset,
      archivedLines: linesToArchive.length,
    });
  }

  /**
   * Read the last N messages from history by reading files in reverse.
   * Much cheaper than iterateFullHistory() when only the tail is needed.
   * Continues into the sealed archive when the active epoch has fewer than N rows.
   */
  async getLastMessages(workspaceId: string, n: number): Promise<Result<MuxMessage[]>> {
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      `Failed to read last ${n} messages`,
      async () => {
        try {
          const messages = await this.readLastMessagesFromFile(
            this.getChatHistoryPath(workspaceId),
            n
          );
          if (messages.length < n) {
            const archived = await this.readLastMessagesFromFile(
              this.getChatArchivePath(workspaceId),
              n - messages.length
            );
            return Ok([...archived, ...messages]);
          }
          return Ok(messages);
        } catch (error) {
          const message = getErrorMessage(error);
          return Err(`Failed to read last ${n} messages: ${message}`);
        }
      }
    );
  }

  /**
   * Check if a workspace has any chat history without parsing the files.
   * Much cheaper than iterateFullHistory() when only an emptiness check is needed.
   */
  async hasHistory(workspaceId: string): Promise<boolean> {
    return this.withRecoveredHistoryLock(workspaceId, async () => {
      for (const filePath of [
        this.getChatHistoryPath(workspaceId),
        this.getChatArchivePath(workspaceId),
      ]) {
        try {
          const stat = await this.files.promises.stat(filePath);
          if (stat.size > 0) {
            return true;
          }
        } catch {
          // Missing file — keep checking.
        }
      }
      return false;
    });
  }

  /**
   * Read the partial message for a workspace, if it exists.
   * Startup admission must distinguish unreadable state from an absent partial.
   */
  async readPartial(
    workspaceId: string,
    options?: { throwOnError?: boolean }
  ): Promise<MuxMessage | null> {
    return this.readPartialFile(workspaceId, {
      throwOnError: options?.throwOnError,
      status: false,
    });
  }

  /**
   * Status-grade partial read for the sidebar status transcript (#5213). A partial over
   * SESSION_HISTORY_MAX_LINE_BYTES is projected like an oversized row (#4790): tool payloads
   * null, file URLs "", fields the status formatter never reads. Like such a row, a partial
   * corrupt only inside a cut value stays readable here while readPartial drops it. Never use it
   * for provider requests.
   */
  async readStatusPartial(workspaceId: string): Promise<MuxMessage | null> {
    return this.readPartialFile(workspaceId, { status: true });
  }

  /**
   * The static workspace view's partial read (workspace.history.tail, #6832): at most `maxBytes` + 1
   * bytes, so a large partial never costs a full read and parse. "oversized" past `maxBytes`; null
   * when absent, unreadable or malformed, as readPartial treats those.
   */
  async readBoundedPartial(
    workspaceId: string,
    maxBytes: number
  ): Promise<MuxMessage | null | "oversized"> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await this.files.promises.open(this.getPartialPath(workspaceId), "r");
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let length = 0;
      // A positioned read can return fewer bytes than asked before EOF (some network filesystems).
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxBytes) return "oversized";
      const message: unknown = JSON.parse(buffer.toString("utf8", 0, length));
      return isReadableHistoryMessage(message) ? normalizePersistedMessage(message) : null;
    } catch {
      return null;
    } finally {
      await handle?.close();
    }
  }

  private async readPartialFile(
    workspaceId: string,
    options: { throwOnError?: boolean; status: boolean }
  ): Promise<MuxMessage | null> {
    try {
      const partialPath = this.getPartialPath(workspaceId);
      const bytes = await this.files.promises.readFile(partialPath);
      const data =
        options.status && bytes.length > SESSION_HISTORY_MAX_LINE_BYTES
          ? (projectStatusHistoryRow(bytes) ?? bytes.toString("utf8"))
          : bytes.toString("utf8");
      const message: unknown = JSON.parse(data);
      return isReadableHistoryMessage(message) ? normalizePersistedMessage(message) : null;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return null;
      }

      // Parse corruption cannot heal on retry; discard it instead of bricking task recovery.
      if (options.throwOnError && !(error instanceof SyntaxError)) throw error;
      log.error("Error reading partial:", error);
      return null;
    }
  }

  /**
   * Write a partial message to disk.
   */
  async writePartial(workspaceId: string, message: MuxMessage): Promise<Result<void>> {
    return this.fileLocks.withLock(workspaceId, () =>
      this.writePartialUnlocked(workspaceId, message)
    );
  }

  /**
   * Read-modify-write the partial while it still belongs to `messageId`. Returns false (writing
   * nothing) when the partial is missing, belongs to another message, or `updater` declines.
   * Callers that assembled an update from an earlier read use this so a stream started in
   * between (commit of that partial, then a new one under the fresh message id) is never
   * resurrected or overwritten. The read and the write happen under the workspace mutex AND the
   * cross-process history write lock, the same pair commitPartial holds for its whole
   * transaction, so neither this process nor a foreign backend can commit the partial between
   * them.
   */
  async updatePartialIfMessageIdMatches(
    workspaceId: string,
    messageId: string,
    updater: (current: MuxMessage) => MuxMessage | null
  ): Promise<Result<boolean>> {
    try {
      return await this.fileLocks.withLock(workspaceId, () =>
        this.withHistoryWriteFileLock(workspaceId, async () => {
          const current = await this.readPartial(workspaceId);
          if (current?.id !== messageId) {
            return Ok(false);
          }
          const updated = updater(current);
          if (updated == null) {
            return Ok(false);
          }
          const writeResult = await this.writePartialUnderWriteLock(workspaceId, updated);
          return writeResult.success ? Ok(true) : writeResult;
        })
      );
    } catch (error) {
      return Err(`Failed to update partial: ${getErrorMessage(error)}`);
    }
  }

  private async writePartialUnlocked(
    workspaceId: string,
    message: MuxMessage
  ): Promise<Result<void>> {
    try {
      // r66: partial flushes ride the cross-process history lock with an
      // in-lock removal-tombstone gate — a foreign backend's active stream
      // survives the remover's process-local cancellation, and its next
      // delta's ensurePrivateDir would otherwise recreate the deleted
      // session directory (removal holds this same lock across its
      // tombstone+delete critical section). Truncation recovery is skipped:
      // partial.json is not part of the archive/chat transaction.
      return await this.withHistoryWriteFileLock(workspaceId, () =>
        this.writePartialUnderWriteLock(workspaceId, message)
      );
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      return Err(`Failed to write partial: ${errorMessage}`);
    }
  }

  private async writePartialUnderWriteLock(
    workspaceId: string,
    message: MuxMessage
  ): Promise<Result<void>> {
    if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files)) {
      return Err(`workspace ${workspaceId} was removed; refusing partial write`);
    }
    const workspaceDir = this.getSessionDir(workspaceId);
    await this.files.ensurePrivateDir(workspaceDir);
    const partialPath = this.getPartialPath(workspaceId);

    const partialMessage: MuxMessage = {
      ...message,
      metadata: {
        ...message.metadata,
        partial: true,
      },
    };

    // Atomic write: writes to temp file then renames, preventing corruption
    // if app crashes mid-write (prevents "Unexpected end of JSON input" on read)
    await this.files.writeFileAtomic(partialPath, JSON.stringify(partialMessage, null, 2));
    return Ok(undefined);
  }

  /**
   * Delete the partial message file for a workspace.
   */
  async deletePartial(workspaceId: string): Promise<Result<void>> {
    return this.fileLocks.withLock(workspaceId, () => this.deletePartialUnlocked(workspaceId));
  }

  private async deletePartialUnlocked(workspaceId: string): Promise<Result<void>> {
    try {
      const partialPath = this.getPartialPath(workspaceId);
      await this.files.promises.unlink(partialPath);
      return Ok(undefined);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return Ok(undefined);
      }
      const errorMessage = getErrorMessage(error);
      return Err(`Failed to delete partial: ${errorMessage}`);
    }
  }

  /** Retire the captured flush, or only malformed bytes when no readable partial was captured. */
  deletePartialIfMatches(
    workspaceId: string,
    captured: MuxMessage | null,
    isCurrent: () => boolean
  ): Promise<Result<boolean>> {
    // Capture before queueing: callers may keep updating their streamed message object.
    const expected = structuredClone(captured);
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to retire compaction partial",
      async (assertStillOwned) => {
        if (!isCurrent()) return Ok(false);
        const partialPath = this.getPartialPath(workspaceId);
        let directory = false;
        let raw: string;
        try {
          raw = await this.files.promises.readFile(partialPath, "utf8");
        } catch (error) {
          if (isErrnoWithCode(error, "ENOENT")) return Ok(false);
          if (!isErrnoWithCode(error, "EISDIR")) throw error;
          directory = true;
          raw = "";
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        // A failed public read is not absence evidence. Re-read under both locks, and only
        // heal malformed content; a now-valid successor or an I/O error must remain intact.
        const current = isReadableHistoryMessage(parsed) ? normalizePersistedMessage(parsed) : null;
        await assertStillOwned();
        if (!isDeepStrictEqual(current, expected) || !isCurrent()) return Ok(false);
        // Keep the final ownership check and removal indivisible to local cancellation.
        // Both history locks exclude successor flushes from another service/process.
        // A directory at the partial path cannot contain a stream message. Remove only an
        // empty directory: rmdir refuses children, symlinks and any replacement regular file.
        if (directory) this.files.rmdirSync(partialPath);
        else this.files.unlinkSync(partialPath);
        return Ok(true);
      }
    );
  }

  /**
   * Delete the partial message file only when it still belongs to the expected message.
   * Returns true when a matching partial was deleted, false when the partial was missing
   * or belonged to a different message. The read and the unlink run under the workspace mutex
   * AND the cross-process history write lock, which partial writes also take: a foreign backend
   * (XUM_ALLOW_MULTIPLE_INSTANCES) cannot replace the partial between the check and the unlink
   * and lose its crash-recovery state (#7499).
   */
  async deletePartialIfMessageIdMatches(
    workspaceId: string,
    messageId: string
  ): Promise<Result<boolean>> {
    return this.fileLocks.withLock(workspaceId, async () => {
      try {
        return await this.withHistoryWriteFileLock(workspaceId, async (assertStillOwned) => {
          const partialPath = this.getPartialPath(workspaceId);
          const data = await this.files.promises.readFile(partialPath, "utf-8");
          const partialMessage = normalizePersistedMessage(JSON.parse(data) as MuxMessage);
          if (partialMessage.id !== messageId) {
            return Ok(false);
          }
          await assertStillOwned();
          await this.files.promises.unlink(partialPath);
          return Ok(true);
        });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return Ok(false);
        }
        const errorMessage = getErrorMessage(error);
        return Err(`Failed to delete matching partial: ${errorMessage}`);
      }
    });
  }

  /**
   * Commit any existing partial message to chat history and delete partial.json.
   *
   * This is idempotent:
   * - If the partial has already been finalized in history, it is not committed again.
   * - After committing (or if already finalized), partial.json is deleted.
   *
   * Snapshot, history append/update/delete, and partial delete run as ONE transaction under the
   * workspace mutex and the cross-process history write lock: a partial write landing between
   * the snapshot and the delete (updatePartialIfMessageIdMatches here, or a foreign backend's
   * commit of the same partial) would otherwise be appended pre-update and then dropped, or
   * resurrect an already committed partial.
   */
  async commitPartial(workspaceId: string, expectedMessageId?: string): Promise<Result<void>> {
    // Lock-free probe: most stream starts have no partial to commit, and a reader observes either
    // the old or the new atomically written file, never a torn one.
    if ((await this.readPartial(workspaceId)) == null) {
      return Ok(undefined);
    }
    let deletedSequences: number[] = [];
    const committed = await this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to commit partial",
      (assertStillOwned) =>
        this.commitPartialUnderWriteLock(
          workspaceId,
          expectedMessageId,
          assertStillOwned,
          (sequences) => (deletedSequences = sequences)
        )
    );
    // Notify after the locks are released (listeners publish to clients), and also when a later
    // step failed: the rows are gone, and a retry finds the partial orphaned and reports nothing.
    if (deletedSequences.length > 0) {
      for (const listener of this.emptyErroredReplyDeletedListeners) {
        // One failing session must neither skip the others nor fail this commit.
        try {
          listener(workspaceId, deletedSequences);
        } catch (error) {
          log.warn("Empty errored reply delete listener failed", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      }
    }
    return committed;
  }

  /** `recordDeleted` receives the sequences of the empty errored reply rows it deleted. */
  private async commitPartialUnderWriteLock(
    workspaceId: string,
    expectedMessageId: string | undefined,
    assertStillOwned: (() => Promise<void>) | undefined,
    recordDeleted: (historySequences: number[]) => void
  ): Promise<Result<void>> {
    try {
      let partial = await this.readPartial(workspaceId);
      if (!partial) {
        return Ok(undefined);
      }
      // Attempt finalization must not commit a replacement's partial. Check inside the
      // same transaction as the history write and deletion, never in a caller-side probe.
      if (expectedMessageId != null && partial.id !== expectedMessageId) return Ok(undefined);

      const hadErrorMetadata = partial.metadata?.error != null;

      // Strip transient error metadata, but persist accumulated content.
      if (partial.metadata?.error) {
        const { error, errorType, ...cleanMetadata } = partial.metadata;
        partial = { ...partial, metadata: cleanMetadata };
      }

      // A finalized partial is the completed row the failed final history write would have
      // produced, so it commits without `partial: true`. The flag belongs to partial.json only:
      // strip it from the row whatever its value (#5322).
      if (partial.metadata && "streamFinalized" in partial.metadata) {
        const {
          streamFinalized: _streamFinalized,
          partial: wasPartial,
          ...rest
        } = partial.metadata;
        partial = {
          ...partial,
          metadata: isStreamFinalizedPartial(partial) ? rest : { ...rest, partial: wasPartial },
        };
      }

      const partialSeq = partial.metadata?.historySequence;

      const historyResult = await this.getHistoryFromLatestBoundaryUnlocked(
        workspaceId,
        0,
        undefined,
        assertStillOwned
      );
      if (!historyResult.success) {
        return Err(`Failed to read history: ${historyResult.error}`);
      }

      const existingMessages = historyResult.data;

      // Identify the partial's row by message id; the sequence is a consistency check only.
      // Every stream appends its (empty) assistant placeholder before its first flush, so a
      // partial without its own row at its own sequence is orphaned: an edit truncation
      // (possibly by a foreign backend, or one that crashed before retiring partial.json)
      // removed that turn, or a stale epoch left it behind. Committing it would resurrect the
      // discarded reply after the edited prompt or overwrite a newer row that reused the
      // sequence; failing instead would block every later send. Retire it (self-healing). A
      // partial without a historySequence cannot prove it owns any row, so it is orphaned too.
      // User rationale (stale epochs): stale partial.json files from older compaction epochs
      // used to append old historySequence values at the tail. That made the next live send
      // look like a mid-history edit and the renderer truncated the visible chat at an odd
      // position.
      const partialId = partial.id;
      const existingMessage =
        partialSeq === undefined
          ? undefined
          : existingMessages.find(
              (message) =>
                message.id === partialId && message.metadata?.historySequence === partialSeq
            );
      if (!existingMessage) {
        log.warn("Deleting orphaned partial without its own history row", {
          workspaceId,
          messageId: partial.id,
          partialSeq,
        });
        return this.deletePartialUnlocked(workspaceId);
      }

      const commitWorthy = hasCommitWorthyParts(partial.parts);

      // Refusal errors can be durable even with zero assistant-visible parts:
      // finishReason lets the UI show a refusal row after error/errorType are
      // stripped on commit, and usage/toolModelUsages may be absent if the
      // provider omitted usage or metadata reads timed out.
      const hasDurableRefusalMetadata =
        hadErrorMetadata && isRefusalFinishReason(partial.metadata?.finishReason);

      const shouldCommit =
        ((partial.parts?.length ?? 0) > (existingMessage.parts?.length ?? 0) ||
          hasDurableRefusalMetadata) &&
        (commitWorthy || hasDurableRefusalMetadata);

      const shouldDeleteErroredPlaceholder =
        hadErrorMetadata &&
        !commitWorthy &&
        !hasDurableRefusalMetadata &&
        (existingMessage.parts?.length ?? 0) === 0 &&
        // A row that already holds the replay receipt keeps it (a crash after the receipt
        // write, before this partial was deleted, #5886).
        existingMessage.metadata?.anthropicThinkingReplay !== "off";

      // #5886: the receipt must outlive a turn that produced no output (see
      // withPartialReplayReceipt).
      const receiptRow = shouldCommit
        ? undefined
        : withPartialReplayReceipt(existingMessage, partial);

      if (shouldCommit) {
        const updateResult = await this.updateHistoryUnderWriteLock(
          workspaceId,
          partial,
          assertStillOwned
        );
        if (!updateResult.success) {
          return updateResult;
        }
      } else if (receiptRow) {
        const updateResult = await this.updateHistoryUnderWriteLock(
          workspaceId,
          receiptRow,
          assertStillOwned
        );
        if (!updateResult.success) {
          return updateResult;
        }
      } else if (shouldDeleteErroredPlaceholder) {
        const deleteMessageResult = await this.deleteMessageUnderWriteLock(workspaceId, partial.id);
        if (
          !deleteMessageResult.success &&
          !deleteMessageResult.error.includes("not found in history")
        ) {
          return deleteMessageResult;
        }
        if (deleteMessageResult.success) {
          // The delete is by id: corrupted history can hold duplicates at other sequences,
          // including before the latest boundary, so report what the delete removed.
          assert(
            deleteMessageResult.data.length > 0,
            "the deleted rows include the partial's own row"
          );
          recordDeleted(deleteMessageResult.data);
        }
      }

      return this.deletePartialUnlocked(workspaceId);
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      return Err(`Failed to commit partial: ${errorMessage}`);
    }
  }

  /**
   * Get or initialize the next history sequence number for a workspace.
   */
  private async getNextHistorySequence(workspaceId: string): Promise<number> {
    // Check if we already have it in memory.
    const cachedCounter = this.sequenceCounters.get(workspaceId);
    if (cachedCounter !== undefined) {
      return cachedCounter;
    }

    // User rationale: a stale partial or hand-edited chat.jsonl can leave an old
    // historySequence at the tail. Initializing from the tail would make the next
    // live message look like an edit/truncation to the renderer, so scan for max.
    const nextSeqNum = (await this.getMaxHistorySequence(workspaceId)) + 1;
    assert(
      isNonNegativeInteger(nextSeqNum),
      "next history sequence counter must be a non-negative integer"
    );
    this.sequenceCounters.set(workspaceId, nextSeqNum);
    return nextSeqNum;
  }

  /**
   * Internal helper for appending to history without acquiring lock.
   */
  private async _appendToHistoryUnlocked(
    workspaceId: string,
    message: MuxMessage
  ): Promise<Result<void>> {
    try {
      const workspaceDir = this.getSessionDir(workspaceId);
      await this.files.ensurePrivateDir(workspaceDir);

      // DEBUG: Log message append with caller stack trace
      const stack = new Error().stack?.split("\n").slice(2, 6).join("\n") ?? "no stack";
      log.debug(
        `[HISTORY APPEND] workspaceId=${workspaceId} role=${message.role} id=${message.id}`
      );
      log.debug(`[HISTORY APPEND] Call stack:\n${stack}`);

      // Ensure message has a history sequence number
      if (!message.metadata) {
        // Create metadata with history sequence
        const nextSeqNum = await this.getNextHistorySequence(workspaceId);
        assert(
          isNonNegativeInteger(nextSeqNum),
          "getNextHistorySequence must return a non-negative integer"
        );
        message.metadata = {
          historySequence: nextSeqNum,
        };
        this.sequenceCounters.set(workspaceId, nextSeqNum + 1);
      } else {
        // Message already has metadata, but may need historySequence assigned
        const existingSeqNum = message.metadata.historySequence;
        if (existingSeqNum !== undefined) {
          assert(
            isNonNegativeInteger(existingSeqNum),
            "appendToHistory requires historySequence to be a non-negative integer when provided"
          );

          // Already has a history sequence. Initialize from persisted max first so a stale
          // recovered row cannot regress the counter and make the next live append look like
          // a user edit/truncation in the renderer.
          const currentCounter = await this.getNextHistorySequence(workspaceId);
          assert(
            isNonNegativeInteger(currentCounter),
            "history sequence counter must remain a non-negative integer"
          );
          if (existingSeqNum < currentCounter) {
            return Err(
              `Refusing to append stale historySequence ${existingSeqNum}; next sequence is ${currentCounter}`
            );
          }
          this.sequenceCounters.set(workspaceId, existingSeqNum + 1);
        } else {
          // Has metadata but no historySequence, assign one
          const nextSeqNum = await this.getNextHistorySequence(workspaceId);
          assert(
            isNonNegativeInteger(nextSeqNum),
            "getNextHistorySequence must return a non-negative integer"
          );
          message.metadata = {
            ...message.metadata,
            historySequence: nextSeqNum,
          };
          this.sequenceCounters.set(workspaceId, nextSeqNum + 1);
        }
      }

      // Store the message with workspace context
      const historyEntry = {
        ...message,
        workspaceId,
      };

      // DEBUG: Log assigned sequence number
      log.debug(
        `[HISTORY APPEND] Assigned historySequence=${message.metadata.historySequence ?? "unknown"} role=${message.role}`
      );

      await this.fenceContextResetUnderHistoryLock(workspaceId, [message]);
      await this.getAppendProvenance(workspaceId).appendChat(
        Buffer.from(JSON.stringify(historyEntry) + "\n")
      );
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to append to history: ${message}`);
    }
  }

  private async fenceContextResetUnderHistoryLock(
    workspaceId: string,
    messages: readonly MuxMessage[],
    publication?: HistoryPublicationObserver
  ): Promise<void> {
    if (
      messages.some((message) => getContextBoundaryKind(message) === CONTEXT_BOUNDARY_KINDS.RESET)
    ) {
      // Reset/rollover discards context captured by foreign compactors too. Advance
      // after admission but before appending under the same lock, so a failed
      // generation write cannot leave a durable reset open to stale publication.
      // If later history staging loses ownership, keep this conservative fence: it
      // may require recomputing a summary, but only the history receipt accepts input.
      await this.getContinuousCompactionJournal(workspaceId).advanceGenerationUnderHistoryLock(
        publication?.onGenerationAdvanced,
        publication?.assertStillOwned,
        publication?.isCurrent
      );
    }
  }

  /** Serialize messages as JSONL rows tagged with workspace context. */
  private serializeHistoryEntries(messages: readonly MuxMessage[], workspaceId: string): string {
    return messages.map((msg) => JSON.stringify({ ...msg, workspaceId }) + "\n").join("");
  }

  private async readHistoryForRewrite(filePath: string): Promise<{
    rows: HistoryRewriteRow[];
    messages: MuxMessage[];
  }> {
    const raw = (await this.readExistingFileBytes(filePath)) ?? Buffer.alloc(0);
    const rows = splitHistoryLines(raw).map((line) => this.parseHistoryRewriteRow(line, filePath));
    return { rows, messages: rows.flatMap((row) => (row.message ? [row.message] : [])) };
  }

  private parseHistoryRewriteRow(line: Buffer, filePath: string): HistoryRewriteRow {
    // Match the provider scanner's row budget without the JSONL delimiter.
    const content = line.at(-1) === 10 ? line.subarray(0, -1) : line;
    const text = content.toString("utf8");
    const parsed = this.parseMessages(text, filePath, (value) =>
      isReadableHistoryMessage(value) ? normalizePersistedMessage(value) : null
    )[0];
    const protectedReset =
      parsed !== undefined &&
      ((hasRawResetMarker(text) && hasAmbiguousResetKeys(text)) ||
        // Oversized rows use the provider scanner's token probe, even when
        // intervening bytes prevent a contiguous raw reset marker match.
        (content.length > SESSION_HISTORY_MAX_LINE_BYTES &&
          hasUnreadableHistoryResetEvidence([line])));
    return {
      raw: line,
      message: protectedReset ? undefined : parsed,
      // Keep identity and sequence accounting even when the raw floor cannot be rewritten.
      protectedMessage: protectedReset ? parsed : undefined,
    };
  }

  private getProtectedRewriteMaxSequence(rows: readonly HistoryRewriteRow[]): number {
    // These parsed rows survive every partial rewrite as raw bytes, even beyond a cut.
    // Their sequences remain occupied regardless of whether they are transformable.
    return (
      this.getNewestHistorySequence(
        rows.flatMap((row) => (row.protectedMessage ? [row.protectedMessage] : []))
      ) ?? -1
    );
  }

  private serializeHistoryRewrite(
    rows: readonly HistoryRewriteRow[],
    workspaceId: string,
    transform: (message: MuxMessage, raw: Buffer) => MuxMessage | null,
    appended: readonly MuxMessage[] = []
  ): Buffer {
    // Automatic rewrites must not erase unreadable reset evidence, including
    // invalid UTF-8, duplicate keys, and markers split across malformed rows.
    const contents = rows.flatMap((row) => {
      if (!row.message) return [row.raw];
      const updated = transform(row.message, row.raw);
      if (updated === row.message) return [row.raw];
      if (updated === null) {
        if (
          hasRawResetMarker(row.raw.toString("utf8")) &&
          (!isReadableHistoryMessage(row.message) ||
            !hasRawResetMarker(JSON.stringify(row.message)))
        ) {
          throw new Error("History cleanup would erase unreadable reset evidence");
        }
        return [];
      }
      const serialized = this.serializeHistoryEntries([updated], workspaceId);
      // Unreadable/ambiguous rows stay raw above. For readable rows, payload
      // data cannot establish or stand in for a real top-level reset boundary.
      if (
        row.message.metadata?.contextBoundaryKind === CONTEXT_BOUNDARY_KINDS.RESET &&
        updated.metadata?.contextBoundaryKind !== CONTEXT_BOUNDARY_KINDS.RESET
      ) {
        throw new Error("History update would erase reset evidence");
      }
      return [Buffer.from(serialized)];
    });
    // Future appends must start a new row even when a preserved corrupt tail
    // lacked its final newline. Add only a delimiter; retain every original byte.
    const last = contents.at(-1);
    if (last && last.at(-1) !== 10) contents.push(Buffer.from("\n"));
    if (appended.length > 0) {
      contents.push(Buffer.from(this.serializeHistoryEntries(appended, workspaceId)));
    }
    return Buffer.concat(contents);
  }

  private serializeHistoryTruncation(
    rows: readonly HistoryRewriteRow[],
    workspaceId: string,
    retainedMessages: readonly MuxMessage[],
    sanitize: (message: MuxMessage) => MuxMessage = (message) => message
  ): Buffer {
    const retained = new Set(retainedMessages);
    // Partial cuts are not full clears: unreadable fragments may jointly form a
    // reset floor, even beyond the cut or in the other history file. Keep them
    // byte-for-byte, including standalone JSON strings that parse as non-messages.
    return this.serializeHistoryRewrite(rows, workspaceId, (message) =>
      !isReadableHistoryMessage(message)
        ? message
        : retained.has(message)
          ? sanitize(message)
          : null
    );
  }

  /**
   * Best-effort rotation after a durable boundary lands via append/update.
   * Failures are non-fatal: reads remain correct on unrotated files and the
   * lazy per-process check retries later.
   */
  private async rotateAfterBoundaryWriteUnlocked(
    workspaceId: string,
    message: MuxMessage,
    assertStillOwned?: () => Promise<void>
  ): Promise<void> {
    if (!isDurableContextBoundaryMarker(message)) {
      return;
    }
    try {
      await this.rotateSealedHistoryUnlocked(workspaceId, assertStillOwned);
    } catch (error) {
      // Unlike the lazy path (ensureSealedHistoryRotatedUnlocked), a lost write lock is not
      // rethrown here, on purpose (#5344). This runs after the caller's boundary row is durable,
      // so rethrowing would report a committed write as failed and invite a duplicate retry. A
      // reclaimed lock must stop the rotation's own destructive steps, and
      // rotateSealedHistoryUnlocked checks assertStillOwned before them when the caller passes
      // it. The lazy path rethrows because its callers have not written yet: they must not go on
      // to write under a lock they no longer own.
      log.warn("Failed to rotate sealed chat history after boundary write", {
        workspaceId,
        messageId: message.id,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Serialize history WRITES across backend processes (r50/r51). The
   * in-process history mutex cannot exclude a second backend
   * (XUM_ALLOW_MULTIPLE_INSTANCES=1) writing the same chat.jsonl: plain
   * appends are O_APPEND and never delete foreign rows, but every
   * read-modify-write that atomically replaces the file — the family-message
   * batch, updateHistory's row finalization, deletes, truncations, boundary
   * persistence — would silently revert or delete a foreign row landing
   * between its read and its replace. ALL mutation paths therefore hold this
   * session-dir lock for their whole read+replace (via
   * withRecoveredHistoryWriteResultLock); reads stay lock-free because
   * writeFileAtomic's rename means a reader observes either the old or the
   * new file, never a torn one. Always nested INSIDE the in-process history
   * mutex, so lock order is fixed and re-entry is impossible.
   */
  private async withCrossProcessWriteLock<T>(
    workspaceId: string,
    operation: (assertStillOwned: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    const sessionDir = this.getSessionDir(workspaceId);
    // Lock BEFORE any directory creation (r63): the lockfile lives outside
    // the session dir, and removal holds this same lock while it tombstones
    // and deletes — so a mutation serializes with removal instead of racing
    // its own ensurePrivateDir against the deletion.
    return this.withHistoryWriteFileLock(workspaceId, async (assertStillOwned) => {
      // Removal gate (r63), checked IN-LOCK: a foreign backend's in-flight
      // stream survives the remover's process-local cancellation entirely; its
      // late append would otherwise recreate the deleted session directory via
      // ensurePrivateDir below. Throwing here surfaces as a normal Err through
      // withRecoveredHistoryWriteResultLock.
      if (await isWorkspaceRemovalTombstoned(this.config.rootDir, workspaceId, this.files)) {
        throw new Error(`workspace ${workspaceId} was removed; refusing history mutation`);
      }
      // Create the session dir with private permissions only for a live
      // workspace (writeFileAtomic and appends assume the parent exists).
      await this.files.ensurePrivateDir(sessionDir);
      // Truncation recovery runs IN-LOCK (r64): recovery mutates the
      // archive/chat/marker files, and outside the lock it cannot tell a
      // crashed transaction from another backend's live rewrite — rolling
      // back a live transaction mid-flight resurrects discarded history with
      // mismatched archive/chat state.
      // Receipt finalization must also leave a successor's provenance untouched after reclamation.
      return this.getAppendProvenance(workspaceId).runMutation(async () => {
        if (await this.truncateRecoveryArtifactsPresent(workspaceId))
          invalidateHistoryAppendProvenance();
        await this.recoverTruncateTransactionUnlocked(workspaceId, assertStillOwned);
        return operation(assertStillOwned);
      }, assertStillOwned);
    });
  }

  /** Bare cross-process history file lock; see withCrossProcessWriteLock. */
  private async withHistoryWriteFileLock<T>(
    workspaceId: string,
    operation: (assertStillOwned: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    await using _lock = await this.locks.acquireProcessFileLock({
      lockPath: historyWriteLockPath(this.config.rootDir, workspaceId),
      timeoutMs: HISTORY_WRITE_LOCK_TIMEOUT_MS,
      label: "history write lock",
    });
    return await operation(() => _lock.assertStillOwned());
  }

  /**
   * Advance the cached sequence counter from durable history (r51). Call
   * FIRST inside the write lock from every path that ASSIGNS new sequences
   * from the cached counter (the append family): the cache can be stale once
   * the lock lands — a foreign backend may have appended rows with higher
   * sequences, or removed rows and raised the no-reuse floor, since this
   * process last looked — and a stale assignment would duplicate a foreign
   * row's sequence (updateHistory() replaces the first row matching a
   * sequence, so a duplicate lets a later stream finalization overwrite an
   * unrelated foreign row). Advance-only: delete/truncate flows reserve their
   * removed sequences in the floor file instead
   * (reserveRemovedHistorySequencesUnderWriteLock). Same cost class as the
   * recovery scan that precedes every operation (active file is bounded by
   * rotation).
   */
  private async refreshSequenceCounterUnderWriteLock(workspaceId: string): Promise<void> {
    const persistedNext = (await this.getMaxHistorySequence(workspaceId)) + 1;
    const cached = this.sequenceCounters.get(workspaceId);
    if (cached === undefined || persistedNext > cached) {
      this.sequenceCounters.set(workspaceId, persistedNext);
    }
  }

  /**
   * Write-path variant of withRecoveredHistoryResultLock: additionally holds
   * the cross-process write lock (and refreshes the sequence counter under
   * it). Every method that appends to or atomically replaces chat.jsonl must
   * use this wrapper; read-only methods stay on the mutex-only variant.
   */
  private async withRecoveredHistoryWriteResultLock<T>(
    workspaceId: string,
    errorPrefix: string,
    operation: (assertStillOwned: () => Promise<void>) => Promise<Result<T>>
  ): Promise<Result<T>> {
    // Not composed from withRecoveredHistoryLock: recovery for write paths
    // runs INSIDE withCrossProcessWriteLock (r64); the read-side conditional
    // recovery would redundantly acquire and release the same file lock.
    try {
      return await this.fileLocks.withLock(workspaceId, () =>
        this.withCrossProcessWriteLock(workspaceId, async (assertStillOwned) => {
          const result = await operation(assertStillOwned);
          if (!result.success) invalidateHistoryAppendProvenance();
          return result;
        })
      );
    } catch (error) {
      return Err(`${errorPrefix}: ${getErrorMessage(error)}`);
    }
  }

  async appendToHistory(workspaceId: string, message: MuxMessage): Promise<Result<void>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to append history",
      (assertStillOwned) =>
        this.appendToHistoryUnderWriteLock(workspaceId, message, assertStillOwned)
    );
  }

  /**
   * Derive one new row from FULL history and append it under the SAME write lock.
   *
   * Plan-review mutations validate against a projection of every prior record (thread exists,
   * snapshot hash unseen) before appending; holding the lock across read + append keeps two
   * windows or backends from both passing that validation against the same stale state. `derive`
   * returns `message: null` to append nothing (an idempotent no-op) while still returning its
   * value. Reads the archive too, so reserve it for rare user actions, not hot paths.
   *
   * `generation` is the context generation (see captureCompactionReplacement) read under the
   * same lock, so `derive` can refuse work that was prepared before a destructive mutation.
   * `derive` may await a short check that must hold at the append (it runs under the lock).
   */
  async appendDerivedFromFullHistory<T>(
    workspaceId: string,
    derive: (
      messages: MuxMessage[],
      lockState: { generation: string | undefined }
    ) =>
      | { message: MuxMessage | null; value: T }
      | Promise<{ message: MuxMessage | null; value: T }>
  ): Promise<Result<T>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to append derived history",
      async (assertStillOwned) => {
        // Truncation recovery already ran inside withCrossProcessWriteLock, and the read-side
        // recovery would re-acquire the (non-reentrant) file lock, so read unlocked here.
        const messages: MuxMessage[] = [];
        const scanned = await this.iterateFullHistoryUnlocked(workspaceId, "forward", (chunk) => {
          messages.push(...chunk);
        });
        if (!scanned.success) return scanned;
        const generation =
          await this.getContinuousCompactionJournal(
            workspaceId
          ).captureGenerationUnderHistoryLock();
        const derived = await derive(messages, { generation });
        if (derived.message !== null) {
          const appended = await this.appendToHistoryUnderWriteLock(
            workspaceId,
            derived.message,
            assertStillOwned
          );
          if (!appended.success) return appended;
        }
        return Ok(derived.value);
      }
    );
  }

  private async appendToHistoryUnderWriteLock(
    workspaceId: string,
    message: MuxMessage,
    assertStillOwned: () => Promise<void>
  ): Promise<Result<void>> {
    await this.refreshSequenceCounterUnderWriteLock(workspaceId);
    const result = await this._appendToHistoryUnlocked(workspaceId, message);
    if (result.success) {
      // A new durable boundary seals the previous epoch — rotate it out of
      // chat.jsonl so subsequent reads/rewrites stay O(active epoch).
      await this.rotateAfterBoundaryWriteUnlocked(workspaceId, message, assertStillOwned);
    }
    return result;
  }

  /**
   * Append several messages as ONE durable write (a single JSONL append).
   * Family-message delivery persists its payload row(s) and the trigger's
   * user row atomically so a crash between separate appends cannot strand a
   * payload without the turn that delivers it (r32) — in-process rollback
   * cannot repair that window. Sequences are assigned in array order under
   * the same per-workspace lock every other history mutation takes. Messages
   * must not carry pre-assigned historySequence values.
   */
  async appendManyToHistory(workspaceId: string, messages: MuxMessage[]): Promise<Result<void>> {
    assert(messages.length > 0, "appendManyToHistory requires at least one message");
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to append history",
      (assertStillOwned) =>
        this.appendManyToHistoryUnderWriteLock(workspaceId, messages, assertStillOwned)
    );
  }

  /** Shared history-lock authority for Stop, replacement acceptance, and recovery. */
  getCompactionCancellationStorage(workspaceId: string): FileCompactionCancellationStorage {
    return new FileCompactionCancellationStorage(
      this,
      workspaceId,
      this.files,
      async (witness, signal) => {
        const evidence = await this.prepareCompactionReplacementWitness(
          workspaceId,
          witness.nonce,
          signal
        );
        if (!evidence.success) throw new Error(evidence.error);
        return async () => (await evidence.data()) !== null;
      }
    );
  }

  private async captureCompactionReplacementUnderHistoryLock(
    workspaceId: string
  ): Promise<CompactionReplacementCapture> {
    const cancellation = await this.getCompactionCancellationStorage(workspaceId).read();
    const generation =
      await this.getContinuousCompactionJournal(workspaceId).captureGenerationUnderHistoryLock();
    return {
      nonce: cancellation?.nonce ?? null,
      generation,
      ...(cancellation ? { cancellationVersion: cancellation.version } : {}),
    };
  }

  captureCompactionReplacement(
    workspaceId: string,
    options?: { onRepaired: () => void; replaceUnreadable?: boolean }
  ): Promise<Result<CompactionReplacementCapture>> {
    if (options)
      return this.withCompactionStorageLock(workspaceId, async (_dir, checkLock) => {
        // Repair and capture share one storage acquisition. Neither a foreign Stop nor
        // malformed-state recovery may replace the request's frontier during preflight.
        await this.getCompactionCancellationStorage(workspaceId).repairUnderHistoryLock(
          () => true,
          options.onRepaired,
          checkLock,
          options.replaceUnreadable
        );
        return this.getAppendProvenance(workspaceId).runMutation(async () => {
          await this.recoverTruncateTransactionUnlocked(workspaceId, checkLock);
          return Ok(await this.captureCompactionReplacementUnderHistoryLock(workspaceId));
        }, checkLock);
      }).catch((error: unknown) => Err(`Failed to capture replacement: ${getErrorMessage(error)}`));
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to capture replacement",
      async () => Ok(await this.captureCompactionReplacementUnderHistoryLock(workspaceId))
    );
  }

  /** Keep the persisted frontier stable through synchronous provider construction/registration. */
  runWithCompactionAdmission(
    workspaceId: string,
    captured: CompactionReplacementCapture,
    construct: () => void
  ): Promise<Result<void>> {
    const expected = { ...captured };
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to validate stream admission",
      async (assertStillOwned) => {
        const current = await this.captureCompactionReplacementUnderHistoryLock(workspaceId);
        if (current.nonce !== expected.nonce || current.generation !== expected.generation)
          return Err("Compaction admission was superseded");
        await assertStillOwned();
        // Do not await playback, envelopes, or cleanup here: they may acquire this lock.
        construct();
        return Ok(undefined);
      }
    );
  }

  /** The caller's capture fences preparation, including a Stop/retirement back to absence. */
  async acceptCompactionReplacement(
    workspaceId: string,
    capture: CompactionReplacementCapture,
    operation: CompactionReplacementOperation,
    observer: {
      isCurrent: () => boolean;
      onContextResetCommitted?: (
        predecessor: CompactionReplacementCapture,
        successor: CompactionReplacementCapture
      ) => undefined;
      onCommitted: (
        accepted: Extract<CompactionReplacementOutcome, { kind: "accepted" }>
      ) => undefined;
      /**
       * Append precondition on FULL history (archive included), evaluated under this write
       * lock right before the append; `false` skips the append. The lock is cross-process, so
       * no clear or truncation by this or a sibling backend can commit between the check and
       * the write. Scans the archive: set it only for rare rows that depend on earlier rows
       * (plan-review feedback, compaction follow-up dispatch).
       */
      admitsFullHistory?: (messages: MuxMessage[]) => boolean;
      /**
       * Append precondition under this write lock, right before the append: skip it when any
       * row has a historySequence above this one (a row the caller did not read). It relies on
       * sequences never decreasing in file order: the scan reads back from the tail, decides on
       * the first chunk that holds a sequenced row, and fails closed (skips) on rows out of
       * order. Cost: normally one chunk read from the tail of chat.jsonl.
       */
      maxHistorySequence?: number;
      /**
       * Idempotent sends (append only): the ids the trigger row accepts. Checked against every
       * row (archive included) under this write lock, right before the write, and stamped on the
       * trigger: an id a row already carries is never appended twice. `onDecision` reports the
       * decision synchronously; any decision but "append" skips the publication.
       */
      sendIds?: {
        identities: readonly SendIdentity[];
        onDecision: (decision: SendIdDecision) => void;
      };
    }
  ): Promise<Result<CompactionReplacementOutcome>> {
    const expected = { ...capture };
    // Compare persisted JSON values in this realm: native structuredClone can return
    // host-prototype objects in a VM, which falsely fail exact history comparisons.
    let prepared: CompactionReplacementOperation;
    let originalMessages: MuxMessage[];
    try {
      originalMessages = operation.kind === "append" ? [...operation.messages] : [];
      // Snapshot before any await, while keeping invalid unknown payloads in the Result contract.
      prepared = JSON.parse(JSON.stringify(operation)) as CompactionReplacementOperation;
    } catch (error) {
      return Err(`Failed to accept compaction replacement: ${getErrorMessage(error)}`);
    }
    // Ordinary input still compares the captured Stop and generation under the write lock,
    // but its durable append receipt must not grant authority to replace that Stop.
    const replacementNonce =
      prepared.kind === "append" && prepared.preserveCancellation ? null : expected.nonce;
    const reusesWitness =
      prepared.kind === "resume" &&
      replacementNonce !== null &&
      prepared.message.metadata?.compactionReplacementNonce === replacementNonce;
    if (!observer.isCurrent()) return Ok({ kind: "superseded" });
    let verifyIdentities: (() => Promise<boolean>) | undefined;
    if (replacementNonce !== null) {
      const ids = new Set(
        (prepared.kind === "append"
          ? prepared.messages.map((message) => message.id)
          : [prepared.message.id]
        )
          .filter((id) => typeof id === "string")
          .map(replacementIdKey)
      );
      const evidence = await this.prepareCompactionHistoryEvidence(workspaceId, async (scan) => {
        // Payload identities must be fresh too: rollback/delete selects every matching id.
        let matches = 0;
        let chatMatches = 0;
        let firstMatch: ReplacementHistoryRow | undefined;
        const expectedMatches = prepared.kind === "resume" ? 1 : 0;
        await scan(async (row) => {
          const other = row.identity;
          const matchesIdentity =
            other &&
            (ids.has(replacementIdKey(other.id)) ||
              (prepared.kind === "resume" &&
                other.sequence === prepared.message.metadata?.historySequence));
          // An accepted replacement consumes this Stop even before sidecar retirement.
          // Only the exact stamped Resume may reuse its byte-identical archive replays.
          // Legacy ineligible stamps cannot consume authority or strand a fresh replacement.
          if (
            row.matchesNonce &&
            row.replacementCandidate &&
            (!reusesWitness || !matchesIdentity)
          ) {
            matches = expectedMatches + 1;
            return false;
          }
          if (matchesIdentity) {
            if (row.artifact === "chat") chatMatches++;
            // Interrupted rotation can replay an already stamped Resume into the archive.
            // Only exact bytes may share its identity; two active rows still conflict.
            if (
              !reusesWitness ||
              !firstMatch ||
              chatMatches > 1 ||
              !(await equalHistoryReplacementRows(firstMatch, row, undefined, this.files))
            )
              matches++;
            firstMatch ??= row;
          }
          return matches <= expectedMatches;
        }, replacementNonce);
        return matches === expectedMatches;
      });
      if (!evidence.success) return evidence;
      verifyIdentities = evidence.data;
    }
    let verifyExistingWitness:
      | (() => Promise<CompactionCancellationReplacementWitness | null>)
      | undefined;
    if (reusesWitness) {
      const evidence = await this.prepareCompactionReplacementWitness(
        workspaceId,
        replacementNonce
      );
      if (!evidence.success) return evidence;
      verifyExistingWitness = evidence.data;
    }
    let accepted: Extract<CompactionReplacementOutcome, { kind: "accepted" }> | undefined;
    const result = await this.withRecoveredHistoryWriteResultLock<CompactionReplacementOutcome>(
      workspaceId,
      "Failed to accept compaction replacement",
      async (assertStillOwned) => {
        if (!observer.isCurrent()) return Ok({ kind: "superseded" });
        const current = await this.captureCompactionReplacementUnderHistoryLock(workspaceId);
        if (expected.nonce !== current.nonce || expected.generation !== current.generation)
          return Ok({ kind: "superseded" });
        let messages: MuxMessage[];
        if (prepared.kind === "append") {
          messages = prepared.messages;
          if (messages.length === 0) return Ok({ kind: "skipped" });
          // Automatic rollover must leave a canceled summary reachable to active-boundary
          // recovery. Recheck under this lock: a peer can narrow Stop without changing its nonce.
          if (
            prepared.preserveCancellation &&
            messages.some((message) => message.metadata?.contextBoundaryKind === "reset") &&
            (await this.getCompactionCancellationStorage(workspaceId).read())?.scope.kind ===
              "summary"
          )
            return Ok({ kind: "skipped" });
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
          const trigger = messages.at(-1)!;
          if (
            new Set(messages.map((message) => message.id)).size !== messages.length ||
            messages.some(
              (message) => !message.id || message.metadata?.historySequence !== undefined
            ) ||
            // Rejected inputs use inert assistant capsules for older-reader compatibility.
            (trigger.role !== "user" &&
              !(
                prepared.preserveCancellation &&
                trigger.role === "assistant" &&
                trigger.metadata?.contextBudgetRejected
              ))
          )
            return Ok({ kind: "skipped" });
          for (const message of messages) {
            const { compactionReplacementNonce: _receipt, ...metadata } = message.metadata ?? {};
            message.metadata = metadata;
          }
        } else {
          const target = prepared.message;
          if (!isNonNegativeInteger(target.metadata?.historySequence))
            return Ok({ kind: "skipped" });
          const { rows } = await this.readHistoryForRewrite(this.getChatHistoryPath(workspaceId));
          const matches = rows.filter((row) => {
            const message = row.message ?? row.protectedMessage;
            return (
              message &&
              (message.id === target.id ||
                message.metadata?.historySequence === target.metadata?.historySequence)
            );
          });
          const row = matches[0];
          // Persistence adds workspaceId; the wire schema also removes transient text
          // state. Preserve every other field when proving the caller's exact target.
          const messageShape = (message: MuxMessage) => {
            const { workspaceId: _workspaceId, ...declared } = message as MuxMessage & {
              workspaceId?: unknown;
            };
            return {
              ...declared,
              parts: declared.parts.map((part) => {
                if (part.type !== "text" && part.type !== "reasoning") return part;
                const { state: _state, ...persisted } = part as typeof part & { state?: unknown };
                return persisted;
              }),
            };
          };
          const matchesTarget = (message: MuxMessage) => {
            if (isDeepStrictEqual(messageShape(message), messageShape(target))) return true;
            // Wire callers cannot attest fields omitted by the schema (for example a
            // reasoning signature). Accept only that exact projection, not two projected
            // objects: any differing field supplied by the caller must still reject.
            // JSONL dates need the same normalization as transcript reads. Copy first:
            // comparison must not mutate the persisted row that receives the witness.
            const wire = MuxMessageSchema.safeParse(
              this.normalizeTranscriptMessage({ ...message })
            );
            return wire.success && isDeepStrictEqual(JSON.parse(JSON.stringify(wire.data)), target);
          };
          // updateHistory selects by sequence. Prove its unique target, including protected
          // raw rows, before using that shared writer; never fall back to id-only resume.
          if (
            matches.length !== 1 ||
            !row ||
            !this.isCompactionReplacementRow(row) ||
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            !matchesTarget(row.message!)
          )
            return Ok({ kind: "skipped" });
          // Stamp the verified disk row so normalization never erases persisted fields.
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
          messages = [row.message!];
        }
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        const trigger = messages.at(-1)!;
        // Ordinary input records the rejection without gaining authority to replace a Stop.
        if (
          trigger.metadata?.contextBudgetRejected &&
          !(prepared.kind === "append" && prepared.preserveCancellation)
        )
          return Ok({ kind: "skipped" });
        if (prepared.kind === "resume" && expected.nonce === null) {
          // Ordinary Retry/Resume has nothing to stamp. Keep the captured generation and
          // exact-target checks above, but accept the existing row without rewriting history.
          await assertStillOwned();
          if (!observer.isCurrent()) return Ok({ kind: "superseded" });
          accepted = { kind: "accepted", witness: null };
          observer.onCommitted(structuredClone(accepted));
          return Ok(accepted);
        }
        if (replacementNonce !== null) {
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
          if (!(await verifyIdentities!())) return Ok({ kind: "skipped" });
          if (verifyExistingWitness) {
            // A failed sidecar retirement must not make explicit Retry inert. Reuse the
            // exact durable stamp only after the same identity, generation and lock checks;
            // witness verification flushes and revalidates the existing publication.
            const witness = await verifyExistingWitness();
            if (!witness) return Ok({ kind: "skipped" });
            await assertStillOwned();
            if (!observer.isCurrent()) return Ok({ kind: "superseded" });
            accepted = { kind: "accepted", witness };
            observer.onCommitted(structuredClone(accepted));
            return Ok(accepted);
          }
          trigger.metadata = { ...trigger.metadata, compactionReplacementNonce: replacementNonce };
        }
        if (prepared.kind === "append" && observer.sendIds != null) {
          const { identities, onDecision } = observer.sendIds;
          const decision = await decideSendIdsFromHistory(
            [this.getChatArchivePath(workspaceId), this.getChatHistoryPath(workspaceId)],
            identities,
            undefined,
            this.files
          );
          onDecision(decision);
          if (decision.kind !== "append") return Ok({ kind: "skipped" });
          trigger.metadata = {
            ...trigger.metadata,
            sendIds: identities.map((identity) => identity.id),
            sendDigests: Object.fromEntries(
              identities.map((identity) => [identity.id, identity.digest])
            ),
          };
        }
        // Last check before the write, so a `false` here is the only reason for this skip.
        if (prepared.kind === "append") {
          const admitted = await this.admitsAppendUnlocked(workspaceId, observer);
          if (!admitted.success) return admitted;
          if (!admitted.data) return Ok({ kind: "skipped" });
        }
        let superseded = false;
        const rememberPublished = (): undefined => {
          // Caller queue mutations cannot change the batch receiving publication metadata.
          originalMessages.forEach((message, index) => {
            message.metadata = messages[index].metadata;
          });
        };
        let resetGeneration: string | undefined;
        const publication: HistoryPublicationObserver = {
          onGenerationAdvanced: (generation) => {
            resetGeneration = generation;
          },
          onPublished: rememberPublished,
          assertStillOwned: async () => {
            if (replacementNonce !== null) {
              const message = { ...trigger, workspaceId };
              const raw = Buffer.from(JSON.stringify(message));
              // Check the actual assigned sequence and representation. Large ordinary rows
              // remain supported; a protected raw privacy floor cannot issue a witness.
              if (
                !this.isCompactionReplacementRow({ raw, message }) ||
                (raw.length > SESSION_HISTORY_MAX_LINE_BYTES &&
                  hasUnreadableHistoryResetEvidence([raw]))
              )
                throw new Error("Replacement row cannot establish a durable witness");
            }
            await assertStillOwned();
          },
          isCurrent: () => {
            superseded = !observer.isCurrent();
            return !superseded;
          },
          onCommitted: () => {
            // This receipt is authoritative even if notification, provenance finalization,
            // or lock disposal fails later. No await may separate publication from this capture.
            accepted = {
              kind: "accepted",
              witness: replacementNonce === null ? null : { nonce: replacementNonce },
            };
            rememberPublished();
            try {
              observer.onCommitted(structuredClone(accepted));
            } finally {
              // A generation write alone grants no authority. Observer failure cannot undo
              // this history receipt or strand queued work on its committed predecessor.
              if (resetGeneration !== undefined)
                observer.onContextResetCommitted?.(
                  { ...expected },
                  { ...expected, generation: resetGeneration }
                );
            }
          },
        };
        const written =
          prepared.kind === "append"
            ? await this.appendManyToHistoryUnderWriteLock(
                workspaceId,
                messages,
                assertStillOwned,
                publication
              )
            : await this.updateHistoryUnderWriteLock(
                workspaceId,
                trigger,
                assertStillOwned,
                publication
              );
        if (accepted) return Ok(accepted);
        if (superseded) return Ok({ kind: "superseded" });
        return written.success
          ? Err("History publication did not issue an acceptance receipt")
          : written;
      }
    );
    return accepted ? Ok(accepted) : result;
  }

  /**
   * What history says about a send's ids, read under the history write lock (no append lands
   * during the read). Advisory: a held Retry uses it to drop an entry whose row already exists;
   * the publication's own in-lock check (acceptCompactionReplacement) stays the authority.
   */
  async decideSendIds(
    workspaceId: string,
    identities: readonly SendIdentity[]
  ): Promise<Result<SendIdDecision>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to look up send ids",
      async () =>
        Ok(
          await decideSendIdsFromHistory(
            [this.getChatArchivePath(workspaceId), this.getChatHistoryPath(workspaceId)],
            identities,
            undefined,
            this.files
          )
        )
    );
  }

  /**
   * Answer what history says about send ids atomically with the caller's own bookkeeping: `decide`
   * runs synchronously under the history write lock after a fresh read, so no append (this
   * backend's or another's) lands between the read and the decision.
   */
  async resolveSendIds<T>(
    workspaceId: string,
    ids: readonly string[],
    decide: (evidenceOf: (id: string) => readonly SendIdEvidence[]) => T
  ): Promise<Result<T>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to resolve send ids",
      async () => {
        const evidence = await readSendIdEvidence(
          [this.getChatArchivePath(workspaceId), this.getChatHistoryPath(workspaceId)],
          ids,
          this.files
        );
        return Ok(decide((id) => evidence.get(id) ?? []));
      }
    );
  }

  private isCompactionReplacementRow(row: HistoryRewriteRow): boolean {
    const message = row.message;
    const content = row.raw.at(-1) === 10 ? row.raw.subarray(0, -1) : row.raw;
    const text = content.toString("utf8");
    return (
      isReadableHistoryMessage(message) &&
      message.id.length > 0 &&
      // The readable-history predicate also accepts legacy array-coerced roles.
      String(message.role) !== "system" &&
      isNonNegativeInteger(message.metadata?.historySequence) &&
      // Canonical round trips prove unambiguous keys without imposing the bounded
      // scanner's limit on ordinary large input. Both paths exclude the JSONL delimiter.
      (content.equals(Buffer.from(JSON.stringify(message))) ||
        (Buffer.from(text).equals(content) && !hasAmbiguousResetKeys(text)))
    );
  }

  async findCompactionReplacementWitness(
    workspaceId: string,
    nonce: string
  ): Promise<Result<CompactionCancellationReplacementWitness | null>> {
    const evidence = await this.prepareCompactionReplacementWitness(workspaceId, nonce);
    if (!evidence.success) return evidence;
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to verify replacement",
      async (assertStillOwned) => {
        const witness = await evidence.data();
        await assertStillOwned();
        return Ok(witness);
      }
    );
  }

  private async prepareCompactionReplacementWitness(
    workspaceId: string,
    nonce: string,
    signal?: AbortSignal
  ) {
    const artifacts = new Set<ReplacementHistoryRow["artifact"]>();
    const evidence = await this.prepareCompactionHistoryEvidence(
      workspaceId,
      (rows) => this.findCompactionReplacementInRows(rows, nonce, artifacts, signal),
      signal
    );
    if (!evidence.success) return evidence;
    return Ok(async () => {
      const witness = await evidence.data();
      if (witness) {
        // A visible nonce may survive a failed file or rename flush. Both lookup and Stop
        // retirement must establish durability before authority, then reject changed evidence.
        for (const artifact of artifacts) {
          const file =
            artifact === "chat"
              ? this.getChatHistoryPath(workspaceId)
              : this.getChatArchivePath(workspaceId);
          // Windows FlushFileBuffers requires write access even though verification writes no bytes.
          const handle = await this.files.promises.open(file, "r+");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
        await using directory = await this.openHistoryPublicationDirectory(
          this.getChatHistoryPath(workspaceId)
        );
        await directory?.sync();
        await evidence.data();
      }
      return witness;
    });
  }

  private async prepareCompactionHistoryEvidence<T>(
    workspaceId: string,
    inspect: (scan: ReplacementHistoryScan) => Promise<T>,
    signal?: AbortSignal
  ): Promise<Result<() => Promise<T>>> {
    try {
      signal?.throwIfAborted();
      const provenance = this.getAppendProvenance(workspaceId);
      const before = await provenance.stamps();
      signal?.throwIfAborted();
      // Lifetime witness verification must remain complete without buffering a giant row or
      // borrowing the session_history tool's paging budget. Only bounded evidence escapes a scan.
      const scan: ReplacementHistoryScan = async (visit, nonce) => {
        for (const artifact of ["chat", "archive"] as const) {
          const file = artifact === "chat" ? provenance.chatPath : provenance.archivePath;
          const complete = await scanHistoryReplacementRows(
            file,
            (row) => visit({ ...row, artifact }),
            { nonce, signal },
            this.files
          );
          if (!complete) return;
        }
      };
      const value = await inspect(scan);
      const assertUnchanged = async () => {
        signal?.throwIfAborted();
        const after = await provenance.stamps();
        signal?.throwIfAborted();
        if (!isDeepStrictEqual(before, after))
          throw new Error(
            "Compaction history changed during verification; retry with fresh evidence"
          );
      };
      await assertUnchanged();
      return Ok(async () => {
        // The cancellation adapter holds a bare lock; only the public history path recovers.
        if (await this.truncateRecoveryArtifactsPresent(workspaceId))
          throw new Error("Compaction history requires recovery before verification");
        await assertUnchanged();
        return value;
      });
    } catch (error) {
      return Err(`Failed to prepare replacement evidence: ${getErrorMessage(error)}`);
    }
  }

  private async findCompactionReplacementInRows(
    scan: ReplacementHistoryScan,
    nonce: string,
    witnessArtifacts: Set<ReplacementHistoryRow["artifact"]>,
    signal?: AbortSignal
  ): Promise<CompactionCancellationReplacementWitness | null> {
    let witness: CompactionCancellationReplacementWitness | null = null;
    // The outer iterator is the candidate cursor. Each candidate needs an exhaustive identity
    // pass, trading extra reads for bounded memory even when every earlier candidate collides.
    await scan(async (row) => {
      const identity = row.identity;
      if (!nonce || !row.matchesNonce || !row.replacementCandidate || !identity) return;
      let chatMatches = 0;
      let identical = true;
      const artifacts = new Set<ReplacementHistoryRow["artifact"]>();
      await scan(async (candidate) => {
        const other = candidate.identity;
        if (
          other &&
          (replacementIdKey(other.id) === replacementIdKey(identity.id) ||
            other.sequence === identity.sequence ||
            // Every eligible occurrence must prove the same receipt, not just this identity.
            (candidate.matchesNonce && candidate.replacementCandidate))
        ) {
          if (candidate.artifact === "chat") chatMatches++;
          // Fingerprint collisions only add conservative conflicts; replay authority still
          // requires exact bytes from both captured ranges, including their original encoding.
          identical &&= await equalHistoryReplacementRows(candidate, row, signal, this.files);
          artifacts.add(candidate.artifact);
        }
        return identical && chatMatches <= 1;
      }, nonce);
      // Rotation may finish an unterminated archive row and then append its source
      // again. Identical archive replays prove one occurrence, with or without LF;
      // conflicting identity bytes or multiple active-chat rows remain ambiguous.
      if (identical && chatMatches <= 1 && artifacts.size > 0) {
        witness = { nonce };
        for (const artifact of artifacts) witnessArtifacts.add(artifact);
        return false;
      }
    }, nonce);
    return witness;
  }

  // Replacement acceptance can reuse allocation and provenance under the already-held locks.
  private async appendManyToHistoryUnderWriteLock(
    workspaceId: string,
    messages: MuxMessage[],
    assertStillOwned: () => Promise<void>,
    publication?: HistoryPublicationObserver
  ): Promise<Result<void>> {
    try {
      await this.refreshSequenceCounterUnderWriteLock(workspaceId);
      const workspaceDir = this.getSessionDir(workspaceId);
      await this.files.ensurePrivateDir(workspaceDir);
      for (const message of messages) {
        assert(
          message.metadata?.historySequence === undefined,
          "appendManyToHistory messages must not carry pre-assigned historySequence values"
        );
        const nextSeqNum = await this.getNextHistorySequence(workspaceId);
        assert(
          isNonNegativeInteger(nextSeqNum),
          "getNextHistorySequence must return a non-negative integer"
        );
        message.metadata = { ...message.metadata, historySequence: nextSeqNum };
        this.sequenceCounters.set(workspaceId, nextSeqNum + 1);
      }
      // Atomic all-or-nothing commit (r48): fs.appendFile is not
      // transactional — an ENOSPC or crash mid-write could persist the
      // payload line without the trigger line, and the caller registers
      // rollback IDs only after this returns, so the torn prefix would
      // survive as an undelivered assistant row in future provider
      // requests. Rewrite the whole file through the same
      // temp-and-rename helper the other history mutations use, under the
      // cross-process append lock (r50) so a foreign backend's row cannot
      // land between this read and the replace and be silently deleted.
      await this.fenceContextResetUnderHistoryLock(workspaceId, messages, publication);
      // A single accepted trigger needs no batch rewrite. Keep ordinary typing append-only
      // while provenance still owns torn-tail handling and exact byte certification.
      const atomic = !publication || messages.length !== 1;
      await this.getAppendProvenance(workspaceId).appendChat(
        Buffer.from(this.serializeHistoryEntries(messages, workspaceId)),
        atomic,
        publication && atomic
          ? (filePath, bytes) => this.publishHistoryUnderWriteLock(filePath, bytes, publication)
          : undefined,
        publication && !atomic
          ? (filePath, bytes, createsFile) =>
              this.appendHistoryUnderWriteLock(filePath, bytes, publication, createsFile)
          : undefined
      );
      // Publish the entire batch before sealing its previous epoch. Rotation
      // is best-effort: a storage failure must not invite a duplicate batch.
      const boundary = messages.findLast(isDurableContextBoundaryMarker);
      if (boundary)
        await this.rotateAfterBoundaryWriteUnlocked(workspaceId, boundary, assertStillOwned);
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to append to history: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Compare-and-append: append `message` only if the workspace's current tail
   * message id still equals `expectedTailMessageId`, checked atomically under
   * the same per-workspace lock every other history mutation takes. Used by
   * background writers (abandoned-branch summaries) that must never land
   * after unrelated rows: if anything else was appended (or history was
   * rewritten) since the caller observed the tail, the append is skipped and
   * `"tail-mismatch"` is returned instead of an error — losing the race is an
   * expected outcome, not a failure.
   */
  async appendToHistoryIfTailMatches(
    workspaceId: string,
    message: MuxMessage,
    expectedTailMessageId: string
  ): Promise<Result<"appended" | "tail-mismatch">> {
    assert(
      expectedTailMessageId.length > 0,
      "appendToHistoryIfTailMatches requires a non-empty expected tail id"
    );
    return this.withRecoveredHistoryWriteResultLock<"appended" | "tail-mismatch">(
      workspaceId,
      "Failed to append history",
      async (assertStillOwned) => {
        await this.refreshSequenceCounterUnderWriteLock(workspaceId);
        // Tail check + append under the cross-process lock (r50) so a foreign
        // backend's append cannot land between the check and this write.
        const tail = await this.readLastMessagesFromFile(this.getChatHistoryPath(workspaceId), 1);
        if (tail.length === 0 || tail[0].id !== expectedTailMessageId) {
          return Ok("tail-mismatch");
        }
        const result = await this._appendToHistoryUnlocked(workspaceId, message);
        if (!result.success) {
          return Err(result.error);
        }
        await this.rotateAfterBoundaryWriteUnlocked(workspaceId, message, assertStillOwned);
        return Ok("appended");
      }
    );
  }

  /**
   * Guarded append: append `message` only while `admits()` returns true, evaluated under the same
   * write lock (the in-process mutex plus the cross-process lockfile every backend on this Xum
   * home takes) right before the write. Any backend's history mutation thus lands wholly before
   * the check or wholly after this append (#4414). `admits` must be a synchronous, pure read of
   * state outside history (e.g. a strict config read): it runs holding this workspace's history
   * lock, so calling back into HistoryService deadlocks. A refusal is an expected outcome.
   */
  async appendToHistoryIf(
    workspaceId: string,
    message: MuxMessage,
    admits: () => boolean
  ): Promise<Result<"appended" | "refused">> {
    return this.withRecoveredHistoryWriteResultLock<"appended" | "refused">(
      workspaceId,
      "Failed to append history",
      async (assertStillOwned) => {
        if (!admits()) return Ok("refused");
        const appended = await this.appendToHistoryUnderWriteLock(
          workspaceId,
          message,
          assertStillOwned
        );
        if (!appended.success) return Err(appended.error);
        return Ok("appended");
      }
    );
  }

  /**
   * Update an existing message in history by historySequence
   * Reads the active chat.jsonl, replaces the matching message, and rewrites the file.
   *
   * This runs on every stream end, so it must stay O(active epoch): targets are
   * always in the active epoch (stream placeholders, compaction summaries),
   * never in the sealed archive.
   */
  async updateHistory(workspaceId: string, message: MuxMessage): Promise<Result<void>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to update history",
      (assertStillOwned) => this.updateHistoryUnderWriteLock(workspaceId, message, assertStillOwned)
    );
  }

  /**
   * Cleanup owns the captured handoff, not the whole summary row. Revalidate under the
   * history lock so queued cleanup cannot overwrite a replacement or late finalization.
   * The pure ownership probe also runs immediately before publication, after staged I/O.
   */
  async cleanupCompactionFollowUp(
    workspaceId: string,
    summary: MuxMessage,
    action: "clear" | "rollback-heartbeat" | "confirm-cleared",
    isCurrent: () => boolean,
    // Unlike void, undefined rejects async observers that would outlive the held locks.
    onCommitted?: () => undefined,
    reconcileUnderLock?: (
      view: CompactionPendingHistoryView,
      removedCurrentBoundary: boolean
    ) => Promise<void>,
    beforeRollback?: (restoredView: CompactionPendingHistoryView) => Promise<void>
  ): Promise<Result<CompactionFollowUpCleanupOutcome>> {
    const expected = summary.metadata?.muxMetadata;
    const sequence = summary.metadata?.historySequence;
    assert(summary.role === "assistant", "Follow-up cleanup requires an assistant summary");
    // Corrupt persisted sequences cannot prove ownership; skip without blocking recovery
    // or falling back to an ID-only mutation that could target a different summary.
    if (!isNonNegativeInteger(sequence)) return Ok("skipped");
    assert(isCompactionSummaryMetadata(expected), "Follow-up cleanup requires summary metadata");
    assert(
      action !== "rollback-heartbeat" || summary.metadata?.compacted === "heartbeat",
      "Heartbeat rollback requires a heartbeat boundary"
    );
    return this.withRecoveredHistoryWriteResultLock<CompactionFollowUpCleanupOutcome>(
      workspaceId,
      "Failed to clean up compaction follow-up",
      async (assertStillOwned) => {
        if (!isCurrent() || (!expected.pendingFollowUp && action !== "confirm-cleared"))
          return Ok("skipped");
        const historyPath = this.getChatHistoryPath(workspaceId);
        const { rows, messages } = await this.readHistoryForRewrite(historyPath);
        // Archived summaries no longer own an active continuation or reset rollback.
        const matches = messages.filter(
          (row) => row.id === summary.id && row.metadata?.historySequence === sequence
        );
        // Duplicate identities cannot prove which row owns the handoff; leave both untouched.
        if (matches.length !== 1) return Ok("skipped");
        const current = matches[0];
        const metadata = current?.metadata?.muxMetadata;
        if (
          !current ||
          current.role !== "assistant" ||
          // Reused IDs/sequences do not transfer a handoff to a different publication.
          current.metadata?.compactionPublicationId !== summary.metadata?.compactionPublicationId ||
          !isCompactionSummaryMetadata(metadata) ||
          (action !== "confirm-cleared" &&
            !isDeepStrictEqual(metadata.pendingFollowUp, expected.pendingFollowUp)) ||
          (action === "rollback-heartbeat" && current.metadata?.compacted !== "heartbeat") ||
          !isCurrent()
        )
          return Ok("skipped");

        // A crash can leave cancellation debt after the clear committed. Only this exact,
        // valid active summary proves absence; missing rows and changed handoffs do not.
        if (action === "confirm-cleared")
          return Ok(metadata.pendingFollowUp === undefined ? "applied" : "skipped");

        const { pendingFollowUp: _pending, ...remainingMetadata } = metadata;
        const replacement =
          action === "rollback-heartbeat"
            ? null
            : {
                ...current,
                metadata: { ...current.metadata, muxMetadata: remainingMetadata },
              };
        const serialized = this.serializeHistoryRewrite(rows, workspaceId, (row) =>
          row === current ? replacement : row
        );
        let removedCurrentBoundary = false;
        let nextSequence = 0;
        if (action === "rollback-heartbeat") {
          const boundary = await readCompactionPendingHistoryBoundary(
            { chat: historyPath, archive: this.getChatArchivePath(workspaceId) },
            undefined,
            this.files
          ).catch(() => undefined);
          const latest = messages.findLast(isDurableContextBoundaryMarker);
          removedCurrentBoundary =
            boundary?.kind === "identified" &&
            boundary.messageId === summary.id &&
            latest === current &&
            rows.filter((row) => (row.message ?? row.protectedMessage)?.id === summary.id)
              .length === 1;
          // Older active heartbeats cannot roll back through a later boundary's fallback.
          if (!removedCurrentBoundary) return Ok("skipped");
          // Only already-consumed ownership is retired here. If storage cannot establish
          // that retirement, keep history unchanged so rollback can be retried honestly.
          await beforeRollback?.(
            await this.compactionPendingViewUnderLock(
              workspaceId,
              assertStillOwned,
              rows.filter((row) => row.message !== current),
              1
            )
          );
          nextSequence = await this.reserveRemovedHistorySequencesUnderWriteLock(workspaceId, [
            current,
          ]);
          await assertStillOwned();
          if (!isCurrent()) return Ok("skipped");
        }
        const stagedPath = `${historyPath}.follow-up-${randomUUID()}`;
        let published = false;
        try {
          await this.files.writeFileAtomic(stagedPath, serialized, { mode: 0o600 });
          await unlockedHistoryScans.waitForClose(historyPath);
          await assertStillOwned();
          // Admission may change while the file is staged. The final check and rename
          // are synchronous, so the retired owner cannot publish in that gap.
          if (!isCurrent()) return Ok("skipped");
          invalidateHistoryAppendProvenance();
          this.files.renameSync(stagedPath, historyPath);
          published = true;
          // Inactive G2a receipt seam: absence alone cannot authorize restoring pending
          // attachments. Notify exact cleanup before lock disposal admits a replacement.
          try {
            onCommitted?.();
          } catch (error) {
            log.error("Compaction cleanup commit observer failed", error);
          }
          if (action === "rollback-heartbeat") {
            // Never reuse the removed row's sequence: the reservation covers it and the cache.
            this.sequenceCounters.set(workspaceId, nextSequence);
          }
          if (reconcileUnderLock) {
            try {
              // Mandatory history is committed; finish this obligation before a successor can enter.
              await reconcileUnderLock(
                await this.compactionPendingViewUnderLock(
                  workspaceId,
                  assertStillOwned,
                  rows.filter((row) => row.message !== current)
                ),
                removedCurrentBoundary
              );
            } catch (error) {
              log.warn("Pending heartbeat reconciliation unavailable after history commit", error);
            }
          }
          return Ok("applied");
        } finally {
          if (!published) {
            // A staging cleanup failure must not replace a retired owner's recoverable skip
            // or hide the original publication error.
            await this.files.promises.rm(stagedPath, { force: true }).catch((error: unknown) => {
              log.warn("Failed to remove staged compaction follow-up file", error);
            });
          }
        }
      }
    );
  }

  /** Reject a request and its owned preludes in one commit, never leaving replayable orphan payloads. */
  async rejectContextBudgetRequest(
    workspaceId: string,
    trigger: MuxMessage
  ): Promise<Result<MuxMessage[]>> {
    assert(
      trigger.role === "user" || trigger.metadata?.contextBudgetRejected === true,
      "context-budget rejection requires a user trigger or rejected capsule"
    );
    assert(
      isNonNegativeInteger(trigger.metadata?.historySequence),
      "rejected trigger must be persisted"
    );
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to reject context-budget request",
      async () => {
        invalidateHistoryAppendProvenance();
        const historyPath = this.getChatHistoryPath(workspaceId);
        const { rows, messages } = await this.readHistoryForRewrite(historyPath);
        // Match request assembly's newest identity when repaired history reuses an id/sequence.
        const triggerIndex = messages.findLastIndex(
          (row) =>
            row?.id === trigger.id &&
            row.metadata?.historySequence === trigger.metadata?.historySequence
        );
        const persisted = messages[triggerIndex];
        if (!persisted || (persisted.role !== "user" && !persisted.metadata?.contextBudgetRejected))
          return Err("Rejected request no longer exists");
        const preludeIds = new Set(
          getRequestPreludeMessageIds(
            persisted.metadata?.contextBudgetRejectedMessage?.metadata?.requestPreludeMessageIds ??
              persisted.metadata?.requestPreludeMessageIds
          )
        );
        const rejected: MuxMessage[] = [];
        let providerContextChanged = false;
        const earlier = new Set(messages.slice(0, triggerIndex));
        const updated = this.serializeHistoryRewrite(rows, workspaceId, (row) => {
          const ownedPrelude =
            earlier.has(row) &&
            preludeIds.has(row.id) &&
            !isDurableContextBoundaryMarker(row) &&
            (isSyntheticSnapshotUserMessage(row) ||
              (row.role === "assistant" && row.metadata?.synthetic === true));
          if (row !== persisted && !ownedPrelude) return row;
          providerContextChanged ||= hasProviderEligibleMessages(
            filterWorkflowDisplayOnlyMessages([row]),
            { preserveReasoningOnly: true }
          );
          const marked = createContextBudgetRejectedMessage(row);
          rejected.push(marked);
          return marked;
        });
        // Rejection removes provider context just like truncation. Retire foreign
        // compactors before rewriting, but preserve publication on capsule retries.
        if (providerContextChanged) {
          await this.getContinuousCompactionJournal(
            workspaceId
          ).advanceGenerationUnderHistoryLock();
        }
        await this.files.writeFileAtomic(historyPath, updated);
        return Ok(rejected);
      }
    );
  }

  private async appendHistoryUnderWriteLock(
    historyPath: string,
    bytes: Buffer,
    publication: HistoryPublicationObserver,
    createsFile: boolean
  ): Promise<void> {
    assert(bytes.at(-1) === 10, "History append requires a JSONL delimiter");
    const handle = await this.files.promises.open(historyPath, "a", 0o600);
    let committed = false;
    try {
      await using directory = createsFile
        ? await this.openHistoryPublicationDirectory(historyPath)
        : undefined;
      await publication.assertStillOwned();
      if (!publication.isCurrent()) throw new Error("History publication no longer owned");
      // Stop cannot enter between the final check, complete row append and receipt.
      // Recovery accepts a complete unterminated JSON row, so its final delimiter
      // cannot define acceptance. Incomplete JSON still receives no receipt.
      let offset = 0;
      while (offset < bytes.length) {
        const written = this.files.writeSync(handle.fd, bytes, offset, bytes.length - offset);
        assert(written > 0, "History append must make progress");
        offset += written;
        if (!committed && offset >= bytes.length - 1) {
          publication.onPublished?.();
          // Flush this exact descriptor before acceptance; no await may admit Stop between
          // the guarded append, durability barrier and receipt (even without the final LF).
          this.files.fsyncSync(handle.fd);
          // A new inode's name must survive a crash before its receipt can retire Stop.
          if (directory) this.files.fsyncSync(directory.fd);
          committed = true;
          try {
            publication.onCommitted();
          } catch (error) {
            log.warn("History appended but commit observer failed", { error });
          }
        }
      }
    } finally {
      await handle.close().catch((error: unknown) => {
        if (!committed) throw error;
        log.warn("History appended but handle close failed", { error });
      });
    }
  }

  private openHistoryPublicationDirectory(historyPath: string) {
    // Match append provenance: Windows cannot fsync directory handles. It retains its
    // existing rename boundary; POSIX acceptance additionally requires directory durability.
    return process.platform === "win32"
      ? Promise.resolve(undefined)
      : this.files.promises.open(path.dirname(historyPath), "r");
  }

  /** Caller holds both history locks. Ordinary writes retain their existing publication behavior. */
  private async publishHistoryUnderWriteLock(
    historyPath: string,
    bytes: Buffer,
    publication?: HistoryPublicationObserver
  ): Promise<void> {
    if (!publication) return this.files.writeFileAtomic(historyPath, bytes);

    const stagedPath = `${historyPath}.publication-${randomUUID()}`;
    let committed = false;
    try {
      await this.files.writeFileAtomic(stagedPath, bytes, { mode: 0o600 });
      await using directory = await this.openHistoryPublicationDirectory(historyPath);
      await unlockedHistoryScans.waitForClose(historyPath);
      // Staging can outlive a filesystem lease even while the logical owner is current.
      await publication.assertStillOwned();
      // Replacement acceptance must capture its receipt in the same synchronous
      // turn as ownership validation and rename, before any observer can yield.
      if (!publication.isCurrent()) throw new Error("History publication no longer owned");
      this.files.renameSync(stagedPath, historyPath);
      // Visible rows forbid duplicate retries, but only the durable rename grants acceptance.
      // Keep the final admission, rename, flush, and receipt in one synchronous region.
      publication.onPublished?.();
      if (directory) this.files.fsyncSync(directory.fd);
      committed = true;
      try {
        publication.onCommitted();
      } catch (error) {
        log.warn("History published but commit observer failed", { error });
      }
    } finally {
      await this.files.promises.rm(stagedPath, { force: true }).catch((error: unknown) => {
        // A durable write must not invite retry because staging cleanup failed.
        if (!committed) throw error;
        log.warn("History published but staging cleanup failed", { error });
      });
    }
  }

  private async updateHistoryUnderWriteLock(
    workspaceId: string,
    message: MuxMessage,
    assertStillOwned: (() => Promise<void>) | undefined,
    publication?: HistoryPublicationObserver
  ): Promise<Result<void>> {
    invalidateHistoryAppendProvenance();
    try {
      const historyPath = this.getChatHistoryPath(workspaceId);

      // Read the active epoch — structural rewrite requires full file content
      const { rows, messages } = await this.readHistoryForRewrite(historyPath);
      const updates = new Map<MuxMessage, MuxMessage>();
      const targetSequence = message.metadata?.historySequence;

      if (targetSequence === undefined) {
        return Err("Cannot update message without historySequence");
      }

      assert(
        isNonNegativeInteger(targetSequence),
        "updateHistory requires historySequence to be a non-negative integer"
      );

      // Find and replace the message's own row: match by message id, with historySequence as a
      // consistency check. This build never reuses a removed sequence, but after an edit
      // truncation by an older build (or a foreign backend running one) a newer row can hold
      // it, and a late completion of the discarded turn must not overwrite that row.
      let found = false;
      let persistedMessage: MuxMessage | undefined;
      for (let i = 0; i < messages.length; i++) {
        if (
          messages[i].id === message.id &&
          messages[i].metadata?.historySequence === targetSequence
        ) {
          const existingMessage = messages[i];
          assert(existingMessage, "updateHistory matched message must exist");

          // Preserve compaction boundary metadata during late in-place rewrites.
          // Compaction may update an assistant row first, then a late stream rewrite can
          // update that same historySequence and accidentally drop compaction markers.
          const preservedCompactionMetadata = getCompactionMetadataToPreserve(
            workspaceId,
            existingMessage,
            message
          );

          // Preserve the historySequence, update everything else.
          messages[i] = {
            ...message,
            metadata: {
              ...message.metadata,
              ...(preservedCompactionMetadata ?? {}),
              ...(publication ? {} : getReplacementMetadataToPreserve(existingMessage, message)),
              historySequence: targetSequence,
            },
          };
          persistedMessage = messages[i];
          updates.set(existingMessage, persistedMessage);
          found = true;
          break;
        }
      }

      if (!found || !persistedMessage) {
        return Err(`No message found with historySequence ${targetSequence} and id ${message.id}`);
      }

      // Rewrite entire file
      const historyEntries = this.serializeHistoryRewrite(
        rows,
        workspaceId,
        (row) => updates.get(row) ?? row
      );

      // Atomic write prevents corruption if app crashes mid-write
      await this.publishHistoryUnderWriteLock(historyPath, historyEntries, publication);

      // Compaction updates the streamed summary row in-place with boundary
      // metadata — seal the previous epoch once that lands. Check the persisted
      // row (not the incoming message) so preserved boundary metadata counts.
      await this.rotateAfterBoundaryWriteUnlocked(workspaceId, persistedMessage, assertStillOwned);

      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to update history: ${message}`);
    }
  }

  /**
   * Atomically persist a compaction boundary together with its preserved
   * keep-recent tail copies (RLM keep-recent floor) in ONE file commit.
   *
   * Why one commit: the boundary write seals the previous epoch — request
   * assembly starts at the new boundary and the summarizer already excluded
   * the stamped tail rows from the summary. If the boundary became durable
   * while the copies were appended row-by-row, a crash or failure between
   * the two would leave the tail suffix permanently absent from provider
   * context with no recovery marker. A single writeFileAtomic (temp+rename,
   * the same primitive updateHistory relies on) commits the boundary and
   * every copy together: either all of them land or none do.
   *
   * `updateExisting` selects update semantics for the summary row (streamed
   * summaries already occupy their historySequence in the active epoch) vs
   * append semantics; tail copies are always appended after the boundary so
   * sealed-epoch rotation keeps them in the active file.
   */
  async persistBoundaryWithTailCopies(
    workspaceId: string,
    summaryMessage: MuxMessage,
    tailCopies: readonly MuxMessage[],
    updateExisting: boolean,
    shouldPersist?: (messages: MuxMessage[]) => boolean,
    commit?: {
      publication: ContinuousCompactionPublication;
      onCommitted: () => void;
    }
  ): Promise<Result<void>> {
    // Continuous compaction may intentionally keep no tail when no complete turn fits.
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to persist compaction boundary with tail copies",
      (assertStillOwned) =>
        this.persistBoundaryWithTailCopiesUnderWriteLock(
          workspaceId,
          summaryMessage,
          tailCopies,
          updateExisting,
          shouldPersist,
          commit,
          assertStillOwned
        )
    );
  }

  // Shared by the public writer and pending publication, which already owns both locks.
  private async persistBoundaryWithTailCopiesUnderWriteLock(
    workspaceId: string,
    summaryMessage: MuxMessage,
    tailCopies: readonly MuxMessage[],
    updateExisting: boolean,
    shouldPersist?: (messages: MuxMessage[]) => boolean,
    commit?: {
      publication: ContinuousCompactionPublication;
      onCommitted: () => void;
    },
    assertStillOwned?: () => Promise<void>
  ): Promise<Result<void>> {
    // One caller object cannot represent two appended sequences; reject aliases before allocation.
    const appendedInputs = updateExisting ? tailCopies : [summaryMessage, ...tailCopies];
    if (new Set(appendedInputs).size !== appendedInputs.length)
      return Err("Compaction publication requires distinct appended message objects");
    if (
      commit &&
      !(await this.getContinuousCompactionJournal(workspaceId).isPublicationCurrentUnderHistoryLock(
        commit.publication
      ))
    )
      return Err("Compaction publication changed");
    invalidateHistoryAppendProvenance();
    try {
      // r52: this path assigns fresh sequences (appended summary + every
      // preserved tail copy) from the cached counter, so it needs the
      // same in-lock refresh as the append family — a stale cache would
      // duplicate a foreign backend's sequences and let a later
      // updateHistory() replace an unrelated row.
      await this.refreshSequenceCounterUnderWriteLock(workspaceId);
      if (assertStillOwned) await assertStillOwned();
      await this.files.ensurePrivateDir(this.getSessionDir(workspaceId));
      const historyPath = this.getChatHistoryPath(workspaceId);
      const { rows, messages } = await this.readHistoryForRewrite(historyPath);
      const updates = new Map<MuxMessage, MuxMessage>();
      const appended = new Map<MuxMessage, MuxMessage>();

      // Rolling summaries are prepared outside this lock. Edits, resets, and
      // newly appended rows must win over a stale prepared boundary.
      if (shouldPersist && !shouldPersist(messages)) return Err("Compaction snapshot changed");
      const sourceMessages = messages.slice();
      let persistedSummary: MuxMessage | undefined;
      if (updateExisting) {
        // Same replace semantics as updateHistory: match by sequence and
        // preserve boundary metadata already persisted on the row.
        const targetSequence = summaryMessage.metadata?.historySequence;
        if (targetSequence === undefined) {
          return Err("Cannot update message without historySequence");
        }
        assert(
          isNonNegativeInteger(targetSequence),
          "persistBoundaryWithTailCopies requires a non-negative historySequence"
        );
        for (let i = 0; i < messages.length; i++) {
          if (messages[i].metadata?.historySequence !== targetSequence) {
            continue;
          }
          const preservedCompactionMetadata = getCompactionMetadataToPreserve(
            workspaceId,
            messages[i],
            summaryMessage
          );
          messages[i] = {
            ...summaryMessage,
            metadata: {
              ...summaryMessage.metadata,
              ...(preservedCompactionMetadata ?? {}),
              ...getReplacementMetadataToPreserve(messages[i], summaryMessage),
              historySequence: targetSequence,
            },
          };
          persistedSummary = messages[i];
          updates.set(sourceMessages[i], persistedSummary);
          break;
        }
        if (persistedSummary === undefined) {
          return Err(`No message found with historySequence ${targetSequence}`);
        }
      } else {
        assert(
          summaryMessage.metadata?.historySequence === undefined,
          "persistBoundaryWithTailCopies append expects an unsequenced summary"
        );
        const nextSeqNum = await this.getNextHistorySequence(workspaceId);
        persistedSummary = {
          ...summaryMessage,
          metadata: { ...summaryMessage.metadata, historySequence: nextSeqNum },
        };
        this.sequenceCounters.set(workspaceId, nextSeqNum + 1);
        appended.set(summaryMessage, persistedSummary);
        messages.push(persistedSummary);
      }

      for (const copy of tailCopies) {
        assert(
          copy.metadata?.historySequence === undefined,
          "persistBoundaryWithTailCopies expects unsequenced tail copies"
        );
        const seq = await this.getNextHistorySequence(workspaceId);
        const persistedCopy = { ...copy, metadata: { ...copy.metadata, historySequence: seq } };
        this.sequenceCounters.set(workspaceId, seq + 1);
        appended.set(copy, persistedCopy);
        messages.push(persistedCopy);
      }

      // The only place that sees the boundary's final bytes (#4551): history scanners skip rows
      // over the line limit, so say so when a large pending follow-up keeps the row oversized.
      const boundaryRowBytes = Buffer.byteLength(
        JSON.stringify({ ...persistedSummary, workspaceId }),
        "utf8"
      );
      if (boundaryRowBytes > SESSION_HISTORY_MAX_LINE_BYTES) {
        log.warn("Compaction boundary row exceeds the history line limit", {
          workspaceId,
          messageId: persistedSummary.id,
          rowBytes: boundaryRowBytes,
        });
      }

      // Final admission or rename can fail: keep caller rows retryable until the boundary is
      // durable, then publish their sequence metadata before delivering its synchronous receipt.
      const onCommitted = () => {
        for (const [input, persisted] of appended) input.metadata = persisted.metadata;
        commit?.onCommitted();
      };
      const serialized = this.serializeHistoryRewrite(
        rows,
        workspaceId,
        (row) => updates.get(row) ?? row,
        messages.slice(sourceMessages.length)
      );
      if (shouldPersist) {
        if (
          !(await publishCompactionFile(
            historyPath,
            serialized,
            () => shouldPersist(sourceMessages),
            this.files,
            onCommitted,
            assertStillOwned
          ))
        )
          return Err("Compaction snapshot changed");
      } else {
        assert(!commit, "Compaction commit receipts require a final ownership predicate");
        await this.files.writeFileAtomic(historyPath, serialized);
        onCommitted();
      }

      // Seal the previous epoch only after boundary + tail are durable.
      await this.rotateAfterBoundaryWriteUnlocked(workspaceId, persistedSummary, assertStillOwned);
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to persist boundary with tail copies: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Atomically delete a set of recent active-history messages by ID while preserving later rows.
   * Used to roll back a not-yet-accepted turn without truncating concurrent non-session writers.
   */
  async deleteMessages(workspaceId: string, messageIds: readonly string[]): Promise<Result<void>> {
    assert(messageIds.length > 0, "deleteMessages requires at least one message ID");
    const ids = new Set(messageIds);
    assert(ids.size === messageIds.length, "deleteMessages requires unique message IDs");

    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to delete messages",
      async () => {
        invalidateHistoryAppendProvenance();
        try {
          const { rows, messages } = await this.readHistoryForRewrite(
            this.getChatHistoryPath(workspaceId)
          );
          const foundIds = new Set(
            messages.filter((message) => ids.has(message.id)).map((message) => message.id)
          );
          const missingIds = messageIds.filter((messageId) => !foundIds.has(messageId));
          if (missingIds.length > 0) {
            return Err(`Messages not found in active history: ${missingIds.join(", ")}`);
          }

          const filteredMessages = messages.filter((message) => !ids.has(message.id));
          const historyEntries = this.serializeHistoryRewrite(rows, workspaceId, (row) =>
            ids.has(row.id) ? null : row
          );
          const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
            workspaceId,
            messages.filter((message) => ids.has(message.id))
          );
          await this.fenceDeletedMessagesUnderHistoryLock(workspaceId, rows, ids);
          await this.files.writeFileAtomic(this.getChatHistoryPath(workspaceId), historyEntries);

          const maxSeq = filteredMessages.reduce((max, message) => {
            const sequence = message.metadata?.historySequence;
            if (sequence === undefined) return max;
            if (!isNonNegativeInteger(sequence)) {
              log.warn(
                "Ignoring malformed persisted historySequence while updating sequence counter after batch delete",
                {
                  workspaceId,
                  messageId: message.id,
                  historySequence: sequence,
                }
              );
              return max;
            }
            return sequence > max ? sequence : max;
          }, this.getProtectedRewriteMaxSequence(rows));
          const archiveMaxSeq = await this.getArchiveTailMaxSequence(workspaceId);
          const nextSeq = Math.max(maxSeq + 1, archiveMaxSeq + 1, reservedNext);
          assert(
            isNonNegativeInteger(nextSeq),
            "next history sequence counter after batch delete must be a non-negative integer"
          );
          const currentCounter = this.sequenceCounters.get(workspaceId);
          if (currentCounter === undefined || currentCounter < nextSeq) {
            this.sequenceCounters.set(workspaceId, nextSeq);
          }

          return Ok(undefined);
        } catch (error) {
          return Err(`Failed to delete messages: ${getErrorMessage(error)}`);
        }
      }
    );
  }

  /**
   * Delete a single message by ID while preserving the rest of the history.
   *
   * This is safer than truncateAfterMessage for cleanup paths where subsequent
   * messages may already have been appended.
   */
  async deleteMessage(workspaceId: string, messageId: string): Promise<Result<void>> {
    return this.withRecoveredHistoryWriteResultLock(workspaceId, "Failed to delete message", () =>
      this.deleteMessageUnderWriteLock(workspaceId, messageId).then((result) =>
        result.success ? Ok(undefined) : result
      )
    );
  }

  private async fenceDeletedMessagesUnderHistoryLock(
    workspaceId: string,
    rows: HistoryRewriteRow[],
    deletedIds: ReadonlySet<string>,
    newerMessageCount = 0
  ): Promise<void> {
    // Cleanup must retire foreign compactors only when the actual removed
    // occurrences affect today's provider view, including an empty boundary.
    // Use the raw-aware suffix so retained unreadable resets still seal old rows.
    const providerMessages = await readProviderHistoryFromLatestBoundary(
      {
        chat: this.getChatHistoryPath(workspaceId),
        archive: this.getChatArchivePath(workspaceId),
      },
      0,
      { includeReadableResetFloor: true },
      this.files
    );
    // Archive fallback excludes all newer chat rows. Matching IDs across files
    // would conflate retained duplicates with occurrences this write removes.
    const activeCount = Math.max(0, providerMessages.length - newerMessageCount);
    const messages = rows.flatMap((row) => (row.message ? [row.message] : []));
    const removed = messages
      .slice(Math.max(0, messages.length - activeCount))
      .filter((message) => deletedIds.has(message.id));
    if (
      tailCutChangesProviderContext(removed) ||
      removed.some((message) => isManualHistoryReset(message)) ||
      deletionCreatesRawReset(rows, deletedIds, new Set(removed))
    ) {
      // Call only after serialization admits the rewrite, immediately before
      // its write. A later disk failure must not restore the old generation.
      await this.getContinuousCompactionJournal(workspaceId).advanceGenerationUnderHistoryLock();
    }
  }

  private async deleteMessageUnderWriteLock(
    workspaceId: string,
    messageId: string
  ): Promise<Result<number[]>> {
    invalidateHistoryAppendProvenance();
    // The sequences of the removed rows (every row with this id), for callers that publish them.
    const sequencesOf = (removed: readonly MuxMessage[]) =>
      removed.flatMap((msg) => {
        const seq = msg.id === messageId ? msg.metadata?.historySequence : undefined;
        return isNonNegativeInteger(seq) ? [seq] : [];
      });
    try {
      // Structural rewrite requires full file content
      const { rows, messages } = await this.readHistoryForRewrite(
        this.getChatHistoryPath(workspaceId)
      );
      const filteredMessages = messages.filter((msg) => msg.id !== messageId);

      if (filteredMessages.length === messages.length) {
        if (rows.some((row) => row.protectedMessage?.id === messageId)) {
          return Err(`Message with ID ${messageId} is protected reset evidence in active history`);
        }
        // Not in the active epoch — the row may live in the sealed archive
        // (rare: cleanup paths almost always target recent rows).
        const { rows: archiveRows, messages: archiveMessages } = await this.readHistoryForRewrite(
          this.getChatArchivePath(workspaceId)
        );
        const filteredArchive = archiveMessages.filter((msg) => msg.id !== messageId);
        if (filteredArchive.length === archiveMessages.length) {
          return Err(`Message with ID ${messageId} not found in history`);
        }

        // Archived rows are strictly older than active rows, but an archive-only session's
        // newest row may be the deleted one, so it still raises the no-reuse floor.
        const archiveEntries = this.serializeHistoryRewrite(archiveRows, workspaceId, (row) =>
          row.id === messageId ? null : row
        );
        const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
          workspaceId,
          archiveMessages.filter((msg) => msg.id === messageId)
        );
        await this.fenceDeletedMessagesUnderHistoryLock(
          workspaceId,
          archiveRows,
          new Set([messageId]),
          messages.length
        );
        await this.files.writeFileAtomic(this.getChatArchivePath(workspaceId), archiveEntries);
        // The reservation already covers the cached counter.
        this.sequenceCounters.set(workspaceId, reservedNext);
        return Ok(sequencesOf(archiveMessages));
      }

      const historyPath = this.getChatHistoryPath(workspaceId);
      const historyEntries = this.serializeHistoryRewrite(rows, workspaceId, (row) =>
        row.id === messageId ? null : row
      );

      const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
        workspaceId,
        messages.filter((msg) => msg.id === messageId)
      );
      await this.fenceDeletedMessagesUnderHistoryLock(workspaceId, rows, new Set([messageId]));
      // Atomic write prevents corruption if app crashes mid-write
      await this.files.writeFileAtomic(historyPath, historyEntries);

      // Keep the sequence counter monotonic, now and after a restart: the floor file
      // (reservedNext) keeps the deleted sequences from being reused.
      const maxSeq = filteredMessages.reduce((max, msg) => {
        const seq = msg.metadata?.historySequence;
        if (seq === undefined) {
          return max;
        }

        if (!isNonNegativeInteger(seq)) {
          log.warn(
            "Ignoring malformed persisted historySequence while updating sequence counter after delete",
            {
              workspaceId,
              messageId: msg.id,
              historySequence: seq,
            }
          );
          return max;
        }

        return seq > max ? seq : max;
      }, this.getProtectedRewriteMaxSequence(rows));
      // Sealed archive rows keep their sequences across active-file deletes.
      // Without this floor, deleting the last sequenced active row in a fresh
      // process would cache a counter below archived rows and reuse their
      // historySequence values on the next append.
      const archiveMaxSeq = await this.getArchiveTailMaxSequence(workspaceId);
      const nextSeq = Math.max(maxSeq + 1, archiveMaxSeq + 1, reservedNext);
      assert(
        isNonNegativeInteger(nextSeq),
        "next history sequence counter after delete must be a non-negative integer"
      );
      const currentCounter = this.sequenceCounters.get(workspaceId);
      if (currentCounter === undefined || currentCounter < nextSeq) {
        this.sequenceCounters.set(workspaceId, nextSeq);
      }

      return Ok(sequencesOf(messages));
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to delete message: ${message}`);
    }
  }

  /**
   * Advisory preflight of an edit's content evidence against the rows a truncation from
   * `truncateTargetId` would delete right now — the same rule `truncateAfterMessage` applies
   * atomically under the write lock, run under the read lock only. The session uses it to
   * refuse a stale edit BEFORE interrupting the active turn, so a conflict does not abort the
   * newer response it was raised to protect. It never writes; `truncateAfterMessage` must
   * still carry the precondition, because rows can land between this check and the cut.
   *
   * A mismatch is an `HISTORY_EDIT_PRECONDITION_MISMATCH` error; a missing target is one as
   * well (the client fenced a row the server no longer holds).
   */
  async checkHistoryEditPrecondition(
    workspaceId: string,
    truncateTargetId: string,
    precondition: HistoryEditPrecondition
  ): Promise<Result<void>> {
    assert(truncateTargetId.length > 0, "checkHistoryEditPrecondition requires a target id");
    return this.withRecoveredHistoryResultLock(
      workspaceId,
      "Failed to check history edit precondition",
      async () => {
        const { messages: active } = await this.readHistoryForRewrite(
          this.getChatHistoryPath(workspaceId)
        );
        const activeIndex = active.findIndex((message) => message.id === truncateTargetId);
        if (activeIndex !== -1) {
          return verifyHistoryEditPrecondition(
            precondition,
            active,
            active.slice(activeIndex),
            truncateTargetId
          );
        }
        const { messages: archived } = await this.readHistoryForRewrite(
          this.getChatArchivePath(workspaceId)
        );
        const archiveIndex = archived.findIndex((message) => message.id === truncateTargetId);
        if (archiveIndex === -1) {
          return Err(`${HISTORY_EDIT_PRECONDITION_MISMATCH}: truncation target is not in history`);
        }
        return verifyHistoryEditPrecondition(
          precondition,
          [...archived, ...active],
          [...archived.slice(archiveIndex), ...active],
          truncateTargetId
        );
      }
    );
  }

  /**
   * Truncate history after a specific message ID.
   *
   * By default this removes the target message and all subsequent messages. Callers can retain the
   * target message when branching a new workspace from a specific reply.
   *
   * Returns the removed tail (in history order) so branch-point callers (fork,
   * edit-resend) can summarize the abandoned segment; computed under the
   * history lock so it exactly matches what was cut.
   */
  async truncateAfterMessage(
    workspaceId: string,
    messageId: string,
    options?: {
      keepTargetMessage?: boolean;
      replacement?: CompactionReplacementEdit;
      /**
       * Content evidence for the deleted range, verified under the write lock before any
       * write (see `verifyHistoryEditPrecondition`). A mismatch returns an
       * `HISTORY_EDIT_PRECONDITION_MISMATCH` error and leaves history untouched.
       */
      precondition?: HistoryEditPrecondition;
    }
  ): Promise<Result<{ removedMessages: MuxMessage[] }>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to truncate history",
      async (assertStillOwned) => {
        invalidateHistoryAppendProvenance();
        try {
          const replacement = options?.replacement;
          const publication: HistoryPublicationObserver | undefined = replacement && {
            assertStillOwned,
            isCurrent: replacement.isCurrent,
            onCommitted: () => undefined,
          };
          if (
            replacement &&
            (!replacement.isCurrent() ||
              !isDeepStrictEqual(
                await this.captureCompactionReplacementUnderHistoryLock(workspaceId),
                replacement.capture
              ))
          )
            return Err("Compaction replacement changed before edit truncation");
          // Structural rewrite requires full file content
          const { rows, messages } = await this.readHistoryForRewrite(
            this.getChatHistoryPath(workspaceId)
          );
          const messageIndex = messages.findIndex((msg) => msg.id === messageId);

          const keepTargetMessage = options?.keepTargetMessage === true;

          if (messageIndex === -1) {
            // A protected active target must not redirect an edit/fork to an older duplicate.
            if (rows.some((row) => row.protectedMessage?.id === messageId)) {
              return Err(
                `Message with ID ${messageId} is protected reset evidence in active history`
              );
            }
            // Editing/forking from a pre-boundary message: the target lives in the
            // sealed archive. Everything after the cut (the archive tail AND the
            // entire active epoch) is discarded, so collapse the remainder back
            // into chat.jsonl and drop the archive.
            return this.truncateAfterArchivedMessageUnlocked(
              workspaceId,
              messageId,
              keepTargetMessage,
              messages,
              rows,
              replacement,
              publication,
              options?.precondition
            );
          }

          // Response-level forks branch from the selected assistant turn, so they retain the target
          // message while discarding anything that came after it.
          const cutIndex = keepTargetMessage ? messageIndex + 1 : messageIndex;
          const truncatedMessages = messages.slice(0, cutIndex);
          const removedMessages = messages.slice(cutIndex);
          if (options?.precondition) {
            assert(!keepTargetMessage, "an edit precondition fences a cut at the target");
            const verified = verifyHistoryEditPrecondition(
              options.precondition,
              messages,
              removedMessages,
              messageId
            );
            if (!verified.success) return verified;
          }

          // Rewrite the history file with truncated messages
          const historyPath = this.getChatHistoryPath(workspaceId);
          const historyEntries = this.serializeHistoryTruncation(
            rows,
            workspaceId,
            truncatedMessages,
            retireReexposedCompactionFollowUp(truncatedMessages, removedMessages)
          );

          const archiveMaxSeq = await this.getArchiveTailMaxSequence(workspaceId);
          const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
            workspaceId,
            removedMessages
          );

          // A real edit must retire captured provider context; missing targets,
          // keep-target-at-tail no-ops and display-only cuts retain publication.
          if (tailCutChangesProviderContext(removedMessages)) {
            await this.getContinuousCompactionJournal(
              workspaceId
            ).advanceGenerationUnderHistoryLock(
              replacement?.onGenerationAdvanced,
              assertStillOwned,
              replacement?.isCurrent
            );
          }
          await this.publishHistoryUnderWriteLock(historyPath, historyEntries, publication);

          // Update sequence counter to continue from where we truncated.
          // Self-healing read path: skip malformed persisted historySequence values.
          const maxTruncatedSeq = truncatedMessages.reduce((max, msg) => {
            const seq = msg.metadata?.historySequence;
            if (seq === undefined) {
              return max;
            }

            if (!isNonNegativeInteger(seq)) {
              log.warn(
                "Ignoring malformed persisted historySequence while updating sequence counter after truncation",
                {
                  workspaceId,
                  messageId: msg.id,
                  historySequence: seq,
                }
              );
              return max;
            }

            return seq > max ? seq : max;
          }, this.getProtectedRewriteMaxSequence(rows));
          // Sealed archive rows keep their sequences across an active-epoch
          // truncation, and the floor file keeps the removed ones: an edit's new
          // message lands above every row it replaced.
          const nextSeq = Math.max(maxTruncatedSeq + 1, archiveMaxSeq + 1, reservedNext);
          assert(
            isNonNegativeInteger(nextSeq),
            "next history sequence counter after truncation must be a non-negative integer"
          );
          this.sequenceCounters.set(workspaceId, nextSeq);

          await this.retirePartialOfRemovedRowsUnlocked(workspaceId, removedMessages);

          return Ok({ removedMessages });
        } catch (error) {
          const message = getErrorMessage(error);
          return Err(`Failed to truncate history: ${message}`);
        }
      }
    );
  }

  /**
   * Truncation branch for targets in the sealed archive. The truncated remainder
   * becomes the new chat.jsonl (it may contain old boundaries; a later boundary
   * write re-seals it) and the archive is removed. Must be called while holding
   * the workspace file lock.
   */
  private async truncateAfterArchivedMessageUnlocked(
    workspaceId: string,
    messageId: string,
    keepTargetMessage: boolean,
    /** Active-epoch messages already read by the caller; all of them are discarded on this branch. */
    activeEpochMessages: MuxMessage[],
    activeEpochRows: HistoryRewriteRow[],
    replacement?: CompactionReplacementEdit,
    publication?: HistoryPublicationObserver,
    precondition?: HistoryEditPrecondition
  ): Promise<Result<{ removedMessages: MuxMessage[] }>> {
    try {
      const { rows: archiveRows, messages: archiveMessages } = await this.readHistoryForRewrite(
        this.getChatArchivePath(workspaceId)
      );
      const messageIndex = archiveMessages.findIndex((msg) => msg.id === messageId);

      if (messageIndex === -1) {
        // A fenced edit whose target vanished is a conflict, never the missing-target leniency
        // (which would append the edit without truncating anything).
        if (precondition) {
          return Err(`${HISTORY_EDIT_PRECONDITION_MISMATCH}: truncation target is not in history`);
        }
        return Err(`Message with ID ${messageId} not found in history`);
      }

      const cutIndex = keepTargetMessage ? messageIndex + 1 : messageIndex;
      const truncatedMessages = archiveMessages.slice(0, cutIndex);
      // The removed tail spans the archive remainder plus the whole active epoch.
      const removedMessages = [...archiveMessages.slice(cutIndex), ...activeEpochMessages];
      if (precondition) {
        assert(!keepTargetMessage, "an edit precondition fences a cut at the target");
        const verified = verifyHistoryEditPrecondition(
          precondition,
          [...archiveMessages, ...activeEpochMessages],
          removedMessages,
          messageId
        );
        if (!verified.success) return verified;
      }

      // The files were separate JSONL streams. Do not glue an unterminated kept
      // archive row to a preserved active reset fragment when collapsing them.
      const lastArchiveRow = archiveRows.at(-1);
      if (lastArchiveRow && lastArchiveRow.raw.at(-1) !== 10 && activeEpochRows.length > 0) {
        archiveRows.push({ raw: Buffer.from("\n"), message: undefined });
      }
      const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
        workspaceId,
        removedMessages
      );
      if (tailCutChangesProviderContext(removedMessages)) {
        await this.getContinuousCompactionJournal(workspaceId).advanceGenerationUnderHistoryLock(
          replacement?.onGenerationAdvanced,
          publication?.assertStillOwned,
          replacement?.isCurrent
        );
      }
      await this.rewriteHistoryFilesUnlocked(
        workspaceId,
        null,
        this.serializeHistoryTruncation(
          [...archiveRows, ...activeEpochRows],
          workspaceId,
          truncatedMessages,
          retireReexposedCompactionFollowUp(truncatedMessages, removedMessages)
        ),
        publication
      );
      // chat.jsonl may contain sealed epochs again — allow the lazy check to re-run.
      this.sealedRotationChecked.delete(workspaceId);

      // Update sequence counter to continue from where we truncated.
      // Self-healing read path: skip malformed persisted historySequence values.
      const protectedMaxSeq = this.getProtectedRewriteMaxSequence([
        ...archiveRows,
        ...activeEpochRows,
      ]);
      const maxTruncatedSeq = truncatedMessages.reduce((max, msg) => {
        const seq = msg.metadata?.historySequence;
        if (seq === undefined) {
          return max;
        }

        if (!isNonNegativeInteger(seq)) {
          log.warn(
            "Ignoring malformed persisted historySequence while updating sequence counter after archived truncation",
            {
              workspaceId,
              messageId: msg.id,
              historySequence: seq,
            }
          );
          return max;
        }

        return seq > max ? seq : max;
      }, protectedMaxSeq);
      const nextSeq = Math.max(maxTruncatedSeq + 1, reservedNext);
      assert(
        isNonNegativeInteger(nextSeq),
        "next history sequence counter after archived truncation must be a non-negative integer"
      );
      this.sequenceCounters.set(workspaceId, nextSeq);

      await this.retirePartialOfRemovedRowsUnlocked(workspaceId, removedMessages);

      return Ok({ removedMessages });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to truncate history: ${message}`);
    }
  }

  /**
   * A partial.json overlaying a row a truncation removed belongs to a turn that no longer
   * exists; left behind, the next stream start would commit it as a ghost tail row after the
   * rows that replaced it. Retire it together with its row (history write lock held).
   *
   * Runs after the truncated history is published and the sequence counter advanced, so its
   * failure is logged rather than returned: an `Err` here would read as "nothing happened" to
   * the caller (the session refuses the edit and keeps the user's draft) while the truncation
   * is already durable. A stranded partial only degrades to the behavior every truncation had
   * before this retirement existed; the cut itself stays correct.
   */
  private async retirePartialOfRemovedRowsUnlocked(
    workspaceId: string,
    removedMessages: readonly MuxMessage[]
  ): Promise<void> {
    try {
      const partial = await this.readPartial(workspaceId);
      if (partial === null || !removedMessages.some((row) => row.id === partial.id)) return;
      const deleted = await this.deletePartialUnlocked(workspaceId);
      if (!deleted.success) throw new Error(deleted.error);
    } catch (error) {
      log.warn("Failed to retire the partial of a truncated row; history is already truncated", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Truncate history by removing approximately the given percentage of tokens from the beginning
   * @param workspaceId The workspace ID
   * @param percentage Percentage to truncate (0.0 to 1.0). 1.0 = delete all
   * @returns Result containing array of deleted historySequence numbers
   */
  /**
   * Token-proportional prefix length that truncateHistory removes at this percentage. Messages
   * are stringified whole for counting; only relative weights matter.
   */
  private async computeTruncationRemoveCount(
    messages: MuxMessage[],
    percentage: number
  ): Promise<number> {
    const tokenizer = await getTokenizerForModel(KNOWN_MODELS.SONNET.id);
    const messageTokens = await Promise.all(
      messages.map((msg) => tokenizer.countTokens(safeStringifyForCounting(msg)))
    );
    const totalTokens = messageTokens.reduce((sum, tokens) => sum + tokens, 0);
    const tokensToRemove = Math.floor(totalTokens * percentage);
    let tokensRemoved = 0;
    let removeCount = 0;
    for (const tokens of messageTokens) {
      if (tokensRemoved >= tokensToRemove) {
        break;
      }
      tokensRemoved += tokens;
      removeCount++;
    }
    return removeCount;
  }

  /**
   * Preflight for truncateHistory: whether this percentage removes no rows, a proper prefix,
   * or every message (the full-delete fast path). The requested percentage alone cannot
   * distinguish these, and callers that must apply per-scope semantics before the rewrite
   * commits (workspaceService retires kernel workflow run references only when rows will
   * actually be removed, and applies full-clear guards when everything will) need the answer
   * up front.
   */
  async classifyTruncationRemoval(
    workspaceId: string,
    percentage: number
  ): Promise<"none" | "partial" | "all"> {
    if (percentage >= 1.0) {
      return "all";
    }
    if (percentage <= 0) {
      return "none";
    }
    const archivedMessages = await this.readArchivedHistory(workspaceId);
    const chatMessages = await this.readChatHistory(workspaceId);
    const messages = [...archivedMessages, ...chatMessages];
    if (messages.length === 0) {
      return "none";
    }
    const removeCount = await this.computeTruncationRemoveCount(messages, percentage);
    if (removeCount === 0) {
      return "none";
    }
    return removeCount >= messages.length ? "all" : "partial";
  }

  async truncateHistory(
    workspaceId: string,
    percentage: number,
    options?: {
      refuseFullDelete?: boolean;
      refuseRowRemoval?: boolean;
      requireFullDelete?: boolean;
      /** Explicit context destruction must also fence carryover when no transcript rows exist. */
      fenceEmptyHistory?: boolean;
    }
  ): Promise<Result<number[], string>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to truncate history",
      async (assertStillOwned) => {
        invalidateHistoryAppendProvenance();
        try {
          const { rows: archiveRows, messages: archivedMessages } =
            await this.readHistoryForRewrite(this.getChatArchivePath(workspaceId));
          const { rows: chatRows, messages: chatMessages } = await this.readHistoryForRewrite(
            this.getChatHistoryPath(workspaceId)
          );
          const messages = [...archivedMessages, ...chatMessages];
          const allSequences = messages
            .map((msg) => msg.metadata?.historySequence)
            .filter((s): s is number => isNonNegativeInteger(s));

          if (percentage >= 1.0) {
            // Explicit full-clear intent includes display-only or malformed history.
            // Plain storage cleanup may be a no-op; explicit context destruction also fences
            // attachments from legacy sessions whose transcript is already empty.
            const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
              workspaceId,
              messages
            );
            if (options?.fenceEmptyHistory || archiveRows.length > 0 || chatRows.length > 0) {
              await this.getContinuousCompactionJournal(
                workspaceId
              ).advanceGenerationUnderHistoryLock(undefined, assertStillOwned);
            }
            await this.rewriteHistoryFilesUnlocked(workspaceId, null, null);
            this.sequenceCounters.set(workspaceId, reservedNext);
            return Ok(allSequences);
          }

          // Structural rewrite requires full history content (oldest rows live in
          // the sealed archive). Percentage truncation is a rare recovery path
          // (compaction-failure retry), so the O(total-history) read is acceptable.
          if (messages.length === 0) {
            return Ok([]); // Nothing to truncate
          }

          const removeCount = await this.computeTruncationRemoveCount(messages, percentage);

          // Mirror of refuseFullDelete for the opposite drift direction: the caller
          // classified this request as a no-op (and so skipped its row-removal guards, e.g.
          // kernel workflow reference retirement), but history grew enough between that
          // unserialized read and this locked rewrite for the budget to reach real rows.
          // Refuse instead of removing them unguarded; a retry re-classifies.
          if (options?.refuseRowRemoval === true && removeCount > 0) {
            return Err(
              "Truncation classified as a no-op would remove messages; retry to re-run it."
            );
          }

          // Third drift direction: the caller classified this request as emptying (and will
          // apply full-clear-only side effects after the rewrite: context epoch advance,
          // goal/plan/retry discards), but history grew between that unserialized read and
          // this locked rewrite so rows would survive. Refuse instead of leaving survivors
          // behind a "full clear"; a retry re-classifies.
          if (options?.requireFullDelete === true && removeCount < messages.length) {
            return Err(
              "Truncation classified as a full clear would leave messages; retry to re-run it."
            );
          }

          // No-op truncation (percentage 0 or rounding to zero tokens) must not
          // rewrite anything — collapsing the archive back into chat.jsonl would
          // undo rotation and put lifetime history back on the hot path.
          if (removeCount === 0) {
            return Ok([]);
          }

          // If we're removing all messages, use fast path
          if (removeCount >= messages.length) {
            // Serialized revalidation of the caller's emptiness preflight: an overlapping
            // truncation can shrink history between that unserialized read and this locked
            // rewrite, turning a partial-classified request into a full delete that skipped
            // the caller's full-clear guards (most critically kernel workflow reference
            // retirement). Refuse instead of emptying; a retry re-runs the preflight against
            // the settled history and routes through the full-clear path.
            if (options?.refuseFullDelete === true) {
              return Err(
                "Truncation would remove every remaining message; retry to run it as a full clear."
              );
            }
            const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
              workspaceId,
              messages
            );
            await this.getContinuousCompactionJournal(
              workspaceId
            ).advanceGenerationUnderHistoryLock();
            await this.rewriteHistoryFilesUnlocked(workspaceId, null, null);
            this.sequenceCounters.set(workspaceId, reservedNext);
            return Ok(allSequences);
          }

          // The raw-aware reader returns the active suffix of these parsed rows.
          // Reuse its privacy floor: retained unreadable reset evidence can seal
          // rows that parsed boundary markers alone would misclassify as active.
          const activeMessages = await readProviderHistoryFromLatestBoundary(
            {
              chat: this.getChatHistoryPath(workspaceId),
              archive: this.getChatArchivePath(workspaceId),
            },
            0,
            undefined,
            this.files
          );
          const activeRemoveCount = Math.max(
            0,
            removeCount - (messages.length - activeMessages.length)
          );
          const activeContextChanged = hasProviderEligibleMessages(
            filterWorkflowDisplayOnlyMessages(activeMessages.slice(0, activeRemoveCount)),
            { preserveReasoningOnly: true }
          );
          const sanitize = activeContextChanged
            ? stripContextUsage
            : (message: MuxMessage) => message;
          const retainedMessages = messages.slice(removeCount);
          const remainingMessages = retainedMessages.map(sanitize);
          const deletedMessages = messages.slice(0, removeCount);
          const deletedSequences = deletedMessages
            .map((msg) => msg.metadata?.historySequence)
            .filter((s): s is number => isNonNegativeInteger(s));
          const remainingArchive = this.serializeHistoryTruncation(
            archiveRows,
            workspaceId,
            retainedMessages,
            sanitize
          );
          const remainingChat = this.serializeHistoryTruncation(
            chatRows,
            workspaceId,
            retainedMessages,
            sanitize
          );
          const reservedNext = await this.reserveRemovedHistorySequencesUnderWriteLock(
            workspaceId,
            deletedMessages
          );
          // Trimming sealed or display-only rows does not change a compactor's
          // active provider context, so only an active-context cut retires it.
          if (activeContextChanged) {
            await this.getContinuousCompactionJournal(
              workspaceId
            ).advanceGenerationUnderHistoryLock();
          }
          await this.rewriteHistoryFilesUnlocked(
            workspaceId,
            remainingArchive.length > 0 ? remainingArchive : null,
            remainingChat
          );
          this.sealedRotationChecked.delete(workspaceId);

          // Update sequence counter to continue from where we are.
          // Self-healing read path: skip malformed persisted historySequence values.
          const protectedMaxSeq = this.getProtectedRewriteMaxSequence([
            ...archiveRows,
            ...chatRows,
          ]);
          const maxRemainingSeq = remainingMessages.reduce((max, msg) => {
            const seq = msg.metadata?.historySequence;
            if (seq === undefined) {
              return max;
            }

            if (!isNonNegativeInteger(seq)) {
              log.warn(
                "Ignoring malformed persisted historySequence while updating sequence counter after truncateHistory",
                {
                  workspaceId,
                  messageId: msg.id,
                  historySequence: seq,
                }
              );
              return max;
            }

            return seq > max ? seq : max;
          }, protectedMaxSeq);
          const nextSeq = Math.max(maxRemainingSeq + 1, reservedNext);
          assert(
            isNonNegativeInteger(nextSeq),
            "next history sequence counter after truncateHistory must be a non-negative integer"
          );
          this.sequenceCounters.set(workspaceId, nextSeq);

          return Ok(deletedSequences);
        } catch (error) {
          const message = getErrorMessage(error);
          return Err(`Failed to truncate history: ${message}`);
        }
      }
    );
  }

  /** Read reset context and fence an empty provider view before either history lock is released. */
  async fenceEmptyContext(workspaceId: string): Promise<Result<MuxMessage[]>> {
    return this.withRecoveredHistoryWriteResultLock(
      workspaceId,
      "Failed to read or fence reset context",
      async (assertStillOwned) => {
        const messages = await readProviderHistoryFromLatestBoundary(
          {
            chat: this.getChatHistoryPath(workspaceId),
            archive: this.getChatArchivePath(workspaceId),
          },
          0,
          undefined,
          this.files
        );
        await assertStillOwned();
        // The no-op decision and generation publication share this lease: a foreign reset,
        // Stop, or journal publication cannot enter between them. Later cleanup never fences.
        if (!hasProviderEligibleMessages(messages))
          await this.getContinuousCompactionJournal(workspaceId).advanceGenerationUnderHistoryLock(
            undefined,
            assertStillOwned
          );
        return Ok(messages);
      }
    );
  }

  async clearHistory(
    workspaceId: string,
    options?: { fenceEmptyHistory?: boolean }
  ): Promise<Result<number[], string>> {
    const result = await this.truncateHistory(workspaceId, 1.0, options);
    if (!result.success) {
      return Err(result.error);
    }
    return Ok(result.data);
  }

  /**
   * Migrate all messages in chat.jsonl to use a new workspace ID
   * This is used during workspace rename to update the workspaceId field in all historical messages
   * IMPORTANT: Should be called AFTER the session directory has been renamed
   */
  async migrateWorkspaceId(oldWorkspaceId: string, newWorkspaceId: string): Promise<Result<void>> {
    // Safe to hold the cross-process write lock: the session directory was
    // already renamed, so the lockfile lives (and is released) at the new
    // path.
    return this.withRecoveredHistoryWriteResultLock(
      newWorkspaceId,
      "Failed to migrate workspace history",
      async () => {
        invalidateHistoryAppendProvenance();
        try {
          // Migrate the sealed archive first so a crash mid-migration never leaves
          // the active file pointing at a stale-ID archive.
          const migrate = (message: MuxMessage, raw: Buffer): MuxMessage => {
            // A duplicate-key reset can parse as an ordinary message. Preserve
            // that damaged row rather than normalizing away its privacy floor.
            if (
              !isReadableHistoryMessage(message) ||
              (hasRawResetMarker(raw.toString("utf8")) &&
                !hasRawResetMarker(JSON.stringify(message)))
            )
              return message;
            return { ...message };
          };
          const { rows: archiveRows, messages: archiveMessages } = await this.readHistoryForRewrite(
            this.getChatArchivePath(newWorkspaceId)
          );
          if (archiveMessages.length > 0) {
            await this.files.writeFileAtomic(
              this.getChatArchivePath(newWorkspaceId),
              this.serializeHistoryRewrite(archiveRows, newWorkspaceId, migrate)
            );
          }

          // Read messages from the NEW workspace location (directory was already renamed).
          // Structural rewrite requires full file content.
          const { rows, messages } = await this.readHistoryForRewrite(
            this.getChatHistoryPath(newWorkspaceId)
          );
          // Transfer the sequence counter, floored by everything the renamed session dir
          // witnesses: archived rows and the no-reuse floor file (it moved with the dir). A
          // cleared or archive-only session renamed in a fresh process has no cached counter,
          // and seeding 0 would reuse removed or archived historySequence values.
          const oldCounter = Math.max(
            this.sequenceCounters.get(oldWorkspaceId) ?? 0,
            this.getProtectedRewriteMaxSequence([...archiveRows, ...rows]) + 1,
            (await this.getMaxHistorySequence(newWorkspaceId)) + 1
          );
          if (messages.length === 0) {
            this.sequenceCounters.set(newWorkspaceId, oldCounter);
            this.sequenceCounters.delete(oldWorkspaceId);
            return Ok(undefined);
          }

          // Rewrite all messages with new workspace ID
          const newHistoryPath = this.getChatHistoryPath(newWorkspaceId);
          const historyEntries = this.serializeHistoryRewrite(rows, newWorkspaceId, migrate);

          // Atomic write prevents corruption if app crashes mid-write
          await this.files.writeFileAtomic(newHistoryPath, historyEntries);

          // Transfer sequence counter to new workspace ID
          this.sequenceCounters.set(newWorkspaceId, oldCounter);
          this.sequenceCounters.delete(oldWorkspaceId);

          log.debug(
            `Migrated ${messages.length} messages from ${oldWorkspaceId} to ${newWorkspaceId}`
          );

          return Ok(undefined);
        } catch (error) {
          const message = getErrorMessage(error);
          return Err(`Failed to migrate workspace ID: ${message}`);
        }
      }
    );
  }
}
