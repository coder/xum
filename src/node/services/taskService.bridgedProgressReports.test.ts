/**
 * Bash-only: a parent waits on its child in a blocking `xum tool task` or
 * `xum tool task_send_message --wait` call, which prints the child's final report. The child's
 * progress updates (agent_report) reach that parent as wakes, as they reach a parent in flat mode,
 * and the final report still reaches the parent once: through the call alone.
 */
import * as path from "path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ToolExecutionOptions } from "ai";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { createMuxMessage } from "@/common/types/message";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { createAgentReportTool } from "@/node/services/tools/agent_report";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import type { TaskService } from "@/node/services/taskService";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

const PARENT = "parent-bridged";
const CHILD = "child-bridged";

interface ExecutableTool {
  execute: (input: unknown, options: ToolExecutionOptions<unknown>) => Promise<unknown>;
}

/** A blocking `xum tool` call's options: its CLI process lives until the test ends. */
function bridgedOptions(): ToolExecutionOptions<unknown> {
  return {
    toolCallId: "xumtool-1",
    messages: [],
    abortSignal: new AbortController().signal,
    context: bridgedCallContext({
      isHeld: () => false,
      answered: () => undefined,
      bashCall: { messageId: "msg-1", toolCallId: "bash-1" },
      started: () => Promise.resolve(),
    }),
  };
}

describe("TaskService progress reports to a parent in a blocking xum tool call", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setup(child: Partial<WorkspaceConfigEntry> = {}) {
    const config: Config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspacesWithCheckouts(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", PARENT),
        projectWorkspace(projectPath, "child", CHILD, {
          name: "agent_explore_child",
          parentWorkspaceId: PARENT,
          agentType: "explore",
          taskStatus: "running",
          ...child,
        }),
      ],
      testTaskSettings()
    );
    const { aiService } = createAIServiceMocks(config);
    // Every send is accepted, so a message to the child reaches its turn as guidance.
    const sendMessage = mock(
      async (
        _workspaceId: string,
        _message: string,
        _options: unknown,
        internal?: { onAccepted?: () => unknown }
      ): Promise<Result<void>> => {
        await internal?.onAccepted?.();
        return Ok(undefined);
      }
    );
    const { workspaceService, resumeStream } = createWorkspaceServiceMocks({ sendMessage });
    const { historyService, partialService, taskService } = createTaskServiceHarness(config, {
      aiService,
      workspaceService,
    });
    const toolConfig = (workspaceId: string) => ({
      ...createTestToolConfig(rootDir, { workspaceId }),
      taskService,
    });

    /** The child calls `xum tool agent_report`; returns the tool's result. */
    const agentReport = (reportMarkdown: string) =>
      (createAgentReportTool(toolConfig(CHILD)) as unknown as ExecutableTool).execute(
        { reportMarkdown, title: null },
        { toolCallId: "progress-1", messages: [], context: undefined }
      );
    /** The child's stream ends with its final report. */
    const finalReport = async (reportMarkdown: string) => {
      const partial = createMuxMessage(
        "assistant-child-final",
        "assistant",
        "",
        { timestamp: Date.now(), historySequence: 0 },
        [{ type: "text", text: reportMarkdown }]
      );
      expect((await partialService.writePartial(CHILD, partial)).success).toBe(true);
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId: CHILD,
        messageId: partial.id,
        metadata: { model: "test-model", finishReason: "stop" },
        parts: partial.parts as StreamEndEvent["parts"],
      });
      await flushTerminalAttentionDrains(taskService);
    };
    /** The messages the parent was woken with. */
    const parentWakes = () =>
      sendMessage.mock.calls.filter((call) => call[0] === PARENT).map((call) => call[1]);
    /** The report rows the parent's chat got from the child. */
    const parentReportRows = async () =>
      (await collectFullHistory(historyService, PARENT)).filter((m) => m.metadata?.synthetic);
    return {
      taskService,
      toolConfig,
      agentReport,
      finalReport,
      parentWakes,
      parentReportRows,
      resumeStream,
    };
  }

  /** The parent's blocking call, started; resolves with the call's output. */
  const blockingCalls: Record<
    "xum tool task" | "xum tool task_send_message --wait",
    (ctx: Awaited<ReturnType<typeof setup>>) => Promise<unknown>
  > = {
    "xum tool task": (ctx) => {
      // The child exists already: only its creation is skipped.
      spyOn(ctx.taskService, "create").mockResolvedValue(
        Ok({ taskId: CHILD, kind: "agent", status: "running" })
      );
      const tool = createTaskTool(ctx.toolConfig(PARENT)) as unknown as ExecutableTool;
      return tool.execute(
        { agentId: "explore", prompt: "Check it", title: "Check" },
        bridgedOptions()
      );
    },
    "xum tool task_send_message --wait": (ctx) => {
      const tool = createTaskSendMessageTool(ctx.toolConfig(PARENT)) as unknown as ExecutableTool;
      return tool.execute(
        { task_id: CHILD, message: "Also check the tests", wait: true },
        bridgedOptions()
      );
    },
  };

  /** Settles once the parent's call waits on the child: its wait blocks the parent. */
  async function untilWaiting(taskService: TaskService): Promise<void> {
    for (let turn = 0; !taskService.isForegroundAwaiting(PARENT); turn++) {
      if (turn > 1000) throw new Error("the blocking call never waited on the child");
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  test.each(Object.keys(blockingCalls) as Array<keyof typeof blockingCalls>)(
    "a child's update wakes a parent in %s, and the final report reaches the call alone",
    async (callName) => {
      const ctx = await setup();
      const call = blockingCalls[callName](ctx);
      call.catch(() => undefined);
      await untilWaiting(ctx.taskService);

      const result = await ctx.agentReport("Found a correctness issue.");

      // The tool says the update was sent, and the parent got it.
      expect(result).toEqual({ success: true, message: "Update sent to the parent workspace." });
      const wakes = ctx.parentWakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toContain("Found a correctness issue.");
      expect(wakes[0]).toContain('"status": "in_progress"');

      await ctx.finalReport("Final answer: two issues.");

      expect(await call).toMatchObject({ reportMarkdown: "Final answer: two issues." });
      // No second copy of the final report: no report row, no report wake, no resumed stream.
      expect(ctx.parentWakes()).toHaveLength(1);
      expect(await ctx.parentReportRows()).toEqual([]);
      expect(ctx.resumeStream).not.toHaveBeenCalledWith(
        PARENT,
        expect.anything(),
        expect.anything()
      );
    }
  );

  test("a workflow-owned child's update still wakes no one while a blocking call waits", async () => {
    const ctx = await setup({
      workflowTask: { runId: "wfr_progress", stepId: "collect", outputSchema: {} },
    });
    const hold = ctx.taskService.holdNextAgentReport(CHILD, PARENT);

    await ctx.taskService.reportAgentProgress(CHILD, "workflow-progress", {
      reportMarkdown: "Structured workflow update submitted.",
      structuredOutput: { claims: ["verified"] },
    });
    hold.release();

    expect(ctx.parentWakes()).toEqual([]);
  });
});
