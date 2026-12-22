import "../../../../tests/ui/dom";

import React, { type ComponentProps, type PropsWithChildren } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import * as ReactDndModule from "react-dnd";
import * as ReactDndHtml5BackendModule from "react-dnd-html5-backend";
import * as LazyHexColorPickerModule from "@/browser/components/LazyHexColorPicker/LazyHexColorPicker";
import { installDom } from "../../../../tests/ui/dom";
import { EXPANDED_PROJECTS_KEY } from "@/common/constants/storage";
import { CUSTOM_EVENTS, createCustomEvent } from "@/common/constants/events";
import { getAppConfigStore } from "@/browser/stores/AppConfigStore";
import type * as CreationDraftStoreModuleExports from "@/browser/stores/CreationDraftStore";
import type { UserPreferences } from "@/common/config/schemas/userPreferences";
import {
  SCRATCH_PROJECT_CONFIG_KEY,
  SCRATCH_PROJECT_NAME,
  SCRATCH_SIDEBAR_SECTION_ID,
} from "@/common/constants/scratch";
import { MULTI_PROJECT_SIDEBAR_SECTION_ID } from "@/common/constants/multiProject";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type {
  AgentRowRenderMeta,
  WorkspaceSubAgentsSummary,
} from "@/browser/utils/ui/workspaceFiltering";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import * as DesktopTitlebarModule from "@/browser/hooks/useDesktopTitlebar";
import * as ThemeContextModule from "@/browser/contexts/ThemeContext";
import * as APIModule from "@/browser/contexts/API";
import * as ConfirmDialogContextModule from "@/browser/contexts/ConfirmDialogContext";
import * as ProjectContextModule from "@/browser/contexts/ProjectContext";
import * as RouterContextModule from "@/browser/contexts/RouterContext";
import * as SettingsContextModule from "@/browser/contexts/SettingsContext";
import * as WorkspaceContextModule from "@/browser/contexts/WorkspaceContext";
import * as WorkspaceFallbackModelModule from "@/browser/hooks/useWorkspaceFallbackModel";
import * as WorkspaceUnreadModule from "@/browser/hooks/useWorkspaceUnread";
import * as WorkspaceStoreModule from "@/browser/stores/WorkspaceStore";
import * as ExperimentsModule from "@/browser/hooks/useExperiments";
import * as PopoverErrorHookModule from "@/browser/hooks/usePopoverError";
import * as TooltipModule from "../Tooltip/Tooltip";
import * as ConfirmationModalModule from "../ConfirmationModal/ConfirmationModal";
import * as ProjectDeleteConfirmationModalModule from "../ProjectDeleteConfirmationModal/ProjectDeleteConfirmationModal";
import * as PopoverErrorModule from "../PopoverError/PopoverError";
import * as SectionHeaderModule from "../SectionHeader/SectionHeader";
import * as WorkspaceSectionDropZoneModule from "../WorkspaceSectionDropZone/WorkspaceSectionDropZone";
import * as WorkspaceDragLayerModule from "../WorkspaceDragLayer/WorkspaceDragLayer";
import { updatePersistedState } from "@/browser/hooks/usePersistedState";
import type ProjectSidebarComponent from "./ProjectSidebar";
import type * as AgentListItemModuleExports from "@/browser/components/AgentListItem/AgentListItem";
import type * as WorkspaceStatusIndicatorModuleExports from "../WorkspaceStatusIndicator/WorkspaceStatusIndicator";
import * as RealPositionedMenuModule from "@/browser/components/PositionedMenu/PositionedMenu";
import * as RealContextMenuPositionModule from "@/browser/hooks/useContextMenuPosition";
import { restoreModulesAfterSuite } from "../../../../tests/ui/moduleMocks";
import { createTestApiClient } from "@/browser/testUtils";

const agentItemTestId = (workspaceId: string) => `agent-item-${workspaceId}`;
const toggleButtonLabel = (workspaceId: string) => `toggle-completed-${workspaceId}`;

function TestWrapper(props: PropsWithChildren) {
  return <>{props.children}</>;
}

const ProviderIconSvgStub = (props: React.SVGProps<SVGSVGElement>) => (
  <svg data-testid="provider-icon-mock" {...props} />
);

const PROVIDER_ICON_SVG_PATHS = [
  "@/browser/assets/icons/anthropic.svg?react",
  "@/browser/assets/icons/openai.svg?react",
  "@/browser/assets/icons/google.svg?react",
  "@/browser/assets/icons/xai.svg?react",
  "@/browser/assets/icons/openrouter.svg?react",
  "@/browser/assets/icons/ollama.svg?react",
  "@/browser/assets/icons/deepseek.svg?react",
  "@/browser/assets/icons/moonshotai.svg?react",
  "@/browser/assets/icons/zai.svg?react",
  "@/browser/assets/icons/aws.svg?react",
  "@/browser/assets/icons/github.svg?react",
  "@/browser/assets/icons/coder.svg?react",
] as const;

// installProjectSidebarTestDoubles() registers module mocks from setup hooks, and `mock.restore()`
// in cleanup does not undo mock.module, so restore the real modules once the suite ends; they
// otherwise leak into every later test file in the bun process (#4639).
restoreModulesAfterSuite([
  ["@/browser/hooks/useContextMenuPosition", { ...RealContextMenuPositionModule }],
  ["@/browser/components/PositionedMenu/PositionedMenu", { ...RealPositionedMenuModule }],
]);
// AgentListItem and the SVGs (logos, provider icons) are restored lazily instead: loading them
// (or AgentListItem's SVG icons) while this file's module graph is being evaluated makes bun's
// warm transpiler cache parse the SVG assets as JSX ("Legacy HTML comments not implemented").
// The query-suffixed AgentListItem is the same real instance the real-row tests render. Without
// svgr, bun test's real `?react` SVG module is the file loader's `{ default: <asset path> }`.
function realAgentListItemModule(): typeof AgentListItemModuleExports {
  /* eslint-disable @typescript-eslint/no-require-imports */
  return require("../AgentListItem/AgentListItem?project-sidebar-real-row=1") as typeof AgentListItemModuleExports;
  /* eslint-enable @typescript-eslint/no-require-imports */
}
afterAll(() => {
  for (const svgPath of [
    "@/browser/assets/logos/xum-logo-dark.svg?react",
    "@/browser/assets/logos/xum-logo-light.svg?react",
    ...PROVIDER_ICON_SVG_PATHS,
  ]) {
    void mock.module(svgPath, () => ({
      default: Bun.resolveSync(svgPath.replace(/\?react$/, ""), import.meta.dir),
    }));
  }
  const realAgentListItem = { ...realAgentListItemModule() };
  void mock.module("@/browser/components/AgentListItem/AgentListItem", () => realAgentListItem);
});

function installProviderIconSvgMocks() {
  for (const svgPath of PROVIDER_ICON_SVG_PATHS) {
    void mock.module(svgPath, () => ({
      __esModule: true,
      default: ProviderIconSvgStub,
    }));
  }
}

const passthroughRef = <T,>(value: T): T => value;

function resolveVoidResult() {
  return Promise.resolve({ success: true as const, data: undefined });
}

function resolveArchiveResult(
  result: { kind: "archived" } | { kind: "confirm-lossy-untracked-files"; paths: string[] } = {
    kind: "archived",
  }
) {
  return Promise.resolve({ success: true as const, data: result });
}

function resolveArchivePreflight(
  result: { kind: "ready" } | { kind: "confirm-lossy-untracked-files"; paths: string[] } = {
    kind: "ready",
  }
) {
  return Promise.resolve({ success: true as const, data: result });
}

type ArchiveConfirmationResult =
  | { kind: "archived" }
  | { kind: "confirm-lossy-untracked-files"; paths: string[] };
type ArchivePreflightConfirmationResult =
  | { kind: "ready" }
  | { kind: "confirm-lossy-untracked-files"; paths: string[] };
interface ArchiveWorkspaceActionResult {
  success: boolean;
  error?: string;
  data?: ArchiveConfirmationResult;
}
interface ArchivePreflightActionResult {
  success: boolean;
  error?: string;
  data?: ArchivePreflightConfirmationResult;
}

interface MockAgentListItemProps {
  metadata?: FrontendWorkspaceMetadata;
  draft?: {
    draftId: string;
    title?: string;
  };
  depth?: number;
  rowRenderMeta?: AgentRowRenderMeta;
  projectBadgeName?: string;
  projectBadgeColor?: string;
  projectBadgeIcon?: string;
  delegatedActivity?: { activeCount: number; queuedCount: number };
  hiddenSubAgentsSummary?: WorkspaceSubAgentsSummary;
  getWorkflowRunName?: (runId: string) => string | undefined;
  subAgentConnectorLayout?: "default" | "task-group-member";
  completedChildrenExpanded?: boolean;
  onToggleCompletedChildren?: (workspaceId: string) => void;
  onArchiveWorkspace?: (workspaceId: string, button: HTMLElement) => Promise<void>;
  onCancelCreation?: (workspaceId: string) => Promise<void>;
}

type HexColorPickerProps = ComponentProps<typeof LazyHexColorPickerModule.LazyHexColorPicker>;

let renderRealAgentListItems = false;
let latestArchiveWorkspaceHandler:
  | ((workspaceId: string, button: HTMLElement) => Promise<void>)
  | null = null;
let latestCancelCreationHandler: ((workspaceId: string) => Promise<void>) | null = null;

let ProjectSidebar!: typeof ProjectSidebarComponent;
let preflightArchiveWorkspaceMock = mock(
  (_workspaceId: string): Promise<ArchivePreflightActionResult> => resolveArchivePreflight()
);
let archiveWorkspaceActionMock = mock(
  (
    _workspaceId: string,
    _options?: { acknowledgedUntrackedPaths?: string[] }
  ): Promise<ArchiveWorkspaceActionResult> => resolveArchiveResult()
);
let settingsOpenMock = mock(() => undefined);
let confirmDialogMock = mock(() => Promise.resolve(true));
let archivePopoverShowErrorMock = mock(
  (_workspaceId: string, _error: string, _anchor?: { top: number; left: number }) => undefined
);

let interruptibleWorkspaceIds = new Set<string>();
let monitoredWorkspaceIds = new Set<string>();
let exitWakeWorkspaceIds = new Set<string>();
let workspaceStoreSubscriptions = new Map<string, () => void>();
let activeWorkflowRunIdsByWorkspaceId = new Map<string, string[]>();

function setupProjectSidebarDom(projectPath = "/projects/demo-project") {
  cleanupDom = installDom();
  window.localStorage.clear();
  window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify([projectPath]));
  settingsOpenMock = mock(() => undefined);
  projectContextValue = createProjectContextValue({
    userProjects: new Map([[projectPath, { workspaces: [] }]]),
  });
  interruptibleWorkspaceIds = new Set();
  monitoredWorkspaceIds = new Set();
  exitWakeWorkspaceIds = new Set();
  workspaceStoreSubscriptions = new Map();
  activeWorkflowRunIdsByWorkspaceId = new Map();
  installProjectSidebarTestDoubles();
}

function setSidebarPreferences(ui: NonNullable<UserPreferences["ui"]>) {
  getAppConfigStore().updateOptimistically({ userPreferences: { ui } });
}

function cleanupProjectSidebarDom() {
  cleanup();
  getAppConfigStore().updateOptimistically({ userPreferences: undefined });
  cleanupDom?.();
  cleanupDom = null;
  mock.restore();
}

function renderProjectSidebarForWorkspace(
  workspace: FrontendWorkspaceMetadata,
  projectPath = "/projects/demo-project"
) {
  projectContextValue = createProjectContextValue({
    userProjects: new Map([
      [projectPath, { workspaces: [{ path: workspace.namedWorkspacePath }] }],
    ]),
  });

  return render(
    <ProjectSidebar
      collapsed={false}
      onToggleCollapsed={() => undefined}
      sortedWorkspacesByProject={new Map([[projectPath, [workspace]]])}
      workspaceRecency={{ [workspace.id]: Date.now() }}
    />
  );
}

function mockWorkspaceActions(
  actions: Partial<ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>>
) {
  spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
    () =>
      ({
        archivingWorkspaceIds: new Set<string>(),
        selectedWorkspace: null,
        setSelectedWorkspace: () => undefined,
        removeWorkspace: () => Promise.resolve({ success: true }),
        updateWorkspaceTitle: () => Promise.resolve({ success: true }),
        refreshWorkspaceMetadata: () => Promise.resolve(),
        pendingNewWorkspaceProject: null,
        pendingNewWorkspaceDraftId: null,
        workspaceDraftsByProject: {},
        workspaceDraftPromotionsByProject: {},
        createWorkspaceDraft: () => undefined,
        openWorkspaceDraft: () => undefined,
        deleteWorkspaceDraft: () => undefined,
        ...actions,
      }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
  );
}

function createProjectContextValue(
  overrides: Partial<ProjectContextModule.ProjectContext> = {}
): ProjectContextModule.ProjectContext {
  return {
    userProjects: new Map(),
    systemProjectPath: null,
    resolveProjectPath: () => null,
    getProjectConfig: () => undefined,
    loading: false,
    loaded: true,
    loadError: null,
    refreshProjects: () => Promise.resolve(),
    addProject: () => undefined,
    removeProject: () => Promise.resolve({ success: true }),
    getRemovalBlockers: () => Promise.resolve({ activeCount: 0, archivedCount: 0 }),
    isProjectCreateModalOpen: false,
    openProjectCreateModal: () => undefined,
    closeProjectCreateModal: () => undefined,
    workspaceModalState: {
      isOpen: false,
      projectPath: null,
      projectName: "",
      branches: [],
      defaultTrunkBranch: undefined,
      loadErrorMessage: null,
      isLoading: false,
    },
    openWorkspaceModal: () => Promise.resolve(),
    closeWorkspaceModal: () => undefined,
    getBranchesForProject: () => Promise.resolve({ branches: [], recommendedTrunk: null }),
    getSecrets: () => Promise.resolve([]),
    updateSecrets: () => Promise.resolve(),
    updateDisplayName: () => resolveVoidResult(),
    updateColor: () => resolveVoidResult(),
    updateIcon: () => resolveVoidResult(),
    updateCustomInstructions: () => resolveVoidResult(),
    updateCodeWorkspaceSyncPath: () => resolveVoidResult(),
    assignWorkspaceToSubProject: () => resolveVoidResult(),
    hasAnyProject: false,
    resolveNewChatProjectPath: () => null,
    ...overrides,
  };
}

let projectContextValue = createProjectContextValue();

