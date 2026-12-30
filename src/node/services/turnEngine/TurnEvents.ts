/**
 * TurnEvents: the one owner of a StreamManager turn's event delivery (turn-engine
 * layer 4b). It holds the event sink, contains a failing async sink on the
 * fire-and-forget path, awaits stream-abort delivery, and owns workflow-run
 * attachments: it applies an attachment to its tool part, or buffers it until the
 * part lands.
 *
 * Shape: like PartialJournal and UsageLedger, a plain class that StreamManager
 * constructs. The buffer stays on WorkspaceStreamInfo (pendingWorkflowRunAttachments),
 * because whitebox fixtures hand-build stream infos; StreamManager
 * looks the stream up and passes it in. Generic over the stream type so the partial
 * flush it calls back into gets StreamManager's own stream info.
 *
 * TurnEventEmitter (below) builds the part and stream-start events (emitPartAsEvent,
 * emitStreamStart), appends parts (appendPartAndEmit) and replays streams (replayStream). It is a second class so that
 * TurnEvents keeps its small dependency set; it reads StreamManager's full stream info.
 *
 * Invariants:
 * - A non-abort event never rejects into its caller: a failing sink is logged.
 * - An attachment applies once: to its part, else it waits in
 *   pendingWorkflowRunAttachments until appendPartAndEmit takes it.
 */
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import type { MuxMetadata, MuxReasoningPart } from "@/common/types/message";
import type {
  CompletedMessagePart,
  StreamAbortReason,
  StreamStartEvent,
  ToolCallExecutionStartEvent,
  UsageDeltaEvent,
  WorkflowRunAttachedEvent,
} from "@/common/types/stream";
import { normalizeToCanonical } from "@/common/utils/ai/models";
import { getErrorMessage } from "@/common/utils/errors";
import { eventSpine } from "@/node/services/events/eventSpine";
import { log } from "@/node/services/log";
import type {
  StreamManagerTokenTracker,
  TurnEngineEvent,
  TurnEngineEventSink,
  WorkspaceId,
  DynamicToolCompletedMessagePart,
  WorkflowRunToolAttachment,
} from "@/node/services/turnEngine/types";
import type { WorkspaceStreamInfo } from "@/node/services/turnEngine/turnState";
import { markProviderMetadataCostsIncluded } from "@/node/services/turnEngine/UsageLedger";
import { nodeClock } from "@/node/utils/hostClock";
export type {
  DynamicToolCompletedMessagePart,
  WorkflowRunToolAttachment,
} from "@/node/services/turnEngine/types";

/** The stream fields that workflow-run attachments read and buffer on. */
export interface TurnEventsStream {
  readonly messageId: string;
  parts: CompletedMessagePart[];
  pendingWorkflowRunAttachments: Map<string, WorkflowRunToolAttachment>;
}

export interface TurnEventsDeps<Stream extends TurnEventsStream> {
  /** Writes the stream's partial.json now (StreamManager.flushPartialWrite). */
  readonly flushPartialWrite: (workspaceId: WorkspaceId, streamInfo: Stream) => Promise<void>;
}

export class TurnEvents<Stream extends TurnEventsStream> {
  private eventSink: TurnEngineEventSink;

  constructor(
    eventSink: TurnEngineEventSink,
    private readonly deps: TurnEventsDeps<Stream>
  ) {
    this.eventSink = eventSink;
  }

  setEventSink(eventSink: TurnEngineEventSink): void {
    this.eventSink = eventSink;
  }

  emitTurnEvent(event: TurnEngineEvent): void {
    // TurnEngineEventSink may return a promise; non-abort delivery stays
    // fire-and-forget, so contain rejections here or a failing async sink
    // becomes an unhandled rejection. Abort delivery is sequenced separately
    // via emitStreamAbort.
    void Promise.resolve(this.eventSink(event)).catch((error) => {
      log.error("Turn event sink failed", { eventType: event.type, error: getErrorMessage(error) });
    });
  }

  /** Delivers an event and returns the sink's result, for callers that await or sequence it. */
  deliver(event: TurnEngineEvent): void | Promise<void> {
    return this.eventSink(event);
  }

