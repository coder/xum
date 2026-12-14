/**
 * Side-channel model calls (memory consolidation and the other headless passes that spend
 * outside a workspace's own turns): which configured models they may use, and the drain that
 * workspace removal runs over their usage writes.
 */

import type { WorkspaceMetadata } from "@/common/types/workspace";
import { USAGE_WRITE_DRAIN_WINDOW_MS } from "@/constants/streamDrain";

import { log } from "./log";

/** Metadata subset side-channel candidate derivation reads. */
export type SideChannelMetadata = Pick<
  WorkspaceMetadata,
  "aiSettings" | "aiSettingsByAgent" | "agentId"
>;

/**
 * Side-channel model candidates, derived STRICTLY from workspace settings: a side-channel call
 * ships user and repository-derived history to its provider, so it may only use a model the
 * workspace is configured for. Candidates are EXACT configured models only: (1) the selected
 * agent's model, (2) the other per-agent models, (3) the legacy workspace-level model, and
 * nothing else. No same-provider "cheap sibling" injection: routing is per MODEL, not per
 * provider prefix (a Coder gateway id is `coder:<instance>/<model>`), so a sibling could route
 * direct to the third party while the workspace model rides a private gateway.
 */
export function deriveSideChannelModelCandidates(metadata: SideChannelMetadata): string[] {
  const byAgent = metadata.aiSettingsByAgent ?? {};
  // The selected agent's entry is the workspace's CURRENT model: updateAgentAISettings persists
  // per-agent settings plus the selected agentId and never rewrites legacy aiSettings, so the
  // legacy field can be stale. It survives only as a fallback for workspaces with NO per-agent
  // settings at all. It must not ride along as a failover route once per-agent settings exist:
  // falling back to a stale direct-provider model would send history through a provider the
  // user no longer selected.
  const perAgentModels = Object.values(byAgent)
    .map((settings) => settings.model)
    .filter((model): model is string => typeof model === "string" && model.length > 0);
  const selectedModel =
    metadata.agentId !== undefined ? byAgent[metadata.agentId]?.model : undefined;
  const models =
    perAgentModels.length > 0 ? [selectedModel, ...perAgentModels] : [metadata.aiSettings?.model];
  const candidates: string[] = [];
  for (const model of models) {
    if (typeof model !== "string" || model.length === 0) continue;
    if (!candidates.includes(model)) candidates.push(model);
  }
  return candidates;
}

/**
 * In-flight usage-write promises per workspace. A side-channel producer races its usage write
 * against its own deadline, but the write is an observable filesystem effect: workspace removal
 * drains these before it rolls up usage and deletes the session directory, so a write the race
 * abandoned must stay trackable. Otherwise it is missing from the rollup and its
 * SessionUsageService.writeFile() recreates the just-deleted directory.
 */
const pendingUsageWrites = new Map<string, Set<Promise<void>>>();

/** Register a usage write for the removal drain; the returned promise never rejects. */
export function trackPendingUsageWrite(workspaceId: string, write: Promise<void>): Promise<void> {
  let writes = pendingUsageWrites.get(workspaceId);
  if (writes === undefined) {
    writes = new Set();
    pendingUsageWrites.set(workspaceId, writes);
  }
  const target = writes;
  const tracked: Promise<void> = write
    .catch(() => undefined)
    .finally(() => {
      target.delete(tracked);
      if (target.size === 0 && pendingUsageWrites.get(workspaceId) === target) {
        pendingUsageWrites.delete(workspaceId);
      }
    });
  target.add(tracked);
  return tracked;
}

/**
 * Drain a removed workspace's tracked usage writes. Removal MUST await this before deleting the
 * session directory: a write landing after it would be missing from removal's usage rollup and
 * recreate the deleted directory. Looped, so a write registered while an earlier one settles
 * cannot escape. Bounded: a write wedged in the filesystem must not hold removal indefinitely,
 * so after USAGE_WRITE_DRAIN_WINDOW_MS it is detached (the residual recreate risk is one file,
 * accepted over an unbounded hang). Tracked promises never reject.
 */
export async function drainPendingUsageWrites(workspaceId: string): Promise<void> {
  const drainDeadline = Date.now() + USAGE_WRITE_DRAIN_WINDOW_MS;
  for (;;) {
    const writes = pendingUsageWrites.get(workspaceId);
    if (writes === undefined || writes.size === 0) {
      return;
    }
    const remainingMs = drainDeadline - Date.now();
    if (remainingMs <= 0) {
      log.warn("Side channel: abandoning wedged usage write(s) at removal drain deadline", {
        workspaceId,
        pending: writes.size,
      });
      return;
    }
    await Promise.race([
      Promise.all([...writes]),
      new Promise<void>((resolve) => setTimeout(resolve, remainingMs)),
    ]);
  }
}