function installProjectSidebarTestDoubles() {
  renderRealAgentListItems = false;
  archivePopoverShowErrorMock = mock(
    (_workspaceId: string, _error: string, _anchor?: { top: number; left: number }) => undefined
  );
  preflightArchiveWorkspaceMock = mock(
    (_workspaceId: string): Promise<ArchivePreflightActionResult> => resolveArchivePreflight()
  );
  archiveWorkspaceActionMock = mock(
    (
      _workspaceId: string,
      _options?: { acknowledgedUntrackedPaths?: string[] }
    ): Promise<ArchiveWorkspaceActionResult> => resolveArchiveResult()
  );
  confirmDialogMock = mock(() => Promise.resolve(true));
  latestArchiveWorkspaceHandler = null;
  latestCancelCreationHandler = null;
  void mock.module("@/browser/assets/logos/xum-logo-dark.svg?react", () => ({
    __esModule: true,
    default: () => <svg data-testid="xum-logo-dark" />,
  }));
  void mock.module("@/browser/assets/logos/xum-logo-light.svg?react", () => ({
    __esModule: true,
    default: () => <svg data-testid="xum-logo-light" />,
  }));
  void mock.module("@/browser/components/AgentListItem/AgentListItem", () => ({
    AgentListItem: (props: MockAgentListItemProps) => {
      if (props.draft) {
        return (
          <div
            data-testid={`draft-item-${props.draft.draftId}`}
            data-project-badge-icon={props.projectBadgeIcon}
          >
            {props.draft.title ?? "Draft"}
            {props.projectBadgeName != null && <span>{props.projectBadgeName}</span>}
          </div>
        );
      }

      if (!props.metadata) {
        return null;
      }
      const metadata = props.metadata;

      if (renderRealAgentListItems) {
        const ActualAgentListItem = realAgentListItemModule()
          .AgentListItem as unknown as React.ComponentType<Record<string, unknown>>;
        return <ActualAgentListItem {...(props as unknown as Record<string, unknown>)} />;
      }

      const hasCompletedChildren =
        (props.rowRenderMeta?.hasHiddenCompletedChildren ?? false) ||
        (props.rowRenderMeta?.visibleCompletedChildrenCount ?? 0) > 0;

      const displayTitle = metadata.title ?? metadata.name;

      latestArchiveWorkspaceHandler = props.onArchiveWorkspace ?? null;
      latestCancelCreationHandler = props.onCancelCreation ?? null;

      return (
        <div
          data-testid={agentItemTestId(metadata.id)}
          data-depth={String(props.depth ?? -1)}
          data-visible-parent={props.rowRenderMeta?.visibleParentWorkspaceId ?? ""}
          data-shared-through={String(props.rowRenderMeta?.sharedTrunkActiveThroughRow ?? false)}
          data-shared-below={String(props.rowRenderMeta?.sharedTrunkActiveBelowRow ?? false)}
          data-row-kind={props.rowRenderMeta?.rowKind ?? "unknown"}
          data-connector-layout={props.subAgentConnectorLayout ?? "default"}
          data-project-badge-color={props.projectBadgeColor}
          data-project-badge-icon={props.projectBadgeIcon}
          data-completed-expanded={String(props.completedChildrenExpanded ?? false)}
          data-delegated-active={String(props.delegatedActivity?.activeCount ?? 0)}
          data-delegated-queued={String(props.delegatedActivity?.queuedCount ?? 0)}
          data-hidden-subagents={
            props.hiddenSubAgentsSummary
              ? JSON.stringify(props.hiddenSubAgentsSummary, (_key, value: unknown) =>
                  value instanceof Set
                    ? [...value]
                    : value instanceof Map
                      ? Object.fromEntries(value as Map<string, string>)
                      : value
                )
              : undefined
          }
          data-run-names={JSON.stringify(
            (activeWorkflowRunIdsByWorkspaceId.get(metadata.id) ?? []).map(
              (runId: string) => props.getWorkflowRunName?.(runId) ?? null
            )
          )}
        >
          <span>{displayTitle}</span>
          {props.projectBadgeName != null ? <span>{props.projectBadgeName}</span> : null}
          {hasCompletedChildren && props.onToggleCompletedChildren ? (
            <button
              type="button"
              aria-label={toggleButtonLabel(metadata.id)}
              onClick={() => props.onToggleCompletedChildren?.(metadata.id)}
            >
              Toggle completed children
            </button>
          ) : null}
          {props.onArchiveWorkspace ? (
            <button
              type="button"
              aria-label={`archive-${metadata.id}`}
              onClick={(event) => {
                void props.onArchiveWorkspace?.(metadata.id, event.currentTarget);
              }}
            >
              Archive workspace
            </button>
          ) : null}
        </div>
      );
    },
  }));
  void mock.module("@/browser/hooks/useContextMenuPosition", () => ({
    useContextMenuPosition: () => {
      const [isOpen, setIsOpen] = React.useState(false);
      const [position, setPosition] = React.useState<{ x: number; y: number } | null>(null);

      return {
        position,
        isOpen,
        onContextMenu: (event: {
          preventDefault?: () => void;
          stopPropagation?: () => void;
          clientX?: number;
          clientY?: number;
        }) => {
          event.preventDefault?.();
          event.stopPropagation?.();
          setPosition({ x: event.clientX ?? 0, y: event.clientY ?? 0 });
          setIsOpen(true);
        },
        onOpenChange: (open: boolean) => {
          setIsOpen(open);
        },
        touchHandlers: {
          onTouchStart: () => undefined,
          onTouchEnd: () => undefined,
          onTouchMove: () => undefined,
        },
        suppressClickIfLongPress: () => false,
        close: () => {
          setIsOpen(false);
        },
      };
    },
  }));
  const fallbackPopoverError = {
    error: null,
    showError: mock(() => undefined),
    clearError: mock(() => undefined),
  };
  const popoverErrors = [
    {
      error: null,
      showError: archivePopoverShowErrorMock,
      clearError: mock(() => undefined),
    },
    fallbackPopoverError,
    fallbackPopoverError,
    fallbackPopoverError,
    fallbackPopoverError,
    fallbackPopoverError,
  ];
  let popoverErrorIndex = 0;
  spyOn(PopoverErrorHookModule, "usePopoverError").mockImplementation(
    () => popoverErrors[popoverErrorIndex++] ?? fallbackPopoverError
  );
  spyOn(ReactDndModule, "DndProvider").mockImplementation(
    TestWrapper as unknown as typeof ReactDndModule.DndProvider
  );
  spyOn(ReactDndModule, "useDrag").mockImplementation(
    (() =>
      [
        { isDragging: false },
        passthroughRef,
        () => undefined,
      ] as const) as unknown as typeof ReactDndModule.useDrag
  );
  spyOn(ReactDndModule, "useDrop").mockImplementation(
    (() => [{ isOver: false }, passthroughRef] as const) as unknown as typeof ReactDndModule.useDrop
  );
  spyOn(ReactDndModule, "useDragLayer").mockImplementation((() => ({
    isDragging: false,
    item: null,
    currentOffset: null,
  })) as unknown as typeof ReactDndModule.useDragLayer);
  spyOn(ReactDndHtml5BackendModule, "getEmptyImage").mockImplementation(() => new Image());
  // Mock the lazy wrapper, not react-colorful: React.lazy keeps the first export it resolves for
  // the whole process, so a per-test spy on react-colorful only reaches the first test (#6982).
  spyOn(LazyHexColorPickerModule, "LazyHexColorPicker").mockImplementation(((
    props: HexColorPickerProps
  ) => (
    <button
      type="button"
      data-testid="hex-color-picker"
      onClick={() => {
        props.onChange?.("#123456");
      }}
    >
      mock color picker
    </button>
  )) as typeof LazyHexColorPickerModule.LazyHexColorPicker);

  spyOn(DesktopTitlebarModule, "isDesktopMode").mockImplementation(() => false);
  spyOn(ThemeContextModule, "useTheme").mockImplementation(() => ({
    theme: "light",
    themePreference: "light",
    setTheme: () => undefined,
    toggleTheme: () => undefined,
    isForced: false,
  }));
  spyOn(APIModule, "useAPI").mockImplementation(() => ({
    api: null,
    status: "error",
    error: "API unavailable",
    authenticate: () => undefined,
    retry: () => undefined,
  }));
  spyOn(ConfirmDialogContextModule, "useConfirmDialog").mockImplementation(() => ({
    confirm: confirmDialogMock,
  }));
  spyOn(ProjectContextModule, "useProjectContext").mockImplementation(() => projectContextValue);
  spyOn(RouterContextModule, "useRouter").mockImplementation(() => ({
    navigateToWorkspace: () => undefined,
    navigateToProject: () => undefined,
    navigateToHome: () => undefined,
    navigateToSettings: () => undefined,
    navigateFromSettings: () => undefined,
    navigateToAnalytics: () => undefined,
    navigateFromAnalytics: () => undefined,
    navigateBack: () => undefined,
    navigateForward: () => undefined,
    usesBrowserHistory: false,
    currentWorkspaceId: null,
    currentSettingsSection: null,
    currentSettingsSectionless: false,
    currentProjectId: null,
    currentProjectPathFromState: null,
    pendingSectionId: null,
    pendingDraftId: null,
    isAnalyticsOpen: false,
  }));
  spyOn(SettingsContextModule, "useSettings").mockImplementation(() => ({
    isOpen: false,
    activeSection: "general",
    open: settingsOpenMock,
    close: () => undefined,
    setActiveSection: () => undefined,
    registerOnClose: () => () => undefined,
    providersExpandedProvider: null,
    setProvidersExpandedProvider: () => undefined,
    providersStartCoderLogin: false,
    setProvidersStartCoderLogin: () => undefined,
    runtimesProjectPath: null,
    setRuntimesProjectPath: () => undefined,
    secretsProjectPath: null,
    setSecretsProjectPath: () => undefined,
    instructionsProjectPath: null,
    setInstructionsProjectPath: () => undefined,
    openedWithoutSection: false,
  }));
  spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
    () =>
      ({
        archivingWorkspaceIds: new Set<string>(),
        selectedWorkspace: null,
        setSelectedWorkspace: () => undefined,
        preflightArchiveWorkspace: preflightArchiveWorkspaceMock,
        archiveWorkspace: archiveWorkspaceActionMock,
        removeWorkspace: () => Promise.resolve({ success: true }),
        updateWorkspaceTitle: () => Promise.resolve({ success: true }),
        refreshWorkspaceMetadata: () => Promise.resolve(),
        pendingNewWorkspaceProject: null,
        pendingNewWorkspaceDraftId: null,
        workspaceDraftsByProject: {},
        workspaceDraftPromotionsByProject: {},
        createWorkspaceDraft: () => undefined,
        openWorkspaceDraft: () => undefined,
        deleteWorkspaceDraft: () => undefined,
      }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
  );
  spyOn(WorkspaceFallbackModelModule, "useWorkspaceFallbackModel").mockImplementation(
    () => "openai:gpt-5.5"
  );
  spyOn(WorkspaceUnreadModule, "useWorkspaceUnread").mockImplementation(() => ({
    isUnread: false,
    lastReadTimestamp: null,
    recencyTimestamp: null,
  }));
  spyOn(WorkspaceStoreModule, "useWorkspaceSidebarState").mockImplementation(() => ({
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
  }));
  spyOn(WorkspaceStoreModule, "useWorkspaceStoreRaw").mockImplementation(
    () =>
      ({
        getWorkspaceMetadata: () => undefined,
        getWorkspaceSidebarState: (workspaceId: string) => ({
          canInterrupt: interruptibleWorkspaceIds.has(workspaceId),
          activeBashMonitorCount: monitoredWorkspaceIds.has(workspaceId) ? 1 : 0,
          activeBashExitWakeCount: exitWakeWorkspaceIds.has(workspaceId) ? 1 : 0,
          isStarting: false,
          awaitingUserQuestion: false,
          lastAbortReason: null,
          activeWorkflowRunIds: activeWorkflowRunIdsByWorkspaceId.get(workspaceId) ?? [],
          activeWorkflowRunCount: activeWorkflowRunIdsByWorkspaceId.get(workspaceId)?.length ?? 0,
        }),
        getAggregator: () => undefined,
        subscribeKey: (workspaceId: string, callback: () => void) => {
          workspaceStoreSubscriptions.set(workspaceId, callback);
          return () => {
            workspaceStoreSubscriptions.delete(workspaceId);
          };
        },
      }) as unknown as ReturnType<typeof WorkspaceStoreModule.useWorkspaceStoreRaw>
  );

  spyOn(ExperimentsModule, "useExperimentValue").mockImplementation(() => true);

  spyOn(TooltipModule, "Tooltip").mockImplementation(
    TestWrapper as unknown as typeof TooltipModule.Tooltip
  );
  spyOn(TooltipModule, "TooltipTrigger").mockImplementation(
    TestWrapper as unknown as typeof TooltipModule.TooltipTrigger
  );
  spyOn(TooltipModule, "TooltipContent").mockImplementation(
    (() => null) as unknown as typeof TooltipModule.TooltipContent
  );
  spyOn(ConfirmationModalModule, "ConfirmationModal").mockImplementation(((props: {
    isOpen: boolean;
    title: string;
    description?: string;
    warning?: string;
    confirmLabel?: string;
    onConfirm: () => void | Promise<void>;
    onCancel: () => void;
  }) => {
    return props.isOpen ? (
      <div data-testid="archive-confirmation-modal">
        <div>{props.title}</div>
        {props.description ? <div>{props.description}</div> : null}
        {props.warning ? <div>{props.warning}</div> : null}
        <button type="button" onClick={() => void props.onConfirm()}>
          {props.confirmLabel ?? "Confirm"}
        </button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    ) : null;
  }) as unknown as typeof ConfirmationModalModule.ConfirmationModal);
  spyOn(ProjectDeleteConfirmationModalModule, "ProjectDeleteConfirmationModal").mockImplementation(
    ((props: {
      isOpen: boolean;
      projectName: string;
      activeCount: number;
      archivedCount: number;
      onConfirm: () => void;
      onCancel: () => void;
    }) =>
      props.isOpen ? (
        <div data-testid="project-delete-confirmation-modal">
          {`${props.projectName}:${props.activeCount}:${props.archivedCount}`}
        </div>
      ) : null) as unknown as typeof ProjectDeleteConfirmationModalModule.ProjectDeleteConfirmationModal
  );
  installProviderIconSvgMocks();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const WorkspaceStatusIndicatorModule =
    require("../WorkspaceStatusIndicator/WorkspaceStatusIndicator") as typeof WorkspaceStatusIndicatorModuleExports;
  /* eslint-enable @typescript-eslint/no-require-imports */
  spyOn(WorkspaceStatusIndicatorModule, "WorkspaceStatusIndicator").mockImplementation((() => (
    <div data-testid="workspace-status-indicator" />
  )) as unknown as typeof WorkspaceStatusIndicatorModule.WorkspaceStatusIndicator);
  spyOn(PopoverErrorModule, "PopoverError").mockImplementation(
    (() => null) as unknown as typeof PopoverErrorModule.PopoverError
  );
  spyOn(SectionHeaderModule, "SectionHeader").mockImplementation(
    (() => null) as unknown as typeof SectionHeaderModule.SectionHeader
  );
  spyOn(WorkspaceSectionDropZoneModule, "WorkspaceSectionDropZone").mockImplementation(
    TestWrapper as unknown as typeof WorkspaceSectionDropZoneModule.WorkspaceSectionDropZone
  );
  spyOn(WorkspaceDragLayerModule, "WorkspaceDragLayer").mockImplementation(
    (() => null) as unknown as typeof WorkspaceDragLayerModule.WorkspaceDragLayer
  );
  void mock.module("@/browser/components/PositionedMenu/PositionedMenu", () => ({
    PositionedMenu: (props: { open: boolean; children: React.ReactNode }) =>
      props.open ? <div data-testid="project-actions-menu">{props.children}</div> : null,
    PositionedMenuItem: (props: {
      label: string;
      shortcut?: string;
      disabled?: boolean;
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
    }) => (
      <button
        type="button"
        disabled={props.disabled}
        onClick={(event) => {
          props.onClick(event);
        }}
      >
        {props.label}
        {props.shortcut ? `(${props.shortcut})` : null}
      </button>
    ),
  }));
  /* eslint-disable @typescript-eslint/no-require-imports */
  ({ default: ProjectSidebar } = require("./ProjectSidebar?project-sidebar-test=1") as {
    default: typeof ProjectSidebarComponent;
  });
  /* eslint-enable @typescript-eslint/no-require-imports */
}

