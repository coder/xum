import assert from "@/common/utils/assert";
import {
  requestToolCards,
  requestToolCardsForRows,
} from "@/browser/features/Tools/Shared/toolCardsStore";
import { getDraftStore } from "@/browser/stores/DraftStore";
import { isNonNegativeInteger } from "@/common/utils/numbers";
import { stripStagedAttachmentNotice } from "@/browser/features/ChatInput/stagedAttachments";
import type { MuxMessage, DisplayedMessage, QueuedMessage } from "@/common/types/message";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { isGoalPendingPersistence, type GoalSnapshot } from "@/common/types/goal";
import type {
  ChatMuxMessage,
  HeldInput,
  HistoryEditPrecondition,
  WorkspaceActivitySnapshot,
  WorkspaceChatMessage,
  OnChatEvent,
  WorkspaceStatsSnapshot,
  OnChatMode,
  ProvidersConfigMap,
} from "@/common/orpc/types";
import { buildHistoryEditPrecondition } from "@/common/utils/history/editTruncation";
import type { RouterClient } from "@orpc/server";
import type { AppRouter } from "@/node/orpc/router";
import type { TodoItem } from "@/common/types/tools";
import type { AssistedReviewHunk } from "@/common/types/review";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import type { TimelineEvent, TimelineSubscriptionEvent } from "@/common/orpc/schemas/timeline";
import {
  applyWorkspaceChatEventToAggregator,
  isSessionTapeReplayRenderer,
} from "@/browser/utils/messages/applyWorkspaceChatEventToAggregator";
import {
  StreamingMessageAggregator,
  type LoadedSkill,
  type SkillLoadError,
} from "@/browser/utils/messages/StreamingMessageAggregator";
import type {
  PendingCreationInit,
  PendingInitialUserMessage,
} from "@/browser/utils/messages/pendingInitialUserMessage";
import {
  createCompactionCompletion,
  type ResponseCompleteEvent,
  type ResponseCompleteHandler,
} from "@/browser/utils/messages/responseCompletionMetadata";
import { isAbortError } from "@/browser/utils/isAbortError";
import { isSessionTapeReplayRefusal } from "@/common/utils/sessionTapes/sessionTapeReplay";
import {
  SUBSCRIPTION_RETRY_BASE_MS,
  calculateSubscriptionBackoffMs,
  runSubscriptionLoop,
  sleepWithAbort,
} from "@/browser/stores/subscriptionTransport";
import { BASH_TRUNCATE_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { CUSTOM_EVENTS, createCustomEvent } from "@/common/constants/events";
import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { LiveBashOutputSourceContext } from "@/browser/stores/liveBashOutputSource";
import {
  isCaughtUpMessage,
  isStreamAbort,
  isStreamError,
  isStreamLifecycle,
  isDeleteMessage,
  isInitEnd,
  isInitOutput,
  isInitStart,
  isBashOutputEvent,
  isBashSandboxApprovalEvent,
  isTaskCreatedEvent,
  isBridgeCallEvent,
  isWorkflowRunAttachedEvent,
  isMuxMessage,
  isHeldInputsChanged,
  isQueuedMessageChanged,
  isGoalBudgetLimitedEvent,
  isPluginHookNoticeEvent,
  isRestoreToInput,
  isRuntimeStatus,
} from "@/common/orpc/types";
import {
  type StreamAbortEvent,
  type StreamAbortReasonSnapshot,
  type StreamDeltaEvent,
  type StreamEndEvent,
  type ToolCallDeltaEvent,
  type ReasoningDeltaEvent,
  type StreamStartEvent,
  type RuntimeStatusEvent,
  type BashSandboxApprovalEvent,
  type BridgeCallEvent,
  type BridgeCallRecord,
  type ParallelSlotWait,
  type ParallelSlotWaitEvent,
  type TaskCreatedEvent,
} from "@/common/types/stream";
import { isBridgeCallId } from "@/common/utils/tools/bridgeCalls";
import { MapStore } from "./MapStore";
import { createDisplayUsage, recomputeUsageCosts } from "@/common/utils/tokens/displayUsage";
import { getCacheHealth, type TurnCacheHealth } from "@/common/utils/tokens/cacheHealth";
import { getAssistantMessageModelUsages } from "@/common/utils/tokens/messageModelUsages";
import { deriveTodoStatus, isTodoListFinished } from "@/common/utils/todoList";
import { getModelStats } from "@/common/utils/tokens/modelStats";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import { computeProvidersConfigFingerprint } from "@/common/utils/providers/configFingerprint";
import { isDurableCompactionBoundaryMarker } from "@/common/utils/messages/compactionBoundary";
import { WorkspaceConsumerManager } from "./WorkspaceConsumerManager";
import type { ChatUsageDisplay } from "@/common/utils/tokens/usageAggregator";
import { addModelUsage, sumUsageHistory } from "@/common/utils/tokens/usageAggregator";
import type { TokenConsumer } from "@/common/types/chatStats";
import { normalizeUsageModelKey } from "@/common/utils/providers/modelEntries";
import type { z } from "zod";
import { isInheritedForkRow, type SessionUsageFileSchema } from "@/common/orpc/schemas/chatStats";
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import {
  applyLiveBashOutputEvent,
  type LiveBashOutputInternal,
  type LiveBashOutputView,
} from "@/browser/utils/messages/liveBashOutputBuffer";
import { readPersistedState, updatePersistedState } from "@/browser/hooks/usePersistedState";
import { isDesktopMode } from "@/browser/hooks/useDesktopTitlebar";
import { getAutoRetryKey } from "@/common/constants/storage";
import { APPROX_CHARS_PER_TOKEN } from "@/constants/streaming";
import { trackStreamCompleted } from "@/common/telemetry";
import { isWorkflowRunEmittingToolName } from "@/common/utils/workflowRunMessages";
import { isProviderConfigFixableError } from "@/common/utils/messages/retryEligibility";
import {
  isAutoRetryStatusEvent,
  type AutoRetryStatus,
} from "@/browser/utils/messages/autoRetryStatus";
import {
  markChatSwitchMilestone,
  markChatSwitchStart,
} from "@/browser/utils/perf/chatSwitchTiming";

/** Stable empty reference returned when a workspace has no assisted hunks; keeps useSyncExternalStore snapshot identity stable. */
const EMPTY_ASSISTED_REVIEW: AssistedReviewHunk[] = [];
const EMPTY_TODOS: TodoItem[] = [];

export function mergeTimelineEvents(
  preferred: TimelineEvent[],
  fallback: TimelineEvent[]
): TimelineEvent[] {
  if (preferred.length === 0) return fallback;
  if (fallback.length === 0) {
    return preferred.every((event, index) => index === 0 || preferred[index - 1].seq > event.seq)
      ? preferred
      : preferred.toSorted((a, b) => b.seq - a.seq);
  }

  // Pages are newest-first, but live events queued while the initial snapshot is built can arrive as
  // one oldest-first batch. Normalize only that uncommon case before taking the linear fast paths.
  const orderedPreferred = preferred.every(
    (event, index) => index === 0 || preferred[index - 1].seq > event.seq
  )
    ? preferred
    : preferred.toSorted((a, b) => b.seq - a.seq);

  const preferredOldest = orderedPreferred[orderedPreferred.length - 1];
  const fallbackNewest = fallback[0];
  if (preferredOldest && fallbackNewest && preferredOldest.seq > fallbackNewest.seq) {
    return [...orderedPreferred, ...fallback];
  }
  const fallbackOldest = fallback[fallback.length - 1];
  const preferredNewest = orderedPreferred[0];
  if (fallbackOldest && preferredNewest && fallbackOldest.seq > preferredNewest.seq) {
    return [...fallback, ...orderedPreferred];
  }

  const preferredIds = new Set(orderedPreferred.map((event) => event.id));
  return [...orderedPreferred, ...fallback.filter((event) => !preferredIds.has(event.id))].toSorted(
    (a, b) => b.seq - a.seq
  );
}

export interface WorkspaceLastUserPromptInfo {
  text: string;
  messageId: string;
}

interface WorkspaceLastUserPromptSnapshot {
  displayed: WorkspaceLastUserPromptInfo | null;
  historyEpoch: number;
  isCaughtUp: boolean;
}

export interface WorkspaceTimelineSnapshot {
  events: TimelineEvent[];
  nextCursor: number | null;
  hasOlder: boolean;
  initialized: boolean;
  loadingOlder: boolean;
  loadError: string | null;
  // A dead subscription needs a retry to recover; a failed page can just be requested again.
  loadErrorKind: "subscription" | "pagination" | null;
}

const EMPTY_TIMELINE_SNAPSHOT: WorkspaceTimelineSnapshot = {
  events: [],
  nextCursor: null,
  hasOlder: false,
  initialized: false,
  loadingOlder: false,
  loadError: null,
  loadErrorKind: null,
};

export type HistoryLoadResult = "loaded" | "exhausted" | "busy" | "unavailable" | "failed";

export interface WorkspaceState {
  name: string; // User-facing workspace name (e.g., "feature-branch")
  messages: DisplayedMessage[];
  queuedMessage: QueuedMessage | null;
  /** Manual queued messages refused at dispatch, kept by the backend until sent or discarded. */
  heldInputs: readonly HeldInput[];
  canInterrupt: boolean;
  isCompacting: boolean;
  isStreamStarting: boolean;
  awaitingUserQuestion: boolean;
  loading: boolean;
  isTranscriptCaughtUp: boolean;
  /**
   * The last replay attempt reported a failed history read. Cached rows stay visible as a
   * provisional view, the mutation barrier stays closed, and the subscription keeps retrying
   * with backoff until a complete replay lands.
   */
  transcriptReplayFailed: boolean;
  isHydratingTranscript: boolean;
  // Cached rows are known to be missing backend content that arrived while this
  // workspace was not subscribed to onChat. Hydration hides them behind the skeleton
  // only when the catch-up is not incremental (see isIncrementalCatchUp).
  isTranscriptStale: boolean;
  /**
   * Hydration is (or is about to be) a since replay: the server verifies every row up to
   * the history cursor, and caught-up replaces the rows after it (the ones that arrived
   * live since the last caught-up, e.g. the prompt and the in-flight reply) with the
   * server's copies. Those change only by growing, or when edited or deleted elsewhere while
   * unsubscribed, which caught-up swaps in one commit. Stale cached rows may therefore stay
   * painted while it catches up; hiding them would also hide the rows after the cursor.
   * A server downgrade to full swaps rows atomically at caught-up; a full replay or a
   * reset clears the cursor, so this goes false and the skeleton returns.
   */
  isIncrementalCatchUp: boolean;
  hasOlderHistory: boolean;
  loadingOlderHistory: boolean;
  muxMessages: MuxMessage[];
  currentModel: string | null;
  currentThinkingLevel: string | null;
  recencyTimestamp: number | null;
  todos: TodoItem[];
  loadedSkills: LoadedSkill[];
  skillLoadErrors: SkillLoadError[];
  agentStatus: { emoji: string; message: string; url?: string } | undefined;
  activeWorkflowRunIds?: string[];
  activeWorkflowRunCount: number;
  activeBashMonitorCount: number;
  activeBashExitWakeCount: number;
  lastAbortReason: StreamAbortReasonSnapshot | null;
  pendingStreamStartTime: number | null;
  // Model used for the pending send (used during "starting" phase)
  pendingStreamModel: string | null;
  // Current pre-stream startup breadcrumb (runtime readiness, tool loading, etc.)
  runtimeStatus: RuntimeStatusEvent | null;
  autoRetryStatus: AutoRetryStatus | null;
  goal?: GoalSnapshot | null;
}

export interface WorkspaceShellStatus {
  loading: boolean;
  isHydratingTranscript: boolean;
  isStreamStarting: boolean;
}

/**
 * Live streaming stats snapshot for the active stream of a workspace.
 *
 * Exposed via {@link useWorkspaceStreamingStats} as a leaf subscription so
 * components that display tokens-per-second / token count (e.g. StreamingBarrier)
 * re-render on each delta WITHOUT cascading through the full WorkspaceState
 * snapshot. Keeping these out of WorkspaceState is what lets the streaming
 * smoothing engine actually run smoothly: otherwise the per-delta TPS read
 * (which uses Date.now()) makes the snapshot unstable on every microtask and
 * forces ChatPane to reconcile faster than the RAF presentation clock can
 * draw.
 */
export interface WorkspaceStreamingStats {
  tokenCount: number;
  /** Tokens-per-second over a trailing window. */
  tps: number;
  /** Approximate characters-per-second the model is producing. Used by the
   *  smoothing engine to target the model's actual emission rate rather than
   *  the legacy fixed BASE rate. */
  charsPerSec: number;
}

/**
 * Subset of WorkspaceState needed for sidebar display.
 * Subscribing to only these fields prevents re-renders when messages update.
 *
 * Note: timingStats/sessionStats are intentionally excluded - they update on every
 * streaming token. Components needing timing should use useWorkspaceStatsSnapshot().
 */
export interface WorkspaceSidebarState {
  canInterrupt: boolean;
  isStarting: boolean;
  awaitingUserQuestion: boolean;
  lastAbortReason: StreamAbortReasonSnapshot | null;
  currentModel: string | null;
  // Requested model for the pending send so the sidebar keeps the same label while
  // the turn transitions from pre-stream "starting" into the live stream.
  pendingStreamModel: string | null;
  recencyTimestamp: number | null;
  loadedSkills: LoadedSkill[];
  skillLoadErrors: SkillLoadError[];
  agentStatus: { emoji: string; message: string; url?: string } | undefined;
  activeWorkflowRunIds?: string[];
  activeWorkflowRunCount: number;
  activeBashMonitorCount: number;
  /** Bash-only background processes whose exit wakes the agent: the waiting dot only. */
  activeBashExitWakeCount: number;
  terminalActiveCount: number;
  terminalSessionCount: number;
  goal?: GoalSnapshot | null;
}

/**
 * Derived state values stored in the derived MapStore.
 * Currently only recency timestamps for workspace sorting.
 */
type DerivedState = Record<string, number>;

/** Stable empty held-input list, so an unchanged empty list keeps its identity across renders. */
const NO_HELD_INPUTS: readonly HeldInput[] = [];

type BashWakeCounts = Pick<
  WorkspaceSidebarState,
  "activeBashMonitorCount" | "activeBashExitWakeCount"
>;

/** The activity's bash wake counts; the backend leaves a zero count out of the snapshot. */
function getActivityBashWakeCounts(
  activity: WorkspaceActivitySnapshot | null | undefined
): BashWakeCounts {
  return {
    activeBashMonitorCount: activity?.activeBashMonitorCount ?? 0,
    activeBashExitWakeCount: activity?.activeBashExitWakeCount ?? 0,
  };
}

function sameBashWakeCounts(a: BashWakeCounts, b: BashWakeCounts): boolean {
  return (
    a.activeBashMonitorCount === b.activeBashMonitorCount &&
    a.activeBashExitWakeCount === b.activeBashExitWakeCount
  );
}

/**
 * Per-attempt context for an onChat subscription. Carries the since-mode anchor the
 * attempt's cursor requested (so caught-up reconciliation only ever sees its own
 * attempt's anchor) plus an abort handle used to force a full resubscribe when a
 * since caught-up arrives without a usable anchor.
 */
interface OnChatAttemptContext {
  abort: () => void;
  /** Signal of the subscription loop that started this attempt. */
  loopSignal: AbortSignal;
  since?: {
    requestedAnchorSequence: number;
    localActiveStreamMessageId: string | undefined;
  };
  /**
   * The transcript refresh request pending when this attempt started. Only a `complete`
   * caught-up from an owned attempt can settle it; a caught-up from an attempt that began
   * before the request was made proves nothing about the rows the request must re-read.
   */
  refreshRequest?: TranscriptRefreshRequest;
}

/**
 * Terminal result of {@link WorkspaceStore.requestTranscriptRefresh}. Exactly one is
 * delivered per request; see the method doc for when each is produced.
 */
export type TranscriptRefreshOutcome =
  | { kind: "refreshed"; candidate: HistoryEditPrecondition }
  | { kind: "target-not-found" }
  | { kind: "failed"; error: string }
  | { kind: "superseded" }
  | { kind: "cancelled" };

interface TranscriptRefreshRequest {
  workspaceId: string;
  /** Range start of the invalidated precondition; the refresh must re-read down to it. */
  throughSequence: number;
  editMessageId: string;
  /** Signal of the onChat loop the request was made under; its exit without a baseline fails the request. */
  loopSignal: AbortSignal;
  settled: boolean;
  /** Identity of the paging pass started by the latest owned caught-up; older passes yield to it. */
  pass: object | null;
  resolve: (outcome: TranscriptRefreshOutcome) => void;
}

const TRANSCRIPT_REFRESH_SUBSCRIPTION_ENDED_ERROR =
  "The transcript subscription ended before the history could be re-read.";
const TRANSCRIPT_REFRESH_PAGE_READ_ERROR = "Older history could not be re-read.";
const TRANSCRIPT_REFRESH_PAGE_BUSY_ERROR = "Older history is still loading; retry the refresh.";

/**
 * Usage metadata extracted from API responses (no tokenization).
 * Updates instantly when usage metadata arrives.
 *
 * For multi-step tool calls, cost and context usage differ:
 * - sessionTotal: Pre-computed sum of all models from session-usage.json
 * - lastRequest: Last completed request (persisted for app restart)
 * - lastContextUsage: Last step's usage for context window display (inputTokens = actual context size)
 */
export interface WorkspaceUsageState {
  /** Pre-computed session total (sum of all models) */
  sessionTotal?: ChatUsageDisplay;
  /** Session usage per canonical model string (source of sessionTotal) */
  sessionByModel?: Record<string, ChatUsageDisplay>;
  /** Last completed request (persisted) */
  lastRequest?: {
    model: string;
    usage: ChatUsageDisplay;
    timestamp: number;
  };
  /** Last message's context usage (last step only, for context window display) */
  lastContextUsage?: ChatUsageDisplay;
  /** Tokens of sessionTotal only (no open sub-agents or live stream); displays use sumSessionTokens. */
  totalTokens: number;
  /** Live context usage during streaming (last step's inputTokens = current context window) */
  liveUsage?: ChatUsageDisplay;
  /** Live cost usage during streaming (cumulative across all steps) */
  liveCostUsage?: ChatUsageDisplay;
  /**
   * Request-pinned metadata identity of the active stream (backend-stamped
   * at stream start). Consumers keying/pricing live Coder usage must prefer
   * it over re-resolving the raw model against a refreshed providers config.
   */
  liveMetadataModel?: string;
  /** Prompt-cache health of the most recent completed assistant turns, newest first. */
  recentTurnCacheHealth?: TurnCacheHealth[];
  /**
   * Usage of sub-agents that still exist. Their spend reaches sessionTotal only when they are
   * removed, so cost displays add this to show what the whole tree has spent so far.
   */
  subagentTotal?: ChatUsageDisplay;
  subagentByModel?: Record<string, ChatUsageDisplay>;
  /** Open sub-agent workspaces counted in subagentTotal. */
  subagentCount?: number;
}

/** trailing: another refresh was asked for while this fetch ran. */
interface SubagentUsageFetch {
  trailing: boolean;
}

type SubagentUsageByChild = Awaited<
  ReturnType<RouterClient<AppRouter>["workspace"]["getSubagentUsage"]>
>;

type ActivitySubscriptionEvent =
  Awaited<
    ReturnType<RouterClient<AppRouter>["workspace"]["activity"]["subscribe"]>
  > extends AsyncIterable<infer TEvent>
    ? TEvent
    : never;

function sumSubtreesNotRolledUp(
  children: SubagentUsageByChild["children"],
  rolledUpFrom: Readonly<Record<string, unknown>>
): { byModel: Record<string, ChatUsageDisplay>; count: number } {
  const byModel: Record<string, ChatUsageDisplay> = {};
  let count = 0;
  for (const [childId, subtree] of Object.entries(children)) {
    if (rolledUpFrom[childId]) continue;
    count += subtree.workspaceCount;
    for (const [model, usage] of Object.entries(subtree.byModel)) {
      addModelUsage(byModel, model, usage);
    }
  }
  return { byModel, count };
}

/**
 * A child already in the ledger's rolledUpFrom is dropped here, on every read, not when the
 * projection arrives: the projection and the ledger are separate fetches, and a removal can
 * roll the child up between them (or a delta can add it later), which would count it twice.
 */
function getSubagentUsageFields(
  data: SubagentUsageByChild | undefined,
  ledger: { rolledUpFrom?: Readonly<Record<string, unknown>> } | undefined
): Pick<WorkspaceUsageState, "subagentTotal" | "subagentByModel" | "subagentCount"> {
  const { byModel, count } = sumSubtreesNotRolledUp(
    data?.children ?? {},
    ledger?.rolledUpFrom ?? {}
  );
  const models = Object.values(byModel);
  if (models.length === 0) {
    return {};
  }
  return { subagentByModel: byModel, subagentTotal: sumUsageHistory(models), subagentCount: count };
}

/**
 * Prompt-cache health of the newest completed assistant turns, newest first.
 *
 * A turn sums every usage the session ledger charges for its message (its own usage plus
 * model-backed tool and refused-attempt usage), so a turn's rewrite cost matches its share
 * of the session cost.
 */
function getRecentTurnCacheHealth(
  messages: readonly MuxMessage[],
  forkedAt: number | undefined
): TurnCacheHealth[] {
  const turns: TurnCacheHealth[] = [];
  for (let i = messages.length - 1; i >= 0 && turns.length < RECENT_TURN_CACHE_HEALTH_LIMIT; i--) {
    const turn = getTurnCacheHealth(messages[i], forkedAt);
    if (turn) turns.push(turn);
  }
  return turns;
}

/** One message's turn row, or undefined when the message is not a priced own turn. */
function getTurnCacheHealth(
  msg: MuxMessage,
  forkedAt: number | undefined
): TurnCacheHealth | undefined {
  const metadata = msg.metadata;
  // Compaction summaries keep `usage` but CompactionHandler strips their
  // providerMetadata (cache-write counts included), so their cache health is unknown.
  if (msg.role !== "assistant" || metadata === undefined || metadata.compacted) return undefined;
  // Rows a fork copied from its parent are not the fork's own turns.
  if (isInheritedForkRow(metadata.timestamp, forkedAt)) return undefined;
  // Priced exactly as SessionUsageService's history rebuild: neither the current
  // model nor the live provider mapping, only the record-time model identity.
  const turnUsages = getAssistantMessageModelUsages(metadata);
  if (turnUsages.length === 0) return undefined;
  return { messageId: msg.id, timestamp: metadata.timestamp, ...getCacheHealth(turnUsages) };
}

/** Turns shown in the Costs tab's prompt-cache table; bounds work per usage bump. */
const RECENT_TURN_CACHE_HEALTH_LIMIT = 10;

/**
 * Consumer breakdown requiring tokenization (lazy calculation).
 * Updates after async Web Worker calculation completes.
 */
export interface WorkspaceConsumersState {
  consumers: TokenConsumer[];
  tokenizerName: string;
  totalTokens: number; // Total from tokenization (may differ from usage totalTokens)
  isCalculating: boolean;
  topFilePaths?: Array<{ path: string; tokens: number }>; // Top 10 files aggregated across all file tools
}

export interface WorkflowToolLiveRunState {
  runId: string;
  run?: WorkflowRunRecord;
}

/** A bash call that waits for the user to let it run once outside the sandbox. */
export type BashSandboxApprovalView = Pick<
  BashSandboxApprovalEvent,
  "workspaceId" | "toolCallId" | "script" | "reason" | "timestamp"
>;

interface WorkspaceChatTransientState {
  /** The current attempt delivered its caught-up: live events now flow to the aggregator. */
  caughtUp: boolean;
  /**
   * The current attempt's caught-up closed a complete full/since history replay, so the
   * aggregator rows are a verified copy of backend history. Only this opens the transcript
   * mutation barrier; a live caught-up (no history read) never does.
   */
  historyVerified: boolean;
  /** The last caught-up closed a failed history replay; cleared by the next complete one. */
  replayFailed: boolean;
  isHydratingTranscript: boolean;
  /** Aggregator rows are missing transcript content that landed while unsubscribed from onChat. */
  cachedTranscriptStale: boolean;
  /** The current attempt's onChat iterator is established, so chat events cover activity changes. */
  onChatIteratorOpen: boolean;
  /** A full replay is rebuilding the transcript; rows applied before caught-up are partial. */
  fullReplayInFlight: boolean;
  /** The stale-skeleton deadline elapsed for this hydration cycle: paint cached rows anyway. */
  staleSkeletonExpired: boolean;
  historicalMessages: MuxMessage[];
  pendingStreamEvents: WorkspaceChatMessage[];
  replayingHistory: boolean;
  queuedMessage: QueuedMessage | null;
  heldInputs: readonly HeldInput[];
  liveBashOutput: Map<string, LiveBashOutputInternal>;
  /** Bash calls that wait for the user to let them run outside the sandbox, by toolCallId. */
  sandboxApprovals: Map<string, BashSandboxApprovalView>;
  liveTaskIds: Map<string, string[]>;
  /** Task calls that wait for a parallel slot, by toolCallId: their latest place in line. */
  parallelSlotWaits: Map<string, ParallelSlotWait>;
  liveWorkflowRuns: Map<string, WorkflowToolLiveRunState>;
  autoRetryStatus: AutoRetryStatus | null;
}

interface HistoryPaginationCursor {
  beforeHistorySequence: number;
  beforeMessageId?: string | null;
}

interface WorkspaceHistoryPaginationState {
  nextCursor: HistoryPaginationCursor | null;
  hasOlder: boolean;
  loading: boolean;
}

function areHistoryPaginationCursorsEqual(
  a: HistoryPaginationCursor | null,
  b: HistoryPaginationCursor | null
): boolean {
  if (a === b) {
    return true;
  }

  if (!a || !b) {
    return false;
  }

  return (
    a.beforeHistorySequence === b.beforeHistorySequence &&
    (a.beforeMessageId ?? null) === (b.beforeMessageId ?? null)
  );
}

/**
 * The onChat replay mode the next subscription attempt requests. Shared by the subscription
 * and the WorkspaceState selector so they can never disagree about whether catch-up is a
 * since replay.
 */
function getOnChatReplayMode(aggregator: StreamingMessageAggregator): OnChatMode | undefined {
  const cursor = aggregator.getOnChatCursor();
  if (!cursor?.history) return undefined;
  return { type: "since", cursor: { history: cursor.history, stream: cursor.stream } };
}

function createInitialHistoryPaginationState(): WorkspaceHistoryPaginationState {
  return {
    nextCursor: null,
    hasOlder: false,
    loading: false,
  };
}

function getBufferedActiveStreamStart(
  events: WorkspaceChatMessage[]
): Pick<StreamStartEvent, "model" | "thinkingLevel"> | null {
  let activeStreamStart: StreamStartEvent | null = null;

  for (const event of events) {
    if (!("type" in event)) {
      continue;
    }

    if (event.type === "stream-start") {
      activeStreamStart = event;
      continue;
    }

    if (
      activeStreamStart !== null &&
      (event.type === "stream-end" ||
        event.type === "stream-abort" ||
        event.type === "stream-error") &&
      event.messageId === activeStreamStart.messageId
    ) {
      activeStreamStart = null;
    }
  }

  if (!activeStreamStart) {
    return null;
  }

  return {
    model: activeStreamStart.model,
    thinkingLevel: activeStreamStart.thinkingLevel,
  };
}

/**
 * The stream identity a workspace shows. The live aggregator is trusted once it is active and
 * caught up; before that, a buffered replayed stream-start, then the activity snapshot.
 */
function resolveWorkspaceStreamIdentity(input: {
  aggregator: StreamingMessageAggregator;
  useAggregatorState: boolean;
  hasInterruptibleActiveStream: boolean;
  bufferedActiveStreamStart: Pick<StreamStartEvent, "model" | "thinkingLevel"> | null;
  activity: WorkspaceActivitySnapshot | undefined;
}): Pick<WorkspaceState, "canInterrupt" | "currentModel" | "currentThinkingLevel"> {
  const {
    aggregator,
    useAggregatorState,
    hasInterruptibleActiveStream,
    bufferedActiveStreamStart,
    activity,
  } = input;
  const canInterrupt = useAggregatorState
    ? hasInterruptibleActiveStream
    : bufferedActiveStreamStart !== null
      ? true
      : (activity?.streaming ?? hasInterruptibleActiveStream);
  const currentModel = useAggregatorState
    ? (aggregator.getCurrentModel() ?? null)
    : (bufferedActiveStreamStart?.model ??
      activity?.lastModel ??
      aggregator.getCurrentModel() ??
      null);
  const currentThinkingLevel = useAggregatorState
    ? (aggregator.getCurrentThinkingLevel() ?? null)
    : (bufferedActiveStreamStart?.thinkingLevel ??
      activity?.lastThinkingLevel ??
      aggregator.getCurrentThinkingLevel() ??
      null);
  return { canInterrupt, currentModel, currentThinkingLevel };
}

/** The newer of the aggregator's and the activity snapshot's recency, when either has one. */
function mergeRecencyTimestamp(
  aggregatorRecency: number | null,
  activityRecency: number | undefined
): number | null {
  return aggregatorRecency === null
    ? (activityRecency ?? null)
    : Math.max(aggregatorRecency, activityRecency ?? aggregatorRecency);
}

/** Transcript hydration flags of an onChat replay (skeleton, stale cached rows, since catch-up). */
function resolveTranscriptHydrationState(input: {
  aggregator: StreamingMessageAggregator;
  transient: WorkspaceChatTransientState;
  isActiveWorkspace: boolean;
  hasRunningInitMessage: boolean;
  displayedMessages: DisplayedMessage[];
}): Pick<WorkspaceState, "isHydratingTranscript" | "isTranscriptStale" | "isIncrementalCatchUp"> {
  const { aggregator, transient, isActiveWorkspace, hasRunningInitMessage, displayedMessages } =
    input;
  // Only actively running init output should bypass transcript hydration. Completed init
  // rows are still replayed, but they should not suppress the normal catch-up placeholder
  // for stale cached transcript content on reconnect.
  const isHydratingTranscript =
    isActiveWorkspace &&
    transient.isHydratingTranscript &&
    !transient.caughtUp &&
    !hasRunningInitMessage;
  // Only painted rows can be stale; an empty transcript hydrates through the skeleton
  // regardless. A full replay rebuilds the transcript from scratch, so the one row it
  // can apply before caught-up (the replayed init card bypasses buffering) is partial
  // too, whereas a since replay's cached init-only transcript is trustworthy.
  const displayedOnlyReplayedInitCards =
    transient.fullReplayInFlight &&
    displayedMessages.every((message) => message.type === "workspace-init");
  const isTranscriptStale =
    isHydratingTranscript &&
    displayedMessages.length > 0 &&
    !transient.staleSkeletonExpired &&
    (transient.cachedTranscriptStale || displayedOnlyReplayedInitCards);
  const isIncrementalCatchUp =
    isHydratingTranscript &&
    !transient.fullReplayInFlight &&
    getOnChatReplayMode(aggregator)?.type === "since";
  return { isHydratingTranscript, isTranscriptStale, isIncrementalCatchUp };
}

/**
 * Message whose content the buffered stream replay rebuilds: the server replays stream-start
 * (replay: true) and then the parts after the stream cursor, or every part when it applied no
 * cursor. A replayed history row for the same message must not seed that rebuild.
 */
function getBufferedReplayedStreamMessageId(events: WorkspaceChatMessage[]): string | undefined {
  let messageId: string | undefined;
  for (const event of events) {
    if ("type" in event && event.type === "stream-start" && event.replay === true) {
      messageId = event.messageId;
    }
  }
  return messageId;
}

// Same resilience rationale as the chat view's decoration deadline: a subscribe attempt
// that never resolves (hung backend) must not hide a readable cached conversation behind
// the skeleton forever. A since replay normally lands well within a second, so this only
// matters when it never does; past the bound the pane falls back to the pre-existing
// cached-rows-plus-dock-shimmer catch-up UI.
const STALE_TRANSCRIPT_SKELETON_TIMEOUT_MS = 10_000;

// One getSubagentUsage fetch runs per workspace at a time, so one that never settles (a stalled
// backend read) would hold back every later refresh: past this deadline it fails and the
// trailing fetch runs. A projection read normally takes milliseconds.
const SUBAGENT_USAGE_FETCH_TIMEOUT_MS = 30_000;

export interface WorkspaceStoreOptions {
  staleTranscriptSkeletonTimeoutMs?: number;
  subagentUsageFetchTimeoutMs?: number;
}

function createInitialChatTransientState(): WorkspaceChatTransientState {
  return {
    caughtUp: false,
    historyVerified: false,
    replayFailed: false,
    isHydratingTranscript: false,
    cachedTranscriptStale: false,
    onChatIteratorOpen: false,
    fullReplayInFlight: false,
    staleSkeletonExpired: false,
    historicalMessages: [],
    pendingStreamEvents: [],
    replayingHistory: false,
    queuedMessage: null,
    heldInputs: NO_HELD_INPUTS,
    liveBashOutput: new Map(),
    sandboxApprovals: new Map(),
    liveTaskIds: new Map(),
    parallelSlotWaits: new Map(),
    liveWorkflowRuns: new Map(),
    autoRetryStatus: null,
  };
}

/** Drops the live state of tool calls the transcript no longer shows. */
function deleteInactiveToolCalls(liveState: Map<string, unknown>, activeToolCallIds: Set<string>) {
  for (const toolCallId of Array.from(liveState.keys())) {
    if (!activeToolCallIds.has(toolCallId)) liveState.delete(toolCallId);
  }
}

/**
 * Bash-only: loads the side-log records a replay sent before its caught-up
 * (AgentSession.replayBridgeCalls) ahead of the rows, so the rows' derived state (todos, review
 * pins) sees the calls their bash parts made. The records of rows a full replay dropped go at
 * the caught-up (pruneBridgeCalls). Returns the buffered stream events, which the records are not.
 */
function loadReplayedBridgeCalls(
  aggregator: StreamingMessageAggregator,
  pendingEvents: readonly WorkspaceChatMessage[]
): WorkspaceChatMessage[] {
  const records: BridgeCallRecord[] = [];
  const streamEvents: WorkspaceChatMessage[] = [];
  for (const event of pendingEvents) {
    if (isBridgeCallEvent(event) && event.replay === true) records.push(event.call);
    else streamEvents.push(event);
  }
  aggregator.loadBridgeCalls(records);
  return streamEvents;
}

/** Clears the live tool-call UI that a caught-up makes stale. */
function clearStaleLiveToolState(
  transient: WorkspaceChatTransientState,
  replay: { replacesHistory: boolean; streamGone: boolean }
): void {
  // Live tool-call UI is tied to the active stream context; clear it when replay
  // replaces history, reports no active stream, or reports a different stream ID.
  if (replay.replacesHistory || replay.streamGone) {
    transient.liveBashOutput.clear();
    transient.liveWorkflowRuns.clear();
    transient.liveTaskIds.clear();
  }
  // Every replay re-sends the approvals still pending and the task calls still waiting for a
  // parallel slot, buffered until after this reset, so a card answered or a call that stopped
  // waiting while disconnected cannot linger.
  transient.sandboxApprovals.clear();
  transient.parallelSlotWaits.clear();
}

/**
 * The error oRPC (and the server's own onChat validation, #4868) raises when a yielded chat
 * event fails the output schema. The client receives only its code and message: oRPC does not
 * serialize the error's `cause`, so the schema issues stay on the server (#5082).
 */
function isIteratorValidationFailed(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "ASYNC_ITERATOR_OBJECT_VALIDATION_FAILED"
  );
}

