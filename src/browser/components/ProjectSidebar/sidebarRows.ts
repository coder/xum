import {
  computeRowMetaForVisibleNodes,
  isSidebarSubAgentInProgress,
  isSidebarSubAgentRunning,
  placeInCreatorTree,
  type AgentRowRenderMeta,
  type DelegatedActivityOptions,
} from "@/browser/utils/ui/workspaceFiltering";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import {
  computeSidebarTaskGroups,
  type SidebarTaskGroupModel,
  type SidebarTaskGroupsResult,
} from "./sidebarTaskGroups";

/** One visible row of a sidebar workspace list, in display order. */
export type SidebarRow =
  | {
      kind: "workspace";
      id: string;
      workspace: FrontendWorkspaceMetadata;
      /** Title of the enclosing group header, for a group member. */
      groupTitle?: string;
      /** All it would unfold is its finished line. */
      hasOnlyFinished: boolean;
      meta: AgentRowRenderMeta;
    }
  | {
      kind: "group";
      id: string;
      group: SidebarTaskGroupModel;
      isExpanded: boolean;
      meta: AgentRowRenderMeta;
    }
  | {
      kind: "finished";
      id: string;
      /** The workspace ID or group storage key whose finished sub-agents this line folds. */
      ownerId: string;
      count: number;
      isExpanded: boolean;
      meta: AgentRowRenderMeta;
    };

export interface SidebarRowTree {
  /** The top-level workspaces, in list order. A top-level group counts as its first member. */
  roots: FrontendWorkspaceMetadata[];
  /** Each root's visible rows: the root (or its group), then the unfolded subtree. */
  rowsByRootId: ReadonlyMap<string, SidebarRow[]>;
}

interface BuildSidebarRowsParams extends DelegatedActivityOptions {
  /** One list's rows, creators before what they created (buildSortedWorkspacesByProject). */
  rows: readonly FrontendWorkspaceMetadata[];
  /** Workspaces start folded: the arrow is the user's choice, so agents never unfold a row. */
  isUnfolded: (workspaceId: string) => boolean;
  isFinishedExpanded: (ownerId: string) => boolean;
  isGroupExpanded: (group: SidebarTaskGroupModel) => boolean;
  /**
   * Gets the unfinished groups and returns, per parent workspace, the workflow headers to keep
   * while their run is between steps and has no worker row.
   */
  retainGroups?: (
    groups: ReadonlyMap<string, SidebarTaskGroupModel>
  ) => ReadonlyMap<string, SidebarTaskGroupModel[]>;
  selectedWorkspaceId?: string;
}

type RowContent =
  | { kind: "workspace"; workspace: FrontendWorkspaceMetadata; groupTitle?: string }
  | { kind: "group"; group: SidebarTaskGroupModel }
  | { kind: "finished"; ownerId: string };

interface RowNode {
  id: string;
  content: RowContent;
  children: RowNode[];
  /** Shows its children. */
  isOpen: boolean;
  /** This row, or one nested under it, is running. */
  isRunning: boolean;
}

export function getFinishedRowId(ownerId: string): string {
  return `finished:${ownerId}`;
}

/** One list's workspaces by their place in the creator tree. */
interface WorkspaceIndex {
  rows: FrontendWorkspaceMetadata[];
  topLevelRows: FrontendWorkspaceMetadata[];
  childrenOf: (row: FrontendWorkspaceMetadata) => FrontendWorkspaceMetadata[];
  isTopLevel: (row: FrontendWorkspaceMetadata) => boolean;
}

function indexWorkspaces(listedRows: readonly FrontendWorkspaceMetadata[]): WorkspaceIndex {
  // A repeated id in config (#4550) lists one workspace twice; its rows need unique ids.
  const rows = [...new Map(listedRows.map((row) => [row.id, row] as const)).values()];
  const creatorById = placeInCreatorTree(rows);
  const childrenById = new Map<string, FrontendWorkspaceMetadata[]>();
  for (const row of rows) {
    const creatorId = creatorById.get(row.id);
    if (creatorId == null) continue;
    const siblings = childrenById.get(creatorId) ?? [];
    siblings.push(row);
    childrenById.set(creatorId, siblings);
  }
  const isTopLevel = (row: FrontendWorkspaceMetadata) => creatorById.get(row.id) == null;
  return {
    rows,
    topLevelRows: rows.filter(isTopLevel),
    childrenOf: (row) => childrenById.get(row.id) ?? [],
    isTopLevel,
  };
}

/** A sub-agent is finished once it and everything under it is. */
function createFinishedCheck(
  index: WorkspaceIndex,
  options: DelegatedActivityOptions
): (row: FrontendWorkspaceMetadata) => boolean {
  const finishedById = new Map<string, boolean>();
  const isFinished = (row: FrontendWorkspaceMetadata): boolean => {
    const known = finishedById.get(row.id);
    if (known !== undefined) return known;
    const result =
      row.parentWorkspaceId != null &&
      !index.isTopLevel(row) &&
      !isSidebarSubAgentInProgress(row, options) &&
      index.childrenOf(row).every(isFinished);
    finishedById.set(row.id, result);
    return result;
  };
  return isFinished;
}

