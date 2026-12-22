import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { AgentListItem } from "@/browser/components/AgentListItem/AgentListItem";
import { APIProvider } from "@/browser/contexts/API";
import { ProjectProvider } from "@/browser/contexts/ProjectContext";
import { TitleEditProvider } from "@/browser/contexts/WorkspaceTitleEditContext";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import { screen, waitFor, userEvent } from "storybook/test";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import { NOW, createWorkspace } from "@/browser/stories/mocks/workspaces";
import { useWorkspaceStoreRaw, workspaceStore } from "@/browser/stores/WorkspaceStore";
import { updatePersistedState } from "@/browser/hooks/usePersistedState";
import {
  LEFT_SIDEBAR_COLLAPSED_KEY,
  getStatusStateKey,
  getWorkspaceLastReadKey,
} from "@/common/constants/storage";
import type {
  AgentRowRenderMeta,
  WorkspaceSubAgentsSummary,
} from "@/browser/utils/ui/workspaceFiltering";
import type { WorkspaceActivitySnapshot } from "@/common/orpc/types";

const meta: Meta<typeof AgentListItem> = {
  title: "Components/AgentListItem",
  component: AgentListItem,
  parameters: {
    layout: "padded",
  },
};

export default meta;
type Story = StoryObj<typeof meta>;

const PROJECT_PATH = "/home/user/projects/workspace-item-states";
const PROJECT_NAME = "workspace-item-states";
const STORY_WORKSPACES = [
  createWorkspace({
    id: "ws-selected",
    name: "selected",
    title: "Selected agent workflow",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 1_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-active",
    name: "active",
    title: "Active agent workflow",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 2_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-idle",
    name: "idle",
    title: "Idle agent workflow",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 3_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-error",
    name: "error",
    title: "Error state agent workflow",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 4_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-question",
    name: "question",
    title: "Agent workflow needs input",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 5_000).toISOString(),
  }),
];

function StoryScaffold(props: {
  children: ReactNode;
  activeWorkspaceId?: string;
  workspaces?: ReadonlyArray<(typeof STORY_WORKSPACES)[number]>;
  rowContainerClassName?: string;
  workspaceActivitySnapshots?: Record<string, WorkspaceActivitySnapshot>;
}) {
  const api = createMockORPCClient({
    workspaceActivitySnapshots: props.workspaceActivitySnapshots,
    onChat: (workspaceId, emit) => {
      emit({ type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false });
      if (workspaceId === "ws-active") {
        emit({
          type: "stream-start",
          workspaceId,
          messageId: "story-ws-active-stream",
          model: "mock-model",
          historySequence: 1_000,
          startTime: NOW,
        });
      }
      if (workspaceId === "ws-error") {
        emit({
          type: "stream-start",
          workspaceId,
          messageId: "story-ws-error-stream",
          model: "mock-model",
          historySequence: 1_001,
          startTime: NOW,
        });
        emit({
          type: "stream-abort",
          workspaceId,
          messageId: "story-ws-error-stream",
          abortReason: "system",
        });
      }
      if (workspaceId === "ws-question") {
        emit({
          type: "stream-start",
          workspaceId,
          messageId: "story-ws-question-stream",
          model: "mock-model",
          historySequence: 1_002,
          startTime: NOW,
        });
        emit({
          type: "tool-call-start",
          workspaceId,
          messageId: "story-ws-question-stream",
          toolCallId: "story-call-ask-1",
          toolName: "ask_user_question",
          args: {
            questions: [
              {
                id: "scope",
                prompt: "Which approach should we use?",
                options: [
                  { id: "a", label: "Approach A" },
                  { id: "b", label: "Approach B" },
                ],
              },
            ],
          },
          tokens: 5,
          timestamp: NOW,
        });
      }
    },
  });
  const workspaceStoreRaw = useWorkspaceStoreRaw();
  useEffect(() => {
    workspaceStoreRaw.setClient(api);
    return () => {
      workspaceStoreRaw.setClient(null);
    };
  }, [api, workspaceStoreRaw]);
  const workspaces = props.workspaces ?? STORY_WORKSPACES;
  for (const workspace of workspaces) {
    workspaceStore.addWorkspace(workspace);
  }
  workspaceStore.setActiveWorkspaceId(props.activeWorkspaceId ?? null);
  updatePersistedState(LEFT_SIDEBAR_COLLAPSED_KEY, false);
  updatePersistedState(getStatusStateKey("ws-selected"), {
    emoji: "🔍",
    message: "Agent text will go here like so",
  });
  updatePersistedState(getStatusStateKey("ws-active"), {
    emoji: "🔧",
    message: "Agent text will go here like so",
  });
  updatePersistedState(getStatusStateKey("ws-error"), {
    emoji: "🔧",
    message: "Build failed with error",
  });
  updatePersistedState(getStatusStateKey("ws-question"), {
    emoji: "🔍",
    message: "Agent has a question for you",
  });

  return (
    <APIProvider client={api}>
      <ProjectProvider>
        <TitleEditProvider onUpdateTitle={() => Promise.resolve({ success: true })}>
          <TooltipProvider>
            <DndProvider backend={HTML5Backend}>
              <div className="border-border bg-surface-primary w-[360px] rounded-md border p-2">
                <div className={props.rowContainerClassName ?? "space-y-1"}>{props.children}</div>
              </div>
            </DndProvider>
          </TooltipProvider>
        </TitleEditProvider>
      </ProjectProvider>
    </APIProvider>
  );
}

