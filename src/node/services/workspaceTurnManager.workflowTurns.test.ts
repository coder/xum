import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Ok, type Result } from "@/common/types/result";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import { createTaskServiceHarness } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnSnapshot,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";
import {
  WORKSPACE_TURN_HANDLE_EXISTS_ERROR,
  WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR,
  workspaceTurnOwnerLockPath,
  type WorkspaceTurnCreateArgs,
} from "@/node/services/workspaceTurnManager";
import type { WorkspaceGoalService } from "@/node/services/workspaceGoalService";

const WORKFLOW_TASK = { runId: "wfr_run", stepId: "step", workflowName: "demo" };

describe("workspace turns for workflow steps", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-workflow-turns-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /**
   * A TaskService's turn manager whose target creations and prompt sends append to `events`. The
   * task host is the real one: a step's agent is decided by the sub-agent path's own check.
   */
  async function setUp(
    options: {
      sendMessage?: () => Promise<Result<void>>;
      parent?: Parameters<typeof saveLocalParentWorkspace>[2];
    } = {}
  ) {
    const config = await createTestConfig(rootDir);
    const { parentId, projectPath } = await saveLocalParentWorkspace(
      config,
      rootDir,
      options.parent
    );
    const events: string[] = [];
    const createTarget = makeWorkspaceTurnCreateMock(config, projectPath);
    const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
      events.push("create");
      return await createTarget(...args);
    });
    const workspaceMocks = createWorkspaceServiceMocks({
      create,
      ...(options.sendMessage != null ? { sendMessage: mock(options.sendMessage) } : {}),
    });
    const { taskService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const manager = workspaceTurnManagerFor(taskService);
    const startTurn = (args: Partial<WorkspaceTurnCreateArgs> = {}) =>
      manager.createWorkspaceTurn({
        ownerWorkspaceId: parentId,
        prompt: "Run the step",
        title: "Step",
        workspace: { mode: "new", disposable: true },
        ...args,
      });
    return { config, parentId, projectPath, taskService, manager, events, create, startTurn };
  }

  /** The skipInitHook the turn's target creation passed on to create()'s init. */
  const skipInitHookOf = (create: {
    mock: { calls: Array<Parameters<WorkspaceHost["create"]>> };
  }) => create.mock.calls[0]?.[8]?.skipInitHook === true;

  /** A project agent file in the owner's checkout, with the given frontmatter lines. */
  async function writeOwnerAgentFile(projectPath: string, agentId: string, lines: string[]) {
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fsPromises.mkdir(agentsDir, { recursive: true });
    await fsPromises.writeFile(
      path.join(agentsDir, `${agentId}.md`),
      ["---", ...lines, "---", "", "Body.", ""].join("\n")
    );
  }

  /** A project agent in the owner's checkout with the given subagent and ui lines. */
  async function writeOwnerAgent(projectPath: string, agentId: string, lines: string[]) {
    await writeOwnerAgentFile(projectPath, agentId, [
      `name: ${agentId}`,
      "description: Test agent",
      "base: exec",
      ...lines,
    ]);
  }

  test("an explore step's turn runs, and its target is created with the init hook skipped", async () => {
    const { create, startTurn } = await setUp();

    const created = await startTurn({ workflowTask: WORKFLOW_TASK, agentId: "explore" });
    expect(created.success).toBe(true);
    expect(skipInitHookOf(create)).toBe(true);
  });

  test("a step whose agent does not skip the init hook has it run", async () => {
    const { create, startTurn } = await setUp();

    expect((await startTurn({ workflowTask: WORKFLOW_TASK, agentId: "exec" })).success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(skipInitHookOf(create)).toBe(false);
  });

  test("a step takes agents by the workflow-child rule, refusing others before any target exists", async () => {
    const { projectPath, create, startTurn } = await setUp();
    // Both inherit exec's subagent.runnable unless they say otherwise.
    await writeOwnerAgent(projectPath, "stepper", [
      "ui:",
      "  hidden: true",
      "subagent:",
      "  runnable: false",
      "  workflow_runnable: true",
    ]);
    await writeOwnerAgent(projectPath, "chatonly", ["subagent:", "  runnable: false"]);

    const refused = await startTurn({ workflowTask: WORKFLOW_TASK, agentId: "chatonly" });
    expect(refused.success).toBe(false);
    expect(refused.success ? "" : refused.error).toContain("not runnable as a sub-agent");
    expect(create).not.toHaveBeenCalled();

    expect((await startTurn({ workflowTask: WORKFLOW_TASK, agentId: "stepper" })).success).toBe(
      true
    );
  });

  // A step's turn replaces a sub-agent step, so it runs with the AI settings that sub-agent would.
  test.each([
    { label: "a step's turn takes", workflowTask: WORKFLOW_TASK, takesSubagentDefaults: true },
    { label: "a plain turn ignores", workflowTask: undefined, takesSubagentDefaults: false },
  ])(
    "$label its agent's sub-agent AI defaults",
    async ({ workflowTask, takesSubagentDefaults }) => {
      const subagent = { modelString: "anthropic:claude-haiku-4-5", thinkingLevel: "off" as const };
      const { parentId, manager, startTurn } = await setUp({
        parent: { subagentAiDefaults: { exec: subagent } },
      });

      const started = await startTurn({ handleId: "wst_ai", agentId: "exec", workflowTask });
      expect(started.success).toBe(true);
      const record = await manager.getWorkspaceTurnSnapshot(parentId, "wst_ai");
      const ai = { model: record?.modelString, thinkingLevel: record?.thinkingLevel };
      const subagentAi = { model: subagent.modelString, thinkingLevel: subagent.thinkingLevel };
      expect(ai.model === subagentAi.model && ai.thinkingLevel === subagentAi.thinkingLevel).toBe(
        takesSubagentDefaults
      );
    }
  );

  // A step on a turn replaces a sub-agent step, so the sub-agent path's own check decides its
  // agent, read from the owner's checkout before any target, checkout or init hook exists. One it
  // cannot read fails closed: a repository that shadows explore with a broken definition must not
  // get a checkout whose init hook runs with the workspace's secrets.
  test.each<{ label: string; agentId: string; files: Record<string, string[]> }>([
    { label: "an unknown agent", agentId: "doesnotexist", files: {} },
    {
      label: "an agent not runnable as a sub-agent",
      agentId: "chatonly",
      files: {
        chatonly: [
          "name: chatonly",
          "description: d",
          "base: exec",
          "subagent:",
          "  runnable: false",
        ],
      },
    },
    {
      label: "a disabled agent",
      agentId: "off",
      files: { off: ["name: off", "description: d", "base: exec", "disabled: true"] },
    },
    {
      label: "an agent with malformed frontmatter",
      agentId: "broken",
      files: { broken: ["name: [unclosed"] },
    },
    {
      label: "explore shadowed by a definition whose base cycles",
      agentId: "explore",
      files: {
        explore: ["name: explore", "description: d", "base: loop"],
        loop: ["name: loop", "description: d", "base: explore"],
      },
    },
  ])("$label: a step on a turn is refused as its sub-agent step is", async ({ agentId, files }) => {
    const { parentId, projectPath, taskService, create, startTurn } = await setUp();
    for (const [id, lines] of Object.entries(files)) {
      await writeOwnerAgentFile(projectPath, id, lines);
    }

    const subagentStep = await taskService.createMany([
      {
        parentWorkspaceId: parentId,
        kind: "agent",
        agentId,
        prompt: "Run the step",
        title: "Step",
        workflowTask: WORKFLOW_TASK,
      },
    ]);
    const turnStep = await startTurn({ workflowTask: WORKFLOW_TASK, agentId });

    const refusal = (result: { success: true } | { success: false; error: string }) =>
      result.success ? null : result.error;
    expect(refusal(subagentStep)).not.toBeNull();
    expect(refusal(turnStep)).toBe(refusal(subagentStep));
    expect(create).not.toHaveBeenCalled();
  });

  test("a plain workspace turn keeps the selectable rule: a hidden agent is refused", async () => {
    const { startTurn } = await setUp();

    const refused = await startTurn({ agentId: "explore" });
    expect(refused.success).toBe(false);
    expect(refused.success ? "" : refused.error).toContain("not selectable");
  });

  test("a turn takes a caller-chosen handle ID once", async () => {
    const { config, parentId, events, startTurn } = await setUp();

    const first = await startTurn({ handleId: "wst_rstep" });
    expect(first).toMatchObject({ success: true, data: { taskId: "wst_rstep" } });
    expect(await new TaskHandleStore(config).getWorkspaceTurn(parentId, "wst_rstep")).toMatchObject(
      { handleId: "wst_rstep", workspaceId: "childworkspace" }
    );

    const second = await startTurn({ handleId: "wst_rstep" });
    expect(second).toEqual({ success: false, error: WORKSPACE_TURN_HANDLE_EXISTS_ERROR });
    expect(events).toEqual(["create"]);
  });

  test("a refused duplicate of a running turn's ID leaves that turn's live-owner lock held", async () => {
    const { config, startTurn } = await setUp();
    const lockPath = workspaceTurnOwnerLockPath(config.rootDir, "wst_rstep");
    const lockHeld = () =>
      fsPromises.stat(lockPath).then(
        () => true,
        () => false
      );

    expect((await startTurn({ handleId: "wst_rstep" })).success).toBe(true);
    expect(await lockHeld()).toBe(true);
    expect(await startTurn({ handleId: "wst_rstep" })).toEqual({
      success: false,
      error: WORKSPACE_TURN_HANDLE_EXISTS_ERROR,
    });
    // Another backend reads a turn whose lock is free as stale, and settles it.
    expect(await lockHeld()).toBe(true);
  });

  test("the workflow step reaches the target's row before its prompt is sent", async () => {
    // The harness's config exists only once setUp returns, after sendMessage is wired.
    const configRef: { current?: Awaited<ReturnType<typeof createTestConfig>> } = {};
    const stepAtSend: unknown[] = [];
    const harness = await setUp({
      sendMessage: (): Promise<Result<void>> => {
        if (configRef.current != null) {
          stepAtSend.push(findWorkspaceInConfig(configRef.current, "childworkspace")?.workflowTask);
        }
        return Promise.resolve(Ok(undefined));
      },
    });
    configRef.current = harness.config;

    expect((await harness.startTurn({ workflowTask: WORKFLOW_TASK })).success).toBe(true);
    expect(stepAtSend).toEqual([WORKFLOW_TASK]);
  });

  test("a tombstone refuses a later creation, and a published turn refuses the tombstone", async () => {
    const { config, parentId, manager, events, startTurn } = await setUp();

    expect((await manager.tombstoneWorkspaceTurn(parentId, "wst_late")).success).toBe(true);
    expect(await startTurn({ handleId: "wst_late" })).toEqual({
      success: false,
      error: WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR,
    });
    expect(events).toEqual([]);

    expect((await startTurn({ handleId: "wst_live" })).success).toBe(true);
    expect(await manager.tombstoneWorkspaceTurn(parentId, "wst_live")).toEqual({
      success: false,
      error: "published",
    });
    expect(
      findWorkspaceInConfig(config, parentId)?.taskReservationTombstones?.includes("wst_live")
    ).not.toBe(true);
  });

  test("a workflow step's turn neither blocks, wakes nor writes into its owner", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
    });
    const { taskService, historyService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run the step",
      title: "Step",
      handleId: "wst_handle",
      workspace: { mode: "new", disposable: true },
      workflowTask: WORKFLOW_TASK,
    });
    expect(created.success).toBe(true);
    const ownerSends = () =>
      workspaceMocks.sendMessage.mock.calls.filter((call) => call[0] === parentId);

    // The owner's turn ends while the step runs: the run reports the step, not a task_await nudge.
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: parentId,
      messageId: "parent_msg",
      metadata: { model: "anthropic:claude-opus-4-6", agentId: "exec", finishReason: "stop" },
      parts: [{ type: "text", text: "Parent done" }],
    });
    expect(ownerSends()).toEqual([]);

    // The step's turn ends: the owner gets no wake and no row.
    await streamEnd(taskService, workspaceTurnStreamEndEvent(parentId, "msg_step", "Step done"));
    expect((await workspaceTurnSnapshot(taskService, parentId))?.status).toBe("completed");
    expect(await new TerminalAttentionStore(config).listPending(parentId)).toEqual([]);
    const ownerHistory = await historyService.getHistoryFromLatestBoundary(parentId);
    expect(ownerHistory.success && ownerHistory.data).toEqual([]);
    expect(ownerSends()).toEqual([]);
  });

  // A step's wait backgrounded by a queued message: its run hears the step's end, as a
  // workflow-owned sub-agent's report reaches only its run, so the owner gets no wake.
  test.each([
    { label: "a step's turn wakes no one", workflowTask: WORKFLOW_TASK, wakes: 0 },
    { label: "a plain turn wakes its owner", workflowTask: undefined, wakes: 1 },
  ])("once its wait is backgrounded, $label at its end", async ({ workflowTask, wakes }) => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
    });
    const { taskService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const manager = workspaceTurnManagerFor(taskService);
    const created = await manager.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run the step",
      title: "Step",
      handleId: "wst_handle",
      workspace: { mode: "new", disposable: true },
      ...(workflowTask != null ? { workflowTask } : {}),
    });
    expect(created.success).toBe(true);

    await manager.markWorkspaceTurnBackgroundWorkNotifyOnTerminal("wst_handle", parentId);
    await streamEnd(taskService, workspaceTurnStreamEndEvent(parentId, "msg_step", "Step done"));
    expect((await workspaceTurnSnapshot(taskService, parentId))?.status).toBe("completed");
    expect(await new TerminalAttentionStore(config).listPending(parentId)).toHaveLength(wakes);
  });

  // A workflow-owned sub-agent's report charges its cost and one used turn to its parent's goal
  // (attributeChildReportToParentGoal); a step on a turn is charged to its owner's the same way.
  test.each([
    { label: "a step's turn charges", workflowTask: WORKFLOW_TASK, charges: true },
    { label: "a plain turn does not charge", workflowTask: undefined, charges: false },
  ])("$label its owner's goal when it completes", async ({ workflowTask, charges }) => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const attributeChildReport = mock(
      (_args: { parentWorkspaceId: string; childWorkspaceId: string }) => Promise.resolve(null)
    );
    const workspaceGoalService = {
      attributeChildReport,
      forgetStreamAccountingReceipts: () => undefined,
    } as unknown as WorkspaceGoalService;
    const { taskService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: createWorkspaceServiceMocks({
        create: makeWorkspaceTurnCreateMock(config, projectPath),
      }).workspaceService,
      workspaceGoalService,
    });
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run the step",
      title: "Step",
      handleId: "wst_handle",
      workspace: { mode: "new", disposable: true },
      ...(workflowTask != null ? { workflowTask } : {}),
    });
    expect(created.success).toBe(true);

    await streamEnd(taskService, workspaceTurnStreamEndEvent(parentId, "msg_step", "Step done"));
    expect((await workspaceTurnSnapshot(taskService, parentId))?.status).toBe("completed");
    expect(
      attributeChildReport.mock.calls.map(([args]) => [
        args.parentWorkspaceId,
        args.childWorkspaceId,
      ])
    ).toEqual(charges ? [[parentId, "childworkspace"]] : []);
  });
});
