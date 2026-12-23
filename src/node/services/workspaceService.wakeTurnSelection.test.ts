import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "events";
import * as fsPromises from "fs/promises";
import * as os from "os";
import path from "path";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { HEARTBEAT_MIN_INTERVAL_MS } from "@/constants/heartbeat";
import type { SendMessageOptions } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import assert from "@/common/utils/assert";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { AIService } from "./aiService";
import { createAgentSessionHarness } from "./agentSession.testHarness";
import { BackgroundProcessManager } from "./backgroundProcessManager";
import { ExtensionMetadataService } from "./ExtensionMetadataService";
import type { TurnCompletion } from "./streamManager";
import { waitForCondition } from "./testDispatchHelpers";
import { createTestHistoryService } from "./testHistoryService";
import { createMockAIService, createWorkspaceServiceForTest } from "./workspaceService.testHarness";

const SAVED = { model: KNOWN_MODELS.OPUS.id, thinkingLevel: "high" } as const;
const ONE_SHOT = { model: KNOWN_MODELS.SONNET.id, thinkingLevel: "low" } as const;
const OTHER = { model: KNOWN_MODELS.HAIKU.id, thinkingLevel: "medium" } as const;

type JobWake = "exit wake" | "monitor";

/** The model and thinking level a stream request runs on. */
function selectionOf(request: Parameters<AIService["streamMessage"]>[0]) {
  return { model: request.modelString, thinkingLevel: request.thinkingLevel };
}

/**
 * A workspace whose saved selection is SAVED, a real session over a fake stream, and a real
 * process manager whose background processes wake it through the real reconciler.
 */