// Labeled wrapper so each gallery permutation stays visually distinct and
// identifiable to reviewers even though many states now share one snapshot.
function GallerySection(props: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium opacity-60">{props.label}</div>
      {props.children}
    </div>
  );
}

// Shared row factory so gallery permutations don't duplicate the long prop list.
function WorkspaceRow(props: {
  workspace: (typeof STORY_WORKSPACES)[number];
  isSelected?: boolean;
  isArchiving?: boolean;
  rowRenderMeta?: AgentRowRenderMeta;
  hiddenSubAgentsSummary?: WorkspaceSubAgentsSummary;
  /** Flat-mode project identity: renders the avatar layout. */
  project?: FlatProject;
}) {
  return (
    <AgentListItem
      metadata={props.workspace}
      projectPath={PROJECT_PATH}
      projectName={PROJECT_NAME}
      projectBadgeName={props.project?.name}
      projectBadgeColor={props.project?.color}
      projectBadgeIcon={props.project?.icon}
      rowRenderMeta={props.rowRenderMeta}
      hiddenSubAgentsSummary={props.hiddenSubAgentsSummary}
      onToggleSubAgents={() => undefined}
      isSelected={props.isSelected ?? false}
      isArchiving={props.isArchiving === true}
      onSelectWorkspace={() => undefined}
      onForkWorkspace={() => Promise.resolve()}
      onArchiveWorkspace={() => Promise.resolve()}
      onCancelCreation={() => Promise.resolve()}
    />
  );
}

// The design handoff's sample projects, in their palette colors.
interface FlatProject {
  name: string;
  color: string;
  icon?: string;
}
const CODER_PROJECT: FlatProject = { name: "coder", color: "#e54545" };
const XUM_PROJECT: FlatProject = { name: "xum", color: "#4ab5a7" };
const DOGFOOD_PROJECT: FlatProject = { name: "dogfood", color: "#4caf7c" };
const ROCKET_PROJECT: FlatProject = { name: "launchpad", color: "#5a9bd4", icon: "rocket" };

function DraftRow(props: { project?: FlatProject; promptPreview?: string }) {
  return (
    <AgentListItem
      variant="draft"
      projectBadgeName={props.project?.name}
      projectBadgeColor={props.project?.color}
      projectBadgeIcon={props.project?.icon}
      draft={{
        draftId: "draft-state",
        draftNumber: 1,
        title: "Draft agent workflow",
        promptPreview: props.promptPreview ?? "",
        onOpen: () => undefined,
        onDelete: () => undefined,
      }}
      projectPath={PROJECT_PATH}
      isSelected={false}
    />
  );
}

