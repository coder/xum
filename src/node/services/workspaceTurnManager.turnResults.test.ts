import { execFileSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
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
import { createTaskApplyGitPatchTool } from "@/node/services/tools/task_apply_git_patch";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTaskListTool } from "@/node/services/tools/task_list";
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

      const end = workspaceTurnStreamEndEvent(parentId, "msg_done", "Done", {
        ...(scenario === "failed" ? { finishReason: "tool-calls" as const } : {}),
      });
      // A failed turn: its stream stopped at the step limit with no continuation.
      if (scenario === "failed") end.metadata.stopCause = { kind: "step-limit" };
      await finalizeWorkspaceTurnStreamEndForTest(taskService, end);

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
    expect(workspaceMocks.remove).toHaveBeenCalledWith("childworkspace", true, expect.anything());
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

  // Codex's ordering on SSH and Docker: the init create() started makes the checkout and calls
  // endInit (not awaited) before the turn registers its base read. A step accepted earlier holds
  // endInit open, so the turn registers while endInit runs and the init still reads as running.
  // The base is read before the prompt either way: on the runtime-setup path, where nothing would
  // start a step accepted then, and on the hook-phase path, where nothing would await it.
  for (const phase of ["runtime setup", "hook phase"] as const) {
    test(`a target whose init is ending in its ${phase} when the turn registers records its HEAD before the prompt`, async () => {
      const config = await createTestConfig(rootDir);
      stubStableIds(config, ["handle", "turn"]);
      const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
      const initStateManager = new InitStateManager(config);
      const targetPath = path.join(projectPath, "workspace-turn");
      const earlierStep = Promise.withResolvers<void>();
      let earlierStepAccepted = false;
      let checkoutHead = "";
      let ending: Promise<void> | undefined;
      const createRow = makeWorkspaceTurnCreateMock(config, projectPath);
      const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
        const created = await createRow(...args);
        await moveTargetToOwnCheckout(config);
        initStateManager.startInit("childworkspace", "");
        earlierStepAccepted = initStateManager.runWhenCheckoutReady(
          "childworkspace",
          () => earlierStep.promise
        );
        if (phase === "hook phase") initStateManager.enterHookPhase("childworkspace");
        await fsPromises.mkdir(targetPath, { recursive: true });
        gitIn(targetPath, "init", "-q");
        gitIn(targetPath, "commit", "--allow-empty", "-qm", "checkout");
        checkoutHead = gitIn(targetPath, "rev-parse", "HEAD");
        ending = initStateManager.endInit("childworkspace", 0);
        return created;
      });
      const baseAtSend: Array<string | undefined> = [];
      const sendMessage = mock((): Promise<Result<void>> => {
        baseAtSend.push(findWorkspaceInConfig(config, "childworkspace")?.taskBaseCommitSha);
        return Promise.resolve(Ok(undefined));
      });
      const { taskService } = createWorkspaceTurnManagerHarness(config, {
        aiService: createAIServiceMocks(config).aiService,
        workspaceService: createWorkspaceServiceMocks({ create, sendMessage }).workspaceService,
        initStateManager,
      });

      const created = await taskService.createWorkspaceTurn({
        ownerWorkspaceId: parentId,
        prompt: "Change something",
        title: "Workspace turn",
        workspace: { mode: "new" },
      });

      expect(created.success).toBe(true);
      expect(earlierStepAccepted).toBe(true);
      expect(initStateManager.getInitState("childworkspace")?.status).toBe("running");
      expect(baseAtSend).toEqual([checkoutHead]);
      earlierStep.resolve();
      await ending;
      expect(initStateManager.getInitState("childworkspace")?.status).toBe("success");
    });
  }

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
  const listTool = createTaskListTool(toolConfig);
  // The owner applies a patch into its own checkout, the project directory.
  const applyTool = createTaskApplyGitPatchTool({
    ...toolConfig,
    cwd: projectPath,
    runtime: new LocalRuntime(projectPath),
    runtimeTempDir: path.join(rootDir, "apply-tmp"),
  });
  return {
    config,
    owner,
    projectPath,
    taskService,
    workspaceService,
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
    /** The owner's completed tasks, as task_list shows them. */
    listCompleted: async () =>
      (await listTool.execute!({ statuses: ["completed"] }, mockToolCallOptions)) as {
        tasks: Array<{ taskId: string }>;
      },
    applyPatch: async (taskId: string, options: { dryRun?: boolean } = {}) =>
      (await applyTool.execute!(
        { task_id: taskId, three_way: true, dry_run: options.dryRun },
        mockToolCallOptions
      )) as { success: boolean; error?: string; note?: string },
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

/** The patch the owner's store keeps under a target: what task_apply_git_patch with its ID applies. */
async function ownerPatch(s: Awaited<ReturnType<typeof setUpTurnStack>>, workspaceId: string) {
  return await readSubagentGitPatchArtifact(path.join(s.config.sessionsDir, s.owner), workspaceId);
}

/** A patch in the owner's store under `workspaceId`, written now, that Xum stopped before it was made. */
async function writePendingOwnerPatch(
  s: Awaited<ReturnType<typeof setUpTurnStack>>,
  workspaceId: string
): Promise<void> {
  await upsertSubagentGitPatchArtifact({
    locks: nodeSessionLocks,
    workspaceId: s.owner,
    workspaceSessionDir: path.join(s.config.sessionsDir, s.owner),
    childTaskId: workspaceId,
    updater: () => ({
      childTaskId: workspaceId,
      parentWorkspaceId: s.owner,
      createdAtMs: 1,
      updatedAtMs: Date.now(),
      status: "pending",
      projectArtifacts: [
        { projectPath: s.projectPath, projectName: "repo", storageKey: "repo", status: "pending" },
      ],
      readyProjectCount: 0,
      failedProjectCount: 0,
      skippedProjectCount: 0,
      totalCommitCount: 0,
    }),
  });
}

/** Edits the row of the target named "target". */
async function editTargetRow(
  s: Awaited<ReturnType<typeof setUpTurnStack>>,
  edit: (row: WorkspaceConfigEntry) => void
): Promise<void> {
  await s.config.editConfig((cfg) => {
    const row = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === "target");
    if (row == null) throw new Error("no target row");
    edit(row);
    return cfg;
  });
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

/**
 * Gives each target a turn creates a checkout of its own, cloned from the owner's at its HEAD: a
 * new workspace on the local runtime is the project directory, the owner's checkout, with no patch.
 * Returns the lookup of a created target's checkout path by its workspace ID.
 */
function giveNewTargetsOwnCheckouts(
  s: Awaited<ReturnType<typeof setUpTurnStack>>,
  rootDir: string
): (workspaceId: string) => string {
  const checkouts = new Map<string, string>();
  const create = s.workspaceService.create.bind(s.workspaceService);
  spyOn(s.workspaceService, "create").mockImplementation(async (...args) => {
    const created = await create(...args);
    if (!created.success) return created;
    const workspaceId = created.data.metadata.id;
    const checkout = path.join(rootDir, "checkouts", workspaceId);
    gitIn(rootDir, "clone", "-q", s.projectPath, checkout);
    await s.config.editConfig((cfg) => {
      const row = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === workspaceId);
      if (row == null) throw new Error(`no row ${workspaceId}`);
      row.runtimeConfig = { type: "worktree", srcBaseDir: path.join(rootDir, "src") };
      row.path = checkout;
      return cfg;
    });
    checkouts.set(workspaceId, checkout);
    return created;
  });
  return (workspaceId) => {
    const checkout = checkouts.get(workspaceId);
    if (checkout == null) throw new Error(`no checkout for ${workspaceId}`);
    return checkout;
  };
}

