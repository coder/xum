/**
 * Applies one partFold step to the stream: StepApply runs the fold's intents
 * (parts, events, usage, partial writes, tool calls and logs) in order against
 * the stream state. The thinking-replay receipt helpers live here too, because
 * the step's reasoning and step-start intents move the receipt.
 */
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import type { MuxToolPart } from "@/common/types/message";
import type { ToolCallEndEvent } from "@/common/types/stream";
import assert from "@/common/utils/assert";
import {
  TOOL_PAYLOAD_DEPTH_REJECTION,
  valueExceedsDepth,
} from "@/common/utils/tools/toolPayloadDepth";
import { log, type Logger } from "@/node/services/log";
import type { ToolCallDisplayRegistry } from "@/node/services/toolCallDisplayRegistry";
import type { FoldIntent, FoldStep, FoldView } from "@/node/services/turnEngine/partFold";
import { isAnthropicMessagesModel } from "@/node/services/turnEngine/StepPreparation";
import {
  buildUsageDeltaEvent,
  type TurnEventEmitter,
  type TurnEvents,
} from "@/node/services/turnEngine/TurnEvents";
import type { TurnRegistry } from "@/node/services/turnEngine/TurnRegistry";
import type {
  StreamManagerTokenTracker,
  WorkflowRunToolAttachment,
  WorkspaceId,
} from "@/node/services/turnEngine/types";
import type { TurnState, WorkspaceStreamInfo } from "@/node/services/turnEngine/turnState";
import type { UsageLedger } from "@/node/services/turnEngine/UsageLedger";
import { nodeClock } from "@/node/utils/hostClock";
import { isNativeServerToolPart } from "@/node/utils/messages/anthropicServerToolReplay";
import {
  laterAnthropicThinkingReplayPoint,
  type AnthropicThinkingReplayPoint,
} from "@/node/utils/messages/anthropicThinkingReplay";

// Tool-call tracking + branded types
export interface ToolCallState {
  toolCallId: string;
  toolName: string;
  input: unknown;
  output?: unknown;
}

export type ToolCallMap = Map<string, ToolCallState>;

/** Stream-loop state of one processStreamWithCleanup turn that applyStep reads and updates. */
export interface PartLoopState {
  readonly workspaceLog: Logger;
  /** Per attempt: processStreamWithCleanup replaces it before each attempt. */
  toolCalls: ToolCallMap;
  /** Per turn: counts orphan tool results for log suppression. */
  orphanToolResultCount: number;
}

/**
 * The stream record with TurnState writable. WorkspaceStreamInfo makes TurnState
 * read-only, so only StepApply, its owner, takes this type and writes it.
 */
type StepStream = WorkspaceStreamInfo & TurnState;

/** What partFold read from one tool result, for completeToolCall to persist. */
type ToolCompletion = Omit<Extract<FoldIntent, { _tag: "FinishToolCall" }>, "_tag">;

function recordStepStart(streamInfo: StepStream): void {
  const start = streamInfo.parts.length;
  // Retries may discard parts. Drop stale/duplicate starts before reseeding.
  streamInfo.stepStartIndices = streamInfo.stepStartIndices.filter((index) => index < start);
  streamInfo.stepStartIndices.push(start);
  streamInfo.currentStepStartIndex = start;
}

function recordTerminalFinish(
  streamInfo: StepStream,
  intent: Extract<FoldIntent, { _tag: "RecordTerminalFinish" }>
): void {
  streamInfo.receivedTerminalEvent = true;
  if (intent.finishReason !== undefined) {
    streamInfo.terminalFinishReason = intent.finishReason;
  }
  if (intent.rawFinishReason !== undefined) {
    streamInfo.terminalRawFinishReason = intent.rawFinishReason;
  }
}