function createWorkspace(
  id: string,
  opts?: {
    parentWorkspaceId?: string;
    taskExecutionStatus?: FrontendWorkspaceMetadata["taskExecutionStatus"];
    taskStatus?: FrontendWorkspaceMetadata["taskStatus"];
    title?: string;
    bestOf?: FrontendWorkspaceMetadata["bestOf"];
    workflowTask?: FrontendWorkspaceMetadata["workflowTask"];
    subProjectPath?: string;
  }
): FrontendWorkspaceMetadata {
  return {
    id,
    name: `${id}-name`,
    title: opts?.title ?? id,
    projectName: "demo-project",
    projectPath: "/projects/demo-project",
    projects: [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
      { projectPath: "/projects/other-project", projectName: "other-project" },
    ],
    namedWorkspacePath: `/projects/demo-project/${id}`,
    subProjectPath: opts?.subProjectPath,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    parentWorkspaceId: opts?.parentWorkspaceId,
    taskExecutionStatus: opts?.taskExecutionStatus,
    taskStatus: opts?.taskStatus,
    bestOf: opts?.bestOf,
    workflowTask: opts?.workflowTask,
  };
}

let cleanupDom: (() => void) | null = null;

describe("ProjectSidebar scratch chats", () => {
  beforeEach(() => {
    setupProjectSidebarDom();
    updatePersistedState(EXPANDED_PROJECTS_KEY, [SCRATCH_SIDEBAR_SECTION_ID]);
    /* eslint-disable @typescript-eslint/no-require-imports */
    ({ default: ProjectSidebar } = require("./ProjectSidebar?project-sidebar-scratch-test=1") as {
      default: typeof ProjectSidebarComponent;
    });
    /* eslint-enable @typescript-eslint/no-require-imports */
  });

  afterEach(cleanupProjectSidebarDom);

  test("renders scratch workspaces in the Chats section", () => {
    const scratchPath = "/home/user/.mux/scratch/scratch-1";
    const workspace: FrontendWorkspaceMetadata = {
      kind: "scratch",
      id: "scratch-1",
      name: "scratch-scratch-1",
      title: "Explore an idea",
      projectName: "Scratch",
      projectPath: scratchPath,
      namedWorkspacePath: scratchPath,
      createdAt: "2026-01-01T00:00:00.000Z",
      runtimeConfig: { type: "local" },
    };

    const view = renderProjectSidebarForWorkspace(workspace);

    expect(view.getByText("Chats")).toBeTruthy();
    expect(view.getByTestId(agentItemTestId(workspace.id))).toBeTruthy();
    expect(view.getByText("Explore an idea")).toBeTruthy();
  });

  test("renders a global pinned-first list with project badges and restores folders when disabled", async () => {
    const alpha = {
      ...createWorkspace("alpha", { title: "Alpha chat" }),
      projects: undefined,
      projectPath: "/projects/alpha",
      projectName: "alpha",
      pinnedAt: "2026-01-02T00:00:00.000Z",
    };
    const beta = {
      ...createWorkspace("beta", { title: "Beta chat" }),
      projects: undefined,
      projectPath: "/projects/beta",
      projectName: "beta",
      pinnedAt: "2026-01-01T00:00:00.000Z",
    };
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/alpha", { displayName: "Alpha Project", color: "Blue", workspaces: [] }],
        ["/projects/beta", { displayName: "Beta Project", color: "Green", workspaces: [] }],
      ]),
    });
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            ["/projects/alpha", [alpha]],
            ["/projects/beta", [beta]],
          ])
        }
        workspaceRecency={{ alpha: 1, beta: 2 }}
      />
    );

    expect(view.queryByLabelText("Expand project alpha")).toBeNull();
    // Badge names are asserted inside their rows: the project management
    // headers below the flat list repeat the display names.
    expect(
      within(view.getByTestId(agentItemTestId("alpha"))).getByText("Alpha Project")
    ).toBeTruthy();
    expect(
      within(view.getByTestId(agentItemTestId("beta"))).getByText("Beta Project")
    ).toBeTruthy();
    const workspaceRows = Array.from(
      view.container.querySelectorAll('[data-testid^="agent-item-"]')
    );
    expect(workspaceRows.map((row) => row.getAttribute("data-testid"))).toEqual([
      agentItemTestId("beta"),
      agentItemTestId("alpha"),
    ]);

    act(() => {
      setSidebarPreferences({ sidebarFlatMode: false });
    });
    await waitFor(() => {
      expect(view.getByLabelText("Expand project alpha")).toBeTruthy();
      expect(view.getByLabelText("Expand project beta")).toBeTruthy();
    });
  });
  test("Ctrl+N from a selected scratch chat opens a scratch draft, not a workdir project draft", () => {
    // Scratch rows are bucketed under the scratch config key while the
    // selection's projectPath is the app-managed workdir, so the keybind
    // handler must resolve kind via the store instead of the bucket lookup.
    const scratchPath = "/home/user/.mux/scratch/scratch-kb";
    const workspace: FrontendWorkspaceMetadata = {
      kind: "scratch",
      id: "scratch-kb",
      name: "scratch-scratch-kb",
      projectName: "Scratch",
      projectPath: scratchPath,
      namedWorkspacePath: scratchPath,
      createdAt: "2026-01-01T00:00:00.000Z",
      runtimeConfig: { type: "local" },
    };
    const createWorkspaceDraftMock = mock(() => undefined);
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          archivingWorkspaceIds: new Set<string>(),
          selectedWorkspace: {
            workspaceId: workspace.id,
            projectPath: scratchPath,
            projectName: "Scratch",
            namedWorkspacePath: scratchPath,
          },
          setSelectedWorkspace: () => undefined,
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {},
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: createWorkspaceDraftMock,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );
    spyOn(WorkspaceStoreModule, "useWorkspaceStoreRaw").mockImplementation(
      () =>
        ({
          getWorkspaceMetadata: (id: string) => (id === workspace.id ? workspace : undefined),
          getWorkspaceSidebarState: () => ({
            canInterrupt: false,
            isStarting: false,
            awaitingUserQuestion: false,
            lastAbortReason: null,
          }),
          getAggregator: () => undefined,
          subscribeKey: () => () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceStoreModule.useWorkspaceStoreRaw>
    );

    render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([[SCRATCH_PROJECT_CONFIG_KEY, [workspace]]])}
        workspaceRecency={{ [workspace.id]: Date.now() }}
      />
    );

    fireEvent.keyDown(window, { key: "n", ctrlKey: true });

    expect(createWorkspaceDraftMock).toHaveBeenCalledWith(SCRATCH_PROJECT_CONFIG_KEY, undefined);
  });
});

describe("ProjectSidebar title keys", () => {
  // setupProjectSidebarDom loads ProjectSidebar behind the shared test doubles.
  beforeEach(() => setupProjectSidebarDom());

  afterEach(cleanupProjectSidebarDom);

  // The collapsed sidebar renders no rows, but Shift+F2 needs none (#6328).
  test("Shift+F2 generates the selected workspace's title with the sidebar collapsed", async () => {
    const workspace = createWorkspace("title-target");
    mockWorkspaceActions({
      selectedWorkspace: {
        workspaceId: workspace.id,
        projectPath: workspace.projectPath,
        projectName: workspace.projectName,
        namedWorkspacePath: workspace.namedWorkspacePath,
      },
    });
    const regenerateTitle = mock((_input: { workspaceId: string }) =>
      Promise.resolve({ success: true as const, data: { title: "Generated" } })
    );
    const api = createTestApiClient({ workspace: { regenerateTitle } });
    spyOn(APIModule, "useAPI").mockImplementation(() => ({
      api,
      status: "connected",
      error: null,
      authenticate: () => undefined,
      retry: () => undefined,
    }));

    render(
      <ProjectSidebar
        collapsed={true}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([[workspace.projectPath, [workspace]]])}
        workspaceRecency={{ [workspace.id]: Date.now() }}
      />
    );
    fireEvent.keyDown(window, { key: "F2", shiftKey: true });

    await waitFor(() =>
      expect(regenerateTitle).toHaveBeenCalledWith({ workspaceId: workspace.id })
    );
  });
});

