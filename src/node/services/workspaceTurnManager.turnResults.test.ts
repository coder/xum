import { execFileSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import {
  readSubagentGitPatchArtifact,
  upsertSubagentGitPatchArtifact,
} from "@/node/services/subagentGitPatchArtifacts";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { flushTerminalAttentionDrains } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTaskServiceStack,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  projectWorkspace,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnRecord,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";
import {
  createWorkspaceTurnManagerHarness,
  finalizeWorkspaceTurnStreamEndForTest,
  startWorkspaceTurnForTest,
} from "@/node/services/workspaceTurnManager.testHarness";

/**
 * Puts the harness's turn target on a worktree checkout of its own. Its row says local runtime, and
 * a local runtime's workspace is its project directory: the owner's checkout, with no patch.
 */
async function moveTargetToOwnCheckout(config: Config): Promise<void> {
  await config.editConfig((cfg) => {
    const target = Array.from(cfg.projects.values())
      .flatMap((project) => project.workspaces)
      .find((workspace) => workspace.id === "childworkspace");
    if (target == null) throw new Error("turn target must exist");
    target.runtimeConfig = { type: "worktree", srcBaseDir: path.join(config.rootDir, "src") };
    return cfg;
  });
}

describe("WorkspaceTurnManager turn results", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-turn-results-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  test("a completed turn starts its target's patch in the owner's store before it publishes", async () => {
    const { config, parentId, taskService, taskHost } = await startWorkspaceTurnForTest(rootDir);
    await moveTargetToOwnCheckout(config);
    const statusesAtPatchStart: Array<string | undefined> = [];
    const patchStart = spyOn(
      taskHost,
      "maybeStartPatchGenerationForReportedTask"
    ).mockImplementation(async () => {
      const record = await new TaskHandleStore(config).getWorkspaceTurn(parentId, "wst_handle");
      statusesAtPatchStart.push(record?.status);
    });

    await finalizeWorkspaceTurnStreamEndForTest(
      taskService,
      workspaceTurnStreamEndEvent(parentId, "msg_done", "Done")
    );

    expect(patchStart.mock.calls).toEqual([
      [
        "childworkspace",
        { refreshForContinuation: true, ownerWorkspaceId: parentId, agentId: "exec" },
      ],
    ]);
    // A reader that sees the turn completed also sees its patch (pending or settled).
    expect(statusesAtPatchStart).toEqual(["running"]);
  });

  test("a turn on its owner's checkout or one that failed starts no patch", async () => {
    for (const scenario of ["shared-checkout", "failed"] as const) {
      const scenarioDir = path.join(rootDir, scenario);
      await fsPromises.mkdir(scenarioDir);
      const { config, parentId, taskService, taskHost } =
        await startWorkspaceTurnForTest(scenarioDir);
      await moveTargetToOwnCheckout(config);
      if (scenario === "shared-checkout") {
        await config.editConfig((cfg) => {
          const target = Array.from(cfg.projects.values())
            .flatMap((project) => project.workspaces)
            .find((workspace) => workspace.id === "childworkspace");
          if (target == null) throw new Error("turn target must exist");
          target.taskIsolation = "none";
          return cfg;
        });
      }
      const patchStart = spyOn(taskHost, "maybeStartPatchGenerationForReportedTask");

      await finalizeWorkspaceTurnStreamEndForTest(
        taskService,
        workspaceTurnStreamEndEvent(parentId, "msg_done", "Done", {
          ...(scenario === "failed" ? { finishReason: "length" as const } : {}),
        })
      );

      expect(
        (await new TaskHandleStore(config).getWorkspaceTurn(parentId, "wst_handle"))?.status
      ).toBe(scenario === "failed" ? "error" : "completed");
      expect(patchStart).not.toHaveBeenCalled();
    }
  });

  // A turn a restart settled interrupted, whose final message history still holds, completes when
  // it is next read. It hands back its target's patch as a turn that completed live does, and a
  // disposable target is removed only after that patch started.
  test("a turn a read recovers as completed after a restart starts its target's patch", async () => {
    const { config, parentId, taskService, taskHost, historyService, workspaceMocks } =
      await startWorkspaceTurnForTest(rootDir, { disposable: true });
    await moveTargetToOwnCheckout(config);
    const muxMetadata = workspaceTurnMuxMetadata(parentId);
    const appended = await historyService.appendToHistory(
      "childworkspace",
      createMuxMessage("msg_done", "assistant", "Done", {
        model: "anthropic:claude-opus-4-6",
        agentId: "exec",
        finishReason: "stop",
        muxMetadata,
      })
    );
    expect(appended.success).toBe(true);
    const store = new TaskHandleStore(config);
    const running = await store.getWorkspaceTurn(parentId, "wst_handle");
    if (running == null) throw new Error("the turn must exist");
    await store.upsertWorkspaceTurn({
      ...running,
      status: "interrupted",
      error: "Workspace turn interrupted after restart",
      deferredMessageIds: ["msg_done"],
    });
    const order: string[] = [];
    const patchStart = spyOn(
      taskHost,
      "maybeStartPatchGenerationForReportedTask"
    ).mockImplementation(() => {
      order.push("patch");
      return Promise.resolve();
    });
    workspaceMocks.remove.mockImplementation(() => {
      order.push("remove");
      return Promise.resolve(Ok(undefined));
    });

    const recovered = await taskService.getWorkspaceTurnSnapshot(parentId, "wst_handle");

    expect(recovered?.status).toBe("completed");
    expect(patchStart.mock.calls).toEqual([
      [
        "childworkspace",
        { refreshForContinuation: true, ownerWorkspaceId: parentId, agentId: "exec" },
      ],
    ]);
    expect(order).toEqual(["patch", "remove"]);
  });

  test("a disposable target is removed only after its pending patch settles", async () => {
    const { parentId, taskService, taskHost, workspaceMocks } = await startWorkspaceTurnForTest(
      rootDir,
      { disposable: true }
    );
    const patchSettled = Promise.withResolvers<void>();
    const cleanupWaitsForPatch = Promise.withResolvers<void>();
    Object.assign(taskHost, {
      waitForPatchGeneration: mock((workspaceId: string) => {
        expect(workspaceId).toBe("childworkspace");
        cleanupWaitsForPatch.resolve();
        return patchSettled.promise;
      }),
    });

    const settling = finalizeWorkspaceTurnStreamEndForTest(
      taskService,
      workspaceTurnStreamEndEvent(parentId, "msg_done", "Done")
    );
    await Promise.race([cleanupWaitsForPatch.promise, settling]);
    expect(workspaceMocks.remove).not.toHaveBeenCalled();

    patchSettled.resolve();
    await settling;
    expect(workspaceMocks.remove).toHaveBeenCalledWith("childworkspace", true);
  });

  test("a turn that creates its target records the target's HEAD before it sends the prompt", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const targetPath = path.join(projectPath, "workspace-turn");
    await fsPromises.mkdir(targetPath, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: targetPath, encoding: "utf-8" }).trim();
    git("init", "-q");
    git(
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "--allow-empty",
      "-qm",
      "base"
    );
    const head = git("rev-parse", "HEAD");
    const baseAtSend: Array<string | undefined> = [];
    const sendMessage = mock((): Promise<Result<void>> => {
      baseAtSend.push(findWorkspaceInConfig(config, "childworkspace")?.taskBaseCommitSha);
      return Promise.resolve(Ok(undefined));
    });
    const createRow = makeWorkspaceTurnCreateMock(config, projectPath);
    const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
      const created = await createRow(...args);
      await moveTargetToOwnCheckout(config);
      return created;
    });
    const workspaceMocks = createWorkspaceServiceMocks({ create, sendMessage });
    const { taskService } = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });

    const created = await taskService.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Change something",
      title: "Workspace turn",
      workspace: { mode: "new" },
    });

    expect(created.success).toBe(true);
    expect(baseAtSend).toEqual([head]);
  });

  test("a target whose init makes its checkout after create() records that checkout's HEAD before the prompt can commit", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const initStateManager = new InitStateManager(config);
    const createRow = makeWorkspaceTurnCreateMock(config, projectPath);
    // As on SSH and Docker: create() returns the future path, and the init it started makes the
    // checkout.
    const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
      const created = await createRow(...args);
      await moveTargetToOwnCheckout(config);
      initStateManager.startInit("childworkspace", "");
      return created;
    });
    const { taskService } = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: createWorkspaceServiceMocks({ create }).workspaceService,
      initStateManager,
    });

    const created = await taskService.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Change something",
      title: "Workspace turn",
      workspace: { mode: "new" },
    });
    expect(created.success).toBe(true);

    const targetPath = path.join(projectPath, "workspace-turn");
    await fsPromises.mkdir(targetPath, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd: targetPath,
        encoding: "utf-8",
      }).trim();
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "checkout");
    const checkoutHead = git("rev-parse", "HEAD");
    await initStateManager.endInit("childworkspace", 0);
    // The prompt's tools run once init lets them, and its first one commits at once.
    await initStateManager.waitForInit("childworkspace");
    git("commit", "--allow-empty", "-qm", "turn work");

    expect(findWorkspaceInConfig(config, "childworkspace")?.taskBaseCommitSha).toBe(checkoutHead);
  });

  // An init that ends before it made the checkout, or one a removal or archive cancels, leaves the
  // target with no base: its patch then fails (GitPatchArtifactService, "fails the patch of a
  // workspace turn's target that has no base"), and no prompt waits on the read.
  for (const ending of ["fails before its checkout exists", "is canceled"] as const) {
    test(`a target whose init ${ending} records no base and holds no prompt`, async () => {
      const config = await createTestConfig(rootDir);
      stubStableIds(config, ["handle", "turn"]);
      const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
      const initStateManager = new InitStateManager(config);
      const createRow = makeWorkspaceTurnCreateMock(config, projectPath);
      const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
        const created = await createRow(...args);
        await moveTargetToOwnCheckout(config);
        initStateManager.startInit("childworkspace", "");
        return created;
      });
      const { taskService } = createWorkspaceTurnManagerHarness(config, {
        aiService: createAIServiceMocks(config).aiService,
        workspaceService: createWorkspaceServiceMocks({ create }).workspaceService,
        initStateManager,
      });
      const created = await taskService.createWorkspaceTurn({
        ownerWorkspaceId: parentId,
        prompt: "Change something",
        title: "Workspace turn",
        workspace: { mode: "new" },
      });
      expect(created.success).toBe(true);
      const prompt = initStateManager.waitForInit("childworkspace");

      if (ending === "is canceled") initStateManager.clearInMemoryState("childworkspace");
      else await initStateManager.endInit("childworkspace", 1);

      await prompt;
      expect(findWorkspaceInConfig(config, "childworkspace")?.taskBaseCommitSha).toBeUndefined();
    });
  }
});

