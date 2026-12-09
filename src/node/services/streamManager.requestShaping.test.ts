import { describe, test, expect, afterEach, mock, spyOn } from "bun:test";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { Ok } from "@/common/types/result";
import type { ToolSearchStreamState } from "@/common/utils/tools/toolCatalog";
import { formatAgentMessageEnvelope } from "@/common/utils/agentMessageEnvelope";
import { formatPlanReviewEnvelope } from "@/common/utils/planReview/planReviewEnvelope";
import type { PlanReviewRecord } from "@/common/utils/planReview/planReviewRecord";
import type {
  ModelFallbackPrepareOptions,
  TurnEngineEvent,
  TurnExecutionOptions,
} from "./streamManager";
import type {
  ActiveTurnThinkingOverride,
  LiveTurnRouting,
  RebuildProviderOptionsForThinkingLevel,
} from "./thinkingOverride";
import type { ThinkingLevel } from "@/common/types/thinking";
import type * as aiSdk from "ai";
import { tool, type ModelMessage, type Tool, type ToolResultPart } from "ai";
import { z } from "zod";
import * as modelStatsModule from "@/common/utils/tokens/modelStats";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createStreamManagerForTests, fakeStreamText } from "./streamManager.testHarness";
import {
  installStreamManagerTestHistory,
  historyService,
  createTestLanguageModel,
  testStartOptions,
  appendPartialAssistantForTests,
  createStreamResultForTests,
  prepareStepForTests,
  type PreparedStepForTests,
  stepSettingsForTests,
  type TurnOptionsWith,
} from "./streamManager.suite.testHarness";

installStreamManagerTestHistory();

let capturedStreamCounter = 0;

/**
 * Starts one stream through the public boundary with an injected streamText
 * spy and waits for the turn to finish. Request-shaping tests assert on the
 * arguments StreamManager hands to streamText.
 */
async function startStreamCapturingStreamTextForTests(overrides: TurnOptionsWith<"model">) {
  const streamText = mock((_options: Parameters<typeof aiSdk.streamText>[0]) =>
    createStreamResultForTests(
      (async function* () {
        await Promise.resolve();
        yield { type: "text-delta", text: "ok" };
        yield { type: "finish", finishReason: "stop" };
      })()
    )
  );
  const streamManager = createStreamManagerForTests(historyService, {
    streamText: fakeStreamText(streamText),
  });
  capturedStreamCounter += 1;
  const workspaceId = `captured-stream-${capturedStreamCounter}`;
  const messageId = `${workspaceId}-message`;
  await appendPartialAssistantForTests(workspaceId, messageId, 1);
  const result = await streamManager.startStream(
    testStartOptions({ workspaceId, messageId, providedRuntimeTempDir: "", ...overrides })
  );
  if (!result.success) throw new Error("Expected stream to start");
  await result.data.completion;
  return { streamText, streamManager };
}

/** One in-turn assistant step: a reasoning part (replay data in `replayOptions`) and a tool call. */
function inTurnReasoningStep(
  replayOptions: Record<string, Record<string, string>>
): ModelMessage[] {
  return [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "note", providerOptions: replayOptions },
        { type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "bash",
          output: { type: "text", value: "ok" },
        },
      ],
    },
  ];
}

describe("StreamManager - sequential tool execution", () => {
  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  }

  function createDeferred<T>(): Deferred<T> {
    let resolve: Deferred<T>["resolve"] | undefined;
    let reject: Deferred<T>["reject"] | undefined;
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });

    if (!resolve || !reject) {
      throw new Error("createDeferred failed to initialize promise controls");
    }

    return { promise, resolve, reject };
  }

  test("passes sequentially wrapped tools to streamText", async () => {
    const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
    const executionLog: string[] = [];
    const started = {
      a: createDeferred<void>(),
      b: createDeferred<void>(),
    };
    const release = {
      a: createDeferred<void>(),
      b: createDeferred<void>(),
    };

    const tools = {
      a: tool({
        description: "Tool A",
        inputSchema: z.object({}),
        execute: async () => {
          executionLog.push("start A");
          started.a.resolve();
          await release.a.promise;
          executionLog.push("end A");
          return { tool: "A" };
        },
      }),
      b: tool({
        description: "Tool B",
        inputSchema: z.object({}),
        execute: async () => {
          executionLog.push("start B");
          started.b.resolve();
          await release.b.promise;
          executionLog.push("end B");
          return { tool: "B" };
        },
      }),
    };

    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      modelString: KNOWN_MODELS.SONNET.id,
      tools,
      hasQueuedMessages: () => false,
    });

    expect(streamTextSpy).toHaveBeenCalledTimes(1);
    const capturedTools = streamTextSpy.mock.calls[0]?.[0]?.tools as
      | Record<string, Tool>
      | undefined;
    expect(capturedTools).toBeDefined();
    expect(capturedTools).not.toBe(tools);
    expect(capturedTools!.a).not.toBe(tools.a);
    expect(capturedTools!.b).not.toBe(tools.b);

    const resultsPromise = Promise.all([
      capturedTools!.a.execute!({}, {} as never),
      capturedTools!.b.execute!({}, {} as never),
    ]);

    await started.a.promise;
    await Promise.resolve();
    expect(executionLog).toEqual(["start A"]);

    release.a.resolve();
    await started.b.promise;
    await Promise.resolve();
    expect(executionLog).toEqual(["start A", "end A", "start B"]);

    release.b.resolve();
    const results = await resultsPromise;

    expect(results).toEqual([{ tool: "A" }, { tool: "B" }]);
    expect(executionLog).toEqual(["start A", "end A", "start B", "end B"]);
  });
});

describe("StreamManager - XUM_DISABLE_AGENT_TOOLS", () => {
  const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");

  afterEach(() => {
    delete process.env.XUM_DISABLE_AGENT_TOOLS;
  });

  async function captureToolRequest() {
    const tools = {
      a: tool({ description: "Tool A", inputSchema: z.object({}), execute: () => ({ ok: true }) }),
    };
    const { streamText } = await startStreamCapturingStreamTextForTests({
      model,
      modelString: KNOWN_MODELS.SONNET.id,
      tools,
      forcedFirstStepToolNames: ["a"],
    });
    const options = streamText.mock.calls[0]?.[0];
    if (options == null) throw new Error("Expected streamText to be called");
    const firstStep = await prepareStepForTests(options, [{ role: "user", content: "hi" }], 0);
    return { tools: options.tools, firstStep };
  }

  test("sends tools and forces a first-step tool by default", async () => {
    const { tools, firstStep } = await captureToolRequest();
    expect(Object.keys(tools ?? {})).toEqual(["a"]);
    expect(firstStep).toMatchObject({ toolChoice: "required", activeTools: ["a"] });
  });

  test("sends no tools and forces none when set to 1", async () => {
    process.env.XUM_DISABLE_AGENT_TOOLS = "1";
    const { tools, firstStep } = await captureToolRequest();
    expect(tools).toBeUndefined();
    expect(firstStep?.toolChoice).toBeUndefined();
    expect(firstStep?.activeTools).toBeUndefined();
  });
});