/** Builds one list's row nodes, visible or not, with their task groups and finished lines. */
class RowNodeBuilder {
  private readonly parentNodeById = new Map<string, RowNode>();
  private readonly isFinished: (row: FrontendWorkspaceMetadata) => boolean;
  private readonly unfinished: SidebarTaskGroupsResult;
  private readonly finished: SidebarTaskGroupsResult;
  private readonly retainedGroupsByParentId: ReadonlyMap<string, SidebarTaskGroupModel[]>;
  private readonly retainedKeys: ReadonlySet<string>;

  constructor(
    private readonly params: BuildSidebarRowsParams,
    private readonly index: WorkspaceIndex
  ) {
    this.isFinished = createFinishedCheck(index, params);
    this.unfinished = this.computeGroups((row) => !this.isFinished(row));
    this.retainedGroupsByParentId =
      params.retainGroups?.(this.unfinished.groupsByStorageKey) ?? new Map();
    this.retainedKeys = new Set(
      [...this.retainedGroupsByParentId.values()].flat().map((group) => group.storageKey)
    );
    this.finished = this.computeGroups((row) => this.isOutsideUnfinishedGroups(row));
  }

  createRootNodes(): RowNode[] {
    return this.createSiblingNodes(this.index.topLevelRows, this.unfinished);
  }

  getParentId(nodeId: string): string | undefined {
    return this.parentNodeById.get(nodeId)?.id;
  }

  private computeGroups(
    isIncluded: (row: FrontendWorkspaceMetadata) => boolean
  ): SidebarTaskGroupsResult {
    const { rows } = this.index;
    return computeSidebarTaskGroups({
      ...this.params,
      rows: rows.filter(isIncluded),
      allRows: rows,
    });
  }

  /** A finished member stays in its group while the group has work left. */
  private isOutsideUnfinishedGroups(row: FrontendWorkspaceMetadata): boolean {
    return this.isFinished(row) && !this.unfinished.memberGroupStorageKeyByWorkspaceId.has(row.id);
  }

  /** An ended group goes under the finished line as a whole, unless its header is retained. */
  private isUnderFinishedLine(row: FrontendWorkspaceMetadata): boolean {
    const groupKey = this.finished.memberGroupStorageKeyByWorkspaceId.get(row.id);
    return (
      this.isOutsideUnfinishedGroups(row) && (groupKey == null || !this.retainedKeys.has(groupKey))
    );
  }

  private createNode(node: RowNode): RowNode {
    const isRunning = node.isRunning || node.children.some((child) => child.isRunning);
    const created: RowNode = { ...node, isRunning };
    for (const child of node.children) {
      this.parentNodeById.set(child.id, created);
    }
    return created;
  }

  /** The line that folds `children`, or nothing without any. */
  private createFinishedLine(ownerId: string, children: RowNode[]): RowNode[] {
    if (children.length === 0) return [];
    return [
      this.createNode({
        id: getFinishedRowId(ownerId),
        content: { kind: "finished", ownerId },
        children,
        isOpen: this.params.isFinishedExpanded(ownerId),
        isRunning: false,
      }),
    ];
  }

  private createGroupNode(group: SidebarTaskGroupModel): RowNode {
    const toNode = (member: FrontendWorkspaceMetadata) =>
      this.createWorkspaceNode(member, group.title);
    // A retained header was computed in an earlier render: read its members from today's groups,
    // which leave out a step that has agents of its own.
    const finishedMembers = this.retainedKeys.has(group.storageKey)
      ? (this.finished.groupsByStorageKey.get(group.storageKey)?.displayMembers ?? [])
      : group.finishedMembers;
    return this.createNode({
      id: group.storageKey,
      content: { kind: "group", group },
      children: [
        ...group.displayMembers.map(toNode),
        ...this.createFinishedLine(group.storageKey, finishedMembers.map(toNode)),
      ],
      isOpen: this.params.isGroupExpanded(group),
      isRunning: group.runningCount > 0 || group.runActiveWithoutMembers === true,
    });
  }

  /** Nodes for sibling rows, each task group once, at its first member's position. */
  private createSiblingNodes(
    siblings: FrontendWorkspaceMetadata[],
    groups: SidebarTaskGroupsResult
  ): RowNode[] {
    const placedGroups = new Set<string>();
    return siblings.flatMap((sibling) => {
      const key = groups.memberGroupStorageKeyByWorkspaceId.get(sibling.id);
      const group = key != null ? groups.groupsByStorageKey.get(key) : undefined;
      if (group == null) return [this.createWorkspaceNode(sibling)];
      if (placedGroups.has(group.storageKey)) return [];
      placedGroups.add(group.storageKey);
      return [this.createGroupNode(group)];
    });
  }

