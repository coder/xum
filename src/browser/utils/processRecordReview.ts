import type { ConfirmDialogOptions } from "@/browser/contexts/ConfirmDialogContext";
import type { WorkspaceBackgroundProcessBlocker } from "@/common/types/workspace";

/** Never offer a bypass for a known live process, even alongside unknown records. */
export function processRecordReview(
  action: "archive" | "remove",
  records?: WorkspaceBackgroundProcessBlocker[]
): { dialog: ConfirmDialogOptions; paths: string[] } | undefined {
  if (!records?.length || records.some((record) => record.state !== "unknown")) return;
  const archive = action === "archive";
  return {
    paths: records.map((record) => record.recordPath),
    dialog: {
      title: `${archive ? "Archive" : "Remove"} workspace with unknown process activity?`,
      description:
        "Xum cannot verify whether these background commands stopped. Review each process record before continuing.",
      details: {
        label: "Unknown process records",
        items: records.map((record) => `${record.recordPath}: ${record.reason}`),
      },
      warning: `Commands can still run. ${archive ? "Archiving" : "Deleting"} this workspace can lose data. Continue only if you accept these risks.`,
      confirmLabel: `Accept risk and ${action} workspace`,
      confirmVariant: "destructive",
    },
  };
}
