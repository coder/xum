import { StreamStopCauseSchema } from "@/common/types/streamStopCause";
import { z } from "zod";
import { stripClientPluginSendHookFields } from "@/common/utils/messages/pluginSendHookFields";
import { ServiceTierSchema } from "../../config/schemas/providersConfig";
import { MCPToolCallDisplaySchema } from "./mcp";
import { AgentDefinitionScopeSchema, AgentIdSchema } from "./agentDefinition";
import { OpenAIReasoningModeSchema, ThinkingLevelSchema } from "../../types/thinking";
import { AgentModeSchema } from "../../types/mode";
import { ChatUsageDisplaySchema } from "./chatStats";
import { StreamErrorTypeSchema } from "./errors";
import {
  FilePartSchema,
  ModelFallbackRecordSchema,
  AutoModelRoutingRecordSchema,
  MuxMessageSchema,
  MuxReasoningPartSchema,
  MuxTextPartSchema,
  MuxToolPartSchema,
  PersistedToolModelUsagesSchema,
} from "./message";
import type { MuxMessageMetadata } from "../../types/message";
import type { AssistedReviewHunk } from "../../types/review";
import type { TodoItem } from "../../types/tools";
import { MuxProviderOptionsSchema } from "./providerOptions";
import { ReviewNoteDataSchema } from "./reviewState";
import { RuntimeModeSchema } from "./runtime";
import { WorkflowRunIdSchema, WorkflowRunRecordSchema } from "./workflow";

// Chat Events

/** Heartbeat event to keep the connection alive during long operations */
export const HeartbeatEventSchema = z.object({
  type: z.literal("heartbeat"),
});

// --- OnChat subscription cursor/mode schemas ---

/** Cursor for where the client left off in persisted history. */
export const OnChatHistoryCursorSchema = z.object({
  messageId: z.string(),
  historySequence: z.number(),
  // Oldest historySequence visible when the cursor was created.
  // Server uses this to detect truncation/compaction that removed older rows
  // while the client was disconnected, forcing a safe full replay fallback.
  oldestHistorySequence: z.number().optional(),
  // Fingerprint for all rows strictly older than historySequence.
  // This lets the server detect middle-row deletions/rewrites below the cursor
  // and force a full replay instead of leaving stale rows client-side.
  priorHistoryFingerprint: z.string().optional(),
});

/** Cursor for where the client left off in an active stream. */
export const OnChatStreamCursorSchema = z.object({
  messageId: z.string(),
  lastTimestamp: z.number(),
});

/** Combined cursor the client sends on reconnect. */
export const OnChatCursorSchema = z.object({
  history: OnChatHistoryCursorSchema.optional(),
  stream: OnChatStreamCursorSchema.optional(),
});

/** Discriminated mode for workspace.onChat subscription. */
export const OnChatModeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("full") }),
  z.object({
    type: z.literal("since"),
    // Since-mode requires a persisted-history anchor; stream-only cursors are unsafe
    // because the frontend uses append semantics for since reconnects.
    cursor: OnChatCursorSchema.extend({ history: OnChatHistoryCursorSchema }),
  }),
  z.object({ type: z.literal("live") }),
]);

/**
 * Why a requested since-mode replay was downgraded to full replay.
 * Ordered by check precedence: the first failing predicate wins.
 */
export const OnChatDowngradeReasonSchema = z.enum([
  "cursor-row-missing",
  "oldest-mismatch",
  "fingerprint-mismatch",
  "history-read-failed",
  /** A windowed client's since range could not be read within the window budget (#4961). */
  "outside-window",
]);

const WindowSeedSchema = z.object({
  todos: z.array(
    z.object({
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed"]),
      waitingOn: z.string().nullish(),
    })
  ),
  assistedReview: z.array(
    z.object({
      path: z.string(),
      range: z.object({ start: z.number(), end: z.number() }).optional(),
      comment: z.string().optional(),
    })
  ),
});

// Zod strips unknown keys, so a field added to TodoItem or AssistedReviewHunk but not here would
// vanish from the seed silently. These exact-type checks fail typecheck on any drift, optional
// keys included. `addedAt` is frontend-only and never persisted.
type IsExactly<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type WindowSeed = z.infer<typeof WindowSeedSchema>;
export type WindowSeedMatchesSessionFiles = [
  IsExactly<WindowSeed["todos"][number], TodoItem> extends true ? true : never,
  IsExactly<WindowSeed["assistedReview"][number], Omit<AssistedReviewHunk, "addedAt">> extends true
    ? true
    : never,
];
const windowSeedMatchesSessionFiles: WindowSeedMatchesSessionFiles = [true, true];
void windowSeedMatchesSessionFiles;

export const CaughtUpMessageSchema = z.object({
  type: z.literal("caught-up"),
  /** Which replay strategy the server actually used. */
  replay: z.enum(["full", "since", "live"]).optional(),
  /**
   * Whether the history read/emission this caught-up closes succeeded. `caught-up` is sent
   * from a `finally` so clients never hang, which means it must say whether the transcript
   * it closes is authoritative: only a `complete` full/since replay may open the client's
   * mutation barrier (send/edit/clear). `failed` = the history read returned an error or
   * emission threw; queue/retry snapshots still precede it. Required on purpose: an absent
   * field must never read as success.
   */
  historyReplayStatus: z.enum(["complete", "failed"]),
  /**
   * Present only when the client requested since-mode and the server downgraded to
   * full replay. Silent downgrades defeat incremental reconnects, so this must stay
   * observable to clients and tests.
   */
  downgradeReason: OnChatDowngradeReasonSchema.optional(),
  /**
   * Authoritative pagination signal for full replays.
   * Omitted for since/live replays so the client can preserve existing pagination state.
   */
  hasOlderHistory: z.boolean().optional(),
  /**
   * Windowed replay (#4961): present exactly when a windowed full replay stops short of the
   * active epoch's start. Todos and Review-pane pins are derived from replayed rows, so a window
   * can miss their last write; these are the session files the agent itself reads, for the
   * client to use as a baseline that the replayed rows override.
   */
  windowSeed: WindowSeedSchema.optional(),
  /** Server's cursor at end of replay (client should use this for next reconnect). */
  cursor: OnChatCursorSchema.optional(),
});