describe("ProjectSidebar flat chat list", () => {
  beforeEach(() => {
    setupProjectSidebarDom();
    /* eslint-disable @typescript-eslint/no-require-imports */
    ({ default: ProjectSidebar } = require("./ProjectSidebar?project-sidebar-flat-test=1") as {
      default: typeof ProjectSidebarComponent;
    });
    /* eslint-enable @typescript-eslint/no-require-imports */
    setSidebarPreferences({ sidebarFlatMode: true });
  });

  afterEach(cleanupProjectSidebarDom);

  const singleProjectRefs = [
    { projectPath: "/projects/demo-project", projectName: "demo-project" },
  ];

  describe("New chat button", () => {
    const olderDemo = {
      ...createWorkspace("older-demo", { title: "Older demo chat" }),
      projects: singleProjectRefs,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const newerOther = {
      ...createWorkspace("newer-other", { title: "Newer other chat" }),
      projects: undefined,
      projectPath: "/projects/other",
      projectName: "other",
      createdAt: "2026-01-02T00:00:00.000Z",
    };

    function renderFlatSidebar(
      sortedWorkspacesByProject: Map<string, FrontendWorkspaceMetadata[]>
    ) {
      const createWorkspaceDraft = mock(() => undefined);
      mockWorkspaceActions({ createWorkspaceDraft });
      const view = render(
        <ProjectSidebar
          collapsed={false}
          onToggleCollapsed={() => undefined}
          sortedWorkspacesByProject={sortedWorkspacesByProject}
          workspaceRecency={{}}
        />
      );
      fireEvent.click(view.getByRole("button", { name: "New chat" }));
      return createWorkspaceDraft;
    }

    test("targets the project of the most recently created chat", () => {
      projectContextValue = createProjectContextValue({
        userProjects: new Map([
          ["/projects/demo-project", { workspaces: [] }],
          ["/projects/other", { workspaces: [] }],
        ]),
      });

      const createWorkspaceDraft = renderFlatSidebar(
        new Map([
          ["/projects/demo-project", [olderDemo]],
          ["/projects/other", [newerOther]],
        ])
      );

      expect(createWorkspaceDraft).toHaveBeenCalledWith("/projects/other", undefined);
    });

    test("ignores a newer sub-agent because it is not a user-created chat", () => {
      projectContextValue = createProjectContextValue({
        userProjects: new Map([
          ["/projects/demo-project", { workspaces: [] }],
          ["/projects/other", { workspaces: [] }],
        ]),
      });
      const newestChild = {
        ...createWorkspace("newest-child", {
          title: "Newest sub-agent",
          parentWorkspaceId: olderDemo.id,
        }),
        projects: singleProjectRefs,
        createdAt: "2026-01-03T00:00:00.000Z",
      };

      const createWorkspaceDraft = renderFlatSidebar(
        new Map([
          ["/projects/demo-project", [olderDemo, newestChild]],
          ["/projects/other", [newerOther]],
        ])
      );

      expect(createWorkspaceDraft).toHaveBeenCalledWith("/projects/other", undefined);
    });

    test("targets scratch when the most recently created chat is a scratch chat", () => {
      const scratchPath = "/home/user/.xum/scratch/scratch-newest";
      const scratch: FrontendWorkspaceMetadata = {
        kind: "scratch",
        id: "scratch-newest",
        name: "scratch-scratch-newest",
        projectName: "Scratch",
        projectPath: scratchPath,
        namedWorkspacePath: scratchPath,
        createdAt: "2026-01-03T00:00:00.000Z",
        runtimeConfig: { type: "local" },
      };

      const createWorkspaceDraft = renderFlatSidebar(
        new Map([
          ["/projects/demo-project", [olderDemo]],
          [SCRATCH_PROJECT_CONFIG_KEY, [scratch]],
        ])
      );

      expect(createWorkspaceDraft).toHaveBeenCalledWith(SCRATCH_PROJECT_CONFIG_KEY, undefined);
    });

    test("targets the sub-project of the most recently created chat", () => {
      projectContextValue = createProjectContextValue({
        userProjects: new Map([
          ["/projects/demo-project", { workspaces: [] }],
          [
            "/projects/demo-project/features",
            { parentProjectPath: "/projects/demo-project", workspaces: [] },
          ],
        ]),
      });
      const newerInSection = {
        ...createWorkspace("newer-section", {
          title: "Newer section chat",
          subProjectPath: "/projects/demo-project/features",
        }),
        projects: singleProjectRefs,
        createdAt: "2026-01-02T00:00:00.000Z",
      };

      const createWorkspaceDraft = renderFlatSidebar(
        new Map([["/projects/demo-project", [olderDemo, newerInSection]]])
      );

      expect(createWorkspaceDraft).toHaveBeenCalledWith(
        "/projects/demo-project",
        "/projects/demo-project/features"
      );
    });

    test("falls back to scratch when there are no chats", () => {
      const createWorkspaceDraft = renderFlatSidebar(new Map());

      expect(createWorkspaceDraft).toHaveBeenCalledWith(SCRATCH_PROJECT_CONFIG_KEY, undefined);
    });
  });

  // The collapsed sidebar's toggle bar New chat and Ctrl+N share one path; on a draft page nothing is
  // selected, so both open another draft in the page's project.
  describe("New chat without a selected chat", () => {
    function renderOnDraftPage() {
      const createWorkspaceDraft = mock(() => undefined);
      mockWorkspaceActions({
        createWorkspaceDraft,
        pendingNewWorkspaceProject: "/projects/demo-project",
        pendingNewWorkspaceSubProjectPath: "/projects/demo-project/features",
        pendingNewWorkspaceDraftId: "draft-1",
      });
      render(
        <ProjectSidebar
          collapsed
          onToggleCollapsed={() => undefined}
          sortedWorkspacesByProject={new Map()}
          workspaceRecency={{}}
        />
      );
      return createWorkspaceDraft;
    }

    test("Ctrl+N opens a draft in the draft page's project", () => {
      const createWorkspaceDraft = renderOnDraftPage();
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
      expect(createWorkspaceDraft).toHaveBeenCalledWith(
        "/projects/demo-project",
        "/projects/demo-project/features"
      );
    });

    test("the toggle bar's New chat request opens a draft in the draft page's project", () => {
      const createWorkspaceDraft = renderOnDraftPage();
      act(() => {
        window.dispatchEvent(createCustomEvent(CUSTOM_EVENTS.NEW_CHAT_REQUESTED));
      });
      expect(createWorkspaceDraft).toHaveBeenCalledWith(
        "/projects/demo-project",
        "/projects/demo-project/features"
      );
    });
  });

  test("filters multi-project rows out of the flat list while the experiment is disabled", () => {
    spyOn(ExperimentsModule, "useExperimentValue").mockImplementation(() => false);
    const single = {
      ...createWorkspace("single", { title: "Single chat" }),
      projects: singleProjectRefs,
    };
    const multi = createWorkspace("multi", { title: "Multi chat" });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [single, multi]]])}
        workspaceRecency={{ single: Date.now(), multi: Date.now() }}
      />
    );

    expect(view.getByTestId(agentItemTestId("single"))).toBeTruthy();
    expect(view.queryByTestId(agentItemTestId("multi"))).toBeNull();
  });

  test("filters _multi drafts out of the flat list while the experiment is disabled", () => {
    spyOn(ExperimentsModule, "useExperimentValue").mockImplementation(() => false);
    const workspace = {
      ...createWorkspace("solo-draft-gate", { title: "Solo chat" }),
      projects: singleProjectRefs,
    };
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          archivingWorkspaceIds: new Set<string>(),
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {
            _multi: [{ draftId: "draft-multi", createdAt: Date.now(), manualName: "" }],
            "/projects/demo-project": [
              { draftId: "draft-single", createdAt: Date.now(), manualName: "" },
            ],
          },
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [workspace]]])}
        workspaceRecency={{ "solo-draft-gate": Date.now() }}
      />
    );

    // The _multi draft follows the metadata gate: hidden while the experiment
    // is off, while ordinary project drafts still render.
    expect(view.getByTestId("draft-item-draft-single")).toBeTruthy();
    expect(view.queryByTestId("draft-item-draft-multi")).toBeNull();
  });

  test("a draft row shows the store's latest name, not the one it was listed with", () => {
    const listed = {
      draftId: "draft-renamed",
      projectPath: "/projects/demo-project",
      subProjectPath: null,
      createdAt: Date.now(),
      manualName: "",
      preview: "",
    };
    // Loaded lazily like the other real modules here: its import graph reaches SVG assets.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getCreationDraftStore } =
      require("@/browser/stores/CreationDraftStore") as typeof CreationDraftStoreModuleExports;
    /* eslint-enable @typescript-eslint/no-require-imports */
    // A save that only changes a row's text keeps the list (CreationDraftStore.updateSummary).
    const latest = { ...listed, manualName: "renamed" };
    spyOn(getCreationDraftStore(), "getSummary").mockImplementation((id) =>
      id === listed.draftId ? latest : undefined
    );
    mockWorkspaceActions({ workspaceDraftsByProject: { "/projects/demo-project": [listed] } });
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map()}
        workspaceRecency={{}}
      />
    );

    expect(view.getByTestId("draft-item-draft-renamed").textContent).toContain("renamed");
  });

  test("labels _multi drafts with the multi-project badge instead of the internal key", () => {
    const workspace = {
      ...createWorkspace("solo-multi-badge", { title: "Solo chat" }),
      projects: singleProjectRefs,
    };
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          archivingWorkspaceIds: new Set<string>(),
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {
            _multi: [{ draftId: "draft-multi-badge", createdAt: Date.now(), manualName: "" }],
          },
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [workspace]]])}
        workspaceRecency={{ "solo-multi-badge": Date.now() }}
      />
    );

    // The _multi bucket is a system key excluded from userProjects; the badge
    // must show the explicit multi-project label, never the raw key.
    const row = view.getByTestId("draft-item-draft-multi-badge");
    expect(within(row).getByText("Multi-project")).toBeTruthy();
    expect(within(row).queryByText(/_multi/)).toBeNull();
  });

  test("keeps project management headers reachable in flat mode without nesting chats", () => {
    const workspace = {
      ...createWorkspace("solo", { title: "Solo chat" }),
      projects: singleProjectRefs,
    };
    setSidebarPreferences({ sidebarFlatMode: true });
    // Grouped-mode expansion state must not nest chats under flat headers.
    updatePersistedState(EXPANDED_PROJECTS_KEY, ["/projects/demo-project"]);

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [workspace]]])}
        workspaceRecency={{ solo: Date.now() }}
      />
    );

    // Per-project creation and the options menu stay reachable via the
    // compact header row; the expansion chevron is grouped-mode only.
    expect(view.getByLabelText("Create workspace in demo-project")).toBeTruthy();
    expect(view.getByLabelText("Project options for demo-project")).toBeTruthy();
    expect(view.queryByLabelText("Expand project demo-project")).toBeNull();
    expect(view.queryByLabelText("Collapse project demo-project")).toBeNull();
    // The chat renders once in the flat list, never nested under the header.
    expect(view.getAllByTestId(agentItemTestId("solo"))).toHaveLength(1);
  });

  test("keeps sub-project management reachable in flat mode", () => {
    const workspace = {
      ...createWorkspace("solo-sub", { title: "Solo chat" }),
      projects: singleProjectRefs,
    };
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/demo-project", { workspaces: [] }],
        [
          "/projects/demo-project/features",
          {
            displayName: "Features",
            parentProjectPath: "/projects/demo-project",
            workspaces: [],
          },
        ],
      ]),
    });
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          archivingWorkspaceIds: new Set<string>(),
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {
            "/projects/demo-project": [
              {
                draftId: "draft-in-section",
                createdAt: Date.now(),
                manualName: "",
                subProjectPath: "/projects/demo-project/features",
              },
            ],
          },
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [workspace]]])}
        workspaceRecency={{ "solo-sub": Date.now() }}
      />
    );

    // SectionHeader is stubbed in this suite, so assert the management row's
    // contract via its props: the flat row keeps the scoped controls but has
    // no expansion toggle (nothing nests under it in flat mode), and its count
    // includes section drafts like the grouped header.
    expect(view.getByLabelText("Create workspace in demo-project")).toBeTruthy();
    const sectionHeaderCalls = (
      SectionHeaderModule.SectionHeader as unknown as {
        mock: {
          calls: Array<[Parameters<typeof SectionHeaderModule.SectionHeader>[0]]>;
        };
      }
    ).mock.calls;
    const sectionProps = sectionHeaderCalls
      .map(([props]) => props)
      .find((props) => props.section.id === "/projects/demo-project/features");
    expect(sectionProps?.section.name).toBe("Features");
    expect(sectionProps?.onToggleExpand).toBeUndefined();
    expect(sectionProps?.workspaceCount).toBe(1);

    // The management rows stay drop targets: the sub-project row assigns a
    // dragged chat to the section, the project header clears the assignment.
    const dropZoneCalls = (
      WorkspaceSectionDropZoneModule.WorkspaceSectionDropZone as unknown as {
        mock: {
          calls: Array<
            [Parameters<typeof WorkspaceSectionDropZoneModule.WorkspaceSectionDropZone>[0]]
          >;
        };
      }
    ).mock.calls.map(([props]) => props);
    const sectionZone = dropZoneCalls.find(
      (props) => props.sectionId === "/projects/demo-project/features"
    );
    expect(typeof sectionZone?.onDrop).toBe("function");
    const clearZone = dropZoneCalls.find(
      (props) => props.sectionId === null && props.projectPath === "/projects/demo-project"
    );
    expect(typeof clearZone?.onDrop).toBe("function");
  });

  test("badges flat rows with their sub-project identity, falling back when stale", () => {
    const sectionScoped = {
      ...createWorkspace("in-section", { title: "Scoped chat" }),
      projects: singleProjectRefs,
      subProjectPath: "/projects/demo-project/features",
    };
    const staleScoped = {
      ...createWorkspace("stale-section", { title: "Stale chat" }),
      projects: singleProjectRefs,
      subProjectPath: "/projects/demo-project/deleted",
    };
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/demo-project", { displayName: "Demo", workspaces: [] }],
        [
          "/projects/demo-project/features",
          {
            displayName: "Features",
            parentProjectPath: "/projects/demo-project",
            workspaces: [],
          },
        ],
      ]),
    });
    setSidebarPreferences({ sidebarFlatMode: true });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [sectionScoped, staleScoped]]])
        }
        workspaceRecency={{ "in-section": Date.now(), "stale-section": Date.now() }}
      />
    );

    // A valid sub-project reference badges hierarchically (sub names are only
    // unique within a parent); a stale (deleted) reference falls back to the
    // parent project badge.
    expect(
      within(view.getByTestId(agentItemTestId("in-section"))).getByText("Demo / Features")
    ).toBeTruthy();
    expect(
      within(view.getByTestId(agentItemTestId("stale-section"))).getByText("Demo")
    ).toBeTruthy();
  });

  test("tells uncolored projects apart by avatar color, and gives scratch chats an avatar identity", () => {
    const parentChat = { ...createWorkspace("parent-chat"), projects: singleProjectRefs };
    const subChat = {
      ...createWorkspace("sub-chat", { subProjectPath: "/projects/demo-project/features" }),
      projects: singleProjectRefs,
    };
    const otherChat = {
      ...createWorkspace("other-chat"),
      projects: undefined,
      projectPath: "/projects/other",
      projectName: "other",
    };
    const scratchPath = "/home/user/.xum/scratch/scratch-chat";
    const scratchChat: FrontendWorkspaceMetadata = {
      kind: "scratch",
      id: "scratch-chat",
      name: "scratch-scratch-chat",
      title: "Explore an idea",
      projectName: "Scratch",
      projectPath: scratchPath,
      namedWorkspacePath: scratchPath,
      runtimeConfig: { type: "local" },
    };
    // No project has a configured color.
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/demo-project", { displayName: "Demo", workspaces: [] }],
        [
          "/projects/demo-project/features",
          {
            displayName: "Features",
            parentProjectPath: "/projects/demo-project",
            workspaces: [],
          },
        ],
        ["/projects/other", { displayName: "Other", workspaces: [] }],
      ]),
    });

    const now = Date.now();
    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            ["/projects/demo-project", [parentChat, subChat]],
            ["/projects/other", [otherChat]],
            [SCRATCH_PROJECT_CONFIG_KEY, [scratchChat]],
          ])
        }
        workspaceRecency={{
          "parent-chat": now,
          "sub-chat": now,
          "other-chat": now,
          "scratch-chat": now,
        }}
      />
    );

    const avatarColor = (workspaceId: string) =>
      view.getByTestId(agentItemTestId(workspaceId)).dataset.projectBadgeColor;
    // Different projects get different colors without the user picking any.
    expect(avatarColor("other-chat")).not.toBe(avatarColor("parent-chat"));
    // The sub-project avatar shows the parent's letter, so it keeps the parent's color too.
    expect(avatarColor("sub-chat")).toBe(avatarColor("parent-chat"));
    // Scratch chats have no project but still get an avatar identity.
    expect(
      within(view.getByTestId(agentItemTestId("scratch-chat"))).getByText(SCRATCH_PROJECT_NAME)
    ).toBeTruthy();
  });

  test("flat rows and drafts carry their project's icon, and sub-project rows inherit the parent's", () => {
    const parentChat = { ...createWorkspace("parent-chat"), projects: singleProjectRefs };
    const subChat = {
      ...createWorkspace("sub-chat", { subProjectPath: "/projects/demo-project/features" }),
      projects: singleProjectRefs,
    };
    const otherChat = {
      ...createWorkspace("other-chat"),
      projects: undefined,
      projectPath: "/projects/other",
      projectName: "other",
    };
    mockDraftActions({
      "/projects/demo-project": [{ draftId: "icon-draft", createdAt: Date.now(), manualName: "" }],
    });
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/demo-project", { displayName: "Demo", icon: "rocket", workspaces: [] }],
        [
          "/projects/demo-project/features",
          {
            displayName: "Features",
            parentProjectPath: "/projects/demo-project",
            workspaces: [],
          },
        ],
        ["/projects/other", { displayName: "Other", workspaces: [] }],
      ]),
    });

    const now = Date.now();
    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            ["/projects/demo-project", [parentChat, subChat]],
            ["/projects/other", [otherChat]],
          ])
        }
        workspaceRecency={{ "parent-chat": now, "sub-chat": now, "other-chat": now }}
      />
    );

    const avatarIcon = (workspaceId: string) =>
      view.getByTestId(agentItemTestId(workspaceId)).dataset.projectBadgeIcon;
    expect(avatarIcon("parent-chat")).toBe("rocket");
    expect(avatarIcon("sub-chat")).toBe("rocket");
    expect(avatarIcon("other-chat")).toBeUndefined();
    expect(view.getByTestId("draft-item-icon-draft").dataset.projectBadgeIcon).toBe("rocket");
  });

  test("coalesces best-of children into a task group in the flat list", () => {
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const bestOfGroup = { groupId: "best-of-flat", index: 0, total: 2 } as const;
    const childOne = {
      ...createWorkspace("child-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Candidate",
        bestOf: bestOfGroup,
      }),
      projects: singleProjectRefs,
    };
    const childTwo = {
      ...createWorkspace("child-2", {
        parentWorkspaceId: "parent",
        taskStatus: "queued",
        title: "Candidate",
        bestOf: { ...bestOfGroup, index: 1 },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, childOne, childTwo]]])
        }
        workspaceRecency={{ parent: Date.now(), "child-1": Date.now(), "child-2": Date.now() }}
      />
    );

    // Best-of workers render behind one collapsed group header, not as bare rows.
    expect(view.getByTestId("task-group-best-of-flat")).toBeTruthy();
    expect(view.queryByTestId(agentItemTestId("child-1"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("child-2"))).toBeNull();
    expect(view.getByTestId(agentItemTestId("parent"))).toBeTruthy();
  });

  const mockDraftActions = (
    workspaceDraftsByProject: Record<string, Array<Record<string, unknown>>>
  ) =>
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          archivingWorkspaceIds: new Set<string>(),
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject,
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );
  const renderedRowIds = (container: HTMLElement) =>
    Array.from(
      container.querySelectorAll('[data-testid^="agent-item-"], [data-testid^="draft-item-"]')
    ).map((row) => row.getAttribute("data-testid"));

  // Drafts lead the list in both sidebar modes, above pinned chats.
  test.each([
    { mode: "flat list", sidebarFlatMode: true },
    { mode: "project view", sidebarFlatMode: false },
  ])("renders drafts above the pinned block in the $mode", ({ sidebarFlatMode }) => {
    const pinned = {
      ...createWorkspace("pinned-chat", { title: "Pinned chat" }),
      projects: singleProjectRefs,
      pinnedAt: "2026-01-01T00:00:00.000Z",
    };
    const regular = {
      ...createWorkspace("regular-chat", { title: "Regular chat" }),
      projects: singleProjectRefs,
    };
    mockDraftActions({
      "/projects/demo-project": [{ draftId: "draft-order", createdAt: Date.now(), manualName: "" }],
    });
    setSidebarPreferences({ sidebarFlatMode });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [pinned, regular]]])}
        workspaceRecency={{ "pinned-chat": Date.now(), "regular-chat": Date.now() }}
      />
    );

    expect(renderedRowIds(view.container)).toEqual([
      "draft-item-draft-order",
      agentItemTestId("pinned-chat"),
      agentItemTestId("regular-chat"),
    ]);
  });

  test("labels the Pinned and Recent sections below the drafts and moves a chat between them on pin", () => {
    const newer = {
      ...createWorkspace("newer-chat", { title: "Newer chat" }),
      projects: singleProjectRefs,
    };
    const older = {
      ...createWorkspace("older-chat", { title: "Older chat" }),
      projects: singleProjectRefs,
    };
    const now = Date.now();
    mockDraftActions({
      "/projects/demo-project": [{ draftId: "draft-labels", createdAt: now, manualName: "" }],
    });
    const renderFlatList = (workspaces: FrontendWorkspaceMetadata[]) => (
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", workspaces]])}
        workspaceRecency={{ "newer-chat": now, "older-chat": now - 60_000 }}
      />
    );
    // Section labels and rows in document order.
    const listOrder = () => {
      const nodes = [
        ...view.container.querySelectorAll<HTMLElement>(
          '[data-testid^="agent-item-"], [data-testid^="draft-item-"]'
        ),
        ...view.queryAllByText(/^(Pinned|Recent)$/),
      ];
      nodes.sort((a, b) =>
        a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
      );
      return nodes.map((node) => node.getAttribute("data-testid") ?? node.textContent);
    };

    const view = render(renderFlatList([newer, older]));
    // No pinned chat, no Pinned section. Drafts lead without a label.
    const unpinnedOrder = [
      "draft-item-draft-labels",
      "Recent",
      agentItemTestId("newer-chat"),
      agentItemTestId("older-chat"),
    ];
    expect(listOrder()).toEqual(unpinnedOrder);

    // Pinning (the optimistic pinnedAt) moves the chat into Pinned at once.
    view.rerender(renderFlatList([newer, { ...older, pinnedAt: "2026-01-01T00:00:00.000Z" }]));
    expect(listOrder()).toEqual([
      "draft-item-draft-labels",
      "Pinned",
      agentItemTestId("older-chat"),
      "Recent",
      agentItemTestId("newer-chat"),
    ]);

    // Unpinning returns it to its recency position in Recent.
    view.rerender(renderFlatList([newer, older]));
    expect(listOrder()).toEqual(unpinnedOrder);
  });

  test("collapses each section from its heading and keeps it collapsed after a remount", () => {
    const pinned = {
      ...createWorkspace("pinned-chat", { title: "Pinned chat" }),
      projects: singleProjectRefs,
      pinnedAt: "2026-01-01T00:00:00.000Z",
    };
    const regular = {
      ...createWorkspace("regular-chat", { title: "Regular chat" }),
      projects: singleProjectRefs,
    };
    mockDraftActions({
      "/projects/demo-project": [{ draftId: "draft-kept", createdAt: Date.now(), manualName: "" }],
    });
    const renderFlatList = () =>
      render(
        <ProjectSidebar
          collapsed={false}
          onToggleCollapsed={() => undefined}
          sortedWorkspacesByProject={new Map([["/projects/demo-project", [pinned, regular]]])}
          workspaceRecency={{ "pinned-chat": Date.now(), "regular-chat": Date.now() }}
        />
      );
    let view = renderFlatList();
    // The project management row stands for the Projects section's rows.
    const visibleRows = () => [
      ...renderedRowIds(view.container),
      ...(view.queryByRole("button", { name: "Create workspace in demo-project" })
        ? ["project-row"]
        : []),
    ];
    const toggleSection = (name: string) => fireEvent.click(view.getByRole("button", { name }));

    toggleSection("Pinned");
    expect(view.getByRole("button", { name: "Pinned" }).getAttribute("aria-expanded")).toBe(
      "false"
    );
    expect(visibleRows()).toEqual([
      "draft-item-draft-kept",
      agentItemTestId("regular-chat"),
      "project-row",
    ]);
    toggleSection("Recent");
    toggleSection("Projects");
    // Drafts belong to no section.
    expect(visibleRows()).toEqual(["draft-item-draft-kept"]);

    view.unmount();
    view = renderFlatList();
    expect(visibleRows()).toEqual(["draft-item-draft-kept"]);

    toggleSection("Pinned");
    toggleSection("Recent");
    toggleSection("Projects");
    expect(visibleRows()).toEqual([
      "draft-item-draft-kept",
      agentItemTestId("pinned-chat"),
      agentItemTestId("regular-chat"),
      "project-row",
    ]);
  });

  test("renders drafts first in the unsectioned zone and in their sub-project in the project view", () => {
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/demo-project", { workspaces: [] }],
        [
          "section-1",
          {
            displayName: "Section 1",
            parentProjectPath: "/projects/demo-project",
            workspaces: [],
          },
        ],
      ]),
    });
    const pinned = {
      ...createWorkspace("pinned-chat", { title: "Pinned chat" }),
      projects: singleProjectRefs,
      pinnedAt: "2026-01-01T00:00:00.000Z",
    };
    const sectionChat = {
      ...createWorkspace("section-chat", { title: "Section chat", subProjectPath: "section-1" }),
      projects: singleProjectRefs,
    };
    mockDraftActions({
      "/projects/demo-project": [
        { draftId: "draft-unsectioned", createdAt: Date.now(), manualName: "" },
        {
          draftId: "draft-in-section",
          createdAt: Date.now(),
          manualName: "",
          subProjectPath: "section-1",
        },
      ],
    });
    setSidebarPreferences({ sidebarFlatMode: false });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [pinned, sectionChat]]])}
        workspaceRecency={{ "pinned-chat": Date.now(), "section-chat": Date.now() }}
      />
    );

    expect(renderedRowIds(view.container)).toEqual([
      "draft-item-draft-unsectioned",
      agentItemTestId("pinned-chat"),
      "draft-item-draft-in-section",
      agentItemTestId("section-chat"),
    ]);
  });

  test("renders a promoted flat draft once as the live workspace row", () => {
    const promotedWorkspace = {
      ...createWorkspace("promoted", { title: "Promoted chat" }),
      projects: singleProjectRefs,
    };
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          archivingWorkspaceIds: new Set<string>(),
          preflightArchiveWorkspace: () =>
            Promise.resolve({ success: true, data: { kind: "ready" } }),
          archiveWorkspace: () => Promise.resolve({ success: true, data: { kind: "archived" } }),
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {
            "/projects/demo-project": [{ draftId: "draft-promoted", createdAt: Date.now() }],
          },
          workspaceDraftPromotionsByProject: {
            "/projects/demo-project": { "draft-promoted": promotedWorkspace },
          },
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [promotedWorkspace]]])}
        workspaceRecency={{}}
      />
    );

    expect(
      view.container.querySelectorAll(`[data-testid="${agentItemTestId("promoted")}"]`)
    ).toHaveLength(1);
    expect(view.queryByTestId("draft-item-draft-promoted")).toBeNull();
  });
});