  async emitStreamAbort(
    workspaceId: WorkspaceId,
    messageId: string,
    metadata: Record<string, unknown>,
    abortReason: StreamAbortReason,
    abandonPartial?: boolean,
    acpPromptId?: string
  ): Promise<void> {
    return Promise.resolve(
      this.eventSink({
        type: "stream-abort",
        workspaceId: workspaceId as string,
        messageId,
        abortReason,
        metadata,
        abandonPartial,
        acpPromptId,
      })
    );
  }

  private getWorkflowRunAttachment(event: WorkflowRunAttachedEvent): WorkflowRunToolAttachment {
    return {
      runId: event.runId,
      ...(event.run != null ? { run: event.run } : {}),
      timestamp: event.timestamp,
    };
  }

  takePendingWorkflowRunAttachment(
    streamInfo: Stream,
    toolCallId: string
  ): WorkflowRunToolAttachment | undefined {
    const pendingAttachments = (streamInfo.pendingWorkflowRunAttachments ??= new Map());
    const attachment = pendingAttachments.get(toolCallId);
    if (attachment != null) {
      pendingAttachments.delete(toolCallId);
    }
    return attachment;
  }

  emitWorkflowRunAttachedFromAttachment(input: {
    workspaceId: WorkspaceId;
    messageId: string;
    toolCallId: string;
    attachment: WorkflowRunToolAttachment;
  }): void {
    this.emitTurnEvent({
      type: "workflow-run-attached",
      workspaceId: input.workspaceId as string,
      messageId: input.messageId,
      toolCallId: input.toolCallId,
      runId: input.attachment.runId,
      ...(input.attachment.run != null ? { run: input.attachment.run } : {}),
      timestamp: input.attachment.timestamp,
    } satisfies WorkflowRunAttachedEvent);
  }

  async attachWorkflowRunToToolCall(
    event: WorkflowRunAttachedEvent,
    streamInfo: Stream | undefined
  ): Promise<boolean> {
    const workspaceId = event.workspaceId as WorkspaceId;
    if (
      streamInfo == null ||
      (event.messageId != null && streamInfo.messageId !== event.messageId)
    ) {
      return false;
    }

    const attachment = this.getWorkflowRunAttachment(event);
    const partIndex = streamInfo.parts.findIndex(
      (part) => part.type === "dynamic-tool" && part.toolCallId === event.toolCallId
    );
    if (partIndex === -1) {
      (streamInfo.pendingWorkflowRunAttachments ??= new Map()).set(event.toolCallId, attachment);
      return true;
    }

    const part = streamInfo.parts[partIndex];
    if (part.type !== "dynamic-tool") {
      return false;
    }

    streamInfo.pendingWorkflowRunAttachments?.delete(event.toolCallId);
    streamInfo.parts[partIndex] = {
      ...part,
      workflowRun: attachment,
    };

    await this.deps.flushPartialWrite(workspaceId, streamInfo);
    return true;
  }
}

/**
 * Model identity persisted/emitted in message and stream metadata. Gateway
 * strings canonicalize for display EXCEPT Coder identities, which stay RAW:
 * name-based canonicalization rewrites a cross-typed instance
 * (coder:openai/<claude>, type anthropic) to openai:<claude>, and usage
 * recovery (WorkspaceStore live deltas, SessionUsageService history rebuilds)
 * re-keys from this metadata via normalizeUsageModelKey — which needs the raw
 * identity to resolve the instance type. Custom-named instances already stay
 * gateway-scoped under normalizeToCanonical, so this only makes
 * canonical-named instances consistent with them.
 */
export function metadataModelIdentity(model: string): string {
  return model.startsWith("coder:") ? model : normalizeToCanonical(model);
}

/** Build a UsageDeltaEvent with consistent costsIncluded stamping on cumulative metadata. */
export function buildUsageDeltaEvent(opts: {
  workspaceId: string;
  messageId: string;
  usage: LanguageModelV2Usage;
  providerMetadata: Record<string, unknown> | undefined;
  cumulativeUsage: LanguageModelV2Usage;
  cumulativeProviderMetadata: Record<string, unknown> | undefined;
  costsIncluded: boolean | undefined;
  replay?: true;
}): UsageDeltaEvent {
  return {
    type: "usage-delta",
    workspaceId: opts.workspaceId,
    messageId: opts.messageId,
    ...(opts.replay ? { replay: true } : {}),
    usage: opts.usage,
    providerMetadata: opts.providerMetadata,
    cumulativeUsage: opts.cumulativeUsage,
    cumulativeProviderMetadata: markProviderMetadataCostsIncluded(
      opts.cumulativeProviderMetadata,
      opts.costsIncluded
    ),
  };
}

