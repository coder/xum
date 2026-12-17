import React from "react";

import { cn } from "@/common/lib/utils";
import { getArchivedWorkspacesExpandedKey } from "@/common/constants/storage";
import type {
  FrontendWorkspaceMetadata,
  WorkspaceRemovalDescendant,
} from "@/common/types/workspace";
import { isWorktreeRuntime } from "@/common/types/runtime";
import { getErrorMessage } from "@/common/utils/errors";
import { useAPI, useLiveAPI, type APIClient } from "@/browser/contexts/API";
import {
  useConfirmDialog,
  type ConfirmDialogOptions,
} from "@/browser/contexts/ConfirmDialogContext";
import { confirmAndRemoveWorkspace } from "@/browser/utils/confirmAndRemoveWorkspace";
import {
  useOptionalWorkspaceMetadata,
  useWorkspaceContext,
} from "@/browser/contexts/WorkspaceContext";
import { usePersistedState } from "@/browser/hooks/usePersistedState";
import { usePopoverError } from "@/browser/hooks/usePopoverError";
import { formatWorkspaceRemoveWarnings } from "@/browser/utils/workspace";
import { ChevronDown, ChevronRight, Eraser, FolderX, Loader2, Search, Trash2 } from "lucide-react";
import { ArchiveIcon, ArchiveRestoreIcon } from "../icons/ArchiveIcon/ArchiveIcon";
import { Tooltip, TooltipTrigger, TooltipContent } from "../Tooltip/Tooltip";
import { RuntimeBadge } from "../RuntimeBadge/RuntimeBadge";
import { Skeleton } from "../Skeleton/Skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/browser/components/Dialog/Dialog";
import { ForceDeleteModal } from "../ForceDeleteModal/ForceDeleteModal";
import { Button } from "@/browser/components/Button/Button";
import { PopoverError } from "@/browser/components/PopoverError/PopoverError";
import type { z } from "zod";
import type { SessionUsageFileSchema } from "@/common/orpc/schemas/chatStats";
import {
  sumUsageHistory,
  getTotalCost,
  formatCostWithDollar,
} from "@/common/utils/tokens/usageAggregator";
import {
  useOptimisticBatchLRU,
  type OptimisticBatchStatus,
} from "@/browser/hooks/useOptimisticBatchLRU";
import { sessionCostCache } from "@/browser/utils/sessionCostCache";
import { workspaceStorageCache } from "@/browser/utils/workspaceStorageCache";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";
import { StorageBadge } from "./StorageBadge";
import {
  expandHistorySelection,
  getCheckoutOwnerIds,
  getHistoryRowCost,
  keepListedSelection,
  partitionArchivedHistoryRows,
  sumKnownCosts,
} from "./archivedHistoryRows";

type SessionUsageFile = z.infer<typeof SessionUsageFileSchema>;

interface ArchivedWorkspacesProps {
  projectPath: string;
  projectName: string;
  workspaces: FrontendWorkspaceMetadata[] | undefined;
  /** Message from a failed archived list request; shown while expanded above any cached rows */
  loadError?: string;
  /** Called after a workspace is unarchived or deleted to refresh the list */
  onWorkspacesChanged?: () => void;
}

interface BulkOperationState {
  type: "restore" | "delete" | "deleteWorktree";
  total: number;
  completed: number;
  current: string | null;
  errors: string[];
  /** What forced removals left behind (#5143); kept in the dialog so Done does not clear it. */
  warnings?: string[];
}

/** Group workspaces by time period for timeline display */
function groupByTimePeriod(
  workspaces: FrontendWorkspaceMetadata[]
): Map<string, FrontendWorkspaceMetadata[]> {
  const groups = new Map<string, FrontendWorkspaceMetadata[]>();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const lastWeek = new Date(today.getTime() - 7 * 86400000);
  const lastMonth = new Date(today.getTime() - 30 * 86400000);

  // Sort by archivedAt descending (most recent first)
  const sorted = [...workspaces].sort((a, b) => {
    const aTime = a.archivedAt ? new Date(a.archivedAt).getTime() : 0;
    const bTime = b.archivedAt ? new Date(b.archivedAt).getTime() : 0;
    return bTime - aTime;
  });

  for (const ws of sorted) {
    const archivedDate = ws.archivedAt ? new Date(ws.archivedAt) : null;
    let period: string;

    if (!archivedDate) {
      period = "Unknown";
    } else if (archivedDate >= today) {
      period = "Today";
    } else if (archivedDate >= yesterday) {
      period = "Yesterday";
    } else if (archivedDate >= lastWeek) {
      period = "This Week";
    } else if (archivedDate >= lastMonth) {
      period = "This Month";
    } else {
      // Group by month/year for older items
      period = archivedDate.toLocaleDateString(undefined, { month: "long", year: "numeric" });
    }

    const existing = groups.get(period) ?? [];
    existing.push(ws);
    groups.set(period, existing);
  }

  return groups;
}

/** Flatten grouped workspaces back to ordered array for index-based selection */
function flattenGrouped(
  grouped: Map<string, FrontendWorkspaceMetadata[]>
): FrontendWorkspaceMetadata[] {
  const result: FrontendWorkspaceMetadata[] = [];
  for (const workspaces of grouped.values()) {
    result.push(...workspaces);
  }
  return result;
}

/**
 * Preserve selection order among peers while deleting each workspace before the listed
 * workspaces it comes from: its parent, and its creator. The backend refuses to remove a parent
 * with sub-agents, and a workspace whose checkout a shared workspace (a task(kind: "workspace")
 * target with isolation "none", linked to it only as its creator) works in. This keeps bulk
 * deletion deterministic and prevents those refusals from turning one deletion into a partial
 * operation that needs a second attempt.
 */