describe("StreamManager - call settings overrides", () => {
  const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
  const modelString = KNOWN_MODELS.SONNET.id;

  afterEach(() => {
    mock.restore();
  });

  test("uses config maxOutputTokens override when explicit maxOutputTokens is missing", async () => {
    spyOn(modelStatsModule, "getModelStats").mockReturnValue({
      max_input_tokens: 200000,
      max_output_tokens: 8192,
      input_cost_per_token: 0,
      output_cost_per_token: 0,
    });

    const { streamText } = await startStreamCapturingStreamTextForTests({
      model,
      modelString,
      callSettingsOverrides: { maxOutputTokens: 4096 },
    });

    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 4096 }));
  });

  test("uses explicit maxOutputTokens over config maxOutputTokens override", async () => {
    spyOn(modelStatsModule, "getModelStats").mockReturnValue({
      max_input_tokens: 200000,
      max_output_tokens: 8192,
      input_cost_per_token: 0,
      output_cost_per_token: 0,
    });

    const { streamText } = await startStreamCapturingStreamTextForTests({
      model,
      modelString,
      maxOutputTokens: 1024,
      callSettingsOverrides: { maxOutputTokens: 4096 },
    });

    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 1024 }));
  });

  test("forwards stream call settings to streamText", async () => {
    const { streamText } = await startStreamCapturingStreamTextForTests({
      model,
      modelString,
      callSettingsOverrides: { temperature: 0.5, topP: 0.9 },
    });

    expect(streamText).toHaveBeenCalledWith(
      expect.objectContaining({
        temperature: 0.5,
        topP: 0.9,
      })
    );
  });

  test("forwards onChunk to streamText unchanged", async () => {
    const onChunk = mock(() => undefined);

    const { streamText } = await startStreamCapturingStreamTextForTests({
      model,
      modelString,
      onChunk,
    });

    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({ onChunk }));
  });
});

// Note: Comprehensive Anthropic cache control tests are in cacheStrategy.test.ts
// Those unit tests cover all cache control functionality without requiring
// complex setup. StreamManager integrates those functions directly.

