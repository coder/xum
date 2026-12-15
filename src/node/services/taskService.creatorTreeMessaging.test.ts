import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert";
import { Ok } from "@/common/types/result";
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
});