async function createHarness() {
  const { config, historyService, cleanup } = await createTestHistoryService();
  const processRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "wake-turn-selection-"));
  const manager = new BackgroundProcessManager(processRoot);
  const service = createWorkspaceServiceForTest({
    config,
    historyService,
    aiService: createMockAIService({ isStreaming: mock(() => false) }),
    extensionMetadata: new ExtensionMetadataService(
      path.join(config.rootDir, "wake-turn-selection-extension-metadata.json")
    ),
    backgroundProcessManager: manager,
  });
  const workspaceId = "wake-turn-selection";
  const projectPath = "/tmp/wake-turn-selection-project";
  await config.addWorkspace(projectPath, {
    id: workspaceId,
    name: workspaceId,
    projectName: "wake-turn-selection-project",
    projectPath,
    runtimeConfig: { type: "local" },
    agentId: "exec",
    aiSettingsByAgent: { exec: { ...SAVED } },
  });
  const aiEmitter = new EventEmitter();
  const requests: Array<Parameters<AIService["streamMessage"]>[0]> = [];
  const completions: Array<ReturnType<typeof Promise.withResolvers<TurnCompletion>>> = [];
  let streaming = false;
  const harness = await createAgentSessionHarness({
    workspaceId,
    config,
    historyService,
    backgroundProcessManager: manager,
    aiEmitter,
    aiServiceOverrides: {
      isStreaming: () => streaming,
      streamMessage: mock((request: Parameters<AIService["streamMessage"]>[0]) => {
        requests.push(request);
        const completion = Promise.withResolvers<TurnCompletion>();
        completions.push(completion);
        harness.session.closingSignal.addEventListener(
          "abort",
          () => completion.resolve({ status: "aborted", abortReason: "user" }),
          { once: true }
        );
        streaming = true;
        const messageId = "assistant-" + requests.length;
        aiEmitter.emit("stream-start", {
          type: "stream-start",
          workspaceId,
          messageId,
          model: request.modelString,
          startTime: Date.now(),
        });
        return Promise.resolve(Ok({ messageId, completion: completion.promise }));
      }),
    },
  });
  const internal = service as unknown as {
    aiService: typeof harness.aiService;
    bashMonitorRecoveryPromise: Promise<void>;
  };
  await internal.bashMonitorRecoveryPromise;
  internal.aiService = harness.aiService;
  service.registerSession(workspaceId, harness.session);

  /** Ends the newest stream the way the stream manager does. */
  const complete = async () => {
    const request = requests[requests.length - 1];
    const messageId = "assistant-" + requests.length;
    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage(messageId, "assistant", "done", {
        model: request.modelString,
        finishReason: "stop",
        muxMetadata: request.muxMetadata,
      })
    );
    const ended = new Promise<void>((resolve) => {
      const unsubscribe = harness.session.onChatEvent(({ message: event }) => {
        if (event.type === "stream-end") {
          unsubscribe();
          resolve();
        }
      });
    });
    streaming = false;
    const streamEnd = {
      type: "stream-end" as const,
      workspaceId,
      parts: [{ type: "text" as const, text: "done" }],
      metadata: { model: request.modelString, finishReason: "stop" },
    };
    aiEmitter.emit("stream-end", { ...streamEnd, messageId });
    completions[requests.length - 1].resolve({ status: "completed", streamEnd });
    await ended;
  };

  /** A user turn sent the way the composer sends it; returns the selection its stream ran on. */
  const userTurn = async (
    message: string,
    selection: { model: string; thinkingLevel: "low" | "medium" | "high" },
    oneShot: boolean
  ) => {
    const before = requests.length;
    const options: SendMessageOptions = {
      ...selection,
      agentId: "exec",
      ...(oneShot ? { skipAiSettingsPersistence: true } : {}),
    };
    const sent = await service.sendMessage(workspaceId, message, options);
    assert(sent.success, "send failed");
    await waitForCondition(() => requests.length > before, { timeoutMs: 10_000 });
    return selectionOf(requests[requests.length - 1]);
  };

  /**
   * A background process held until release(): bash-only's exit wake, or flat mode's filter
   * monitor, which matches the line the process prints once released.
   */
  const startJob = async (name: string, wake: JobWake = "exit wake") => {
    const gate = path.join(processRoot, `${name}.gate`);
    const spawned = await manager.spawn(
      new LocalRuntime(process.cwd()),
      workspaceId,
      `while [ ! -e '${gate}' ]; do sleep 0.05; done; echo READY`,
      {
        cwd: process.cwd(),
        displayName: name,
        ...(wake === "exit wake"
          ? { exitWake: true }
          : { monitor: { filter: "^READY", pattern: /^READY/, exclude: false, cooldownMs: 0 } }),
      }
    );
    assert(spawned.success, "spawn failed");
    return { release: () => fsPromises.writeFile(gate, "") };
  };

  /** Lets a job exit and returns the wake turn's stream request. */
  const wakeOn = async (job: { release: () => Promise<void> }) => {
    const before = requests.length;
    await job.release();
    await waitForCondition(() => requests.length > before, { timeoutMs: 10_000 });
    const wake = requests[requests.length - 1];
    const history = await historyService.getHistoryFromLatestBoundary(workspaceId);
    assert(history.success, "history read failed");
    const lastUserRow = history.data.findLast((message) => message.role === "user");
    expect(lastUserRow?.metadata?.muxMetadata?.type).toBe("bash-monitor-wake");
    return selectionOf(wake);
  };

  /** An automatic turn through its real entry point, run to its end. */
  const automaticTurn = async (start: () => Promise<unknown>) => {
    const before = requests.length;
    await start();
    await waitForCondition(() => requests.length > before, { timeoutMs: 10_000 });
    await complete();
  };

  return {
    requests,
    goalContinuation: () =>
      automaticTurn(() =>
        service.executeGoalContinuation({
          workspaceId,
          message: "Continue the goal.",
          goalId: "goal-1",
          options: { ...SAVED, agentId: "exec" },
        })
      ),
    heartbeat: () =>
      automaticTurn(async () => {
        const enabled = await service.setHeartbeatSettings(workspaceId, {
          enabled: true,
          intervalMs: HEARTBEAT_MIN_INTERVAL_MS,
        });
        assert(enabled.success, "heartbeat settings failed");
        await service.executeHeartbeat(workspaceId);
      }),
    appendRow: async (message: MuxMessage) => {
      const appended = await historyService.appendToHistory(workspaceId, message);
      assert(appended.success, "append failed");
    },
    userTurn,
    startJob,
    wakeOn,
    complete,
    finish: async () => {
      await manager.cleanup(workspaceId);
      await harness.session.dispose();
      await cleanup();
      await fsPromises.rm(processRoot, { recursive: true, force: true });
    },
  };
}