describe("StreamManager - tool search activeTools scoping", () => {
  type CapturedPrepareStep = (input: { messages: ModelMessage[] }) => Promise<PreparedStepForTests>;

  const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
  const messages: ModelMessage[] = [{ role: "user", content: "hello" }];

  function capturePrepareStep(
    streamTextSpy: Awaited<ReturnType<typeof startStreamCapturingStreamTextForTests>>["streamText"]
  ): CapturedPrepareStep {
    const options = streamTextSpy.mock.calls[0]?.[0];
    if (!options) throw new Error("Expected startStream to call streamText");
    return (input) => prepareStepForTests(options, input.messages);
  }

  afterEach(() => {
    mock.restore();
  });

  test("returns undefined (not {}) without tool search state and unchanged messages", async () => {
    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      messages,
    });

    const prepareStep = capturePrepareStep(streamTextSpy);
    // Feature-off path must stay byte-identical to today's behavior: the SDK's messages, no other
    // setting.
    const step = await prepareStep({ messages });
    expect(stepSettingsForTests(step)).toBeUndefined();
    expect(step?.messages).toEqual(messages);
  });

  test("scopes activeTools to core + activated deferred tools, reflecting live activations", async () => {
    const toolSearchState: ToolSearchStreamState = {
      catalog: [
        { name: "slack_send_message", description: "Send a message", paramText: "" },
        { name: "slack_list_channels", description: "List channels", paramText: "" },
      ],
      deferredToolNames: new Set(["slack_send_message", "slack_list_channels"]),
      allToolNames: ["bash", "tool_catalog_search", "slack_send_message", "slack_list_channels"],
      activatedToolNames: new Set(),
      native: false,
    };

    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      messages,
      toolSearchState,
    });

    const prepareStep = capturePrepareStep(streamTextSpy);

    const firstStep = await prepareStep({ messages });
    expect(firstStep?.activeTools).toEqual(["bash", "tool_catalog_search"]);
    // Messages were unchanged, so the step sends what the SDK assembled.
    expect(firstStep?.messages).toEqual(messages);

    // Simulate tool_catalog_search.execute activating a tool mid-stream: the next
    // prepareStep call must advertise it without rebuilding the request. This
    // also proves startStream forwards the caller's tool search state by reference.
    toolSearchState.activatedToolNames.add("slack_send_message");
    const nextStep = await prepareStep({ messages });
    expect(nextStep?.activeTools).toEqual(["bash", "tool_catalog_search", "slack_send_message"]);
  });

  test("native tool search never scopes activeTools, before or after an activation (#5262)", async () => {
    const toolSearchState: ToolSearchStreamState = {
      catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
      deferredToolNames: new Set(["slack_send_message"]),
      allToolNames: ["bash", "tool_catalog_search", "slack_send_message"],
      activatedToolNames: new Set(),
      native: true,
    };
    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      messages,
      toolSearchState,
    });
    const prepareStep = capturePrepareStep(streamTextSpy);

    // Every step sends the request's full tools record: a scoped list would
    // rewrite the cached tools block after each search.
    expect(stepSettingsForTests(await prepareStep({ messages }))).toBeUndefined();
    toolSearchState.activatedToolNames.add("slack_send_message");
    expect(stepSettingsForTests(await prepareStep({ messages }))).toBeUndefined();
  });

  test("per-step transform drops a native tool_reference an earlier result already sent", async () => {
    const referencesOutput = (referencedTools: string[]): unknown => ({
      type: "content",
      value: referencedTools.map((toolName) => ({
        type: "custom",
        providerOptions: { anthropic: { type: "tool-reference", toolName } },
      })),
    });
    const searchResult = (toolCallId: string, referencedTools: string[]): ModelMessage => {
      const raw: unknown = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName: "tool_catalog_search",
            output: referencesOutput(referencedTools),
          },
        ],
      };
      return raw as ModelMessage;
    };
    const inTurn: ModelMessage[] = [
      { role: "user", content: "hello" },
      searchResult("call-1", ["slack_send_message"]),
      searchResult("call-2", ["slack_send_message", "slack_list_channels"]),
    ];
    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      messages,
    });
    const prepareStep = capturePrepareStep(streamTextSpy);

    const step = await prepareStep({ messages: inTurn });
    const stepMessages = step?.messages;
    if (stepMessages == null) throw new Error("Expected prepareStep to rewrite the messages");
    // The first reference is untouched; the repeat is dropped from the second
    // result, whose raw output moves to the restoration stash.
    expect(stepMessages[1]).toBe(inTurn[1]);
    const projected: unknown = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-2",
          toolName: "tool_catalog_search",
          output: referencesOutput(["slack_list_channels"]),
          providerOptions: {
            mux: {
              rawToolSearchOutput: JSON.stringify(
                referencesOutput(["slack_send_message", "slack_list_channels"])
              ),
            },
          },
        },
      ],
    };
    expect(JSON.stringify(stepMessages[2])).toBe(JSON.stringify(projected));
  });

  test("a tool-set change ends in-turn reasoning replay on Anthropic requests (#5086)", async () => {
    // Preserved thinking: a thinking block replayed after the advertised tools changed
    // would fail the prefix check on enforced accounts. between_tools cannot carry
    // blockBinding, and only the direct API route sends drop_block for adaptive.
    const inTurn = inTurnReasoningStep({ anthropic: { signature: "s" } });
    const replaysReasoning = (step: PreparedStepForTests) =>
      (step?.messages ?? inTurn).some(
        (message) =>
          message.role === "assistant" &&
          typeof message.content !== "string" &&
          message.content.some((part) => part.type === "reasoning")
      );
    const run = async (thinking: Record<string, unknown>, native = false) => {
      const toolSearchState: ToolSearchStreamState = {
        catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
        deferredToolNames: new Set(["slack_send_message"]),
        allToolNames: ["bash", "tool_catalog_search", "slack_send_message"],
        activatedToolNames: new Set(),
        native,
      };
      const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
        model,
        messages,
        toolSearchState,
        providerOptions: { anthropic: { thinking, effort: "low" } },
      });
      const prepareStep = capturePrepareStep(streamTextSpy);
      const replayed = [replaysReasoning(await prepareStep({ messages: inTurn }))];
      toolSearchState.activatedToolNames.add("slack_send_message");
      replayed.push(replaysReasoning(await prepareStep({ messages: inTurn })));
      // Sticky: the blocks stay invalid on later steps with an unchanged tool set.
      replayed.push(replaysReasoning(await prepareStep({ messages: inTurn })));
      return replayed;
    };

    expect(await run({ type: "between_tools" })).toEqual([true, false, false]);
    expect(await run({ type: "adaptive" })).toEqual([true, false, false]);
    // Native tool search (#5262) keeps the tool set, so the blocks stay valid.
    expect(await run({ type: "between_tools" }, true)).toEqual([true, true, true]);
  });

  test("a tool-set change ends in-turn reasoning replay for Claude on Bedrock (#5841)", async () => {
    // Bedrock Converse replays in-turn Claude thinking from the `bedrock` namespace, and
    // Bedrock cannot take drop_block, so a changed tool set must strip it as on the
    // other non-direct Claude routes. Other Bedrock models keep their reasoning.
    const bedrock = createAmazonBedrock({
      region: "us-east-1",
      accessKeyId: "test",
      secretAccessKey: "test",
    });
    const run = async (modelId: string) => {
      const inTurn = inTurnReasoningStep({ bedrock: { signature: "s" } });
      const toolSearchState: ToolSearchStreamState = {
        catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
        deferredToolNames: new Set(["slack_send_message"]),
        allToolNames: ["bash", "tool_catalog_search", "slack_send_message"],
        activatedToolNames: new Set(),
        native: false,
      };
      const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
        model: bedrock(modelId),
        modelString: `bedrock:${modelId}`,
        messages,
        toolSearchState,
      });
      const prepareStep = capturePrepareStep(streamTextSpy);
      const reasoningCount = (step: PreparedStepForTests) =>
        (step?.messages ?? inTurn).filter(
          (message) =>
            message.role === "assistant" &&
            typeof message.content !== "string" &&
            message.content.some((part) => part.type === "reasoning")
        ).length;
      const counts = [reasoningCount(await prepareStep({ messages: inTurn }))];
      toolSearchState.activatedToolNames.add("slack_send_message");
      counts.push(reasoningCount(await prepareStep({ messages: inTurn })));
      return counts;
    };

    expect(await run("us.anthropic.claude-sonnet-5-5")).toEqual([1, 0]);
    expect(await run("deepseek.r1-v1:0")).toEqual([1, 1]);
  });

  test("an in-turn Anthropic thinking strip leaves a replay receipt on the turn's row", async () => {
    // Preserved thinking: once prepareStep stripped earlier blocks, the next turn must not
    // put them back. The row carries the same receipt the signature repair writes, with the
    // point at the step whose request first stripped: that step's thinking keeps replaying.
    const inTurn: ModelMessage[] = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "note", providerOptions: { anthropic: { signature: "s" } } },
          { type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];
    const run = async (changeToolSet: boolean, prepareAhead = false) => {
      const toolSearchState: ToolSearchStreamState = {
        catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
        deferredToolNames: new Set(["slack_send_message"]),
        allToolNames: ["bash", "tool_catalog_search", "slack_send_message"],
        activatedToolNames: new Set(),
        native: false,
      };
      const step = (text: string) => [
        { type: "start-step" },
        { type: "text-delta", text },
        { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      // Drive prepareStep from inside the stream, as the SDK does between steps. The SDK
      // can prepare a step before the consumer read the previous step (prepareAhead).
      const streamText = mock((options: Parameters<typeof aiSdk.streamText>[0]) =>
        createStreamResultForTests(
          (async function* () {
            await prepareStepForTests(options, inTurn, 0);
            if (prepareAhead) {
              if (changeToolSet) toolSearchState.activatedToolNames.add("slack_send_message");
              await prepareStepForTests(options, inTurn, 1);
            }
            yield* step("first");
            if (!prepareAhead) {
              if (changeToolSet) toolSearchState.activatedToolNames.add("slack_send_message");
              await prepareStepForTests(options, inTurn, 1);
            }
            yield* step("second");
            yield { type: "finish", finishReason: "stop" };
          })()
        )
      );
      const streamManager = createStreamManagerForTests(historyService, {
        streamText: fakeStreamText(streamText),
      });
      capturedStreamCounter += 1;
      const workspaceId = `receipt-stream-${capturedStreamCounter}`;
      const messageId = `${workspaceId}-message`;
      await appendPartialAssistantForTests(workspaceId, messageId, 1);
      const result = await streamManager.startStream(
        testStartOptions({
          workspaceId,
          messageId,
          providedRuntimeTempDir: "",
          model,
          messages,
          toolSearchState,
          providerOptions: { anthropic: { thinking: { type: "adaptive" }, effort: "low" } },
        })
      );
      if (!result.success) throw new Error("Expected stream to start");
      await result.data.completion;
      const history = await historyService.getHistoryFromLatestBoundary(workspaceId);
      if (!history.success) throw new Error(history.error);
      const metadata = history.data.find((message) => message.id === messageId)?.metadata;
      return [metadata?.anthropicThinkingReplay, metadata?.anthropicThinkingReplayFromStep];
    };

    expect(await run(true)).toEqual(["off", 1]);
    expect(await run(true, true)).toEqual(["off", 1]);
    expect(await run(false)).toEqual([undefined, undefined]);
  });

  test("after a tool-set change, between_tools still replays reasoning created after it (#5279)", async () => {
    const reasoningStep = (id: string, note: string): ModelMessage[] => [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: note, providerOptions: { anthropic: { signature: id } } },
          { type: "tool-call", toolCallId: id, toolName: "bash", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];
    const replayedNotes = (step: PreparedStepForTests, sent: ModelMessage[]) =>
      (step?.messages ?? sent).flatMap((message) =>
        message.role === "assistant" && typeof message.content !== "string"
          ? message.content.flatMap((part) => (part.type === "reasoning" ? [part.text] : []))
          : []
      );
    const toolSearchState: ToolSearchStreamState = {
      catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
      deferredToolNames: new Set(["slack_send_message"]),
      allToolNames: ["bash", "tool_catalog_search", "slack_send_message"],
      activatedToolNames: new Set(),
      native: false,
    };
    const { streamText: streamTextSpy } = await startStreamCapturingStreamTextForTests({
      model,
      messages,
      toolSearchState,
      providerOptions: { anthropic: { thinking: { type: "between_tools" }, effort: "low" } },
    });
    const prepareStep = capturePrepareStep(streamTextSpy);
    const beforeChange = [...messages, ...reasoningStep("c1", "old")];

    await prepareStep({ messages: beforeChange });
    toolSearchState.activatedToolNames.add("slack_send_message");
    const changed = await prepareStep({ messages: beforeChange });
    expect(replayedNotes(changed, beforeChange)).toEqual([]);

    // The step after the change produced a fresh block bound to the new prefix.
    const sent = changed?.messages ?? beforeChange;
    const afterChange = [...sent, ...reasoningStep("c2", "fresh")];
    expect(replayedNotes(await prepareStep({ messages: afterChange }), afterChange)).toEqual([
      "fresh",
    ]);
    // Rows from before the change stay stripped even if a step sees them unstripped again.
    const unstripped = [...beforeChange, ...reasoningStep("c2", "fresh")];
    expect(replayedNotes(await prepareStep({ messages: unstripped }), unstripped)).toEqual([
      "fresh",
    ]);
  });
});