/** Read-only snapshot of the stream state that partFold reads. */
export function foldView(
  workspaceId: WorkspaceId,
  streamInfo: WorkspaceStreamInfo,
  loop: PartLoopState
): FoldView {
  return {
    workspaceId: workspaceId as string,
    messageId: streamInfo.messageId,
    parts: streamInfo.parts,
    currentReasoningBlock: streamInfo.currentReasoningBlock,
    lastPartTimestamp: streamInfo.lastPartTimestamp,
    model: streamInfo.model,
    anthropicMessagesWire: isAnthropicMessagesModel(streamInfo.request.model),
    currentStepStartIndex: streamInfo.currentStepStartIndex,
    toolCalls: loop.toolCalls,
  };
}

/**
 * #5887 containment, for the Anthropic server tools history cannot replay natively (an error
 * result, a deferred one: see anthropicServerToolReplay): Xum stores those as client tool
 * parts, so thinking that follows one in this row cannot replay as the API returned it.
 * Write the receipt with the point at the row's end, so later requests in the context
 * segment send no thinking up to and including this row (removing every thinking block is
 * valid; a gap or a put-back block is not). Rows after it replay theirs. It wins over a step
 * point and never moves back. It rides on the partial write that stores this reasoning part
 * (every reasoning append schedules one). A native search (isNativeServerToolPart) needs none.
 */
export function turnReplayOffAfterServerTool(streamInfo: StepStream): void {
  const serverToolIds = streamInfo.anthropicServerToolCallIds;
  if (
    serverToolIds == null ||
    streamInfo.initialMetadata?.anthropicThinkingReplayFromStep === "end"
  ) {
    return;
  }
  // Only Anthropic reasoning is bound to the native prefix: a refusal fallback to another
  // provider keeps the parts (and the IDs) but its reasoning replays nothing Anthropic.
  if (!isAnthropicMessagesModel(streamInfo.request.model)) return;
  // Read the parts, not only the ID set: a retry that drops parts drops the server tool too.
  const followsServerTool = streamInfo.parts.some(
    (part) =>
      part.type === "dynamic-tool" &&
      serverToolIds.has(part.toolCallId) &&
      !isNativeServerToolPart(part)
  );
  if (!followsServerTool) {
    // Every recorded server tool's part is gone or replays natively. The tool-call case
    // records an ID and stores its part before any later reasoning, and a stored result
    // never changes, so the IDs are spent: drop them, or every later reasoning delta would
    // scan all parts again (perf).
    streamInfo.anthropicServerToolCallIds = undefined;
    return;
  }
  moveAnthropicThinkingReplayPoint(streamInfo, "end");
}

/**
 * Write or move this row's thinking-replay receipt (MuxMetadata.anthropicThinkingReplay).
 * A second strip in the same turn moves the point forward: it removed everything the
 * earlier one did, and its later blocks are bound to the new prefix. initialMetadata feeds
 * the partial, error partial and final row alike. Returns whether anything changed; the
 * caller persists it.
 */
export function moveAnthropicThinkingReplayPoint(
  streamInfo: StepStream,
  point: AnthropicThinkingReplayPoint
): boolean {
  const current = streamInfo.initialMetadata;
  const next = laterAnthropicThinkingReplayPoint(
    current?.anthropicThinkingReplay === "off"
      ? current.anthropicThinkingReplayFromStep
      : undefined,
    point
  );
  if (
    current?.anthropicThinkingReplay === "off" &&
    current.anthropicThinkingReplayFromStep === next
  ) {
    return false;
  }
  streamInfo.initialMetadata = {
    ...current,
    anthropicThinkingReplay: "off",
    anthropicThinkingReplayFromStep: next,
  };
  return true;
}

const MAX_ORPHAN_TOOL_RESULT_WARNINGS_PER_STREAM = 3;
const ORPHAN_TOOL_RESULT_PREVIEW_CHARS = 160;
const ORPHAN_TOOL_RESULT_MAX_KEYS = 8;

/**
 * The orphan tool-result warning's view of the output: its shape and a short
 * preview, never the whole (possibly huge) output. Exported for its unit test.
 */