// Gallery merging the primary single-workspace visual states (formerly the
// FigmaStates, Selected, Active, ErrorState, Archiving, Question, and Draft
// stories) into one snapshot. Status text/emoji is per-workspace (driven by the
// persisted status state set in StoryScaffold), so each row shows its own state.
function renderStatesGallery() {
  return (
    <StoryScaffold activeWorkspaceId="ws-active">
      <GallerySection label="Selected">
        <WorkspaceRow workspace={STORY_WORKSPACES[0]} isSelected />
      </GallerySection>
      <GallerySection label="Active (streaming)">
        <WorkspaceRow workspace={STORY_WORKSPACES[1]} />
      </GallerySection>
      <GallerySection label="Idle">
        <WorkspaceRow workspace={STORY_WORKSPACES[2]} />
      </GallerySection>
      <GallerySection label="Error">
        <WorkspaceRow workspace={STORY_WORKSPACES[3]} />
      </GallerySection>
      <GallerySection label="Archiving">
        <WorkspaceRow workspace={STORY_WORKSPACES[3]} isArchiving />
      </GallerySection>
      <GallerySection label="Question">
        <WorkspaceRow workspace={STORY_WORKSPACES[4]} />
      </GallerySection>
      <GallerySection label="Draft">
        <DraftRow />
      </GallerySection>
      {/* Flat sidebar mode: project avatar with the status dot on its corner. */}
      <GallerySection label="Flat: Selected">
        <WorkspaceRow workspace={STORY_WORKSPACES[0]} isSelected project={XUM_PROJECT} />
      </GallerySection>
      <GallerySection label="Flat: Active (streaming)">
        <WorkspaceRow workspace={STORY_WORKSPACES[1]} project={CODER_PROJECT} />
      </GallerySection>
      <GallerySection label="Flat: Idle">
        <WorkspaceRow workspace={STORY_WORKSPACES[2]} project={DOGFOOD_PROJECT} />
      </GallerySection>
      <GallerySection label="Flat: Draft">
        <DraftRow project={DOGFOOD_PROJECT} />
      </GallerySection>
      <GallerySection label="Flat: Project icon">
        <WorkspaceRow workspace={STORY_WORKSPACES[2]} project={ROCKET_PROJECT} />
        <DraftRow project={ROCKET_PROJECT} promptPreview="Plan the launch checklist" />
      </GallerySection>
    </StoryScaffold>
  );
}

function renderSingleWorkspaceState(workspaceIndex: number, options?: { isArchiving?: boolean }) {
  const workspace = STORY_WORKSPACES[workspaceIndex];
  return (
    <StoryScaffold activeWorkspaceId={workspace.id}>
      <AgentListItem
        metadata={workspace}
        projectPath={PROJECT_PATH}
        projectName={PROJECT_NAME}
        isSelected={workspace.id === "ws-selected"}
        isArchiving={options?.isArchiving === true}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
    </StoryScaffold>
  );
}

function renderIdleState(isUnread: boolean) {
  const workspace = STORY_WORKSPACES[2];
  const createdAtMs = Date.parse(workspace.createdAt ?? new Date(NOW).toISOString());
  // Explicitly control idle visual state for stories: unread => gray ring dot, seen => hidden dot.
  updatePersistedState(
    getWorkspaceLastReadKey(workspace.id),
    isUnread ? createdAtMs - 60_000 : createdAtMs + 60_000
  );
  return renderSingleWorkspaceState(2);
}

const SUB_AGENT_ROW_META_BASE = {
  depth: 1,
  rowKind: "subagent",
  sharedTrunkActiveThroughRow: false,
  sharedTrunkActiveBelowRow: false,
  isBranchActive: false,
  ancestorTrunks: [],
} as const satisfies Omit<AgentRowRenderMeta, "connectorPosition">;

