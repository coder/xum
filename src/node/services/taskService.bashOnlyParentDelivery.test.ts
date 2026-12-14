// A bash-only parent waits for its children inside `xum tool` calls, and each call's exit wake
// carries what the child said. What else reaches such a parent must be the only way it learns a
// result (the bridged call is gone, or the child speaks on its own), and its text may name only
// tools the parent's bash-only turn has.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert";
import * as path from "path";
import { TOOL_TEXT_PAGE_MAX_CHARS } from "@/common/constants/toolLimits";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import { createMuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import type { SendMessageError } from "@/common/types/errors";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  projectWorkspace,
  saveLocalParentWorkspace,
  saveWorkspaces,
  streamEnd,
  stubStableIds,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { parseBridgedInput } from "@/node/services/xumToolBridge/bridgedTools";

const PARENT = "parent-bash-only";
const CHILD = "child-bash-only";
const FINAL_REPORT = "Verdict: PASS. Watching the deploy log in the background.";
const NOTHING_NEW = "The deploy log monitor exited. Nothing changed: my verdict stands.";
const LATE_RESULT = "The deploy log monitor matched: build 42 failed after all.";
const MONITOR_WAKE = "A background bash monitor matched output.";
/** The tools a bash-only turn lacks (the bridge serves none of them). */
const TOOLS_BASH_ONLY_LACKS = /\b(?:task_await|task_stop|bash_output|workflow_resume)\b/;

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

/** A workspace whose turns run bash-only: its assistant rows say so, as a real turn writes them. */
async function markRanBashOnly(historyService: HistoryService, workspaceId: string) {
  const appended = await historyService.appendToHistory(
    workspaceId,
    createMuxMessage(`assistant-${workspaceId}-bash-only`, "assistant", "Started the work.", {
      timestamp: 1_000,
      toolMode: "bashOnly",
    })
  );
  assert(appended.success, "the bash-only row must persist");
}

type SendArgs = Parameters<WorkspaceHost["sendMessage"]>;

/** A message the busy parent's queue holds, by its dedupe key. */
interface QueuedSend {
  key: string | undefined;
  content: string;
  stale: (() => boolean) | undefined;
}

async function setUp(options: { parentBashOnly: boolean; parentBusy?: boolean }) {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      // Local, so agent_report's parent-checkout check passes without a git repository.
      projectWorkspace(projectPath, "parent", PARENT, { runtimeConfig: { type: "local" } }),
      projectWorkspace(projectPath, "child", CHILD, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId: PARENT,
        agentId: "explore",
        agentType: "explore",
        taskStatus: "running",
        title: "Deploy Watcher",
      }),
    ],
    testTaskSettings()
  );
  // A busy parent queues what it is sent: nothing is accepted until its turn ends. Its queue keeps
  // one entry per dedupe key, as the session's queue does, and removal by prefix empties it.
  const parentQueue: QueuedSend[] = [];
  const sendMessage = mock(async (...args: SendArgs) => {
    const [workspaceId, content, , internal] = args;
    if (options.parentBusy !== true || workspaceId !== PARENT) {
      await internal?.onAccepted?.();
    } else if (!parentQueue.some((queued) => queued.key === internal?.queueDedupeKey)) {
      parentQueue.push({ key: internal?.queueDedupeKey, content, stale: internal?.admissionStale });
    }
    return Ok(undefined);
  });
  const removeQueuedMessagesByDedupeKeyPrefix = mock(
    (workspaceId: string, prefix: string): Result<number> => {
      if (workspaceId !== PARENT) return Ok(0);
      const kept = parentQueue.filter((queued) => queued.key?.startsWith(prefix) !== true);
      const removed = parentQueue.length - kept.length;
      parentQueue.splice(0, parentQueue.length, ...kept);
      return Ok(removed);
    }
  );
  const { workspaceService, resumeStream } = createWorkspaceServiceMocks({
    sendMessage,
    removeQueuedMessagesByDedupeKeyPrefix,
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  if (options.parentBashOnly) {
    await markRanBashOnly(historyService, PARENT);
    await markRanBashOnly(historyService, CHILD);
  }
  return { config, historyService, sendMessage, resumeStream, parentQueue, taskService };
}

/** A child turn that ends with plain text reports that text (a continuation's turn included). */
async function endChildTurn(
  taskService: TaskService,
  messageId: string,
  text: string,
  continuation?: { handleId: string; turnId: string }
): Promise<void> {
  await streamEnd(taskService, {
    type: "stream-end",
    workspaceId: CHILD,
    messageId,
    metadata: {
      model: "anthropic:claude-sonnet-4-6",
      finishReason: "stop",
      ...(continuation != null
        ? {
            muxMetadata: workspaceTurnMuxMetadata(
              PARENT,
              continuation.handleId,
              continuation.turnId
            ),
          }
        : {}),
    },
    parts: [{ type: "text", text }],
  });
  await flushTerminalAttentionDrains(taskService);
}

/** The child's own monitor fires after its final report and reawakens it; returns its prompt. */
async function wakeChildFromItsMonitor(
  config: Awaited<ReturnType<typeof createTestConfig>>,
  taskService: TaskService
): Promise<{ handleId: string; turnId: string; prompt: string }> {
  const wakeSend = mock(async (...args: SendArgs) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const woken = await taskService.reactivateInactiveAgentTaskFromBashMonitorWake(
    CHILD,
    MONITOR_WAKE,
    wakeSend
  );
  expect(woken).toEqual(Ok(undefined));
  const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
  assert(handleId != null, "the monitor wake must start a continuation");
  const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
  assert(record != null, "the continuation's handle must exist");
  const prompt = wakeSend.mock.calls[0]?.[1];
  assert(typeof prompt === "string", "the wake must reach the child");
  return { handleId, turnId: record.turnId, prompt };
}

async function childReportsInParentHistory(historyService: HistoryService) {
  const history = await collectFullHistory(historyService, PARENT);
  return history.flatMap((message) => {
    if (message.role !== "user" || message.metadata?.synthetic !== true) return [];
    const text = message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    const report = parseSubagentReportEnvelope(text);
    return report?.taskId === CHILD ? [report] : [];
  });
}

/** The child's late updates in the parent's queue, parsed. */
function lateUpdatesIn(parentQueue: readonly QueuedSend[]) {
  return parentQueue
    .map((queued) => ({ queued, update: parseSubagentReportEnvelope(queued.content) }))
    .filter(({ update }) => update?.taskId === CHILD && update.lateAfter != null);
}

function sendsTo(sendMessage: ReturnType<typeof mock<(...args: SendArgs) => unknown>>) {
  return sendMessage.mock.calls.filter(([workspaceId]) => workspaceId === PARENT);
}

/** A wake's result holds the start of `output` and counts the characters it left out. */
function expectPrefixWithOmittedRest(
  result: { reportMarkdown: string; omittedChars?: number } | undefined,
  output: string
) {
  assert(result != null, "the wake must carry the turn's result");
  expect(output.startsWith(result.reportMarkdown)).toBe(true);
  expect(result.omittedChars).toBeGreaterThan(0);
  expect(result.reportMarkdown.length + (result.omittedChars ?? 0)).toBe(output.length);
}

/**
 * Workspace turns of a bash-only owner, one per output, that no bridged call waits on (a restart
 * lost it). The owner stays busy until every turn ends, so one wake carries them all.
 */
async function workspaceTurnWakeToBashOnlyOwner(
  outputs: readonly string[],
  options: { loseFirstIdleOnlySend?: true } = {}
) {
  const config = await createTestConfig(rootDir);
  const handles = outputs.map((_, index) => (index === 0 ? "" : String(index + 1)));
  stubStableIds(
    config,
    handles.flatMap((n) => [`handle${n}`, `turn${n}`])
  );
  const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
  // The first idle-only wake can lose a busy race (a send in preflight), as the drain allows for.
  let raceLost = options.loseFirstIdleOnlySend !== true;
  const sendMessage = mock(async (...args: SendArgs): Promise<Result<void, SendMessageError>> => {
    if (!raceLost && args[3]?.requireIdle === true && isWorkspaceTurnWake(args)) {
      raceLost = true;
      return Err({ type: "unknown", raw: "Workspace is busy; idle-only send was skipped." });
    }
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  let busy = true;
  const idle = Promise.withResolvers<void>();
  const { workspaceService } = createWorkspaceServiceMocks({
    create: makeWorkspaceTurnCreateMock(config, projectPath),
    sendMessage,
    hasQueuedMessages: mock(() => busy),
    waitForIdleAndNoQueuedMessages: mock(() => idle.promise.then(() => true)),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  await markRanBashOnly(historyService, parentId);
  const taskIds: string[] = [];
  for (const [index, output] of outputs.entries()) {
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Summarize",
      title: "Workspace turn",
      attentionPolicy: "notify_on_terminal",
      workspace:
        index === 0 ? { mode: "new" } : { mode: "existing", workspaceId: "childworkspace" },
    });
    assert(created.success, "the workspace turn must start");
    taskIds.push(created.data.taskId);
    const n = handles[index];
    await streamEnd(
      taskService,
      workspaceTurnStreamEndEvent(parentId, `msg_final${n}`, output, {
        taskHandleId: `wst_handle${n}`,
        turnId: `turn${n}`,
      })
    );
  }
  busy = false;
  idle.resolve();
  await flushTerminalAttentionDrains(taskService);

  const wakes = sendMessage.mock.calls.filter(
    (args) => args[0] === parentId && isWorkspaceTurnWake(args)
  );
  const delivered = wakes.slice(options.loseFirstIdleOnlySend === true ? 1 : 0);
  expect(delivered).toHaveLength(1);
  const text = String(delivered[0]?.[1]);
  const { results } = JSON.parse(text.slice(text.indexOf("{"))) as {
    results: Array<{ taskId: string; reportMarkdown: string; omittedChars?: number }>;
  };
  return { taskIds, text, results, wakes };
}

function isWorkspaceTurnWake(args: SendArgs): boolean {
  return args[1].startsWith(BACKGROUND_WORK_WAKE_OPENINGS.workspaceTurnsTerminal);
}

describe("TaskService delivery to a bash-only parent", () => {
  test("a late turn that ends without agent_report does not reach a bash-only parent", async () => {
    const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
      parentBashOnly: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const sendsAfterReport = sendsTo(sendMessage).length;
    const resumesAfterReport = resumeStream.mock.calls.length;

    const late = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-late", NOTHING_NEW, late);

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
    // No wake of any kind: no message, no resume.
    expect(sendsTo(sendMessage)).toHaveLength(sendsAfterReport);
    expect(resumeStream.mock.calls).toHaveLength(resumesAfterReport);
  });

  // A compaction summary or an agent message's payload can be the parent's newest assistant row,
  // but neither is a turn of its own: they carry no toolMode, and the parent's turns ran bash-only.
  test.each([
    {
      since: "compacted",
      row: createMuxMessage("parent-idle-summary", "assistant", "Summary for continuation", {
        timestamp: 2_000,
        compacted: "idle",
        compactionBoundary: true,
        compactionEpoch: 1,
      }),
    },
    {
      since: "got an agent message",
      row: createMuxMessage("parent-family-payload", "assistant", "From a sibling", {
        timestamp: 2_000,
        synthetic: true,
        uiVisible: true,
        muxMetadata: { type: "family-message" },
      }),
    },
  ])(
    "a late turn does not reach a bash-only parent that $since since its last turn",
    async ({ row }) => {
      const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
        parentBashOnly: true,
      });
      await endChildTurn(taskService, "child-final", FINAL_REPORT);
      const appended = await historyService.appendToHistory(PARENT, row);
      assert(appended.success, "the parent's newest assistant row must persist");
      const sendsAfterReport = sendsTo(sendMessage).length;
      const resumesAfterReport = resumeStream.mock.calls.length;

      const late = await wakeChildFromItsMonitor(config, taskService);
      await endChildTurn(taskService, "child-late", NOTHING_NEW, late);

      const reports = await childReportsInParentHistory(historyService);
      expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
      expect(sendsTo(sendMessage)).toHaveLength(sendsAfterReport);
      expect(resumeStream.mock.calls).toHaveLength(resumesAfterReport);
    }
  );

  // History repair settles a turn a second time, from the child's history: a silent late turn
  // still owes its parent nothing.
  test("a silent late turn repaired from history after an error does not reach a bash-only parent", async () => {
    const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
      parentBashOnly: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const late = await wakeChildFromItsMonitor(config, taskService);
    // The late turn first settles as an error, then its final text turns up in the child's history.
    const store = new TaskHandleStore(config);
    const running = await store.getWorkspaceTurn(PARENT, late.handleId);
    assert(running != null, "the late turn's handle must exist");
    await store.upsertWorkspaceTurn({
      ...running,
      status: "error",
      error: "Stream error: provider overloaded",
      updatedAt: new Date(Date.parse(running.updatedAt) + 1_000).toISOString(),
    });
    const healed = await historyService.appendToHistory(
      CHILD,
      createMuxMessage("child-late-healed", "assistant", NOTHING_NEW, {
        model: "anthropic:claude-sonnet-4-6",
        finishReason: "stop",
        muxMetadata: workspaceTurnMuxMetadata(PARENT, late.handleId, late.turnId),
      })
    );
    assert(healed.success, "the child's final text must persist");
    const sendsAfterReport = sendsTo(sendMessage).length;
    const resumesAfterReport = resumeStream.mock.calls.length;

    expect(await workspaceTurnSnapshot(taskService, PARENT, late.handleId)).toMatchObject({
      status: "completed",
    });
    await flushTerminalAttentionDrains(taskService);

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
    expect(sendsTo(sendMessage)).toHaveLength(sendsAfterReport);
    expect(resumeStream.mock.calls).toHaveLength(resumesAfterReport);
  });

  test("a late turn that another stream end supersedes does not wake a bash-only parent", async () => {
    const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
      parentBashOnly: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const sendsAfterReport = sendsTo(sendMessage).length;
    const resumesAfterReport = resumeStream.mock.calls.length;

    const late = await wakeChildFromItsMonitor(config, taskService);
    // An on-send compaction's summary ends the child's stream without the turn's correlation.
    await endChildTurn(taskService, "child-compaction", "Summary for continuation");

    expect(await workspaceTurnSnapshot(taskService, PARENT, late.handleId)).toMatchObject({
      status: "interrupted",
    });
    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
    expect(sendsTo(sendMessage)).toHaveLength(sendsAfterReport);
    expect(resumeStream.mock.calls).toHaveLength(resumesAfterReport);
  });

  test("a flat parent's child gets its monitor wake unchanged", async () => {
    const { config, taskService } = await setUp({ parentBashOnly: false });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const late = await wakeChildFromItsMonitor(config, taskService);

    expect(late.prompt).toBe(MONITOR_WAKE);
  });

  test("a late agent_report reaches a busy bash-only parent as one message that outlives the turn", async () => {
    const { config, parentQueue, taskService } = await setUp({
      parentBashOnly: true,
      parentBusy: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const late = await wakeChildFromItsMonitor(config, taskService);
    await taskService.reportAgentProgress(CHILD, "late-result-call", {
      reportMarkdown: LATE_RESULT,
    });
    await endChildTurn(taskService, "child-late", "Sent the new result with agent_report.", late);

    // The parent's queue still holds it once the late turn has ended: the turn's end neither
    // removes it from the queue nor makes its admission refuse it.
    const updates = lateUpdatesIn(parentQueue);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.update).toMatchObject({ taskId: CHILD, reportMarkdown: LATE_RESULT });
    expect(updates[0]?.queued.stale?.()).toBe(false);
  });

  // The parent hears a late turn only through these updates, so no settlement drops them: a child
  // that keeps calling agent_report must not pile up parent turns. The newest replaces the rest.
  test("a busy bash-only parent's queue holds only a late turn's newest update", async () => {
    const { config, parentQueue, taskService } = await setUp({
      parentBashOnly: true,
      parentBusy: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const late = await wakeChildFromItsMonitor(config, taskService);
    for (const n of [1, 2, 3]) {
      await taskService.reportAgentProgress(CHILD, `late-call-${n}`, {
        reportMarkdown: `Late result ${n}`,
      });
    }
    await endChildTurn(taskService, "child-late", "Sent three updates.", late);

    const updates = lateUpdatesIn(parentQueue);
    expect(updates.map(({ update }) => update?.reportMarkdown)).toEqual(["Late result 3"]);
    expect(updates[0]?.queued.stale?.()).toBe(false);
  });

  test("a bash-only parent's guidance into the late turn gets the turn's reply", async () => {
    const { config, historyService, taskService } = await setUp({ parentBashOnly: true });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const late = await wakeChildFromItsMonitor(config, taskService);
    const sent = await taskService.sendMessageToDescendantAgentTask(
      PARENT,
      CHILD,
      "Which build did you watch?",
      "tool-end"
    );
    assert(sent.success, "the parent's guidance must reach the child");
    await endChildTurn(taskService, "child-reply", LATE_RESULT, late);

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT, LATE_RESULT]);
    expect(reports[1]).not.toHaveProperty("lateAfter");
  });

  test("a busy bash-only parent's report wake names no tool its turn lacks", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", PARENT),
        projectWorkspace(projectPath, "child", CHILD, {
          parentWorkspaceId: PARENT,
          agentType: "explore",
          taskStatus: "running",
        }),
      ],
      testTaskSettings()
    );
    // No bridged call waits for the child (its call was killed), and the parent is mid-turn.
    const { aiService } = createAIServiceMocks(config, {
      isStreaming: mock((workspaceId: string) => workspaceId === PARENT),
    });
    const liveTurn = Symbol("parent-turn");
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks({
      getActiveTurnGeneration: mock(() => liveTurn),
    });
    const { historyService, taskService } = createTaskServiceHarness(config, {
      aiService,
      workspaceService,
    });
    await markRanBashOnly(historyService, PARENT);

    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const wakes = sendsTo(sendMessage);
    expect(wakes).toHaveLength(1);
    const text = String(wakes[0]?.[1]);
    expect(text.startsWith(BACKGROUND_WORK_WAKE_OPENINGS.subagentsCompleted)).toBe(true);
    expect(text).not.toMatch(TOOLS_BASH_ONLY_LACKS);
  });

  test("a workspace turn's wake to a bash-only owner carries its output and names no tool it lacks", async () => {
    const { taskIds, text } = await workspaceTurnWakeToBashOnlyOwner(["Final review report"]);

    expect(text).toContain(taskIds[0]);
    expect(text).toContain("Final review report");
    expect(text).not.toMatch(TOOLS_BASH_ONLY_LACKS);
  });

  // The wake carries the output itself, so an oversized output must not become an oversized
  // parent turn: it carries one page and says how much it left out.
  // The page bounds the whole prompt as sent, after JSON escaping: a backslash escapes to 2
  // characters, a control character or a lone surrogate to 6, and a cut never splits a pair.
  test.each([
    { kind: "plain text", unit: "x" },
    { kind: "backslashes", unit: "\\" },
    { kind: "control characters", unit: "\u0001" },
    { kind: "lone surrogates", unit: "\ud800" },
    { kind: "emoji", unit: "\u{1F600}" },
  ])(
    "a workspace turn's wake to a bash-only owner carries at most one page of $kind",
    async ({ unit }) => {
      const output = `${unit.repeat(TOOL_TEXT_PAGE_MAX_CHARS * 2)}END-OF-OUTPUT`;
      const { text, results } = await workspaceTurnWakeToBashOnlyOwner([output]);

      expect(text.length).toBeLessThanOrEqual(TOOL_TEXT_PAGE_MAX_CHARS);
      expect(results).toHaveLength(1);
      expectPrefixWithOmittedRest(results[0], output);
    }
  );

  test("one wake for several bash-only workspace turns carries one page of output in all", async () => {
    const outputs = ["a", "b", "c"].map((c) => c.repeat(TOOL_TEXT_PAGE_MAX_CHARS));
    const { taskIds, text, results } = await workspaceTurnWakeToBashOnlyOwner(outputs);

    expect(text.length).toBeLessThanOrEqual(TOOL_TEXT_PAGE_MAX_CHARS);
    expect(results.map((result) => result.taskId)).toEqual(taskIds);
    for (const [index, result] of results.entries()) {
      expectPrefixWithOmittedRest(result, outputs[index]);
    }
  });

  // The wake carries the output, so it must not take the busy fallback (no requireIdle): a clear
  // that completed since it was composed would let that send put pre-clear output into the fresh
  // conversation. It waits for the owner to go idle and is composed and sent idle-only again.
  test("a bash-only workspace-turn wake that loses the busy race is sent idle-only again", async () => {
    const { text, wakes } = await workspaceTurnWakeToBashOnlyOwner(["Final review report"], {
      loseFirstIdleOnlySend: true,
    });

    expect(wakes.map((args) => args[3]?.requireIdle)).toEqual([true, true]);
    expect(text).toContain("Final review report");
  });
});

