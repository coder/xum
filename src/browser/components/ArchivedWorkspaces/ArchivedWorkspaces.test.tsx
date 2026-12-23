import "../../../../tests/ui/dom";

import { type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  waitForElementToBeRemoved,
  within,
} from "@testing-library/react";
import { installDom } from "../../../../tests/ui/dom";
import * as APIModule from "@/browser/contexts/API";
import type { APIClient } from "@/browser/contexts/API";
import * as WorkspaceContextModule from "@/browser/contexts/WorkspaceContext";
import * as ConfirmDialogContextModule from "@/browser/contexts/ConfirmDialogContext";
import * as TooltipModule from "@/browser/components/Tooltip/Tooltip";
import * as ForceDeleteModalModule from "@/browser/components/ForceDeleteModal/ForceDeleteModal";
import * as RuntimeBadgeModule from "@/browser/components/RuntimeBadge/RuntimeBadge";
import * as SkeletonModule from "@/browser/components/Skeleton/Skeleton";
import * as OptimisticBatchLRUModule from "@/browser/hooks/useOptimisticBatchLRU";
import type { FrontendWorkspaceMetadata, WorkspaceRemoveResult } from "@/common/types/workspace";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";

import * as AgentContextModule from "@/browser/contexts/AgentContext";
import * as ThinkingContextModule from "@/browser/contexts/ThinkingContext";
import * as ChatInputModule from "@/browser/features/ChatInput";
import * as ProvidersConfigModule from "@/browser/hooks/useProvidersConfig";
import * as ProjectMCPOverviewModule from "@/browser/components/ProjectMCPOverview/ProjectMCPOverview";
import { ProjectPage } from "@/browser/components/ProjectPage/ProjectPage";
import { ScratchPage } from "@/browser/components/ScratchPage/ScratchPage";
import {
  getArchivedWorkspacesExpandedKey,
  getArchivedWorkspacesKey,
} from "@/common/constants/storage";
import { readPersistedState, updatePersistedState } from "@/browser/hooks/usePersistedState";

import { ArchivedWorkspaces } from "./ArchivedWorkspaces";
import { createTestApiClient, type TestApiOverrides } from "@/browser/testUtils";
import type { Result } from "@/common/types/result";

function stubPageChrome() {
  spyOn(AgentContextModule, "AgentProvider").mockImplementation((props) => <>{props.children}</>);
  spyOn(ThinkingContextModule, "ThinkingProvider").mockImplementation((props) => (
    <>{props.children}</>
  ));
  spyOn(ChatInputModule, "ChatInput").mockImplementation(
    (() => null) as unknown as typeof ChatInputModule.ChatInput
  );
  spyOn(ProjectMCPOverviewModule, "ProjectMCPOverview").mockImplementation(() => null);
  spyOn(ProvidersConfigModule, "useProvidersConfig").mockImplementation(() => ({
    config: null,
    loading: true,
    refresh: () => Promise.resolve(),
    updateOptimistically: () => undefined,
    updateModelsOptimistically: () => [],
  }));
}

// Like the server, the metadata stream opens with a snapshot equal to workspace.list(input).
function stubPageApi(
  list: APIClient["workspace"]["list"],
  getSessionUsageBatch: TestApiOverrides<APIClient["workspace"]>["getSessionUsageBatch"],
  onMetadata: TestApiOverrides<APIClient["workspace"]>["onMetadata"] = (input) =>
    Promise.resolve(
      (async function* () {
        yield { type: "snapshot" as const, workspaces: await list(input) };
      })()
    )
) {
  const api = createTestApiClient({
    workspace: {
      list,
      getSessionUsageBatch,
      onMetadata,
    },
    projects: {
      listBranches: () => Promise.resolve({ branches: ["main"], recommendedTrunk: "main" }),
    },
  });
  spyOn(APIModule, "useAPI").mockImplementation(() => ({
    api,
    status: "connected",
    error: null,
    authenticate: () => undefined,
    retry: () => undefined,
  }));
}

const pageProps = {
  leftSidebarCollapsed: false,
  onWorkspaceCreated: () => undefined,
};

function createWorkspace(overrides: Partial<FrontendWorkspaceMetadata>): FrontendWorkspaceMetadata {
  return {
    id: overrides.id ?? "ws-1",
    name: overrides.name ?? "workspace-1",
    projectName: overrides.projectName ?? "project",
    projectPath: overrides.projectPath ?? "/tmp/project",
    createdAt: overrides.createdAt ?? "2026-03-01T00:00:00.000Z",
    archivedAt: overrides.archivedAt ?? "2026-03-02T00:00:00.000Z",
    runtimeConfig: overrides.runtimeConfig ?? { type: "worktree", srcBaseDir: "/tmp/src" },
    namedWorkspacePath: overrides.namedWorkspacePath ?? "/tmp/src/project/workspace-1",
    ...overrides,
  };
}

let cleanupDom: (() => void) | null = null;

