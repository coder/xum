import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";
import type { Config } from "@/node/config";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspacesWithCheckouts as saveWorkspaces,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";

// Damaged config can give two sub-agents each other as parent. The creator links still form a
// tree (root → cycle-a → cycle-b), so sends route there, but no walk up a parent chain ends.
// Self-healing (AGENTS.md): such a send is refused, a report still settles, and neither throws.
describe("TaskService in a parent cycle", () => {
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
    const local = { runtimeConfig: { type: "local" as const } };
    const running = { ...local, taskStatus: "running" as const };
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "root", "root", local),
        // Both reactivated: each runs a workspace turn, which a waiting send looks up first.
        projectWorkspace(projectPath, "cycle-a", "cycle-a", {
          ...running,
          parentWorkspaceId: "cycle-b",
          creatorWorkspaceId: "root",
          taskExecutionId: "wst_cycle-a",
        }),
        projectWorkspace(projectPath, "cycle-b", "cycle-b", {
          ...running,
          parentWorkspaceId: "cycle-a",
          creatorWorkspaceId: "cycle-a",
          taskExecutionId: "wst_cycle-b",
        }),
        projectWorkspace(projectPath, "healthy", "healthy", {
          ...running,
          parentWorkspaceId: "root",
          creatorWorkspaceId: "root",
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return { config, taskService };
  }

  describe("a send", () => {
    test.each([
      ["cycle-a", "cycle-b"],
      ["cycle-b", "cycle-a"],
      ["root", "cycle-b"],
      ["cycle-b", "healthy"],
      ["healthy", "cycle-a"],
    ])("from %s to %s is refused", async (sender, target) => {
      const { taskService } = await setUp();

      const result = await taskService.sendAgentTreeMessage(sender, target, `hi from ${sender}`);

      expect(result).toMatchObject({ success: false, error: { code: "refused" } });
    });

    test("outside the cycle still goes through", async () => {
      const { taskService } = await setUp();

      const result = await taskService.sendAgentTreeMessage("root", "healthy", "hi");

      expect(result).toMatchObject({ success: true });
    });

    // The user repairs config.json by hand, so the refusal says which links to repair.
    test("is refused with the workspaces on the damaged chain, and only those", async () => {
      const { taskService } = await setUp();

      const result = await taskService.sendAgentTreeMessage("healthy", "cycle-a", "hi");

      const reason = result.success || result.error.code !== "refused" ? "" : result.error.reason;
      expect(reason).toContain("cycle-a");
      expect(reason).toContain("cycle-b");
      expect(reason).not.toContain("healthy");
      expect(reason).not.toContain("root");
    });

    // Bash-only `xum tool task_send_message`: a send to the caller's own descendant looks the
    // child up (and with --wait, its live workspace turn) before the service decides the send.
    test.each([
      ["cycle-a", "cycle-b", true],
      ["cycle-b", "cycle-a", true],
      ["root", "cycle-b", true],
      ["root", "cycle-b", false],
      ["healthy", "cycle-a", true],
    ])("from %s to %s through bash-only xum tool (wait: %p) is refused", async (sender, target, wait) => {
      const { taskService } = await setUp();
      const tool = createTaskSendMessageTool({
        ...createTestToolConfig(rootDir, { workspaceId: sender }),
        bashVariant: "bashOnly",
        taskService,
      }) as unknown as { execute: (input: unknown, options: unknown) => Promise<unknown> };

      const result = await tool.execute(
        { task_id: target, message: `hi from ${sender}`, wait },
        {
          toolCallId: "xumtool-1",
          messages: [],
          abortSignal: new AbortController().signal,
          context: bridgedCallContext({
            isHeld: () => false,
            answered: () => undefined,
            bashCall: { messageId: "msg-1", toolCallId: "bash-1" },
            started: () => Promise.resolve(),
          }),
        }
      );

      expect(result).toMatchObject({ status: "refused", taskId: target });
    });
  });

  // The healthy child is the control: its report settles on any build.
  test.each([
    ["cycle-b", "cycle-a"],
    ["cycle-a", "cycle-b"],
    ["healthy", "root"],
  ])("a report from %s settles and reaches its parent %s", async (child, parent) => {
    const { config, taskService } = await setUp();

    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: child,
      messageId: "assistant-report",
      metadata: { model: "test-model", finishReason: "stop" },
      parts: [
        {
          type: "dynamic-tool",
          toolCallId: "agent-report-1",
          toolName: "agent_report",
          input: { reportMarkdown: `report from ${child}`, title: "Report" },
          state: "output-available",
          output: { success: true },
        },
        { type: "text", text: `report from ${child}` },
      ] as unknown as StreamEndEvent["parts"],
    });

    expect(findWorkspaceInConfig(config, child)?.taskStatus).toBe("reported");
    expect((await reportIn(config, parent, child))?.reportMarkdown).toBe(`report from ${child}`);
  });
});

function reportIn(config: Config, ownerWorkspaceId: string, childTaskId: string) {
  return readSubagentReportArtifact(path.join(config.sessionsDir, ownerWorkspaceId), childTaskId);
}