function sortWorkspaceIdsDeepestFirst(
  workspaceIds: readonly string[],
  workspaces: readonly FrontendWorkspaceMetadata[]
): string[] {
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  const depthById = new Map<string, number>();

  const getDepth = (workspaceId: string, visiting: Set<string>): number => {
    const cached = depthById.get(workspaceId);
    if (cached != null) return cached;
    if (visiting.has(workspaceId)) return 0;

    const workspace = workspaceById.get(workspaceId);
    const sourceIds = [workspace?.parentWorkspaceId, workspace?.creatorWorkspaceId].filter(
      (id): id is string => id != null && id !== workspaceId && workspaceById.has(id)
    );
    if (sourceIds.length === 0) {
      depthById.set(workspaceId, 0);
      return 0;
    }

    visiting.add(workspaceId);
    const depth = Math.min(Math.max(...sourceIds.map((id) => getDepth(id, visiting))) + 1, 32);
    visiting.delete(workspaceId);
    depthById.set(workspaceId, depth);
    return depth;
  };

  return workspaceIds
    .map((workspaceId, index) => ({
      workspaceId,
      index,
      depth: getDepth(workspaceId, new Set()),
    }))
    .sort((left, right) => right.depth - left.depth || left.index - right.index)
    .map(({ workspaceId }) => workspaceId);
}

/** Calculate total cost from a SessionUsageFile by summing all model usages */
function getSessionTotalCost(usage: SessionUsageFile | undefined): number | undefined {
  if (!usage) return undefined;
  const aggregated = sumUsageHistory(Object.values(usage.byModel));
  return getTotalCost(aggregated);
}

/** Anchor just right of the triggering element, for a popover error under it. */
function popoverAnchor(anchorEl?: HTMLElement): { top: number; left: number } | undefined {
  const rect = anchorEl?.getBoundingClientRect();
  return rect ? { top: rect.top + window.scrollY, left: rect.right + 10 } : undefined;
}

/** Frontend-only search over the row title and name; an empty query keeps every row. */
function filterRowsByQuery(
  rows: readonly FrontendWorkspaceMetadata[],
  query: string
): FrontendWorkspaceMetadata[] {
  const trimmed = query.trim();
  if (!trimmed) return [...rows];
  const needle = trimmed.toLowerCase();
  return [...rows].filter((row) => {
    const title = (row.title ?? row.name).toLowerCase();
    return title.includes(needle) || row.name.toLowerCase().includes(needle);
  });
}

/** Per-row session costs, in one batch call: cached cost or undefined when the usage is unknown. */
async function fetchSessionCosts(
  api: APIClient | null | undefined,
  ids: string[]
): Promise<Record<string, number | undefined>> {
  if (!api) return {};
  const usageData = await api.workspace.getSessionUsageBatch({ workspaceIds: ids });
  const costs: Record<string, number | undefined> = {};
  for (const id of ids) {
    costs[id] = getSessionTotalCost(usageData[id]);
  }
  return costs;
}

/** Whether an optimistic batch has no fresh answer yet (nothing fetched or fetch in flight). */
function batchLoading(status: OptimisticBatchStatus): boolean {
  return status === "idle" || status === "loading";
}

/** Ids of archived rows that own a kept worktree checkout worth measuring. */
function keptCheckoutRowIds(workspaces: readonly FrontendWorkspaceMetadata[]): string[] {
  return workspaces
    .filter((workspace) => isWorktreeRuntime(workspace.runtimeConfig) && !workspace.transcriptOnly)
    .map((workspace) => workspace.id);
}

/** Add or remove one id from a Set-derived state without mutating the previous set. */
function membershipOf(prev: Set<string>, id: string, member: boolean): Set<string> {
  const next = new Set(prev);
  if (member) next.add(id);
  else next.delete(id);
  return next;
}

interface KeptWorktreeCleanupActionOptions {
  liveApi: APIClient | null;
  confirmDialog: (opts: ConfirmDialogOptions) => Promise<boolean>;
  workspaceId: string;
  anchorEl?: HTMLElement;
  reportError: (
    workspaceId: string,
    message: string,
    anchor?: { top: number; left: number }
  ) => void;
  onBusyChange: (busy: boolean) => void;
  /** The cleanup ran hooks: drop the cached measurement so the row refetches it. */
  onMeasured: () => void;
  onChanged: () => void;
}

/**
 * Runs one kept checkout's .xum/cleanup hooks through the live API. The hook executes the
 * project's .xum/cleanup code inside the checkout, so the user confirms the run explicitly
 * instead of one click removing files; cancelling never calls it.
 */
async function runKeptWorktreeCleanupAction(
  options: KeptWorktreeCleanupActionOptions
): Promise<void> {
  const { liveApi, confirmDialog, workspaceId, anchorEl, reportError } = options;
  const anchor = popoverAnchor(anchorEl);

  if (!liveApi) {
    reportError(workspaceId, "Not connected to server", anchor);
    return;
  }

  const confirmed = await confirmDialog({
    title: "Run the cleanup hook?",
    description:
      "This runs the project's .xum/cleanup script in the kept checkout to remove the generated outputs it declares (such as node_modules). The script executes as project code, so only run it for projects you trust.",
    confirmLabel: "Run cleanup",
  });
  if (!confirmed) return;

  options.onBusyChange(true);
  try {
    const result = await liveApi.workspace.runCleanup({ workspaceId });
    if (result.success) {
      if (result.data.ran) {
        options.onMeasured();
      } else {
        reportError(workspaceId, "No .xum/cleanup hooks ran for this workspace", anchor);
      }
      options.onChanged();
      return;
    }

    reportError(workspaceId, result.error ?? "Failed to clean workspace", anchor);
  } catch (error) {
    reportError(workspaceId, getErrorMessage(error), anchor);
  } finally {
    options.onBusyChange(false);
  }
}