export function summarizeToolResultForLog(output: unknown): Record<string, unknown> {
  if (output === null) {
    return { outputType: "null" };
  }

  if (typeof output === "string") {
    return {
      outputType: "string",
      outputLength: output.length,
      outputPreview: output.slice(0, ORPHAN_TOOL_RESULT_PREVIEW_CHARS),
    };
  }

  if (typeof output === "number" || typeof output === "boolean") {
    return {
      outputType: typeof output,
      outputPreview: String(output),
    };
  }

  if (Array.isArray(output)) {
    return {
      outputType: "array",
      outputLength: output.length,
      firstItemType:
        output.length > 0 && output[0] !== null
          ? typeof output[0]
          : output.length > 0
            ? "null"
            : undefined,
    };
  }

  if (typeof output === "object") {
    const outputRecord = output as Record<string, unknown>;
    const keys = Object.keys(outputRecord);
    const summary: Record<string, unknown> = {
      outputType: "object",
      outputKeyCount: keys.length,
      outputKeys: keys.slice(0, ORPHAN_TOOL_RESULT_MAX_KEYS),
    };

    if (typeof outputRecord.type === "string") {
      summary.outputFormat = outputRecord.type;
    }

    if (Array.isArray(outputRecord.value)) {
      summary.outputValueLength = outputRecord.value.length;
    }

    return summary;
  }

  return {
    outputType: typeof output,
    outputPreview: JSON.stringify(output),
  };
}

// Ensure per-stream part timestamps are strictly monotonic.
//
// Date.now() is millisecond-granularity, so two distinct chunks with identical text emitted in the
// same millisecond can otherwise collide on (timestamp, delta) during reconnect replay buffering.
//
// Part timestamps are record times (stored in history, shown and replayed), so they read the
// wall clock until #7282 moves their consumers to HostClock.
export function nextPartTimestamp(streamInfo: StepStream): number {
  const now = nodeClock.nowMs();
  const last = streamInfo.lastPartTimestamp;
  const timestamp = now <= last ? last + 1 : now;
  streamInfo.lastPartTimestamp = timestamp;
  return timestamp;
}

type ToolResultFields = Pick<
  Extract<MuxToolPart, { state: "output-available" }>,
  "state" | "output" | "mcpServer"
>;

/** Put a completed call's result on its tool part. */
function storeToolResult(
  streamInfo: StepStream,
  toolCalls: ToolCallMap,
  completion: ToolCompletion,
  result: ToolResultFields
): void {
  const { toolCallId, modelOnlyNotifications, errorText, nativeServerTool } = completion;
  // A native server tool replays as the API returned it (anthropicServerToolReplay); its error
  // (errorText) is marked apart, so that builds before the mark read it (nativeServerToolError).
  const native =
    nativeServerTool === null
      ? {}
      : errorText == null
        ? { providerExecuted: true as const }
        : { nativeServerToolError: true as const };
  // Set even when undefined: an earlier completion's notes (or error) must not outlive it
  // (#6665).
  const fields = {
    ...result,
    modelOnlyNotifications,
    errorText,
    ...native,
    ...(nativeServerTool === "deferred" ? { deferredResult: true as const } : {}),
  };
  const index = streamInfo.parts.findIndex(
    (p) => p.type === "dynamic-tool" && p.toolCallId === toolCallId
  );
  if (index === -1) {
    // Fallback: if the matching tool-call part is missing, still persist output so the UI does
    // not stay stuck in input-available. Input may be missing for provider-native tools.
    streamInfo.parts.push({
      type: "dynamic-tool",
      toolCallId,
      toolName: completion.toolName,
      input: toolCalls.get(toolCallId)?.input ?? null,
      ...fields,
      timestamp: nextPartTimestamp(streamInfo),
    });
    return;
  }
  // findIndex above matched a dynamic-tool part. The call's open-search marker gives way to the
  // result's: a result that does not replay natively is a client part.
  const { providerExecuted: _call, ...existingPart } = streamInfo.parts[index] as MuxToolPart;
  streamInfo.parts[index] = { ...existingPart, ...fields };
}