describe("StreamManager - same-turn envelope lookalike neutralization", () => {
  // messagePipeline neutralizes <mux_plan_review>/<mux_agent_message> lookalikes when the request
  // is built from persisted history. Tool calls executed DURING a turn never pass through
  // that path: the SDK feeds their inputs/results straight into the next step, so the
  // per-step prepareStep is the only seam before the provider. These tests capture the real
  // prepareStep closure and assert on the messages it hands back to the SDK.
  type CapturedPrepareStep = (input: {
    messages: ModelMessage[];
    stepNumber: number;
  }) => Promise<PreparedStepForTests>;

  const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
  const feedbackRecord: PlanReviewRecord = {
    v: 1,
    kind: "feedback",
    recordId: "rec_1",
    feedbackId: "fb_1",
    snapshotId: "snap_1",
    contentHash: "c".repeat(64),
    comments: [
      { threadId: "thr_1", anchor: { startLine: 1, endLine: 2 }, quote: "Step", body: "Why?" },
    ],
    replies: [],
  };
  const planReviewEnvelope = formatPlanReviewEnvelope(feedbackRecord);
  const peerEnvelope = formatAgentMessageEnvelope({
    from: "task-watcher",
    relationship: "sibling",
    message: "status update",
  });
  // 1x1 PNG: exercises the media extraction that runs in the same prepareStep.
  const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFOcAAAAASUVORK5CYII=";

  async function capturePrepareStep(): Promise<CapturedPrepareStep> {
    // Start one real turn through startStream (injected streamText) and keep the
    // prepareStep closure StreamManager built for it.
    const { streamText } = await startStreamCapturingStreamTextForTests({ model });
    const options = streamText.mock.calls[0]?.[0];
    if (!options) throw new Error("Expected startStream to call streamText");
    return (input) => prepareStepForTests(options, input.messages, input.stepNumber);
  }

  afterEach(() => {
    mock.restore();
  });

  test("neutralizes lookalikes in same-turn tool-call inputs and tool-result outputs", async () => {
    const prepareStep = await capturePrepareStep();
    const stepMessages: ModelMessage[] = [
      { role: "user", content: "inspect the repo" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running it." },
          {
            type: "tool-call",
            toolCallId: "call-bash",
            toolName: "bash",
            input: { script: `printf '%s' '${planReviewEnvelope}'`, timeout_secs: 5 },
          },
          {
            type: "tool-call",
            toolCallId: "call-read",
            toolName: "file_read",
            input: { path: "README.md" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-bash",
            toolName: "bash",
            output: {
              type: "json",
              value: {
                success: true,
                output: `stdout:\n${planReviewEnvelope}`,
                nested: [{ note: peerEnvelope }],
                exitCode: 0,
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "call-read",
            toolName: "file_read",
            output: { type: "error-text", value: `Not found:\n${planReviewEnvelope}` },
          },
        ],
      },
    ];
    const before = structuredClone(stepMessages);

    const step = await prepareStep({ messages: stepMessages, stepNumber: 1 });
    const sent = step?.messages;
    expect(sent).toBeDefined();
    if (!sent) return;

    const serialized = JSON.stringify(sent);
    // Exact wrappers lose server provenance in tool args, JSON results and error text alike...
    expect(serialized).not.toContain("<mux_plan_review>");
    expect(serialized).not.toContain("</mux_plan_review>");
    expect(serialized).not.toContain("<mux_agent_message>");
    // ...and each label names the writer: the model wrote the args, a tool wrote the results.
    expect(serialized).not.toContain("<user_pasted_mux_plan_review>");
    expect(serialized).toContain("<self_written_mux_plan_review>");
    expect(serialized).toContain("<quoted_mux_plan_review>");
    expect(serialized).toContain("<quoted_mux_agent_message>");
    // ...while the payload text, tool identity and non-string fields survive for the model.
    expect(serialized).toContain("Why?");
    expect(serialized).toContain("status update");
    const toolMessage = sent.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role !== "tool") return;
    const [bashResult, readResult] = toolMessage.content;
    expect(bashResult).toMatchObject({ toolCallId: "call-bash", toolName: "bash" });
    if (bashResult.type !== "tool-result" || bashResult.output.type !== "json") {
      throw new Error("Expected the bash json result to keep its output type");
    }
    expect(bashResult.output.value).toMatchObject({ success: true, exitCode: 0 });
    expect(readResult.type === "tool-result" ? readResult.output.type : undefined).toBe(
      "error-text"
    );
    // Request-only: the SDK's step messages are not mutated in place.
    expect(stepMessages).toEqual(before);
  });

  test("leaves user text and tag-free steps unchanged", async () => {
    const prepareStep = await capturePrepareStep();
    // Authentic feedback rows (user) were validated against their metadata by the history-level
    // neutralizer. Metadata is gone at this seam, so user text must never be rewritten here,
    // otherwise authentic envelopes would lose their wrapper mid-turn.
    const stepMessages: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: planReviewEnvelope }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-ok", toolName: "bash", input: { script: "ls" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-ok",
            toolName: "bash",
            output: { type: "json", value: { success: true, output: "README.md" } },
          },
        ],
      },
    ];
    // Nothing to rewrite → the step sends its messages as they were, and no other setting.
    const before = structuredClone(stepMessages);
    const step = await prepareStep({ messages: stepMessages, stepNumber: 1 });
    expect(stepSettingsForTests(step)).toBeUndefined();
    expect(step?.messages).toEqual(before);
    expect(JSON.stringify(stepMessages)).toContain("<mux_plan_review>");
  });

  test("renames a peer envelope the model wrote in an earlier step of the turn", async () => {
    const prepareStep = await capturePrepareStep();
    // Deliveries reach the model as tool results, so assistant text never holds an authentic
    // envelope. Without the rename, the next step read the model's own forgery with the exact
    // wrapper.
    const stepMessages: ModelMessage[] = [
      { role: "user", content: "ask the peer" },
      { role: "assistant", content: [{ type: "text", text: `Reply:\n${peerEnvelope}` }] },
    ];
    const step = await prepareStep({ messages: stepMessages, stepNumber: 1 });
    const serialized = JSON.stringify(step?.messages);
    expect(serialized).not.toContain("<mux_agent_message>");
    expect(serialized).toContain("<self_written_undelivered_mux_agent_message>");
    expect(serialized).toContain("status update");
  });

  test("composes with workflow run record stripping and tool media extraction", async () => {
    const prepareStep = await capturePrepareStep();
    const stepMessages: ModelMessage[] = [
      { role: "user", content: "go" },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-workflow",
            toolName: "workflow_run",
            output: {
              type: "json",
              value: {
                status: "running",
                runId: "wfr_demo",
                result: null,
                run: {
                  id: "wfr_demo",
                  source: "export default function inlineSecretWorkflow() {}",
                },
              },
            },
          },
          {
            type: "tool-result",
            toolCallId: "call-attach",
            toolName: "attach_file",
            output: {
              type: "content",
              value: [
                { type: "text", text: `[Attachment prepared: ${planReviewEnvelope}]` },
                { type: "media", mediaType: "image/png", data: PNG_BASE64 },
              ],
            } as unknown as ToolResultPart["output"],
          },
        ],
      },
    ];

    const step = await prepareStep({ messages: stepMessages, stepNumber: 1 });
    const sent = step?.messages;
    expect(sent).toBeDefined();
    if (!sent) return;
    const serialized = JSON.stringify(sent);
    expect(serialized).not.toContain("<mux_plan_review>");
    expect(serialized).toContain("<quoted_mux_plan_review>");
    // The existing per-step transforms still run on the same pass.
    expect(serialized).not.toContain("inlineSecretWorkflow");
    const syntheticUser = sent.find(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image")
    );
    expect(syntheticUser).toBeDefined();
    const imagePart =
      syntheticUser && Array.isArray(syntheticUser.content)
        ? syntheticUser.content.find((part) => part.type === "image")
        : undefined;
    // Media bytes are never touched by the string rewrite.
    expect(imagePart?.type === "image" ? imagePart.image : undefined).toBe(PNG_BASE64);
  });
});

