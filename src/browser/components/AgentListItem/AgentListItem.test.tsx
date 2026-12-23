import "../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { installDom } from "../../../../tests/ui/dom";
import { APIContext } from "@/browser/contexts/API";
import { ThemeProvider } from "@/browser/contexts/ThemeContext";
import * as RealProjectContextModule from "@/browser/contexts/ProjectContext";
import type * as ReactDndModuleType from "react-dnd";
import type * as ReactDndHtml5BackendModuleType from "react-dnd-html5-backend";
import type * as WorkspaceUnreadModule from "@/browser/hooks/useWorkspaceUnread";
import type * as WorkspaceStoreModule from "@/browser/stores/WorkspaceStore";
import * as TooltipModule from "../Tooltip/Tooltip";
import * as WorkspaceStatusIndicatorModule from "../WorkspaceStatusIndicator/WorkspaceStatusIndicator";
import * as RealWorkspaceHeartbeatModalModule from "@/browser/components/WorkspaceHeartbeatModal";
import * as RealReactDndModule from "react-dnd";
import * as RealReactDndHtml5BackendModule from "react-dnd-html5-backend";
import * as RealWorkspaceTitleEditContextModule from "@/browser/contexts/WorkspaceTitleEditContext";
import * as RealContextMenuPositionModule from "@/browser/hooks/useContextMenuPosition";
import * as RealWorkspaceUnreadModule from "@/browser/hooks/useWorkspaceUnread";
import * as RealRuntimeStatusStoreModule from "@/browser/stores/RuntimeStatusStore";
import * as RealWorkspaceFallbackModelModule from "@/browser/hooks/useWorkspaceFallbackModel";
import * as RealWorkspaceStoreModule from "@/browser/stores/WorkspaceStore";
import { restoreModulesAfterSuite } from "../../../../tests/ui/moduleMocks";

// The heartbeat modal stub below replaces the modal's index module for the whole process.
// When an earlier suite has already linked that index (WorkspaceMenuBar renders the real
// modal), bun patches the live re-export binding, which also empties the modal's own module
// and blanks WorkspaceHeartbeatModal.test.tsx. Restore the real exports once this suite ends.
restoreModulesAfterSuite([
  ["@/browser/components/WorkspaceHeartbeatModal", { ...RealWorkspaceHeartbeatModalModule }],
]);
import type {
  AgentRowRenderMeta,
  WorkspaceDelegatedActivity,
  WorkspaceSubAgentsSummary,
} from "@/browser/utils/ui/workspaceFiltering";
import type { StreamAbortReasonSnapshot } from "@/common/types/stream";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import type { WorkspaceSelection } from "./AgentListItem";
import type { AgentListItem as AgentListItemComponent } from "./AgentListItem";

// Snapshot the real exports at file scope, before any test mocks the modules. Do not load second
// copies with require("...?real=1"): Bun's LCOV keeps only the last-loaded copy of a file, so a
// later second copy replaces the coverage that the module's own tests recorded in the shard.
const realProjectContext = { ...RealProjectContextModule };
const realWorkspaceTitleEditContext = { ...RealWorkspaceTitleEditContextModule };
const realContextMenuPosition = { ...RealContextMenuPositionModule };
const realWorkspaceUnread = { ...RealWorkspaceUnreadModule };
const realRuntimeStatusStore = { ...RealRuntimeStatusStoreModule };
const realWorkspaceFallbackModel = { ...RealWorkspaceFallbackModelModule };
const realWorkspaceStore = { ...RealWorkspaceStoreModule };

// Restore the provider contexts after the suite; partial row stubs must not
// replace the real contexts used by later full Settings renders.
restoreModulesAfterSuite([
  ["@/browser/contexts/ProjectContext", realProjectContext],
  // installAgentListItemTestDoubles() re-registers these from beforeEach with overridden
  // exports, and `mock.restore()` does not undo mock.module, so the overrides otherwise leak
  // into every later test file (#4639).
  ["react-dnd", { ...RealReactDndModule }],
  ["react-dnd-html5-backend", { ...RealReactDndHtml5BackendModule }],
  ["@/browser/contexts/WorkspaceTitleEditContext", realWorkspaceTitleEditContext],
  ["@/browser/hooks/useContextMenuPosition", realContextMenuPosition],
  ["@/browser/hooks/useWorkspaceUnread", realWorkspaceUnread],
  ["@/browser/stores/RuntimeStatusStore", realRuntimeStatusStore],
  ["@/browser/hooks/useWorkspaceFallbackModel", realWorkspaceFallbackModel],
  ["@/browser/stores/WorkspaceStore", realWorkspaceStore],
]);

let AgentListItem!: typeof AgentListItemComponent;

const TEST_WORKSPACE_ID = "workspace-archiving";
const TEST_WORKSPACE_TITLE = "Archiving Workspace";
const HEARTBEAT_INTERVAL_MS = 60_000;
const SUBAGENT_ROW_META: AgentRowRenderMeta = {
  depth: 1,
  rowKind: "subagent",
  connectorPosition: "single",
  sharedTrunkActiveThroughRow: false,
  sharedTrunkActiveBelowRow: false,
  isBranchActive: false,
  ancestorTrunks: [],
};
const FOLDED_ROW_META: AgentRowRenderMeta = {
  ...SUBAGENT_ROW_META,
  depth: 0,
  rowKind: "primary",
  isUnfolded: false,
};

type MockWorkspaceUnreadState = ReturnType<typeof WorkspaceUnreadModule.useWorkspaceUnread>;
type MockWorkspaceSidebarState = ReturnType<typeof WorkspaceStoreModule.useWorkspaceSidebarState>;