const EMPTY_ACTIVE_WORKFLOW_RUN_IDS: string[] = [];

function areStringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): boolean {
  const leftValues = left ?? EMPTY_ACTIVE_WORKFLOW_RUN_IDS;
  const rightValues = right ?? EMPTY_ACTIVE_WORKFLOW_RUN_IDS;
  return (
    leftValues === rightValues ||
    (leftValues.length === rightValues.length &&
      leftValues.every((value, index) => value === rightValues[index]))
  );
}

function areAgentStatusesEqual(
  a: { emoji: string; message: string; url?: string } | undefined | null,
  b: { emoji: string; message: string; url?: string } | undefined | null
): boolean {
  if (a === b) {
    return true;
  }

  if (!a || !b) {
    return false;
  }

  return a.emoji === b.emoji && a.message === b.message && (a.url ?? null) === (b.url ?? null);
}

/**
 * Compares the goal fields whose change re-renders the workspace on an activity snapshot.
 * startedAtMs and completionSummary are not compared: a change to only those fields does
 * not re-render, as before this comparison moved out of applyWorkspaceActivitySnapshot.
 * A missing goal (null or undefined) equals only another missing goal.
 */
export function areActivityGoalsEqual(
  a: GoalSnapshot | null | undefined,
  b: GoalSnapshot | null | undefined
): boolean {
  if (a == null || b == null) {
    return a == null && b == null;
  }

  return (
    a.goalId === b.goalId &&
    a.status === b.status &&
    a.objective === b.objective &&
    a.costCents === b.costCents &&
    a.turnsUsed === b.turnsUsed &&
    a.budgetCents === b.budgetCents &&
    a.turnCap === b.turnCap &&
    a.pendingPersistence === b.pendingPersistence
  );
}

/** The plain values the UI shows from a snapshot; a missing count or flag equals its default. */
function getDisplayedActivityValues(activity: Partial<WorkspaceActivitySnapshot>) {
  const { activeWorkflowRunCount = 0, awaitingUserQuestion = false } = activity;
  return [
    activity.lastModel,
    activity.lastThinkingLevel,
    activity.hasTodos,
    activeWorkflowRunCount,
    awaitingUserQuestion,
  ];
}

/** Whether two snapshots show differently, apart from streaming and recency. */
function hasDisplayedActivityChange(
  previous: WorkspaceActivitySnapshot | null,
  next: WorkspaceActivitySnapshot | null
): boolean {
  const before: Partial<WorkspaceActivitySnapshot> = previous ?? {};
  const after: Partial<WorkspaceActivitySnapshot> = next ?? {};
  const afterValues = getDisplayedActivityValues(after);
  return (
    getDisplayedActivityValues(before).some((value, index) => value !== afterValues[index]) ||
    !areStringArraysEqual(before.activeWorkflowRunIds, after.activeWorkflowRunIds) ||
    !sameBashWakeCounts(getActivityBashWakeCounts(previous), getActivityBashWakeCounts(next)) ||
    !areAgentStatusesEqual(before.displayStatus, after.displayStatus) ||
    !areAgentStatusesEqual(before.todoStatus, after.todoStatus) ||
    !areActivityGoalsEqual(before.goal, after.goal)
  );
}

function getMaxHistorySequence(messages: MuxMessage[]): number | undefined {
  let max: number | undefined;
  for (const message of messages) {
    const seq = message.metadata?.historySequence;
    if (typeof seq !== "number") {
      continue;
    }
    if (max === undefined || seq > max) {
      max = seq;
    }
  }
  return max;
}

/**
 * Detect costs-included usage entries.
 * `createDisplayUsage` sets `costsIncluded: true` when
 * `providerMetadata.mux.costsIncluded` is true. These entries should
 * not be repriced when model mappings change because the route
 * already billed them.
 */
function isCostsIncludedEntry(
  usage: ChatUsageDisplay,
  runtimeModelId: string,
  providersConfig: ProvidersConfigMap
): boolean {
  if (usage.costsIncluded === true) {
    return true;
  }

  // Unknown-cost rows are not costs-included by definition; they indicate
  // missing pricing metadata and should be eligible for repricing when a
  // mapping is later configured.
  if (usage.hasUnknownCosts === true) {
    return false;
  }

  // Backward-compatibility: older session-usage.json entries may have been
  // costs-included with all costs explicitly zeroed before the costsIncluded
  // marker was persisted. Treat those all-zero entries as costs-included so
  // repricing doesn't inflate historical costs-included totals after upgrade.
  //
  // Guardrail: only apply this legacy heuristic for models that have non-zero
  // billable pricing in model stats. Use the resolved metadata model so mapped
  // custom IDs (e.g. ollama:custom -> anthropic:claude-*) are classified by the
  // effective pricing model, not the raw runtime string.
  const metadataModel = resolveModelForMetadata(runtimeModelId, providersConfig);
  const stats = getModelStats(metadataModel);
  const hasBillableRates =
    (stats?.input_cost_per_token ?? 0) > 0 ||
    (stats?.output_cost_per_token ?? 0) > 0 ||
    (stats?.cache_creation_input_token_cost ?? 0) > 0 ||
    (stats?.cache_read_input_token_cost ?? 0) > 0;
  if (!hasBillableRates) {
    return false;
  }

  const components = ["input", "cached", "cacheCreate", "output", "reasoning"] as const;
  let hasTokens = false;
  for (const key of components) {
    const component = usage[key];
    if (component.tokens > 0) {
      hasTokens = true;
    }
    if (component.cost_usd !== 0) {
      return false;
    }
  }

  return hasTokens;
}

function repriceUsageByModel(
  byModel: Record<string, ChatUsageDisplay>,
  config: ProvidersConfigMap
): void {
  for (const [model, entry] of Object.entries(byModel)) {
    if (!model.includes(":") || isCostsIncludedEntry(entry, model, config)) continue;
    const resolved = resolveModelForMetadata(model, config);
    // `byModel` is a session-long aggregate, so tiered models cannot be safely repriced from
    // the summed token totals alone. recomputeUsageCosts() keeps their recorded costs.
    byModel[model] = recomputeUsageCosts(entry, resolved, { aggregatedUsage: true });
  }
}

/** The projection has no fingerprint to compare, so it is repriced on every apply. */
function repriceSubagentUsage(data: SubagentUsageByChild, config: ProvidersConfigMap): void {
  for (const subtree of Object.values(data.children)) {
    repriceUsageByModel(subtree.byModel, config);
  }
}

/**
 * Recompute cost aggregates for a single session-usage entry so session totals
 * and last-request costs reflect the current model mapping.
 *
 * Skips non-model aggregate buckets (e.g. "historical" from legacy compaction
 * summaries) and costs-included entries (requests where cost_usd
 * was explicitly zeroed).
 */
function repriceSessionUsage(
  usage: z.infer<typeof SessionUsageFileSchema>,
  config: ProvidersConfigMap,
  providersConfigFingerprint: number
): void {
  if (usage.tokenStatsCache?.providersConfigVersion !== providersConfigFingerprint) {
    usage.tokenStatsCache = undefined;
  }
  repriceUsageByModel(usage.byModel, config);
  if (
    usage.lastRequest &&
    !isCostsIncludedEntry(usage.lastRequest.usage, usage.lastRequest.model, config)
  ) {
    const resolved = resolveModelForMetadata(usage.lastRequest.model, config);
    usage.lastRequest.usage = recomputeUsageCosts(usage.lastRequest.usage, resolved);
  }
}

/**
 * Sidebar status precedence, split into four tiers so each signal
 * wins exactly when it should. Active and inactive workspaces draw
 * from different sources but resolve through the same priority.
 *
 *   1. displayStatus (inactive only): system-driven transient status
 *      from disk, e.g. "Compacting idle workspace…". Always wins.
 *   2. liveTodoStatus (active only): the agent's most recent
 *      `todo_write`, processed synchronously by the aggregator.
 *      Beats the aggregator's persisted status_set value because
 *      todo_write is the freshest explicit signal; beats persisted
 *      todoStatus because the live aggregator state is ahead of
 *      the async setTodoStatus + activity-emit round-trip.
 *   3. fallbackAgentStatus (active only): aggregator.getAgentStatus()
 *      — a blend of heartbeat / idle-compaction / background-turn
 *      `displayStatus` events (genuinely transient) and the agent's
 *      own `status_set` tool result (a pinned high-level intent).
 *      Wins over persisted todoStatus so an AI-generated summary
 *      doesn't mask an explicit system or agent-set message.
 *   4. persistedTodoStatus: activity.todoStatus from disk. Either
 *      a stale todo derivation or an AgentStatusService AI summary —
 *      both writers target the same slot, last write wins. The
 *      lowest tier so a newer in-memory signal always preempts.
 *      For inactive workspaces, `hasTodos === false` blocks the
 *      legacy aggregator-derive fallback so a freshly cleared todo
 *      list doesn't briefly resurrect the stale derivation.
 */
export function resolveSidebarAgentStatus(input: {
  /** Active (live onChat) and caught up: the aggregator is authoritative. */
  useAggregatorState: boolean;
  activity: WorkspaceActivitySnapshot | undefined;
  todos: readonly TodoItem[];
  aggregatorAgentStatus: WorkspaceState["agentStatus"];
}): WorkspaceState["agentStatus"] {
  const { useAggregatorState, activity, todos } = input;
  const displayStatus = useAggregatorState ? undefined : (activity?.displayStatus ?? undefined);
  const liveTodoStatus = useAggregatorState ? deriveTodoStatus(todos) : undefined;
  const fallbackAgentStatus = useAggregatorState ? input.aggregatorAgentStatus : undefined;
  const persistedTodoStatus = useAggregatorState
    ? (activity?.todoStatus ?? undefined)
    : (activity?.todoStatus ??
      (activity?.hasTodos === false ? undefined : deriveTodoStatus(todos)));
  return displayStatus ?? liveTodoStatus ?? fallbackAgentStatus ?? persistedTodoStatus;
}

/**
 * Context usage of the newest assistant message in the current compaction epoch, for the
 * context indicator. Pre-boundary messages carry stale contextUsage from before compaction;
 * including them inflates the usage indicator and triggers premature auto-compaction.
 */
export function findLastContextUsage(
  messages: readonly MuxMessage[],
  currentModel: string | undefined,
  resolveMetadataModel: (model: string) => string
): ChatUsageDisplay | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isDurableCompactionBoundaryMarker(msg)) {
      // Idle/manual compaction boundary messages can include a post-compaction
      // context estimate. Read it before breaking so context usage does not
      // disappear when switching back to a compacted workspace.
      const rawUsage = msg.metadata?.contextUsage;
      if (rawUsage && msg.role === "assistant") {
        const msgModel = msg.metadata?.model ?? currentModel ?? "unknown";
        return createDisplayUsage(rawUsage, msgModel, undefined);
      }
      break;
    }
    if (msg.role === "assistant") {
      if (msg.metadata?.compacted) continue;
      const rawUsage = msg.metadata?.contextUsage;
      const providerMeta = msg.metadata?.contextProviderMetadata ?? msg.metadata?.providerMetadata;
      if (rawUsage) {
        const msgModel = msg.metadata?.model ?? currentModel ?? "unknown";
        return createDisplayUsage(rawUsage, msgModel, providerMeta, resolveMetadataModel(msgModel));
      }
    }
  }
  return undefined;
}

/**
 * onChat subscribe input. A boolean auto-retry setting left in localStorage by older builds
 * is forwarded once as `legacyAutoRetryEnabled` (the caller drops it after the subscribe
 * succeeds); any other stored value is malformed and is dropped here.
 */
export function buildOnChatInput(
  workspaceId: string,
  mode: OnChatMode | undefined
): {
  input: {
    workspaceId: string;
    mode: OnChatMode | undefined;
    legacyAutoRetryEnabled?: boolean;
    batchReplay: true;
    replayWindow: true;
  };
  legacyAutoRetryEnabled: boolean | undefined;
} {
  const autoRetryKey = getAutoRetryKey(workspaceId);
  const legacyRaw = readPersistedState<unknown>(autoRetryKey, undefined);
  const legacyAutoRetryEnabled = typeof legacyRaw === "boolean" ? legacyRaw : undefined;
  if (legacyRaw !== undefined && legacyAutoRetryEnabled === undefined)
    updatePersistedState<boolean | undefined>(autoRetryKey, undefined);
  // batchReplay: this store unpacks `message-batch` replay events (#4868).
  // replayWindow: a full replay sends only the newest rows of the active epoch; older rows
  // load through loadOlderHistory (#4961).
  const input =
    legacyAutoRetryEnabled === undefined
      ? { workspaceId, mode, batchReplay: true as const, replayWindow: true as const }
      : {
          workspaceId,
          mode,
          legacyAutoRetryEnabled,
          batchReplay: true as const,
          replayWindow: true as const,
        };
  return { input, legacyAutoRetryEnabled };
}

interface SpeechSink {
  text(delta: string): void;
  flush(): void;
  interrupt(): void;
}

interface SpeechSubscription {
  workspaceId: string;
  sink: SpeechSink;
  interruptedId?: string;
}

function interruptsSpeech(event: WorkspaceChatMessage): boolean {
  if (isMuxMessage(event)) return event.role === "user" && !event.metadata?.synthetic;
  if (isStreamLifecycle(event)) return event.phase === "interrupted" || event.phase === "failed";
  return isStreamAbort(event) || isStreamError(event);
}

function speechPart(
  event: WorkspaceChatMessage,
  workspaceId: string,
  messageId: string | undefined
) {
  if (
    event.type !== "stream-delta" &&
    event.type !== "tool-call-start" &&
    event.type !== "stream-end" &&
    event.type !== "stream-rewind"
  )
    return;
  if (event.workspaceId !== workspaceId || event.messageId !== messageId) return;
  return event;
}

function speakActivePart(
  speech: SpeechSubscription,
  event: WorkspaceChatMessage,
  aggregator: StreamingMessageAggregator
): void {
  const part = speechPart(event, speech.workspaceId, aggregator.getActiveStreamMessageId());
  if (
    !part ||
    part.messageId === speech.interruptedId ||
    aggregator.isCompacting() ||
    aggregator.hasInterruptingStream()
  )
    return;
  if (part.type === "stream-rewind") speech.sink.interrupt();
  else if (part.type === "stream-delta") speech.sink.text(part.delta);
  else speech.sink.flush();
}

/**
 * External store for workspace aggregators and streaming state.
 *
 * This store lives outside React's lifecycle and manages all workspace
 * message aggregation and IPC subscriptions. Components subscribe to
 * specific workspaces via useSyncExternalStore, ensuring only relevant
 * components re-render when workspace state changes.
 */
function getStreamingMessageKey(workspaceId: string, messageId: string): string {
  return workspaceId + "\0" + messageId;
}

export class WorkspaceStore {
  // Per-workspace state (lazy computed on get)
  private states = new MapStore<string, WorkspaceState>();

  // Stable subset for WorkspaceShell so message deltas do not re-render shell chrome.
  private workspaceShellStatusCache = new Map<string, WorkspaceShellStatus>();

  // Derived aggregate state (computed from multiple workspaces)
  private derived = new MapStore<string, DerivedState>();

  // The footer's last-prompt projection changes only on transcript/history mutations, not deltas.
  private lastUserPromptStore = new MapStore<string, WorkspaceLastUserPromptSnapshot>();

  // Usage and consumer stores (two-store approach for CostsTab optimization)
  private usageStore = new MapStore<string, WorkspaceUsageState>();
  private client: RouterClient<AppRouter> | null = null;
  private clientChangeController = new AbortController();
  private providersConfig: ProvidersConfigMap | null = null;
  /** Stable fingerprint for cache freshness checks across reconnects/app restarts.
   * `null` until the first successful config fetch — prevents hydrating stale caches
   * and blocks tokenization until we know the real configuration. */
  private providersConfigFingerprint: number | null = null;
  /** Monotonic request counter for serializing provider config refreshes (latest wins). */
  private providersConfigVersion = 0;
  /** Version of the last successfully applied provider config (prevents stale overwrites). */
  private providersConfigAppliedVersion = 0;
  /** Consecutive provider-config subscription/refresh failures (used for exponential backoff). */
  private providersConfigFailureStreak = 0;
  // Workspaces that need a clean history replay once a new iterator is established.
  // We keep the existing UI visible until the replay can actually start.
  private pendingReplayReset = new Set<string>();
  // Last usage snapshot captured right before full replay clears the aggregator.
  // Used as a temporary fallback so context/cost indicators don't flash empty
  // during reconnect until replayed usage catches up.
  private preReplayUsageSnapshot = new Map<string, WorkspaceUsageState>();
  private consumersStore = new MapStore<string, WorkspaceConsumersState>();

  // Manager for consumer calculations (debouncing, caching, lazy loading)
  // Architecture: WorkspaceStore orchestrates (decides when), manager executes (performs calculations)
  // Dual-cache: consumersStore (MapStore) handles subscriptions, manager owns data cache
  private readonly consumerManager: WorkspaceConsumerManager;

  // Supporting data structures
  private aggregators = new Map<string, StreamingMessageAggregator>();
  // Live onChat loops cover only the registered active workspace and mounted side chats.
  // Membership is the "has a live subscription" check. The controller's signal is the loop
  // signal, so a refresh request can bind to the loop it was made under.
  private onChatControllers = new Map<string, AbortController>();

  // Workspace selected in the UI (set from WorkspaceContext routing state).
  private activeWorkspaceId: string | null = null;
  private speech?: SpeechSubscription;

  private toolCardsPreloadScheduled = false;
  // Split tabsets can show several side chats at once. Count their mounted owners so closing
  // one pane never unsubscribes another, without keeping hidden background chats subscribed.
  private pinnedWorkspaces = new Map<string, { count: number }>();

  // Workspaces whose first onChat replay since activation has not settled yet (#4662).
  // Kept outside chatTransientState because full-replay resets replace transient objects.
  private chatReplayPendingWorkspaces = new Set<string>();
  // The in-flight onChat attempt per workspace (set in subscribe, cleared when the attempt finishes).
  private currentOnChatAttempts = new Map<string, OnChatAttemptContext>();
  // At most one pending transcript refresh request per workspace (see requestTranscriptRefresh).
  private transcriptRefreshRequests = new Map<string, TranscriptRefreshRequest>();

  // Lightweight activity snapshots from workspace.activity.list/subscribe.
  private workspaceActivity = new Map<string, WorkspaceActivitySnapshot>();
  private readonly staleSkeletonTimeoutMs: number;
  private readonly subagentUsageFetchTimeoutMs: number;
  // Per-workspace bound on the stale-cache skeleton for the current subscribe attempt.
  private staleSkeletonDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
  // Recency timestamp observed when a workspace transitions into streaming=true.
  // Used to distinguish true stream completion (recency bumps on stream-end) from
  // abort/error transitions (streaming=false without recency advance).
  private activityStreamingStartRecency = new Map<string, number>();
  private activityAbortController: AbortController | null = null;
  private activityAuthoritative = false;
  // Workspace ids that received a live subscription delta while a bootstrap-retry
  // list() read was in flight (null while no retry read is pending). Those deltas
  // are newer than the pending list response, which must not overwrite or clear
  // them (see retryActivityBootstrapList).
  private activityDeltaTouchesDuringRetry: Set<string> | null = null;
  private activityAuthoritativeListeners = new Set<() => void>();
  // Workspaces whose persisted session usage fetch has settled (success or
  // failure). Distinguishes "usage unknown" from "no usage" for the same
  // first-paint barrier (CompactionWarning derives from usage).
  //
  // Deliberately LATCHED per session: revisiting a workspace re-fetches usage
  // (setActiveWorkspaceId), but the barrier keeps revealing with last-known
  // usage rather than waiting for the refresh. Resetting this per refresh
  // would flip useChatViewDataReady false on every workspace switch and
  // unmount/remount the whole composer decoration lane (a guaranteed flash)
  // to guard against a rare one (usage changed while inactive AND crossed the
  // compaction threshold — a genuine live state change, allowed to move UI
  // like any other live event). The barrier's contract is "never paint
  // unknown as absent", not "freeze data that legitimately updates".
  private sessionUsageKnown = new Set<string>();

  private activeGoalCount = 0;
  private activeGoalCountStore = new MapStore<string, void>();

  // Per-workspace terminal activity aggregates (from terminal.activity.subscribe).
  private workspaceTerminalActivity = new Map<
    string,
    { activeCount: number; totalSessions: number }
  >();
  private terminalActivityAbortController: AbortController | null = null;

  // Per-workspace ephemeral chat state (buffering, queued message, live bash output, etc.)
  private chatTransientState = new Map<string, WorkspaceChatTransientState>();

  /**
   * Held inputs a composer took from a restore (#4448), per workspace, until the backend's held
   * list drops them. Hidden from the banner list meanwhile, so input already in the composer never
   * also shows as "Not sent". Kept outside chatTransientState: a replay reset before the backend's
   * removal must not resurface them. Each change replaces the Set (visibleHeldInputs caches on
   * its identity).
   */
  private readonly acceptedRestoreHeldInputs = new Map<string, ReadonlySet<string>>();
  private readonly visibleHeldInputsCache = new Map<
    string,
    {
      raw: readonly HeldInput[];
      accepted: ReadonlySet<string>;
      visible: readonly HeldInput[];
    }
  >();

  // Per-workspace transcript pagination state for loading prior compaction epochs.
  private historyPagination = new Map<string, WorkspaceHistoryPaginationState>();

  private workspaceMetadata = new Map<string, FrontendWorkspaceMetadata>(); // Store metadata for name lookup

  // Workspace timing stats snapshots (from workspace.stats.subscribe)
  private workspaceStats = new Map<string, WorkspaceStatsSnapshot>();
  private statsStore = new MapStore<string, WorkspaceStatsSnapshot | null>();
  private statsUnsubscribers = new Map<string, () => void>();
  // Per-workspace listener refcount for useWorkspaceStatsSnapshot().
  // Used to only subscribe to backend stats when something in the UI is actually reading them.
  private statsListenerCounts = new Map<string, number>();

  private workspaceTimelines = new Map<string, WorkspaceTimelineSnapshot>();
  private timelineStore = new MapStore<string, WorkspaceTimelineSnapshot>();
  private timelineUnsubscribers = new Map<string, () => void>();
  private timelineListenerCounts = new Map<string, number>();

  // Cumulative session usage (from session-usage.json)

  private sessionUsage = new Map<string, z.infer<typeof SessionUsageFileSchema>>();
  private sessionUsageRequestVersion = new Map<string, number>();
  private subagentUsage = new Map<string, SubagentUsageByChild>();
  /** The getSubagentUsage fetch in flight per workspace. */
  private subagentUsageFetches = new Map<string, SubagentUsageFetch>();

  // Global callback for navigating to a workspace (set by App, used for notification clicks)
  private navigateToWorkspaceCallback: ((workspaceId: string) => void) | null = null;

  // Global callback when a response completes (for "notify on response" feature).
  private responseCompleteCallback: ResponseCompleteHandler | null = null;

  // Tracks when a file-modifying tool (file_edit_*, bash) last completed per workspace.
  // ReviewPanel subscribes to trigger diff refresh. Two structures:
  // - timestamps: actual Date.now() values for cache invalidation checks
  // - subscriptions: MapStore for per-workspace subscription support
  private fileModifyingToolMs = new Map<string, number>();
  private fileModifyingToolSubs = new MapStore<string, void>();

  // Idle callbacks keep high-frequency init logs from blocking the renderer.
  private deltaIdleHandles = new Map<string, number>();
  private idleBumpPreludes = new Map<string, () => void>();

  private pendingStreamingMessageBump = new Map<string, string>();
  // Live keyed-channel key per workspace, so every stream-clearing path can
  // release it even when no terminal chat event names the message.
  private streamingMessageKeys = new Map<string, string>();
  private streamingMessageStore = new MapStore<string, void>();
  private streamingStatsStore = new MapStore<string, WorkspaceStreamingStats | null>();

  /**
   * Replace the auto-retry banner state and notify subscribers. Shared across the
   * three auto-retry-* event handlers below; they only differ in the discriminant
   * which is already encoded by {@link AutoRetryStatus}.
   *
   * Declared as an arrow class field so it can be referenced in the
   * {@link bufferedEventHandlers} initializer (class fields initialize top-to-bottom).
   */
  private readonly applyAutoRetryStatus = (
    workspaceId: string,
    _aggregator: StreamingMessageAggregator,
    data: WorkspaceChatMessage
  ): void => {
    const transient = this.assertChatTransientState(workspaceId);
    transient.autoRetryStatus = data as AutoRetryStatus;
    this.states.bump(workspaceId);
  };

