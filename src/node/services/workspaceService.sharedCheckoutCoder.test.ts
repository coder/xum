import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as path from "node:path";

import type { CoderWorkspaceArchiveBehavior } from "@/common/config/coderArchiveBehavior";
import { Ok } from "@/common/types/result";
import type { RuntimeConfig } from "@/common/types/runtime";
import type { Workspace as WorkspaceConfigEntry } from "@/node/config";
import {
  createCoderArchiveHook,
  createCoderUnarchiveHook,
} from "@/node/runtime/coderLifecycleHooks";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import { createWorktreeArchiveHook } from "@/node/runtime/worktreeLifecycleHooks";
import type { CoderService, WorkspaceStatusResult } from "@/node/services/coderService";
import { createTaskServiceStack, saveWorkspaces } from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { WorkspaceLifecycleHooks } from "@/node/services/workspaceLifecycleHooks";
import * as runtimeHelpers from "@/node/utils/runtime/helpers";
import type { WorkspaceService } from "./workspaceService";
import {
  createWorkspaceServiceHarness,
  withTempMuxRoot,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

// A sub-agent spawned with isolation "none" runs in its parent's checkout, so on a Coder parent it
// runs on the parent's Coder workspace. Archiving, unarchiving or removing that sub-agent must
// never stop, start or delete the box: it belongs to the parent. Older builds persisted the
// parent's runtime config on the child unchanged (existingWorkspace not set), so these rows start
// from that legacy shape.

const parentId = "aaaaaaaa01";
const childId = "aaaaaaaa02";
const coderWorkspaceName = "xum-parent";
const parentRuntimeConfig: RuntimeConfig = {
  type: "ssh",
  host: "coder://",
  srcBaseDir: "~/xum",
  coder: { workspaceName: coderWorkspaceName, existingWorkspace: false },
};

/** A CoderService whose remote calls are recorded as `<verb>:<coder workspace name>`. */
function createRecordingCoderService(status: () => WorkspaceStatusResult) {
  const calls: string[] = [];
  const record = (verb: string, name: string) => calls.push(`${verb}:${name}`);
  const coderService = {
    getWorkspaceStatus: mock((name: string) => {
      record("status", name);
      return Promise.resolve(status());
    }),
    stopWorkspace: mock((name: string) => {
      record("stop", name);
      return Promise.resolve(Ok(undefined));
    }),
    startWorkspace: mock((name: string) => {
      record("start", name);
      return Promise.resolve(Ok(undefined));
    }),
    deleteWorkspace: mock((name: string) => {
      record("delete", name);
      return Promise.resolve();
    }),
    deleteWorkspaceEventually: mock((name: string) => {
      record("delete", name);
      return Promise.resolve(Ok(undefined));
    }),
  } as unknown as CoderService;
  /** The calls that change the box: everything but status reads. */
  const mutations = () => calls.filter((call) => !call.startsWith("status:"));
  return { coderService, mutations };
}

describe("a shared-checkout sub-agent never manages its Coder parent's workspace", () => {
  let harness: WorkspaceServiceHarness;
  let service: WorkspaceService;
  let projectPath: string;
  let boxStatus: WorkspaceStatusResult;
  let coder: ReturnType<typeof createRecordingCoderService>;
  let archiveBehavior: CoderWorkspaceArchiveBehavior;
  let exec: ReturnType<typeof spyOn<typeof runtimeHelpers, "execBuffered">>;

  const parentRow = (extra: Partial<WorkspaceConfigEntry> = {}): WorkspaceConfigEntry => ({
    id: parentId,
    name: "parent",
    path: "~/xum/project/parent",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeConfig: parentRuntimeConfig,
    remotePlanMigrated: true,
    ...extra,
  });
  // The row an older build wrote: the parent's runtime config, copied unchanged.
  const legacySharedChildRow = (
    extra: Partial<WorkspaceConfigEntry> = {}
  ): WorkspaceConfigEntry => ({
    id: childId,
    name: "agent_explore_aaaaaaaa02",
    path: "~/xum/project/parent",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeConfig: parentRuntimeConfig,
    remotePlanMigrated: true,
    parentWorkspaceId: parentId,
    agentId: "explore",
    agentType: "explore",
    taskIsolation: "none",
    taskStatus: "reported",
    taskTrunkBranch: "parent",
    ...extra,
  });

  const saveRows = (rows: WorkspaceConfigEntry[]) =>
    saveWorkspaces(harness.config, projectPath, rows, {
      coderWorkspaceArchiveBehavior: archiveBehavior,
    });

  const readRow = (id: string) =>
    harness.config
      .loadConfigOrDefault()
      .projects.get(projectPath)
      ?.workspaces.find((row) => row.id === id);

  beforeEach(async () => {
    harness = await createWorkspaceServiceHarness();
    service = harness.service;
    projectPath = path.join(harness.rootDir, "project");
    boxStatus = { kind: "ok", status: "running" };
    archiveBehavior = "stop";
    coder = createRecordingCoderService(() => boxStatus);
    // The production wiring (desktop.ts): Coder before-archive and after-unarchive hooks, and
    // the worktree after-archive hook.
    const getArchiveBehavior = () => archiveBehavior;
    const hooks = new WorkspaceLifecycleHooks();
    hooks.registerBeforeArchive(
      createCoderArchiveHook({ coderService: coder.coderService, getArchiveBehavior })
    );
    hooks.registerAfterUnarchive(
      createCoderUnarchiveHook({ coderService: coder.coderService, getArchiveBehavior })
    );
    hooks.registerAfterArchive(
      createWorktreeArchiveHook({ getWorktreeArchiveBehavior: () => "keep" })
    );
    service.setWorkspaceLifecycleHooks(hooks);
    // CoderSSHRuntime (removal) reaches Coder through the global service, as in the app.
    runtimeFactory.setGlobalCoderService(coder.coderService);
    spyOn(runtimeFactory, "runBackgroundInit").mockResolvedValue(undefined);
    // No box is reachable: every command on it (project hooks, cleanup) succeeds without SSH.
    exec = spyOn(runtimeHelpers, "execBuffered").mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      duration: 0,
    });
  });

  afterEach(async () => {
    mock.restore();
    runtimeFactory.setGlobalCoderService(undefined as unknown as CoderService);
    await harness.cleanup();
  });

  for (const behavior of ["stop", "delete"] as const) {
    test(`archiving it under "${behavior}" leaves the parent's workspace alone`, async () => {
      archiveBehavior = behavior;
      await saveRows([parentRow(), legacySharedChildRow()]);

      const archived = await service.archive(childId);

      expect(archived).toEqual(Ok({ kind: "archived" }));
      expect(coder.mutations()).toEqual([]);

      // The parent's own archive still applies the policy to its box: the hook is live.
      expect(await service.archive(parentId)).toEqual(Ok({ kind: "archived" }));
      expect(coder.mutations()).toEqual([`${behavior}:${coderWorkspaceName}`]);
    });

    test(`a cascade archive under "${behavior}" applies the policy once, for the parent`, async () => {
      archiveBehavior = behavior;
      await saveRows([parentRow(), legacySharedChildRow()]);
      const { taskService } = createTaskServiceStack(harness.config, {
        historyService: harness.historyService,
        workspaceService: service as unknown as WorkspaceHost,
      });
      service.setAgentTaskIntegration(
        taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
      );

      expect(await service.archive(parentId)).toEqual(Ok({ kind: "archived" }));

      expect(readRow(childId)?.archivedAt).toBeTruthy();
      expect(coder.mutations()).toEqual([`${behavior}:${coderWorkspaceName}`]);
    });
  }

  test("a model-facing archive under the delete policy is not refused for it", async () => {
    // Nothing remote is deleted, so the guard against unconfirmed remote deletion has nothing
    // to refuse.
    archiveBehavior = "delete";
    await saveRows([parentRow(), legacySharedChildRow()]);

    const archived = await service.archive(childId, undefined, {
      forbidCoderWorkspaceDeletion: true,
    });

    expect(archived).toEqual(Ok({ kind: "archived" }));
    expect(coder.mutations()).toEqual([]);
  });

  test("unarchiving it does not start the parent's stopped workspace", async () => {
    boxStatus = { kind: "ok", status: "stopped" };
    await saveRows([
      parentRow({ archivedAt: "2026-01-02T00:00:00.000Z" }),
      legacySharedChildRow({ archivedAt: "2026-01-02T00:00:00.000Z" }),
    ]);

    expect(await service.unarchive(childId)).toEqual(Ok(undefined));
    expect(coder.mutations()).toEqual([]);

    // The parent's own unarchive starts its box: the hook is live.
    expect(await service.unarchive(parentId)).toEqual(Ok(undefined));
    expect(coder.mutations()).toEqual([`start:${coderWorkspaceName}`]);
  });

  test("removing it deletes only its own scratch dir and never the parent's workspace", async () => {
    boxStatus = { kind: "ok", status: "stopped" };
    await withTempMuxRoot(async () => {
      await saveRows([parentRow(), legacySharedChildRow()]);
      const parentBefore = readRow(parentId);
      const deletedScratch = () =>
        exec.mock.calls.flatMap(([, , options]) =>
          options.pathEnv?.XUM_SCRATCH != null ? [options.pathEnv.XUM_SCRATCH] : []
        );

      const removed = await service.remove(childId);

      expect(removed.success ? "" : removed.error).toBe("");
      expect(readRow(childId)).toBeUndefined();
      expect(readRow(parentId)).toEqual(parentBefore);
      expect(coder.mutations()).toEqual([]);
      // The child's state on the shared box is its own to clean up, as for any workspace that
      // does not own its Coder workspace.
      expect(deletedScratch()).toEqual([`~/.mux/workspace-scratch/${childId}`]);

      // Removing the parent deletes the box it owns: the runtime reaches Coder.
      const removedParent = await service.remove(parentId);
      expect(removedParent.success ? "" : removedParent.error).toBe("");
      expect(coder.mutations()).toEqual([`delete:${coderWorkspaceName}`]);
    });
  });
});
