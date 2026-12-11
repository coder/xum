import { afterEach, describe, expect, mock, test } from "bun:test";

import type { SendMessageOptions } from "@/common/orpc/types";
import { Err, Ok } from "@/common/types/result";

import type { AgentSession } from "./agentSession";
import type { BashMonitorWakeDispatch } from "./bashMonitorWakeReconciler";
import { createTestHistoryService } from "./testHistoryService";
import { createMockAIService, createWorkspaceServiceForTest } from "./workspaceService.testHarness";

const WORKSPACE = "watcher-owner";
const MODEL = "anthropic:claude-sonnet-5-5";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function createHarness(state: { streaming?: boolean; sessionDisposed?: boolean } = {}) {
  const fixture = await createTestHistoryService();
  cleanup = fixture.cleanup;
  await fixture.config.addWorkspace("/tmp/watcher-project", {
    id: WORKSPACE,
    name: WORKSPACE,
    projectName: "watcher-project",
    projectPath: "/tmp/watcher-project",
    runtimeConfig: { type: "local" },
  });
  const service = createWorkspaceServiceForTest({
    config: fixture.config,
    historyService: fixture.historyService,
    aiService: createMockAIService({ isStreaming: mock(() => state.streaming === true) }),
  });
  const sent: string[] = [];
  const sentOptions: SendMessageOptions[] = [];
  const boundaries: Array<{
    boundaryText: string;
    pendingFollowUp: { text: string; additionalSystemInstructions?: string };
  }> = [];
  // Withdraws the wake while the context change is being prepared, after its idle gate passed.
  const withdrawal = { controller: new AbortController(), duringContextChange: false };
  const withdrawIfAsked = () => {
    if (withdrawal.duringContextChange) withdrawal.controller.abort();
  };
  const session = {
    appendHeartbeatContextResetBoundary: (
      params: (typeof boundaries)[number] & { heartbeatOff?: () => boolean }
    ) => {
      withdrawIfAsked();
      if (params.heartbeatOff?.() === true) return Promise.resolve(Err("stale"));
      boundaries.push(params);
      return Promise.resolve(Ok({ summaryMessageId: "watcher-boundary" }));
    },
    dispatchPendingCompactionFollowUpIfNeeded: () => Promise.resolve(true),
  };
  const sendOptions: SendMessageOptions = { model: MODEL, agentId: "exec" };
  Object.assign(service, {
    getWorkflowContinuationSendOptions: () => Promise.resolve(sendOptions),
    getOrCreateSession: () => session as unknown as AgentSession,
    buildIdleCompactionSendOptions: () => {
      withdrawIfAsked();
      return Promise.resolve(sendOptions);
    },
    sendMessage: async (
      _workspaceId: string,
      message: string,
      options: SendMessageOptions,
      internal?: { onAccepted?: () => Promise<void> | void; admissionStale?: () => boolean }
    ) => {
      if (internal?.admissionStale?.() === true) return Err({ type: "unknown", raw: "stale" });
      // A disposed session's send returns Ok without accepting anything.
      if (state.sessionDisposed === true) return Ok(undefined);
      sent.push(message);
      sentOptions.push(options);
      await internal?.onAccepted?.();
      return Ok(undefined);
    },
  });
  const accepted: string[] = [];
  const wake = (context: BashMonitorWakeDispatch["context"]) =>
    (
      service as unknown as {
        deliverBashMonitorWake(dispatch: BashMonitorWakeDispatch): Promise<string>;
      }
    ).deliverBashMonitorWake({
      ownerWorkspaceId: WORKSPACE,
      prompt: "Watcher ci matched.",
      muxMetadata: { type: "bash-monitor-wake", records: [] },
      cancelSignal: withdrawal.controller.signal,
      onAccepted: () => {
        accepted.push("accepted");
        return Promise.resolve();
      },
      onDeferred: () => Promise.resolve(),
      context,
    });
  return { wake, sent, sentOptions, boundaries, accepted, withdrawal };
}

describe("durable watcher wake context", () => {
  test("reset publishes a boundary whose follow-up is the wake, and accepts it once", async () => {
    const harness = await createHarness();

    expect(await harness.wake("reset")).toBe("in-flight");

    expect(harness.boundaries.map((boundary) => boundary.pendingFollowUp.text)).toEqual([
      "Watcher ci matched.",
    ]);
    expect(harness.sent).toEqual([]);
    expect(harness.accepted).toEqual(["accepted"]);
  });

  test("compact sends one compaction request that carries the wake as its follow-up", async () => {
    const harness = await createHarness();

    expect(await harness.wake("compact")).toBe("in-flight");

    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]).toContain("Watcher ci matched.");
    expect(harness.boundaries).toEqual([]);
    expect(harness.accepted).toEqual(["accepted"]);
  });

  test("a wake withdrawn while its context change is prepared changes nothing and is not accepted", async () => {
    for (const context of ["reset", "compact"] as const) {
      const harness = await createHarness();
      harness.withdrawal.duringContextChange = true;

      expect(await harness.wake(context)).toBe("deferred");

      expect(harness.boundaries).toEqual([]);
      expect(harness.sent).toEqual([]);
      expect(harness.accepted).toEqual([]);
      await cleanup?.();
      cleanup = undefined;
    }
  });

  test.each(["compact", "normal"] as const)(
    "a %s wake whose send ends without acceptance is deferred, not left in flight",
    async (context) => {
      const harness = await createHarness({ sessionDisposed: true });

      expect(await harness.wake(context)).toBe("deferred");

      expect(harness.accepted).toEqual([]);
    }
  );

  test("a normal wake that is accepted stays in flight", async () => {
    const harness = await createHarness();

    expect(await harness.wake("normal")).toBe("in-flight");

    expect(harness.accepted).toEqual(["accepted"]);
  });

  test("a busy workspace defers the wake before any context change", async () => {
    const harness = await createHarness({ streaming: true });

    expect(await harness.wake("reset")).toBe("deferred");

    expect(harness.boundaries).toEqual([]);
    expect(harness.accepted).toEqual([]);
  });
});