  /**
   * Map of event types to their handlers. This is the single source of truth for:
   * 1. Which events should be buffered during replay (the keys)
   * 2. How to process those events (the values)
   *
   * By keeping check and processing in one place, we make it structurally impossible
   * to buffer an event type without having a handler for it.
   */
  private readonly bufferedEventHandlers: Record<
    string,
    (
      workspaceId: string,
      aggregator: StreamingMessageAggregator,
      data: WorkspaceChatMessage
    ) => void
  > = {
    "stream-start": (workspaceId, aggregator, data) => {
      // A stream can call tools: load the lazy cards before its first tool row mounts.
      requestToolCards();
      applyWorkspaceChatEventToAggregator(aggregator, data);
      if (this.onModelUsed) {
        this.onModelUsed((data as { model: string }).model);
      }

      // A new stream supersedes any prior retry banner state.
      const transient = this.assertChatTransientState(workspaceId);
      transient.autoRetryStatus = null;

      this.states.bump(workspaceId);
      // Bump usage store so liveUsage is recomputed with new activeStreamId
      this.usageStore.bump(workspaceId);
      // Invalidate cached streaming stats so the pill never displays the prior
      // turn's TPS at the start of a new one. Stream-end / stream-abort /
      // stream-error already bump on terminal events, but those bumps can be
      // skipped on reconnect/hydration paths that drop activeStreams via
      // aggregator.clearActiveStreams() without notifying this store. Bumping
      // on stream-start makes the cache invariant: every new turn forces a
      // fresh recompute regardless of how the previous one was wound down.
      this.streamingStatsStore.bump(workspaceId);
    },
    "stream-lifecycle": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "stream-delta": (workspaceId, aggregator, data) => {
      this.applyStreamingDelta(workspaceId, aggregator, data as StreamDeltaEvent);
    },
    "stream-end": (workspaceId, aggregator, data) => {
      const streamEndData = data as StreamEndEvent;
      applyWorkspaceChatEventToAggregator(aggregator, streamEndData);
      getDraftStore().onSendEvent(workspaceId);
      this.releaseStreamingMessageChannel(workspaceId);

      // Track stream completion telemetry
      this.trackStreamCompletedTelemetry(streamEndData, false);

      const transient = this.assertChatTransientState(workspaceId);
      transient.autoRetryStatus = null;

      // Update local session usage (mirrors backend's addUsage)
      const model = streamEndData.metadata?.model;
      const rawUsage = streamEndData.metadata?.usage;
      const providerMetadata = streamEndData.metadata?.providerMetadata;
      // Request-pinned metadata identity stamped by the backend at stream
      // start. A Coder catalog refresh can remove/retag the instance while
      // the request is active; resolving the raw model against the browser's
      // freshly refreshed config here would price and bucket the delta
      // differently from the backend ledger until reload.
      const pinnedMetadataModel = streamEndData.metadata?.metadataModel;
      if (model && rawUsage) {
        const usage = createDisplayUsage(
          rawUsage,
          model,
          providerMetadata,
          pinnedMetadataModel ?? this.resolveMetadataModel(model)
        );
        if (usage) {
          // Must match the backend's ledger keys (recordSessionUsage): Coder
          // identities use the stream's pinned record-time metadata identity,
          // all others the canonical normalizeUsageModelKey, so the live
          // delta accumulates under the same key.
          const normalizedModel =
            model.startsWith("coder:") && pinnedMetadataModel
              ? pinnedMetadataModel
              : normalizeUsageModelKey(model, this.providersConfig);
          const current = this.sessionUsage.get(workspaceId) ?? {
            byModel: {},
            version: 1 as const,
          };
          // CRITICAL: Accumulate, don't overwrite (same logic as backend)
          addModelUsage(current.byModel, normalizedModel, usage);
          current.lastRequest = { model: normalizedModel, usage, timestamp: Date.now() };
          this.sessionUsage.set(workspaceId, current);
        }
      }

      // Flush any pending debounced bump before final bump to avoid double-bump
      this.cancelPendingIdleBump(workspaceId);
      this.cancelPendingStreamingBump(workspaceId);
      this.states.bump(workspaceId);
      this.streamingStatsStore.bump(workspaceId);
      this.checkAndBumpRecencyIfChanged();
      this.finalizeUsageStats(workspaceId, streamEndData.metadata);
    },
    "stream-abort": (workspaceId, aggregator, data) => {
      const streamAbortData = data as StreamAbortEvent;
      applyWorkspaceChatEventToAggregator(aggregator, streamAbortData);
      this.releaseStreamingMessageChannel(workspaceId);

      // Track stream interruption telemetry (get model from aggregator)
      const model = aggregator.getCurrentModel();
      if (model) {
        this.trackStreamCompletedTelemetry(
          {
            metadata: {
              model,
              usage: streamAbortData.metadata?.usage,
              duration: streamAbortData.metadata?.duration,
            },
          },
          true
        );
      }

      // Flush any pending debounced bump before final bump to avoid double-bump
      this.cancelPendingIdleBump(workspaceId);
      this.cancelPendingStreamingBump(workspaceId);
      this.states.bump(workspaceId);
      this.streamingStatsStore.bump(workspaceId);
      this.finalizeUsageStats(workspaceId, streamAbortData.metadata);
    },
    "tool-call-start": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
      // The aggregator counts the tool's input tokens here. Without this bump a reader that
      // cached the stats before this event shows the old count until the next delta, so the
      // "~N tokens" readout depended on whether React rendered between the two events.
      this.streamingStatsStore.bump(workspaceId);
    },
    "tool-call-execution-start": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "stream-rewind": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "tool-call-delta": (workspaceId, aggregator, data) => {
      this.applyStreamingDelta(workspaceId, aggregator, data as ToolCallDeltaEvent);
    },
    // A bridged `xum tool` call (bash-only): joined to the bash call that made it.
    "bridge-call": (workspaceId, aggregator, data) => {
      aggregator.handleBridgeCall(data as BridgeCallEvent);
      this.states.bump(workspaceId);
    },
    "bash-sandbox-approval": (workspaceId, _aggregator, data) => {
      if (isBashSandboxApprovalEvent(data)) this.applySandboxApproval(workspaceId, data);
    },
    "parallel-slot-wait": (workspaceId, _aggregator, data) => {
      const { toolCallId, wait } = data as ParallelSlotWaitEvent;
      const waits = this.assertChatTransientState(workspaceId).parallelSlotWaits;
      if (wait !== null) waits.set(toolCallId, wait);
      else if (!waits.delete(toolCallId)) return;
      this.states.bump(workspaceId);
    },
    "tool-call-end": (workspaceId, aggregator, data) => {
      const toolCallEnd = data as Extract<WorkspaceChatMessage, { type: "tool-call-end" }>;
      const transient = this.chatTransientState.get(workspaceId);

      // Cleanup live bash output once the real tool result contains output.
      // If output is missing (e.g. tmpfile overflow), keep the tail buffer so the UI still shows something.
      if (transient) {
        applyLiveBashOutputEvent(
          transient.liveBashOutput,
          toolCallEnd,
          BASH_TRUNCATE_MAX_TOTAL_BYTES
        );
      }

      if (toolCallEnd.toolName === "task") {
        transient?.liveTaskIds.delete(toolCallEnd.toolCallId);
        transient?.parallelSlotWaits.delete(toolCallEnd.toolCallId);
      }
      if (isWorkflowRunEmittingToolName(toolCallEnd.toolName)) {
        const result =
          typeof toolCallEnd.result === "object" && toolCallEnd.result !== null
            ? (toolCallEnd.result as { run?: unknown; status?: unknown })
            : null;
        // Background workflow_resume can return a fresh running/backgrounded status while omitting
        // a stale pre-dispatch run. Keep the attachment hint so the card still has workspace/id
        // context for polling until a fresh run snapshot arrives.
        const shouldKeepRunHintForPolling =
          result?.run == null &&
          (result?.status === "running" || result?.status === "backgrounded");
        if (!shouldKeepRunHintForPolling) {
          transient?.liveWorkflowRuns.delete(toolCallEnd.toolCallId);
        }
      }
      applyWorkspaceChatEventToAggregator(aggregator, data);

      this.states.bump(workspaceId);
      this.consumerManager.scheduleCalculation(workspaceId, aggregator);

      // Track file-modifying tools for ReviewPanel diff refresh.
      // Not for a replayed session tape (perf harness): its tools never ran here.
      const shouldTriggerReviewPanelRefresh =
        (toolCallEnd.toolName.startsWith("file_edit_") || toolCallEnd.toolName === "bash") &&
        !isSessionTapeReplayRenderer();

      if (shouldTriggerReviewPanelRefresh) {
        this.fileModifyingToolMs.set(workspaceId, Date.now());
        this.fileModifyingToolSubs.bump(workspaceId);
      }
    },
    "reasoning-delta": (workspaceId, aggregator, data) => {
      this.applyStreamingDelta(workspaceId, aggregator, data as ReasoningDeltaEvent);
    },
    "reasoning-end": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "runtime-status": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "auto-compaction-triggered": (workspaceId) => {
      // Informational event from backend auto-compaction monitor.
      // We bump workspace state so warning/banner components can react immediately.
      this.states.bump(workspaceId);
    },
    "auto-compaction-completed": (workspaceId) => {
      // Compaction resets context usage; force both stores to recompute from compacted history.
      this.usageStore.bump(workspaceId);
      this.states.bump(workspaceId);
    },
    "auto-retry-scheduled": this.applyAutoRetryStatus,
    "auto-retry-starting": this.applyAutoRetryStatus,
    "auto-retry-abandoned": this.applyAutoRetryStatus,
    "session-usage-delta": (workspaceId, _aggregator, data) => {
      const usageDelta = data as Extract<WorkspaceChatMessage, { type: "session-usage-delta" }>;

      // A self delta's write (headless spend) also sent usage-changed for this workspace, and
      // the ledger refetch for it shows the spend. Adding it here could count it twice (that
      // refetch can land first), and refetching again would supersede that refetch.
      const childId = usageDelta.sourceWorkspaceId;
      if (childId === workspaceId) {
        return;
      }
      const current = this.sessionUsage.get(workspaceId) ?? {
        byModel: {},
        version: 1 as const,
      };
      // A child's delta is its one-time roll-up. A ledger fetched after the roll-up already
      // holds it, and adding it again would count it twice; recording it in rolledUpFrom also
      // drops it from the projection.
      if (!current.rolledUpFrom?.[childId]) {
        for (const [model, usage] of Object.entries(usageDelta.byModelDelta)) {
          addModelUsage(current.byModel, model, usage);
        }
      }
      current.rolledUpFrom = { ...current.rolledUpFrom, [childId]: true };
      this.sessionUsage.set(workspaceId, current);
      this.usageStore.bump(workspaceId);
      // A ledger fetch still in flight read the file before the roll-up and would overwrite
      // this merge: refetch, so the newer response wins (it also refreshes the projection).
      this.refreshSessionUsage(workspaceId);
    },
    "usage-delta": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.usageStore.bump(workspaceId);
    },
    "init-start": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.states.bump(workspaceId);
    },
    "init-output": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      // Init output can be very high-frequency (e.g. installs, rsync). Like stream/tool deltas,
      // we update aggregator state immediately but coalesce UI bumps to keep the renderer responsive.
      // The aggregator throttles its own cache invalidation separately, so flush it right before
      // the bump or the bump can render the stale cached row.
      this.scheduleIdleStateBump(workspaceId, () => aggregator.flushPendingInitOutput());
    },
    "init-progress": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.scheduleIdleStateBump(workspaceId, () => aggregator.flushPendingInitOutput());
    },
    "init-end": (workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      // Avoid a double-bump if an init-output idle bump is pending.
      this.cancelPendingIdleBump(workspaceId);
      this.states.bump(workspaceId);
    },
    // Toast-only events (the aggregator queues the toast and changes no rows). Both are live
    // only: handleChatMessage processes them at once, never buffered, so they always show their
    // toast (unlike stream-error, whose replay must not re-show it).
    "plugin-hook-notice": (_workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
    },
    "goal-budget-limited": (_workspaceId, aggregator, data) => {
      applyWorkspaceChatEventToAggregator(aggregator, data);
    },
    "queued-message-changed": (workspaceId, aggregator, data) => {
      if (!isQueuedMessageChanged(data)) return;

      // Create QueuedMessage once here instead of on every render
      // Use displayText which handles slash commands (shows /compact instead of expanded prompt)
      // Show queued message if there's text OR attachments OR reviews (support review-only queued messages)
      const hasContent =
        data.queuedMessages.length > 0 ||
        (data.fileParts?.length ?? 0) > 0 ||
        (data.reviews?.length ?? 0) > 0;
      const queuedMessage: QueuedMessage | null = hasContent
        ? {
            // Change identity whenever the visible queue projection changes so
            // per-card actions (notably Send now) reset after a partial FIFO drain.
            id: `queued-${workspaceId}-${JSON.stringify([
              data.displayText,
              data.fileParts?.map((part) => [part.mediaType, part.filename, part.url.length]) ?? [],
              data.reviews?.map((review) => [review.filePath, review.lineRange]) ?? [],
              data.queueDispatchMode,
              data.hasCompactionRequest,
              data.artifactInteraction?.id,
            ])}`,
            content: data.displayText,
            fileParts: data.fileParts,
            reviews: data.reviews,
            queueDispatchMode: data.queueDispatchMode,
            hasCompactionRequest: data.hasCompactionRequest,
            ...(data.sendIds != null && data.sendIds.length > 0 ? { sendIds: data.sendIds } : {}),
            ...(data.artifactInteraction != null
              ? { artifactInteraction: data.artifactInteraction }
              : {}),
          }
        : null;

      // Mirror the queue signal onto active streams so response notifications follow
      // user-visible terminal turns instead of every intermediate handoff.
      aggregator.setActiveQueuedFollowUp(data.hasQueuedMessages ?? queuedMessage !== null);
      this.assertChatTransientState(workspaceId).queuedMessage = queuedMessage;
      this.states.bump(workspaceId);
      // Queued ids reached the receiver; a queued send may have left the queue (run, held or
      // dropped): look the pending sends up.
      getDraftStore().onQueuedSends(workspaceId, data.sendIds ?? []);
    },
    "held-inputs-changed": (workspaceId, _aggregator, data) => {
      if (!isHeldInputsChanged(data)) return;
      this.assertChatTransientState(workspaceId).heldInputs =
        data.heldInputs.length > 0 ? data.heldInputs : NO_HELD_INPUTS;
      // The backend no longer holds these: they need no hiding any more.
      const accepted = this.acceptedRestoreHeldInputs.get(workspaceId);
      if (accepted) {
        const stillHeld = new Set(data.heldInputs.map((input) => input.id));
        const kept = [...accepted].filter((id) => stillHeld.has(id));
        if (kept.length === 0) this.acceptedRestoreHeldInputs.delete(workspaceId);
        else if (kept.length !== accepted.size) {
          this.acceptedRestoreHeldInputs.set(workspaceId, new Set(kept));
        }
      }
      this.states.bump(workspaceId);
      // A released held input is no longer pending: its send resolves (e.g. not accepted).
      getDraftStore().onSendEvent(workspaceId);
    },
    "restore-to-input": (workspaceId, _aggregator, data) => {
      if (!isRestoreToInput(data)) return;
      getDraftStore().onSendEvent(workspaceId);

      // mode="restore", not "replace": a newer draft typed while the message was queued must
      // survive (#4431).
      window.dispatchEvent(
        createCustomEvent(CUSTOM_EVENTS.UPDATE_CHAT_INPUT, {
          text: data.text,
          mode: "restore",
          fileParts: data.fileParts,
          reviews: data.reviews,
          // Restore events can arrive for a background workspace; never let them
          // overwrite the composer currently mounted for another workspace.
          workspaceId: data.workspaceId,
          // The composer that applies the restore acknowledges these (acceptRestoredHeldInputs).
          heldInputIds: data.heldInputIds,
          // Per send, with ids: a composer that still retains a send does not insert it again.
          inputs: data.inputs,
        })
      );
    },
  };

  // Cache of last known recency per workspace (for change detection)
  private recencyCache = new Map<string, number | null>();

  // Store workspace metadata for aggregator creation (ensures createdAt never lost)
  private workspaceCreatedAt = new Map<string, string>();

  // Track model usage (optional integration point for model bookkeeping)
  private readonly onModelUsed?: (model: string) => void;

  constructor(onModelUsed?: (model: string) => void, options?: WorkspaceStoreOptions) {
    this.onModelUsed = onModelUsed;
    this.staleSkeletonTimeoutMs =
      options?.staleTranscriptSkeletonTimeoutMs ?? STALE_TRANSCRIPT_SKELETON_TIMEOUT_MS;
    this.subagentUsageFetchTimeoutMs =
      options?.subagentUsageFetchTimeoutMs ?? SUBAGENT_USAGE_FETCH_TIMEOUT_MS;

    // Initialize consumer calculation manager
    this.consumerManager = new WorkspaceConsumerManager(
      (workspaceId) => {
        this.consumersStore.bump(workspaceId);
      },
      () => this.providersConfigFingerprint
    );

    // Note: We DON'T auto-check recency on every state bump.
    // Instead, checkAndBumpRecencyIfChanged() is called explicitly after
    // message completion events (not on deltas) to prevent App.tsx re-renders.
  }

  private resolveMetadataModel(model: string): string {
    return resolveModelForMetadata(model, this.providersConfig);
  }

  private bumpAllUsageStoreEntries(): void {
    for (const workspaceId of this.aggregators.keys()) {
      this.usageStore.bump(workspaceId);
    }
  }

  /**
   * Fetch persisted session usage from backend and update in-memory cache.
   * Uses a per-workspace request version guard so slower/older responses
   * cannot overwrite fresher state (e.g. rapid workspace switches).
   */
  private refreshSessionUsage(workspaceId: string): void {
    const client = this.client;
    if (!client || !this.isWorkspaceRegistered(workspaceId)) {
      return;
    }

    const requestVersion = (this.sessionUsageRequestVersion.get(workspaceId) ?? 0) + 1;
    this.sessionUsageRequestVersion.set(workspaceId, requestVersion);
    this.refreshSubagentUsage(workspaceId);

    client.workspace
      .getSessionUsage({ workspaceId })
      .then((data) => {
        // Stale-response guard: a newer refresh was issued while this one was
        // in-flight. The newer request owns the "known" flip too — flipping it
        // here would let the chat view reveal before the latest usage landed,
        // re-opening the post-reveal pop-in this barrier exists to prevent.
        if ((this.sessionUsageRequestVersion.get(workspaceId) ?? 0) !== requestVersion) {
          return;
        }
        // Workspace may have been removed while the fetch was in-flight.
        if (!this.isWorkspaceRegistered(workspaceId)) {
          return;
        }
        // The latest settled fetch makes the usage "known" (including a null
        // response = known-empty) — the chat view's first-paint barrier
        // distinguishes that from not-yet-loaded so usage-derived banners
        // can't pop in after reveal.
        this.markSessionUsageKnown(workspaceId);
        if (!data) {
          return;
        }

        if (
          this.providersConfig &&
          this.providersConfigFingerprint != null &&
          data.tokenStatsCache?.providersConfigVersion !== this.providersConfigFingerprint
        ) {
          repriceSessionUsage(data, this.providersConfig, this.providersConfigFingerprint);
        }

        this.sessionUsage.set(workspaceId, data);
        this.usageStore.bump(workspaceId);
      })
      .catch((error) => {
        console.warn(`Failed to fetch session usage for ${workspaceId}:`, error);
        // Self-heal: a failed LATEST fetch must not hold the first-paint
        // barrier. Stale failures defer to the newer in-flight request, same
        // as the success path above.
        if ((this.sessionUsageRequestVersion.get(workspaceId) ?? 0) === requestVersion) {
          this.markSessionUsageKnown(workspaceId);
        }
      });
  }

  private refreshSubagentUsage(workspaceId: string): void {
    const client = this.client;
    if (!client || !this.isWorkspaceRegistered(workspaceId)) {
      return;
    }
    // One fetch per workspace at a time: a burst of usage changes from many sub-agents asks
    // again while it runs, and one trailing fetch then reads all of them.
    const inFlight = this.subagentUsageFetches.get(workspaceId);
    if (inFlight) {
      inFlight.trailing = true;
      return;
    }
    const request = { trailing: false };
    this.subagentUsageFetches.set(workspaceId, request);
    // No gate on known children: a parent registers before its children do, so frontend
    // metadata cannot tell that a workspace has none.
    client.workspace
      .getSubagentUsage(
        { workspaceId },
        { signal: AbortSignal.timeout(this.subagentUsageFetchTimeoutMs) }
      )
      .then((data) => this.applySubagentUsage(workspaceId, request, data))
      .catch((error) => {
        console.warn(`Failed to fetch sub-agent usage for ${workspaceId}:`, error);
      })
      .finally(() => {
        // A removal or client change dropped this fetch; a newer one owns the slot.
        if (this.subagentUsageFetches.get(workspaceId) !== request) return;
        this.subagentUsageFetches.delete(workspaceId);
        if (request.trailing) {
          this.refreshSubagentUsage(workspaceId);
        }
      });
  }

  private applySubagentUsage(
    workspaceId: string,
    request: SubagentUsageFetch,
    data: SubagentUsageByChild
  ): void {
    // A removal or client change dropped this fetch: the workspace can be a new incarnation
    // with its own fetch.
    if (this.subagentUsageFetches.get(workspaceId) !== request) {
      return;
    }
    if (this.providersConfig) {
      repriceSubagentUsage(data, this.providersConfig);
    }
    this.subagentUsage.set(workspaceId, data);
    this.usageStore.bump(workspaceId);
  }

  /**
   * The backend sends usage-changed on every write to a workspace's usage files: a stream's
   * finished step or its settle, headless usage, a sub-agent rolled up into it. Its own ledger
   * and every ancestor's sub-agent projection can have changed.
   */
  private refreshUsageAfterChange(workspaceId: string): void {
    if (this.isUsageShown(workspaceId) && !this.isOwnStreamLive(workspaceId)) {
      this.refreshSessionUsage(workspaceId);
    }
    this.refreshAncestorSubagentUsage(workspaceId);
  }

  /**
   * The workspace's chat shows its own stream live: its stream-end adds the stream's usage, and
   * every terminal event refetches the ledger (finalizeUsageStats, stream-error). A usage-change
   * refetch before that can already hold the settled stream, and stream-end would add it again.
   */
  private isOwnStreamLive(workspaceId: string): boolean {
    return (
      this.isOnChatSubscriptionActive(workspaceId) &&
      this.aggregators.get(workspaceId)?.getActiveStreamMessageId() !== undefined
    );
  }

  /**
   * A nested sub-agent rolls into its own parent's ledger, and no session-usage-delta reaches the
   * higher ancestors, so their projections are refetched here.
   */
  private refreshAncestorSubagentUsage(workspaceId: string): void {
    for (const ancestorId of this.listAncestorIds(workspaceId)) {
      if (this.isUsageShown(ancestorId)) {
        this.refreshSubagentUsage(ancestorId);
      }
    }
  }

  private isUsageShown(workspaceId: string): boolean {
    return this.isWorkspaceOnScreen(workspaceId) || this.usageStore.hasKeySubscribers(workspaceId);
  }

  private listAncestorIds(workspaceId: string): string[] {
    const ancestors: string[] = [];
    const seen = new Set<string>([workspaceId]);
    let parentId = this.workspaceMetadata.get(workspaceId)?.parentWorkspaceId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      ancestors.push(parentId);
      parentId = this.workspaceMetadata.get(parentId)?.parentWorkspaceId;
    }
    return ancestors;
  }

  private repriceAllUsage(config: ProvidersConfigMap, fingerprint: number): void {
    for (const [, usage] of this.sessionUsage) {
      repriceSessionUsage(usage, config, fingerprint);
    }
    for (const [, usage] of this.subagentUsage) {
      repriceSubagentUsage(usage, config);
    }
  }

  private async refreshProvidersConfig(client: RouterClient<AppRouter>): Promise<void> {
    // Version counter prevents an older, slower response from overwriting a newer one.
    // We bump eagerly so concurrent requests each get unique versions, then only apply
    // if no newer response has already been written (version >= lastApplied).
    const version = ++this.providersConfigVersion;
    try {
      const config = await client.providers.getConfig();
      if (
        this.client !== client ||
        this.clientChangeController.signal.aborted ||
        version < this.providersConfigAppliedVersion
      ) {
        return;
      }

      const previousFingerprint = this.providersConfigFingerprint;
      const nextFingerprint = computeProvidersConfigFingerprint(config);

      this.providersConfigAppliedVersion = version;
      this.providersConfigFailureStreak = 0;
      this.providersConfig = config;
      this.providersConfigFingerprint = nextFingerprint;

      if (previousFingerprint !== nextFingerprint) {
        // Invalidate consumer token stats — both in-memory and persisted —
        // so mapped-model changes take effect on next access.
        this.consumerManager.invalidateAll();

        this.repriceAllUsage(config, nextFingerprint);
      }

      // Bump usage-store subscribers AFTER repricing so observers see
      // updated cost totals. Must happen on every successful apply (not
      // just fingerprint changes) to unblock initial hydration.
      this.bumpAllUsageStoreEntries();
    } catch {
      // Existing providersConfig is preserved so metadata resolution
      // continues using the last successful snapshot. Retry with
      // exponential backoff to recover from transient errors — both
      // at startup (fingerprint still null, tokenization blocked) and
      // after onConfigChanged notifications where the fetch failed.
      if (this.client === client && !this.clientChangeController.signal.aborted) {
        this.providersConfigFailureStreak++;
        const retryDelay = Math.min(1000 * 2 ** (this.providersConfigFailureStreak - 1), 30_000);
        setTimeout(() => {
          if (this.client === client && !this.clientChangeController.signal.aborted) {
            void this.refreshProvidersConfig(client);
          }
        }, retryDelay);
      }
    }
  }

  private clearProviderConfigFixableAutoRetryStatuses(): void {
    // Provider notifications are not provider-scoped. Clear every fixable banner rather than
    // guessing which chat changed, but never resume a stream here (PR #2317 was rejected).
    for (const [workspaceId, transient] of this.chatTransientState) {
      const status = transient.autoRetryStatus;
      if (status?.type !== "auto-retry-abandoned" || !isProviderConfigFixableError(status.reason)) {
        continue;
      }

      transient.autoRetryStatus = null;
      this.states.bump(workspaceId);
    }
  }

  private subscribeToProvidersConfig(client: RouterClient<AppRouter>): void {
    const { signal } = this.clientChangeController;

    (async () => {
      // Some oRPC iterators don't eagerly close on abort alone.
      // Ensure we `return()` them so backend subscriptions clean up EventEmitter listeners.
      let iterator: AsyncIterator<unknown> | null = null;

      try {
        const subscribedIterator = await client.providers.onConfigChanged(undefined, { signal });

        if (signal.aborted || this.client !== client) {
          void subscribedIterator.return?.();
          return;
        }

        iterator = subscribedIterator;

        for await (const _ of subscribedIterator) {
          if (signal.aborted || this.client !== client) {
            break;
          }

          this.providersConfigFailureStreak = 0;
          this.clearProviderConfigFixableAutoRetryStatuses();
          void this.refreshProvidersConfig(client);
        }
      } catch {
        // Subscription stream failed — fall through to retry below.
      } finally {
        void iterator?.return?.();
      }

      // Stream ended or errored. Re-subscribe after a delay unless the
      // client changed or the controller was aborted (intentional teardown).
      if (!signal.aborted && this.client === client) {
        this.providersConfigFailureStreak++;
        const resubDelay = Math.min(1000 * 2 ** (this.providersConfigFailureStreak - 1), 30_000);
        setTimeout(() => {
          if (!signal.aborted && this.client === client) {
            this.subscribeToProvidersConfig(client);
          }
        }, resubDelay);
      }
    })();
  }

  setClient(client: RouterClient<AppRouter> | null): void {
    if (this.client === client) {
      return;
    }

    // Drop stats subscriptions before swapping clients so reconnects resubscribe cleanly.
    for (const unsubscribe of this.statsUnsubscribers.values()) {
      unsubscribe();
    }
    this.statsUnsubscribers.clear();
    for (const unsubscribe of this.timelineUnsubscribers.values()) {
      unsubscribe();
    }
    this.timelineUnsubscribers.clear();

    this.client = client;
    this.clientChangeController.abort();
    this.clientChangeController = new AbortController();
    // A fetch on the old client may never settle; it must not block the new client's fetches.
    this.subagentUsageFetches.clear();

    this.bumpAllUsageStoreEntries();

    for (const workspaceId of this.workspaceMetadata.keys()) {
      this.pendingReplayReset.add(workspaceId);
    }

    if (client) {
      this.ensureActivitySubscription();
      this.ensureTerminalActivitySubscription();
    }

    if (!client) {
      return;
    }

    for (const workspaceId of this.workspaceMetadata.keys()) {
      if (this.isWorkspaceOnScreen(workspaceId) || this.usageStore.hasKeySubscribers(workspaceId)) {
        this.refreshSessionUsage(workspaceId);
      }
    }

    // Re-subscribe any workspaces that already have UI consumers.
    for (const workspaceId of this.statsListenerCounts.keys()) {
      this.subscribeToStats(workspaceId);
    }
    for (const workspaceId of this.timelineListenerCounts.keys()) {
      this.subscribeToTimeline(workspaceId);
    }

    this.ensureOnChatSubscriptions();
    void this.refreshProvidersConfig(client);
    this.subscribeToProvidersConfig(client);
  }

  setActiveWorkspaceId(workspaceId: string | null): void {
    assert(
      workspaceId === null || (typeof workspaceId === "string" && workspaceId.length > 0),
      "setActiveWorkspaceId requires a non-empty workspaceId or null"
    );

    if (this.activeWorkspaceId === workspaceId) {
      return;
    }

    const previousActiveId = this.activeWorkspaceId;
    if (previousActiveId) this.interruptSpeech(previousActiveId, "turn");
    this.activeWorkspaceId = workspaceId;
    if (workspaceId) {
      // Chat-switch User Timing origin (#4504): every switch milestone is measured from here.
      markChatSwitchStart(workspaceId);
    }
    this.ensureOnChatSubscriptions();

    // Re-hydrate persisted session usage so cost totals reflect any
    // session-usage-delta events that arrived while this workspace was inactive.
    if (workspaceId) {
      this.refreshSessionUsage(workspaceId);
    }

    // Invalidate cached workspace state for both the old and new active
    // workspaces. getWorkspaceState() uses the live onChat subscription set to decide
    // whether to trust aggregator data or activity snapshots, so a switch
    // requires recomputation even if no new events arrived.
    if (previousActiveId) {
      this.states.bump(previousActiveId);
    }
    if (workspaceId) {
      this.states.bump(workspaceId);
    }
  }

  /** Keep a mounted side chat live until this owner's idempotent release is called. */
  acquirePinnedWorkspace(workspaceId: string): () => void {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "acquirePinnedWorkspace requires a non-empty workspaceId"
    );

    const pin = this.pinnedWorkspaces.get(workspaceId) ?? { count: 0 };
    this.pinnedWorkspaces.set(workspaceId, pin);
    pin.count++;
    if (pin.count === 1) {
      this.ensureOnChatSubscriptions();
      // Same as activation: usage deltas that arrived while unsubscribed are only on disk.
      if (this.isWorkspaceRegistered(workspaceId)) {
        this.refreshSessionUsage(workspaceId);
        this.states.bump(workspaceId);
      }
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Removal/disposal invalidates old owners; their cleanup must not release a new pin
      // acquired later under the same workspace id.
      if (this.pinnedWorkspaces.get(workspaceId) !== pin) return;
      if (--pin.count > 0) return;

      this.pinnedWorkspaces.delete(workspaceId);
      this.ensureOnChatSubscriptions();
      // Subscription membership changes whether selectors trust live state or activity.
      if (this.isWorkspaceRegistered(workspaceId)) {
        this.states.bump(workspaceId);
      }
    };
  }

  isOnChatSubscriptionActive(workspaceId: string): boolean {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "isOnChatSubscriptionActive requires a non-empty workspaceId"
    );

    return this.onChatControllers.has(workspaceId);
  }

  /**
   * Whether the workspace's chat is rendered on screen: the routed chat or the pinned side
   * chat. Background-only behavior (activity-driven completion notifications, stale stream
   * cleanup) must skip these because their live onChat subscription is authoritative.
   */
  private isWorkspaceOnScreen(workspaceId: string): boolean {
    return workspaceId === this.activeWorkspaceId || this.pinnedWorkspaces.has(workspaceId);
  }

  private ensureActivitySubscription(): void {
    if (this.activityAbortController) {
      return;
    }

    const controller = new AbortController();
    this.activityAbortController = controller;
    void this.runActivitySubscription(controller.signal);
  }

  private ensureTerminalActivitySubscription(): void {
    if (this.terminalActivityAbortController) {
      return;
    }

    const controller = new AbortController();
    this.terminalActivityAbortController = controller;
    void this.runTerminalActivitySubscription(controller);
  }

  private releaseTerminalActivityController(controller: AbortController): void {
    if (this.terminalActivityAbortController === controller) {
      this.terminalActivityAbortController = null;
    }
  }

  /** Registered workspaces that should own a live onChat subscription right now. */
  private getDesiredOnChatWorkspaceIds(): Set<string> {
    const desired = new Set<string>();
    for (const workspaceId of [this.activeWorkspaceId, ...this.pinnedWorkspaces.keys()]) {
      if (workspaceId && this.isWorkspaceRegistered(workspaceId)) {
        desired.add(workspaceId);
      }
    }
    return desired;
  }

  private assertOnChatSubscriptionsMatch(desired: ReadonlySet<string>): void {
    assert(
      this.onChatControllers.size === desired.size,
      `[WorkspaceStore] Expected ${desired.size} live onChat subscriptions, found ${this.onChatControllers.size}`
    );
    for (const workspaceId of this.onChatControllers.keys()) {
      assert(
        desired.has(workspaceId),
        `[WorkspaceStore] onChat subscription for ${workspaceId} is neither active nor pinned`
      );
    }
  }

  private clearReplayBuffers(workspaceId: string): void {
    const transient = this.chatTransientState.get(workspaceId);
    if (!transient) {
      return;
    }

    // Replay buffers are only valid for the in-flight subscription attempt that
    // populated them. Clear eagerly when deactivating/retrying so stale buffered
    // events cannot leak into a later caught-up cycle. Non-empty buffers are backend
    // content this attempt saw but never applied, so the cached rows are behind it.
    if (transient.historicalMessages.length > 0 || transient.pendingStreamEvents.length > 0) {
      transient.cachedTranscriptStale = true;
    }
    transient.caughtUp = false;
    transient.historyVerified = false;
    transient.replayingHistory = false;
    transient.historicalMessages.length = 0;
    transient.pendingStreamEvents.length = 0;
    transient.onChatIteratorOpen = false;
    // fullReplayInFlight is deliberately kept: rows a failed full replay already applied
    // (the init card) stay partial through the retry backoff until the next attempt's
    // establishment redefines the mode or caught-up lands.
    this.lastUserPromptStore.bump(workspaceId);
  }

  /**
   * Bound the stale-cache skeleton for the whole hydration cycle. Armed when the skeleton
   * first has something to hide (a stale cache, or a full replay's partial rows) and never
   * re-armed while running, so a hang before the first replay event and a run of short
   * failing attempts both release the cached rows after one bound counted from the moment
   * the skeleton appeared; only caught-up and deactivation disarm it.
   */
  private armStaleSkeletonDeadline(workspaceId: string): void {
    if (this.staleSkeletonDeadlines.has(workspaceId)) {
      return;
    }
    const handle = setTimeout(() => {
      this.staleSkeletonDeadlines.delete(workspaceId);
      const transient = this.chatTransientState.get(workspaceId);
      if (!transient || transient.caughtUp || transient.staleSkeletonExpired) {
        return;
      }
      transient.staleSkeletonExpired = true;
      this.states.bump(workspaceId);
    }, this.staleSkeletonTimeoutMs);
    this.staleSkeletonDeadlines.set(workspaceId, handle);
  }

  private resetStaleSkeletonDeadline(workspaceId: string): void {
    const handle = this.staleSkeletonDeadlines.get(workspaceId);
    if (handle !== undefined) {
      clearTimeout(handle);
      this.staleSkeletonDeadlines.delete(workspaceId);
    }
    const transient = this.chatTransientState.get(workspaceId);
    if (transient) {
      transient.staleSkeletonExpired = false;
    }
  }

  /**
   * Reconcile live onChat subscriptions with the active and mounted side workspaces: stop
   * loops for workspaces that left the set, start loops for ones that joined. Active/pinned
   * overlap keeps one loop, and switching the active workspace never disturbs pinned loops.
   */
  private ensureOnChatSubscriptions(): void {
    const desired = this.getDesiredOnChatWorkspaceIds();

    // Teardown first so hidden workspaces stop receiving events before new panes start.
    for (const workspaceId of Array.from(this.onChatControllers.keys())) {
      if (!desired.has(workspaceId)) {
        this.stopOnChatSubscription(workspaceId);
      }
    }
    for (const workspaceId of desired) {
      if (!this.onChatControllers.has(workspaceId)) {
        this.startOnChatSubscription(workspaceId);
      }
    }

    this.assertOnChatSubscriptionsMatch(desired);
  }

  private stopOnChatSubscription(workspaceId: string): void {
    const previousTransient = this.chatTransientState.get(workspaceId);
    if (previousTransient) {
      previousTransient.isHydratingTranscript = false;
      // Leaving mid-hydration or mid-stream leaves the cached rows incomplete: stream
      // deltas are never delivered to an unsubscribed aggregator, and an activity
      // snapshot carrying the same streamingGeneration cannot reveal that afterwards.
      // The aggregator, not the activity snapshot, decides "mid-stream" here: while
      // subscribed it saw stream-end over onChat, whereas the streaming=false activity
      // update is published asynchronously after it and can still lag at this point.
      // Read caughtUp before clearReplayBuffers resets it below.
      const previousAggregator = this.aggregators.get(workspaceId);
      if (
        !previousTransient.caughtUp ||
        previousAggregator?.hasInterruptibleActiveStream() === true
      ) {
        previousTransient.cachedTranscriptStale = true;
      }
      this.resetStaleSkeletonDeadline(workspaceId);
    }

    // Clear replay buffers before aborting so a fast workspace switch/reopen
    // cannot replay stale buffered rows from the previous subscription attempt.
    this.clearReplayBuffers(workspaceId);
    // Navigation settles a pending refresh synchronously; the composer that asked is gone.
    this.settleTranscriptRefresh(workspaceId, { kind: "cancelled" });

    this.onChatControllers.get(workspaceId)?.abort();
    this.onChatControllers.delete(workspaceId);
    this.chatReplayPendingWorkspaces.delete(workspaceId);
  }

  private startOnChatSubscription(workspaceId: string): void {
    const transient = this.chatTransientState.get(workspaceId);
    if (transient) {
      transient.caughtUp = false;
      transient.historyVerified = false;
      // Only show transcript hydration once we can actually establish onChat.
      // When the ORPC client is unavailable, avoid pinning the pane in loading.
      transient.isHydratingTranscript = this.client !== null;
    }

    const controller = new AbortController();
    this.onChatControllers.set(workspaceId, controller);
    // Set even without a client: probes cannot run without one either, and the replay
    // starts once the client arrives.
    this.chatReplayPendingWorkspaces.add(workspaceId);
    void this.runOnChatSubscription(workspaceId, controller.signal);
  }

  /**
   * Set the callback for navigating to a workspace (used for notification clicks)
   */
  setNavigateToWorkspace(callback: (workspaceId: string) => void): void {
    this.navigateToWorkspaceCallback = callback;
    // Update existing aggregators with the callback
    for (const aggregator of this.aggregators.values()) {
      aggregator.onNavigateToWorkspace = callback;
    }
  }

  navigateToWorkspace(workspaceId: string): void {
    this.navigateToWorkspaceCallback?.(workspaceId);
  }

  /**
   * Set the callback for when a response completes (used for "notify on response" feature).
   */
  setOnResponseComplete(callback: ResponseCompleteHandler): void {
    this.responseCompleteCallback = callback;
  }

  private emitResponseComplete(event: ResponseCompleteEvent): void {
    this.responseCompleteCallback?.(event);
  }

  private readonly forwardResponseComplete = (event: ResponseCompleteEvent): void => {
    this.emitResponseComplete(event);
  };

  /**
   * Schedule a state bump during browser idle time.
   * Instead of updating UI on every delta, wait until the browser has spare capacity.
   * This adapts to actual CPU availability - fast machines update more frequently,
   * slow machines naturally throttle without dropping data.
   *
   * Data is always updated immediately in the aggregator - only UI notification is deferred.
   *
   * NOTE: This is the "ingestion clock" half of the two-clock streaming model.
   * The "presentation clock" (useSmoothStreamingText) handles visual cadence
   * independently — do not collapse them into a single mechanism.
   */
  private scheduleIdleStateBump(workspaceId: string, beforeBump?: () => void): void {
    // Record the prelude even when a bump is already scheduled so it runs on that bump.
    if (beforeBump) {
      this.idleBumpPreludes.set(workspaceId, beforeBump);
    }
    // Skip if already scheduled
    if (this.deltaIdleHandles.has(workspaceId)) {
      return;
    }

    const bump = () => {
      this.deltaIdleHandles.delete(workspaceId);
      const prelude = this.idleBumpPreludes.get(workspaceId);
      this.idleBumpPreludes.delete(workspaceId);
      prelude?.();
      this.states.bump(workspaceId);
    };

    // requestIdleCallback is not available in some environments (e.g. Node-based unit tests).
    // Fall back to a regular timeout so we still throttle bumps.
    if (typeof requestIdleCallback !== "function") {
      const handle = setTimeout(bump, 0);

      // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
      this.deltaIdleHandles.set(workspaceId, handle as unknown as number);
      return;
    }

    const handle = requestIdleCallback(
      bump,
      { timeout: 100 } // Force update within 100ms even if browser stays busy
    );

    this.deltaIdleHandles.set(workspaceId, handle);
  }

  /**
   * #6823: on desktop the lazy tool cards' chunk, requested at the first replayed tool row,
   * evaluated after the first rows committed (header-only cards for 1-2 frames). #7004: a request
   * on every selection made chats without tool rows wait ~50-100 ms for it. So load it once, when
   * the renderer is idle after the first transcript caught up; later opens find it loaded. Not in
   * the browser: a chat without tool calls must not download the cards there (T3 #5971).
   */
  private preloadToolCardsOnce(): void {
    if (this.toolCardsPreloadScheduled || !isDesktopMode()) return;
    this.toolCardsPreloadScheduled = true;
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(requestToolCards, { timeout: 2_000 }); // load it even if busy
    } else {
      setTimeout(requestToolCards, 0);
    }
  }

  private releaseStreamingMessageChannel(workspaceId: string): void {
    const key = this.streamingMessageKeys.get(workspaceId);
    if (key === undefined) return;
    this.streamingMessageKeys.delete(workspaceId);
    this.streamingMessageStore.delete(key);
  }

  /**
   * Deltas normally extend the active message's last part in place and only
   * need the row-local bump. A delta that adds a part creates a new display
   * row with no mounted subscriber yet, so only a workspace bump can mount it.
   */
  private applyStreamingDelta(
    workspaceId: string,
    aggregator: StreamingMessageAggregator,
    data: StreamDeltaEvent | ToolCallDeltaEvent | ReasoningDeltaEvent
  ): void {
    // Route by the delta's own message ID: a second stream can start before the
    // previous stream context is removed, and the "first active entry" would
    // then attribute this delta's part-count change to the wrong message.
    const messageId = data.messageId;
    const partsBefore = aggregator.getMessagePartCount(messageId);
    applyWorkspaceChatEventToAggregator(aggregator, data);
    if (aggregator.getMessagePartCount(messageId) !== partsBefore) {
      this.states.bump(workspaceId);
      this.streamingStatsStore.bump(workspaceId);
    } else {
      this.scheduleStreamingMessageBump(workspaceId, aggregator, messageId);
    }
  }

  private scheduleStreamingMessageBump(
    workspaceId: string,
    aggregator: StreamingMessageAggregator,
    messageId: string
  ): void {
    const pendingId = this.pendingStreamingMessageBump.get(workspaceId);
    if (pendingId === messageId) return;
    if (pendingId !== undefined) {
      // Deltas from two concurrent streams are interleaved in this pump. The
      // per-row channel tracks one row, so refresh the whole workspace rather
      // than waking only the other stream's row.
      this.states.bump(workspaceId);
      this.streamingStatsStore.bump(workspaceId);
      return;
    }
    this.pendingStreamingMessageBump.set(workspaceId, messageId);
    queueMicrotask(() => {
      if (this.pendingStreamingMessageBump.get(workspaceId) !== messageId) return;
      this.pendingStreamingMessageBump.delete(workspaceId);
      // Deltas extend the active message's trailing displayed row; keying the
      // bump by that row wakes one subscriber instead of every row of the
      // message. The list is freshly cached here, so leaf reads hit the cache.
      const rows = aggregator.getDisplayedMessages();
      let rowId: string | undefined;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if ("historyId" in row && row.historyId === messageId) {
          rowId = row.id;
          break;
        }
      }
      if (rowId === undefined) return;
      const key = getStreamingMessageKey(workspaceId, rowId);
      const previousKey = this.streamingMessageKeys.get(workspaceId);
      if (previousKey !== undefined && previousKey !== key) {
        this.streamingMessageStore.delete(previousKey);
      }
      this.streamingMessageKeys.set(workspaceId, key);
      this.streamingMessageStore.bump(key);
      this.streamingStatsStore.bump(workspaceId);
    });
  }

  private cancelPendingStreamingBump(workspaceId: string): void {
    this.pendingStreamingMessageBump.delete(workspaceId);
  }

  getStreamingMessage(
    workspaceId: string,
    displayedId: string,
    messageId: string
  ): DisplayedMessage | null {
    const aggregator = this.aggregators.get(workspaceId);
    // Completed rows may be transformed by the transcript (e.g. merged stream
    // errors); only an actively streaming message overrides its prop row. Check
    // membership rather than the first active entry so a second concurrent
    // stream's rows keep receiving live overrides.
    if (!aggregator?.isStreamActive(messageId)) return null;
    return aggregator.getDisplayedMessages().find((message) => message.id === displayedId) ?? null;
  }

  subscribeStreamingMessage(
    workspaceId: string,
    displayedId: string,
    listener: () => void
  ): () => void {
    return this.streamingMessageStore.subscribeKey(
      getStreamingMessageKey(workspaceId, displayedId),
      listener
    );
  }

  /**
   * Get current live streaming stats for a workspace, or null if no stream is active.
   *
   * Cached per MapStore version: changes only when {@link streamingStatsStore} is
   * bumped (stream-start + every coalesced delta + every tool-call-start + every terminal
   * stream event).
   * Reading uses Date.now() at the bump point, so the trailing-window TPS is
   * always current relative to the latest delta.
   */
  getWorkspaceStreamingStats(workspaceId: string): WorkspaceStreamingStats | null {
    return this.streamingStatsStore.get(workspaceId, () => {
      const aggregator = this.aggregators.get(workspaceId);
      if (!aggregator) return null;
      const messageId = aggregator.getActiveStreamMessageId();
      if (!messageId) return null;
      const tokenCount = aggregator.getStreamingTokenCount(messageId);
      const tps = aggregator.getStreamingTPS(messageId);
      // Approximate chars-per-token of 4 — good enough for the smoothing engine
      // to target the model's emit rate; exact tokenization isn't needed.
      const charsPerSec = tps * APPROX_CHARS_PER_TOKEN;
      return { tokenCount, tps, charsPerSec };
    });
  }

  getWorkspaceRoundedStreamingTps(workspaceId: string): number | null {
    const stats = this.getWorkspaceStreamingStats(workspaceId);
    return stats != null && stats.tps > 0 ? Math.round(stats.tps) : null;
  }

  subscribeStreamingStats(workspaceId: string, listener: () => void): () => void {
    return this.streamingStatsStore.subscribeKey(workspaceId, listener);
  }

  /**
   * Subscribe to backend timing stats snapshots for a workspace.
   */

  private subscribeToStats(workspaceId: string): void {
    if (!this.client) {
      return;
    }

    // Only subscribe for registered workspaces when we have at least one UI consumer.
    if (!this.isWorkspaceRegistered(workspaceId)) {
      return;
    }
    if ((this.statsListenerCounts.get(workspaceId) ?? 0) <= 0) {
      return;
    }

    // Skip if already subscribed
    if (this.statsUnsubscribers.has(workspaceId)) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    let iterator: AsyncIterator<WorkspaceStatsSnapshot> | null = null;

    (async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        const subscribedIterator = await this.client!.workspace.stats.subscribe(
          { workspaceId },
          { signal }
        );
        iterator = subscribedIterator;

        for await (const snapshot of subscribedIterator) {
          if (signal.aborted) break;
          queueMicrotask(() => {
            if (signal.aborted) {
              return;
            }
            this.workspaceStats.set(workspaceId, snapshot);
            this.statsStore.bump(workspaceId);
          });
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return;
        console.warn(`[WorkspaceStore] Error in stats subscription for ${workspaceId}:`, error);
      }
    })();

    this.statsUnsubscribers.set(workspaceId, () => {
      controller.abort();
      void iterator?.return?.();
    });
  }

  private subscribeToTimeline(workspaceId: string): void {
    const client = this.client;
    if (
      !client ||
      !this.isWorkspaceRegistered(workspaceId) ||
      (this.timelineListenerCounts.get(workspaceId) ?? 0) <= 0 ||
      this.timelineUnsubscribers.has(workspaceId)
    ) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    let iterator: AsyncIterator<TimelineSubscriptionEvent> | null = null;

    (async () => {
      try {
        const subscribedIterator = await client.workspace.timeline.subscribe(
          { workspaceId },
          { signal }
        );
        iterator = subscribedIterator;
        if (signal.aborted) {
          await subscribedIterator.return?.();
          return;
        }

        for await (const update of subscribedIterator) {
          if (signal.aborted) break;
          queueMicrotask(() => {
            if (signal.aborted) return;

            // The snapshot is the initial page: it establishes pagination, and an empty one still
            // has to mark the timeline initialized so the panel can render its empty state.
            if (update.type === "snapshot") {
              this.workspaceTimelines.set(workspaceId, {
                events: update.events,
                nextCursor: update.nextCursor,
                hasOlder: update.hasOlder,
                initialized: true,
                loadingOlder: false,
                loadError: null,
                loadErrorKind: null,
              });
              this.timelineStore.bump(workspaceId);
              return;
            }

            if (update.events.length === 0) return;
            const current = this.workspaceTimelines.get(workspaceId) ?? EMPTY_TIMELINE_SNAPSHOT;
            const events = mergeTimelineEvents(update.events, current.events);
            this.workspaceTimelines.set(workspaceId, { ...current, events, initialized: true });
            this.timelineStore.bump(workspaceId);
          });
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return;
        console.warn(`[WorkspaceStore] Error in timeline subscription for ${workspaceId}:`, error);
        this.workspaceTimelines.set(workspaceId, {
          ...(this.workspaceTimelines.get(workspaceId) ?? EMPTY_TIMELINE_SNAPSHOT),
          initialized: true,
          loadError: error instanceof Error ? error.message : "Failed to load timeline",
          loadErrorKind: "subscription",
        });
        this.timelineStore.bump(workspaceId);
      }
    })();

    this.timelineUnsubscribers.set(workspaceId, () => {
      controller.abort();
      void iterator?.return?.();
    });
  }

  /**
   * Cancel any pending idle state bump for a workspace.
   * Used when immediate state visibility is needed (e.g., stream-end).
   * Just cancels the callback - the caller will bump() immediately after.
   */
  private cancelPendingIdleBump(workspaceId: string): void {
    const handle = this.deltaIdleHandles.get(workspaceId);
    if (handle) {
      if (typeof cancelIdleCallback === "function") {
        cancelIdleCallback(handle);
      } else {
        // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
        clearTimeout(handle as unknown as number);
      }
      this.deltaIdleHandles.delete(workspaceId);
    }
    this.idleBumpPreludes.delete(workspaceId);
  }

  /**
   * Track stream completion telemetry
   */
  private trackStreamCompletedTelemetry(
    data: {
      metadata: {
        model: string;
        usage?: { outputTokens?: number };
        duration?: number;
      };
    },
    wasInterrupted: boolean
  ): void {
    const { metadata } = data;
    const durationSecs = metadata.duration ? metadata.duration / 1000 : 0;
    const outputTokens = metadata.usage?.outputTokens ?? 0;

    // trackStreamCompleted handles rounding internally
    trackStreamCompleted(metadata.model, wasInterrupted, durationSecs, outputTokens);
  }

  /**
   * Check if any workspace's recency changed and bump global recency if so.
   * Uses cached recency values from aggregators for O(1) comparison per workspace.
   */
  private checkAndBumpRecencyIfChanged(): void {
    let recencyChanged = false;

    for (const workspaceId of this.aggregators.keys()) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      const aggregator = this.aggregators.get(workspaceId)!;
      const currentRecency = aggregator.getRecencyTimestamp();
      const cachedRecency = this.recencyCache.get(workspaceId);

      if (currentRecency !== cachedRecency) {
        this.recencyCache.set(workspaceId, currentRecency);
        recencyChanged = true;
      }
    }

    if (recencyChanged) {
      this.derived.bump("recency");
    }
  }

  private cleanupStaleLiveToolState(
    workspaceId: string,
    aggregator: StreamingMessageAggregator
  ): void {
    const transient = this.chatTransientState.get(workspaceId);
    if (!transient) return;
    if (
      transient.liveBashOutput.size === 0 &&
      transient.sandboxApprovals.size === 0 &&
      transient.liveWorkflowRuns.size === 0
    ) {
      return;
    }

    const activeBashToolCallIds = new Set<string>();
    const activeWorkflowToolCallIds = new Set<string>();
    const collectToolCallId = (toolName: string, toolCallId: string) => {
      if (toolName === "bash") {
        activeBashToolCallIds.add(toolCallId);
      }
      if (isWorkflowRunEmittingToolName(toolName)) {
        activeWorkflowToolCallIds.add(toolCallId);
      }
    };
    for (const msg of aggregator.getDisplayedMessages()) {
      if (msg.type !== "tool") continue;

      collectToolCallId(msg.toolName, msg.toolCallId);
      // A bash row's bridged calls key their live state (a bridged workflow_run's
      // run) by their own call ids; without collecting them the sweep would prune
      // that state mid-run.
      for (const nested of msg.nestedCalls ?? []) {
        collectToolCallId(nested.toolName, nested.toolCallId);
      }
    }

    deleteInactiveToolCalls(transient.liveBashOutput, activeBashToolCallIds);
    deleteInactiveToolCalls(transient.sandboxApprovals, activeBashToolCallIds);
    deleteInactiveToolCalls(transient.liveWorkflowRuns, activeWorkflowToolCallIds);
  }

  /**
   * Subscribe to store changes (any workspace).
   * Delegates to MapStore's subscribeAny.
   */
  subscribe = this.states.subscribeAny;

  /**
   * Subscribe to derived state changes (recency, etc.).
   * Use for hooks that depend on derived.bump() rather than states.bump().
   */
  subscribeDerived = this.derived.subscribeAny;

  /**
   * Subscribe to changes for a specific workspace.
   * Only notified when this workspace's state changes.
   */
  subscribeKey = (workspaceId: string, listener: () => void) => {
    return this.states.subscribeKey(workspaceId, listener);
  };

  getBashToolLiveOutput(workspaceId: string, toolCallId: string): LiveBashOutputView | null {
    const state = this.chatTransientState.get(workspaceId)?.liveBashOutput.get(toolCallId);

    // Important: return the stored object reference so useSyncExternalStore sees a stable snapshot.
    // (Returning a fresh object every call can trigger an infinite re-render loop.)
    return state ?? null;
  }

  private applySandboxApproval(workspaceId: string, data: BashSandboxApprovalEvent): void {
    const approvals = this.assertChatTransientState(workspaceId).sandboxApprovals;
    if (data.pending) {
      const { toolCallId, script, reason, timestamp } = data;
      approvals.set(toolCallId, { workspaceId, toolCallId, script, reason, timestamp });
    } else if (!approvals.delete(data.toolCallId)) {
      return;
    }
    // Low-frequency, and the user acts on it: bump at once like task-created.
    this.states.bump(workspaceId);
  }

  getBashSandboxApproval(workspaceId: string, toolCallId: string): BashSandboxApprovalView | null {
    return this.chatTransientState.get(workspaceId)?.sandboxApprovals.get(toolCallId) ?? null;
  }

  /** The toolCallId of the newest approval the workspace waits for; the shortcuts answer it. */
  getLatestBashSandboxApprovalToolCallId(workspaceId: string): string | null {
    const approvals = this.chatTransientState.get(workspaceId)?.sandboxApprovals;
    let latest: { toolCallId: string; timestamp: number } | null = null;
    for (const [toolCallId, approval] of approvals ?? []) {
      if (latest === null || approval.timestamp >= latest.timestamp) {
        latest = { toolCallId, timestamp: approval.timestamp };
      }
    }
    return latest?.toolCallId ?? null;
  }

  getTaskToolParallelSlotWait(workspaceId: string, toolCallId: string): ParallelSlotWait | null {
    return this.chatTransientState.get(workspaceId)?.parallelSlotWaits.get(toolCallId) ?? null;
  }

  getTaskToolLiveTaskIds(workspaceId: string, toolCallId: string): string[] | null {
    const taskIds = this.chatTransientState.get(workspaceId)?.liveTaskIds.get(toolCallId);
    return taskIds ?? null;
  }

  /**
   * Assert that workspace exists and return its aggregator.
   * Centralized assertion for all workspace access methods.
   */
  private assertGet(workspaceId: string): StreamingMessageAggregator {
    const aggregator = this.aggregators.get(workspaceId);
    assert(aggregator, `Workspace ${workspaceId} not found - must call addWorkspace() first`);
    return aggregator;
  }

  private assertChatTransientState(workspaceId: string): WorkspaceChatTransientState {
    const state = this.chatTransientState.get(workspaceId);
    assert(state, `Workspace ${workspaceId} not found - must call addWorkspace() first`);
    return state;
  }

  private deriveHistoryPaginationState(
    aggregator: StreamingMessageAggregator,
    hasOlderOverride?: boolean
  ): WorkspaceHistoryPaginationState {
    for (const message of aggregator.getAllMessages()) {
      const historySequence = message.metadata?.historySequence;
      if (
        typeof historySequence !== "number" ||
        !Number.isInteger(historySequence) ||
        historySequence < 0
      ) {
        continue;
      }

      // The server's caught-up payload is authoritative for full replays because
      // display-only messages can skip early historySequence rows. When legacy
      // payloads omit hasOlderHistory, only infer older pages when the oldest
      // loaded message is a durable compaction boundary marker (a concrete signal
      // that this replay started mid-history), not merely historySequence > 0.
      const hasOlder =
        hasOlderOverride ?? (historySequence > 0 && isDurableCompactionBoundaryMarker(message));
      return {
        nextCursor: hasOlder
          ? {
              beforeHistorySequence: historySequence,
              beforeMessageId: message.id,
            }
          : null,
        hasOlder,
        loading: false,
      };
    }

    if (hasOlderOverride !== undefined) {
      return {
        nextCursor: null,
        hasOlder: hasOlderOverride,
        loading: false,
      };
    }

    return createInitialHistoryPaginationState();
  }

  /**
   * Get state for a specific workspace.
   * Lazy computation - only runs when version changes.
   *
   * REQUIRES: Workspace must have been added via addWorkspace() first.
   */
  getWorkspaceState(workspaceId: string): WorkspaceState {
    return this.states.get(workspaceId, () => {
      const aggregator = this.assertGet(workspaceId);

      const hasMessages = aggregator.hasMessages();
      const displayedMessages = aggregator.getDisplayedMessages();
      const hasRunningInitMessage = displayedMessages.some(
        (message) => message.type === "workspace-init" && message.status === "running"
      );
      const transient = this.assertChatTransientState(workspaceId);
      const historyPagination =
        this.historyPagination.get(workspaceId) ?? createInitialHistoryPaginationState();
      const hasInterruptibleActiveStream = aggregator.hasInterruptibleActiveStream();
      const activity = this.workspaceActivity.get(workspaceId);
      // "Active" here means "has a live onChat subscription" (routed or pinned side chat).
      const isActiveWorkspace = this.onChatControllers.has(workspaceId);
      const messages = aggregator.getAllMessages();
      const metadata = this.workspaceMetadata.get(workspaceId);
      const pendingStreamStartTime = aggregator.getPendingStreamStartTime();
      const streamLifecycle = aggregator.getStreamLifecycle();
      const bufferedActiveStreamStart =
        isActiveWorkspace && !transient.caughtUp
          ? getBufferedActiveStreamStart(transient.pendingStreamEvents)
          : null;
      // Trust the live aggregator only when it is both active AND has finished
      // replaying historical events (caughtUp). During the replay window after a
      // workspace switch, the aggregator is cleared and re-hydrating; fall back to
      // the activity snapshot so the UI continues to reflect the last known state.
      //
      // Replayed stream-start events arrive on onChat before the authoritative caught-up marker.
      // Surface that buffered active-stream context immediately so the transcript tail can show the
      // live streaming barrier during hydration instead of inserting it a moment later.
      //
      // For non-active workspaces, the aggregator's activeStreams may be stale since
      // they don't receive stream-end events when unsubscribed from onChat. Prefer the
      // activity snapshot's streaming state, which is updated via the lightweight activity
      // subscription for all workspaces.
      const useAggregatorState = isActiveWorkspace && transient.caughtUp;
      const { canInterrupt, currentModel, currentThinkingLevel } = resolveWorkspaceStreamIdentity({
        aggregator,
        useAggregatorState,
        hasInterruptibleActiveStream,
        bufferedActiveStreamStart,
        activity,
      });
      const activePendingStreamStartTime = isActiveWorkspace ? pendingStreamStartTime : null;
      const recencyTimestamp = mergeRecencyTimestamp(
        aggregator.getRecencyTimestamp(),
        activity?.recency
      );
      // Keep the startup barrier mounted until stream-start makes the turn interruptible;
      // stream-lifecycle can report "streaming" slightly earlier.
      const isStreamStarting =
        isActiveWorkspace &&
        !canInterrupt &&
        (streamLifecycle?.phase === "preparing" || activePendingStreamStartTime !== null);
      const { isHydratingTranscript, isTranscriptStale, isIncrementalCatchUp } =
        resolveTranscriptHydrationState({
          aggregator,
          transient,
          isActiveWorkspace,
          hasRunningInitMessage,
          displayedMessages,
        });
      const aggregatorTodos = aggregator.getCurrentTodos();
      const agentStatus = resolveSidebarAgentStatus({
        useAggregatorState,
        activity,
        // A finished plan stays in the TODO chip until the next turn starts. Between turns the
        // sidebar keeps the agent's own status (its status_set, or the AI summary) instead of
        // the plan's last step, as when the plan cleared at the turn's end.
        todos: canInterrupt || !isTodoListFinished(aggregatorTodos) ? aggregatorTodos : EMPTY_TODOS,
        // A plain getter: reading it for inactive workspaces too has no side effect.
        aggregatorAgentStatus: aggregator.getAgentStatus(),
      });
      const activeWorkflowRunIds = activity?.activeWorkflowRunIds ?? EMPTY_ACTIVE_WORKFLOW_RUN_IDS;
      const activeWorkflowRunCount = activity?.activeWorkflowRunCount ?? 0;
      const goal = activity?.goal ?? null;

      return {
        name: metadata?.name ?? workspaceId, // Fall back to ID if metadata missing
        messages: displayedMessages,
        queuedMessage: transient.queuedMessage,
        heldInputs: this.visibleHeldInputs(workspaceId, transient.heldInputs),
        canInterrupt,
        isCompacting: aggregator.isCompacting(),
        isStreamStarting,
        awaitingUserQuestion: aggregator.hasAwaitingUserQuestion(),
        loading: !hasMessages && !hasRunningInitMessage && !transient.caughtUp,
        isTranscriptCaughtUp: transient.caughtUp && transient.historyVerified,
        transcriptReplayFailed: transient.replayFailed,
        isHydratingTranscript,
        isTranscriptStale,
        isIncrementalCatchUp,
        hasOlderHistory: historyPagination.hasOlder,
        loadingOlderHistory: historyPagination.loading,
        muxMessages: messages,
        currentModel,
        currentThinkingLevel,
        recencyTimestamp,
        todos: aggregatorTodos,
        loadedSkills: aggregator.getLoadedSkills(),
        skillLoadErrors: aggregator.getSkillLoadErrors(),
        lastAbortReason: aggregator.getLastAbortReason(),
        agentStatus,
        activeWorkflowRunIds,
        activeWorkflowRunCount,
        ...getActivityBashWakeCounts(activity),
        pendingStreamStartTime,
        pendingStreamModel: aggregator.getPendingStreamModel(),
        autoRetryStatus: transient.autoRetryStatus,
        runtimeStatus: aggregator.getRuntimeStatus(),
        goal,
      };
    });
  }

  getWorkspaceShellStatus(workspaceId: string): WorkspaceShellStatus {
    const aggregator = this.assertGet(workspaceId);
    const transient = this.assertChatTransientState(workspaceId);
    const hasMessages = aggregator.hasMessages();
    const isActiveWorkspace = this.onChatControllers.has(workspaceId);

    // Keep this selector lighter than getWorkspaceState(): the shell only needs enough
    // state to decide placeholder vs mounted chat. Avoid rebuilding the full displayed
    // transcript on every streaming delta unless init/hydration placeholder behavior needs it.
    const hasRunningInitMessage =
      !hasMessages || (isActiveWorkspace && transient.isHydratingTranscript && !transient.caughtUp)
        ? aggregator
            .getDisplayedMessages()
            .some((message) => message.type === "workspace-init" && message.status === "running")
        : false;

    const activity = this.workspaceActivity.get(workspaceId);
    const hasInterruptibleActiveStream = aggregator.hasInterruptibleActiveStream();
    const pendingStreamStartTime = aggregator.getPendingStreamStartTime();
    const streamLifecycle = aggregator.getStreamLifecycle();
    const bufferedActiveStreamStart =
      isActiveWorkspace && !transient.caughtUp
        ? getBufferedActiveStreamStart(transient.pendingStreamEvents)
        : null;
    const useAggregatorState = isActiveWorkspace && transient.caughtUp;
    const canInterrupt = useAggregatorState
      ? hasInterruptibleActiveStream
      : bufferedActiveStreamStart !== null
        ? true
        : (activity?.streaming ?? hasInterruptibleActiveStream);
    const activePendingStreamStartTime = isActiveWorkspace ? pendingStreamStartTime : null;
    // Match getWorkspaceState so the shell does not flash between lifecycle and stream-start.
    const isStreamStarting =
      isActiveWorkspace &&
      !canInterrupt &&
      (streamLifecycle?.phase === "preparing" || activePendingStreamStartTime !== null);
    const isHydratingTranscript =
      isActiveWorkspace &&
      transient.isHydratingTranscript &&
      !transient.caughtUp &&
      !hasRunningInitMessage;
    const loading = !hasMessages && !hasRunningInitMessage && !transient.caughtUp;

    const cached = this.workspaceShellStatusCache.get(workspaceId);
    if (
      cached?.loading === loading &&
      cached.isHydratingTranscript === isHydratingTranscript &&
      cached.isStreamStarting === isStreamStarting
    ) {
      return cached;
    }

    const next = { loading, isHydratingTranscript, isStreamStarting };
    this.workspaceShellStatusCache.set(workspaceId, next);
    return next;
  }

  // Cache sidebar state objects to return stable references
  private sidebarStateCache = new Map<string, WorkspaceSidebarState>();
  // Map from workspaceId -> the WorkspaceState reference used to compute sidebarStateCache.
  // React's useSyncExternalStore may call getSnapshot() multiple times per render; this
  // ensures getWorkspaceSidebarState() returns a referentially stable snapshot for a given
  // MapStore version even when timingStats would otherwise change via Date.now().
  private sidebarStateSourceState = new Map<string, WorkspaceState>();

  /**
   * The open chat answers from its transcript. Any other chat gets no transcript events, so its
   * activity answers. While that chat streams, the activity also corrects a transcript that still
   * shows a question from when the chat was open; without a stream (a restart cut the turn), the
   * transcript is the only record of the question.
   */
  private isAwaitingUserQuestion(workspaceId: string, fullState: WorkspaceState): boolean {
    if (this.isOnChatSubscriptionActive(workspaceId) && fullState.isTranscriptCaughtUp) {
      return fullState.awaitingUserQuestion;
    }
    const activity = this.workspaceActivity.get(workspaceId);
    return (
      activity?.awaitingUserQuestion === true ||
      (activity?.streaming !== true && fullState.awaitingUserQuestion)
    );
  }

  /**
   * Get sidebar state for a workspace (subset of full state).
   * Returns cached reference if values haven't changed.
   * This is critical for useSyncExternalStore - must return stable references.
   */
  getWorkspaceSidebarState(workspaceId: string): WorkspaceSidebarState {
    const fullState = this.getWorkspaceState(workspaceId);
    const isStarting = fullState.isStreamStarting;
    const terminalActivity = this.workspaceTerminalActivity.get(workspaceId);
    const terminalActiveCount = terminalActivity?.activeCount ?? 0;
    const terminalSessionCount = terminalActivity?.totalSessions ?? 0;

    const cached = this.sidebarStateCache.get(workspaceId);
    if (cached && this.sidebarStateSourceState.get(workspaceId) === fullState) {
      return cached;
    }

    const awaitingUserQuestion = this.isAwaitingUserQuestion(workspaceId, fullState);

    // Return cached if values match.
    // Note: timingStats/sessionStats are intentionally excluded - they change on every
    // streaming token and sidebar items don't use them. Components needing timing should
    // use useWorkspaceStatsSnapshot() which has its own subscription.
    if (
      cached?.canInterrupt === fullState.canInterrupt &&
      cached.isStarting === isStarting &&
      cached.awaitingUserQuestion === awaitingUserQuestion &&
      cached.lastAbortReason === fullState.lastAbortReason &&
      cached.currentModel === fullState.currentModel &&
      cached.pendingStreamModel === fullState.pendingStreamModel &&
      cached.recencyTimestamp === fullState.recencyTimestamp &&
      cached.loadedSkills === fullState.loadedSkills &&
      cached.skillLoadErrors === fullState.skillLoadErrors &&
      cached.agentStatus === fullState.agentStatus &&
      cached.activeWorkflowRunIds === fullState.activeWorkflowRunIds &&
      cached.activeWorkflowRunCount === fullState.activeWorkflowRunCount &&
      sameBashWakeCounts(cached, fullState) &&
      cached.terminalActiveCount === terminalActiveCount &&
      cached.terminalSessionCount === terminalSessionCount &&
      cached.goal === fullState.goal
    ) {
      // Even if we re-use the cached object, mark it as derived from the current
      // WorkspaceState so repeated getSnapshot() reads during this render are stable.
      this.sidebarStateSourceState.set(workspaceId, fullState);
      return cached;
    }

    // Create and cache new state
    const newState: WorkspaceSidebarState = {
      canInterrupt: fullState.canInterrupt,
      isStarting,
      awaitingUserQuestion,
      lastAbortReason: fullState.lastAbortReason,
      currentModel: fullState.currentModel,
      pendingStreamModel: fullState.pendingStreamModel,
      recencyTimestamp: fullState.recencyTimestamp,
      loadedSkills: fullState.loadedSkills,
      skillLoadErrors: fullState.skillLoadErrors,
      agentStatus: fullState.agentStatus,
      activeWorkflowRunIds: fullState.activeWorkflowRunIds,
      activeWorkflowRunCount: fullState.activeWorkflowRunCount,
      activeBashMonitorCount: fullState.activeBashMonitorCount,
      activeBashExitWakeCount: fullState.activeBashExitWakeCount,
      terminalActiveCount,
      terminalSessionCount,
      goal: fullState.goal,
    };
    this.sidebarStateCache.set(workspaceId, newState);
    this.sidebarStateSourceState.set(workspaceId, fullState);
    return newState;
  }

  /**
   * A composer applied a restore naming these held inputs (#4448): hide them now (the composer
   * shows the restored draft), and once `durable` resolves true (the draft write is confirmed by
   * the backend) ask the backend to drop its copy. If the draft is not durable or the backend
   * refuses, show them again: a visible duplicate of what the composer holds is recoverable, a
   * hidden held copy is not.
   */
  acceptRestoredHeldInputs(
    workspaceId: string,
    heldInputIds: readonly string[],
    durable: Promise<boolean>
  ): void {
    assert(workspaceId.length > 0, "acceptRestoredHeldInputs requires a workspaceId");
    assert(heldInputIds.length > 0, "acceptRestoredHeldInputs requires held input ids");
    this.acceptedRestoreHeldInputs.set(
      workspaceId,
      new Set([...(this.acceptedRestoreHeldInputs.get(workspaceId) ?? []), ...heldInputIds])
    );
    this.states.bump(workspaceId);

    durable.then(
      (isDurable) => {
        if (isDurable) {
          this.discardRestoredHeldInputs(workspaceId, heldInputIds);
          return;
        }
        for (const heldInputId of heldInputIds) {
          this.showRestoredHeldInputAgain(workspaceId, heldInputId, "restored draft not durable");
        }
      },
      (error: unknown) => {
        for (const heldInputId of heldInputIds) {
          this.showRestoredHeldInputAgain(workspaceId, heldInputId, error);
        }
      }
    );
  }

  private discardRestoredHeldInputs(workspaceId: string, heldInputIds: readonly string[]): void {
    const client = this.client;
    for (const heldInputId of heldInputIds) {
      if (!client) {
        this.showRestoredHeldInputAgain(workspaceId, heldInputId, "no ORPC client");
        continue;
      }
      client.workspace.discardHeldInput({ workspaceId, heldInputId }).then(
        (result) => {
          if (!result.success) {
            this.showRestoredHeldInputAgain(workspaceId, heldInputId, result.error);
          }
        },
        (error: unknown) => this.showRestoredHeldInputAgain(workspaceId, heldInputId, error)
      );
    }
  }

  private showRestoredHeldInputAgain(workspaceId: string, heldInputId: string, reason: unknown) {
    console.warn(
      `[WorkspaceStore] Could not release held input ${heldInputId} for ${workspaceId}:`,
      reason
    );
    const accepted = this.acceptedRestoreHeldInputs.get(workspaceId);
    if (!accepted?.has(heldInputId)) return;
    const remaining = [...accepted].filter((id) => id !== heldInputId);
    if (remaining.length === 0) this.acceptedRestoreHeldInputs.delete(workspaceId);
    else this.acceptedRestoreHeldInputs.set(workspaceId, new Set(remaining));
    this.states.bump(workspaceId);
  }

  /** The backend's held inputs minus those a composer took (stable array per input). */
  private visibleHeldInputs(workspaceId: string, raw: readonly HeldInput[]): readonly HeldInput[] {
    const accepted = this.acceptedRestoreHeldInputs.get(workspaceId);
    if (accepted === undefined || raw.length === 0) return raw;
    const cached = this.visibleHeldInputsCache.get(workspaceId);
    if (cached?.raw === raw && cached.accepted === accepted) return cached.visible;
    const filtered = raw.filter((input) => !accepted.has(input.id));
    const visible =
      filtered.length === raw.length ? raw : filtered.length > 0 ? filtered : NO_HELD_INPUTS;
    this.visibleHeldInputsCache.set(workspaceId, { raw, accepted, visible });
    return visible;
  }

  /**
   * Clear timing stats for a workspace.
   *
   * - Clears backend-persisted timing file (session-timing.json) when available.
   */
  clearTimingStats(workspaceId: string): void {
    if (this.client) {
      this.client.workspace.stats
        .clear({ workspaceId })
        .then((result) => {
          if (!result.success) {
            console.warn(`Failed to clear timing stats for ${workspaceId}:`, result.error);
            return;
          }

          this.workspaceStats.delete(workspaceId);
          this.statsStore.bump(workspaceId);
        })
        .catch((error) => {
          console.warn(`Failed to clear timing stats for ${workspaceId}:`, error);
        });
    }
  }

  /**
   * Get all workspace states as a Map.
   * Returns a new Map on each call - not cached/reactive.
   * Used by imperative code, not for React subscriptions.
   */
  getAllStates(): Map<string, WorkspaceState> {
    const allStates = new Map<string, WorkspaceState>();
    for (const workspaceId of this.aggregators.keys()) {
      allStates.set(workspaceId, this.getWorkspaceState(workspaceId));
    }
    return allStates;
  }

  /**
   * Get recency timestamps for all workspaces (for sorting in command palette).
   * Derived on-demand from individual workspace states.
   */
  getWorkspaceRecency(): Record<string, number> {
    return this.derived.get("recency", () => {
      const timestamps: Record<string, number> = {};
      for (const workspaceId of this.aggregators.keys()) {
        const state = this.getWorkspaceState(workspaceId);
        if (state.recencyTimestamp !== null) {
          timestamps[workspaceId] = state.recencyTimestamp;
        }
      }
      return timestamps;
    }) as Record<string, number>;
  }

  getActiveGoalCount(): number {
    return this.activeGoalCount;
  }

  subscribeActiveGoalCount = (listener: () => void) => {
    return this.activeGoalCountStore.subscribeKey("count", listener);
  };

  /**
   * Get aggregator for a workspace (used by components that need direct access).
   * Returns undefined if workspace does not exist.
   */
  getAggregator(workspaceId: string): StreamingMessageAggregator | undefined {
    return this.aggregators.get(workspaceId);
  }

  /**
   * Clear stored abort reason so manual retries can re-enable auto-retry.
   */
  clearLastAbortReason(workspaceId: string): void {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return;
    }
    aggregator.clearLastAbortReason();
    this.states.bump(workspaceId);
  }

  /** Loads the page before the oldest loaded row: a bounded (windowed) page of the epoch (#4961). */
  async loadOlderHistory(workspaceId: string): Promise<HistoryLoadResult> {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "loadOlderHistory requires a non-empty workspaceId"
    );

    const client = this.client;
    if (!client) {
      console.warn(`[WorkspaceStore] Cannot load older history for ${workspaceId}: no ORPC client`);
      return "unavailable";
    }

    const paginationState = this.historyPagination.get(workspaceId);
    if (!paginationState) {
      console.warn(
        `[WorkspaceStore] Cannot load older history for ${workspaceId}: pagination state is not initialized`
      );
      return "unavailable";
    }

    if (!paginationState.hasOlder) {
      return "exhausted";
    }
    if (paginationState.loading) {
      return "busy";
    }

    if (!this.aggregators.has(workspaceId)) {
      console.warn(
        `[WorkspaceStore] Cannot load older history for ${workspaceId}: workspace is not registered`
      );
      return "unavailable";
    }

    const requestedCursor = paginationState.nextCursor
      ? {
          beforeHistorySequence: paginationState.nextCursor.beforeHistorySequence,
          beforeMessageId: paginationState.nextCursor.beforeMessageId,
        }
      : null;

    this.historyPagination.set(workspaceId, {
      nextCursor: requestedCursor,
      hasOlder: paginationState.hasOlder,
      loading: true,
    });
    this.states.bump(workspaceId);

    try {
      let result = await client.workspace.history.loadMore({
        workspaceId,
        cursor: requestedCursor,
        windowed: true,
      });
      if (result.notPageable === true) {
        // The rows before the cursor cannot be cut into bounded pages: today's unbounded page
        // for the same cursor is contiguous with what this client holds. Accepted limitation:
        // such sessions (rare) load the rest of the epoch at once.
        console.debug(
          `[WorkspaceStore] windowed loadMore not pageable for ${workspaceId}; loading an unbounded page`
        );
        result = await client.workspace.history.loadMore({ workspaceId, cursor: requestedCursor });
      }

      const aggregator = this.aggregators.get(workspaceId);
      const latestPagination = this.historyPagination.get(workspaceId);
      if (
        !aggregator ||
        !latestPagination ||
        !latestPagination.loading ||
        !areHistoryPaginationCursorsEqual(latestPagination.nextCursor, requestedCursor)
      ) {
        return "busy";
      }

      if (result.hasOlder) {
        assert(
          result.nextCursor,
          `[WorkspaceStore] loadMore for ${workspaceId} returned hasOlder=true without nextCursor`
        );
      }

      const historicalMessages = result.messages.filter(isMuxMessage);
      const ignoredCount = result.messages.length - historicalMessages.length;
      if (ignoredCount > 0) {
        console.warn(
          `[WorkspaceStore] Ignoring ${ignoredCount} non-message history rows for ${workspaceId}`
        );
      }

      requestToolCardsForRows(historicalMessages);
      // Bash-only: the page's side-log records, so its bash cards show their attachments.
      aggregator.loadBridgeCalls(result.bridgeCalls);
      if (historicalMessages.length > 0) {
        aggregator.loadHistoricalMessages(historicalMessages, false, {
          mode: "append",
          skipDerivedState: true,
        });
        this.consumerManager.scheduleCalculation(workspaceId, aggregator);
      }
      if (!result.hasOlder || historicalMessages.some(isDurableCompactionBoundaryMarker)) {
        aggregator.markEpochStartLoaded();
      }

      this.historyPagination.set(workspaceId, {
        nextCursor: result.nextCursor,
        hasOlder: result.hasOlder,
        loading: false,
      });
      if (historicalMessages.length > 0) {
        this.lastUserPromptStore.bump(workspaceId);
        // The per-turn prompt-cache table reads the aggregator's messages: older turns
        // must show without waiting for an unrelated usage update.
        this.usageStore.bump(workspaceId);
      }
      return "loaded";
    } catch (error) {
      console.error(`[WorkspaceStore] Failed to load older history for ${workspaceId}:`, error);

      const latestPagination = this.historyPagination.get(workspaceId);
      if (latestPagination) {
        this.historyPagination.set(workspaceId, {
          ...latestPagination,
          loading: false,
        });
      }
      return "failed";
    } finally {
      if (this.isWorkspaceRegistered(workspaceId)) {
        this.states.bump(workspaceId);
      }
    }
  }

  /**
   * Content evidence for editing `editMessageId`: the shared truncation rule and range
   * fingerprint (`buildHistoryEditPrecondition`) over the committed rows this client holds.
   * The active stream's row is evidence fenced by identity only (its persisted form is the
   * placeholder the edit's interruption deletes — see `getHistoryEvidenceMessages`); a row the
   * aggregator fabricated locally (a pre-stream error's synthetic assistant row has no
   * persisted counterpart) is not. Committed rows keep their `partial` flag on both sides, so
   * they stay in. Returns undefined when the edited row is not held: the edit cannot be fenced
   * and must not start.
   */
  captureHistoryEditPrecondition(
    workspaceId: string,
    editMessageId: string
  ): HistoryEditPrecondition | undefined {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "captureHistoryEditPrecondition requires a non-empty workspaceId"
    );
    assert(
      typeof editMessageId === "string" && editMessageId.length > 0,
      "captureHistoryEditPrecondition requires a non-empty editMessageId"
    );
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return undefined;
    }
    return buildHistoryEditPrecondition(aggregator.getHistoryEvidenceMessages(), editMessageId);
  }

  /**
   * Re-read the transcript after the backend refused an edit with `history-changed`, so the
   * composer can offer a fresh precondition for an explicit re-send. One logical request per
   * workspace; a newer request supersedes the pending one.
   *
   * Lifecycle: aborts the in-flight onChat attempt so the loop re-subscribes (since cursor →
   * validated or downgraded to full) and owns every retry attempt the loop makes until it
   * settles — a `failed` caught-up keeps the request pending through the loop's backoff. Once
   * an owned attempt lands a `complete` full/since caught-up, rows below the server replay
   * window are discarded and re-paged with fresh reads until a page holds a sequence at or
   * below `throughSequence - 1` (one predecessor row so the snapshot rule can be re-evaluated)
   * or history is exhausted. Exactly one outcome is delivered:
   * - `refreshed`: baseline + pages landed and the edited row is held (candidate captured
   *   from that snapshot);
   * - `target-not-found`: fresh reads covered every sequence the edited row could have and it
   *   is gone (only a successful exhaustive read yields this);
   * - `failed`: an older-page read failed/was unavailable, or the subscription loop ended
   *   without delivering a baseline (retryable replay failures are not terminal);
   * - `superseded`: a newer request for the workspace replaced it;
   * - `cancelled`: workspace switch, `cancelTranscriptRefresh`, or disposal — settled
   *   synchronously so no waiter outlives the composer that asked.
   */
  requestTranscriptRefresh(
    workspaceId: string,
    options: { throughSequence: number; editMessageId: string }
  ): Promise<TranscriptRefreshOutcome> {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "requestTranscriptRefresh requires a non-empty workspaceId"
    );
    assert(
      typeof options.editMessageId === "string" && options.editMessageId.length > 0,
      "requestTranscriptRefresh requires a non-empty editMessageId"
    );
    assert(
      Number.isInteger(options.throughSequence) && options.throughSequence >= 0,
      "requestTranscriptRefresh requires a non-negative integer throughSequence"
    );

    // Exactly one pending request per workspace: the newer one wins.
    this.settleTranscriptRefresh(workspaceId, { kind: "superseded" });
    assert(
      !this.transcriptRefreshRequests.has(workspaceId),
      "a superseded refresh request must leave the workspace slot empty"
    );

    const { promise, resolve } = Promise.withResolvers<TranscriptRefreshOutcome>();
    const loopSignal = this.onChatControllers.get(workspaceId)?.signal ?? null;
    if (!loopSignal) {
      // Not subscribed: the composer that asked is no longer looking at this workspace.
      resolve({ kind: "cancelled" });
      return promise;
    }
    const request: TranscriptRefreshRequest = {
      workspaceId,
      throughSequence: options.throughSequence,
      editMessageId: options.editMessageId,
      loopSignal,
      settled: false,
      pass: null,
      resolve,
    };
    this.transcriptRefreshRequests.set(workspaceId, request);
    // Force a fresh attempt; the loop's next subscribe tags it as owned by this request.
    // Between attempts (backoff) there is nothing to abort and the next attempt is owned.
    this.currentOnChatAttempts.get(workspaceId)?.abort();
    return promise;
  }

  /** Settle a pending refresh request as `cancelled` (editing cancelled). No-op without one. */
  cancelTranscriptRefresh(workspaceId: string): void {
    assert(
      typeof workspaceId === "string" && workspaceId.length > 0,
      "cancelTranscriptRefresh requires a non-empty workspaceId"
    );
    this.settleTranscriptRefresh(workspaceId, { kind: "cancelled" });
  }

  private settleTranscriptRefresh(workspaceId: string, outcome: TranscriptRefreshOutcome): void {
    const request = this.transcriptRefreshRequests.get(workspaceId);
    if (!request) {
      return;
    }
    assert(!request.settled, "a pending refresh request is settled exactly once");
    request.settled = true;
    request.pass = null;
    this.transcriptRefreshRequests.delete(workspaceId);
    request.resolve(outcome);
  }

  /**
   * Runs after an owned attempt's complete caught-up: re-pages any pre-window range with fresh
   * reads, then settles the request from the resulting snapshot. A later owned caught-up
   * (the attempt died mid-pass and the loop recovered) starts a new pass; the older pass
   * yields at its next check.
   */
  private async runTranscriptRefreshPass(request: TranscriptRefreshRequest): Promise<void> {
    const { workspaceId, throughSequence } = request;
    const pass = {};
    request.pass = pass;
    const isCurrentPass = () =>
      !request.settled &&
      request.pass === pass &&
      this.transcriptRefreshRequests.get(workspaceId) === request;

    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      this.settleTranscriptRefresh(workspaceId, {
        kind: "failed",
        error: TRANSCRIPT_REFRESH_SUBSCRIPTION_ENDED_ERROR,
      });
      return;
    }

    const floor = aggregator.getEstablishedOldestHistorySequence();
    if (floor !== null && throughSequence < floor) {
      // The range starts in an earlier compaction epoch. A since replay verifies rows at and
      // above the window floor only; the paginated rows below it are cached copies, so drop
      // them and re-read from the floor down. Discarded rows prove older history exists even
      // when the cached pagination state had already reached the start.
      const discarded = aggregator.discardMessagesBelowSequence(floor);
      const previousPagination =
        this.historyPagination.get(workspaceId) ?? createInitialHistoryPaginationState();
      this.historyPagination.set(
        workspaceId,
        this.deriveHistoryPaginationState(aggregator, previousPagination.hasOlder || discarded > 0)
      );
      if (discarded > 0) {
        this.states.bump(workspaceId);
      }

      const lookbackSequence = throughSequence - 1;
      // Coverage is proven by a committed row (valid sequence) at or below the lookback: a
      // malformed sequence is not evidence here either, or it could end paging early and
      // report an existing target as gone.
      const hasLookbackRow = () =>
        aggregator.getAllMessages().some((message) => {
          const historySequence = message.metadata?.historySequence;
          return isNonNegativeInteger(historySequence) && historySequence <= lookbackSequence;
        });
      while (!hasLookbackRow()) {
        const result = await this.loadOlderHistory(workspaceId);
        if (!isCurrentPass()) return;
        if (result === "exhausted") break;
        if (result === "loaded") continue;
        if (result === "busy") {
          // Our own load lost to a pagination reset by a dying attempt: the loop is
          // retrying and the next owned caught-up starts a fresh pass. Otherwise another
          // caller's load is in flight; report it rather than guess when it ends.
          const transient = this.chatTransientState.get(workspaceId);
          if (!transient?.caughtUp) return;
          this.settleTranscriptRefresh(workspaceId, {
            kind: "failed",
            error: TRANSCRIPT_REFRESH_PAGE_BUSY_ERROR,
          });
          return;
        }
        // "failed" | "unavailable": a failure is never read as exhausted history.
        this.settleTranscriptRefresh(workspaceId, {
          kind: "failed",
          error: TRANSCRIPT_REFRESH_PAGE_READ_ERROR,
        });
        return;
      }
    }

    if (!isCurrentPass()) return;
    const candidate = this.captureHistoryEditPrecondition(workspaceId, request.editMessageId);
    if (candidate) {
      this.settleTranscriptRefresh(workspaceId, { kind: "refreshed", candidate });
      return;
    }
    // Every sequence the edited row could occupy was freshly read: the replay window covers
    // `throughSequence` when it is at/above the floor, and the pages above either reached
    // the predecessor row or the start of history. Only that successful coverage says gone.
    this.settleTranscriptRefresh(workspaceId, { kind: "target-not-found" });
  }

  subscribeToSpeech(workspaceId: string, sink: SpeechSink): () => void {
    if (isSessionTapeReplayRenderer()) return () => undefined;
    this.speech = { workspaceId, sink };
    return () => {
      if (this.speech?.sink === sink) this.speech = undefined;
    };
  }

  private interruptSpeech(workspaceId: string, scope: "playback" | "turn"): void {
    if (this.speech?.workspaceId !== workspaceId) return;
    if (scope === "turn") {
      this.speech.interruptedId = this.aggregators.get(workspaceId)?.getActiveStreamMessageId();
    }
    this.speech.sink.interrupt();
  }

  private forwardLiveSpeech(
    workspaceId: string,
    aggregator: StreamingMessageAggregator,
    event: WorkspaceChatMessage,
    caughtUp: boolean
  ): void {
    const speech = this.speech;
    if (speech?.workspaceId !== workspaceId || this.activeWorkspaceId !== workspaceId || !caughtUp)
      return;
    if ("replay" in event && event.replay === true) return;
    if (interruptsSpeech(event)) return this.interruptSpeech(workspaceId, "turn");
    speakActivePart(speech, event, aggregator);
  }

  /**
   * Mark the current active stream as "interrupting" (transient state).
   * Call this before invoking interruptStream so the UI shows "interrupting..."
   * immediately, avoiding a visual flash when the backend confirmation arrives.
   */
  setInterrupting(workspaceId: string): void {
    this.interruptSpeech(workspaceId, "turn");
    const aggregator = this.aggregators.get(workspaceId);
    if (aggregator) {
      aggregator.setInterrupting();
      this.states.bump(workspaceId);
    }
  }

  getWorkspaceStatsSnapshot(workspaceId: string): WorkspaceStatsSnapshot | null {
    return this.statsStore.get(workspaceId, () => {
      return this.workspaceStats.get(workspaceId) ?? null;
    });
  }

  /**
   * Bump state for a workspace to trigger React re-renders.
   * Used by addEphemeralMessage for frontend-only messages.
   */
  bumpState(workspaceId: string): void {
    this.states.bump(workspaceId);
  }

  getWorkflowToolLiveRun(workspaceId: string, toolCallId: string): WorkflowToolLiveRunState | null {
    return this.chatTransientState.get(workspaceId)?.liveWorkflowRuns.get(toolCallId) ?? null;
  }

  /**
   * Get current Assisted Review hunks (agent-flagged) for a workspace.
   * Updated when `review_pane_update` tool succeeds; consumed by the
   * Review pane and ReviewControls to power the Assisted toggle.
   */
  getAssistedReviewHunks(workspaceId: string): AssistedReviewHunk[] {
    const aggregator = this.aggregators.get(workspaceId);
    return aggregator ? aggregator.getAssistedReviewHunks() : EMPTY_ASSISTED_REVIEW;
  }

  /**
   * Whether the active transcript replay has reached its authoritative caught-up marker.
   * Consumers use this to distinguish a still-hydrating empty derived list from an
   * intentionally empty persisted transcript state.
   */
  isWorkspaceTranscriptCaughtUp(workspaceId: string): boolean {
    const transient = this.chatTransientState.get(workspaceId);
    return transient !== undefined && transient.caughtUp && transient.historyVerified;
  }

  /**
   * Whether the active workspace is still waiting for its first onChat replay since it was
   * activated. Workspace-open git/PR probes wait for this (#4662) so their process spawns
   * and result renders do not compete with the replay's history read and transcript paint.
   * The gate opens on caught-up (complete or failed replay), when an attempt ends without
   * caught-up (transport error, stall watchdog), or when the workspace stops being active.
   * Subscribers of {@link subscribeKey} are notified when it opens.
   */
  isWorkspaceChatReplayPending(workspaceId: string): boolean {
    return (
      this.onChatControllers.has(workspaceId) && this.chatReplayPendingWorkspaces.has(workspaceId)
    );
  }

  getWorkspaceHistoryEpoch(workspaceId: string): number {
    return this.aggregators.get(workspaceId)?.getHistoryEpoch() ?? 0;
  }

  getWorkspaceLastUserPromptInfo(workspaceId: string): WorkspaceLastUserPromptInfo | null {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return null;
    }

    const messages = aggregator.getDisplayedMessages();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.type !== "user" || message.isSynthetic === true || message.isPendingSend) {
        continue;
      }
      // Generated attachment markup is provider context, not part of the user's prompt.
      const trimmed = stripStagedAttachmentNotice(message.content).trim();
      if (trimmed.length > 0) {
        return { text: trimmed, messageId: message.historyId };
      }
    }

    return null;
  }

  getWorkspaceLastUserPromptSnapshot(workspaceId: string): WorkspaceLastUserPromptSnapshot {
    return this.lastUserPromptStore.get(workspaceId, () => ({
      displayed: this.getWorkspaceLastUserPromptInfo(workspaceId),
      historyEpoch: this.getWorkspaceHistoryEpoch(workspaceId),
      isCaughtUp: this.isWorkspaceTranscriptCaughtUp(workspaceId),
    }));
  }

  subscribeLastUserPrompt(workspaceId: string, listener: () => void): () => void {
    return this.lastUserPromptStore.subscribeKey(workspaceId, listener);
  }

  async fetchLastUserPromptFromHistory(
    workspaceId: string
  ): Promise<WorkspaceLastUserPromptInfo | null> {
    const client = this.client;
    if (!client) {
      return null;
    }
    try {
      return await client.workspace.history.lastUserPrompt({ workspaceId });
    } catch {
      return null;
    }
  }

  /**
   * Extract usage from session-usage.json (no tokenization or message iteration).
   *
   * Returns empty state if workspace doesn't exist (e.g., creation mode).
   */
  getWorkspaceUsage(workspaceId: string): WorkspaceUsageState {
    return this.usageStore.get(workspaceId, () => {
      const aggregator = this.aggregators.get(workspaceId);
      if (!aggregator) {
        return { totalTokens: 0 };
      }

      const model = aggregator.getCurrentModel();
      const sessionData = this.sessionUsage.get(workspaceId);

      // Session total: sum all models from persisted data
      const sessionTotal =
        sessionData && Object.keys(sessionData.byModel).length > 0
          ? sumUsageHistory(Object.values(sessionData.byModel))
          : undefined;

      // Shallow copy: byModel is mutated in place on stream-end, so a fresh
      // record keeps memoized consumers from reading stale snapshots.
      const sessionByModel =
        sessionData && Object.keys(sessionData.byModel).length > 0
          ? { ...sessionData.byModel }
          : undefined;

      // Last request from persisted data
      const lastRequest = sessionData?.lastRequest;

      // Calculate total tokens from session total
      const totalTokens = sessionTotal
        ? sessionTotal.input.tokens +
          sessionTotal.cached.tokens +
          sessionTotal.cacheCreate.tokens +
          sessionTotal.output.tokens +
          sessionTotal.reasoning.tokens
        : 0;

      const messages = aggregator.getAllMessages();
      if (messages.length === 0) {
        const snapshot = this.preReplayUsageSnapshot.get(workspaceId);
        if (snapshot) {
          return snapshot;
        }
      }

      const lastContextUsage = findLastContextUsage(messages, model, (msgModel) =>
        this.resolveMetadataModel(msgModel)
      );

      const recentTurnCacheHealth = getRecentTurnCacheHealth(messages, sessionData?.forkedAt);

      // Live streaming data (unchanged)
      const activeStreamId = aggregator.getActiveStreamMessageId();
      // Request-pinned identity stamped by the backend at stream start: a
      // Coder catalog refresh can remove/retag the instance mid-stream, and
      // re-resolving the raw model against the refreshed config would price
      // and bucket live usage differently from the backend ledger.
      const liveMetadataModel = aggregator.getActiveStreamMetadataModel();
      const rawContextUsage = activeStreamId
        ? aggregator.getActiveStreamUsage(activeStreamId)
        : undefined;
      const rawStepProviderMetadata = activeStreamId
        ? aggregator.getActiveStreamStepProviderMetadata(activeStreamId)
        : undefined;
      const liveUsage =
        rawContextUsage && model
          ? createDisplayUsage(
              rawContextUsage,
              model,
              rawStepProviderMetadata,
              liveMetadataModel ?? this.resolveMetadataModel(model)
            )
          : undefined;

      const rawCumulativeUsage = activeStreamId
        ? aggregator.getActiveStreamCumulativeUsage(activeStreamId)
        : undefined;
      const rawCumulativeProviderMetadata = activeStreamId
        ? aggregator.getActiveStreamCumulativeProviderMetadata(activeStreamId)
        : undefined;
      const liveCostUsage =
        rawCumulativeUsage && model
          ? createDisplayUsage(
              rawCumulativeUsage,
              model,
              rawCumulativeProviderMetadata,
              liveMetadataModel ?? this.resolveMetadataModel(model)
            )
          : undefined;

      return {
        sessionTotal,
        sessionByModel,
        ...getSubagentUsageFields(this.subagentUsage.get(workspaceId), sessionData),
        lastRequest,
        lastContextUsage,
        totalTokens,
        liveUsage,
        liveCostUsage,
        liveMetadataModel,
        recentTurnCacheHealth,
      };
    });
  }

  private tryHydrateConsumersFromSessionUsageCache(
    workspaceId: string,
    aggregator: StreamingMessageAggregator
  ): boolean {
    const usage = this.sessionUsage.get(workspaceId);
    const tokenStatsCache = usage?.tokenStatsCache;
    if (!tokenStatsCache) {
      return false;
    }

    const messages = aggregator.getAllMessages();
    if (messages.length === 0) {
      return false;
    }

    const model = aggregator.getCurrentModel() ?? "unknown";
    if (tokenStatsCache.model !== model) {
      return false;
    }

    // Reject hydration if provider config hasn't loaded yet (fingerprint is null)
    // or if the cached fingerprint doesn't match the current config. This prevents
    // stale caches from being served before we know the real configuration.
    if (
      this.providersConfigFingerprint == null ||
      tokenStatsCache.providersConfigVersion !== this.providersConfigFingerprint
    ) {
      return false;
    }

    if (tokenStatsCache.history.messageCount !== messages.length) {
      return false;
    }

    const cachedMaxSeq = tokenStatsCache.history.maxHistorySequence;
    const currentMaxSeq = getMaxHistorySequence(messages);

    // Fall back to messageCount matching if either side lacks historySequence metadata.
    if (
      cachedMaxSeq !== undefined &&
      currentMaxSeq !== undefined &&
      cachedMaxSeq !== currentMaxSeq
    ) {
      return false;
    }

    this.consumerManager.hydrateFromCache(workspaceId, {
      consumers: tokenStatsCache.consumers,
      tokenizerName: tokenStatsCache.tokenizerName,
      totalTokens: tokenStatsCache.totalTokens,
      topFilePaths: tokenStatsCache.topFilePaths,
    });

    return true;
  }

  private ensureConsumersCached(workspaceId: string, aggregator: StreamingMessageAggregator): void {
    if (aggregator.getAllMessages().length === 0) {
      return;
    }

    const cached = this.consumerManager.getCachedState(workspaceId);
    const isPending = this.consumerManager.isPending(workspaceId);
    if (cached || isPending) {
      return;
    }

    if (this.tryHydrateConsumersFromSessionUsageCache(workspaceId, aggregator)) {
      return;
    }

    this.consumerManager.scheduleCalculation(workspaceId, aggregator);
  }

  /**
   * Get consumer breakdown (may be calculating).
   * Triggers lazy calculation if workspace is caught-up but no data exists.
   *
   * Architecture: Lazy trigger runs on EVERY access (outside MapStore.get())
   * so workspace switches trigger calculation even if MapStore has cached result.
   */
  getWorkspaceConsumers(workspaceId: string): WorkspaceConsumersState {
    const aggregator = this.aggregators.get(workspaceId);
    const isCaughtUp = this.chatTransientState.get(workspaceId)?.caughtUp ?? false;

    // Lazy trigger check (runs on EVERY access, not just when MapStore recomputes)
    const cached = this.consumerManager.getCachedState(workspaceId);
    const isPending = this.consumerManager.isPending(workspaceId);

    if (!cached && !isPending && isCaughtUp) {
      if (aggregator && aggregator.getAllMessages().length > 0) {
        // Defer scheduling/hydration to avoid setState-during-render warning
        // queueMicrotask ensures this runs after current render completes
        queueMicrotask(() => {
          this.ensureConsumersCached(workspaceId, aggregator);
        });
      }
    }

    // Return state (MapStore handles subscriptions, delegates to manager for actual state)
    return this.consumersStore.get(workspaceId, () => {
      return this.consumerManager.getStateSync(workspaceId);
    });
  }

  /**
   * Subscribe to usage store changes for a specific workspace.
   */
  subscribeUsage(workspaceId: string, listener: () => void): () => void {
    const unsubscribe = this.usageStore.subscribeKey(workspaceId, listener);
    if (!this.sessionUsageRequestVersion.has(workspaceId)) {
      this.refreshSessionUsage(workspaceId);
    }
    return unsubscribe;
  }

  /**
   * Subscribe to backend timing stats snapshots for a specific workspace.
   */
  subscribeStats(workspaceId: string, listener: () => void): () => void {
    const unsubscribeFromStore = this.statsStore.subscribeKey(workspaceId, listener);

    const previousCount = this.statsListenerCounts.get(workspaceId) ?? 0;
    const nextCount = previousCount + 1;
    this.statsListenerCounts.set(workspaceId, nextCount);

    if (previousCount === 0) {
      // Start the backend subscription only once we have an actual UI consumer.
      this.subscribeToStats(workspaceId);
    }

    return () => {
      unsubscribeFromStore();

      const currentCount = this.statsListenerCounts.get(workspaceId);
      if (!currentCount) {
        console.warn(
          `[WorkspaceStore] stats listener count underflow for ${workspaceId} (already 0)`
        );
        return;
      }

      if (currentCount === 1) {
        this.statsListenerCounts.delete(workspaceId);

        // No remaining listeners: stop the backend subscription and drop cached snapshot.
        const statsUnsubscribe = this.statsUnsubscribers.get(workspaceId);
        if (statsUnsubscribe) {
          statsUnsubscribe();
          this.statsUnsubscribers.delete(workspaceId);
        }
        this.workspaceStats.delete(workspaceId);

        // delete also clears snapshots that were read before the first update.
        this.statsStore.delete(workspaceId);
        return;
      }

      this.statsListenerCounts.set(workspaceId, currentCount - 1);
    };
  }

  getWorkspaceTimeline(workspaceId: string): WorkspaceTimelineSnapshot {
    return this.timelineStore.get(
      workspaceId,
      () => this.workspaceTimelines.get(workspaceId) ?? EMPTY_TIMELINE_SNAPSHOT
    );
  }

  retryTimeline(workspaceId: string): void {
    // Tear the failed subscription down first: subscribeToTimeline no-ops while an unsubscriber for
    // this workspace is still registered.
    this.timelineUnsubscribers.get(workspaceId)?.();
    this.timelineUnsubscribers.delete(workspaceId);
    this.workspaceTimelines.set(workspaceId, { ...EMPTY_TIMELINE_SNAPSHOT });
    this.timelineStore.bump(workspaceId);
    this.subscribeToTimeline(workspaceId);
  }

  async loadOlderTimeline(workspaceId: string): Promise<void> {
    const client = this.client;
    const current = this.workspaceTimelines.get(workspaceId);
    if (!client || !current?.hasOlder || current.loadingOlder || current.nextCursor == null) {
      return;
    }

    const requestedCursor = current.nextCursor;
    this.workspaceTimelines.set(workspaceId, {
      ...current,
      loadingOlder: true,
      loadError: null,
      loadErrorKind: null,
    });
    this.timelineStore.bump(workspaceId);

    try {
      const page = await client.workspace.timeline.list({
        workspaceId,
        cursor: requestedCursor,
      });
      const latest = this.workspaceTimelines.get(workspaceId);
      if (latest?.nextCursor !== requestedCursor || !latest.loadingOlder) return;

      this.workspaceTimelines.set(workspaceId, {
        ...latest,
        events: mergeTimelineEvents(latest.events, page.events),
        nextCursor: page.nextCursor,
        hasOlder: page.hasOlder,
        loadingOlder: false,
      });
      this.timelineStore.bump(workspaceId);
    } catch (error) {
      const latest = this.workspaceTimelines.get(workspaceId);
      if (latest?.nextCursor !== requestedCursor) return;
      this.workspaceTimelines.set(workspaceId, {
        ...latest,
        loadingOlder: false,
        loadError: error instanceof Error ? error.message : "Failed to load older events",
        loadErrorKind: "pagination",
      });
      this.timelineStore.bump(workspaceId);
    }
  }

  subscribeTimeline(workspaceId: string, listener: () => void): () => void {
    const unsubscribeFromStore = this.timelineStore.subscribeKey(workspaceId, listener);
    const previousCount = this.timelineListenerCounts.get(workspaceId) ?? 0;
    this.timelineListenerCounts.set(workspaceId, previousCount + 1);

    if (previousCount === 0) {
      this.subscribeToTimeline(workspaceId);
    }

    return () => {
      unsubscribeFromStore();
      const currentCount = this.timelineListenerCounts.get(workspaceId);
      if (!currentCount) return;

      if (currentCount === 1) {
        this.timelineListenerCounts.delete(workspaceId);
        this.timelineUnsubscribers.get(workspaceId)?.();
        this.timelineUnsubscribers.delete(workspaceId);
        this.workspaceTimelines.delete(workspaceId);
        this.timelineStore.bump(workspaceId);
        this.timelineStore.delete(workspaceId);
        return;
      }

      this.timelineListenerCounts.set(workspaceId, currentCount - 1);
    };
  }

  /**
   * Subscribe to consumer store changes for a specific workspace.
   */
  subscribeConsumers(workspaceId: string, listener: () => void): () => void {
    return this.consumersStore.subscribeKey(workspaceId, listener);
  }

  /**
   * Update usage and schedule consumer calculation after stream completion.
   *
   * CRITICAL ORDERING: This must be called AFTER the aggregator updates its messages.
   * If called before, the UI will re-render and read stale data from the aggregator,
   * causing a race condition where usage appears empty until refresh.
   *
   * Handles both:
   * - Instant usage display (from API metadata) - only if usage present
   * - Async consumer breakdown (tokenization via Web Worker) - normally scheduled,
   *   but skipped during history replay to avoid O(N) scheduling overhead
   */
  private finalizeUsageStats(
    workspaceId: string,
    metadata?: { usage?: LanguageModelV2Usage }
  ): void {
    // During history replay: only bump usage, skip scheduling (caught-up schedules once at end)
    if (this.chatTransientState.get(workspaceId)?.replayingHistory) {
      if (metadata?.usage) {
        this.usageStore.bump(workspaceId);
      }
      return;
    }

    // Normal real-time path: always bump usage.
    //
    // Even if total usage is missing (e.g. provider doesn't return it or it timed out),
    // we still need to recompute usage snapshots to:
    // - Clear liveUsage once the active stream ends
    // - Pick up lastContextUsage changes from merged message metadata
    this.usageStore.bump(workspaceId);
    // Usage changes were skipped while the stream was live (isOwnStreamLive).
    this.refreshSessionUsage(workspaceId);

    // Always schedule consumer calculation (tool calls, text, etc. need tokenization)
    // Even streams without usage metadata need token counts recalculated
    const aggregator = this.aggregators.get(workspaceId);
    if (aggregator) {
      this.consumerManager.scheduleCalculation(workspaceId, aggregator);
    }
  }

  private isWorkspaceRegistered(workspaceId: string): boolean {
    return this.workspaceMetadata.has(workspaceId);
  }

  hasRegisteredWorkspace(workspaceId: string): boolean {
    return workspaceId.length > 0 && this.aggregators.has(workspaceId);
  }

  private refreshActiveGoalCount(): void {
    const nextCount = Array.from(this.workspaceActivity.values()).filter(
      (snapshot) => snapshot.goal?.status === "active" && !isGoalPendingPersistence(snapshot.goal)
    ).length;
    if (nextCount === this.activeGoalCount) {
      return;
    }

    this.activeGoalCount = nextCount;
    this.activeGoalCountStore.bump("count");
  }

  private applyWorkspaceActivitySnapshot(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot | null,
    refreshGoalCount = true
  ): void {
    const previous = this.workspaceActivity.get(workspaceId) ?? null;

    if (snapshot?.transientGoalOnly === true) {
      const snapshotWithoutHint: WorkspaceActivitySnapshot = { ...snapshot };
      delete snapshotWithoutHint.transientGoalOnly;
      snapshot = previous ? { ...previous, goal: snapshot.goal } : snapshotWithoutHint;
    }

    if (snapshot) {
      this.workspaceActivity.set(workspaceId, snapshot);
    } else {
      this.workspaceActivity.delete(workspaceId);
    }

    if (refreshGoalCount) {
      this.refreshActiveGoalCount();
    }

    // Transcript content that lands while a workspace is not the active onChat
    // subscription never reaches its aggregator, so any stream/recency movement
    // means the cached rows are missing backend content (see isTranscriptStale).
    // These fields answer "did data arrive" directly; a wall-clock "last refreshed"
    // threshold would instead flash the skeleton on idle workspaces that did not change.
    const transcriptChanged =
      previous?.streaming !== snapshot?.streaming ||
      previous?.streamingGeneration !== snapshot?.streamingGeneration ||
      previous?.recency !== snapshot?.recency;
    const transient = this.chatTransientState.get(workspaceId);
    // Chat events cover this change only once the selected workspace's iterator is open;
    // selection alone (awaiting subscribe, or backing off between attempts) delivers nothing,
    // and the replay that follows lands after these rows were already painted.
    const chatEventsCoverChange =
      this.isOnChatSubscriptionActive(workspaceId) && transient?.onChatIteratorOpen === true;
    if (transcriptChanged && transient && !chatEventsCoverChange) {
      // Completion bookkeeping for the generation that was already streaming when the user
      // left: stream-end reaches onChat first, then the backend publishes the advanced
      // completion recency (still streaming=true) and finally streaming=false. When the
      // aggregator holds no active stream it already applied that stream's end, so neither
      // snapshot carries rows the cache is missing. A stream still open in the aggregator
      // means the user left mid-stream, which the switch itself marked stale.
      const isCompletionOfStreamTheAggregatorFinished =
        previous?.streaming === true &&
        previous.streamingGeneration === snapshot?.streamingGeneration &&
        this.aggregators.get(workspaceId)?.hasInterruptibleActiveStream() === false;
      // The first snapshot is a baseline, not movement: without an earlier value an idle
      // snapshot proves nothing arrived while unsubscribed. An in-flight stream is the
      // exception, because a detached aggregator cannot hold it.
      const isIdleBaseline = previous === null && snapshot?.streaming !== true;
      if (!isCompletionOfStreamTheAggregatorFinished && !isIdleBaseline) {
        transient.cachedTranscriptStale = true;
        // The selected workspace is hydrating with rows that just became stale: start its
        // bound now rather than at the next attempt.
        if (this.isOnChatSubscriptionActive(workspaceId)) {
          this.armStaleSkeletonDeadline(workspaceId);
        }
      }
    }

    if (!transcriptChanged && !hasDisplayedActivityChange(previous, snapshot)) {
      return;
    }

    if (this.aggregators.has(workspaceId)) {
      this.states.bump(workspaceId);
    }

    const startedStreamingSnapshot =
      previous?.streaming !== true && snapshot?.streaming === true ? snapshot : null;
    if (startedStreamingSnapshot) {
      this.activityStreamingStartRecency.set(workspaceId, startedStreamingSnapshot.recency);
    }

    const didBackgroundStreamingGenerationAdvance =
      !this.isWorkspaceOnScreen(workspaceId) &&
      previous?.streaming === true &&
      snapshot?.streaming === true &&
      previous.streamingGeneration !== undefined &&
      snapshot.streamingGeneration !== undefined &&
      previous.streamingGeneration !== snapshot.streamingGeneration;
    if (didBackgroundStreamingGenerationAdvance) {
      // Background activity snapshots continue across handoffs even after onChat unsubscribes.
      // Let the aggregator decide whether any stream-scoped completion metadata should
      // survive the handoff before clearing stale live stream contexts.
      this.aggregators.get(workspaceId)?.handleBackgroundStreamingGenerationAdvance();
    }

    const stoppedStreamingSnapshot =
      previous?.streaming === true && snapshot?.streaming === false ? snapshot : null;
    // The pinned side chat is on screen with a live onChat loop, so like the routed chat it
    // gets completion from onChat stream-end, never an activity-driven background notification.
    const isBackgroundStreamingStop =
      stoppedStreamingSnapshot !== null && !this.isWorkspaceOnScreen(workspaceId);
    const streamStartRecency = this.activityStreamingStartRecency.get(workspaceId);
    const recencyAdvancedSinceStreamStart =
      stoppedStreamingSnapshot !== null &&
      streamStartRecency !== undefined &&
      stoppedStreamingSnapshot.recency > streamStartRecency;
    const backgroundCompletion = isBackgroundStreamingStop
      ? this.aggregators.get(workspaceId)?.getActiveResponseCompleteMetadata()
      : undefined;
    // The backend tags compaction stop snapshots with an authoritative stream
    // classification. Compaction is context-management rather than a response,
    // so background notification policy must not fall back to "normal" if the
    // frontend missed live compaction/follow-up events while unsubscribed.
    // Check both previous and current as defense-in-depth against update ordering.
    const wasCompaction =
      previous?.isCompaction === true ||
      snapshot?.isCompaction === true ||
      previous?.isIdleCompaction === true ||
      snapshot?.isIdleCompaction === true;

    // Trigger response completion notifications for background workspaces only when
    // activity indicates a true completion (streaming true -> false WITH recency advance).
    // stream-abort/error transitions also flip streaming to false, but recency stays
    // unchanged there, so suppress completion notifications in those cases.
    if (stoppedStreamingSnapshot && recencyAdvancedSinceStreamStart && isBackgroundStreamingStop) {
      // Activity snapshots don't include message/content metadata. Reuse any
      // still-active stream context captured before this workspace was backgrounded
      // so queued follow-up handoffs remain suppressible in App notifications.
      const completion = wasCompaction ? createCompactionCompletion() : backgroundCompletion;
      this.emitResponseComplete({
        workspaceId,
        isFinal: true,
        completion,
        completedAt: stoppedStreamingSnapshot.recency,
      });
    }

    if (isBackgroundStreamingStop) {
      // Inactive workspaces do not receive stream-end events via onChat. Once
      // activity confirms streaming stopped, clear stale stream contexts so they
      // cannot leak compaction metadata into future completion callbacks.
      this.aggregators.get(workspaceId)?.clearBackgroundHandoffCompletion();
      this.aggregators.get(workspaceId)?.clearActiveStreams();
      this.aggregators.get(workspaceId)?.clearPendingStreamStart();
      this.releaseStreamingMessageChannel(workspaceId);
    }

    if (snapshot?.streaming !== true) {
      this.activityStreamingStartRecency.delete(workspaceId);
    }

    if (previous?.recency !== snapshot?.recency && this.aggregators.has(workspaceId)) {
      this.derived.bump("recency");
    }
  }

  /** skipWorkspaceIds: ids whose live state is newer than this list (never overwritten or cleared). */
  private applyWorkspaceActivityList(
    snapshots: Record<string, WorkspaceActivitySnapshot>,
    skipWorkspaceIds?: ReadonlySet<string>
  ): void {
    this.refreshShownUsageAfterResubscribe();
    const seenWorkspaceIds = new Set<string>();

    for (const [workspaceId, snapshot] of Object.entries(snapshots)) {
      seenWorkspaceIds.add(workspaceId);
      if (skipWorkspaceIds?.has(workspaceId)) {
        continue;
      }
      this.applyWorkspaceActivitySnapshot(workspaceId, snapshot, false);
    }

    // An empty list is a valid all-idle result (backend read failures arrive as null
    // and never reach this method), so clear any cached snapshots it no longer lists.
    for (const workspaceId of Array.from(this.workspaceActivity.keys())) {
      if (seenWorkspaceIds.has(workspaceId) || skipWorkspaceIds?.has(workspaceId)) {
        continue;
      }
      this.applyWorkspaceActivitySnapshot(workspaceId, null, false);
    }
    this.refreshActiveGoalCount();
  }

  private applyTerminalActivity(
    workspaceId: string,
    next: { activeCount: number; totalSessions: number }
  ): void {
    const prev = this.workspaceTerminalActivity.get(workspaceId);
    if (
      prev &&
      prev.activeCount === next.activeCount &&
      prev.totalSessions === next.totalSessions
    ) {
      return;
    }

    if (next.totalSessions === 0) {
      this.workspaceTerminalActivity.delete(workspaceId);
    } else {
      this.workspaceTerminalActivity.set(workspaceId, next);
    }

    // Bump sidebar snapshots so consumers see updated terminal activity counts.
    if (this.aggregators.has(workspaceId)) {
      this.states.bump(workspaceId);
    }
  }

  /**
   * Safely resolve terminal.activity.subscribe from a client that may be
   * a partial mock or an older server that doesn't expose this endpoint.
   * Returns null when the capability is absent — callers must treat this
   * as "terminal activity unsupported" rather than an error.
   */
  private resolveTerminalActivitySubscribe(
    client: RouterClient<AppRouter>
  ): typeof client.terminal.activity.subscribe | null {
    try {
      const subscribe = client.terminal?.activity?.subscribe;
      return typeof subscribe === "function" ? subscribe : null;
    } catch {
      return null;
    }
  }

  private clearAllTerminalActivitySnapshots(): void {
    if (this.workspaceTerminalActivity.size === 0) {
      return;
    }

    const workspaceIds = Array.from(this.workspaceTerminalActivity.keys());
    this.workspaceTerminalActivity.clear();

    for (const workspaceId of workspaceIds) {
      if (this.aggregators.has(workspaceId)) {
        this.states.bump(workspaceId);
      }
    }
  }

  private async runTerminalActivitySubscription(controller: AbortController): Promise<void> {
    const signal = controller.signal;
    try {
      await runSubscriptionLoop({
        name: "terminal activity subscription",
        signal,
        getClient: async (attemptSignal) =>
          this.client ?? (await this.waitForClient(attemptSignal)),
        getClientChangeSignal: () => this.clientChangeController.signal,
        subscribe: async (client, attemptSignal) => {
          const subscribe = this.resolveTerminalActivitySubscribe(client);
          if (!subscribe) {
            this.clearAllTerminalActivitySnapshots();
            return null;
          }
          return {
            events: await subscribe(undefined, { signal: attemptSignal }),
            context: undefined,
          };
        },
        onEvent: (event, _context, attemptSignal) => {
          if (event.type === "heartbeat") return;
          queueMicrotask(() => {
            if (signal.aborted || attemptSignal.aborted) return;
            if (event.type === "snapshot") {
              const seen = new Set<string>();
              for (const [workspaceId, activity] of Object.entries(event.workspaces)) {
                seen.add(workspaceId);
                this.applyTerminalActivity(workspaceId, activity);
              }
              for (const workspaceId of Array.from(this.workspaceTerminalActivity.keys())) {
                if (!seen.has(workspaceId))
                  this.applyTerminalActivity(workspaceId, { activeCount: 0, totalSessions: 0 });
              }
              return;
            }
            this.applyTerminalActivity(event.workspaceId, event.activity);
          });
        },
        onUnexpectedEnd: ({ attemptAborted }) => {
          if (!attemptAborted)
            console.warn(
              "[WorkspaceStore] terminal activity subscription ended unexpectedly; retrying..."
            );
        },
        onError: (error, { attemptAborted }) => {
          const abortError = isAbortError(error);
          if (attemptAborted) {
            if (!abortError)
              console.warn("[WorkspaceStore] terminal activity subscription aborted; retrying...");
          } else if (!abortError)
            console.warn("[WorkspaceStore] Error in terminal activity subscription:", error);
        },
        backoffAfterAbort: false,
      });
    } finally {
      this.releaseTerminalActivityController(controller);
    }
  }

  /**
   * Only a real activity list (including an empty one) establishes a baseline.
   * Bootstrap failure must not be mistaken for "no activity" by the Workflows tab.
   */
  private markActivityAuthoritative(): void {
    if (this.activityAuthoritative) {
      return;
    }
    this.activityAuthoritative = true;
    for (const listener of this.activityAuthoritativeListeners) {
      listener();
    }
  }

  isActivityAuthoritative = (): boolean => this.activityAuthoritative;

  subscribeActivityAuthoritative = (listener: () => void): (() => void) => {
    this.activityAuthoritativeListeners.add(listener);
    return () => {
      this.activityAuthoritativeListeners.delete(listener);
    };
  };

  isSessionUsageKnown(workspaceId: string): boolean {
    return this.sessionUsageKnown.has(workspaceId);
  }

  private markSessionUsageKnown(workspaceId: string): void {
    if (this.sessionUsageKnown.has(workspaceId)) {
      return;
    }
    this.sessionUsageKnown.add(workspaceId);
    // Reuse the usage channel so useSessionUsageKnown subscribers wake up.
    this.usageStore.bump(workspaceId);
  }

  private async runActivitySubscription(signal: AbortSignal): Promise<void> {
    await runSubscriptionLoop({
      name: "activity subscription",
      signal,
      getClient: async (attemptSignal) => this.client ?? (await this.waitForClient(attemptSignal)),
      getClientChangeSignal: () => this.clientChangeController.signal,
      subscribe: async (client, attemptSignal) => {
        const iterator = await client.workspace.activity.subscribe(undefined, {
          signal: attemptSignal,
        });
        const snapshots = await client.workspace.activity.list();
        if (signal.aborted) return null;
        if (attemptSignal.aborted) return { retryImmediately: true };
        queueMicrotask(() => {
          if (signal.aborted || attemptSignal.aborted) return;
          if (snapshots != null) {
            this.applyWorkspaceActivityList(snapshots);
            this.markActivityAuthoritative();
          }
        });
        if (snapshots == null) void this.retryActivityBootstrapList(client, signal, attemptSignal);
        return { events: iterator, context: undefined };
      },
      onEvent: (event, _context, attemptSignal) => {
        if (event.type === "heartbeat") return;
        queueMicrotask(() => {
          if (signal.aborted || attemptSignal.aborted) return;
          this.applyActivityEvent(event);
        });
      },
      onUnexpectedEnd: () =>
        console.warn("[WorkspaceStore] activity subscription ended unexpectedly; retrying..."),
      onError: (error, { attemptAborted }) => {
        const abortError = isAbortError(error);
        if (attemptAborted) {
          if (!abortError)
            console.warn("[WorkspaceStore] activity subscription aborted; retrying...");
        } else if (!abortError) {
          console.warn("[WorkspaceStore] Error in activity subscription:", error);
        }
      },
    });
  }

  private applyActivityEvent(
    event: Exclude<ActivitySubscriptionEvent, { type: "heartbeat" }>
  ): void {
    if (event.type === "usage-changed") {
      // Not tracked for a list retry: the list's activity for this id is still the newest.
      this.refreshUsageAfterChange(event.workspaceId);
      return;
    }
    this.activityDeltaTouchesDuringRetry?.add(event.workspaceId);
    this.applyWorkspaceActivitySnapshot(event.workspaceId, event.activity);
  }

  /**
   * A resubscribed activity subscription does not replay the usage-changed events it missed,
   * so every shown workspace refetches its usage as for a change of its own. The first list
   * needs none: registration and activation fetch.
   */
  private refreshShownUsageAfterResubscribe(): void {
    if (!this.activityAuthoritative) {
      return;
    }
    for (const workspaceId of this.workspaceMetadata.keys()) {
      if (!this.isUsageShown(workspaceId)) {
        continue;
      }
      // The ledger waits for a live own stream's end (isOwnStreamLive); the projection does not.
      if (this.isOwnStreamLive(workspaceId)) {
        this.refreshSubagentUsage(workspaceId);
      } else {
        this.refreshSessionUsage(workspaceId);
      }
    }
  }

  /**
   * Bootstrap repair for a null (read-failure) activity list: retries list()
   * with the subscription backoff until a real list applies for this attempt or
   * the owning attempt/store aborts. Deliberately NOT gated on the store-lifetime
   * activityAuthoritative latch: after a reconnect, the fresh subscription does
   * not replay state that changed while disconnected, so the reconnect attempt's
   * failed bootstrap still needs its own successful list to resync (a stale
   * attempt's retry is stopped by its attemptSignal instead). Runs concurrently
   * with the live delta stream, so workspaces that receive a delta while a read
   * is in flight are skipped when the (older) response applies. Never throws, so
   * callers may fire-and-forget.
   */
  private async retryActivityBootstrapList(
    client: RouterClient<AppRouter>,
    signal: AbortSignal,
    attemptSignal: AbortSignal
  ): Promise<void> {
    let attempt = 0;
    while (!signal.aborted && !attemptSignal.aborted) {
      await sleepWithAbort(calculateSubscriptionBackoffMs(attempt), signal);
      attempt++;
      if (signal.aborted || attemptSignal.aborted) {
        return;
      }
      // Live deltas that land while this read is in flight are newer than the
      // response and must win: record them so the apply below skips their ids.
      const deltaTracker = new Set<string>();
      this.activityDeltaTouchesDuringRetry = deltaTracker;
      // Identity-guarded: a newer attempt's retry may have installed its own
      // tracker while this stale read was still pending — never clear that one.
      const releaseTracker = () => {
        if (this.activityDeltaTouchesDuringRetry === deltaTracker) {
          this.activityDeltaTouchesDuringRetry = null;
        }
      };
      let snapshots: Record<string, WorkspaceActivitySnapshot> | null = null;
      try {
        snapshots = await client.workspace.activity.list();
      } catch {
        // Transient transport failure: keep retrying; terminal subscription
        // failures are owned by the outer attempt loop.
        releaseTracker();
        continue;
      }
      if (snapshots == null) {
        releaseTracker();
        continue;
      }
      const appliedSnapshots = snapshots;
      queueMicrotask(() => {
        // Released inside the microtask so delta microtasks already queued ahead
        // of it still register; deltas queued after it run later and overwrite
        // the list values anyway (newest wins in both directions).
        releaseTracker();
        if (signal.aborted || attemptSignal.aborted) {
          return;
        }
        this.applyWorkspaceActivityList(appliedSnapshots, deltaTracker);
        this.markActivityAuthoritative();
      });
      return;
    }
  }

  private async waitForClient(signal: AbortSignal): Promise<RouterClient<AppRouter> | null> {
    while (!signal.aborted) {
      if (this.client) {
        return this.client;
      }

      // Wait for a client to be attached (e.g., initial connect or reconnect).
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }

        const clientChangeSignal = this.clientChangeController.signal;
        const onAbort = () => {
          cleanup();
          resolve();
        };

        const timeout = setTimeout(() => {
          cleanup();
          resolve();
        }, SUBSCRIPTION_RETRY_BASE_MS);

        const cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", onAbort);
          clientChangeSignal.removeEventListener("abort", onAbort);
        };

        signal.addEventListener("abort", onAbort, { once: true });
        clientChangeSignal.addEventListener("abort", onAbort, { once: true });
      });
    }

    return null;
  }

  /**
   * Reset derived UI state for a workspace so a fresh onChat replay can rebuild it.
   *
   * This is used when an onChat subscription ends unexpectedly (MessagePort/WebSocket hiccup).
   * Without clearing, replayed history would be merged into stale state (loadHistoricalMessages
   * only adds/overwrites, it doesn't delete messages that disappeared due to compaction/truncation).
   */
  private resetChatStateForReplay(workspaceId: string): void {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return;
    }

    // Clear any pending UI bumps from deltas - we're about to rebuild the message list.
    this.cancelPendingIdleBump(workspaceId);
    this.cancelPendingStreamingBump(workspaceId);

    // Preserve last-known usage while replay rebuilds the aggregator.
    // Without this, getWorkspaceUsage() can briefly return an empty state and hide
    // context/cost indicators until replayed usage catches up.
    const currentUsage = this.getWorkspaceUsage(workspaceId);
    const hasUsageSnapshot =
      currentUsage.totalTokens > 0 ||
      currentUsage.lastContextUsage !== undefined ||
      currentUsage.liveUsage !== undefined ||
      currentUsage.liveCostUsage !== undefined;
    if (hasUsageSnapshot) {
      this.preReplayUsageSnapshot.set(workspaceId, currentUsage);
    } else {
      this.preReplayUsageSnapshot.delete(workspaceId);
    }

    aggregator.resetForReplay();

    // Reset per-workspace transient state so the next replay rebuilds from the backend source of truth.
    const previousTransient = this.chatTransientState.get(workspaceId);
    const nextTransient = createInitialChatTransientState();

    // Preserve active hydration across full replay resets so workspace-switch catch-up
    // remains in loading state until we receive an authoritative caught-up marker.
    if (previousTransient?.isHydratingTranscript) {
      nextTransient.isHydratingTranscript = true;
    }
    // A retry after a failed replay keeps the banner until a complete caught-up clears it.
    if (previousTransient?.replayFailed) {
      nextTransient.replayFailed = true;
    }

    this.chatTransientState.set(workspaceId, nextTransient);

    this.historyPagination.set(workspaceId, createInitialHistoryPaginationState());

    this.lastUserPromptStore.bump(workspaceId);
    this.states.bump(workspaceId);
    this.checkAndBumpRecencyIfChanged();
  }

  /**
   * onChat loop error policy: log the error, and return true to stop the loop when retrying
   * cannot help (a refused session tape replay, or a workspace removed during validation).
   */
  private handleOnChatError(workspaceId: string, error: unknown, attemptAborted: boolean): boolean {
    const abortError = isAbortError(error);
    if (attemptAborted) {
      if (!abortError)
        console.warn(
          "[WorkspaceStore] onChat subscription aborted for " + workspaceId + "; retrying..."
        );
    } else if (isSessionTapeReplayRefusal(error)) {
      // Perf harness (XUM_REPLAY_TAPES): this workspace is mapped to a tape the backend
      // cannot serve. Retrying cannot help and there is no live fallback: show the refusal
      // and stop the loop.
      this.showSessionTapeReplayRefusal(workspaceId, error.message);
      return true;
    } else if (isIteratorValidationFailed(error)) {
      if (!this.isWorkspaceRegistered(workspaceId)) return true;
      console.error(
        "[WorkspaceStore] Event validation failed for " + workspaceId + ": " + error.message
      );
    } else if (!abortError)
      console.error(
        "[WorkspaceStore] Error in onChat subscription for " + workspaceId + ":",
        error
      );
    return false;
  }

  /**
   * Subscribe to workspace chat events (history replay + live streaming).
   * Retries on unexpected iterator termination to avoid requiring a full app restart.
   */
  private async runOnChatSubscription(workspaceId: string, signal: AbortSignal): Promise<void> {
    await runSubscriptionLoop({
      name: "onChat(" + workspaceId + ")",
      signal,
      // A failed replay still delivers queue snapshots and a caught-up; only a complete
      // replay proves the attempt worked, so only that resets the retry backoff.
      isSuccessEvent: (event: OnChatEvent) =>
        event.type === "caught-up" && event.historyReplayStatus === "complete",
      getClient: async (attemptSignal) => this.client ?? (await this.waitForClient(attemptSignal)),
      getClientChangeSignal: () => this.clientChangeController.signal,
      subscribe: (client, attemptSignal, abortAttempt) =>
        this.openOnChatAttempt(workspaceId, signal, client, attemptSignal, abortAttempt),
      onEvent: (data, attemptContext, attemptSignal) =>
        queueMicrotask(() => {
          if (!signal.aborted && !attemptSignal.aborted)
            this.handleChatMessage(workspaceId, data, attemptContext);
        }),
      onUnexpectedEnd: ({ attemptAborted }) =>
        console.warn(
          attemptAborted
            ? "[WorkspaceStore] onChat subscription aborted for " + workspaceId + "; retrying..."
            : "[WorkspaceStore] onChat subscription ended unexpectedly for " +
                workspaceId +
                "; retrying..."
        ),
      onError: (error, { attemptAborted }) =>
        this.handleOnChatError(workspaceId, error, attemptAborted),
      onAttemptFinished: () => this.finishOnChatAttempt(workspaceId, signal),
    });
    // The loop is over (signal aborted, client gone, or a stop from onError): no attempt of
    // this loop can deliver a baseline anymore. Switch/dispose already settled `cancelled`;
    // anything still pending under this loop's signal fails. A request bound to a newer loop
    // for the same workspace (switch away and back) is untouched.
    if (this.currentOnChatAttempts.get(workspaceId)?.loopSignal === signal) {
      this.currentOnChatAttempts.delete(workspaceId);
    }
    if (this.transcriptRefreshRequests.get(workspaceId)?.loopSignal === signal) {
      this.settleTranscriptRefresh(workspaceId, {
        kind: "failed",
        error: TRANSCRIPT_REFRESH_SUBSCRIPTION_ENDED_ERROR,
      });
    }
  }

  /**
   * Open one onChat attempt of the subscription loop: mark the transcript as hydrating, tag the
   * attempt (refresh ownership, since cursor), subscribe, and reset for a full replay.
   */
  private async openOnChatAttempt(
    workspaceId: string,
    signal: AbortSignal,
    client: RouterClient<AppRouter>,
    attemptSignal: AbortSignal,
    abortAttempt: () => void
  ): Promise<{ events: AsyncIterable<OnChatEvent>; context: OnChatAttemptContext }> {
    const transient = this.chatTransientState.get(workspaceId);
    if (transient) {
      transient.caughtUp = false;
      transient.historyVerified = false;
      // Every attempt replays, including retries that keep the same client and cached rows.
      if (!transient.isHydratingTranscript) {
        transient.isHydratingTranscript = true;
        this.states.bump(workspaceId);
      }
      if (transient.cachedTranscriptStale) {
        this.armStaleSkeletonDeadline(workspaceId);
      }
    }
    const aggregator = this.aggregators.get(workspaceId);
    let mode: OnChatMode | undefined;
    const attemptContext: OnChatAttemptContext = { abort: abortAttempt, loopSignal: signal };
    // A refresh request pending at attempt start owns this attempt (and every retry the
    // loop makes until it settles); its caught-up is the request's fresh baseline.
    const refreshRequest = this.transcriptRefreshRequests.get(workspaceId);
    if (refreshRequest) attemptContext.refreshRequest = refreshRequest;
    this.currentOnChatAttempts.set(workspaceId, attemptContext);
    if (aggregator) {
      mode = getOnChatReplayMode(aggregator);
      if (mode?.type === "since") {
        attemptContext.since = {
          requestedAnchorSequence: mode.cursor.history.historySequence,
          localActiveStreamMessageId: mode.cursor.stream?.messageId,
        };
      }
    }
    const { input, legacyAutoRetryEnabled } = buildOnChatInput(workspaceId, mode);
    const iterator = await client.workspace.onChat(input, { signal: attemptSignal });
    // The backend took over the legacy setting: drop it only after the subscribe succeeded.
    if (legacyAutoRetryEnabled !== undefined)
      updatePersistedState<boolean | undefined>(getAutoRetryKey(workspaceId), undefined);
    const isFullReplay = !mode || mode.type === "full";
    if (isFullReplay) this.resetChatStateForReplay(workspaceId);
    const established = this.chatTransientState.get(workspaceId);
    if (established) {
      established.onChatIteratorOpen = true;
      established.fullReplayInFlight = isFullReplay;
      if (isFullReplay) {
        this.armStaleSkeletonDeadline(workspaceId);
      }
    }
    return { events: iterator, context: attemptContext };
  }

  /** Clean up after one onChat attempt ended, before the loop retries (or stops). */
  private finishOnChatAttempt(workspaceId: string, signal: AbortSignal): void {
    // The transport withholds this callback once the loop signal is aborted, so the entry
    // is this loop's own attempt; the guard keeps that true by construction should a
    // replacement loop (switch away and back) ever register first.
    if (this.currentOnChatAttempts.get(workspaceId)?.loopSignal === signal) {
      this.currentOnChatAttempts.delete(workspaceId);
    }
    if (!this.isWorkspaceRegistered(workspaceId)) return;
    this.interruptSpeech(workspaceId, "playback");
    this.clearReplayBuffers(workspaceId);
    // An attempt that ended without caught-up (transport error, stall watchdog) opens
    // the replay gate anyway, so deferred git/PR probes cannot wait forever on retries.
    const openedReplayGate = this.chatReplayPendingWorkspaces.delete(workspaceId);
    const transient = this.chatTransientState.get(workspaceId);
    if (transient) {
      // Backoff is still catch-up; cleared stream buffers must also invalidate cached barriers.
      transient.isHydratingTranscript = true;
    }
    if (transient || openedReplayGate) {
      this.states.bump(workspaceId);
    }
    if (transient && !transient.caughtUp && this.preReplayUsageSnapshot.delete(workspaceId))
      this.usageStore.bump(workspaceId);
    const existingPagination =
      this.historyPagination.get(workspaceId) ?? createInitialHistoryPaginationState();
    this.historyPagination.set(workspaceId, { ...existingPagination, loading: false });
  }

  /**
   * End hydration for a workspace whose session tape replay was refused and show the reason as
   * an error row. The onChat loop stops (no attempt-finished hook runs), so this also clears the
   * attempt's buffers and opens the replay gate. History stays unverified, so the send barrier
   * stays closed.
   */
  private showSessionTapeReplayRefusal(workspaceId: string, message: string): void {
    if (!this.isWorkspaceRegistered(workspaceId)) return;
    this.clearReplayBuffers(workspaceId);
    this.chatReplayPendingWorkspaces.delete(workspaceId);
    const transient = this.chatTransientState.get(workspaceId);
    if (transient) transient.isHydratingTranscript = false;
    this.assertGet(workspaceId).handleStreamError({
      type: "stream-error",
      messageId: "session-tape-replay-refused",
      error: message,
      errorType: "session_tape_replay",
    });
    this.states.bump(workspaceId);
  }

  /**
   * Register a workspace and initialize local state.
   */

  /**
   * Imperative metadata lookup — no React subscription. Safe to call from
   * event handlers / callbacks without causing re-renders.
   */
  getWorkspaceMetadata(workspaceId: string): FrontendWorkspaceMetadata | undefined {
    return this.workspaceMetadata.get(workspaceId);
  }

  addWorkspace(metadata: FrontendWorkspaceMetadata): void {
    const workspaceId = metadata.id;

    // Skip if already registered
    if (this.workspaceMetadata.has(workspaceId)) {
      return;
    }

    // Store metadata for name lookup
    this.workspaceMetadata.set(workspaceId, metadata);
    this.derived.bump("workspaces");
    // A new sub-agent changes its ancestors' open sub-agents, and its usage may have changed
    // before this parent link was known (listAncestorIds found no ancestors then).
    this.refreshAncestorSubagentUsage(workspaceId);

    // Backend guarantees createdAt via config.ts - this should never be undefined
    assert(
      metadata.createdAt,
      `Workspace ${workspaceId} missing createdAt - backend contract violated`
    );

    const aggregator = this.getOrCreateAggregator(
      workspaceId,
      metadata.createdAt,
      metadata.unarchivedAt
    );

    // Initialize recency cache and bump derived store immediately
    // This ensures UI sees correct workspace order before messages load
    const initialRecency = aggregator.getRecencyTimestamp();
    if (initialRecency !== null) {
      this.recencyCache.set(workspaceId, initialRecency);
      this.derived.bump("recency");
    }

    // Initialize transient chat state
    if (!this.chatTransientState.has(workspaceId)) {
      this.chatTransientState.set(workspaceId, createInitialChatTransientState());
    }

    if (!this.historyPagination.has(workspaceId)) {
      this.historyPagination.set(workspaceId, createInitialHistoryPaginationState());
    }

    // Clear stale streaming state
    aggregator.clearActiveStreams();

    // Registration must not fetch usage for every workspace in the sidebar.
    if (this.isWorkspaceOnScreen(workspaceId) || this.usageStore.hasKeySubscribers(workspaceId)) {
      this.refreshSessionUsage(workspaceId);
    }

    // Stats snapshots are subscribed lazily via subscribeStats().
    this.subscribeToStats(workspaceId);
    this.subscribeToTimeline(workspaceId);

    this.ensureOnChatSubscriptions();

    if (!this.client) {
      console.warn(`[WorkspaceStore] No ORPC client available for workspace ${workspaceId}`);
    }
  }

  markPendingInitialSend(
    workspaceId: string,
    pendingStreamModel: string | null,
    pendingUserMessage?: PendingInitialUserMessage,
    pendingCreationInit?: PendingCreationInit
  ): void {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return;
    }

    aggregator.markOptimisticPendingStreamStart(
      pendingStreamModel,
      pendingUserMessage,
      pendingCreationInit
    );
    this.states.bump(workspaceId);
  }

  /**
   * A creation send failed or was abandoned: drop the optimistic startup barrier and the
   * presentation-only first-message row. The stand-in creation card stays: workspace init keeps
   * running regardless of the send, and the real init-start (live or replayed) replaces it.
   */
  clearPendingInitialSendState(workspaceId: string): void {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return;
    }

    const hadPendingStream = aggregator.getPendingStreamStartTime() != null;
    if (hadPendingStream) {
      aggregator.clearPendingStreamStart();
    }
    const clearedRow = aggregator.clearPendingInitialUserMessage();
    if (hadPendingStream || clearedRow) {
      this.states.bump(workspaceId);
    }
  }

  markPendingCreationInit(workspaceId: string, pendingCreationInit: PendingCreationInit): void {
    const aggregator = this.aggregators.get(workspaceId);
    if (!aggregator) {
      return;
    }

    aggregator.markPendingCreationInit(pendingCreationInit);
    this.states.bump(workspaceId);
  }

  /**
   * Remove a workspace and clean up subscriptions.
   */
  removeWorkspace(workspaceId: string): void {
    // Before the metadata goes: the ancestor walk reads this workspace's parent link.
    this.refreshAncestorSubagentUsage(workspaceId);

    // Clean up consumer manager state
    this.consumerManager.removeWorkspace(workspaceId);

    // Clean up idle callback to prevent stale callbacks
    this.cancelPendingIdleBump(workspaceId);
    this.cancelPendingStreamingBump(workspaceId);
    this.streamingStatsStore.delete(workspaceId);
    this.releaseStreamingMessageChannel(workspaceId);
    this.lastUserPromptStore.bump(workspaceId);
    this.lastUserPromptStore.delete(workspaceId);

    if (this.activeWorkspaceId === workspaceId) {
      this.activeWorkspaceId = null;
    }
    this.pinnedWorkspaces.delete(workspaceId);

    const statsUnsubscribe = this.statsUnsubscribers.get(workspaceId);
    if (statsUnsubscribe) {
      statsUnsubscribe();
      this.statsUnsubscribers.delete(workspaceId);
    }
    const timelineUnsubscribe = this.timelineUnsubscribers.get(workspaceId);
    if (timelineUnsubscribe) {
      timelineUnsubscribe();
      this.timelineUnsubscribers.delete(workspaceId);
    }

    this.onChatControllers.get(workspaceId)?.abort();
    this.onChatControllers.delete(workspaceId);
    this.chatReplayPendingWorkspaces.delete(workspaceId);
    this.currentOnChatAttempts.delete(workspaceId);
    // A pending refresh can never get its baseline from a removed workspace.
    this.settleTranscriptRefresh(workspaceId, {
      kind: "failed",
      error: TRANSCRIPT_REFRESH_SUBSCRIPTION_ENDED_ERROR,
    });

    this.pendingReplayReset.delete(workspaceId);

    // Clean up state
    this.states.delete(workspaceId);
    this.usageStore.delete(workspaceId);
    this.consumersStore.delete(workspaceId);
    this.aggregators.delete(workspaceId);
    this.resetStaleSkeletonDeadline(workspaceId);
    this.chatTransientState.delete(workspaceId);
    this.acceptedRestoreHeldInputs.delete(workspaceId);
    this.visibleHeldInputsCache.delete(workspaceId);
    this.workspaceMetadata.delete(workspaceId);
    this.derived.bump("workspaces");
    this.workspaceActivity.delete(workspaceId);
    this.refreshActiveGoalCount();
    this.workspaceTerminalActivity.delete(workspaceId);
    this.activityStreamingStartRecency.delete(workspaceId);
    this.recencyCache.delete(workspaceId);
    this.workspaceShellStatusCache.delete(workspaceId);
    this.sidebarStateCache.delete(workspaceId);
    this.sidebarStateSourceState.delete(workspaceId);
    this.workspaceCreatedAt.delete(workspaceId);
    this.workspaceStats.delete(workspaceId);
    this.statsStore.delete(workspaceId);
    this.statsListenerCounts.delete(workspaceId);
    this.workspaceTimelines.delete(workspaceId);
    this.timelineStore.delete(workspaceId);
    this.timelineListenerCounts.delete(workspaceId);
    this.historyPagination.delete(workspaceId);
    this.preReplayUsageSnapshot.delete(workspaceId);
    this.sessionUsage.delete(workspaceId);
    this.sessionUsageRequestVersion.delete(workspaceId);
    this.subagentUsage.delete(workspaceId);
    this.subagentUsageFetches.delete(workspaceId);

    this.ensureOnChatSubscriptions();
    this.derived.bump("recency");
  }

  /**
   * Sync workspaces with metadata - add new, remove deleted.
   */
  syncWorkspaces(workspaceMetadata: Map<string, FrontendWorkspaceMetadata>): void {
    const metadataIds = new Set(Array.from(workspaceMetadata.values()).map((m) => m.id));
    const currentIds = new Set(this.workspaceMetadata.keys());

    // Add new workspaces; refresh the metadata snapshot for existing ones so
    // imperative readers (getWorkspaceMetadata) don't act on stale fields
    // (e.g. the pin keybind toggling off a pinnedAt set after initial load).
    for (const metadata of workspaceMetadata.values()) {
      if (!currentIds.has(metadata.id)) {
        this.addWorkspace(metadata);
      } else {
        this.workspaceMetadata.set(metadata.id, metadata);
      }
    }

    // Remove deleted workspaces
    for (const workspaceId of currentIds) {
      if (!metadataIds.has(workspaceId)) {
        this.removeWorkspace(workspaceId);
      }
    }

    // Re-evaluate live subscriptions after additions/removals.
    // removeWorkspace can clear active/pinned ownership when the removed workspace
    // was visible (e.g., stale singleton state between integration tests),
    // leaving addWorkspace's ensureOnChatSubscriptions targeting the old workspace.
    // This final call reconciles the subscriptions with the current active/pinned ids
    // + registration state.
    this.ensureOnChatSubscriptions();
  }

  /**
   * Cleanup all subscriptions (call on unmount).
   */
  dispose(): void {
    // Clean up consumer manager
    this.consumerManager.dispose();

    for (const unsubscribe of this.statsUnsubscribers.values()) {
      unsubscribe();
    }
    this.statsUnsubscribers.clear();
    for (const unsubscribe of this.timelineUnsubscribers.values()) {
      unsubscribe();
    }
    this.timelineUnsubscribers.clear();

    // Release every refresh waiter before the loops observe their aborted signals.
    for (const workspaceId of Array.from(this.transcriptRefreshRequests.keys())) {
      this.settleTranscriptRefresh(workspaceId, { kind: "cancelled" });
    }
    this.currentOnChatAttempts.clear();

    for (const controller of this.onChatControllers.values()) {
      controller.abort();
    }
    this.onChatControllers.clear();

    if (this.activityAbortController) {
      this.activityAbortController.abort();
      this.activityAbortController = null;
    }

    if (this.terminalActivityAbortController) {
      this.terminalActivityAbortController.abort();
      this.terminalActivityAbortController = null;
    }

    // Abort client-scoped subscriptions (providers.onConfigChanged, stats, etc.)
    // so async iterators/timers cannot mutate cleared state after disposal.
    this.clientChangeController.abort();

    this.activeWorkspaceId = null;
    this.pinnedWorkspaces.clear();
    this.chatReplayPendingWorkspaces.clear();
    this.pendingReplayReset.clear();
    this.states.clear();
    this.derived.clear();
    this.usageStore.clear();
    this.consumersStore.clear();
    this.aggregators.clear();
    for (const workspaceId of Array.from(this.staleSkeletonDeadlines.keys())) {
      this.resetStaleSkeletonDeadline(workspaceId);
    }
    this.chatTransientState.clear();
    this.workspaceMetadata.clear();
    this.workspaceActivity.clear();
    this.activeGoalCount = 0;
    this.activeGoalCountStore.clear();
    this.workspaceTerminalActivity.clear();
    this.activityStreamingStartRecency.clear();
    this.workspaceStats.clear();
    this.statsStore.clear();
    this.statsListenerCounts.clear();
    this.workspaceTimelines.clear();
    this.timelineStore.clear();
    this.timelineListenerCounts.clear();
    this.historyPagination.clear();
    this.preReplayUsageSnapshot.clear();
    this.sessionUsage.clear();
    this.recencyCache.clear();
    this.sidebarStateCache.clear();
    this.workspaceCreatedAt.clear();
  }

  /**
   * Subscribe to file-modifying tool completions.
   * @param listener Called with workspaceId when a file-modifying tool completes
   * @param workspaceId If provided, only notify for this workspace
   */
  subscribeFileModifyingTool(
    listener: (workspaceId: string) => void,
    workspaceId?: string
  ): () => void {
    if (workspaceId) {
      // Per-workspace: wrap listener to match subscribeKey signature
      return this.fileModifyingToolSubs.subscribeKey(workspaceId, () => listener(workspaceId));
    }
    // All workspaces: subscribe to global notifications
    return this.fileModifyingToolSubs.subscribeAny(() => {
      // Notify for all workspaces that have pending changes
      for (const wsId of this.fileModifyingToolMs.keys()) {
        listener(wsId);
      }
    });
  }

  /**
   * Get when a file-modifying tool last completed for this workspace.
   * Returns undefined if no tools have completed since last clear.
   */
  getFileModifyingToolMs(workspaceId: string): number | undefined {
    return this.fileModifyingToolMs.get(workspaceId);
  }

  /**
   * Clear the file-modifying tool timestamp after ReviewPanel has consumed it.
   */
  clearFileModifyingToolMs(workspaceId: string): void {
    this.fileModifyingToolMs.delete(workspaceId);
  }

  /**
   * Simulate a file-modifying tool completion for testing.
   * Triggers the same subscription as a real tool-call-end for file_edit_* or bash.
   */
  simulateFileModifyingToolEnd(workspaceId: string): void {
    this.fileModifyingToolMs.set(workspaceId, Date.now());
    this.fileModifyingToolSubs.bump(workspaceId);
  }

  // Private methods

  /**
   * Get or create aggregator for a workspace.
   *
   * REQUIRES: createdAt must be provided for new aggregators.
   * Backend guarantees every workspace has createdAt via config.ts.
   *
   * If aggregator already exists, createdAt is optional (it was already set during creation).
   */
  private getOrCreateAggregator(
    workspaceId: string,
    createdAt: string,
    unarchivedAt?: string
  ): StreamingMessageAggregator {
    if (!this.aggregators.has(workspaceId)) {
      // Create new aggregator with required createdAt and workspaceId for localStorage persistence
      const aggregator = new StreamingMessageAggregator(createdAt, workspaceId, unarchivedAt);
      // Wire up navigation callback for notification clicks
      if (this.navigateToWorkspaceCallback) {
        aggregator.onNavigateToWorkspace = this.navigateToWorkspaceCallback;
      }
      // Wire up response-complete forwarding for the "notify on response" feature.
      aggregator.onResponseComplete = this.forwardResponseComplete;
      this.aggregators.set(workspaceId, aggregator);
      this.workspaceCreatedAt.set(workspaceId, createdAt);
    } else if (unarchivedAt) {
      // Update unarchivedAt on existing aggregator (e.g., after restore from archive)
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      this.aggregators.get(workspaceId)!.setUnarchivedAt(unarchivedAt);
    }

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
    return this.aggregators.get(workspaceId)!;
  }

  private shouldBumpStateForBufferedStreamFallback(data: WorkspaceChatMessage): boolean {
    if (!("type" in data)) {
      return false;
    }

    return (
      data.type === "stream-start" ||
      data.type === "stream-end" ||
      data.type === "stream-abort" ||
      data.type === "stream-error"
    );
  }

  /**
   * Check if data is a buffered event type by checking the handler map.
   * This ensures isStreamEvent() and processStreamEvent() can never fall out of sync.
   */
  private isBufferedEvent(data: WorkspaceChatMessage): boolean {
    if (!("type" in data)) {
      return false;
    }

    // Buffer high-frequency stream events (including bash/task live updates) until
    // caught-up so full-replay reconnects can deterministically rebuild transient state.
    return (
      data.type in this.bufferedEventHandlers ||
      data.type === "bash-output" ||
      data.type === "task-created" ||
      data.type === "workflow-run-attached"
    );
  }

  private handleChatMessage(
    workspaceId: string,
    data: OnChatEvent,
    attemptContext?: OnChatAttemptContext
  ): void {
    // Replay batch (#4868): consecutive history rows grouped to save one frame per row. Each row
    // takes the single-row path, which old servers and non-batchable rows still use.
    if (data.type === "message-batch") {
      for (const row of data.messages) this.handleChatMessage(workspaceId, row, attemptContext);
      return;
    }
    // Aggregator must exist - workspaces are initialized in addWorkspace() before subscriptions run.
    const aggregator = this.assertGet(workspaceId);

    const transient = this.assertChatTransientState(workspaceId);

    if (isCaughtUpMessage(data)) {
      const replay = data.replay ?? "full";

      if (data.historyReplayStatus === "failed") {
        // The server could not read/emit history but still closed the attempt (caught-up is
        // sent from a `finally`). Nothing here is authoritative: drop this attempt's buffered
        // rows, keep the aggregator rows and the last good cursor as a provisional view, apply
        // only the queue/retry snapshots (Stop and queue state stay current), keep the barrier
        // closed, and abort the attempt so the loop retries with increasing backoff.
        assert(!transient.caughtUp, "a failed caught-up must not arrive after catch-up");
        transient.historicalMessages.length = 0;
        // The retry snapshot is only replayed while a retry is scheduled or abandoned, so its
        // absence is authoritative: a retry that resolved while disconnected must not keep its
        // banner (and Stop) alive through the outage.
        transient.autoRetryStatus = null;
        // Held inputs are replayed only while non-empty (like the retry snapshot).
        transient.heldInputs = NO_HELD_INPUTS;
        for (const event of transient.pendingStreamEvents) {
          if (
            isQueuedMessageChanged(event) ||
            isHeldInputsChanged(event) ||
            isAutoRetryStatusEvent(event)
          ) {
            this.processStreamEvent(workspaceId, aggregator, event);
          }
        }
        transient.pendingStreamEvents.length = 0;
        transient.replayFailed = true;
        console.warn(
          `[WorkspaceStore] onChat history replay failed for ${workspaceId}; keeping cached rows and retrying`
        );
        this.states.bump(workspaceId);
        attemptContext?.abort();
        return;
      }

      if (data.downgradeReason !== undefined) {
        // Dev observability: a requested since reconnect was downgraded to a full
        // replay server-side. Silent downgrades previously hid full re-transfers.
        console.debug(
          `[WorkspaceStore] onChat replay downgraded to full for ${workspaceId}: ${data.downgradeReason}`
        );
      }

      // The server reports since only when this client requested it, so the attempt
      // context must carry the requested anchor. If it is somehow missing, appending
      // would let stale suffix rows survive and replace-mode would drop rows below the
      // anchor — force a clean full resubscribe instead. The deferred reset behavior
      // (resetChatStateForReplay runs only after the next attempt's iterator is
      // established) keeps the current UI visible until the full replay lands.
      const sinceContext = replay === "since" ? attemptContext?.since : undefined;
      if (replay === "since" && !sinceContext) {
        console.warn(
          `[WorkspaceStore] since caught-up without an attempt anchor for ${workspaceId}; forcing full resubscribe`
        );
        aggregator.setServerHistoryCursor(null);
        this.clearReplayBuffers(workspaceId);
        attemptContext?.abort();
        return;
      }

      // Check if there's an active stream in buffered events (reconnection scenario).
      const pendingEvents = transient.pendingStreamEvents;
      const hasActiveStream = getBufferedActiveStreamStart(pendingEvents) !== null;

      // StreamManager persists the finalized row before it leaves STREAMING and emits
      // stream-end, so a replay in that window carries both the finalized row and a stream
      // replay of the same message. The stream replay's parts start after the stream cursor
      // (the local assembly) or from nothing (no cursor applied), never after the finalized
      // row: seeding the rebuild with that row showed the reply's tail twice (#4505 UAT).
      // Drop the row; the replayed parts plus the buffered stream-end rebuild the message.
      const replayedStreamMessageId = getBufferedReplayedStreamMessageId(pendingEvents);
      const replayedHistoryMessages =
        replayedStreamMessageId === undefined
          ? transient.historicalMessages
          : transient.historicalMessages.filter(
              (message) => message.id !== replayedStreamMessageId
            );

      const serverActiveStreamMessageId = data.cursor?.stream?.messageId;
      const localActiveStreamMessageId = aggregator.getActiveStreamMessageId();
      const streamContextMismatched =
        serverActiveStreamMessageId !== undefined &&
        serverActiveStreamMessageId !== localActiveStreamMessageId;

      // Track the server's replay window start for accurate reconnect cursors.
      // This prevents loadOlderHistory-prepended pages from polluting the cursor.
      const serverOldestSeq = data.cursor?.history?.oldestHistorySequence;
      if (typeof serverOldestSeq === "number") {
        aggregator.setEstablishedOldestHistorySequence(serverOldestSeq);
      }

      // Defensive cleanup:
      // - full replay means backend rebuilt state from scratch, so stale local stream contexts
      //   must be cleared even if a stream cursor is present in caught-up metadata.
      // - no stream cursor means no active stream exists server-side.
      // - mismatched stream IDs means local context is stale (e.g., stream A ended while
      //   disconnected and stream B is now active), so clear before replaying pending events.
      if (
        replay === "full" ||
        serverActiveStreamMessageId === undefined ||
        streamContextMismatched
      ) {
        aggregator.clearActiveStreams();
      }
      // When server confirms no active stream, a normal pending-start is stale and should end.
      // Preserve exactly one optimistic new-chat catch-up cycle: the first authoritative idle
      // caught-up can arrive before the delayed first send is replayed, but if a later catch-up
      // still reports no active stream then the optimistic barrier was stale and must clear.
      if (serverActiveStreamMessageId === undefined) {
        aggregator.clearPendingStreamStartIfNotOptimistic();
      }

      // Every replay (full or since) re-sends the held-input list while it is non-empty, buffered
      // until after this reset, so a list emptied while disconnected cannot linger.
      transient.heldInputs = NO_HELD_INPUTS;

      if (replay === "full") {
        // Full replay replaces backend-derived history state. Reset transient UI-only
        // fields before replay hydration so stale values do not survive reconnect fallback.
        // queuedMessage is safe to clear because backend now replays a fresh
        // queued-message-changed snapshot before caught-up.
        transient.queuedMessage = null;

        // Auto-retry status is ephemeral and may have resolved while disconnected.
        // Clear stale banners so reconnect UI reflects replayed events only.
        transient.autoRetryStatus = null;

        // Server can downgrade a requested since reconnect to full replay.
        // Clear stale interruption suppression state so retry UI is derived solely
        // from the replayed transcript instead of a pre-disconnect abort reason.
        aggregator.clearLastAbortReason();

        // Every full replay replaces the window seed (#4961), absent included: a stale seed must
        // not survive a window that reached the epoch start.
        aggregator.setWindowSeed(data.windowSeed ?? null);
      }

      clearStaleLiveToolState(transient, {
        replacesHistory: replay === "full",
        streamGone: !data.cursor?.stream || streamContextMismatched,
      });

      const streamEvents = loadReplayedBridgeCalls(aggregator, pendingEvents);

      if (sinceContext) {
        // Since replay: the replayed rows are the authoritative suffix for
        // rows at/above the requested anchor. Preserve the richer local assembly of
        // the active stream only when the server-confirmed stream matches the local
        // stream the attempt's cursor was built from; otherwise replayed rows plus
        // subsequently replayed stream events rebuild the stream message (stale local
        // contexts were already cleared above). A replayed stream-start for the local stream
        // also confirms the match: the server applied this attempt's stream cursor, and the
        // stream may have ended before caught-up (so the caught-up carries no stream cursor).
        const localStreamMessageId = sinceContext.localActiveStreamMessageId;
        const preservedActiveStreamMessageId =
          localStreamMessageId !== undefined &&
          (serverActiveStreamMessageId === localStreamMessageId ||
            replayedStreamMessageId === localStreamMessageId)
            ? localStreamMessageId
            : undefined;
        aggregator.reconcileSinceReplay({
          requestedAnchorSequence: sinceContext.requestedAnchorSequence,
          messages: replayedHistoryMessages,
          preservedActiveStreamMessageId,
          hasActiveStream,
        });
      } else if (replayedHistoryMessages.length > 0) {
        const loadMode = replay === "full" ? "replace" : "append";
        aggregator.loadHistoricalMessages(replayedHistoryMessages, hasActiveStream, {
          mode: loadMode,
        });
      } else if (replay === "full") {
        // Full replay can legitimately contain zero messages (e.g. compacted to empty).
        aggregator.loadHistoricalMessages([], hasActiveStream, { mode: "replace" });
      }
      transient.historicalMessages.length = 0;

      // Store the server-issued cursor for the next reconnect (full and since replays
      // both refresh it). A caught-up without a cursor means the server could not
      // advertise a trustworthy reconnect point (e.g. replay failure), so clear the
      // stored cursor and let the next subscribe fall back to a full replay.
      aggregator.setServerHistoryCursor(data.cursor?.history ?? null);

      // Mark that we're replaying buffered history (prevents O(N) scheduling)
      transient.replayingHistory = true;

      // Process buffered stream events now that history is loaded
      for (const event of streamEvents) {
        this.processStreamEvent(workspaceId, aggregator, event);
      }
      pendingEvents.length = 0;
      aggregator.replayStreamingBridgeCalls();
      aggregator.pruneBridgeCalls();

      // Done replaying buffered events.
      transient.replayingHistory = false;

      if (replay === "since" && data.hasOlderHistory === undefined) {
        // Since reconnects keep the pre-disconnect pagination state. The server
        // omits hasOlderHistory for this mode because the client already knows it.
        if (!this.historyPagination.has(workspaceId)) {
          this.historyPagination.set(workspaceId, createInitialHistoryPaginationState());
        }
      } else {
        this.historyPagination.set(
          workspaceId,
          this.deriveHistoryPaginationState(aggregator, data.hasOlderHistory)
        );
      }
      // Mark as caught up. Only a complete full/since replay verifies the transcript: the
      // store never requests live mode (it replays no history), so a live caught-up lets
      // events flow but leaves the mutation barrier closed.
      transient.caughtUp = true;
      this.chatReplayPendingWorkspaces.delete(workspaceId);
      transient.historyVerified = replay !== "live";
      transient.replayFailed = false;
      transient.isHydratingTranscript = false;
      transient.cachedTranscriptStale = false;
      transient.fullReplayInFlight = false;
      this.resetStaleSkeletonDeadline(workspaceId);
      this.lastUserPromptStore.bump(workspaceId);
      this.states.bump(workspaceId);
      // No-op unless this is the workspace the latest switch targeted.
      markChatSwitchMilestone(workspaceId, "caught-up", { replay });
      this.preloadToolCardsOnce();
      this.checkAndBumpRecencyIfChanged(); // Messages loaded, update recency

      // Replay resets clear the aggregator before history is rebuilt. Drop the temporary
      // fallback snapshot and recompute usage immediately once catch-up is authoritative.
      this.preReplayUsageSnapshot.delete(workspaceId);
      this.usageStore.bump(workspaceId);

      // Hydrate consumer breakdown from persisted cache when possible.
      // Fall back to tokenization when no cache (or stale cache) exists.
      if (aggregator.getAllMessages().length > 0) {
        this.ensureConsumersCached(workspaceId, aggregator);
      }

      // The requested anchor is consumed by exactly one caught-up. A duplicate
      // caught-up in the same attempt would be anomalous; dropping the anchor makes
      // it hit the hard fallback above instead of reconciling against a stale anchor.
      if (attemptContext) {
        attemptContext.since = undefined;
      }

      // A verified caught-up from an attempt the pending refresh request owns is its fresh
      // baseline; the paging pass below re-reads any pre-window range and settles it.
      const refreshRequest = attemptContext?.refreshRequest;
      if (
        refreshRequest &&
        transient.historyVerified &&
        this.transcriptRefreshRequests.get(workspaceId) === refreshRequest
      ) {
        this.runTranscriptRefreshPass(refreshRequest).catch((error: unknown) => {
          console.error(
            `[WorkspaceStore] Transcript refresh pass failed for ${workspaceId}:`,
            error
          );
          this.settleTranscriptRefresh(workspaceId, {
            kind: "failed",
            error: error instanceof Error ? error.message : TRANSCRIPT_REFRESH_PAGE_READ_ERROR,
          });
        });
      }

      return;
    }

    // Heartbeat events are no-ops for UI state - they exist only for connection liveness detection
    if ("type" in data && data.type === "heartbeat") {
      return;
    }

    // OPTIMIZATION: Buffer stream events until caught-up to reduce excess re-renders
    // When first subscribing to a workspace, we receive:
    // 1. Historical messages from chat.jsonl (potentially hundreds of messages)
    // 2. Partial stream state (if stream was interrupted)
    // 3. Active stream events (if currently streaming)
    //
    // Without buffering, each event would trigger a separate re-render as messages
    // arrive one-by-one over IPC. By buffering until "caught-up", we:
    // - Load all historical messages in one batch (O(1) render instead of O(N))
    // - Replay buffered stream events after history is loaded
    // - Provide correct context for stream continuation (history is complete)
    //
    // This is especially important for workspaces with long histories (100+ messages),
    // where unbuffered rendering would cause visible lag and UI stutter.
    if (!transient.caughtUp && isStreamError(data) && data.replay === true) {
      // Show replayed terminal errors immediately so reconnect UIs preserve the same
      // failure classification/copy as the live session, then replay them again after
      // history loads so full-replay replacement does not wipe the error back out.
      applyWorkspaceChatEventToAggregator(aggregator, data, { allowSideEffects: false });
      transient.pendingStreamEvents.push(data);
      // WorkspaceState may now clear its buffered active-stream fallback based on the appended
      // terminal error, so invalidate after the pending-events snapshot is up to date.
      this.states.bump(workspaceId);
      return;
    }

    if (isPluginHookNoticeEvent(data) || isGoalBudgetLimitedEvent(data)) {
      // Live-only toasts: the server never saves or replays them, and they change no rows. Show
      // them at once, never buffered, so no caught-up outcome (a failed replay drops the buffer)
      // can lose them.
      this.processStreamEvent(workspaceId, aggregator, data);
      return;
    }

    if (!transient.caughtUp && this.isBufferedEvent(data)) {
      const shouldApplyImmediately =
        isStreamLifecycle(data) ||
        isStreamAbort(data) ||
        isRuntimeStatus(data) ||
        isInitStart(data) ||
        isInitOutput(data) ||
        isInitEnd(data);

      if (shouldApplyImmediately) {
        // SSH/Coder init replay can be the only transcript content for a new workspace.
        // Apply it immediately so reconnects show the latest init snapshot before caught-up;
        // the aggregator treats replayed init-start/output as idempotent, so the buffered
        // catch-up pass can reuse the same events without blanking or duplicating the row.
        applyWorkspaceChatEventToAggregator(aggregator, data, { allowSideEffects: false });
        if (isInitOutput(data)) {
          aggregator.flushPendingInitOutput();
          this.scheduleIdleStateBump(workspaceId);
        } else {
          this.states.bump(workspaceId);
        }
      }

      transient.pendingStreamEvents.push(data);
      if (this.shouldBumpStateForBufferedStreamFallback(data)) {
        // WorkspaceState now derives the streaming barrier fallback from pending stream events,
        // so buffered start/terminal transitions must invalidate the memoized hydration snapshot.
        this.states.bump(workspaceId);
      }
      return;
    }

    // Buffered events also pass through processStreamEvent. Only this path is live.
    this.forwardLiveSpeech(workspaceId, aggregator, data, transient.caughtUp);

    // Process event immediately (already caught up or not a stream event)
    this.processStreamEvent(workspaceId, aggregator, data);
  }

  /** Applies a whole message that arrived live, after the history caught up. */
  private applyLiveMuxMessage(
    workspaceId: string,
    aggregator: StreamingMessageAggregator,
    data: ChatMuxMessage
  ): void {
    applyWorkspaceChatEventToAggregator(aggregator, data);
    // The row that accepts a send carries its id: resolve that send's draft entry.
    if (data.role === "user" && Array.isArray(data.metadata?.sendIds)) {
      getDraftStore().onSendEvent(workspaceId, data.metadata.sendIds);
    }

    const muxMeta = data.metadata?.muxMetadata as { type?: string } | undefined;
    const isCompactionBoundarySummary =
      data.role === "assistant" &&
      (data.metadata?.compactionBoundary === true || muxMeta?.type === "compaction-summary");

    if (isCompactionBoundarySummary) {
      // Live compaction prunes older messages inside the aggregator; refresh the
      // pagination cursor so "Load more" starts from the new oldest visible sequence.
      this.historyPagination.set(workspaceId, this.deriveHistoryPaginationState(aggregator));
    }

    // Whole messages can change the last human prompt; token/tool deltas cannot.
    this.lastUserPromptStore.bump(workspaceId);
    this.states.bump(workspaceId);
    this.usageStore.bump(workspaceId);
    this.checkAndBumpRecencyIfChanged();
  }

  /** A spawned task, listed under its task call until that call ends. */
  private addLiveTaskId(workspaceId: string, data: TaskCreatedEvent): void {
    // A bridged spawn's tasks are in its bridge-call record, and no tool-call-end would ever
    // clear an entry under its id.
    if (isBridgeCallId(data.toolCallId)) return;
    const transient = this.assertChatTransientState(workspaceId);

    const prev = transient.liveTaskIds.get(data.toolCallId) ?? [];
    if (prev.includes(data.taskId)) return;

    transient.liveTaskIds.set(data.toolCallId, [...prev, data.taskId]);

    // Low-frequency: bump immediately so the user can open the child workspace quickly.
    this.states.bump(workspaceId);
  }

  private processStreamEvent(
    workspaceId: string,
    aggregator: StreamingMessageAggregator,
    data: WorkspaceChatMessage
  ): void {
    // Handle special events first
    if (isStreamError(data)) {
      const transient = this.assertChatTransientState(workspaceId);

      // Suppress side effects during buffered replay (we're just hydrating UI state), but allow
      // them for live errors even before we're "caught up": a pre-stream stream-error (before any
      // stream-start) can arrive during startup/reconnect.
      const allowSideEffects = !transient.replayingHistory;

      applyWorkspaceChatEventToAggregator(aggregator, data, { allowSideEffects });

      // stream-error is a terminal stream event, just like stream-end/stream-abort.
      // Mirror their cleanup so subscribers don't see stale streaming stats from the
      // failed stream — applyWorkspaceChatEventToAggregator already cleared token
      // state; we now flush any pending coalesced bump and invalidate the
      // streamingStatsStore cache so useWorkspaceStreamingStats returns null.
      this.cancelPendingIdleBump(workspaceId);
      this.cancelPendingStreamingBump(workspaceId);
      this.releaseStreamingMessageChannel(workspaceId);
      this.states.bump(workspaceId);
      this.streamingStatsStore.bump(workspaceId);
      // Usage changes were skipped while the stream was live (isOwnStreamLive).
      this.refreshSessionUsage(workspaceId);
      return;
    }

    if (isDeleteMessage(data)) {
      applyWorkspaceChatEventToAggregator(aggregator, data);
      this.cleanupStaleLiveToolState(workspaceId, aggregator);
      this.lastUserPromptStore.bump(workspaceId);
      this.states.bump(workspaceId);
      this.checkAndBumpRecencyIfChanged();
      this.usageStore.bump(workspaceId);
      this.consumerManager.scheduleCalculation(workspaceId, aggregator);
      return;
    }

    if (isBashOutputEvent(data)) {
      if (data.text.length === 0) return;

      const transient = this.assertChatTransientState(workspaceId);

      // Avoid unnecessary re-renders if this event didn't change the stored state.
      if (
        !applyLiveBashOutputEvent(transient.liveBashOutput, data, BASH_TRUNCATE_MAX_TOTAL_BYTES)
      ) {
        return;
      }

      // High-frequency: throttle UI updates like other delta-style events.
      this.scheduleIdleStateBump(workspaceId);
      return;
    }

    if (isWorkflowRunAttachedEvent(data)) {
      const transient = this.assertChatTransientState(workspaceId);
      const current = transient.liveWorkflowRuns.get(data.toolCallId);
      const nextRun = data.run ?? (current?.runId === data.runId ? current.run : undefined);
      if (current?.runId === data.runId && current.run === nextRun) {
        return;
      }

      transient.liveWorkflowRuns.set(data.toolCallId, {
        runId: data.runId,
        ...(nextRun != null ? { run: nextRun } : {}),
      });

      this.states.bump(workspaceId);
      return;
    }

    if (isTaskCreatedEvent(data)) {
      this.addLiveTaskId(workspaceId, data);
      return;
    }
    // Try buffered event handlers (single source of truth)
    if ("type" in data && data.type in this.bufferedEventHandlers) {
      this.bufferedEventHandlers[data.type](workspaceId, aggregator, data);
      return;
    }

    // Regular messages (XumMessage without type field)
    if (isMuxMessage(data)) {
      const transient = this.assertChatTransientState(workspaceId);

      if (!transient.caughtUp) {
        // Buffer historical XumMessages. A tool call starts the lazy cards' download, which
        // then runs in parallel with the rest of the replay.
        requestToolCardsForRows([data]);
        transient.historicalMessages.push(data);
      } else {
        // Process live events immediately (after history loaded)
        this.applyLiveMuxMessage(workspaceId, aggregator, data);
      }
      return;
    }

    // If we reach here, unknown message type - log for debugging
    if ("role" in data || "type" in data) {
      console.error("[WorkspaceStore] Unknown message type - not processed", {
        workspaceId,
        hasRole: "role" in data,
        hasType: "type" in data,
        type: "type" in data ? (data as { type: string }).type : undefined,
        role: "role" in data ? (data as { role: string }).role : undefined,
      });
    }
    // Note: Messages without role/type are silently ignored (expected for some IPC events)
  }
}

