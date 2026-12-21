import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as path from "path";

import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { Err, Ok } from "@/common/types/result";
import { localBgWorkspaceDir } from "@/node/services/backgroundProcessExecutor";
import { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import {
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
}

function createBackend(config: Config, historyService: HistoryService): Backend {
  // Metadata is answered from this backend's Config, as AIService does.
  const aiService = createMockAIService({
    getWorkspaceMetadata: mock(async (workspaceId: string) => {
      const metadata = await config.getWorkspaceMetadataById(workspaceId);
      return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
    }),
  });
  const workspaceService = createWorkspaceServiceForTest({ config, historyService, aiService });
  const { taskService } = createTaskServiceStack(config, {
    historyService,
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
  return { config, workspaceService, taskService };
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

  async function modelArchiveRoot() {
    await workspaceTurnManagerInternals(a.taskService).taskHandleStore.upsertWorkspaceTurn(
      workspaceTurnRecord(ownerId, rootId, "wst_root", "completed", { createdWorkspace: true })
    );
    return await workspaceTurnManagerFor(a.taskService).archiveOwnedWorkspaceTurnWorkspace(
      ownerId,
      { workspaceId: rootId }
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

    expect(result.success).toBe(false);
    for (const id of allIds) {
      expect(findWorkspaceInConfig(a.config, id)?.archivedAt).toBeUndefined();
    }
    expect(await exists(path.join(checkouts.get(grandchildId)!, "later.txt"))).toBe(true);
  });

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
});
