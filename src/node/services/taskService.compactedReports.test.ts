// A parent can compact after a sub-agent's report row lands and before the drain acknowledges the
// report's wake. The report then sits before the compaction boundary: it was delivered, and the
// summary covers it. The drain must find that row by the report's assignment (its executionVersion)
// instead of re-posting a report, and above all it must never post the report the child cached for
// an earlier assignment as if it were new.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import assert from "node:assert";
import * as path from "path";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import {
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
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";

const PARENT = "parent-compacted";
const CHILD = "child-compacted";
const FIRST_REPORT = "A2: PR #8594 is open; CI and Codex are running.";
const LATEST_REPORT = "MERGE-READY: PR #8603, every required check passes.";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

async function setUp() {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      projectWorkspace(projectPath, "parent", PARENT, { runtimeConfig: { type: "local" } }),
      projectWorkspace(projectPath, "child", CHILD, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId: PARENT,
        agentId: "explore",
        agentType: "explore",
        taskStatus: "running",
        title: "PR owner",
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
  return { config, historyService, sendMessage, taskService, workspaceService };
}

type Fixture = Awaited<ReturnType<typeof setUp>>;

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

/**
 * The child's first assignment reports FIRST_REPORT (the report the child caches), and its wake
 * reaches the parent. The parent then gives the child new work; the child's reply lands while the
 * parent is still busy, so its wake stays pending. The parent compacts before it answers.
 */
async function reportLatestThenCompact(fixture: Fixture): Promise<void> {
  const { config, historyService, taskService, workspaceService } = fixture;
  await endChildTurn(taskService, "child-first", FIRST_REPORT);
  const sent = await taskService.sendMessageToDescendantAgentTask(
    PARENT,
    CHILD,
    "Now own PR #8603.",
    "tool-end"
  );
  assert(sent.success, "the parent's new work must reawaken the child");
  const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
  assert(handleId != null, "the new work must start a continuation");
  const record = await workspaceTurnSnapshot(taskService, PARENT, handleId);
  assert(record != null, "the continuation's handle must exist");

  const busy = spyOn(workspaceService, "isBusyForMessage").mockReturnValue(true);
  await endChildTurn(taskService, "child-latest", LATEST_REPORT, {
    handleId,
    turnId: record.turnId,
  });
  const latest = (await reportRows(historyService)).find(
    (row) => row.report.reportMarkdown === LATEST_REPORT
  );
  assert(latest != null, "the reply must reach the parent as a report row");
  // The reply's wake (and its handle's) wait for the parent to go idle.
  expect((await pendingWakes(config)).map((wake) => wake.sourceKind).sort()).toEqual([
    "agent_task",
    "workspace_turn",
  ]);

  await append(
    historyService,
    createMuxMessage("compaction-summary", "assistant", "Summary of the work so far.", {
      compactionBoundary: true,
      compacted: "user",
      compactionEpoch: 1,
      agentId: "compact",
      finishReason: "stop",
    })
  );
  busy.mockRestore();
}

async function append(historyService: HistoryService, message: MuxMessage): Promise<MuxMessage> {
  const appended = await historyService.appendToHistory(PARENT, message);
  assert(appended.success, "the parent row must persist");
  return message;
}

async function pendingWakes(config: Fixture["config"]) {
  return new TerminalAttentionStore(config).listPending(PARENT);
}

/** The child's report rows in the parent's history, oldest first, with their sequences. */
async function reportRows(historyService: HistoryService) {
  const rows: MuxMessage[] = [];
  const read = await historyService.iterateFullHistory(PARENT, "forward", (chunk) => {
    rows.push(...chunk);
  });
  assert(read.success, "the parent's history must be readable");
  return rows.flatMap((row) => {
    if (row.role !== "user" || row.metadata?.synthetic !== true) return [];
    const text = row.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    const report = parseSubagentReportEnvelope(text);
    const historySequence = row.metadata?.historySequence;
    return report?.taskId === CHILD && typeof historySequence === "number"
      ? [{ id: row.id, report, historySequence }]
      : [];
  });
}

/** The child's reports posted after the parent's compaction boundary. */
async function reportsAfterCompaction(historyService: HistoryService) {
  const window = await historyService.getHistoryFromLatestBoundary(PARENT);
  assert(window.success, "the parent's window must be readable");
  const ids = new Set(window.data.map((row) => row.id));
  return (await reportRows(historyService))
    .filter((row) => ids.has(row.id))
    .map((row) => row.report);
}

/** The parent's sends since `from` that carry FIRST_REPORT's text: the cached report reaching it. */
function sendsCarryingFirstReport(sendMessage: Fixture["sendMessage"], from: number) {
  return sendMessage.mock.calls
    .slice(from)
    .filter(([workspaceId, content]) => workspaceId === PARENT && content.includes(FIRST_REPORT));
}

describe("TaskService reports compacted before their wake was acknowledged", () => {
  test("a report the parent answered after compacting is acknowledged, not posted again", async () => {
    const fixture = await setUp();
    const { historyService, taskService, sendMessage } = fixture;
    await reportLatestThenCompact(fixture);
    // The parent continues from the summary, which covers the report.
    const request = await append(
      historyService,
      createMuxMessage("continue", "user", "Continue", { timestamp: Date.now(), synthetic: true })
    );
    await append(
      historyService,
      createMuxMessage("parent-answer", "assistant", "Writing the #8603 brief.", {
        timestamp: Date.now(),
        requestHistorySequence: request.metadata?.historySequence,
        finishReason: "stop",
      })
    );
    const sendsBefore = sendMessage.mock.calls.length;

    taskService.scheduleTerminalAttentionDrain(PARENT);
    await flushTerminalAttentionDrains(taskService);

    expect(await reportsAfterCompaction(historyService)).toEqual([]);
    expect(await pendingWakes(fixture.config)).toEqual([]);
    expect(sendMessage.mock.calls.slice(sendsBefore)).toEqual([]);
  });

  test("a report the parent has not answered since compacting is never replaced by the cached one", async () => {
    const fixture = await setUp();
    const { historyService, taskService, sendMessage } = fixture;
    await reportLatestThenCompact(fixture);
    const sendsBefore = sendMessage.mock.calls.length;

    taskService.scheduleTerminalAttentionDrain(PARENT);
    await flushTerminalAttentionDrains(taskService);

    // The report row before the boundary is the delivery; nothing is posted again.
    expect(await reportsAfterCompaction(historyService)).toEqual([]);
    expect(sendsCarryingFirstReport(sendMessage, sendsBefore)).toEqual([]);
  });

  test("a report row lost from history is reposted from its own assignment, not the cached report", async () => {
    const fixture = await setUp();
    const { historyService, taskService } = fixture;
    await reportLatestThenCompact(fixture);
    const latestRow = (await reportRows(historyService)).find(
      (row) => row.report.reportMarkdown === LATEST_REPORT
    );
    assert(latestRow != null, "the reply's row must exist before it is lost");
    const deleted = await historyService.deleteMessage(PARENT, latestRow.id);
    assert(deleted.success, "the reply's row must be removable");

    taskService.scheduleTerminalAttentionDrain(PARENT);
    await flushTerminalAttentionDrains(taskService);

    const reposted = await reportsAfterCompaction(historyService);
    expect(reposted.map((report) => report.reportMarkdown)).toEqual([LATEST_REPORT]);
    expect(reposted[0]?.executionVersion).toBe(latestRow.report.executionVersion);
  });
});