function createSubAgentRowRenderMeta(
  connectorPosition: AgentRowRenderMeta["connectorPosition"],
  overrides?: Partial<
    Pick<
      AgentRowRenderMeta,
      "isBranchActive" | "sharedTrunkActiveThroughRow" | "sharedTrunkActiveBelowRow"
    >
  >
): AgentRowRenderMeta {
  return {
    ...SUB_AGENT_ROW_META_BASE,
    connectorPosition,
    ...overrides,
  };
}

const NESTED_CONNECTOR_PARENT_ROW_META = {
  depth: 0,
  rowKind: "primary",
  connectorPosition: "single",
  sharedTrunkActiveThroughRow: false,
  sharedTrunkActiveBelowRow: false,
  isBranchActive: true,
  ancestorTrunks: [],
  isUnfolded: true,
  childRail: { active: true },
} as const satisfies AgentRowRenderMeta;

const APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES = [
  createWorkspace({
    id: "ws-sidebar-parent",
    name: "sidebar-parent",
    title: "Sidebar parent agent",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 11_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-sidebar-sub-1",
    name: "sidebar-sub-1",
    title: "Active sub-agent 1",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 12_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-sidebar-sub-2",
    name: "sidebar-sub-2",
    title: "Active sub-agent 2",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 13_000).toISOString(),
  }),
  createWorkspace({
    id: "ws-sidebar-sub-3",
    name: "sidebar-sub-3",
    title: "Active sub-agent 3",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 14_000).toISOString(),
  }),
];

function renderAppSidebarThreeActiveSubAgents() {
  return (
    <StoryScaffold
      workspaces={APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES}
      rowContainerClassName="space-y-0"
    >
      <AgentListItem
        metadata={APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES[0]}
        projectPath={PROJECT_PATH}
        projectName={PROJECT_NAME}
        rowRenderMeta={NESTED_CONNECTOR_PARENT_ROW_META}
        isSelected={false}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
      <AgentListItem
        metadata={APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES[1]}
        projectPath={PROJECT_PATH}
        projectName={PROJECT_NAME}
        rowRenderMeta={createSubAgentRowRenderMeta("middle", {
          isBranchActive: true,
          sharedTrunkActiveThroughRow: true,
          sharedTrunkActiveBelowRow: true,
        })}
        isSelected={false}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
      <AgentListItem
        metadata={APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES[2]}
        projectPath={PROJECT_PATH}
        projectName={PROJECT_NAME}
        rowRenderMeta={createSubAgentRowRenderMeta("middle", {
          isBranchActive: true,
          sharedTrunkActiveThroughRow: true,
          sharedTrunkActiveBelowRow: true,
        })}
        isSelected={false}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
      <AgentListItem
        metadata={APP_SIDEBAR_ACTIVE_SUBAGENT_WORKSPACES[3]}
        projectPath={PROJECT_PATH}
        projectName={PROJECT_NAME}
        rowRenderMeta={createSubAgentRowRenderMeta("last", {
          isBranchActive: true,
          sharedTrunkActiveThroughRow: true,
          sharedTrunkActiveBelowRow: false,
        })}
        isSelected={false}
        onSelectWorkspace={() => undefined}
        onForkWorkspace={() => Promise.resolve()}
        onArchiveWorkspace={() => Promise.resolve()}
        onCancelCreation={() => Promise.resolve()}
      />
    </StoryScaffold>
  );
}

function renderWorkflowOnlyActivity() {
  const workflowWorkspace = createWorkspace({
    id: "ws-workflow-only",
    name: "workflow-only",
    title: "Workflow-only run",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 6_000).toISOString(),
  });

  return (
    <StoryScaffold
      workspaces={[workflowWorkspace]}
      workspaceActivitySnapshots={{
        [workflowWorkspace.id]: {
          recency: NOW,
          streaming: false,
          lastModel: null,
          lastThinkingLevel: null,
          activeWorkflowRunCount: 1,
        },
      }}
    >
      <WorkspaceRow workspace={workflowWorkspace} />
    </StoryScaffold>
  );
}

