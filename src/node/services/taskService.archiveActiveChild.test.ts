// An archived sub-agent never runs again until it is unarchived and reawakened: every message to
// it is refused. So archiving a sub-agent that still runs ends its task as task_stop does, as
// `interrupted`. Whoever waits on its report then hears that once, instead of waiting for a
// report that never comes.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { createMuxMessage } from "@/common/types/message";
import { Err, Ok } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { Workspace as WorkspaceConfigEntry } from "@/node/config";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { HistoryService } from "@/node/services/historyService";
import { waitsForUserAnswer } from "@/node/services/pendingUserAnswer";
import {
  collectFullHistory,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTaskServiceStack,
  createTestConfig,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
  workspaceTurnManagerFor,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { waitForCondition } from "@/node/services/testDispatchHelpers";
import { createAskUserQuestionTool } from "@/node/services/tools/ask_user_question";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";
import type { MutexMap } from "@/node/utils/concurrency/mutexMap";

const PARENT = "parent-archive";
const CHILD = "child-archive";
const SIBLING = "sibling-archive";
const GRANDCHILD = "grandchild-archive";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  mock.restore();
  await removeTaskServiceTestRoot(rootDir);
});

/** A sub-agent row of `parentWorkspaceId`, on the local runtime so no checkout is needed. */
function subAgent(
  projectPath: string,
  id: string,
  parentWorkspaceId: string,
  extra: Partial<WorkspaceConfigEntry> = {}
): WorkspaceConfigEntry {
  return projectWorkspace(projectPath, id, id, {
    runtimeConfig: { type: "local" },
    parentWorkspaceId,
    agentId: "explore",
    agentType: "explore",
    taskStatus: "running",
    title: id,
    ...extra,
  });
}

/**
 * The real WorkspaceService and TaskService, wired to each other as in production. Only the
 * provider stream is a fake: both services read one stream state, and stopping a stream aborts
 * its tool calls, as the stream manager does.
 */
async function setUp(
  rows: (projectPath: string) => WorkspaceConfigEntry[],
  options: { backgroundProcessManager?: BackgroundProcessManager } = {}
) {
  const config = await createTestConfig(rootDir);
  const historyService = new HistoryService(config);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      // createdAt set: a metadata read would otherwise migrate it in.
      projectWorkspace(projectPath, PARENT, PARENT, {
        runtimeConfig: { type: "local" },
        createdAt: "2020-01-01T00:00:00.000Z",
      }),
      ...rows(projectPath),
    ],
    testTaskSettings()
  );
  const streams = new Map<string, AbortController>();
  const isStreaming = mock((workspaceId: string) => streams.has(workspaceId));
  const stopStream = mock((workspaceId: string) => {
    streams.get(workspaceId)?.abort();
    streams.delete(workspaceId);
    return Promise.resolve(Ok(undefined));
  });
  const workspaceService = createWorkspaceServiceForTest({
    config,
    historyService,
    backgroundProcessManager: options.backgroundProcessManager,
    aiService: createMockAIService({
      isStreaming,
      stopStream,
      getWorkspaceMetadata: mock(async (workspaceId: string) => {
        const metadata = await config.getWorkspaceMetadataById(workspaceId);
        return metadata ? Ok(metadata) : Err(`no metadata for ${workspaceId}`);
      }),
    }),
  });
  const { taskService } = createTaskServiceStack(config, {
    historyService,
    aiService: createAIServiceMocks(config, { isStreaming, stopStream }).aiService,
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  workspaceService.setAgentTaskIntegration(
    taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
  );
  // Each send or resume that would start a turn, by workspace.
  const sendMessage = spyOn(workspaceService, "sendMessage");
  const resumeStream = spyOn(workspaceService, "resumeStream");
  const turnsStartedIn = (workspaceId: string) => [
    ...sendMessage.mock.calls.filter(([id]) => id === workspaceId),
    ...resumeStream.mock.calls.filter(([id]) => id === workspaceId),
  ];
  const awaitTool = createTaskAwaitTool({
    ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
    taskService,
    workspaceTurnManager: workspaceTurnManagerFor(taskService),
  });
  return {
    config,
    historyService,
    workspaceService,
    taskService,
    turnsStartedIn,
    /** The workspace's turn streams until a stop aborts this signal. */
    startStream: (workspaceId: string): AbortSignal => {
      const controller = new AbortController();
      streams.set(workspaceId, controller);
      return controller.signal;
    },
    row: (workspaceId: string) => findWorkspaceInConfig(config, workspaceId),
    /** The workspace's turn ends with an agent_report. */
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
    /** The parent's task_await on `taskIds`, as the model calls it. */
    taskAwait: async (taskIds: string[], timeoutSecs: number) =>
      (
        (await awaitTool.execute!(
          { task_ids: taskIds, timeout_secs: timeoutSecs },
          mockToolCallOptions
        )) as { results: Array<Record<string, unknown>> }
      ).results,
  };
}

/** The reports of sub-agents that reached `workspaceId`'s chat. */
async function reportsIn(historyService: HistoryService, workspaceId: string) {
  const history = await collectFullHistory(historyService, workspaceId);
  return history.flatMap((message) => {
    const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
    const report = parseSubagentReportEnvelope(text.join(""));
    return report == null ? [] : [report];
  });
}

/** Resolves to `fallback` when `promise` is still pending after the bound. */
async function within<T, F>(promise: Promise<T>, fallback: F): Promise<T | F> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise,
    new Promise<F>((resolve) => {
      watchdog = setTimeout(() => resolve(fallback), 3_000);
    }),
  ]);
  clearTimeout(watchdog);
  return result;
}