/**
 * `xum tool task_send_message` in a bash call of the parent's bash-only turn. `holds` stands for
 * the other open `xum tool` calls: the children whose output one of them holds.
 */
function bridgedSend(taskService: TaskService, holds: readonly string[] = []) {
  const tool = createTaskSendMessageTool({
    ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
    bashVariant: "bashOnly",
    taskService,
    workspaceTurnManager: workspaceTurnManagerFor(taskService),
  });
  return async (input: Record<string, unknown>): Promise<unknown> => {
    const parsed = await parseBridgedInput(tool, input);
    assert(parsed.ok, "the bash-only schema must take the input");
    return await Promise.resolve(
      tool.execute!(parsed.value, {
        toolCallId: "xumtool-send",
        messages: [],
        context: bridgedCallContext({
          bashCall: { messageId: "assistant-parent", toolCallId: "bash-send" },
          started: () => Promise.resolve(),
          isHeld: (taskId) => holds.includes(taskId),
          answered: () => undefined,
        }),
      })
    );
  };
}

/** The call's result, or "pending" while it still waits. */
async function settledAtOnce(call: Promise<unknown>): Promise<unknown> {
  return await Promise.race([call, Bun.sleep(100).then(() => "pending")]);
}

/** The continuation a message to the reported child started. */
async function continuationOf(
  config: Awaited<ReturnType<typeof createTestConfig>>,
  taskService: TaskService
): Promise<{ handleId: string; turnId: string }> {
  const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
  assert(handleId != null, "the message must reawaken the child");
  const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
  assert(record != null, "the continuation's handle must exist");
  return { handleId, turnId: record.turnId };
}