describe("ProjectSidebar multi-project completed-subagent toggles", () => {
  beforeEach(() => {
    cleanupDom = installDom();
    window.localStorage.clear();
    window.localStorage.setItem(
      EXPANDED_PROJECTS_KEY,
      JSON.stringify([MULTI_PROJECT_SIDEBAR_SECTION_ID])
    );
    settingsOpenMock = mock(() => undefined);
    projectContextValue = createProjectContextValue();
    installProjectSidebarTestDoubles();
  });

  afterEach(cleanupProjectSidebarDom);

  test("filters multi-project rows out entirely when the experiment is disabled", () => {
    spyOn(ExperimentsModule, "useExperimentValue").mockImplementation(() => false);

    const parentWorkspace = createWorkspace("parent", { title: "Parent workspace" });
    const completedChildWorkspace = createWorkspace("child", {
      parentWorkspaceId: "parent",
      taskStatus: "reported",
      title: "Completed child workspace",
    });

    const sortedWorkspacesByProject = new Map([
      ["/projects/demo-project", [parentWorkspace, completedChildWorkspace]],
    ]);

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={sortedWorkspacesByProject}
        workspaceRecency={{}}
      />
    );

    expect(view.queryByText("Multi-Project")).toBeNull();
    expect(view.queryByTestId(agentItemTestId("parent"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("child"))).toBeNull();
  });

  test("shows a reported child only while its background Bash monitor is armed", () => {
    const parentWorkspace = createWorkspace("parent");
    const childWorkspace = {
      ...createWorkspace("child", { parentWorkspaceId: "parent", taskStatus: "reported" }),
      taskExecutionStatus: "completed" as const,
    };
    // The stream hint stays true throughout, as it can during final-turn teardown.
    // Arming/retiring a monitor must still trigger a render when isWorking is unchanged.
    interruptibleWorkspaceIds.add("child");
    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, childWorkspace]]])
        }
        workspaceRecency={{}}
      />
    );
    expect(view.queryByTestId(agentItemTestId("child"))).toBeNull();
    act(() => {
      monitoredWorkspaceIds.add("child");
      workspaceStoreSubscriptions.get("child")?.();
    });
    expect(view.getByTestId(agentItemTestId("child"))).toBeTruthy();
    expect(view.getByTestId(agentItemTestId("parent")).dataset.delegatedActive).toBe("1");
    act(() => {
      monitoredWorkspaceIds.delete("child");
      workspaceStoreSubscriptions.get("child")?.();
    });
    expect(view.queryByTestId(agentItemTestId("child"))).toBeNull();
    expect(view.getByTestId(agentItemTestId("parent")).dataset.delegatedActive).toBe("0");
  });

  // A bash-only child whose report went out (its hold ended) while its own job runs: the job's
  // exit wakes it, so it is still delegated work, as with an armed monitor.
  test("shows a reported child while its own background bash job will wake it", () => {
    const parentWorkspace = createWorkspace("parent");
    const childWorkspace = {
      ...createWorkspace("child", { parentWorkspaceId: "parent", taskStatus: "reported" }),
      taskExecutionStatus: "completed" as const,
    };
    exitWakeWorkspaceIds.add("child");
    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, childWorkspace]]])
        }
        workspaceRecency={{}}
      />
    );
    expect(view.getByTestId(agentItemTestId("child"))).toBeTruthy();
    expect(view.getByTestId(agentItemTestId("parent")).dataset.delegatedActive).toBe("1");
    act(() => {
      exitWakeWorkspaceIds.delete("child");
      workspaceStoreSubscriptions.get("child")?.();
    });
    expect(view.queryByTestId(agentItemTestId("child"))).toBeNull();
  });

  test("keeps inactive persistent children out of the left sidebar", () => {
    const parentWorkspace = createWorkspace("parent", { title: "Parent workspace" });
    const activeChildWorkspace = createWorkspace("active-child", {
      parentWorkspaceId: "parent",
      taskStatus: "running",
      title: "Reviewer",
    });
    const completedChildWorkspace = createWorkspace("completed-child", {
      parentWorkspaceId: "parent",
      taskStatus: "reported",
      title: "Simplicity Auditor",
    });
    const interruptedChildWorkspace = createWorkspace("interrupted-child", {
      parentWorkspaceId: "parent",
      taskStatus: "interrupted",
      title: "Tooling Mapper",
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            [
              "/projects/demo-project",
              [
                parentWorkspace,
                activeChildWorkspace,
                completedChildWorkspace,
                interruptedChildWorkspace,
              ],
            ],
          ])
        }
        workspaceRecency={{}}
      />
    );

    expect(view.getByTestId(agentItemTestId("parent"))).toBeTruthy();
    expect(view.getByTestId(agentItemTestId("active-child"))).toBeTruthy();
    expect(view.queryByTestId(agentItemTestId("completed-child"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("interrupted-child"))).toBeNull();
    expect(view.queryByRole("button", { name: toggleButtonLabel("parent") })).toBeNull();
  });

  test("hides sub-agent rows behind a parent summary when the setting is on", () => {
    setSidebarPreferences({ sidebarHideSubAgents: true });
    const parentWorkspace = createWorkspace("parent", { title: "Parent workspace" });
    const runningChild = createWorkspace("running-child", {
      parentWorkspaceId: "parent",
      taskStatus: "running",
      title: "Reviewer",
    });
    const reportedChild = createWorkspace("reported-child", {
      parentWorkspaceId: "parent",
      taskStatus: "reported",
      title: "Auditor",
    });
    // An agent's `xum run` workspace: it names its source and has no parent.
    const cliRun = { ...createWorkspace("cli-run"), sourceWorkspaceId: "parent" };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            ["/projects/demo-project", [parentWorkspace, runningChild, reportedChild, cliRun]],
          ])
        }
        workspaceRecency={{}}
      />
    );

    const parentRow = view.getByTestId(agentItemTestId("parent"));
    expect(view.queryByTestId(agentItemTestId("running-child"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("reported-child"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("cli-run"))).toBeNull();
    expect(JSON.parse(parentRow.dataset.hiddenSubagents ?? "null")).toEqual({
      subAgentCount: 3,
      runningSubAgentCount: 1,
      queuedSubAgentCount: 0,
      runningWorkflowRunCount: 0,
      queuedWorkflowRunCount: 0,
      runningWorkflowAgentCount: 0,
      queuedWorkflowAgentCount: 0,
      workflowRunIds: [],
    });
    // The delegated activity still reaches the parent row for its live dot.
    expect(parentRow.dataset.delegatedActive).toBe("1");
  });

  test("summarizes a hidden workflow run on the parent row instead of a group header", () => {
    setSidebarPreferences({ sidebarHideSubAgents: true });
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const workerOne = {
      ...createWorkspace("worker-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };
    const workerTwo = {
      ...createWorkspace("worker-2", {
        parentWorkspaceId: "parent",
        taskStatus: "queued",
        title: "Verify claims",
        workflowTask: { runId: "wfr_alpha", stepId: "verify", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, workerOne, workerTwo]]])
        }
        workspaceRecency={{
          parent: Date.now(),
          "worker-1": Date.now(),
          "worker-2": Date.now(),
        }}
      />
    );

    expect(view.queryByTestId("task-group-wfr_alpha")).toBeNull();
    expect(view.queryByTestId(agentItemTestId("worker-1"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("worker-2"))).toBeNull();
    expect(
      JSON.parse(view.getByTestId(agentItemTestId("parent")).dataset.hiddenSubagents ?? "null")
    ).toEqual({
      subAgentCount: 0,
      runningSubAgentCount: 0,
      queuedSubAgentCount: 0,
      runningWorkflowRunCount: 1,
      queuedWorkflowRunCount: 0,
      runningWorkflowAgentCount: 1,
      queuedWorkflowAgentCount: 1,
      workflowRunIds: ["wfr_alpha"],
      workflowName: "review-pipeline",
      runningWorkflowStepTitle: "Extract claims",
    });
  });

  test("retains a hidden run's workflow name across workerless step gaps", () => {
    setSidebarPreferences({ sidebarHideSubAgents: true });
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const worker = {
      ...createWorkspace("worker-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };
    const renderProps = (child?: FrontendWorkspaceMetadata) =>
      ({
        collapsed: false,
        onToggleCollapsed: () => undefined,
        sortedWorkspacesByProject: new Map([
          ["/projects/demo-project", [parentWorkspace, ...(child ? [child] : [])]],
        ]),
        workspaceRecency: { parent: Date.now(), "worker-1": Date.now() },
      }) as const;

    activeWorkflowRunIdsByWorkspaceId.set("parent", ["wfr_alpha"]);
    const view = render(<ProjectSidebar {...renderProps(worker)} />);
    const runNames = () =>
      JSON.parse(view.getByTestId(agentItemTestId("parent")).dataset.runNames ?? "null") as Array<
        string | null
      > | null;
    expect(runNames()).toEqual(["review-pipeline"]);

    // Workers are deleted after reporting, so the inter-step render contains
    // only the parent; the name must come from retained run-level state.
    view.rerender(<ProjectSidebar {...renderProps()} />);
    expect(runNames()).toEqual(["review-pipeline"]);

    // Run completion prunes the retained name.
    activeWorkflowRunIdsByWorkspaceId.set("parent", []);
    view.rerender(<ProjectSidebar {...renderProps()} />);
    activeWorkflowRunIdsByWorkspaceId.set("parent", ["wfr_alpha"]);
    view.rerender(<ProjectSidebar {...renderProps()} />);
    expect(runNames()).toEqual([null]);
  });

  test("keeps promoted active descendants in the visible ancestor connector group", () => {
    const root = createWorkspace("root", { title: "Root workspace" });
    const queuedChild = createWorkspace("queued-child", {
      parentWorkspaceId: "root",
      taskStatus: "queued",
      title: "Reviewer",
    });
    const inactiveIntermediate = createWorkspace("inactive-intermediate", {
      parentWorkspaceId: "root",
      taskStatus: "reported",
      title: "Researcher",
    });
    const runningGrandchild = createWorkspace("running-grandchild", {
      parentWorkspaceId: "inactive-intermediate",
      taskStatus: "running",
      title: "Verifier",
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            [
              "/projects/demo-project",
              [root, queuedChild, inactiveIntermediate, runningGrandchild],
            ],
          ])
        }
        workspaceRecency={{}}
      />
    );

    expect(view.queryByTestId(agentItemTestId("inactive-intermediate"))).toBeNull();
    const queuedRow = view.getByTestId(agentItemTestId("queued-child"));
    const promotedRow = view.getByTestId(agentItemTestId("running-grandchild"));
    expect(promotedRow.dataset.visibleParent).toBe("root");
    expect(promotedRow.dataset.depth).toBe("1");
    expect(queuedRow.dataset.sharedThrough).toBe("true");
    expect(queuedRow.dataset.sharedBelow).toBe("true");
  });

  test("nests an idle created workspace under its creator while an idle sub-agent hides", () => {
    const creator = createWorkspace("creator", { title: "Creator" });
    // A task(kind: "workspace") target: it names its creator, has no parent and is idle.
    const target = {
      ...createWorkspace("target", { title: "Docs pass" }),
      creatorWorkspaceId: "creator",
    };
    const finished = createWorkspace("finished", {
      parentWorkspaceId: "creator",
      taskStatus: "reported",
      title: "Explorer",
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [creator, target, finished]]])
        }
        workspaceRecency={{}}
      />
    );

    const targetRow = view.getByTestId(agentItemTestId("target"));
    expect(targetRow.dataset.rowKind).toBe("subagent");
    expect(targetRow.dataset.visibleParent).toBe("creator");
    expect(targetRow.dataset.depth).toBe("1");
    expect(view.queryByTestId(agentItemTestId("finished"))).toBeNull();
  });

  test("keeps promoted workflow groups in the visible ancestor connector run", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });
    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const root = {
      ...createWorkspace("group-root", { title: "Root workspace" }),
      projects: singleProjectRefs,
    };
    const queuedChild = {
      ...createWorkspace("group-queued-child", {
        parentWorkspaceId: "group-root",
        taskStatus: "queued",
        title: "Reviewer",
      }),
      projects: singleProjectRefs,
    };
    const inactiveIntermediate = {
      ...createWorkspace("group-inactive-parent", {
        parentWorkspaceId: "group-root",
        taskStatus: "reported",
        title: "Researcher",
      }),
      projects: singleProjectRefs,
    };
    const runningWorkflowGrandchild = {
      ...createWorkspace("group-running-grandchild", {
        parentWorkspaceId: "group-inactive-parent",
        taskStatus: "running",
        title: "Verifier",
        workflowTask: { runId: "wfr_promoted", stepId: "verify" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            [
              "/projects/demo-project",
              [root, queuedChild, inactiveIntermediate, runningWorkflowGrandchild],
            ],
          ])
        }
        workspaceRecency={{
          "group-root": Date.now(),
          "group-queued-child": Date.now(),
          "group-inactive-parent": Date.now(),
          "group-running-grandchild": Date.now(),
        }}
      />
    );

    expect(view.queryByTestId(agentItemTestId("group-inactive-parent"))).toBeNull();
    expect(view.getByTestId("task-group-wfr_promoted")).toBeTruthy();
    const queuedRow = view.getByTestId(agentItemTestId("group-queued-child"));
    expect(queuedRow.dataset.sharedThrough).toBe("true");
    expect(queuedRow.dataset.sharedBelow).toBe("true");
  });

  test("keeps continuation-backed children active in final connector layout", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });
    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const root = {
      ...createWorkspace("continuation-root", { title: "Root workspace" }),
      projects: singleProjectRefs,
    };
    const queuedChild = {
      ...createWorkspace("continuation-queued-child", {
        parentWorkspaceId: "continuation-root",
        taskStatus: "queued",
        title: "Reviewer",
      }),
      projects: singleProjectRefs,
    };
    const reawakenedChild = {
      ...createWorkspace("continuation-running-child", {
        parentWorkspaceId: "continuation-root",
        taskStatus: "reported",
        taskExecutionStatus: "running",
        title: "Simplicity Auditor",
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [root, queuedChild, reawakenedChild]]])
        }
        workspaceRecency={{
          "continuation-root": Date.now(),
          "continuation-queued-child": Date.now(),
          "continuation-running-child": Date.now(),
        }}
      />
    );

    const queuedRow = view.getByTestId(agentItemTestId("continuation-queued-child"));
    const continuationRow = view.getByTestId(agentItemTestId("continuation-running-child"));
    expect(queuedRow.dataset.sharedThrough).toBe("true");
    expect(queuedRow.dataset.sharedBelow).toBe("true");
    expect(continuationRow.dataset.rowKind).toBe("subagent");
  });

  test("coalesces best-of sub-agents into a single sidebar row until expanded", async () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const bestOfGroup = { groupId: "best-of-demo", index: 0, total: 3 } as const;
    const childOne = {
      ...createWorkspace("child-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Compare implementation options",
        bestOf: bestOfGroup,
      }),
      projects: singleProjectRefs,
    };
    const childTwo = {
      ...createWorkspace("child-2", {
        parentWorkspaceId: "parent",
        taskStatus: "queued",
        title: "Compare implementation options",
        bestOf: { ...bestOfGroup, index: 1 },
      }),
      projects: singleProjectRefs,
    };
    const childThree = {
      ...createWorkspace("child-3", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Compare implementation options",
        bestOf: { ...bestOfGroup, index: 2 },
      }),
      projects: singleProjectRefs,
    };

    const sortedWorkspacesByProject = new Map([
      ["/projects/demo-project", [parentWorkspace, childOne, childTwo, childThree]],
    ]);

    const projectConfig = { workspaces: [] };
    spyOn(ProjectContextModule, "useProjectContext").mockImplementation(() => ({
      userProjects: new Map([["/projects/demo-project", projectConfig]]),
      systemProjectPath: null,
      resolveProjectPath: () => null,
      getProjectConfig: () => projectConfig,
      loading: false,
      loaded: true,
      loadError: null,
      refreshProjects: () => Promise.resolve(),
      addProject: () => undefined,
      removeProject: () => Promise.resolve({ success: true }),
      getRemovalBlockers: () => Promise.resolve({ activeCount: 0, archivedCount: 0 }),
      isProjectCreateModalOpen: false,
      openProjectCreateModal: () => undefined,
      closeProjectCreateModal: () => undefined,
      workspaceModalState: {
        isOpen: false,
        projectPath: null,
        projectName: "",
        branches: [],
        defaultTrunkBranch: undefined,
        loadErrorMessage: null,
        isLoading: false,
      },
      openWorkspaceModal: () => Promise.resolve(),
      closeWorkspaceModal: () => undefined,
      getBranchesForProject: () => Promise.resolve({ branches: [], recommendedTrunk: null }),
      getSecrets: () => Promise.resolve([]),
      updateSecrets: () => Promise.resolve(),
      updateDisplayName: () => resolveVoidResult(),
      updateColor: () => resolveVoidResult(),
      updateIcon: () => resolveVoidResult(),
      updateCustomInstructions: () => resolveVoidResult(),
      updateCodeWorkspaceSyncPath: () => resolveVoidResult(),
      assignWorkspaceToSubProject: () => resolveVoidResult(),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    }));

    const workspaceRecency = {
      parent: Date.now(),
      "child-1": Date.now(),
      "child-2": Date.now(),
      "child-3": Date.now(),
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={sortedWorkspacesByProject}
        workspaceRecency={workspaceRecency}
      />
    );

    expect(view.getByTestId(agentItemTestId("parent"))).toBeTruthy();
    const groupRow = view.getByTestId("task-group-best-of-demo");
    expect(groupRow.textContent).toContain("Best of 3");
    expect(groupRow.textContent).toContain("0/3");
    expect(view.queryByTestId(agentItemTestId("child-1"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("child-2"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("child-3"))).toBeNull();

    fireEvent.click(groupRow);

    await waitFor(() => {
      expect(view.getByTestId(agentItemTestId("child-1"))).toBeTruthy();
      expect(view.getByTestId(agentItemTestId("child-2"))).toBeTruthy();
      expect(view.getByTestId(agentItemTestId("child-3"))).toBeTruthy();
    });
  });

  test("marks collapsed task groups running from live sidebar activity when metadata lags", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const bestOfGroup = { groupId: "best-of-live", index: 0, total: 2 } as const;
    const childOne = {
      ...createWorkspace("child-1", {
        parentWorkspaceId: "parent",
        title: "Compare implementation options",
        bestOf: bestOfGroup,
      }),
      projects: singleProjectRefs,
    };
    const childTwo = {
      ...createWorkspace("child-2", {
        parentWorkspaceId: "parent",
        taskStatus: "queued",
        title: "Compare implementation options",
        bestOf: { ...bestOfGroup, index: 1 },
      }),
      projects: singleProjectRefs,
    };

    spyOn(WorkspaceStoreModule, "useWorkspaceStoreRaw").mockImplementation(
      () =>
        ({
          getWorkspaceMetadata: () => undefined,
          getWorkspaceSidebarState: (workspaceId: string) => ({
            canInterrupt: workspaceId === "child-1",
            isStarting: false,
            awaitingUserQuestion: false,
            lastAbortReason: null,
          }),
          getAggregator: () => undefined,
          subscribeKey: () => () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceStoreModule.useWorkspaceStoreRaw>
    );
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, childOne, childTwo]]])
        }
        workspaceRecency={{ parent: Date.now(), "child-1": Date.now(), "child-2": Date.now() }}
      />
    );

    const groupRow = view.getByTestId("task-group-best-of-live");
    expect(groupRow.dataset.running).toBe("true");
    expect(groupRow.textContent).toContain("1 running");
  });

  test("passes delegated activity from workflow descendants to parent rows", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const workflowChild = {
      ...createWorkspace("workflow-child", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Workflow step",
        workflowTask: { runId: "run-1", stepId: "step-1" },
      }),
      projects: singleProjectRefs,
    };
    const queuedGrandchild = {
      ...createWorkspace("queued-grandchild", {
        parentWorkspaceId: "workflow-child",
        taskStatus: "queued",
        title: "Queued follow-up",
      }),
      projects: singleProjectRefs,
    };

    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const sortedWorkspacesByProject = new Map([
      ["/projects/demo-project", [parentWorkspace, workflowChild, queuedGrandchild]],
    ]);

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={sortedWorkspacesByProject}
        workspaceRecency={{ parent: Date.now(), "workflow-child": Date.now() }}
      />
    );

    const parentRow = view.getByTestId(agentItemTestId("parent"));
    expect(parentRow.dataset.delegatedActive).toBe("1");
    expect(parentRow.dataset.delegatedQueued).toBe("1");
  });

  test("renders delegated workflow status through the real workspace row", () => {
    renderRealAgentListItems = true;
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const workflowChild = {
      ...createWorkspace("workflow-child", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Workflow step",
        workflowTask: { runId: "run-1", stepId: "step-1" },
      }),
      projects: singleProjectRefs,
    };
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, workflowChild]]])
        }
        workspaceRecency={{ parent: Date.now(), "workflow-child": Date.now() }}
      />
    );

    const parentRow = view.getByRole("button", { name: "Select workspace Parent workspace" });
    expect(parentRow.querySelector(".workspace-status-dot-active")).toBeTruthy();
    expect(within(parentRow).getByText("Workflow running · 1 sub-agent active")).toBeTruthy();
    expect(parentRow.getAttribute("aria-describedby")).toBe("workspace-status-description-parent");
  });

  test("groups workflow sub-agents per run, gathering non-contiguous members of concurrent runs", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const alphaOne = {
      ...createWorkspace("alpha-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };
    const betaOne = {
      ...createWorkspace("beta-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Run tests",
        workflowTask: { runId: "wfr_beta", stepId: "tests" },
      }),
      projects: singleProjectRefs,
    };
    const alphaTwo = {
      ...createWorkspace("alpha-2", {
        parentWorkspaceId: "parent",
        taskStatus: "queued",
        title: "Verify claims",
        workflowTask: { runId: "wfr_alpha", stepId: "verify", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, alphaOne, betaOne, alphaTwo]]])
        }
        workspaceRecency={{
          parent: Date.now(),
          "alpha-1": Date.now(),
          "beta-1": Date.now(),
          "alpha-2": Date.now(),
        }}
      />
    );

    // One header per run, even though beta-1 interleaves between the alpha tasks.
    const alphaHeader = view.getByTestId("task-group-wfr_alpha");
    const betaHeader = view.getByTestId("task-group-wfr_beta");
    expect(betaHeader).toBeTruthy();
    // The stamped workflow name reaches the header label.
    expect(alphaHeader.textContent).toContain("review-pipeline");
    // Workflow rows keep the live status text but omit the compact completed/total fraction.
    expect(betaHeader.textContent).toContain("1 running");
    expect(betaHeader.textContent).not.toContain("0/1");

    // Active workflow groups default to expanded (D6), so members render as
    // group members without an explicit toggle.
    const alphaOneRow = view.getByTestId(agentItemTestId("alpha-1"));
    const alphaTwoRow = view.getByTestId(agentItemTestId("alpha-2"));
    expect(alphaOneRow.dataset.connectorLayout).toBe("task-group-member");
    expect(alphaTwoRow.dataset.connectorLayout).toBe("task-group-member");
    expect(view.getByTestId(agentItemTestId("beta-1")).dataset.connectorLayout).toBe(
      "task-group-member"
    );
  });

  test("persisted collapse beats the active-run default and toggles persist", async () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    window.localStorage.setItem(
      "expandedTaskGroups",
      JSON.stringify({ "workflow:parent:wfr_alpha": false })
    );
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const task = {
      ...createWorkspace("alpha-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([["/projects/demo-project", [parentWorkspace, task]]])}
        workspaceRecency={{ parent: Date.now(), "alpha-1": Date.now() }}
      />
    );

    // The persisted user toggle wins over the active-run default expansion.
    expect(view.queryByTestId(agentItemTestId("alpha-1"))).toBeNull();

    fireEvent.click(view.getByTestId("task-group-wfr_alpha"));

    await waitFor(() => {
      expect(view.getByTestId(agentItemTestId("alpha-1"))).toBeTruthy();
    });
    const persisted = JSON.parse(
      window.localStorage.getItem("expandedTaskGroups") ?? "{}"
    ) as Record<string, boolean>;
    expect(persisted["workflow:parent:wfr_alpha"]).toBe(true);
  });

  test("active workflow groups keep completed siblings out of the left sidebar", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const completed = {
      ...createWorkspace("done-1", {
        parentWorkspaceId: "parent",
        taskStatus: "reported",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims" },
      }),
      projects: singleProjectRefs,
    };
    const running = {
      ...createWorkspace("run-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Verify claims",
        workflowTask: { runId: "wfr_alpha", stepId: "verify" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, completed, running]]])
        }
        workspaceRecency={{ parent: Date.now(), "done-1": Date.now(), "run-1": Date.now() }}
      />
    );

    expect(view.queryByTestId(agentItemTestId("done-1"))).toBeNull();
    expect(view.getByTestId(agentItemTestId("run-1"))).toBeTruthy();
  });

  test("retains an active workflow header between steps without showing inactive members", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const step = (taskStatus: FrontendWorkspaceMetadata["taskStatus"]) => ({
      ...createWorkspace("step-1", {
        parentWorkspaceId: "parent",
        taskStatus,
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims", workflowName: "review-pipeline" },
      }),
      projects: singleProjectRefs,
    });

    const renderProps = (child?: FrontendWorkspaceMetadata) =>
      ({
        collapsed: false,
        onToggleCollapsed: () => undefined,
        sortedWorkspacesByProject: new Map([
          ["/projects/demo-project", [parentWorkspace, ...(child ? [child] : [])]],
        ]),
        workspaceRecency: { parent: Date.now(), "step-1": Date.now() },
      }) as const;

    interruptibleWorkspaceIds.add("parent");
    activeWorkflowRunIdsByWorkspaceId.set("parent", ["wfr_alpha", "wfr_beta"]);
    const view = render(<ProjectSidebar {...renderProps(step("running"))} />);
    expect(view.getByTestId("task-group-wfr_alpha")).toBeTruthy();

    // Workflow-owned workers are deleted after reporting, so the inter-step render contains only
    // the parent workspace. The cached run-level descriptor keeps the header mounted independently.
    view.rerender(<ProjectSidebar {...renderProps()} />);
    expect(view.getByTestId("task-group-wfr_alpha")).toBeTruthy();
    expect(
      within(view.getByTestId("task-group-wfr_alpha")).getByText("Workflow running")
    ).toBeTruthy();
    expect(within(view.getByTestId("task-group-wfr_alpha")).queryByText("1 running")).toBeNull();
    expect(view.getByTestId("task-group-wfr_alpha").dataset.running).toBe("true");
    expect(view.getByTestId("task-group-wfr_alpha").dataset.aggregateState).toBe("active");
    expect(view.queryByTestId(agentItemTestId("step-1"))).toBeNull();

    // Run alpha finishes while run beta and the parent stream remain active. The exact run-id
    // subscription must prune only alpha even though both aggregate `isWorking` and the run count
    // remain unchanged.
    activeWorkflowRunIdsByWorkspaceId.set("parent", ["wfr_beta"]);
    act(() => {
      workspaceStoreSubscriptions.get("parent")?.();
    });
    expect(view.queryByTestId("task-group-wfr_alpha")).toBeNull();
  });

  test("does not reinsert selected inactive workflow members into the sidebar", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    });
    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          archivingWorkspaceIds: new Set<string>(),
          selectedWorkspace: {
            workspaceId: "done-1",
            projectPath: "/projects/demo-project",
            projectName: "demo-project",
            namedWorkspacePath: "/projects/demo-project/done-1",
          },
          setSelectedWorkspace: () => undefined,
          preflightArchiveWorkspace: preflightArchiveWorkspaceMock,
          archiveWorkspace: archiveWorkspaceActionMock,
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {},
          workspaceDraftPromotionsByProject: {},
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    // Two members so the run stays in the sidebar via its visible sibling; the
    // selected one is hidden by completed-sub-agent filtering.
    const hiddenSelected = {
      ...createWorkspace("done-1", {
        parentWorkspaceId: "parent",
        taskStatus: "reported",
        title: "Extract claims",
        workflowTask: { runId: "wfr_alpha", stepId: "claims" },
      }),
      projects: singleProjectRefs,
    };
    const interrupted = {
      ...createWorkspace("int-1", {
        parentWorkspaceId: "parent",
        taskStatus: "interrupted",
        title: "Verify claims",
        workflowTask: { runId: "wfr_alpha", stepId: "verify" },
      }),
      projects: singleProjectRefs,
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([["/projects/demo-project", [parentWorkspace, hiddenSelected, interrupted]]])
        }
        workspaceRecency={{ parent: Date.now(), "done-1": Date.now(), "int-1": Date.now() }}
      />
    );

    expect(view.queryByTestId("task-group-wfr_alpha")).toBeNull();
    expect(view.queryByTestId(agentItemTestId("done-1"))).toBeNull();
    expect(view.queryByTestId(agentItemTestId("int-1"))).toBeNull();
  });

  test("does not coalesce a best-of group when one candidate still has hidden child tasks", () => {
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));

    const singleProjectRefs = [
      { projectPath: "/projects/demo-project", projectName: "demo-project" },
    ];
    const parentWorkspace = {
      ...createWorkspace("parent", { title: "Parent workspace" }),
      projects: singleProjectRefs,
    };
    const bestOfGroup = { groupId: "best-of-non-leaf", index: 0, total: 2 } as const;
    const childOne = {
      ...createWorkspace("child-1", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Compare implementation options",
        bestOf: bestOfGroup,
      }),
      projects: singleProjectRefs,
    };
    const hiddenGrandchild = {
      ...createWorkspace("grandchild-1", {
        parentWorkspaceId: "child-1",
        taskStatus: "reported",
        title: "Nested follow-up",
      }),
      projects: singleProjectRefs,
    };
    const childTwo = {
      ...createWorkspace("child-2", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        title: "Compare implementation options",
        bestOf: { ...bestOfGroup, index: 1 },
      }),
      projects: singleProjectRefs,
    };

    const sortedWorkspacesByProject = new Map([
      ["/projects/demo-project", [parentWorkspace, childOne, hiddenGrandchild, childTwo]],
    ]);

    const projectConfig = { workspaces: [] };
    spyOn(ProjectContextModule, "useProjectContext").mockImplementation(() => ({
      userProjects: new Map([["/projects/demo-project", projectConfig]]),
      systemProjectPath: null,
      resolveProjectPath: () => null,
      getProjectConfig: () => projectConfig,
      loading: false,
      loaded: true,
      loadError: null,
      refreshProjects: () => Promise.resolve(),
      addProject: () => undefined,
      removeProject: () => Promise.resolve({ success: true }),
      getRemovalBlockers: () => Promise.resolve({ activeCount: 0, archivedCount: 0 }),
      isProjectCreateModalOpen: false,
      openProjectCreateModal: () => undefined,
      closeProjectCreateModal: () => undefined,
      workspaceModalState: {
        isOpen: false,
        projectPath: null,
        projectName: "",
        branches: [],
        defaultTrunkBranch: undefined,
        loadErrorMessage: null,
        isLoading: false,
      },
      openWorkspaceModal: () => Promise.resolve(),
      closeWorkspaceModal: () => undefined,
      getBranchesForProject: () => Promise.resolve({ branches: [], recommendedTrunk: null }),
      getSecrets: () => Promise.resolve([]),
      updateSecrets: () => Promise.resolve(),
      updateDisplayName: () => resolveVoidResult(),
      updateColor: () => resolveVoidResult(),
      updateIcon: () => resolveVoidResult(),
      updateCustomInstructions: () => resolveVoidResult(),
      updateCodeWorkspaceSyncPath: () => resolveVoidResult(),
      assignWorkspaceToSubProject: () => resolveVoidResult(),
      hasAnyProject: true,
      resolveNewChatProjectPath: () => "/projects/demo-project",
    }));

    const workspaceRecency = {
      parent: Date.now(),
      "child-1": Date.now(),
      "grandchild-1": Date.now(),
      "child-2": Date.now(),
    };

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={sortedWorkspacesByProject}
        workspaceRecency={workspaceRecency}
      />
    );

    expect(view.queryByTestId("task-group-best-of-non-leaf")).toBeNull();
    expect(view.getByTestId(agentItemTestId("child-1"))).toBeTruthy();
    expect(view.getByTestId(agentItemTestId("child-2"))).toBeTruthy();
    expect(view.queryByTestId(agentItemTestId("grandchild-1"))).toBeNull();
  });
});

