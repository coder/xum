import { Tooltip, TooltipTrigger, TooltipContent } from "../Tooltip/Tooltip";
import { formatBytes } from "@/common/utils/formatBytes";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";

/**
 * The measured size line of one archived kept checkout. Shows nothing while the batch fetch is in
 * flight; afterwards every state is explicit: a measured checkout breaks apparent / on-disk /
 * reclaimable down in the tooltip, and a missing, unsupported or failed measurement says so
 * instead of an empty dash. Reclaimable is conservative: it covers the measured set only, and not
 * everything the cleanup hook may remove belongs to this checkout alone.
 */
export function StorageBadge(props: {
  storage: WorkspaceStorageInfo | undefined;
  loading: boolean;
}) {
  if (props.loading || props.storage == null) return null;
  const storage = props.storage;

  if (storage.status !== "ok") {
    const reason =
      storage.status === "missing"
        ? "The checkout directory is gone."
        : storage.status === "unsupported"
          ? "This filesystem cannot be measured."
          : "The measurement failed.";
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="text-muted counter-nums text-xs">&mdash;</span>
        </TooltipTrigger>
        <TooltipContent>
          {reason}
          {storage.error ? ` (${storage.error})` : ""}
        </TooltipContent>
      </Tooltip>
    );
  }

  if (storage.allocatedBytes == null) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="text-muted counter-nums text-xs">&mdash;</span>
        </TooltipTrigger>
        <TooltipContent>On-disk size not measured.</TooltipContent>
      </Tooltip>
    );
  }

  const apparent = storage.apparentBytes != null ? formatBytes(storage.apparentBytes) : "unknown";
  const reclaimable =
    storage.reclaimableEstimateBytes != null
      ? formatBytes(storage.reclaimableEstimateBytes)
      : "unknown";
  const shared =
    storage.sharedBytes != null && storage.sharedBytes > 0
      ? ` · ${formatBytes(storage.sharedBytes)} shared with files outside this checkout`
      : "";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="text-muted counter-nums text-xs">
          {formatBytes(storage.allocatedBytes)}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        Apparent {apparent} &middot; on disk {formatBytes(storage.allocatedBytes)} &middot;
        reclaimable est. {reclaimable}
        {shared}. Only the generated outputs the project's .xum/cleanup hook declares are removable
        by cleaning; they re-initialize on restore.
      </TooltipContent>
    </Tooltip>
  );
}