// ============================================================================
// React Integration with useSyncExternalStore
// ============================================================================

// Singleton store instance
let storeInstance: WorkspaceStore | null = null;

/**
 * Get or create the singleton WorkspaceStore instance.
 */
function getStoreInstance(): WorkspaceStore {
  storeInstance ??= new WorkspaceStore(() => {
    // Model tracking callback - can hook into other systems if needed
  });
  return storeInstance;
}

/**
 * Direct access to the singleton store instance.
 * Use this for non-hook subscriptions (e.g., in useEffect callbacks).
 */
export const workspaceStore = {
  subscribeFileModifyingTool: (listener: (workspaceId: string) => void, workspaceId?: string) =>
    getStoreInstance().subscribeFileModifyingTool(listener, workspaceId),
  getFileModifyingToolMs: (workspaceId: string) =>
    getStoreInstance().getFileModifyingToolMs(workspaceId),
  clearFileModifyingToolMs: (workspaceId: string) =>
    getStoreInstance().clearFileModifyingToolMs(workspaceId),
  /**
   * Simulate a file-modifying tool completion for testing.
   * Triggers the same subscription as a real tool-call-end for file_edit_* or bash.
   */
  simulateFileModifyingToolEnd: (workspaceId: string) =>
    getStoreInstance().simulateFileModifyingToolEnd(workspaceId),
  /**
   * Get sidebar-specific state for a workspace.
   * Useful in tests for checking recencyTimestamp without hooks.
   */
  getWorkspaceSidebarState: (workspaceId: string) =>
    getStoreInstance().getWorkspaceSidebarState(workspaceId),
  /**
   * Whether the active subscription has delivered a complete history replay for the
   * workspace. Read by the transcript mutation barrier at dispatch time.
   */
  isWorkspaceTranscriptCaughtUp: (workspaceId: string) =>
    getStoreInstance().isWorkspaceTranscriptCaughtUp(workspaceId),
  isWorkspaceChatReplayPending: (workspaceId: string) =>
    getStoreInstance().isWorkspaceChatReplayPending(workspaceId),
  /** Per-workspace change notifications, so barrier-derived disabled states can subscribe. */
  subscribeKey: (workspaceId: string, listener: () => void) =>
    getStoreInstance().subscribeKey(workspaceId, listener),
  /** Content evidence for an edit over the rows this client holds (see the store method). */
  captureHistoryEditPrecondition: (workspaceId: string, editMessageId: string) =>
    getStoreInstance().captureHistoryEditPrecondition(workspaceId, editMessageId),
  /** Re-read the transcript after a `history-changed` refusal (see the store method). */
  requestTranscriptRefresh: (
    workspaceId: string,
    options: { throughSequence: number; editMessageId: string }
  ) => getStoreInstance().requestTranscriptRefresh(workspaceId, options),
  cancelTranscriptRefresh: (workspaceId: string) =>
    getStoreInstance().cancelTranscriptRefresh(workspaceId),
  /**
   * Register a workspace in the store (idempotent).
   * Exposed for test helpers that need to ensure workspace registration
   * before setting it as active.
   */
  addWorkspace: (metadata: FrontendWorkspaceMetadata) => getStoreInstance().addWorkspace(metadata),
  /**
   * Mark a newly-created workspace as having its first send in flight.
   * Used by creation mode so the transcript can show the starting barrier immediately.
   */
  markPendingInitialSend: (
    workspaceId: string,
    pendingStreamModel: string | null,
    pendingUserMessage?: PendingInitialUserMessage,
    pendingCreationInit?: PendingCreationInit
  ) =>
    getStoreInstance().markPendingInitialSend(
      workspaceId,
      pendingStreamModel,
      pendingUserMessage,
      pendingCreationInit
    ),
  clearPendingInitialSendState: (workspaceId: string) =>
    getStoreInstance().clearPendingInitialSendState(workspaceId),
  markPendingCreationInit: (workspaceId: string, pendingCreationInit: PendingCreationInit) =>
    getStoreInstance().markPendingCreationInit(workspaceId, pendingCreationInit),
  /**
   * Set the active workspace for onChat subscription management.
   * Exposed for test helpers that bypass React routing effects.
   */
  setActiveWorkspaceId: (workspaceId: string | null) =>
    getStoreInstance().setActiveWorkspaceId(workspaceId),
};

