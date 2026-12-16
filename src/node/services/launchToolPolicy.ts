/**
 * The tool policy a turn launched with, kept on the workspace's config entry
 * (WorkspaceConfigSchema.launchToolPolicy). A send that launches a turn records it; every other
 * send of the workspace resolves its agent with at most these tools (resolveAgentForStream's
 * launchesTurn), so an edit to an agent definition during a turn cannot add tools to the turn's
 * automatic sends.
 */
import { isDeepStrictEqual } from "node:util";

import type { Workspace as WorkspaceConfigEntry } from "@/common/types/project";
import type { MuxMessage } from "@/common/types/message";
import { CONFIG_UNCHANGED, type Config } from "@/node/config";
import { log } from "@/node/services/log";

export type LaunchToolPolicy = NonNullable<WorkspaceConfigEntry["launchToolPolicy"]>;

/** The user row of the turn a send belongs to: the one AgentSession named, else the last one. */
export function findTurnUserRow(
  messages: readonly MuxMessage[],
  turnUserRowId: string | undefined
): MuxMessage | undefined {
  if (turnUserRowId != null) {
    const named = messages.find((message) => message.id === turnUserRowId);
    if (named != null) return named;
  }
  return messages.findLast((message) => message.role === "user");
}

/**
 * Whether a send launches its turn: its user row was written as a launch (`launchesTurn`) and is
 * not the row the stored policy came from, so a retry of a launch is no new launch. A workspace
 * with no stored policy (its first send, or one from before launch policies were kept) launches.
 */
export function sendLaunchesTurn(
  turnRow: MuxMessage | undefined,
  stored: LaunchToolPolicy | undefined
): boolean {
  if (stored == null) return true;
  return turnRow?.metadata?.launchesTurn === true && turnRow.id !== stored.turnUserRowId;
}

/**
 * Stores a launch's policy on the workspace entry. An unchanged policy, or a workspace the
 * config no longer holds, writes nothing.
 */
export async function recordLaunchToolPolicy(
  config: Pick<Config, "editConfigIfChanged">,
  workspaceId: string,
  launch: LaunchToolPolicy,
  stored: LaunchToolPolicy | undefined
): Promise<void> {
  if (isDeepStrictEqual(stored, launch)) return;
  try {
    await config.editConfigIfChanged((current) => {
      for (const project of current.projects.values()) {
        const workspace = project.workspaces.find((entry) => entry.id === workspaceId);
        if (workspace == null) continue;
        if (isDeepStrictEqual(workspace.launchToolPolicy, launch)) return CONFIG_UNCHANGED;
        workspace.launchToolPolicy = launch;
        return current;
      }
      return CONFIG_UNCHANGED;
    });
  } catch (error) {
    // Without the record the next automatic send keeps the previous launch's bound, or reads
    // the definition when none was stored: never a reason to fail this send.
    log.warn("Failed to record the turn's launch tool policy", { workspaceId, error });
  }
}