  private createWorkspaceNode(workspace: FrontendWorkspaceMetadata, groupTitle?: string): RowNode {
    const children = this.index.childrenOf(workspace);
    const retainedGroups = this.retainedGroupsByParentId.get(workspace.id) ?? [];
    const unfinishedChildren = children.filter((child) => !this.isFinished(child));
    const finishedChildren = children.filter((child) => this.isUnderFinishedLine(child));
    return this.createNode({
      id: workspace.id,
      content: { kind: "workspace", workspace, groupTitle },
      children: [
        ...retainedGroups.map((group) => this.createGroupNode(group)),
        ...this.createSiblingNodes(unfinishedChildren, this.unfinished),
        ...this.createFinishedLine(
          workspace.id,
          this.createSiblingNodes(finishedChildren, this.finished)
        ),
      ],
      isOpen: this.params.isUnfolded(workspace.id),
      isRunning: isSidebarSubAgentRunning(workspace, this.params),
    });
  }
}

interface VisibleNode {
  node: RowNode;
  depth: number;
}

function listVisibleNodes(node: RowNode, depth = 0): VisibleNode[] {
  const nested = node.isOpen
    ? node.children.flatMap((child) => listVisibleNodes(child, depth + 1))
    : [];
  return [{ node, depth }, ...nested];
}

/** The workspace that a top-level node stands for; a group stands for its first member. */
function getRootWorkspace(
  { content }: RowNode,
  topLevelRows: readonly FrontendWorkspaceMetadata[]
): FrontendWorkspaceMetadata | undefined {
  if (content.kind === "workspace") return content.workspace;
  return content.kind === "group"
    ? topLevelRows.find((row) => row.id === content.group.anchorId)
    : undefined;
}

/** The row that hides the open chat, and that chat's title, so the user still sees where it is. */
interface FoldedSelection {
  rowId: string;
  title: string;
}

function findFoldedSelection(
  selected: FrontendWorkspaceMetadata | undefined,
  visibleIds: ReadonlySet<string>,
  getParentId: (nodeId: string) => string | undefined
): FoldedSelection | null {
  if (selected == null || visibleIds.has(selected.id)) return null;
  let rowId = getParentId(selected.id);
  while (rowId != null && !visibleIds.has(rowId)) {
    rowId = getParentId(rowId);
  }
  return rowId != null ? { rowId, title: selected.title ?? selected.name } : null;
}

function toSidebarRow(
  node: RowNode,
  geometry: AgentRowRenderMeta,
  foldedSelection: FoldedSelection | null
): SidebarRow {
  const { content, id, isOpen, children } = node;
  const meta: AgentRowRenderMeta = { ...geometry };
  if (children.length > 0) meta.isUnfolded = isOpen;
  if (foldedSelection?.rowId === id) meta.foldedSelectionTitle = foldedSelection.title;
  switch (content.kind) {
    case "workspace": {
      const hasOnlyFinished = children.every((child) => child.content.kind === "finished");
      return { ...content, id, hasOnlyFinished, meta };
    }
    case "group":
      return { ...content, id, isExpanded: isOpen, meta };
    case "finished":
      return { ...content, id, count: countAgents(node), isExpanded: isOpen, meta };
  }
}

/** The agents directly under a finished line; an ended group counts its members. */
function countAgents(line: RowNode): number {
  return line.children.reduce(
    (count, child) => count + (child.content.kind === "group" ? child.children.length : 1),
    0
  );
}

/**
 * The rows of one sidebar list. Every list (projects, sub-projects, flat, scratch, multi-project)
 * goes through here, so folding, finished lines, task groups and connector geometry agree.
 *
 * Under each workspace come its unfinished rows in list order, then one line that folds its
 * finished sub-agents. A finished agent whose own agents still work stays in place, so its children
 * keep their real parent.
 */
export function buildSidebarRows(params: BuildSidebarRowsParams): SidebarRowTree {
  const index = indexWorkspaces(params.rows);
  const builder = new RowNodeBuilder(params, index);
  const getParentId = (nodeId: string) => builder.getParentId(nodeId);

  const roots: FrontendWorkspaceMetadata[] = [];
  const visibleNodesByRootId = new Map<string, VisibleNode[]>();
  for (const rootNode of builder.createRootNodes()) {
    const root = getRootWorkspace(rootNode, index.topLevelRows);
    if (root == null) continue;
    roots.push(root);
    visibleNodesByRootId.set(root.id, listVisibleNodes(rootNode));
  }

  const visibleNodes = [...visibleNodesByRootId.values()].flat();
  const foldedSelection = findFoldedSelection(
    index.rows.find((row) => row.id === params.selectedWorkspaceId),
    new Set(visibleNodes.map(({ node }) => node.id)),
    getParentId
  );
  const geometryById = computeRowMetaForVisibleNodes(
    visibleNodes.map(({ node, depth }) => ({
      id: node.id,
      parentId: getParentId(node.id),
      depth,
      isRunning: node.isRunning,
    }))
  );
  const toRows = (nodes: VisibleNode[]): SidebarRow[] =>
    nodes.flatMap(({ node }) => {
      const geometry = geometryById.get(node.id);
      return geometry != null ? [toSidebarRow(node, geometry, foldedSelection)] : [];
    });

  return {
    roots,
    rowsByRootId: new Map(
      [...visibleNodesByRootId].map(([rootId, nodes]) => [rootId, toRows(nodes)] as const)
    ),
  };
}
