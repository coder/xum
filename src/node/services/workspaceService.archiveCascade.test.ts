import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as path from "path";
import { createRouterClient } from "@orpc/server";

import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { Err, Ok } from "@/common/types/result";
import { FORCED_ARCHIVE_SUBAGENT_CHANGED_REFUSAL } from "@/node/services/forcedArchiveLoss";
import { orpcContextFromDoubles } from "@/node/orpc/orpcContextDoubles.testHarness";
import { router } from "@/node/orpc/router";
import { withInitUseLease } from "@/node/runtime/runtimeFactory";
import { localBgWorkspaceDir } from "@/node/services/backgroundProcessExecutor";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import type { TaskService } from "@/node/services/taskService";
import {
  createAIServiceMocks,
  createTaskServiceStack,
  createTestConfig,
  createTestProject,
  findWorkspaceInConfig,
  saveWorkspaces,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnManagerInternals,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";
import { workspaceUseLeasesFor, type WorkspaceUseLease } from "@/node/services/workspaceUseLeases";
import { WorkspaceLifecycleHooks } from "@/node/services/workspaceLifecycleHooks";
import {
  createKeptWorktreeArchiveCleanupHook,
  createWorktreeArchiveHook,
} from "@/node/runtime/worktreeLifecycleHooks";
import type { WorktreeArchiveBehavior } from "@/common/config/worktreeArchiveBehavior";
import { WorktreeArchiveSnapshotService } from "@/node/services/worktreeArchiveSnapshotService";

// #4477: archiving a parent archives its sub-agent tree with the parent's worktree archive
// behavior. A keep-mode archive must never delete a checkout, and a busy descendant (in either
// backend) refuses the whole archive.

// Real git worktrees and real snapshot captures: one test takes seconds, and more than bun's 5 s
// default on a loaded host.
setDefaultTimeout(60_000);

const rootId = "root-archive";
const childId = "child-archive";
const grandchildId = "grandchild-archive";

const exists = (p: string) =>
  fsPromises.access(p).then(
    () => true,
    () => false
  );

interface Backend {
  config: Config;
  workspaceService: WorkspaceService;
  taskService: TaskService;
  initStateManager: InitStateManager;
  /** The workspaces that stream; both services read it, and stopping a stream removes its entry. */
  streams: Set<string>;
  /** The workspaces whose stream survives its stop. */
  unstoppable: Set<string>;
}

function createBackend(config: Config, historyService: HistoryService): Backend {
  const streams = new Set<string>();
  const unstoppable = new Set<string>();
  const isStreaming = mock((workspaceId: string) => streams.has(workspaceId));
  const stopStream = mock((workspaceId: string) => {
    if (!unstoppable.has(workspaceId)) streams.delete(workspaceId);
    return Promise.resolve(Ok(undefined));
  });
  const initStateManager = new InitStateManager(config);
  // Metadata is answered from this backend's Config, as AIService does.
  const aiService = createMockAIService({
    isStreaming,
    stopStream,
    getWorkspaceMetadata: mock(async (workspaceId: string) => {
      const metadata = await config.getWorkspaceMetadataById(workspaceId);
      return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
    }),
  });
  const workspaceService = createWorkspaceServiceForTest({
    config,
    historyService,
    aiService,
    initStateManager,
  });
  const { taskService } = createTaskServiceStack(config, {
    historyService,
    aiService: createAIServiceMocks(config, { isStreaming, stopStream }).aiService,
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  // The production after-archive hook: it deletes a managed checkout when the behavior says so.
  const hooks = new WorkspaceLifecycleHooks();
  hooks.registerAfterArchive(
    createWorktreeArchiveHook({ getWorktreeArchiveBehavior: () => "keep" })
  );
  hooks.registerAfterArchive(
    createKeptWorktreeArchiveCleanupHook({
      getWorktreeArchiveBehavior: () => "keep",
      cleanupForArchivedWorkspace: (id, metadata) =>
        workspaceService.cleanupForArchivedWorkspace(id, metadata),
    })
  );
  workspaceService.setWorkspaceLifecycleHooks(hooks);
  workspaceService.setAgentTaskIntegration(
    taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
  );
  return { config, workspaceService, taskService, initStateManager, streams, unstoppable };
}

/** The archive as the user's clients call it, through the API route. */
function archiveAsUser(backend: Backend, workspaceId: string) {
  const context = orpcContextFromDoubles({ workspaceService: backend.workspaceService });
  return createRouterClient(router(), { context }).workspace.archive({ workspaceId });
}

/** Records each workspace as its archive starts, with the workspaces that still stream then. */
function recordArchives(backend: Backend) {
  const archives: Array<{ workspaceId: string; streaming: string[] }> = [];
  const hooks = new WorkspaceLifecycleHooks();
  hooks.registerBeforeArchive(({ workspaceId }) => {
    archives.push({ workspaceId, streaming: [...backend.streams] });
    return Promise.resolve(Ok(undefined));
  });
  backend.workspaceService.setWorkspaceLifecycleHooks(hooks);
  return archives;
}

describe("parent archive cascades over its sub-agent tree across two backends", () => {
  let cleanupFixture: () => Promise<void>;
  let a: Backend;
  let b: Backend;
  const checkouts = new Map<string, string>();
  const leases: WorkspaceUseLease[] = [];

  beforeEach(async () => {
    const fixture = await createTestHistoryService();
    cleanupFixture = fixture.cleanup;
    const projectPath = await createTestProject(fixture.tempDir, "repo");
    const srcBaseDir = path.join(fixture.tempDir, "src");
    // Real git worktrees: the assertions read the disk, not a runtime stub.
    const row = (id: string, extra: Partial<WorkspaceConfigEntry> = {}): WorkspaceConfigEntry => {
      const checkout = path.join(srcBaseDir, "repo", id);
      execFileSync("git", ["worktree", "add", "-q", "-b", id, checkout], { cwd: projectPath });
      checkouts.set(id, checkout);
      return {
        id,
        name: id,
        path: checkout,
        runtimeConfig: { type: "worktree", srcBaseDir },
        ...extra,
      };
    };
    const task = (parentWorkspaceId: string): Partial<WorkspaceConfigEntry> => ({
      parentWorkspaceId,
      agentType: "explore",
      agentId: "explore",
      taskStatus: "reported",
      taskModelString: "openai:gpt-5.2",
    });
    await saveWorkspaces(
      fixture.config,
      projectPath,
      [row(rootId), row(childId, task(rootId)), row(grandchildId, task(childId))],
      testTaskSettings()
    );
    a = createBackend(fixture.config, fixture.historyService);
    const configB = await createTestConfig(fixture.tempDir);
    b = createBackend(configB, new HistoryService(configB));
  });

  afterEach(async () => {
    for (const lease of leases.splice(0)) await lease.release();
    checkouts.clear();
    mock.restore();
    await cleanupFixture();
  });

  const allIds = [rootId, childId, grandchildId];

  async function setArchiveBehavior(behavior: WorktreeArchiveBehavior): Promise<void> {
    await a.config.editConfig((config) => ({ ...config, worktreeArchiveBehavior: behavior }));
  }

  test("a single-workspace archive refuses to archive descendants or discard side chats", async () => {
    const options = { singleWorkspaceOnly: true };
    expect((await a.workspaceService.archive(rootId, undefined, options)).success).toBe(false);
    const side = await b.workspaceService.createSideChat(grandchildId);
    if (!side.success) throw new Error(side.error);
    expect((await a.workspaceService.archive(grandchildId, undefined, options)).success).toBe(
      false
    );
    for (const id of [...allIds, side.data.metadata.id]) {
      const row = findWorkspaceInConfig(b.config, id);
      assert(row);
      expect(row.archivedAt).toBeUndefined();
      expect(row.pendingArchive).toBeUndefined();
    }
  });

  test("cleanup on archive runs once for every kept checkout in a cascade", async () => {
    await a.config.editConfig((config) => {
      for (const project of config.projects.values()) {
        project.trusted = true;
        project.worktreeCleanupMode = "on-archive";
      }
      return { ...config, worktreeArchiveBehavior: "keep" };
    });
    for (const checkout of checkouts.values()) {
      await fsPromises.mkdir(path.join(checkout, ".xum"), { recursive: true });
      await fsPromises.writeFile(
        path.join(checkout, ".xum/cleanup"),
        "#!/bin/sh\necho cleaned >> runs\n",
        { mode: 0o755 }
      );
    }
    expect(await a.workspaceService.archive(rootId)).toEqual(Ok({ kind: "archived" }));
    for (const [id, checkout] of checkouts) {
      expect(findWorkspaceInConfig(b.config, id)?.cleanupStatus).toBe("pending-reinit");
      expect(await fsPromises.readFile(path.join(checkout, "runs"), "utf8")).toBe("cleaned\n");
    }
  });

  test("a keep-mode archive archives the whole tree and never deletes a checkout", async () => {
    await setArchiveBehavior("keep");

    const result = await a.workspaceService.archive(rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
  });

  test.each([null, childId, rootId])(
    "archiving a tree discards only archived owners' side chats (refused owner: %s)",
    async (refusedId) => {
      await setArchiveBehavior("keep");
      const sideChatIds = new Map<string, string>();
      for (const ownerId of allIds) {
        const side = await a.workspaceService.createSideChat(ownerId);
        if (!side.success) throw new Error(side.error);
        sideChatIds.set(ownerId, side.data.metadata.id);
      }
      if (refusedId != null) {
        const hooks = new WorkspaceLifecycleHooks();
        hooks.registerBeforeArchive(({ workspaceId }) =>
          Promise.resolve(workspaceId === refusedId ? Err("archive refused") : Ok(undefined))
        );
        a.workspaceService.setWorkspaceLifecycleHooks(hooks);
      }

      const result = await a.workspaceService.archive(rootId);
      expect(result.success).toBe(refusedId == null);

      // The cascade is deepest-first. A later refusal must still clean up the successful
      // descendants, while keeping the failed/skipped owners' side chats available.
      const archivedIds =
        refusedId === childId
          ? [grandchildId]
          : refusedId === rootId
            ? [childId, grandchildId]
            : allIds;
      for (const ownerId of allIds) {
        const archived = archivedIds.includes(ownerId);
        expect(findWorkspaceInConfig(b.config, ownerId)?.archivedAt != null).toBe(archived);
        expect(await exists(checkouts.get(ownerId)!)).toBe(true);
        const sideId = sideChatIds.get(ownerId)!;
        expect(b.config.findWorkspace(sideId) == null).toBe(archived);
        expect(await exists(path.join(b.config.sessionsDir, sideId))).toBe(!archived);
      }
    }
  );

  test.each(["keep", "delete", "snapshot"] as const)(
    "%s archive recovers from stripped sub-agent records only after review of the entire tree",
    async (behavior) => {
      await setArchiveBehavior(behavior);
      const record = async (id: string) => {
        const dir = localBgWorkspaceDir(id);
        await fsPromises.mkdir(dir, { recursive: true });
        return fsPromises.mkdtemp(path.join(dir, "review-"));
      };
      const stripped = await record(childId);
      const unrelated = await record(grandchildId);
      try {
        // A temp cleaner unlinks the regular files, but leaves the newly modified directory.
        for (const file of ["meta.json", "exit_code", "output.log", "process_group"]) {
          const filePath = path.join(stripped, file);
          await fsPromises.writeFile(filePath, "");
          await fsPromises.unlink(filePath);
        }
        await fsPromises.mkdir(path.join(unrelated, "okhttp3"));
        const refused = await a.workspaceService.archive(rootId);
        if (refused.success) throw new Error("archived without process review");
        expect(refused.backgroundProcesses).toMatchObject([
          { workspaceId: childId, state: "unknown", recordPath: stripped },
          { workspaceId: grandchildId, state: "unknown", recordPath: unrelated },
        ]);
        const partial = await a.workspaceService.archive(rootId, undefined, {
          acknowledgedUnknownProcessRecords: [stripped],
        });
        expect(partial).toMatchObject({
          success: false,
          backgroundProcesses: [{ recordPath: unrelated }],
        });
        for (const id of allIds) {
          expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeUndefined();
          expect(await exists(checkouts.get(id)!)).toBe(true);
        }
        const result = await a.workspaceService.archive(rootId, undefined, {
          acknowledgedUnknownProcessRecords: [stripped, unrelated],
        });
        expect(result).toEqual(Ok({ kind: "archived" }));
        for (const id of allIds) {
          expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
          expect(await exists(checkouts.get(id)!)).toBe(behavior === "keep");
        }
        expect(await fsPromises.readdir(unrelated)).toEqual(["okhttp3"]);
      } finally {
        for (const dir of [stripped, unrelated])
          await fsPromises.rm(dir, { recursive: true, force: true });
      }
    }
  );

  test.each(["keep", "delete"] as const)(
    "a %s archive refuses while the other backend uses a descendant, archiving nothing",
    async (behavior) => {
      await setArchiveBehavior(behavior);
      leases.push(await workspaceUseLeasesFor(b.config).hold(childId, "terminal"));

      const result = await a.workspaceService.archive(rootId);

      expect(result.success).toBe(false);
      expect(result.success ? "" : result.error).toContain(childId);
      expect(result.success ? "" : result.error).toContain("in use by another Xum process");
      for (const id of allIds) {
        expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
        expect(await exists(checkouts.get(id)!)).toBe(true);
      }
    }
  );

  // Damaged config: root, child and grandchild name each other in a parentWorkspaceId cycle. The
  // creator tree reads a creator cycle as top level, so the archive falls back to the workspace
  // alone. None of them is the root's descendant: the walk down stops before the root's own
  // parents, so a cycle whose members all finished neither hangs the backend (main walked it
  // forever) nor refuses for an active descendant that is the root itself (a row without a status).
  test.each([undefined, "reported" as const])(
    "a parentWorkspaceId cycle gets the single-workspace archive's answer (root status: %p)",
    async (rootStatus) => {
      await setArchiveBehavior("keep");
      await a.config.editConfig((config) => {
        const row = [...config.projects.values()][0].workspaces.find((w) => w.id === rootId)!;
        row.parentWorkspaceId = grandchildId;
        row.taskStatus = rootStatus;
        return config;
      });

      expect(await a.workspaceService.preflightArchive(rootId)).toMatchObject({ success: true });
      const result = await a.workspaceService.archive(rootId);

      expect(result).toEqual({ success: true, data: { kind: "archived" } });
      expect(findWorkspaceInConfig(b.config, rootId)?.archivedAt).toBeDefined();
      for (const id of [childId, grandchildId]) {
        expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeUndefined();
      }
    }
  );

  // #4930: the model-facing archive (task_workspace_lifecycle) cascades like the user's archive,
  // keeping its lossy-removal contract: it refuses with the at-risk paths, never with an ack.
  const ownerId = "owner-archive";

  async function modelArchiveRoot(options?: { force?: boolean }) {
    await workspaceTurnManagerInternals(a.taskService).taskHandleStore.upsertWorkspaceTurn(
      workspaceTurnRecord(ownerId, rootId, "wst_root", "completed", { createdWorkspace: true })
    );
    return await workspaceTurnManagerFor(a.taskService).archiveOwnedWorkspaceTurnWorkspace(
      ownerId,
      { workspaceId: rootId },
      options
    );
  }

  test("a model-facing archive archives the parent's inactive sub-agents with it", async () => {
    await setArchiveBehavior("keep");

    const result = await modelArchiveRoot();

    expect(result.success && result.data.status).toBe("archived");
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
  });

  test("a model-facing archive refuses while a sub-agent is active, archiving nothing", async () => {
    await setArchiveBehavior("keep");
    await a.config.editConfig((config) => {
      const row = [...config.projects.values()][0].workspaces.find((w) => w.id === grandchildId)!;
      row.taskStatus = "running";
      return config;
    });

    const result = await modelArchiveRoot();

    expect(result.success && result.data.status).toBe("error");
    expect(result.success ? result.data.error : "").toContain("active descendant sub-agents");
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
  });

  test("a model-facing snapshot archive refuses with a sub-agent's untracked paths, archiving nothing", async () => {
    await setArchiveBehavior("snapshot");
    a.workspaceService.setWorktreeArchiveSnapshotService(
      new WorktreeArchiveSnapshotService(a.config)
    );
    await fsPromises.writeFile(path.join(checkouts.get(grandchildId)!, "notes.txt"), "unsaved\n");

    const result = await modelArchiveRoot();

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.paths).toEqual([`${grandchildId}: notes.txt`]);
    expect(result.data.error).toContain(grandchildId);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
    expect(await exists(path.join(checkouts.get(grandchildId)!, "notes.txt"))).toBe(true);
  });

  test("a model-facing snapshot archive refuses with the parent's own untracked paths before archiving its sub-agents", async () => {
    await setArchiveBehavior("snapshot");
    a.workspaceService.setWorktreeArchiveSnapshotService(
      new WorktreeArchiveSnapshotService(a.config)
    );
    await fsPromises.writeFile(path.join(checkouts.get(rootId)!, "notes.txt"), "unsaved\n");

    const result = await modelArchiveRoot();

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.paths).toEqual(["notes.txt"]);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
  });

  // `force` lets the model-facing archive delete what it otherwise refuses to lose. It lists
  // the files itself under the locks, deletes exactly those and reports them.
  async function enableSnapshotArchive(): Promise<void> {
    await setArchiveBehavior("snapshot");
    a.workspaceService.setWorktreeArchiveSnapshotService(
      new WorktreeArchiveSnapshotService(a.config)
    );
  }

  test("a forced model-facing snapshot archive deletes the parent's and the sub-agent's untracked files and reports them", async () => {
    await enableSnapshotArchive();
    await fsPromises.writeFile(path.join(checkouts.get(rootId)!, "notes.txt"), "unsaved\n");
    await fsPromises.writeFile(path.join(checkouts.get(grandchildId)!, "notes.txt"), "unsaved\n");

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("archived");
    expect(result.data.paths).toEqual(["notes.txt", `${grandchildId}: notes.txt`]);
    expect(result.data.note).toBeDefined();
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
      // The snapshot archive removes the checkout: the reported files are really gone.
      expect(await exists(path.join(checkouts.get(id)!, "notes.txt"))).toBe(false);
    }
  });

  test("a forced model-facing archive does not delete a sub-agent file that appeared after it listed the files", async () => {
    await enableSnapshotArchive();
    const checkout = checkouts.get(grandchildId)!;
    await fsPromises.writeFile(path.join(checkout, "notes.txt"), "unsaved\n");
    // The file lands after the forced archive's last listing, which it makes right before the
    // sink (the target is listed twice per listing, so this is its fourth listing): only the
    // sink's own acknowledgement check can still stop it.
    const preflightArchive = a.workspaceService.preflightArchive.bind(a.workspaceService);
    let targetListings = 0;
    let wroteLateFile = false;
    spyOn(a.workspaceService, "preflightArchive").mockImplementation(async (id, options) => {
      const listed = await preflightArchive(id, options);
      if (id === rootId && (targetListings += 1) === 4) {
        wroteLateFile = true;
        await fsPromises.writeFile(path.join(checkout, "late.txt"), "written after the listing\n");
      }
      return listed;
    });

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.error).toContain(grandchildId);
    // No dialog to retry in: the refusal tells the agent to find out what writes there.
    expect(result.data.error).toContain(FORCED_ARCHIVE_SUBAGENT_CHANGED_REFUSAL);
    expect(wroteLateFile).toBe(true);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
    expect(await exists(path.join(checkout, "late.txt"))).toBe(true);
    expect(await exists(path.join(checkout, "notes.txt"))).toBe(true);
  });

  test("a forced model-facing archive under the delete policy deletes the tree's checkouts and names them, while an unforced one refuses", async () => {
    await setArchiveBehavior("delete");

    const unforced = await modelArchiveRoot();

    assert(unforced.success, "the lifecycle archive returns a result");
    expect(unforced.data.status).toBe("error");
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }

    const forced = await modelArchiveRoot({ force: true });

    assert(forced.success, "the lifecycle archive returns a result");
    expect(forced.data.status).toBe("archived");
    expect(forced.data.note).toContain(checkouts.get(rootId));
    expect(forced.data.note).toContain(childId);
    expect(forced.data.note).toContain(grandchildId);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkouts.get(id)!)).toBe(false);
    }
  });

  test("a forced archive under the delete policy refuses a sub-agent that appeared after it listed the checkouts", async () => {
    await setArchiveBehavior("delete");
    // The grandchild is not part of the tree yet: another backend creates it under the child
    // after the forced archive listed the tree, before the archive fences sub-agent creation.
    await a.config.editConfig((config) => {
      const row = [...config.projects.values()][0].workspaces.find((w) => w.id === grandchildId)!;
      delete row.parentWorkspaceId;
      return config;
    });
    // After the forced archive's last listing (the target's fourth), before the sink fences
    // sub-agent creation: only the sink's allowlist can still stop it.
    const preflightArchive = a.workspaceService.preflightArchive.bind(a.workspaceService);
    let targetListings = 0;
    spyOn(a.workspaceService, "preflightArchive").mockImplementation(async (id, options) => {
      const listed = await preflightArchive(id, options);
      if (id === rootId && (targetListings += 1) === 4) {
        await a.config.editConfig((config) => {
          const row = [...config.projects.values()][0].workspaces.find(
            (w) => w.id === grandchildId
          )!;
          row.parentWorkspaceId = childId;
          return config;
        });
      }
      return listed;
    });

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.error).toContain(grandchildId);
    // Its checkout was never in the forced list, so it is neither archived nor deleted.
    expect(findWorkspaceInConfig(a.config, grandchildId)?.archivedAt).toBeUndefined();
    expect(await exists(checkouts.get(grandchildId)!)).toBe(true);
  });

  // A forced archive cascades over the sub-agents deepest-first, and what it deletes with them
  // cannot be undone. A refusal that is already known must come before anything is archived.
  const forcedPolicies = [
    ["the delete policy", "delete"],
    ["the snapshot policy", "snapshot"],
  ] as const;

  async function setUpForcedPolicy(policy: "delete" | "snapshot"): Promise<void> {
    if (policy === "snapshot") await enableSnapshotArchive();
    else await setArchiveBehavior("delete");
    // The deepest sub-agent holds a file that the snapshot policy cannot keep.
    await fsPromises.writeFile(path.join(checkouts.get(grandchildId)!, "gc-notes.txt"), "x\n");
  }

  async function expectNothingArchivedOrDeleted(): Promise<void> {
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
    expect(await exists(path.join(checkouts.get(grandchildId)!, "gc-notes.txt"))).toBe(true);
  }

  test.each(forcedPolicies)(
    "a forced archive under %s refuses before it archives anything when a middle sub-agent has an external editor or terminal open",
    async (_name, policy) => {
      await setUpForcedPolicy(policy);
      spyOn(a.workspaceService, "hasUntrackableExternalAppOpen").mockImplementation((id) =>
        Promise.resolve(id === childId)
      );

      const result = await modelArchiveRoot({ force: true });

      assert(result.success, "the lifecycle archive returns a result");
      expect(result.data.status).toBe("error");
      expect(result.data.error).toContain(childId);
      expect(result.data.error).toContain("native terminal or external editor");
      await expectNothingArchivedOrDeleted();
    }
  );

  test.each(forcedPolicies)(
    "a forced archive under %s refuses before it archives anything while a sub-agent has a terminal open",
    async (_name, policy) => {
      await setUpForcedPolicy(policy);
      const listLive = a.workspaceService.listLiveWorkspaceActivity.bind(a.workspaceService);
      spyOn(a.workspaceService, "listLiveWorkspaceActivity").mockImplementation((id) => ({
        ...listLive(id),
        terminalSessions: id === childId,
      }));

      const result = await modelArchiveRoot({ force: true });

      assert(result.success, "the lifecycle archive returns a result");
      expect(result.data.status).toBe("error");
      expect(result.data.error).toContain(childId);
      expect(result.data.error).toContain("open terminal sessions");
      await expectNothingArchivedOrDeleted();
    }
  );

  test("a forced archive refuses before it archives anything while a sub-agent runs background bash", async () => {
    await setUpForcedPolicy("delete");
    // Both signals see the process: the refusal still names it once.
    spyOn(a.workspaceService, "hasRunningBackgroundBashProcesses").mockImplementation((id) =>
      Promise.resolve(id === childId)
    );
    const listLive = a.workspaceService.listLiveWorkspaceActivity.bind(a.workspaceService);
    spyOn(a.workspaceService, "listLiveWorkspaceActivity").mockImplementation((id) => ({
      ...listLive(id),
      backgroundBashProcesses: id === childId,
    }));

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.error).toContain("running background bash processes");
    expect(result.data.error?.match(/running background bash processes/g)).toHaveLength(1);
    await expectNothingArchivedOrDeleted();
  });

  test.each(forcedPolicies)(
    "a forced archive under %s refuses before it archives anything while a sub-agent owns an active workflow run",
    async (_name, policy) => {
      await setUpForcedPolicy(policy);
      spyOn(a.taskService, "hasActiveTopLevelWorkflowRunsForWorkspace").mockImplementation((id) =>
        Promise.resolve(id === childId)
      );

      const result = await modelArchiveRoot({ force: true });

      assert(result.success, "the lifecycle archive returns a result");
      expect(result.data.status).toBe("error");
      expect(result.data.error).toContain(childId);
      expect(result.data.error).toContain("workflow run");
      await expectNothingArchivedOrDeleted();
    }
  );

  test("a forced snapshot archive refuses before it archives anything when the target's files changed after the listing", async () => {
    await setUpForcedPolicy("snapshot");
    const rootCheckout = checkouts.get(rootId)!;
    const preflightArchive = a.workspaceService.preflightArchive.bind(a.workspaceService);
    let listings = 0;
    spyOn(a.workspaceService, "preflightArchive").mockImplementation(async (id, options) => {
      const listed = await preflightArchive(id, options);
      // The target's second listing is the forced archive's own: the file lands right after it.
      if (id === rootId && (listings += 1) === 2) {
        await fsPromises.writeFile(path.join(rootCheckout, "late.txt"), "written after\n");
      }
      return listed;
    });

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.paths).toContain("late.txt");
    await expectNothingArchivedOrDeleted();
    expect(await exists(path.join(rootCheckout, "late.txt"))).toBe(true);
  });

  // What no listing can see: the refusal only comes at the sink, after the deeper sub-agents
  // were archived. The failure result must then say what they lost.
  function flipOnNthCall(id: string, call: number, onCall?: () => Promise<void>) {
    let calls = 0;
    spyOn(a.workspaceService, "hasUntrackableExternalAppOpen").mockImplementation(
      async (askedId) => {
        if (askedId !== id) return false;
        calls += 1;
        if (calls === call) await onCall?.();
        return onCall == null && calls >= call;
      }
    );
  }

  test.each(forcedPolicies)(
    "a forced archive under %s whose middle sub-agent refuses at the sink reports what the archived sub-agent lost",
    async (_name, policy) => {
      await setUpForcedPolicy(policy);
      // Calls 1 and 2 are the listing and the second listing: the marker appears after them.
      flipOnNthCall(childId, 3);

      const result = await modelArchiveRoot({ force: true });

      assert(result.success, "the lifecycle archive returns a result");
      expect(result.data.status).toBe("error");
      expect(result.data.error).toContain(childId);
      // The deepest sub-agent was archived first, and lost what the policy deletes.
      expect(findWorkspaceInConfig(a.config, grandchildId)?.archivedAt).toBeDefined();
      expect(await exists(checkouts.get(grandchildId)!)).toBe(false);
      expect(findWorkspaceInConfig(a.config, childId)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(childId)!)).toBe(true);
      expect(result.data.note).toContain(grandchildId);
      if (policy === "delete") expect(result.data.note).toContain(`branch ${grandchildId}`);
      else expect(result.data.note).toContain(`${grandchildId}: gc-notes.txt`);
      expect(result.data.note).not.toMatch(/\bchild-archive\b/);
    }
  );

  test("a forced snapshot archive whose target's files change during the cascade reports what the archived sub-agent lost", async () => {
    await setUpForcedPolicy("snapshot");
    const rootCheckout = checkouts.get(rootId)!;
    // Call 1 is the lifecycle manager's early check. Call 2 is the sink's, after the sub-agents.
    flipOnNthCall(rootId, 2, () =>
      fsPromises.writeFile(path.join(rootCheckout, "late.txt"), "written during the cascade\n")
    );

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.paths).toContain("late.txt");
    expect(findWorkspaceInConfig(a.config, grandchildId)?.archivedAt).toBeDefined();
    expect(await exists(path.join(checkouts.get(grandchildId)!, "gc-notes.txt"))).toBe(false);
    expect(result.data.note).toContain(`${grandchildId}: gc-notes.txt`);
    expect(findWorkspaceInConfig(a.config, rootId)?.archivedAt).toBeUndefined();
    expect(await exists(path.join(rootCheckout, "late.txt"))).toBe(true);
  });

  test("a forced archive under the delete policy still refuses while an external editor or native terminal is open on a sub-agent", async () => {
    await setArchiveBehavior("delete");
    spyOn(a.workspaceService, "hasUntrackableExternalAppOpen").mockImplementation((id) =>
      Promise.resolve(id === grandchildId)
    );

    const result = await modelArchiveRoot({ force: true });

    assert(result.success, "the lifecycle archive returns a result");
    expect(result.data.status).toBe("error");
    expect(result.data.error).toContain("native terminal or external editor");
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(await exists(checkouts.get(id)!)).toBe(true);
    }
  });

  test("the sink refuses a delete-policy archive that a forcing caller allowed while an external app is open", async () => {
    await setArchiveBehavior("delete");
    spyOn(a.workspaceService, "hasUntrackableExternalAppOpen").mockResolvedValue(true);

    // The caller's own early check is bypassed here: only the sink's recheck stands.
    const result = await a.workspaceService.archiveWhileTaskTreeLocked(grandchildId, undefined, {
      forbidWorktreeCheckoutDeletion: false,
      refuseLiveUserActivity: true,
      worktreeArchiveBehaviorOverride: "delete",
    });

    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toContain("native terminal or external editor");
    expect(findWorkspaceInConfig(a.config, grandchildId)?.archivedAt).toBeUndefined();
    expect(await exists(checkouts.get(grandchildId)!)).toBe(true);
  });

  test("the cascade preflight does not list a sub-agent whose checkout the delete policy leaves alone", async () => {
    await a.config.editConfig((config) => {
      const row = [...config.projects.values()][0].workspaces.find((w) => w.id === childId)!;
      // Not a managed worktree: the worktree archive hook skips it.
      row.runtimeConfig = { type: "local" };
      return config;
    });

    const allowed = await a.workspaceService.preflightArchiveCascade(rootId, "delete", {
      forced: true,
    });

    assert(allowed.success, "an allowed cascade preflight lists the checkouts");
    expect(allowed.data.deletedCheckouts?.map((subagent) => subagent.workspaceId)).toEqual([
      grandchildId,
    ]);
  });

  test("the cascade preflight lists the sub-agent checkouts the delete policy would delete only for a caller that allows it", async () => {
    const refused = await a.workspaceService.preflightArchiveCascade(rootId, "delete");
    const allowed = await a.workspaceService.preflightArchiveCascade(rootId, "delete", {
      forced: true,
    });

    expect(refused.success).toBe(false);
    assert(allowed.success, "an allowed cascade preflight lists the checkouts");
    expect(allowed.data.deletedCheckouts?.map((subagent) => subagent.workspaceId).sort()).toEqual(
      [childId, grandchildId].sort()
    );
  });

  // The user's archive confirms a sub-agent's lossy files in the parent's dialog instead of
  // refusing with no way forward.
  test("a user snapshot archive confirms a sub-agent's untracked files, then archives the tree", async () => {
    await setArchiveBehavior("snapshot");
    a.workspaceService.setWorktreeArchiveSnapshotService(
      new WorktreeArchiveSnapshotService(a.config)
    );
    const notes = path.join(checkouts.get(grandchildId)!, "notes.txt");
    await fsPromises.writeFile(notes, "unsaved\n");

    const preflight = await a.workspaceService.preflightArchiveWithSubagents(rootId);
    assert(preflight.success, "the preflight returns a result");
    assert(
      preflight.data.kind === "confirm-lossy-untracked-files",
      "the preflight asks to confirm"
    );
    expect(preflight.data.paths).toEqual([]);
    expect(
      preflight.data.subagents?.map((subagent) => [subagent.workspaceId, subagent.paths])
    ).toEqual([[grandchildId, ["notes.txt"]]]);

    const unconfirmed = await a.workspaceService.archive(rootId);
    expect(unconfirmed.success).toBe(false);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }

    const result = await a.workspaceService.archive(rootId, preflight.data.paths, {
      acknowledgedSubagentUntrackedPaths: { [grandchildId]: ["notes.txt"] },
    });

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
    }
  });

  test("a user snapshot archive refuses a sub-agent file created after the confirmation", async () => {
    await setArchiveBehavior("snapshot");
    a.workspaceService.setWorktreeArchiveSnapshotService(
      new WorktreeArchiveSnapshotService(a.config)
    );
    await fsPromises.writeFile(path.join(checkouts.get(grandchildId)!, "notes.txt"), "unsaved\n");
    await fsPromises.writeFile(path.join(checkouts.get(grandchildId)!, "later.txt"), "new\n");

    const result = await a.workspaceService.archive(rootId, [], {
      acknowledgedSubagentUntrackedPaths: { [grandchildId]: ["notes.txt"] },
    });

    assert(!result.success, "the archive refuses the file created after the confirmation");
    // The dialog's retry lists the file again: only the user's archive says so.
    expect(result.error).toContain("archive again to review them");
    expect(result.error).not.toContain(FORCED_ARCHIVE_SUBAGENT_CHANGED_REFUSAL);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
    expect(await exists(path.join(checkouts.get(grandchildId)!, "later.txt"))).toBe(true);
  });

  async function setRunning(ids: readonly string[]): Promise<void> {
    await a.config.editConfig((config) => {
      for (const row of [...config.projects.values()][0].workspaces) {
        if (row.id != null && ids.includes(row.id)) row.taskStatus = "running";
      }
      return { ...config, worktreeArchiveBehavior: "keep" };
    });
    for (const id of ids) a.streams.add(id);
  }

  test("a user archive stops the running sub-agents, then archives the tree deepest first", async () => {
    await setRunning([childId, grandchildId]);
    const archives = recordArchives(a);

    const result = await archiveAsUser(a, rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect(archives).toEqual([
      { workspaceId: grandchildId, streaming: [] },
      { workspaceId: childId, streaming: [] },
      { workspaceId: rootId, streaming: [] },
    ]);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
    }
    for (const id of [childId, grandchildId]) {
      expect(findWorkspaceInConfig(b.config, id)?.taskStatus).toBe("interrupted");
    }
  });

  test("an archive nobody asked to stop sub-agents refuses and leaves a running one alone", async () => {
    await setRunning([grandchildId]);

    const result = await a.workspaceService.archive(rootId);

    expect(result.success ? "" : result.error).toContain("active descendant sub-agents");
    expect([...a.streams]).toEqual([grandchildId]);
    expect(findWorkspaceInConfig(a.config, grandchildId)?.taskStatus).toBe("running");
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
  });

  // The gate can refuse for reasons no preflight sees. Whoever is refused, or cancels the process
  // review that follows, must not have lost the running work already.
  test.each(["an old process record", "another backend's terminal"] as const)(
    "a user archive that %s refuses leaves the running sub-agents alone",
    async (blocker) => {
      await setRunning([childId, grandchildId]);
      const recordDir = localBgWorkspaceDir(childId);
      if (blocker === "an old process record") {
        await fsPromises.mkdir(recordDir, { recursive: true });
        await fsPromises.mkdtemp(path.join(recordDir, "review-"));
      } else {
        leases.push(await workspaceUseLeasesFor(b.config).hold(childId, "terminal"));
      }

      try {
        const result = await archiveAsUser(a, rootId);

        expect(result.success).toBe(false);
        expect([...a.streams]).toEqual([childId, grandchildId]);
        for (const id of [childId, grandchildId]) {
          expect(findWorkspaceInConfig(a.config, id)?.taskStatus).toBe("running");
          expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
        }
      } finally {
        await fsPromises.rm(recordDir, { recursive: true, force: true });
      }
    }
  );

  // Its own turn waits on the sub-agents: left running, it would read their stop and work on.
  test("a user archive stops the workspace's own turn before it archives a sub-agent", async () => {
    await setRunning([childId]);
    a.streams.add(rootId);
    const archives = recordArchives(a);

    const result = await archiveAsUser(a, rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect(archives[0]).toEqual({ workspaceId: grandchildId, streaming: [] });
  });

  test("a user archive still stops the sub-agents when the workspace's own Stop fails", async () => {
    await setRunning([childId]);
    a.streams.add(rootId);
    spyOn(a.workspaceService, "interruptStream").mockResolvedValueOnce(Err("stop failed"));

    const result = await archiveAsUser(a, rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect(findWorkspaceInConfig(b.config, childId)?.taskStatus).toBe("interrupted");
  });

  // Stopping a step agent fails its step, and the run would go on in an archived workspace.
  test("a user archive refuses while a workflow run is active, stopping nothing", async () => {
    await setRunning([grandchildId]);
    spyOn(a.taskService, "hasActiveTopLevelWorkflowRunsForWorkspace").mockImplementation((id) =>
      Promise.resolve(id === childId)
    );

    for (const result of [
      await a.workspaceService.preflightArchiveWithSubagents(rootId),
      await archiveAsUser(a, rootId),
    ]) {
      expect(result.success ? "" : result.error).toContain("workflow run");
    }
    expect([...a.streams]).toEqual([grandchildId]);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
  });

  test("a workflow run that starts a step agent while the archive takes its gate refuses it", async () => {
    spyOn(a.taskService, "hasActiveTopLevelWorkflowRunsForWorkspace").mockImplementation((id) =>
      Promise.resolve(id === childId && a.streams.has(grandchildId))
    );
    const useLeases = workspaceUseLeasesFor(a.config);
    const acquireGate = useLeases.acquireMutationGate.bind(useLeases);
    spyOn(useLeases, "acquireMutationGate").mockImplementation(async (...args) => {
      await setRunning([grandchildId]);
      return await acquireGate(...args);
    });

    const result = await archiveAsUser(a, rootId);

    expect(result.success).toBe(false);
    expect([...a.streams]).toEqual([grandchildId]);
    expect(findWorkspaceInConfig(a.config, grandchildId)?.taskStatus).toBe("running");
  });

  test("no workflow can start anywhere in the tree while a user archive stops it", async () => {
    await setRunning([childId]);
    const canStart = () =>
      allIds.filter((id) => a.workspaceService.getWorkflowArchiveRefusal(id) == null);
    const stopTree = a.taskService.terminateAllDescendantAgentTasks.bind(a.taskService);
    const duringStop: string[][] = [];
    spyOn(a.taskService, "terminateAllDescendantAgentTasks").mockImplementation((...args) => {
      duringStop.push(canStart());
      return stopTree(...args);
    });
    a.unstoppable.add(childId);

    expect((await archiveAsUser(a, rootId)).success).toBe(false);

    expect(duringStop).toEqual([[]]);
    // The refused archive lets them start again.
    expect(canStart()).toEqual(allIds);
  });

  // The stop frees a slot. The queued sub-agent that takes it can prepare its checkout for minutes.
  test.each([
    ["an idle", []],
    ["a streaming", [rootId]],
  ] as const)(
    "a user archive of %s workspace does not wait for a queued sub-agent's launch",
    async (_kind, streaming) => {
      await setRunning([childId]);
      for (const id of streaming) a.streams.add(id);
      const launch = Promise.withResolvers<void>();
      spyOn(a.taskService, "maybeStartQueuedTasks").mockReturnValue(launch.promise);

      const result = await archiveAsUser(a, rootId);
      launch.resolve();

      expect(result).toEqual({ success: true, data: { kind: "archived" } });
    }
  );

  test("a user archive refuses when a sub-agent does not stop, archiving nothing", async () => {
    await setRunning([childId, grandchildId]);
    a.unstoppable.add(childId);

    const result = await archiveAsUser(a, rootId);

    expect(result.success ? "" : result.error).toContain(`did not stop in time: ${childId}`);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
      expect(findWorkspaceInConfig(a.config, id)?.pendingArchive).toBeUndefined();
    }
    // The idle workspace itself was not stopped: a later report still wakes it.
    expect(findWorkspaceInConfig(a.config, rootId)?.hardStoppedAt).toBeUndefined();
  });

  test("a user archive ends a sub-agent's init instead of refusing on it", async () => {
    await setArchiveBehavior("keep");
    const abort = new AbortController();
    a.initStateManager.startInit(childId, checkouts.get(childId)!);
    // As a task launch registers it: the init holds its use lease until its process exits.
    const holding = Promise.withResolvers<void>();
    const settled = withInitUseLease(workspaceUseLeasesFor(a.config), childId, () => {
      holding.resolve();
      return new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true })
      );
    });
    a.workspaceService.registerExternalBackgroundInit(childId, abort, settled);
    await holding.promise;

    const result = await archiveAsUser(a, rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect(abort.signal.aborted).toBe(true);
  });

  test.each(["keep", "delete", "snapshot"] as const)(
    "the user's %s preflight names the running sub-agents, and the model-facing ones refuse",
    async (behavior) => {
      await setRunning([grandchildId]);
      await setArchiveBehavior(behavior);
      a.workspaceService.setWorktreeArchiveSnapshotService(
        new WorktreeArchiveSnapshotService(a.config)
      );
      await fsPromises.writeFile(path.join(checkouts.get(childId)!, "notes.txt"), "unsaved\n");

      const preflight = await a.workspaceService.preflightArchiveWithSubagents(rootId);

      const runningSubagents = [{ workspaceId: grandchildId, title: grandchildId }];
      expect(preflight).toEqual(
        Ok(
          behavior === "snapshot"
            ? {
                kind: "confirm-lossy-untracked-files",
                paths: [],
                subagents: [{ workspaceId: childId, title: childId, paths: ["notes.txt"] }],
                runningSubagents,
              }
            : { kind: "ready", runningSubagents }
        )
      );
      expect((await a.workspaceService.preflightArchive(rootId)).success).toBe(false);
      expect((await a.workspaceService.preflightArchiveCascade(rootId, behavior)).success).toBe(
        false
      );
    }
  );

  test("a delete-mode archive of an idle tree archives every row and deletes every checkout", async () => {
    await setArchiveBehavior("delete");

    const result = await a.workspaceService.archive(rootId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    for (const id of allIds) {
      expect(findWorkspaceInConfig(b.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkouts.get(id)!)).toBe(false);
    }
  });
});

