import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";
import type { Config } from "@/node/config";
import { readSubagentFailureArtifact } from "@/node/services/subagentFailureArtifacts";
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
// tree (root → cycle-a → cycle-b → leaf → grandleaf), so sends route there, but no walk up a
// parent chain from the cycle or below it ends. Self-healing (AGENTS.md): such a send is refused,
// a report still settles, a stop or a removal still runs, and none of them throws or hangs.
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
        // A finished subtree below the cycle: its parent chain runs into the cycle.
        projectWorkspace(projectPath, "leaf", "leaf", {
          ...local,
          taskStatus: "reported",
          parentWorkspaceId: "cycle-b",
          creatorWorkspaceId: "cycle-b",
        }),
        projectWorkspace(projectPath, "grandleaf", "grandleaf", {
          ...local,
          taskStatus: "reported",
          parentWorkspaceId: "leaf",
          creatorWorkspaceId: "leaf",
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
      ["root", "leaf"],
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
    ])(
      "from %s to %s through bash-only xum tool (wait: %p) is refused",
      async (sender, target, wait) => {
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
      }
    );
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

  // workflow_run: a step that runs out of time fails its task terminally.
  test.each([
    ["cycle-b", "cycle-a"],
    ["healthy", "root"],
  ])(
    "a workflow step's hard timeout of %s records its failure with its parent %s",
    async (taskId, parent) => {
      const { config, taskService } = await setUp();

      await taskService.failAgentTaskForHardTimeout(taskId, {
        workflowRunId: "wfr_timeout",
        stepId: "slow-step",
        inputHash: "hash",
        reason: "timed out",
      });

      const failure = await readSubagentFailureArtifact(
        path.join(config.sessionsDir, parent),
        taskId
      );
      expect(failure).not.toBeNull();
    }
  );

  // A workspace's subtree is what lies below it, so a stop, an interrupt or a removal reaches it
  // deepest first and never reaches the workspace's own parent, although in a cycle that parent
  // is its child too.
  describe("a subtree below a cycle member", () => {
    test("task_stop from cycle-a stops cycle-b and leaves cycle-a, the caller, running", async () => {
      const { config, taskService } = await setUp();

      const result = await taskService.stopDescendantAgentTask("cycle-a", "cycle-b");

      expect(result.success).toBe(true);
      expect(findWorkspaceInConfig(config, "cycle-a")?.taskStatus).toBe("running");
    });

    test("a user's Stop of cycle-b interrupts what is below it, not its parent", async () => {
      const { config, taskService } = await setUp();

      const interrupted = await taskService.terminateAllDescendantAgentTasks("cycle-b");

      expect(interrupted).not.toContain("cycle-a");
      expect(findWorkspaceInConfig(config, "cycle-a")?.taskStatus).toBe("running");
    });

    test("a removal of cycle-b lists the workspaces below it, deepest first", async () => {
      const { taskService } = await setUp();

      const descendants = taskService.listWorkspaceRemovalDescendants("cycle-b");

      expect(descendants.map((descendant) => descendant.workspaceId)).toEqual([
        "grandleaf",
        "leaf",
      ]);
    });
  });
});

function reportIn(config: Config, ownerWorkspaceId: string, childTaskId: string) {
  return readSubagentReportArtifact(path.join(config.sessionsDir, ownerWorkspaceId), childTaskId);
}
