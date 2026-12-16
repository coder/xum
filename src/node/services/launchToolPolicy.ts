/**
 * The tool policy a turn launched with, kept on the workspace's config entry
 * (WorkspaceConfigSchema.launchToolPolicy). A send that launches a turn records it; every other
 * send of the workspace resolves its agent with at most these tools (resolveAgentForStream's
 * launchesTurn), so an edit to an agent definition during a turn cannot add tools to the turn's
 * automatic sends.
 */
import { isDeepStrictEqual } from "node:util";

import type { ProjectsConfig, Workspace as WorkspaceConfigEntry } from "@/common/types/project";
import type { MuxMessage } from "@/common/types/message";
import { boundToolPolicy, type ToolPolicy } from "@/common/utils/tools/toolPolicy";
import { CONFIG_UNCHANGED, type Config } from "@/node/config";
import { log } from "@/node/services/log";
import { findWorkspaceEntry } from "@/node/services/taskUtils";

export type LaunchToolPolicy = NonNullable<WorkspaceConfigEntry["launchToolPolicy"]>;

/** `{ launchesTurn: true }` exactly when `launches` is true: a row or option never says false. */
export function launchesTurnFields(launches: unknown): { launchesTurn?: true } {
  return launches === true ? { launchesTurn: true } : {};
}

/** Whether a send's internal options mark it as a launch. */
export function launchesTurnOf(internal: { launchesTurn?: boolean } | undefined): boolean {
  return internal?.launchesTurn === true;
}

/**
 * The agent's policy for this send: as the definition reads when the send launches its turn,
 * else limited to the workspace's stored launch policy (none stored: the definition's).
 */
export function launchBoundToolPolicy(
  definitionToolPolicy: ToolPolicy,
  send: { launchesTurn?: boolean; cfg: ProjectsConfig; workspaceId: string }
): ToolPolicy {
  if (send.launchesTurn === true) return definitionToolPolicy;
  const stored = findWorkspaceEntry(send.cfg, send.workspaceId)?.workspace.launchToolPolicy;
  return stored == null
    ? definitionToolPolicy
    : boundToolPolicy(definitionToolPolicy, stored.toolPolicy);
}

/** A send's view of its turn's launch: its user row, the stored launch, and whether it launches. */
export interface TurnLaunch {
  turnUserRow: MuxMessage | undefined;
  stored: LaunchToolPolicy | undefined;
  launchesTurn: boolean;
}

export function readTurnLaunch(
  messages: readonly MuxMessage[],
  turnUserRowId: string | undefined,
  cfg: ProjectsConfig,
  workspaceId: string
): TurnLaunch {
  const turnUserRow = findTurnUserRow(messages, turnUserRowId);
  const stored = findWorkspaceEntry(cfg, workspaceId)?.workspace.launchToolPolicy;
  return { turnUserRow, stored, launchesTurn: sendLaunchesTurn(turnUserRow, stored) };
}

/**
 * Records a launching send's agent policy before its turn streams, so the turn's automatic sends
 * find it. A compaction turn records nothing (its follow-up is the launch's working turn and
 * records its own agent), and neither does an admission-only build, which streams nothing.
 */
export async function recordTurnLaunch(
  config: Pick<Config, "editConfigIfChanged">,
  workspaceId: string,
  launch: TurnLaunch,
  resolved: { agentId: string; toolPolicy: ToolPolicy },
  turn: { compaction: boolean; admissionOnly: boolean | undefined }
): Promise<void> {
  if (!launch.launchesTurn || turn.compaction || turn.admissionOnly === true) return;
  await recordLaunchToolPolicy(
    config,
    workspaceId,
    {
      ...resolved,
      ...(launch.turnUserRow != null ? { turnUserRowId: launch.turnUserRow.id } : {}),
    },
    launch.stored
  );
}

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
