import type {
  ArchiveLossyUntrackedFilesConfirmation,
  ArchivePreflightResult,
} from "@/common/orpc/schemas/api";

/** Max number of untracked paths or sub-agents to show inline before truncating with "+N more". */
const MAX_DISPLAYED_ITEMS = 10;

type RunningSubagents = NonNullable<ArchivePreflightResult["runningSubagents"]>;

function joinTruncated(items: readonly string[]): string {
  const displayed = items.slice(0, MAX_DISPLAYED_ITEMS).join(", ");
  const remaining = items.length - MAX_DISPLAYED_ITEMS;
  return remaining > 0 ? `${displayed} (+${remaining} more)` : displayed;
}

/** One reason to confirm: what is so now, and what the archive does about it. */
interface ArchiveConfirmReason {
  description: string;
  warning: string;
}

const STREAMING_REASON: ArchiveConfirmReason = {
  description: "This workspace is currently streaming a response.",
  warning: "Archiving will interrupt the active stream.",
};

function runningSubagentsReason(runningSubagents: RunningSubagents): ArchiveConfirmReason {
  const count =
    runningSubagents.length === 1 ? "1 sub-agent is" : `${runningSubagents.length} sub-agents are`;
  return {
    description: `${count} still running: ${joinTruncated(runningSubagents.map((subagent) => subagent.title))}.`,
    warning: "Archiving stops them, then archives them with this workspace.",
  };
}

function lossyFilesReason(lossy: ArchiveLossyUntrackedFilesConfirmation): ArchiveConfirmReason {
  const where = lossy.subagents?.length ? "this workspace or its sub-agents" : "this workspace";
  // The dialog lists each sub-agent's paths under its title.
  const paths = joinTruncated(flattenLossyPaths(lossy, (subagent) => `${subagent.title}: `));
  return {
    description: `Archive snapshots cannot preserve untracked files in ${where}.`,
    warning: `The following files/directories will be permanently deleted and cannot be recovered: ${paths}`,
  };
}

function archiveConfirmReasons(confirmation: ArchiveConfirmTextInput): ArchiveConfirmReason[] {
  const { isStreaming, runningSubagents, lossy } = confirmation;
  return [
    ...(isStreaming ? [STREAMING_REASON] : []),
    ...(runningSubagents.length > 0 ? [runningSubagentsReason(runningSubagents)] : []),
    ...(lossy ? [lossyFilesReason(lossy)] : []),
  ];
}

export interface ArchiveConfirmTextInput {
  displayTitle: string | undefined;
  /**
   * When set, the confirmation warns about permanent deletion of untracked files, the target's
   * own and those of the sub-agents its archive cascades over.
   */
  lossy?: ArchiveLossyUntrackedFilesConfirmation;
  /** Whether the workspace has an active stream that will be interrupted. */
  isStreaming: boolean;
  /** The descendants that still run, which the archive stops first. */
  runningSubagents: RunningSubagents;
}

/** Every at-risk path: the target's as they are, each sub-agent's after its prefix. */
export function flattenLossyPaths(
  lossy: ArchiveLossyUntrackedFilesConfirmation,
  subagentPrefix: (subagent: { workspaceId: string; title: string }) => string
): string[] {
  return [
    ...lossy.paths,
    ...(lossy.subagents ?? []).flatMap((subagent) =>
      subagent.paths.map((path) => `${subagentPrefix(subagent)}${path}`)
    ),
  ];
}

function archiveConfirmTitle(confirmation: ArchiveConfirmTextInput): string {
  if (confirmation.lossy) return "Archive workspace with untracked files?";
  if (!confirmation.displayTitle) return "Archive workspace?";
  return confirmation.isStreaming
    ? `Archive "${confirmation.displayTitle}" while streaming?`
    : `Archive "${confirmation.displayTitle}" and its running sub-agents?`;
}

/** The archive dialog's text; a closed dialog (null) gets the streaming-free defaults. */
export function buildArchiveConfirmText(confirmation: ArchiveConfirmTextInput | null) {
  if (confirmation == null) {
    return { title: "Archive workspace?", description: "", warning: "", confirmLabel: "Archive" };
  }
  const reasons = archiveConfirmReasons(confirmation);
  return {
    title: archiveConfirmTitle(confirmation),
    description: reasons.map((reason) => reason.description).join(" "),
    warning: reasons.map((reason) => reason.warning).join("\n\n"),
    confirmLabel: confirmation.lossy ? "Archive and delete files" : "Archive",
  };
}