describe("ProjectSidebar project agent count", () => {
  const demoProjectPath = "/projects/demo-project";

  beforeEach(() => setupProjectSidebarDom(demoProjectPath));
  afterEach(cleanupProjectSidebarDom);

  test("counts only top-level agents, not sub-agent descendants", () => {
    const createProjectWorkspace = (
      id: string,
      parentWorkspaceId?: string
    ): FrontendWorkspaceMetadata => ({
      id,
      name: `${id}-name`,
      title: id,
      projectName: "demo-project",
      projectPath: demoProjectPath,
      namedWorkspacePath: `${demoProjectPath}/${id}`,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      parentWorkspaceId,
    });

    const view = render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={
          new Map([
            [
              demoProjectPath,
              [
                createProjectWorkspace("root"),
                createProjectWorkspace("child-a", "root"),
                createProjectWorkspace("child-b", "root"),
                createProjectWorkspace("grandchild", "child-a"),
              ],
            ],
          ])
        }
        workspaceRecency={{}}
      />
    );

    const projectLabel = view.getByText("demo-project");
    expect(projectLabel.parentElement?.textContent).toBe("demo-project(1)");
  });
});

describe("ProjectSidebar archive confirmations", () => {
  beforeEach(() => setupProjectSidebarDom());
  afterEach(cleanupProjectSidebarDom);

  test("opens the archive confirmation modal when preflight finds untracked files", async () => {
    preflightArchiveWorkspaceMock = mock(
      (_workspaceId: string): Promise<ArchivePreflightActionResult> =>
        resolveArchivePreflight({
          kind: "confirm-lossy-untracked-files",
          paths: [".cache/", "temp.txt"],
        })
    );

    const workspace = {
      ...createWorkspace("archive-preflight-confirm"),
      projects: [{ projectPath: "/projects/demo-project", projectName: "demo-project" }],
    };
    const view = renderProjectSidebarForWorkspace(workspace);

    const archiveButton = document.createElement("button");
    expect(latestArchiveWorkspaceHandler).toBeTruthy();
    await act(async () => {
      await latestArchiveWorkspaceHandler?.(workspace.id, archiveButton);
    });

    expect(archiveWorkspaceActionMock).not.toHaveBeenCalled();
    expect(view.getByTestId("archive-confirmation-modal")).toBeTruthy();
    expect(view.getByText("Archive workspace with untracked files?")).toBeTruthy();
    expect(view.getByRole("button", { name: "Archive and delete files" })).toBeTruthy();
  });
});

