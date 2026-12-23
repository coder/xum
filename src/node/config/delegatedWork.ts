import type { MuxMessageMetadata } from "@/common/types/message";
import type { Workspace } from "@/common/types/project";
import { buildCreatorTree, creatorClaimOf } from "@/common/utils/creatorTree";
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { StreamTurnOrigin } from "@/node/services/turnRequestBuilder";

interface DelegatedWorkConfig {
  projects: ReadonlyMap<string, { workspaces: Workspace[] }>;
}

/** A row that runs another agent's work by its own fields: a sub-agent, or a stamped row. */
function runsDelegatedWorkItself(row: Workspace): boolean {
  return Boolean(row.parentWorkspaceId) || row.createdByDelegatedWork === true;
}

/**
 * Whether a workspace runs another agent's work by its row (ToolConfiguration.delegatedWork): it
 * is a sub-agent, carries createdByDelegatedWork, or one of its creators in the creator tree
 * does. The stamp keeps the answer once a sub-agent's removal or a damaged link cuts the chain.
 */
export function isDelegatedWorkspace(config: DelegatedWorkConfig, workspaceId: string): boolean {
  const rows = [...config.projects.values()].flatMap((project) => project.workspaces);
  const delegated = new Set(rows.filter(runsDelegatedWorkItself).map((row) => row.id));
  const tree = buildCreatorTree(rows);
  for (let id: string | undefined = workspaceId; id != null; id = tree.creatorById.get(id)) {
    if (delegated.has(id)) return true;
  }
  return false;
}

/**
 * The birth stamp of a delegated target, written in the config write that registers it: set when
 * its owner runs delegated work, so the answer no longer depends on the owner's row.
 */
export function delegatedWorkStampOf(
  config: DelegatedWorkConfig,
  ownerWorkspaceId: string
): { createdByDelegatedWork?: true } {
  return isDelegatedWorkspace(config, ownerWorkspaceId) ? { createdByDelegatedWork: true } : {};
}

/**
 * The fields of a delegated registration through Config.addWorkspace (createSharedCheckout's
 * isolation "none" target), with the same birth stamp; none without a delegation.
 */
export function delegatedRegistrationFields<T extends { creatorWorkspaceId: string }>(
  config: DelegatedWorkConfig,
  delegation: T | undefined
): Partial<T> & { createdByDelegatedWork?: true } {
  if (delegation == null) return {};
  return { ...delegation, ...delegatedWorkStampOf(config, delegation.creatorWorkspaceId) };
}

/**
 * The stamp a rewrite of an existing row keeps from it: the row's own, and no key when it has
 * none, so a metadata round trip neither lifts a stamp nor adds one.
 */
export function keptDelegatedWorkStamp(row: Workspace): { createdByDelegatedWork?: true } {
  return row.createdByDelegatedWork === true ? { createdByDelegatedWork: true } : {};
}

/**
 * Removal of `removedId`: when it runs delegated work, every workspace that names it as its
 * creator is stamped createdByDelegatedWork. Removal moves those workspaces up
 * (relinkCreatedWorkspaces), possibly to a creator that runs no delegated work, so without the
 * stamp a turn or wake there could arm a durable watcher. Call it in the removal's own config
 * write, before the row goes. Mutates the rows in place.
 */
export function keepDelegatedWorkOfCreatedWorkspaces(
  config: DelegatedWorkConfig,
  removedId: string
): void {
  if (!isDelegatedWorkspace(config, removedId)) return;
  for (const row of [...config.projects.values()].flatMap((project) => project.workspaces)) {
    if (row.id !== removedId && creatorClaimOf(row) === removedId)
      row.createdByDelegatedWork = true;
  }
}

/**
 * Load and save repair of the stamp. Only a missing key (or one an in-memory write left
 * undefined, which JSON drops) reads as unstamped. It is monotone, so any other value than
 * `true` (a hand edit such as false, null or "yes", or corruption) reads as `true`: a damaged
 * stamp can only refuse a durable watcher, never allow one, and deleting the key is the one way to
 * lift it.
 */
export function normalizeDelegatedWorkStamp(workspace: Workspace): Workspace {
  const stamp: unknown = workspace.createdByDelegatedWork;
  if (stamp === true) return workspace;
  if (stamp === undefined) {
    if (!Object.hasOwn(workspace, "createdByDelegatedWork")) return workspace;
    const { createdByDelegatedWork: _absent, ...rest } = workspace;
    return rest;
  }
  return { ...workspace, createdByDelegatedWork: true };
}

