import type { APIClient } from "@/browser/contexts/API";
import type { ConfirmDialogOptions } from "@/browser/contexts/ConfirmDialogContext";
import { processRecordReview } from "./processRecordReview";
import type { WorkspaceRemoveResult } from "@/common/types/workspace";

type RemoveOptions = Parameters<APIClient["workspace"]["remove"]>[0]["options"];

/** Retry removal once after the user acknowledges the listed unknown process records. */
export async function confirmAndRemoveWorkspace(params: {
  removeWorkspace: (workspaceId: string, options?: RemoveOptions) => Promise<WorkspaceRemoveResult>;
  confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  workspaceId: string;
  options?: RemoveOptions;
}): Promise<WorkspaceRemoveResult> {
  const result = await (params.options === undefined
    ? params.removeWorkspace(params.workspaceId)
    : params.removeWorkspace(params.workspaceId, params.options));
  if (result.success) return result;

  const review = processRecordReview("remove", result.backgroundProcesses);
  if (!review) return result;
  const confirmed = await params.confirm(review.dialog);
  if (!confirmed) return result;

  // Keep this acknowledgment separate from force and descendant removal permissions.
  // Return any changed scope or activity without another prompt or automatic retry.
  return params.removeWorkspace(params.workspaceId, {
    ...params.options,
    acknowledgedUnknownProcessRecords: review.paths,
  });
}
