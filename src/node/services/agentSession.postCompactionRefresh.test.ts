import { runSessionTerminalPolicy } from "./agentSession.testHarness";
import { describe, expect, test, mock, afterEach } from "bun:test";
import type { AgentSessionAIService } from "./agentSession";
import { InitStateManager } from "./initStateManager";
import type { BackgroundProcessManager } from "./backgroundProcessManager";
import { Err } from "@/common/types/result";
import { createTestHistoryService } from "./testHistoryService";
import { SessionFilesMemory } from "./sessionFiles/memorySessionFiles.testHarness";
import type { CompactionCompletionMetadata } from "@/common/types/compaction";
import { createMuxMessage } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import { createAgentSessionHarness, createStreamLifecycleMocks } from "./agentSession.testHarness";
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";

// NOTE: These tests focus on the event wiring (tool-call-end -> callback).
// The actual post-compaction state computation is covered elsewhere.

async function waitForCondition(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 1000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  try {
    assertion();
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  }

  if (lastError instanceof Error) throw lastError;
  if (lastError != null) throw new Error("condition failed with non-Error value");
}

describe("AgentSession post-compaction refresh trigger", () => {
  let historyCleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await historyCleanup?.();
  });

  test("calls compaction-complete callback once for a durable compaction boundary", async () => {
    const workspaceId = "ws-compaction-once";
    const onCompactionComplete = mock((_metadata: CompactionCompletionMetadata) => undefined);
    const { session, historyService, aiEmitter, cleanup } = await createAgentSessionHarness({
      workspaceId,
      onCompactionComplete,
    });
    historyCleanup = cleanup;

    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage("user-before-compact", "user", "Remember that we prefer concise tests", {
        timestamp: 1000,
      })
    );
    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage("assistant-before-compact", "assistant", "Noted.", {
        timestamp: 1001,
      })
    );
    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage("compact-request", "user", "Please compact", {
        timestamp: 1002,
        muxMetadata: { type: "compaction-request", rawCommand: "/compact", parsed: {} },
      })
    );

    const streamEnd: StreamEndEvent = {
      type: "stream-end",
      workspaceId,
      messageId: "compact-summary-stream",
      parts: [{ type: "text", text: "The user prefers concise tests." }],
      metadata: {
        model: "openai:gpt-4o",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        duration: 100,
      },
    };

    void runSessionTerminalPolicy(session, aiEmitter, streamEnd);

    await waitForCondition(() => {
      expect(onCompactionComplete).toHaveBeenCalledTimes(1);
    });
    const completionMetadata = onCompactionComplete.mock.calls[0]?.[0];
    expect(completionMetadata).toBeDefined();
    if (completionMetadata === undefined) throw new Error("missing compaction completion metadata");
    expect(completionMetadata.workspaceId).toBe(workspaceId);
    expect(typeof completionMetadata.summaryMessageId).toBe("string");
    expect(typeof completionMetadata.summaryHistorySequence).toBe("number");
    expect(completionMetadata.compactionEpoch).toBe(1);
    expect(completionMetadata.compactionRequestMessageId).toBe("compact-request");

    const history = await historyService.getHistoryFromLatestBoundary(workspaceId);
    expect(history.success).toBe(true);
    if (!history.success) throw new Error(history.error);
    expect(history.data).toHaveLength(1);
    expect(history.data[0]?.metadata?.compactionBoundary).toBe(true);
    expect(history.data[0]?.parts[0]).toMatchObject({
      type: "text",
      text: "The user prefers concise tests.",
    });

    void runSessionTerminalPolicy(session, aiEmitter, streamEnd);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onCompactionComplete).toHaveBeenCalledTimes(1);

    await session.dispose();
  });

  test("reports failed compaction continuation dispatch to lifecycle consumers", async () => {
    const workspaceId = "ws-compaction-follow-up-failure";
    const { session, historyService, aiEmitter, cleanup } = await createAgentSessionHarness({
      workspaceId,
    });
    historyCleanup = cleanup;
    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage("before-failed-follow-up", "user", "Preserve this context")
    );
    const internals = session as unknown as {
      dispatchPendingFollowUp: () => Promise<boolean>;
    };
    internals.dispatchPendingFollowUp = mock(() =>
      Promise.reject(new Error("follow-up startup failed"))
    );
    // A real compaction turn owns the decision: only the operation that streamed a message may
    // register a wait for it (#5326), so start one and supply its stream identity.
    const summaryId = "test-assistant-message";
    const compacting = await session.sendMessage("Please compact", {
      model: "openai:gpt-4o",
      agentId: "compact",
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {
          followUpContent: {
            text: "Continue delegated work",
            model: "openai:gpt-4o",
            agentId: "exec",
          },
        },
      },
    });
    expect(compacting.success).toBe(true);
    aiEmitter.emit("stream-start", {
      type: "stream-start",
      workspaceId,
      messageId: summaryId,
      model: "openai:gpt-4o",
      historySequence: 1,
      startTime: Date.now(),
    });
    const decision = session.waitForPendingCompactionCompletionDecision(summaryId);

    void runSessionTerminalPolicy(session, aiEmitter, {
      type: "stream-end",
      workspaceId,
      messageId: summaryId,
      metadata: { model: "openai:gpt-4o", agentId: "compact", finishReason: "stop" },
      parts: [{ type: "text", text: "Compacted context" }],
    } satisfies StreamEndEvent);

    expect(await decision).toBe(false);
    expect(internals.dispatchPendingFollowUp).toHaveBeenCalledTimes(1);
    await session.dispose();
  });

  test("triggers callback on file_edit_* tool-call-end", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();

    const modelUnavailable = () =>
      Promise.resolve(
        Err({ type: "unknown" as const, raw: "Test AI service cannot create models" })
      );
    const aiService: AgentSessionAIService = {
      ...createStreamLifecycleMocks(),
      runtimeFactory: nodeRuntimeFactory,
      sendResolutionConfig: () => ({ cfg: { projects: new Map() }, launchBound: null }),
      recordSendLaunch: () => Promise.resolve(),
      on(eventName: string, listener: (...args: unknown[]) => void) {
        handlers.set(eventName, listener);
      },
      off(_eventName: string, _listener: (...args: unknown[]) => void) {
        return undefined;
      },
      createModelWithPinnedOptions: mock(modelUnavailable),
      getWorkspaceMetadata: mock((workspaceId: string) =>
        Promise.resolve(Err(`Workspace ${workspaceId} not found`))
      ),
      getProvidersConfig: mock(() => null),
      getWorkspaceSandboxEnv: mock(() => Promise.resolve({})),
      isExperimentEnabled: mock(() => false),
      streamMessage: mock(() =>
        Promise.resolve(Err({ type: "unknown" as const, raw: "no stream in this test" }))
      ),
    };

    const { historyService, config, cleanup } = await createTestHistoryService({
      files: SessionFilesMemory,
    });
    historyCleanup = cleanup;

    const onPostCompactionStateChange = mock(() => undefined);

    const { session } = await createAgentSessionHarness({
      workspaceId: "ws",
      config,
      historyService,
      aiService,
      initStateManager: new InitStateManager(config),
      backgroundProcessManager: {
        getForegroundToolCallIds: mock(() => []),
        cleanup: mock(() => Promise.resolve()),
      } as unknown as BackgroundProcessManager,
      onPostCompactionStateChange,
    });

    const toolEnd = handlers.get("tool-call-end");
    expect(toolEnd).toBeDefined();

    toolEnd!({
      type: "tool-call-end",
      workspaceId: "ws",
      messageId: "m1",
      toolCallId: "t1b",
      toolName: "file_edit_replace_lines",
      result: {},
      timestamp: Date.now(),
    });

    toolEnd!({
      type: "tool-call-end",
      workspaceId: "ws",
      messageId: "m1",
      toolCallId: "t1",
      toolName: "file_edit_insert",
      result: {},
      timestamp: Date.now(),
    });

    toolEnd!({
      type: "tool-call-end",
      workspaceId: "ws",
      messageId: "m1",
      toolCallId: "t2",
      toolName: "bash",
      result: {},
      timestamp: Date.now(),
    });

    expect(onPostCompactionStateChange).toHaveBeenCalledTimes(2);

    await session.dispose();
  });
});