describe("archiving a creator cascades over the workspaces its tasks created", () => {
  const creatorId = "creator-archive";
  const createdId = "created-archive";
  const createdChildId = "created-child-archive";
  const otherId = "other-archive";
  let cleanupFixture: () => Promise<void>;
  let backend: Backend;
  const checkoutsById = new Map<string, string>();

  beforeEach(async () => {
    const fixture = await createTestHistoryService();
    cleanupFixture = fixture.cleanup;
    const projectPath = await createTestProject(fixture.tempDir, "repo");
    const srcBaseDir = path.join(fixture.tempDir, "src");
    const row = (id: string, extra: Partial<WorkspaceConfigEntry> = {}): WorkspaceConfigEntry => {
      const checkout = path.join(srcBaseDir, "repo", id);
      execFileSync("git", ["worktree", "add", "-q", "-b", id, checkout], { cwd: projectPath });
      checkoutsById.set(id, checkout);
      return {
        id,
        name: id,
        path: checkout,
        runtimeConfig: { type: "worktree", srcBaseDir },
        ...extra,
      };
    };
    await saveWorkspaces(
      fixture.config,
      projectPath,
      [
        row(creatorId),
        // A task(kind: "workspace") target names its creator without a parent.
        row(createdId, { creatorWorkspaceId: creatorId }),
        row(createdChildId, {
          parentWorkspaceId: createdId,
          creatorWorkspaceId: createdId,
          agentType: "explore",
          agentId: "explore",
          taskStatus: "reported",
          taskModelString: "openai:gpt-5.2",
        }),
        row(otherId),
      ],
      testTaskSettings()
    );
    backend = createBackend(fixture.config, fixture.historyService);
  });

  afterEach(async () => {
    checkoutsById.clear();
    mock.restore();
    await cleanupFixture();
  });

  test("a keep-mode archive archives the created workspace and its sub-agent, nothing else", async () => {
    await backend.config.editConfig((config) => ({ ...config, worktreeArchiveBehavior: "keep" }));

    const result = await backend.workspaceService.archive(creatorId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    for (const id of [creatorId, createdId, createdChildId]) {
      expect(findWorkspaceInConfig(backend.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkoutsById.get(id)!)).toBe(true);
    }
    expect(findWorkspaceInConfig(backend.config, otherId)?.archivedAt).toBeUndefined();
    // Only a removal moves a creator link; an archive keeps it, so unarchiving restores the tree.
    expect(findWorkspaceInConfig(backend.config, createdId)?.creatorWorkspaceId).toBe(creatorId);
    expect(findWorkspaceInConfig(backend.config, createdChildId)?.creatorWorkspaceId).toBe(
      createdId
    );
  });

  // A created workspace has no task state: its delegated turn's mirrored execution status is what
  // keeps it active, and an active descendant refuses the whole cascade.
  test.each(["queued", "starting", "running"] as const)(
    "an archive refuses while a created workspace's delegated turn is %s, archiving nothing",
    async (taskExecutionStatus) => {
      await backend.config.editConfig((config) => {
        for (const project of config.projects.values()) {
          for (const row of project.workspaces) {
            if (row.id === createdId) row.taskExecutionStatus = taskExecutionStatus;
          }
        }
        return { ...config, worktreeArchiveBehavior: "keep" };
      });

      const result = await backend.workspaceService.archive(creatorId);

      expect(result.success ? "" : result.error).toContain("active descendant sub-agents");
      for (const id of [creatorId, createdId, createdChildId]) {
        expect(findWorkspaceInConfig(backend.config, id)?.archivedAt).toBeUndefined();
      }
    }
  );

  // The turn's end normally removes a disposable workspace. That removal would wait for the
  // task-tree lock this archive holds, then delete the workspace right after it was archived.
  test("a user archive keeps a created workspace whose disposable turn it stops", async () => {
    const { taskHandleStore } = workspaceTurnManagerInternals(backend.taskService);
    await taskHandleStore.upsertWorkspaceTurn(
      workspaceTurnRecord(creatorId, createdId, "wst_disposable", "running", {
        createdWorkspace: true,
        disposableWorkspace: true,
      })
    );
    backend.streams.add(createdId);

    const result = await archiveAsUser(backend, creatorId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect((await taskHandleStore.getWorkspaceTurn(creatorId, "wst_disposable"))?.status).toBe(
      "interrupted"
    );
    // A removal queued behind the archive's lock would run before this one gets it.
    await backend.taskService.withTaskTreeLifecycleLock(creatorId, () => Promise.resolve());
    for (const id of [creatorId, createdId, createdChildId]) {
      expect(findWorkspaceInConfig(backend.config, id)?.archivedAt).toBeDefined();
      expect(await exists(checkoutsById.get(id)!)).toBe(true);
    }
  });

  test("a disposable workspace whose turn a refused archive stopped is removed", async () => {
    const { taskHandleStore } = workspaceTurnManagerInternals(backend.taskService);
    await taskHandleStore.upsertWorkspaceTurn(
      workspaceTurnRecord(creatorId, createdId, "wst_disposable", "running", {
        createdWorkspace: true,
        disposableWorkspace: true,
      })
    );
    await backend.config.editConfig((config) => {
      const project = [...config.projects.values()][0];
      project.workspaces = project.workspaces.filter((row) => row.id !== createdChildId);
      project.workspaces.find((row) => row.id === otherId)!.creatorWorkspaceId = creatorId;
      return config;
    });
    backend.streams.add(createdId);
    backend.streams.add(otherId);
    backend.unstoppable.add(otherId);

    const result = await archiveAsUser(backend, creatorId);

    expect(result.success).toBe(false);
    // The removal waited for the archive's lock, so it runs before this one gets it.
    await backend.taskService.withTaskTreeLifecycleLock(creatorId, () => Promise.resolve());
    expect(findWorkspaceInConfig(backend.config, createdId)).toBeUndefined();
    expect(findWorkspaceInConfig(backend.config, creatorId)).toBeDefined();
  });

  test("a user archive stops a turn the user started in a created workspace", async () => {
    // No turn record names this stream, so the tree stop alone leaves it running.
    backend.streams.add(createdId);
    const archives = recordArchives(backend);

    const result = await archiveAsUser(backend, creatorId);

    expect(result).toEqual({ success: true, data: { kind: "archived" } });
    expect(archives).toEqual([
      { workspaceId: createdChildId, streaming: [] },
      { workspaceId: createdId, streaming: [] },
      { workspaceId: creatorId, streaming: [] },
    ]);
  });
});