// Idle workspace parked on an armed background bash monitor: pulsing
// backgrounded-blue "waiting" dot + "Watching background bash" caption.
function renderBashMonitorWaiting() {
  const monitorWorkspace = createWorkspace({
    id: "ws-bash-monitor",
    name: "bash-monitor",
    title: "Waiting on background bash monitor",
    projectName: PROJECT_NAME,
    projectPath: PROJECT_PATH,
    createdAt: new Date(NOW - 6_000).toISOString(),
  });

  return (
    <StoryScaffold
      workspaces={[monitorWorkspace]}
      workspaceActivitySnapshots={{
        [monitorWorkspace.id]: {
          recency: NOW,
          streaming: false,
          lastModel: null,
          lastThinkingLevel: null,
          activeBashMonitorCount: 1,
        },
      }}
    >
      <WorkspaceRow workspace={monitorWorkspace} />
    </StoryScaffold>
  );
}

// Composite gallery covering the primary single-workspace states. Replaces the
// former FigmaStates, Selected, Active, ErrorState, Archiving, Question, and
// Draft stories — one snapshot, all states preserved and labeled.
export const WorkflowOnlyActivity: Story = {
  args: undefined as never,
  render: renderWorkflowOnlyActivity,
};

export const BashMonitorWaiting: Story = {
  args: undefined as never,
  render: renderBashMonitorWaiting,
};

const ALIGNMENT_TOLERANCE_PX = 0.5;

function centerY(rect: DOMRect): number {
  return rect.top + rect.height / 2;
}

/**
 * Checks every flat (avatar) row: the avatar centers on the text block (title alone or title plus
 * subtitle), and the hover action button centers on the title line.
 */
function assertAvatarRowsAligned(canvasElement: HTMLElement): void {
  let oneLineRows = 0;
  let twoLineRows = 0;
  for (const row of canvasElement.querySelectorAll<HTMLElement>('[role="button"]')) {
    const avatar = row.querySelector('[data-testid^="workspace-project-avatar-"]');
    if (avatar == null) continue;
    const textColumn = Array.from(row.children).find(
      (child) => getComputedStyle(child).position !== "absolute" && !child.contains(avatar)
    );
    // Measure the lines, not the column: a stretched grid item would hide misalignment.
    const titleLine = textColumn?.firstElementChild;
    const lastLine = textColumn?.lastElementChild;
    const actionButton = row.querySelector(
      'button[aria-label^="Workspace actions for"], button[aria-label^="Delete workspace draft"]'
    );
    const label = row.getAttribute("aria-label") ?? "row";
    if (titleLine == null || lastLine == null || actionButton == null) {
      throw new Error(`${label}: missing text column, title line, or action button`);
    }
    const titleRect = titleLine.getBoundingClientRect();
    const textBottom = lastLine.getBoundingClientRect().bottom;
    const isTwoLine = textBottom - titleRect.bottom > ALIGNMENT_TOLERANCE_PX;
    if (isTwoLine) twoLineRows++;
    else oneLineRows++;

    const textCenter = (titleRect.top + textBottom) / 2;
    const avatarCenter = centerY(avatar.getBoundingClientRect());
    if (Math.abs(avatarCenter - textCenter) > ALIGNMENT_TOLERANCE_PX) {
      throw new Error(
        `${label}: avatar center ${avatarCenter} is not centered on the text (${textCenter})`
      );
    }
    const actionCenter = centerY(actionButton.getBoundingClientRect());
    if (Math.abs(actionCenter - centerY(titleRect)) > ALIGNMENT_TOLERANCE_PX) {
      throw new Error(
        `${label}: action center ${actionCenter} is not on the title line (${centerY(titleRect)})`
      );
    }
  }
  if (oneLineRows === 0 || twoLineRows === 0) {
    throw new Error(
      `Expected one-line and two-line avatar rows, got ${oneLineRows} and ${twoLineRows}`
    );
  }
}

