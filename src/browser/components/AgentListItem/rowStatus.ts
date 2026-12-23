import { Bot, CornerDownRight, Workflow, type LucideIcon } from "lucide-react";
import type {
  WorkspaceDelegatedActivity,
  WorkspaceSubAgentsSummary,
} from "@/browser/utils/ui/workspaceFiltering";

/** One line of text in the row's status style. */
export interface RowActivityStatus {
  kind: "activity";
  source: "folded-selection" | "hidden-subagents" | "delegated" | "workflow" | "bash-monitor";
  icon?: LucideIcon;
  /** What waits for the user; shown first and brighter than the running work. */
  attention?: string;
  text?: string;
}

/** What the second line of a workspace row says. A row shows the first of these that applies. */
export type RowStatus =
  | { kind: "removing" }
  | { kind: "question" }
  | RowActivityStatus
  /** The chat's own streaming phase or agent status (WorkspaceStatusIndicator). */
  | { kind: "own" };

interface RowStatusInput {
  isRemoving: boolean;
  awaitingUserQuestion: boolean;
  hasError: boolean;
  /** Title of the open chat, on the row that hides it. */
  foldedSelectionTitle: string | undefined;
  hiddenSubAgentsSummary: WorkspaceSubAgentsSummary | undefined;
  hasStreamingPhase: boolean;
  hasAgentStatus: boolean;
  activeWorkflowRunIds: readonly string[] | undefined;
  activeWorkflowRunCount: number;
  bashWaitingText: string | null;
  delegatedActivity: WorkspaceDelegatedActivity | undefined;
  getWorkflowRunName: ((runId: string) => string | undefined) | undefined;
}

export function getRowStatus(input: RowStatusInput): RowStatus | null {
  if (input.isRemoving) return { kind: "removing" };
  if (input.awaitingUserQuestion) return { kind: "question" };
  if (input.foldedSelectionTitle != null) {
    return {
      kind: "activity",
      source: "folded-selection",
      icon: CornerDownRight,
      text: input.foldedSelectionTitle,
    };
  }
  // With nested rows folded or hidden, what they do outranks the coordinator's own
  // streaming/todo/bash-monitor text (the status dot still shows own work). Errors still win.
  const hiddenSubAgents = input.hasError ? null : getHiddenSubAgentsStatus(input);
  return hiddenSubAgents ?? getOwnStatus(input);
}

function getOwnStatus(input: RowStatusInput): RowStatus | null {
  if (input.hasStreamingPhase) return { kind: "own" };
  if (input.hasAgentStatus) return getDelegatedStatus(input) ?? { kind: "own" };
  // Own-workspace signals outrank delegated text, so a coordinator that waits on an armed
  // monitor still surfaces the watching state.
  return getOwnBackgroundStatus(input) ?? getDelegatedStatus(input);
}

function getOwnBackgroundStatus(input: RowStatusInput): RowActivityStatus | null {
  const count = input.activeWorkflowRunCount;
  if (count > 0) {
    const text = count === 1 ? "Workflow running" : `${count} workflows running`;
    return { kind: "activity", source: "workflow", text };
  }
  if (input.bashWaitingText != null) {
    return { kind: "activity", source: "bash-monitor", text: input.bashWaitingText };
  }
  return null;
}

function getDelegatedStatus(input: RowStatusInput): RowActivityStatus | null {
  if (input.hasError || input.delegatedActivity == null) return null;
  const text = formatDelegatedActivityText(input.delegatedActivity);
  return text != null ? { kind: "activity", source: "delegated", text } : null;
}

function formatSubAgentCount(count: number, label: "active" | "queued"): string {
  return `${count} sub-agent${count === 1 ? "" : "s"} ${label}`;
}

