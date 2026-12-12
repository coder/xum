// A bash-only sub-agent waits for its own background job (`&`, async_after_ms) by ending its
// turn: the job's exit wake resumes it. So the turn that ends while the job runs is no report:
// the parent must get the reply the child writes once the job is done. A job that runs on past
// the hold no longer holds the report, so a server the child leaves running cannot keep the
// parent waiting.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as path from "path";
import { BASH_ONLY_REPORT_HOLD_MS } from "@/common/constants/toolLimits";
import { Ok } from "@/common/types/result";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import type { RunningExitWakeProcess } from "@/node/services/backgroundProcessManager";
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
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { waitForCondition } from "@/node/services/testDispatchHelpers";

const PARENT = "parent-own-process";
const CHILD = "child-own-process";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

function job(startTimeMs: number): RunningExitWakeProcess {
  return { processId: "Run tests", pid: 4242, logPath: "/tmp/run-tests/output.log", startTimeMs };
}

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
        agentId: "exec",
        agentType: "exec",
        taskStatus: "running",
        title: "Tester",
      }),
    ],
    testTaskSettings()
  );
  const running: RunningExitWakeProcess[] = [];
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  // The child's task status each time Xum ends the wakes of its exited processes.
  const statusAtRetire: Array<string | undefined> = [];
  const { workspaceService } = createWorkspaceServiceMocks({
    sendMessage,
    listRunningExitWakeProcesses: mock((workspaceId: string) =>
      workspaceId === CHILD ? [...running] : []
    ),
    retireSettledExitWakes: mock((workspaceId: string) => {
      if (workspaceId === CHILD)
        statusAtRetire.push(findWorkspaceInConfig(config, CHILD)?.taskStatus);
    }),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  return { config, historyService, running, sendMessage, statusAtRetire, taskService };
}

async function endChildTurn(taskService: TaskService, messageId: string, text: string) {
  await streamEnd(taskService, {
    type: "stream-end",
    workspaceId: CHILD,
    messageId,
    metadata: { model: "anthropic:claude-sonnet-4-6", finishReason: "stop" },
    parts: [{ type: "text", text }],
  });
  await flushTerminalAttentionDrains(taskService);
}

async function reportsInParent(historyService: HistoryService): Promise<string[]> {
  const history = await collectFullHistory(historyService, PARENT);
  return history.flatMap((message) => {
    if (message.role !== "user") return [];
    const text = message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const report = parseSubagentReportEnvelope(text);
    return report?.taskId === CHILD ? [report.reportMarkdown] : [];
  });
}

describe("TaskService: a sub-agent's own background processes hold its report", () => {
  test("a turn that ends while the child's job runs is no report; the turn after the job reports", async () => {
    const { config, historyService, running, taskService } = await setUp();
    running.push(job(Date.now()));

    await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("running");
    expect(await reportsInParent(historyService)).toEqual([]);

    // The job exited, and its wake started the child's next turn.
    running.length = 0;
    await endChildTurn(taskService, "child-done", "Tests: 2 failed (cart, coupon).");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("reported");
    expect(await reportsInParent(historyService)).toEqual(["Tests: 2 failed (cart, coupon)."]);
  });

  test("a job that started longer ago than the hold does not hold the report", async () => {
    const { config, historyService, running, taskService } = await setUp();
    running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS - 1_000));

    await endChildTurn(taskService, "child-final", "Served the site; the title is Quokka.");

    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("reported");
    expect(await reportsInParent(historyService)).toEqual([
      "Served the site; the title is Quokka.",
    ]);
  });

  test("past the hold, Xum resumes the held child naming its job, and that turn reports", async () => {
    const { config, historyService, running, sendMessage, taskService } = await setUp();
    running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS + 300));

    await endChildTurn(taskService, "child-serving", "The server is up; waiting on it.");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("running");

    const resumed = () =>
      sendMessage.mock.calls.filter(
        ([workspaceId, content]) =>
          workspaceId === CHILD &&
          content.startsWith(BACKGROUND_WORK_WAKE_OPENINGS.ownProcessHoldExpired)
      );
    await waitForCondition(() => resumed().length > 0, { timeoutMs: 5_000 });
    expect(resumed()).toHaveLength(1);
    expect(resumed()[0][1]).toContain("/tmp/run-tests/output.log");

    // The job still runs, and it no longer holds the report.
    await endChildTurn(taskService, "child-final", "Served the site; the title is Quokka.");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("reported");
    expect(await reportsInParent(historyService)).toEqual([
      "Served the site; the title is Quokka.",
    ]);
  });

  // A wake dispatched once the child reads reported reawakens it for a late report.
  test("the wakes of jobs that exited before the report end before the report lands", async () => {
    const { historyService, statusAtRetire, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", "Build BLD-6612: check PASS-3391.");

    expect(await reportsInParent(historyService)).toEqual(["Build BLD-6612: check PASS-3391."]);
    expect(statusAtRetire).toHaveLength(1);
    expect(statusAtRetire[0]).not.toBe("reported");
  });
});