let latestUseDragSpec: (() => { item?: () => Record<string, unknown> }) | null = null;
let mockWorkspaceUnreadState: MockWorkspaceUnreadState;
let mockWorkspaceSidebarState: MockWorkspaceSidebarState;
let mockRowMenuOpen = false;

function createWorkspaceUnreadState(
  overrides: Partial<MockWorkspaceUnreadState> = {}
): MockWorkspaceUnreadState {
  return {
    isUnread: false,
    lastReadTimestamp: null,
    recencyTimestamp: null,
    ...overrides,
  };
}

function createWorkspaceSidebarState(
  overrides: Partial<MockWorkspaceSidebarState> = {}
): MockWorkspaceSidebarState {
  return {
    canInterrupt: false,
    isStarting: false,
    awaitingUserQuestion: false,
    lastAbortReason: null,
    currentModel: null,
    pendingStreamModel: null,
    recencyTimestamp: null,
    loadedSkills: [],
    skillLoadErrors: [],
    agentStatus: undefined,
    activeWorkflowRunCount: 0,
    activeBashMonitorCount: 0,
    activeBashExitWakeCount: 0,
    terminalActiveCount: 0,
    terminalSessionCount: 0,
    ...overrides,
  };
}

function makeHiddenSummary(
  overrides: Partial<WorkspaceSubAgentsSummary> = {}
): WorkspaceSubAgentsSummary {
  return {
    subAgentCount: 0,
    runningSubAgentCount: 0,
    queuedSubAgentCount: 0,
    runningWorkflowRunCount: 0,
    queuedWorkflowRunCount: 0,
    runningWorkflowAgentCount: 0,
    queuedWorkflowAgentCount: 0,
    workflowRunIds: new Set(),
    needsYouCount: 0,
    failedCount: 0,
    ...overrides,
  };
}

