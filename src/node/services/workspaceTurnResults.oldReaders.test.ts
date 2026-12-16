/**
 * A session folder that a workspace turn's results wrote (unification PR 6) loads through every
 * reader of those stores and rows: an owner O's patch entry for its turn's target W, and W's root
 * row with taskBaseCommitSha. The fixture uses only APIs a build before PR 6 has, so this file also
 * runs against that build (the old reader) unchanged.
 */
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { Config } from "@/node/config";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import {
  getSubagentGitPatchMboxPath,
  readSubagentGitPatchArtifact,
  readSubagentGitPatchArtifactsFile,
  upsertSubagentGitPatchArtifact,
} from "@/node/services/subagentGitPatchArtifacts";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { createTaskServiceHarness } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  saveWorkspaces,
} from "@/node/services/taskService.testHarness";
import { createWorkspaceServiceHarness } from "@/node/services/workspaceService.testHarness";

const GRANDPARENT = "grandparent01";
const OWNER = "owner0000001";
const TARGET = "turntarget01";
const HANDLE = "wst_turn01";
const BASE_SHA = "a".repeat(40);
const REPORTED_AT_MS = 1_700_000_000_000;

const sessionDir = (config: Config, workspaceId: string) =>
  path.join(config.sessionsDir, workspaceId);

/** What PR 6 writes for a completed turn HANDLE of OWNER on the TARGET it created. */
async function writeTurnResults(config: Config, projectPath: string): Promise<void> {
  await saveWorkspaces(config, projectPath, [
    { path: projectPath, id: GRANDPARENT, name: GRANDPARENT },
    {
      path: projectPath,
      id: OWNER,
      name: OWNER,
      parentWorkspaceId: GRANDPARENT,
    },
    {
      path: path.join(projectPath, "target"),
      id: TARGET,
      name: TARGET,
      taskBaseCommitSha: BASE_SHA,
    },
  ]);
  const ownerDir = sessionDir(config, OWNER);
  const mboxPath = getSubagentGitPatchMboxPath(ownerDir, TARGET, "repo");
  await fsPromises.mkdir(path.dirname(mboxPath), { recursive: true });
  await fsPromises.writeFile(mboxPath, "From 0000 Mon Sep 17 00:00:00 2001\n");
  await upsertSubagentGitPatchArtifact({
    locks: nodeSessionLocks,
    workspaceId: OWNER,
    workspaceSessionDir: ownerDir,
    childTaskId: TARGET,
    updater: () => ({
      childTaskId: TARGET,
      parentWorkspaceId: OWNER,
      createdAtMs: REPORTED_AT_MS,
      updatedAtMs: REPORTED_AT_MS,
      status: "ready",
      projectArtifacts: [
        {
          projectPath,
          projectName: "repo",
          storageKey: "repo",
          status: "ready",
          baseCommitSha: BASE_SHA,
          headCommitSha: "b".repeat(40),
          commitCount: 1,
          mboxPath,
        },
      ],
      readyProjectCount: 1,
      failedProjectCount: 0,
      skippedProjectCount: 0,
      totalCommitCount: 1,
    }),
  });
  await new TaskHandleStore(config).upsertWorkspaceTurn({
    kind: "workspace_turn",
    handleId: HANDLE,
    ownerWorkspaceId: OWNER,
    workspaceId: TARGET,
    turnId: "turn-oldreader",
    status: "completed",
    createdAt: new Date(REPORTED_AT_MS - 1_000).toISOString(),
    updatedAt: new Date(REPORTED_AT_MS).toISOString(),
    createdWorkspace: true,
    disposableWorkspace: true,
    title: "Summarize",
    reportMarkdown: "Summarized",
  });
}

describe("old readers of a workspace turn's results", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setUp() {
    const harness = await createWorkspaceServiceHarness();
    cleanups.push(async () => {
      await harness[Symbol.asyncDispose]();
    });
    const projectPath = path.join(path.dirname(harness.config.rootDir), "repo");
    await fsPromises.mkdir(projectPath, { recursive: true });
    cleanups.push(() => fsPromises.rm(projectPath, { recursive: true, force: true }));
    await writeTurnResults(harness.config, projectPath);
    return { ...harness, projectPath };
  }

  test("Config load keeps the target's root row and its patch base", async () => {
    const { config } = await setUp();
    const reloaded = new Config(config.rootDir);

    for (const source of [config, reloaded]) {
      expect(findWorkspaceInConfig(source, TARGET)?.taskBaseCommitSha).toBe(BASE_SHA);
      expect(findWorkspaceInConfig(source, TARGET)?.parentWorkspaceId).toBeUndefined();
    }
  });

  test("the store readers return the target's patch as written", async () => {
    const { config } = await setUp();
    const ownerDir = sessionDir(config, OWNER);

    const patches = await readSubagentGitPatchArtifactsFile(ownerDir);
    expect(Object.keys(patches.artifactsByChildTaskId)).toEqual([TARGET]);
    expect(await readSubagentGitPatchArtifact(ownerDir, TARGET)).toMatchObject({
      childTaskId: TARGET,
      parentWorkspaceId: OWNER,
      status: "ready",
    });
    expect(await new TaskHandleStore(config).getWorkspaceTurn(OWNER, HANDLE)).toMatchObject({
      status: "completed",
      workspaceId: TARGET,
    });
  });

  test("TaskService's readers: startup housekeeping and the descendant checks", async () => {
    const { config } = await setUp();
    const ownerDir = sessionDir(config, OWNER);
    const patchesBefore = await readSubagentGitPatchArtifactsFile(ownerDir);
    const { taskService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: createWorkspaceServiceMocks().workspaceService,
    });

    // Patch recovery walks tasks with a parent: the target has none, so its entry stays as is.
    await taskService.runStartupHousekeeping();
    expect(await readSubagentGitPatchArtifactsFile(ownerDir)).toEqual(patchesBefore);

    // The target is no one's descendant: it has no parent.
    expect(await taskService.filterDescendantAgentTaskIds(OWNER, [HANDLE, TARGET])).toEqual([]);
    expect(await taskService.isDescendantAgentTask(OWNER, TARGET)).toBe(false);
  });

  test("removing the owner rolls the target's patch into its parent", async () => {
    const { config, service } = await setUp();
    const createRuntimeSpy = spyOn(runtimeFactory, "createRuntime").mockReturnValue({
      deleteWorkspace: () => Promise.resolve({ success: true as const, deletedPath: "" }),
    } as unknown as ReturnType<typeof runtimeFactory.createRuntime>);
    cleanups.push(() => Promise.resolve(createRuntimeSpy.mockRestore()));

    expect((await service.remove(OWNER)).success).toBe(true);
    const grandparentDir = sessionDir(config, GRANDPARENT);
    const rolledPatch = await readSubagentGitPatchArtifact(grandparentDir, TARGET);
    expect(rolledPatch).toMatchObject({ childTaskId: TARGET, parentWorkspaceId: GRANDPARENT });
    const rolledMbox = rolledPatch?.projectArtifacts[0]?.mboxPath;
    expect(rolledMbox).toBe(getSubagentGitPatchMboxPath(grandparentDir, TARGET, "repo"));
    expect(await fsPromises.readFile(rolledMbox ?? "", "utf8")).toContain("From 0000");
  });
});