describe("ProjectSidebar archive errors", () => {
  beforeEach(() => {
    cleanupDom = installDom();
    window.localStorage.clear();
    window.localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(["/projects/demo-project"]));
    settingsOpenMock = mock(() => undefined);
    projectContextValue = createProjectContextValue({
      userProjects: new Map([["/projects/demo-project", { workspaces: [] }]]),
    });
    installProjectSidebarTestDoubles();
    spyOn(PopoverErrorHookModule, "usePopoverError").mockImplementation(
      () =>
        ({
          error: null,
          showError: archivePopoverShowErrorMock,
          clearError: mock(() => undefined),
        }) as unknown as ReturnType<typeof PopoverErrorHookModule.usePopoverError>
    );
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
    mock.restore();
  });

  test("uses the shared toast fallback position for archive failures", async () => {
    archiveWorkspaceActionMock = mock(
      (
        _workspaceId: string,
        _options?: { acknowledgedUntrackedPaths?: string[] }
      ): Promise<ArchiveWorkspaceActionResult> =>
        Promise.resolve({ success: false as const, error: "snapshot failed" })
    );
    const apiWithArchivePreflight = createTestApiClient({
      workspace: {
        preflightArchive: () =>
          Promise.resolve({ success: true as const, data: { kind: "ready" as const } }),
      },
    });
    spyOn(APIModule, "useAPI").mockImplementation(() => ({
      api: apiWithArchivePreflight,
      status: "connected",
      error: null,
      authenticate: () => undefined,
      retry: () => undefined,
    }));

    const workspace = {
      ...createWorkspace("archive-target"),
      projects: [{ projectPath: "/projects/demo-project", projectName: "demo-project" }],
    };
    renderProjectSidebarForWorkspace(workspace);

    const archiveButton = document.createElement("button");
    expect(latestArchiveWorkspaceHandler).toBeTruthy();
    await act(async () => {
      await latestArchiveWorkspaceHandler?.(workspace.id, archiveButton);
    });

    expect(archiveWorkspaceActionMock).toHaveBeenCalledTimes(1);
    // No untracked files acknowledged (preflight returned "ready"), so options is undefined.
    expect(archiveWorkspaceActionMock).toHaveBeenCalledWith(workspace.id, undefined);

    await waitFor(() => {
      expect(archivePopoverShowErrorMock).toHaveBeenCalledTimes(1);
    });

    const args = archivePopoverShowErrorMock.mock.calls[0];
    expect(args?.[0]).toBe(workspace.id);
    expect(args?.[1]).toBe("snapshot failed");
    expect(args?.length).toBe(2);
  });
});