export const States: Story = {
  args: undefined as never,
  render: renderStatesGallery,
  play: async ({ canvasElement }) => {
    // Status lines arrive through persisted state and the store, so wait for the layout to settle.
    await waitFor(() => assertAvatarRowsAligned(canvasElement));
  },
};

// Idle seen vs unread are kept as separate stories: both drive the same
// ws-idle last-read persisted key, so they cannot coexist in one scaffold.
export const IdleSeen: Story = {
  args: undefined as never,
  render: () => renderIdleState(false),
};

export const IdleNotSeen: Story = {
  args: undefined as never,
  render: () => renderIdleState(true),
};

const FOLDED_ROW_META = {
  ...NESTED_CONNECTOR_PARENT_ROW_META,
  isUnfolded: false,
  childRail: undefined,
} as const satisfies AgentRowRenderMeta;

const FOLDED_SUMMARY: WorkspaceSubAgentsSummary = {
  subAgentCount: 3,
  runningSubAgentCount: 2,
  queuedSubAgentCount: 1,
  runningWorkflowRunCount: 0,
  queuedWorkflowRunCount: 0,
  runningWorkflowAgentCount: 0,
  queuedWorkflowAgentCount: 0,
  workflowRunIds: new Set(),
  needsYouCount: 0,
  failedCount: 0,
};

// Composite gallery for sub-agent row permutations. Replaces the eleven former
// SubAgent* / Parent* stories with one labeled snapshot. activeWorkspaceId is
// "ws-active": rows backed by ws-active (which has persisted status state) show
// status text, matching the former "...With Status Text" variants, while
// ws-idle rows show none — exactly as before. The single AppSidebar story stays
// separate because it uses a distinct workspace set.
function renderSubAgentGallery() {
  // ws-idle (index 2) used as a generic sub-agent row with no status text.
  const idle = STORY_WORKSPACES[2];
  // ws-active (index 1) carries persisted status state, so its rows render the
  // status-text treatment from the former "...With Status Text" stories.
  const active = STORY_WORKSPACES[1];
  // Own ws-idle's last-read state. IdleSeen/IdleNotSeen write the same persisted
  // key, so without pinning it here the idle rows inherit whichever sibling story
  // rendered last and flip between "idle" (primary title) and "seen" (tertiary
  // title), causing a non-deterministic snapshot diff. Pin to unread (matching the
  // workspace's "idle" semantics) so the gallery is stable regardless of order.
  const idleCreatedAtMs = Date.parse(idle.createdAt ?? new Date(NOW).toISOString());
  updatePersistedState(getWorkspaceLastReadKey(idle.id), idleCreatedAtMs - 60_000);
  return (
    // storybook-static-subagent-connectors freezes the active sub-agent connector
    // animation for this gallery (see globals.css) so snapshots don't race the
    // infinite stroke-dashoffset/translate animation to a random frame.
    <StoryScaffold
      activeWorkspaceId="ws-active"
      rowContainerClassName="storybook-static-subagent-connectors space-y-1"
    >
      <GallerySection label="Middle">
        <WorkspaceRow workspace={idle} rowRenderMeta={createSubAgentRowRenderMeta("middle")} />
      </GallerySection>
      <GallerySection label="Running">
        <WorkspaceRow
          workspace={{ ...idle, taskStatus: "running" }}
          rowRenderMeta={createSubAgentRowRenderMeta("middle", {
            isBranchActive: true,
            sharedTrunkActiveThroughRow: true,
            sharedTrunkActiveBelowRow: true,
          })}
        />
      </GallerySection>
      <GallerySection label="Last">
        <WorkspaceRow workspace={idle} rowRenderMeta={createSubAgentRowRenderMeta("last")} />
      </GallerySection>
      <GallerySection label="Single">
        <WorkspaceRow workspace={idle} rowRenderMeta={createSubAgentRowRenderMeta("single")} />
      </GallerySection>
      <GallerySection label="Middle Selected">
        <WorkspaceRow
          workspace={idle}
          rowRenderMeta={createSubAgentRowRenderMeta("middle")}
          isSelected
        />
      </GallerySection>
      <GallerySection label="With Status Text">
        <WorkspaceRow workspace={active} rowRenderMeta={createSubAgentRowRenderMeta("middle")} />
      </GallerySection>
      <GallerySection label="Middle Selected With Status Text">
        <WorkspaceRow
          workspace={active}
          rowRenderMeta={createSubAgentRowRenderMeta("middle")}
          isSelected
        />
      </GallerySection>
      <GallerySection label="Last With Status Text">
        <WorkspaceRow workspace={active} rowRenderMeta={createSubAgentRowRenderMeta("last")} />
      </GallerySection>
      <GallerySection label="Last Selected">
        <WorkspaceRow
          workspace={idle}
          rowRenderMeta={createSubAgentRowRenderMeta("last")}
          isSelected
        />
      </GallerySection>
      <GallerySection label="Last Selected With Status Text">
        <WorkspaceRow
          workspace={active}
          rowRenderMeta={createSubAgentRowRenderMeta("last")}
          isSelected
        />
      </GallerySection>
      <GallerySection label="Queued">
        <WorkspaceRow
          workspace={{ ...idle, taskStatus: "queued" }}
          rowRenderMeta={createSubAgentRowRenderMeta("single")}
        />
      </GallerySection>
      <GallerySection label="Folded">
        <WorkspaceRow
          workspace={idle}
          rowRenderMeta={FOLDED_ROW_META}
          hiddenSubAgentsSummary={FOLDED_SUMMARY}
        />
      </GallerySection>
      <GallerySection label="Folded, An Agent Needs You">
        <WorkspaceRow
          workspace={idle}
          rowRenderMeta={FOLDED_ROW_META}
          hiddenSubAgentsSummary={{ ...FOLDED_SUMMARY, needsYouCount: 1 }}
        />
      </GallerySection>
      <GallerySection label="Folded Over The Open Chat">
        <WorkspaceRow
          workspace={idle}
          rowRenderMeta={{ ...FOLDED_ROW_META, foldedSelectionTitle: "Write unit tests" }}
          hiddenSubAgentsSummary={FOLDED_SUMMARY}
        />
      </GallerySection>
    </StoryScaffold>
  );
}