/**
 * The persisted answer to whether the stream that spawned a background process ran delegated
 * work (a registry row, a wake row), read one way: absent stays absent (an older build wrote
 * it, so the reader falls back to the workspace's row), false stays false, and any other value
 * (corruption, a hand edit) reads true. A damaged flag can only refuse, never allow.
 */
export function readDelegatedWorkFlag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  return value !== false;
}

/** The `delegatedWork` key of a record or wake: none when the answer is unknown. */
export function delegatedWorkField(value: boolean | undefined): { delegatedWork?: boolean } {
  return value === undefined ? {} : { delegatedWork: value };
}

/** The `workspaceTurnHandleId` key of a process, signal or wake: none without a handle. */
export function workspaceTurnHandleField(handleId: string | undefined): {
  workspaceTurnHandleId?: string;
} {
  return handleId != null ? { workspaceTurnHandleId: handleId } : {};
}

/**
 * The delegated turn a wake runs for (BackgroundProcess.workspaceTurnHandleId): the handle of
 * the processes that woke it when they all name the same one, else none. A wake row's or a
 * continuation's value is read one way: anything but a non-empty string (a row an older build
 * wrote, a restarted process, corruption) is none, so its turn's jobs join no hold.
 */
export function batchedWorkspaceTurnHandle(
  handleIds: ReadonlyArray<string | undefined>
): string | undefined {
  const [first] = handleIds;
  return handleIds.every((handleId) => handleId === first)
    ? readWorkspaceTurnHandle(first)
    : undefined;
}

function readWorkspaceTurnHandle(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The answer of one wake that batches several processes: delegated when any of them was spawned
 * by delegated work, not delegated only when every one says so, and unknown otherwise (a record
 * from an older build), which falls back to the workspace's row.
 */
export function batchedDelegatedWork(
  flags: ReadonlyArray<boolean | undefined>
): boolean | undefined {
  if (flags.some((flag) => flag === true)) return true;
  return flags.length > 0 && flags.every((flag) => flag === false) ? false : undefined;
}

/**
 * The muxMetadata of a continuation built from a running stream (a mid-stream compaction's
 * follow-up, a context-budget Continue, a turn.stop continuation): the stream's delegated-turn
 * correlation, and when the stream ran a process's wake, that wake's answer, so the
 * continuation runs as the wake did. The wake's own marker is not copied: a row of that type
 * is a delivered wake to every reader of the transcript.
 */
export function streamContinuationMuxMetadata(stream: {
  workspaceTurnMetadata?: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;
  turnOrigin?: StreamTurnOrigin;
}): MuxMessageMetadata | undefined {
  if (stream.turnOrigin?.kind !== "process-wake") return stream.workspaceTurnMetadata;
  return {
    ...(stream.workspaceTurnMetadata ?? { type: "normal" }),
    processWakeContinuation: {
      ...delegatedWorkField(stream.turnOrigin.delegatedWork),
      ...workspaceTurnHandleField(stream.turnOrigin.workspaceTurnHandleId),
    },
  };
}

/**
 * The process wake a send's muxMetadata carries, as its delegatedWork answer: the wake's own
 * marker, or a continuation of one (processWakeContinuation). The answer is read one way
 * (readDelegatedWorkFlag), and a malformed continuation field reads as delegated work.
 * Undefined when the send is no wake.
 */
export function processWakeAnswer(
  muxMetadata: MuxMessageMetadata | undefined
): { delegatedWork?: boolean; workspaceTurnHandleId?: string } | undefined {
  if (muxMetadata?.type === "bash-monitor-wake") {
    return {
      ...delegatedWorkField(readDelegatedWorkFlag(muxMetadata.delegatedWork)),
      ...workspaceTurnHandleField(readWorkspaceTurnHandle(muxMetadata.workspaceTurnHandleId)),
    };
  }
  const continuation: unknown = muxMetadata?.processWakeContinuation;
  if (continuation == null) return undefined;
  if (!isPlainObject(continuation)) return delegatedWorkField(readDelegatedWorkFlag(true));
  return {
    ...delegatedWorkField(readDelegatedWorkFlag(continuation.delegatedWork)),
    ...workspaceTurnHandleField(readWorkspaceTurnHandle(continuation.workspaceTurnHandleId)),
  };
}