/**
 * The output-available part storeToolResult left for `toolCallId`, with the workflow run that
 * was attached before the part existed (TurnEvents). Request building strips the run
 * (applyToolOutputRedaction), so only the UI reads it.
 */
function attachWorkflowRun(
  streamInfo: StepStream,
  toolCallId: string,
  pendingAttachment: WorkflowRunToolAttachment | undefined
): Extract<MuxToolPart, { state: "output-available" }> {
  const index = streamInfo.parts.findIndex(
    (p) => p.type === "dynamic-tool" && p.toolCallId === toolCallId
  );
  const part = streamInfo.parts[index];
  assert(
    part?.type === "dynamic-tool" && part.state === "output-available",
    "storeToolResult leaves an output-available part"
  );
  if (pendingAttachment == null) return part;
  const attached = { ...part, workflowRun: pendingAttachment };
  streamInfo.parts[index] = attached;
  return attached;
}

export interface StepApplyDeps {
  readonly turnEvents: Pick<
    TurnEvents<WorkspaceStreamInfo>,
    "emitTurnEvent" | "takePendingWorkflowRunAttachment" | "emitWorkflowRunAttachedFromAttachment"
  >;
  readonly toolCallDisplayRegistry: Pick<ToolCallDisplayRegistry, "take">;
  readonly turnRegistry: Pick<TurnRegistry, "checkSoftCancelStream">;
  readonly usageLedger: Pick<UsageLedger, "recordInFlight" | "recordStep">;
  readonly turnEventEmitter: Pick<TurnEventEmitter, "appendPartAndEmit">;
  readonly tokenTracker: Pick<StreamManagerTokenTracker, "countTokens">;
  readonly schedulePartialWrite: (
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo
  ) => Promise<void>;
  readonly flushPartialWrite: (
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo
  ) => Promise<void>;
}

/**
 * A tool output as the row keeps it: what the turn sent for it, so the next turn's rebuild
 * repeats those bytes (prompt-cache prefix, requestPrefixParity.tear.test.ts).
 * - `undefined` went out as JSON null (the AI SDK's toJSONValue). A part without an output is no
 *   readable row (isReadableHistoryMessage), so the whole assistant row vanished from every later
 *   request.
 * - Past MAX_TOOL_PAYLOAD_JSON_DEPTH every read replaces the output with a rejection text
 *   (boundToolPayloadDepth), and the turn's next step sent that text too
 *   (sanitizeToolResultOutput), so the row keeps it.
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08: normalize both at persistence.
 */
export function persistableToolOutput(output: unknown): unknown {
  if (output === undefined) return null;
  return valueExceedsDepth(output) ? TOOL_PAYLOAD_DEPTH_REJECTION : output;
}

export class StepApply {
  constructor(private readonly deps: StepApplyDeps) {}

  /** Sets the turn's row metadata. Stream-end metadata spreads it. */
  static setInitialMetadata(streamInfo: StepStream, metadata: TurnState["initialMetadata"]): void {
    streamInfo.initialMetadata = metadata;
  }

  /** The next streamText call numbers its steps from 0 again. */
  static restartStepNumbering(streamInfo: StepStream): void {
    streamInfo.streamStepOrdinals = [];
  }

  /**
   * Resets the step state a retried attempt starts from. With preserveParts, the
   * parts so far (and the reasoning backfill start) stay.
   */
  static resetForRetry(streamInfo: StepStream, options: { preserveParts: boolean }): void {
    if (!options.preserveParts) {
      streamInfo.parts = [];
    }
    if (!options.preserveParts) {
      streamInfo.reasoningBackfillStartIndex = undefined;
    }
    // A retried attempt starts with no open reasoning block.
    streamInfo.currentReasoningBlock = undefined;
    recordStepStart(streamInfo);
    streamInfo.receivedTerminalEvent = false;
    streamInfo.terminalFinishReason = undefined;
    streamInfo.terminalRawFinishReason = undefined;
  }

