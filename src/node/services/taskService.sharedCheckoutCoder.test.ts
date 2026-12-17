import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import type { RuntimeConfig } from "@/common/types/runtime";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import * as runtimeHelpers from "@/node/runtime/runtimeHelpers";
import {
  createTestConfig,
  createTestProject,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  saveWorkspaces,
  stubStableIds,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

// A sub-agent of a dedicated Coder parent runs on the parent's Coder workspace. Its row must say
// it does not own that workspace (existingWorkspace, as CoderSSHRuntime.forkWorkspace marks a
// fork), so that no build, this one or an older one after a downgrade, stops or deletes the
// parent's box when the sub-agent is archived or removed.

const parentId = "1111111111";
const childId = "2222222222";
const parentRuntimeConfig: RuntimeConfig = {
  type: "ssh",
  host: "coder://",
  srcBaseDir: "~/xum",
  coder: { workspaceName: "xum-parent", existingWorkspace: false },
};
const sharedRuntimeConfig: RuntimeConfig = {
  ...parentRuntimeConfig,
  coder: { workspaceName: "xum-parent", existingWorkspace: true },
};

describe("a sub-agent of a dedicated Coder parent", () => {
  let rootDir: string;
  let config: Config;
  let projectPath: string;

  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
    config = await createTestConfig(rootDir);
    projectPath = await createTestProject(rootDir);
    stubStableIds(config, [childId]);
    // The parent's box, reachable: its checkout is a local directory. Creating a task reads the
    // parent's checkout (agent definitions, base commit) through the workspace's runtime.
    const createRuntimeForWorkspace = runtimeHelpers.createRuntimeForWorkspace;
    spyOn(runtimeHelpers, "createRuntimeForWorkspace").mockImplementation((metadata) =>
      metadata.runtimeConfig.type === "ssh"
        ? runtimeFactory.createRuntime({ type: "local" }, { projectPath })
        : createRuntimeForWorkspace(metadata)
    );
  });

  afterEach(async () => {
    mock.restore();
    await removeTaskServiceTestRoot(rootDir);
  });

  const parentRow = (): WorkspaceConfigEntry => ({
    id: parentId,
    name: "parent",
    path: projectPath,
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeConfig: parentRuntimeConfig,
  });
  // Fills the only task slot, so the next task queues.
  const runningSibling = (): WorkspaceConfigEntry => ({
    id: "3333333333",
    name: "agent_explore_3333333333",
    path: projectPath,
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeConfig: sharedRuntimeConfig,
    parentWorkspaceId: parentId,
    agentId: "explore",
    agentType: "explore",
    taskIsolation: "none",
    taskStatus: "running",
  });

  const args = {
    parentWorkspaceId: parentId,
    kind: "agent" as const,
    agentId: "explore",
    prompt: "read-only analysis",
    title: "Test task",
    isolation: "none" as const,
  };

  const cases: Array<{ label: string; queued: boolean; call: "create" | "createMany" }> = [
    { label: "launched by create", queued: false, call: "create" },
    { label: "queued by create", queued: true, call: "create" },
    { label: "queued by createMany", queued: true, call: "createMany" },
  ];

  test.each(cases)(
    "a shared checkout $label does not own the parent's Coder workspace",
    async (c) => {
      await saveWorkspaces(
        config,
        projectPath,
        c.queued ? [parentRow(), runningSibling()] : [parentRow()],
        testTaskSettings(1)
      );
      const parentBefore = findWorkspaceInConfig(config, parentId);
      const { workspaceService } = createWorkspaceServiceMocks();
      const { taskService } = createTaskServiceHarness(config, { workspaceService });

      const result =
        c.call === "create" ? await taskService.create(args) : await taskService.createMany([args]);

      expect(result.success ? "" : result.error).toBe("");
      const child = findWorkspaceInConfig(config, childId);
      expect(child?.taskStatus).toBe(c.queued ? "queued" : "running");
      expect(child?.taskIsolation).toBe("none");
      expect(child?.runtimeConfig).toEqual(sharedRuntimeConfig);
      // The parent keeps its box: archiving or removing the parent still stops or deletes it.
      expect(findWorkspaceInConfig(config, parentId)).toEqual(parentBefore);
    }
  );

  // A forked task gets its own checkout, but on Coder it shares the parent's box too
  // (CoderSSHRuntime.forkWorkspace marks the fork). Until its launch writes the fork's config,
  // its row holds the parent's: archiving or force-removing (terminating) it then reached the
  // parent's Coder workspace.
  test.each(["create", "createMany"] as const)(
    "a forked task queued by %s does not own the parent's Coder workspace",
    async (call) => {
      await saveWorkspaces(
        config,
        projectPath,
        [parentRow(), runningSibling()],
        testTaskSettings(1)
      );
      const parentBefore = findWorkspaceInConfig(config, parentId);
      const { workspaceService } = createWorkspaceServiceMocks();
      const { taskService } = createTaskServiceHarness(config, { workspaceService });
      const forked = { ...args, isolation: undefined };

      const result =
        call === "create"
          ? await taskService.create(forked)
          : await taskService.createMany([forked]);

      expect(result.success ? "" : result.error).toBe("");
      const child = findWorkspaceInConfig(config, childId);
      expect(child?.taskStatus).toBe("queued");
      expect(child?.taskIsolation).toBeUndefined();
      expect(child?.runtimeConfig).toEqual(sharedRuntimeConfig);
      expect(findWorkspaceInConfig(config, parentId)).toEqual(parentBefore);
    }
  );
});