/**
 * Progress event for pre-stream startup work.
 *
 * Initially introduced for runtime readiness checks, but now also carries generic
 * pre-stream breadcrumbs (for example tool loading or request preparation) so the
 * user can see where startup is currently blocked.
 */
export const RuntimeStatusEventSchema = z.object({
  type: z.literal("runtime-status"),
  workspaceId: z.string(),
  phase: z.enum(["checking", "starting", "waiting", "ready", "error"]),
  runtimeType: RuntimeModeSchema,
  source: z.enum(["runtime", "startup"]).optional(),
  detail: z.string().optional(), // Human-readable status like "Starting Coder workspace..."
});

const AutoCompactionTriggeredEventSchema = z.object({
  type: z.literal("auto-compaction-triggered"),
  reason: z.enum(["on-send", "mid-stream", "idle"]),
  usagePercent: z.number(),
});

const AutoCompactionCompletedEventSchema = z.object({
  type: z.literal("auto-compaction-completed"),
  newUsagePercent: z.number(),
});

export const AutoRetryScheduledEventSchema = z.object({
  type: z.literal("auto-retry-scheduled"),
  attempt: z.number(),
  delayMs: z.number(),
  scheduledAt: z.number(),
});

export const AutoRetryStartingEventSchema = z.object({
  type: z.literal("auto-retry-starting"),
  attempt: z.number(),
});

export const AutoRetryAbandonedEventSchema = z.object({
  type: z.literal("auto-retry-abandoned"),
  reason: z.string(),
});

export const StreamErrorMessageSchema = z.object({
  type: z.literal("stream-error"),
  messageId: z.string(),
  error: z.string(),
  errorType: StreamErrorTypeSchema,
  replay: z.boolean().optional().meta({
    description: "Present when replay re-emits a terminal stream error for reconnect UIs.",
  }),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for matching terminal events" }),
});

export const DeleteMessageSchema = z.object({
  type: z.literal("delete"),
  historySequences: z.array(z.number()),
});