const INTERRUPTED = { status: "error", taskId: CHILD, error: "Task interrupted" };
const STILL_WAITING = "still waiting";

describe("archiving a sub-agent that still runs", () => {
  // A shared-desktop child's archive also releases the owner's desktop in its config write.
  test.each([
    ["an isolated", {}],
    ["a shared-desktop", { taskDesktopOwnerWorkspaceId: PARENT }],
  ] as const)(
    "the parent's task_await on %s child answers interrupted at once, and no report follows",
    async (_kind, extra) => {
      const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT, extra)]);
      s.startStream(CHILD);

      const awaited = s.taskAwait([CHILD], 2);
      await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
      expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

      expect(await awaited).toEqual([INTERRUPTED]);
      expect(s.row(CHILD)).toMatchObject({ taskStatus: "interrupted" });
      expect(s.row(CHILD)?.archivedAt).toBeTruthy();
      // A later call gets the same answer.
      expect(await s.taskAwait([CHILD], 0)).toEqual([INTERRUPTED]);
      await flushTerminalAttentionDrains(s.taskService);
      expect(await reportsIn(s.historyService, PARENT)).toEqual([]);
      expect(s.turnsStartedIn(PARENT)).toEqual([]);
    }
  );

  // The foreground wait would otherwise run to its limit (about 10 minutes) and then say the
  // child "continues running in background", for a child that never runs again.
  test("a foreground task call returns at once with the child interrupted", async () => {
    const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT)]);
    s.startStream(CHILD);
    spyOn(s.taskService, "create").mockResolvedValue(
      Ok({ taskId: CHILD, kind: "agent", status: "running" })
    );
    const taskTool = createTaskTool({
      ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
      taskService: s.taskService,
    });

    const call = taskTool.execute!(
      { agentId: "explore", prompt: "look", title: "Look" },
      { ...mockToolCallOptions, abortSignal: new AbortController().signal }
    ) as Promise<unknown>;
    await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    const result = await within(call, STILL_WAITING);
    expect(result).not.toBe(STILL_WAITING);
    expect(result).toMatchObject({
      taskId: CHILD,
      note: "Task was interrupted before reporting. Use task_await to inspect the final task state.",
    });
  });

  test("a grouped best-of call returns with its other candidate's report and the archived one interrupted", async () => {
    const group = (index: number) => ({ bestOf: { groupId: "group-archive", index, total: 2 } });
    const s = await setUp((projectPath) => [
      subAgent(projectPath, CHILD, PARENT, group(0)),
      subAgent(projectPath, SIBLING, PARENT, group(1)),
    ]);
    s.startStream(CHILD);
    s.startStream(SIBLING);
    const created = [CHILD, SIBLING];
    spyOn(s.taskService, "create").mockImplementation(() =>
      Promise.resolve(Ok({ taskId: created.shift() ?? "", kind: "agent", status: "running" }))
    );
    const taskTool = createTaskTool({
      ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
      taskService: s.taskService,
    });

    const call = taskTool.execute!(
      { agentId: "explore", prompt: "look", title: "Look", n: 2 },
      { ...mockToolCallOptions, abortSignal: new AbortController().signal }
    ) as Promise<unknown>;
    await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
    await s.report(SIBLING, "The sibling's answer.");
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    const result = await within(call, STILL_WAITING);
    expect(result).not.toBe(STILL_WAITING);
    expect(result).toMatchObject({
      tasks: [
        { taskId: CHILD, status: "interrupted" },
        { taskId: SIBLING, status: "completed" },
      ],
      reports: [{ taskId: SIBLING, reportMarkdown: "The sibling's answer." }],
    });
  });

  // `xum tool task_send_message --wait` (bash-only): the parent's bash call holds the child's
  // next report.
  test("a bash-only call that holds the child's next report is released with interrupted", async () => {
    const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT)]);
    s.startStream(CHILD);

    const hold = s.taskService.holdNextAgentReport(CHILD, PARENT);
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(
      await within(
        hold.report.then(
          () => "reported",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        ),
        STILL_WAITING
      )
    ).toBe("Task interrupted");
  });

  // A bash-only child's turn that ends while its own job runs is no report (BASH_ONLY_REPORT_HOLD):
  // the job's end resumes it. An archive ends the job, and the resume it cannot run releases the
  // report the child already wrote. That resume waits for the child's event lock, so it can come
  // after the archive: here another event of the child holds that lock until the archive is done.
  test("a child whose own job holds its report gives the parent that report", async () => {
    const managerRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "archive-own-job-"));
    const manager = new BackgroundProcessManager(managerRoot);
    try {
      const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT)], {
        backgroundProcessManager: manager,
      });
      const spawned = await manager.spawn(new LocalRuntime(process.cwd()), CHILD, "sleep 30", {
        cwd: process.cwd(),
        displayName: "server",
        exitWake: true,
      });
      if (!spawned.success) throw new Error(spawned.error);
      await streamEnd(s.taskService, {
        type: "stream-end",
        workspaceId: CHILD,
        messageId: "child-waiting",
        metadata: { model: "test-model", finishReason: "stop" },
        parts: [{ type: "text", text: "The server is up; waiting on it." }],
      });
      expect(s.row(CHILD)?.taskStatus).toBe("running");

      const awaited = s.taskAwait([CHILD], 5);
      await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
      const eventLocks = (s.taskService as unknown as { workspaceEventLocks: MutexMap<string> })
        .workspaceEventLocks;
      const otherEvent = Promise.withResolvers<void>();
      const handlingOtherEvent = eventLocks.withLock(CHILD, () => otherEvent.promise);
      expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));
      otherEvent.resolve();
      await handlingOtherEvent;

      expect(await awaited).toMatchObject([
        { status: "completed", taskId: CHILD, reportMarkdown: "The server is up; waiting on it." },
      ]);
    } finally {
      await manager.cleanup(CHILD);
      await fsPromises.rm(managerRoot, { recursive: true, force: true });
    }
  }, 20_000);

  // A plan-like child's ask_user_question blocks its turn until the user answers.
  test("a child whose turn waits on its user's answer settles interrupted, and no question stays pending", async () => {
    const s = await setUp((projectPath) => [
      subAgent(projectPath, CHILD, PARENT, { agentId: "plan", agentType: "plan" }),
    ]);
    const askTool = createAskUserQuestionTool({
      ...createTestToolConfig(rootDir, { workspaceId: CHILD }),
      planFileOnly: true,
    });
    const asked = (
      askTool.execute!(
        {
          questions: [
            {
              header: "Color",
              question: "Which color?",
              options: [
                { label: "Red", description: "Use red" },
                { label: "Blue", description: "Use blue" },
              ],
              multiSelect: false,
            },
          ],
        },
        { ...mockToolCallOptions, toolCallId: "ask-1", abortSignal: s.startStream(CHILD) }
      ) as Promise<unknown>
    ).then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    expect(waitsForUserAnswer(CHILD)).toBe(true);

    const awaited = s.taskAwait([CHILD], 2);
    await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(await awaited).toEqual([INTERRUPTED]);
    expect(s.row(CHILD)?.taskStatus).toBe("interrupted");
    expect(await asked).toBe("Interrupted");
    expect(waitsForUserAnswer(CHILD)).toBe(false);
  });

  // The archive of a creator cascades over its sub-agents. It refuses while one of them is
  // active, but the creator itself may be an active sub-agent.
  test("archiving a running creator with a reported child interrupts the creator and archives the child", async () => {
    const s = await setUp((projectPath) => [
      subAgent(projectPath, CHILD, PARENT),
      subAgent(projectPath, GRANDCHILD, CHILD, { taskStatus: "reported" }),
    ]);
    s.startStream(CHILD);

    const awaited = s.taskAwait([CHILD], 2);
    await waitForCondition(() => s.taskService.isForegroundAwaiting(PARENT));
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(await awaited).toEqual([INTERRUPTED]);
    expect(s.row(CHILD)?.taskStatus).toBe("interrupted");
    expect(s.row(GRANDCHILD)?.taskStatus).toBe("reported");
    expect(s.row(GRANDCHILD)?.archivedAt).toBeTruthy();
  });

  test("its unarchive keeps it interrupted, starts nothing, and a reawakening resumes it", async () => {
    const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT)]);
    s.startStream(CHILD);
    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(await s.workspaceService.unarchive(CHILD)).toEqual(Ok(undefined));
    await flushTerminalAttentionDrains(s.taskService);

    expect(s.row(CHILD)?.taskStatus).toBe("interrupted");
    expect(await s.taskAwait([CHILD], 0)).toEqual([INTERRUPTED]);
    // The next start's recovery re-drives only a row it finds active.
    await s.taskService.initialize();
    expect(s.row(CHILD)?.taskStatus).toBe("interrupted");
    expect(s.turnsStartedIn(CHILD)).toEqual([]);
    expect(s.turnsStartedIn(PARENT)).toEqual([]);
    expect(await reportsIn(s.historyService, PARENT)).toEqual([]);
    // As a user's message to it does before it sends.
    expect(await s.taskService.reawakenInterruptedTask(CHILD)).toMatchObject({
      kind: "reawakened",
    });
    expect(s.row(CHILD)?.taskStatus).toBe("running");
  });
});