function createMetadata(
  overrides: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return {
    id: TEST_WORKSPACE_ID,
    name: "archiving-workspace",
    title: TEST_WORKSPACE_TITLE,
    projectName: "Project",
    projectPath: "/tmp/project",
    namedWorkspacePath: "/tmp/project/archiving-workspace",
    runtimeConfig: { type: "local" },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function createSystemAbortReason(): StreamAbortReasonSnapshot {
  return {
    reason: "system",
    at: Date.now(),
  };
}

function createHeartbeatMetadata(overrides: Partial<FrontendWorkspaceMetadata["heartbeat"]> = {}) {
  return createMetadata({
    heartbeat: { enabled: true, intervalMs: HEARTBEAT_INTERVAL_MS, ...overrides },
  });
}

function installAgentListItemTestDoubles() {
  const passthroughRef = <T,>(value: T): T => value;

  spyOn(TooltipModule, "Tooltip").mockImplementation(((props: { children: ReactNode }) => (
    <>{props.children}</>
  )) as unknown as typeof TooltipModule.Tooltip);
  spyOn(TooltipModule, "TooltipTrigger").mockImplementation(((props: { children: ReactNode }) => (
    <>{props.children}</>
  )) as unknown as typeof TooltipModule.TooltipTrigger);
  spyOn(TooltipModule, "TooltipContent").mockImplementation(((props: { children: ReactNode }) => (
    <>{props.children}</>
  )) as unknown as typeof TooltipModule.TooltipContent);
  spyOn(TooltipModule, "TooltipIfPresent").mockImplementation(((props: {
    children: ReactNode;
    tooltip?: string;
  }) => (
    <span data-testid="badge-tooltip" data-tooltip-content={props.tooltip}>
      {props.children}
    </span>
  )) as unknown as typeof TooltipModule.TooltipIfPresent);
  spyOn(WorkspaceStatusIndicatorModule, "WorkspaceStatusIndicator").mockImplementation(((props: {
    workspaceId: string;
  }) => (
    <div data-testid={`workspace-status-indicator-${props.workspaceId}`} />
  )) as unknown as typeof WorkspaceStatusIndicatorModule.WorkspaceStatusIndicator);

  /* eslint-disable @typescript-eslint/no-require-imports */
  const actualReactDnd = require("react-dnd?real=1") as typeof ReactDndModuleType;
  const actualReactDndHtml5Backend =
    require("react-dnd-html5-backend?real=1") as typeof ReactDndHtml5BackendModuleType;
  /* eslint-enable @typescript-eslint/no-require-imports */
  const actualProjectContext = realProjectContext;
  const actualWorkspaceTitleEditContext = realWorkspaceTitleEditContext;
  const actualContextMenuPosition = realContextMenuPosition;
  const actualWorkspaceUnread = realWorkspaceUnread;
  const actualRuntimeStatusStore = realRuntimeStatusStore;
  const actualWorkspaceFallbackModel = realWorkspaceFallbackModel;
  const actualWorkspaceStore = realWorkspaceStore;

  void mock.module("react-dnd", () => ({
    ...actualReactDnd,
    useDrag: (spec: () => { item?: () => Record<string, unknown> }) => {
      latestUseDragSpec = spec;
      return [{ isDragging: false }, passthroughRef, () => undefined] as const;
    },
    useDrop: () => [{ isPinnedReorderTarget: false }, passthroughRef] as const,
  }));

  void mock.module("react-dnd-html5-backend", () => ({
    ...actualReactDndHtml5Backend,
    getEmptyImage: () => new Image(),
  }));

  void mock.module("@/browser/contexts/ProjectContext", () => ({
    ...actualProjectContext,
    useProjectContext: () => ({
      getProjectConfig: () => undefined,
      userProjects: new Map(),
    }),
  }));

  void mock.module("@/browser/contexts/WorkspaceTitleEditContext", () => ({
    ...actualWorkspaceTitleEditContext,
    useTitleEdit: () => ({
      editingWorkspaceId: null,
      requestEdit: () => true,
      confirmEdit: () => Promise.resolve({ success: true }),
      cancelEdit: () => undefined,
      generatingTitleWorkspaceIds: new Set<string>(),
      wrapGenerateTitle: () => undefined,
    }),
  }));

  void mock.module("@/browser/components/WorkspaceHeartbeatModal", () => ({
    WorkspaceHeartbeatModal: () => null,
  }));

  void mock.module("@/browser/hooks/useContextMenuPosition", () => ({
    ...actualContextMenuPosition,
    useContextMenuPosition: () => ({
      position: null,
      isOpen: mockRowMenuOpen,
      onContextMenu: () => undefined,
      onOpenChange: () => undefined,
      touchHandlers: {
        onTouchStart: () => undefined,
        onTouchEnd: () => undefined,
        onTouchMove: () => undefined,
      },
      suppressClickIfLongPress: () => false,
      close: () => undefined,
    }),
  }));

  void mock.module("@/browser/hooks/useWorkspaceUnread", () => ({
    ...actualWorkspaceUnread,
    useWorkspaceUnread: () => mockWorkspaceUnreadState,
  }));

  void mock.module("@/browser/stores/RuntimeStatusStore", () => ({
    ...actualRuntimeStatusStore,
    useRuntimeStatus: () => null,
  }));

  void mock.module("@/browser/hooks/useWorkspaceFallbackModel", () => ({
    ...actualWorkspaceFallbackModel,
    useWorkspaceFallbackModel: () => "claude-sonnet-4-5",
  }));

  void mock.module("@/browser/stores/WorkspaceStore", () => ({
    ...actualWorkspaceStore,
    useWorkspaceSidebarState: () => mockWorkspaceSidebarState,
  }));
}

// Rows render without a backend: inject an unavailable API through the real context
// instead of mocking the API module (process-wide module mocks leak into later suites).
// Rows always render under the app's ThemeProvider, so the tests provide one too.
function RowProvidersWrapper(props: { children: ReactNode }) {
  return (
    <ThemeProvider forcedTheme="dark">
      <APIContext.Provider
        value={{
          api: null,
          status: "error",
          error: "API unavailable",
          authenticate: () => undefined,
          retry: () => undefined,
        }}
      >
        {props.children}
      </APIContext.Provider>
    </ThemeProvider>
  );
}

function renderWorkspaceItem(
  options: {
    metadata?: FrontendWorkspaceMetadata;
    isSelected?: boolean;
    isArchiving?: boolean;
    rowRenderMeta?: AgentRowRenderMeta;
    taskGroupHeaderTitle?: string;
    delegatedActivity?: WorkspaceDelegatedActivity;
    hiddenSubAgentsSummary?: WorkspaceSubAgentsSummary;
    getWorkflowRunName?: (runId: string) => string | undefined;
    onToggleSubAgents?: () => void;
    onSelectWorkspace?: (selection: WorkspaceSelection) => void;
    onArchiveWorkspace?: (workspaceId: string) => Promise<void>;
    projectBadgeName?: string;
    projectBadgeIcon?: string;
  } = {}
) {
  const metadata = options.metadata ?? createMetadata();
  const view = render(
    <AgentListItem
      metadata={metadata}
      projectPath={metadata.projectPath}
      projectName={metadata.projectName}
      projectBadgeName={options.projectBadgeName}
      projectBadgeIcon={options.projectBadgeIcon}
      isSelected={options.isSelected ?? false}
      isArchiving={options.isArchiving}
      rowRenderMeta={options.rowRenderMeta}
      taskGroupHeaderTitle={options.taskGroupHeaderTitle}
      delegatedActivity={options.delegatedActivity}
      hiddenSubAgentsSummary={options.hiddenSubAgentsSummary}
      getWorkflowRunName={options.getWorkflowRunName}
      onToggleSubAgents={options.onToggleSubAgents}
      onSelectWorkspace={options.onSelectWorkspace ?? (() => undefined)}
      onForkWorkspace={() => Promise.resolve()}
      onArchiveWorkspace={options.onArchiveWorkspace ?? (() => Promise.resolve())}
      onCancelCreation={() => Promise.resolve()}
    />,
    { wrapper: RowProvidersWrapper }
  );

  return {
    metadata,
    view,
    // Lazy: D8 title suppression changes the accessible name for group-member
    // rows, so only resolve the default lookup when a test actually uses it.
    get row() {
      return view.getByRole("button", {
        name: `${options.isArchiving ? "Archiving" : "Select"} workspace ${metadata.title ?? metadata.name}`,
      });
    },
  };
}

describe("AgentListItem", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
    mockWorkspaceUnreadState = createWorkspaceUnreadState();
    mockWorkspaceSidebarState = createWorkspaceSidebarState();
    mockRowMenuOpen = false;
    installAgentListItemTestDoubles();
    /* eslint-disable @typescript-eslint/no-require-imports */
    ({ AgentListItem } = require("./AgentListItem?agent-list-item-test=1") as {
      AgentListItem: typeof AgentListItemComponent;
    });
    /* eslint-enable @typescript-eslint/no-require-imports */
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
    mock.restore();
  });

  test("an avatar row shows the project's monogram and the full name in the shared tooltip", () => {
    // The 22px avatar shows one letter, so the shared tooltip must carry the whole
    // hierarchical "Parent / Sub" name.
    const badgeName = "parent Project With A Long Name / Frontend";
    const { view } = renderWorkspaceItem({ projectBadgeName: badgeName });

    const avatar = view.getByTestId(`workspace-project-avatar-${TEST_WORKSPACE_ID}`);
    expect(avatar.textContent).toBe("P");
    const tooltip = avatar.closest('[data-testid="badge-tooltip"]');
    expect(tooltip?.getAttribute("data-tooltip-content")).toBe(badgeName);
    // tests/ui drive the row menu through this label in both layouts.
    expect(
      view.getByRole("button", { name: `Workspace actions for ${TEST_WORKSPACE_TITLE}` })
    ).toBeTruthy();
  });

  test.each([
    {
      rowKind: "chat",
      renderRow: () =>
        renderWorkspaceItem({ projectBadgeName: "Project", projectBadgeIcon: "rocket" }).view,
      avatarTestId: `workspace-project-avatar-${TEST_WORKSPACE_ID}`,
    },
    {
      rowKind: "draft",
      renderRow: () =>
        render(
          <AgentListItem
            variant="draft"
            projectPath="/projects/demo"
            isSelected={false}
            projectBadgeName="Project"
            projectBadgeIcon="rocket"
            draft={{
              draftId: "icon-draft",
              draftNumber: 1,
              title: "Draft",
              promptPreview: "",
              onOpen: () => undefined,
              onDelete: () => undefined,
            }}
          />,
          { wrapper: RowProvidersWrapper }
        ),
      avatarTestId: "workspace-project-avatar-draft-icon-draft",
    },
  ])("a $rowKind avatar row shows the project's chosen icon instead of the monogram", (row) => {
    const view = row.renderRow();

    const avatar = view.getByTestId(row.avatarTestId);
    expect(avatar.querySelector("svg")).not.toBeNull();
    expect(avatar.textContent).toBe("");
  });

  test("an avatar row with an unknown icon name falls back to the monogram", () => {
    // config.json is hand-editable and a newer version may add icons this one lacks.
    const { view } = renderWorkspaceItem({
      projectBadgeName: "Project",
      projectBadgeIcon: "not-an-icon",
    });

    const avatar = view.getByTestId(`workspace-project-avatar-${TEST_WORKSPACE_ID}`);
    expect(avatar.querySelector("svg")).toBeNull();
    expect(avatar.textContent).toBe("P");
  });

  test("pinned rows show the inline pin icon only outside the avatar layout", () => {
    // Flat (avatar) rows show pinning by their Pinned section; grouped rows keep the icon.
    const metadata = createMetadata({ pinnedAt: "2026-01-01T00:00:00.000Z" });
    const grouped = renderWorkspaceItem({ metadata });
    expect(grouped.view.queryByRole("img", { name: "Pinned" })).not.toBeNull();
    cleanup();

    const flat = renderWorkspaceItem({ metadata, projectBadgeName: "Project" });
    expect(flat.view.getByTestId(`workspace-project-avatar-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(flat.view.queryByRole("img", { name: "Pinned" })).toBeNull();
  });

  test.each([
    { state: "unread idle", unread: true, sidebar: {}, dot: ".bg-surface-invert-secondary" },
    {
      state: "streaming",
      unread: false,
      sidebar: { canInterrupt: true },
      dot: ".workspace-status-dot-active",
    },
    {
      state: "question",
      unread: false,
      sidebar: { awaitingUserQuestion: true },
      dot: ".bg-border-pending",
    },
    {
      state: "error",
      unread: false,
      sidebar: { lastAbortReason: { reason: "system" as const, at: 0 } },
      dot: ".bg-content-destructive",
    },
    {
      state: "waiting",
      unread: false,
      sidebar: { activeBashMonitorCount: 1 },
      dot: ".bg-backgrounded",
    },
  ])("pinned avatar rows hide only the idle dot: $state", (testCase) => {
    const renderAvatarRow = (pinnedAt?: string) => {
      mockWorkspaceUnreadState = createWorkspaceUnreadState({ isUnread: testCase.unread });
      mockWorkspaceSidebarState = createWorkspaceSidebarState(testCase.sidebar);
      const { view } = renderWorkspaceItem({
        metadata: createMetadata({ pinnedAt }),
        projectBadgeName: "Project",
      });
      expect(view.getByTestId(`workspace-project-avatar-${TEST_WORKSPACE_ID}`)).toBeTruthy();
      return view.container.querySelector(testCase.dot);
    };

    expect(renderAvatarRow()).not.toBeNull();
    cleanup();
    const pinnedDot = renderAvatarRow("2026-01-01T00:00:00.000Z");
    if (testCase.state === "unread idle") {
      expect(pinnedDot).toBeNull();
    } else {
      expect(pinnedDot).not.toBeNull();
    }
  });

  test("falls back to the row's sub-project scope for drag section identity", () => {
    // Flat rows omit the sectionId prop (it also drives section indentation),
    // so the drag item must carry metadata.subProjectPath instead; drop zones
    // rely on it to treat same-section drops as no-ops.
    renderWorkspaceItem({
      metadata: createMetadata({ subProjectPath: "/tmp/project/features" }),
    });
    const item = latestUseDragSpec?.().item?.();
    expect(item?.workspaceId).toBe(TEST_WORKSPACE_ID);
    expect(item?.currentSectionId).toBe("/tmp/project/features");
  });

  test("suppresses best-of member titles that repeat the group header (D8)", () => {
    const candidate = renderWorkspaceItem({
      metadata: createMetadata({
        title: "Compare options",
        parentWorkspaceId: "parent",
        bestOf: { groupId: "g1", index: 0, total: 2 },
      }),
      taskGroupHeaderTitle: "Compare options",
    });
    expect(
      candidate.view.getByRole("button", { name: "Select workspace Candidate A" })
    ).toBeTruthy();
    expect(candidate.view.queryByText("Compare options")).toBeNull();
    cleanup();

    // A custom (differing) title still renders alongside the candidate label.
    const customTitle = renderWorkspaceItem({
      metadata: createMetadata({
        title: "My renamed run",
        parentWorkspaceId: "parent",
        bestOf: { groupId: "g1", index: 1, total: 2 },
      }),
      taskGroupHeaderTitle: "Compare options",
    });
    expect(
      customTitle.view.getByRole("button", {
        name: "Select workspace My renamed run, scope B",
      })
    ).toBeTruthy();
    expect(customTitle.view.getByText("My renamed run")).toBeTruthy();
    expect(customTitle.view.getByText("scope: B")).toBeTruthy();
  });

  test("shows workflow-only activity on idle workspace rows", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ activeWorkflowRunCount: 1 });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(rowView.getByText("Workflow running")).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("keeps sidebar status text while workflow-only activity drives the active dot", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunCount: 1,
      agentStatus: { emoji: "🔄", message: "Verifying workflow output" },
    });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(rowView.getByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(rowView.queryByText("Workflow running")).toBeNull();
  });

  test("shows armed background bash monitor activity on idle workspace rows", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ activeBashMonitorCount: 1 });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    // Waiting-on-monitor renders the backgrounded-blue dot (same pulse as the
    // active dot), NOT the green streaming dot — that ambiguity confused users.
    expect(row.querySelector(".bg-content-success")).toBeNull();
    expect(row.querySelector(".bg-backgrounded")).toBeTruthy();
    expect(rowView.getByText("Watching background bash")).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("shows the waiting dot and caption while a background bash will wake the idle workspace", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ activeBashExitWakeCount: 1 });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    expect(row.querySelector(".bg-content-success")).toBeNull();
    expect(row.querySelector(".bg-backgrounded")).toBeTruthy();
    expect(rowView.getByText("Waiting on background bash")).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("agent status text outranks the background bash caption but keeps the waiting dot", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeBashExitWakeCount: 1,
      agentStatus: { emoji: "⌛", message: "Merging when ready" },
    });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    expect(row.querySelector(".bg-backgrounded")).toBeTruthy();
    expect(rowView.getByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(rowView.queryByText("Waiting on background bash")).toBeNull();
  });

  test("armed monitor status outranks delegated activity text", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ activeBashMonitorCount: 1 });

    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 0,
        queuedCount: 1,
        workflowActiveCount: 0,
        workflowQueuedCount: 0,
      },
    });
    const rowView = within(row);

    // Own-workspace watching state wins over the delegated subtitle, mirroring
    // the workflow-status precedence.
    expect(rowView.getByText("Watching background bash")).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-delegated-activity-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("keeps sidebar status text while an armed monitor drives the waiting dot", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeBashMonitorCount: 1,
      agentStatus: { emoji: "⌛", message: "Awaiting PR readiness check" },
    });

    const { row } = renderWorkspaceItem();
    const rowView = within(row);

    expect(row.querySelector(".bg-content-success")).toBeNull();
    expect(row.querySelector(".bg-backgrounded")).toBeTruthy();
    expect(rowView.getByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(rowView.queryByText("Watching background bash")).toBeNull();
  });

  test("active streaming keeps the green dot even with an armed monitor", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      canInterrupt: true,
      activeBashMonitorCount: 1,
    });

    const { row } = renderWorkspaceItem();

    // Real streaming outranks the waiting-on-monitor blue.
    expect(row.querySelector(".bg-content-success")).toBeTruthy();
    expect(row.querySelector(".bg-backgrounded")).toBeNull();
  });

  test("shows active delegated workflow work on idle workspace rows", () => {
    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 2,
        queuedCount: 1,
        workflowActiveCount: 2,
        workflowQueuedCount: 1,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(rowView.getByText("Workflow running · 2 sub-agents active · 1 queued")).toBeTruthy();
    const descriptionId = row.getAttribute("aria-describedby");
    expect(descriptionId).toBe(`workspace-status-description-${TEST_WORKSPACE_ID}`);
    expect(document.getElementById(descriptionId ?? "")?.textContent).toContain(
      "Workflow running · 2 sub-agents active · 1 queued"
    );
    expect(rowView.queryByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("keeps coordinator streaming copy ahead of delegated workflow work", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ canInterrupt: true });

    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 1,
        queuedCount: 0,
        workflowActiveCount: 1,
        workflowQueuedCount: 0,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(rowView.getByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(rowView.queryByText("Workflow running · 1 sub-agent active")).toBeNull();
  });

  test("keeps coordinator streaming copy ahead of active delegated work", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ canInterrupt: true });

    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 1,
        queuedCount: 0,
        workflowActiveCount: 0,
        workflowQueuedCount: 0,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(rowView.getByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeTruthy();
    expect(rowView.queryByText("1 sub-agent active")).toBeNull();
  });

  test("keeps own question status ahead of delegated workflow work", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ awaitingUserQuestion: true });

    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 1,
        queuedCount: 0,
        workflowActiveCount: 1,
        workflowQueuedCount: 0,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".bg-border-pending.border-surface-sky")).toBeTruthy();
    expect(rowView.getByText("Xum has a few questions")).toBeTruthy();
    expect(rowView.queryByText("Workflow running · 1 sub-agent active")).toBeNull();
  });

  test("shows queued delegated workflow work without marking the row active", () => {
    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 0,
        queuedCount: 1,
        workflowActiveCount: 0,
        workflowQueuedCount: 1,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeNull();
    expect(rowView.getByText("Workflow queued · 1 sub-agent queued")).toBeTruthy();
  });

  test("keeps own system errors ahead of delegated workflow work", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      lastAbortReason: createSystemAbortReason(),
    });

    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 1,
        queuedCount: 0,
        workflowActiveCount: 1,
        workflowQueuedCount: 0,
      },
    });
    const rowView = within(row);

    expect(row.querySelector(".bg-content-destructive.border-surface-destructive")).toBeTruthy();
    expect(rowView.queryByText("Workflow running · 1 sub-agent active")).toBeNull();
  });

  test("summarizes hidden sub-agents with only the active count", () => {
    const { row } = renderWorkspaceItem({
      delegatedActivity: {
        activeCount: 1,
        queuedCount: 0,
        workflowActiveCount: 0,
        workflowQueuedCount: 0,
      },
      hiddenSubAgentsSummary: makeHiddenSummary({ subAgentCount: 3, runningSubAgentCount: 1 }),
    });
    const rowView = within(row);

    expect(row.querySelector(".workspace-status-dot-active")).toBeTruthy();
    const indicator = rowView.getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`);
    expect(indicator.textContent).toBe("1 sub-agent active");
    expect(indicator.querySelector("svg")).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-delegated-activity-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("summarizes a hidden workflow run with its name and agent count", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-1"],
      activeWorkflowRunCount: 1,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 5,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });
    const rowView = within(row);

    expect(rowView.getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent).toBe(
      "Deep Research running (5 agents)"
    );
    expect(rowView.queryByText("Workflow running")).toBeNull();
  });

  test("shows the workflow name and current step for a single running worker", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 1,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
        runningWorkflowStepTitle: "Implementer",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research · Implementer");
  });

  test("appends queued workers after the current step label", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 1,
        queuedWorkflowAgentCount: 2,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
        runningWorkflowStepTitle: "Implementer",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research · Implementer · 2 queued");
  });

  test("labels a lone gap-only run with its retained workflow name", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-gap"],
      activeWorkflowRunCount: 1,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary(),
      getWorkflowRunName: (runId) => (runId === "run-gap" ? "Deep Research" : undefined),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research running");
  });

  test("shows the hidden sub-agents summary while the coordinator itself streams", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      canInterrupt: true,
      agentStatus: { emoji: "🔄", message: "Validating and packaging" },
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({ subAgentCount: 2, runningSubAgentCount: 2 }),
    });
    const rowView = within(row);

    expect(rowView.getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent).toBe(
      "2 sub-agents active"
    );
    expect(rowView.queryByTestId(`workspace-status-indicator-${TEST_WORKSPACE_ID}`)).toBeNull();
    // The row's own streaming state still shows through the green dot.
    expect(row.querySelector(".bg-content-success")).toBeTruthy();
  });

  test("shows the hidden sub-agents summary over an armed bash monitor", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({ activeBashMonitorCount: 1 });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({ subAgentCount: 2, runningSubAgentCount: 2 }),
    });
    const rowView = within(row);

    expect(rowView.getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent).toBe(
      "2 sub-agents active"
    );
    expect(rowView.queryByText("Watching background bash")).toBeNull();
  });

  test("distinguishes queued from running hidden sub-agents", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        subAgentCount: 3,
        runningSubAgentCount: 1,
        queuedSubAgentCount: 2,
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("1 sub-agent active · 2 queued");
  });

  test("labels a workflow with only queued workers as queued, not running", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        queuedWorkflowRunCount: 1,
        queuedWorkflowAgentCount: 2,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research queued (2 agents)");
  });

  test("appends queued workflow workers after the running count", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 2,
        queuedWorkflowAgentCount: 1,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research running (2 agents) · 1 queued");
  });

  test("does not count queued-only runs in the running workflow label", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        queuedWorkflowRunCount: 1,
        runningWorkflowAgentCount: 2,
        queuedWorkflowAgentCount: 1,
        workflowRunIds: new Set(["run-1", "run-2"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research running (2 agents) · 1 queued");
  });

  test("keeps a workflow line through step gaps when only the run itself is active", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-1"],
      activeWorkflowRunCount: 1,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary(),
    });
    const rowView = within(row);

    const indicator = rowView.getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`);
    expect(indicator.textContent).toBe("Workflow running");
    expect(indicator.querySelector("svg")).toBeTruthy();
  });

  test("counts an own run in a step gap alongside a concurrent run's workers", () => {
    // run-2 is between steps (no live worker), so only the workspace's own
    // active run list knows about it; the label must not report just run-1.
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-1", "run-2"],
      activeWorkflowRunCount: 2,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 1,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("2 workflows running (1 agent)");
  });

  test("does not borrow a queued run's name for a gap-only running label", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-queued", "run-gap"],
      activeWorkflowRunCount: 2,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        queuedWorkflowRunCount: 1,
        queuedWorkflowAgentCount: 2,
        workflowRunIds: new Set(["run-queued"]),
        workflowName: "Deep Research",
      }),
      getWorkflowRunName: (runId) => (runId === "run-queued" ? "Deep Research" : undefined),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Workflow running · 2 queued");
  });

  test("shows running sub-agents ahead of a queued-only workflow", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        subAgentCount: 2,
        runningSubAgentCount: 1,
        queuedWorkflowRunCount: 1,
        queuedWorkflowAgentCount: 2,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("1 sub-agent active · Deep Research queued (2 agents)");
  });

  test("keeps a running workflow ahead of running sub-agents in the combined line", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      activeWorkflowRunIds: ["run-1"],
      activeWorkflowRunCount: 1,
    });

    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({
        subAgentCount: 2,
        runningSubAgentCount: 1,
        runningWorkflowRunCount: 1,
        runningWorkflowAgentCount: 3,
        workflowRunIds: new Set(["run-1"]),
        workflowName: "Deep Research",
      }),
    });

    expect(
      within(row).getByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`).textContent
    ).toBe("Deep Research running (3 agents) · 1 sub-agent active");
  });

  test("falls back to the normal status line when hidden sub-agents are all inactive", () => {
    const { row } = renderWorkspaceItem({
      hiddenSubAgentsSummary: makeHiddenSummary({ subAgentCount: 3 }),
    });
    const rowView = within(row);

    expect(rowView.queryByTestId(`workspace-hidden-subagents-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("keeps archiving feedback inline instead of rendering a secondary status row", () => {
    const { row } = renderWorkspaceItem({ isArchiving: true });
    const rowView = within(row);

    expect(
      rowView.getByTestId(`workspace-inline-archiving-status-${TEST_WORKSPACE_ID}`)
    ).toBeTruthy();
    expect(rowView.queryByTestId(`workspace-secondary-row-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("does not render a goal target pill in the workspace row", () => {
    mockWorkspaceSidebarState = createWorkspaceSidebarState({
      goal: {
        goalId: "11111111-1111-4111-8111-111111111111",
        status: "active",
        objective: "Ship goal budgets",
        budgetCents: 500,
        costCents: 125,
        turnsUsed: 4,
        turnCap: null,
        startedAtMs: Date.now(),
      },
    });

    const { row } = renderWorkspaceItem();

    expect(within(row).queryByTestId(`workspace-goal-pill-${TEST_WORKSPACE_ID}`)).toBeNull();
  });

  test("renders a heartbeat icon directly in the leading slot for seen rows", () => {
    const { row } = renderWorkspaceItem({
      metadata: createHeartbeatMetadata(),
    });
    const rowView = within(row);
    const heartbeatIcon = rowView.getByTestId("heartbeat-icon");

    expect(heartbeatIcon).toBeTruthy();
    expect(heartbeatIcon.parentElement?.className).toContain(
      "relative z-20 flex shrink-0 items-center justify-center self-center"
    );
    expect(heartbeatIcon.parentElement?.getAttribute("style")).toContain("width: 16px");
    expect(heartbeatIcon.parentElement?.getAttribute("style")).toContain("height: 16px");
    expect(
      rowView.queryByRole("button", { name: `Archive workspace ${TEST_WORKSPACE_TITLE}` })
    ).toBeNull();
  });

  // Archive is in every workspace's menu, sub-agents included; only the heartbeat icon stays
  // a created workspace's.
  test.each([
    {
      kind: "a created workspace shows",
      link: { creatorWorkspaceId: "creator" },
      showsHeartbeat: true,
    },
    {
      kind: "a sub-agent hides",
      link: { parentWorkspaceId: "creator", creatorWorkspaceId: "creator" },
      showsHeartbeat: false,
    },
  ])(
    "nested under its creator, $kind the heartbeat icon and keeps Archive",
    async ({ link, showsHeartbeat }) => {
      mockRowMenuOpen = true;
      const onArchiveWorkspace = mock(() => Promise.resolve());
      const { row } = renderWorkspaceItem({
        metadata: { ...createHeartbeatMetadata(), ...link },
        rowRenderMeta: SUBAGENT_ROW_META,
        onArchiveWorkspace,
      });
      // The open menu positions itself asynchronously.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(within(row).queryByTestId("heartbeat-icon") != null).toBe(showsHeartbeat);
      const archiveItem = Array.from(document.body.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Archive workspace")
      );
      expect(archiveItem != null).toBe(true);
      archiveItem?.click();
      expect(onArchiveWorkspace).toHaveBeenCalledTimes(1);
    }
  );

  describe("folding the rows nested under it", () => {
    test("the arrow toggles without opening the chat, by pointer or from the focused row", () => {
      const onToggleSubAgents = mock(() => undefined);
      const onSelectWorkspace = mock(() => undefined);
      const { row, view } = renderWorkspaceItem({
        rowRenderMeta: FOLDED_ROW_META,
        onToggleSubAgents,
        onSelectWorkspace,
      });
      expect(row.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(
        view.getByRole("button", { name: `Show sub-agents of ${TEST_WORKSPACE_TITLE}` })
      );
      expect(onToggleSubAgents).toHaveBeenCalledTimes(1);
      // Already folded: the left arrow has nothing to do.
      fireEvent.keyDown(row, { key: "ArrowLeft" });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(row, { key: "ArrowRight" });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(2);
      expect(onSelectWorkspace).not.toHaveBeenCalled();

      fireEvent.click(row);
      expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
      expect(onToggleSubAgents).toHaveBeenCalledTimes(2);
    });

    test("a click on the row of the open chat toggles instead of opening it again", () => {
      const onToggleSubAgents = mock(() => undefined);
      const onSelectWorkspace = mock(() => undefined);
      const { row } = renderWorkspaceItem({
        isSelected: true,
        rowRenderMeta: FOLDED_ROW_META,
        onToggleSubAgents,
        onSelectWorkspace,
      });
      fireEvent.click(row, { detail: 1 });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(1);
      expect(onSelectWorkspace).not.toHaveBeenCalled();
    });

    test("a double-click renames and leaves the rows as they were", () => {
      const onToggleSubAgents = mock(() => undefined);
      const { row } = renderWorkspaceItem({
        isSelected: true,
        rowRenderMeta: FOLDED_ROW_META,
        onToggleSubAgents,
      });
      // The first click opened the chat, so only the second one lands on a selected row.
      fireEvent.click(row, { detail: 2 });
      fireEvent.doubleClick(row, { detail: 2 });
      expect(onToggleSubAgents).not.toHaveBeenCalled();

      // On the open chat the first click toggles, and the rename toggles back.
      fireEvent.click(row, { detail: 1 });
      fireEvent.click(row, { detail: 2 });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(1);
      fireEvent.doubleClick(row, { detail: 2 });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(2);
    });

    test("a rename that starts on the arrow does not undo an earlier click", () => {
      const onToggleSubAgents = mock(() => undefined);
      const { row, view } = renderWorkspaceItem({
        isSelected: true,
        rowRenderMeta: FOLDED_ROW_META,
        onToggleSubAgents,
      });
      fireEvent.click(row, { detail: 1 });
      const arrow = view.getByRole("button", { name: /sub-agents of/ });
      fireEvent.click(arrow, { detail: 1 });
      fireEvent.click(row, { detail: 2 });
      fireEvent.doubleClick(row, { detail: 2 });
      expect(onToggleSubAgents).toHaveBeenCalledTimes(2);
    });

    test("on a phone a tap on the open chat's row still leads back to the chat", () => {
      const desktopWidth = window.innerWidth;
      window.innerWidth = 375;
      try {
        const onToggleSubAgents = mock(() => undefined);
        const onSelectWorkspace = mock(() => undefined);
        const { row } = renderWorkspaceItem({
          isSelected: true,
          rowRenderMeta: FOLDED_ROW_META,
          onToggleSubAgents,
          onSelectWorkspace,
        });
        fireEvent.click(row, { detail: 1 });
        expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
        expect(onToggleSubAgents).not.toHaveBeenCalled();
      } finally {
        window.innerWidth = desktopWidth;
      }
    });

    test("a row with nothing nested has no arrow", () => {
      const { row, view } = renderWorkspaceItem({
        rowRenderMeta: { ...FOLDED_ROW_META, isUnfolded: undefined },
        onToggleSubAgents: undefined,
      });
      expect(row.hasAttribute("aria-expanded")).toBe(false);
      expect(view.queryByRole("button", { name: /sub-agents of/ })).toBeNull();
    });

    test("a folded question reaches the row's dot and status line", () => {
      const { row } = renderWorkspaceItem({
        rowRenderMeta: FOLDED_ROW_META,
        hiddenSubAgentsSummary: makeHiddenSummary({ needsYouCount: 1, runningSubAgentCount: 2 }),
      });
      expect(row.textContent).toContain("1 needs you · 2 sub-agents active");
      expect(row.querySelector(".bg-border-pending")).toBeTruthy();
    });

    test("the row that hides the open chat names it", () => {
      const { row } = renderWorkspaceItem({
        rowRenderMeta: { ...FOLDED_ROW_META, foldedSelectionTitle: "Write tests" },
        hiddenSubAgentsSummary: makeHiddenSummary({ runningSubAgentCount: 2 }),
      });
      expect(
        within(row).getByTestId(`workspace-folded-selection-${TEST_WORKSPACE_ID}`).textContent
      ).toBe("Write tests");
      expect(row.getAttribute("aria-current")).toBeNull();
    });
  });

  test.each([
    ["heartbeat is disabled", createHeartbeatMetadata({ enabled: false })],
    ["heartbeat settings are missing", createMetadata()],
  ])("does not render a heartbeat icon fallback when %s", (_name, metadata) => {
    const { row } = renderWorkspaceItem({ metadata });

    expect(within(row).queryByTestId("heartbeat-icon")).toBeNull();
  });

  test("keeps the unread idle status dot when heartbeat is enabled", () => {
    mockWorkspaceUnreadState = createWorkspaceUnreadState({ isUnread: true });

    const { row } = renderWorkspaceItem({
      metadata: createHeartbeatMetadata(),
    });

    expect(within(row).queryByTestId("heartbeat-icon")).toBeNull();
    expect(row.querySelector(".bg-surface-invert-secondary.border-surface-tertiary")).toBeTruthy();
  });

  test("keeps the secondary status row mounted through a quick create-to-stream handoff", () => {
    const metadata = createMetadata({ isInitializing: true });
    const renderItem = () => (
      <AgentListItem
        metadata={metadata}
        projectPath={metadata.projectPath}
        projectName={metadata.projectName}
        isSelected={false}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
    );
    const view = render(renderItem(), { wrapper: RowProvidersWrapper });
    const getRow = () =>
      view.container.querySelector<HTMLElement>(
        `[data-workspace-id="${metadata.id}"][role="button"]`
      );
    const getSecondaryRow = () => view.queryByTestId(`workspace-secondary-row-${metadata.id}`);

    const assertRowStaysActive = () => {
      expect(getSecondaryRow()).toBeTruthy();
      const row = getRow();
      expect(row).toBeTruthy();
      expect(row?.querySelector(".workspace-status-dot-active")).toBeTruthy();
    };

    assertRowStaysActive();

    metadata.isInitializing = false;
    mockWorkspaceSidebarState = createWorkspaceSidebarState();
    view.rerender(renderItem());

    assertRowStaysActive();

    mockWorkspaceSidebarState = createWorkspaceSidebarState({ canInterrupt: true });
    view.rerender(renderItem());

    assertRowStaysActive();
  });

  test.each([
    {
      name: "active rows",
      sidebarState: createWorkspaceSidebarState({ canInterrupt: true }),
      expectedSelector: ".workspace-status-dot-active",
      expectedText: null,
    },
    {
      name: "starting rows",
      sidebarState: createWorkspaceSidebarState({ isStarting: true }),
      expectedSelector: ".workspace-status-dot-active",
      expectedText: null,
    },
    {
      name: "question rows",
      sidebarState: createWorkspaceSidebarState({ awaitingUserQuestion: true }),
      expectedSelector: ".bg-border-pending.border-surface-sky",
      expectedText: "Xum has a few questions",
    },
    {
      name: "error rows",
      sidebarState: createWorkspaceSidebarState({ lastAbortReason: createSystemAbortReason() }),
      expectedSelector: ".bg-content-destructive.border-surface-destructive",
      expectedText: null,
    },
  ])(
    "leaves $name unchanged when heartbeat is enabled",
    ({ sidebarState, expectedSelector, expectedText }) => {
      mockWorkspaceSidebarState = sidebarState;

      const { row } = renderWorkspaceItem({
        metadata: createMetadata({
          heartbeat: { enabled: true, intervalMs: HEARTBEAT_INTERVAL_MS },
        }),
      });

      expect(within(row).queryByTestId("heartbeat-icon")).toBeNull();
      expect(row.querySelector(expectedSelector)).toBeTruthy();
      if (expectedText) {
        expect(within(row).getByText(expectedText)).toBeTruthy();
      }
    }
  );
});