function formatDelegatedActivityText(activity: WorkspaceDelegatedActivity): string | null {
  const parts: string[] = [];
  if (activity.activeCount > 0) {
    if (activity.workflowActiveCount > 0) {
      parts.push("Workflow running");
    }
    parts.push(formatSubAgentCount(activity.activeCount, "active"));
  } else if (activity.queuedCount > 0) {
    if (activity.workflowQueuedCount > 0) {
      parts.push("Workflow queued");
    }
    parts.push(formatSubAgentCount(activity.queuedCount, "queued"));
  }

  if (activity.activeCount > 0 && activity.queuedCount > 0) {
    parts.push(`${activity.queuedCount} queued`);
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The status line of a row that folds or hides others: what needs the user, then running work. */
function getHiddenSubAgentsStatus(input: RowStatusInput): RowActivityStatus | null {
  const summary = input.hiddenSubAgentsSummary;
  if (summary == null) return null;
  const work = formatHiddenWork(
    summary,
    formatHiddenWorkflows(summary, input.activeWorkflowRunIds ?? [], input.getWorkflowRunName)
  );
  const attention = formatHiddenAttention(summary);
  if (work == null && attention == null) return null;
  return { kind: "activity", source: "hidden-subagents", icon: Bot, attention, ...work };
}

function formatHiddenAttention(summary: WorkspaceSubAgentsSummary): string | undefined {
  const parts: string[] = [];
  if (summary.needsYouCount > 0) {
    parts.push(`${summary.needsYouCount} ${summary.needsYouCount === 1 ? "needs" : "need"} you`);
  }
  if (summary.failedCount > 0) parts.push(`${summary.failedCount} failed`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

interface HiddenWorkflowsText {
  isRunning: boolean;
  text: string;
}

/**
 * Running and queued work of a parent whose nested rows are hidden, styled after the transcript's
 * sub-agent decoration. Workflow and user-owned segments both show when both have activity, since
 * the hidden rows leave no other surface for either; the running family leads.
 */
function formatHiddenWork(
  summary: WorkspaceSubAgentsSummary,
  workflows: HiddenWorkflowsText | null
): { icon: LucideIcon; text: string } | null {
  const subAgentText = formatHiddenSubAgents(summary);
  if (workflows == null) {
    return subAgentText != null ? { icon: Bot, text: subAgentText } : null;
  }
  if (subAgentText == null) return { icon: Workflow, text: workflows.text };
  // Running activity must not hide behind a queued-only family; ties keep the workflow first as
  // the more specific signal.
  return summary.runningSubAgentCount > 0 && !workflows.isRunning
    ? { icon: Bot, text: `${subAgentText} · ${workflows.text}` }
    : { icon: Workflow, text: `${workflows.text} · ${subAgentText}` };
}

function withQueuedCount(text: string, queuedCount: number): string {
  return queuedCount > 0 ? `${text} · ${queuedCount} queued` : text;
}

function formatHiddenSubAgents(summary: WorkspaceSubAgentsSummary): string | null {
  if (summary.runningSubAgentCount > 0) {
    const running = formatSubAgentCount(summary.runningSubAgentCount, "active");
    return withQueuedCount(running, summary.queuedSubAgentCount);
  }
  return summary.queuedSubAgentCount > 0
    ? formatSubAgentCount(summary.queuedSubAgentCount, "queued")
    : null;
}

function formatHiddenWorkflows(
  summary: WorkspaceSubAgentsSummary,
  ownActiveWorkflowRunIds: readonly string[],
  getWorkflowRunName: RowStatusInput["getWorkflowRunName"]
): HiddenWorkflowsText | null {
  // An own active run without a live worker (between sequential steps, or before its first worker
  // spawns) is still in progress; count it as running so a concurrent run's workers cannot make it
  // look finished while its rows are hidden.
  const gapRunIds = ownActiveWorkflowRunIds.filter((runId) => !summary.workflowRunIds.has(runId));
  const runningRunCount = summary.runningWorkflowRunCount + gapRunIds.length;
  if (runningRunCount > 0) {
    // When only gap runs are active, summary.workflowName may belong to a queued run. Only a single
    // gap run has an unambiguous name.
    const gapRunName = gapRunIds.length === 1 ? getWorkflowRunName?.(gapRunIds[0]) : undefined;
    const name = summary.runningWorkflowRunCount > 0 ? summary.workflowName : gapRunName;
    return { isRunning: true, text: formatRunningWorkflows(summary, runningRunCount, name) };
  }
  // Queued-only runs must not read as running (parallelism limits can park every worker), mirroring
  // the delegated status's running/queued split.
  if (summary.queuedWorkflowRunCount > 0) {
    const text = formatWorkflowRuns(
      "queued",
      summary.queuedWorkflowRunCount,
      summary.queuedWorkflowAgentCount,
      summary.workflowName
    );
    return { isRunning: false, text };
  }
  return null;
}

function formatRunningWorkflows(
  summary: WorkspaceSubAgentsSummary,
  runCount: number,
  workflowName: string | undefined
): string {
  // The lone running worker's title is the run's current step; counts only add signal once several
  // workers or runs are in flight.
  const isSingleStep = runCount === 1 && summary.runningWorkflowAgentCount === 1;
  const text =
    isSingleStep && summary.runningWorkflowStepTitle != null
      ? `${workflowName ?? "Workflow"} · ${summary.runningWorkflowStepTitle}`
      : formatWorkflowRuns("running", runCount, summary.runningWorkflowAgentCount, workflowName);
  return withQueuedCount(text, summary.queuedWorkflowAgentCount);
}

function formatWorkflowRuns(
  verb: "running" | "queued",
  runCount: number,
  agentCount: number,
  workflowName: string | undefined
): string {
  const text =
    runCount === 1 ? `${workflowName ?? "Workflow"} ${verb}` : `${runCount} workflows ${verb}`;
  // Gap-only runs have no countable workers; skip the "(0 agents)" noise.
  if (agentCount === 0) return text;
  return `${text} (${agentCount} agent${agentCount === 1 ? "" : "s"})`;
}
