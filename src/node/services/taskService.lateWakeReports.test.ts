// A sub-agent's final report ends its task for the parent. A background bash monitor the child
// armed can still fire (or its process can settle) afterwards: the wake reawakens the child under
// a parent-owned continuation, and that turn's text reaches the parent as another report. The
// parent did not ask for it, so the parent's copy must say it came late; otherwise the parent acts
// on it as if it were the reply it was waiting for.
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import assert from "node:assert";
import * as path from "path";
import { Ok } from "@/common/types/result";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";

const PARENT = "parent-late-wake";
const CHILD = "child-late-wake";
const SIBLING = "sibling-late-wake";
const FINAL_REPORT = "Verdict: PASS. Watching the deploy log in the background.";
const LATE_REPORT = "The deploy log monitor matched: build 42 finished.";
const LATER_REPORT = "The deploy log monitor exited: build 43 failed.";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  setSystemTime();
  await removeTaskServiceTestRoot(rootDir);
});

async function setUp() {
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
      projectWorkspace(projectPath, "sibling", SIBLING, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId: PARENT,
        agentId: "explore",
        agentType: "explore",
        taskStatus: "running",
      }),
    ],
    testTaskSettings()
  );
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  return { config, historyService, sendMessage, taskService };
}

/** The child's progress updates (agent_report in_progress) that woke the parent. */
function progressUpdatesSentToParent(
  sendMessage: Awaited<ReturnType<typeof setUp>>["sendMessage"]
) {
  return sendMessage.mock.calls.flatMap(([workspaceId, content]) => {
    const report = workspaceId === PARENT ? parseSubagentReportEnvelope(content) : null;
    return report?.status === "in_progress" ? [report] : [];
  });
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

/** When the child's final report landed: a late report names this time. */
function reportedAtOfChild(config: Awaited<ReturnType<typeof createTestConfig>>): string {
  const child = findWorkspaceInConfig(config, CHILD);
  expect(child?.taskStatus).toBe("reported");
  assert(child?.reportedAt != null, "the final report must stamp reportedAt");
  return child.reportedAt;
}

/** The child's own monitor fires after its final report and reawakens it. */
async function wakeChildFromItsMonitor(
  config: Awaited<ReturnType<typeof createTestConfig>>,
  taskService: TaskService
): Promise<{ handleId: string; turnId: string }> {
  const wakeSend = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const woken = await taskService.reactivateInactiveAgentTaskFromBashMonitorWake(
    CHILD,
    "A background bash monitor matched output.",
    wakeSend
  );
  expect(woken).toEqual(Ok(undefined));
  const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
  assert(handleId != null, "the monitor wake must start a continuation");
  const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
  assert(record != null, "the continuation's handle must exist");
  return { handleId, turnId: record.turnId };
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

describe("TaskService late monitor-wake reports", () => {
  test("a report from a monitor wake after the final report reaches the parent marked late", async () => {
    const { config, historyService, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const finalReportedAt = reportedAtOfChild(config);

    const continuation = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-late", LATE_REPORT, continuation);
    // A second wake still follows the same final report.
    const secondContinuation = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-later", LATER_REPORT, secondContinuation);

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([
      FINAL_REPORT,
      LATE_REPORT,
      LATER_REPORT,
    ]);
    // The final report is the reply the parent waited for; it is not late.
    expect(reports[0]).not.toHaveProperty("lateAfter");
    // The monitor's turns started after that reply, and the parent never asked for them.
    expect(reports[1]).toMatchObject({ status: "completed", lateAfter: finalReportedAt });
    expect(reports[2]).toMatchObject({ status: "completed", lateAfter: finalReportedAt });
  });

  // Each assignment's report stands for that assignment: once the child has answered the
  // parent's new work, a wake after that answer is late after the answer, not after the first
  // assignment's report (which can be hours older).
  test("a monitor wake after the child answered new work is late after that answer", async () => {
    const { config, historyService, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const finalReportedAt = reportedAtOfChild(config);
    const sent = await taskService.sendMessageToDescendantAgentTask(
      PARENT,
      CHILD,
      "Now watch build 43 too.",
      "tool-end"
    );
    assert(sent.success, "the parent's new work must reawaken the child");
    const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
    assert(handleId != null, "the new work must start a continuation");
    const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
    assert(record != null, "the continuation's handle must exist");
    // A clock step, so the answer cannot share the first report's millisecond.
    setSystemTime(new Date(Date.parse(finalReportedAt) + 60_000));
    await endChildTurn(taskService, "child-answer", "Watching build 43 as well.", {
      handleId,
      turnId: record.turnId,
    });
    const answered = await workspaceTurnSnapshot(taskService, PARENT, handleId);
    expect(answered?.status).toBe("completed");
    const answeredAt = answered?.updatedAt;
    expect(answeredAt).not.toBe(finalReportedAt);

    const continuation = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-late", LATE_REPORT, continuation);
    // A second wake still follows the same answer, not the first late report.
    const secondContinuation = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-later", LATER_REPORT, secondContinuation);

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([
      FINAL_REPORT,
      "Watching build 43 as well.",
      LATE_REPORT,
      LATER_REPORT,
    ]);
    expect(reports[1]).not.toHaveProperty("lateAfter");
    expect(reports[2]).toMatchObject({ lateAfter: answeredAt });
    expect(reports[3]).toMatchObject({ lateAfter: answeredAt });
  });

  test("task_await on the child returns the monitor wake's report marked late", async () => {
    const { config, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const finalReportedAt = reportedAtOfChild(config);
    const continuation = await wakeChildFromItsMonitor(config, taskService);
    await endChildTurn(taskService, "child-late", LATE_REPORT, continuation);

    const awaitTool = createTaskAwaitTool({
      ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
      taskService,
      workspaceTurnManager: workspaceTurnManagerFor(taskService),
    });
    const awaited = (await awaitTool.execute!(
      { task_ids: [CHILD], timeout_secs: 0 },
      mockToolCallOptions
    )) as { results: Array<Record<string, unknown>> };

    expect(awaited.results).toHaveLength(1);
    expect(awaited.results[0]).toMatchObject({
      taskId: CHILD,
      status: "completed",
      reportMarkdown: LATE_REPORT,
      lateAfter: finalReportedAt,
    });
  });

  test("a progress update from a monitor wake after the final report reaches the parent marked late", async () => {
    const { config, sendMessage, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const finalReportedAt = reportedAtOfChild(config);
    await wakeChildFromItsMonitor(config, taskService);
    await taskService.reportAgentProgress(CHILD, "progress-call", { reportMarkdown: LATE_REPORT });

    expect(progressUpdatesSentToParent(sendMessage)).toMatchObject([
      { reportMarkdown: LATE_REPORT, lateAfter: finalReportedAt },
    ]);
  });

  test("a parent's guidance into the late turn makes the turn's later reports not late", async () => {
    const { config, historyService, sendMessage, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const continuation = await wakeChildFromItsMonitor(config, taskService);
    // The parent reads the late turn's first update and asks about it: its guidance joins the
    // running turn instead of starting a new one.
    await taskService.reportAgentProgress(CHILD, "early-progress", { reportMarkdown: "Matched." });
    const sent = await taskService.sendMessageToDescendantAgentTask(
      PARENT,
      CHILD,
      "Which build did you watch?",
      "tool-end"
    );
    assert(sent.success, "the parent's guidance must reach the child");
    expect(findWorkspaceInConfig(config, CHILD)?.taskExecutionId).toBe(continuation.handleId);
    await taskService.reportAgentProgress(CHILD, "progress-call", { reportMarkdown: "Checking." });
    await endChildTurn(taskService, "child-reply", LATE_REPORT, continuation);

    const [early, update] = progressUpdatesSentToParent(sendMessage);
    // Before the guidance the parent had not asked: that update stays late.
    expect(early).toHaveProperty("lateAfter");
    // After it, the turn answers the parent: neither its update nor its reply is late.
    expect(update?.reportMarkdown).toBe("Checking.");
    expect(update).not.toHaveProperty("lateAfter");
    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT, LATE_REPORT]);
    expect(reports[1]).not.toHaveProperty("lateAfter");
  });

  test("a sibling's message into the late turn leaves the turn's reports late", async () => {
    const { config, historyService, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const finalReportedAt = reportedAtOfChild(config);
    const continuation = await wakeChildFromItsMonitor(config, taskService);
    const sent = await taskService.sendMessageToSiblingAgentTask(
      SIBLING,
      CHILD,
      "Did build 42 pass?",
      "tool-end"
    );
    assert(sent.success, "the sibling's message must reach the child");
    await endChildTurn(taskService, "child-reply", LATE_REPORT, continuation);

    // The sibling asked, not the parent: the parent still gets a report it did not ask for.
    const reports = await childReportsInParentHistory(historyService);
    expect(reports[1]).toMatchObject({ reportMarkdown: LATE_REPORT, lateAfter: finalReportedAt });
  });

  test("a parent's follow-up message reawakens the child and its reply is not late", async () => {
    const { config, historyService, sendMessage, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", FINAL_REPORT);
    const sent = await taskService.sendMessageToDescendantAgentTask(
      PARENT,
      CHILD,
      "Which build did you watch?",
      "tool-end"
    );
    assert(sent.success, "the parent's follow-up must reawaken the child");
    const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
    assert(handleId != null, "the follow-up must start a continuation");
    const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
    assert(record != null, "the continuation's handle must exist");
    await taskService.reportAgentProgress(CHILD, "progress-call", { reportMarkdown: "Checking." });
    const [update] = progressUpdatesSentToParent(sendMessage);
    expect(update?.reportMarkdown).toBe("Checking.");
    expect(update).not.toHaveProperty("lateAfter");
    await endChildTurn(taskService, "child-reply", LATE_REPORT, {
      handleId,
      turnId: record.turnId,
    });

    const reports = await childReportsInParentHistory(historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([FINAL_REPORT, LATE_REPORT]);
    // The parent asked for this reply: it answers the follow-up and is not late.
    expect(reports[1]).not.toHaveProperty("lateAfter");
  });
});