  /**
   * Discards the parts after the first `keptCount` (a refused response's output). Returns the
   * stream-rewind window that covers them, or undefined when there are none.
   */
  static rewindParts(
    streamInfo: StepStream,
    keptCount: number
  ): TurnState["rewinds"][number] | undefined {
    // Every part of a running turn carries the timestamp its fold stamped.
    const fromTimestamp = streamInfo.parts.splice(keptCount)[0]?.timestamp;
    if (fromTimestamp === undefined) {
      return undefined;
    }
    const rewind = { fromTimestamp, timestamp: nextPartTimestamp(streamInfo) };
    streamInfo.rewinds.push(rewind);
    return rewind;
  }

  /**
   * Marks where the answering attempt's reasoning starts. Reasoning before it
   * belongs to refused attempts whose usage was already attributed.
   */
  static setReasoningBackfillStart(streamInfo: StepStream, index: number | undefined): void {
    streamInfo.reasoningBackfillStartIndex = index;
  }

  /**
   * Runs partFold's intents in order with the existing helpers. Synchronous
   * intents run without a yield between them, awaited helpers stay awaited, and
   * schedulePartialWrite stays fire-and-forget, as when the fold was inline.
   */
  async applyStep(
    workspaceId: WorkspaceId,
    streamInfo: StepStream,
    step: FoldStep,
    loop: PartLoopState
  ): Promise<void> {
    // Store before the first await: tool execution starts stamp parts while
    // the intents below await, and part timestamps must stay monotonic.
    streamInfo.lastPartTimestamp = step.lastPartTimestamp;
    if (step.ignoredTextDelta) {
      log.debug("[streamManager] Ignoring non-string text-delta payload", {
        workspaceId,
        model: streamInfo.model,
        ...step.ignoredTextDelta,
      });
    }
    for (const intent of step.intents) {
      const pending = this.applyIntent(workspaceId, streamInfo, intent, loop);
      if (pending !== undefined) {
        await pending;
      }
    }
  }

  /** Returns the helper's promise for intents the stream loop must await (its value is unused). */
  private applyIntent(
    workspaceId: WorkspaceId,
    streamInfo: StepStream,
    intent: FoldIntent,
    loop: PartLoopState
  ): Promise<unknown> | undefined {
    switch (intent._tag) {
      case "StartStep":
        recordStepStart(streamInfo);
        streamInfo.streamStepOrdinals.push(streamInfo.stepStartIndices.length - 1);
        return this.writeInTurnThinkingStripReceipt(workspaceId, streamInfo);
      case "OpenReasoningBlock":
        streamInfo.currentReasoningBlock = {};
        return undefined;
      case "Append":
        return this.appendFoldedPart(workspaceId, streamInfo, intent);
      case "UpdateReasoningPart":
        this.updateReasoningPart(streamInfo, intent);
        return undefined;
      case "Emit":
        this.deps.turnEvents.emitTurnEvent(intent.event);
        return undefined;
      case "CheckSoftCancel":
        return this.deps.turnRegistry.checkSoftCancelStream(workspaceId, streamInfo);
      default:
        return this.applyToolIntent(workspaceId, streamInfo, intent, loop);
    }
  }

  private applyToolIntent(
    workspaceId: WorkspaceId,
    streamInfo: StepStream,
    intent: FoldIntent,
    loop: PartLoopState
  ): Promise<unknown> | undefined {
    switch (intent._tag) {
      case "RecordToolCall":
        // Tool call started - store in map for later lookup
        loop.toolCalls.set(intent.toolCallId, {
          toolCallId: intent.toolCallId,
          toolName: intent.toolName,
          input: intent.input,
        });
        if (intent.anthropicServerTool) {
          (streamInfo.anthropicServerToolCallIds ??= new Set()).add(intent.toolCallId);
        }
        return undefined;
      case "SetToolCallOutput": {
        const toolCall = loop.toolCalls.get(intent.toolCallId);
        assert(toolCall != null, "partFold sets output only on a tracked tool call");
        toolCall.output = intent.output;
        return undefined;
      }
      case "FinishToolCall":
        // Use shared completion logic (await to ensure partial is flushed before event)
        return this.finishToolCall(workspaceId, streamInfo, loop.toolCalls, intent);
      case "EmitToolCallDelta":
        return this.emitToolCallDeltaIfPresent(workspaceId, streamInfo, intent.part);
      case "SchedulePartialWrite":
        void this.deps.schedulePartialWrite(workspaceId, streamInfo);
        return undefined;
      default:
        return this.applyTurnIntent(workspaceId, streamInfo, intent, loop);
    }
  }