/** Cost badge component with size variants for different scopes.
 * Shows a shimmer skeleton while loading to prevent layout flash. */
const CostBadge: React.FC<{
  cost: number | undefined;
  loading?: boolean;
  size?: "sm" | "md" | "lg";
  className?: string;
}> = ({ cost, loading = false, size = "md", className }) => {
  const sizeStyles = {
    sm: "px-1 py-0.5 text-[10px]",
    md: "px-1.5 py-0.5 text-xs",
    lg: "px-2 py-0.5 text-sm",
  };
  // Skeleton sizes that reserve the same space as a typical cost value (e.g., "$0.12")
  const skeletonSizes = {
    sm: "h-4 w-[5ch]",
    md: "h-5 w-[6ch]",
    lg: "h-6 w-[7ch]",
  };

  // Show skeleton while loading and no cached value available
  if (cost === undefined) {
    if (!loading) return null;
    return (
      <Skeleton
        variant="shimmer"
        className={cn(skeletonSizes[size], sizeStyles[size], className)}
      />
    );
  }

  return (
    <span
      className={cn(
        "text-muted inline-flex items-center rounded bg-white/5 tabular-nums",
        sizeStyles[size],
        className
      )}
    >
      {formatCostWithDollar(cost)}
    </span>
  );
};

