import * as fsPromises from "fs/promises";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import assert from "node:assert";
import { Err, Ok } from "@/common/types/result";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { HistoryService } from "@/node/services/historyService";
import type { AgentSessionAIService } from "@/node/services/agentSession";
import { createTurnCompletionController } from "@/node/services/streamManager";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createAgentSessionHarness } from "./agentSession.testHarness";
import { waitForCondition } from "./testDispatchHelpers";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  initGitRepo,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  stubStableIds,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

// A parent and its sub-agent often watch the same thing (a board). The child's own monitor wake
// starts a delegated turn owned by the parent while the parent, seeing the same event, sends the
// child guidance. If the guidance looks up the child's open delegated turn before that turn is
// resolvable, it queues without a correlation; at the turn's next tool boundary it then cut the
// parent's own turn as unrelated input, and the parent got a bogus "New input took over" failure.
// The real TaskService, WorkspaceTurnManager and child AgentSession run here; only the provider
// is scripted.

const PARENT_ID = "parentworkspace";
const CHILD_ID = "childtask";
const SIBLING_ID = "siblingtask";
const MODEL = "anthropic:claude-sonnet-4-5";

type Request = Parameters<AgentSessionAIService["streamMessage"]>[0];

describe("trusted guidance queued while a delegated turn streams", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUp() {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const projectPath = path.join(rootDir, "repo");
    // Guidance refuses a target whose checkout is missing.
    const childPath = path.join(projectPath, "child");
    await fsPromises.mkdir(childPath, { recursive: true });
    initGitRepo(childPath);
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", PARENT_ID),
        projectWorkspace(projectPath, "child", CHILD_ID, {
          parentWorkspaceId: PARENT_ID,
          agentId: "exec",
          agentType: "exec",
          taskStatus: "reported",
          reportedAt: "2026-12-14T00:00:00.000Z",
          taskModelString: MODEL,
        }),
        projectWorkspace(projectPath, "sibling", SIBLING_ID, {
          parentWorkspaceId: PARENT_ID,
          agentId: "exec",
          agentType: "exec",
          taskStatus: "running",
          taskModelString: MODEL,
        }),
      ],
      testTaskSettings()
    );

    const requests: Request[] = [];
    const completions: Array<ReturnType<typeof createTurnCompletionController>> = [];
    const requestWaiters = new Map<number, ReturnType<typeof Promise.withResolvers<Request>>>();
    const waitForRequest = (count: number) => {
      let waiter = requestWaiters.get(count);
      if (!waiter) {
        waiter = Promise.withResolvers<Request>();
        requestWaiters.set(count, waiter);
        if (requests.length >= count) waiter.resolve(requests[count - 1]);
      }
      return waiter.promise;
    };
    // Set to make the next provider start fail before its stream starts.
    const failNextStream = { value: false };
    const historyService = new HistoryService(config);
    const sessionHarness = await createAgentSessionHarness({
      workspaceId: CHILD_ID,
      config,
      historyService,
      aiServiceOverrides: {
        streamMessage: mock<AgentSessionAIService["streamMessage"]>((request) => {
          requests.push(request);
          if (failNextStream.value) {
            failNextStream.value = false;
            requestWaiters.get(requests.length)?.resolve(request);
            return Promise.resolve(Err({ type: "unknown" as const, raw: "Provider unavailable" }));
          }
          const messageId = `assistant-${requests.length}`;
          sessionHarness.aiEmitter.emit("stream-start", {
            type: "stream-start",
            workspaceId: CHILD_ID,
            messageId,
            model: request.modelString,
            startTime: Date.now(),
          });
          const completion = createTurnCompletionController();
          completions.push(completion);
          requestWaiters.get(requests.length)?.resolve(request);
          const close = () => completion.settle({ status: "aborted", abortReason: "system" });
          const signal = sessionHarness.session.closingSignal;
          if (signal.aborted) close();
          else signal.addEventListener("abort", close, { once: true });
          return Promise.resolve(
            Ok({
              messageId,
              completion: completion.promise.finally(() =>
                signal.removeEventListener("abort", close)
              ),
            })
          );
        }),
      },
    });
    const { session } = sessionHarness;
    spyOn(sessionHarness.aiService, "getWorkspaceMetadata").mockResolvedValue(
      Ok({
        id: CHILD_ID,
        name: "child",
        projectName: "repo",
        projectPath,
        namedWorkspacePath: childPath,
        runtimeConfig: { type: "local" },
      } as WorkspaceMetadata)
    );

    // TaskService reaches the child through the seam, backed by the real session. Like
    // WorkspaceService.sendMessage, a send to a busy session queues with the send's callbacks.
    const sendMessage = mock(
      async (
        ...[, message, options, internal]: Parameters<WorkspaceHost["sendMessage"]>
      ): ReturnType<WorkspaceHost["sendMessage"]> => {
        // ...and refuses reserved guidance metadata without TaskService's capability flag.
        if (
          (options?.muxMetadata as { type?: unknown } | undefined)?.type === "task-guidance" &&
          internal?.taskGuidance !== true
        ) {
          return Err({ type: "unknown", raw: "task-guidance is reserved" });
        }
        if (!session.isBusy()) return await session.sendMessage(message, options, internal);
        session.queueMessage(message, options, {
          acceptanceOrigin: internal?.acceptanceOrigin ?? "manual",
          synthetic: internal?.synthetic,
          agentInitiated: internal?.agentInitiated,
          workspaceTurnContinuation: internal?.workspaceTurnContinuation,
          dedupeKey: internal?.queueDedupeKey,
          onCanceled: internal?.onCanceled,
          onAccepted: internal?.onAccepted,
          onAcceptedPreStreamFailure: internal?.onAcceptedPreStreamFailure,
          preTurnMessages: internal?.preTurnMessages,
        });
        return Ok(undefined);
      }
    );
    const mocks = createWorkspaceServiceMocks({
      sendMessage,
      getTurnGeneration: mock(() => session.getTurnGeneration()),
      getQueueCutReceipt: mock((_workspaceId: string, entryId: string) =>
        session.getQueueCutReceipt(entryId)
      ),
      markQueueCutSourceHandled: mock((_workspaceId: string, entryId: string) =>
        session.markQueueCutSourceHandled(entryId)
      ),
      disposeQueueCut: mock((_workspaceId: string, entryId: string) =>
        session.disposeQueueCut(entryId)
      ),
      getQueueCutCutter: mock(() => session.getQueueCutCutter()),
      hasPendingQueuedOrPreparingTurn: mock(
        () => session.hasQueuedMessages() || session.isPreparingTurn()
      ),
      hasPendingBashMonitorWakeContinuation: mock(() =>
        session.hasPendingBashMonitorWakeContinuation()
      ),
      hasPendingWorkspaceTurnContinuation: mock(
        (
          _workspaceId: string,
          metadata: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>
        ) => session.hasPendingWorkspaceTurnContinuation(metadata)
      ),
    });
    const { taskService } = createTaskServiceHarness(config, {
      workspaceService: mocks.workspaceService,
    });
    const turns = workspaceTurnManagerFor(taskService);

    return {
      config,
      historyService,
      session,
      sessionHarness,
      taskService,
      turns,
      requests,
      completions,
      waitForRequest,
      failNextStream,
    };
  }

  type Context = Awaited<ReturnType<typeof setUp>>;

  /**
   * Starts the parent-owned delegated turn, races the parent's guidance into it (sent while the
   * turn was not resolvable) and cuts the turn's stream at the guidance's tool boundary.
   */
  async function raceGuidanceIntoDelegatedTurn(
    ctx: Context,
    createArgs: { lateAfter?: string; silentLate?: true } = {},
    sender: "parent" | "sibling" = "parent"
  ) {
    const created = await ctx.turns.createWorkspaceTurn({
      ownerWorkspaceId: PARENT_ID,
      prompt: "Handle the new board post.",
      title: "Board follow-up",
      allowAgentWorkspace: true,
      workspace: { mode: "existing", workspaceId: CHILD_ID },
      ...createArgs,
    });
    assert(created.success, "delegated turn must start");
    const handleId = created.data.taskId;
    const delegated = await ctx.waitForRequest(1);
    const correlation = delegated.muxMetadata;
    expect(correlation).toMatchObject({ type: "workspace-turn-task", taskHandleId: handleId });

    // The race: the parent's guidance looks up the child's delegated turn before it resolves.
    spyOn(ctx.turns, "getActiveWorkspaceTurnMuxMetadataForWorkspace").mockResolvedValueOnce(
      undefined
    );
    const sent =
      sender === "parent"
        ? await ctx.taskService.sendMessageToDescendantAgentTask(
            PARENT_ID,
            CHILD_ID,
            "Also check the reply thread.",
            "tool-end"
          )
        : await ctx.taskService.sendMessageToSiblingAgentTask(
            SIBLING_ID,
            CHILD_ID,
            "Also check the reply thread.",
            "tool-end"
          );
    expect(sent).toEqual(Ok({ delivery: "queued", queueDispatchMode: "tool-end" }));

    // The queued guidance cuts the delegated stream at its next tool boundary.
    const stopCause = delegated.getQueuedInputStopCause?.();
    expect(stopCause?.kind).toBe("queued-input");
    const cutMetadata = {
      model: MODEL,
      agentId: "exec",
      finishReason: "tool-calls" as const,
      muxMetadata: correlation,
    };
    expect(
      (
        await ctx.historyService.appendToHistory(
          CHILD_ID,
          createMuxMessage("assistant-1", "assistant", "Looking at the post", cutMetadata)
        )
      ).success
    ).toBe(true);
    const cut: StreamEndEvent = {
      type: "stream-end",
      workspaceId: CHILD_ID,
      messageId: "assistant-1",
      metadata: { ...cutMetadata, stopCause },
      parts: [{ type: "text", text: "Looking at the post" }],
    };
    await streamEnd(ctx.taskService, cut);
    return {
      handleId,
      correlation,
      /** Ends the cut stream, which lets the queued guidance dispatch. */
      endCutStream: () => ctx.completions[0].settle({ status: "completed", streamEnd: cut }),
    };
  }

  async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
    const ctx = await setUp();
    try {
      await run(ctx);
    } finally {
      await ctx.session.dispose();
      await ctx.sessionHarness.cleanup();
    }
  }

  test(
    "an uncorrelated guidance cut continues the parent's delegated turn instead of superseding it",
    () =>
      withContext(async (ctx) => {
        const race = await raceGuidanceIntoDelegatedTurn(ctx);
        race.endCutStream();

        // The parent's turn is still running: the guidance continues it.
        const afterCut = await workspaceTurnSnapshot(ctx.taskService, PARENT_ID);
        expect(afterCut?.error).toBeUndefined();
        expect(afterCut?.status).toBe("running");

        // The guidance turn streams under the same delegated turn, and its answer is the report.
        const guidanceTurn = await ctx.waitForRequest(2);
        expect(guidanceTurn.muxMetadata).toEqual(race.correlation);
        const final: StreamEndEvent = {
          type: "stream-end",
          workspaceId: CHILD_ID,
          messageId: "assistant-2",
          metadata: {
            model: MODEL,
            agentId: "exec",
            finishReason: "stop",
            muxMetadata: race.correlation,
          },
          parts: [{ type: "text", text: "Post handled; reply thread checked." }],
        };
        await streamEnd(ctx.taskService, final);
        ctx.completions[1].settle({ status: "completed", streamEnd: final });
        expect(await workspaceTurnSnapshot(ctx.taskService, PARENT_ID)).toMatchObject({
          status: "completed",
          reportMarkdown: "Post handled; reply thread checked.",
        });
      }),
    30_000
  );

  // A sibling's guidance dispatches with its payload row persisted right before its trigger.
  test(
    "a sibling's racing guidance continues the delegated turn through its payload row",
    () =>
      withContext(async (ctx) => {
        const race = await raceGuidanceIntoDelegatedTurn(ctx, {}, "sibling");
        race.endCutStream();
        const guidanceTurn = await ctx.waitForRequest(2);
        expect(guidanceTurn.muxMetadata).toEqual(race.correlation);
        const final: StreamEndEvent = {
          type: "stream-end",
          workspaceId: CHILD_ID,
          messageId: "assistant-2",
          metadata: {
            model: MODEL,
            agentId: "exec",
            finishReason: "stop",
            muxMetadata: race.correlation,
          },
          parts: [{ type: "text", text: "Thread checked." }],
        };
        await streamEnd(ctx.taskService, final);
        ctx.completions[1].settle({ status: "completed", streamEnd: final });
        expect(await workspaceTurnSnapshot(ctx.taskService, PARENT_ID)).toMatchObject({
          status: "completed",
          reportMarkdown: "Thread checked.",
        });
      }),
    30_000
  );

  // The cut deferred the turn's completion to the guidance: if the guidance then never runs,
  // the turn must settle instead of leaving its owner waiting for stale-turn reconciliation.
  test(
    "guidance cleared after its cut settles the turn it was to continue",
    () =>
      withContext(async (ctx) => {
        const race = await raceGuidanceIntoDelegatedTurn(ctx);
        expect((await workspaceTurnSnapshot(ctx.taskService, PARENT_ID))?.status).toBe("running");
        ctx.session.clearQueue();
        await waitForCondition(
          async () =>
            (await workspaceTurnSnapshot(ctx.taskService, PARENT_ID))?.status === "interrupted"
        );
        race.endCutStream();
      }),
    30_000
  );

  test(
    "guidance that fails before its stream starts settles the turn it continued",
    () =>
      withContext(async (ctx) => {
        const race = await raceGuidanceIntoDelegatedTurn(ctx);
        ctx.failNextStream.value = true;
        race.endCutStream();
        await ctx.waitForRequest(2);
        await waitForCondition(
          async () => (await workspaceTurnSnapshot(ctx.taskService, PARENT_ID))?.status === "error"
        );
      }),
    30_000
  );

  // A monitor wake reactivating a reported child under a bash-only parent starts a silent late
  // turn; the parent's own guidance joining it makes the turn answer the parent again.
  test(
    "the owner's inherited guidance ends the turn's late marker",
    () =>
      withContext(async (ctx) => {
        const race = await raceGuidanceIntoDelegatedTurn(ctx, {
          lateAfter: "2026-12-14T00:00:00.000Z",
          silentLate: true,
        });
        expect(ctx.turns.getWorkspaceTurnLateAfter(race.handleId)).toBeDefined();
        race.endCutStream();
        await ctx.waitForRequest(2);
        await waitForCondition(() => ctx.turns.getWorkspaceTurnLateAfter(race.handleId) == null);
        expect(ctx.turns.isSilentLateWorkspaceTurn(race.handleId)).toBe(false);
      }),
    30_000
  );
});