  private applyTurnIntent(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    intent: FoldIntent,
    loop: PartLoopState
  ): Promise<unknown> | undefined {
    switch (intent._tag) {
      case "RecordTerminalFinish":
        recordTerminalFinish(streamInfo, intent);
        return undefined;
      case "RecordStepUsage":
        this.recordStepUsage(workspaceId, streamInfo, intent.usage, intent.providerMetadata);
        return undefined;
      case "RecordInFlightUsage":
        return this.recordInFlightUsage(workspaceId, streamInfo);
      case "FlushPartialWrite":
        return this.deps.flushPartialWrite(workspaceId, streamInfo);
      case "Fail":
        // Capture the error and immediately throw to trigger error handling
        throw intent.error;
      default:
        this.applyLogIntent(streamInfo, intent, loop);
        return undefined;
    }
  }

  private applyLogIntent(
    streamInfo: WorkspaceStreamInfo,
    intent: FoldIntent,
    loop: PartLoopState
  ): void {
    switch (intent._tag) {
      case "Log":
        loop.workspaceLog[intent.level](intent.message, intent.fields);
        return;
      case "LogToolCall": {
        const inputText = JSON.stringify(intent.input);
        log.debug(
          `[StreamManager] tool-call: toolName=${intent.toolName}, input length=${inputText.length}`
        );
        return;
      }
      case "LogOrphanToolResult":
        loop.orphanToolResultCount += 1;
        this.logOrphanToolResult(
          loop.workspaceLog,
          streamInfo,
          { toolCallId: intent.toolCallId, toolName: intent.toolName },
          intent.output,
          loop.orphanToolResultCount,
          loop.toolCalls.size
        );
        return;
      case "LogToolError": {
        const logLevel = streamInfo.abortController.signal.aborted ? log.debug : log.error;
        logLevel(`Tool execution error for '${intent.toolName}'`, {
          toolCallId: intent.toolCallId,
          error: intent.error,
        });
        return;
      }
      default:
        assert(false, `applyStep has no handler for ${intent._tag}`);
    }
  }

  private async appendFoldedPart(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    intent: Extract<FoldIntent, { _tag: "Append" }>
  ): Promise<void> {
    await this.deps.turnEventEmitter.appendPartAndEmit(
      workspaceId,
      streamInfo,
      intent.part,
      intent.skipPartialWrite !== true
    );
    // The same object appendPartAndEmit pushed: signature deltas compare by reference.
    if (intent.trackInBlock && streamInfo.currentReasoningBlock) {
      streamInfo.currentReasoningBlock.lastPart = intent.part;
    }
  }

  /** Adds one finish-step's usage to the stream totals, then emits usage-delta. */
  private recordStepUsage(
    workspaceId: WorkspaceId,
    streamInfo: StepStream,
    stepUsage: LanguageModelV2Usage,
    stepProviderMetadata: Record<string, unknown> | undefined
  ): void {
    // Update cumulative totals for this stream. The emit below runs with
    // zero suspension after the mutation (emitTurnEvent invokes
    // the sink synchronously), so downstream Effect queue bridges
    // (SubscriptionEmit's offerUnsafe) observe usage-delta events
    // in mutation order.
    this.deps.usageLedger.recordStep(streamInfo, stepUsage, stepProviderMetadata);

    const usageEvent = buildUsageDeltaEvent({
      workspaceId: workspaceId as string,
      messageId: streamInfo.messageId,
      // Step-level (for context window display)
      usage: stepUsage,
      providerMetadata: stepProviderMetadata,
      // Cumulative (for live cost display)
      cumulativeUsage: streamInfo.cumulativeUsage,
      cumulativeProviderMetadata: streamInfo.cumulativeProviderMetadata,
      // Preserve costs-included zero-cost behavior throughout the stream.
      costsIncluded: streamInfo.initialMetadata?.costsIncluded,
    });
    streamInfo.currentStepStartIndex = streamInfo.parts.length;
    this.deps.turnEvents.emitTurnEvent(usageEvent);
  }

