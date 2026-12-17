import { Tooltip, TooltipTrigger, TooltipContent } from "../Tooltip/Tooltip";
import { formatBytes } from "@/common/utils/formatBytes";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";

const DASH = "\u2014";

/**
 * Why no size is shown, said out loud instead of an empty dash: a missing checkout, a filesystem
 * the measurement cannot cover, or a failed measurement with its error detail.
 */
function UnmeasuredBadge(props: { reason: string; error?: string | null }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="text-muted counter-nums text-xs">{DASH}</span>
      </TooltipTrigger>
      <TooltipContent>
        {props.reason}
        {props.error ? ` (${props.error})` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The measured checkout: the plain on-disk number, with the apparent / on-disk / reclaimable
 * breakdown (plus shared bytes) in the tooltip and the cleanup's scope note. Reclaimable is
 * conservative: it covers the measured set only, not exact free space after a cleanup.
 */
function MeasuredBadge(props: { storage: WorkspaceStorageInfo & { allocatedBytes: number } }) {
  const { storage } = props;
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

/**
 * The measured size line of one archived kept checkout. Shows nothing while the batch fetch is in
 * flight; afterwards every state is explicit rather than an empty dash.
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
    return <UnmeasuredBadge reason={reason} error={storage.error} />;
  }

  if (storage.allocatedBytes == null) {
    return <UnmeasuredBadge reason="On-disk size not measured." />;
  }
  return <MeasuredBadge storage={{ ...storage, allocatedBytes: storage.allocatedBytes }} />;
}
