// Best-of for task(kind: "workspace") (unification PR 5). A best-of call creates n workspaces, one
// candidate turn each. Their results are held until every candidate settled, and they reach the
// creator once per group: in the foreground call, in task_await, in a background call's wake and in
// a bash-only call. The group is keyed by the creator, which owns the candidates' handle records;
// sub-agent groups keep their parent key and are held on their own.
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { TOOL_TEXT_PAGE_MAX_CHARS } from "@/common/constants/toolLimits";

import { createMuxMessage } from "@/common/types/message";
import { Err, Ok } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { Workspace as WorkspaceConfigEntry } from "@/node/config";
import { DesktopInputCoordinator } from "@/node/services/desktop/DesktopInputCoordinator";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import type {
  TaskHandleStore,
  WorkspaceTurnTaskHandleRecord,
} from "@/node/services/taskHandleStore";
import {
  collectFullHistory,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  getTaskToolPart,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTaskServiceStack,
  createTestConfig,
  findWorkspaceInConfig,
  projectWorkspace,
  saveLocalParentWorkspace,
  streamEnd,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { waitForCondition } from "@/node/services/testDispatchHelpers";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { upsertSubagentGitPatchArtifact } from "@/node/services/subagentGitPatchArtifacts";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  mock.restore();
  await removeTaskServiceTestRoot(rootDir);
});

interface Results {
  results: Array<Record<string, unknown>>;
}

/** A sub-agent row of the creator, on the local runtime so no checkout is needed. */
function subAgent(
  projectPath: string,
  id: string,
  parentWorkspaceId: string,
  extra: Partial<WorkspaceConfigEntry> = {}
): WorkspaceConfigEntry {
  return projectWorkspace(projectPath, id, id, {
    runtimeConfig: { type: "local" },
    parentWorkspaceId,
    creatorWorkspaceId: parentWorkspaceId,
    agentId: "explore",
    agentType: "explore",
    taskStatus: "running",
    title: id,
    ...extra,
  });
}

/**
 * The real WorkspaceService, TaskService and WorkspaceTurnManager, wired as in production. The
 * provider stream is a fake: a candidate's send is accepted at once, and stopping a streaming
 * workspace aborts it with the user's reason, as the stream manager does.
 */
async function setUp(options: { rows?: (projectPath: string) => WorkspaceConfigEntry[] } = {}) {
  const config = await createTestConfig(rootDir);
  const historyService = new HistoryService(config);
  const { parentId: creator, projectPath } = await saveLocalParentWorkspace(config, rootDir);
  await config.editConfig((cfg) => {
    cfg.taskSettings = testTaskSettings(10);
    cfg.projects.get(projectPath)?.workspaces.push(...(options.rows?.(projectPath) ?? []));
    return cfg;
  });
  const streams = new Set<string>();
  const isStreaming = mock((workspaceId: string) => streams.has(workspaceId));
  let emitAbort: (workspaceId: string) => void = () => undefined;
  const stopStream = mock((workspaceId: string) => {
    if (streams.delete(workspaceId)) emitAbort(workspaceId);
    return Promise.resolve(Ok(undefined));
  });
  const ai = createAIServiceMocks(config, { isStreaming, stopStream });
  emitAbort = (workspaceId) =>
    ai.events.emit("stream-abort", {
      type: "stream-abort",
      workspaceId,
      messageId: `aborted-${workspaceId}`,
      abortReason: "user",
    });
  const workspaceService = createWorkspaceServiceForTest({
    config,
    historyService,
    initStateManager: new InitStateManager(config),
    aiService: createMockAIService({
      isStreaming,
      stopStream,
      getWorkspaceMetadata: mock(async (workspaceId: string) => {
        const metadata = await config.getWorkspaceMetadataById(workspaceId);
        return metadata ? Ok(metadata) : Err(`no metadata for ${workspaceId}`);
      }),
    }),
  });
  const { taskService, terminalAttentionStore } = createTaskServiceStack(config, {
    historyService,
    aiService: ai.aiService,
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  workspaceService.setAgentTaskIntegration(
    taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
  );
  const manager = workspaceTurnManagerFor(taskService);
  // A candidate's send is accepted at once; the creator's sends are its wakes.
  const sendMessage = spyOn(workspaceService, "sendMessage").mockImplementation(
    async (...args: unknown[]) => {
      if (args[0] !== creator) {
        const internal = args[3] as { onAccepted?: () => Promise<void> | void } | undefined;
        await internal?.onAccepted?.();
      }
      return Ok(undefined);
    }
  );
  // A sub-agent report wakes its creator by resuming it from history.
  const resumeStream = spyOn(workspaceService, "resumeStream").mockResolvedValue(
    Ok({ started: true })
  );
  const toolConfig = {
    ...createTestToolConfig(rootDir, { workspaceId: creator }),
    taskService,
    workspaceTurnManager: manager,
  };
  const taskTool = createTaskTool(toolConfig);
  const bashOnlyTaskTool = createTaskTool({ ...toolConfig, bashVariant: "bashOnly" });
  const awaitTool = createTaskAwaitTool(toolConfig);

  /** The candidates' handle records, in candidate order. */
  const candidates = async (): Promise<WorkspaceTurnTaskHandleRecord[]> => {
    const records = (await manager.listWorkspaceTurnTasks(creator)).filter(
      (record) => record.createdWorkspace
    );
    const index = (record: WorkspaceTurnTaskHandleRecord) =>
      findWorkspaceInConfig(config, record.workspaceId)?.bestOf?.index ?? Number.MAX_SAFE_INTEGER;
    return records.sort((a, b) => index(a) - index(b) || a.createdAt.localeCompare(b.createdAt));
  };

  return {
    config,
    creator,
    projectPath,
    /** The creator's session dir, whose patch store task_await reads a turn's patch from. */
    sessionDir: toolConfig.workspaceSessionDir ?? "",
    historyService,
    workspaceService,
    taskService,
    terminalAttentionStore,
    manager,
    candidates,
    row: (workspaceId: string) => findWorkspaceInConfig(config, workspaceId),
    /** The workspace's turn streams until a stop aborts it. */
    startStream: (workspaceId: string) => streams.add(workspaceId),
    /** The candidate's turn ends with `text` as its final answer. */
    finish: async (record: WorkspaceTurnTaskHandleRecord, text: string) => {
      streams.delete(record.workspaceId);
      const event: StreamEndEvent = {
        type: "stream-end",
        workspaceId: record.workspaceId,
        messageId: `msg-${record.handleId}`,
        metadata: {
          model: "anthropic:claude-opus-4-6",
          agentId: "exec",
          finishReason: "stop",
          muxMetadata: workspaceTurnMuxMetadata(creator, record.handleId, record.turnId),
        },
        parts: [{ type: "text", text }],
      };
      await streamEnd(taskService, event);
      await flushTerminalAttentionDrains(taskService);
    },
    /** The sub-agent's turn ends with an agent_report. */
    report: async (workspaceId: string, reportMarkdown: string) => {
      const messageId = `assistant-${workspaceId}-report`;
      const partial = createMuxMessage(
        messageId,
        "assistant",
        "",
        { timestamp: Date.now(), historySequence: 0 },
        [
          {
            type: "dynamic-tool",
            toolCallId: `agent-report-${workspaceId}`,
            toolName: "agent_report",
            input: { reportMarkdown, title: "Result" },
            state: "output-available",
            output: { success: true },
          },
          { type: "text", text: reportMarkdown },
        ]
      );
      expect((await historyService.writePartial(workspaceId, partial)).success).toBe(true);
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId,
        messageId,
        metadata: { model: "test-model", finishReason: "stop" },
        parts: partial.parts as StreamEndEvent["parts"],
      });
      await flushTerminalAttentionDrains(taskService);
    },
    /** The prompts of the turns the backend started in the creator: its wakes. */
    wakes: () =>
      sendMessage.mock.calls
        .filter(([workspaceId]) => workspaceId === creator)
        .map(([, message]) => String(message)),
    /** WorkspaceService.sendMessage, accepting every send at once (see above). */
    sendMessage,
    /** The creator's resumes from history: the wakes of sub-agent reports. */
    resumes: () =>
      resumeStream.mock.calls.filter(([workspaceId]) => workspaceId === creator).length,
    runTask: (args: Record<string, unknown>, toolCallId = "call-best-of") =>
      taskTool.execute!(args, {
        ...mockToolCallOptions,
        toolCallId,
        abortSignal: new AbortController().signal,
      }) as Promise<Record<string, unknown>>,
    /**
     * A `xum tool task` call of a bash-only creator; aborting `cli` ends its CLI process. `started`
     * runs once the call created its turns, before it waits on them.
     */
    runBridgedTask: (
      args: Record<string, unknown>,
      cli: AbortController,
      started: () => Promise<void> = () => Promise.resolve()
    ) =>
      bashOnlyTaskTool.execute!(args, {
        toolCallId: "xumtool-1",
        messages: [],
        abortSignal: cli.signal,
        context: bridgedCallContext({
          isHeld: () => false,
          answered: () => undefined,
          bashCall: { messageId: "msg-bash", toolCallId: "bash-1" },
          started,
        }),
      }) as Promise<Record<string, unknown>>,
    taskAwait: async (taskIds: string[], timeoutSecs: number, abortSignal?: AbortSignal) =>
      (
        (await awaitTool.execute!(
          { task_ids: taskIds, timeout_secs: timeoutSecs },
          { ...mockToolCallOptions, abortSignal }
        )) as Results
      ).results,
  };
}

type Harness = Awaited<ReturnType<typeof setUp>>;

/**
 * Whether the promise is still pending 20 ms from now. Only for showing that a promise is still
 * pending: a pending promise stays pending whatever the load, so this cannot fail falsely. A promise
 * that settles wrongly but later than 20 ms passes it; each test's final result assertion fails then.
 */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return !settled;
}

/**
 * Whether the promise settles within `ms`. A correct release settles at once, and a stuck waiter
 * never does, so the bound decides only how soon a stuck one fails, never whether a test passes.
 */
async function settles(promise: Promise<unknown>, ms = 5_000): Promise<boolean> {
  const timedOut = Symbol("timed out");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise.then(
      () => true,
      () => true
    ),
    new Promise<typeof timedOut>((resolve) => (timer = setTimeout(() => resolve(timedOut), ms))),
  ]);
  clearTimeout(timer);
  return result !== timedOut;
}