  private recordInFlightUsage(workspaceId: WorkspaceId, streamInfo: StepStream): Promise<void> {
    const recorded = this.deps.usageLedger.recordInFlight(workspaceId, streamInfo);
    const stepCosts = streamInfo.request.stepCosts;
    return stepCosts == null ? recorded : recorded.then(() => stepCosts.stepRecorded());
  }

  private updateReasoningPart(
    streamInfo: WorkspaceStreamInfo,
    intent: Extract<FoldIntent, { _tag: "UpdateReasoningPart" }>
  ): void {
    const target = streamInfo.parts[intent.index];
    // partFold read the index from this array in the same synchronous turn.
    assert(target?.type === "reasoning", "partFold updates only reasoning parts");
    target.providerOptions = intent.providerOptions;
    if (intent.trackInBlock && streamInfo.currentReasoningBlock) {
      streamInfo.currentReasoningBlock.lastPart = target;
    }
  }

  /**
   * Preserved thinking: once the step whose request stripped earlier Anthropic thinking
   * (stepTracker.anthropicThinkingStripStep) has started, write the receipt with that step as
   * the point, or the next turn replays the removed blocks and gets a 400. Persisted with the
   * next partial write; a crash before it only costs one repair (fail-safe).
   */
  private async writeInTurnThinkingStripReceipt(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo
  ): Promise<void> {
    const stripStep = streamInfo.stepTracker.anthropicThinkingStripStep;
    // prepareStep may already have prepared a later step: wait until that step started.
    if (stripStep == null || stripStep >= streamInfo.streamStepOrdinals.length) return;
    streamInfo.stepTracker.anthropicThinkingStripStep = undefined;
    if (moveAnthropicThinkingReplayPoint(streamInfo, streamInfo.streamStepOrdinals[stripStep])) {
      await this.deps.schedulePartialWrite(workspaceId, streamInfo);
    }
  }

  private async emitToolCallDeltaIfPresent(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    part: unknown
  ): Promise<boolean> {
    const maybeDelta = part as { type?: string } | undefined;
    if (maybeDelta?.type !== "tool-call-delta") {
      return false;
    }

    const toolDelta = part as {
      toolCallId: string;
      toolName: string;
      argsTextDelta: string;
    };

    const deltaText = String(toolDelta.argsTextDelta ?? "");
    if (deltaText.length === 0) {
      return true;
    }

    const tokens = await this.deps.tokenTracker.countTokens(deltaText);
    // Record time: wall clock until #7282 moves its consumers to HostClock.
    const timestamp = nodeClock.nowMs();

    this.deps.turnEvents.emitTurnEvent({
      type: "tool-call-delta",
      workspaceId: workspaceId as string,
      messageId: streamInfo.messageId,
      toolCallId: toolDelta.toolCallId,
      toolName: toolDelta.toolName,
      delta: toolDelta.argsTextDelta,
      tokens,
      timestamp,
    });

    return true;
  }