export const SubAgentStates: Story = {
  args: undefined as never,
  name: "SubAgent States/Gallery",
  render: renderSubAgentGallery,
  // ws-active streams asynchronously: the scaffold's onChat emits stream-start
  // through a fire-and-forget store subscription (ensureOnChatSubscriptions
  // → void runOnChatSubscription), which flips its rows to the "active" visual
  // state (success-colored status dot). With no play() the snapshot races that
  // async transition and captures the dot as active-or-not at random. Wait for
  // the settled signal so every snapshot captures the same frame.
  play: async ({ canvasElement }) => {
    await waitFor(() => {
      if (!canvasElement.querySelector(".workspace-status-dot-active")) {
        throw new Error("ws-active streaming status dot has not settled yet");
      }
    });
  },
};

export const AppSidebarThreeActiveSubAgents: Story = {
  args: undefined as never,
  name: "SubAgent States/App Sidebar Three Active Sub-Agents",
  render: renderAppSidebarThreeActiveSubAgents,
};

export const ClickKebabButton: Story = {
  args: undefined as never,
  render: () => renderSingleWorkspaceState(1),
  play: async ({ canvasElement }) => {
    await waitFor(() => {
      const row = canvasElement.querySelector<HTMLElement>('[data-workspace-id="ws-active"]');
      if (!row) throw new Error("ws-active row not found");
    });

    const row = canvasElement.querySelector<HTMLElement>('[data-workspace-id="ws-active"]')!;
    await userEvent.hover(row);

    const kebabButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label^="Workspace actions for"]'
    );
    if (!kebabButton) {
      throw new Error("workspace kebab button not found");
    }

    await userEvent.click(kebabButton);
    await screen.findByText("Generate new title");
  },
};