/** Waits until `call` created `count` candidates; rejects at once if the call failed first. */
async function createdCandidates(s: Harness, count: number, call: Promise<unknown>) {
  let failed: Error | undefined;
  call.catch(
    (error: unknown) => (failed = error instanceof Error ? error : new Error(String(error)))
  );
  await waitForCondition(
    async () => {
      if (failed != null) throw failed;
      return (await s.candidates()).length === count;
    },
    { timeoutMs: 5_000 }
  );
  return await s.candidates();
}

const BEST_OF_3 = { kind: "workspace", prompt: "Find the bug", title: "Bug hunt", n: 3 };

describe("a best-of 3 of workspace turns", () => {
  test("its candidates are three new workspaces of one group, each nested under its creator", async () => {
    const s = await setUp();
    const result = await s.runTask({ ...BEST_OF_3, run_in_background: true });

    const records = await s.candidates();
    expect(records).toHaveLength(3);
    expect(result).toMatchObject({ taskIds: records.map((record) => record.handleId) });
    const groupIds = new Set(records.map((record) => s.row(record.workspaceId)?.bestOf?.groupId));
    expect(groupIds.size).toBe(1);
    records.forEach((record, index) => {
      expect(s.row(record.workspaceId)).toMatchObject({
        creatorWorkspaceId: s.creator,
        bestOf: { index, total: 3 },
      });
      expect(s.row(record.workspaceId)?.parentWorkspaceId).toBeUndefined();
    });
  });

  test("a foreground call returns one grouped result once all three settled, and none before", async () => {
    const s = await setUp();
    const call = s.runTask(BEST_OF_3);
    const [first, second, third] = await createdCandidates(s, 3, call);

    await s.finish(first, "answer 0");
    await s.finish(second, "answer 1");
    expect(await isPending(call)).toBe(true);

    await s.finish(third, "answer 2");
    expect(await call).toMatchObject({
      status: "completed",
      taskIds: [first.handleId, second.handleId, third.handleId],
      reports: [
        { taskId: first.handleId, reportMarkdown: "answer 0", handleKind: "workspace_turn" },
        { taskId: second.handleId, reportMarkdown: "answer 1", handleKind: "workspace_turn" },
        { taskId: third.handleId, reportMarkdown: "answer 2", handleKind: "workspace_turn" },
      ],
    });
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  test("a foreground call sent to the background returns no report, and the group wakes its creator once", async () => {
    const s = await setUp();
    const call = s.runTask(BEST_OF_3);
    const [first, second, third] = await createdCandidates(s, 3, call);
    await s.finish(first, "answer 0");

    // A message queued for the creator sends its foreground waits to the background.
    expect(s.taskService.backgroundForegroundWaitsForWorkspace(s.creator)).toBe(2);
    const result = await call;
    expect(result).toMatchObject({
      status: "running",
      taskIds: [first.handleId, second.handleId, third.handleId],
    });
    expect(result.reports).toBeUndefined();

    await s.finish(second, "answer 1");
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
    await s.finish(third, "answer 2");
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toHaveLength(1);
    for (const record of [first, second, third]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  test("task_await on one candidate waits for the whole group and returns every candidate once", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second, third] = await s.candidates();

    await s.finish(first, "answer 0");
    // A snapshot before the group settled reports no candidate's answer.
    const early = await s.taskAwait([first.handleId], 0);
    expect(early.map((result) => [result.taskId, result.status])).toEqual([
      [first.handleId, "running"],
      [second.handleId, "running"],
      [third.handleId, "running"],
    ]);
    expect(early.some((result) => "reportMarkdown" in result)).toBe(false);

    const awaited = s.taskAwait([first.handleId], 60);
    await s.finish(second, "answer 1");
    expect(await isPending(awaited)).toBe(true);
    await s.finish(third, "answer 2");

    expect(await awaited).toMatchObject([
      { status: "completed", taskId: first.handleId, reportMarkdown: "answer 0" },
      { status: "completed", taskId: second.handleId, reportMarkdown: "answer 1" },
      { status: "completed", taskId: third.handleId, reportMarkdown: "answer 2" },
    ]);
    // task_await delivered the group, so no wake follows.
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  // A candidate hands back its own patch, as a lone turn does: the one the creator's store keeps
  // under its target workspace, also once a snapshot held its result for the group.
  test("task_await returns each candidate's own patch, a held one's too", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const candidates = await s.candidates();
    // Each on a checkout of its own: on the creator's local runtime a candidate's workspace is the
    // project directory, the creator's checkout, which hands back no patch.
    await s.config.editConfig((cfg) => {
      for (const workspace of cfg.projects.get(s.projectPath)?.workspaces ?? []) {
        if (candidates.some((record) => record.workspaceId === workspace.id)) {
          workspace.runtimeConfig = { type: "worktree", srcBaseDir: path.join(rootDir, "src") };
        }
      }
      return cfg;
    });
    // Each candidate's settlement generates its patch into the creator's store, keyed by its target.
    const patchStarts = spyOn(
      s.taskService,
      "maybeStartPatchGenerationForReportedTask"
    ).mockImplementation(async (workspaceId, options) => {
      const index = candidates.findIndex((record) => record.workspaceId === workspaceId);
      if (index < 0 || options?.ownerWorkspaceId !== s.creator) return;
      await upsertSubagentGitPatchArtifact({
        locks: nodeSessionLocks,
        workspaceId: s.creator,
        workspaceSessionDir: s.sessionDir,
        childTaskId: workspaceId,
        updater: () => ({
          childTaskId: workspaceId,
          parentWorkspaceId: s.creator,
          createdAtMs: 1,
          updatedAtMs: Date.now(),
          status: "ready",
          projectArtifacts: [],
          readyProjectCount: 0,
          failedProjectCount: 0,
          skippedProjectCount: 0,
          totalCommitCount: index + 1,
        }),
      });
    });
    const [first, second, third] = candidates;

    await s.finish(first, "answer 0");
    expect((await s.taskAwait([first.handleId], 0)).map((result) => result.status)).toEqual([
      "running",
      "running",
      "running",
    ]);
    const awaited = s.taskAwait([first.handleId], 60);
    await s.finish(second, "answer 1");
    await s.finish(third, "answer 2");

    const handedBack = (await awaited).map((result) => {
      const patch = (result.artifacts as { gitFormatPatch?: { childTaskId: string } } | undefined)
        ?.gitFormatPatch;
      return [result.taskId, patch?.childTaskId];
    });
    expect(handedBack).toEqual(candidates.map((record) => [record.handleId, record.workspaceId]));
    patchStarts.mockRestore();
  });

  test("a task_await that times out after one candidate finished leaves the group's one wake naming all three", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second, third] = await s.candidates();

    // The first candidate settles while task_await waits on it, and the wait then runs out.
    const awaited = s.taskAwait([first.handleId, second.handleId, third.handleId], 1);
    await s.finish(first, "answer 0");
    const timedOut = await awaited;
    expect(timedOut.some((result) => "reportMarkdown" in result)).toBe(false);

    await s.finish(second, "answer 1");
    await s.finish(third, "answer 2");
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toHaveLength(1);
    for (const record of [first, second, third]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  test("a background call wakes its creator once, after the last candidate settled", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second, third] = await s.candidates();

    await s.finish(first, "answer 0");
    await s.finish(second, "answer 1");
    expect(s.wakes()).toEqual([]);

    await s.finish(third, "answer 2");
    expect(s.wakes()).toHaveLength(1);
    for (const record of [first, second, third]) {
      expect(s.wakes()[0]).toContain(record.handleId);
    }
    // The task_await the wake asks for returns the group, and nothing wakes the creator again.
    expect(await s.taskAwait([third.handleId], 0)).toMatchObject([
      { status: "completed", taskId: first.handleId, reportMarkdown: "answer 0" },
      { status: "completed", taskId: second.handleId, reportMarkdown: "answer 1" },
      { status: "completed", taskId: third.handleId, reportMarkdown: "answer 2" },
    ]);
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toHaveLength(1);
  });

  test("a bash-only creator's call returns one grouped result and leaves no wake", async () => {
    const s = await setUp();
    const call = s.runBridgedTask(BEST_OF_3, new AbortController());
    const [first, second, third] = await createdCandidates(s, 3, call);

    await s.finish(first, "answer 0");
    await s.finish(second, "answer 1");
    expect(await isPending(call)).toBe(true);
    await s.finish(third, "answer 2");

    expect(await call).toMatchObject({
      status: "completed",
      taskIds: [first.handleId, second.handleId, third.handleId],
      reports: [
        { taskId: first.handleId, reportMarkdown: "answer 0" },
        { taskId: second.handleId, reportMarkdown: "answer 1" },
        { taskId: third.handleId, reportMarkdown: "answer 2" },
      ],
    });
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  test("a bash-only call whose CLI ends interrupts every candidate and leaves no wake", async () => {
    const s = await setUp();
    const cli = new AbortController();
    const call = s.runBridgedTask(BEST_OF_3, cli);
    const records = await createdCandidates(s, 3, call);
    await s.finish(records[0], "answer 0");

    cli.abort();
    await Promise.resolve(expect(call).rejects.toThrow("Interrupted"));
    const statuses = (await s.candidates()).map((record) => record.status);
    expect(statuses).toEqual(["completed", "interrupted", "interrupted"]);
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });
});

/** Each result's task and report, in task order: launch order is not slot order. */
function reportsByTask(results: ReadonlyArray<Record<string, unknown>>) {
  return results
    .map((result) => ({ taskId: String(result.taskId), reportMarkdown: result.reportMarkdown }))
    .toSorted((a, b) => a.taskId.localeCompare(b.taskId));
}

describe("a best-of group over the parallel limit", () => {
  // maxParallelAgentTasks 3 with another workspace's running sub-agent leaves 2 slots for 3
  // candidates: the third create waits, persisting nothing, and runs once a candidate's
  // settlement frees a slot. (A running sub-agent of the creator itself would hold its wakes.)
  test.each([{ background: true }, { background: false }])(
    "starts the candidates that fit, the rest as slots free, and reports once (background: $background)",
    async ({ background }) => {
      const s = await setUp();
      await s.config.editConfig((cfg) => {
        cfg.taskSettings = testTaskSettings(3);
        cfg.projects.get(s.projectPath)?.workspaces.push(
          projectWorkspace(s.projectPath, "other-root", "other-root", {
            runtimeConfig: { type: "local" },
          }),
          subAgent(s.projectPath, "busy-sub-agent", "other-root")
        );
        return cfg;
      });
      // Only a settlement may wake the waiting create here, never the periodic recheck.
      s.manager.parallelSlotRecheckMs = 3_600_000;

      const call = s.runTask({ ...BEST_OF_3, run_in_background: background });
      const [first, second] = await createdCandidates(s, 2, call);
      expect(await isPending(call)).toBe(true);
      expect(await s.candidates()).toHaveLength(2);

      await s.finish(first, "answer 0");
      const all = await createdCandidates(s, 3, call);
      const fitted = [first.handleId, second.handleId];
      const third = all.find((record) => !fitted.includes(record.handleId));
      if (third == null) throw new Error("the third candidate was not created");
      expect(s.wakes()).toEqual([]);
      if (background) {
        expect(((await call).taskIds as string[]).toSorted()).toEqual(
          all.map((record) => record.handleId).toSorted()
        );
      }

      await s.finish(second, "answer 1");
      expect(s.wakes()).toEqual([]);
      await s.finish(third, "answer 2");
      const answers = [
        { taskId: first.handleId, reportMarkdown: "answer 0" },
        { taskId: second.handleId, reportMarkdown: "answer 1" },
        { taskId: third.handleId, reportMarkdown: "answer 2" },
      ];
      if (background) {
        expect(s.wakes()).toHaveLength(1);
        for (const record of all) expect(s.wakes()[0]).toContain(record.handleId);
        expect(reportsByTask(await s.taskAwait([third.handleId], 0))).toEqual(
          reportsByTask(answers)
        );
      } else {
        const result = await call;
        expect(result.status).toBe("completed");
        expect(reportsByTask(result.reports as Array<Record<string, unknown>>)).toEqual(
          reportsByTask(answers)
        );
        expect(s.wakes()).toEqual([]);
      }
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toHaveLength(background ? 1 : 0);
    }
  );
});

describe("a bash-only best-of with an interrupted candidate", () => {
  // The call prints the group itself and has no task_await, so the kept report goes out whole,
  // past one page, and the note names no tool the call cannot reach.
  test("returns the other candidate's whole report and names no task_await", async () => {
    const s = await setUp();
    const call = s.runBridgedTask({ ...BEST_OF_3, n: 2 }, new AbortController());
    const [archived, kept] = await createdCandidates(s, 2, call);
    expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    const longReport = "x".repeat(TOOL_TEXT_PAGE_MAX_CHARS + 1_000);
    await s.finish(kept, longReport);

    const result = await call;
    expect(result.tasks).toMatchObject([
      { taskId: archived.handleId, status: "interrupted" },
      { taskId: kept.handleId, status: "completed" },
    ]);
    const reports = result.reports as Array<Record<string, unknown>>;
    expect(reports).toHaveLength(1);
    expect(reports[0].reportMarkdown).toBe(longReport);
    expect(reports[0].nextCharOffset).toBeUndefined();
    expect(String(result.note)).not.toContain("task_await");
  });
});

describe("a disposable best-of", () => {
  // A disposable row is removed when its turn settles, and its row is the only record of its
  // group: the group would release while the siblings still run.
  test("is refused before any workspace is created, by the tool and by the manager", async () => {
    const s = await setUp();
    await Promise.resolve(
      expect(s.runTask({ ...BEST_OF_3, workspace: { disposable: true } })).rejects.toThrow(
        "task tool input validation failed"
      )
    );
    const created = await s.manager.createWorkspaceTurn({
      ownerWorkspaceId: s.creator,
      prompt: "Find the bug",
      title: "Bug hunt",
      workspace: { mode: "new", disposable: true },
      bestOf: { groupId: "group-disposable", index: 0, total: 2 },
    });
    expect(created.success).toBe(false);
    expect(await s.candidates()).toEqual([]);
  });
});

describe("archiving a candidate while its group is held", () => {
  // The archive ends the candidate's turn as interrupted whether or not it streams right then (a
  // turn between two streams has no stream to abort). The group then settles with it.
  test.each([
    ["streaming", true],
    ["between streams", false],
  ] as const)(
    "a foreground call returns once, with the archived %s candidate interrupted",
    async (_label, streaming) => {
      const s = await setUp();
      const call = s.runTask({ ...BEST_OF_3, n: 2 });
      const [archived, kept] = await createdCandidates(s, 2, call);
      if (streaming) s.startStream(archived.workspaceId);

      expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
        Ok({ kind: "archived" })
      );
      expect(await isPending(call)).toBe(true);
      await s.finish(kept, "the kept answer");

      expect(await call).toMatchObject({
        tasks: [
          { taskId: archived.handleId, status: "interrupted" },
          { taskId: kept.handleId, status: "completed" },
        ],
        reports: [{ taskId: kept.handleId, reportMarkdown: "the kept answer" }],
      });
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toEqual([]);
    }
  );

  test("a background group wakes its creator once, with the archived candidate interrupted", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [archived, second, third] = await s.candidates();

    expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    await flushTerminalAttentionDrains(s.taskService);
    await s.finish(second, "answer 1");
    expect(s.wakes()).toEqual([]);
    await s.finish(third, "answer 2");

    expect(s.wakes()).toHaveLength(1);
    expect(await s.taskAwait([second.handleId], 0)).toMatchObject([
      { status: "interrupted", taskId: archived.handleId },
      { status: "completed", taskId: second.handleId },
      { status: "completed", taskId: third.handleId },
    ]);
  });

  test("a single turn between streams settles interrupted when its workspace is archived", async () => {
    const s = await setUp();
    const created = await s.manager.createWorkspaceTurn({
      ownerWorkspaceId: s.creator,
      prompt: "go",
      title: "Single",
      workspace: { mode: "new" },
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    const wait = s.manager.waitForWorkspaceTurn(created.data.taskId, {
      requestingWorkspaceId: s.creator,
      timeoutMs: 60_000,
    });
    wait.catch(() => undefined);

    expect(await s.workspaceService.archive(created.data.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    expect((await s.manager.getWorkspaceTurnRecord(s.creator, created.data.taskId))?.status).toBe(
      "interrupted"
    );
    await Promise.resolve(expect(wait).rejects.toThrow());
  });
});

const LONE = { kind: "workspace", prompt: "Find the bug", title: "Bug hunt" };

/**
 * Who waits for the archived turn: the creator's foreground call, its task_await on a background
 * call, its bash-only call (held until the turn settles), or nobody, so the turn wakes it.
 */
type ArchiveWaiter = "foreground call" | "task_await" | "bash-only call" | "background wake";

/**
 * The archived turn's place: a lone target, a candidate whose sibling still runs (the archive does
 * not settle the group), or the group's last running candidate (the archive settles the group).
 */
type ArchiveShape = "lone target" | "candidate beside a running sibling" | "last running candidate";

const ARCHIVE_WAITERS: ArchiveWaiter[] = [
  "foreground call",
  "task_await",
  "bash-only call",
  "background wake",
];
const ARCHIVE_SHAPES: ArchiveShape[] = [
  "lone target",
  "candidate beside a running sibling",
  "last running candidate",
];
const ARCHIVE_CASES = ARCHIVE_SHAPES.flatMap((shape) =>
  ARCHIVE_WAITERS.flatMap((waiter) =>
    ([true, false] as const).map((streaming) => ({ shape, waiter, streaming }))
  )
);

describe("archiving a running created workspace", () => {
  // TaskService's archive stop (stopAgentTaskForArchiveWhileTaskTreeLocked) is the one place an
  // archive ends a turn that has no stream to abort. Each waiter hears the archived turn settle
  // once, as interrupted: its call or task_await returns, or the creator wakes, never both. A
  // candidate's waiter hears it with its group, once the group settled.
  test.each(ARCHIVE_CASES)(
    "releases the $waiter of a $shape once (streaming: $streaming)",
    async ({ shape, waiter, streaming }) => {
      const s = await setUp();
      const args = shape === "lone target" ? LONE : { ...BEST_OF_3, n: 2 };
      const count = shape === "lone target" ? 1 : 2;
      let call: Promise<unknown> | undefined;
      let records: WorkspaceTurnTaskHandleRecord[];
      if (waiter === "foreground call" || waiter === "bash-only call") {
        call =
          waiter === "foreground call"
            ? s.runTask(args)
            : s.runBridgedTask(args, new AbortController());
        records = await createdCandidates(s, count, call);
      } else {
        await s.runTask({ ...args, run_in_background: true });
        records = await s.candidates();
      }
      const [archived, sibling] = records;
      if (streaming) s.startStream(archived.workspaceId);
      if (shape === "last running candidate") await s.finish(sibling, "the kept answer");
      if (waiter === "task_await") {
        call = s.taskAwait([archived.handleId], 60);
        // The row is "archived while task_await waits": its waiter is registered before the archive.
        await waitForCondition(() => s.taskService.isForegroundAwaiting(s.creator));
      }
      if (call != null) expect(await isPending(call)).toBe(true);

      expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
        Ok({ kind: "archived" })
      );
      await flushTerminalAttentionDrains(s.taskService);
      expect((await s.manager.getWorkspaceTurnRecord(s.creator, archived.handleId))?.status).toBe(
        "interrupted"
      );
      if (shape === "candidate beside a running sibling") {
        // The group still holds the archived candidate's result.
        if (call != null) expect(await isPending(call)).toBe(true);
        expect(s.wakes()).toEqual([]);
        await s.finish(sibling, "the kept answer");
      }

      if (call != null) {
        expect(await settles(call)).toBe(true);
        const settled = await call.then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        if (waiter === "task_await") {
          expect(
            (settled as { value: Results["results"] }).value.map((result) => [
              result.taskId,
              result.status,
            ])
          ).toEqual(
            shape === "lone target"
              ? [[archived.handleId, "interrupted"]]
              : [
                  [archived.handleId, "interrupted"],
                  [sibling.handleId, "completed"],
                ]
          );
        } else if (shape === "lone target") {
          // A lone call has no result to return for an interrupted turn: it fails with the reason.
          expect(settled).toEqual({ error: expect.any(Error) });
          expect(String((settled as { error: unknown }).error)).toContain("interrupted");
        } else {
          expect(settled).toMatchObject({
            value: {
              tasks: [
                { taskId: archived.handleId, status: "interrupted" },
                { taskId: sibling.handleId, status: "completed" },
              ],
              reports: [{ taskId: sibling.handleId, reportMarkdown: "the kept answer" }],
            },
          });
        }
      }

      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      if (waiter !== "background wake") {
        expect(s.wakes()).toEqual([]);
        return;
      }
      // Nobody waited, so the creator wakes once, as for any settlement of a background call: an
      // archive by the user or another agent is no stop the creator asked for. A group wakes once
      // it settled, and its wake names every candidate.
      const group = shape === "lone target" ? [archived] : [archived, sibling];
      expect(s.wakes()).toHaveLength(1);
      for (const record of group) expect(s.wakes()[0]).toContain(record.handleId);
      expect(
        (await s.taskAwait([archived.handleId], 0)).map((result) => [result.taskId, result.status])
      ).toEqual(
        shape === "lone target"
          ? [[archived.handleId, "interrupted"]]
          : [
              [archived.handleId, "interrupted"],
              [sibling.handleId, "completed"],
            ]
      );
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toHaveLength(1);
    }
  );
});

/**
 * A point the code under test stops at until the test opens it: `reached` resolves when the code
 * arrives (`pass`), so a test orders events by awaiting it, with no sleeps.
 */
function gate() {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  let passed = false;
  return {
    reached: reached.promise,
    open: () => opened.resolve(),
    wasPassed: () => passed,
    pass: async () => {
      passed = true;
      reached.resolve();
      await opened.promise;
    },
  };
}

/**
 * Holds candidate 2's create at a gate, so candidates 0 and 1 are created and may settle while it
 * runs. With `fails`, that create fails once the gate opens.
 */
function holdLastCreate(s: Harness, fails = false) {
  const create = s.manager.createWorkspaceTurn.bind(s.manager);
  const creatingLast = gate();
  const othersCreated = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  spyOn(s.manager, "createWorkspaceTurn").mockImplementation(async (createArgs) => {
    const index = createArgs.bestOf?.index ?? -1;
    if (index === 2) {
      await creatingLast.pass();
      if (fails) return Err("Task.createWorkspaceTurn: provisioning failed");
    }
    const created = await create(createArgs);
    othersCreated[index]?.resolve();
    return created;
  });
  return {
    open: creatingLast.open,
    /** Once candidate 2's create waits at the gate and the other two are created. */
    othersCreated: async () => {
      await creatingLast.reached;
      await Promise.all(othersCreated.map((created) => created.promise));
    },
  };
}

describe("each settled turn reaches its creator once, whatever the order", () => {
  // A bash-only call prints its turns' results itself, so no wake may name them. Here each turn
  // settles before the call waits on it (the call stops in `started`), and a drain runs while the
  // call records the wakes as delivered (it stops in that consumption).
  test.each(
    ARCHIVE_SHAPES.flatMap((shape) =>
      ([true, false] as const).map((streaming) => ({ shape, streaming }))
    )
  )(
    "a bash-only call of a $shape wakes nobody when its turns settle before it waits (streaming: $streaming)",
    async ({ shape, streaming }) => {
      const s = await setUp();
      const beforeWaiting = gate();
      const recording = gate();
      const consume = s.manager.markWorkspaceTurnTerminalAttentionConsumed.bind(s.manager);
      spyOn(s.manager, "markWorkspaceTurnTerminalAttentionConsumed").mockImplementation(
        async (params) => {
          await recording.pass();
          await consume(params);
        }
      );
      const args = shape === "lone target" ? LONE : { ...BEST_OF_3, n: 2 };
      const call = s.runBridgedTask(args, new AbortController(), beforeWaiting.pass);
      await beforeWaiting.reached;
      const [archived, sibling] = await s.candidates();
      if (streaming) s.startStream(archived.workspaceId);
      if (shape === "last running candidate") await s.finish(sibling, "the kept answer");
      expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
        Ok({ kind: "archived" })
      );
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toEqual([]);

      beforeWaiting.open();
      if (shape === "candidate beside a running sibling") {
        await s.finish(sibling, "the kept answer");
      }
      await recording.reached;
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toEqual([]);

      recording.open();
      const settled = await call.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      if (shape === "lone target") {
        expect(String((settled as { error: unknown }).error)).toContain("interrupted");
      } else {
        expect(settled).toMatchObject({
          value: {
            tasks: [
              { taskId: archived.handleId, status: "interrupted" },
              { taskId: sibling.handleId, status: "completed" },
            ],
            reports: [{ taskId: sibling.handleId, reportMarkdown: "the kept answer" }],
          },
        });
      }
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toEqual([]);
    }
  );

  // A drain read the call's wakes as pending before the call recorded them delivered, and decides
  // only after the call let go of them: the reread right before its send finds them delivered.
  test("a drain that read a bash-only call's wakes before the call recorded them sends none", async () => {
    const s = await setUp();
    const beforeWaiting = gate();
    const call = s.runBridgedTask(
      { ...BEST_OF_3, n: 2 },
      new AbortController(),
      beforeWaiting.pass
    );
    await beforeWaiting.reached;
    const [archived, sibling] = await s.candidates();
    await s.finish(sibling, "the kept answer");
    expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);

    const listPending = s.terminalAttentionStore.listPending.bind(s.terminalAttentionStore);
    const reading = gate();
    let stopNextRead = true;
    spyOn(s.terminalAttentionStore, "listPending").mockImplementation(async (ownerWorkspaceId) => {
      const pending = await listPending(ownerWorkspaceId);
      if (stopNextRead && ownerWorkspaceId === s.creator) {
        stopNextRead = false;
        await reading.pass();
      }
      return pending;
    });
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await reading.reached;
    beforeWaiting.open();
    expect(await call).toMatchObject({
      tasks: [
        { taskId: archived.handleId, status: "interrupted" },
        { taskId: sibling.handleId, status: "completed" },
      ],
    });
    reading.open();
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  // The live finding: every candidate was terminal, but the last one's wake was not written yet
  // when a drain read the pending wakes. That drain must hold the group, so the one wake names all.
  test("a background group's one wake names every candidate when the last one's wake is written late", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second, third] = await s.candidates();
    await s.finish(first, "answer 0");
    await s.finish(second, "answer 1");
    const enqueue = s.taskService.enqueueTerminalAttention.bind(s.taskService);
    const writing = gate();
    spyOn(s.taskService, "enqueueTerminalAttention").mockImplementation(async (params) => {
      if (params.sourceId === third.handleId) await writing.pass();
      await enqueue(params);
    });

    const finishing = s.finish(third, "answer 2");
    await writing.reached;
    expect(s.row(third.workspaceId)).toBeDefined();
    expect((await s.manager.getWorkspaceTurnRecord(s.creator, third.handleId))?.status).toBe(
      "completed"
    );
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);

    writing.open();
    await finishing;
    expect(s.wakes()).toHaveLength(1);
    for (const record of [first, second, third]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  // A drain read the pending wakes before the archive wrote the archived candidate's wake, and
  // decides after the archive let go of it. That wake is pending but not in the drain's batch, so
  // the drain holds the group, and the next drain's one wake names both candidates.
  test("a background group's one wake names the archived candidate whose wake came after the drain's read", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, n: 2, run_in_background: true });
    const [archived, sibling] = await s.candidates();
    await s.finish(sibling, "the kept answer");
    expect(s.wakes()).toEqual([]);

    const listPending = s.terminalAttentionStore.listPending.bind(s.terminalAttentionStore);
    const reading = gate();
    let stopNextRead = true;
    spyOn(s.terminalAttentionStore, "listPending").mockImplementation(async (ownerWorkspaceId) => {
      const pending = await listPending(ownerWorkspaceId);
      if (stopNextRead && ownerWorkspaceId === s.creator) {
        stopNextRead = false;
        await reading.pass();
      }
      return pending;
    });
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await reading.reached;
    expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    reading.open();
    await flushTerminalAttentionDrains(s.taskService);

    expect(s.wakes()).toHaveLength(1);
    for (const record of [archived, sibling]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  // The archive writes an explicit Stop (which owes no wake) and only then the archived
  // candidate's wake. A drain in between must hold the group, so its one wake names both.
  test("a drain between an archive's stop and its wake holds the group", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, n: 2, run_in_background: true });
    const [archived, sibling] = await s.candidates();
    await s.finish(sibling, "the kept answer");
    const notify = s.manager.markWorkspaceTurnBackgroundWorkNotifyOnTerminal.bind(s.manager);
    const waking = gate();
    spyOn(s.manager, "markWorkspaceTurnBackgroundWorkNotifyOnTerminal").mockImplementation(
      async (taskId, ownerWorkspaceId) => {
        await waking.pass();
        await notify(taskId, ownerWorkspaceId);
      }
    );

    const archiving = s.workspaceService.archive(archived.workspaceId);
    await waking.reached;
    expect((await s.manager.getWorkspaceTurnRecord(s.creator, archived.handleId))?.status).toBe(
      "interrupted"
    );
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);

    waking.open();
    expect(await archiving).toEqual(Ok({ kind: "archived" }));
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toHaveLength(1);
    for (const record of [archived, sibling]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  // A task_await retires a candidate's wake only once it returned the whole group, so a drain
  // that runs after the group settled but before that retire must still leave the wakes alone.
  // The candidate archived while task_await waits is an explicit Stop: it owes no wake that could
  // hold the group, so only the task_await's hold does.
  test("a drain while task_await returns a settled group wakes nobody", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, n: 2, run_in_background: true });
    const [archived, sibling] = await s.candidates();
    await s.finish(sibling, "the kept answer");
    const consume = s.manager.markWorkspaceTurnTerminalAttentionConsumed.bind(s.manager);
    const retiring = gate();
    spyOn(s.manager, "markWorkspaceTurnTerminalAttentionConsumed").mockImplementation(
      async (params) => {
        if (params.returnedWholeGroup === true) await retiring.pass();
        await consume(params);
      }
    );

    const awaited = s.taskAwait([archived.handleId], 60);
    await waitForCondition(() => s.taskService.isForegroundAwaiting(s.creator));
    expect(await s.workspaceService.archive(archived.workspaceId)).toEqual(
      Ok({ kind: "archived" })
    );
    await retiring.reached;
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);

    retiring.open();
    expect((await awaited).map((result) => [result.taskId, result.status])).toEqual([
      [archived.handleId, "interrupted"],
      [sibling.handleId, "completed"],
    ]);
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  // A candidate whose create has not settled is no member yet (slow provisioning, or a create that
  // waits for a parallel slot): its group holds until every create settled.
  test.each([
    ["is created and completes", false],
    ["fails", true],
  ] as const)(
    "a background group holds while one candidate's create runs, and when it %s the group reports once",
    async (_label, createFails) => {
      const s = await setUp();
      const lastCreate = holdLastCreate(s, createFails);
      const call = s.runTask({ ...BEST_OF_3, run_in_background: true });
      await lastCreate.othersCreated();
      const [first, second] = await s.candidates();
      await s.finish(first, "answer 0");
      await s.finish(second, "answer 1");
      expect(s.wakes()).toEqual([]);
      const early = await s.taskAwait([first.handleId], 0);
      expect(early.map((result) => [result.taskId, result.status])).toEqual([
        [first.handleId, "running"],
        [second.handleId, "running"],
      ]);
      expect(early.some((result) => "reportMarkdown" in result)).toBe(false);

      lastCreate.open();
      expect(await settles(call)).toBe(true);
      await flushTerminalAttentionDrains(s.taskService);
      const records = await s.candidates();
      expect(records).toHaveLength(createFails ? 2 : 3);
      if (!createFails) {
        expect(s.wakes()).toEqual([]);
        await s.finish(records[2], "answer 2");
      }
      expect(s.wakes()).toHaveLength(1);
      for (const record of records) expect(s.wakes()[0]).toContain(record.handleId);
      expect(
        (await s.taskAwait([first.handleId], 0)).map((result) => [result.taskId, result.status])
      ).toEqual(records.map((record) => [record.handleId, "completed"]));
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toHaveLength(1);
    }
  );

  // The shapes that print their own result wait only once every create settled, so a candidate
  // that settles while a sibling's create runs reaches the call's one result and no wake.
  test.each([
    ["foreground", false],
    ["bash-only", true],
  ] as const)(
    "a %s call returns its group once when a candidate settles while a sibling's create runs",
    async (_shape, bashOnly) => {
      const s = await setUp();
      const lastCreate = holdLastCreate(s);
      const call = bashOnly
        ? s.runBridgedTask(BEST_OF_3, new AbortController())
        : s.runTask(BEST_OF_3);
      await lastCreate.othersCreated();
      const [first, second] = await s.candidates();
      await s.finish(first, "answer 0");
      await s.finish(second, "answer 1");
      expect(s.wakes()).toEqual([]);
      expect(await isPending(call)).toBe(true);

      lastCreate.open();
      const third = (await createdCandidates(s, 3, call))[2];
      expect(await isPending(call)).toBe(true);
      await s.finish(third, "answer 2");
      expect(await call).toMatchObject({
        status: "completed",
        taskIds: [first.handleId, second.handleId, third.handleId],
        reports: [
          { taskId: first.handleId, reportMarkdown: "answer 0" },
          { taskId: second.handleId, reportMarkdown: "answer 1" },
          { taskId: third.handleId, reportMarkdown: "answer 2" },
        ],
      });
      s.taskService.scheduleTerminalAttentionDrain(s.creator);
      await flushTerminalAttentionDrains(s.taskService);
      expect(s.wakes()).toEqual([]);
    }
  );

  // One drain decides a group once: it checked one candidate while the archive still held the
  // other's wake, and the archive let go before it checked the second. Deciding each wake on its
  // own would send the second alone and the first in a later wake: two wakes for one group.
  test("a drain sends a group's wakes together even when a hold is let go mid-drain", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, n: 2, run_in_background: true });
    const [archived, sibling] = await s.candidates();
    await s.finish(sibling, "the kept answer");
    const notify = s.manager.markWorkspaceTurnBackgroundWorkNotifyOnTerminal.bind(s.manager);
    const woken = gate();
    spyOn(s.manager, "markWorkspaceTurnBackgroundWorkNotifyOnTerminal").mockImplementation(
      async (taskId, ownerWorkspaceId) => {
        await notify(taskId, ownerWorkspaceId);
        await woken.pass();
      }
    );
    const archiving = s.workspaceService.archive(archived.workspaceId);
    await woken.reached;
    // The wake's own drain finds the group held; only the drain below runs from here on.
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);

    // That drain stops as it reads the second of the two candidates.
    const readRecord = s.manager.getWorkspaceTurnRecord.bind(s.manager);
    const checkingSecond = gate();
    const read = new Set<string>();
    spyOn(s.manager, "getWorkspaceTurnRecord").mockImplementation(async (owner, handleId) => {
      read.add(handleId);
      if (read.size === 2 && !checkingSecond.wasPassed()) await checkingSecond.pass();
      return await readRecord(owner, handleId);
    });
    s.taskService.scheduleTerminalAttentionDrain(s.creator);
    await checkingSecond.reached;
    woken.open();
    expect(await archiving).toEqual(Ok({ kind: "archived" }));
    checkingSecond.open();
    await flushTerminalAttentionDrains(s.taskService);

    expect(s.wakes()).toHaveLength(1);
    for (const record of [archived, sibling]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  // A snapshot of a held group shows a finished candidate as running: it returned no result for
  // it, so it leaves that candidate's wake to the group's wake.
  test("a task_await snapshot of a held group leaves the finished candidate's wake to the group", async () => {
    const s = await setUp();
    await s.runTask({ ...BEST_OF_3, n: 2, run_in_background: true });
    const [first, second] = await s.candidates();
    await s.finish(first, "answer 0");
    expect((await s.taskAwait([first.handleId], 0)).map((result) => result.status)).toEqual([
      "running",
      "running",
    ]);

    await s.finish(second, "answer 1");
    expect(s.wakes()).toHaveLength(1);
    for (const record of [first, second]) expect(s.wakes()[0]).toContain(record.handleId);
  });

  // Two lone turns are no group: a drain that ran before the second one's wake was written names
  // the first alone, and the second then wakes its creator on its own. Each wake marks delivered
  // only the turns it names. Main behaves the same.
  test("two lone background turns that finish together wake their creator once for each", async () => {
    const s = await setUp();
    await s.runTask({ ...LONE, run_in_background: true }, "call-lone-1");
    await s.runTask({ ...LONE, run_in_background: true }, "call-lone-2");
    const [first, second] = await s.candidates();
    const enqueue = s.taskService.enqueueTerminalAttention.bind(s.taskService);
    const writing = gate();
    spyOn(s.taskService, "enqueueTerminalAttention").mockImplementation(async (params) => {
      if (params.sourceId === second.handleId) await writing.pass();
      await enqueue(params);
    });

    const finishingSecond = s.finish(second, "answer 2");
    await writing.reached;
    await s.finish(first, "answer 1");
    expect(s.wakes()).toHaveLength(1);
    expect(s.wakes()[0]).toContain(first.handleId);
    expect(s.wakes()[0]).not.toContain(second.handleId);

    writing.open();
    await finishingSecond;
    expect(s.wakes()).toHaveLength(2);
    expect(s.wakes()[1]).toContain(second.handleId);
    expect(s.wakes()[1]).not.toContain(first.handleId);
  });
});

const SUB_A = "sub-agent-a";
const SUB_B = "sub-agent-b";
const subAgentGroup = (index: number) => ({
  bestOf: { groupId: "sub-agent-group", index, total: 2 },
});

/** Sub-agent report rows in the creator's chat, by task. */
async function subAgentReportsIn(historyService: HistoryService, workspaceId: string) {
  const history = await collectFullHistory(historyService, workspaceId);
  return history.flatMap((message) => {
    const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
    const report = parseSubagentReportEnvelope(text.join(""));
    return report == null ? [] : [report.taskId];
  });
}

describe("a creator with a sub-agent group and a workspace-turn group at once", () => {
  test("two foreground calls each return their own group, at their own time", async () => {
    const s = await setUp({
      rows: (projectPath) => [
        subAgent(projectPath, SUB_A, "1111111111", subAgentGroup(0)),
        subAgent(projectPath, SUB_B, "1111111111", subAgentGroup(1)),
      ],
    });
    const created = [SUB_A, SUB_B];
    spyOn(s.taskService, "create").mockImplementation(() =>
      Promise.resolve(Ok({ taskId: created.shift() ?? "", kind: "agent", status: "running" }))
    );
    const subAgentCall = s.runTask(
      { agentId: "explore", prompt: "look", title: "Look", n: 2 },
      "call-sub-agents"
    );
    const workspaceCall = s.runTask(BEST_OF_3, "call-workspaces");
    const [first, second, third] = await createdCandidates(s, 3, workspaceCall);

    await s.finish(first, "answer 0");
    await s.report(SUB_A, "sub-agent answer A");
    await s.report(SUB_B, "sub-agent answer B");
    expect(await subAgentCall).toMatchObject({
      status: "completed",
      taskIds: [SUB_A, SUB_B],
      reports: [{ reportMarkdown: "sub-agent answer A" }, { reportMarkdown: "sub-agent answer B" }],
    });
    expect(await isPending(workspaceCall)).toBe(true);

    await s.finish(second, "answer 1");
    await s.finish(third, "answer 2");
    expect(await workspaceCall).toMatchObject({
      status: "completed",
      taskIds: [first.handleId, second.handleId, third.handleId],
    });
    await flushTerminalAttentionDrains(s.taskService);
    expect(s.wakes()).toEqual([]);
  });

  test("background sub-agent reports reach the creator while the workspace-turn group is held, and the group wakes it once", async () => {
    const background = { taskAttentionPolicy: "notify_on_terminal" as const };
    const s = await setUp({
      rows: (projectPath) => [
        subAgent(projectPath, SUB_A, "1111111111", { ...subAgentGroup(0), ...background }),
        subAgent(projectPath, SUB_B, "1111111111", { ...subAgentGroup(1), ...background }),
      ],
    });
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second, third] = await s.candidates();

    await s.finish(first, "answer 0");
    await s.report(SUB_A, "sub-agent answer A");
    await s.report(SUB_B, "sub-agent answer B");
    await s.finish(second, "answer 1");
    // The sub-agents' reports were not held behind the workspace-turn group...
    expect(await subAgentReportsIn(s.historyService, s.creator)).toEqual([SUB_A, SUB_B]);
    // ...and no wake so far released it.
    const handles = [first, second, third].map((record) => record.handleId);
    expect(s.wakes().filter((wake) => handles.some((id) => wake.includes(id)))).toEqual([]);

    await s.finish(third, "answer 2");
    const groupWakes = s.wakes().filter((wake) => handles.some((id) => wake.includes(id)));
    expect(groupWakes).toHaveLength(1);
    for (const id of handles) expect(groupWakes[0]).toContain(id);
  });

  // An interrupted creator turn leaves its pending task call in the partial; a sub-agent group's
  // reports finalize a pending sub-agent call there. A pending workspace call is not theirs.
  test.each([1, 3])(
    "sub-agent reports never finalize a pending kind=workspace call (n=%d) in the creator's partial",
    async (n) => {
      const s = await setUp({
        rows: (projectPath) => [
          subAgent(projectPath, SUB_A, "1111111111", subAgentGroup(0)),
          subAgent(projectPath, SUB_B, "1111111111", subAgentGroup(1)),
        ],
      });
      const partial = createMuxMessage(
        "assistant-creator-partial",
        "assistant",
        "",
        { timestamp: Date.now() - 60_000 },
        [
          {
            type: "dynamic-tool",
            toolCallId: "pending-workspace-call",
            toolName: "task",
            input: {
              kind: "workspace",
              prompt: "Find the bug",
              title: "Look",
              ...(n > 1 ? { n } : {}),
            },
            state: "input-available",
          },
        ]
      );
      expect((await s.historyService.writePartial(s.creator, partial)).success).toBe(true);

      await s.report(SUB_A, "sub-agent answer A");
      await s.report(SUB_B, "sub-agent answer B");

      expect(getTaskToolPart(await s.historyService.readPartial(s.creator))?.state).toBe(
        "input-available"
      );
      expect(await subAgentReportsIn(s.historyService, s.creator)).toEqual([SUB_A, SUB_B]);
    }
  );
});

// An older build (main 234d49f366) reads a candidate row as this build writes it: a root row with
// creatorWorkspaceId and bestOf, and no parentWorkspaceId. Its TaskService must not take it for a
// sub-agent, nor for a member of a sub-agent group.
describe("a created candidate row, as TaskService reads it", () => {
  const candidate = (projectPath: string, id: string, index: number): WorkspaceConfigEntry =>
    projectWorkspace(projectPath, id, id, {
      runtimeConfig: { type: "local" },
      creatorWorkspaceId: "1111111111",
      title: "Look",
      agentId: "explore",
      bestOf: { groupId: "task-group:1111111111:call-workspaces", index, total: 2 },
    });

  test("is no sub-agent: not active, not a descendant", async () => {
    const s = await setUp({
      rows: (projectPath) => [
        candidate(projectPath, "candidate-0", 0),
        candidate(projectPath, "candidate-1", 1),
      ],
    });
    s.startStream("candidate-0");

    const cfg = s.config.loadConfigOrDefault();
    expect(s.taskService.countActiveAgentTasks(cfg)).toBe(0);
    expect(s.taskService.hasActiveDescendantAgentTasks(cfg, s.creator)).toBe(false);
    expect(s.taskService.listActiveDescendantAgentTaskIds(s.creator)).toEqual([]);
    expect(await s.taskService.isDescendantAgentTask(s.creator, "candidate-0")).toBe(false);
  });

  test("joins no sub-agent group of the same size and title", async () => {
    const s = await setUp({
      rows: (projectPath) => [
        candidate(projectPath, "candidate-0", 0),
        candidate(projectPath, "candidate-1", 1),
        subAgent(projectPath, SUB_A, "1111111111", { ...subAgentGroup(0), title: "Look" }),
        subAgent(projectPath, SUB_B, "1111111111", { ...subAgentGroup(1), title: "Look" }),
      ],
    });
    // The creator's turn was cut while its best-of sub-agent call waited.
    const partial = createMuxMessage(
      "assistant-creator-partial",
      "assistant",
      "",
      { timestamp: Date.now() - 60_000 },
      [
        {
          type: "dynamic-tool",
          toolCallId: "pending-sub-agent-call",
          toolName: "task",
          input: { agentId: "explore", prompt: "Look", title: "Look", n: 2 },
          state: "input-available",
        },
      ]
    );
    expect((await s.historyService.writePartial(s.creator, partial)).success).toBe(true);

    await s.report(SUB_A, "sub-agent answer A");
    expect(getTaskToolPart(await s.historyService.readPartial(s.creator))?.state).toBe(
      "input-available"
    );
    await s.report(SUB_B, "sub-agent answer B");
    const finalized = getTaskToolPart(await s.historyService.readPartial(s.creator));
    expect(finalized).toMatchObject({
      state: "output-available",
      output: { status: "completed", taskIds: [SUB_A, SUB_B] },
    });
  });
});

// Candidates stay independent of the creator that picks among them: #8700 isolates every row with
// bestOf from peer messaging (buildMessagingIsolation), and a created candidate is a root row with
// no parentWorkspaceId. A workspace the same creator made without best-of stands beside them, so
// each refusal shows one side's isolation: the candidate's as sender, then as target.
describe("a created candidate's messaging", () => {
  test("is refused as a peer sender and target, while its creator may still guide it", async () => {
    const s = await setUp();
    await s.config.editConfig((cfg) => {
      cfg.projects.get(s.projectPath)?.workspaces.push(
        projectWorkspace(s.projectPath, "made", "made", {
          runtimeConfig: { type: "local" },
          creatorWorkspaceId: s.creator,
        })
      );
      return cfg;
    });
    await s.runTask({ ...BEST_OF_3, run_in_background: true });
    const [first, second] = (await s.candidates()).map((record) => record.workspaceId);

    for (const [sender, target] of [
      [first, "made"],
      ["made", first],
      [first, second],
      [first, s.creator],
    ]) {
      expect(await s.taskService.sendAgentTreeMessage(sender, target, "Hello")).toMatchObject(
        Err({ code: "refused" })
      );
    }
    expect(s.taskService.listTaskTreeAgents(first).callerPeerMessagingRestricted).toBe(true);
    expect(await s.taskService.sendAgentTreeMessage(s.creator, first, "Guidance")).toMatchObject(
      Ok({ relation: "target_descendant" })
    );
  });
});

// desktop on a workspace turn: "shared" borrows the creator's desktop under the one-active-borrower
// rule, with the borrower link on the creator instead of a parent; "isolated" is the workspace's own.
describe("the desktop of a workspace turn", () => {
  const SHARED = {
    kind: "workspace",
    prompt: "Click through the app",
    title: "Operator",
    desktop: "shared",
    run_in_background: true,
  };

  test("a shared one drives its creator's desktop", async () => {
    const s = await setUp();
    await s.runTask(SHARED);
    const [record] = await s.candidates();

    expect(s.row(record.workspaceId)).toMatchObject({
      taskDesktopOwnerWorkspaceId: s.creator,
      taskExecutionId: record.handleId,
      taskExecutionStatus: "running",
    });
    expect(s.row(record.workspaceId)?.parentWorkspaceId).toBeUndefined();
    const desktops = new DesktopInputCoordinator(s.config);
    expect(desktops.resolveTarget(record.workspaceId).ownerWorkspaceId).toBe(s.creator);
    expect(await desktops.withInput(record.workspaceId, () => Promise.resolve("typed"))).toBe(
      "typed"
    );
  });

  test("a second shared one is refused while the first runs, and admitted once it settled", async () => {
    const s = await setUp();
    await s.runTask(SHARED, "call-first");
    const [first] = await s.candidates();

    await Promise.resolve(
      expect(s.runTask(SHARED, "call-second")).rejects.toThrow(
        `controlled by active borrower ${first.workspaceId}`
      )
    );
    // The refused call left no workspace behind.
    expect(await s.candidates()).toHaveLength(1);

    await s.finish(first, "done");
    expect(s.row(first.workspaceId)?.taskDesktopOwnerWorkspaceId).toBeUndefined();
    await s.runTask(SHARED, "call-third");
    const records = await s.candidates();
    expect(records).toHaveLength(2);
    expect(s.row(records[1].workspaceId)).toMatchObject({
      taskDesktopOwnerWorkspaceId: s.creator,
      taskExecutionStatus: "running",
    });
  });

  test("an isolated one gets its own desktop, beside a shared one", async () => {
    const s = await setUp();
    await s.runTask(SHARED, "call-shared");
    await s.runTask({ ...SHARED, desktop: "isolated", n: 2 }, "call-isolated");
    const records = await s.candidates();
    expect(records).toHaveLength(3);

    const desktops = new DesktopInputCoordinator(s.config);
    for (const record of records.filter((r) => s.row(r.workspaceId)?.bestOf != null)) {
      expect(s.row(record.workspaceId)?.taskDesktopOwnerWorkspaceId).toBeUndefined();
      expect(desktops.resolveTarget(record.workspaceId).ownerWorkspaceId).toBe(record.workspaceId);
    }
  });

  // The loan ends with the delegated turn. The user may then open the workspace and run turns of
  // their own there, and nothing marks such a turn active on the creator's desktop: it must drive
  // the workspace's own desktop, as any workspace does, and leave the creator's free.
  test("a manual turn after the settle gets the workspace's own desktop", async () => {
    const s = await setUp();
    await s.runTask(SHARED, "call-first");
    const [first] = await s.candidates();
    await s.finish(first, "done");

    const desktops = new DesktopInputCoordinator(s.config);
    // The desktop tools of the user's turn take input through withInput.
    expect(await desktops.withInput(first.workspaceId, () => Promise.resolve("typed"))).toBe(
      "typed"
    );
    expect(desktops.resolveTarget(first.workspaceId).ownerWorkspaceId).toBe(first.workspaceId);
    expect(await desktops.withInput(s.creator, () => Promise.resolve("clicked"))).toBe("clicked");
    await s.runTask(SHARED, "call-second");
    const second = (await s.candidates())[1];
    expect(desktops.resolveTarget(second.workspaceId).ownerWorkspaceId).toBe(s.creator);
    expect(await desktops.withInput(second.workspaceId, () => Promise.resolve("typed"))).toBe(
      "typed"
    );
    // The user's turn in the first workspace still drives its own desktop beside the new borrower.
    expect(await desktops.withInput(first.workspaceId, () => Promise.resolve("typed"))).toBe(
      "typed"
    );
  });

  // A follow-up (workspace.mode "existing") may not ask for a desktop, and the loan it would
  // continue has ended: it runs on the workspace's own desktop and blocks no shared borrower.
  test("a follow-up turn after the loan ended takes no part of its creator's desktop", async () => {
    const s = await setUp();
    await s.runTask(SHARED, "call-first");
    const [first] = await s.candidates();
    await s.finish(first, "done");

    await s.runTask(
      {
        kind: "workspace",
        prompt: "Check the result",
        title: "Operator",
        workspace: { mode: "existing", workspaceId: first.workspaceId },
        run_in_background: true,
      },
      "call-follow-up"
    );
    expect((await s.manager.listWorkspaceTurnTasks(s.creator)).map((r) => r.status)).toEqual([
      "completed",
      "running",
    ]);
    await s.runTask(SHARED, "call-second");
    const second = (await s.candidates())[1];
    const desktops = new DesktopInputCoordinator(s.config);
    expect(desktops.resolveTarget(second.workspaceId).ownerWorkspaceId).toBe(s.creator);
    expect(desktops.resolveTarget(first.workspaceId).ownerWorkspaceId).toBe(first.workspaceId);
  });

  // A follow-up sent while the lent turn runs waits in the workspace's queue, and its send is
  // accepted only after that turn ended the loan. It was planned under the loan, yet it starts
  // without one: it writes no mirror, and the creator's desktop stays free for another borrower.
  test("a follow-up queued behind the lent turn starts after the loan ended, with no mirror", async () => {
    const s = await setUp();
    await s.runTask(SHARED, "call-first");
    const [first] = await s.candidates();
    let firstRuns = true;
    const isBusy = s.workspaceService.isBusyForMessage.bind(s.workspaceService);
    spyOn(s.workspaceService, "isBusyForMessage").mockImplementation((workspaceId) =>
      workspaceId === first.workspaceId ? firstRuns : isBusy(workspaceId)
    );
    const hasQueued = s.workspaceService.hasPendingQueuedOrPreparingTurn.bind(s.workspaceService);
    spyOn(s.workspaceService, "hasPendingQueuedOrPreparingTurn").mockImplementation(
      (workspaceId) => (workspaceId === first.workspaceId ? firstRuns : hasQueued(workspaceId))
    );
    const queued = gate();
    const accept = s.sendMessage.getMockImplementation();
    if (accept == null) throw new Error("setUp accepts every send");
    s.sendMessage.mockImplementation(async (...args) => {
      if (args[0] === first.workspaceId) await queued.pass();
      return await accept(...args);
    });

    const followUp = s.runTask(
      {
        kind: "workspace",
        prompt: "Check the result",
        title: "Operator",
        workspace: { mode: "existing", workspaceId: first.workspaceId },
        run_in_background: true,
      },
      "call-follow-up"
    );
    await queued.reached;
    await s.finish(first, "done");
    firstRuns = false;
    queued.open();
    expect(await followUp).toMatchObject({ status: "running" });

    expect(s.row(first.workspaceId)).not.toHaveProperty("taskExecutionStatus");
    expect(s.row(first.workspaceId)).not.toHaveProperty("taskExecutionId");
    await s.runTask(SHARED, "call-second");
    const second = (await s.candidates())[1];
    const desktops = new DesktopInputCoordinator(s.config);
    expect(desktops.resolveTarget(second.workspaceId).ownerWorkspaceId).toBe(s.creator);
    expect(desktops.resolveTarget(first.workspaceId).ownerWorkspaceId).toBe(first.workspaceId);
  });

  // A restart can find a shared created row whose mirror still reads running: the process died
  // after a settlement wrote the terminal handle but before its mirror write, or mid-turn. Startup
  // reconciliation visits such rows as it visits sub-agents, and the loan ends there.
  async function restartWithLentRow(record: WorkspaceTurnTaskHandleRecord["status"] | null) {
    const s = await setUp({
      rows: (projectPath) => [
        projectWorkspace(projectPath, "operator", "operator", {
          runtimeConfig: { type: "local" },
          creatorWorkspaceId: "1111111111",
          title: "Operator",
          taskDesktopOwnerWorkspaceId: "1111111111",
          taskExecutionId: "wst_operator",
          taskExecutionStatus: "running",
        }),
      ],
    });
    if (record != null) {
      const store = (s.manager as unknown as { taskHandleStore: TaskHandleStore }).taskHandleStore;
      await store.upsertWorkspaceTurn(
        workspaceTurnRecord(s.creator, "operator", "wst_operator", record, {
          createdWorkspace: true,
          attentionPolicy: "notify_on_terminal",
        })
      );
    }
    const ownerInput = () =>
      new DesktopInputCoordinator(s.config)
        .withInput(s.creator, () => Promise.resolve("clicked"))
        .catch(String);
    expect(await ownerInput()).toContain("controlled by active borrower operator");

    await s.manager.reconcileAgentTaskExecutionIds();

    expect(s.row("operator")).not.toHaveProperty("taskDesktopOwnerWorkspaceId");
    expect(s.row("operator")).not.toHaveProperty("taskExecutionId");
    expect(s.row("operator")).not.toHaveProperty("taskExecutionStatus");
    expect(await ownerInput()).toBe("clicked");
    return s;
  }

  /** The creator's desktop admits a second shared borrower, and the lent row has its own. */
  async function expectSecondBorrowerAdmitted(s: Harness) {
    await s.runTask(SHARED, "call-after-restart");
    const [borrower] = (await s.candidates()).filter((r) => r.workspaceId !== "operator");
    const desktops = new DesktopInputCoordinator(s.config);
    expect(desktops.resolveTarget(borrower.workspaceId).ownerWorkspaceId).toBe(s.creator);
    expect(desktops.resolveTarget("operator").ownerWorkspaceId).toBe("operator");
  }

  test.each([
    ["a completed record", "completed"],
    ["no record", null],
  ] as const)(
    "a restart ends the loan of a shared one whose mirror still runs, with %s",
    async (_label, record) => {
      await expectSecondBorrowerAdmitted(await restartWithLentRow(record));
    }
  );

  test("a crash mid-turn also unbinds", async () => {
    const s = await restartWithLentRow("running");
    // The stored record, as the restart left it: any read through the manager, or the slot count of
    // the next task call, would settle a stale record itself.
    const store = (s.manager as unknown as { taskHandleStore: TaskHandleStore }).taskHandleStore;
    expect(await store.getWorkspaceTurn(s.creator, "wst_operator")).toMatchObject({
      status: "interrupted",
      error: "Workspace turn interrupted after restart",
    });
    await expectSecondBorrowerAdmitted(s);
  });

  // The pass reads config once and can overlap early clients. A follow-up admitted on the row after
  // that read owns the mirror and the loan: the pass must leave both to it.
  test("a restart leaves the loan to a turn admitted after its config read", async () => {
    const s = await setUp({
      rows: (projectPath) => [
        projectWorkspace(projectPath, "operator", "operator", {
          runtimeConfig: { type: "local" },
          creatorWorkspaceId: "1111111111",
          title: "Operator",
          taskDesktopOwnerWorkspaceId: "1111111111",
          taskExecutionId: "wst_operator",
          taskExecutionStatus: "completed",
        }),
      ],
    });
    const store = (s.manager as unknown as { taskHandleStore: TaskHandleStore }).taskHandleStore;
    await store.upsertWorkspaceTurn(
      workspaceTurnRecord(s.creator, "operator", "wst_operator", "completed", {
        createdWorkspace: true,
      })
    );
    const listAll = store.listAllWorkspaceTurns.bind(store);
    spyOn(store, "listAllWorkspaceTurns").mockImplementationOnce(async (...args) => {
      await s.config.editConfig((cfg) => {
        const row = cfg.projects.get(s.projectPath)?.workspaces.find((w) => w.id === "operator");
        if (row != null)
          Object.assign(row, { taskExecutionId: "wst_next", taskExecutionStatus: "running" });
        return cfg;
      });
      return await listAll(...args);
    });

    await s.manager.reconcileAgentTaskExecutionIds();

    expect(s.row("operator")).toMatchObject({
      taskDesktopOwnerWorkspaceId: s.creator,
      taskExecutionId: "wst_next",
      taskExecutionStatus: "running",
    });
    const desktops = new DesktopInputCoordinator(s.config);
    expect(
      await desktops.withInput(s.creator, () => Promise.resolve("clicked")).catch(String)
    ).toContain("controlled by active borrower operator");
  });

  test("n > 1 on a shared desktop is refused before any workspace is created", async () => {
    const s = await setUp();
    await Promise.resolve(
      expect(s.runTask({ ...SHARED, n: 2 })).rejects.toThrow("task tool input validation failed")
    );
    expect(await s.candidates()).toEqual([]);
  });
});

/**
 * The rule behind every way a group's results are taken. Each candidate's result reaches its
 * creator exactly once: by a wait that returns it, or by the group's one wake. Never neither, and
 * never a wake after a wait already returned it. The orders are generated, not listed: each
 * candidate settles before, during or after each waiter, so no order hides between hand-picked
 * cases. (An interrupted creator turn is left out: it wakes nobody, as a lone turn's does.)
 */
describe("every way a group's results are taken", () => {
  /** How a waiter ends. "settles" waits for the whole group; the others can end before it. */
  type CallEnd = "settles" | "queued message" | "wait runs out";
  /** "interrupted": the user stops the creator's turn, so what the wait returns reaches nobody. */
  type AwaitEnd = "snapshot" | "runs out" | "settles" | "queued message" | "interrupted";
  type Waiter =
    | { kind: "call"; end: CallEnd }
    | { kind: "task_await"; end: AwaitEnd; ids: "all" | "one" };
  interface Order {
    launch: "foreground" | "background";
    waiters: Waiter[];
    /**
     * Per candidate, when it settles: phase 2k is the gap before waiter k (the last gap is after
     * every waiter), phase 2k + 1 is during waiter k.
     */
    phases: number[];
    /** The candidate that is archived instead of finishing. */
    archived: number | null;
  }

  // An order takes 0.1 to 0.4 s. On a loaded host one has run past bun's 5 s default.
  const GENERATED_ORDER_TIMEOUT_MS = 30_000;
  // Short enough to keep the generated orders fast. A slow host can move a "during" settle after
  // the wait ran out, which is another valid order: the rule holds for every order.
  const RUNS_OUT_MS = 100;

  const describeWaiter = (waiter: Waiter) =>
    waiter.kind === "call"
      ? `the call ends by ${waiter.end}`
      : `task_await (${waiter.ids} ids) ends by ${waiter.end}`;
  const describeOrder = (order: Order) =>
    [
      `${order.launch} launch`,
      ...order.waiters.map(describeWaiter),
      `phases [${order.phases.join(", ")}]`,
      order.archived == null ? "none archived" : `candidate ${order.archived} archived`,
    ].join("; ");

  /** Every sorted phase list of 3 candidates (candidates are alike, so order within one is moot). */
  function phaseLists(allowed: readonly number[]): number[][] {
    const lists: number[][] = [];
    for (const a of allowed)
      for (const b of allowed) for (const c of allowed) if (a <= b && b <= c) lists.push([a, b, c]);
    return lists;
  }

  /** The phases an order's waiters allow: none before a call, none during a snapshot. */
  function allowedPhases(launch: Order["launch"], waiters: readonly Waiter[]): number[] {
    const phases: number[] = [];
    for (let phase = 0; phase <= 2 * waiters.length; phase++) {
      const during = phase % 2 === 1 ? waiters[(phase - 1) / 2] : undefined;
      if (launch === "foreground" && phase === 0) continue;
      if (during?.kind === "task_await" && during.end === "snapshot") continue;
      phases.push(phase);
    }
    return phases;
  }

  /** A "settles" waiter returns only once the group settled, so nobody settles after it. */
  function settlesBeforeEnd(order: Pick<Order, "waiters" | "phases">): boolean {
    return order.waiters.every(
      (waiter, k) => waiter.end !== "settles" || order.phases.every((phase) => phase <= 2 * k + 1)
    );
  }

  /**
   * An interrupt stops a wait that still waits: some candidate settles after it. (A group that
   * settled first has the call returning as the interrupt lands, as a lone turn's call does.)
   */
  function interruptedWhileWaiting(order: Pick<Order, "waiters" | "phases">): boolean {
    return order.waiters.every(
      (waiter, k) => waiter.end !== "interrupted" || order.phases.some((phase) => phase > 2 * k + 1)
    );
  }

  function ordersFor(launch: Order["launch"], waiters: Waiter[]): Order[] {
    const orders: Order[] = [];
    for (const phases of phaseLists(allowedPhases(launch, waiters))) {
      if (!settlesBeforeEnd({ waiters, phases })) continue;
      if (!interruptedWhileWaiting({ waiters, phases })) continue;
      // The first or the last to settle is archived; with one phase for all, either is the same.
      const archivedChoices = phases[0] === phases[2] ? [null, 0] : [null, 0, 2];
      for (const archived of archivedChoices) orders.push({ launch, waiters, phases, archived });
    }
    return orders;
  }

  const callWaiters: Waiter[] = (["settles", "queued message", "wait runs out"] as const).map(
    (end) => ({ kind: "call", end })
  );
  const awaitWaiters: Waiter[] = (
    ["snapshot", "runs out", "settles", "queued message", "interrupted"] as const
  )
    .flatMap((end) => (["all", "one"] as const).map((ids) => ({ end, ids })))
    .map(({ end, ids }) => ({ kind: "task_await", end, ids }));

  // Every order with at most one waiter.
  const singleWaiterOrders: Order[] = [
    ...callWaiters.flatMap((call) => ordersFor("foreground", [call])),
    ...ordersFor("background", []),
    ...awaitWaiters.flatMap((waiter) => ordersFor("background", [waiter])),
  ];

  // Orders with two waiters, the second a task_await, sampled with a fixed seed: the full space has
  // thousands of orders. A "settles" waiter returns the whole group, so it comes last.
  function mulberry32(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const twoWaiterSpace: Order[] = [
    ...callWaiters
      .filter((call) => call.end !== "settles")
      .flatMap((call) => awaitWaiters.flatMap((second) => ordersFor("foreground", [call, second]))),
    ...awaitWaiters
      .filter((first) => first.end !== "settles")
      .flatMap((first) =>
        awaitWaiters.flatMap((second) => ordersFor("background", [first, second]))
      ),
  ];
  const random = mulberry32(8704);
  const sampledTwoWaiterOrders = Array.from(
    { length: 40 },
    () => twoWaiterSpace[Math.floor(random() * twoWaiterSpace.length)]
  );

  /** A waiter's return: which candidates' results it carried, and how many wakes came before it. */
  interface Take {
    taskIds: Set<string>;
    wakesBefore: number;
  }

  /** The candidates whose result a task call's return, or a task_await's results, carry. */
  function takenTaskIds(result: unknown): Set<string> {
    const taken = new Set<string>();
    interface Entry {
      taskId: string;
      status: string;
    }
    const call = result as { reports?: Array<{ taskId: string }>; tasks?: Entry[] };
    const entries: Entry[] = Array.isArray(result) ? (result as Entry[]) : (call.tasks ?? []);
    for (const report of Array.isArray(result) ? [] : (call.reports ?? [])) {
      taken.add(report.taskId);
    }
    for (const entry of entries) {
      if (entry.status === "completed" || entry.status === "interrupted") taken.add(entry.taskId);
    }
    return taken;
  }

  async function play(order: Order) {
    const s = await setUp();
    if (order.waiters.some((waiter) => waiter.kind === "call" && waiter.end === "wait runs out")) {
      // The call's own wait limit is two minutes; the manager's timer ends it here sooner.
      const wait = s.manager.waitForWorkspaceTurn.bind(s.manager);
      spyOn(s.manager, "waitForWorkspaceTurn").mockImplementation((handleId, options) =>
        wait(handleId, { ...options, timeoutMs: options.timeoutMs ?? RUNS_OUT_MS })
      );
    }
    const takes: Take[] = [];
    const recordTake = (promise: Promise<unknown>) => {
      let settled = false;
      promise.then(
        (result) => {
          settled = true;
          takes.push({ taskIds: takenTaskIds(result), wakesBefore: s.wakes().length });
        },
        () => (settled = true)
      );
      return () => settled;
    };

    let call: Promise<unknown> | undefined;
    let callSettled = () => true;
    let candidates: WorkspaceTurnTaskHandleRecord[];
    if (order.launch === "foreground") {
      call = s.runTask(BEST_OF_3);
      callSettled = recordTake(call);
      candidates = await createdCandidates(s, 3, call);
    } else {
      await s.runTask({ ...BEST_OF_3, run_in_background: true });
      candidates = await s.candidates();
    }
    const settleIn = async (phase: number) => {
      for (const [index, candidate] of candidates.entries()) {
        if (order.phases[index] !== phase) continue;
        if (index === order.archived) {
          expect(await s.workspaceService.archive(candidate.workspaceId)).toEqual(
            Ok({ kind: "archived" })
          );
          await flushTerminalAttentionDrains(s.taskService);
        } else {
          await s.finish(candidate, `answer ${index}`);
        }
      }
    };

    for (const [k, waiter] of order.waiters.entries()) {
      await settleIn(2 * k);
      let waiting: Promise<unknown>;
      let settled: () => boolean;
      let stop: AbortController | undefined;
      if (waiter.kind === "call") {
        if (call == null) throw new Error("a call waiter comes with a foreground launch");
        waiting = call;
        settled = callSettled;
      } else {
        const timeoutSecs =
          waiter.end === "snapshot" ? 0 : waiter.end === "runs out" ? RUNS_OUT_MS / 1000 : 60;
        const ids =
          waiter.ids === "all" ? candidates.map((c) => c.handleId) : [candidates[0].handleId];
        if (waiter.end === "interrupted") {
          // A wait that returned before the user stopped the turn did reach the creator.
          const interrupt = new AbortController();
          stop = interrupt;
          const call = s.taskAwait(ids, timeoutSecs, interrupt.signal);
          waiting = call.catch(() => undefined);
          settled = recordTake(
            call.then((result) => (interrupt.signal.aborted ? Promise.reject(new Error()) : result))
          );
        } else {
          waiting = s.taskAwait(ids, timeoutSecs);
          settled = recordTake(waiting);
        }
      }
      if (waiter.end !== "snapshot") {
        await waitForCondition(() => settled() || s.taskService.isForegroundAwaiting(s.creator), {
          timeoutMs: 5_000,
        });
      }
      await settleIn(2 * k + 1);
      if (waiter.end === "queued message") {
        s.taskService.backgroundForegroundWaitsForWorkspace(s.creator);
      }
      stop?.abort();
      await waiting;
    }
    await settleIn(2 * order.waiters.length);
    await call;
    await flushTerminalAttentionDrains(s.taskService);
    return { wakes: s.wakes(), takes, candidates };
  }

  test.each(
    [...singleWaiterOrders, ...sampledTwoWaiterOrders].map(
      (order) => [describeOrder(order), order] as const
    )
  )(
    "%s",
    async (_name, order) => {
      const { wakes, takes, candidates } = await play(order);
      const groupWakes = wakes.filter((wake) => candidates.some((c) => wake.includes(c.handleId)));
      expect(groupWakes.length).toBeLessThanOrEqual(1);
      for (const candidate of candidates) {
        const wakeIndexes = wakes.flatMap((wake, index) =>
          wake.includes(candidate.handleId) ? [index] : []
        );
        const returnedBy = takes.filter((take) => take.taskIds.has(candidate.handleId));
        // Reached: a wait returned its result, or the group's wake named it.
        expect({
          candidate: candidate.handleId,
          reached: returnedBy.length > 0 || wakeIndexes.length > 0,
        }).toEqual({
          candidate: candidate.handleId,
          reached: true,
        });
        // Once: no wake names it after a wait already returned it.
        const repeated = returnedBy.some((take) =>
          wakeIndexes.some((index) => index >= take.wakesBefore)
        );
        expect({ candidate: candidate.handleId, repeated }).toEqual({
          candidate: candidate.handleId,
          repeated: false,
        });
      }
    },
    GENERATED_ORDER_TIMEOUT_MS
  );

  test("the generated orders cover every waiter and every phase", () => {
    const orders = [...singleWaiterOrders, ...sampledTwoWaiterOrders];
    const waiterKeys = new Set(orders.flatMap((order) => order.waiters.map(describeWaiter)));
    for (const waiter of [...callWaiters, ...awaitWaiters]) {
      expect(waiterKeys).toContain(describeWaiter(waiter));
    }
    expect(new Set(orders.flatMap((order) => order.phases))).toEqual(new Set([0, 1, 2, 3, 4]));
    expect(orders.some((order) => order.archived != null)).toBe(true);
  });
});