/** What appendPartAndEmit persists for a part, and what raced ahead of a tool part. */
interface ToolPartArrivals {
  partToPersist: CompletedMessagePart;
  pendingAttachment?: WorkflowRunToolAttachment;
  pendingExecutionStart?: number;
}

/** A reasoning part's Anthropic signature: rows of the oldest builds hold it in `signature` alone. */
function anthropicSignatureOf(part: MuxReasoningPart): string | undefined {
  return part.providerOptions?.anthropic?.signature ?? part.signature;
}

function getStreamMode(initialMetadata?: Partial<MuxMetadata>): "plan" | "exec" | undefined {
  const rawMode = initialMetadata?.mode;
  // Stats schema only accepts "plan" | "exec".
  return rawMode === "plan" || rawMode === "exec" ? rawMode : undefined;
}

/** The stream-start event of a stream: live, or replayed to a reconnecting subscriber. */
export function buildStreamStartEvent(
  workspaceId: WorkspaceId,
  streamInfo: Pick<
    WorkspaceStreamInfo,
    "messageId" | "model" | "metadataModel" | "startTime" | "thinkingLevel" | "initialMetadata"
  >,
  historySequence: number,
  replay: boolean | undefined
): StreamStartEvent {
  const metadata: Partial<MuxMetadata> = streamInfo.initialMetadata ?? {};
  const streamStartAgentId = metadata.agentId;
  const streamStartMode = getStreamMode(streamInfo.initialMetadata);
  const canonicalModel = metadataModelIdentity(streamInfo.model);
  const routeProvider = metadata.routeProvider;

  const event = {
    type: "stream-start",
    workspaceId: workspaceId as string,
    messageId: streamInfo.messageId,
    ...(replay && { replay: true }),
    model: canonicalModel,
    // Request-pinned identity so frontend live pricing/bucketing cannot
    // diverge from the backend ledger when a Coder catalog refresh
    // removes/retags the instance mid-stream.
    metadataModel: streamInfo.metadataModel,
    ...(routeProvider != null && { routeProvider }),
    ...(metadata.autoModelRouting != null && {
      autoModelRouting: metadata.autoModelRouting,
    }),
    historySequence,
    startTime: streamInfo.startTime,
    ...(streamStartAgentId && { agentId: streamStartAgentId }),
    ...(streamStartMode && { mode: streamStartMode }),
    ...(streamInfo.thinkingLevel && { thinkingLevel: streamInfo.thinkingLevel }),
    ...(metadata.acpPromptId != null ? { acpPromptId: metadata.acpPromptId } : {}),
    // The renderer decides at stream start whether this turn belongs in the transcript
    // (a token-budget flush is maintenance output, not an answer), so it needs the turn
    // metadata before the first delta rather than only on stream-end.
    ...(metadata.muxMetadata != null ? { muxMetadata: metadata.muxMetadata } : {}),
  };
  // Kept from the original emit site: thinkingLevel is a plain string on the stream info.
  return event as StreamStartEvent;
}

/**
 * Whether an incremental replay (only what changed after the reconnect cursor) must
 * re-send this part. Missing timestamps replay defensively rather than drop the part.
 */
export function shouldReplayPartAfter(
  part: CompletedMessagePart,
  afterTimestamp: number,
  streamInfo: Pick<WorkspaceStreamInfo, "messageId" | "toolCompletionTimestamps">,
  workspaceId: string
): boolean {
  const partTimestamp = part.timestamp;

  // Missing timestamps should be replayed defensively rather than dropped.
  if (partTimestamp === undefined) {
    return true;
  }

  if (partTimestamp > afterTimestamp) {
    return true;
  }

  // Dynamic tool parts keep their original start timestamp even when they later
  // transition to output-available. Use the recorded tool completion timestamp
  // (from tool-call-end emission) to decide whether completion happened after
  // the reconnect cursor.
  if (part.type === "dynamic-tool") {
    return shouldReplayToolPartAfter(part, afterTimestamp, streamInfo, workspaceId);
  }

  return false;
}