const gitAuthor = [
  "-c",
  "user.email=t@example.com",
  "-c",
  "user.name=T",
  "-c",
  "commit.gpgsign=false",
];

/** Runs git in `cwd` and returns its trimmed output. */
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...gitAuthor, ...args], { cwd, encoding: "utf-8" }).trim();
}

/**
 * The real WorkspaceService, TaskService (with its patch generation) and WorkspaceTurnManager,
 * wired as in production. The provider stream is a fake: a turn's send is accepted at once, and
 * its stream-end reports the agent that send asked for.
 */
async function setUpTurnStack(
  rootDir: string,
  rows: (projectPath: string) => WorkspaceConfigEntry[]
) {
  const config = await createTestConfig(rootDir);
  const historyService = new HistoryService(config);
  const { parentId: owner, projectPath } = await saveLocalParentWorkspace(config, rootDir);
  await config.editConfig((cfg) => {
    cfg.projects.get(projectPath)?.workspaces.push(...rows(projectPath));
    return cfg;
  });
  const ai = createAIServiceMocks(config);
  const workspaceService = createWorkspaceServiceForTest({
    config,
    historyService,
    initStateManager: new InitStateManager(config),
    aiService: createMockAIService({
      getWorkspaceMetadata: mock(async (workspaceId: string) => {
        const metadata = await config.getWorkspaceMetadataById(workspaceId);
        return metadata ? Ok(metadata) : Err(`no metadata for ${workspaceId}`);
      }),
    }),
  });
  const { taskService } = createTaskServiceStack(config, {
    historyService,
    aiService: ai.aiService,
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  workspaceService.setAgentTaskIntegration(
    taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
  );
  const manager = workspaceTurnManagerFor(taskService);
  const sendMessage = spyOn(workspaceService, "sendMessage").mockImplementation(
    async (...args: unknown[]) => {
      const [workspaceId, , options, internal] = args as [
        string,
        string,
        { agentId: string; skipAiSettingsPersistence?: boolean },
        { onAccepted?: () => Promise<void> | void } | undefined,
      ];
      if (workspaceId === owner) return Ok(undefined);
      // As a real send does, it saves its agent on the workspace unless told not to.
      if (options.skipAiSettingsPersistence !== true) {
        await config.editConfig((cfg) => {
          const row = Array.from(cfg.projects.values())
            .flatMap((project) => project.workspaces)
            .find((workspace) => workspace.id === workspaceId);
          if (row != null) row.agentId = options.agentId;
          return cfg;
        });
      }
      await internal?.onAccepted?.();
      return Ok(undefined);
    }
  );
  spyOn(workspaceService, "resumeStream").mockResolvedValue(Ok({ started: true }));
  const toolConfig = {
    ...createTestToolConfig(rootDir, {
      workspaceId: owner,
      sessionsDir: path.join(config.sessionsDir, owner),
    }),
    taskService,
    workspaceTurnManager: manager,
  };
  const taskTool = createTaskTool(toolConfig);
  const awaitTool = createTaskAwaitTool(toolConfig);
  return {
    config,
    owner,
    projectPath,
    taskService,
    runTask: async (args: Record<string, unknown>) =>
      (await taskTool.execute!(
        { kind: "workspace", prompt: "Change something", title: "Turn", ...args },
        {
          ...mockToolCallOptions,
          toolCallId: "call-turn",
          abortSignal: new AbortController().signal,
        }
      )) as { taskId: string },
    /** The turn's stream ends with a final answer; its patch, if any, is then generated. */
    finish: async (handleId: string) => {
      const record = await new TaskHandleStore(config).getWorkspaceTurn(owner, handleId);
      if (record == null) throw new Error(`no record for ${handleId}`);
      const sent = sendMessage.mock.calls.findLast(
        ([workspaceId]) => workspaceId === record.workspaceId
      );
      const event: StreamEndEvent = {
        type: "stream-end",
        workspaceId: record.workspaceId,
        messageId: `msg-${handleId}`,
        metadata: {
          model: "anthropic:claude-opus-4-6",
          agentId: (sent?.[2] as { agentId: string }).agentId,
          finishReason: "stop",
          muxMetadata: workspaceTurnMuxMetadata(owner, handleId, record.turnId),
        },
        parts: [{ type: "text", text: "Done" }],
      };
      await streamEnd(taskService, event);
      await flushTerminalAttentionDrains(taskService);
      await taskService.waitForPatchGeneration(record.workspaceId);
    },
    taskAwait: async (taskId: string) =>
      (
        (await awaitTool.execute!(
          { task_ids: [taskId], timeout_secs: 0 },
          mockToolCallOptions
        )) as { results: Array<Record<string, unknown>> }
      ).results[0],
  };
}

/** The patch a task_await result hands back, if any. */
function handedBackPatch(result: Record<string, unknown> | undefined) {
  return (
    result?.artifacts as
      | { gitFormatPatch?: { status: string; totalCommitCount?: number } }
      | undefined
  )?.gitFormatPatch;
}

/** A target an earlier turn of the owner created, on a checkout of its own with one commit. */
async function existingTarget(
  s: Awaited<ReturnType<typeof setUpTurnStack>>,
  workspaceId: string
): Promise<string> {
  const targetPath = path.join(s.projectPath, workspaceId);
  await fsPromises.mkdir(targetPath, { recursive: true });
  gitIn(targetPath, "init", "-q");
  gitIn(targetPath, "commit", "--allow-empty", "-qm", "checkout");
  const base = gitIn(targetPath, "rev-parse", "HEAD");
  await s.config.editConfig((cfg) => {
    const row = cfg.projects
      .get(s.projectPath)
      ?.workspaces.find((workspace) => workspace.id === workspaceId);
    if (row == null) throw new Error(`no row ${workspaceId}`);
    row.taskBaseCommitSha = base;
    return cfg;
  });
  await new TaskHandleStore(s.config).upsertWorkspaceTurn(
    workspaceTurnRecord(s.owner, workspaceId, `wst_made_${workspaceId}`, "completed", {
      createdWorkspace: true,
    })
  );
  return targetPath;
}

/** A row of a target on its own worktree checkout, saved with `agentId`. */
function worktreeTarget(rootDir: string, projectPath: string, id: string, agentId: string) {
  return projectWorkspace(projectPath, id, id, {
    runtimeConfig: { type: "worktree", srcBaseDir: path.join(rootDir, "src") },
    agentId,
  });
}

describe("a workspace turn's patch, end to end", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-turn-patch-"));
  });

  afterEach(async () => {
    mock.restore();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  test("a turn on a target that has no base yet hands back only its own commits", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      // A target an earlier turn created before turns recorded a base.
      projectWorkspace(projectPath, "target", "target", {
        runtimeConfig: { type: "worktree", srcBaseDir: path.join(rootDir, "src") },
        agentId: "exec",
      }),
    ]);
    const targetPath = path.join(s.projectPath, "target");
    await fsPromises.mkdir(targetPath, { recursive: true });
    gitIn(targetPath, "init", "-q");
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "branch point");
    // The owner's branch, where the target began.
    gitIn(targetPath, "branch", "parent");
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "earlier turn, part 1");
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "earlier turn, part 2");
    await new TaskHandleStore(s.config).upsertWorkspaceTurn(
      workspaceTurnRecord(s.owner, "target", "wst_earlier", "completed", { createdWorkspace: true })
    );

    const { taskId } = await s.runTask({
      workspace: { mode: "existing", workspaceId: "target" },
      run_in_background: true,
    });
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "this turn");
    await s.finish(taskId);

    expect(handedBackPatch(await s.taskAwait(taskId))).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });
  });

  test("a turn that runs exec on a target saved with plan hands back its patch", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      worktreeTarget(rootDir, projectPath, "target", "plan"),
    ]);
    const targetPath = await existingTarget(s, "target");

    const { taskId } = await s.runTask({
      agentId: "exec",
      workspace: { mode: "existing", workspaceId: "target" },
      run_in_background: true,
    });
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "this turn");
    await s.finish(taskId);

    expect(handedBackPatch(await s.taskAwait(taskId))).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });
    // The override stays this turn's: the target keeps its saved agent.
    expect(findWorkspaceInConfig(s.config, "target")?.agentId).toBe("plan");
  });

  test("a turn that runs plan on a target saved with exec hands back no patch", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      worktreeTarget(rootDir, projectPath, "target", "exec"),
    ]);
    const targetPath = await existingTarget(s, "target");

    const { taskId } = await s.runTask({
      agentId: "plan",
      workspace: { mode: "existing", workspaceId: "target" },
      run_in_background: true,
    });
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "this turn");
    await s.finish(taskId);

    const result = await s.taskAwait(taskId);
    expect(result?.status).toBe("completed");
    expect(handedBackPatch(result)).toBeUndefined();
  });

  // A turn hands back only a patch it made: a plan turn after an exec turn made none, so the
  // exec turn's patch, still in the owner's store under the same target, is not its own.
  test("a plan turn after an exec turn on its target hands back no earlier turn's patch", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      worktreeTarget(rootDir, projectPath, "target", "exec"),
    ]);
    const targetPath = await existingTarget(s, "target");
    const edit = await s.runTask({
      agentId: "exec",
      workspace: { mode: "existing", workspaceId: "target" },
      run_in_background: true,
    });
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "exec turn");
    await s.finish(edit.taskId);

    const review = await s.runTask({
      agentId: "plan",
      workspace: { mode: "existing", workspaceId: "target" },
      run_in_background: true,
    });
    await s.finish(review.taskId);

    const reviewed = await s.taskAwait(review.taskId);
    expect(reviewed?.status).toBe("completed");
    expect(handedBackPatch(reviewed)).toBeUndefined();
    expect(handedBackPatch(await s.taskAwait(edit.taskId))).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });
  });

  for (const scenario of ["kept", "gone"] as const) {
    test(`startup ${scenario === "kept" ? "makes" : "fails"} a completed turn's pending patch when its target is ${scenario}`, async () => {
      const s = await setUpTurnStack(rootDir, (projectPath) =>
        scenario === "kept" ? [worktreeTarget(rootDir, projectPath, "target", "exec")] : []
      );
      if (scenario === "kept") {
        const targetPath = await existingTarget(s, "target");
        gitIn(targetPath, "commit", "--allow-empty", "-qm", "the turn's work");
      }
      // Xum stopped after the turn completed and before its patch was made.
      await new TaskHandleStore(s.config).upsertWorkspaceTurn(
        workspaceTurnRecord(s.owner, "target", "wst_done", "completed", {
          createdWorkspace: true,
          finalMessageRef: { messageId: "msg-done", agentId: "exec" },
        })
      );
      const ownerSessionDir = path.join(s.config.sessionsDir, s.owner);
      await upsertSubagentGitPatchArtifact({
        locks: nodeSessionLocks,
        workspaceId: s.owner,
        workspaceSessionDir: ownerSessionDir,
        childTaskId: "target",
        updater: () => ({
          childTaskId: "target",
          parentWorkspaceId: s.owner,
          createdAtMs: 1,
          status: "pending",
          projectArtifacts: [
            {
              projectPath: s.projectPath,
              projectName: "repo",
              storageKey: "repo",
              status: "pending",
            },
          ],
          readyProjectCount: 0,
          failedProjectCount: 0,
          skippedProjectCount: 0,
          totalCommitCount: 0,
        }),
      });

      await s.taskService.runStartupHousekeeping();
      await s.taskService.waitForPatchGeneration("target");

      expect(await readSubagentGitPatchArtifact(ownerSessionDir, "target")).toMatchObject(
        scenario === "kept" ? { status: "ready", totalCommitCount: 1 } : { status: "failed" }
      );
    });
  }

  // Startup leaves an archived checkout's patch for unarchive, which restores the checkout
  // (WorkspaceService.unarchive calls noteWorkspaceUnarchived); a reported sub-agent's is made there.
  test("unarchive makes a completed turn's patch that startup left pending on an archived target", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      {
        ...worktreeTarget(rootDir, projectPath, "target", "exec"),
        archivedAt: "2026-06-19T00:00:00.000Z",
      },
    ]);
    await s.config.editConfig((cfg) => {
      const row = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === "target");
      if (row == null) throw new Error("no target row");
      // The owner's turn created it (WorkspaceService.create's delegated creation link).
      row.creatorWorkspaceId = s.owner;
      return cfg;
    });
    const targetPath = await existingTarget(s, "target");
    gitIn(targetPath, "commit", "--allow-empty", "-qm", "the turn's work");
    await new TaskHandleStore(s.config).upsertWorkspaceTurn(
      workspaceTurnRecord(s.owner, "target", "wst_done", "completed", {
        createdWorkspace: true,
        finalMessageRef: { messageId: "msg-done", agentId: "exec" },
      })
    );
    const ownerSessionDir = path.join(s.config.sessionsDir, s.owner);
    await upsertSubagentGitPatchArtifact({
      locks: nodeSessionLocks,
      workspaceId: s.owner,
      workspaceSessionDir: ownerSessionDir,
      childTaskId: "target",
      updater: () => ({
        childTaskId: "target",
        parentWorkspaceId: s.owner,
        createdAtMs: 1,
        status: "pending",
        projectArtifacts: [
          {
            projectPath: s.projectPath,
            projectName: "repo",
            storageKey: "repo",
            status: "pending",
          },
        ],
        readyProjectCount: 0,
        failedProjectCount: 0,
        skippedProjectCount: 0,
        totalCommitCount: 0,
      }),
    });
    await s.taskService.runStartupHousekeeping();
    expect((await readSubagentGitPatchArtifact(ownerSessionDir, "target"))?.status).toBe("pending");

    await s.config.editConfig((cfg) => {
      const row = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === "target");
      if (row == null) throw new Error("no target row");
      row.unarchivedAt = "2026-06-19T00:01:00.000Z";
      return cfg;
    });
    await s.taskService.noteWorkspaceUnarchived("target");
    await s.taskService.waitForPatchGeneration("target");

    expect(await readSubagentGitPatchArtifact(ownerSessionDir, "target")).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });
  });

  test("a new turn on a local-runtime owner hands back the note, not a patch of commits already in its checkout", async () => {
    const s = await setUpTurnStack(rootDir, () => []);
    gitIn(s.projectPath, "init", "-q");
    gitIn(s.projectPath, "commit", "--allow-empty", "-qm", "owner's work");

    const { taskId } = await s.runTask({ workspace: { mode: "new" }, run_in_background: true });
    // The local runtime's new workspace is the project directory, the owner's own checkout.
    gitIn(s.projectPath, "commit", "--allow-empty", "-qm", "this turn");
    await s.finish(taskId);

    const result = await s.taskAwait(taskId);
    expect(result?.status).toBe("completed");
    expect(handedBackPatch(result)).toBeUndefined();
    expect(result?.note).toContain("already in your checkout");
  });

  test("a turn on a grandchild that shares its own parent's checkout gets no note that its commits are in the owner's", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      worktreeTarget(rootDir, projectPath, "child", "exec"),
      {
        ...worktreeTarget(rootDir, projectPath, "grandchild", "exec"),
        parentWorkspaceId: "child",
        taskIsolation: "none",
      },
    ]);
    await s.config.editConfig((cfg) => {
      const child = cfg.projects
        .get(s.projectPath)
        ?.workspaces.find((workspace) => workspace.id === "child");
      if (child == null) throw new Error("no child row");
      child.parentWorkspaceId = s.owner;
      return cfg;
    });
    await new TaskHandleStore(s.config).upsertWorkspaceTurn(
      workspaceTurnRecord(s.owner, "grandchild", "wst_grandchild", "completed", {
        reportMarkdown: "Done",
        finalMessageRef: { messageId: "msg-grandchild", agentId: "exec" },
      })
    );

    const result = await s.taskAwait("wst_grandchild");
    expect(result?.status).toBe("completed");
    expect(result?.note).not.toContain("already in your checkout");
  });
});
