/**
 * Shared turn-engine contracts: the turn's identity and events, its completion,
 * the facade's stop, snapshot and mock-lifecycle types, and the turn-engine
 * state types they are built from. The stream info a turn keeps while it runs
 * is in turnState.ts.
 * A leaf: it imports no turnEngine module and not streamManager.ts. The modules
 * that owned a moved type re-export it, so their callers do not change.
 */
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import type { Instructions, LanguageModel, ModelMessage, streamText, Tool } from "ai";
import type { AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import type { ResolvedCallSettingsOverrides } from "@/common/config/schemas/modelParameters";
import type { QueuedInputStopCause, StreamStopCause } from "@/common/types/streamStopCause";
import type { ToolSearchStreamState } from "@/common/utils/tools/toolCatalog";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { AutoThinkingEscalationState } from "@/node/services/autoThinkingEscalation";
import type {
  ContextBudgetAnchorRequest,
  TurnBudgetAnchor,
} from "@/node/services/contextBudgetCounting";
import type { ContinuousPrefixSwap } from "@/node/services/continuousCompactionJournal";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import type { SendMessageError, StreamErrorType } from "@/common/types/errors";
import type { MuxMessage, MuxMetadata, SystemSectionRecords } from "@/common/types/message";
import type { Result } from "@/common/types/result";
import type {
  CompletedMessagePart,
  ErrorEvent,
  PrefixSwapInvalidatedEvent,
  ReasoningDeltaEvent,
  ReasoningEndEvent,
  StreamAbortEvent,
  StreamAbortReason,
  StreamDeltaEvent,
  StreamEndEvent,
  StreamRewindEvent,
  StreamStartEvent,
  ToolCallDeltaEvent,
  ToolCallEndEvent,
  ToolCallExecutionStartEvent,
  ToolCallStartEvent,
  UsageDeltaEvent,
  WorkflowRunAttachedEvent,
} from "@/common/types/stream";
import type { ThinkingLevel } from "@/common/types/thinking";
import type { StreamErrorPayload } from "@/node/services/utils/sendMessageError";
import type {
  ActiveTurnThinkingOverride,
  RebuildFirstStepForThinkingLevel,
  RebuildProviderOptionsForThinkingLevel,
} from "@/node/services/thinkingOverride";
import type { StreamingTokenTracker } from "@/node/utils/main/StreamingTokenTracker";

export type StreamTextOnChunk = NonNullable<Parameters<typeof streamText>[0]["onChunk"]>;

export type WorkspaceId = string & { __brand: "WorkspaceId" };

export type TurnEngineEvent =
  | StreamStartEvent
  | StreamDeltaEvent
  | StreamEndEvent
  | StreamAbortEvent
  | StreamRewindEvent
  | ErrorEvent
  | UsageDeltaEvent
  | ToolCallStartEvent
  | ToolCallExecutionStartEvent
  | ToolCallDeltaEvent
  | ToolCallEndEvent
  | ReasoningDeltaEvent
  | ReasoningEndEvent
  | WorkflowRunAttachedEvent
  | PrefixSwapInvalidatedEvent;

export type TurnEngineEventSink = (event: TurnEngineEvent) => void | Promise<void>;

// Turn identity lives on TurnStreamHandle.messageId; completions cannot diverge from it.
export type TurnCompletion =
  | { status: "completed"; streamEnd: Omit<StreamEndEvent, "messageId"> }
  | {
      status: "aborted";
      abortReason: StreamAbortReason;
      // Absent for startup cancellation / cleanup without a delivered terminal event.
      streamAbort?: Omit<StreamAbortEvent, "messageId" | "abortReason">;
      systemMessageTokens?: number;
    }
  | { status: "failed"; streamError: StreamErrorPayload & { errorType: StreamErrorType } };

export interface TurnStreamHandle {
  messageId: string;
  completion: Promise<TurnCompletion>;
}

export interface TurnCompletionController {
  promise: Promise<TurnCompletion>;
  settle: (completion: TurnCompletion) => void;
}

export interface SettledStepBudget {
  model: string;
  usage: LanguageModelV2Usage | undefined;
  providerMetadata?: Record<string, unknown>;
  toolResultChars: number;
  imageParts: number;
  toolResultTokens?: number;
  /**
   * Assembled estimate of the next step's provider request, computed exactly as that step's
   * preflight will compute it. Absent when no context budget applies.
   */
  nextRequestTokens?: number;
  sessionHistoryAvailable: boolean;
  /** The step's request advertised `new_context`, so the final prompt can be acted on. */
  newContextAvailable: boolean;
  /** A successful `new_context` result settled in this step (its siblings included). */
  newContextRequested?: boolean;
}

export type ContextBudgetStepDecision = "continue" | "warn" | "rollover" | "block";

/**
 * Budget verdict for a settled step. `continuationEntryId` is the exact queue entry the session
 * designated to continue the turn when it decided to stop (its enqueued "Continue"); absent when
 * the stop hands over to nothing in particular.
 */
export interface SettledStepOutcome {
  decision: ContextBudgetStepDecision;
  continuationEntryId?: string;
}

export type OnStepSettled = (step: SettledStepBudget) => Promise<SettledStepOutcome>;

/**
 * Hears what each step cost as soon as its model call ends. The SDK then runs the step's tools
 * and emits finish-step only after they return, so the usage ledger lacks the step until then.
 */
export interface StepCostListener {
  /** A new streamText call: a step the previous one left without a finish-step never gets one. */
  attemptStarted(): void;
  /** Before the step's tools run. */
  modelCallEnded(costUsd: number): void;
  /** The ledger now has the oldest step whose model call ended. */
  stepRecorded(): void;
}

/**
 * Context handed to a routed project-skill turn's consent gate. `midStream`
 * marks a per-step (prepareStep) invocation, whose refusal surfaces through
 * the stream's own error path; `stepMessages` are that step's provider-facing
 * messages — tool results appended by EARLIER steps of the same stream can
 * carry project skill content the request scan at assembly never saw.
 */
export interface PreDispatchConsentGateContext {
  midStream?: boolean;
  stepMessages?: readonly ModelMessage[];
  /**
   * A continuous-compaction prefix swapped into this stream carries project
   * skill content kept under trust (ContinuousPrefixSwap.carriesProjectSkillContent):
   * its rows are ModelMessages the step scan cannot classify.
   */
  swappedPrefixCarriesProjectSkillContent?: boolean;
  /**
   * The request's tool descriptions advertise project-scope skills kept under
   * trust (agent_skill_read lists each skill's repository-controlled
   * description): project content no row of the request carries.
   */
  toolDescriptionsCarryProjectSkillContent?: boolean;
  /**
   * A tool of this stream returned project skill content (the live per-stream provenance). In
   * bash-only mode the step scan cannot see it: a skill read through `xum tool` reaches the step's
   * messages only as text that bash printed.
   */
  toolOutputsCarryProjectSkillContent?: boolean;
}
export type PreDispatchConsentGate = (
  context?: PreDispatchConsentGateContext
) => Promise<SendMessageError | null>;

/**
 * Per-model request pieces for a refusal-fallback swap, rebuilt by TurnRequestBuilder so
 * provider-specific message preparation, provider options, and headers match a
 * first-class send of the fallback model (reusing the source model's request
 * verbatim would leak provider-specific options/messages across providers).
 */
export interface PreparedModelFallback {
  contextBudgetLimit?: number;
  /** Step 0's budget anchor: the previous turn's provider count (createTurnBudgetAnchor). */
  contextBudgetTurnAnchor?: TurnBudgetAnchor;
  model: LanguageModel;
  /** Canonical model string of the fallback attempt (drives metadata + tokenizer). */
  modelString: string;
  /** Messages re-prepared for the fallback model's provider. */
  messages: ModelMessage[];
  /** Provider-ready system prompt rebuilt for the fallback model. */
  system: Instructions | undefined;
  /**
   * Tools rebuilt for the fallback model. Required (even if undefined for a
   * tool-less stream) so callers cannot silently reuse the source model's
   * provider-specific tools (e.g. Anthropic web tools, unsanitized MCP schemas
   * that OpenAI rejects).
   */
  tools: Record<string, Tool> | undefined;
  /** Bash-only: what `xum tool` serves the fallback attempt (StreamRequestConfig.bridgedTools). */
  bridgedTools?: Record<string, Tool>;
  providerOptions?: Record<string, unknown>;
  anthropicCacheTtl?: AnthropicCacheTtl;
  providerForMessages?: string;
  toolCallReplayNamespace?: string;
  headers?: Record<string, string | undefined>;
  callSettingsOverrides?: ResolvedCallSettingsOverrides;
  thinkingLevel?: string;
  /** Route attribution corrections (routeProvider, costsIncluded). */
  initialMetadataPatch?: Partial<MuxMetadata>;
  /**
   * Rebuild closure bound to the FALLBACK model so mid-turn thinking changes
   * keep working after a fallback hop (the source model's closure would build
   * options for the wrong model).
   */
  rebuildProviderOptionsForThinkingLevel?: RebuildProviderOptionsForThinkingLevel;
  /** Step-0 message rebuild bound to the fallback request's build inputs. */
  rebuildFirstStepForThinkingLevel?: RebuildFirstStepForThinkingLevel;
  forcedFirstStepToolNames?: string[];
  /**
   * Invoked once the fallback stream has been constructed successfully (but
   * before it is consumed). Durable side effects that must describe the
   * request that actually streams — e.g. the superseding turn envelope —
   * belong here, not in prepare(): a prepare that succeeds but whose stream
   * construction fails must leave no trace, or replay verification would
   * attribute an unstarted fallback identity. Must not throw.
   */
  onStreamConstructed?: () => Promise<void>;
  /**
   * Providers-config snapshot the fallback request was built from (the
   * factory's creation-time read, see TurnRequestBuilder). The swap's request-config
   * rebuild and metadata resolution must read THIS snapshot, not the live
   * config: a catalog refresh between prepare() and the swap could retag the
   * instance and hand the prepared SDK model another wire's output limits or
   * usage identity.
   */
  providersConfig?: ProvidersConfigMap;
}

export interface ModelFallbackPrepareOptions {
  /**
   * The turn's tool calls that a mid-turn refusal kept, as one assistant
   * message; absent when the refused response is discarded whole. This must be
   * cloned from the stream state before prepare() receives it so
   * provider-message preparation cannot mutate live UI parts.
   */
  continuation?: { assistantMessage: MuxMessage };
  /**
   * Mid-turn thinking level to fold into the fallback's baseline: pending (not
   * yet applied) or already-applied override from the refused stream. The
   * fallback prepare re-clamps it for the next model.
   */
  thinkingLevelOverride?: ThinkingLevel;
}

export interface ModelFallbackOptions {
  /** Ordered refusal-fallback chain (canonical model strings); one attempt each. */
  chain: string[];
  /**
   * Rebuilds the full request for a fallback model. An Err result fails the
   * turn terminally as model_refusal (never a retryable error): silently
   * skipping an unstartable fallback would effectively create fallback on
   * auth/config errors, which is explicitly out of scope.
   */
  prepare: (
    nextModelString: string,
    options?: ModelFallbackPrepareOptions
  ) => Promise<
    Result<
      PreparedModelFallback,
      string | Extract<SendMessageError, { type: "context_budget_exceeded" }>
    >
  >;
}

export interface StopStreamOptions {
  soft?: boolean;
  abandonPartial?: boolean;
  abortReason?: StreamAbortReason;
  /** Teardown of an already-settled attempt must not manufacture a second raw terminal. */
  emitIfMissing?: boolean;
  /**
   * Execution the caller captured when it decided to stop. When the workspace's current
   * registered (or pending) start is a DIFFERENT message, the call is a no-op success: a late
   * stop must never cancel a replacement admitted after the caller's capture. Defense in depth
   * only — admission barriers, not this guard, keep replacements from starting mid-stop.
   */
  expectedMessageId?: string;
}

/** Snapshot of an active stream, as returned by StreamManager.getStreamInfo. */
export interface ActiveStreamInfo {
  messageId: string;
  model: string;
  historySequence: number;
  startTime: number;
  parts: CompletedMessagePart[];
  currentStepStartIndex: number;
  stepStartIndices: number[];
  initialMetadata?: Pick<
    MuxMetadata,
    "systemMessageTokens" | "anthropicThinkingReplay" | "anthropicThinkingReplayFromStep"
  >;
  toolCompletionTimestamps: Map<string, number>;
  muxMetadata?: unknown;
}

export interface MockStreamLifecycle {
  isStreaming(workspaceId: string): boolean;
  stop(workspaceId: string, options?: StopStreamOptions): Promise<void>;
  // Mock streams are not registered in workspaceStreams; reconnect replay needs both of these
  // to see them (#4542).
  getStreamInfo(workspaceId: string, includeFinalizing: boolean): ActiveStreamInfo | undefined;
  replayStream(workspaceId: string, opts?: { afterTimestamp?: number }): Promise<void>;
}

/** The token-counting surface StreamManager uses for live streaming stats. */
export type StreamManagerTokenTracker = Pick<StreamingTokenTracker, "setModel" | "countTokens">;

export interface StreamRequestConfig {
  stopCause?: StreamStopCause;
  cacheEnabled?: boolean;
  budgetMetadataModel?: string;
  model: LanguageModel;
  modelString: string;
  messages: ModelMessage[];
  /** Per-step consent verdict for routed project-skill turns (see StreamRequestOptions). */
  preDispatchConsentGate?: PreDispatchConsentGate;
  /** Provider-ready system instructions from TurnContextAssembler. */
  system?: Instructions;
  tools?: Record<string, Tool>;
  providerOptions?: Record<string, unknown>;
  /** The turn's Anthropic cache-marker TTL, so prefix markers built later match its markers. */
  anthropicCacheTtl?: AnthropicCacheTtl;
  /**
   * The provider the messages were prepared for (the factory's wireProviderName, which an
   * explicit gateway string such as openrouter:anthropic/<model> resolves to its upstream), so a
   * prefix rebuilt later prepares its rows the same way.
   */
  providerForMessages?: string;
  /**
   * The providerOptions namespace the messages were converted for (PromptPayload), so a prefix
   * rebuilt later converts its rows the same way.
   */
  toolCallReplayNamespace?: string;
  /** Per-request HTTP headers (e.g., anthropic-beta for 1M context). */
  headers?: Record<string, string | undefined>;
  maxOutputTokens?: number;
  streamCallSettings?: Omit<ResolvedCallSettingsOverrides, "maxOutputTokens">;
  hasQueuedMessages?: (dispatchMode?: "tool-end" | "turn-end") => boolean;
  getQueuedInputStopCause?: () => QueuedInputStopCause | undefined;
  /**
   * Runs at each settled step before the queued-input stop check, so input that waits for the
   * step boundary instead of cutting running tools can queue as the turn's successor.
   */
  queueSettledStepInput?: () => Promise<void>;
  /** Optional hook for callers that need chunk-level visibility during streaming. */
  onChunk?: StreamTextOnChunk;
  /** Optional hook for callers that need the live prepared step transcript. */
  onStepMessages?: (messages: ModelMessage[]) => void;
  onStepSettled?: OnStepSettled;
  stepCosts?: StepCostListener;
  contextBudgetLimit?: number;
  /** Step 0's budget anchor: the previous turn's provider count (createTurnBudgetAnchor). */
  contextBudgetTurnAnchor?: TurnBudgetAnchor;
  toolPolicy?: ToolPolicy;
  /** The launch policy the turn runs within, applied apart from toolPolicy (launchToolPolicy.ts). */
  toolPolicyBound?: ToolPolicy | null;
  /**
   * Tool-search deferral state. Owned and mutated by
   * aiService/tool_catalog_search.execute; prepareStep reads it each step to
   * compute `activeTools`. Absent when the feature is inactive.
   */
  toolSearchState?: ToolSearchStreamState;
  /**
   * Bash-only: the tools `xum tool` serves this turn (the model's `tools` are only bash and the
   * provider's). What the turn can call, for the settled-step budget; absent in other modes.
   */
  bridgedTools?: Record<string, Tool>;
  /**
   * Mid-turn thinking override holder — the SESSION'S object, by reference
   * (never created inside StreamManager: a locally-created object would be
   * invisible to AgentSession.setActiveTurnThinkingLevel). prepareStep
   * consumes `pending` before every model step.
   */
  thinkingOverrideState?: ActiveTurnThinkingOverride;
  /**
   * Closure built by TurnRequestBuilder that re-runs the effective-level pipeline
   * (policy clamp + resolveEffectiveThinkingLevel) and rebuilds provider
   * options for the stream's model. `null` ⇒ not applicable / no-op.
   */
  rebuildProviderOptionsForThinkingLevel?: RebuildProviderOptionsForThinkingLevel;
  /**
   * Step-0 message rebuild for overrides that raced stream construction; see
   * RebuildFirstStepForThinkingLevel. Also emits the superseding envelope.
   */
  rebuildFirstStepForThinkingLevel?: RebuildFirstStepForThinkingLevel;
  /** First step must call one of these tools; later steps restore the full toolset. */
  forcedFirstStepToolNames?: string[];
}

export interface StepMessageTracker {
  workspaceId?: string;
  /** The latest step's request, anchoring the next estimate on its provider usage (#4858). */
  contextBudgetRequest?: ContextBudgetAnchorRequest;
  pendingPrefixSwap?: ContinuousPrefixSwap;
  consumedPrefixSwap?: ContinuousPrefixSwap;
  prefixSwapInvalidated?: boolean;
  prefixSwapInvalidationEmitted?: boolean;
  latestMessages?: ModelMessage[];
  /**
   * Set once a step of this turn prepared a provider request. Fallback and retry streams
   * reuse the tracker, so their step 0 is not the turn's first request (#5279).
   */
  providerRequestPrepared?: boolean;
  /** Present only when Auto set this turn's thinking level; shared across fallback hops. */
  autoThinkingEscalation?: AutoThinkingEscalationState;
  /**
   * Set when an in-turn prefix change made prepareStep strip earlier Anthropic thinking: the
   * SDK step number (of the current streamText call) whose request first sent the latest
   * strip. The stream consumer turns it into the row's replay point once that step started,
   * so the next turn neither puts the removed blocks back nor drops the ones kept after the
   * strip (preserved thinking). prepareStep can run a step ahead of the consumer, hence a
   * step number and not a flag. Cleared when a retry starts a new streamText call.
   */
  anthropicThinkingStripStep?: number;
  /** True once this turn holds the Anthropic thinking-repair receipt (reads initialMetadata). */
  hasAnthropicReplayReceipt?: () => boolean;
  /** After a step-0 rebuild: the row's system-section records and token count follow it. */
  recordSystemSections: (rebuilt: {
    systemRecords?: SystemSectionRecords;
    systemMessageTokens?: number;
  }) => void;
}

export type DynamicToolCompletedMessagePart = Extract<
  CompletedMessagePart,
  { type: "dynamic-tool" }
>;

export type WorkflowRunToolAttachment = NonNullable<DynamicToolCompletedMessagePart["workflowRun"]>;

// Stream state enum for exhaustive checking
export enum StreamState {
  IDLE = "idle",
  STARTING = "starting",
  STREAMING = "streaming",
  STOPPING = "stopping",
  COMPLETED = "completed", // Stream finished successfully (before cleanup)
  ERROR = "error",
}

export type StreamToken = string & { __brand: "StreamToken" };