/** The owner's checkout (the project directory) as a repository with one commit. */
async function initOwnerCheckout(s: Awaited<ReturnType<typeof setUpTurnStack>>): Promise<void> {
  gitIn(s.projectPath, "init", "-q");
  // task_apply_git_patch runs `git am` here with the repository's own config, so the identity must
  // live in it: CI runners have no global git identity.
  gitIn(s.projectPath, "config", "user.email", "t@example.com");
  gitIn(s.projectPath, "config", "user.name", "T");
  gitIn(s.projectPath, "config", "commit.gpgsign", "false");
  await fsPromises.writeFile(path.join(s.projectPath, "base.txt"), "base\n");
  gitIn(s.projectPath, "add", "base.txt");
  gitIn(s.projectPath, "commit", "-qm", "base");
}

/** Commits a new file named `name` in `checkout`. */
async function commitFile(checkout: string, name: string): Promise<void> {
  await fsPromises.writeFile(path.join(checkout, name), `${name}\n`);
  gitIn(checkout, "add", name);
  gitIn(checkout, "commit", "-qm", name);
}

/** The target workspace a turn handle names. */
async function turnTarget(
  s: Awaited<ReturnType<typeof setUpTurnStack>>,
  handleId: string
): Promise<string> {
  const record = await new TaskHandleStore(s.config).getWorkspaceTurn(s.owner, handleId);
  if (record == null) throw new Error(`no record for ${handleId}`);
  return record.workspaceId;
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

  test("a turn on a target that has no base yet makes a patch of only its own commits", async () => {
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

    expect(await ownerPatch(s, "target")).toMatchObject({ status: "ready", totalCommitCount: 1 });
  });

  test("a turn that runs exec on a target saved with plan makes its patch", async () => {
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

    expect(await ownerPatch(s, "target")).toMatchObject({ status: "ready", totalCommitCount: 1 });
    // The override stays this turn's: the target keeps its saved agent.
    expect(findWorkspaceInConfig(s.config, "target")?.agentId).toBe("plan");
  });

  test("a turn that runs plan on a target saved with exec makes no patch", async () => {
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

    expect((await s.taskAwait(taskId))?.status).toBe("completed");
    expect(await ownerPatch(s, "target")).toBeNull();
  });

  // The owner's store keeps one patch per target, made from every commit since the target's base.
  // With more than one turn on a target that patch is no single turn's, so each turn's handle,
  // earlier and later, names the target whose ID applies it instead.
  for (const agents of [
    ["plan", "exec"],
    ["exec", "plan"],
  ] as const) {
    test(`${agents[0]} then ${agents[1]} turns on one target each hand back the note naming the target, not a patch`, async () => {
      const s = await setUpTurnStack(rootDir, () => []);
      await initOwnerCheckout(s);
      const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
      const first = await s.runTask({
        agentId: agents[0],
        workspace: { mode: "new" },
        run_in_background: true,
      });
      const target = await turnTarget(s, first.taskId);
      if (agents[0] === "exec") await commitFile(checkoutOf(target), "first.txt");
      await s.finish(first.taskId);
      const second = await s.runTask({
        agentId: agents[1],
        workspace: { mode: "existing", workspaceId: target },
        run_in_background: true,
      });
      if (agents[1] === "exec") await commitFile(checkoutOf(target), "second.txt");
      await s.finish(second.taskId);

      for (const handleId of [first.taskId, second.taskId]) {
        const result = await s.taskAwait(handleId);
        expect(result?.status).toBe("completed");
        expect(handedBackPatch(result)).toBeUndefined();
        expect(result?.note).toContain(`task_id "${target}"`);
      }
    });
  }

  test("a target's only turn hands back its patch, also after the owner applied it", async () => {
    const s = await setUpTurnStack(rootDir, () => []);
    await initOwnerCheckout(s);
    const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
    const { taskId } = await s.runTask({
      agentId: "exec",
      workspace: { mode: "new" },
      run_in_background: true,
    });
    await commitFile(checkoutOf(await turnTarget(s, taskId)), "turn.txt");
    await s.finish(taskId);
    expect(handedBackPatch(await s.taskAwait(taskId))).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });

    expect(await s.applyPatch(taskId)).toMatchObject({ success: true });

    expect(await fsPromises.readFile(path.join(s.projectPath, "turn.txt"), "utf-8")).toBe(
      "turn.txt\n"
    );
    expect(handedBackPatch(await s.taskAwait(taskId))).toMatchObject({
      status: "ready",
      totalCommitCount: 1,
    });
  });

  // The one-turn rule holds for an apply as for an await: a handle of a target with more than one
  // turn applies nothing, even as a dry run, and names the target, whose ID applies its patch.
  test("task_apply_git_patch refuses either handle of a plan then an exec turn on one target, and applies the target's ID", async () => {
    const s = await setUpTurnStack(rootDir, () => []);
    await initOwnerCheckout(s);
    const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
    const review = await s.runTask({
      agentId: "plan",
      workspace: { mode: "new" },
      run_in_background: true,
    });
    const target = await turnTarget(s, review.taskId);
    await s.finish(review.taskId);
    const edit = await s.runTask({
      agentId: "exec",
      workspace: { mode: "existing", workspaceId: target },
      run_in_background: true,
    });
    await commitFile(checkoutOf(target), "edit.txt");
    await s.finish(edit.taskId);

    for (const handleId of [review.taskId, edit.taskId]) {
      for (const dryRun of [true, false]) {
        const refused = await s.applyPatch(handleId, { dryRun });
        expect(refused.success).toBe(false);
        expect(refused.note).toContain(`task_id "${target}"`);
        expect((await s.taskAwait(handleId))?.note).toContain(String(refused.note));
      }
    }
    // Nothing was applied: the owner's checkout has no file of the exec turn.
    expect(gitIn(s.projectPath, "status", "--porcelain", "--", "edit.txt")).toBe("");
    expect(gitIn(s.projectPath, "log", "--format=%s")).toBe("base");

    expect(await s.applyPatch(target)).toMatchObject({ success: true });
    expect(await fsPromises.readFile(path.join(s.projectPath, "edit.txt"), "utf-8")).toBe(
      "edit.txt\n"
    );
  });

  // A record the owner's store cannot read may be another turn on the target, so a turn whose owner
  // has one hands back no patch and applies none: the count fails closed. One such entry must not
  // fail the owner's other tools either (an await, an apply, a listing): each still answers.
  const isRoot = process.getuid?.() === 0;
  for (const [unreadable, writeEntry] of [
    ["a corrupt record", (entry: string) => fsPromises.writeFile(entry, "{ not json")],
    [
      "a record its schema refuses",
      (entry: string) =>
        fsPromises.writeFile(
          entry,
          JSON.stringify({ kind: "workspace_turn", fieldOfANewerBuild: true })
        ),
    ],
    ["a directory in a record's place", (entry: string) => fsPromises.mkdir(entry)],
    [
      "a record file it may not read",
      async (entry: string) => {
        await fsPromises.writeFile(entry, "{}");
        await fsPromises.chmod(entry, 0o000);
      },
    ],
  ] as const) {
    // Root reads a mode-000 file, so there the file is no unreadable entry.
    const testUnlessRoot =
      unreadable === "a record file it may not read" && isRoot ? test.skip : test;
    testUnlessRoot(
      `a turn whose owner has ${unreadable} hands back the note naming its target, not a patch`,
      async () => {
        const s = await setUpTurnStack(rootDir, () => []);
        await initOwnerCheckout(s);
        const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
        const { taskId } = await s.runTask({
          agentId: "exec",
          workspace: { mode: "new" },
          run_in_background: true,
        });
        const target = await turnTarget(s, taskId);
        await commitFile(checkoutOf(target), "turn.txt");
        await s.finish(taskId);
        await writeEntry(
          path.join(s.config.sessionsDir, s.owner, "task-handles", "wst_unreadable.json")
        );

        const result = await s.taskAwait(taskId);
        expect(result?.status).toBe("completed");
        expect(handedBackPatch(result)).toBeUndefined();
        expect(result?.note).toContain(`task_id "${target}"`);
        const refused = await s.applyPatch(taskId);
        expect(refused.success).toBe(false);
        expect(refused.note).toContain(`task_id "${target}"`);
        expect((await s.listCompleted()).tasks.map((task) => task.taskId)).toContain(taskId);
      }
    );
  }

  /** A real exec turn on a new target of its own that committed one file, and its handle's file. */
  async function finishedTurnWithFile(s: Awaited<ReturnType<typeof setUpTurnStack>>) {
    await initOwnerCheckout(s);
    const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
    const { taskId } = await s.runTask({
      agentId: "exec",
      workspace: { mode: "new" },
      run_in_background: true,
    });
    const target = await turnTarget(s, taskId);
    await commitFile(checkoutOf(target), "turn.txt");
    await s.finish(taskId);
    const handles = path.join(s.config.sessionsDir, s.owner, "task-handles");
    return { taskId, target, handles, handleFile: path.join(handles, `${taskId}.json`) };
  }

  /** The owner's checkout holds only its base commit, with nothing applied. */
  function expectOwnerCheckoutUnchanged(s: Awaited<ReturnType<typeof setUpTurnStack>>) {
    expect(gitIn(s.projectPath, "log", "--format=%s")).toBe("base");
    expect(gitIn(s.projectPath, "status", "--porcelain")).toBe("");
  }

  // An apply never reads a handle on main, so a handle it cannot read refuses there as a handle
  // with no patch does. It must refuse the same here, never throw the read's error.
  for (const [unreadable, breakHandle] of [
    [
      "a directory in its handle file's place",
      async (handleFile: string) => {
        await fsPromises.rm(handleFile);
        await fsPromises.mkdir(handleFile);
      },
    ],
    ["a handle file it may not read", (handleFile: string) => fsPromises.chmod(handleFile, 0o000)],
  ] as const) {
    // Root reads a mode-000 file, so there the file is no unreadable handle.
    const testUnlessRoot =
      unreadable === "a handle file it may not read" && isRoot ? test.skip : test;
    testUnlessRoot(
      `task_apply_git_patch refuses a turn with ${unreadable}, as main does`,
      async () => {
        const s = await setUpTurnStack(rootDir, () => []);
        const { taskId, handleFile } = await finishedTurnWithFile(s);
        await breakHandle(handleFile);

        for (const dryRun of [true, false]) {
          expect(await s.applyPatch(taskId, { dryRun })).toMatchObject({
            success: false,
            error: "No git patch artifact found for this taskId.",
          });
        }
        expectOwnerCheckoutUnchanged(s);
      }
    );
  }

  (isRoot ? test.skip : test)(
    "task_apply_git_patch refuses a turn whose owner's handle directory it may not enter",
    async () => {
      const s = await setUpTurnStack(rootDir, () => []);
      const { taskId, handles } = await finishedTurnWithFile(s);
      await fsPromises.chmod(handles, 0o000);
      try {
        expect(await s.applyPatch(taskId)).toMatchObject({
          success: false,
          error: "No git patch artifact found for this taskId.",
        });
      } finally {
        await fsPromises.chmod(handles, 0o700);
      }
      expectOwnerCheckoutUnchanged(s);
    }
  );

  // A directory it may enter but not list: the turn's own record reads, but the count of the
  // owner's turns cannot, so the turn fails closed to the note and applies nothing.
  (isRoot ? test.skip : test)(
    "a turn whose owner's handle directory it may not list hands back the note and applies nothing",
    async () => {
      const s = await setUpTurnStack(rootDir, () => []);
      const { taskId, target, handles } = await finishedTurnWithFile(s);
      await fsPromises.chmod(handles, 0o300);
      try {
        const refused = await s.applyPatch(taskId);
        expect(refused.success).toBe(false);
        expect(refused.note).toContain(`task_id "${target}"`);
        const result = await s.taskAwait(taskId);
        expect(result?.status).toBe("completed");
        expect(handedBackPatch(result)).toBeUndefined();
        expect(result?.note).toContain(`task_id "${target}"`);
      } finally {
        await fsPromises.chmod(handles, 0o700);
      }
      expectOwnerCheckoutUnchanged(s);
    }
  );

  test("task_apply_git_patch with a target's workspace ID applies the commits of every turn on it", async () => {
    const s = await setUpTurnStack(rootDir, () => []);
    await initOwnerCheckout(s);
    const checkoutOf = giveNewTargetsOwnCheckouts(s, rootDir);
    const first = await s.runTask({
      agentId: "exec",
      workspace: { mode: "new" },
      run_in_background: true,
    });
    const target = await turnTarget(s, first.taskId);
    await commitFile(checkoutOf(target), "first.txt");
    await s.finish(first.taskId);
    const second = await s.runTask({
      agentId: "exec",
      workspace: { mode: "existing", workspaceId: target },
      run_in_background: true,
    });
    await commitFile(checkoutOf(target), "second.txt");
    await s.finish(second.taskId);

    expect(await s.applyPatch(target)).toMatchObject({ success: true });

    for (const name of ["first.txt", "second.txt"]) {
      expect(await fsPromises.readFile(path.join(s.projectPath, name), "utf-8")).toBe(`${name}\n`);
    }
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
      await writePendingOwnerPatch(s, "target");

      await s.taskService.runStartupHousekeeping();
      await s.taskService.waitForPatchGeneration("target");

      expect(await ownerPatch(s, "target")).toMatchObject(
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
    await writePendingOwnerPatch(s, "target");
    await s.taskService.runStartupHousekeeping();
    expect((await ownerPatch(s, "target"))?.status).toBe("pending");

    await s.config.editConfig((cfg) => {
      const row = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === "target");
      if (row == null) throw new Error("no target row");
      row.unarchivedAt = "2026-06-19T00:01:00.000Z";
      return cfg;
    });
    await s.taskService.noteWorkspaceUnarchived("target");
    await s.taskService.waitForPatchGeneration("target");

    expect(await ownerPatch(s, "target")).toMatchObject({ status: "ready", totalCommitCount: 1 });
  });

  // A pending patch was decided when its turn completed. A later turn that runs a non-editing
  // agent does not undo it: a restart resumes it, with the commits the editing turn made.
  for (const resume of ["startup", "unarchive"] as const) {
    test(`${resume} makes an exec turn's pending patch when a plan turn completed on its target after it`, async () => {
      const s = await setUpTurnStack(rootDir, (projectPath) => [
        worktreeTarget(rootDir, projectPath, "target", "exec"),
      ]);
      await editTargetRow(s, (row) => {
        row.creatorWorkspaceId = s.owner;
        if (resume === "unarchive") row.archivedAt = "2026-06-19T00:00:00.000Z";
      });
      const targetPath = await existingTarget(s, "target");
      gitIn(targetPath, "commit", "--allow-empty", "-qm", "the exec turn's work");
      for (const [handleId, agentId, endedAt] of [
        ["wst_exec", "exec", "2026-06-19T00:01:00.000Z"],
        ["wst_plan", "plan", "2026-06-19T00:02:00.000Z"],
      ] as const) {
        await new TaskHandleStore(s.config).upsertWorkspaceTurn(
          workspaceTurnRecord(s.owner, "target", handleId, "completed", {
            createdAt: endedAt,
            updatedAt: endedAt,
            finalMessageRef: { messageId: `msg-${handleId}`, agentId },
          })
        );
      }
      // Xum stopped while the exec turn's patch was being made, after the plan turn completed.
      await writePendingOwnerPatch(s, "target");

      await s.taskService.runStartupHousekeeping();
      if (resume === "unarchive") {
        await editTargetRow(s, (row) => {
          row.unarchivedAt = "2026-06-19T00:03:00.000Z";
        });
        await s.taskService.noteWorkspaceUnarchived("target");
      }
      await s.taskService.waitForPatchGeneration("target");

      expect(await ownerPatch(s, "target")).toMatchObject({ status: "ready", totalCommitCount: 1 });
    });
  }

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

  // A sub-agent has had runs of its own before a turn continued it: its patch, in the owner's store
  // under its ID, holds all of their commits, so the turn's handle names it instead.
  test("a turn that continues a sub-agent hands back the note naming it, not the sub-agent's patch", async () => {
    const s = await setUpTurnStack(rootDir, (projectPath) => [
      worktreeTarget(rootDir, projectPath, "child", "exec"),
    ]);
    await s.config.editConfig((cfg) => {
      const child = cfg.projects.get(s.projectPath)?.workspaces.find((ws) => ws.id === "child");
      if (child == null) throw new Error("no child row");
      child.parentWorkspaceId = s.owner;
      return cfg;
    });
    await new TaskHandleStore(s.config).upsertWorkspaceTurn(
      workspaceTurnRecord(s.owner, "child", "wst_continued", "completed", {
        reportMarkdown: "Done",
        finalMessageRef: { messageId: "msg-continued", agentId: "exec" },
      })
    );
    await writePendingOwnerPatch(s, "child");

    const result = await s.taskAwait("wst_continued");
    expect(result?.status).toBe("completed");
    expect(handedBackPatch(result)).toBeUndefined();
    expect(result?.note).toContain('task_id "child"');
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
