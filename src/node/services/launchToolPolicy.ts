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
import { WorkspaceConfigSchema } from "@/common/schemas/project";
import { applyToolPolicyToNames, type ToolPolicy } from "@/common/utils/tools/toolPolicy";
import { CONFIG_UNCHANGED, type Config } from "@/node/config";
import { log } from "@/node/services/log";
import { findWorkspaceEntry } from "@/node/services/taskUtils";

export type LaunchToolPolicy = NonNullable<WorkspaceConfigEntry["launchToolPolicy"]>;

/** A launch policy that enables no tool: what a stored record that fails to parse bounds to. */
const NO_TOOLS: ToolPolicy = [{ regex_match: ".*", action: "disable" }];

/**
 * The workspace's stored launch. A stored value that fails the schema, or holds a rule whose regex
 * does not compile, reads as a launch whose bound enables no tool: dropping it would let the
 * next automatic send run unbounded. The user's next launch overwrites it.
 */
export function storedLaunchToolPolicy(
  cfg: ProjectsConfig,
  workspaceId: string
): LaunchToolPolicy | undefined {
  const raw: unknown = findWorkspaceEntry(cfg, workspaceId)?.workspace.launchToolPolicy;
  if (raw == null) return undefined;
  const parsed = WorkspaceConfigSchema.shape.launchToolPolicy.safeParse(raw);
  if (parsed.success && parsed.data != null && compiles(parsed.data.toolPolicy)) return parsed.data;
  return { agentId: agentIdOf(raw), toolPolicy: NO_TOOLS };
}

function compiles(policy: ToolPolicy): boolean {
  try {
    // Compiles every rule's regex; an empty name list matches nothing.
    applyToolPolicyToNames([], policy);
    return true;
  } catch {
    return false;
  }
}

function agentIdOf(raw: unknown): string {
  const agentId = (raw as { agentId?: unknown } | null)?.agentId;
  return typeof agentId === "string" ? agentId : "";
}

/**
 * Where launches are kept. The production store is the workspace's config entry (configured
 * below); the in-memory agent loop passes its own (LoopHostServices.launchRecords), so a turn
 * there takes no config file lock.
 */
export interface LaunchRecordStore {
  read(cfg: ProjectsConfig, workspaceId: string): LaunchToolPolicy | undefined;
  write(
    workspaceId: string,
    launch: LaunchToolPolicy,
    stored: LaunchToolPolicy | undefined
  ): Promise<void>;
}

/** The config entry store: reads through storedLaunchToolPolicy, writes through editConfigIfChanged. */
export function configLaunchRecordStore(
  config: Pick<Config, "editConfigIfChanged">
): LaunchRecordStore {
  return {
    read: storedLaunchToolPolicy,
    write: (workspaceId, launch, stored) =>
      recordLaunchToolPolicy(config, workspaceId, launch, stored),
  };
}

/**
 * The bound a send runs within: null when it launches its turn (its tools come from the
 * definition as read now) or when nothing is stored, else the stored launch policy.
 */
export function launchBoundFor(
  store: LaunchRecordStore,
  cfg: ProjectsConfig,
  workspaceId: string,
  launchesTurn: boolean
): ToolPolicy | null {
  if (launchesTurn) return null;
  return store.read(cfg, workspaceId)?.toolPolicy ?? null;
}

/** A send's view of its turn's launch: its user row, the stored launch, and whether it launches. */
export interface TurnLaunch {
  turnUserRow: MuxMessage | undefined;
  stored: LaunchToolPolicy | undefined;
  launchesTurn: boolean;
}

export function readTurnLaunch(
  store: LaunchRecordStore,
  messages: readonly MuxMessage[],
  turnUserRowId: string | undefined,
  cfg: ProjectsConfig,
  workspaceId: string
): TurnLaunch {
  const turnUserRow = findTurnUserRow(messages, turnUserRowId);
  const stored = store.read(cfg, workspaceId);
  return { turnUserRow, stored, launchesTurn: sendLaunchesTurn(turnUserRow, stored) };
}

/**
 * Records a launching send's agent policy before its turn streams, so the turn's automatic sends
 * find it. Called when a prepared request starts, so a request prepared ahead of its start (an
 * on-send rollover) records too. A compaction turn records nothing: its follow-up is the launch's
 * working turn and records its own agent.
 */
export async function recordTurnLaunch(
  store: LaunchRecordStore,
  workspaceId: string,
  launch: TurnLaunch,
  resolved: { agentId: string; toolPolicy: ToolPolicy },
  turn: { compaction: boolean }
): Promise<void> {
  if (!launch.launchesTurn || turn.compaction) return;
  await store.write(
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
 * Whether a send launches its turn: its user row was written as a launch, so its launchId is its
 * own id, and it is not the row the stored policy came from. A copy of a launch row under a new id
 * (a token budget recovery or rollover) keeps its source's launchId, so it is the same launch, and
 * a retry of the stored row is no new launch either. A row with no launchId (any other send, or
 * one written by an older build) never launches. A workspace with no stored policy (its first
 * send, or one from before launch policies were kept) launches.
 */
export function sendLaunchesTurn(
  turnRow: MuxMessage | undefined,
  stored: LaunchToolPolicy | undefined
): boolean {
  if (stored == null) return true;
  const launchId = turnRow?.metadata?.launchId;
  return launchId != null && launchId === turnRow?.id && launchId !== stored.turnUserRowId;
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
