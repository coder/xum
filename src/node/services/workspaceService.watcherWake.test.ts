import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import type { SendMessageOptions } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";

import type { AgentSession } from "./agentSession";
import type { AgentTaskIntegration } from "./taskWorkspaceSeam";
import { inheritOpenWorkspaceTurnMetadata } from "./contextManagement/compactionRequests";
import { createTestHistoryService } from "./testHistoryService";
import {
  WATCHER_WAKE_SYSTEM_INSTRUCTION,
  type WatcherWakeContext,
} from "./watchers/watcherWakePrompt";
import { createMockAIService, createWorkspaceServiceForTest } from "./workspaceService.testHarness";

const WORKSPACE = "watcher-owner";
const MODEL = "anthropic:claude-sonnet-5-5";
const RESET: WatcherWakeContext = {
  mode: "reset",
  resetBoundaryText: "Watcher wake context reset.",
  contextPrepared: false,
  onContextPrepared: () => Promise.resolve(),
};
const COMPACT: WatcherWakeContext = { ...RESET, mode: "compact" };
const RESTRICTED: SendMessageOptions["toolPolicy"] = [{ regex_match: "bash", action: "disable" }];
const METADATA: Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }> = {
  type: "bash-monitor-wake",
  records: [],
};

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** A workspace whose last model turn ended `lastTurnAgoMs` ago, with the sends it makes recorded. */
async function createWatcherWakeHarness(
  lastTurnAgoMs: number,
  state: {
    streaming?: boolean;
    archivedAt?: string;
    followUpDispatched?: boolean;
    subAgentStatus?: "reported";
    busyAfterSend?: boolean;
    followUpFailsAfterAcceptance?: boolean;
    /** The gate's options until the first send, e.g. an open delegated turn's. */
    optionsBeforeFirstSend?: SendMessageOptions;
  } = {}
) {
  const fixture = await createTestHistoryService();
  cleanup = fixture.cleanup;
  const { config, historyService } = fixture;
  await config.addWorkspace("/tmp/watcher-project", {
    id: WORKSPACE,
    name: WORKSPACE,
    projectName: "watcher-project",
    projectPath: "/tmp/watcher-project",
    runtimeConfig: { type: "local" },
    ...(state.archivedAt != null ? { archivedAt: state.archivedAt } : {}),
    ...(state.subAgentStatus != null
      ? { parentWorkspaceId: "watcher-parent", taskStatus: state.subAgentStatus }
      : {}),
  });
  const duration = 5_000;
  await historyService.appendToHistory(
    WORKSPACE,
    createMuxMessage("last-turn", "assistant", "done", {
      timestamp: Date.now() - lastTurnAgoMs - duration,
      duration,
      model: MODEL,
    })
  );
  const service = createWorkspaceServiceForTest({
    config,
    historyService,
    aiService: createMockAIService({ isStreaming: mock(() => state.streaming === true) }),
  });
  const sendOptions: SendMessageOptions = { model: MODEL, agentId: "exec" };
  const sent: string[] = [];
  const sentOptions: SendMessageOptions[] = [];
  const appendBoundary = mock(
    (_params: {
      boundaryText: string;
      pendingFollowUp: { text: string; additionalSystemInstructions?: string };
    }) => Promise.resolve(Ok({ summaryMessageId: "watcher-boundary" }))
  );
  const session = {
    appendHeartbeatContextResetBoundary: appendBoundary,
    dispatchPendingCompactionFollowUpIfNeeded: async (
      _summaryMessageId?: string,
      _startStreamInBackground?: boolean,
      internal?: { onAccepted?: () => Promise<void> | void }
    ) => {
      if (state.followUpDispatched === false) return false;
      await internal?.onAccepted?.();
      // The wake row is durable, then the provider fails before streaming.
      if (state.followUpFailsAfterAcceptance === true) {
        throw new Error("Failed to dispatch pending follow-up: provider unavailable");
      }
      return true;
    },
  };
  Object.assign(service, {
    getWorkflowContinuationSendOptions: () =>
      Promise.resolve(
        sent.length === 0 && state.optionsBeforeFirstSend != null
          ? state.optionsBeforeFirstSend
          : sendOptions
      ),
    getOrCreateSession: () => session as unknown as AgentSession,
    sendMessage: async (
      _workspaceId: string,
      message: string,
      options: SendMessageOptions,
      internal?: { onAccepted?: () => Promise<void> | void }
    ) => {
      sent.push(message);
      sentOptions.push(options);
      await internal?.onAccepted?.();
      // A turn that starts as soon as this send returns, e.g. queued user input.
      if (state.busyAfterSend === true) state.streaming = true;
      return Ok(undefined);
    },
  });
  const historyReads = spyOn(historyService, "iterateFullHistory");
  /** Opens a delegated workspace turn under `toolPolicy`, cut at a tool call long ago. */
  const openDelegatedTurn = async (toolPolicy: SendMessageOptions["toolPolicy"]) => {
    const turn = {
      type: "workspace-turn-task" as const,
      taskHandleId: "wst_watcher",
      ownerWorkspaceId: "watcher-parent",
      turnId: "turn-1",
    };
    await historyService.appendToHistory(
      WORKSPACE,
      createMuxMessage("delegated-prompt", "user", "delegated work", {
        muxMetadata: turn,
        retrySendOptions: { model: MODEL, agentId: "explore", toolPolicy },
      })
    );
    await historyService.appendToHistory(
      WORKSPACE,
      createMuxMessage("delegated-cut", "assistant", "calling a tool", {
        timestamp: Date.now() - 10 * 60_000 - duration,
        duration,
        model: MODEL,
        muxMetadata: turn,
        finishReason: "tool-calls",
      })
    );
  };
  const openTurn = async () => {
    const history = await historyService.getHistoryFromLatestBoundary(WORKSPACE);
    return history.success ? inheritOpenWorkspaceTurnMetadata(history.data) : undefined;
  };
  return {
    service,
    historyService,
    state,
    sent,
    sentOptions,
    appendBoundary,
    historyReads,
    openDelegatedTurn,
    openTurn,
  };
}