describe("xum tool task_send_message from a bash-only parent", () => {
  // After a Xum restart no call holds the child: its answer would reach no file, so the parent
  // re-attaches first with --wait.
  test("without wait, a message to a child no call holds is refused and wakes nothing", async () => {
    const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
      parentBashOnly: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const sendsBefore = sendMessage.mock.calls.length;
    const resumesBefore = resumeStream.mock.calls.length;

    const sent = await bridgedSend(taskService)({
      task_id: CHILD,
      message: "Which build did you watch?",
    });

    expect(sent).toMatchObject({ status: "refused", taskId: CHILD });
    expect(findWorkspaceInConfig(config, CHILD)?.taskExecutionId).toBeUndefined();
    expect(sendMessage.mock.calls.length).toBe(sendsBefore);
    expect(resumeStream.mock.calls.length).toBe(resumesBefore);
    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
  });

  test("without wait, a message to a running child a call holds is delivered to its turn", async () => {
    const { sendMessage, taskService } = await setUp({ parentBashOnly: true });

    const sent = await bridgedSend(taskService, [CHILD])({
      task_id: CHILD,
      message: "Also check build 43.",
    });

    expect(sent).toMatchObject({ status: "accepted", taskId: CHILD });
    const toChild = sendMessage.mock.calls.filter(([workspaceId]) => workspaceId === CHILD);
    expect(toChild).toHaveLength(1);
    expect(toChild[0]?.[1]).toContain("Also check build 43.");
  });

  test("with wait, a message to a child no call holds wakes it and the answer comes back on the call alone", async () => {
    const { config, historyService, sendMessage, resumeStream, taskService } = await setUp({
      parentBashOnly: true,
    });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const parentSendsBefore = sendsTo(sendMessage).length;
    const resumesBefore = resumeStream.mock.calls.length;

    const call = bridgedSend(taskService)({
      task_id: CHILD,
      message: "Which build did you watch?",
      wait: true,
    });
    expect(await settledAtOnce(call)).toBe("pending");
    await endChildTurn(
      taskService,
      "child-answer",
      LATE_RESULT,
      await continuationOf(config, taskService)
    );

    expect(await call).toMatchObject({ status: "reported", reportMarkdown: LATE_RESULT });
    await flushTerminalAttentionDrains(taskService);
    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT]);
    expect(resumeStream.mock.calls.length).toBe(resumesBefore);
    expect(sendsTo(sendMessage)).toHaveLength(parentSendsBefore);
  });

  test("with wait, a compaction on receipt neither ends the wait nor loses the message", async () => {
    const { config, historyService, taskService } = await setUp({ parentBashOnly: true });
    await endChildTurn(taskService, "child-final", FINAL_REPORT);

    const call = bridgedSend(taskService)({
      task_id: CHILD,
      message: "Which build did you watch?",
      wait: true,
    });
    expect(await settledAtOnce(call)).toBe("pending");
    const continuation = await continuationOf(config, taskService);
    // The child's context is full: the message starts an on-send compaction, whose summary
    // stream ends without the turn's correlation and leaves the message as its follow-up.
    const summary = createMuxMessage("child-summary", "assistant", "Compacted context", {
      compacted: "user",
      compactionBoundary: true,
      muxMetadata: {
        type: "compaction-summary",
        pendingFollowUp: {
          model: "anthropic:claude-sonnet-4-6",
          agentId: "explore",
          text: "Which build did you watch?",
          muxMetadata: workspaceTurnMuxMetadata(PARENT, continuation.handleId, continuation.turnId),
        },
      },
    });
    expect((await historyService.appendToHistory(CHILD, summary)).success).toBe(true);
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: CHILD,
      messageId: summary.id,
      metadata: {
        model: "anthropic:claude-sonnet-4-6",
        agentId: "explore",
        mode: "compact",
        finishReason: "stop",
      },
      parts: [{ type: "text", text: "Compacted context" }],
    });
    expect(await settledAtOnce(call)).toBe("pending");

    // The follow-up runs the message, and its answer ends the wait.
    await endChildTurn(taskService, "child-answer", LATE_RESULT, continuation);
    expect(await call).toMatchObject({
      status: "reported",
      taskId: CHILD,
      reportMarkdown: LATE_RESULT,
    });
  });
});