// #5143: cancel-creation forces the removal without the Force Delete dialog, so what the removal
// left behind (a devcontainer that may still hold the plan) must reach the user another way.
describe("ProjectSidebar cancel-creation warnings", () => {
  const showPopoverMock = mock(
    (_workspaceId: string, _message: string, _anchor?: { top: number; left: number }) => undefined
  );

  beforeEach(() => {
    setupProjectSidebarDom();
    showPopoverMock.mockClear();
    spyOn(PopoverErrorHookModule, "usePopoverError").mockImplementation(
      () =>
        ({
          error: null,
          showError: showPopoverMock,
          clearError: mock(() => undefined),
        }) as unknown as ReturnType<typeof PopoverErrorHookModule.usePopoverError>
    );
  });
  afterEach(cleanupProjectSidebarDom);

  test("shows what a cancelled creation's forced removal left behind", async () => {
    const description = "The devcontainer container labeled x was left behind";
    const removeWorkspaceMock = mock((_workspaceId: string, _options?: { force?: boolean }) =>
      Promise.resolve({
        success: true,
        warnings: [{ kind: "leftover" as const, description }],
      })
    );
    mockWorkspaceActions({ removeWorkspace: removeWorkspaceMock });
    const workspace = {
      ...createWorkspace("cancel-target"),
      projects: [{ projectPath: "/projects/demo-project", projectName: "demo-project" }],
    };
    renderProjectSidebarForWorkspace(workspace);

    expect(latestCancelCreationHandler).toBeTruthy();
    await act(async () => {
      await latestCancelCreationHandler?.(workspace.id);
    });

    expect(removeWorkspaceMock).toHaveBeenCalledWith(workspace.id, { force: true });
    expect(showPopoverMock).toHaveBeenCalledTimes(1);
    expect(showPopoverMock.mock.calls[0]?.[0]).toBe(workspace.id);
    expect(showPopoverMock.mock.calls[0]?.[1]).toContain(description);
  });
});

describe("ProjectSidebar project actions menu", () => {
  const demoProjectPath = "/projects/demo-project";

  beforeEach(() => setupProjectSidebarDom(demoProjectPath));
  afterEach(cleanupProjectSidebarDom);

  function renderSidebar() {
    return render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map()}
        workspaceRecency={{}}
      />
    );
  }

  test("renders always-visible new-chat and kebab buttons, and opens menu from kebab", () => {
    const view = renderSidebar();

    expect(view.getByRole("button", { name: "New chat in demo-project" })).toBeTruthy();
    const projectOptionsButton = view.getByRole("button", {
      name: "Project options for demo-project",
    });

    fireEvent.click(projectOptionsButton);

    const menu = view.getByTestId("project-actions-menu");
    const menuButtons = within(menu).getAllByRole("button");
    expect(menuButtons.map((button) => button.textContent)).toEqual([
      "Edit name",
      "Add sub-project",
      "Manage secrets",
      "Instructions",
      "Change color",
      "Change icon",
      "Delete...",
    ]);
  });

  test("opens the same project actions menu on right-click", () => {
    const view = renderSidebar();

    fireEvent.contextMenu(view.getByText("demo-project"));

    expect(view.getByTestId("project-actions-menu")).toBeTruthy();
    expect(view.getByRole("button", { name: "Edit name" })).toBeTruthy();
  });

  test("menu actions route to settings and delete confirmation", async () => {
    const removeProjectCalls: Array<{ path: string; options?: { force?: boolean } }> = [];
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [demoProjectPath, { workspaces: [{ path: `${demoProjectPath}/ws-1` }] }],
      ]),
      removeProject: (path, options) => {
        removeProjectCalls.push({ path, options });
        return Promise.resolve({ success: true });
      },
      // projects.list excludes archived workspaces, so the delete flow gets
      // blocker counts from the read-only backend preflight.
      getRemovalBlockers: () => Promise.resolve({ activeCount: 2, archivedCount: 3 }),
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Manage secrets" }));

    expect(settingsOpenMock).toHaveBeenCalledWith("secrets", {
      secretsProjectPath: demoProjectPath,
    });

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Instructions" }));

    expect(settingsOpenMock).toHaveBeenCalledWith("instructions", {
      instructionsProjectPath: demoProjectPath,
    });

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Delete..." }));

    // The confirmation dialog shows the backend-reported counts, and nothing
    // is removed before the user confirms.
    await waitFor(() => {
      expect(view.getByTestId("project-delete-confirmation-modal").textContent).toBe(
        "demo-project:2:3"
      );
    });
    expect(removeProjectCalls).toEqual([]);
  });

  test("a stale removal preflight cannot overwrite the newer confirmation dialog", async () => {
    const zetaProjectPath = "/projects/zeta-project";
    const resolvers = new Map<
      string,
      (counts: { activeCount: number; archivedCount: number }) => void
    >();
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [demoProjectPath, { workspaces: [{ path: `${demoProjectPath}/ws-1` }] }],
        [zetaProjectPath, { workspaces: [{ path: `${zetaProjectPath}/ws-1` }] }],
      ]),
      getRemovalBlockers: (path) =>
        new Promise((resolve) => {
          resolvers.set(path, resolve);
        }),
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Delete..." }));
    fireEvent.click(view.getByRole("button", { name: "Project options for zeta-project" }));
    fireEvent.click(view.getByRole("button", { name: "Delete..." }));

    await waitFor(() => {
      expect(resolvers.size).toBe(2);
    });

    // The newer preflight resolves first and opens its dialog.
    resolvers.get(zetaProjectPath)!({ activeCount: 1, archivedCount: 0 });
    await waitFor(() => {
      expect(view.getByTestId("project-delete-confirmation-modal").textContent).toBe(
        "zeta-project:1:0"
      );
    });

    // The slower, earlier preflight must be discarded, not overwrite the dialog.
    resolvers.get(demoProjectPath)!({ activeCount: 2, archivedCount: 3 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.getByTestId("project-delete-confirmation-modal").textContent).toBe(
      "zeta-project:1:0"
    );
  });

  test("delete removes an empty project immediately without a confirmation dialog", async () => {
    const removeProjectCalls: Array<{ path: string; options?: { force?: boolean } }> = [];
    projectContextValue = createProjectContextValue({
      userProjects: new Map([[demoProjectPath, { workspaces: [] }]]),
      removeProject: (path, options) => {
        removeProjectCalls.push({ path, options });
        return Promise.resolve({ success: true });
      },
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Delete..." }));

    await waitFor(() => {
      expect(removeProjectCalls).toEqual([{ path: demoProjectPath, options: undefined }]);
    });
    expect(view.queryByTestId("project-delete-confirmation-modal")).toBeNull();
  });

  test("the icon panel sets a project icon and clears it back to the initial", async () => {
    const updateIcon = mock((_projectPath: string, _icon: string | null) => resolveVoidResult());
    projectContextValue = createProjectContextValue({
      userProjects: new Map([[demoProjectPath, { workspaces: [] }]]),
      updateIcon,
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Change icon" }));
    // Without a stored icon the initial is the current choice.
    expect(
      view.getByRole("button", { name: "Use project initial" }).getAttribute("aria-pressed")
    ).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Set project icon to Rocket" }));

    await waitFor(() => {
      expect(updateIcon.mock.calls).toEqual([[demoProjectPath, "rocket"]]);
    });
    // Like a color swatch, a pick closes the panel but keeps the menu open.
    expect(view.queryByRole("group", { name: "Project icon" })).toBeNull();
    expect(view.getByTestId("project-actions-menu")).toBeTruthy();

    projectContextValue = createProjectContextValue({
      userProjects: new Map([[demoProjectPath, { workspaces: [], icon: "rocket" }]]),
      updateIcon,
    });
    view.rerender(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map()}
        workspaceRecency={{}}
      />
    );

    fireEvent.click(view.getByRole("button", { name: "Change icon" }));
    expect(
      view.getByRole("button", { name: "Set project icon to Rocket" }).getAttribute("aria-pressed")
    ).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Use project initial" }));

    await waitFor(() => {
      expect(updateIcon.mock.calls).toEqual([
        [demoProjectPath, "rocket"],
        [demoProjectPath, null],
      ]);
    });
  });

  test("the icon and color panels replace each other", () => {
    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Change color" }));
    expect(view.getByRole("button", { name: "Set project color to Blue" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Change icon" }));
    expect(view.getByRole("group", { name: "Project icon" })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Set project color to Blue" })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Change color" }));
    expect(view.queryByRole("group", { name: "Project icon" })).toBeNull();
  });

  test("reopening the color picker does not apply stale pending color", async () => {
    const updateColor = mock((_projectPath: string, _color: string | null) => resolveVoidResult());
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [
          demoProjectPath,
          {
            workspaces: [],
            color: "#6B7280",
          },
        ],
      ]),
      updateColor,
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Change color" }));

    // Let the initial sync settle so the picker starts from the current project color.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });

    fireEvent.click(view.getByTestId("hex-color-picker"));

    // Close before the next debounce window expires so this picker session leaves
    // behind a pending value that must not auto-commit on reopen.
    fireEvent.click(view.getByRole("button", { name: "Change color" }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });

    expect(updateColor).not.toHaveBeenCalled();

    fireEvent.click(view.getByRole("button", { name: "Change color" }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(updateColor).not.toHaveBeenCalled();
  });

  test("keeps in-progress project color edits across project refreshes", async () => {
    const updateColor = mock((_projectPath: string, _color: string | null) => resolveVoidResult());
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [
          demoProjectPath,
          {
            workspaces: [],
            color: "#6B7280",
          },
        ],
      ]),
      updateColor,
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Change color" }));

    const initialInput = view.container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(initialInput?.value).toBe("#6b7280");

    // The picker may load after the popover opens (#6982), so wait for it.
    fireEvent.click(await view.findByTestId("hex-color-picker"));

    await waitFor(() => {
      const input = view.container.querySelector<HTMLInputElement>('input[type="text"]');
      expect(input?.value).toBe("#123456");
    });

    // Simulate a project refresh echoing a new persisted color while the picker
    // remains open; the in-progress local edit should remain untouched.
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [
          demoProjectPath,
          {
            workspaces: [],
            color: "#112233",
          },
        ],
      ]),
      updateColor,
    });

    view.rerender(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map()}
        workspaceRecency={{}}
      />
    );

    const inputAfterRefresh = view.container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(inputAfterRefresh?.value).toBe("#123456");
  });

  test("marks section attention when a promoted draft workspace needs attention", () => {
    const promotedWorkspace = {
      ...createWorkspace("promoted-workspace", { title: "Promoted workspace" }),
      subProjectPath: "section-1",
      isInitializing: true,
    };

    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [
          demoProjectPath,
          {
            workspaces: [
              {
                path: `${demoProjectPath}/promoted-workspace`,
                subProjectPath: "section-1",
              },
            ],
          },
        ],
        [
          "section-1",
          {
            displayName: "Section 1",
            color: "#6B7280",
            parentProjectPath: demoProjectPath,
            workspaces: [],
          },
        ],
      ]),
    });

    spyOn(WorkspaceContextModule, "useWorkspaceActions").mockImplementation(
      () =>
        ({
          archivingWorkspaceIds: new Set<string>(),
          selectedWorkspace: null,
          setSelectedWorkspace: () => undefined,
          preflightArchiveWorkspace: preflightArchiveWorkspaceMock,
          archiveWorkspace: archiveWorkspaceActionMock,
          removeWorkspace: () => Promise.resolve({ success: true }),
          updateWorkspaceTitle: () => Promise.resolve({ success: true }),
          refreshWorkspaceMetadata: () => Promise.resolve(),
          pendingNewWorkspaceProject: null,
          pendingNewWorkspaceDraftId: null,
          workspaceDraftsByProject: {
            [demoProjectPath]: [
              {
                draftId: "draft-promoted",
                subProjectPath: "section-1",
                createdAt: Date.now(),
              },
            ],
          },
          workspaceDraftPromotionsByProject: {
            [demoProjectPath]: {
              "draft-promoted": promotedWorkspace,
            },
          },
          createWorkspaceDraft: () => undefined,
          openWorkspaceDraft: () => undefined,
          deleteWorkspaceDraft: () => undefined,
        }) as unknown as ReturnType<typeof WorkspaceContextModule.useWorkspaceActions>
    );

    render(
      <ProjectSidebar
        collapsed={false}
        onToggleCollapsed={() => undefined}
        sortedWorkspacesByProject={new Map([[demoProjectPath, [promotedWorkspace]]])}
        workspaceRecency={{}}
      />
    );

    const sectionHeaderCalls = (
      SectionHeaderModule.SectionHeader as unknown as {
        mock: {
          calls: Array<[Parameters<typeof SectionHeaderModule.SectionHeader>[0]]>;
        };
      }
    ).mock.calls;
    const sectionProps = sectionHeaderCalls
      .map(([props]) => props)
      .find((props) => props.section.id === "section-1");

    expect(sectionProps?.hasAttention).toBe(true);
  });

  test("collapses a sub-project on its first toggle", () => {
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        [demoProjectPath, { workspaces: [] }],
        [
          "section-1",
          { displayName: "Section 1", parentProjectPath: demoProjectPath, workspaces: [] },
        ],
      ]),
    });
    renderSidebar();
    const latestSectionProps = () =>
      (
        SectionHeaderModule.SectionHeader as unknown as {
          mock: { calls: Array<[Parameters<typeof SectionHeaderModule.SectionHeader>[0]]> };
        }
      ).mock.calls
        .map(([props]) => props)
        .findLast((props) => props.section.id === "section-1");

    expect(latestSectionProps()?.isExpanded).toBe(true);
    act(() => latestSectionProps()?.onToggleExpand?.());
    expect(latestSectionProps()?.isExpanded).toBe(false);
  });

  test("supports inline project name editing with Enter, Escape, and empty-to-null commit", async () => {
    const updateDisplayName = mock(() => resolveVoidResult());
    projectContextValue = createProjectContextValue({
      userProjects: new Map([[demoProjectPath, { workspaces: [], displayName: "Custom Name" }]]),
      updateDisplayName,
    });

    const view = renderSidebar();

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Edit name" }));

    const input = view.getByRole("textbox", { name: "Edit project name for demo-project" });
    expect((input as HTMLInputElement).value).toBe("Custom Name");

    fireEvent.change(input, { target: { value: "  Renamed Project  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(updateDisplayName).toHaveBeenCalledWith(demoProjectPath, "Renamed Project");
    });

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Edit name" }));

    const escapeInput = view.getByRole("textbox", { name: "Edit project name for demo-project" });
    fireEvent.change(escapeInput, { target: { value: "Do not save" } });
    fireEvent.keyDown(escapeInput, { key: "Escape" });

    expect(updateDisplayName.mock.calls.length).toBe(1);

    fireEvent.click(view.getByRole("button", { name: "Project options for demo-project" }));
    fireEvent.click(view.getByRole("button", { name: "Edit name" }));

    const emptyInput = view.getByRole("textbox", { name: "Edit project name for demo-project" });
    fireEvent.change(emptyInput, { target: { value: "   " } });
    fireEvent.blur(emptyInput);

    await waitFor(() => {
      expect(updateDisplayName).toHaveBeenCalledWith(demoProjectPath, null);
    });
  });

  test("renders displayName when set and falls back to basename when unset", () => {
    projectContextValue = createProjectContextValue({
      userProjects: new Map([
        ["/projects/custom-name-project", { workspaces: [], displayName: "Custom Label" }],
        ["/projects/fallback-project", { workspaces: [] }],
      ]),
    });

    const view = renderSidebar();

    expect(view.getByText("Custom Label")).toBeTruthy();
    expect(view.getByText("fallback-project")).toBeTruthy();
  });
});
