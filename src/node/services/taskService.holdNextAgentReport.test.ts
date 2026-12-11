/**
 * holdNextAgentReport: the wait of a blocking `xum tool task_send_message` (bash-only experiment)
 * on a running child. The report the child gives while held reaches only the hold: the parent's
 * chat gets no report row and no wake, because the CLI process prints the report instead.
 */
import * as path from "path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Config } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { createMuxMessage } from "@/common/types/message";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  removeWorkspaceFromTestConfig,
} from "@/node/services/taskService.shared.testHarness";

const PARENT = "parent-111";
const CHILD = "child-222";

describe("TaskService.holdNextAgentReport", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setup() {
    const config: Config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", PARENT),
        projectWorkspace(projectPath, "child", CHILD, {
          name: "agent_explore_child",
          parentWorkspaceId: PARENT,
          agentType: "explore",
          taskStatus: "running",
        }),
      ],
      testTaskSettings()
    );
    const { aiService } = createAIServiceMocks(config);
    const remove = mock(async (workspaceId: string): Promise<Result<void>> => {
      await removeWorkspaceFromTestConfig(config, workspaceId);
      return Ok(undefined);
    });
    const { workspaceService, resumeStream } = createWorkspaceServiceMocks({ remove });
    const { historyService, partialService, taskService } = createTaskServiceHarness(config, {
      aiService,
      workspaceService,
    });

    /** The child's stream ends with an agent_report. */
    const report = async (reportMarkdown: string) => {
      const partial = createMuxMessage(
        "assistant-child-partial",
        "assistant",
        "",
        { timestamp: Date.now(), historySequence: 0 },
        [
          {
            type: "dynamic-tool",
            toolCallId: "agent-report-call-1",
            toolName: "agent_report",
            input: { reportMarkdown, title: "Result" },
            state: "output-available",
            output: { success: true },
          },
          { type: "text", text: reportMarkdown },
        ]
      );
      expect((await partialService.writePartial(CHILD, partial)).success).toBe(true);
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId: CHILD,
        messageId: "assistant-child-partial",
        metadata: { model: "test-model", finishReason: "stop" },
        parts: partial.parts as StreamEndEvent["parts"],
      });
      await flushTerminalAttentionDrains(taskService);
    };
    const parentReportRows = async () =>
      (await collectFullHistory(historyService, PARENT)).filter((m) => m.metadata?.synthetic);
    return { taskService, report, parentReportRows, resumeStream };
  }

  test("the report given while held reaches only the hold", async () => {
    const { taskService, report, parentReportRows, resumeStream } = await setup();

    const hold = taskService.holdNextAgentReport(CHILD, PARENT);
    await report("Hello from child");

    expect(await hold.report).toMatchObject({ reportMarkdown: "Hello from child" });
    expect(await parentReportRows()).toEqual([]);
    expect(resumeStream).not.toHaveBeenCalledWith(PARENT, expect.anything(), expect.anything());
  });

  test("a released hold leaves the report to the parent's chat", async () => {
    const { taskService, report, parentReportRows } = await setup();

    const hold = taskService.holdNextAgentReport(CHILD, PARENT);
    hold.release();
    await report("Hello from child");

    const outcome = await hold.report.then(
      () => "reported",
      (error: unknown) => String(error)
    );
    expect(outcome).toContain("released");
    expect(await parentReportRows()).toHaveLength(1);
  });
});
