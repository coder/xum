import { execFileSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { Ok, type Result } from "@/common/types/result";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  stubStableIds,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";
import {
  createWorkspaceTurnManagerHarness,
  finalizeWorkspaceTurnStreamEndForTest,
  startWorkspaceTurnForTest,
} from "@/node/services/workspaceTurnManager.testHarness";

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
      ["childworkspace", { refreshForContinuation: true, ownerWorkspaceId: parentId }],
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
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
      sendMessage,
    });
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
});