/** The tool-part rules of shouldReplayPartAfter (completion, attachment, execute start). */
function shouldReplayToolPartAfter(
  part: DynamicToolCompletedMessagePart,
  afterTimestamp: number,
  streamInfo: Pick<WorkspaceStreamInfo, "messageId" | "toolCompletionTimestamps">,
  workspaceId: string
): boolean {
  const workflowRunAttachedAt = part.workflowRun?.timestamp;
  if (workflowRunAttachedAt !== undefined && workflowRunAttachedAt > afterTimestamp) {
    return true;
  }

  if (part.state === "output-available") {
    const completionTimestamp = streamInfo.toolCompletionTimestamps.get(part.toolCallId);
    if (completionTimestamp === undefined) {
      log.warn(
        "[streamManager] Missing tool completion timestamp during replay; dropping replayed completion to avoid duplicate side effects",
        {
          workspaceId,
          messageId: streamInfo.messageId,
          toolCallId: part.toolCallId,
        }
      );
      return false;
    }

    return completionTimestamp > afterTimestamp;
  }

  // A queued tool's execute() can begin after the reconnect cursor while the
  // part's own timestamp (model emission) is older. Replay the part so the
  // enriched tool-call-start carries executionStartedAt and the renderer can
  // start the elapsed timer (the aggregator merges it into the existing row).
  if (part.executionStartedAt !== undefined && part.executionStartedAt > afterTimestamp) {
    return true;
  }
  return false;
}

/** What TurnEventEmitter reads from StreamManager: its tokenizer and partial writes. */
export interface TurnEventEmitterDeps {
  readonly tokenTracker: StreamManagerTokenTracker;
  /** Writes the stream's partial.json now (StreamManager.flushPartialWrite). */
  readonly flushPartialWrite: (
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo
  ) => Promise<void>;
  /** Throttled partial.json write (StreamManager.schedulePartialWrite). */
  readonly schedulePartialWrite: (
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo
  ) => Promise<void>;
  /** The #5887 thinking receipt after an Anthropic server tool (StreamManager). */
  readonly turnReplayOffAfterServerTool: (streamInfo: WorkspaceStreamInfo) => void;
}

/**
 * Builds and emits a turn's part and stream-start events through TurnEvents,
 * appends parts to the stream, and replays a running stream to a reconnecting subscriber.
 */
export class TurnEventEmitter {
  constructor(
    private readonly turnEvents: TurnEvents<WorkspaceStreamInfo>,
    private readonly deps: TurnEventEmitterDeps
  ) {}

  /** Token counts of the parts sent live, by the object that stays in the stream's parts. */
  private readonly countedTokens = new WeakMap<object, number>();

  /**
   * A replay never waits for the tokenizer: one worker counts for every chat, and a large output in
   * another chat held a reconnecting client's transcript back for ten seconds. It repeats the
   * counts of the live events, and estimates one that is missing.
   */
  private async tokensOf(counted: unknown, text: string, isReplay: boolean): Promise<number> {
    const key = typeof counted === "object" && counted !== null ? counted : undefined;
    if (isReplay) return (key && this.countedTokens.get(key)) ?? Math.ceil(text.length / 4);
    const tokens = await this.deps.tokenTracker.countTokens(text);
    if (key) this.countedTokens.set(key, tokens);
    return tokens;
  }

  /**
   * Convert a part to an event and emit it.
   * Shared between live streaming and replay to ensure consistent event emission.
   *
   * @param workspaceId - Workspace identifier
   * @param messageId - Message identifier
   * @param part - The part to emit (text, reasoning, or tool)
   */
  private async emitPartAsEvent(
    workspaceId: WorkspaceId,
    messageId: string,
    part: CompletedMessagePart,
    options?: { replay?: boolean }
  ): Promise<void> {
    // Record time: wall clock until #7282 moves its consumers to HostClock.
    const timestamp = part.timestamp ?? nodeClock.nowMs();
    const isReplay = options?.replay === true;

    if (part.type === "text") {
      const tokens = await this.tokensOf(part, part.text, isReplay);
      this.turnEvents.emitTurnEvent({
        type: "stream-delta",
        workspaceId: workspaceId as string,
        messageId,
        ...(isReplay ? { replay: true } : {}),
        delta: part.text,
        tokens,
        timestamp,
      });
    } else if (part.type === "reasoning") {
      const tokens = await this.tokensOf(part, part.text, isReplay);
      this.turnEvents.emitTurnEvent({
        type: "reasoning-delta",
        workspaceId: workspaceId as string,
        messageId,
        ...(isReplay ? { replay: true } : {}),
        delta: part.text,
        tokens,
        timestamp,
        signature: anthropicSignatureOf(part),
      });
    } else if (part.type === "dynamic-tool") {
      await this.emitToolPartAsEvent(workspaceId, messageId, part, isReplay, timestamp);
    }
  }

