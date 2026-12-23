import { useEffect, useRef, useState } from "react";
import { Button } from "../Button/Button";
import type { APIClient } from "@/browser/contexts/API";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { getErrorMessage } from "@/common/utils/errors";
import { formatBytes } from "@/common/utils/formatBytes";

type Measurement =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; results: Record<string, WorkspaceStorageInfo> };

async function measureCheckouts(
  api: APIClient,
  rows: FrontendWorkspaceMetadata[],
  signal: AbortSignal
): Promise<Measurement> {
  try {
    const results = await api.workspace.getStorageStatuses(
      { workspaceIds: rows.map((row) => row.id) },
      { signal }
    );
    return { status: "ready", results };
  } catch (error) {
    return { status: "error", message: getErrorMessage(error) };
  }
}

function canMeasureCheckouts(rows: FrontendWorkspaceMetadata[], scan: Measurement | null): boolean {
  return rows.length > 0 && scan?.status !== "loading";
}

export function useCheckoutStorage(api: APIClient | null, rows: FrontendWorkspaceMetadata[]) {
  const scope = JSON.stringify(
    rows.map((row) => [row.id, row.archivedAt, row.namedWorkspacePath, row.cleanupStatus])
  );
  const [scan, setScan] = useState<(Measurement & { scope: string; api: APIClient }) | null>(null);
  const request = useRef<AbortController | null>(null);
  if (scan && (scan.scope !== scope || scan.api !== api)) setScan(null);

  useEffect(() => () => request.current?.abort(), [api, scope]);

  const canMeasure = api !== null && canMeasureCheckouts(rows, scan);
  async function measure() {
    if (!canMeasure) return;
    const controller = new AbortController();
    request.current = controller;
    setScan({ scope, api, status: "loading" });
    const result = await measureCheckouts(api, rows, controller.signal);
    if (!controller.signal.aborted) setScan({ scope, api, ...result });
  }

  return { scan, canMeasure, measure, invalidate: () => setScan(null) };
}

function storageSummary(scan: Measurement | null, offline: boolean): string {
  if (scan?.status === "loading") return "Measuring storage…";
  if (offline) return "Connect to measure storage.";
  if (scan?.status === "ready") {
    return "Full checkout sizes. The conservative estimate is for removing the whole checkout, not for running cleanup.";
  }
  return "Scans the full checkout for each listed worktree.";
}

export function StorageControls(props: {
  scan: Measurement | null;
  offline: boolean;
  disabled: boolean;
  measure: () => Promise<void>;
}) {
  return (
    <div className="border-border flex flex-wrap items-center gap-2 border-b px-4 py-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => void props.measure()}
        disabled={props.disabled}
      >
        {props.scan ? "Refresh storage" : "Measure storage"}
      </Button>
      <p role="status" className="text-muted min-w-0 flex-auto text-xs">
        {storageSummary(props.scan, props.offline)}
      </p>
      {props.scan?.status === "error" && (
        <p role="alert" className="text-error w-full text-xs wrap-anywhere">
          Could not measure storage: {props.scan.message}
        </p>
      )}
    </div>
  );
}

function size(bytes?: number | null) {
  return bytes == null ? "Unavailable" : formatBytes(bytes);
}

export function StorageBadge(props: { storage?: WorkspaceStorageInfo }) {
  const storage = props.storage;
  if (storage?.status !== "ok") {
    const reason =
      storage?.status === "missing"
        ? "Checkout missing."
        : storage?.status === "unsupported"
          ? "This checkout cannot be measured."
          : "Storage unavailable.";
    return (
      <p className="text-muted w-full text-xs wrap-anywhere">
        {reason} {storage?.error}
      </p>
    );
  }
  return (
    <dl className="text-muted counter-nums flex w-full flex-wrap gap-x-4 gap-y-1 text-xs">
      {[
        ["Apparent", size(storage.apparentBytes)],
        ["Allocated", size(storage.allocatedBytes)],
        ["Private", size(storage.privateBytes)],
        ["Shared", size(storage.sharedBytes)],
        ["Est. reclaimable", size(storage.reclaimableEstimateBytes)],
      ].map(([label, value]) => (
        <div key={label} className="flex flex-wrap gap-x-1">
          <dt>{label}</dt>
          <dd className="text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