export const StreamStartEventSchema = z.object({
  type: z.literal("stream-start"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  model: z.string(),
  metadataModel: z
    .string()
    .optional()
    .meta({
      description:
        "Request-pinned pricing/metadata identity resolved at stream start; " +
        "frontends must prefer it over re-resolving the raw model against a " +
        "possibly refreshed providers config",
    }),
  routeProvider: z.string().optional(),
  autoModelRouting: AutoModelRoutingRecordSchema.optional().meta({
    description: "Auto-model-routing provenance, present when the turn was routed by difficulty",
  }),
  historySequence: z.number().meta({
    description: "Backend assigns global message ordering",
  }),
  startTime: z.number().meta({
    description: "Backend timestamp when stream started (Date.now())",
  }),
  mode: AgentModeSchema.optional().catch(undefined).meta({
    description: "Legacy base mode (plan/exec/compact) derived from agent",
  }),
  agentId: AgentIdSchema.optional().catch(undefined).meta({
    description: "Agent id for this stream",
  }),
  thinkingLevel: ThinkingLevelSchema.optional().meta({
    description: "Effective thinking level after model policy clamping",
  }),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for matching stream events" }),
  // Same turn metadata that stream-end and the persisted row carry. Sent at start so the
  // renderer can classify the turn (e.g. hide a token-budget maintenance flush) before the
  // first delta paints, instead of only once the turn has settled.
  muxMetadata: z.custom<MuxMessageMetadata>().optional(),
});

export const StreamDeltaEventSchema = z.object({
  type: z.literal("stream-delta"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  delta: z.string(),
  tokens: z.number().meta({
    description: "Token count for this delta",
  }),
  timestamp: z.number().meta({
    description: "When delta was received (Date.now())",
  }),
});

export const CompletedMessagePartSchema = z.discriminatedUnion("type", [
  MuxReasoningPartSchema,
  MuxTextPartSchema,
  MuxToolPartSchema,
]);

// Match LanguageModelV2Usage from @ai-sdk/provider exactly
// Note: inputTokens/outputTokens/totalTokens use `number | undefined` (required key, value can be undefined)
// while reasoningTokens/cachedInputTokens use `?: number | undefined` (optional key)
export const LanguageModelV2UsageSchema = z.object({
  inputTokens: z
    .union([z.number(), z.undefined()])
    .meta({ description: "The number of input tokens used" }),
  outputTokens: z
    .union([z.number(), z.undefined()])
    .meta({ description: "The number of output tokens used" }),
  totalTokens: z.union([z.number(), z.undefined()]).meta({
    description:
      "Total tokens used - may differ from sum of inputTokens and outputTokens (e.g. reasoning tokens or overhead)",
  }),
  reasoningTokens: z
    .number()
    .optional()
    .meta({ description: "The number of reasoning tokens used" }),
  cachedInputTokens: z
    .number()
    .optional()
    .meta({ description: "The number of cached input tokens" }),
});

export const StreamEndEventSchema = z.object({
  type: z.literal("stream-end"),
  workspaceId: z.string(),
  messageId: z.string(),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for matching terminal events" }),
  metadata: z
    .object({
      model: z.string(),
      metadataModel: z.string().optional(),
      agentId: AgentIdSchema.optional().catch(undefined),
      mode: AgentModeSchema.optional().catch(undefined),
      thinkingLevel: ThinkingLevelSchema.optional(),
      routeProvider: z.string().optional(),
      // Present when a fallback model answered after the requested model refused.
      modelFallback: ModelFallbackRecordSchema.optional(),
      // Present when the composer's Auto entry routed this turn.
      autoModelRouting: AutoModelRoutingRecordSchema.optional(),
      // The turn ran in bash-only mode (toolMode.ts); absent for every other mode.
      toolMode: z.literal("bashOnly").optional().catch(undefined),
      // Total usage across all steps (for cost calculation)
      usage: LanguageModelV2UsageSchema.optional(),
      // Last step's usage only (for context window display - inputTokens = current context size)
      contextUsage: LanguageModelV2UsageSchema.optional(),
      // Aggregated provider metadata across all steps (for cost calculation)
      providerMetadata: z.record(z.string(), z.unknown()).optional(),
      // Last step's provider metadata (for context window cache display)
      contextProviderMetadata: z.record(z.string(), z.unknown()).optional(),
      // Model-backed tool and refused-attempt usage, as persisted on the history row.
      toolModelUsages: PersistedToolModelUsagesSchema.optional(),
      finishReason: z.string().optional(),
      stopCause: StreamStopCauseSchema.optional(),
      duration: z.number().optional(),
      ttftMs: z.number().optional(),
      systemMessageTokens: z.number().optional(),
      muxMetadata: z.custom<MuxMessageMetadata>().optional(),
      historySequence: z.number().optional().meta({
        description: "Present when loading from history",
      }),
      timestamp: z.number().optional().meta({
        description: "Present when loading from history",
      }),
    })
    .meta({
      description: "Structured metadata from backend - directly mergeable with MuxMetadata",
    }),
  parts: z.array(CompletedMessagePartSchema).meta({
    description: "Parts array preserves temporal ordering of reasoning, text, and tool calls",
  }),
});

export const StreamAbortReasonSchema = z.enum(["user", "startup", "system"]);

const StreamLifecyclePhaseSchema = z.enum([
  "idle",
  "preparing",
  "streaming",
  "completing",
  "interrupted",
  "failed",
]);

export const StreamLifecycleSnapshotSchema = z.object({
  phase: StreamLifecyclePhaseSchema,
  hadAnyOutput: z.boolean().meta({
    description:
      "Whether the current or most recent stream produced any model/tool output yet. Distinguishes slow startup from a cut-off response.",
  }),
  abortReason: StreamAbortReasonSchema.optional().meta({
    description:
      "Present for interrupted lifecycle snapshots when the backend knows why the stream stopped.",
  }),
});

export const StreamLifecycleEventSchema = StreamLifecycleSnapshotSchema.extend({
  type: z.literal("stream-lifecycle"),
  workspaceId: z.string(),
});

export const StreamAbortEventSchema = z.object({
  type: z.literal("stream-abort"),
  workspaceId: z.string(),
  messageId: z.string(),
  abortReason: StreamAbortReasonSchema.optional(),
  metadata: z
    .object({
      // Total usage across all steps (for cost calculation)
      usage: LanguageModelV2UsageSchema.optional(),
      // Last step's usage (for context window display - inputTokens = current context size)
      contextUsage: LanguageModelV2UsageSchema.optional(),
      // Provider metadata for cost calculation (cache tokens, etc.)
      providerMetadata: z.record(z.string(), z.unknown()).optional(),
      // Last step's provider metadata (for context window cache display)
      contextProviderMetadata: z.record(z.string(), z.unknown()).optional(),
      duration: z.number().optional(),
      model: z.string().optional(),
      metadataModel: z.string().optional(),
      // Model-backed tool and refused-attempt usage, as persisted on the committed partial.
      toolModelUsages: PersistedToolModelUsagesSchema.optional(),
    })
    .optional()
    .meta({
      description: "Metadata may contain usage if abort occurred after stream completed processing",
    }),
  abandonPartial: z.boolean().optional(),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for matching terminal events" }),
});

/**
 * Takes back the parts of a streaming message recorded from `fromTimestamp` up to this
 * event's `timestamp`: a refused response's output, discarded before the turn retries on a
 * fallback model. It names a window and not parts, so applying it twice, or to a message a
 * reconnect replay already sent without those parts, changes nothing.
 */
export const StreamRewindEventSchema = z.object({
  type: z.literal("stream-rewind"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  fromTimestamp: z.number().meta({ description: "Timestamp of the first part taken back" }),
  timestamp: z.number().meta({ description: "When the parts were taken back (Date.now())" }),
});

export const ToolCallStartEventSchema = z.object({
  type: z.literal("tool-call-start"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  toolCallId: z.string(),
  toolName: z.string(),
  args: z.unknown(),
  tokens: z.number().meta({ description: "Token count for tool input" }),
  timestamp: z.number().meta({ description: "When tool call started (Date.now())" }),
  executionStartedAt: z.number().optional().meta({
    description:
      "When the tool's execute() began running, if it already had by the time this event was built (replay); live streams deliver it via tool-call-execution-start instead",
  }),
});

/**
 * Emitted when a tool call's execute() actually begins running.
 *
 * Parallel tool calls are serialized by withSequentialExecution, so this can fire
 * long after tool-call-start (which marks when the model emitted the call).
 * The UI uses this to start the elapsed timer only once real execution begins.
 */
export const ToolCallExecutionStartEventSchema = z.object({
  type: z.literal("tool-call-execution-start"),
  workspaceId: z.string(),
  messageId: z.string(),
  toolCallId: z.string(),
  timestamp: z.number().meta({ description: "When execute() began running (Date.now())" }),
});

export const ToolCallDeltaEventSchema = z.object({
  type: z.literal("tool-call-delta"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  toolCallId: z.string(),
  toolName: z.string(),
  delta: z.unknown(),
  tokens: z.number().meta({ description: "Token count for this delta" }),
  timestamp: z.number().meta({ description: "When delta was received (Date.now())" }),
});

/**
 * UI-only incremental output from the bash tool.
 *
 * This is intentionally NOT part of the tool result returned to the model.
 * It is streamed over workspace.onChat so users can "peek" while the tool is running.
 */
export const BashOutputEventSchema = z.object({
  type: z.literal("bash-output"),
  workspaceId: z.string(),
  toolCallId: z.string(),
  text: z.string(),
  isError: z.boolean().meta({ description: "True if this chunk is from stderr" }),
  timestamp: z.number().meta({ description: "When output was flushed (Date.now())" }),
});

/**
 * UI-only state of a bash call that waits for the user to let it run outside the sandbox. Sent
 * with `pending: true` when the wait starts and `pending: false` once it ends (answered or
 * stopped); the approval card shows only while the backend waits.
 */
export const BashSandboxApprovalEventSchema = z.object({
  type: z.literal("bash-sandbox-approval"),
  workspaceId: z.string(),
  toolCallId: z.string(),
  script: z.string().meta({
    description:
      "The script the call runs: a plugin hook can rewrite the model's arguments before it runs",
  }),
  reason: z.string(),
  pending: z.boolean(),
  timestamp: z.number().meta({ description: "When the state changed (Date.now())" }),
});

/**
 * The bash call that ran an `xum tool` call (bash-only experiment). The call has no transcript row
 * of its own, so a timeline entry it causes links to this one: the bash call that ran it.
 * Absent for a call the model made.
 */
export const BridgedBashCallSchema = z.object({ messageId: z.string(), toolCallId: z.string() });

/**
 * UI-only notification that a task tool call has created a child workspace.
 *
 * This is intentionally NOT part of the tool result returned to the model.
 * It is streamed over workspace.onChat so the UI can show the spawned taskId
 * immediately, even when the task tool runs in foreground (run_in_background=false).
 */
export const TaskCreatedEventSchema = z.object({
  type: z.literal("task-created"),
  workspaceId: z.string(),
  toolCallId: z.string(),
  taskId: z.string(),
  bashCall: BridgedBashCallSchema.optional(),
  timestamp: z.number().meta({ description: "When the task was created (Date.now())" }),
});

/** A task(kind: "workspace") call's place in its backend's line for a parallel slot. */
export const ParallelSlotWaitSchema = z.object({
  /** 1-based, oldest first, among the calls this Xum process holds: another process's are unknown. */
  place: z.number().int().positive(),
  /** Active turns and sub-agents when the call last tried to start. */
  running: z.number().int().nonnegative(),
  maxParallel: z.number().int().positive(),
});

/**
 * UI-only state of a task(kind: "workspace") call that waits for a parallel slot
 * (maxParallelAgentTasks). Sent when the wait starts and each time its place changes, then with
 * `wait: null` once it stops waiting (it started, failed or was interrupted).
 */
export const ParallelSlotWaitEventSchema = z.object({
  type: z.literal("parallel-slot-wait"),
  workspaceId: z.string(),
  toolCallId: z.string(),
  wait: ParallelSlotWaitSchema.nullable(),
  timestamp: z.number().meta({ description: "When the state changed (Date.now())" }),
});

/** What a blocking `xum tool` call started (bash-only experiment). */
export const BridgeCallStartedWorkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tasks"), taskIds: z.array(z.string().min(1)).min(1) }),
  z.object({ kind: z.literal("workflow_run"), runId: z.string().min(1) }),
]);

/** One `xum tool` call as its workspace's side log tells it (xumToolBridge/bridgeCallLog.ts). */
export const BridgeCallRecordSchema = z.object({
  callId: z.string(),
  messageId: z.string(),
  /** The bash tool call that ran `xum tool`. */
  parentToolCallId: z.string(),
  toolName: z.string(),
  input: z.unknown(),
  ts: z.number(),
  processId: z.string().nullable(),
  work: BridgeCallStartedWorkSchema.nullable(),
  /** Null while the call runs. */
  result: z
    .object({ output: z.unknown(), ui_only: z.unknown(), ok: z.boolean(), ts: z.number() })
    .nullable(),
});

/**
 * A bridged call started, spawned its work or ended: every side-log append, when it happens, also
 * after its bash call returned (bridgeCallLiveEvent). With `replay`, a side-log record of a
 * replayed message, sent before caught-up.
 */
export const BridgeCallEventSchema = z.object({
  type: z.literal("bridge-call"),
  workspaceId: z.string(),
  call: BridgeCallRecordSchema,
  replay: z.boolean().optional(),
});

export const WorkflowRunAttachedEventSchema = z.object({
  type: z.literal("workflow-run-attached"),
  workspaceId: z.string(),
  messageId: z.string().optional(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  toolCallId: z.string(),
  bashCall: BridgedBashCallSchema.optional(),
  runId: WorkflowRunIdSchema,
  run: WorkflowRunRecordSchema.optional(),
  timestamp: z.number().meta({ description: "When the workflow run was attached (Date.now())" }),
});

export const ToolCallEndEventSchema = z.object({
  type: z.literal("tool-call-end"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  toolCallId: z.string(),
  toolName: z.string(),
  result: z.unknown(),
  mcpServer: MCPToolCallDisplaySchema.optional().catch(undefined),
  providerExecuted: z
    .boolean()
    .optional()
    .meta({ description: "True when the provider executed the tool server-side" }),
  timestamp: z.number().meta({ description: "When tool call completed (Date.now())" }),
});

export const ReasoningDeltaEventSchema = z.object({
  type: z.literal("reasoning-delta"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
  delta: z.string(),
  tokens: z.number().meta({ description: "Token count for this delta" }),
  timestamp: z.number().meta({ description: "When delta was received (Date.now())" }),
  signature: z
    .string()
    .optional()
    .meta({ description: "Anthropic thinking block signature for replay" }),
});

export const ReasoningEndEventSchema = z.object({
  type: z.literal("reasoning-end"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),
});

export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  workspaceId: z.string(),
  messageId: z.string(),
  error: z.string(),
  errorType: StreamErrorTypeSchema.optional(),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for matching terminal events" }),
});

/**
 * Emitted when accumulated session usage changes outside the live stream path,
 * such as a deleted child workspace's usage rolling up into its parent.
 */
export const SessionUsageDeltaEventSchema = z.object({
  type: z.literal("session-usage-delta"),
  workspaceId: z.string().meta({ description: "Workspace receiving the usage delta" }),
  sourceWorkspaceId: z
    .string()
    .meta({ description: "Workspace that produced the usage (deleted child, or self)" }),
  byModelDelta: z.record(z.string(), ChatUsageDisplaySchema),
  timestamp: z.number(),
});
export const UsageDeltaEventSchema = z.object({
  type: z.literal("usage-delta"),
  workspaceId: z.string(),
  messageId: z.string(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during stream replay" }),

  // Step-level: this step only (for context window display)
  usage: LanguageModelV2UsageSchema,
  providerMetadata: z.record(z.string(), z.unknown()).optional(),

  // Cumulative: sum across all steps (for live cost display)
  cumulativeUsage: LanguageModelV2UsageSchema,
  cumulativeProviderMetadata: z.record(z.string(), z.unknown()).optional(),
});

// Individual init event schemas for flat discriminated union
export const InitStartEventSchema = z.object({
  type: z.literal("init-start"),
  hookPath: z.string(),
  timestamp: z.number(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during init replay" }),
  // Replay of an already finished init carries its terminal result up front so the
  // client never has to publish a "running" snapshot before the replayed init-end lands.
  completed: z
    .object({
      exitCode: z.number(),
      endTime: z.number(),
    })
    .optional(),
});

export const InitOutputEventSchema = z.object({
  type: z.literal("init-output"),
  line: z.string(),
  step: z.boolean().optional(),
  timestamp: z.number(),
  isError: z.boolean().optional(),
  lineNumber: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .meta({ description: "Monotonic line index within the current init run" }),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during init replay" }),
});

export const InitProgressEventSchema = z.object({
  type: z.literal("init-progress"),
  label: z.string(),
  percent: z.number().int().min(0).max(100),
  timestamp: z.number(),
});

export const InitEndEventSchema = z.object({
  type: z.literal("init-end"),
  exitCode: z.number(),
  timestamp: z.number(),
  replay: z
    .boolean()
    .optional()
    .meta({ description: "True when this event is emitted during init replay" }),
  /** Number of lines dropped from middle when output exceeded limit (omitted if 0) */
  truncatedLines: z.number().optional(),
});

// Composite schema for backwards compatibility
export const WorkspaceInitEventSchema = z.discriminatedUnion("type", [
  InitStartEventSchema,
  InitOutputEventSchema,
  InitProgressEventSchema,
  InitEndEventSchema,
]);

// Chat message wrapper with type discriminator for streaming events
// XumMessageSchema is used for persisted data (chat.jsonl) which doesn't have a type field.
// This wrapper adds a type discriminator for real-time streaming events.
export const ChatMuxMessageSchema = MuxMessageSchema.extend({
  type: z.literal("message"),
});

/**
 * Consecutive replayed history rows in order, as parsed by the wire schema (#4868). Sent only to
 * onChat subscribers that pass `batchReplay: true`, to save one event/frame per row on large
 * replays; clients unpack it into single `message` rows.
 */
export const ChatMuxMessageBatchSchema = z.object({
  type: z.literal("message-batch"),
  messages: z.array(ChatMuxMessageSchema),
});

export const GoalBudgetLimitedEventSchema = z.object({
  type: z.literal("goal-budget-limited"),
  workspaceId: z.string(),
  goalId: z.string(),
  causedByChild: z.boolean(),
  childWorkspaceId: z.string().optional(),
  message: z.string(),
});

/**
 * A plugin hook's `systemMessage` (Codex: "surfaced as a warning in the UI"). Live only: it is never
 * saved to chat.jsonl and never sent to the model.
 */
export const PluginHookNoticeEventSchema = z.object({
  type: z.literal("plugin-hook-notice"),
  workspaceId: z.string(),
  plugin: z.string(),
  message: z.string(),
  /**
   * `info`: a routine notice (a Stop continuation), shown as an info toast that a newer one replaces
   * while it waits. Absent: a hook's systemMessage, shown as an error toast.
   */
  severity: z.literal("info").optional(),
});

/** Wire shape of ArtifactInteractionMetadata (Artifacts M5b), for queued-message projections. */
export const ArtifactInteractionMetadataSchema = z.object({
  id: z.string(),
  artifactPath: z.string(),
  title: z.string(),
  action: z.literal("send"),
  text: z.string(),
  data: z.unknown().optional(),
});

export const QueuedMessageChangedEventSchema = z.object({
  type: z.literal("queued-message-changed"),
  workspaceId: z.string(),
  /** True when any entry is queued, including hidden synthetic/background entries. */
  hasQueuedMessages: z.boolean().optional(),
  queuedMessages: z.array(z.string()),
  displayText: z.string(),
  /**
   * Send ids of the visible queued entries (idempotent sends): the composer knows these reached
   * the receiver, and a queue edit of sends its draft still retains does not insert them again.
   */
  sendIds: z.array(z.string()).optional(),
  fileParts: z.array(FilePartSchema).optional(),
  reviews: z.array(ReviewNoteDataSchema).optional(),
  /**
   * Set when the only visible queued entry is a message sent from an artifact: the renderer
   * shows it like the sent message (label, confirmed text) instead of the model-facing tag.
   */
  artifactInteraction: ArtifactInteractionMetadataSchema.optional(),
  queueDispatchMode: z.enum(["tool-end", "turn-end"]).optional(),
  /** True when the queued message is a compaction request (/compact) */
  hasCompactionRequest: z.boolean().optional(),
  /**
   * ACP prompts whose entries are still queued (hidden entries included). A queued prompt gets no
   * correlated event while it waits, so the ACP agent pauses its pre-correlation timeout (#5198).
   */
  acpPromptIds: z.array(z.string()).optional(),
});

export const RestoreToInputEventSchema = z.object({
  type: z.literal("restore-to-input"),
  workspaceId: z.string(),
  text: z.string(),
  fileParts: z.array(FilePartSchema).optional(),
  reviews: z.array(ReviewNoteDataSchema).optional(),
  /**
   * Held inputs (see HeldInputsChangedEventSchema) that keep this restored input until a composer
   * takes it (#4448). A composer that applies the restore acknowledges them with
   * workspace.discardHeldInput; one that cannot (edit mode, not mounted, not subscribed) leaves
   * them held, so the input is never lost with this one-shot event.
   */
  heldInputIds: z.array(z.string()).optional(),
  /**
   * The same input split per restored send (the fields above join them): each input's own
   * authored text, file parts and send ids. A composer that still retains a send's draft under
   * those ids (pendingSends) does not insert it again: its draft resolves instead.
   */
  inputs: z
    .array(
      z.object({
        text: z.string(),
        fileParts: z.array(FilePartSchema).optional(),
        reviews: z.array(ReviewNoteDataSchema).optional(),
        sendIds: z.array(z.string()),
      })
    )
    .optional(),
});

/**
 * The session's held inputs (see AgentSession.heldInputs): manual queued messages refused at
 * dispatch because the task reported before they ran, or returned by a restore that no composer
 * has taken yet (`interrupted`). Full list, oldest first; sent on every
 * change and replayed on subscription while non-empty. The session keeps each full send and
 * re-sends or discards it only on explicit request (workspace.sendHeldInput/discardHeldInput),
 * so this carries display data only.
 */
export const HeldInputsChangedEventSchema = z.object({
  type: z.literal("held-inputs-changed"),
  workspaceId: z.string(),
  heldInputs: z.array(
    z.object({
      id: z.string(),
      /**
       * Why it was refused. `reported`: the turn before it was the task's terminal report.
       * `indeterminate`: it could not run and no report was confirmed (the report's outcome could
       * not be established, or the attempt was otherwise closed/superseded). `interrupted`: Stop,
       * an edit or a failed queued send returned it from the queue and no composer took it (edit
       * mode, not mounted, not subscribed).
       */
      reason: z.enum(["reported", "indeterminate", "interrupted"]),
      /** The user's authored text (or slash command); empty for attachment/review-only input. */
      displayText: z.string(),
      attachmentCount: z.number().int().nonnegative(),
      reviewCount: z.number().int().nonnegative(),
      /**
       * The ACP prompt that queued this input, when one did. Such an input never starts a stream,
       * so the ACP agent settles that prompt's turn from this list (#5171).
       */
      acpPromptId: z.string().optional(),
    })
  ),
});

// All streaming events now have a `type` field for O(1) discriminated union lookup.
// XumMessages (user/assistant chat messages) are emitted with type: "message"
// when loading from history or sending new messages.
export const PrefixSwapInvalidatedEventSchema = z.object({
  type: z.literal("prefix-swap-invalidated"),
  workspaceId: z.string(),
  messageId: z.string(),
});

// Inert legacy wire shapes: version 3 session tapes can contain advisor progress.
// Keep validating those recordings without restoring a producer or dedicated UI.
const legacyAdvisorEventFields = {
  workspaceId: z.string(),
  toolCallId: z.string(),
  timestamp: z.number(),
};
const LegacyAdvisorOutputEventSchema = z.object({
  ...legacyAdvisorEventFields,
  type: z.literal("advisor-output"),
  text: z.string(),
});
const LegacyAdvisorReasoningOutputEventSchema = z.object({
  ...legacyAdvisorEventFields,
  type: z.literal("advisor-reasoning-output"),
  text: z.string(),
});
const LegacyAdvisorPhaseEventSchema = z.object({
  ...legacyAdvisorEventFields,
  type: z.literal("advisor-phase"),
  phase: z.enum(["preparing_context", "waiting_for_response", "finalizing_result"]),
});

export const WorkspaceChatMessageSchema = z.discriminatedUnion("type", [
  PrefixSwapInvalidatedEventSchema,
  // Stream lifecycle events
  HeartbeatEventSchema,
  CaughtUpMessageSchema,
  StreamErrorMessageSchema,
  DeleteMessageSchema,
  StreamLifecycleEventSchema,
  StreamStartEventSchema,
  StreamDeltaEventSchema,
  StreamEndEventSchema,
  StreamAbortEventSchema,
  StreamRewindEventSchema,
  // Tool events
  ToolCallStartEventSchema,
  ToolCallExecutionStartEventSchema,
  ToolCallDeltaEventSchema,
  ToolCallEndEventSchema,
  BashOutputEventSchema,
  BashSandboxApprovalEventSchema,
  LegacyAdvisorOutputEventSchema,
  LegacyAdvisorReasoningOutputEventSchema,
  LegacyAdvisorPhaseEventSchema,
  TaskCreatedEventSchema,
  ParallelSlotWaitEventSchema,
  WorkflowRunAttachedEventSchema,
  BridgeCallEventSchema,
  // Reasoning events
  ReasoningDeltaEventSchema,
  ReasoningEndEventSchema,
  // Error events
  ErrorEventSchema,
  GoalBudgetLimitedEventSchema,
  PluginHookNoticeEventSchema,
  // Usage and queue events
  UsageDeltaEventSchema,
  SessionUsageDeltaEventSchema,
  QueuedMessageChangedEventSchema,
  RestoreToInputEventSchema,
  HeldInputsChangedEventSchema,
  // Auto-compaction status events
  AutoCompactionTriggeredEventSchema,
  AutoCompactionCompletedEventSchema,
  // Auto-retry status events
  AutoRetryScheduledEventSchema,
  AutoRetryStartingEventSchema,
  AutoRetryAbandonedEventSchema,
  // Runtime status events
  RuntimeStatusEventSchema,
  // Init events
  ...WorkspaceInitEventSchema.def.options,
  // Chat messages with type discriminator
  ChatMuxMessageSchema,
]);

/**
 * onChat's event union: every WorkspaceChatMessage plus `message-batch`. Only onChat sends batches
 * (to `batchReplay: true` subscribers, #4868), so getFullReplay and history.loadMore keep the
 * batch-free WorkspaceChatMessageSchema in their spec and types (#5102).
 */
export const OnChatEventSchema = z.discriminatedUnion("type", [
  ...WorkspaceChatMessageSchema.def.options,
  ChatMuxMessageBatchSchema,
]);

// Update Status
export const RestartBlockerSchema = z.object({
  kind: z.enum([
    "active-streams",
    "pending-turns",
    "workspace-inits",
    "workspace-lifecycle",
    "workflows",
    "projects",
    "requests",
    "desktop-sessions",
    "queued-messages",
    // Refused queued messages the session keeps for the user (AgentSession.heldInputs); memory only.
    "held-inputs",
    "auto-retries",
    "terminals",
    "background-processes",
  ]),
  count: z.number().int().positive(),
  /**
   * Display names of the workspaces behind the blocker, so the user knows which one to open.
   * Set for held-inputs only (#4770): unsent messages of an archived workspace are otherwise
   * visible only in that workspace.
   */
  workspaceNames: z.array(z.string()).optional(),
});

export const UpdateStatusSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("idle") }),
  z.object({ type: z.literal("checking") }),
  z.object({ type: z.literal("available"), info: z.object({ version: z.string() }) }),
  z.object({ type: z.literal("up-to-date") }),
  z.object({ type: z.literal("unsupported"), reason: z.string() }),
  z.object({
    type: z.literal("install-blocked"),
    info: z.object({ version: z.string() }),
    blockers: z.array(RestartBlockerSchema),
  }),
  z.object({ type: z.literal("downloading"), percent: z.number().nullable() }),
  z.object({ type: z.literal("downloaded"), info: z.object({ version: z.string() }) }),
  // Emitted synchronously once an install is going ahead, before the process restarts.
  z.object({ type: z.literal("restarting"), info: z.object({ version: z.string() }) }),
  z.object({
    type: z.literal("error"),
    phase: z.enum(["check", "download", "install"]),
    message: z.string(),
  }),
]);

// Tool policy schemas
export const ToolPolicyFilterSchema = z.object({
  regex_match: z.string().meta({
    description: 'Regex pattern to match tool names (e.g., "bash", "file_edit_.*", ".*")',
  }),
  action: z.enum(["enable", "disable", "require"]).meta({
    description: "Action to take when pattern matches",
  }),
});

export const ToolPolicySchema = z.array(ToolPolicyFilterSchema).meta({
  description:
    "Tool policy - array of filters applied in order. Default behavior is allow all tools.",
});

/**
 * `steer` is accepted for older clients, but the backend treats every manual
 * user message as a pause because active goal mode is derived from the latest
 * `goal_continuation` user turn.
 */
export const GoalInterventionPolicySchema = z.enum(["steer", "pause"]);

/**
 * Content evidence for the range an edit deletes: from the first committed row at or after the
 * truncation target (the edited row or the synthetic snapshot rows immediately preceding it,
 * see `getEditTruncateTargetFromMessages`) through the newest committed row, as the client
 * held it when editing began. The backend recomputes the same evidence over its own view of
 * history, under the history write lock, and refuses with `history-changed` on any difference
 * (missing rows, extra rows, rewritten rows, a different range start or a different newest row).
 */
export const HistoryEditPreconditionSchema = z.object({
  editMessageId: z.string().min(1),
  rangeStartMessageId: z.string().min(1),
  rangeStartHistorySequence: z.number().int().nonnegative(),
  newestMessageId: z.string().min(1),
  newestHistorySequence: z.number().int().nonnegative(),
  rangeRowCount: z.number().int().positive(),
  rangeFingerprint: z.string().min(1),
});

/**
 * Every edit send must say how it is fenced: UI edits carry `historyEditPrecondition`;
 * programmatic callers (debug CLI) opt out explicitly with `unfencedEdit`. Checked at the
 * sendMessage RPC boundary (see api.ts) because `.pick`/`.extend` consumers of this schema
 * must keep a plain object shape.
 */
export function hasExactlyOneEditFence(options: {
  editMessageId?: string;
  historyEditPrecondition?: unknown;
  unfencedEdit?: boolean;
}): boolean {
  if (!options.editMessageId) return true;
  const fenced = options.historyEditPrecondition !== undefined;
  const unfenced = options.unfencedEdit === true;
  return fenced !== unfenced;
}

export const EDIT_FENCE_REQUIRED_MESSAGE =
  "editMessageId requires exactly one of historyEditPrecondition or unfencedEdit";

/** Prefix of backend-minted send ids, reserved: a client id may not start with it. */
export const MINTED_SEND_ID_PREFIX = "srv-";

/** Any send id, a backend-minted one included (lookups; see SendIdSchema for sends). */
export const SendIdLookupSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

/** A send id: opaque, URL-safe, bounded (the backend matches it as a raw string in history). */
export const SendIdSchema = SendIdLookupSchema.refine(
  (id) => !id.startsWith(MINTED_SEND_ID_PREFIX),
  {
    message: `send ids starting with "${MINTED_SEND_ID_PREFIX}" are reserved for the backend`,
  }
);

// SendMessage options
export const SendMessageOptionsSchema = z.object({
  editMessageId: z.string().optional(),
  /** See {@link HistoryEditPreconditionSchema}; required for UI edits. */
  historyEditPrecondition: HistoryEditPreconditionSchema.optional(),
  /** Programmatic edit without content evidence (debug CLI). Mutually exclusive with the above. */
  unfencedEdit: z.boolean().optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  /** OpenAI reasoning mode (pro toggle); inert for models without pro-mode support. */
  reasoningMode: OpenAIReasoningModeSchema.optional(),
  serviceTier: ServiceTierSchema.optional(),
  model: z.string("No model specified"),
  toolPolicy: ToolPolicySchema.optional(),
  additionalSystemInstructions: z.string().optional(),
  /** Live workspace scratchpad snapshot from the renderer; avoids racing pending disk writes. */
  additionalSystemContext: z.string().optional(),
  maxOutputTokens: z.number().optional(),
  agentId: AgentIdSchema.meta({
    description: "Agent id for this request",
  }),
  mode: AgentModeSchema.optional().catch(undefined).meta({
    description: "Legacy base mode (plan/exec/compact) for backend fallback",
  }),
  providerOptions: MuxProviderOptionsSchema.optional(),
  acpPromptId: z
    .string()
    .optional()
    .meta({ description: "ACP prompt correlation id for terminal stream matching" }),
  delegatedToolNames: z
    .array(z.string())
    .optional()
    .meta({ description: "Tool names delegated back to ACP clients for this request" }),
  // Black box, except one prompt-hook field only Xum may set: a client-supplied "hooks already
  // ran" flag on a compaction follow-up would skip message.send.
  muxMetadata: z.any().transform(stripClientPluginSendHookFields).optional(),
  /**
   * When true, skip persisting AI settings (e.g., for one-shot or compaction sends).
   */
  skipAiSettingsPersistence: z.boolean().optional(),
  /**
   * Explicit model override marker: suppresses per-skill model-class routing
   * for this send. Deliberately decoupled from skipAiSettingsPersistence —
   * several internal senders (heartbeats, compaction, continuations) set that
   * flag for persistence reasons only and must not silently lose routing.
   */
  skipSkillModelRouting: z.boolean().optional(),
  /**
   * Raw numeric one-shot thinking index ("/+2 /skill"). Numeric thinking is
   * model-relative (0 = the model's lowest allowed level), and the frontend
   * resolves `thinkingLevel` against the workspace model before routing is
   * known — so when skill class routing swaps the model, the backend
   * re-resolves this raw index against the routed model's ladder instead of
   * inheriting a level indexed on the wrong model.
   */
  oneShotThinkingIndex: z.number().int().min(0).optional(),
  /**
   * Fields the user deliberately picked (model/thinking/reasoning pickers) before this
   * manual send. Pins those sent values on agent-task workspaces so they survive
   * reawakenings. Renderer-origin only; stripped before queueing and dispatch.
   */
  aiSelectionIntent: z
    .object({
      model: z.literal(true).optional(),
      thinkingLevel: z.literal(true).optional(),
      reasoningMode: z.literal(true).optional(),
      serviceTier: z.literal(true).optional(),
    })
    .optional(),
  /**
   * Composer model set to "Auto" (auto-model-routing experiment): classify the prompt's
   * difficulty and run on the matching tier's model. `model` stays the concrete
   * composer model and doubles as the fallback; the backend strips this flag from the
   * resolved options so retries and resumes never re-classify.
   */
  autoModelRouting: z.boolean().optional(),
  /**
   * Composer thinking level set to "Auto": the same classification picks the tier's
   * thinking level. Independent of `autoModelRouting`; `thinkingLevel` stays the
   * composer's concrete level and doubles as the fallback.
   */
  autoThinkingLevel: z.boolean().optional(),
  /**
   * Auto choices to save for the agent instead of this send's own flags: a plan handoff sends
   * with routing off but keeps the target agent's Auto choices for its later sends.
   */
  savedAutoRouting: z.object({ model: z.boolean(), thinkingLevel: z.boolean() }).optional(),
  /**
   * When true, workspace-specific agent definitions are disabled.
   * Only built-in and global agents are loaded. Useful for "unbricking" when
   * iterating on agent files - a broken agent in the worktree won't affect message sending.
   */
  disableWorkspaceAgents: z.boolean().optional(),
  /**
   * When truthy, a top-level send whose agentId cannot be resolved (or is hidden or
   * disabled) at stream time fails loudly instead of silently falling back to exec.
   * Workspace-turn launches with explicit agent overrides set this: pre-dispatch
   * validation races init hooks and user edits, so stream-time resolution — which
   * runs after initialization completes — is the last sound gate against running
   * a different agent than the caller asked for. The object form additionally pins
   * the validated definition's provenance: if the id resolves from a different
   * scope than launch validation saw (e.g. a validated project shadow vanished and
   * a global/built-in definition with the same id took over), the send fails
   * instead of running a different prompt/tool policy. A single field (rather than
   * a sibling flag) so every option-preservation path copies it verbatim.
   */
  strictAgentResolution: z
    .union([
      z.boolean(),
      z.object({
        expectedScope: AgentDefinitionScopeSchema,
        /**
         * Exact source identity from AgentDefinitionPackage.source ("built-in" or the
         * discovery root). Scope alone collapses distinct candidates (project files
         * and project plugins both report "project"), so this pins the definition
         * itself when known.
         */
        expectedSource: z.string().optional(),
        /**
         * Provenance of the full resolved base chain (leaf first), pinned because
         * stream-time inheritance resolution reloads every base independently — a
         * vanished base shadow must not silently swap a different definition into
         * the chain's prompt/tool policy.
         */
        expectedChain: z
          .array(
            z.object({
              id: AgentIdSchema,
              scope: AgentDefinitionScopeSchema,
              source: z.string().optional(),
            })
          )
          .optional(),
      }),
    ])
    .optional(),
  goalInterventionPolicy: GoalInterventionPolicySchema.nullish(),
  queueDispatchMode: z.enum(["tool-end", "turn-end"]).nullish(),
  /**
   * The user's authored text when the message text is not it: the composer formats attached
   * review notes into the provider-facing message (prepareUserMessageForSend) and also carries
   * them as structured reviews. Queue restores and held-input previews show this text next to
   * the reviews, so a retry does not send every review twice. Transient: the queue keeps it per
   * add and never forwards it to the turn.
   */
  authoredText: z.string().optional(),
  /**
   * Stable id of this send (idempotent sends): a retry of the same send reuses it with the same
   * payload. The user row that accepts the send carries it (metadata.sendIds), and the backend
   * never appends a second row for an id that a row already carries. When absent, the backend
   * mints one at entry, so a held Retry still reuses the id of its original send.
   */
  sendId: SendIdSchema.optional(),
});

/**
 * The ACP prompt a held input is re-sent as (#5170): replaces the correlation it was queued with,
 * so the resent turn reports to the prompt that asked for it.
 */
export const AcpPromptCorrelationSchema = SendMessageOptionsSchema.pick({
  acpPromptId: true,
  delegatedToolNames: true,
}).required({ acpPromptId: true });
