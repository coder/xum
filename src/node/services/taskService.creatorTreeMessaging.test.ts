import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert";
import { Err, Ok } from "@/common/types/result";
import { parseAgentMessageEnvelope } from "@/common/utils/agentMessageEnvelope";
import type { MuxMessage } from "@/common/types/message";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts as saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

/** The envelope relationship and the trigger of the send the mock recorded at `index`. */
function delivered(
  calls: readonly unknown[][],
  index: number
): { targetId: string; relationship: string | undefined; trigger: string } {
  const [targetId, trigger, , internal] = calls[index] as Parameters<WorkspaceHost["sendMessage"]>;
  const row: MuxMessage | undefined = internal?.preTurnMessages?.[0];
  assert(row?.parts[0]?.type === "text");
  return {
    targetId,
    relationship: parseAgentMessageEnvelope(row.parts[0].text)?.relationship,
    trigger,
  };
}

// A task(kind: "workspace") target names its creator without a parent. It messages as a member
// of its creator's tree: no unrelated-messaging consent on either end.
describe("TaskService messaging in the creator tree", () => {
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
        projectWorkspace(projectPath, "creator", "creator"),
        projectWorkspace(projectPath, "created", "created", { creatorWorkspaceId: "creator" }),
        projectWorkspace(projectPath, "sub-agent", "sub-agent", {
          parentWorkspaceId: "creator",
          creatorWorkspaceId: "creator",
          taskStatus: "running",
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return { taskService, sendMessage };
  }

  test("a created workspace reaches its creator as a descendant", async () => {
    const { taskService, sendMessage } = await setUp();

    const result = await taskService.sendAgentTreeMessage("created", "creator", "Blocked on CI.");

    expect(result).toEqual(
      Ok({ delivery: "queued", relation: "target_ancestor", queueDispatchMode: "tool-end" })
    );
    expect(delivered(sendMessage.mock.calls, 0)).toMatchObject({
      targetId: "creator",
      relationship: "descendant",
    });
  });

  test("the creator reaches the workspace it created as its creator", async () => {
    const { taskService, sendMessage } = await setUp();

    const result = await taskService.sendAgentTreeMessage("creator", "created", "Rebase first.");

    expect(result).toMatchObject(Ok({ relation: "target_descendant" }));
    const send = delivered(sendMessage.mock.calls, 0);
    expect(send).toMatchObject({ targetId: "created", relationship: "ancestor" });
    expect(send.trigger.startsWith("Your creator creator ")).toBe(true);
  });

  test("a created workspace and its creator's sub-agent are siblings", async () => {
    const { taskService, sendMessage } = await setUp();

    const result = await taskService.sendAgentTreeMessage("created", "sub-agent", "Use my branch.");

    expect(result).toMatchObject(Ok({ relation: "peer" }));
    expect(delivered(sendMessage.mock.calls, 0)).toMatchObject({
      targetId: "sub-agent",
      relationship: "sibling",
    });
  });

  // A best-of candidate or a workflow-owned task may create a workspace with task(kind:
  // "workspace"). That workspace sits inside its creator's isolation, as a sub-agent of it does:
  // it may not lobby the selecting parent or reach a cousin or another tree, nothing outside
  // reaches it, and discovery offers neither side the other. Its creators may still guide it.
  test.each(["workflow", "best-of"] as const)(
    "a workspace that a %s task created stays inside that task's isolation",
    async (restriction) => {
      const config = await createTestConfig(rootDir);
      const projectPath = path.join(rootDir, "repo");
      await saveWorkspaces(
        config,
        projectPath,
        [
          projectWorkspace(projectPath, "root", "root"),
          projectWorkspace(projectPath, "candidate", "candidate", {
            parentWorkspaceId: "root",
            creatorWorkspaceId: "root",
            taskStatus: "running",
            ...(restriction === "workflow"
              ? { workflowTask: { runId: "wfr_peer", stepId: "step" } }
              : { bestOf: { groupId: "group", index: 0, total: 2 } }),
          }),
          projectWorkspace(projectPath, "made", "made", {
            creatorWorkspaceId: "candidate",
            runtimeConfig: { type: "local" },
            unrelatedWorkspaceConsent: "consent-made",
          }),
          projectWorkspace(projectPath, "sibling", "sibling", {
            parentWorkspaceId: "root",
            creatorWorkspaceId: "root",
            taskStatus: "running",
          }),
          projectWorkspace(projectPath, "outsider", "outsider", {
            runtimeConfig: { type: "local" },
            unrelatedWorkspaceConsent: "consent-outsider",
          }),
        ],
        testTaskSettings()
      );
      const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
      const { taskService } = createTaskServiceHarness(config, { workspaceService });

      for (const [sender, target] of [
        ["made", "root"],
        ["made", "candidate"],
        ["made", "sibling"],
        ["sibling", "made"],
        ["made", "outsider"],
        ["outsider", "made"],
      ]) {
        expect(await taskService.sendAgentTreeMessage(sender, target, "Hello")).toMatchObject(
          Err({ code: "refused" })
        );
      }
      expect(sendMessage).not.toHaveBeenCalled();
      expect(taskService.listTaskTreeAgents("made").callerPeerMessagingRestricted).toBe(true);
      expect(taskService.listInstanceWorkspaces("made", {}).callerPeerMessagingRestricted).toBe(
        true
      );
      expect(
        taskService.listInstanceWorkspaces("outsider", {}).rows.map((row) => row.workspaceId)
      ).not.toContain("made");
      for (const sender of ["root", "candidate"]) {
        expect(await taskService.sendAgentTreeMessage(sender, "made", "Guidance")).toMatchObject(
          Ok({ relation: "target_descendant" })
        );
      }
    }
  );

  // Removing an isolated task moves the workspaces it created up to its own creator, which carries
  // no workflowTask or bestOf. They keep the isolation they had (Codex security review on
  // #8700): a removal never lets a workspace reach what its isolation kept it from.
  test.each(["workflow", "best-of"] as const)(
    "a workspace that a removed %s task created keeps that task's isolation",
    async (restriction) => {
      const config = await createTestConfig(rootDir);
      const projectPath = path.join(rootDir, "repo");
      await saveWorkspaces(
        config,
        projectPath,
        [
          projectWorkspace(projectPath, "root", "root"),
          projectWorkspace(projectPath, "candidate", "candidate", {
            parentWorkspaceId: "root",
            creatorWorkspaceId: "root",
            taskStatus: "reported",
            ...(restriction === "workflow"
              ? { workflowTask: { runId: "wfr_peer", stepId: "step" } }
              : { bestOf: { groupId: "group", index: 0, total: 2 } }),
          }),
          projectWorkspace(projectPath, "made", "made", { creatorWorkspaceId: "candidate" }),
          projectWorkspace(projectPath, "deeper", "deeper", { creatorWorkspaceId: "made" }),
          projectWorkspace(projectPath, "sibling", "sibling", {
            parentWorkspaceId: "root",
            creatorWorkspaceId: "root",
            taskStatus: "running",
          }),
        ],
        testTaskSettings()
      );
      const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
      const { taskService } = createTaskServiceHarness(config, { workspaceService });

      // Each check sends its guidance with new text: the peer path drops a repeated message.
      let check = 0;
      async function expectIsolated(id: string): Promise<void> {
        check += 1;
        expect(taskService.listTaskTreeAgents(id).callerPeerMessagingRestricted).toBe(true);
        for (const [sender, target] of [
          [id, "root"],
          [id, "sibling"],
          ["sibling", id],
        ]) {
          expect(await taskService.sendAgentTreeMessage(sender, target, "Hello")).toMatchObject(
            Err({ code: "refused" })
          );
        }
        expect(sendMessage).not.toHaveBeenCalled();
        expect(
          await taskService.sendAgentTreeMessage("root", id, `Guidance ${check}`)
        ).toMatchObject(Ok({ relation: "target_descendant" }));
        sendMessage.mockClear();
      }

      expect(await config.removeWorkspace("candidate")).toEqual(["made"]);
      await expectIsolated("made");
      await expectIsolated("deeper");
      // The second removal moves a workspace whose isolation came only from the first one.
      expect(await config.removeWorkspace("made")).toEqual(["deeper"]);
      await expectIsolated("deeper");
    }
  );
});