describe("archiving a workspace that does not run", () => {
  test("a reported child keeps its status and its report", async () => {
    const s = await setUp((projectPath) => [subAgent(projectPath, CHILD, PARENT)]);
    s.startStream(CHILD);
    await s.report(CHILD, "The child's answer.");
    const before = s.row(CHILD);
    expect(before?.taskStatus).toBe("reported");

    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(s.row(CHILD)).toMatchObject({
      taskStatus: "reported",
      reportedAt: before?.reportedAt,
    });
    expect(await s.taskAwait([CHILD], 0)).toMatchObject([
      { status: "completed", taskId: CHILD, reportMarkdown: "The child's answer." },
    ]);
  });

  test("an interrupted child stays interrupted with its brief", async () => {
    const s = await setUp((projectPath) => [
      subAgent(projectPath, CHILD, PARENT, { taskStatus: "interrupted", taskPrompt: "brief" }),
    ]);

    expect(await s.workspaceService.archive(CHILD)).toEqual(Ok({ kind: "archived" }));

    expect(s.row(CHILD)).toMatchObject({ taskStatus: "interrupted", taskPrompt: "brief" });
    expect(await s.taskAwait([CHILD], 0)).toEqual([INTERRUPTED]);
  });

  test("archiving a root retires CLI access and preserves its other fields", async () => {
    const s = await setUp(() => []);
    const before = s.row(PARENT);

    expect(await s.workspaceService.archive(PARENT)).toEqual(Ok({ kind: "archived" }));

    const { archivedAt, workspaceCliGeneration, ...after } = s.row(PARENT) ?? {};
    expect(archivedAt).toBeTruthy();
    expect(workspaceCliGeneration).toBeNull();
    expect(after).toEqual(before ?? {});
  });
});