describe("ArchivedWorkspaces", () => {
  const deleteWorktreeMock = mock(
    (): Promise<Result<void>> => Promise.resolve({ success: true, data: undefined })
  );
  const getSessionUsageBatchMock = mock(() => Promise.resolve({}));
  const unarchiveWorkspaceMock = mock(() => Promise.resolve({ success: true }));
  const removeWorkspaceMock = mock(
    (
      _workspaceId: string,
      _options?: Parameters<APIClient["workspace"]["remove"]>[0]["options"]
    ): Promise<WorkspaceRemoveResult> => Promise.resolve({ success: true })
  );
  const confirmMock = mock(() => Promise.resolve(false));
  let modalProps: ComponentProps<typeof ForceDeleteModalModule.ForceDeleteModal> | undefined;
  const setSelectedWorkspaceMock = mock(() => undefined);
  const onWorkspacesChangedMock = mock(() => undefined);
  const getStorageStatusesMock = mock(
    (
      ..._args: Parameters<APIClient["workspace"]["getStorageStatuses"]>
    ): Promise<Record<string, WorkspaceStorageInfo>> => Promise.resolve({})
  );
  const runCleanupMock = mock(
    (): Promise<Result<{ ran: boolean; skipped?: boolean }>> =>
      Promise.resolve({ success: true, data: { ran: true } })
  );

  beforeEach(() => {
    modalProps = undefined;
    cleanupDom = installDom();
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(false);
    spyOn(ConfirmDialogContextModule, "useConfirmDialog").mockImplementation(() => ({
      confirm: confirmMock,
    }));
    deleteWorktreeMock.mockClear();
    getSessionUsageBatchMock.mockClear();
    unarchiveWorkspaceMock.mockClear();
    removeWorkspaceMock.mockClear();
    setSelectedWorkspaceMock.mockClear();
    onWorkspacesChangedMock.mockClear();
    getStorageStatusesMock.mockClear();
    runCleanupMock.mockClear();
    localStorage.clear();

    spyOn(APIModule, "useAPI").mockImplementation(() => ({
      api: createTestApiClient({
        workspace: {
          deleteWorktree: deleteWorktreeMock,
          getSessionUsageBatch: getSessionUsageBatchMock,
        },
      }),
      status: "connected",
      error: null,
      authenticate: () => undefined,
      retry: () => undefined,
    }));

    spyOn(WorkspaceContextModule, "useWorkspaceContext").mockImplementation(
      () =>
        ({
          unarchiveWorkspace: unarchiveWorkspaceMock,
          removeWorkspace: removeWorkspaceMock,
          setSelectedWorkspace: setSelectedWorkspaceMock,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceContext>
    );

    spyOn(TooltipModule, "Tooltip").mockImplementation(((props: { children: ReactNode }) => (
      <>{props.children}</>
    )) as unknown as typeof TooltipModule.Tooltip);
    spyOn(TooltipModule, "TooltipTrigger").mockImplementation(((props: { children: ReactNode }) => (
      <>{props.children}</>
    )) as unknown as typeof TooltipModule.TooltipTrigger);
    spyOn(TooltipModule, "TooltipContent").mockImplementation(((props: { children: ReactNode }) => (
      <>{props.children}</>
    )) as unknown as typeof TooltipModule.TooltipContent);
    spyOn(ForceDeleteModalModule, "ForceDeleteModal").mockImplementation((props) => {
      modalProps = props;
      return null;
    });
    spyOn(RuntimeBadgeModule, "RuntimeBadge").mockImplementation((() => (
      <span data-testid="runtime-badge" />
    )) as unknown as typeof RuntimeBadgeModule.RuntimeBadge);
    spyOn(SkeletonModule, "Skeleton").mockImplementation((() => (
      <div data-testid="skeleton" />
    )) as unknown as typeof SkeletonModule.Skeleton);
    spyOn(OptimisticBatchLRUModule, "useOptimisticBatchLRU").mockImplementation((() => ({
      values: {},
      status: "success",
    })) as unknown as typeof OptimisticBatchLRUModule.useOptimisticBatchLRU);
  });

  afterEach(() => {
    cleanup();
    mock.restore();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("fetches costs only while expanded, including when metadata is already cached", async () => {
    spyOn(OptimisticBatchLRUModule, "useOptimisticBatchLRU").mockRestore();
    const workspace = createWorkspace({ id: "lazy-cost" });
    const readWorkspaceId = mock(() => "lazy-cost");
    Object.defineProperty(workspace, "id", { get: readWorkspaceId });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
      />
    );
    expect(getSessionUsageBatchMock).not.toHaveBeenCalled();
    expect(view.queryByRole("region", { name: "Archived workspaces" })).toBeNull();
    expect(readWorkspaceId).not.toHaveBeenCalled();
    // A collapsed header must not advertise a count it cannot keep fresh.
    expect(view.getByText("Archived Workspaces").textContent).toBe("Archived Workspaces");
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    expect(view.getByText("Archived Workspaces (1)")).toBeTruthy();
    await waitFor(() => expect(getSessionUsageBatchMock).toHaveBeenCalledTimes(1));
    expect(getSessionUsageBatchMock).toHaveBeenCalledWith({ workspaceIds: [workspace.id] });
    fireEvent.click(view.getByLabelText("Collapse archived workspaces"));
    view.rerender(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace, createWorkspace({ id: "new-archive" })]}
      />
    );
    expect(getSessionUsageBatchMock).toHaveBeenCalledTimes(1);
  });

  test.each(["project", "cached-project", "scratch"])(
    "defers archived metadata and usage on the %s page until expansion",
    async (page) => {
      spyOn(OptimisticBatchLRUModule, "useOptimisticBatchLRU").mockRestore();
      stubPageChrome();
      const workspace = createWorkspace({
        id: "lazy-page-" + page,
        ...(page === "scratch" ? { kind: "scratch" as const } : {}),
      });
      const allArchived = [
        workspace,
        ...Array.from({ length: 1254 }, (_, i) =>
          createWorkspace({ id: "other-" + i, projectPath: "/other-project" })
        ),
      ];
      const list = mock(() => Promise.resolve(allArchived));
      stubPageApi(list, getSessionUsageBatchMock);
      if (page === "cached-project")
        updatePersistedState(getArchivedWorkspacesKey(workspace.projectPath), []);
      const view = render(
        page === "scratch" ? (
          <ScratchPage {...pageProps} />
        ) : (
          <ProjectPage
            {...pageProps}
            projectPath={workspace.projectPath}
            projectName={workspace.projectName}
          />
        )
      );
      expect(list).not.toHaveBeenCalled();
      expect(getSessionUsageBatchMock).not.toHaveBeenCalled();
      fireEvent.click(view.getByLabelText("Expand archived workspaces"));
      await waitFor(() => expect(getSessionUsageBatchMock).toHaveBeenCalledTimes(1));
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith({ archived: true });
      expect(getSessionUsageBatchMock).toHaveBeenCalledWith({ workspaceIds: [workspace.id] });
      expect(view.getByLabelText("Restore workspace " + workspace.name)).toBeTruthy();
    }
  );

  test("resets archived state when the project page switches projects", () => {
    stubPageChrome();
    stubPageApi(
      mock(() => new Promise<FrontendWorkspaceMetadata[]>(() => undefined)),
      getSessionUsageBatchMock
    );
    const cached = createWorkspace({ id: "a-1", name: "from-a", projectPath: "/project-a" });
    updatePersistedState(getArchivedWorkspacesKey("/project-a"), [cached]);
    updatePersistedState(getArchivedWorkspacesExpandedKey("/project-a"), true);
    updatePersistedState(getArchivedWorkspacesExpandedKey("/project-b"), true);
    const view = render(<ProjectPage {...pageProps} projectPath="/project-a" projectName="a" />);
    expect(view.getByLabelText("Restore workspace from-a")).toBeTruthy();
    view.rerender(<ProjectPage {...pageProps} projectPath="/project-b" projectName="b" />);
    expect(view.queryByLabelText("Restore workspace from-a")).toBeNull();
    expect(view.getByRole("region", { name: "Archived workspaces" }).textContent).toContain(
      "Loading archived workspaces"
    );
  });

  test("shows a refresh failure above cached rows without hiding them", () => {
    updatePersistedState(getArchivedWorkspacesExpandedKey("/tmp/project"), true);
    const workspace = createWorkspace({ id: "cached-1", name: "cached" });
    const view = render(
      <ArchivedWorkspaces
        projectPath="/tmp/project"
        projectName="project"
        workspaces={[workspace]}
        loadError="disk on fire"
      />
    );
    const region = view.getByRole("region", { name: "Archived workspaces" });
    expect(region.textContent).toContain("Failed to load archived workspaces: disk on fire");
    expect(view.getByLabelText("Restore workspace cached")).toBeTruthy();
  });

  test("persists the refreshed archive list after a restore", async () => {
    stubPageChrome();
    const workspace = createWorkspace({ id: "restore-me", name: "restore-me" });
    const list = mock(() => Promise.resolve([workspace]));
    stubPageApi(list, getSessionUsageBatchMock);
    updatePersistedState(getArchivedWorkspacesExpandedKey(workspace.projectPath), true);
    const view = render(
      <ProjectPage
        {...pageProps}
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
      />
    );
    const restore = await waitFor(() => view.getByLabelText("Restore workspace restore-me"));
    list.mockImplementation(() => Promise.resolve<FrontendWorkspaceMetadata[]>([]));
    fireEvent.click(restore);
    await waitForElementToBeRemoved(() => view.queryByLabelText("Restore workspace restore-me"));
    expect(
      readPersistedState<FrontendWorkspaceMetadata[] | undefined>(
        getArchivedWorkspacesKey(workspace.projectPath),
        undefined
      )
    ).toEqual([]);
  });

  test("keeps an archive event that follows the snapshot over a stale archived list", async () => {
    stubPageChrome();
    const workspace = createWorkspace({ id: "archived-late", name: "archived-late" });
    const staleList = Promise.withResolvers<FrontendWorkspaceMetadata[]>();
    // A separate list() requested before the archive would answer without it.
    const list = mock(() => staleList.promise);
    stubPageApi(list, getSessionUsageBatchMock, () =>
      Promise.resolve(
        (async function* () {
          yield { type: "snapshot" as const, workspaces: await Promise.resolve([]) };
          yield { workspaceId: workspace.id, metadata: workspace };
        })()
      )
    );
    updatePersistedState(getArchivedWorkspacesExpandedKey(workspace.projectPath), true);
    const view = render(
      <ProjectPage
        {...pageProps}
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
      />
    );
    await waitFor(() => view.getByLabelText("Restore workspace archived-late"));
    await act(async () => {
      staleList.resolve([]);
      await staleList.promise;
    });
    expect(view.getByLabelText("Restore workspace archived-late")).toBeTruthy();
  });

  test.each([
    { when: "before", snapshot: false, shows: "Failed to load archived workspaces" },
    { when: "after", snapshot: true, shows: "No archived workspaces" },
  ])("an archived stream that ends $when its snapshot shows $shows", async (row) => {
    stubPageChrome();
    stubPageApi(
      mock(() => Promise.resolve([])),
      getSessionUsageBatchMock,
      () =>
        Promise.resolve(
          (async function* () {
            await Promise.resolve();
            if (row.snapshot) yield { type: "snapshot" as const, workspaces: [] };
          })()
        )
    );
    updatePersistedState(getArchivedWorkspacesExpandedKey("/tmp/project"), true);
    const view = render(
      <ProjectPage {...pageProps} projectPath="/tmp/project" projectName="project" />
    );
    const regionText = () => view.getByRole("region", { name: "Archived workspaces" }).textContent;
    await waitFor(() => expect(regionText()).toContain(row.shows));
    expect(regionText()).not.toContain(row.snapshot ? "Failed to load" : "No archived workspaces");
  });

  test("distinguishes a pending archive load from an empty archive", () => {
    updatePersistedState(getArchivedWorkspacesExpandedKey("/tmp/project"), true);
    const props = { projectPath: "/tmp/project", projectName: "project" };
    const view = render(<ArchivedWorkspaces {...props} workspaces={undefined} />);
    const regionText = () => view.getByRole("region", { name: "Archived workspaces" }).textContent;
    expect(regionText()).toContain("Loading archived workspaces");
    expect(regionText()).not.toContain("No workspaces match");
    view.rerender(
      <ArchivedWorkspaces {...props} workspaces={undefined} loadError="disk on fire" />
    );
    expect(regionText()).toContain("Failed to load archived workspaces");
    expect(regionText()).toContain("disk on fire");
    view.rerender(<ArchivedWorkspaces {...props} workspaces={[]} />);
    expect(regionText()).toContain("No archived workspaces");
    expect(regionText()).not.toContain("No workspaces match");
  });

  test.each(["project", "scratch"])(
    "surfaces an archived list load failure on the %s page",
    async (page) => {
      stubPageChrome();
      const list = mock(() => Promise.reject(new Error("list exploded")));
      stubPageApi(list, getSessionUsageBatchMock);
      const view = render(
        page === "scratch" ? (
          <ScratchPage {...pageProps} />
        ) : (
          <ProjectPage {...pageProps} projectPath="/tmp/project" projectName="project" />
        )
      );
      fireEvent.click(view.getByLabelText("Expand archived workspaces"));
      await waitFor(() =>
        expect(view.getByRole("region", { name: "Archived workspaces" }).textContent).toContain(
          "list exploded"
        )
      );
      expect(view.queryByText(/No workspaces match/)).toBeNull();
    }
  );

  test("shows an error when restoring an archived workspace fails", async () => {
    unarchiveWorkspaceMock.mockImplementationOnce(() =>
      Promise.resolve({ success: false, error: "Restore failed" })
    );
    const workspace = createWorkspace({
      id: "ws-restore-error",
      name: "restore-error",
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));

    const restoreButton = await waitFor(() =>
      view.getByLabelText(`Restore workspace ${workspace.name}`)
    );
    fireEvent.click(restoreButton);

    await waitFor(() => {
      expect(unarchiveWorkspaceMock).toHaveBeenCalledWith(workspace.id);
    });
    expect(onWorkspacesChangedMock).not.toHaveBeenCalled();

    const alert = await waitFor(() => view.getByRole("alert"));
    expect(alert.textContent).toContain("Failed to restore workspace");
    expect(alert.textContent).toContain("Restore failed");
  });

  test("bulk deletion removes a row's folded sub-agents before the row", async () => {
    const parent = createWorkspace({
      id: "parent",
      name: "parent",
    });
    const child = createWorkspace({
      id: "child",
      name: "child",
      parentWorkspaceId: parent.id,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={parent.projectPath}
        projectName={parent.projectName}
        workspaces={[parent, child]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Select parent")));
    // The child was archived with its parent, so the parent's row stands for it.
    expect(view.queryByLabelText("Select child")).toBeNull();
    expect(view.getByText("Archived Workspaces (1)")).toBeTruthy();
    fireEvent.click(view.getByLabelText("Delete selected"));
    fireEvent.click(view.getByRole("button", { name: "Yes, delete 2" }));

    await waitFor(() => {
      expect(removeWorkspaceMock).toHaveBeenCalledTimes(2);
    });
    expect(removeWorkspaceMock.mock.calls.map((call) => call[0])).toEqual([child.id, parent.id]);
    expect(removeWorkspaceMock.mock.calls.every((call) => call[1]?.force === true)).toBe(true);
  });

  test("bulk deletion removes the workspaces a creator's tasks created before the creator", async () => {
    const creator = createWorkspace({ id: "creator", name: "creator" });
    const created = createWorkspace({
      id: "created",
      name: "created",
      creatorWorkspaceId: creator.id,
    });
    const deeper = createWorkspace({
      id: "deeper",
      name: "deeper",
      creatorWorkspaceId: created.id,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={creator.projectPath}
        projectName={creator.projectName}
        workspaces={[creator, deeper, created]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Select creator")));
    // Archived with their creator, so the creator's row stands for them.
    expect(view.queryByLabelText("Select created")).toBeNull();
    expect(view.getByText("Archived Workspaces (1)")).toBeTruthy();
    fireEvent.click(view.getByLabelText("Delete selected"));
    fireEvent.click(view.getByRole("button", { name: "Yes, delete 3" }));

    await waitFor(() => {
      expect(removeWorkspaceMock).toHaveBeenCalledTimes(3);
    });
    // Deepest first, so each one's usage rolls into a creator that is still there.
    expect(removeWorkspaceMock.mock.calls.map((call) => call[0])).toEqual([
      deeper.id,
      created.id,
      creator.id,
    ]);
  });

  test("bulk deletion removes a shared workspace before the workspace whose checkout it works in", async () => {
    // A task(kind: "workspace") target with isolation "none": its creator lends it the checkout,
    // and the backend refuses to remove a workspace while one works in its checkout.
    const owner = createWorkspace({ id: "owner", name: "owner" });
    const shared = createWorkspace({
      id: "shared",
      name: "shared",
      creatorWorkspaceId: owner.id,
      taskIsolation: "none",
      namedWorkspacePath: owner.namedWorkspacePath,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={owner.projectPath}
        projectName={owner.projectName}
        workspaces={[owner, shared]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Select owner")));
    // Archived with its creator, so the owner's row stands for it.
    expect(view.queryByLabelText("Select shared")).toBeNull();
    fireEvent.click(view.getByLabelText("Delete selected"));
    fireEvent.click(view.getByRole("button", { name: "Yes, delete 2" }));

    await waitFor(() => {
      expect(removeWorkspaceMock).toHaveBeenCalledTimes(2);
    });
    expect(removeWorkspaceMock.mock.calls.map((call) => call[0])).toEqual([shared.id, owner.id]);
  });

  test("a selected row that folds under a newly archived parent leaves the selection", async () => {
    const parent = createWorkspace({ id: "parent", name: "parent" });
    const child = createWorkspace({ id: "child", name: "child", parentWorkspaceId: parent.id });
    const props = {
      projectPath: parent.projectPath,
      projectName: parent.projectName,
      onWorkspacesChanged: onWorkspacesChangedMock,
    };

    const view = render(<ArchivedWorkspaces {...props} workspaces={[child]} />);
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Select child")));
    expect(view.getByText("1 selected")).toBeTruthy();

    // Another window archives the parent: the child folds into it and must not stay selected.
    view.rerender(<ArchivedWorkspaces {...props} workspaces={[parent, child]} />);
    expect(view.queryByText("1 selected")).toBeNull();
    expect(view.queryByLabelText("Delete selected")).toBeNull();
  });

  test("a row's checkout removal covers its folded sub-agents' checkouts", async () => {
    const parent = createWorkspace({
      id: "parent",
      name: "parent",
      runtimeConfig: { type: "local" },
    });
    const child = createWorkspace({ id: "child", name: "child", parentWorkspaceId: parent.id });

    const view = render(
      <ArchivedWorkspaces
        projectPath={parent.projectPath}
        projectName={parent.projectName}
        workspaces={[parent, child]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    // The parent owns no checkout, but its folded worktree sub-agent does.
    fireEvent.click(
      await waitFor(() => view.getByLabelText("Remove local checkout for workspace parent"))
    );

    await waitFor(() => {
      expect(deleteWorktreeMock).toHaveBeenCalledTimes(1);
    });
    expect(deleteWorktreeMock).toHaveBeenCalledWith({ workspaceId: child.id });
  });

  test("Shift-click does not force deletion after the user cancels process recovery", async () => {
    const workspace = createWorkspace({ id: "unknown-process", name: "unknown-process" });
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Unknown background process activity",
      backgroundProcesses: [
        {
          workspaceId: workspace.id,
          processId: "process-1",
          recordPath: "/sessions/unknown-process/processes/process-1",
          state: "unknown",
          reason: "The process record has no metadata.",
        },
      ],
    });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace unknown-process")), {
      shiftKey: true,
    });

    await waitFor(() => expect(modalProps).toBeDefined());
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(removeWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(onWorkspacesChangedMock).not.toHaveBeenCalled();
  });

  test("Shift-click acknowledges reported descendants without a confirmation", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    const descendants = [
      { workspaceId: "grandchild", title: "Grandchild", active: false },
      { workspaceId: "child", title: "Child", active: false },
    ];
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Confirm children",
      descendants,
    });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")), {
      shiftKey: true,
    });
    await waitFor(() => expect(onWorkspacesChangedMock).toHaveBeenCalledTimes(1));
    expect(removeWorkspaceMock).toHaveBeenCalledTimes(2);
    expect(removeWorkspaceMock).toHaveBeenNthCalledWith(1, workspace.id);
    expect(removeWorkspaceMock).toHaveBeenNthCalledWith(2, workspace.id, {
      force: true,
      acknowledgedDescendantIds: ["grandchild", "child"],
    });
    expect(modalProps).toBeUndefined();
  });

  test("Shift-click shows the dialog instead of stopping a running descendant", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    const descendants = [
      { workspaceId: "grandchild", title: "Grandchild", active: true },
      { workspaceId: "child", title: "Child", active: false },
    ];
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Confirm children",
      descendants,
    });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")), {
      shiftKey: true,
    });
    await waitFor(() => expect(modalProps?.descendants).toEqual(descendants));
    expect(removeWorkspaceMock.mock.calls).toEqual([[workspace.id]]);
    expect(onWorkspacesChangedMock).not.toHaveBeenCalled();
  });

  test("Shift-click falls back to the modal when the acknowledged retry fails", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    const descendants = [{ workspaceId: "child", title: "Child", active: false }];
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Confirm children",
      descendants,
    });
    const retryFailure = {
      success: false,
      error: "Child starts running",
      descendants: [{ ...descendants[0], active: true }],
    };
    removeWorkspaceMock.mockResolvedValueOnce(retryFailure);
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")), {
      shiftKey: true,
    });
    await waitFor(() => expect(modalProps?.descendants).toEqual(retryFailure.descendants));
    expect(modalProps?.error).toBe(retryFailure.error);
    expect(removeWorkspaceMock).toHaveBeenCalledTimes(2);
    expect(removeWorkspaceMock).toHaveBeenLastCalledWith(workspace.id, {
      force: true,
      acknowledgedDescendantIds: ["child"],
    });
    expect(onWorkspacesChangedMock).not.toHaveBeenCalled();
    if (!modalProps) throw new Error("Expected deletion confirmation");
    expect(await modalProps.onForceDelete(workspace.id, ["child"])).toEqual({ success: true });
    expect(removeWorkspaceMock).toHaveBeenLastCalledWith(workspace.id, {
      force: true,
      acknowledgedDescendantIds: ["child"],
    });
    expect(onWorkspacesChangedMock).toHaveBeenCalledTimes(1);
  });

  test("Shift-click still forces deletion without descendants", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    removeWorkspaceMock.mockResolvedValueOnce({ success: false, error: "Dirty checkout" });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")), {
      shiftKey: true,
    });
    await waitFor(() => expect(onWorkspacesChangedMock).toHaveBeenCalledTimes(1));
    expect(removeWorkspaceMock).toHaveBeenNthCalledWith(1, workspace.id);
    expect(removeWorkspaceMock).toHaveBeenNthCalledWith(2, workspace.id, { force: true });
    expect(modalProps).toBeUndefined();
  });

  // #5143: forced paths that skip the Force Delete dialog show what the removal left behind.
  const leftover = "The devcontainer container labeled x was left behind";
  const successWithLeftover: WorkspaceRemoveResult = {
    success: true,
    warnings: [{ kind: "leftover", description: leftover }],
  };

  test("bulk deletion shows what a forced removal left behind", async () => {
    const workspace = createWorkspace({ id: "ws-left", name: "left" });
    removeWorkspaceMock.mockResolvedValueOnce(successWithLeftover);
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Select left")));
    fireEvent.click(view.getByLabelText("Delete selected"));
    fireEvent.click(view.getByRole("button", { name: "Yes, delete 1" }));

    // Inside the progress dialog: a popover beside it would be aria-hidden by the modal and
    // cleared by the click on Done.
    const dialog = await view.findByRole("dialog");
    const status = await within(dialog).findByRole("status");
    expect(status.textContent).toContain(leftover);
    expect(status.textContent).toContain(workspace.name);
  });

  test("Shift-click shows what the forced removal left behind", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Container teardown failed",
    });
    removeWorkspaceMock.mockResolvedValueOnce(successWithLeftover);
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")), {
      shiftKey: true,
    });

    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain(leftover);
    expect(removeWorkspaceMock).toHaveBeenNthCalledWith(2, workspace.id, { force: true });
    expect(onWorkspacesChangedMock).toHaveBeenCalledTimes(1);
    expect(modalProps).toBeUndefined();
    // The row is gone, so the warning must survive an unrelated click until dismissed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(document.body);
    expect(view.getByRole("alert").textContent).toContain(leftover);
    fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("a Force Delete retry shows what it left behind", async () => {
    const workspace = createWorkspace({ id: "parent", name: "parent" });
    removeWorkspaceMock.mockResolvedValueOnce({
      success: false,
      error: "Container teardown failed",
    });
    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );
    fireEvent.click(view.getByLabelText("Expand archived workspaces"));
    fireEvent.click(await waitFor(() => view.getByLabelText("Delete workspace parent")));
    await waitFor(() => expect(modalProps).toBeDefined());
    removeWorkspaceMock.mockResolvedValueOnce(successWithLeftover);

    await act(async () => {
      await modalProps?.onForceDelete(workspace.id, undefined);
    });

    expect(view.getByRole("alert").textContent).toContain(leftover);
  });

  test("shows delete worktree for archived worktree workspaces and calls the API", async () => {
    const workspace = createWorkspace({
      id: "ws-worktree",
      name: "worktree-ws",
      transcriptOnly: false,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));

    const deleteWorktreeButton = await waitFor(() =>
      view.getByLabelText(`Remove local checkout for workspace ${workspace.name}`)
    );
    fireEvent.click(deleteWorktreeButton);

    await waitFor(() => {
      expect(deleteWorktreeMock).toHaveBeenCalledWith({ workspaceId: workspace.id });
    });
    expect(onWorkspacesChangedMock).toHaveBeenCalledTimes(1);
  });

  test("shows an error when single-workspace delete worktree fails", async () => {
    deleteWorktreeMock.mockImplementationOnce(() =>
      Promise.resolve({ success: false, error: "Permission denied" })
    );
    const workspace = createWorkspace({
      id: "ws-worktree-error",
      name: "worktree-error",
      transcriptOnly: false,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={workspace.projectPath}
        projectName={workspace.projectName}
        workspaces={[workspace]}
        onWorkspacesChanged={onWorkspacesChangedMock}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));

    const deleteWorktreeButton = await waitFor(() =>
      view.getByLabelText(`Remove local checkout for workspace ${workspace.name}`)
    );
    fireEvent.click(deleteWorktreeButton);

    await waitFor(() => {
      expect(deleteWorktreeMock).toHaveBeenCalledWith({ workspaceId: workspace.id });
    });
    expect(onWorkspacesChangedMock).not.toHaveBeenCalled();

    const alert = await waitFor(() => view.getByRole("alert"));
    expect(alert.textContent).toContain("Failed to delete managed worktree");
    expect(alert.textContent).toContain("Permission denied");
  });

  test("hides delete worktree when an archived workspace does not own a managed checkout", async () => {
    const transcriptOnlyWorkspace = createWorkspace({
      id: "ws-transcript-only",
      name: "transcript-only",
      transcriptOnly: true,
    });
    const localWorkspace = createWorkspace({
      id: "ws-local",
      name: "local-ws",
      runtimeConfig: { type: "local" },
      transcriptOnly: false,
    });

    const sharedCheckoutWorkspace = createWorkspace({
      id: "ws-shared-checkout",
      name: "shared-checkout",
      taskIsolation: "none",
      transcriptOnly: false,
    });

    const view = render(
      <ArchivedWorkspaces
        projectPath={transcriptOnlyWorkspace.projectPath}
        projectName={transcriptOnlyWorkspace.projectName}
        workspaces={[transcriptOnlyWorkspace, localWorkspace, sharedCheckoutWorkspace]}
      />
    );

    fireEvent.click(view.getByLabelText("Expand archived workspaces"));

    await waitFor(() => {
      expect(
        view.queryByLabelText(
          `Remove local checkout for workspace ${transcriptOnlyWorkspace.name}`
        ) === null
      ).toBe(true);
      expect(
        view.queryByLabelText(`Remove local checkout for workspace ${localWorkspace.name}`) === null
      ).toBe(true);
      expect(
        view.queryByLabelText(
          `Remove local checkout for workspace ${sharedCheckoutWorkspace.name}`
        ) === null
      ).toBe(true);
    });
  });
  describe("storage measurement and cleanup", () => {
    function stubLiveApiWithStorage() {
      spyOn(OptimisticBatchLRUModule, "useOptimisticBatchLRU").mockRestore();
      const api = createTestApiClient({
        workspace: {
          deleteWorktree: deleteWorktreeMock,
          getSessionUsageBatch: getSessionUsageBatchMock,
          getStorageStatuses: getStorageStatusesMock,
          runCleanup: runCleanupMock,
        },
      });
      spyOn(APIModule, "useAPI").mockImplementation(() => ({
        api,
        status: "connected",
        error: null,
        authenticate: () => undefined,
        retry: () => undefined,
      }));
      spyOn(APIModule, "useLiveAPI").mockImplementation(() => api);
      return api;
    }

    const kept = createWorkspace({ id: "kept", name: "kept" });
    function openArchive(workspaces = [kept]) {
      stubLiveApiWithStorage();
      const archive = (rows: FrontendWorkspaceMetadata[]) => (
        <ArchivedWorkspaces
          projectPath={kept.projectPath}
          projectName={kept.projectName}
          workspaces={rows}
        />
      );
      const view = render(archive(workspaces));
      fireEvent.click(view.getByLabelText("Expand archived workspaces"));
      return {
        ...view,
        setRows: (rows: FrontendWorkspaceMetadata[]) => view.rerender(archive(rows)),
        measure: () => fireEvent.click(view.getByRole("button", { name: "Measure storage" })),
        refresh: () => fireEvent.click(view.getByRole("button", { name: "Refresh storage" })),
      };
    }

    test("only measures listed checkout owners on request and refreshes the full breakdown", async () => {
      const view = openArchive([
        kept,
        createWorkspace({ id: "shared", taskIsolation: "none" }),
        createWorkspace({ id: "gone", transcriptOnly: true }),
        createWorkspace({ id: "folded", parentWorkspaceId: kept.id }),
      ]);
      expect(getStorageStatusesMock).not.toHaveBeenCalled();
      getStorageStatusesMock.mockResolvedValueOnce({
        kept: {
          status: "ok",
          apparentBytes: 2097152,
          allocatedBytes: 1048576,
          privateBytes: 262144,
          sharedBytes: 786432,
          reclaimableEstimateBytes: 131072,
          cloneDetection: "apfs",
        },
      });
      view.measure();
      expect(getStorageStatusesMock.mock.calls[0][0]).toEqual({ workspaceIds: [kept.id] });
      const region = view.getByRole("region", { name: "Archived workspaces" });
      await waitFor(() => expect(region.textContent).toContain("2.0MB"));
      for (const value of ["1.0MB", "256.0KB", "768.0KB", "128.0KB"]) {
        expect(region.textContent).toContain(value);
      }
      getStorageStatusesMock.mockResolvedValueOnce({ kept: { status: "ok", allocatedBytes: 0 } });
      view.refresh();
      await waitFor(() => expect(region.textContent).toContain("0B"));
      expect(region.textContent).not.toContain("128.0KB");
      expect(region.textContent).toMatch(/unavailable/i);
    });

    test("reports measurement failures and lets the user retry unsupported or missing results", async () => {
      getStorageStatusesMock.mockRejectedValueOnce(new Error("scan interrupted"));
      const view = openArchive();
      view.measure();
      await waitFor(() =>
        expect(view.getByRole("alert").textContent).toContain("scan interrupted")
      );
      getStorageStatusesMock.mockResolvedValueOnce({ kept: { status: "unsupported" } });
      view.refresh();
      await waitFor(() => expect(view.getByText(/cannot be measured/i)).toBeTruthy());
      expect(view.queryByRole("alert")).toBeNull();
      getStorageStatusesMock.mockResolvedValueOnce({});
      view.refresh();
      await waitFor(() => expect(view.getByText(/unavailable/i)).toBeTruthy());
    });

    test("collapsing aborts a scan and late results cannot repopulate a reopened archive", async () => {
      const scan = Promise.withResolvers<Record<string, WorkspaceStorageInfo>>();
      getStorageStatusesMock.mockReturnValueOnce(scan.promise);
      const view = openArchive();
      view.measure();
      const signal = getStorageStatusesMock.mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(false);
      expect(view.getByRole("status").textContent).toMatch(/measuring/i);
      fireEvent.click(view.getByLabelText("Collapse archived workspaces"));
      expect(signal?.aborted).toBe(true);
      fireEvent.click(view.getByLabelText("Expand archived workspaces"));
      await act(async () => {
        scan.resolve({ kept: { status: "ok", allocatedBytes: 1048576 } });
        await scan.promise;
      });
      expect(view.queryByText("1.0MB")).toBeNull();
      expect(getStorageStatusesMock).toHaveBeenCalledTimes(1);
      view.measure();
      const nextSignal = getStorageStatusesMock.mock.calls[1][1]?.signal;
      view.unmount();
      expect(nextSignal?.aborted).toBe(true);
    });

    test("a row lost during confirmation cannot clean a stale or folded checkout", async () => {
      const answer = Promise.withResolvers<boolean>();
      confirmMock.mockReturnValueOnce(answer.promise);
      const view = openArchive();
      fireEvent.click(view.getByLabelText(/Clean generated outputs/));
      expect(confirmMock).toHaveBeenCalledTimes(1);
      const parent = createWorkspace({ id: "parent", transcriptOnly: true });
      view.setRows([parent, { ...kept, parentWorkspaceId: parent.id }]);
      await act(async () => {
        answer.resolve(true);
        await answer.promise;
      });
      expect(runCleanupMock).not.toHaveBeenCalled();
      expect(view.queryByLabelText(/Clean generated outputs/)).toBeNull();
      expect(view.queryByRole("button", { name: "Measure storage" })).toBeNull();
    });

    test("cleanup blocks repeat actions and invalidates a size without starting another scan", async () => {
      confirmMock.mockResolvedValue(true);
      getStorageStatusesMock.mockResolvedValueOnce({
        kept: { status: "ok", allocatedBytes: 1048576 },
      });
      const cleanupResult = Promise.withResolvers<Result<{ ran: boolean }>>();
      runCleanupMock.mockReturnValueOnce(cleanupResult.promise);
      const view = openArchive();
      view.measure();
      await waitFor(() => expect(view.getByText("1.0MB")).toBeTruthy());
      const button = view.getByLabelText(/Clean generated outputs/) as HTMLButtonElement;
      fireEvent.click(button);
      await waitFor(() => expect(button.disabled).toBe(true));
      fireEvent.click(button);
      expect(runCleanupMock).toHaveBeenCalledTimes(1);
      cleanupResult.resolve({ success: true, data: { ran: true } });
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(view.queryByText("1.0MB")).toBeNull();
      expect(getStorageStatusesMock).toHaveBeenCalledTimes(1);
    });

    test("runs the cleanup only after the confirm dialog, and cancelling never calls it", async () => {
      const view = openArchive();
      const button = view.getByLabelText(`Clean generated outputs for workspace ${kept.name}`);
      fireEvent.click(button);

      // The dialog names the trust-relevant fact: the hook is project code.
      await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
      const [dialogOptions] = confirmMock.mock.calls[0] as unknown as [
        { title: string; description: string },
      ];
      expect(dialogOptions.title).toContain("cleanup hook");
      expect(dialogOptions.description).toContain(".xum/cleanup");

      // Cancelled: no hook ran, and the row is not marked cleaning.
      expect(runCleanupMock).not.toHaveBeenCalled();

      confirmMock.mockResolvedValue(true);
      fireEvent.click(button);
      await waitFor(() => expect(runCleanupMock).toHaveBeenCalledWith({ workspaceId: kept.id }));
    });

    test("reports when a cleanup finds no hooks to run", async () => {
      confirmMock.mockResolvedValue(true);
      runCleanupMock.mockResolvedValueOnce({ success: true, data: { ran: false } });
      const view = openArchive();
      fireEvent.click(view.getByLabelText(/Clean generated outputs/));
      const alert = await waitFor(() => view.getByRole("alert"));
      expect(alert.textContent).toContain("No .xum/cleanup hooks ran for this workspace");
    });

    test("shows an error when a cleanup fails", async () => {
      confirmMock.mockResolvedValue(true);
      runCleanupMock.mockResolvedValueOnce({ success: false, error: "gate refused" });
      const view = openArchive();
      fireEvent.click(view.getByLabelText(/Clean generated outputs/));
      const alert = await waitFor(() => view.getByRole("alert"));
      expect(alert.textContent).toContain("Failed to clean workspace");
      expect(alert.textContent).toContain("gate refused");
    });
  });
});