  /** The tool-part branch of emitPartAsEvent: start, attachment, then end. */
  private async emitToolPartAsEvent(
    workspaceId: WorkspaceId,
    messageId: string,
    part: DynamicToolCompletedMessagePart,
    isReplay: boolean,
    timestamp: number
  ): Promise<void> {
    // By the input: the part itself is replaced when the call ends.
    const tokens = await this.tokensOf(part.input, JSON.stringify(part.input), isReplay);
    this.turnEvents.emitTurnEvent({
      type: "tool-call-start",
      workspaceId: workspaceId as string,
      messageId,
      ...(isReplay ? { replay: true } : {}),
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      args: part.input,
      tokens,
      timestamp,
      // Replays rebuild parts from scratch; carry the real execution start so
      // elapsed timers don't restart from the model-emission timestamp.
      ...(part.executionStartedAt !== undefined
        ? { executionStartedAt: part.executionStartedAt }
        : {}),
    });

    if (part.workflowRun != null) {
      this.turnEvents.emitTurnEvent({
        type: "workflow-run-attached",
        workspaceId: workspaceId as string,
        messageId,
        ...(isReplay ? { replay: true } : {}),
        toolCallId: part.toolCallId,
        runId: part.workflowRun.runId,
        ...(part.workflowRun.run != null ? { run: part.workflowRun.run } : {}),
        timestamp: part.workflowRun.timestamp,
      } satisfies WorkflowRunAttachedEvent);
    }

    // If tool has output, emit completion
    if (part.state === "output-available") {
      this.turnEvents.emitTurnEvent({
        type: "tool-call-end",
        workspaceId: workspaceId as string,
        messageId,
        ...(isReplay ? { replay: true } : {}),
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        result: part.output,
        ...(part.mcpServer ? { mcpServer: part.mcpServer } : {}),
        // Record time: wall clock until #7282 moves its consumers to HostClock.
        timestamp: nodeClock.nowMs(),
      });
    }
  }

  /**
   * Take what raced ahead of a tool part (a workflow-run attachment, the execute() start)
   * and fold it into the part that appendPartAndEmit persists.
   */
  private takeToolPartArrivals(
    streamInfo: WorkspaceStreamInfo,
    part: DynamicToolCompletedMessagePart
  ): ToolPartArrivals {
    const pendingAttachment = this.turnEvents.takePendingWorkflowRunAttachment(
      streamInfo,
      part.toolCallId
    );
    // execute() may have started (lock acquired) before the fullStream consumer
    // stored this part; carry the real execution start onto the persisted part.
    const pendingExecutionStart = streamInfo.pendingToolExecutionStarts?.get(part.toolCallId);
    if (pendingExecutionStart !== undefined) {
      streamInfo.pendingToolExecutionStarts.delete(part.toolCallId);
    }
    let partToPersist: CompletedMessagePart = part;
    if (pendingAttachment != null || pendingExecutionStart !== undefined) {
      partToPersist = {
        ...part,
        ...(pendingAttachment != null ? { workflowRun: pendingAttachment } : {}),
        ...(pendingExecutionStart !== undefined
          ? { executionStartedAt: pendingExecutionStart }
          : {}),
      };
    }
    return { partToPersist, pendingAttachment, pendingExecutionStart };
  }

