import { describe, test, expect, afterEach, mock } from "bun:test";
import type { EndedBridgeCallRecord } from "@/common/types/stream";
import type { StreamStopCause } from "@/common/types/streamStopCause";
import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import { StreamEndEventSchema } from "@/common/orpc/schemas/stream";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { TurnExecutionOptions } from "./streamManager";
import { withResultCalls } from "./tools/bashResultCalls";
import { tool } from "ai";
import { z } from "zod";
import {
  createStreamManagerForTests,
  fakeStreamText,
  onTurnEngineEvent,
} from "./streamManager.testHarness";
import { createAgentSessionHarness } from "./agentSession.testHarness";
import {
  installStreamManagerTestHistory,
  historyService,
  createTestLanguageModel,
  TEST_STREAM_MODEL_ID,
  appendPartialAssistantForTests,
  createStreamResultForTests,
  testStartOptions,
} from "./streamManager.suite.testHarness";

installStreamManagerTestHistory();

describe("StreamManager - stopWhen configuration", () => {
  type StopWhenCondition = (options: { steps: unknown[] }) => boolean | Promise<boolean>;
  type StreamEndMetadataForTests = ReturnType<typeof StreamEndEventSchema.parse>["metadata"];

  interface StopWhenTurnForTests {
    /** The stopWhen conditions startStream handed to streamText, in order. */
    stopWhen: StopWhenCondition[];
    /** Lets the held stream finish and returns its stream-end metadata. */
    finish: (finishReason?: string) => Promise<StreamEndMetadataForTests>;
    /** Stops the stream instead of finishing it; resolves once the turn has ended. */
    stop: () => Promise<void>;
  }

  let stopWhenTurnCounter = 0;
  const openTurns: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    for (const finish of openTurns.splice(0)) await finish();
  });

  /**
   * Starts a turn through startStream with an injected streamText that captures
   * the real stopWhen conditions. The stream holds after its first text part so
   * a stop cause recorded by a condition lands on the stream-end record.
   */
  async function startStopWhenTurnForTests(
    options: Partial<TurnExecutionOptions> & { workspaceId?: string } = {}
  ): Promise<StopWhenTurnForTests> {
    stopWhenTurnCounter += 1;
    const workspaceId = options.workspaceId ?? `stop-when-${stopWhenTurnCounter}`;
    const messageId = `${workspaceId}-message`;
    let finishReason = "stop";
    const release = Promise.withResolvers<void>();
    const streamText = mock((_options: { stopWhen?: unknown }) =>
      createStreamResultForTests(
        (async function* () {
          await Promise.resolve();
          yield { type: "text-delta", text: "Intermediate result" };
          await release.promise;
          yield { type: "finish", finishReason };
        })()
      )
    );
    const streamManager = createStreamManagerForTests(historyService, {
      streamText: fakeStreamText(streamText),
    });
    const streamEnds: unknown[] = [];
    onTurnEngineEvent(streamManager, "stream-end", (event) => streamEnds.push(event));
    await appendPartialAssistantForTests(workspaceId, messageId, 1);
    const result = await streamManager.startStream(
      testStartOptions({
        model: createTestLanguageModel(),
        providedRuntimeTempDir: "",
        ...options,
        workspaceId,
        messageId,
      })
    );
    if (!result.success) throw new Error("Expected stream to start");
    const completion = result.data.completion;
    let finished: Promise<StreamEndMetadataForTests> | undefined;
    const finish = (reason = "stop") => {
      finished ??= (async () => {
        finishReason = reason;
        release.resolve();
        await completion;
        expect(streamEnds).toHaveLength(1);
        return StreamEndEventSchema.parse(streamEnds[0]).metadata;
      })();
      return finished;
    };
    openTurns.push(finish);
    const stopWhen = streamText.mock.calls[0]?.[0]?.stopWhen;
    if (!Array.isArray(stopWhen))
      throw new Error("Expected startStream to pass stopWhen conditions");
    // The SDK types conditions over full StepResults; these tests feed the fields they read.
    const stop = async () => {
      openTurns.splice(openTurns.indexOf(finish), 1);
      const stopped = streamManager.stopStream(workspaceId, { abortReason: "system" });
      release.resolve();
      await Promise.all([stopped, completion]);
    };
    return { stopWhen: stopWhen as StopWhenCondition[], finish, stop };
  }

  async function requiredToolConditionForTests(toolPolicy: ToolPolicy): Promise<StopWhenCondition> {
    const {
      stopWhen: [, , requiredToolCondition],
    } = await startStopWhenTurnForTests({ hasQueuedMessages: () => false, toolPolicy });
    return requiredToolCondition;
  }

  function stepsWithToolResult(toolName: string, output: unknown): { steps: unknown[] } {
    return { steps: [{ toolResults: [{ toolName, output }] }] };
  }

  test("persists the queue stop decision after the session clears the cutter", async () => {
    const { session, cleanup } = await createAgentSessionHarness({ workspaceId: "stop-decision" });
    try {
      const correlation = {
        type: "workspace-turn-task" as const,
        taskHandleId: "wst_test",
        ownerWorkspaceId: "owner",
        turnId: "execution",
      };
      session.queueMessage("continue", {
        model: TEST_STREAM_MODEL_ID,
        agentId: "exec",
        muxMetadata: correlation,
      });
      const turn = await startStopWhenTurnForTests({
        workspaceId: "stop-decision",
        getQueuedInputStopCause: session.getQueuedInputStopCause.bind(session),
      });
      const cause = session.getQueuedInputStopCause();
      expect(cause).toMatchObject({ kind: "queued-input", muxMetadata: correlation });
      const [, stop] = turn.stopWhen;
      expect(await stop({ steps: [] })).toBe(true);
      session.clearQueue();
      session.queueMessage("replacement");
      expect(session.getQueuedInputStopCause()?.entryId).not.toBe(
        cause?.kind === "queued-input" ? cause.entryId : undefined
      );
      // The stop decision recorded when the condition fired survives the queue change.
      expect((await turn.finish("tool-calls")).stopCause).toEqual(cause);
      const history = await historyService.getHistoryFromLatestBoundary("stop-decision");
      expect(history.success).toBe(true);
      if (!history.success) throw new Error(history.error);
      expect(MuxMessageSchema.parse(history.data.at(-1)).metadata?.stopCause).toEqual(cause);
    } finally {
      session.clearQueue();
      await session.dispose();
      await cleanup();
    }
  });

  const downgradeCases: Array<{
    cause: StreamStopCause;
    expected: string;
    options: Partial<TurnExecutionOptions>;
    condition: number;
    steps: { steps: unknown[] };
  }> = [
    {
      cause: { kind: "required-tool" },
      expected: "stop",
      options: { toolPolicy: [{ regex_match: "agent_report", action: "require" }] },
      condition: 2,
      steps: stepsWithToolResult("agent_report", { success: true }),
    },
    {
      cause: { kind: "queued-input", entryId: "pending-input" },
      expected: "tool-calls",
      options: {
        getQueuedInputStopCause: () => ({ kind: "queued-input", entryId: "pending-input" }),
      },
      condition: 1,
      steps: { steps: [] },
    },
  ];
  test.each(downgradeCases)(
    "persists a downgrade-compatible finish for $cause.kind",
    async ({ cause, expected, options, condition, steps }) => {
      const workspaceId = "finish-compatibility";
      const turn = await startStopWhenTurnForTests({
        workspaceId,
        hasQueuedMessages: () => false,
        ...options,
      });
      expect(await turn.stopWhen[condition](steps)).toBe(true);
      expect((await turn.finish("tool-calls")).finishReason).toBe(expected);
      const history = await historyService.getHistoryFromLatestBoundary(workspaceId);
      if (!history.success) throw new Error(history.error);
      expect(history.data.at(-1)?.metadata?.finishReason).toBe(expected);
      expect(history.data.at(-1)?.metadata?.stopCause).toEqual(cause);
    }
  );

  test("a settled step queues waiting input before the queued-input check", async () => {
    let queued = false;
    const turn = await startStopWhenTurnForTests({
      queueSettledStepInput: () => {
        queued = true;
        return Promise.resolve();
      },
      getQueuedInputStopCause: () =>
        queued ? { kind: "queued-input", entryId: "settled-step-input" } : undefined,
    });
    expect(await turn.stopWhen[1]({ steps: [] })).toBe(true);
    expect((await turn.finish("tool-calls")).stopCause).toEqual({
      kind: "queued-input",
      entryId: "settled-step-input",
    });
  });

  // Whoever stops the stream can hold what the waiting input needs (a history lock), and the
  // stream ends only once its stop conditions return.
  test("a settled step stops waiting for input to queue once the stream is stopped", async () => {
    const turn = await startStopWhenTurnForTests({
      queueSettledStepInput: () => new Promise<void>(() => undefined),
      getQueuedInputStopCause: () => undefined,
      hasQueuedMessages: () => false,
    });
    const decision = turn.stopWhen[1]({ steps: [] });
    const stopped = turn.stop();
    expect(await decision).toBe(false);
    await stopped;
  });

  test("records required-tool completion instead of a queued replacement", async () => {
    const turn = await startStopWhenTurnForTests({
      toolPolicy: [{ regex_match: "agent_report", action: "require" }],
      getQueuedInputStopCause: () => ({ kind: "queued-input", entryId: "replacement" }),
    });
    const [, queueStop, requiredStop] = turn.stopWhen;
    const step = stepsWithToolResult("agent_report", { success: true });
    expect(await queueStop(step)).toBe(false);
    expect(await requiredStop(step)).toBe(true);
    expect((await turn.finish("tool-calls")).stopCause?.kind).toBe("required-tool");
  });

  test("returns step-cap and queued-message conditions with no policy", async () => {
    let queued = false;
    const { stopWhen } = await startStopWhenTurnForTests({ hasQueuedMessages: () => queued });
    expect(stopWhen).toHaveLength(3);

    const [maxStepCondition, queuedMessageCondition, requiredToolCondition] = stopWhen;
    expect(maxStepCondition({ steps: new Array(99999) })).toBe(false);
    expect(maxStepCondition({ steps: new Array(100000) })).toBe(true);

    expect(await queuedMessageCondition({ steps: [] })).toBe(false);
    queued = true;
    expect(await queuedMessageCondition({ steps: [] })).toBe(true);
    expect(requiredToolCondition(stepsWithToolResult("agent_report", { success: true }))).toBe(
      false
    );
  });

  test.each(["warn", "rollover"] as const)(
    "budget %s stops with only turn-end input queued and evaluates settled fallback usage",
    async (decision) => {
      const onStepSettled = mock<NonNullable<TurnExecutionOptions["onStepSettled"]>>(() =>
        Promise.resolve({ decision })
      );
      const sessionHistory = tool({ inputSchema: z.object({}) });
      const {
        stopWhen: [, stop],
      } = await startStopWhenTurnForTests({
        // The ordinary queue condition must be false; the budget decision itself stops the SDK.
        hasQueuedMessages: (mode?: "tool-end" | "turn-end") => mode === "turn-end",
        onStepSettled,
        modelString: "anthropic:claude-sonnet-4-5",
        tools: { session_history: sessionHistory },
      });
      const providerMetadata = { anthropic: { cacheCreationInputTokens: 20 } };
      expect(
        await stop({
          steps: [
            {
              usage: {
                inputTokens: 90,
                outputTokens: 10,
                totalTokens: 100,
                inputTokenDetails: { cacheReadTokens: 40 },
                outputTokenDetails: { reasoningTokens: 3 },
              },
              providerMetadata,
              toolResults: [
                { toolName: "bash", output: "first sibling" },
                { toolName: "file_read", output: "x".repeat(40_000) },
              ],
            },
          ],
        })
      ).toBe(true);
      expect(onStepSettled).toHaveBeenCalledTimes(1);
      const settled = onStepSettled.mock.calls[0][0];
      expect(settled).toMatchObject({
        model: "anthropic:claude-sonnet-4-5",
        usage: { inputTokens: 90, outputTokens: 10, cachedInputTokens: 40, reasoningTokens: 3 },
        providerMetadata,
        sessionHistoryAvailable: true,
      });
      expect(settled.toolResultChars).toBeGreaterThan(40_000);
      expect(settled.newContextRequested).toBe(false);
    }
  );

  test.each([
    ["warn", "continue-entry"],
    ["rollover", "continue-entry"],
    ["block", undefined],
  ] as const)(
    "budget %s binds the session's designated continuation into the stop cause",
    async (decision, expectedEntryId) => {
      const turn = await startStopWhenTurnForTests({
        hasQueuedMessages: () => false,
        // The session names its successor with the decision; a blocked stop hands over to none.
        onStepSettled: () => Promise.resolve({ decision, continuationEntryId: "continue-entry" }),
        modelString: "anthropic:claude-sonnet-4-5",
      });
      const [, stop] = turn.stopWhen;
      const step = { steps: [{ usage: undefined, toolResults: [] }] };
      if (decision === "block") {
        let thrown: unknown;
        try {
          await stop(step);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
      } else {
        expect(await stop(step)).toBe(true);
      }
      expect((await turn.finish("tool-calls")).stopCause).toEqual({
        kind: "context-budget",
        decision,
        ...(expectedEntryId != null ? { continuationEntryId: expectedEntryId } : {}),
      });
    }
  );

  test("a budget stop keeps the stop cause an earlier condition recorded for the step", async () => {
    const turn = await startStopWhenTurnForTests({
      hasQueuedMessages: () => false,
      onStepSettled: () => Promise.resolve({ decision: "rollover", continuationEntryId: "next" }),
      modelString: "anthropic:claude-sonnet-4-5",
    });
    const [stepCap, budgetStop] = turn.stopWhen;
    const steps = Array.from({ length: 100000 }, () => ({ usage: undefined, toolResults: [] }));
    // The SDK runs every condition for a step: the step cap records its cause first.
    expect(await stepCap({ steps })).toBe(true);
    expect(await budgetStop({ steps })).toBe(true);
    expect((await turn.finish("tool-calls")).stopCause).toEqual({ kind: "step-limit" });
  });

  test("a settled successful new_context result is reported alongside its siblings", async () => {
    const onStepSettled = mock<NonNullable<TurnExecutionOptions["onStepSettled"]>>(() =>
      Promise.resolve({ decision: "rollover" })
    );
    const {
      stopWhen: [, stop],
    } = await startStopWhenTurnForTests({
      hasQueuedMessages: () => false,
      onStepSettled,
      modelString: "anthropic:claude-sonnet-4-5",
      tools: { session_history: tool({ inputSchema: z.object({}) }) },
    });
    const settle = (output: unknown) =>
      stop({
        steps: [
          {
            usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
            toolResults: [
              { toolName: "bash", output: "side effect done" },
              { toolName: "new_context", output },
            ],
          },
        ],
      });
    expect(await settle({ success: true, status: "scheduled", message: "ok" })).toBe(true);
    expect(onStepSettled.mock.calls[0][0].newContextRequested).toBe(true);
    // Even a policy that "requires" new_context cannot turn its success into a terminal
    // completion that would skip the settled-step callback.
    const {
      stopWhen: [, stopRequired, required],
    } = await startStopWhenTurnForTests({
      hasQueuedMessages: () => false,
      onStepSettled,
      modelString: "anthropic:claude-sonnet-4-5",
      tools: { session_history: tool({ inputSchema: z.object({}) }) },
      toolPolicy: [{ regex_match: "new_context", action: "require" }],
    });
    const requiredSteps = {
      steps: [
        {
          usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
          toolResults: [
            { toolName: "new_context", output: { success: true, status: "scheduled" } },
          ],
        },
      ],
    };
    expect(required(requiredSteps)).toBe(false);
    expect(await stopRequired(requiredSteps)).toBe(true);
    expect(onStepSettled.mock.calls.at(-1)?.[0].newContextRequested).toBe(true);
    // A failed or error-shaped result is not a request.
    await settle({ success: false, error: "denied" });
    expect(onStepSettled.mock.calls.at(-1)?.[0].newContextRequested).toBe(false);
  });

  // Bash-only: the model's only local tool is bash, and new_context runs through `xum tool`.
  test("bash-only: a bash result carrying its new_context request asks for the rollover", async () => {
    const onStepSettled = mock<NonNullable<TurnExecutionOptions["onStepSettled"]>>(() =>
      Promise.resolve({ decision: "rollover" })
    );
    const {
      stopWhen: [, stop],
    } = await startStopWhenTurnForTests({
      hasQueuedMessages: () => false,
      onStepSettled,
      modelString: "anthropic:claude-sonnet-4-5",
      tools: { bash: tool({ inputSchema: z.object({}) }) },
      bridgedTools: {
        session_history: tool({ inputSchema: z.object({}) }),
        new_context: tool({ inputSchema: z.object({}) }),
      },
    });
    const settle = (output: unknown) =>
      stop({
        steps: [
          {
            usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
            toolResults: [{ toolName: "bash", output }],
          },
        ],
      });
    const ran = { success: true, output: "", exitCode: 0, wall_duration_ms: 1 } as const;
    const newContext: EndedBridgeCallRecord = {
      callId: "xumtool-1",
      messageId: "m",
      parentToolCallId: "bash-1",
      toolName: "new_context",
      input: {},
      ts: 1,
      processId: null,
      work: null,
      result: { output: { success: true, status: "scheduled" }, ui_only: null, ok: true, ts: 2 },
    };

    await settle(withResultCalls(ran, [{ record: newContext, media: [] }]));
    expect(onStepSettled.mock.calls.at(-1)?.[0]).toMatchObject({
      newContextRequested: true,
      sessionHistoryAvailable: true,
      newContextAvailable: true,
    });
    // Output that only names the tool is no request.
    await settle({ ...ran, output: "xum tool new_context" });
    expect(onStepSettled.mock.calls.at(-1)?.[0].newContextRequested).toBe(false);
  });

  test("successful required completion wins over rollover while a failed tool still evaluates budget", async () => {
    const onStepSettled = mock<NonNullable<TurnExecutionOptions["onStepSettled"]>>(() =>
      Promise.resolve({ decision: "rollover" })
    );
    const {
      stopWhen: [, stop, required],
    } = await startStopWhenTurnForTests({
      onStepSettled,
      modelString: TEST_STREAM_MODEL_ID,
      toolPolicy: [{ regex_match: "agent_report", action: "require" }],
    });
    const success = stepsWithToolResult("agent_report", { success: true });
    expect(await stop(success)).toBe(false);
    expect(await required(success)).toBe(true);
    expect(onStepSettled).not.toHaveBeenCalled();
    expect(await stop(stepsWithToolResult("agent_report", { success: false }))).toBe(true);
    expect(onStepSettled).toHaveBeenCalledTimes(1);
  });

  test("only the last step's required-tool result stops the stream", async () => {
    const required = await requiredToolConditionForTests([
      { regex_match: "agent_report", action: "require" },
    ]);
    const report = { toolName: "agent_report", output: { success: true } };
    // The SDK passes every step so far: an earlier step's completion must not stop a later one.
    expect(required({ steps: [{ toolResults: [report] }, { toolResults: [] }] })).toBe(false);
    expect(required({ steps: [{ toolResults: [] }, { toolResults: [report] }] })).toBe(true);
  });

  const requiredToolCases: Array<{
    name: string;
    toolPolicy: ToolPolicy;
    assertions: Array<{ toolName: string; output: unknown; expected: boolean }>;
    emptyStepsExpected?: boolean;
  }> = [
    {
      name: "stops on successful required tool result matching policy",
      toolPolicy: [{ regex_match: "agent_report", action: "require" }],
      assertions: [
        { toolName: "agent_report", output: { success: true }, expected: true },
        { toolName: "agent_report", output: { success: false }, expected: false },
        { toolName: "bash", output: { success: true }, expected: false },
      ],
      emptyStepsExpected: false,
    },
    {
      name: "stops on required tool result without success/ok markers (e.g. MCP tools)",
      toolPolicy: [{ regex_match: "chrome_take_screenshot", action: "require" }],
      assertions: [
        {
          toolName: "chrome_take_screenshot",
          output: { content: [{ type: "image", data: "..." }] },
          expected: true,
        },
      ],
    },
    {
      name: "does not stop when required tool returns error-shaped output",
      toolPolicy: [{ regex_match: "chrome_take_screenshot", action: "require" }],
      assertions: [
        {
          toolName: "chrome_take_screenshot",
          output: { error: "connection refused" },
          expected: false,
        },
        {
          toolName: "chrome_take_screenshot",
          output: { isError: true, content: [{ type: "text", text: "failed" }] },
          expected: false,
        },
      ],
    },
    {
      name: "does not stop when required tool explicitly returns success: false",
      toolPolicy: [{ regex_match: "propose_plan", action: "require" }],
      assertions: [
        {
          toolName: "propose_plan",
          output: { success: false, error: "plan file missing" },
          expected: false,
        },
      ],
    },
    {
      name: "handles pre-anchored require patterns from recovery paths",
      toolPolicy: [{ regex_match: "^agent_report$", action: "require" }],
      assertions: [{ toolName: "agent_report", output: { success: true }, expected: true }],
    },
    {
      name: "stops on successful propose_plan when required by policy",
      toolPolicy: [{ regex_match: "propose_plan", action: "require" }],
      assertions: [{ toolName: "propose_plan", output: { success: true }, expected: true }],
    },
    {
      name: "does not stop on tool results when no tools are required",
      toolPolicy: [{ regex_match: "bash", action: "enable" }],
      assertions: [{ toolName: "bash", output: { success: true }, expected: false }],
    },
  ];

  for (const requiredToolCase of requiredToolCases) {
    test(requiredToolCase.name, async () => {
      const requiredToolCondition = await requiredToolConditionForTests(
        requiredToolCase.toolPolicy
      );
      for (const assertion of requiredToolCase.assertions) {
        expect(
          requiredToolCondition(stepsWithToolResult(assertion.toolName, assertion.output))
        ).toBe(assertion.expected);
      }
      if (requiredToolCase.emptyStepsExpected != null) {
        expect(requiredToolCondition({ steps: [] })).toBe(requiredToolCase.emptyStepsExpected);
      }
    });
  }
});
