import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "events";
import type { StreamMessageOptions } from "@/node/services/aiService";
import type { TurnStreamHandle } from "@/node/services/streamManager";
import type { SendMessageError } from "@/common/types/errors";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { InitStateManager } from "@/node/services/initStateManager";
import type { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { CompactionMonitor } from "./compactionMonitor";
import type { WorkspaceGoalService } from "@/node/services/workspaceGoalService";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type {
  AutoModelRouter,
  AutoModelRouterClassifyInput,
  AutoModelRouterFailure,
} from "@/node/services/autoModelRouter";
import type {
  AutoModelRoutingDecision,
  AutoModelRoutingEscalation,
  AutoModelRoutingRecord,
  AutoModelRoutingTier,
} from "@/common/types/autoModelRouting";
import { EXPERIMENT_IDS, type ExperimentId } from "@/common/constants/experiments";
import { DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL } from "@/constants/autoModelRouting";
import {
  createMuxMessage,
  type CompactionFollowUpRequest,
  type MuxMessageMetadata,
} from "@/common/types/message";
import type { LiveTurnRouting } from "./thinkingOverride";
import type { AgentSessionAIService } from "./agentSession";
import { formatSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import { Err, Ok, type Result } from "@/common/types/result";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import { getTotalCost } from "@/common/utils/tokens/usageAggregator";
import { createTestHistoryService } from "./testHistoryService";
import {
  createAgentSessionHarness,
  createFailedTurnHandle,
  createStartedTurnHandle,
  runSessionTerminalPolicy,
  seedAutoCompactionThreshold,
} from "./agentSession.testHarness";
import { waitForCondition } from "./testDispatchHelpers";

const COMPOSER_MODEL = "anthropic:claude-3-5-sonnet-latest";
const HARD_MODEL = "openai:gpt-5.5";

type TierInput = AutoModelRoutingTier;

const TIERS: TierInput[] = [
  { id: "easy", label: "Easy", description: "Trivial", model: "anthropic:claude-3-5-haiku-latest" },
  { id: "hard", label: "Hard", description: "Complex", model: HARD_MODEL, thinkingLevel: "high" },
  { id: "extreme", label: "Extreme", description: "Architecture" },
];

function decision(tierId: string): AutoModelRoutingDecision {
  return {
    tierId,
    confidence: 0.9,
    probabilities: { easy: 0.05, hard: 0.9, extreme: 0.05 },
    evaluationModel: DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL,
  };
}

describe("AgentSession.sendMessage (auto model routing)", () => {
  let historyCleanup: (() => Promise<void>) | undefined;

  async function createHarness(options: {
    experimentEnabled: boolean;
    classify?: (
      input: AutoModelRouterClassifyInput
    ) => Promise<Result<AutoModelRoutingDecision, AutoModelRouterFailure>>;
    tiers?: TierInput[];
    /** Saved evaluation model; absent means the normalized default. */
    evaluationModel?: string;
    /** Models the budgeted-goal pricing gate refuses. */
    unpricedModels?: string[];
    /** Priced cost the workspace ledger reports for the evaluator's usage; absent means unpriced. */
    evaluatorCostUsd?: number;
  }) {
    const { historyService, config, cleanup } = await createTestHistoryService();
    historyCleanup = cleanup;
    // Persist the routing settings the way the Settings UI does.
    await config.updateAutoModelRouting({
      tiers: options.tiers ?? TIERS,
      ...(options.evaluationModel ? { evaluationModel: options.evaluationModel } : {}),
    });
    // Goal service stub: only the pricing gate has behavior; every other method the
    // send path touches is a no-op resolving to undefined (no goal exists here).
    const unpriced = new Set(options.unpricedModels ?? []);
    const recordStreamAccounting = mock((_input: Record<string, unknown>) => Promise.resolve(null));
    const workspaceGoalService =
      options.unpricedModels == null
        ? undefined
        : (new Proxy(
            {
              assertPricedModelForBudgetedGoal: (_workspaceId: string, model: string | undefined) =>
                Promise.resolve(
                  model != null && unpriced.has(model)
                    ? Err({ type: "unknown" as const, raw: "unpriced" })
                    : Ok(undefined)
                ),
              recordStreamAccounting,
            } as Record<PropertyKey, unknown>,
            { get: (target, prop) => target[prop] ?? (() => Promise.resolve(undefined)) }
          ) as unknown as WorkspaceGoalService);

    const streamMessage = mock(
      (opts: StreamMessageOptions): Promise<Result<TurnStreamHandle, SendMessageError>> =>
        Promise.resolve(Ok(createStartedTurnHandle(opts.abortSignal!)))
    );
    // Only what differs from the harness's typed default AI service.
    const aiServiceOverrides = {
      getProvidersConfig: mock(() => ({})),
      // The workspace is not registered in this config, so the real service reports it missing.
      getWorkspaceMetadata: mock((workspaceId: string) =>
        Promise.resolve(Err(`Workspace ${workspaceId} not found`))
      ),
      isExperimentEnabled: mock(
        (id: ExperimentId) => id === EXPERIMENT_IDS.AUTO_MODEL_ROUTING && options.experimentEnabled
      ),
      streamMessage,
    } satisfies Partial<AgentSessionAIService>;
    const classify = mock<NonNullable<typeof options.classify>>(
      options.classify ?? (() => Promise.resolve(Ok(decision("hard"))))
    );
    const recordHeadlessUsage = mock(
      (
        _workspaceId: string,
        modelString: string,
        usage: AutoModelRoutingDecision["usage"],
        _providerMetadata?: Record<string, unknown>,
        _options?: { analyticsSource?: string }
      ) => {
        if (options.evaluatorCostUsd == null || usage == null) return Promise.resolve(undefined);
        const priced = (tokens: number, cost_usd: number) => ({ tokens, cost_usd });
        return Promise.resolve({
          model: modelString,
          usage: {
            input: priced(usage.inputTokens ?? 0, options.evaluatorCostUsd),
            cached: priced(0, 0),
            cacheCreate: priced(0, 0),
            output: priced(usage.outputTokens ?? 0, 0),
            reasoning: priced(0, 0),
          },
        });
      }
    );

    const harness = await createAgentSessionHarness({
      workspaceId: "ws-auto-routing",
      config,
      historyService,
      aiServiceOverrides,
      initStateManager: new EventEmitter() as unknown as InitStateManager,
      backgroundProcessManager: {
        cleanup: mock((_workspaceId: string) => Promise.resolve()),
        getForegroundToolCallIds: mock(() => []),
      } as unknown as BackgroundProcessManager,
      autoModelRouter: { classify } satisfies Pick<AutoModelRouter, "classify">,
      sessionUsageService: { recordHeadlessUsage } as unknown as Pick<
        SessionUsageService,
        "recordHeadlessUsage"
      >,
      workspaceGoalService,
    });
    return {
      session: harness.session,
      config,
      historyService,
      // The harness's AI service is its emitter; merging only unifies the two typed views.
      aiService: Object.assign(harness.aiEmitter, harness.aiService),
      streamMessage,
      classify,
      recordHeadlessUsage,
      recordStreamAccounting,
    };
  }

  afterEach(async () => {
    mock.restore();
    await historyCleanup?.();
  });

  async function persistedUserRow(
    historyService: Awaited<ReturnType<typeof createTestHistoryService>>["historyService"]
  ) {
    const history = await historyService.getHistoryFromLatestBoundary("ws-auto-routing");
    if (!history.success) throw new Error(history.error);
    const row = history.data.find((message) => message.role === "user");
    if (!row) throw new Error("user row missing");
    return row;
  }

  /** The follow-up stored on the persisted compaction-request row. */
  async function persistedCompactionFollowUp(
    historyService: Awaited<ReturnType<typeof createTestHistoryService>>["historyService"]
  ) {
    const history = await historyService.getHistoryFromLatestBoundary("ws-auto-routing");
    if (!history.success) throw new Error(history.error);
    const muxMetadata = history.data.find(
      (message) => message.metadata?.muxMetadata?.type === "compaction-request"
    )?.metadata?.muxMetadata;
    return muxMetadata?.type === "compaction-request"
      ? muxMetadata.parsed.followUpContent
      : undefined;
  }

  /** Settles the active turn the way the engine reports a completed response. */
  function endTurn(
    harness: Pick<Awaited<ReturnType<typeof createHarness>>, "session" | "aiService">,
    model: string,
    usage: { inputTokens: number; outputTokens: number; totalTokens: number },
    text?: string
  ) {
    return runSessionTerminalPolicy(harness.session, harness.aiService, {
      type: "stream-end",
      workspaceId: "ws-auto-routing",
      messageId: "test-assistant",
      parts: text == null ? [] : [{ type: "text", text }],
      metadata: { model, agentId: "exec", finishReason: "stop", usage },
    });
  }

  /** Context usage far past any catalogued window, so the real threshold check forces compaction. */
  const OVERFLOWING_USAGE = { inputTokens: 10_000_000, outputTokens: 1, totalTokens: 10_000_001 };

  /**
   * Make the next send hit the on-send compaction threshold: the session seeds its context
   * usage from the last assistant row in history before the pressure check.
   */
  async function seedContextPressure(
    historyService: Awaited<ReturnType<typeof createTestHistoryService>>["historyService"]
  ) {
    const prior = createMuxMessage("prior-assistant", "assistant", "earlier answer", {
      timestamp: Date.now() - 5_000,
      model: COMPOSER_MODEL,
      contextUsage: OVERFLOWING_USAGE,
    });
    expect((await historyService.appendToHistory("ws-auto-routing", prior)).success).toBe(true);
  }

  const UNSUPPORTED_IMAGE = {
    type: "file" as const,
    url: "data:image/png;base64,iVBORw0KGgo=",
    mediaType: "image/png",
  };
  /** Tiers whose hard model is catalogued without vision or PDF support. */
  const TIERS_WITH_GROK = TIERS.map((tier) =>
    tier.id === "hard" ? { ...tier, model: "xai:grok-3" } : tier
  );

  it("runs the turn on the chosen tier's model and strips the flag from the retry snapshot", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });

    const result = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "medium",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0]).toMatchObject({
      prompt: "Refactor the scheduler",
      tiers: TIERS,
      evaluationModel: DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL,
    });
    expect(streamMessage).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(HARD_MODEL);
    // Only the model dimension was Auto: the tier's "high" stays out of it.
    expect(streamOptions?.thinkingLevel).toBe("medium");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      tierLabel: "Hard",
      model: HARD_MODEL,
      requestedFallbackModel: COMPOSER_MODEL,
      confidence: 0.9,
    });
    expect(streamOptions?.autoModelRouting).not.toHaveProperty("thinkingLevel");

    const row = await persistedUserRow(historyService);
    const retry = row.metadata?.retrySendOptions as Record<string, unknown> | undefined;
    expect(retry?.model).toBe(HARD_MODEL);
    expect(retry?.thinkingLevel).toBe("medium");
    expect(retry).not.toHaveProperty("autoModelRouting");
    expect(retry).not.toHaveProperty("autoThinkingLevel");
    expect(retry).not.toHaveProperty("autoModelRoutingRecord");
  });

  it("applies both the tier's model and thinking level when both composer dimensions are Auto", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      evaluationModel: "openai:gpt-5-nano",
    });

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    // The saved evaluation model reaches the evaluator unchanged.
    expect(classify.mock.calls[0]?.[0]?.evaluationModel).toBe("openai:gpt-5-nano");
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(HARD_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("high");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: HARD_MODEL,
      thinkingLevel: "high",
    });
  });

  it("keeps the composer model when the classifier fails and records the reason", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Err({ reason: "Classifier returned HTTP 429" })),
    });

    const result = await session.sendMessage("hello", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("low");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
      reason: "Classifier returned HTTP 429",
    });
  });

  it("keeps the composer model when the chosen tier has no mapped model", async () => {
    const { session, streamMessage } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("extreme"))),
    });

    await session.sendMessage("design it", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "unmapped-tier",
      tierId: "extreme",
      model: COMPOSER_MODEL,
    });
  });

  it("never calls the classifier when the experiment is disabled", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: false,
    });

    await session.sendMessage("hello", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toBeUndefined();
  });

  it("never classifies synthetic or agent-initiated turns that carry the flag", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });

    await session.sendMessage(
      "continue",
      { model: COMPOSER_MODEL, agentId: "exec", autoModelRouting: true },
      { synthetic: true, agentInitiated: true }
    );
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toBeUndefined();
  });

  it("skips the classifier entirely when no tier has a model mapped", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS.map(({ model: _model, thinkingLevel: _level, ...tier }) => tier),
    });

    await session.sendMessage("hello", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    expect(streamMessage.mock.calls[0]?.[0]?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
    });
  });

  it("thinking-only Auto applies the tier's thinking level and keeps the composer model", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("hard"))),
    });

    await session.sendMessage("design it", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    // The hard tier maps a model too, but the composer kept its model concrete.
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("high");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: COMPOSER_MODEL,
      thinkingLevel: "high",
    });
  });

  it("thinking-only Auto skips the evaluator when no tier has a thinking level mapped", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS.map(({ thinkingLevel: _level, ...tier }) => tier),
    });

    await session.sendMessage("hello", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("low");
    expect(streamOptions?.autoModelRouting).toMatchObject({ status: "fallback" });
  });

  it("thinking-only Auto treats a tier without a thinking level as unmapped", async () => {
    const { session, streamMessage } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("easy"))),
    });

    await session.sendMessage("rename it", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    const streamOptions = streamMessage.mock.calls[0]?.[0];
    // The easy tier maps a model but no thinking level; model Auto was off.
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("low");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "unmapped-tier",
      tierId: "easy",
    });
  });

  it("skips the classifier for an attachment-only send and keeps the composer model", async () => {
    const { session, streamMessage, classify } = await createHarness({ experimentEnabled: true });

    const result = await session.sendMessage("", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
      fileParts: [{ url: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" }],
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
      reason: "Attachment-only send has no prompt text to classify",
    });
  });

  it("falls back when a PDF attachment cannot be sent to the chosen tier's model", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      // xai:grok-3 is catalogued without PDF support; the composer model has no catalog entry.
      tiers: TIERS_WITH_GROK,
    });

    const result = await session.sendMessage("Summarize this", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
      fileParts: [
        { url: "data:application/pdf;base64,JVBERi0xLjQK", mediaType: "application/pdf" },
      ],
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      model: COMPOSER_MODEL,
      reason: "Model xai:grok-3 does not support PDF input.",
    });
  });

  it("falls back when an image cannot be sent to the chosen tier's model", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      // xai:grok-3 is catalogued without vision; the composer model has no catalog entry.
      tiers: TIERS_WITH_GROK,
    });

    const result = await session.sendMessage("What is in this screenshot?", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
      fileParts: [{ url: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" }],
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      model: COMPOSER_MODEL,
      reason: "Model xai:grok-3 does not support image input.",
    });
  });

  it("falls back when a PDF earlier in the conversation cannot be sent to the chosen tier's model", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS_WITH_GROK,
    });
    const earlier = createMuxMessage("earlier-pdf", "user", "Read this", undefined, [
      {
        type: "file",
        url: "data:application/pdf;base64,JVBERi0xLjQK",
        mediaType: "application/pdf",
      },
    ]);
    expect((await historyService.appendToHistory("ws-auto-routing", earlier)).success).toBe(true);

    // Text-only turn, but the request still carries the earlier PDF.
    await session.sendMessage("Now summarize it", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      reason: "Model xai:grok-3 does not support PDF input.",
    });
  });

  it("ignores attachments on display-only rows the provider request never carries", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS_WITH_GROK,
    });
    // Rejected by the context-budget gate: kept in history for the UI, excluded from requests.
    const rejected = createMuxMessage(
      "rejected-image",
      "user",
      "Look at this",
      { timestamp: Date.now() - 1_000, contextBudgetRejected: true },
      [UNSUPPORTED_IMAGE]
    );
    expect((await historyService.appendToHistory("ws-auto-routing", rejected)).success).toBe(true);
    // Damaged review records remain hidden even if they carry an extra file part.
    const hiddenReview = createMuxMessage(
      "review-image",
      "user",
      "hidden plan snapshot",
      {
        synthetic: true,
        muxMetadata: { type: "plan-review", kind: "snapshot", recordId: "review-image" },
      },
      [UNSUPPORTED_IMAGE]
    );
    expect((await historyService.appendToHistory("ws-auto-routing", hiddenReview)).success).toBe(
      true
    );

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe("xai:grok-3");
    expect(streamOptions?.autoModelRouting?.status).toBe("routed");
  });

  it("never sends prompts from before the latest context boundary to the classifier", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    const workspaceId = "ws-auto-routing";
    expect(
      (
        await historyService.appendToHistory(
          workspaceId,
          createMuxMessage("user-before-boundary", "user", "pre-boundary secret prompt", {
            timestamp: Date.now() - 4_000,
          })
        )
      ).success
    ).toBe(true);
    expect(
      (
        await historyService.appendToHistory(
          workspaceId,
          createMuxMessage("assistant-boundary", "assistant", "compacted summary", {
            timestamp: Date.now() - 2_000,
            compacted: "user",
            compactionBoundary: true,
            compactionEpoch: 1,
          })
        )
      ).success
    ).toBe(true);

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0]?.recentUserMessages ?? []).not.toContain(
      "pre-boundary secret prompt"
    );
  });

  it("treats a corrupted persisted routing record as absent on resume", async () => {
    const { session, historyService, streamMessage } = await createHarness({
      experimentEnabled: true,
    });
    const row = createMuxMessage("user-corrupt-record", "user", "Refactor the scheduler", {
      timestamp: Date.now() - 1_000,
    });
    // Every field is a string, so a model-only guard would accept it; the status is bogus.
    (row.metadata as Record<string, unknown>).autoModelRouting = {
      requestedFallbackModel: COMPOSER_MODEL,
      model: HARD_MODEL,
      status: "bogus",
    };
    expect((await historyService.appendToHistory("ws-auto-routing", row)).success).toBe(true);

    const result = await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[0]?.[0];
    expect(resumeOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(resumeOptions?.autoModelRouting).toBeUndefined();
  });

  it("treats a persisted routing record with a malformed model as absent on resume", async () => {
    const { session, historyService, streamMessage } = await createHarness({
      experimentEnabled: true,
    });
    const row = createMuxMessage("user-malformed-model", "user", "Refactor the scheduler", {
      timestamp: Date.now() - 1_000,
    });
    // Every field is well-typed, but the routed model lost its provider prefix; under model
    // Auto a resume would otherwise continue on it and fail at request preparation.
    (row.metadata as Record<string, unknown>).autoModelRouting = {
      requestedFallbackModel: COMPOSER_MODEL,
      tierId: "hard",
      model: "gpt-5.5",
      status: "routed",
    };
    expect((await historyService.appendToHistory("ws-auto-routing", row)).success).toBe(true);

    const result = await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[0]?.[0];
    expect(resumeOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(resumeOptions?.autoModelRouting).toBeUndefined();
  });

  it("a manual resume under thinking Auto continues on the routed thinking level and keeps the record", async () => {
    const { session, streamMessage, classify } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    const resumed = await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    expect(resumed).toEqual(Ok({ started: true }));
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(resumeOptions?.thinkingLevel).toBe("high");
    expect(resumeOptions?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      thinkingLevel: "high",
    });
  });

  it("carries the routing record on the on-send compaction follow-up instead of reclassifying", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    await seedContextPressure(historyService);

    const result = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const followUp = await persistedCompactionFollowUp(historyService);
    expect(followUp?.model).toBe(HARD_MODEL);
    expect(followUp?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: HARD_MODEL,
    });
  });

  it("keeps the routed model on the on-send follow-up when only pre-compaction attachments block it", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS_WITH_GROK,
    });
    // The compaction turn falls back to the composer model, whose window the model catalog
    // does not know, so no real usage can cross its threshold: force the decision instead.
    spyOn(CompactionMonitor.prototype, "checkBeforeSend").mockReturnValue({
      shouldShowWarning: true,
      shouldForceCompact: true,
      usagePercentage: 99,
      thresholdPercentage: 85,
      contextTokens: 198_000,
      maxTokens: 200_000,
    });
    const earlier = createMuxMessage("earlier-image", "user", "Look at this", undefined, [
      UNSUPPORTED_IMAGE,
    ]);
    expect((await historyService.appendToHistory("ws-auto-routing", earlier)).success).toBe(true);

    const result = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    // The compaction turn still has the image in context, so it must not inherit the tier model.
    expect(streamMessage.mock.calls[0]?.[0]?.modelString).not.toBe("xai:grok-3");
    // The follow-up runs after the boundary folds the image away: it carries the routed decision.
    const followUp = await persistedCompactionFollowUp(historyService);
    expect(followUp?.model).toBe("xai:grok-3");
    expect(followUp?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: "xai:grok-3",
    });
  });

  it("re-gates a dispatched compaction follow-up against attachments that survived the boundary", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });
    const summary = createMuxMessage("summary", "assistant", "compacted summary", {
      timestamp: Date.now() - 2_000,
      compactionBoundary: true,
      compacted: "user",
      muxMetadata: {
        type: "compaction-summary",
        pendingFollowUp: {
          text: "Now describe the screenshot",
          model: "xai:grok-3",
          agentId: "exec",
          autoModelRouting: {
            requestedFallbackModel: COMPOSER_MODEL,
            model: "xai:grok-3",
            status: "routed",
            tierId: "hard",
            tierLabel: "Hard",
          },
        },
      },
    });
    // A keep-recent tail copy carried the screenshot past the boundary.
    const tailCopy = createMuxMessage(
      "tail-image",
      "user",
      "Look at this",
      { timestamp: Date.now() - 1_000, rlmPreservedTailCopy: true },
      [UNSUPPORTED_IMAGE]
    );
    expect((await historyService.appendToHistory("ws-auto-routing", summary)).success).toBe(true);
    expect((await historyService.appendToHistory("ws-auto-routing", tailCopy)).success).toBe(true);

    expect(await session.dispatchPendingCompactionFollowUpIfNeeded()).toBe(true);
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const options = streamMessage.mock.calls[0]?.[0];
    expect(options?.modelString).toBe(COMPOSER_MODEL);
    expect(options?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      model: COMPOSER_MODEL,
      reason: "Model xai:grok-3 does not support image input.",
    });
  });

  it.each([
    {
      name: "keeps the routed tier model",
      prepared: (record: AutoModelRoutingRecord): AutoModelRoutingRecord => record,
      streamedModel: HARD_MODEL,
      status: "routed",
    },
    {
      name: "adopts the composer model the request builder fell back to",
      prepared: (record: AutoModelRoutingRecord): AutoModelRoutingRecord => ({
        ...record,
        model: COMPOSER_MODEL,
        status: "fallback",
        reason: "Provider is disabled.",
      }),
      streamedModel: COMPOSER_MODEL,
      status: "fallback",
    },
  ])(
    "mid-stream compaction $name for live usage and its Continue follow-up",
    async ({ prepared, streamedModel, status }) => {
      const { session, aiService, streamMessage } = await createHarness({
        experimentEnabled: true,
      });
      const usage = { inputTokens: 4_000, outputTokens: 1, totalTokens: 4_001 };
      let streamCalls = 0;
      streamMessage.mockImplementation((opts: StreamMessageOptions) => {
        streamCalls += 1;
        if (streamCalls === 1) {
          // stream-start reports the request preparation actually assembled: the routed tier
          // model may have been swapped for the composer's there (TurnRequestBuilder).
          const record = prepared(opts.autoModelRouting!);
          aiService.emit("stream-start", {
            type: "stream-start",
            workspaceId: "ws-auto-routing",
            messageId: "assistant-routed",
            model: record.model,
            historySequence: 1,
            startTime: Date.now(),
            autoModelRouting: record,
          });
          aiService.emit("usage-delta", {
            type: "usage-delta",
            workspaceId: "ws-auto-routing",
            messageId: "assistant-routed",
            usage,
            cumulativeUsage: usage,
          });
        }
        // The mocked stop never aborts the request signal; let session shutdown retire the handle.
        return Promise.resolve(Ok(createStartedTurnHandle(session.closingSignal)));
      });
      aiService.stopStream = mock((workspaceId: string) => {
        void runSessionTerminalPolicy(session, aiService, {
          type: "stream-abort",
          workspaceId,
          messageId: "assistant-routed",
          abortReason: "system",
        });
        return Promise.resolve(Ok(undefined));
      });

      // Forced: the fallback composer model has no catalogued window. The spy records the
      // model each check priced.
      let midStreamChecks = 0;
      const checkMidStream = spyOn(
        CompactionMonitor.prototype,
        "checkMidStream"
      ).mockImplementation(() => {
        midStreamChecks += 1;
        return midStreamChecks === 1;
      });
      const originalSendMessage = session.sendMessage.bind(session);
      let compactionRequest: SendMessageOptions | undefined;
      const sendMessage = spyOn(session, "sendMessage").mockImplementation((...args) => {
        // Send options carry muxMetadata as a black box; the session stamps a typed payload.
        const muxMetadata = args[1]?.muxMetadata as MuxMessageMetadata | undefined;
        if (muxMetadata?.type !== "compaction-request") return originalSendMessage(...args);
        // Capture the compaction request instead of running it; the follow-up it carries is
        // what the resumed turn would dispatch.
        compactionRequest ??= args[1];
        return Promise.resolve(Err({ type: "unknown", raw: "captured" }));
      });

      let streamErrored = false;
      session.onChatEvent(({ message }) => {
        if (message.type === "stream-error") streamErrored = true;
      });

      const result = await sendMessage("Refactor the scheduler", {
        model: COMPOSER_MODEL,
        agentId: "exec",
        autoModelRouting: true,
      });
      expect(result.success).toBe(true);
      // The captured compaction request fails, which surfaces as the turn's stream error.
      const deadline = Date.now() + 2_000;
      while (!streamErrored && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // The threshold check prices the model that streams, not the pre-stream decision.
      expect(checkMidStream.mock.calls[0]?.[0]).toMatchObject({ model: streamedModel });
      const muxMetadata = compactionRequest?.muxMetadata as MuxMessageMetadata | undefined;
      const followUp =
        muxMetadata?.type === "compaction-request" ? muxMetadata.parsed.followUpContent : undefined;
      expect(followUp?.model).toBe(streamedModel);
      expect(followUp?.autoModelRouting).toMatchObject({
        status,
        tierId: "hard",
        model: streamedModel,
      });
      await session.dispose();
    }
  );

  const RAISE: AutoModelRoutingEscalation = {
    step: 4,
    from: "high",
    to: "xhigh",
    reason: "3 consecutive steps with only failing tool calls",
  };
  it("a live routing change lands on the send options the automatic recoveries replay", async () => {
    const { session, aiService, streamMessage } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("hard"))),
    });
    streamMessage.mockImplementation((opts: StreamMessageOptions) => {
      aiService.emit("stream-start", {
        type: "stream-start",
        workspaceId: "ws-auto-routing",
        messageId: "assistant-routed",
        model: opts.modelString,
        historySequence: 1,
        startTime: Date.now(),
        autoModelRouting: opts.autoModelRouting,
      });
      if (opts.autoModelRouting == null) throw new Error("Expected a routed request");
      // A refusal fallback that also clamped Auto's level, then a raise on the fallback.
      opts.activeTurnThinkingOverride?.onLiveRoutingChanged?.({
        model: "openai:gpt-4.1",
        thinkingLevel: "xhigh",
        autoModelRouting: {
          ...opts.autoModelRouting,
          model: "openai:gpt-4.1",
          thinkingLevel: "medium",
          escalations: [RAISE],
        },
      });
      return Promise.resolve(Ok(createStartedTurnHandle(session.closingSignal)));
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });

    // The context-window rollover and the compaction retry rebuild the request from these
    // options (streamWithHistory republishes options.autoModelRoutingRecord), so a stale
    // record here would resume the recovered turn under the pre-change provenance.
    const internals = session as unknown as {
      activeStreamContext?: {
        modelString: string;
        options?: { model: string; thinkingLevel?: string; autoModelRoutingRecord?: unknown };
      };
    };
    expect(internals.activeStreamContext?.modelString).toBe("openai:gpt-4.1");
    expect(internals.activeStreamContext?.options).toMatchObject({
      model: "openai:gpt-4.1",
      thinkingLevel: "xhigh",
      autoModelRoutingRecord: {
        tierId: "hard",
        model: "openai:gpt-4.1",
        thinkingLevel: "medium",
        escalations: [RAISE],
      },
    });
  });

  const FALLBACK_MODEL = "openai:gpt-4.1";
  // StreamManager reports each of these through the turn's override holder; the compaction
  // follow-up must be built from what the stream ran on afterwards.
  it.each([
    {
      change: "an Auto raise",
      live: (record: AutoModelRoutingRecord, model: string): LiveTurnRouting => ({
        model,
        thinkingLevel: "xhigh",
        autoModelRouting: { ...record, escalations: [RAISE] },
      }),
      expectFollowUp: (followUp: CompactionFollowUpRequest) => {
        expect(followUp.model).toBe(HARD_MODEL);
        expect(followUp.thinkingLevel).toBe("xhigh");
        expect(followUp.autoModelRouting).toMatchObject({ tierId: "hard", escalations: [RAISE] });
      },
    },
    {
      change: "a slider move that withdrew Auto's thinking claim",
      live: (record: AutoModelRoutingRecord, model: string): LiveTurnRouting => {
        const { thinkingLevel: _level, ...withoutClaim } = record;
        return { model, thinkingLevel: "max", autoModelRouting: withoutClaim };
      },
      expectFollowUp: (followUp: CompactionFollowUpRequest) => {
        expect(followUp.thinkingLevel).toBe("max");
        expect(followUp.autoModelRouting).toMatchObject({ tierId: "hard" });
        expect(followUp.autoModelRouting).not.toHaveProperty("thinkingLevel");
      },
    },
    {
      change: "a refusal fallback to a configured model",
      live: (record: AutoModelRoutingRecord): LiveTurnRouting => ({
        model: FALLBACK_MODEL,
        thinkingLevel: "medium",
        autoModelRouting: { ...record, model: FALLBACK_MODEL, thinkingLevel: "medium" },
      }),
      expectFollowUp: (followUp: CompactionFollowUpRequest) => {
        expect(followUp.model).toBe(FALLBACK_MODEL);
        expect(followUp.thinkingLevel).toBe("medium");
        expect(followUp.autoModelRouting).toMatchObject({
          tierId: "hard",
          model: FALLBACK_MODEL,
          thinkingLevel: "medium",
        });
      },
    },
  ])(
    "a mid-stream compaction after $change resumes on what the stream ran on",
    async (testCase) => {
      const { session, aiService, streamMessage } = await createHarness({
        experimentEnabled: true,
        classify: () => Promise.resolve(Ok(decision("hard"))),
      });
      const usage = OVERFLOWING_USAGE;
      let streamCalls = 0;
      streamMessage.mockImplementation((opts: StreamMessageOptions) => {
        streamCalls += 1;
        if (streamCalls === 1) {
          aiService.emit("stream-start", {
            type: "stream-start",
            workspaceId: "ws-auto-routing",
            messageId: "assistant-routed",
            model: opts.modelString,
            historySequence: 1,
            startTime: Date.now(),
            autoModelRouting: opts.autoModelRouting,
          });
          if (opts.autoModelRouting == null) throw new Error("Expected a routed request");
          opts.activeTurnThinkingOverride?.onLiveRoutingChanged?.(
            testCase.live(opts.autoModelRouting, opts.modelString)
          );
          aiService.emit("usage-delta", {
            type: "usage-delta",
            workspaceId: "ws-auto-routing",
            messageId: "assistant-routed",
            usage,
            cumulativeUsage: usage,
          });
        }
        return Promise.resolve(Ok(createStartedTurnHandle(session.closingSignal)));
      });
      aiService.stopStream = mock((workspaceId: string) => {
        void runSessionTerminalPolicy(session, aiService, {
          type: "stream-abort",
          workspaceId,
          messageId: "assistant-routed",
          abortReason: "system",
        });
        return Promise.resolve(Ok(undefined));
      });

      const originalSendMessage = session.sendMessage.bind(session);
      let compactionRequest: SendMessageOptions | undefined;
      const sendMessage = spyOn(session, "sendMessage").mockImplementation((...args) => {
        const muxMetadata = args[1]?.muxMetadata as MuxMessageMetadata | undefined;
        if (muxMetadata?.type !== "compaction-request") return originalSendMessage(...args);
        compactionRequest ??= args[1];
        return Promise.resolve(Err({ type: "unknown", raw: "captured" }));
      });
      let streamErrored = false;
      session.onChatEvent(({ message }) => {
        if (message.type === "stream-error") streamErrored = true;
      });

      const result = await sendMessage("design it", {
        model: COMPOSER_MODEL,
        agentId: "exec",
        thinkingLevel: "low",
        autoModelRouting: true,
        autoThinkingLevel: true,
      });
      expect(result.success).toBe(true);
      const deadline = Date.now() + 2_000;
      while (!streamErrored && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const muxMetadata = compactionRequest?.muxMetadata as MuxMessageMetadata | undefined;
      const followUp =
        muxMetadata?.type === "compaction-request" ? muxMetadata.parsed.followUpContent : undefined;
      if (followUp == null) throw new Error("Expected a captured compaction follow-up");
      testCase.expectFollowUp(followUp);
      await session.dispose();
    }
  );

  it("falls back when a budgeted goal cannot price the chosen tier's model", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
      unpricedModels: [HARD_MODEL],
    });

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("low");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      model: COMPOSER_MODEL,
    });
    expect(streamOptions?.autoModelRouting).not.toHaveProperty("thinkingLevel");
  });

  it("a pricing fallback reverts only the model and keeps the tier's thinking level", async () => {
    const { session, streamMessage } = await createHarness({
      experimentEnabled: true,
      unpricedModels: [HARD_MODEL],
    });

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(streamOptions?.thinkingLevel).toBe("high");
    expect(streamOptions?.autoModelRouting).toMatchObject({
      status: "fallback",
      tierId: "hard",
      model: COMPOSER_MODEL,
      thinkingLevel: "high",
    });
  });

  it("a manual resume under Auto continues on the routed model and keeps the record", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "medium",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    // The renderer resumes with the composer's current options; Auto is still selected.
    const resumed = await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "medium",
      autoModelRouting: true,
    });
    expect(resumed).toEqual(Ok({ started: true }));
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(streamMessage).toHaveBeenCalledTimes(2);
    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(HARD_MODEL);
    expect(resumeOptions?.thinkingLevel).toBe("medium");
    expect(resumeOptions?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
  });

  it("a resume under Auto ignores a completed subagent report row appended after the turn", async () => {
    const { session, historyService, streamMessage } = await createHarness({
      experimentEnabled: true,
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();
    const report = createMuxMessage(
      "subagent-report",
      "user",
      formatSubagentReportEnvelope({
        taskId: "task-1",
        agentType: "explore",
        status: "completed",
        title: "Findings",
        reportMarkdown: "done",
      }),
      { timestamp: Date.now(), synthetic: true, uiVisible: true }
    );
    expect((await historyService.appendToHistory("ws-auto-routing", report)).success).toBe(true);
    expect(streamMessage).toHaveBeenCalledTimes(1);

    // The resume request is the routed turn (report rows are not retry targets), so the
    // routing lookup must skip the report row the same way.
    // A manual resumeStream refuses a report-row tail before streaming, so call the lookup directly.
    const internals = session as unknown as {
      applyAutoRoutedResume(options: {
        model: string;
        agentId: string;
        autoModelRouting?: boolean;
      }): Promise<{ model: string; autoModelRoutingRecord?: { status: string; tierId?: string } }>;
    };
    const resumeOptions = await internals.applyAutoRoutedResume({
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(resumeOptions.model).toBe(HARD_MODEL);
    expect(resumeOptions.autoModelRoutingRecord).toMatchObject({
      status: "routed",
      tierId: "hard",
    });
  });

  it("a resume under Auto finds the routed turn behind more than twenty non-retry rows", async () => {
    const { session, historyService, streamMessage } = await createHarness({
      experimentEnabled: true,
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();
    for (let index = 0; index < 25; index += 1) {
      const report = createMuxMessage(
        `subagent-report-${index}`,
        "user",
        formatSubagentReportEnvelope({
          taskId: `task-${index}`,
          agentType: "explore",
          status: "completed",
          title: "Findings",
          reportMarkdown: "done",
        }),
        { timestamp: Date.now(), synthetic: true, uiVisible: true }
      );
      expect((await historyService.appendToHistory("ws-auto-routing", report)).success).toBe(true);
    }
    expect(streamMessage).toHaveBeenCalledTimes(1);

    // A manual resumeStream refuses a report-row tail before streaming, so call the lookup directly.
    const internals = session as unknown as {
      applyAutoRoutedResume(options: {
        model: string;
        agentId: string;
        autoModelRouting?: boolean;
      }): Promise<{ model: string; autoModelRoutingRecord?: { status: string; tierId?: string } }>;
    };
    const resumeOptions = await internals.applyAutoRoutedResume({
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(resumeOptions.model).toBe(HARD_MODEL);
    expect(resumeOptions.autoModelRoutingRecord).toMatchObject({
      status: "routed",
      tierId: "hard",
    });
  });

  it("bills the evaluator's usage to the workspace even when the verdict falls back", async () => {
    const usage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const providerMetadata = { openai: { cachedPromptTokens: 0 } };
    const { session, recordHeadlessUsage } = await createHarness({
      experimentEnabled: true,
      evaluationModel: "openai:gpt-5-nano",
      // "extreme" maps nothing, so the turn falls back after paying for the verdict.
      classify: () =>
        Promise.resolve(
          Ok({
            ...decision("extreme"),
            evaluationModel: "openai:gpt-5-nano",
            usage,
            providerMetadata,
          })
        ),
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(recordHeadlessUsage).toHaveBeenCalledTimes(1);
    expect(recordHeadlessUsage).toHaveBeenCalledWith(
      "ws-auto-routing",
      "openai:gpt-5-nano",
      usage,
      providerMetadata,
      { analyticsSource: "auto_model_routing" }
    );
  });

  it("bills and goal-charges a rejected verdict the provider already billed (#4774)", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const providerMetadata = { openai: { reasoningTokens: 2 } };
    const harness = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () =>
        Promise.resolve(
          Err({
            reason: "Evaluation failed (AI_InvalidResponseDataError)",
            usage: evaluatorUsage,
            providerMetadata,
          })
        ),
    });
    const { session, streamMessage, recordHeadlessUsage, recordStreamAccounting } = harness;
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(recordHeadlessUsage).toHaveBeenCalledWith(
      "ws-auto-routing",
      DEFAULT_AUTO_MODEL_ROUTING_EVALUATION_MODEL,
      evaluatorUsage,
      providerMetadata,
      { analyticsSource: "auto_model_routing" }
    );
    expect(streamMessage.mock.calls[0]?.[0]?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
      reason: "Evaluation failed (AI_InvalidResponseDataError)",
    });

    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    await endTurn(harness, COMPOSER_MODEL, usage);
    const responseCost = getTotalCost(createDisplayUsage(usage, COMPOSER_MODEL)) ?? 0;
    expect(recordStreamAccounting).toHaveBeenCalledTimes(1);
    expect((recordStreamAccounting.mock.calls[0]?.[0] as { costUsd: number }).costUsd).toBeCloseTo(
      responseCost + 0.0042,
      10
    );
  });

  it("charges the evaluator's priced spend with the routed turn's own stream accounting", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const { session, aiService, streamMessage, recordStreamAccounting } = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () => Promise.resolve(Ok({ ...decision("hard"), usage: evaluatorUsage })),
    });
    streamMessage.mockImplementation((opts: StreamMessageOptions) => {
      aiService.emit("stream-start", {
        type: "stream-start",
        workspaceId: "ws-auto-routing",
        messageId: "assistant-routed",
        model: opts.modelString,
        historySequence: 1,
        startTime: Date.now(),
        autoModelRouting: opts.autoModelRouting,
      });
      return Promise.resolve(
        Ok(createStartedTurnHandle(session.closingSignal, "assistant-routed"))
      );
    });
    const result = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    expect(streamMessage).toHaveBeenCalledTimes(1);
    // Charged by itself, the evaluator could tip the goal into budget_limited before the
    // response streams, and a user-origin stream on a non-active goal is not charged at all.
    expect(recordStreamAccounting).not.toHaveBeenCalled();

    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    await runSessionTerminalPolicy(session, aiService, {
      type: "stream-end",
      workspaceId: "ws-auto-routing",
      messageId: "assistant-routed",
      parts: [{ type: "text", text: "done" }],
      metadata: { model: HARD_MODEL, agentId: "exec", finishReason: "stop", usage },
    });
    const responseCost = getTotalCost(createDisplayUsage(usage, HARD_MODEL)) ?? 0;
    expect(responseCost).toBeGreaterThan(0);
    expect(recordStreamAccounting).toHaveBeenCalledTimes(1);
    const accounted = recordStreamAccounting.mock.calls[0]?.[0] as { costUsd: number };
    expect(accounted).toMatchObject({
      workspaceId: "ws-auto-routing",
      streamOriginKind: "user",
      isCompaction: false,
    });
    expect(accounted.costUsd).toBeCloseTo(responseCost + 0.0042, 10);
  });

  it("a send that never streams charges the evaluator by itself instead of the next turn", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const harness = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () => Promise.resolve(Ok({ ...decision("hard"), usage: evaluatorUsage })),
    });
    const { session, streamMessage, recordStreamAccounting } = harness;
    // Request preparation fails after classification: neither the tier model nor the
    // composer's fallback could be built.
    streamMessage.mockImplementation(() =>
      Promise.resolve(Err({ type: "unknown" as const, raw: "no provider can serve this model" }))
    );
    const failed = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(failed.success).toBe(false);
    await session.waitForIdle();
    expect(recordStreamAccounting).toHaveBeenCalledTimes(1);
    expect(recordStreamAccounting.mock.calls[0]?.[0]).toEqual({
      workspaceId: "ws-auto-routing",
      costUsd: 0.0042,
      streamOriginKind: "user",
    });

    // The next send classifies again and owes only its own evaluator spend.
    streamMessage.mockImplementation((opts: StreamMessageOptions) =>
      Promise.resolve(Ok(createStartedTurnHandle(opts.abortSignal!)))
    );
    await session.sendMessage("And the retry queue", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    await endTurn(harness, HARD_MODEL, usage);
    expect(recordStreamAccounting).toHaveBeenCalledTimes(2);
    const hardCost = getTotalCost(createDisplayUsage(usage, HARD_MODEL)) ?? 0;
    expect((recordStreamAccounting.mock.calls[1]?.[0] as { costUsd: number }).costUsd).toBeCloseTo(
      hardCost + 0.0042,
      10
    );
  });

  it("a compaction the user stops settles the evaluator spend it carried for its follow-up", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const harness = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () => Promise.resolve(Ok({ ...decision("hard"), usage: evaluatorUsage })),
    });
    const { session, config, historyService, aiService, streamMessage, recordStreamAccounting } =
      harness;
    // The delivered stream is an on-send compaction; the send behind its boundary is deferred.
    await seedContextPressure(historyService);
    streamMessage.mockImplementation((opts: StreamMessageOptions) => {
      aiService.emit("stream-start", {
        type: "stream-start",
        workspaceId: "ws-auto-routing",
        messageId: "assistant-compaction",
        model: opts.modelString,
        historySequence: 1,
        startTime: Date.now(),
      });
      return Promise.resolve(
        Ok(createStartedTurnHandle(session.closingSignal, "assistant-compaction"))
      );
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(recordStreamAccounting).not.toHaveBeenCalled();

    expect(await persistedCompactionFollowUp(historyService)).toBeDefined();
    // The user stops the compaction before the deferred send behind its boundary is
    // dispatched, and the queue holding that send is cleared.
    await runSessionTerminalPolicy(session, aiService, {
      type: "stream-abort",
      workspaceId: "ws-auto-routing",
      messageId: "assistant-compaction",
      abortReason: "user",
    });
    expect(recordStreamAccounting.mock.calls.map((call) => call[0])).toContainEqual({
      workspaceId: "ws-auto-routing",
      costUsd: 0.0042,
      streamOriginKind: "user",
    });

    // Nothing is left over for the next unrelated turn.
    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    const callsBefore = recordStreamAccounting.mock.calls.length;
    // Turn auto-compaction off so the seeded pressure does not compact the unrelated turn too.
    await seedAutoCompactionThreshold(config, HARD_MODEL, 100);
    await session.sendMessage("Unrelated question", { model: HARD_MODEL, agentId: "exec" });
    await endTurn(harness, HARD_MODEL, usage);
    const hardCost = getTotalCost(createDisplayUsage(usage, HARD_MODEL)) ?? 0;
    expect(recordStreamAccounting.mock.calls[callsBefore]?.[0]).toMatchObject({
      isCompaction: false,
      streamOriginKind: "user",
    });
    expect(
      (recordStreamAccounting.mock.calls[callsBefore]?.[0] as { costUsd: number }).costUsd
    ).toBeCloseTo(hardCost, 10);
  });

  it("a routed stream that fails terminally still charges the evaluator's spend", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const harness = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () => Promise.resolve(Ok({ ...decision("hard"), usage: evaluatorUsage })),
    });
    const { session, aiService, streamMessage, recordStreamAccounting } = harness;
    streamMessage.mockImplementationOnce((opts: StreamMessageOptions) => {
      aiService.emit("stream-start", {
        type: "stream-start",
        workspaceId: "ws-auto-routing",
        messageId: "assistant-failed",
        model: opts.modelString,
        historySequence: 1,
        startTime: Date.now(),
        autoModelRouting: opts.autoModelRouting,
      });
      return Promise.resolve(
        Ok(createFailedTurnHandle("assistant-failed", { error: "boom", errorType: "unknown" }))
      );
    });
    let streamErrored = false;
    session.onChatEvent(({ message }) => {
      if (message.type === "stream-error") streamErrored = true;
    });
    const result = await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    expect(result.success).toBe(true);
    await waitForCondition(() => streamErrored, { timeoutMs: 2_000 });

    // The failed response's provisional cost is discarded, but the evaluator was billed.
    expect(recordStreamAccounting.mock.calls.map((call) => call[0])).toEqual([
      { workspaceId: "ws-auto-routing", costUsd: 0.0042, streamOriginKind: "user" },
    ]);

    // Nothing is left over for the next unrelated turn.
    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    await session.sendMessage("Unrelated question", { model: HARD_MODEL, agentId: "exec" });
    await endTurn(harness, HARD_MODEL, usage);
    const hardCost = getTotalCost(createDisplayUsage(usage, HARD_MODEL)) ?? 0;
    expect(recordStreamAccounting.mock.calls[1]?.[0]).toMatchObject({
      isCompaction: false,
      streamOriginKind: "user",
    });
    expect((recordStreamAccounting.mock.calls[1]?.[0] as { costUsd: number }).costUsd).toBeCloseTo(
      hardCost,
      10
    );
  });

  it("a compaction stream leaves the evaluator spend for the turn behind its boundary", async () => {
    const evaluatorUsage = { inputTokens: 40, outputTokens: 3, totalTokens: 43 };
    const harness = await createHarness({
      experimentEnabled: true,
      unpricedModels: [],
      evaluatorCostUsd: 0.0042,
      classify: () => Promise.resolve(Ok({ ...decision("hard"), usage: evaluatorUsage })),
    });
    const { session, historyService, streamMessage, recordStreamAccounting } = harness;
    await seedContextPressure(historyService);
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    const usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    // An on-send compaction streams first; its accounting never charges the goal.
    const compactionModel = streamMessage.mock.calls[0]?.[0]?.modelString;
    if (compactionModel == null) throw new Error("Expected the compaction stream");
    await endTurn(harness, compactionModel, usage, "Summary of the scheduler work so far.");
    // The routed send behind the boundary dispatches next, then an unrelated turn.
    await waitForCondition(() => streamMessage.mock.calls.length === 2, { timeoutMs: 2_000 });
    expect(streamMessage.mock.calls[1]?.[0]?.autoModelRouting).toMatchObject({ tierId: "hard" });
    await endTurn(harness, HARD_MODEL, usage);
    await session.sendMessage("Unrelated question", { model: HARD_MODEL, agentId: "exec" });
    await endTurn(harness, HARD_MODEL, usage);
    const costs = recordStreamAccounting.mock.calls.map(
      (call) => (call[0] as { costUsd: number }).costUsd
    );
    const compactionCost = getTotalCost(createDisplayUsage(usage, compactionModel)) ?? 0;
    const hardCost = getTotalCost(createDisplayUsage(usage, HARD_MODEL)) ?? 0;
    expect(recordStreamAccounting.mock.calls.map((call) => call[0])).toMatchObject([
      { isCompaction: true },
      { isCompaction: false },
      { isCompaction: false },
    ]);
    expect(costs).toHaveLength(3);
    expect(costs[0]).toBeCloseTo(compactionCost, 10);
    // The turn behind the boundary carries the evaluator's spend, exactly once.
    expect(costs[1]).toBeCloseTo(hardCost + 0.0042, 10);
    expect(costs[2]).toBeCloseTo(hardCost, 10);
  });

  it("a resume with only thinking Auto keeps a newly picked concrete model", async () => {
    const { session, streamMessage } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    // The user left model Auto and picked a concrete model before continuing.
    await session.resumeStream({
      model: "anthropic:claude-3-5-haiku-latest",
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe("anthropic:claude-3-5-haiku-latest");
    expect(resumeOptions?.thinkingLevel).toBe("high");
    // The resume still runs at the level Auto set, so its claim (and the escalation state
    // and badge that hang off it) survives as a thinking-only routing on the picked model.
    expect(resumeOptions?.autoModelRouting).toEqual({
      status: "routed",
      tierId: "hard",
      tierLabel: "Hard",
      confidence: 0.9,
      probabilities: { easy: 0.05, hard: 0.9, extreme: 0.05 },
      model: "anthropic:claude-3-5-haiku-latest",
      requestedFallbackModel: "anthropic:claude-3-5-haiku-latest",
      thinkingLevel: "high",
    });
  });

  it("a resume that leaves thinking Auto too drops the record with the picked model", async () => {
    const { session, streamMessage } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    await session.resumeStream({
      model: "anthropic:claude-3-5-haiku-latest",
      agentId: "exec",
      thinkingLevel: "high",
    });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe("anthropic:claude-3-5-haiku-latest");
    // Both dimensions are the user's now, whatever the picks happen to match.
    expect(resumeOptions?.autoModelRouting).toBeUndefined();
  });

  it("a resume with only model Auto keeps a newly picked concrete thinking level", async () => {
    const { session, streamMessage } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    // The user left thinking Auto and picked a level below the routed "high".
    await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "medium",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(HARD_MODEL);
    expect(resumeOptions?.thinkingLevel).toBe("medium");
    expect(resumeOptions?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
    // The record's thinking level says "Auto set it"; this resume ran on the user's pick.
    expect(resumeOptions?.autoModelRouting?.thinkingLevel).toBeUndefined();
  });

  it("a resume under thinking Auto continues at the level an interrupted turn escalated to", async () => {
    const { session, streamMessage, historyService } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("hard"))),
    });
    await session.sendMessage("design it", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();
    const routed = streamMessage.mock.calls[0]?.[0]?.autoModelRouting;
    expect(routed?.thinkingLevel).toBe("high");
    if (routed == null) throw new Error("Expected a routing record on the first stream");

    // The raises live on the assistant row the interrupted turn left behind (its partial
    // metadata spreads the routing record), not on the user row the resume retries.
    const raise: AutoModelRoutingEscalation = {
      step: 4,
      from: "high",
      to: "xhigh",
      reason: "3 consecutive steps with only failing tool calls",
    };
    const interrupted = createMuxMessage("assistant-interrupted", "assistant", "half an answer", {
      timestamp: Date.now(),
      partial: true,
      thinkingLevel: "xhigh",
      autoModelRouting: { ...routed, escalations: [raise] },
    });
    expect((await historyService.appendToHistory("ws-auto-routing", interrupted)).success).toBe(
      true
    );

    // Resolved options first: the test model's thinking policy may clamp the raised level on
    // the stream itself, which is the per-model floor/ceiling rule, not the resume rule.
    const internals = session as unknown as {
      applyAutoRoutedResume(options: SendMessageOptions): Promise<{
        thinkingLevel?: string;
        autoModelRoutingRecord?: { escalations?: unknown };
      }>;
    };
    const resolved = await internals.applyAutoRoutedResume({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    expect(resolved.thinkingLevel).toBe("xhigh");
    expect(resolved.autoModelRoutingRecord?.escalations).toEqual([raise]);

    await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    // The resumed stream carries the raises, so its badge and per-turn cap count them.
    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.autoModelRouting).toMatchObject({
      tierId: "hard",
      escalations: [raise],
    });
  });

  it("a tier level the tier model's ladder lacks streams at the clamped level, like a composer pick", async () => {
    // Gemini 3 Pro only offers low and high; the tier asks for medium.
    const sparseModel = "google:gemini-3.1-pro-preview";
    const { session, streamMessage } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("hard"))),
      tiers: [TIERS[0], { ...TIERS[1], model: sparseModel, thinkingLevel: "medium" }, TIERS[2]],
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
    });
    await session.waitForIdle();

    const streamOptions = streamMessage.mock.calls[0]?.[0];
    expect(streamOptions?.modelString).toBe(sparseModel);
    // The same per-model clamp every send gets, applied to the model that streams.
    expect(["low", "high"]).toContain(streamOptions?.thinkingLevel ?? "missing");
  });

  it("a resume under model Auto continues on the refusal fallback model the interrupted turn ran on", async () => {
    const { session, streamMessage, historyService } = await createHarness({
      experimentEnabled: true,
      classify: () => Promise.resolve(Ok(decision("hard"))),
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
    });
    await session.waitForIdle();
    const routed = streamMessage.mock.calls[0]?.[0]?.autoModelRouting;
    expect(routed?.model).toBe(HARD_MODEL);
    if (routed == null) throw new Error("Expected a routing record on the first stream");

    // The tier model refused and a configured fallback continued the answer: the assistant row
    // records the model that actually ran, the user row still names the tier model.
    const fallbackModel = "openai:gpt-4.1";
    const interrupted = createMuxMessage("assistant-interrupted", "assistant", "half an answer", {
      timestamp: Date.now(),
      partial: true,
      autoModelRouting: { ...routed, model: fallbackModel },
      modelFallback: { requestedModel: HARD_MODEL, refusedModels: [HARD_MODEL] },
    });
    expect((await historyService.appendToHistory("ws-auto-routing", interrupted)).success).toBe(
      true
    );

    await session.resumeStream({
      model: COMPOSER_MODEL,
      agentId: "exec",
      thinkingLevel: "low",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    // Continue runs on the fallback, not on the model that already refused, and the record
    // keeps describing that run.
    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(fallbackModel);
    expect(resumeOptions?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: fallbackModel,
    });
  });

  it.each([
    ["the level that ran keeps the record without its thinking claim", "high", true],
    ["a different level drops the record", "low", false],
  ] as const)(
    "a thinking-only routing resumed with both dimensions concrete at %s",
    async (_case, thinkingLevel, kept) => {
      const { session, streamMessage } = await createHarness({
        experimentEnabled: true,
        classify: () => Promise.resolve(Ok(decision("hard"))),
      });
      await session.sendMessage("design it", {
        model: COMPOSER_MODEL,
        agentId: "exec",
        thinkingLevel: "low",
        autoThinkingLevel: true,
      });
      await session.waitForIdle();

      // Auto never changed the model here, so only the thinking level tells the two resumes apart.
      await session.resumeStream({ model: COMPOSER_MODEL, agentId: "exec", thinkingLevel });
      await session.waitForIdle();

      const resumeOptions = streamMessage.mock.calls[1]?.[0];
      expect(resumeOptions?.modelString).toBe(COMPOSER_MODEL);
      expect(resumeOptions?.thinkingLevel).toBe(thinkingLevel);
      if (kept) {
        expect(resumeOptions?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
        expect(resumeOptions?.autoModelRouting?.thinkingLevel).toBeUndefined();
      } else {
        expect(resumeOptions?.autoModelRouting).toBeUndefined();
      }
    }
  );

  it("skips the paid evaluation when a budgeted goal cannot price the evaluator", async () => {
    const { session, historyService, classify } = await createHarness({
      experimentEnabled: true,
      evaluationModel: "openai:gpt-5-nano",
      unpricedModels: ["openai:gpt-5-nano"],
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const row = await persistedUserRow(historyService);
    expect(row.metadata?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
      reason: "openai:gpt-5-nano has no pricing data for the budgeted goal",
    });
  });

  it("keeps model-hidden rows out of the evaluator context", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    for (const [id, text, metadata] of [
      ["user-kept", "kept earlier prompt", {}],
      ["user-rejected", "rejected oversized prompt", { contextBudgetRejected: true }],
      // Missing synthetic metadata must not make a hidden review record visible.
      [
        "user-plan-review",
        "hidden plan snapshot",
        { muxMetadata: { type: "plan-review", kind: "snapshot", recordId: "routing-snapshot" } },
      ],
      [
        "user-workflow",
        "/workflow display-only trigger",
        {
          muxMetadata: {
            type: "workflow-trigger-display",
            runId: "wfr_1",
            rawCommand: "/workflow",
          },
        },
      ],
    ] as const) {
      expect(
        (
          await historyService.appendToHistory(
            "ws-auto-routing",
            createMuxMessage(id, "user", text, { timestamp: Date.now() - 1_000, ...metadata })
          )
        ).success
      ).toBe(true);
    }

    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const recent = classify.mock.calls[0]?.[0]?.recentUserMessages ?? [];
    expect(recent).toContain("kept earlier prompt");
    expect(recent).not.toContain("rejected oversized prompt");
    expect(recent).not.toContain("/workflow display-only trigger");
    expect(recent).not.toContain("hidden plan snapshot");
  });

  it("keeps an earlier prompt in the evaluator context behind more than twenty report rows", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    expect(
      (
        await historyService.appendToHistory(
          "ws-auto-routing",
          createMuxMessage("user-earlier", "user", "design the scheduler first", {
            timestamp: Date.now() - 2_000,
          })
        )
      ).success
    ).toBe(true);
    for (let index = 0; index < 25; index += 1) {
      const report = createMuxMessage(
        `subagent-report-${index}`,
        "user",
        formatSubagentReportEnvelope({
          taskId: `task-${index}`,
          agentType: "explore",
          status: "completed",
          title: "Findings",
          reportMarkdown: "done",
        }),
        { timestamp: Date.now() - 1_000, synthetic: true, uiVisible: true }
      );
      expect((await historyService.appendToHistory("ws-auto-routing", report)).success).toBe(true);
    }

    await session.sendMessage("now implement that", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    // The bound applies to the user's prompts, not to the rows between them.
    expect(classify.mock.calls[0]?.[0]?.recentUserMessages ?? []).toContain(
      "design the scheduler first"
    );
  });

  it("drops a malformed routing record from a recovered compaction follow-up", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });
    // A hand-edited summary: the follow-up is fine, its provenance record is not.
    const summary = createMuxMessage("summary", "assistant", "compacted summary", {
      timestamp: Date.now() - 1_000,
      compactionBoundary: true,
      compacted: "user",
      muxMetadata: {
        type: "compaction-summary",
        pendingFollowUp: { text: "continue after compaction", model: HARD_MODEL, agentId: "exec" },
      },
    });
    (
      summary.metadata!.muxMetadata as unknown as { pendingFollowUp: Record<string, unknown> }
    ).pendingFollowUp.autoModelRouting = { status: "routed", model: HARD_MODEL };
    expect((await historyService.appendToHistory("ws-auto-routing", summary)).success).toBe(true);

    expect(await session.dispatchPendingCompactionFollowUpIfNeeded()).toBe(true);
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const options = streamMessage.mock.calls[0]?.[0];
    expect(options?.modelString).toBe(HARD_MODEL);
    expect(options?.autoModelRouting).toBeUndefined();
  });

  it("a resume after leaving Auto uses the explicit model and drops the record", async () => {
    const { session, streamMessage } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    await session.resumeStream({ model: COMPOSER_MODEL, agentId: "exec" });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(COMPOSER_MODEL);
    expect(resumeOptions?.autoModelRouting).toBeUndefined();
  });

  it("a resume that names the routed model itself keeps the record", async () => {
    const { session, streamMessage } = await createHarness({ experimentEnabled: true });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();

    // Startup retries replay retrySendOptions, which already hold the routed model.
    await session.resumeStream({ model: HARD_MODEL, agentId: "exec", thinkingLevel: "high" });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(HARD_MODEL);
    expect(resumeOptions?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
  });

  it("a resume on the direct twin of a Coder-routed tier model drops the record", async () => {
    const coderRouted = "coder:openai/gpt-5.5";
    const { session, streamMessage } = await createHarness({
      experimentEnabled: true,
      tiers: [TIERS[0], { ...TIERS[1], model: coderRouted }, TIERS[2]],
    });
    await session.sendMessage("Refactor the scheduler", {
      model: COMPOSER_MODEL,
      agentId: "exec",
      autoModelRouting: true,
    });
    await session.waitForIdle();
    expect(streamMessage.mock.calls[0]?.[0]?.modelString).toBe(coderRouted);

    // Same canonical model, different route: the badge must not claim the Coder run.
    await session.resumeStream({ model: HARD_MODEL, agentId: "exec" });
    await session.waitForIdle();

    const resumeOptions = streamMessage.mock.calls[1]?.[0];
    expect(resumeOptions?.modelString).toBe(HARD_MODEL);
    expect(resumeOptions?.autoModelRouting).toBeUndefined();
  });

  it("classifies the user follow-up of a /compact request once and stores it on the follow-up", async () => {
    const { session, historyService, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });
    const compactionModel = "anthropic:claude-3-5-haiku-latest";

    const result = await session.sendMessage("/compact\nRefactor the scheduler", {
      model: compactionModel,
      agentId: "compact",
      thinkingLevel: "low",
      autoModelRouting: true,
      autoThinkingLevel: true,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact\nRefactor the scheduler",
        commandPrefix: "/compact",
        parsed: {
          model: compactionModel,
          followUpContent: {
            text: "Refactor the scheduler",
            model: COMPOSER_MODEL,
            agentId: "exec",
            thinkingLevel: "low",
          },
        },
      },
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    // The compaction turn itself runs unrouted; only the follow-up is classified.
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0]?.prompt).toBe("Refactor the scheduler");
    const compactionStream = streamMessage.mock.calls[0]?.[0];
    expect(compactionStream?.modelString).toBe(compactionModel);
    expect(compactionStream?.autoModelRouting).toBeUndefined();

    const row = await persistedUserRow(historyService);
    const muxMetadata = row.metadata?.muxMetadata;
    const followUp =
      muxMetadata?.type === "compaction-request" ? muxMetadata.parsed.followUpContent : undefined;
    expect(followUp?.model).toBe(HARD_MODEL);
    expect(followUp?.thinkingLevel).toBe("high");
    expect(followUp?.autoModelRouting).toMatchObject({
      status: "routed",
      tierId: "hard",
      model: HARD_MODEL,
      requestedFallbackModel: COMPOSER_MODEL,
    });
  });

  it.each([
    {
      name: "/haiku+high /skill",
      choices: { skipSkillModelRouting: true, explicitThinkingLevel: true },
      expected: { model: COMPOSER_MODEL, thinkingLevel: "low" },
      classified: 0,
    },
    {
      name: "/haiku /skill",
      choices: { skipSkillModelRouting: true },
      expected: { model: COMPOSER_MODEL, thinkingLevel: "high" },
      classified: 1,
    },
    {
      name: "/+high /skill",
      choices: { explicitThinkingLevel: true },
      expected: { model: HARD_MODEL, thinkingLevel: "low" },
      classified: 1,
    },
  ])(
    "leaves the explicit choices of a $name follow-up out of Auto",
    async ({ choices, expected, classified }) => {
      const { session, historyService, classify } = await createHarness({
        experimentEnabled: true,
      });
      const compactionModel = "anthropic:claude-3-5-haiku-latest";
      const result = await session.sendMessage("/compact", {
        model: compactionModel,
        agentId: "compact",
        autoModelRouting: true,
        autoThinkingLevel: true,
        muxMetadata: {
          type: "compaction-request",
          rawCommand: "/compact",
          commandPrefix: "/compact",
          parsed: {
            model: compactionModel,
            followUpContent: {
              text: "Using skill done",
              model: COMPOSER_MODEL,
              agentId: "exec",
              thinkingLevel: "low",
              skipAiSettingsPersistence: true,
              ...choices,
            },
          },
        },
      });
      expect(result.success).toBe(true);
      await session.waitForIdle();

      expect(classify).toHaveBeenCalledTimes(classified);
      const followUp = await persistedCompactionFollowUp(historyService);
      expect(followUp).toMatchObject(expected);
      expect(followUp?.autoModelRouting !== undefined).toBe(classified > 0);
    }
  );

  it("keeps a fallback record on an attachment-only /compact follow-up", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    const compactionModel = "anthropic:claude-3-5-haiku-latest";

    const result = await session.sendMessage("/compact", {
      model: compactionModel,
      agentId: "compact",
      autoModelRouting: true,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact",
        commandPrefix: "/compact",
        parsed: {
          model: compactionModel,
          followUpContent: {
            text: "",
            model: COMPOSER_MODEL,
            agentId: "exec",
            fileParts: [{ url: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" }],
          },
        },
      },
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    const row = await persistedUserRow(historyService);
    const muxMetadata = row.metadata?.muxMetadata;
    const followUp =
      muxMetadata?.type === "compaction-request" ? muxMetadata.parsed.followUpContent : undefined;
    expect(followUp?.model).toBe(COMPOSER_MODEL);
    expect(followUp?.autoModelRouting).toMatchObject({
      status: "fallback",
      model: COMPOSER_MODEL,
      requestedFallbackModel: COMPOSER_MODEL,
    });
  });

  it("classifies a review-only /compact follow-up on the text the redispatch sends", async () => {
    const { session, historyService, classify } = await createHarness({ experimentEnabled: true });
    const compactionModel = "anthropic:claude-3-5-haiku-latest";

    const result = await session.sendMessage("/compact", {
      model: compactionModel,
      agentId: "compact",
      autoModelRouting: true,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact",
        commandPrefix: "/compact",
        parsed: {
          model: compactionModel,
          followUpContent: {
            text: "",
            model: COMPOSER_MODEL,
            agentId: "exec",
            reviews: [
              {
                filePath: "src/scheduler.ts",
                lineRange: "+4-9",
                selectedCode: "setTimeout(tick, 0)",
                userNote: "Rework the scheduler loop",
              },
            ],
          },
        },
      },
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0]?.prompt).toContain("Rework the scheduler loop");
    const row = await persistedUserRow(historyService);
    const muxMetadata = row.metadata?.muxMetadata;
    const followUp =
      muxMetadata?.type === "compaction-request" ? muxMetadata.parsed.followUpContent : undefined;
    expect(followUp?.model).toBe(HARD_MODEL);
    expect(followUp?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
  });

  it("routes a /compact follow-up past attachments the compaction is about to fold away", async () => {
    const { session, historyService, classify } = await createHarness({
      experimentEnabled: true,
      tiers: TIERS_WITH_GROK,
    });
    const earlier = createMuxMessage("earlier-image", "user", "Look at this", undefined, [
      UNSUPPORTED_IMAGE,
    ]);
    expect((await historyService.appendToHistory("ws-auto-routing", earlier)).success).toBe(true);
    const compactionModel = "anthropic:claude-3-5-haiku-latest";

    const result = await session.sendMessage("/compact\nRefactor the scheduler", {
      model: compactionModel,
      agentId: "compact",
      autoModelRouting: true,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact\nRefactor the scheduler",
        commandPrefix: "/compact",
        parsed: {
          model: compactionModel,
          followUpContent: {
            text: "Refactor the scheduler",
            model: COMPOSER_MODEL,
            agentId: "exec",
          },
        },
      },
    });
    expect(result.success).toBe(true);
    await session.waitForIdle();

    expect(classify).toHaveBeenCalledTimes(1);
    const followUp = await persistedCompactionFollowUp(historyService);
    expect(followUp?.model).toBe("xai:grok-3");
    expect(followUp?.autoModelRouting).toMatchObject({ status: "routed", tierId: "hard" });
  });

  it("never calls the classifier when the flag is absent", async () => {
    const { session, streamMessage, classify } = await createHarness({
      experimentEnabled: true,
    });

    await session.sendMessage("hello", { model: COMPOSER_MODEL, agentId: "exec" });
    await session.waitForIdle();

    expect(classify).not.toHaveBeenCalled();
    expect(streamMessage.mock.calls[0]?.[0]?.autoModelRouting).toBeUndefined();
  });
});