  async appendPartAndEmit(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    part: CompletedMessagePart,
    schedulePartialWrite = false
  ): Promise<void> {
    // Emit BEFORE adding to streamInfo.parts.
    //
    // On reconnect, we call replayStream() which snapshots streamInfo.parts. If we push a part to
    // streamInfo.parts and then await tokenization/emit, replay can include the "in-flight" part
    // and then the live emit still happens, causing duplicate deltas in the renderer.
    try {
      await this.emitPartAsEvent(workspaceId, streamInfo.messageId, part);
    } finally {
      // Always persist the part in-memory (and to partial.json, if enabled), even if emit fails.
      const arrivals: ToolPartArrivals =
        part.type === "dynamic-tool"
          ? this.takeToolPartArrivals(streamInfo, part)
          : { partToPersist: part };
      const { partToPersist, pendingAttachment, pendingExecutionStart } = arrivals;
      streamInfo.parts.push(partToPersist);
      if (part.type === "reasoning") this.deps.turnReplayOffAfterServerTool(streamInfo);
      if (pendingExecutionStart !== undefined && part.type === "dynamic-tool") {
        this.turnEvents.emitTurnEvent({
          type: "tool-call-execution-start",
          workspaceId: workspaceId as string,
          messageId: streamInfo.messageId,
          toolCallId: part.toolCallId,
          timestamp: pendingExecutionStart,
        } satisfies ToolCallExecutionStartEvent);
      }
      if (pendingAttachment != null && part.type === "dynamic-tool") {
        await this.deps.flushPartialWrite(workspaceId, streamInfo);
        this.turnEvents.emitWorkflowRunAttachedFromAttachment({
          workspaceId,
          messageId: streamInfo.messageId,
          toolCallId: part.toolCallId,
          attachment: pendingAttachment,
        });
      } else if (schedulePartialWrite) {
        void this.deps.schedulePartialWrite(workspaceId, streamInfo);
      }
    }
  }

  emitStreamStart(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    historySequence: number,
    options?: { replay?: boolean }
  ): void {
    this.turnEvents.emitTurnEvent(
      buildStreamStartEvent(workspaceId, streamInfo, historySequence, options?.replay)
    );
    // Lifecycle spine event: skipped on replay — a reconnecting subscriber
    // re-observes an already-running stream, and observers must see exactly
    // one start per stream (paired with the guaranteed end in
    // processStreamWithCleanup's finally).
    if (!options?.replay) {
      eventSpine.emit("stream.start", {
        workspaceId: workspaceId as string,
        messageId: streamInfo.messageId,
      });
    }
  }

  /** The replay of a running stream's events, after StreamManager.replayStream found it running. */
  async replayStream(
    workspaceId: string,
    streamInfo: WorkspaceStreamInfo,
    opts?: { afterTimestamp?: number }
  ): Promise<void> {
    const typedWorkspaceId = workspaceId as WorkspaceId;

    // Emit stream-start event (include mode from initialMetadata if available)
    this.emitStreamStart(typedWorkspaceId, streamInfo, streamInfo.historySequence, {
      replay: true,
    });

    // Whatever the cursor: a client that reconnects with the discarded parts still on screen
    // never saw them taken back, and to any other client the window names nothing.
    for (const rewind of streamInfo.rewinds) {
      this.turnEvents.emitTurnEvent({
        type: "stream-rewind",
        workspaceId,
        messageId: streamInfo.messageId,
        replay: true,
        ...rewind,
      });
    }

    // Replay accumulated parts as events using shared emission logic.
    // IMPORTANT: Snapshot the parts array up-front.
    //
    // streamInfo.parts is mutated while the stream is running, so iterating the live array could
    // send a part that its live event sends too.
    const replayParts = streamInfo.parts.slice();
    const afterTimestamp = opts?.afterTimestamp;
    const filteredReplayParts =
      afterTimestamp != null
        ? replayParts.filter((part) =>
            shouldReplayPartAfter(part, afterTimestamp, streamInfo, workspaceId)
          )
        : replayParts;

    const replayMessageId = streamInfo.messageId;
    for (const part of filteredReplayParts) {
      await this.emitPartAsEvent(typedWorkspaceId, replayMessageId, part, { replay: true });
    }

    // Live streams emit usage-delta after each finish-step. Replay part snapshots do not
    // include finish-step boundaries, so full replays emit the latest accumulated usage
    // explicitly. Incremental/live-mode replays pass afterTimestamp and should only replay
    // stream context (not stale usage snapshots) to avoid duplicate usage updates.
    if (streamInfo.lastStepUsage && afterTimestamp == null) {
      const usageEvent = buildUsageDeltaEvent({
        workspaceId,
        messageId: streamInfo.messageId,
        replay: true,
        usage: streamInfo.lastStepUsage,
        providerMetadata: streamInfo.lastStepProviderMetadata,
        cumulativeUsage: streamInfo.cumulativeUsage,
        cumulativeProviderMetadata: streamInfo.cumulativeProviderMetadata,
        // Replays must preserve costs-included zero-cost behavior from the original stream.
        costsIncluded: streamInfo.initialMetadata?.costsIncluded,
      });
      this.turnEvents.emitTurnEvent(usageEvent);
    }
  }
}