/**
 * Hook to get state for a specific workspace.
 * Only re-renders when THIS workspace's state changes.
 *
 * Uses per-key subscription for surgical updates - only notified when
 * this specific workspace's state changes.
 */
export function useWorkspaceState(workspaceId: string): WorkspaceState {
  const store = getStoreInstance();

  return useSyncExternalStore(
    (listener) => store.subscribeKey(workspaceId, listener),
    () => store.getWorkspaceState(workspaceId)
  );
}

/**
 * Hook to get the shell-only workspace status.
 *
 * WorkspaceShell only needs placeholder/hydration gates; subscribing to the full
 * WorkspaceState would cascade every transcript delta through the shell and sidebars.
 */
export function useWorkspaceShellStatus(workspaceId: string): WorkspaceShellStatus {
  const store = getStoreInstance();

  return useSyncExternalStore(
    (listener) => store.subscribeKey(workspaceId, listener),
    () => store.getWorkspaceShellStatus(workspaceId)
  );
}

/**
 * Keep `workspaceId`'s onChat subscription live while the calling component is mounted (the
 * /side chat tab pane renders a second transcript next to the routed chat). Pass null to opt
 * out without unmounting.
 */
export function usePinnedWorkspaceChat(workspaceId: string | null): void {
  // Each mounted pane owns its release, so split-pane unmount order cannot unpin its peers.
  useEffect(() => {
    if (!workspaceId) {
      return;
    }
    return getStoreInstance().acquirePinnedWorkspace(workspaceId);
  }, [workspaceId]);
}

