import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ToolExecutionOptions } from "ai";
import { createTaskListTool } from "@/node/services/tools/task_list";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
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

// Discovery reads the creator tree that messaging routes by (#8700): a workspace that
// task(kind: "workspace") created belongs to its creator's tree, so task_list scope "tree" and
// instance discovery show it there, with the relationship a send to it would have.
describe("TaskService discovery in the creator tree", () => {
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
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "creator", "creator", local),
        projectWorkspace(projectPath, "created", "created", {
          ...local,
          creatorWorkspaceId: "creator",
        }),
        projectWorkspace(projectPath, "sub-agent", "sub-agent", {
          ...local,
          parentWorkspaceId: "creator",
          creatorWorkspaceId: "creator",
          taskStatus: "running",
        }),
        projectWorkspace(projectPath, "made-child", "made-child", {
          ...local,
          parentWorkspaceId: "created",
          creatorWorkspaceId: "created",
          taskStatus: "running",
        }),
        // Opted in to unrelated messaging, yet in the caller's tree: a sibling, not unrelated.
        projectWorkspace(projectPath, "other-created", "other-created", {
          ...local,
          creatorWorkspaceId: "creator",
          unrelatedWorkspaceConsent: "consent-other",
        }),
        projectWorkspace(projectPath, "outsider", "outsider", {
          ...local,
          unrelatedWorkspaceConsent: "consent-outsider",
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return { taskService };
  }

  function relationships<T extends { relationship: string }>(
    rows: readonly T[],
    idOf: (row: T) => string
  ): Record<string, string> {
    return Object.fromEntries(rows.map((row) => [idOf(row), row.relationship]));
  }

  test("a created workspace's tree is its creator's, with each member's relationship", async () => {
    const { taskService } = await setUp();

    const tree = taskService.listTaskTreeAgents("created");

    expect(tree).toMatchObject({ rootWorkspaceId: "creator", rootRelationship: "ancestor" });
    expect(relationships(tree.tasks, (task) => task.taskId)).toEqual({
      "sub-agent": "sibling",
      "made-child": "descendant",
    });
    expect(tree).toMatchObject({
      createdWorkspaces: [
        { workspaceId: "created", relationship: "self", depth: 1 },
        { workspaceId: "other-created", relationship: "sibling", depth: 1 },
      ],
    });
  });

  test("a creator's tree lists the workspaces it created and theirs", async () => {
    const { taskService } = await setUp();

    const tree = taskService.listTaskTreeAgents("creator");

    expect(tree).toMatchObject({ rootWorkspaceId: "creator", rootRelationship: "self" });
    // Oldest first, then by depth.
    expect(
      tree.tasks.map(({ taskId, relationship, depth }) => ({ taskId, relationship, depth }))
    ).toEqual([
      { taskId: "sub-agent", relationship: "descendant", depth: 1 },
      { taskId: "made-child", relationship: "descendant", depth: 2 },
    ]);
    expect(tree).toMatchObject({
      createdWorkspaces: [
        { workspaceId: "created", relationship: "descendant", depth: 1 },
        { workspaceId: "other-created", relationship: "descendant", depth: 1 },
      ],
    });
  });

  test("a sub-agent of a created workspace sees both creators as ancestors", async () => {
    const { taskService } = await setUp();

    const tree = taskService.listTaskTreeAgents("made-child");

    expect(tree).toMatchObject({ rootWorkspaceId: "creator", rootRelationship: "ancestor" });
    expect(tree).toMatchObject({
      createdWorkspaces: [
        { workspaceId: "created", relationship: "ancestor" },
        { workspaceId: "other-created", relationship: "sibling" },
      ],
    });
  });

  // A best-of candidate's subtree, a workspace it created included, takes only guidance from above
  // (refusePeerSendByIsolation), so discovery lists that workspace only to the workspaces above it.
  test("a workspace that a best-of candidate created lists only to the workspaces above it", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const local = { runtimeConfig: { type: "local" as const } };
    const task = {
      ...local,
      parentWorkspaceId: "creator",
      creatorWorkspaceId: "creator",
      taskStatus: "running" as const,
    };
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "creator", "creator", local),
        projectWorkspace(projectPath, "candidate", "candidate", {
          ...task,
          bestOf: { groupId: "group", index: 0, total: 2 },
        }),
        projectWorkspace(projectPath, "candidate-made", "candidate-made", {
          ...local,
          creatorWorkspaceId: "candidate",
        }),
        projectWorkspace(projectPath, "peer", "peer", task),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    const listed = (caller: string) =>
      (taskService.listTaskTreeAgents(caller).createdWorkspaces ?? []).map(
        ({ workspaceId, relationship }) => ({ workspaceId, relationship })
      );

    expect(listed("peer")).toEqual([]);
    expect(await taskService.sendAgentTreeMessage("peer", "candidate-made", "hi")).toMatchObject({
      success: false,
    });
    expect(listed("creator")).toEqual([
      { workspaceId: "candidate-made", relationship: "descendant" },
    ]);
    expect(listed("candidate")).toEqual([
      { workspaceId: "candidate-made", relationship: "descendant" },
    ]);
  });

  // A reaches a sub-agent of a workspace it created on the peer path: only a task's parent chain
  // has the lifecycle path that restores or reawakens it (sendAgentTreeMessage), so that row
  // follows the peer rules a sibling's does, though it is A's descendant.
  test("a sub-agent below a created workspace lists by the peer rules its creator's sends meet", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const local = { runtimeConfig: { type: "local" as const } };
    const childOf = (parent: string) => ({
      ...local,
      parentWorkspaceId: parent,
      creatorWorkspaceId: parent,
    });
    const archived = { archivedAt: "2026-12-14T00:00:00.000Z" };
    // A persisted "running" execution that no live turn backs (a crash left it behind).
    const staleRun = {
      taskStatus: "reported" as const,
      taskExecutionId: "exec-stale",
      taskExecutionStatus: "running" as const,
    };
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "creator", "creator", local),
        projectWorkspace(projectPath, "created", "created", {
          ...local,
          creatorWorkspaceId: "creator",
        }),
        projectWorkspace(projectPath, "made-archived", "made-archived", {
          ...childOf("created"),
          taskStatus: "reported",
          ...archived,
        }),
        projectWorkspace(projectPath, "made-stale", "made-stale", {
          ...childOf("created"),
          ...staleRun,
        }),
        projectWorkspace(projectPath, "own-archived", "own-archived", {
          ...childOf("creator"),
          taskStatus: "reported",
          ...archived,
        }),
        projectWorkspace(projectPath, "own-stale", "own-stale", {
          ...childOf("creator"),
          ...staleRun,
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const rows = Object.fromEntries(
      taskService
        .listTaskTreeAgents("creator")
        .tasks.map((task) => [task.taskId, task.executionStatus ?? null])
    );

    // Its own sub-agents keep the lifecycle view: archived ones list, and the full overlay stays.
    expect(rows).toEqual({ "own-archived": null, "own-stale": "running", "made-stale": null });
    expect(
      await taskService.sendAgentTreeMessage("creator", "made-archived", "archived")
    ).toMatchObject({ success: false });
    expect(await taskService.sendAgentTreeMessage("creator", "made-stale", "stale")).toMatchObject({
      success: false,
    });
  });

  test("task_list hides a queued sub-agent below a created workspace, which its creator's sends meet as a peer", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const local = { runtimeConfig: { type: "local" as const } };
    const queuedChildOf = (parent: string) => ({
      ...local,
      parentWorkspaceId: parent,
      creatorWorkspaceId: parent,
      taskStatus: "queued" as const,
    });
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "creator", "creator", local),
        projectWorkspace(projectPath, "created", "created", {
          ...local,
          creatorWorkspaceId: "creator",
        }),
        projectWorkspace(projectPath, "made-queued", "made-queued", queuedChildOf("created")),
        projectWorkspace(projectPath, "own-queued", "own-queued", queuedChildOf("creator")),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    const tool = createTaskListTool({
      ...createTestToolConfig(rootDir, { workspaceId: "creator" }),
      taskService,
    });
    const options: ToolExecutionOptions<unknown> = {
      toolCallId: "call",
      messages: [],
      context: undefined,
    };

    const listed = (await tool.execute!({ scope: "tree" }, options)) as {
      tasks: Array<{ taskId: string; status: string }>;
    };

    // Its own queued sub-agent takes guidance (the lifecycle path amends a queued brief).
    expect(listed.tasks.map(({ taskId, status }) => ({ taskId, status }))).toEqual([
      { taskId: "creator", status: "workspace" },
      { taskId: "created", status: "workspace" },
      { taskId: "own-queued", status: "queued" },
    ]);
    expect(await taskService.sendAgentTreeMessage("creator", "made-queued", "hi")).toMatchObject({
      success: false,
    });
  });

  test("instance discovery takes the caller's line from the creator tree", async () => {
    const { taskService } = await setUp();

    const rowsFor = (caller: string) =>
      Object.fromEntries(
        taskService
          .listInstanceWorkspaces(caller, {})
          .rows.map((row) => [row.workspaceId, row.relationship])
      );

    // The creator never opted in, but it is the caller's root. A sibling in the same tree is not
    // "unrelated", so this address book leaves it to task_list scope "tree".
    expect(rowsFor("created")).toEqual({
      creator: "ancestor",
      created: "self",
      outsider: "unrelated",
    });
    expect(rowsFor("made-child")).toEqual({
      creator: "ancestor",
      created: "ancestor",
      outsider: "unrelated",
    });
  });
});