/** Progress modal for bulk operations */
const BulkProgressModal: React.FC<{
  operation: BulkOperationState;
  onClose: () => void;
}> = ({ operation, onClose }) => {
  const percentage = Math.round((operation.completed / operation.total) * 100);
  const isComplete = operation.completed === operation.total;
  const actionLabels: Record<
    BulkOperationState["type"],
    { inProgressTitle: string; actionPast: string; itemLabel: string }
  > = {
    restore: {
      inProgressTitle: "Restoring Workspaces",
      actionPast: "restored",
      itemLabel: "workspace",
    },
    delete: {
      inProgressTitle: "Deleting Workspaces",
      actionPast: "deleted",
      itemLabel: "workspace",
    },
    deleteWorktree: {
      inProgressTitle: "Deleting Managed Worktrees",
      actionPast: "deleted",
      itemLabel: "managed worktree",
    },
  };
  const labels = actionLabels[operation.type];

  return (
    <Dialog open onOpenChange={(open) => !open && isComplete && onClose()}>
      <DialogContent maxWidth="400px" showCloseButton={isComplete}>
        <DialogHeader>
          <DialogTitle>{isComplete ? "Complete" : labels.inProgressTitle}</DialogTitle>
          <DialogDescription>
            {isComplete ? (
              <>
                Successfully {labels.actionPast} {operation.completed} {labels.itemLabel}
                {operation.completed !== 1 && "s"}
                {operation.errors.length > 0 && ` (${operation.errors.length} failed)`}
              </>
            ) : (
              <>
                {operation.completed} of {operation.total} complete
                {operation.current && <> — {operation.current}</>}
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        {/* Progress bar */}
        <div className="bg-separator h-2 overflow-hidden rounded-full">
          <div
            className={cn(
              "h-full transition-all duration-300",
              operation.type === "restore" ? "bg-green-500" : "bg-red-500"
            )}
            style={{ width: `${percentage}%` }}
          />
        </div>

        {/* Errors */}
        {operation.errors.length > 0 && (
          <div className="max-h-32 overflow-y-auto rounded bg-red-500/10 p-2 text-xs text-red-400">
            {operation.errors.map((err, i) => (
              <div key={i}>{err}</div>
            ))}
          </div>
        )}

        {/* Leftovers of successful forced removals */}
        {operation.warnings != null && operation.warnings.length > 0 && (
          <div
            role="status"
            className="bg-warning-overlay text-warning-text max-h-32 overflow-y-auto rounded p-2 text-xs break-words whitespace-pre-wrap"
          >
            {operation.warnings.map((warning, i) => (
              <div key={i}>{warning}</div>
            ))}
          </div>
        )}

        {isComplete && (
          <DialogFooter className="justify-center">
            <Button variant="secondary" onClick={onClose} className="w-full">
              Done
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
};

/**
 * Section showing archived workspaces for a project.
 * Appears on the project page when there are archived workspaces.
 */
export const ArchivedWorkspaces: React.FC<ArchivedWorkspacesProps> = ({
  projectPath: _projectPath,
  projectName: _projectName,
  workspaces: loadedWorkspaces,
  loadError,
  onWorkspacesChanged,
}) => {
  const [isExpanded, setIsExpanded] = usePersistedState(
    getArchivedWorkspacesExpandedKey(_projectPath),
    false,
    { listener: true }
  );
  // Collapsed sections must not scan metadata or fetch costs, even with a warm cache.
  const workspaces = isExpanded ? (loadedWorkspaces ?? []) : [];
  const archivedRegionId = React.useId();

  const { unarchiveWorkspace, removeWorkspace, setSelectedWorkspace } = useWorkspaceContext();
  const { confirm: confirmDialog } = useConfirmDialog();
  // Sub-agents swept into the archive with their parent fold into its row (see the helper).
  // Live (unarchived) metadata only tells which parents are still active.
  const { rows: historyRows, foldedByRowId } = partitionArchivedHistoryRows(
    workspaces,
    useOptionalWorkspaceMetadata()?.workspaceMetadata
  );
  const { api } = useAPI();
  const liveApi = useLiveAPI();
  const [searchQuery, setSearchQuery] = React.useState("");
  const [processingIds, setProcessingIds] = React.useState<Set<string>>(new Set());
  const [deleteWorktreeIds, setDeleteWorktreeIds] = React.useState<Set<string>>(new Set());
  const [cleaningIds, setCleaningIds] = React.useState<Set<string>>(new Set());
  const [forceDeleteModal, setForceDeleteModal] = React.useState<{
    workspaceId: string;
    error: string;
    descendants?: WorkspaceRemovalDescendant[];
  } | null>(null);
  const deleteWorktreeError = usePopoverError();
  const unarchiveError = usePopoverError();
  const cleanupError = usePopoverError();
  // What a forced removal left behind (e.g. a devcontainer that may still hold the plan, #5143),
  // after Shift-click or the Force Delete dialog. It stays until dismissed: the row is gone, so
  // the user could not reread it. Bulk delete shows it in its progress dialog instead: that modal
  // would hide this popover from assistive technology.
  const removeWarning = usePopoverError(null);

  // Bulk selection state
  const [rawSelectedIds, setSelectedIds] = React.useState<Set<string>>(new Set());
  // Act only on listed rows: a selected row can fold away when another window archives its parent.
  const selectedIds = keepListedSelection(rawSelectedIds, historyRows);
  const [lastClickedId, setLastClickedId] = React.useState<string | null>(null);
  const [bulkOperation, setBulkOperation] = React.useState<BulkOperationState | null>(null);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = React.useState(false);

  const handleToggleExpanded = () => {
    setIsExpanded((prev) => {
      const next = !prev;

      // Clear selection when collapsing so hidden items can't be bulk-acted later.
      if (!next) {
        setSelectedIds(new Set());
        setLastClickedId(null);
        setBulkDeleteConfirm(false);
      }

      return next;
    });
  };

  // Cost data with optimistic caching - shows cached costs immediately, fetches fresh in background
  const workspaceIds = workspaces.map((w) => w.id);

  // Memoize fetchBatch so the hook doesn't refetch on every local state change.
  const fetchWorkspaceCosts = React.useCallback(
    (ids: string[]) => fetchSessionCosts(api, ids),
    [api]
  );

  const { values: costsByWorkspace, status: costsStatus } = useOptimisticBatchLRU({
    keys: workspaceIds,
    cache: sessionCostCache,
    skip: !api || !isExpanded,
    fetchBatch: fetchWorkspaceCosts,
  });
  const costsLoading = batchLoading(costsStatus);

  // Storage measurements per archived row: what the kept checkout occupies on disk.
  const fetchStorageStatuses = React.useCallback(
    async (ids: string[]) => {
      if (!liveApi) return {};
      return liveApi.workspace.getStorageStatuses({ workspaceIds: ids });
    },
    [liveApi]
  );

  // Only kept worktree checkouts are measured: transcript-only entries have no checkout, and
  // non-worktree runtimes have nothing a cleanup hook could reclaim.
  const storageWorkspaceIds = keptCheckoutRowIds(workspaces);

  const {
    values: storageByWorkspace,
    status: storageStatus,
    refresh: refreshStorageStatuses,
  } = useOptimisticBatchLRU<WorkspaceStorageInfo>({
    keys: storageWorkspaceIds,
    cache: workspaceStorageCache,
    skip: !liveApi || !isExpanded,
    fetchBatch: fetchStorageStatuses,
  });
  const storageStatusLoading = batchLoading(storageStatus);

  const getRowCost = (workspaceId: string) =>
    getHistoryRowCost(workspaceId, foldedByRowId, costsByWorkspace);

  // Filter workspaces by search query (frontend-only)
  const filteredWorkspaces = filterRowsByQuery(historyRows, searchQuery);

  const groupedWorkspaces = groupByTimePeriod(filteredWorkspaces);
  const flatWorkspaces = flattenGrouped(groupedWorkspaces);

  // Calculate total cost and per-period costs from cached/fetched values
  const totalCost = sumKnownCosts(historyRows.map((ws) => getRowCost(ws.id)));
  const periodCosts = new Map(
    Array.from(groupedWorkspaces, ([period, periodWorkspaces]) => [
      period,
      sumKnownCosts(periodWorkspaces.map((ws) => getRowCost(ws.id))),
    ])
  );

  // Handle checkbox click with shift-click range selection
  const handleCheckboxClick = (workspaceId: string, event: React.MouseEvent) => {
    const isShiftClick = event.shiftKey;

    setSelectedIds((prev) => {
      const next = new Set(prev);

      if (isShiftClick && lastClickedId) {
        // Range selection
        const lastIndex = flatWorkspaces.findIndex((w) => w.id === lastClickedId);
        const currentIndex = flatWorkspaces.findIndex((w) => w.id === workspaceId);

        if (lastIndex !== -1 && currentIndex !== -1) {
          const start = Math.min(lastIndex, currentIndex);
          const end = Math.max(lastIndex, currentIndex);

          for (let i = start; i <= end; i++) {
            next.add(flatWorkspaces[i].id);
          }
        }
      } else {
        // Toggle single selection
        if (next.has(workspaceId)) {
          next.delete(workspaceId);
        } else {
          next.add(workspaceId);
        }
      }

      return next;
    });

    setLastClickedId(workspaceId);
    setBulkDeleteConfirm(false); // Clear confirmation when selection changes
  };

  // Select/deselect all filtered workspaces
  const handleSelectAll = () => {
    const allFilteredIds = new Set(filteredWorkspaces.map((w) => w.id));
    const allSelected = filteredWorkspaces.every((w) => selectedIds.has(w.id));

    if (allSelected) {
      // Deselect all filtered
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of allFilteredIds) {
          next.delete(id);
        }
        return next;
      });
    } else {
      setSelectedIds((prev) => new Set([...prev, ...allFilteredIds]));
    }
    setBulkDeleteConfirm(false); // Clear confirmation when selection changes
  };

  const handleBulkRestore = async () => {
    const idsToRestore = Array.from(selectedIds);
    setBulkOperation({
      type: "restore",
      total: idsToRestore.length,
      completed: 0,
      current: null,
      errors: [],
    });

    for (let i = 0; i < idsToRestore.length; i++) {
      const id = idsToRestore[i];
      const ws = workspaces.find((w) => w.id === id);
      setBulkOperation((prev) => (prev ? { ...prev, current: ws?.title ?? ws?.name ?? id } : prev));

      try {
        const result = await unarchiveWorkspace(id);
        if (!result.success) {
          setBulkOperation((prev) =>
            prev
              ? {
                  ...prev,
                  errors: [
                    ...prev.errors,
                    `Failed to restore ${ws?.name ?? id}${result.error ? `: ${result.error}` : ""}`,
                  ],
                }
              : prev
          );
        }
      } catch {
        setBulkOperation((prev) =>
          prev ? { ...prev, errors: [...prev.errors, `Failed to restore ${ws?.name ?? id}`] } : prev
        );
      }

      setBulkOperation((prev) => (prev ? { ...prev, completed: i + 1 } : prev));
    }

    setSelectedIds(new Set());
    onWorkspacesChanged?.();
  };

  // Deleting a row deletes the sub-agents folded into it.
  const bulkDeleteIds = expandHistorySelection(selectedIds, foldedByRowId);

  // Bulk delete (always force: true) - requires confirmation
  const handleBulkDelete = async () => {
    setBulkDeleteConfirm(false);
    const idsToDelete = sortWorkspaceIdsDeepestFirst(bulkDeleteIds, workspaces);
    setBulkOperation({
      type: "delete",
      total: idsToDelete.length,
      completed: 0,
      current: null,
      errors: [],
    });

    for (let i = 0; i < idsToDelete.length; i++) {
      const id = idsToDelete[i];
      const ws = workspaces.find((w) => w.id === id);
      setBulkOperation((prev) => (prev ? { ...prev, current: ws?.title ?? ws?.name ?? id } : prev));

      try {
        const result = await confirmAndRemoveWorkspace({
          removeWorkspace,
          confirm: confirmDialog,
          workspaceId: id,
          options: { force: true },
        });
        if (result.success && result.warnings?.length) {
          const line = `${ws?.name ?? id}: ${formatWorkspaceRemoveWarnings(result.warnings)}`;
          setBulkOperation((prev) =>
            prev ? { ...prev, warnings: [...(prev.warnings ?? []), line] } : prev
          );
        }
        if (!result.success) {
          setBulkOperation((prev) =>
            prev
              ? {
                  ...prev,
                  errors: [
                    ...prev.errors,
                    `Failed to delete ${ws?.name ?? id}${result.error ? `: ${result.error}` : ""}`,
                  ],
                }
              : prev
          );
        }
      } catch {
        setBulkOperation((prev) =>
          prev ? { ...prev, errors: [...prev.errors, `Failed to delete ${ws?.name ?? id}`] } : prev
        );
      }

      setBulkOperation((prev) => (prev ? { ...prev, completed: i + 1 } : prev));
    }

    setSelectedIds(new Set());
    onWorkspacesChanged?.();
  };

  const handleUnarchive = async (workspaceId: string, anchorEl?: HTMLElement) => {
    setProcessingIds((prev) => new Set(prev).add(workspaceId));
    try {
      const result = await unarchiveWorkspace(workspaceId);
      if (result.success) {
        // Select the workspace after unarchiving
        const workspace = workspaces.find((w) => w.id === workspaceId);
        if (workspace) {
          setSelectedWorkspace({
            workspaceId: workspace.id,
            projectPath: workspace.projectPath,
            projectName: workspace.projectName,
            namedWorkspacePath: workspace.namedWorkspacePath,
          });
        }
        onWorkspacesChanged?.();
        return;
      }

      if (anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        unarchiveError.showError(workspaceId, result.error ?? "Failed to restore workspace", {
          top: rect.top + window.scrollY,
          left: rect.right + 10,
        });
      } else {
        unarchiveError.showError(workspaceId, result.error ?? "Failed to restore workspace");
      }
    } finally {
      setProcessingIds((prev) => {
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
    }
  };

  const handleBulkDeleteWorktree = async (idsToDeleteWorktree: string[]) => {
    if (!liveApi) {
      return;
    }

    if (idsToDeleteWorktree.length === 0) {
      return;
    }

    setBulkOperation({
      type: "deleteWorktree",
      total: idsToDeleteWorktree.length,
      completed: 0,
      current: null,
      errors: [],
    });

    for (let i = 0; i < idsToDeleteWorktree.length; i++) {
      const id = idsToDeleteWorktree[i];
      const ws = workspaces.find((workspace) => workspace.id === id);
      setBulkOperation((prev) => (prev ? { ...prev, current: ws?.title ?? ws?.name ?? id } : prev));
      setProcessingIds((prev) => new Set(prev).add(id));
      setDeleteWorktreeIds((prev) => new Set(prev).add(id));

      try {
        const result = await liveApi.workspace.deleteWorktree({ workspaceId: id });
        if (!result.success) {
          setBulkOperation((prev) =>
            prev
              ? {
                  ...prev,
                  errors: [
                    ...prev.errors,
                    `Failed to delete managed worktree for ${ws?.name ?? id}${result.error ? `: ${result.error}` : ""}`,
                  ],
                }
              : prev
          );
        }
      } catch {
        setBulkOperation((prev) =>
          prev
            ? {
                ...prev,
                errors: [...prev.errors, `Failed to delete managed worktree for ${ws?.name ?? id}`],
              }
            : prev
        );
      } finally {
        setDeleteWorktreeIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        setProcessingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }

      setBulkOperation((prev) => (prev ? { ...prev, completed: i + 1 } : prev));
    }

    setSelectedIds(new Set());
    onWorkspacesChanged?.();
  };

  const handleDeleteWorktree = async (workspaceId: string, anchorEl?: HTMLElement) => {
    const rect = anchorEl?.getBoundingClientRect();
    const anchor = rect ? { top: rect.top + window.scrollY, left: rect.right + 10 } : undefined;

    if (!liveApi) {
      deleteWorktreeError.showError(workspaceId, "Not connected to server", anchor);
      return;
    }

    setProcessingIds((prev) => new Set(prev).add(workspaceId));
    setDeleteWorktreeIds((prev) => new Set(prev).add(workspaceId));
    try {
      const result = await liveApi.workspace.deleteWorktree({ workspaceId });
      if (result.success) {
        onWorkspacesChanged?.();
        return;
      }

      deleteWorktreeError.showError(
        workspaceId,
        result.error ?? "Failed to delete managed worktree",
        anchor
      );
    } catch (error) {
      deleteWorktreeError.showError(workspaceId, getErrorMessage(error), anchor);
    } finally {
      setDeleteWorktreeIds((prev) => {
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
      setProcessingIds((prev) => {
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
    }
  };

  // Runs the workspace's .xum/cleanup hooks (generated outputs such as node_modules) in its kept
  // worktree. The backend re-initializes generated outputs on unarchive, so nothing else is needed.
  const handleRunCleanup = (workspaceId: string, anchorEl?: HTMLElement) =>
    runKeptWorktreeCleanupAction({
      liveApi,
      confirmDialog,
      workspaceId,
      anchorEl,
      reportError: cleanupError.showError,
      onBusyChange: (busy) => {
        setProcessingIds((prev) => membershipOf(prev, workspaceId, busy));
        setCleaningIds((prev) => membershipOf(prev, workspaceId, busy));
      },
      onMeasured: () => {
        workspaceStorageCache.remove(workspaceId);
        refreshStorageStatuses();
      },
      onChanged: () => onWorkspacesChanged?.(),
    });

  const handleDelete = async (workspaceId: string, options?: { bypassForceConfirm?: boolean }) => {
    setProcessingIds((prev) => new Set(prev).add(workspaceId));
    try {
      let result = await confirmAndRemoveWorkspace({
        removeWorkspace,
        confirm: confirmDialog,
        workspaceId,
      });
      const initialError = result.error;

      // Shift skips the force dialog, not the unknown-process acknowledgment.
      // Do not retry after a cancelled acknowledgment or a changed process state.
      // Shift still acknowledges the descendant scope that the backend reports.
      if (!result.success && options?.bypassForceConfirm && !result.backgroundProcesses?.length) {
        result = await confirmAndRemoveWorkspace({
          removeWorkspace,
          confirm: confirmDialog,
          workspaceId,
          options: {
            force: true,
            ...(result.descendants?.length
              ? {
                  acknowledgedDescendantIds: result.descendants.map(
                    (descendant) => descendant.workspaceId
                  ),
                }
              : {}),
          },
        });
      }

      if (result.success) {
        if (result.warnings?.length) {
          removeWarning.showError(workspaceId, formatWorkspaceRemoveWarnings(result.warnings));
        }
        onWorkspacesChanged?.();
        return;
      }

      setForceDeleteModal({
        workspaceId,
        error: result.error ?? initialError ?? "Failed to remove workspace",
        descendants: result.descendants,
      });
    } finally {
      setProcessingIds((prev) => {
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
    }
  };

  const hasSelection = selectedIds.size > 0;
  // Folded sub-agents keep their own checkouts (archive keeps worktrees by default), so removing a
  // row's checkout covers theirs too.
  const bulkCheckoutIds = getCheckoutOwnerIds(bulkDeleteIds, workspaces);
  const hasBulkDeleteWorktreeSelection = bulkCheckoutIds.length > 0;
  // A row alone keeps the inline flow; with folded checkouts it uses the progress dialog.
  const handleRowDeleteWorktree = (rowId: string, checkoutIds: string[], anchorEl: HTMLElement) =>
    checkoutIds.length === 1 && checkoutIds[0] === rowId
      ? handleDeleteWorktree(rowId, anchorEl)
      : handleBulkDeleteWorktree(checkoutIds);
  const allFilteredSelected =
    filteredWorkspaces.length > 0 && filteredWorkspaces.every((w) => selectedIds.has(w.id));

  return (
    <>
      {/* Bulk operation progress modal */}

      {forceDeleteModal && (
        <ForceDeleteModal
          isOpen
          workspaceId={forceDeleteModal.workspaceId}
          error={forceDeleteModal.error}
          descendants={forceDeleteModal.descendants}
          onClose={() => setForceDeleteModal(null)}
          onForceDelete={async (workspaceId, acknowledgedDescendantIds) => {
            const result = await confirmAndRemoveWorkspace({
              removeWorkspace,
              confirm: confirmDialog,
              workspaceId,
              options: { force: true, acknowledgedDescendantIds },
            });
            if (result.success) {
              // The dialog showed the non-forced error; the forced retry can leave more behind.
              if (result.warnings?.length) {
                removeWarning.showError(
                  workspaceId,
                  formatWorkspaceRemoveWarnings(result.warnings)
                );
              }
              onWorkspacesChanged?.();
            }
            return result;
          }}
        />
      )}
      <PopoverError
        error={unarchiveError.error}
        prefix="Failed to restore workspace"
        onDismiss={unarchiveError.clearError}
      />
      <PopoverError
        error={deleteWorktreeError.error}
        prefix="Failed to delete managed worktree"
        onDismiss={deleteWorktreeError.clearError}
      />
      <PopoverError
        error={cleanupError.error}
        prefix="Failed to clean workspace"
        onDismiss={cleanupError.clearError}
      />
      <PopoverError
        error={removeWarning.error}
        prefix="Workspace deleted, but something was left behind"
        onDismiss={removeWarning.clearError}
      />
      {bulkOperation && (
        <BulkProgressModal operation={bulkOperation} onClose={() => setBulkOperation(null)} />
      )}

      <div className="border-border rounded-lg border">
        {/* Header with bulk actions */}
        <div className="flex items-center gap-2 px-4 py-3">
          <button
            type="button"
            onClick={handleToggleExpanded}
            className="text-muted hover:text-foreground rounded p-1 transition-colors hover:bg-white/10"
            aria-label={isExpanded ? "Collapse archived workspaces" : "Expand archived workspaces"}
            aria-expanded={isExpanded}
            aria-controls={archivedRegionId}
          >
            {isExpanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </button>
          <ArchiveIcon className="text-muted h-4 w-4" />
          <span className="text-foreground font-medium">
            Archived Workspaces
            {isExpanded && loadedWorkspaces !== undefined && ` (${historyRows.length})`}
          </span>
          {isExpanded && <CostBadge cost={totalCost} loading={costsLoading} size="lg" />}
          <span className="flex-1" />
          {isExpanded && hasSelection && (
            <div className="flex items-center gap-2">
              <span className="text-muted text-xs">{selectedIds.size} selected</span>
              {bulkDeleteConfirm ? (
                <>
                  <span className="text-muted text-xs">
                    Delete permanently (also deletes local branches)?
                  </span>
                  <button
                    onClick={() => void handleBulkDelete()}
                    className="rounded bg-red-600 px-2 py-0.5 text-xs text-white hover:bg-red-700"
                  >
                    Yes, delete {bulkDeleteIds.length}
                  </button>
                  <button
                    onClick={() => setBulkDeleteConfirm(false)}
                    className="text-muted hover:text-foreground text-xs"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        onClick={() => void handleBulkRestore()}
                        className="text-muted hover:text-foreground rounded p-1 transition-colors hover:bg-white/10"
                        aria-label="Restore selected"
                      >
                        <ArchiveRestoreIcon className="h-4 w-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Restore selected</TooltipContent>
                  </Tooltip>
                  {hasBulkDeleteWorktreeSelection && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          onClick={() => void handleBulkDeleteWorktree(bulkCheckoutIds)}
                          className="text-muted rounded p-1 transition-colors hover:bg-white/10 hover:text-orange-300"
                          aria-label="Remove local checkouts for selected"
                        >
                          <FolderX className="h-4 w-4" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>Remove local checkouts</TooltipContent>
                    </Tooltip>
                  )}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        onClick={() => setBulkDeleteConfirm(true)}
                        className="text-muted rounded p-1 transition-colors hover:bg-white/10 hover:text-red-400"
                        aria-label="Delete selected"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      Delete selected permanently (local branches too)
                    </TooltipContent>
                  </Tooltip>
                  <button
                    onClick={() => setSelectedIds(new Set())}
                    className="text-muted hover:text-foreground ml-1 text-xs"
                  >
                    Clear
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {isExpanded && (
          <div
            id={archivedRegionId}
            role="region"
            aria-label="Archived workspaces"
            className="border-border border-t"
          >
            {loadError !== undefined && (
              <div className="text-error px-4 py-3 text-center text-sm">
                Failed to load archived workspaces: {loadError}
              </div>
            )}

            {/* Search input with select all */}
            {historyRows.length > 1 && (
              <div className="border-border flex items-center gap-2 border-b px-4 py-2">
                <input
                  type="checkbox"
                  checked={allFilteredSelected}
                  onChange={handleSelectAll}
                  className="h-4 w-4 rounded border-gray-600 bg-transparent"
                  aria-label="Select all"
                />
                {historyRows.length > 3 && (
                  <div className="relative flex-1">
                    <Search className="text-muted pointer-events-none absolute top-1/2 left-2 h-4 w-4 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Search archived workspaces or branches..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="bg-bg-dark placeholder:text-muted text-foreground focus:border-border-light w-full rounded border border-transparent py-1.5 pr-3 pl-8 text-sm focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Timeline grouped list */}
            <div>
              {filteredWorkspaces.length === 0
                ? loadError === undefined && (
                    <div className="text-muted px-4 py-6 text-center text-sm">
                      {loadedWorkspaces === undefined
                        ? "Loading archived workspaces…"
                        : searchQuery.trim()
                          ? `No workspaces match "${searchQuery}"`
                          : "No archived workspaces"}
                    </div>
                  )
                : Array.from(groupedWorkspaces.entries()).map(([period, periodWorkspaces]) => (
                    <div key={period}>
                      {/* Period header */}
                      <div className="bg-bg-dark text-muted flex items-center gap-2 px-4 py-1.5 text-xs font-medium">
                        <span>{period}</span>
                        <CostBadge cost={periodCosts.get(period)} loading={costsLoading} />
                      </div>
                      {/* Workspaces in this period */}
                      {periodWorkspaces.map((workspace) => {
                        const isProcessing =
                          processingIds.has(workspace.id) || workspace.isRemoving;
                        const isSelected = selectedIds.has(workspace.id);
                        const workspaceNameForTooltip =
                          workspace.title && workspace.title !== workspace.name
                            ? workspace.name
                            : undefined;
                        const displayTitle = workspace.title ?? workspace.name;
                        const rowCheckoutIds = getCheckoutOwnerIds(
                          expandHistorySelection([workspace.id], foldedByRowId),
                          workspaces
                        );
                        const isDeletingWorktree = deleteWorktreeIds.has(workspace.id);
                        const isCleaning = cleaningIds.has(workspace.id);
                        const storage = storageByWorkspace[workspace.id];

                        return (
                          <div
                            key={workspace.id}
                            className={cn(
                              "border-border flex items-center gap-3 border-b px-4 py-2.5 last:border-b-0",
                              isProcessing && "opacity-50",
                              isSelected && "bg-white/5"
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onClick={(e) => handleCheckboxClick(workspace.id, e)}
                              onChange={() => undefined} // Controlled by onClick for shift-click support
                              className="h-4 w-4 rounded border-gray-600 bg-transparent"
                              aria-label={`Select ${displayTitle}`}
                            />
                            <RuntimeBadge
                              runtimeConfig={workspace.runtimeConfig}
                              isWorking={false}
                              workspacePath={workspace.namedWorkspacePath}
                              workspaceName={workspaceNameForTooltip}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="text-foreground truncate text-sm font-medium">
                                {displayTitle}
                              </div>
                              <div className="flex items-center gap-2">
                                {workspace.archivedAt && (
                                  <span className="text-muted text-xs">
                                    {new Date(workspace.archivedAt).toLocaleString(undefined, {
                                      month: "short",
                                      day: "numeric",
                                      hour: "numeric",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                )}
                                <StorageBadge storage={storage} loading={storageStatusLoading} />
                                <CostBadge
                                  cost={getRowCost(workspace.id)}
                                  loading={costsLoading}
                                  size="sm"
                                />
                              </div>
                            </div>
                            <div className="flex items-center gap-1">
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <button
                                    onClick={(event) =>
                                      void handleUnarchive(workspace.id, event.currentTarget)
                                    }
                                    disabled={isProcessing}
                                    className="text-muted hover:text-foreground rounded p-1.5 transition-colors hover:bg-white/10 disabled:opacity-50"
                                    aria-label={`Restore workspace ${displayTitle}`}
                                  >
                                    <ArchiveRestoreIcon className="h-4 w-4" />
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent>Restore to sidebar</TooltipContent>
                              </Tooltip>
                              {rowCheckoutIds.length > 0 && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      onClick={(event) =>
                                        void handleRunCleanup(workspace.id, event.currentTarget)
                                      }
                                      disabled={isProcessing}
                                      className="text-muted rounded p-1.5 transition-colors hover:bg-white/10 hover:text-teal-300 disabled:opacity-50"
                                      aria-label={`Clean generated outputs for workspace ${displayTitle}`}
                                    >
                                      {isCleaning ? (
                                        <Loader2 className="h-4 w-4 animate-spin" />
                                      ) : (
                                        <Eraser className="h-4 w-4" />
                                      )}
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>Clean generated outputs</TooltipContent>
                                </Tooltip>
                              )}
                              {rowCheckoutIds.length > 0 && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      onClick={(event) =>
                                        void handleRowDeleteWorktree(
                                          workspace.id,
                                          rowCheckoutIds,
                                          event.currentTarget
                                        )
                                      }
                                      disabled={isProcessing}
                                      className="text-muted rounded p-1.5 transition-colors hover:bg-white/10 hover:text-orange-300 disabled:opacity-50"
                                      aria-label={`Remove local checkout for workspace ${displayTitle}`}
                                    >
                                      {isDeletingWorktree ? (
                                        <Loader2 className="h-4 w-4 animate-spin" />
                                      ) : (
                                        <FolderX className="h-4 w-4" />
                                      )}
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>Remove local checkout</TooltipContent>
                                </Tooltip>
                              )}
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <button
                                    onClick={(event) =>
                                      void handleDelete(workspace.id, {
                                        bypassForceConfirm: event.shiftKey,
                                      })
                                    }
                                    disabled={isProcessing}
                                    className="text-muted rounded p-1.5 transition-colors hover:bg-white/10 hover:text-red-400 disabled:opacity-50"
                                    aria-label={`Delete workspace ${displayTitle}`}
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent>
                                  Delete permanently (local branch too)
                                </TooltipContent>
                              </Tooltip>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ))}
            </div>
          </div>
        )}
      </div>
    </>
  );
};
