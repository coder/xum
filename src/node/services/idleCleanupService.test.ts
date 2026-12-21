import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { IdleCleanupService } from "./idleCompactionService";
import type { Config } from "@/node/config";
import type { ExtensionMetadataService } from "./ExtensionMetadataService";
import type { ProjectConfig, ProjectsConfig } from "@/common/types/project";
import { waitForCondition } from "./testDispatchHelpers";

describe("IdleCleanupService", () => {
  let mockConfig: Config;
  let fixtureConfig: ProjectsConfig;
  let runCleanupMock: ReturnType<
    typeof mock<
      (workspaceId: string) => Promise<{ success: boolean; data?: unknown; error?: string }>
    >
  >;
  let mockExtensionMetadata: ExtensionMetadataService;
  let service: IdleCleanupService;

  const testWorkspaceId = "test-workspace-id";
  const testProjectPath = "/test/project";
  const now = Date.now();
  const oneHourMs = 60 * 60 * 1000;

  beforeEach(() => {
    // One stable fixture object: loadConfigOrDefault returns it, and editConfig mutates it in
    // place, so persisted marks are observable between sweeps.
    fixtureConfig = {
      projects: new Map<string, ProjectConfig>([
        [
          testProjectPath,
          {
            workspaces: [
              {
                id: testWorkspaceId,
                path: "/test/path",
                name: "test",
                archivedAt: "2026-01-02T00:00:00.000Z",
                runtimeConfig: { type: "worktree", srcBaseDir: "/test/src" },
              },
            ],
            trusted: true,
            idleCleanupHours: 24,
            worktreeCleanupMode: "idle",
          },
        ],
      ]),
    };

    mockConfig = {
      loadConfigOrDefault: mock(() => fixtureConfig),
      editConfig: mock((fn: (config: ProjectsConfig) => ProjectsConfig) => {
        fn(fixtureConfig);
        return Promise.resolve();
      }),
    } as unknown as Config;

    mockExtensionMetadata = {
      getSnapshot: mock(() =>
        Promise.resolve({
          recency: now - 25 * oneHourMs, // idle 25 hours
          streaming: false,
          lastModel: null,
          lastThinkingLevel: null,
        })
      ),
    } as unknown as ExtensionMetadataService;

    runCleanupMock = mock(() => Promise.resolve({ success: true, data: { ran: true } }));

    service = new IdleCleanupService(
      mockConfig,
      { runKeptWorktreeCleanup: runCleanupMock as never },
      mockExtensionMetadata
    );
  });

  afterEach(() => {
    service.stopIdleCleanup();
  });

  function fixtureWorkspace() {
    const workspace = fixtureConfig.projects.get(testProjectPath)?.workspaces[0];
    if (!workspace) throw new Error("Missing fixture workspace");
    return workspace;
  }

  describe("start/stop on the default runner", () => {
    test("startIdleCleanup() arms the checker on the real clock without an early sweep", async () => {
      service.startIdleCleanup();

      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fixtureConfig.projects.get(testProjectPath)?.idleCleanupHours).toBe(24);
      expect(runCleanupMock).not.toHaveBeenCalled();
      service.stopIdleCleanup();
    });
  });

  describe("checkAllWorkspaces eligibility", () => {
    test("untrusted projects never acquire an idle mark", async () => {
      fixtureConfig.projects.get(testProjectPath)!.trusted = false;

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBeUndefined();
    });

    test("runs cleanup for an eligible archived kept worktree and persists the mark", async () => {
      await service.checkAllWorkspaces();

      expect(runCleanupMock).toHaveBeenCalledTimes(1);
      expect(runCleanupMock).toHaveBeenCalledWith(testWorkspaceId, "idle");
      const markedAt = fixtureWorkspace().workspaceIdleCleanupMarkedAt;
      expect(markedAt).toBeDefined();
      expect(Number.isFinite(Date.parse(markedAt!))).toBe(true);
    });

    test("does not inspect a live (unarchived) workspace", async () => {
      fixtureWorkspace().unarchivedAt = "2026-01-03T00:00:00.000Z";
      const snapshotSpy = spyOn(mockExtensionMetadata, "getSnapshot");

      await service.checkAllWorkspaces();

      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(runCleanupMock).not.toHaveBeenCalled();
    });

    test.each([
      {
        label: "already awaiting init",
        mutate: (w: Record<string, unknown>) => (w.cleanupStatus = "pending-reinit"),
      },
      { label: "scratch kind", mutate: (w: Record<string, unknown>) => (w.kind = "scratch") },
      {
        label: "taskIsolation none",
        mutate: (w: Record<string, unknown>) => (w.taskIsolation = "none"),
      },
      {
        label: "non-worktree runtime",
        mutate: (w: Record<string, unknown>) => (w.runtimeConfig = { type: "local" }),
      },
      {
        label: "side chat",
        mutate: (w: Record<string, unknown>) => (w.sideChatParentWorkspaceId = "parent"),
      },
    ])("skips an ineligible archived workspace: $label", async ({ mutate }) => {
      mutate(fixtureWorkspace() as unknown as Record<string, unknown>);

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
    });

    test("skips while the workspace is streaming", async () => {
      (mockExtensionMetadata.getSnapshot as ReturnType<typeof mock>).mockResolvedValueOnce({
        recency: now - 25 * oneHourMs,
        streaming: true,
        lastModel: null,
        lastThinkingLevel: null,
      });

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
    });

    test("skips when the workspace was active within the threshold", async () => {
      (mockExtensionMetadata.getSnapshot as ReturnType<typeof mock>).mockResolvedValueOnce({
        recency: now - oneHourMs,
        streaming: false,
        lastModel: null,
        lastThinkingLevel: null,
      });

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
      // No mark persisted for a skipped idle period.
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBeUndefined();
    });

    test("continues past a workspace whose snapshot check throws", async () => {
      const workspace2Id = "workspace-2";
      fixtureConfig.projects.set("/another/project", {
        workspaces: [
          {
            id: workspace2Id,
            path: "/another/path",
            name: "test2",
            archivedAt: "2026-01-02T00:00:00.000Z",
            runtimeConfig: { type: "worktree", srcBaseDir: "/another/src" },
          },
        ],
        trusted: true,
        idleCleanupHours: 24,
        worktreeCleanupMode: "idle",
      });
      let callCount = 0;
      spyOn(mockExtensionMetadata, "getSnapshot").mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.reject(new Error("snapshot failed"));
        return Promise.resolve({
          recency: now - 25 * oneHourMs,
          streaming: false,
          lastModel: null,
          lastThinkingLevel: null,
        });
      });

      await service.checkAllWorkspaces();

      expect(runCleanupMock).toHaveBeenCalledWith(workspace2Id, "idle");
    });
  });

  describe("exactly-once per idle period", () => {
    test("a second sweep does not repeat cleanup while the mark still covers the idle stretch", async () => {
      await service.checkAllWorkspaces();
      expect(runCleanupMock).toHaveBeenCalledTimes(1);

      await service.checkAllWorkspaces();

      expect(runCleanupMock).toHaveBeenCalledTimes(1);
    });

    test("a later user interaction re-arms the timer past the mark", async () => {
      await service.checkAllWorkspaces();
      expect(runCleanupMock).toHaveBeenCalledTimes(1);
      const mark = Date.parse(fixtureWorkspace().workspaceIdleCleanupMarkedAt!);

      // A day later: the user came back once (recency now sits ~1h after the mark) and the
      // stretch since that interaction again exceeds the threshold, so the sweep may clean again.
      const laterNow = mark + 26 * oneHourMs;
      const dateNowSpy = spyOn(Date, "now").mockReturnValue(laterNow);
      (mockExtensionMetadata.getSnapshot as ReturnType<typeof mock>).mockResolvedValue({
        recency: mark + oneHourMs,
        streaming: false,
        lastModel: null,
        lastThinkingLevel: null,
      });
      try {
        await service.checkAllWorkspaces();
      } finally {
        dateNowSpy.mockRestore();
      }

      expect(runCleanupMock).toHaveBeenCalledTimes(2);
    });

    test("skips a project whose cleanup mode is not idle", async () => {
      fixtureConfig.projects.get(testProjectPath)!.worktreeCleanupMode = "manual";

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBeUndefined();
    });

    test("skips a project with no cleanup mode (legacy config reads as manual)", async () => {
      delete fixtureConfig.projects.get(testProjectPath)!.worktreeCleanupMode;

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
    });

    test("skips an idle-mode project with no hours even though the mode opts in", async () => {
      fixtureConfig.projects.get(testProjectPath)!.idleCleanupHours = null;

      await service.checkAllWorkspaces();

      expect(runCleanupMock).not.toHaveBeenCalled();
    });

    test("restores the previous mark when the cleanup is refused, so the sweep can retry", async () => {
      runCleanupMock.mockImplementation(() =>
        Promise.resolve({ success: false, error: "structural mutation gate refused" })
      );

      await service.checkAllWorkspaces();

      expect(runCleanupMock).toHaveBeenCalledTimes(1);
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBeUndefined();

      // A later sweep retries instead of silently skipping this idle period.
      await service.checkAllWorkspaces();
      expect(runCleanupMock).toHaveBeenCalledTimes(2);
    });

    test("a refusal does not restore a stale mark over a newer sweep", async () => {
      const newerMark = new Date(now + oneHourMs).toISOString();
      runCleanupMock.mockImplementation(() => {
        fixtureWorkspace().workspaceIdleCleanupMarkedAt = newerMark;
        return Promise.resolve({ success: false, error: "refused" });
      });
      await service.checkAllWorkspaces();
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBe(newerMark);
    });

    test("keeps an earlier mark when a refused cleanup replaced it", async () => {
      // The earlier mark must PREDATE the idle stretch (recency), so the sweep actually reaches
      // the refusal and replaces the mark with "now" before restoring it.
      const previousMark = new Date(now - 40 * oneHourMs).toISOString();
      fixtureWorkspace().workspaceIdleCleanupMarkedAt = previousMark;
      (mockExtensionMetadata.getSnapshot as ReturnType<typeof mock>).mockResolvedValue({
        recency: now - 30 * oneHourMs,
        streaming: false,
        lastModel: null,
        lastThinkingLevel: null,
      });
      runCleanupMock.mockImplementation(() =>
        Promise.resolve({ success: false, error: "refused" })
      );

      await service.checkAllWorkspaces();

      expect(runCleanupMock).toHaveBeenCalledTimes(1);
      expect(fixtureWorkspace().workspaceIdleCleanupMarkedAt).toBe(previousMark);
    });
  });

  describe("sweep serialization", () => {
    test("a sweep in flight excludes concurrent sweeps (isChecking guard)", async () => {
      let releaseCleanup: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      runCleanupMock.mockImplementation(async () => {
        await gate;
        return { success: true, data: { ran: true } };
      });

      const first = service.checkAllWorkspaces();
      await waitForCondition(() => runCleanupMock.mock.calls.length === 1);

      const second = service.checkAllWorkspaces();
      await second;
      releaseCleanup?.();
      await first;

      expect(runCleanupMock).toHaveBeenCalledTimes(1);
    });
  });
});
