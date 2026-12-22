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
  getWorkflowGroupStorageKey,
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

/**
 * The rows of one sidebar list. Every list (projects, sub-projects, flat, scratch, multi-project)
 * goes through here, so folding, finished lines, task groups and connector geometry agree.
 *
 * Under each workspace come its unfinished rows in list order, then one line that folds its
 * finished sub-agents. A sub-agent is finished once it and everything under it is: a finished
 * agent whose own agents still work stays in place, so its children keep their real parent.
 */
export function buildSidebarRows(params: BuildSidebarRowsParams): SidebarRowTree {
  // A repeated id in config (#4550) lists one workspace twice; its rows need unique ids.
  const rows = [...new Map(params.rows.map((row) => [row.id, row] as const)).values()];
  const creatorById = placeInCreatorTree(rows);
  const topLevelRows: FrontendWorkspaceMetadata[] = [];
  const childrenById = new Map<string, FrontendWorkspaceMetadata[]>();
  for (const row of rows) {
    const creatorId = creatorById.get(row.id);
    if (creatorId == null) {
      topLevelRows.push(row);
      continue;
    }
    const siblings = childrenById.get(creatorId) ?? [];
    siblings.push(row);
    childrenById.set(creatorId, siblings);
  }
  const childrenOf = (row: FrontendWorkspaceMetadata) => childrenById.get(row.id) ?? [];

  const finishedById = new Map<string, boolean>();
  const isFinished = (row: FrontendWorkspaceMetadata): boolean => {
    let result = finishedById.get(row.id);
    if (result === undefined) {
      result =
        row.parentWorkspaceId != null &&
        creatorById.get(row.id) != null &&
        !isSidebarSubAgentInProgress(row, params) &&
        childrenOf(row).every(isFinished);
      finishedById.set(row.id, result);
    }
    return result;
  };

  const unfinished = computeSidebarTaskGroups({
    ...params,
    rows: rows.filter((row) => !isFinished(row)),
    allRows: rows,
  });
  const retainedGroupsByParentId = params.retainGroups?.(unfinished.groupsByStorageKey);
  const retainedKeys = new Set(
    [...(retainedGroupsByParentId?.values() ?? [])].flat().map((group) => group.storageKey)
  );
  // A finished member stays in its group while the group has work left; an ended group goes under
  // the finished line as a whole.
  const isUnderFinishedLine = (row: FrontendWorkspaceMetadata) =>
    isFinished(row) &&
    !unfinished.memberGroupStorageKeyByWorkspaceId.has(row.id) &&
    !retainedKeys.has(getWorkflowGroupStorageKey(row) ?? "");
  const finished = computeSidebarTaskGroups({
    ...params,
    rows: rows.filter(isUnderFinishedLine),
    allRows: rows,
  });

  const parentNodeById = new Map<string, RowNode>();
  const createNode = (
    id: string,
    content: RowContent,
    children: RowNode[],
    isOpen: boolean,
    isRunning: boolean
  ): RowNode => {
    const node: RowNode = {
      id,
      content,
      children,
      isOpen,
      isRunning: isRunning || children.some((child) => child.isRunning),
    };
    for (const child of children) {
      parentNodeById.set(child.id, node);
    }
    return node;
  };

  /** The line that folds `children`, or nothing without any. */
  const createFinishedLine = (ownerId: string, children: RowNode[]): RowNode[] => {
    if (children.length === 0) return [];
    const isOpen = params.isFinishedExpanded(ownerId);
    return [
      createNode(getFinishedRowId(ownerId), { kind: "finished", ownerId }, children, isOpen, false),
    ];
  };

  const createGroupNode = (group: SidebarTaskGroupModel): RowNode => {
    const toNode = (member: FrontendWorkspaceMetadata) => createWorkspaceNode(member, group.title);
    // A retained header was computed in an earlier render: read its members from today's rows.
    const finishedMembers = retainedKeys.has(group.storageKey)
      ? rows.filter((row) => getWorkflowGroupStorageKey(row) === group.storageKey)
      : group.finishedMembers;
    return createNode(
      group.storageKey,
      { kind: "group", group },
      [
        ...group.displayMembers.map(toNode),
        ...createFinishedLine(group.storageKey, finishedMembers.map(toNode)),
      ],
      params.isGroupExpanded(group),
      group.runningCount > 0 || group.runActiveWithoutMembers === true
    );
  };

  /** Nodes for sibling rows, each task group once, at its first member's position. */
  const createSiblingNodes = (
    siblings: FrontendWorkspaceMetadata[],
    groups: SidebarTaskGroupsResult
  ): RowNode[] => {
    const placedGroups = new Set<string>();
    return siblings.flatMap((sibling) => {
      const key = groups.memberGroupStorageKeyByWorkspaceId.get(sibling.id);
      const group = key != null ? groups.groupsByStorageKey.get(key) : undefined;
      if (group == null) return [createWorkspaceNode(sibling)];
      if (placedGroups.has(group.storageKey)) return [];
      placedGroups.add(group.storageKey);
      return [createGroupNode(group)];
    });
  };

  const createWorkspaceNode = (
    workspace: FrontendWorkspaceMetadata,
    groupTitle?: string
  ): RowNode => {
    const children = childrenOf(workspace);
    return createNode(
      workspace.id,
      { kind: "workspace", workspace, groupTitle },
      [
        ...(retainedGroupsByParentId?.get(workspace.id) ?? []).map(createGroupNode),
        ...createSiblingNodes(
          children.filter((child) => !isFinished(child)),
          unfinished
        ),
        ...createFinishedLine(
          workspace.id,
          createSiblingNodes(children.filter(isUnderFinishedLine), finished)
        ),
      ],
      params.isUnfolded(workspace.id),
      isSidebarSubAgentRunning(workspace, params)
    );
  };

  const roots: FrontendWorkspaceMetadata[] = [];
  const visibleNodesByRootId = new Map<string, Array<{ node: RowNode; depth: number }>>();
  const visibleIds = new Set<string>();
  for (const rootNode of createSiblingNodes(topLevelRows, unfinished)) {
    const { content } = rootNode;
    const root =
      content.kind === "workspace"
        ? content.workspace
        : topLevelRows.find((row) => content.kind === "group" && row.id === content.group.anchorId);
    if (root == null) continue;
    const visible: Array<{ node: RowNode; depth: number }> = [];
    const visit = (node: RowNode, depth: number): void => {
      visible.push({ node, depth });
      visibleIds.add(node.id);
      if (node.isOpen) node.children.forEach((child) => visit(child, depth + 1));
    };
    visit(rootNode, 0);
    roots.push(root);
    visibleNodesByRootId.set(root.id, visible);
  }

  // The row that hides the open chat, so the user still sees where it is.
  let foldId = params.selectedWorkspaceId;
  while (foldId != null && !visibleIds.has(foldId)) {
    foldId = parentNodeById.get(foldId)?.id;
  }
  const foldedSelection =
    foldId !== params.selectedWorkspaceId
      ? rows.find((row) => row.id === params.selectedWorkspaceId)
      : undefined;

  const metaById = computeRowMetaForVisibleNodes(
    [...visibleNodesByRootId.values()].flat().map(({ node, depth }) => ({
      id: node.id,
      parentId: parentNodeById.get(node.id)?.id,
      depth,
      isRunning: node.isRunning,
    }))
  );

  const toRow = (node: RowNode): SidebarRow[] => {
    const geometry = metaById.get(node.id);
    if (geometry == null) return [];
    const { content, id } = node;
    const meta: AgentRowRenderMeta = {
      ...geometry,
      ...(node.children.length > 0 ? { isUnfolded: node.isOpen } : {}),
      ...(foldedSelection != null && id === foldId
        ? { foldedSelectionTitle: foldedSelection.title ?? foldedSelection.name }
        : {}),
    };
    if (content.kind === "workspace") {
      const hasOnlyFinished = node.children.every((child) => child.content.kind === "finished");
      return [{ ...content, id, hasOnlyFinished, meta }];
    }
    if (content.kind === "group") return [{ ...content, id, isExpanded: node.isOpen, meta }];
    return [{ ...content, id, count: countAgents(node), isExpanded: node.isOpen, meta }];
  };

  return {
    roots,
    rowsByRootId: new Map(
      [...visibleNodesByRootId].map(
        ([rootId, visible]) => [rootId, visible.flatMap(({ node }) => toRow(node))] as const
      )
    ),
  };
}

/** The agents directly under a finished line; an ended group counts its members. */
function countAgents(line: RowNode): number {
  return line.children.reduce(
    (count, child) => count + (child.content.kind === "group" ? child.children.length : 1),
    0
  );
}