describe("WorkspaceService.dispatchWatcherWake", () => {
  test("a wake after the prompt cache expired starts from a reset boundary", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000);
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      RESET
    );

    expect(outcome).toBe("in-flight");
    expect(h.sent).toEqual([]);
    expect(h.appendBoundary).toHaveBeenCalledTimes(1);
    const [params] = h.appendBoundary.mock.calls[0];
    expect(params.boundaryText).toBe(RESET.resetBoundaryText);
    expect(params.pendingFollowUp.text).toBe("wake prompt");
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  test("a wake while the prompt cache is warm keeps the full context", async () => {
    const h = await createWatcherWakeHarness(60_000);
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      RESET
    );

    expect(outcome).toBe("in-flight");
    expect(h.appendBoundary).not.toHaveBeenCalled();
    expect(h.sent).toEqual(["wake prompt"]);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  test("a warm prompt cache reads warm after many plan-review records follow its last response", async () => {
    const h = await createWatcherWakeHarness(60_000);
    // Resolving and reopening plan-review threads appends hidden rows and makes no model request.
    for (let index = 0; index < 25; index++) {
      await h.historyService.appendToHistory(
        WORKSPACE,
        createMuxMessage(`plan-review-${index}`, "user", "plan review record", {
          timestamp: Date.now(),
          synthetic: true,
        })
      );
    }

    await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      () => Promise.resolve(),
      RESET
    );

    expect(h.appendBoundary).not.toHaveBeenCalled();
    expect(h.sent).toEqual(["wake prompt"]);
  });

  test.each([
    { label: "a reset", lastTurnAgoMs: 10 * 60_000, boundaries: 1 },
    { label: "a warm", lastTurnAgoMs: 60_000, boundaries: 0 },
  ])(
    "$label wake's turn tells the model the watcher output is untrusted, once, after its own instructions",
    async (row) => {
      const h = await createWatcherWakeHarness(row.lastTurnAgoMs, {
        optionsBeforeFirstSend: {
          model: MODEL,
          agentId: "exec",
          additionalSystemInstructions: "Project rules.",
        },
      });
      await h.service.dispatchWatcherWake(
        WORKSPACE,
        "wake prompt",
        METADATA,
        () => Promise.resolve(),
        RESET
      );
      // A reset wake's turn is the follow-up after its boundary; a warm one is sent directly.
      const turns = [
        ...h.appendBoundary.mock.calls.map(([params]) => params.pendingFollowUp),
        ...h.sentOptions,
      ];

      expect(h.appendBoundary).toHaveBeenCalledTimes(row.boundaries);
      expect(turns.map((turn) => turn.additionalSystemInstructions)).toEqual([
        `Project rules.\n\n${WATCHER_WAKE_SYSTEM_INSTRUCTION}`,
      ]);
    }
  );

  test("a wake whose send options already carry the watcher instruction does not repeat it", async () => {
    const h = await createWatcherWakeHarness(60_000, {
      optionsBeforeFirstSend: {
        model: MODEL,
        agentId: "exec",
        additionalSystemInstructions: WATCHER_WAKE_SYSTEM_INSTRUCTION,
      },
    });

    await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      () => Promise.resolve(),
      RESET
    );

    expect(h.sentOptions.map((options) => options.additionalSystemInstructions)).toEqual([
      WATCHER_WAKE_SYSTEM_INSTRUCTION,
    ]);
  });

  test.each([
    { label: "a streaming", state: { streaming: true } },
    { label: "an archived", state: { archivedAt: new Date().toISOString() } },
  ])("a wake to $label workspace is deferred and stays owed", async (row) => {
    const h = await createWatcherWakeHarness(10 * 60_000, row.state);
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      RESET
    );

    expect(outcome).toBe("deferred");
    expect(onAccepted).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.appendBoundary).not.toHaveBeenCalled();
  });

  test("a wake whose follow-up after the reset boundary is skipped stays owed", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { followUpDispatched: false });
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      RESET
    );

    expect(outcome).toBe("deferred");
    expect(h.appendBoundary).toHaveBeenCalledTimes(1);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  test("a reset wake whose follow-up is accepted before its turn fails is not owed again", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { followUpFailsAfterAcceptance: true });
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      RESET
    );

    expect(outcome).toBe("in-flight");
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  test("a compacting wake stays owed while a turn after the compaction holds the workspace", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { busyAfterSend: true });
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      COMPACT
    );

    expect(outcome).toBe("deferred");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).not.toContain("wake prompt");
    expect(onAccepted).not.toHaveBeenCalled();
  });

  test("a compacting wake is sent as its own turn after the compaction", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000);
    const onAccepted = mock(() => Promise.resolve());

    const outcome = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      COMPACT
    );

    expect(outcome).toBe("in-flight");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toBe("wake prompt");
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  test.each([COMPACT, RESET])(
    "a $mode wake during an open delegated turn keeps the context and that turn's tool policy",
    async (wakeContext) => {
      const h = await createWatcherWakeHarness(10 * 60_000);
      await h.openDelegatedTurn(RESTRICTED);
      const onAccepted = mock(() => Promise.resolve());

      const outcome = await h.service.dispatchWatcherWake(
        WORKSPACE,
        "wake prompt",
        METADATA,
        onAccepted,
        wakeContext
      );

      expect(outcome).toBe("in-flight");
      expect(h.appendBoundary).not.toHaveBeenCalled();
      expect(h.sent).toEqual(["wake prompt"]);
      expect(h.sentOptions[0].toolPolicy).toEqual(RESTRICTED);
      expect(await h.openTurn()).toMatchObject({ taskHandleId: "wst_watcher" });
      expect(onAccepted).toHaveBeenCalledTimes(1);
    }
  );

  test("a wake owed after its compaction is sent once, under the delegated turn that opened since", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { busyAfterSend: true });
    let contextPrepared = false;
    const wakeContext: WatcherWakeContext = {
      ...COMPACT,
      onContextPrepared: () => {
        contextPrepared = true;
        return Promise.resolve();
      },
    };
    const onAccepted = mock(() => Promise.resolve());

    const first = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      wakeContext
    );
    h.state.streaming = false;
    h.state.busyAfterSend = false;
    await h.openDelegatedTurn(RESTRICTED);
    const retry = await h.service.dispatchWatcherWake(
      WORKSPACE,
      "wake prompt",
      METADATA,
      onAccepted,
      { ...wakeContext, contextPrepared }
    );

    expect({ first, retry }).toEqual({ first: "deferred", retry: "in-flight" });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toBe("wake prompt");
    expect(h.sentOptions[1].toolPolicy).toEqual(RESTRICTED);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  test("a wake owed after its compaction is not compacted again", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000);

    await h.service.dispatchWatcherWake(WORKSPACE, "wake prompt", METADATA, mock(), {
      ...COMPACT,
      contextPrepared: true,
    });

    expect(h.sent).toEqual(["wake prompt"]);
  });

  test("a wake to an inactive sub-agent reactivates it with the full context", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { subAgentStatus: "reported" });
    const reactivate = mock(() => Promise.resolve(null));
    h.service.setAgentTaskIntegration({
      reactivateInactiveAgentTaskFromBashMonitorWake: reactivate,
      isWorkspaceStopInProgress: () => false,
    } as unknown as AgentTaskIntegration);

    await h.service.dispatchWatcherWake(WORKSPACE, "wake prompt", METADATA, mock(), RESET);

    expect(reactivate).toHaveBeenCalledTimes(1);
    expect(h.appendBoundary).not.toHaveBeenCalled();
  });

  test("a keep-warm refresh after the last turn keeps the full context", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000);
    h.service.recordPromptCacheRefresh(
      WORKSPACE,
      MODEL,
      { inputTokens: 1_000, outputTokens: 1 },
      { anthropic: { cacheCreation1hInputTokens: 0 } }
    );

    await h.service.dispatchWatcherWake(WORKSPACE, "wake prompt", METADATA, mock(), RESET);

    expect(h.appendBoundary).not.toHaveBeenCalled();
    expect(h.sent).toEqual(["wake prompt"]);
  });

  test("a busy workspace defers the wake without reading its history", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { streaming: true });

    await h.service.dispatchWatcherWake(WORKSPACE, "wake prompt", METADATA, mock(), RESET);

    expect(h.historyReads).not.toHaveBeenCalled();
  });
});