/**
 * Hook to access the raw store for imperative operations.
 */
export function useWorkspaceStoreRaw(): WorkspaceStore {
  return getStoreInstance();
}

/**
 * Hook to get workspace recency timestamps.
 * Subscribes to derived state since recency is updated via derived.bump("recency").
 */
export function useWorkspaceRecency(): Record<string, number> {
  const store = getStoreInstance();

  return useSyncExternalStore(store.subscribeDerived, () => store.getWorkspaceRecency());
}

export function useActiveGoalCount(): number {
  const store = getStoreInstance();

  return useSyncExternalStore(
    store.subscribeActiveGoalCount,
    () => store.getActiveGoalCount(),
    () => 0
  );
}

export function useWorkspaceLastUserPromptInfo(
  workspaceId: string
): WorkspaceLastUserPromptInfo | null {
  const store = getStoreInstance();
  const { displayed, historyEpoch, isCaughtUp } = useSyncExternalStore(
    (listener) => store.subscribeLastUserPrompt(workspaceId, listener),
    () => store.getWorkspaceLastUserPromptSnapshot(workspaceId)
  );

  // Compaction can hide the latest user prompt behind the replay boundary.
  const [fallback, setFallback] = useState<{
    workspaceId: string;
    historyEpoch: number;
    prompt: WorkspaceLastUserPromptInfo | null;
  } | null>(null);

  useEffect(() => {
    if (displayed !== null || !isCaughtUp) {
      return;
    }
    let cancelled = false;
    void store.fetchLastUserPromptFromHistory(workspaceId).then((prompt) => {
      if (!cancelled) {
        setFallback({ workspaceId, historyEpoch, prompt });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [store, workspaceId, displayed, historyEpoch, isCaughtUp]);

  // Ignore fallback results from a superseded replay or deletion.
  return fallback?.workspaceId === workspaceId && fallback.historyEpoch === historyEpoch
    ? (displayed ?? fallback.prompt)
    : displayed;
}

/**
 * Hook to get sidebar-specific state for a workspace.
 * Only re-renders when sidebar-relevant fields change (not on every message).
 *
 * getWorkspaceSidebarState returns cached references, so this won't cause
 * unnecessary re-renders even when the subscription fires.
 */
export function useWorkspaceSidebarState(workspaceId: string): WorkspaceSidebarState {
  const store = getStoreInstance();

  return useSyncExternalStore(
    (listener) => store.subscribeKey(workspaceId, listener),
    () => store.getWorkspaceSidebarState(workspaceId)
  );
}

export function useOptionalWorkspaceSidebarState(
  workspaceId: string | null | undefined
): WorkspaceSidebarState | null {
  const store = getStoreInstance();
  const id = workspaceId ?? "";

  return useSyncExternalStore(
    (listener) => {
      if (!store.hasRegisteredWorkspace(id)) {
        return () => undefined;
      }
      return store.subscribeKey(id, listener);
    },
    () => {
      if (!store.hasRegisteredWorkspace(id)) {
        return null;
      }
      return store.getWorkspaceSidebarState(id);
    }
  );
}

/**
 * Hook to get UI-only live stdout/stderr for a running bash tool call.
 */
export function useBashToolLiveOutput(
  workspaceId: string | undefined,
  toolCallId: string | undefined
): LiveBashOutputView | null {
  const store = getStoreInstance();
  // A host that does not feed WorkspaceStore (VS Code webview) supplies its own source (#4750).
  const hostSource = useContext(LiveBashOutputSourceContext);

  return useSyncExternalStore(
    (listener) => {
      if (!workspaceId) return () => undefined;
      if (hostSource) return hostSource.subscribe(workspaceId, listener);
      return store.subscribeKey(workspaceId, listener);
    },
    () => {
      if (!workspaceId || !toolCallId) return null;
      if (hostSource) return hostSource.get(workspaceId, toolCallId);
      return store.getBashToolLiveOutput(workspaceId, toolCallId);
    }
  );
}

/**
 * The sandbox approval a bash call waits for (null when none), and whether it is the newest one
 * of its workspace, which the keyboard shortcuts answer.
 */
export function useBashSandboxApproval(
  workspaceId: string | undefined,
  toolCallId: string | undefined
): { approval: BashSandboxApprovalView; isLatest: boolean } | null {
  const store = getStoreInstance();
  const subscribe = (listener: () => void) =>
    workspaceId ? store.subscribeKey(workspaceId, listener) : () => undefined;
  const approval = useSyncExternalStore(subscribe, () =>
    workspaceId && toolCallId ? store.getBashSandboxApproval(workspaceId, toolCallId) : null
  );
  const latestToolCallId = useSyncExternalStore(subscribe, () =>
    workspaceId ? store.getLatestBashSandboxApprovalToolCallId(workspaceId) : null
  );
  return approval ? { approval, isLatest: latestToolCallId === approval.toolCallId } : null;
}

/**
 * Hook to get UI-only taskId for a running task tool call.
 *
 * This exists because foreground tasks (run_in_background=false) won't return a tool result
 * until the child workspace finishes, but we still want to expose the spawned taskId ASAP.
 */
export function useTaskToolLiveTaskIds(
  workspaceId: string | undefined,
  toolCallId: string | undefined
): string[] | null {
  const store = getStoreInstance();

  return useSyncExternalStore(
    (listener) => {
      if (!workspaceId) return () => undefined;
      return store.subscribeKey(workspaceId, listener);
    },
    () => {
      if (!workspaceId || !toolCallId) return null;
      return store.getTaskToolLiveTaskIds(workspaceId, toolCallId);
    }
  );
}

/** The place in line of a task call that waits for a parallel slot; null when it does not wait. */
export function useTaskToolParallelSlotWait(
  workspaceId: string | undefined,
  toolCallId: string | undefined
): ParallelSlotWait | null {
  const store = getStoreInstance();
  return useSyncExternalStore(
    (listener) => (workspaceId ? store.subscribeKey(workspaceId, listener) : () => undefined),
    () =>
      workspaceId && toolCallId ? store.getTaskToolParallelSlotWait(workspaceId, toolCallId) : null
  );
}

/**
 * Hook to get the exact durable workflow run attached to a running workflow tool call.
 */
export function useWorkflowToolLiveRun(
  workspaceId: string | undefined,
  toolCallId: string | undefined
): WorkflowToolLiveRunState | null {
  const store = getStoreInstance();

  return useSyncExternalStore(
    (listener) => {
      if (!workspaceId || !toolCallId) return () => undefined;
      return store.subscribeKey(workspaceId, listener);
    },
    () => {
      if (!workspaceId || !toolCallId) return null;
      return store.getWorkflowToolLiveRun(workspaceId, toolCallId);
    }
  );
}

/**
 * Hook to get an aggregator for a workspace.
 */
export function useWorkspaceAggregator(
  workspaceId: string
): StreamingMessageAggregator | undefined {
  const store = useWorkspaceStoreRaw();
  return store.getAggregator(workspaceId);
}

/** Keep a Timeline reveal target renderable while preserving transcript DOM capping. */
export function pinTimelineRevealTarget(
  workspaceId: string,
  target: { messageId?: string; toolCallId?: string }
): void {
  const store = getStoreInstance();
  const aggregator = store.getAggregator(workspaceId);
  if (aggregator) {
    aggregator.setTranscriptRevealTarget(target);
    store.bumpState(workspaceId);
  }
}

/**
 * Disable the displayed message cap for a workspace and trigger a re-render.
 * Used by HistoryHiddenMessage “Load all”.
 */
export function showAllMessages(workspaceId: string): void {
  assert(
    typeof workspaceId === "string" && workspaceId.length > 0,
    "showAllMessages requires workspaceId"
  );

  const store = getStoreInstance();
  const aggregator = store.getAggregator(workspaceId);
  if (aggregator) {
    aggregator.setShowAllMessages(true);
    store.bumpState(workspaceId);
  }
}

/**
 * Add an ephemeral message to a workspace and trigger a re-render.
 * Used for displaying frontend-only messages like /plan output.
 */
export function addEphemeralMessage(workspaceId: string, message: MuxMessage): void {
  const store = getStoreInstance();
  const aggregator = store.getAggregator(workspaceId);
  if (aggregator) {
    aggregator.addEphemeralMessage(message);
    store.bumpState(workspaceId);
  }
}

/**
 * Remove an ephemeral message from a workspace and trigger a re-render.
 * Used for dismissing frontend-only messages like /plan output.
 */
export function removeEphemeralMessage(workspaceId: string, messageId: string): void {
  const store = getStoreInstance();
  const aggregator = store.getAggregator(workspaceId);
  if (aggregator) {
    aggregator.removeMessage(messageId);
    store.bumpState(workspaceId);
  }
}

/**
 * Session cost usage as the cost displays show it: the persisted ledger (own turns plus removed
 * sub-agents), open sub-agents, and the running stream.
 */
export function sumSessionCostUsage(usage: WorkspaceUsageState): ChatUsageDisplay | undefined {
  const parts: ChatUsageDisplay[] = [];
  if (usage.sessionTotal) parts.push(usage.sessionTotal);
  if (usage.subagentTotal) parts.push(usage.subagentTotal);
  if (usage.liveCostUsage) parts.push(usage.liveCostUsage);
  return parts.length > 0 ? sumUsageHistory(parts) : undefined;
}

/** Token count of sumSessionCostUsage, so every session token display shows the same tree total. */
export function sumSessionTokens(usage: WorkspaceUsageState): number {
  const total = sumSessionCostUsage(usage);
  if (!total) return 0;
  return (
    total.input.tokens +
    total.cached.tokens +
    total.cacheCreate.tokens +
    total.output.tokens +
    total.reasoning.tokens
  );
}

/**
 * Hook for usage metadata (instant, no tokenization).
 * Updates immediately when usage metadata arrives from API responses.
 */
export function useWorkspaceUsage(workspaceId: string): WorkspaceUsageState {
  const store = getStoreInstance();
  return useSyncExternalStore(
    (listener) => store.subscribeUsage(workspaceId, listener),
    () => store.getWorkspaceUsage(workspaceId)
  );
}

/**
 * True once the workspace's persisted session-usage fetch has settled this
 * app session (success or failure). Lets the chat view's first-paint barrier
 * distinguish "usage unknown" from "no usage" so usage-derived banners
 * (CompactionWarning) can't pop in after the transcript reveals.
 */
export function useSessionUsageKnown(workspaceId: string): boolean {
  const store = getStoreInstance();
  return useSyncExternalStore(
    (listener) => store.subscribeUsage(workspaceId, listener),
    () => store.isSessionUsageKnown(workspaceId)
  );
}

/**
 * True only after a REAL activity snapshot list was applied — never via the
 * failure-path self-heal. Gate logic that must not misread the empty failure-path
 * map as "no activity" (e.g. auto-activation baselines) on this.
 */
export function useWorkspaceActivityAuthoritative(): boolean {
  const store = getStoreInstance();
  return useSyncExternalStore(store.subscribeActivityAuthoritative, store.isActivityAuthoritative);
}

/** Rounded chrome value: identical raw-stat updates keep the snapshot primitive stable. */
export function useWorkspaceRoundedStreamingTps(workspaceId: string): number | null {
  const store = getStoreInstance();
  return useSyncExternalStore(
    (listener: () => void) => store.subscribeStreamingStats(workspaceId, listener),
    () => store.getWorkspaceRoundedStreamingTps(workspaceId)
  );
}

export function useStreamingMessageDelta(
  workspaceId: string | undefined,
  message: DisplayedMessage
): DisplayedMessage {
  const store = getStoreInstance();
  const messageId = "historyId" in message ? message.historyId : null;
  return useSyncExternalStore(
    (listener) => {
      if (!workspaceId || !messageId) return () => undefined;
      return store.subscribeStreamingMessage(workspaceId, message.id, listener);
    },
    () => {
      if (!workspaceId || !messageId) return message;
      return store.getStreamingMessage(workspaceId, message.id, messageId) ?? message;
    }
  );
}

/**
 * Hook for full-resolution live token-count / TPS stats during streaming.
 *
 * Subscribed as a separate leaf so smoothing-sensitive consumers can update on every
 * coalesced stream-delta WITHOUT cascading a re-render through the entire chat subtree.
 */
export function useWorkspaceStreamingStats(workspaceId: string): WorkspaceStreamingStats | null {
  const store = getStoreInstance();
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeStreamingStats(workspaceId, listener),
    [store, workspaceId]
  );
  const getSnapshot = useCallback(
    () => store.getWorkspaceStreamingStats(workspaceId),
    [store, workspaceId]
  );
  // Server rendering of TypewriterMarkdown (static workspace view) needs a server snapshot.
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Hook for backend timing stats snapshots.
 */
export function useWorkspaceStatsSnapshot(workspaceId: string): WorkspaceStatsSnapshot | null {
  const store = getStoreInstance();

  // NOTE: subscribeStats() starts/stops a backend subscription; if React re-subscribes on every
  // render (because the subscribe callback is unstable), we can trigger an infinite loop.
  // This useCallback is for correctness, not performance.
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeStats(workspaceId, listener),
    [store, workspaceId]
  );
  const getSnapshot = useCallback(
    () => store.getWorkspaceStatsSnapshot(workspaceId),
    [store, workspaceId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useWorkspaceTimeline(workspaceId: string): WorkspaceTimelineSnapshot {
  const store = getStoreInstance();

  // NOTE: subscribeTimeline() is refcounted; dropping the last listener closes the ORPC
  // subscription and discards the loaded page. useSyncExternalStore resubscribes whenever this
  // identity changes, so this useCallback is for correctness, not performance.
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeTimeline(workspaceId, listener),
    [store, workspaceId]
  );

  return useSyncExternalStore(subscribe, () => store.getWorkspaceTimeline(workspaceId));
}

/**
 * Hook for consumer breakdown (lazy, with tokenization).
 * Updates after async Web Worker calculation completes.
 */
export function useWorkspaceConsumers(workspaceId: string): WorkspaceConsumersState {
  const store = getStoreInstance();
  return useSyncExternalStore(
    (listener) => store.subscribeConsumers(workspaceId, listener),
    () => store.getWorkspaceConsumers(workspaceId)
  );
}