async function withHarness(run: (h: Awaited<ReturnType<typeof createHarness>>) => Promise<void>) {
  const h = await createHarness();
  try {
    await run(h);
  } finally {
    await h.finish();
  }
}

describe("the selection a background job's wake turn runs on", () => {
  test.each<JobWake>(["exit wake", "monitor"])(
    "a job started by a one-shot turn wakes (%s) on that turn's model and thinking level",
    async (wake) => {
      await withHarness(async (h) => {
        const oneShotTurn = await h.userTurn("start the job", ONE_SHOT, true);
        const job = await h.startJob("one-shot-job", wake);
        await h.complete();

        expect(oneShotTurn.model).toBe(ONE_SHOT.model);
        expect(await h.wakeOn(job)).toEqual(oneShotTurn);
      });
    }
  );

  test("the wake keeps the one-shot selection after an earlier wake of the same turn ran", async () => {
    await withHarness(async (h) => {
      const oneShotTurn = await h.userTurn("start two jobs", ONE_SHOT, true);
      const first = await h.startJob("first-job");
      const second = await h.startJob("second-job");
      await h.complete();

      expect(await h.wakeOn(first)).toEqual(oneShotTurn);
      await h.complete();
      expect(await h.wakeOn(second)).toEqual(oneShotTurn);
    });
  });

  test("a compaction while the job runs does not move its wake off the one-shot selection", async () => {
    await withHarness(async (h) => {
      const oneShotTurn = await h.userTurn("start the job", ONE_SHOT, true);
      const job = await h.startJob("long-job");
      await h.complete();
      // Idle compaction summarized the conversation: the one-shot row is behind the boundary.
      await h.appendRow(
        createMuxMessage("summary-1", "assistant", "Summary", {
          timestamp: Date.now(),
          compactionBoundary: true,
          compacted: true,
          compactionEpoch: 1,
          muxMetadata: { type: "compaction-summary" },
        })
      );

      expect(await h.wakeOn(job)).toEqual(oneShotTurn);
    });
  });

  test.each(["a goal continuation", "a heartbeat turn"] as const)(
    "%s between the job's start and its wake does not move it",
    async (automatic) => {
      await withHarness(async (h) => {
        const oneShotTurn = await h.userTurn("start the job", ONE_SHOT, true);
        const job = await h.startJob("one-shot-job");
        await h.complete();
        await (automatic === "a goal continuation" ? h.goalContinuation() : h.heartbeat());

        expect(await h.wakeOn(job)).toEqual(oneShotTurn);
      });
    }
  );

  test("a job that the wake turn of a one-shot job starts wakes on the one-shot selection too", async () => {
    await withHarness(async (h) => {
      const oneShotTurn = await h.userTurn("start the job", ONE_SHOT, true);
      const first = await h.startJob("first-job");
      await h.complete();
      expect(await h.wakeOn(first)).toEqual(oneShotTurn);
      // The wake turn starts the next job.
      const next = await h.startJob("next-job");
      await h.complete();

      expect(await h.wakeOn(next)).toEqual(oneShotTurn);
    });
  });

  test("an older job's wake on the saved selection does not move a one-shot job's wake", async () => {
    await withHarness(async (h) => {
      const normalTurn = await h.userTurn("start the long job", SAVED, false);
      const older = await h.startJob("older-job");
      await h.complete();
      const oneShotTurn = await h.userTurn("start a quick job", ONE_SHOT, true);
      const quick = await h.startJob("quick-job");
      await h.complete();

      expect(await h.wakeOn(older)).toEqual(normalTurn);
      await h.complete();
      expect(await h.wakeOn(quick)).toEqual(oneShotTurn);
    });
  });

  test("a job a closed delegated turn started wakes on that turn's selection", async () => {
    await withHarness(async (h) => {
      // A delegating agent's turn with its own selection, which saved nothing; its final answer
      // closed it before the job's wake.
      const correlation = {
        type: "workspace-turn-task" as const,
        taskHandleId: "wst_handle",
        ownerWorkspaceId: "delegating-workspace",
        turnId: "turn-1",
      };
      await h.appendRow(
        createMuxMessage("delegated", "user", "Run the suite in the background", {
          timestamp: Date.now(),
          muxMetadata: correlation,
          retrySendOptions: {
            ...OTHER,
            agentId: "exec",
            skipAiSettingsPersistence: true,
            agentInitiated: true,
          },
        })
      );
      const job = await h.startJob("delegated-job");
      await h.appendRow(
        createMuxMessage("delegated-answer", "assistant", "Started.", {
          timestamp: Date.now(),
          finishReason: "stop",
          muxMetadata: correlation,
        })
      );

      expect(await h.wakeOn(job)).toEqual({
        model: OTHER.model,
        thinkingLevel: OTHER.thinkingLevel,
      });
    });
  });

  test("a job a one-shot turn under another agent started wakes on the saved selection", async () => {
    await withHarness(async (h) => {
      // Security: the wake runs under the saved agent, so a model picked for another agent's
      // one-shot turn must not run its tools.
      await h.appendRow(
        createMuxMessage("one-shot-plan", "user", "Run the suite in the background", {
          timestamp: Date.now(),
          retrySendOptions: { ...ONE_SHOT, agentId: "plan", skipAiSettingsPersistence: true },
        })
      );
      const job = await h.startJob("plan-job");

      expect(await h.wakeOn(job)).toEqual({
        model: SAVED.model,
        thinkingLevel: SAVED.thinkingLevel,
      });
    });
  });

  test("a job a one-shot turn under a caller tool policy started wakes on the saved selection", async () => {
    await withHarness(async (h) => {
      // Security: the wake carries no caller tool policy, so the turn's model must not run
      // without the one that turn had.
      await h.appendRow(
        createMuxMessage("one-shot-restricted", "user", "Run the suite in the background", {
          timestamp: Date.now(),
          retrySendOptions: {
            ...ONE_SHOT,
            agentId: "exec",
            skipAiSettingsPersistence: true,
            toolPolicy: [{ regex_match: "^file_edit_.*", action: "disable" }],
          },
        })
      );
      const job = await h.startJob("restricted-job");

      expect(await h.wakeOn(job)).toEqual({
        model: SAVED.model,
        thinkingLevel: SAVED.thinkingLevel,
      });
    });
  });

  test("a one-shot row whose stored selection is malformed wakes on the saved selection", async () => {
    await withHarness(async (h) => {
      // History is untrusted at rest: a damaged row must not reach the wake's request.
      const damaged: Record<string, unknown> = {
        model: 42,
        agentId: "exec",
        skipAiSettingsPersistence: true,
      };
      await h.appendRow(
        createMuxMessage("damaged", "user", "Start the job", {
          timestamp: Date.now(),
          retrySendOptions: damaged as never,
        })
      );
      const job = await h.startJob("damaged-job");

      expect(await h.wakeOn(job)).toEqual({
        model: SAVED.model,
        thinkingLevel: SAVED.thinkingLevel,
      });
    });
  });

  test("a normal send after the one-shot turn makes the saved selection win", async () => {
    await withHarness(async (h) => {
      await h.userTurn("start the job", ONE_SHOT, true);
      const job = await h.startJob("one-shot-job");
      await h.complete();
      // The user saves a new selection by sending with it.
      const savedTurn = await h.userTurn("something else", OTHER, false);
      await h.complete();

      expect(savedTurn.model).toBe(OTHER.model);
      expect(await h.wakeOn(job)).toEqual(savedTurn);
    });
  });

  test("a one-shot question after a normal turn started the job does not move its wake", async () => {
    await withHarness(async (h) => {
      const normalTurn = await h.userTurn("start the job", SAVED, false);
      const job = await h.startJob("normal-job");
      await h.complete();
      await h.userTurn("a quick side question", ONE_SHOT, true);
      await h.complete();

      expect(await h.wakeOn(job)).toEqual(normalTurn);
    });
  });
});