  /**
   * Complete a tool call by updating its part and emitting tool-call-end event.
   * CRITICAL: Flushes partial to disk BEFORE emitting event to prevent race conditions
   * where listeners (e.g., sendQueuedMessages) read stale partial data.
   */
  private async completeToolCall(
    workspaceId: WorkspaceId,
    streamInfo: StepStream,
    toolCalls: ToolCallMap,
    completion: ToolCompletion
  ): Promise<void> {
    const { toolCallId, toolName, providerExecuted } = completion;
    const pendingAttachment = this.deps.turnEvents.takePendingWorkflowRunAttachment(
      streamInfo,
      toolCallId
    );
    this.storeCompletion(streamInfo, toolCalls, completion);
    const part = attachWorkflowRun(streamInfo, toolCallId, pendingAttachment);

    // CRITICAL: Flush partial to disk BEFORE emitting event
    // This ensures listeners (like sendQueuedMessages) see the tool result when they
    // read partial.json via commitPartial. Without this await, there's a race condition
    // where the partial is read before the tool result is written, causing "amnesia".
    await this.deps.flushPartialWrite(workspaceId, streamInfo);
    if (pendingAttachment != null) {
      this.deps.turnEvents.emitWorkflowRunAttachedFromAttachment({
        workspaceId,
        messageId: streamInfo.messageId,
        toolCallId,
        attachment: pendingAttachment,
      });
    }

    // Emit tool-call-end event (listeners can now safely read partial)
    const completionTimestamp = nextPartTimestamp(streamInfo);
    streamInfo.toolCompletionTimestamps ??= new Map();
    streamInfo.toolCompletionTimestamps.set(toolCallId, completionTimestamp);
    this.deps.turnEvents.emitTurnEvent({
      type: "tool-call-end",
      workspaceId: workspaceId as string,
      messageId: streamInfo.messageId,
      toolCallId,
      toolName,
      result: part.output,
      ...(part.mcpServer ? { mcpServer: part.mcpServer } : {}),
      ...(providerExecuted === true ? { providerExecuted: true } : {}),
      timestamp: completionTimestamp,
    } as ToolCallEndEvent);
  }

  /**
   * Put a completed call's result on its tool part as the row keeps it: the output the turn
   * sent (persistableToolOutput) and the MCP server that ran it (mcpModelOutput replays its
   * conversion). completeToolCall then attaches its workflow run and announces the part.
   */
  private storeCompletion(
    streamInfo: StepStream,
    toolCalls: ToolCallMap,
    completion: ToolCompletion
  ): void {
    const mcpServer = streamInfo.executionScope
      ? this.deps.toolCallDisplayRegistry.take(streamInfo.executionScope, completion.toolCallId)
      : undefined;
    storeToolResult(streamInfo, toolCalls, completion, {
      state: "output-available",
      output: persistableToolOutput(completion.output),
      ...(mcpServer ? { mcpServer } : {}),
    });
  }

  private async finishToolCall(
    workspaceId: WorkspaceId,
    streamInfo: WorkspaceStreamInfo,
    toolCalls: ToolCallMap,
    completion: ToolCompletion
  ): Promise<void> {
    await this.completeToolCall(workspaceId, streamInfo, toolCalls, completion);
    await this.deps.turnRegistry.checkSoftCancelStream(workspaceId, streamInfo);
  }

  private logOrphanToolResult(
    workspaceLog: Logger,
    streamInfo: WorkspaceStreamInfo,
    part: { toolCallId: string; toolName: string },
    output: unknown,
    orphanCount: number,
    trackedToolCallCount: number
  ): void {
    if (orphanCount > MAX_ORPHAN_TOOL_RESULT_WARNINGS_PER_STREAM) {
      return;
    }

    workspaceLog.warn(
      "[streamManager] Received tool-result without matching tool-call map entry; persisting fallback output",
      {
        messageId: streamInfo.messageId,
        model: streamInfo.model,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        orphanCount,
        trackedToolCallCount,
        isWebSearch: part.toolName === "web_search",
        ...summarizeToolResultForLog(output),
      }
    );

    if (orphanCount === MAX_ORPHAN_TOOL_RESULT_WARNINGS_PER_STREAM) {
      workspaceLog.warn(
        "[streamManager] Suppressing additional orphan tool-result warnings for this stream",
        {
          messageId: streamInfo.messageId,
          model: streamInfo.model,
          suppressedAfter: orphanCount,
        }
      );
    }
  }
}