describe("StreamManager - mid-turn thinking override", () => {
  type StreamTextOptions = Parameters<typeof aiSdk.streamText>[0];
  type StreamEndEvent = Extract<TurnEngineEvent, { type: "stream-end" }>;
  type Attempt = (options: StreamTextOptions) => AsyncGenerator<unknown, void, unknown>;

  const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
  const messages: ModelMessage[] = [{ role: "user", content: "hello" }];
  const routed = {
    status: "routed" as const,
    tierId: "hard",
    model: "openai:gpt-4.1-mini",
    requestedFallbackModel: "openai:gpt-4.1-mini",
  };
  const thinkingRouted = { ...routed, thinkingLevel: "low" as const };

  async function* answer(): AsyncGenerator<unknown, void, unknown> {
    await Promise.resolve();
    yield { type: "text-delta", text: "done" };
    yield { type: "finish", finishReason: "stop" };
  }

  let turnCounter = 0;

  /**
   * Runs one turn through startStream. Each provider attempt (initial request,
   * then a fallback) gets the streamText options StreamManager built for it.
   */
  async function runTurn(
    options: Partial<TurnExecutionOptions>,
    attempts: Attempt[]
  ): Promise<{ calls: StreamTextOptions[]; streamEnd: StreamEndEvent | undefined }> {
    const calls: StreamTextOptions[] = [];
    const pending = [...attempts];
    const events: TurnEngineEvent[] = [];
    const streamManager = createStreamManagerForTests(historyService, {
      eventSink: (event) => {
        events.push(event);
      },
      streamText: fakeStreamText((streamTextOptions) => {
        calls.push(streamTextOptions);
        const attempt = pending.shift();
        if (!attempt) throw new Error(`Unexpected provider attempt ${calls.length}`);
        return createStreamResultForTests(attempt(streamTextOptions));
      }),
    });
    turnCounter += 1;
    const workspaceId = `thinking-override-${turnCounter}`;
    const messageId = `${workspaceId}-message`;
    await appendPartialAssistantForTests(workspaceId, messageId, 1);
    const result = await streamManager.startStream(
      testStartOptions({
        workspaceId,
        messageId,
        model,
        messages,
        providedRuntimeTempDir: "",
        ...options,
      })
    );
    if (!result.success) throw new Error("Expected stream to start");
    const completion = await result.data.completion;
    expect(completion.status).toBe("completed");
    expect(pending).toEqual([]);
    return {
      calls,
      streamEnd: events.find((event): event is StreamEndEvent => event.type === "stream-end"),
    };
  }

  /**
   * One provider attempt that prepares each scripted step (running `before`
   * first, as a session write between steps would) and then answers.
   */
  function stepsThenAnswer(
    steps: Array<{ messages: ModelMessage[]; stepNumber?: number; before?: () => void }>,
    results: PreparedStepForTests[]
  ): Attempt {
    return async function* (options) {
      for (const step of steps) {
        step.before?.();
        results.push(
          stepSettingsForTests(
            await prepareStepForTests(options, step.messages, step.stepNumber ?? 1)
          )
        );
      }
      yield* answer();
    };
  }

  test("applies a pending override in place: same object identity, old keys deleted, level recorded", async () => {
    const state: ActiveTurnThinkingOverride = { pending: "high" };
    const originalProviderOptions: Record<string, unknown> = {
      anthropic: { effort: "low", thinking: { type: "enabled", budgetTokens: 4000 } },
      staleNamespace: { key: "must-be-deleted" },
    };
    const rebuilt = { anthropic: { effort: "high", thinking: { type: "enabled" } } };
    const rebuild = mock((level: string) =>
      level === "high" ? { effectiveLevel: "high" as const, providerOptions: rebuilt } : null
    );
    const results: PreparedStepForTests[] = [];

    const { calls, streamEnd } = await runTurn(
      {
        providerOptions: originalProviderOptions,
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
      },
      [stepsThenAnswer([{ messages }, { messages }], results)]
    );

    // Rebuilt options are returned for the step (defense in depth) …
    expect(results[0]?.providerOptions).toEqual(rebuilt);
    // … and the object streamText captured is replaced IN PLACE (same identity),
    // deleting keys the SDK's deep-merge could never remove.
    expect(calls[0]?.providerOptions as unknown).toBe(originalProviderOptions);
    expect(originalProviderOptions).toEqual(rebuilt);
    // Consume-once bookkeeping, and the applied level lands on the turn's record.
    expect(state.pending).toBeUndefined();
    expect(state.applied).toBe("high");
    expect(streamEnd?.metadata.thinkingLevel).toBe("high");
    // Without a new pending value the next step is a no-op again.
    expect(results[1]).toBeUndefined();
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  test("clears pending without touching options when the rebuild reports not-applicable", async () => {
    const state: ActiveTurnThinkingOverride = { pending: "off" };
    const rebuild = mock(() => null);
    const results: PreparedStepForTests[] = [];

    const { calls, streamEnd } = await runTurn(
      {
        providerOptions: { xai: { some: "config" } },
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
      },
      [stepsThenAnswer([{ messages }, { messages }], results)]
    );

    expect(results).toEqual([undefined, undefined]);
    expect(calls[0]?.providerOptions).toEqual({ xai: { some: "config" } });
    // Consume-once: a skipped application must not retry on every later step.
    expect(state.pending).toBeUndefined();
    expect(state.applied).toBeUndefined();
    expect(streamEnd?.metadata.thinkingLevel).toBeUndefined();
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  // #5279: an override consumed before the turn's first provider request resolves as at
  // turn start (Sonnet 5.5 "off" may then send between_tools); any later one is mid-turn.
  function recordingRebuild() {
    return mock((level: ThinkingLevel, _beforeFirstStep?: boolean) => ({
      effectiveLevel: level,
      providerOptions: { anthropic: { effort: level } },
    }));
  }

  test("tells the rebuild whether the turn's first provider request is still unsent", async () => {
    const state: ActiveTurnThinkingOverride = { pending: "off" };
    const rebuild = recordingRebuild();

    await runTurn(
      {
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
      },
      [
        stepsThenAnswer(
          [
            { messages, stepNumber: 0 },
            { messages, stepNumber: 1, before: () => (state.pending = "high") },
          ],
          []
        ),
      ]
    );

    expect(rebuild.mock.calls).toEqual([
      ["off", true],
      ["high", false],
    ]);
  });

  // #5286: a turn that published a Token Budget stage sends the payload the stage counted as its
  // first request. A change written after that count waits for step 1, where it resolves as a
  // mid-turn change; a reply that ends at step 0 never applies it in this turn.
  test.each<{ steps: number; calls: Array<[ThinkingLevel, boolean]> }>([
    { steps: 2, calls: [["off", false]] },
    { steps: 1, calls: [] },
  ])(
    "a stage turn holds a pending change until after its first request ($steps steps)",
    async ({ steps, calls }) => {
      const state: ActiveTurnThinkingOverride = { pending: "off", holdBeforeFirstRequest: true };
      const rebuild = recordingRebuild();
      const firstStepRebuild = mock(() => Promise.resolve({ messages }));
      const results: PreparedStepForTests[] = [];

      await runTurn(
        {
          thinkingOverrideState: state,
          rebuildProviderOptionsForThinkingLevel:
            rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
          rebuildFirstStepForThinkingLevel:
            firstStepRebuild as unknown as TurnExecutionOptions["rebuildFirstStepForThinkingLevel"],
        },
        [
          stepsThenAnswer(
            [
              { messages, stepNumber: 0 },
              { messages, stepNumber: 1 },
            ].slice(0, steps),
            results
          ),
        ]
      );

      // Step 0 sends the counted payload: no options rebuild, no message rebuild.
      expect(results[0]).toBeUndefined();
      expect(firstStepRebuild).not.toHaveBeenCalled();
      expect(rebuild.mock.calls).toEqual(calls);
      expect(state.pending).toBe(steps === 1 ? "off" : undefined);
    }
  );

  test("a fallback stream's step 0 is not the turn's first provider request", async () => {
    const holder: ActiveTurnThinkingOverride = {};
    const fallbackRebuild = recordingRebuild();
    const prepare = mock((nextModelString: string) =>
      Promise.resolve(
        Ok({
          model: createTestLanguageModel("fallback-model"),
          modelString: nextModelString,
          messages: [],
          system: "fallback system",
          tools: undefined,
          rebuildProviderOptionsForThinkingLevel:
            fallbackRebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        })
      )
    );

    await runTurn(
      {
        model: createTestLanguageModel("refused-model"),
        modelString: KNOWN_MODELS.SONNET.id,
        thinkingOverrideState: holder,
        rebuildProviderOptionsForThinkingLevel: recordingRebuild(),
        modelFallback: { chain: [KNOWN_MODELS.GPT.id], prepare },
      },
      [
        async function* (options) {
          await prepareStepForTests(options, messages, 0);
          yield { type: "finish", finishReason: "content-filter", rawFinishReason: "refusal" };
        },
        async function* (options) {
          // A slider write racing the fallback's first step, after prepare() folded pending.
          holder.pending = "off";
          await prepareStepForTests(options, messages, 0);
          yield* answer();
        },
      ]
    );

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(fallbackRebuild.mock.calls).toEqual([["off", false]]);
  });

  test("startStream normalizes providerOptions to a stable mutable object only when a rebuild closure exists", async () => {
    // Without the closure, an absent providerOptions stays absent (no behavior change).
    const plain = await runTurn({}, [stepsThenAnswer([], [])]);
    expect(plain.calls[0]?.providerOptions).toBeUndefined();

    // With the closure, undefined normalizes to the object streamText() captures,
    // so the in-place rebuild at prepareStep time reaches the SDK's per-step merge.
    const state: ActiveTurnThinkingOverride = { pending: "high" };
    const rebuilt = { anthropic: { effort: "high" } };
    const normalized = await runTurn(
      {
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel: () => ({
          effectiveLevel: "high",
          providerOptions: rebuilt,
        }),
      },
      [stepsThenAnswer([{ messages }], [])]
    );
    expect(normalized.calls[0]?.providerOptions).toEqual(rebuilt);
    expect(state.applied).toBe("high");
  });

  // Auto-set thinking escalation (autoThinkingEscalation.ts) rides the same override.
  function stuckTranscript(): ModelMessage[] {
    const failing = (index: number): ModelMessage[] => [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: `call-${index}`, toolName: "bash", input: { c: index } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call-${index}`,
            toolName: "bash",
            output: { type: "json", value: { success: false, error: "boom" } },
          },
        ],
      },
    ];
    return [{ role: "user", content: "fix it" }, ...failing(0), ...failing(1), ...failing(2)];
  }
  // Three more failing steps after the first raise's judged steps.
  const longerStuckTranscript = () => [...stuckTranscript(), ...stuckTranscript().slice(1)];

  function escalatingRebuild(clamp: (level: string) => string = (level) => level) {
    return mock((level: string) => ({
      effectiveLevel: clamp(level) as ThinkingLevel,
      providerOptions: { anthropic: { effort: clamp(level) } },
    }));
  }

  test("a stuck Auto-set thinking level escalates through the rebuild and records provenance", async () => {
    const state: ActiveTurnThinkingOverride = {};
    const rebuild = escalatingRebuild();
    const results: PreparedStepForTests[] = [];
    const transcript = stuckTranscript();

    const { streamEnd } = await runTurn(
      {
        providerOptions: {},
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        initialMetadata: { autoModelRouting: thinkingRouted },
      },
      [
        stepsThenAnswer(
          [
            { messages: transcript, stepNumber: 3 },
            { messages: transcript, stepNumber: 4 },
          ],
          results
        ),
      ]
    );

    expect(results[0]?.providerOptions).toEqual({ anthropic: { effort: "medium" } });
    expect(state.applied).toBe("medium");
    expect(streamEnd?.metadata.autoModelRouting?.escalations).toMatchObject([
      { step: 4, from: "low", to: "medium" },
    ]);
    // The judged steps do not fire again, and the user never touched the slider.
    expect(results[1]).toBeUndefined();
    expect(state.manual).toBeUndefined();
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  test("a slider move this turn disables Auto's escalation", async () => {
    const rebuild = mock(() => null);
    const results: PreparedStepForTests[] = [];

    const { streamEnd } = await runTurn(
      {
        providerOptions: {},
        thinkingOverrideState: { manual: true, applied: "off" },
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        initialMetadata: { autoModelRouting: thinkingRouted },
      },
      [stepsThenAnswer([{ messages: stuckTranscript(), stepNumber: 3 }], results)]
    );

    expect(results).toEqual([undefined]);
    expect(rebuild).not.toHaveBeenCalled();
    expect(streamEnd?.metadata.autoModelRouting?.escalations).toBeUndefined();
  });

  test("a raise a sparse ladder clamps upward is recorded at the level that applied", async () => {
    const state: ActiveTurnThinkingOverride = {};
    // The model offers low, high and xhigh: the requested medium lands on high.
    const rebuild = escalatingRebuild((level) => (level === "medium" ? "high" : level));
    const results: PreparedStepForTests[] = [];

    const { streamEnd } = await runTurn(
      {
        providerOptions: {},
        thinkingOverrideState: state,
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        initialMetadata: { autoModelRouting: thinkingRouted },
      },
      [
        stepsThenAnswer(
          [
            { messages: stuckTranscript(), stepNumber: 3 },
            { messages: longerStuckTranscript(), stepNumber: 6 },
          ],
          results
        ),
      ]
    );

    expect(results[0]?.providerOptions).toEqual({ anthropic: { effort: "high" } });
    // Provenance names the level the turn now runs at, and the ladder continues from it.
    expect(rebuild.mock.calls.map(([level]) => level)).toEqual(["medium", "xhigh"]);
    expect(state.applied).toBe("xhigh");
    expect(streamEnd?.metadata.autoModelRouting?.escalations).toMatchObject([
      { step: 4, from: "low", to: "high" },
      { from: "high", to: "xhigh" },
    ]);
  });

  test("a raise the model ceiling clamps away is not provenance and ends further attempts", async () => {
    // The model tops out at high: the rebuild reports the clamped level as a no-op.
    const rebuild = mock(() => null);
    const results: PreparedStepForTests[] = [];

    const { streamEnd } = await runTurn(
      {
        providerOptions: {},
        thinkingOverrideState: {},
        rebuildProviderOptionsForThinkingLevel:
          rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        initialMetadata: { autoModelRouting: { ...routed, thinkingLevel: "high" } },
      },
      [
        stepsThenAnswer(
          [
            { messages: stuckTranscript(), stepNumber: 3 },
            // Three more failures would qualify again; the exhausted state stops the retry.
            { messages: longerStuckTranscript(), stepNumber: 6 },
          ],
          results
        ),
      ]
    );

    expect(results).toEqual([undefined, undefined]);
    expect(streamEnd?.metadata.autoModelRouting?.escalations).toBeUndefined();
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  test("startStream arms escalation only for an Auto-set thinking level, lands raises on the stream-end record, and reports live routing to the session", async () => {
    const cases = [
      { name: "thinking", autoModelRouting: thinkingRouted, sliderMove: false },
      { name: "model-only", autoModelRouting: routed, sliderMove: false },
      // The user moved the slider after the raise: Auto's claim (level and raises) is withdrawn.
      { name: "manual", autoModelRouting: thinkingRouted, sliderMove: true },
    ];
    const outcomes: Record<
      string,
      {
        levels: string[];
        streamEnd: StreamEndEvent | undefined;
        sessionSaw: LiveTurnRouting[];
      }
    > = {};
    for (const testCase of cases) {
      const sessionSaw: LiveTurnRouting[] = [];
      const holder: ActiveTurnThinkingOverride = {
        onLiveRoutingChanged: (live) => sessionSaw.push(live),
      };
      const rebuild = escalatingRebuild();
      const { streamEnd } = await runTurn(
        {
          tools: {},
          thinkingOverrideState: holder,
          rebuildProviderOptionsForThinkingLevel:
            rebuild as unknown as RebuildProviderOptionsForThinkingLevel,
          initialMetadata: { autoModelRouting: testCase.autoModelRouting },
        },
        [
          stepsThenAnswer(
            [
              { messages: stuckTranscript(), stepNumber: 3 },
              ...(testCase.sliderMove
                ? [
                    {
                      messages: stuckTranscript(),
                      stepNumber: 4,
                      before: () => {
                        // What the session's slider setter writes.
                        holder.manual = true;
                        holder.pending = "max";
                      },
                    },
                  ]
                : []),
            ],
            []
          ),
        ]
      );
      outcomes[testCase.name] = {
        levels: rebuild.mock.calls.map(([level]) => level),
        streamEnd,
        sessionSaw,
      };
    }

    const raise = { step: 4, from: "low", to: "medium" };
    // Armed streams raise the stuck turn; the model-only route never asks the rebuild.
    expect(outcomes.thinking?.levels).toEqual(["medium"]);
    expect(outcomes["model-only"]?.levels).toEqual([]);
    expect(outcomes.manual?.levels).toEqual(["medium", "max"]);

    expect(outcomes.thinking?.streamEnd?.metadata.autoModelRouting).toMatchObject({
      thinkingLevel: "low",
      escalations: [raise],
    });
    expect(
      outcomes["model-only"]?.streamEnd?.metadata.autoModelRouting?.escalations
    ).toBeUndefined();
    const manual = outcomes.manual?.streamEnd?.metadata;
    expect(manual?.thinkingLevel).toBe("max");
    expect(manual?.autoModelRouting?.tierId).toBe("hard");
    expect(manual?.autoModelRouting?.thinkingLevel).toBeUndefined();
    expect(manual?.autoModelRouting?.escalations).toBeUndefined();
    // The session's live-routing sink saw the same record each change landed on.
    expect(outcomes.thinking?.sessionSaw.at(-1)?.autoModelRouting).toMatchObject({
      thinkingLevel: "low",
      escalations: [raise],
    });
    expect(outcomes["model-only"]?.sessionSaw).toEqual([]);
    const manualLive = outcomes.manual?.sessionSaw.at(-1);
    expect(manualLive?.thinkingLevel).toBe("max");
    expect(manualLive?.autoModelRouting).not.toHaveProperty("thinkingLevel");
    expect(manualLive?.autoModelRouting).not.toHaveProperty("escalations");
  });

  test("model fallback folds the pending override into prepare() and rebinds holder + closure on the swapped request", async () => {
    const fallbackModel = KNOWN_MODELS.GPT.id;
    const fallbackLanguageModel = createTestLanguageModel("fallback-model");
    // The refused model's ceiling retires Auto's first raise on that model.
    const refusedRebuild = mock(() => null);
    const fallbackRebuild = escalatingRebuild();
    const prepareOptions: Array<ModelFallbackPrepareOptions | undefined> = [];
    const prepare = mock((nextModelString: string, options?: ModelFallbackPrepareOptions) => {
      prepareOptions.push(options);
      return Promise.resolve(
        Ok({
          model: fallbackLanguageModel,
          modelString: nextModelString,
          messages: [],
          system: "fallback system",
          tools: undefined,
          thinkingLevel: "high" as const,
          rebuildProviderOptionsForThinkingLevel:
            fallbackRebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        })
      );
    });
    const sessionSaw: LiveTurnRouting[] = [];
    const holder: ActiveTurnThinkingOverride = {
      onLiveRoutingChanged: (live) => sessionSaw.push(live),
    };
    let atFallbackStart: { live?: LiveTurnRouting; pending?: string; applied?: string } = {};

    const { calls } = await runTurn(
      {
        model: createTestLanguageModel("refused-model"),
        modelString: KNOWN_MODELS.SONNET.id,
        thinkingOverrideState: holder,
        rebuildProviderOptionsForThinkingLevel:
          refusedRebuild as unknown as RebuildProviderOptionsForThinkingLevel,
        initialMetadata: {
          autoModelRouting: {
            status: "routed",
            tierId: "hard",
            model: KNOWN_MODELS.SONNET.id,
            requestedFallbackModel: KNOWN_MODELS.SONNET.id,
            thinkingLevel: "low",
          },
        },
        modelFallback: { chain: [fallbackModel], prepare },
      },
      [
        async function* (options) {
          await prepareStepForTests(options, stuckTranscript(), 3);
          // A pending override that never got a next step on the refusing
          // stream: the fallback hop must not silently revert it.
          holder.pending = "high";
          yield { type: "finish", finishReason: "content-filter", rawFinishReason: "refusal" };
        },
        async function* (options) {
          atFallbackStart = {
            live: sessionSaw.at(-1),
            pending: holder.pending,
            applied: holder.applied,
          };
          // The next raise climbs from the level the fallback runs at, not the
          // refused model's, and the refused model's ceiling no longer retires it.
          await prepareStepForTests(options, longerStuckTranscript(), 6);
          yield* answer();
        },
      ]
    );

    expect(calls).toHaveLength(2);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepareOptions[0]?.thinkingLevelOverride).toBe("high");
    // Pending was folded into the fallback baseline (consumed, kept as applied).
    expect(atFallbackStart.pending).toBeUndefined();
    expect(atFallbackStart.applied).toBe("high");
    // The session learns what the stream runs on now: the fallback model and the level the
    // fallback preparation clamped Auto's claim to.
    expect(atFallbackStart.live).toEqual({
      model: fallbackModel,
      thinkingLevel: "high",
      autoModelRouting: {
        status: "routed",
        tierId: "hard",
        model: fallbackModel,
        requestedFallbackModel: KNOWN_MODELS.SONNET.id,
        thinkingLevel: "high",
      },
    });
    // The swapped request carries the SAME holder and the fallback-bound rebuild closure.
    expect(refusedRebuild).toHaveBeenCalledTimes(1);
    expect(fallbackRebuild.mock.calls.map(([level]) => level)).toEqual(["xhigh"]);
    expect(holder.applied).toBe("xhigh");
  });
});
