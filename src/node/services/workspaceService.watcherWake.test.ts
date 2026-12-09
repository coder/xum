import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import type { SendMessageOptions } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";

import type { AgentSession } from "./agentSession";
import { createTestHistoryService } from "./testHistoryService";
import type { WatcherWakeContext } from "./watchers/watcherWakePrompt";
import { createMockAIService, createWorkspaceServiceForTest } from "./workspaceService.testHarness";

const WORKSPACE = "watcher-owner";
const MODEL = "anthropic:claude-sonnet-5-5";
const RESET: WatcherWakeContext = {
  mode: "reset",
  resetBoundaryText: "Watcher wake context reset.",
};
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
  state: { streaming?: boolean; archivedAt?: string } = {}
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
  const appendBoundary = mock(
    (_params: { boundaryText: string; pendingFollowUp: { text: string } }) =>
      Promise.resolve(Ok({ summaryMessageId: "watcher-boundary" }))
  );
  const session = {
    appendHeartbeatContextResetBoundary: appendBoundary,
    dispatchPendingCompactionFollowUpIfNeeded: mock(() => Promise.resolve(true)),
  };
  Object.assign(service, {
    getWorkflowContinuationSendOptions: () => Promise.resolve(sendOptions),
    getOrCreateSession: () => session as unknown as AgentSession,
    sendMessage: async (
      _workspaceId: string,
      message: string,
      _options: SendMessageOptions,
      internal?: { onAccepted?: () => Promise<void> | void }
    ) => {
      sent.push(message);
      await internal?.onAccepted?.();
      return Ok(undefined);
    },
  });
  const historyReads = spyOn(historyService, "getLastMessages");
  return { service, sent, appendBoundary, historyReads };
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

  test("a busy workspace defers the wake without reading its history", async () => {
    const h = await createWatcherWakeHarness(10 * 60_000, { streaming: true });

    await h.service.dispatchWatcherWake(WORKSPACE, "wake prompt", METADATA, mock(), RESET);

    expect(h.historyReads).not.toHaveBeenCalled();
  });
});
