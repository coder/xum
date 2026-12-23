import { shellQuote } from "@/common/utils/shell";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, type Dirent, type Stats } from "node:fs";
import { execFile } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as nodePath from "node:path";
import type {
  Runtime,
  BackgroundHandle,
  BackgroundMonitorProbeResult,
  OutputReadOptions,
} from "@/node/runtime/Runtime";
import {
  spawnProcess,
  localBgWorkspaceDir,
  legacyMigratedBgRecordsRoot,
  spawnRecordsAreHostLocal,
  quotePathForShell,
  BG_META_FILENAME,
  BG_EXIT_CODE_FILENAME,
  BG_PROCESS_GROUP_FILENAME,
  BG_OUTPUT_SUBDIR,
  backgroundOutputLogPath,
} from "./backgroundProcessExecutor";
import { openRecordFile, readRecordFile } from "./backgroundRecordFiles";
import { execBuffered } from "@/node/utils/runtime/helpers";
import { KILL_GROUP_GRACE_MS } from "@/node/runtime/backgroundCommands";
import { Ok, Err, type Result } from "@/common/types/result";
import assert from "@/common/utils/assert";
import { getErrorMessage } from "@/common/utils/errors";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { log } from "./log";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { BASH_MAX_LINE_BYTES, BASH_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { stripAnsiControlChars } from "@/node/utils/ansi";
import { truncateUtf8Prefix } from "@/node/utils/utf8";
import type { BashMonitorFailedOperation } from "@/common/types/message";
import {
  boundBashMonitorRegistryScript,
  type BashMonitorTerminalSummary,
  type DurableWatcherSpec,
} from "./bashMonitorRegistryStore";
import type { BashMonitorExitWake, BashMonitorProcessSnapshot } from "./bashMonitorWakeReconciler";
import { isErrnoWithCode, realpathKeepingBackslash } from "@/node/utils/fs";
import { processGroupGone } from "@/node/utils/processGroup";
import { acquireProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import type { WorkspaceBackgroundProcessBlocker } from "@/common/types/workspace";
import {
  judgeHolder,
  parseProcessIdentity,
  pidGone,
  sharesPidDomain,
  type HolderEvidence,
  type ProcessIdentity,
} from "@/node/utils/concurrency/processLiveness";
import { checkProcessGroup } from "@/node/utils/processGroup";
import type { WorkspaceSessionLocator } from "@/node/config/sessionLocator";
import { delegatedWorkField, workspaceTurnHandleField } from "@/node/config/delegatedWork";

interface SpawnRecordMeta {
  pid: number;
  status: string;
  identity?: ProcessIdentity;
  startTime?: number;
}

const DEFAULT_BACKGROUND_BASH_TAIL_BYTES = 64_000;
const MAX_BACKGROUND_BASH_TAIL_BYTES = 1_000_000;
// Host file lock serializing background spawns per workspace across backends (#4873).
// A regular file inside the workspace records root: record scanners only read directories.
export const SPAWN_NAME_LOCK_FILENAME = ".spawn-name.lock";
// The SIGTERM grace of buildKillGroupCommand, so an orphan's stop waits as a record's does.
const ORPHAN_KILL_GRACE_MS = KILL_GROUP_GRACE_MS;
// `ps -o etime=` has whole seconds, and a record's startTime is taken just after the spawn.
const ORPHAN_START_TOLERANCE_MS = 5_000;
// Held from the name probe until the new record's meta.json is written (one local spawn).
const SPAWN_NAME_LOCK_TIMEOUT_MS = 30_000;
// Candidate names one non-host claim exec tries in order (#5485): a name used in k earlier
// sessions costs ceil((k + 1) / batch) exec round-trips instead of k + 1.
const RUNTIME_SPAWN_NAME_CLAIM_BATCH = 8;
// Empty file whose exclusive create inside a non-host record directory decides the name claim
// (claimRuntimeSpawnDir). Record readers only look for meta.json, exit_code and process_group, so it is inert.
const RUNTIME_SPAWN_CLAIM_MARKER_FILENAME = ".spawn-claim";
// Upper bound on a fail-closed cleanup() (archive, removal) waiting for pending spawns and
// migrations, shared by both of its drains (#5477). Each wait is normally bounded by its own
// steps (the 30 s name lock, 10 s claim execs), but a hung runtime probe or spawnProcess call
// is not; archive and removal must then fail closed and keep the checkout instead of waiting as
// long as that call hangs.
const PENDING_ADMISSION_DRAIN_TIMEOUT_MS = 60_000;
export const SPAWN_REFUSED_WHILE_SEALED_ERROR =
  "This workspace's background processes are being stopped (archive, removal or session cleanup); the process was not started.";
const MONITOR_POLL_INTERVAL_MS_LOCAL = 100;
const MONITOR_POLL_INTERVAL_MS_REMOTE = 1_000;
const MONITOR_MAX_PENDING_LINES = 50;
const MONITOR_MAX_LAST_LINES = 20;
const MONITOR_MAX_PROMPT_LINE_BYTES = Math.min(BASH_MAX_LINE_BYTES, 8_192);
const MONITOR_MAX_INCOMPLETE_MATCH_BYTES = 1_000_000;
const MONITOR_TRUNCATION_MARKER = "… [truncated] …";

function computeTailStartOffset(fileSizeBytes: number, tailBytes: number): number {
  assert(
    Number.isFinite(fileSizeBytes) && fileSizeBytes >= 0,
    `computeTailStartOffset expected fileSizeBytes >= 0 (got ${fileSizeBytes})`
  );
  assert(
    Number.isFinite(tailBytes) && tailBytes > 0,
    `computeTailStartOffset expected tailBytes > 0 (got ${tailBytes})`
  );

  return Math.max(0, fileSizeBytes - tailBytes);
}

function parseSpawnRecordIdentity(record: unknown): Pick<SpawnRecordMeta, "identity"> {
  if (typeof record !== "object" || record === null || !("identity" in record)) return {};
  if (typeof record.identity !== "object" || record.identity === null) {
    return {};
  }
  return { identity: parseProcessIdentity(Object.fromEntries(Object.entries(record.identity))) };
}

function parseSpawnRecordStartTime(record: unknown): Pick<SpawnRecordMeta, "startTime"> {
  if (typeof record !== "object" || record === null || !("startTime" in record)) return {};
  const { startTime } = record;
  return typeof startTime === "number" && Number.isFinite(startTime) ? { startTime } : {};
}

/**
 * Narrow a persisted meta.json spawn record to the fields the crash-orphan probe needs.
 * Records are written by this app but can be truncated by a crash mid-write; anything
 * malformed is treated as absent rather than trusted.
 */
export function parseSpawnRecordMeta(raw: string): SpawnRecordMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return narrowSpawnRecordMeta(parsed);
}

function narrowSpawnRecordMeta(parsed: unknown): SpawnRecordMeta | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  if (!("pid" in parsed) || !("status" in parsed)) return null;
  const { pid, status } = parsed;
  if (typeof pid !== "number" || !Number.isInteger(pid)) return null;
  if (typeof status !== "string") return null;
  return { pid, status, ...parseSpawnRecordStartTime(parsed), ...parseSpawnRecordIdentity(parsed) };
}

/** Extra fields needed to reconstruct the two historical writes, not just to probe a PID. */
function parseMigrationExit(raw: string, id: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const { script, exitCode, exitTime } = parsed;
  if (parsed.id !== id || typeof script !== "string") return null;
  if (typeof exitCode !== "number" || typeof exitTime !== "number") return null;
  return { script, exitCode, exitTime, meta: narrowSpawnRecordMeta(parsed) };
}

/** Only the exact output of the old exit writer can identify a damaged record's process. */
function migrationProcess(exited: string, id: string) {
  const record = parseMigrationExit(exited, id);
  if (record == null) return null;
  const { meta, script, exitCode, exitTime } = record;
  if (meta?.status !== "exited" || meta.pid <= 1 || !meta.identity || meta.startTime == null) {
    return null;
  }
  const { pid, identity, startTime } = meta;
  const common = { id, pid, identity, script, startTime };
  const expected = JSON.stringify({ ...common, status: "exited", exitCode, exitTime }, null, 2);
  return expected === exited ? common : null;
}

/**
 * Older migrations could open meta.json twice with O_TRUNC before either write. The shorter
 * exit record then left the tail of the initial running record. Recover only that exact byte
 * overlap, and only for a liveness probe: never trust damaged metadata for pruning or killing.
 */
function overlappingMigration(raw: string, id: string): HolderEvidence | null {
  // JSON.stringify(..., null, 2) puts only the outer closing brace at column zero.
  const end = raw.indexOf("\n}");
  if (end < 0) return null;
  const exited = raw.slice(0, end + 2);
  const common = migrationProcess(exited, id);
  if (!common) return null;

  // A duplicate display name acquired a numeric suffix in the directory and id only.
  const offset = Buffer.byteLength(exited);
  for (const displayName of new Set([id, id.replace(/ \(\d+\)$/, "")])) {
    const running = JSON.stringify({ ...common, status: "running", displayName }, null, 2);
    const tail = Buffer.from(running).subarray(offset);
    if (tail.length > 0 && tail.toString() === raw.slice(exited.length)) return common;
  }
  return null;
}

/**
 * Host-local name probe for a new spawn or migrated record, called while holding the
 * per-workspace spawn-name lock: a name is free only if its record directory does not exist
 * (or was just pruned, see below). Existing directories are never reused in place, even settled
 * ones (exit marker, non-running status, dead PID). Two backends on one XUM_ROOT (desktop + `xum server`) cannot see each other's
 * in-memory process maps, so a settled record may still be tracked by the other backend, and
 * reusing it would make that backend's output/status reads describe the new command (#4882).
 * A crash orphan's directory is skipped the same way, and a fresh directory never inherits a
 * stale exit marker. Cost: a name used before gets a suffix until its old record is removed,
 * so an existing record that pruneOldSettledRecord() can safely delete frees the name (#4893).
 * Throws when the directory cannot be probed, so callers fail closed instead of looping over
 * candidates.
 */
async function recordDirIsFree(recordDir: string): Promise<boolean> {
  let stat: Stats;
  try {
    stat = await fsPromises.lstat(recordDir);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) return true;
    throw error;
  }
  return stat.isDirectory() && (await pruneOldSettledRecord(recordDir));
}

/**
 * The name lock never reuses a host record directory in place. Bind an observed exit to
 * that directory's lifetime, not just its reusable path or inode. Leave no receipt when
 * the filesystem cannot identify the generation. Hash the path so no command names go
 * into the session's append-only list and a newline in a name cannot add another entry.
 */
async function recordGeneration(recordPath: string): Promise<string | undefined> {
  const stat = await fsPromises.lstat(recordPath, { bigint: true }).catch(() => undefined);
  if (!stat?.isDirectory() || stat.ino <= 0n || stat.birthtimeNs <= 0n) return;
  return createHash("sha256")
    .update(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${nodePath.normalize(recordPath)}`)
    .digest("hex");
}

/** Whether `name` exists in a record directory, as any file type. */
async function recordFileExists(recordPath: string, name: string): Promise<boolean> {
  try {
    await fsPromises.access(nodePath.join(recordPath, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the process group a record's leader started (its ID is the leader's PID) still has a
 * live process, given whether judgeHolder found the leader dead. The ID stays reserved while the
 * group exists, so a dead leader whose PID another process now holds, or whose PID domain retired,
 * proves the group drained.
 */
async function groupRuns(leader: HolderEvidence, leaderDead: boolean): Promise<boolean> {
  if (leaderDead && (!sharesPidDomain(leader) || !pidGone(leader.pid))) return false;
  return (await checkProcessGroup(leader.pid)?.hasLiveProcess()) === true;
}

// A settled record is pruned only once its exit marker is at least this old (#4893).
const SETTLED_RECORD_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Delete a record that blocks a candidate name, but only when no backend can still write to it.
 * Called by recordDirIsFree under the spawn-name lock, so no spawn or migration can claim the
 * name meanwhile, and only for a directory that collides with a candidate (no sweep: records
 * with unique names still accumulate until reboot, as before #4892).
 *
 * Nothing on disk says which backend spawned a record (#4892 rejected an owner field), so:
 * - The exit marker must exist: it is the settlement proof recordRootBlockers trusts. A
 *   SIGKILLed orphan without one keeps blocking its name.
 * - meta.json must read non-running. Every status transition sets the in-memory status before
 *   rewriting meta.json, so the backend that spawned it (if alive) now treats it as settled:
 *   its terminate() returns early and its status refresh skips it, so it never writes into the
 *   directory again. With meta still "running" (exit not observed yet, or a crash), that
 *   backend's later terminate() would stamp exit_code and meta.json onto the reused record.
 * - The marker and meta.json must both be older than SETTLED_RECORD_PRUNE_AGE_MS. That is the
 *   only protection for the other backend's reads: a backend still tracking a record pruned after this age reads
 *   the new command's output past its old offset. Read-only, and only for such old records.
 * Any failure keeps the record (the caller moves on to a suffixed name).
 */
async function pruneOldSettledRecord(recordDir: string): Promise<boolean> {
  try {
    // Regular files only (lstat): never follow a symlink planted in the shared temp records
    // root, and never block on a FIFO while holding the spawn-name lock.
    const metaPath = nodePath.join(recordDir, BG_META_FILENAME);
    if (!(await fsPromises.lstat(metaPath)).isFile()) return false;
    const meta = parseSpawnRecordMeta(await fsPromises.readFile(metaPath, "utf-8"));
    if (meta == null || meta.status === "running") return false;
    // meta.json is rewritten when the owner observes the exit (getProcess, list, monitor), which
    // may be long after the marker was written and just before it reads the output: age both.
    // Stat meta.json AFTER reading it, so a rewrite racing the read shows up as a fresh mtime.
    const metaStat = await fsPromises.lstat(metaPath);
    const marker = await fsPromises.lstat(nodePath.join(recordDir, BG_EXIT_CODE_FILENAME));
    if (!marker.isFile() || !metaStat.isFile()) return false;
    const settledAtMs = Math.max(marker.mtimeMs, metaStat.mtimeMs);
    // Wall clock: settledAtMs is a file mtime (#7282).
    if (nodeClock.nowMs() - settledAtMs < SETTLED_RECORD_PRUNE_AGE_MS) return false;
    await fsPromises.rm(recordDir, { recursive: true });
    return true;
  } catch (error) {
    log.debug(`Keeping background record ${recordDir}: ${getErrorMessage(error)}`);
    return false;
  }
}

import { EventEmitter } from "events";

/**
 * Metadata written to meta.json for bookkeeping
 */
export interface BackgroundProcessMeta {
  id: string;
  pid: number;
  identity?: ProcessIdentity;
  script: string;
  startTime: number;
  status: "running" | "exited" | "killed" | "failed";
  exitCode?: number;
  exitTime?: number;
  displayName?: string;
}

/** What a caller keeps of a spawn to authorize killing its crash orphan (killOrphanRecord). */
export type SpawnedProcess = Pick<BackgroundProcess, "pid" | "identity" | "startTime">;

export interface BackgroundProcessMonitorConfig {
  filter: string;
  /** A durable watcher's filter is an RE2 matcher (see compileWatcherFilter). */
  pattern: RegExp | { test(line: string): boolean };
  exclude: boolean;
  maxEvents?: number;
  cooldownMs: number;
  /**
   * Also wake when the monitored process settles (exit, kill, timeout), not only on matching
   * lines. An armed monitor means "wake me on this condition — and always at settlement,
   * because after that the condition can never occur". Defaults to true when omitted.
   */
  wakeOnExit?: boolean;
  durable?: DurableWatcherSpec;
}

export interface BackgroundProcessMonitorSnapshot {
  filter: string;
  filter_exclude: boolean;
  max_events?: number;
  cooldown_ms: number;
  totalMatches: number;
  droppedLines: number;
  lastLines: string[];
  stopped: boolean;
}

/** Terminal disposition attached to a settlement wake payload. */
export interface MonitorTerminalStatus {
  status: "exited" | "killed" | "failed";
  exitCode?: number;
}

/**
 * Payload for a "monitor:match" event. Despite the name this is a monitor *update*: it carries
 * matched output lines, a process-settlement notice, or both coalesced into one payload (pending
 * matched lines still unflushed when the process settles ride along with the terminal metadata so
 * a single wake turn reports "matched output, then exited").
 */
export interface MonitorMatchPayload {
  processId: string;
  taskId: string;
  workspaceId: string;
  displayName?: string;
  filter: string;
  filterExclude: boolean;
  lines: string[];
  totalMatches: number;
  droppedLines?: number;
  timestamp: number;
  /**
   * File byte offset at the end of the last matched line, carried so the drain can re-check it
   * against the settled shown-frontier at delivery time. The emit-time suppression in
   * emitMonitorMatch is only a point-in-time fast path; drainBashMonitorWakes is authoritative.
   *
   * Present iff the payload carries undelivered matched lines. Settlement payloads whose matched
   * lines were already shown (or that never matched) omit it — `lines` is then empty, and the
   * terminal-only payload must never be offset-suppressed.
   */
  matchedThroughOffset?: number;
  /** Present on settlement payloads: the process reached a terminal status. */
  terminal?: MonitorTerminalStatus;
}

/** Emitted when a spawn arms a monitor; drives the persisted armed-monitor registry. */
export type MonitorWakeDeliveryState =
  | { status: "blocked"; readSettled: Promise<void> }
  | {
      status: "settled";
      shownThroughOffset: number;
      terminalStatusShown: boolean;
      /** Where the next getOutput returns from: one cursor shared by every reader and filter. */
      readCursorOffset: number;
      /** End of the output the monitor has scanned; absent once the monitor is dropped. */
      outputThroughOffset?: number;
    };

interface MonitorRetainedMatchBatch {
  lines: string[];
  totalMatches: number;
  droppedLines: number;
  matchedThroughOffset: number;
}

export interface OutputShownPayload {
  processId: string;
  processStartTime: number;
  shownThroughOffset: number;
  /**
   * True once a model-visible read (task_await / bash_output) has reported the process's
   * terminal status. Filtered reads count too: status/exitCode are never filtered out of tool
   * results, and a zero-output or filtered post-exit read does not advance the shown offset, so
   * queued settlement wakes need this explicit signal to be retracted.
   */
  terminalStatusShown: boolean;
}

export interface MonitorArmedPayload {
  processId: string;
  taskId: string;
  workspaceId: string;
  displayName?: string;
  filter: string;
  filterExclude: boolean;
  script: string;
  createdAt: string;
  /**
   * Set on a bash-only exit wake (see BashMonitorExitWake), whose filter is empty. An exit wake
   * is never armed in the registry: a restart terminates its process, and a Xum termination never
   * wakes.
   */
  exitWake?: BashMonitorExitWake;
  durable?: DurableWatcherSpec;
  /** BackgroundProcess.delegatedWork, which the monitor's wake runs as. */
  delegatedWork?: boolean;
}

/** A background process that wakes its workspace when it exits (see listRunningExitWakeProcesses). */
/**
 * Which of a workspace's exit-wake processes a caller counts: only those a stream of this
 * delegated workspace turn spawned (BackgroundProcess.workspaceTurnHandleId). A root target is
 * also the user's workspace, so its user's own processes are never a delegated turn's.
 */
export interface ExitWakeScope {
  readonly workspaceTurnHandleId: string;
}

export interface RunningExitWakeProcess {
  processId: string;
  /** Process group ID; absent when Xum has none (see BashMonitorExitWake). */
  pid?: number;
  logPath: string;
  startTimeMs: number;
}

/** Matched output that must survive failed monitor retirement. */
export interface MonitorFailedMatchPayload {
  lines: string[];
  totalMatches: number;
  droppedLines: number;
  matchedThroughOffset?: number;
}

export interface MonitorStoppedPayload {
  processId: string;
  /** Explicit cancellation discards pending matches; failed retirement needs a durable lost wake. */
  reason?: "completed" | "canceled" | "failed";
  failureMessage?: string;
  failedOperations?: BashMonitorFailedOperation[];
  armMetadata?: MonitorArmedPayload;
  failedMatch?: MonitorFailedMatchPayload;
  terminal?: BashMonitorTerminalSummary;
}

// One or two misses can be transient; three means that capability cannot serve the monitor.
const MAX_CONSECUTIVE_MONITOR_PROBE_FAILURES = 3;

interface MonitorProbeFailureState {
  consecutiveFailures: number;
  message: string;
}

class MonitorPollingFailure extends Error {
  constructor(
    message: string,
    readonly failedOperations: readonly BashMonitorFailedOperation[]
  ) {
    super(message);
    this.name = "MonitorPollingFailure";
  }
}

export interface BackgroundProcessMonitorState extends BackgroundProcessMonitorConfig {
  armMetadata: MonitorArmedPayload;
  /** Resolved settlement-wake policy (config default: true). */
  wakeOnExit: boolean;
  matchesCount: number;
  pendingLines: string[];
  droppedLines: number;
  totalDroppedLines: number;
  lastLines: string[];
  /** Cancels the pending cooldown flush (HostClock.setTimer). */
  flushTimer?: () => void;
  lastReadOffset: number;
  /**
   * File byte offset at the end of the last complete line that produced a match. Unlike
   * lastReadOffset (the raw scan cursor, which can sit past the match on later/unmatched output),
   * this marks where the matched output actually ends. emitMonitorMatch compares it against the
   * agent's shown-read offset to suppress wakes for output already delivered inline.
   */
  matchedThroughOffset: number;
  retainedMatches: MonitorRetainedMatchBatch[];
  settlementDisposition?: BashMonitorTerminalSummary;
  pollIntervalMs: number;
  incompleteLineBuffer: string;
  stopped: boolean;
  probeFailures: Partial<Record<BashMonitorFailedOperation, MonitorProbeFailureState>>;
  /**
   * Settlement claim latch. Set synchronously (single-threaded event loop makes the plain flag
   * race-safe) by claimMonitorSettlement; once held, normal flush/stop triggers are suspended
   * (accumulation-only mode) and the reservation owner performs the ONLY final combined emit and
   * "completed" retirement. Explicit cancellation still wins: stopMonitor(canceled) sets
   * `stopped`, which the settlement helper re-checks after every await.
   */
  settled: boolean;
  /**
   * A host-local spawn's record, which its detached wrapper writes: the wrapper's process group
   * and the exit_code file it writes before it exits. The listing reads both (pendingExitWake).
   * An SSH or devcontainer PID names no host group, and a command moved from the foreground has
   * its exit recorded by the exec itself, whatever ended it.
   */
  hostSpawnRecord?: { readonly processGroup: number; readonly exitCodePath: string };
}

/** Exclusive right to emit the single combined settlement wake for one monitor. */
interface MonitorSettlementReservation {
  proc: BackgroundProcess;
  monitor: BackgroundProcessMonitorState;
}

/** False for an exit wake: it scans no output, so its filter and pattern are never consulted. */
function watchesOutput(monitor: BackgroundProcessMonitorState): boolean {
  return monitor.armMetadata.exitWake == null;
}

/**
 * The exit wake of a process that can still wake its owner: it runs until Xum records its exit,
 * and after that the settlement that records whether its exit wakes is still in flight (the
 * monitor stops once it lands). None once canceled or settled.
 */
function pendingExitWake(proc: BackgroundProcess): BashMonitorExitWake | undefined {
  const monitor = proc.monitor;
  if (monitor == null || monitor.stopped) return undefined;
  const record = monitor.hostSpawnRecord;
  if (proc.status === "running" && record != null && wrapperDiedWithGroup(record)) return undefined;
  return monitor.armMetadata.exitWake;
}

/**
 * Whether a SIGKILL of a spawn's whole group also killed the wrapper that writes its exit, so
 * its record reads running for good. The wrapper writes exit_code before it exits, and it is in
 * its group, so a drained group left that file if the wrapper exited on its own. The group is read
 * first: a wrapper that writes and exits between the two reads is then seen to have written.
 */
function wrapperDiedWithGroup(
  record: NonNullable<BackgroundProcessMonitorState["hostSpawnRecord"]>
) {
  return processGroupGone(record.processGroup) && !existsSync(record.exitCodePath);
}

/** The line config of an exit wake; nothing reads it (see watchesOutput). */
const EXIT_WAKE_MONITOR_CONFIG: BackgroundProcessMonitorConfig = {
  filter: "",
  pattern: /(?!)/,
  exclude: false,
  cooldownMs: 0,
};

/**
 * Whether a settlement is an exit of the process's own, the only one an exit wake reports. A
 * negative code is Xum's abort or timeout of a migrated command, "killed" is a Xum terminate, and
 * the handle holds the signal evidence. No code range stands in for that evidence: a script can
 * exit 200 on its own, and ssh exits 255 for an ordinary failure. A missed wake leaves the model
 * waiting forever, so only evidence of a signal withholds one.
 */
async function exitedOnItsOwn(
  terminal: MonitorTerminalStatus,
  handle: BackgroundHandle
): Promise<boolean> {
  return (
    terminal.status === "exited" &&
    terminal.exitCode != null &&
    terminal.exitCode >= 0 &&
    !(await handle.exitedBySignal())
  );
}

/**
 * Represents a background process with file-based output.
 * All per-process state is consolidated here so cleanup is automatic when
 * the process is removed from the processes map.
 */
export interface BackgroundProcess {
  id: string; // Process ID (display_name from the bash tool call)
  pid: number; // OS process ID
  identity?: ProcessIdentity;
  workspaceId: string; // Owning workspace
  outputDir: string; // Directory containing stdout.log, stderr.log, meta.json
  recordGeneration?: string;
  script: string; // Original command
  startTime: number; // Timestamp when started
  exitCode?: number; // Undefined if still running
  exitTime?: number; // Timestamp when exited (undefined if running)
  status: "running" | "exited" | "killed" | "failed";
  handle: BackgroundHandle; // For process interaction
  displayName?: string; // Human-readable name (e.g., "Dev Server")
  /** True if this process is being waited on (foreground mode) */
  isForeground: boolean;
  /**
   * Whether the stream that spawned it ran delegated work (ToolConfiguration.delegatedWork); its
   * wakes run as that stream did. Absent when the caller did not say: its wakes then run as the
   * workspace's row says.
   */
  delegatedWork?: boolean;
  /**
   * The delegated workspace turn whose stream spawned it (ToolConfiguration.workspaceTurnHandleId).
   * In memory only, like the rest of this record: only a live hold of that turn reads it.
   */
  workspaceTurnHandleId?: string;
  /** Its monitor reached max_events: a durable watcher ends once the last match's wake is accepted. */
  eventLimitReached?: true;
  /** Tracks read position for incremental output retrieval */
  outputBytesRead: number;
  /**
   * File byte offset through the end of the last complete line an *unfiltered* getOutput call
   * (task_await / bash_output) has delivered to the agent. Unlike outputBytesRead, this never
   * advances for filtered reads (which may drop matched lines) or for buffered trailing fragments,
   * so it is the faithful "agent has been shown this" signal the monitor consults. Both this and
   * the monitor's matchedThroughOffset are absolute file offsets, so suppression is race-free.
   */
  shownThroughOffset: number;
  /**
   * True once a model-visible getOutput caller (task_await / bash_output) has been returned a
   * terminal status for this process. shownThroughOffset alone cannot express this: a zero-output
   * process has EOF = 0 = shownThroughOffset, and filtered reads never advance the offset, yet
   * both still report status/exitCode. Consulted when suppressing settlement wakes.
   */
  terminalStatusShownToAgent: boolean;
  /**
   * Resolves when the current read that must block same-process monitor delivery settles. This
   * includes unfiltered reads, which may advance shownThroughOffset, and filtered task_await reads,
   * which a monitor wake must not interrupt. Filtered reads from other callers remain untracked so
   * they cannot delay wake delivery for output they will never mark as shown.
   */
  monitorWakeBlockingReadSettled?: Promise<void>;
  /** Mutex to serialize getOutput() calls (prevents race condition when
   * parallel tool calls read from same offset before position is updated) */
  outputLock: AsyncMutex;
  /** Tracks how many times getOutput() has been called (for polling detection) */
  getOutputCallCount: number;
  /**
   * Output already consumed from output.log that no read has returned yet: the incomplete
   * trailing line, plus every line after a capped (or interrupted) read's cut.
   */
  incompleteLineBuffer: string;
  /**
   * Set when incompleteLineBuffer starts with the tail of a line a read split: a kept line over
   * BASH_MAX_TOTAL_BYTES, or a line that ran past the read window (see takeLinePastWindow). The
   * next read keeps ("kept") or drops ("dropped") that tail without testing the filter: the tail
   * alone can match differently from its whole line.
   */
  unreadLineDecision?: SplitLineDecision;
  /** The filter (see filterKey) unreadLineDecision was made under; another filter clears it. */
  unreadLineFilter?: string;
  /** True when the last getOutput read was capped: the next read is paging, not polling. */
  lastReadCapped?: boolean;
  /** Optional write-time monitor that wakes the agent on matching output lines. */
  monitor?: BackgroundProcessMonitorState;
}

/**
 * Represents a foreground process that can be sent to background.
 * These are processes started via runtime.exec() (not nohup) that we track
 * so users can click "Background" to stop waiting for them.
 */
export interface ForegroundProcess {
  /** Workspace ID */
  workspaceId: string;
  /** Tool call ID that started this process (for UI to match) */
  toolCallId: string;
  /** Script being executed */
  script: string;
  /** Display name for the process (used as ID if sent to background) */
  displayName: string;
  /** Callback to invoke when user requests backgrounding */
  onBackground: () => void;
  /** Current accumulated output (for saving to files on background) */
  output: string[];
}

/**
 * Manages bash processes for workspaces.
 *
 * ALL bash commands are spawned through this manager with background-style
 * infrastructure (nohup, file output, exit code trap). This enables:
 * - Uniform code path for all bash commands
 * - Crash resilience (output always persisted to files)
 * - Seamless fg→bg transition via sendToBackground()
 *
 * Supports incremental output retrieval via getOutput().
 */
/**
 * Event types emitted by BackgroundProcessManager.
 * The 'change' event is emitted whenever the state changes for a workspace.
 */
export interface BackgroundProcessManagerEvents {
  change: [workspaceId: string];
  "output:shown": [workspaceId: string, payload: OutputShownPayload];
  "monitor:match": [workspaceId: string, payload: MonitorMatchPayload];
  "monitor:armed": [workspaceId: string, payload: MonitorArmedPayload];
  "monitor:progress": [arm: MonitorArmedPayload, matches: number, pendingOffset?: number];
  "monitor:stopped": [workspaceId: string, payload: MonitorStoppedPayload];
}

/** The filter decision a split line's unread tail inherits from the part already read. */
type SplitLineDecision = "kept" | "dropped";

interface BackgroundOutputPage {
  /** What this read returns (lines joined by "\n"). */
  output: string;
  /** How many lines `output` holds (an empty line counts). */
  shownLines: number;
  /** Raw output this read leaves for the next one; it starts at the first line not returned. */
  unread: string;
  /**
   * True when the read stopped at the cap with complete lines still unread. A read whose window
   * ends inside output.log is capped whatever this says.
   */
  capped?: boolean;
  /** Set when `unread` starts with the tail of a line split by this read or an earlier one. */
  unreadLineDecision: SplitLineDecision | undefined;
  /** True when this read decided a line longer than the window on its head. */
  decidedOnHead?: boolean;
}

/**
 * Cut one getOutput read to foreground bash's byte cap (BASH_MAX_TOTAL_BYTES), so the tool
 * result has the same bound in-turn and on replay. Nothing is dropped: the raw rest stays unread
 * for the next read. No line cap: the byte cap already bounds the context cost, and a line cap
 * would multiply the reads for logs of short lines. A single line over the byte cap returns
 * its head and leaves its tail as the first unread line; `decision` tells the next read to
 * keep (or drop) that tail whatever the filter says, because its whole line was kept (dropped).
 *
 * `raw` ends at the read cursor; `reachedEnd` is false when output.log goes on past it. The last
 * element of the split is an incomplete fragment (or "" after a trailing newline), which stays
 * unread, except on exit at the end of the file: then it is the last line, unless it is that "".
 * Blank lines are returned whenever the read happens.
 */
function takeBackgroundOutputPage(
  raw: string,
  exited: boolean,
  reachedEnd: boolean,
  decision: SplitLineDecision | undefined,
  keepLine: (line: string) => boolean
): BackgroundOutputPage {
  if (!reachedEnd && !raw.includes("\n")) return takeLinePastWindow(raw, decision, keepLine);
  const lines = raw.split("\n");
  const last = lines.pop() ?? "";
  const complete = exited && reachedEnd;
  if (complete && last !== "") lines.push(last);
  const lineCount = lines.length;
  const { shown, rest, splitLine } = takeLinesWithinByteCap(
    lines,
    pageLineFilter(decision, keepLine)
  );
  const capped = rest.length > 0;
  const unreadLineDecision = nextLineDecision(splitLine, rest.length === lineCount, decision);
  if (!complete) rest.push(last);
  return {
    output: shown.join("\n"),
    shownLines: shown.length,
    unread: rest.join("\n"),
    capped,
    unreadLineDecision,
  };
}

/**
 * The decision the first unread line inherits: "kept" after splitting a kept line; the current
 * one when the page took no line (the split line is still the first unread line); else none.
 */
function nextLineDecision(
  splitLine: true | undefined,
  tookNoLine: boolean,
  decision: SplitLineDecision | undefined
): SplitLineDecision | undefined {
  if (splitLine) return "kept";
  return tookNoLine ? decision : undefined;
}

/**
 * A read window that ends inside its only line (a line longer than the window, see
 * MAX_RETAINED_UNREAD_BYTES): decide that line on its head now, so each read makes progress and
 * memory stays bounded. A kept line returns its head; the rest of the line inherits the decision.
 */
function takeLinePastWindow(
  line: string,
  decision: SplitLineDecision | undefined,
  keepLine: (line: string) => boolean
): BackgroundOutputPage {
  const kept = decision != null ? decision === "kept" : keepLine(line);
  const head = kept ? truncateUtf8Prefix(line, BASH_MAX_TOTAL_BYTES) : line;
  return {
    output: kept ? head : "",
    shownLines: kept ? 1 : 0,
    unread: line.slice(head.length),
    unreadLineDecision: kept ? "kept" : "dropped",
    decidedOnHead: decision == null,
  };
}

/** Which lines a page keeps: the tail of a split line as decided, then the filter's picks. */
function pageLineFilter(
  decision: SplitLineDecision | undefined,
  keepLine: (line: string) => boolean
): (line: string, index: number) => boolean {
  return (line, index) => {
    if (index === 0 && decision != null) return decision === "kept";
    return keepLine(line);
  };
}

/**
 * Leading kept lines whose "\n"-joined size fits BASH_MAX_TOTAL_BYTES, and every line after
 * them. When the first kept line alone is over the cap, its head is shown and its tail becomes
 * the first remaining line, so each read makes progress.
 */
function takeLinesWithinByteCap(
  lines: string[],
  keepLine: (line: string, index: number) => boolean
): { shown: string[]; rest: string[]; splitLine?: true } {
  const shown: string[] = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!keepLine(line, index)) continue;
    const lineBytes = Buffer.byteLength(line, "utf8") + (shown.length > 0 ? 1 : 0);
    if (bytes + lineBytes <= BASH_MAX_TOTAL_BYTES) {
      shown.push(line);
      bytes += lineBytes;
      continue;
    }
    if (shown.length > 0) return { shown, rest: lines.slice(index) };
    const head = truncateUtf8Prefix(line, BASH_MAX_TOTAL_BYTES);
    const tail = [line.slice(head.length), ...lines.slice(index + 1)];
    return { shown: [head], rest: tail, splitLine: true };
  }
  return { shown, rest: [] };
}

/** Identifies a read's filter mode, so a split line's decision is reused only under it. */
function filterKey(filter: string | undefined, filterExclude: boolean | undefined): string {
  if (filter == null) return "";
  return `${filterExclude === true ? "exclude" : "match"}:${filter}`;
}

/**
 * The filter arguments of the next-read call. The exact call, filter mode included: a read
 * without filter_exclude would keep the lines this read dropped and drop the ones it kept.
 */
function formatFilterArgs(filter: string | undefined, filterExclude: boolean | undefined): string {
  if (filter == null) return "";
  return `, filter: ${JSON.stringify(filter)}${filterExclude === true ? ", filter_exclude: true" : ""}`;
}

/** Tells the model how to read what a capped getOutput read left unread. */
function formatCappedReadNote(
  processId: string,
  unreadBytes: number,
  continuesLine: boolean,
  toolName: string,
  filter: string | undefined,
  filterExclude: boolean | undefined
): string {
  const filterArgs = formatFilterArgs(filter, filterExclude);
  const call =
    toolName === "job_await"
      ? `xum tool job_await --json ${shellQuote(JSON.stringify({ job_ids: [`bash:${processId}`], timeout_secs: 0, filter, filter_exclude: filterExclude }))}`
      : toolName === "task_await"
        ? `task_await(task_ids: ["bash:${processId}"], timeout_secs: 0${filterArgs})`
        : `${toolName}(process_id: "${processId}", timeout_secs: 0${filterArgs})`;
  // Says how the parts join, so line-oriented output (JSONL) can be rebuilt exactly.
  const join = continuesLine ? "continues the current line" : "starts a new line";
  return (
    `Output capped at ${BASH_MAX_TOTAL_BYTES} bytes per read; ` +
    `${unreadBytes} more bytes are unread. Read the next part with ${call}. The next part ${join}.`
  );
}

/**
 * The read window: getOutput holds at most this many bytes of output in memory between reads
 * (plus the few bytes that finish a UTF-8 character). An unfiltered read loads at most one page
 * (BASH_MAX_TOTAL_BYTES), and only as much as the window has room for. A filtered read scans in
 * larger chunks and drops the lines its filter rejects at once (see scanFilteredOutput). The
 * cursor never moves back, so paging through a log reads each byte once (a filtered chunk whose
 * kept lines overflow the window is read again in a smaller read). The bound counts raw bytes
 * from output.log: their decoded text never has more UTF-16 code units than that.
 */
const MAX_RETAINED_UNREAD_BYTES = 4 * BASH_MAX_TOTAL_BYTES;

/**
 * Largest chunk a filtered scan loads per handle read. Each remote read costs exec round trips,
 * so a sparse filter over a large remote log needs big chunks to finish in one call. The chunk
 * doubles from one page, so a dense region overflows (and rereads) at most about what it read.
 */
const FILTERED_SCAN_CHUNK_BYTES = 1024 * 1024;

/** Said when a filtered read decided a line longer than the window on its head. */
const DECIDED_ON_HEAD_NOTE = `A line over ${MAX_RETAINED_UNREAD_BYTES} bytes was filtered on its first ${MAX_RETAINED_UNREAD_BYTES} bytes.`;

const OUTPUT_POLL_INTERVAL_MS = 100;

function sleepMs(clock: HostClock, ms: number): Promise<void> {
  return new Promise((resolve) => clock.setTimer(resolve, ms));
}

/** Seconds since `pid` started, from `ps -o etime=` ([[dd-]hh:]mm:ss); null when unreadable. */
function processElapsedSecs(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "etime=", "-p", String(pid)], { timeout: 5_000 }, (error, stdout) => {
      const match =
        error == null ? /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(stdout.trim()) : null;
      if (match == null) {
        resolve(null);
        return;
      }
      const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
      resolve(((days * 24 + hours) * 60 + minutes) * 60 + seconds);
    });
  });
}

/**
 * True when the record's pid is still the process it recorded. A Linux birth was already
 * compared by judgeHolder; without one (macOS), the pid's own start time must match the
 * record's, or a pid reused by an unrelated process would be signaled.
 */
async function recordStillNamesItsProcess(meta: SpawnRecordMeta): Promise<boolean> {
  if (meta.identity?.birth != null) return true;
  if (meta.startTime == null) return false;
  const elapsedSecs = await processElapsedSecs(meta.pid);
  if (elapsedSecs == null) return false;
  const startedAt = nodeClock.nowMs() - elapsedSecs * 1000;
  return Math.abs(startedAt - meta.startTime) <= ORPHAN_START_TOLERANCE_MS;
}

function pendingMatchOffset(
  monitor: BackgroundProcessMonitorState,
  shownThroughOffset: number
): number | undefined {
  const lastMatch = monitor.retainedMatches[monitor.retainedMatches.length - 1];
  // An inline read can suppress the cooldown flush. Keep its offset visible for consumption
  // until retirement, even if persisting the read failed and there is no retained batch.
  const shownMatch =
    monitor.armMetadata.durable != null &&
    monitor.matchedThroughOffset > 0 &&
    shownThroughOffset >= monitor.matchedThroughOffset;
  return shownMatch ? monitor.matchedThroughOffset : lastMatch?.matchedThroughOffset;
}

function reachedMaxEvents(
  monitor: Pick<BackgroundProcessMonitorState, "maxEvents" | "matchesCount">
): boolean {
  return monitor.maxEvents !== undefined && monitor.matchesCount >= monitor.maxEvents;
}

/** "gone" only on ESRCH: EPERM and other errors leave the group possibly alive. */
function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): "sent" | "gone" | "denied" {
  try {
    process.kill(-pid, signal);
    return "sent";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ESRCH" ? "gone" : "denied";
  }
}

/**
 * SIGTERM, then SIGKILL after the grace, like buildKillGroupCommand. The wrapper runs under
 * `set -m`, so the PID is also the process group. "settled" when the group was already gone,
 * "unknown" when a signal was refused.
 */
async function killProcessGroupWithGrace(
  pid: number,
  clock: HostClock
): Promise<"killed" | "settled" | "unknown"> {
  const term = signalProcessGroup(pid, "SIGTERM");
  if (term !== "sent") return term === "gone" ? "settled" : "unknown";
  for (let waitedMs = 0; waitedMs < ORPHAN_KILL_GRACE_MS; waitedMs += 100) {
    await sleepMs(clock, 100);
    const probe = signalProcessGroup(pid, 0);
    if (probe === "gone") return "killed";
    if (probe === "denied") return "unknown";
  }
  return signalProcessGroup(pid, "SIGKILL") === "denied" ? "unknown" : "killed";
}

/** What getOutput's read collected: see readOutputWindow. */
interface OutputWindow {
  /** Output read but not returned yet; it ends at the cursor. */
  pending: string;
  decision: SplitLineDecision | undefined;
  /** False when output.log goes on past the cursor. */
  reachedEnd: boolean;
  /** The size of output.log at the last read. */
  fileSize: number;
  status: BackgroundProcess["status"];
  /** True once this call's window held a complete line. */
  sawCompleteLine: boolean;
  /** True once this call decided a line longer than the window on its head. */
  decidedOnHead: boolean;
}

interface OutputWaitOptions {
  keepLine: (line: string) => boolean;
  filtered: boolean;
  filterExclude: boolean;
  timeoutMs: number;
  abortSignal: AbortSignal | undefined;
  hasQueuedMessages: ((dispatchMode?: "tool-end" | "turn-end") => boolean) | undefined;
}

/** Read the next bytes of output.log into the window. Returns false when there were none. */
async function readIntoWindow(proc: BackgroundProcess, window: OutputWindow): Promise<boolean> {
  const offset = proc.outputBytesRead;
  const result = await proc.handle.readOutput(
    offset,
    outputReadBytes(window.pending),
    finalReadOptions(window)
  );
  assert(result.newOffset >= offset, "BackgroundHandle.readOutput moved the cursor back");
  // The cursor only moves forward: every byte read stays in `pending` until a page takes it.
  window.pending += result.content;
  proc.outputBytesRead = result.newOffset;
  const advanced = result.newOffset > offset;
  // A read that returned nothing counts as the end, so a file that shrank under the read (or a
  // probe that came back empty) cannot spin the wait loop or decide on a line it never read.
  window.reachedEnd = !advanced || result.newOffset >= result.fileSize;
  window.fileSize = result.fileSize;
  // A remainder of a character's size is a character held back (the process is writing it) or
  // a short tail: read again, so a held character reads as the end instead of a capped page.
  if (!window.reachedEnd && result.fileSize - result.newOffset <= MAX_HELD_BACK_BYTES) {
    await readIntoWindow(proc, window);
  }
  return advanced;
}

/** Most bytes a bounded read holds back: an incomplete UTF-8 character's first 3 bytes. */
const MAX_HELD_BACK_BYTES = 3;

/**
 * A bounded read holds back a character the process may still be writing (see
 * BackgroundHandle.readOutput). Once the process has ended, no write can complete it, so reads
 * take it, and the drain after exit reaches the end of the file.
 */
function finalReadOptions(window: OutputWindow): OutputReadOptions {
  return { final: window.status !== "running" };
}

/** The window ends inside a line and has room: read on before deciding on that line. */
function lineRunsOnInWindow(window: OutputWindow): boolean {
  return (
    !window.reachedEnd &&
    !window.pending.includes("\n") &&
    Buffer.byteLength(window.pending, "utf8") < MAX_RETAINED_UNREAD_BYTES
  );
}

/** UTF-8 size of the complete lines in `pending` (everything up to its last "\n"). */
function completeLineBytes(pending: string): number {
  return Buffer.byteLength(pending.slice(0, pending.lastIndexOf("\n") + 1), "utf8");
}

/** A full page of complete lines, or a full window: a filtered read stops reading there. */
function windowIsFull(pending: string): boolean {
  return (
    completeLineBytes(pending) >= BASH_MAX_TOTAL_BYTES ||
    Buffer.byteLength(pending, "utf8") >= MAX_RETAINED_UNREAD_BYTES
  );
}

/**
 * Whether getOutput's wait can stop. Unfiltered: a complete line, or a full window. Filtered (the
 * scan already dropped the rejected lines): a full window, or the page it gives. filter_exclude
 * waits for a line that is not blank (or a kept split line's tail); the blank lines stay in the
 * window and are returned with it. filter waits for a matching line or, as before reads were
 * bounded, for any complete line.
 */
function windowHasOutputToReturn(window: OutputWindow, options: OutputWaitOptions): boolean {
  if (!options.filtered) return !window.reachedEnd || window.pending.includes("\n");
  if (windowIsFull(window.pending)) return true;
  const page = takeBackgroundOutputPage(
    window.pending,
    window.status !== "running",
    window.reachedEnd,
    window.decision,
    options.keepLine
  );
  if (!options.filterExclude) return page.shownLines > 0 || window.sawCompleteLine;
  return page.output.trim().length > 0 || (window.decision === "kept" && page.shownLines > 0);
}

/** What a filtered scan keeps of `raw`: see dropRejectedLines. */
interface FilteredOutput {
  pending: string;
  decision: SplitLineDecision | undefined;
  sawCompleteLine: boolean;
  decidedOnHead: boolean;
}

/**
 * Drop the complete lines of `raw` the page would not return, keeping the rest (and the trailing
 * fragment) for it. A line longer than the window is decided on its head, whether a chunk holds
 * all of it (onWindowHead) or the window ends inside it (takeLinePastWindow): dropped, its tail is
 * dropped too; kept, the page returns it in pieces.
 */
function dropRejectedLines(
  raw: string,
  exited: boolean,
  reachedEnd: boolean,
  decision: SplitLineDecision | undefined,
  keepLine: (line: string) => boolean
): FilteredOutput {
  const complete = exited && reachedEnd;
  if (!complete && !raw.includes("\n")) return decideFragment(raw, reachedEnd, decision, keepLine);
  const lines = raw.split("\n");
  const last = lines.pop() ?? "";
  // On exit at the end of the file the last element is a line too, unless it is the "" after a
  // final newline; "" then stands in as the fragment.
  if (complete && last !== "") lines.push(last);
  const fragment = complete ? "" : last;
  const headFilter = onWindowHead(keepLine);
  const kept = lines.filter(pageLineFilter(decision, headFilter.keepLine));
  return {
    pending: [...kept, fragment].join("\n"),
    // A kept split line stays the first line; any other decision belonged to a dropped line.
    decision: decision === "kept" ? "kept" : undefined,
    sawCompleteLine: true,
    decidedOnHead: headFilter.decidedOnHead(),
  };
}

/** `keepLine` on at most a window's worth of each line, noting when a line was longer. */
function onWindowHead(keepLine: (line: string) => boolean): {
  keepLine: (line: string) => boolean;
  decidedOnHead: () => boolean;
} {
  let decidedOnHead = false;
  return {
    keepLine: (line) => {
      if (Buffer.byteLength(line, "utf8") <= MAX_RETAINED_UNREAD_BYTES) return keepLine(line);
      decidedOnHead = true;
      return keepLine(truncateUtf8Prefix(line, MAX_RETAINED_UNREAD_BYTES));
    },
    decidedOnHead: () => decidedOnHead,
  };
}

/** `raw` has no complete line: keep it, unless it fills the window (see dropRejectedLines). */
function decideFragment(
  raw: string,
  reachedEnd: boolean,
  decision: SplitLineDecision | undefined,
  keepLine: (line: string) => boolean
): FilteredOutput {
  const undecided = { pending: raw, decision, sawCompleteLine: false, decidedOnHead: false };
  if (reachedEnd || Buffer.byteLength(raw, "utf8") < MAX_RETAINED_UNREAD_BYTES) return undecided;
  const page = takeLinePastWindow(raw, decision, keepLine);
  const decidedOnHead = page.decidedOnHead === true;
  if (page.unreadLineDecision === "kept") return { ...undecided, decidedOnHead };
  return { pending: "", decision: "dropped", sawCompleteLine: false, decidedOnHead };
}

/**
 * A filtered getOutput read: scan output.log from the cursor up to the file size the first read
 * saw (output that arrives meanwhile waits for the next call), or until the window is full. Each
 * handle read loads a chunk that doubles up to FILTERED_SCAN_CHUNK_BYTES, and the rejected lines
 * are dropped at once, so memory stays within the window. A chunk whose kept lines overflow the
 * window is read again with only the room the window has. Returns false when interrupted.
 */
async function scanFilteredOutput(
  proc: BackgroundProcess,
  window: OutputWindow,
  keepLine: (line: string) => boolean,
  isInterrupted: () => boolean
): Promise<boolean> {
  let chunkBytes = BASH_MAX_TOTAL_BYTES;
  let targetOffset = Infinity;
  while (true) {
    const offset = proc.outputBytesRead;
    const room = Math.max(1, MAX_RETAINED_UNREAD_BYTES - Buffer.byteLength(window.pending, "utf8"));
    // Never past the file size the first read saw (plus the bytes that finish a character).
    const readBytes = Math.max(1, Math.min(chunkBytes, targetOffset - offset));
    const result = await proc.handle.readOutput(offset, readBytes, finalReadOptions(window));
    assert(result.newOffset >= offset, "BackgroundHandle.readOutput moved the cursor back");
    targetOffset = Math.min(targetOffset, result.fileSize);
    const advanced = result.newOffset > offset;
    const reachedEnd = !advanced || result.newOffset >= result.fileSize;
    const kept = dropRejectedLines(
      window.pending + result.content,
      window.status !== "running",
      reachedEnd,
      window.decision,
      keepLine
    );
    if (readBytes > room && Buffer.byteLength(kept.pending, "utf8") > MAX_RETAINED_UNREAD_BYTES) {
      chunkBytes = room;
      continue;
    }
    proc.outputBytesRead = result.newOffset;
    commitScannedChunk(window, kept, reachedEnd, result.fileSize);
    if (reachedEnd || scanReachedStop(window, result.newOffset, targetOffset)) return true;
    if (isInterrupted()) return false;
    chunkBytes = Math.min(chunkBytes * 2, FILTERED_SCAN_CHUNK_BYTES);
  }
}

/**
 * The interrupted return shows nothing, so keep what this call read for the next one; otherwise
 * the next getOutput() would resume past it and silently drop it. This matters now that
 * task_await aborts a still-pending bash read once min_completed is satisfied. (A filtered scan
 * has already dropped the lines its filter rejected, as a completed filtered read does.)
 */
function keepInterruptedWindow(proc: BackgroundProcess, window: OutputWindow): null {
  proc.incompleteLineBuffer = window.pending;
  proc.unreadLineDecision = window.decision;
  return null;
}

/** Add DECIDED_ON_HEAD_NOTE when a filtered read decided a line on its head (window or page). */
function appendDecidedOnHeadNote(
  note: string | undefined,
  filtered: boolean,
  sources: Array<{ decidedOnHead?: boolean }>
): string | undefined {
  if (!filtered || !sources.some((source) => source.decidedOnHead === true)) return note;
  return note == null ? DECIDED_ON_HEAD_NOTE : `${note} ${DECIDED_ON_HEAD_NOTE}`;
}

/** A filtered scan stops at the file size its first read saw, or with a full window. */
function scanReachedStop(window: OutputWindow, offset: number, targetOffset: number): boolean {
  return offset >= targetOffset || windowIsFull(window.pending);
}

/** Take a scanned chunk's kept output into the window (see scanFilteredOutput). */
function commitScannedChunk(
  window: OutputWindow,
  kept: FilteredOutput,
  reachedEnd: boolean,
  fileSize: number
): void {
  window.pending = kept.pending;
  window.decision = kept.decision;
  window.reachedEnd = reachedEnd;
  window.fileSize = fileSize;
  window.sawCompleteLine ||= kept.sawCompleteLine;
  window.decidedOnHead ||= kept.decidedOnHead;
}

/** One read of getOutput's wait loop. Returns false when a filtered scan was interrupted. */
async function readOutputStep(
  proc: BackgroundProcess,
  window: OutputWindow,
  options: OutputWaitOptions,
  isInterrupted: () => boolean
): Promise<boolean> {
  if (options.filtered) return scanFilteredOutput(proc, window, options.keepLine, isInterrupted);
  await readIntoWindow(proc, window);
  return true;
}

/** What getOutput's wait does after a read that found nothing to return. */
function nextWaitStep(
  window: OutputWindow,
  elapsedMs: number,
  timeoutMs: number
): "sleep" | "stop" {
  if (window.status !== "running") return "stop";
  return elapsedMs < timeoutMs ? "sleep" : "stop";
}

/**
 * If the process exited at the end of the file, do a final drain of output.
 *
 * Rationale: stdout/stderr writes can land just after we observe that the process has exited.
 * Without a final drain, we can return "exited" with empty output even though output becomes
 * available moments later.
 */
async function drainAfterExit(
  proc: BackgroundProcess,
  window: OutputWindow,
  clock: HostClock
): Promise<void> {
  if (window.status === "running") return;
  // A read made before the exit was seen can have held back a split character: this read
  // (bounded by the window's room) takes it, even when the window is not at the end.
  if ((await readIntoWindow(proc, window)) || !window.reachedEnd) return;
  // We didn't observe any new output: wait one poll interval and try once more.
  await sleepMs(clock, OUTPUT_POLL_INTERVAL_MS);
  await readIntoWindow(proc, window);
}

/** How many bytes the next getOutput read loads, given the output already in memory. */
function outputReadBytes(pending: string): number {
  // The decoded size is at least the raw size, so the window holds at most its bound. At least
  // one byte: a full window still learns whether output.log goes on.
  const room = MAX_RETAINED_UNREAD_BYTES - Buffer.byteLength(pending, "utf8");
  return Math.max(1, Math.min(BASH_MAX_TOTAL_BYTES, room));
}

/** Polling guidance for getOutput (see the callers' 3+ call heuristics). */
function formatPollingNote(
  callCount: number,
  filterExclude: boolean | undefined,
  running: boolean,
  pollingToolName: string
): string | undefined {
  if (callCount < 3 || !running) return undefined;
  if (!filterExclude) {
    return (
      `STOP POLLING. You've called ${pollingToolName} 3+ times on this process. ` +
      "This wastes tokens and clutters the conversation. " +
      "Instead, make ONE call with: filter='⏳|progress|waiting|\\\\\\.\\\\\\.\\\\\\.', " +
      "filter_exclude=true, timeout_secs=120. This blocks until meaningful output arrives."
    );
  }
  return (
    "You're using filter_exclude but still polling frequently. " +
    "Your filter pattern may not be matching the actual output. " +
    "Try a broader pattern like: filter='\\\\.|\\\\d+%|running|progress|pending|⏳|waiting'. " +
    "Wait for the FULL timeout before checking again."
  );
}

/** Whether `proc` is one of the workspace's processes in `scope` (ExitWakeScope); all without one. */
function inExitWakeScope(
  proc: BackgroundProcess,
  workspaceId: string,
  scope: ExitWakeScope | undefined
): boolean {
  if (proc.workspaceId !== workspaceId) return false;
  return scope == null || proc.workspaceTurnHandleId === scope.workspaceTurnHandleId;
}

export class BackgroundProcessManager extends EventEmitter<BackgroundProcessManagerEvents> {
  // NOTE: This map is in-memory only. Background processes use nohup/setsid so they
  // could survive app restarts, but we kill all tracked processes on shutdown via
  // dispose(). Rehydrating from meta.json on startup is out of scope for now.
  // All per-process state (read position, output lock) is stored in BackgroundProcess
  // so cleanup is automatic when the process is removed from this map.
  private processes = new Map<string, BackgroundProcess>();

  // Process IDs claimed by in-flight spawns that have not yet registered in `processes`.
  // Allocation must be race-free across the awaits between choosing an ID and registering
  // the process: two concurrent same-name spawns sharing one directory would also share
  // meta.json/exit_code, and the first exit would settle the record while the other process
  // still writes — blinding the crash-orphan archive gates. Reserved synchronously when a
  // candidate is chosen; released when the spawn registers or fails.
  private readonly reservedProcessIds = new Set<string>();
  /**
   * Commands on their way into `processes`, by workspace: foreground commands mid-migration
   * (#4805), which have left foreground tracking but register only once migrateToBackground's
   * file setup returns, and background spawns from admission to registration (B2: a spawn can
   * wait for its record name, then start its child, before it registers). cleanup() waits for
   * them so a removal or archive cannot delete the checkout under a command that registers
   * afterwards.
   */
  private readonly pendingAdmissions = new Map<string, Set<Promise<void>>>();
  /**
   * Pending entries of migrations whose command is being terminated (refused or failed): they
   * never register, and they stay pending until the command's exit is confirmed, which may be
   * never (#5589). Only cleanups that delete the checkout afterwards wait for them.
   */
  private readonly stoppingAdmissions = new WeakSet<Promise<void>>();
  /** Resolved and replaced on each markStopping(), so a disposal drain already waiting re-checks. */
  private stoppingMarked = Promise.withResolvers<void>();
  /**
   * Open admission seals per workspace (#4967), counted: while any is held, beginMigration() and
   * spawn() refuse. cleanup() holds one for its own duration; a removal or archive holds one
   * until it settles.
   */
  private readonly admissionSeals = new Map<string, number>();

  // Base directory for process output files
  private readonly bgOutputDir: string;
  // Tracks foreground processes (started via runtime.exec) that can be backgrounded
  // Key is toolCallId to support multiple parallel foreground processes per workspace
  private foregroundProcesses = new Map<string, ForegroundProcess>();

  // Once set, stopMonitor() suppresses "monitor:stopped" so the persisted armed-monitor
  // registry survives shutdown and the next startup can notify owners their monitors
  // were lost. Never reset: the manager does not outlive a shutdown.
  private shuttingDown = false;

  // Agent-loop time (timestamps, polls, cooldowns, deadlines) reads this clock, so tests can
  // drive it with a TestClock. The default is today's Date.now() and setTimeout().
  constructor(
    bgOutputDir: string,
    private readonly hostClock: HostClock = nodeClock,
    private readonly sessions?: WorkspaceSessionLocator
  ) {
    super();
    // Background bash status can have many concurrent subscribers (e.g. multiple workspaces).
    // Raise the default listener cap to avoid noisy MaxListenersExceededWarning.
    this.setMaxListeners(50);
    this.bgOutputDir = bgOutputDir;
  }

  /** Emit a change event for a workspace */
  private emitChange(workspaceId: string): void {
    this.emit("change", workspaceId);
  }

  /**
   * Nudge background-bash subscribers after a monitor wake-state transition (pending,
   * delivered, or consumed). Wake state lives in WorkspaceService's reconciler, but
   * subscribers observe it through this manager's "change" stream, so the owner needs
   * a way to request an emit when only wake state — not process state — changed.
   */
  notifyMonitorWakeStateChanged(workspaceId: string): void {
    assert(workspaceId.length > 0, "notifyMonitorWakeStateChanged requires a workspaceId");
    this.emitChange(workspaceId);
  }

  private createMonitorState(
    config: BackgroundProcessMonitorConfig,
    options: { pollIntervalMs: number; armMetadata: MonitorArmedPayload }
  ): BackgroundProcessMonitorState {
    assert(
      config.filter.length > 0 || options.armMetadata.exitWake != null,
      "BackgroundProcessMonitorConfig requires a filter"
    );
    assert(config.cooldownMs >= 0, "BackgroundProcessMonitorConfig cooldown must be non-negative");
    assert(options.pollIntervalMs > 0, "monitor poll interval must be positive");
    return {
      ...config,
      armMetadata: options.armMetadata,
      wakeOnExit: config.wakeOnExit ?? true,
      matchesCount: config.durable?.matches ?? 0,
      pendingLines: [],
      droppedLines: 0,
      totalDroppedLines: 0,
      lastLines: [],
      lastReadOffset: 0,
      matchedThroughOffset: 0,
      retainedMatches: [],
      incompleteLineBuffer: "",
      stopped: false,
      probeFailures: {},
      settled: false,
      pollIntervalMs: options.pollIntervalMs,
    };
  }

  getMonitorSnapshot(proc: BackgroundProcess): BackgroundProcessMonitorSnapshot | undefined {
    const monitor = proc.monitor;
    // An exit wake has no filter to show; it is not a monitor the agent armed.
    if (!monitor || monitor.armMetadata.exitWake != null) return undefined;

    return {
      filter: monitor.filter,
      filter_exclude: monitor.exclude,
      ...(monitor.maxEvents !== undefined ? { max_events: monitor.maxEvents } : {}),
      cooldown_ms: monitor.cooldownMs,
      totalMatches: monitor.matchesCount,
      droppedLines: monitor.totalDroppedLines,
      lastLines: [...monitor.lastLines],
      stopped: monitor.stopped,
    };
  }

  // Exit wakes alone should not trigger cache warming: even a bash-only dev server
  // can have one without an explicit monitor.
  getActiveMonitorCount(
    workspaceId: string,
    purpose: "activity" | "keep-warm" = "activity"
  ): number {
    return this.countArmedWakes(workspaceId, purpose);
  }

  /**
   * Count running background processes whose bash-only exit wake is still armed. Only the
   * sidebar's waiting dot reads it: Xum will wake the workspace when one exits.
   */
  getArmedExitWakeCount(workspaceId: string): number {
    return this.countArmedWakes(workspaceId, "exit");
  }

  private countArmedWakes(workspaceId: string, purpose: "activity" | "keep-warm" | "exit"): number {
    assert(workspaceId.length > 0, "countArmedWakes requires a workspaceId");
    let count = 0;
    for (const proc of this.processes.values()) {
      if (
        proc.workspaceId === workspaceId &&
        proc.status === "running" &&
        proc.monitor !== undefined &&
        !proc.monitor.stopped &&
        (proc.monitor.armMetadata.exitWake != null) === (purpose === "exit") &&
        (purpose !== "keep-warm" || proc.monitor.armMetadata.durable?.context !== "reset")
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * The workspace's background processes that still run with an armed exit wake: each will wake
   * the workspace when it exits. One that exited is listed until its settlement lands, since
   * until then nothing records whether, and with which code, it wakes. A canceled wake (a Stop)
   * or a settled one is not listed.
   */
  listRunningExitWakeProcesses(
    workspaceId: string,
    scope?: ExitWakeScope
  ): RunningExitWakeProcess[] {
    const running: RunningExitWakeProcess[] = [];
    for (const proc of this.processes.values()) {
      const exitWake = inExitWakeScope(proc, workspaceId, scope)
        ? pendingExitWake(proc)
        : undefined;
      if (exitWake == null) continue;
      running.push({
        processId: proc.id,
        ...(exitWake.pid != null ? { pid: exitWake.pid } : {}),
        logPath: exitWake.logPath,
        startTimeMs: proc.startTime,
      });
    }
    return running;
  }

  /** The IDs of the workspace's processes in `scope`, exited ones whose record remains included. */
  listExitWakeScopeProcessIds(workspaceId: string, scope: ExitWakeScope): Set<string> {
    const ids = new Set<string>();
    for (const proc of this.processes.values()) {
      if (inExitWakeScope(proc, workspaceId, scope)) ids.add(proc.id);
    }
    return ids;
  }

  private emitMonitorMatch(proc: BackgroundProcess, monitor: BackgroundProcessMonitorState): void {
    if (monitor.pendingLines.length === 0) return;
    // A claimed settlement suspends normal flushes: pending lines accumulate until the
    // reservation owner emits the single combined settlement payload.
    if (monitor.settled) return;

    if (monitor.flushTimer) {
      monitor.flushTimer();
      monitor.flushTimer = undefined;
    }

    // Fast-path drop: don't even emit a wake for output the agent has already been shown.
    // shownThroughOffset is the file position an unfiltered task_await / bash_output read has
    // delivered complete lines through; matchedThroughOffset is where the matched line ends. Both
    // are absolute file offsets, so this is order-independent. This check is only a point-in-time
    // optimization -- it suppresses the common cooldown-deferred case with zero store I/O. It can
    // still race a concurrent task_await that advances shownThroughOffset just after this flush
    // (e.g. a process that prints its final line then exits, triggering an immediate exit flush).
    // drainBashMonitorWakes re-checks matchedThroughOffset against the settled frontier at delivery
    // time and is the authoritative suppression point; this is the cheap early-out ahead of it.
    if (proc.shownThroughOffset >= monitor.matchedThroughOffset) {
      monitor.pendingLines = [];
      monitor.droppedLines = 0;
      return;
    }

    const lines = monitor.pendingLines;
    const droppedLines = monitor.droppedLines;
    monitor.pendingLines = [];
    monitor.droppedLines = 0;

    this.emitMonitorUpdate(proc, monitor, {
      lines,
      droppedLines,
      matchedThroughOffset: monitor.matchedThroughOffset,
    });
  }

  private retainMonitorMatch(
    monitor: BackgroundProcessMonitorState,
    update: { lines: readonly string[]; droppedLines: number; matchedThroughOffset: number }
  ): void {
    monitor.retainedMatches.push({
      lines: [...update.lines],
      totalMatches: monitor.matchesCount,
      droppedLines: update.droppedLines,
      matchedThroughOffset: update.matchedThroughOffset,
    });
    let retainedLineCount = monitor.retainedMatches.reduce(
      (total, batch) => total + batch.lines.length,
      0
    );
    while (retainedLineCount > MONITOR_MAX_PENDING_LINES) {
      const first = monitor.retainedMatches[0];
      const removeCount = Math.min(
        retainedLineCount - MONITOR_MAX_PENDING_LINES,
        first.lines.length
      );
      first.lines.splice(0, removeCount);
      first.droppedLines += removeCount;
      retainedLineCount -= removeCount;
      if (first.lines.length === 0 && monitor.retainedMatches.length > 1) {
        const removed = monitor.retainedMatches.shift();
        if (removed != null) monitor.retainedMatches[0].droppedLines += removed.droppedLines;
      }
    }
  }

  /** Low-level "monitor:match" emitter shared by normal flushes and settlement payloads. */
  private emitMonitorUpdate(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState,
    update: {
      lines: string[];
      droppedLines: number;
      matchedThroughOffset?: number;
      terminal?: MonitorTerminalStatus;
    }
  ): void {
    if (update.matchedThroughOffset !== undefined && update.lines.length > 0) {
      this.retainMonitorMatch(monitor, {
        lines: update.lines,
        droppedLines: update.droppedLines,
        matchedThroughOffset: update.matchedThroughOffset,
      });
    }
    this.emit("monitor:match", proc.workspaceId, {
      processId: proc.id,
      taskId: `bash:${proc.id}`,
      workspaceId: proc.workspaceId,
      ...(proc.displayName !== undefined ? { displayName: proc.displayName } : {}),
      filter: monitor.filter,
      filterExclude: monitor.exclude,
      lines: update.lines,
      totalMatches: monitor.matchesCount,
      ...(update.droppedLines > 0 ? { droppedLines: update.droppedLines } : {}),
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      timestamp: nodeClock.nowMs(),
      ...(update.matchedThroughOffset !== undefined
        ? { matchedThroughOffset: update.matchedThroughOffset }
        : {}),
      ...(update.terminal !== undefined ? { terminal: update.terminal } : {}),
    });
    this.emitChange(proc.workspaceId);
  }

  /**
   * Mark the manager as shutting down. Must be called before any session teardown that
   * triggers cleanup()/terminateAll() (e.g. first line of ServiceContainer.dispose()),
   * otherwise per-workspace cleanup would emit "monitor:stopped" and erase the registry
   * records the post-restart "monitor lost" notification depends on.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  private stopMonitor(
    proc: BackgroundProcess,
    flushPending: boolean,
    reason: NonNullable<MonitorStoppedPayload["reason"]> = "completed",
    failure?: { message: string; failedOperations?: BashMonitorFailedOperation[] }
  ): void {
    const monitor = proc.monitor;
    if (!monitor || monitor.stopped) return;

    // Same shown-frontier gate as the normal flush: matches an unfiltered read already delivered
    // must not resurface as fresh output through the failure wake.
    const failedMatchHasUnshownLines =
      monitor.pendingLines.length > 0 && proc.shownThroughOffset < monitor.matchedThroughOffset;
    const failedMatch: MonitorFailedMatchPayload | undefined =
      failure != null
        ? {
            lines: failedMatchHasUnshownLines ? [...monitor.pendingLines] : [],
            totalMatches: monitor.matchesCount,
            droppedLines: failedMatchHasUnshownLines ? monitor.droppedLines : 0,
            ...(failedMatchHasUnshownLines
              ? { matchedThroughOffset: monitor.matchedThroughOffset }
              : {}),
          }
        : undefined;
    monitor.stopped = true;
    if (monitor.flushTimer) {
      monitor.flushTimer();
      monitor.flushTimer = undefined;
    }
    if (reason === "failed") {
      if (failedMatch?.matchedThroughOffset != null && failedMatch.lines.length > 0) {
        this.retainMonitorMatch(monitor, {
          lines: failedMatch.lines,
          droppedLines: failedMatch.droppedLines,
          matchedThroughOffset: failedMatch.matchedThroughOffset,
        });
      }
      monitor.pendingLines = [];
      monitor.droppedLines = 0;
    } else if (flushPending) {
      this.emitMonitorMatch(proc, monitor);
    } else {
      // Explicit cancellation means the caller no longer wants this condition to produce a wake.
      // Drop coalesced matches rather than letting monitor teardown create the late wake itself.
      monitor.pendingLines = [];
      monitor.droppedLines = 0;
      monitor.retainedMatches = [];
      monitor.settlementDisposition = undefined;
    }
    // A monitor retiring while the app is alive means the agent no longer wants wakes for
    // this process, so its armed-registry record must go. During shutdown the record must
    // survive so the next startup can deliver the "monitor lost" notice.
    if (!this.shuttingDown) {
      this.emit("monitor:stopped", proc.workspaceId, {
        processId: proc.id,
        reason,
        armMetadata: monitor.armMetadata,
        ...(monitor.settlementDisposition != null
          ? {
              terminal: {
                status: monitor.settlementDisposition.status,
                ...(monitor.settlementDisposition.exitCode !== undefined
                  ? { exitCode: monitor.settlementDisposition.exitCode }
                  : {}),
                settledAt: monitor.settlementDisposition.settledAt,
                wakeOnExit: monitor.settlementDisposition.wakeOnExit,
                terminalStatusShown: monitor.settlementDisposition.terminalStatusShown,
                ...(monitor.settlementDisposition.matchedThroughOffset != null
                  ? { matchedThroughOffset: monitor.settlementDisposition.matchedThroughOffset }
                  : {}),
              },
            }
          : {}),
        ...(failure != null
          ? {
              failureMessage: failure.message,
              ...(failure.failedOperations != null
                ? { failedOperations: failure.failedOperations }
                : {}),
              ...(failedMatch != null ? { failedMatch } : {}),
            }
          : {}),
      });
    }
    // Armed -> stopped is workspace-visible state (sidebar "watching" indicator), and not
    // every stop path also changes process status or flushes a match (e.g. maxEvents
    // reached with the wake suppressed), so always notify subscribers.
    this.emitChange(proc.workspaceId);
  }

  private cancelMonitor(proc: BackgroundProcess): void {
    const monitor = proc.monitor;
    if (!monitor) return;
    if (!monitor.stopped) {
      this.stopMonitor(proc, false, "canceled");
      return;
    }

    // A match may already have retired the monitor and queued a synthetic wake. Explicit process
    // cancellation must still retract that undelivered wake, so emit a cancellation notification
    // even though the in-memory monitor has no remaining timer or pending lines to clear.
    monitor.retainedMatches = [];
    monitor.settlementDisposition = undefined;
    if (!this.shuttingDown) {
      this.emit("monitor:stopped", proc.workspaceId, {
        processId: proc.id,
        reason: "canceled",
        armMetadata: monitor.armMetadata,
      });
    }
  }

  /**
   * Synchronously claim exclusive settlement ownership for a monitor. Returns null when the
   * monitor is missing, already stopped (canceled / maxEvents-retired), already claimed, or the
   * manager is shutting down (the persisted registry record must survive shutdown so the next
   * startup can deliver the "monitor lost" notice; callers fall back to the legacy flush).
   *
   * Claiming (a) ends tail-loop ownership — its post-await guards return on the latch — and
   * (b) switches the monitor to accumulation-only mode: cooldown flushes, cooldown_ms=0 immediate
   * emits, and maxEvents retirement are all suppressed so the matched-lines emit can never split
   * from the terminal emit. The reservation owner performs the ONLY final combined emit and the
   * ONLY "completed" retirement, via emitClaimedMonitorSettlement.
   */
  private claimMonitorSettlement(proc: BackgroundProcess): MonitorSettlementReservation | null {
    const monitor = proc.monitor;
    if (!monitor || monitor.stopped || monitor.settled || this.shuttingDown) return null;
    monitor.settled = true;
    // A stale cooldown timer must not fire while the settlement helper awaits its final reads.
    if (monitor.flushTimer) {
      monitor.flushTimer();
      monitor.flushTimer = undefined;
    }
    return { proc, monitor };
  }

  /**
   * Emit the single combined settlement wake for a claimed monitor, then retire it.
   *
   * The payload coalesces pending matched lines still undelivered at settlement with the terminal
   * status. The wake built from it carries no output (see bashMonitorWakeReconciler). It is
   * emitted BEFORE "monitor:stopped" so the retained wake state is observable before the
   * armed-monitor registry record gains its terminal summary (both WorkspaceService listeners
   * enqueue their work onto the same per-workspace mutex synchronously and in FIFO emit order).
   *
   * Cancellation wins during the claimed window: explicit cancel (task_stop, workspace cleanup)
   * sets monitor.stopped and emits "monitor:stopped"(canceled); this helper re-checks that state
   * after every await and no-ops, so no terminal wake and no duplicate "monitor:stopped" fire.
   */
  private async emitClaimedMonitorSettlement(
    reservation: MonitorSettlementReservation,
    terminal: MonitorTerminalStatus
  ): Promise<void> {
    const { proc, monitor } = reservation;
    assert(monitor.settled, "emitClaimedMonitorSettlement requires a claimed settlement");

    // stdout/stderr redirection can lag exit-code observation by a tick (same redirect-lag sleep
    // the tail loop used before settlement centralized the final scan here).
    //
    // Every post-await guard below also rechecks shuttingDown: beginShutdown() can land while
    // this helper sleeps or reads, after claimMonitorSettlement's own guard already passed.
    // Emitting then would let WorkspaceService persist or queue a synthetic turn during
    // ServiceContainer.dispose; returning instead leaves the armed registry record for the
    // restart monitor-lost recovery (in-memory pending matches are lost, crash-equivalent).
    await sleepMs(this.hostClock, monitor.pollIntervalMs);
    if (monitor.stopped || this.shuttingDown) return;

    await this.scanSettlementOutput(proc, monitor);
    // The one decision that differs for an exit wake: it owes a wake only for an exit of the
    // process's own, so a signal or a Xum termination settles it silently. Its evidence read is
    // the last await, so the guard below covers it too.
    const wakeOnExit = watchesOutput(monitor)
      ? monitor.wakeOnExit
      : await exitedOnItsOwn(terminal, proc.handle);
    // A rejected scan read skips scanSettlementOutput's success-path guard, and the
    // wake_on_exit=false branch below has no later guard of its own — recheck here so cancellation
    // or a mid-scan beginShutdown can never leak a pending-match emit past this point.
    if (monitor.stopped || this.shuttingDown) return;

    const pendingLines = monitor.pendingLines;
    const droppedLines = monitor.droppedLines;
    monitor.pendingLines = [];
    monitor.droppedLines = 0;
    // The shown fast-path applies ONLY to whether pending matched lines are included; it must
    // never skip the settle emit while an unshown terminal notice exists. matchedThroughOffset is
    // carried iff undelivered matched lines are actually included, so a terminal-only payload can
    // never be offset-suppressed downstream (a zero-output process has EOF = 0 = shown offset).
    const includeMatched =
      pendingLines.length > 0 && proc.shownThroughOffset < monitor.matchedThroughOffset;

    const retainedMatch = monitor.retainedMatches[monitor.retainedMatches.length - 1];
    const retainedMatchedThroughOffset = includeMatched
      ? monitor.matchedThroughOffset
      : retainedMatch?.matchedThroughOffset;
    monitor.settlementDisposition = {
      status: terminal.status,
      ...(terminal.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      settledAt: new Date(nodeClock.nowMs()).toISOString(),
      wakeOnExit,
      terminalStatusShown: proc.terminalStatusShownToAgent,
      ...(retainedMatchedThroughOffset != null
        ? { matchedThroughOffset: retainedMatchedThroughOffset }
        : {}),
    };

    if (!wakeOnExit) {
      // wake_on_exit=false degrades to the legacy exit flush: matched lines only, no terminal
      // metadata.
      if (includeMatched) {
        this.emitMonitorUpdate(proc, monitor, {
          lines: pendingLines,
          droppedLines,
          matchedThroughOffset: monitor.matchedThroughOffset,
        });
      }
    } else {
      this.emitMonitorUpdate(proc, monitor, {
        lines: includeMatched ? pendingLines : [],
        droppedLines: includeMatched ? droppedLines : 0,
        ...(includeMatched ? { matchedThroughOffset: monitor.matchedThroughOffset } : {}),
        terminal,
      });
    }

    // Retire AFTER the settlement emit so the wake persists before the registry record is
    // deleted. emitMonitorMatch no-ops under the settled latch, so flushPending=true cannot
    // produce a second, split emit here.
    this.stopMonitor(proc, true);
  }

  /**
   * The settlement's final monitor scan: matches printed after the last poll (or sitting in the
   * chunk the tail loop read but deliberately did not process before claiming) accumulate under
   * settlement mode. Scan failure must not drop the wake, so it is logged, not thrown. An exit
   * wake scans nothing.
   */
  private async scanSettlementOutput(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState
  ): Promise<void> {
    if (!watchesOutput(monitor)) return;
    try {
      const finalChunkStartOffset = monitor.lastReadOffset;
      const finalRead = await proc.handle.readOutput(finalChunkStartOffset);
      if (monitor.stopped || this.shuttingDown) return;
      if (finalRead.newOffset >= finalChunkStartOffset) {
        monitor.lastReadOffset = finalRead.newOffset;
        this.processMonitorContent(proc, finalRead.content, {
          chunkStartOffset: finalChunkStartOffset,
          includeIncompleteLine: true,
        });
      }
    } catch (error) {
      log.debug(
        `BackgroundProcessManager: settlement scan for ${proc.id} failed: ${getErrorMessage(error)}`
      );
    }
  }

  private scheduleMonitorFlush(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState
  ): void {
    if (monitor.cooldownMs === 0) {
      this.emitMonitorMatch(proc, monitor);
      return;
    }

    monitor.flushTimer ??= this.hostClock.setTimer(() => {
      monitor.flushTimer = undefined;
      if (!monitor.stopped && !monitor.settled) {
        this.emitMonitorMatch(proc, monitor);
      }
    }, monitor.cooldownMs);
  }

  private truncateUtf8Suffix(value: string, maxBytes: number): string {
    assert(maxBytes > 0, "truncateUtf8Suffix requires a positive byte limit");
    let bytes = 0;
    let startIndex = value.length;
    const chars = [...value];
    for (let index = chars.length - 1; index >= 0; index--) {
      const char = chars[index];
      const charBytes = Buffer.byteLength(char, "utf8");
      if (bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      startIndex -= char.length;
    }

    return value.slice(startIndex);
  }

  private truncateUtf8Middle(value: string, maxBytes: number): string {
    assert(maxBytes > 0, "truncateUtf8Middle requires a positive byte limit");
    if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;

    const markerBytes = Buffer.byteLength(MONITOR_TRUNCATION_MARKER, "utf8");
    const remainingBytes = Math.max(1, maxBytes - markerBytes);
    const prefixBytes = Math.floor(remainingBytes / 2);
    const suffixBytes = remainingBytes - prefixBytes;
    return `${truncateUtf8Prefix(value, prefixBytes)}${MONITOR_TRUNCATION_MARKER}${this.truncateUtf8Suffix(value, suffixBytes)}`;
  }

  private sanitizeMonitorLine(line: string): string {
    return stripAnsiControlChars(line);
  }

  private truncateMonitorLine(line: string): string {
    return this.truncateUtf8Middle(line, MONITOR_MAX_PROMPT_LINE_BYTES);
  }

  private boundMonitorIncompleteLineBuffer(line: string): string {
    if (Buffer.byteLength(line, "utf8") <= MONITOR_MAX_INCOMPLETE_MATCH_BYTES) return line;

    // Keep the newest suffix for still-growing long lines so a token near the eventual end of a
    // JSON/log line can still match when the newline or exit flush arrives. Prompt truncation happens
    // separately after matching.
    const markerBytes = Buffer.byteLength(MONITOR_TRUNCATION_MARKER, "utf8");
    return `${MONITOR_TRUNCATION_MARKER}${this.truncateUtf8Suffix(
      line,
      MONITOR_MAX_INCOMPLETE_MATCH_BYTES - markerBytes
    )}`;
  }

  private recordMonitorMatch(
    proc: BackgroundProcess,
    line: string,
    completeRegionEndOffset: number
  ): void {
    const monitor = proc.monitor;
    if (!monitor || monitor.stopped) return;

    // Settlement accumulation still honors max_events: the cap silences wakes after N matches,
    // so final-chunk matches beyond it must not swell the combined settlement payload or report
    // totalMatches above the configured limit (the non-settled path can never exceed the cap
    // because retirement below fires exactly at it).
    if (monitor.settled && reachedMaxEvents(monitor)) return;

    const boundedLine = this.truncateMonitorLine(line);
    monitor.matchesCount++;
    if (reachedMaxEvents(monitor)) proc.eventLimitReached = true;
    monitor.pendingLines.push(boundedLine);
    monitor.lastLines.push(boundedLine);
    // Offsets only grow, so this advances to the end of the latest matched line. Set before any
    // flush (including the maxEvents-triggered stopMonitor below) so emitMonitorMatch sees it.
    monitor.matchedThroughOffset = completeRegionEndOffset;

    if (monitor.lastLines.length > MONITOR_MAX_LAST_LINES) {
      monitor.lastLines.splice(0, monitor.lastLines.length - MONITOR_MAX_LAST_LINES);
    }

    while (monitor.pendingLines.length > MONITOR_MAX_PENDING_LINES) {
      monitor.pendingLines.shift();
      monitor.droppedLines++;
      monitor.totalDroppedLines++;
    }

    // Settlement accumulation mode: once a settlement claim is held, matches in the final
    // chunk(s) only accumulate. No cooldown flush (a cooldown_ms=0 match must not emit ahead of
    // the combined settlement payload) and no maxEvents retirement (stopMonitor would delete the
    // registry record before the settlement wake persists).
    if (monitor.settled) return;

    this.scheduleMonitorFlush(proc, monitor);

    if (reachedMaxEvents(monitor)) {
      // The monitor is intentionally a wake-up mechanism, not process lifecycle control.
      // max_events silences future wakes while leaving the underlying background command alive.
      this.stopMonitor(proc, true);
    }
  }

  private monitorMatchesLine(monitor: BackgroundProcessMonitorState, line: string): boolean {
    if (monitor.pattern instanceof RegExp) monitor.pattern.lastIndex = 0;
    const matched = monitor.pattern.test(line);
    return monitor.exclude ? !matched : matched;
  }

  private processMonitorContent(
    proc: BackgroundProcess,
    content: string,
    options: { chunkStartOffset: number; includeIncompleteLine?: boolean }
  ): void {
    const monitor = proc.monitor;
    if (!monitor || monitor.stopped) return;
    if (content.length === 0 && options.includeIncompleteLine !== true) return;

    const rawWithBuffer = monitor.incompleteLineBuffer + content;
    const allLines = rawWithBuffer.split("\n");
    const hasTrailingNewline = rawWithBuffer.endsWith("\n");
    const completeLines = allLines.slice(0, -1);

    // Absolute file byte offset where each complete line ends. A complete line always terminates at
    // a newline within `content` (the prepended incompleteLineBuffer never contains one), so we can
    // map each line's end to a file offset by walking content's newlines from this chunk's start.
    // Tracking ends per-line (not per-chunk) means a matched line followed by later complete output
    // in the same poll is suppressed as soon as the agent has read through that line specifically.
    const lineEndOffsets: number[] = [];
    const contentSegments = content.split("\n");
    let cursor = options.chunkStartOffset;
    for (let i = 0; i < contentSegments.length - 1; i++) {
      cursor += Buffer.byteLength(contentSegments[i], "utf8") + 1; // +1 for the "\n"
      lineEndOffsets.push(cursor);
    }

    const includeIncompleteLine = options.includeIncompleteLine === true;
    if (includeIncompleteLine && !hasTrailingNewline) {
      const last = allLines[allLines.length - 1];
      if (last.length > 0) {
        completeLines.push(last);
        // The promoted fragment ends at the end of this chunk's content.
        lineEndOffsets.push(options.chunkStartOffset + Buffer.byteLength(content, "utf8"));
      }
      monitor.incompleteLineBuffer = "";
    } else {
      const rawTrailingIncomplete = hasTrailingNewline ? "" : (allLines[allLines.length - 1] ?? "");
      monitor.incompleteLineBuffer = this.boundMonitorIncompleteLineBuffer(
        this.sanitizeMonitorLine(rawTrailingIncomplete)
      );
    }

    this.scanCompleteLines(proc, monitor, completeLines, lineEndOffsets);
  }

  private scanCompleteLines(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState,
    completeLines: string[],
    lineEndOffsets: number[]
  ): void {
    const previousMatches = monitor.matchesCount;
    for (let i = 0; i < completeLines.length; i++) {
      if (monitor.stopped) break;
      const line = this.sanitizeMonitorLine(completeLines[i]);
      if (this.monitorMatchesLine(monitor, line)) {
        this.recordMonitorMatch(proc, line, lineEndOffsets[i]);
      }
    }
    // One checkpoint per scan, even if a cooldown defers the wake or a read already showed it.
    if (monitor.matchesCount !== previousMatches) this.checkpointWatcher(proc);
  }

  private checkpointShownMatch(proc: BackgroundProcess, before: number): void {
    const matchEnd = proc.monitor?.matchedThroughOffset;
    if (matchEnd != null && before < matchEnd && proc.shownThroughOffset >= matchEnd) {
      this.checkpointWatcher(proc);
    }
  }

  checkpointWatcher(proc: BackgroundProcess): void {
    const monitor = proc.monitor;
    if (monitor?.armMetadata.durable == null) return;
    this.emit(
      "monitor:progress",
      monitor.armMetadata,
      monitor.matchesCount,
      proc.shownThroughOffset < monitor.matchedThroughOffset
        ? monitor.matchedThroughOffset
        : undefined
    );
  }

  private recordMonitorProbeSuccess(
    monitor: BackgroundProcessMonitorState,
    operation: BashMonitorFailedOperation
  ): void {
    delete monitor.probeFailures[operation];
  }

  private recordMonitorProbeFailure(
    monitor: BackgroundProcessMonitorState,
    operation: BashMonitorFailedOperation,
    message: string
  ): MonitorPollingFailure | null {
    const previous = monitor.probeFailures[operation];
    const current: MonitorProbeFailureState = {
      consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
      message,
    };
    monitor.probeFailures[operation] = current;

    const otherOperation: BashMonitorFailedOperation =
      operation === "readOutput" ? "getExitCode" : "readOutput";
    const otherFailure = monitor.probeFailures[otherOperation];
    if (otherFailure != null) {
      return new MonitorPollingFailure(
        `Background process monitor probes failed (${operation}: ${message}; ${otherOperation}: ${otherFailure.message})`,
        [operation, otherOperation]
      );
    }
    if (current.consecutiveFailures >= MAX_CONSECUTIVE_MONITOR_PROBE_FAILURES) {
      return new MonitorPollingFailure(
        `Background process monitor probe failed ${current.consecutiveFailures} consecutive times (${operation}: ${message})`,
        [operation]
      );
    }
    return null;
  }

  private async runMonitorProbe<T>(
    monitor: BackgroundProcessMonitorState,
    operation: BashMonitorFailedOperation,
    probe: () => Promise<BackgroundMonitorProbeResult<T>>,
    fallback: T
  ): Promise<T> {
    let result: BackgroundMonitorProbeResult<T>;
    try {
      result = await probe();
    } catch (error) {
      result = { success: false, error: getErrorMessage(error) };
    }
    if (result.success) {
      this.recordMonitorProbeSuccess(monitor, operation);
      return result.value;
    }
    const failure = this.recordMonitorProbeFailure(monitor, operation, result.error);
    if (failure != null) throw failure;
    return fallback;
  }

  private readOutputForMonitor(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState,
    offset: number
  ): Promise<{ content: string; newOffset: number }> {
    // An exit wake polls only the exit: reading the output too would copy all of it over a
    // remote runtime's transport for no match.
    if (!watchesOutput(monitor)) return Promise.resolve({ content: "", newOffset: offset });
    const probe = proc.handle.readOutputForMonitor?.bind(proc.handle);
    return this.runMonitorProbe(
      monitor,
      "readOutput",
      probe != null
        ? () => probe(offset)
        : async () => {
            try {
              return { success: true, value: await proc.handle.readOutput(offset) };
            } catch (error) {
              return { success: false, error: getErrorMessage(error) };
            }
          },
      { content: "", newOffset: offset }
    );
  }

  private getExitCodeForMonitor(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState
  ): Promise<number | null> {
    const probe = proc.handle.getExitCodeForMonitor?.bind(proc.handle);
    return this.runMonitorProbe(
      monitor,
      "getExitCode",
      probe != null
        ? () => probe()
        : async () => {
            try {
              return { success: true, value: await proc.handle.getExitCode() };
            } catch (error) {
              return { success: false, error: getErrorMessage(error) };
            }
          },
      null
    );
  }

  private startMonitorTail(proc: BackgroundProcess): void {
    void this.monitorTailLoop(proc.id).catch((error: unknown) => {
      const current = this.processes.get(proc.id);
      // Identity check: a stale tail from a removed generation must not retire the monitor of a
      // newer process that reused this display-name-derived ID. A claimed settlement also wins:
      // its owner emits the deterministic terminal wake, so a late probe rejection must not
      // convert a settling monitor into a runtime failure.
      if (
        current === proc &&
        current.monitor &&
        !current.monitor.stopped &&
        !current.monitor.settled
      ) {
        // No observer remains after this loop rejects. Stopping also makes later settlement claims
        // no-op, so this failure wake is the only lifecycle notice even if the process exits later.
        this.stopMonitor(current, true, "failed", {
          message: getErrorMessage(error),
          ...(error instanceof MonitorPollingFailure
            ? { failedOperations: [...error.failedOperations] }
            : {}),
        });
      }
      log.warn(
        `BackgroundProcessManager: monitor tail for ${proc.id} failed: ${getErrorMessage(error)}`
      );
    });
  }

  /** The tail of the legacy exit flush: the final scan (none for an exit wake), then retirement. */
  private async flushUnclaimedExit(
    proc: BackgroundProcess,
    monitor: BackgroundProcessMonitorState
  ): Promise<void> {
    if (watchesOutput(monitor)) {
      // stdout/stderr redirection can lag exit-code observation by a tick.
      await sleepMs(this.hostClock, monitor.pollIntervalMs);
      const finalChunkStartOffset = monitor.lastReadOffset;
      const finalRead = await proc.handle.readOutput(finalChunkStartOffset);
      monitor.lastReadOffset = finalRead.newOffset;
      this.processMonitorContent(proc, finalRead.content, {
        chunkStartOffset: finalChunkStartOffset,
        includeIncompleteLine: true,
      });
    }
    this.stopMonitor(proc, true);
  }

  private async monitorTailLoop(processId: string): Promise<void> {
    while (true) {
      const proc = this.processes.get(processId);
      const monitor = proc?.monitor;
      if (!proc || !monitor || monitor.stopped || monitor.settled) return;

      const chunkStartOffset = monitor.lastReadOffset;
      const read = await this.readOutputForMonitor(proc, monitor, chunkStartOffset);
      // A settlement claim (e.g. a timeout terminate) during the await owns every remaining
      // byte; leave lastReadOffset untouched so its final scan re-reads this chunk.
      if (monitor.stopped || monitor.settled) return;
      if (read.newOffset < chunkStartOffset) {
        log.debug(`BackgroundProcessManager: monitor read offset moved backwards for ${processId}`);
        this.stopMonitor(proc, true);
        return;
      }

      // Check for exit BEFORE processing the just-read chunk: a matching line in the very chunk
      // that accompanies the exit must coalesce into the single settlement payload instead of
      // triggering a cooldown_ms=0 emit or maxEvents retirement ahead of it.
      let exitCode: number | null;
      try {
        exitCode = await this.getExitCodeForMonitor(proc, monitor);
      } catch (error) {
        // The exit-probe escalation retires the monitor through the tail catch, but the read
        // above already succeeded: fold its chunk into monitor state first, or the matched
        // lines would vanish from the failure payload (unrecoverable if the process
        // generation dies before the suggested task_await).
        if (!monitor.stopped && !monitor.settled) {
          monitor.lastReadOffset = read.newOffset;
          this.processMonitorContent(proc, read.content, { chunkStartOffset });
        }
        throw error;
      }
      if (monitor.stopped || monitor.settled) return;

      if (exitCode !== null) {
        // Claim synchronously before any further await so a pending cooldown timer cannot fire
        // during the redirect-lag sleep and a concurrent terminate cannot double-settle. The
        // claimed helper re-reads from lastReadOffset, so the unprocessed chunk above is scanned
        // exactly once, under settlement accumulation mode.
        const reservation = this.claimMonitorSettlement(proc);
        if (proc.status === "running") {
          proc.status = "exited";
          proc.exitCode = exitCode;
          // Record time: wall clock until #7282 moves its consumers to HostClock.
          proc.exitTime = nodeClock.nowMs();
          await this.updateMetaFile(proc).catch((err: unknown) => {
            log.debug(
              `BackgroundProcessManager: Failed to update meta.json: ${getErrorMessage(err)}`
            );
          });
          this.emitChange(proc.workspaceId);
        }

        if (!reservation) {
          // Shutdown suppressed the claim: keep the legacy exit flush so pending matched lines
          // still persist (mergeable with the restart monitor-lost notice); no terminal payload.
          monitor.lastReadOffset = read.newOffset;
          this.processMonitorContent(proc, read.content, { chunkStartOffset });
          await this.flushUnclaimedExit(proc, monitor);
          return;
        }

        await this.emitClaimedMonitorSettlement(reservation, {
          // The status-update branch above narrowed "running" to "exited"; a concurrent
          // terminate may have set "killed"/"failed" instead — report whichever settled.
          status: proc.status,
          ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
        });
        return;
      }

      monitor.lastReadOffset = read.newOffset;
      this.processMonitorContent(proc, read.content, { chunkStartOffset });

      await sleepMs(this.hostClock, monitor.pollIntervalMs);
    }
  }

  /**
   * Mark a foreground command as migrating to the background in `workspaceId`. Begin it before
   * the command leaves foreground tracking and dispose it once the command is registered (or
   * terminated after a failed migration); cleanup() waits for it in between.
   *
   * While the workspace is sealed (sealAdmissions) the migration is not `admitted`: the caller
   * must terminate the command as on a failed migration. It is still tracked until disposed, so
   * a running cleanup() also waits for that termination.
   *
   * `markStopping()` says the command is being terminated and will never register: a removal or
   * archive cleanup keeps waiting for it (and fails closed at its deadline), but session disposal,
   * which deletes nothing, does not (#5589).
   */
  beginMigration(
    workspaceId: string
  ): Disposable & { readonly admitted: boolean; markStopping(): void } {
    const admitted = !this.admissionSeals.has(workspaceId);
    const pending = this.trackPendingAdmission(workspaceId);
    return {
      admitted,
      markStopping: () => {
        this.stoppingAdmissions.add(pending.settled);
        this.stoppingMarked.resolve();
        this.stoppingMarked = Promise.withResolvers<void>();
      },
      [Symbol.dispose]: () => pending[Symbol.dispose](),
    };
  }

  /**
   * B2: admit a background spawn into `workspaceId`, or return null while the workspace is
   * sealed. An admitted spawn stays pending (cleanup() waits for it) until the returned handle
   * is disposed, which spawn() does once the process is registered in `processes` or the spawn
   * failed, so a spawn still waiting for its record name cannot register after cleanup() looked.
   */
  private admitSpawn(workspaceId: string): Disposable | null {
    if (this.admissionSeals.has(workspaceId)) return null;
    return this.trackPendingAdmission(workspaceId);
  }

  /** Counts a command as pending in `workspaceId` until the returned handle is disposed. */
  private trackPendingAdmission(
    workspaceId: string
  ): Disposable & { readonly settled: Promise<void> } {
    const settled = Promise.withResolvers<void>();
    let pending = this.pendingAdmissions.get(workspaceId);
    if (pending === undefined) {
      pending = new Set();
      this.pendingAdmissions.set(workspaceId, pending);
    }
    pending.add(settled.promise);
    return {
      settled: settled.promise,
      [Symbol.dispose]: () => {
        const current = this.pendingAdmissions.get(workspaceId);
        current?.delete(settled.promise);
        if (current?.size === 0) this.pendingAdmissions.delete(workspaceId);
        settled.resolve();
      },
    };
  }

  /**
   * Refuse new migrations and spawns in `workspaceId` until the returned seal is disposed
   * (#4967, B2). A command that was still before beginMigration or spawn() when cleanup() looked
   * (claiming its record name, or in the exit grace) would otherwise register afterwards and
   * outlive the cleanup.
   */
  sealAdmissions(workspaceId: string): Disposable {
    this.admissionSeals.set(workspaceId, (this.admissionSeals.get(workspaceId) ?? 0) + 1);
    let released = false;
    return {
      [Symbol.dispose]: () => {
        if (released) return;
        released = true;
        const count = this.admissionSeals.get(workspaceId) ?? 0;
        assert(count > 0, `admission seal count underflow for ${workspaceId}`);
        if (count === 1) this.admissionSeals.delete(workspaceId);
        else this.admissionSeals.set(workspaceId, count - 1);
      },
    };
  }

  /**
   * Waits until no migration or spawn is pending in `workspaceId`, including later ones. With a
   * `deadline` (epoch ms), throws once it passes (#5477), so a caller that deletes the checkout
   * afterwards (archive, removal) fails closed instead of hanging with a stuck runtime call.
   * Without one (session disposal, which deletes nothing), it skips migrations whose command is
   * stopping: their exit may never be confirmed, and waiting would hang disposal with its admission
   * seal held (#5589). They stay pending, so removal and archive still wait for them.
   */
  private async drainPendingAdmissions(
    workspaceId: string,
    deadline: number | null
  ): Promise<void> {
    if (deadline === null) {
      for (
        let pending = this.pendingAdmissions.get(workspaceId);
        pending !== undefined;
        pending = this.pendingAdmissions.get(workspaceId)
      ) {
        const registering = [...pending].filter((entry) => !this.stoppingAdmissions.has(entry));
        if (registering.length === 0) return;
        // A migration may become stopping while this waits (disposal can start before a migration
        // fails): wake up and re-check rather than wait on an entry that may never settle.
        await Promise.race([Promise.all(registering), this.stoppingMarked.promise]);
      }
      return;
    }
    let cancelTimer: (() => void) | undefined;
    const timedOut = new Promise<"timed-out">((resolve) => {
      cancelTimer = this.hostClock.setTimer(
        () => resolve("timed-out"),
        Math.max(0, deadline - this.hostClock.nowMs())
      );
    });
    try {
      for (
        let pending = this.pendingAdmissions.get(workspaceId);
        pending !== undefined;
        pending = this.pendingAdmissions.get(workspaceId)
      ) {
        const settled = await Promise.race([Promise.all([...pending]), timedOut]);
        if (settled === "timed-out") {
          throw new Error(
            `A background process start or migration in this workspace did not settle within ${
              PENDING_ADMISSION_DRAIN_TIMEOUT_MS / 1000
            } s (a runtime call may be hung); its background processes were not all stopped. Retry once the runtime responds.`
          );
        }
      }
    } finally {
      cancelTimer?.();
    }
  }

  /**
   * Get the base directory for background process output files.
   */
  getBgOutputDir(): string {
    return this.bgOutputDir;
  }

  /**
   * Generate a unique background process ID.
   *
   * Background process IDs are used as tool-visible identifiers (e.g. task_await with bash: IDs),
   * so they must be globally unique across all running processes.
   *
   * If the base ID is already in use, we append " (1)", " (2)", etc.
   */
  generateUniqueProcessId(baseId: string): string {
    assert(
      typeof baseId === "string" && baseId.length > 0,
      "BackgroundProcessManager.generateUniqueProcessId requires a non-empty baseId"
    );

    let processId = baseId;
    let suffix = 1;
    while (this.idInUse(processId)) {
      processId = `${baseId} (${suffix})`;
      suffix++;
    }
    return processId;
  }

  private idInUse(processId: string): boolean {
    return this.processes.has(processId) || this.reservedProcessIds.has(processId);
  }

  /**
   * Claim a unique process name for foreground-to-background migration.
   *
   * Migrated records live under `<bgOutputDir>/<workspaceId>/<processId>`. Two backends on one
   * XUM_ROOT (desktop + `xum server`) have separate managers, so an in-memory reservation
   * alone let both migrate a same-named command into one directory and share its
   * output.log/exit marker (#4878). The claim therefore holds the same per-workspace host file
   * lock as spawn() and only picks a name whose directory does not exist yet (recordDirIsFree).
   * A fresh directory also never inherits a previous session's exit marker, which would make
   * the live migrated command read as exited to name probes and crash-orphan archive gating.
   *
   * The caller keeps the claim (lock) until migrateToBackground() has created the directory,
   * after which every other backend's probe reads the name as held, then disposes it. The
   * in-memory name reservation is released separately via releaseName(): on success once the
   * process is registered (the processes map then holds the name), on failure only once the
   * process's exit settles, so an unverifiable survivor keeps its name for the session.
   */
  async claimMigrationProcessId(
    workspaceId: string,
    displayName: string
  ): Promise<
    | ({ success: true; processId: string; releaseName: () => void } & AsyncDisposable)
    | { success: false; error: string }
  > {
    assert(workspaceId.length > 0, "claimMigrationProcessId requires workspaceId");
    const workspaceDir = nodePath.join(this.bgOutputDir, workspaceId);
    let lock: AsyncDisposable;
    try {
      lock = await acquireProcessFileLock({
        lockPath: nodePath.join(workspaceDir, SPAWN_NAME_LOCK_FILENAME),
        timeoutMs: SPAWN_NAME_LOCK_TIMEOUT_MS,
        label: "background migration lock",
      });
    } catch (error) {
      return {
        success: false,
        error: `Failed to reserve background process name: ${getErrorMessage(error)}`,
      };
    }
    // Each candidate is reserved in the same tick it is chosen (see reservedProcessIds), so a
    // concurrent spawn() in this manager cannot pick it during the directory probes below.
    let processId = this.generateUniqueProcessId(displayName);
    this.reservedProcessIds.add(processId);
    try {
      let suffix = 2;
      while (!(await recordDirIsFree(nodePath.join(workspaceDir, processId)))) {
        this.reservedProcessIds.delete(processId);
        do {
          processId = `${displayName} (${suffix})`;
          suffix++;
        } while (this.idInUse(processId));
        this.reservedProcessIds.add(processId);
      }
    } catch (error) {
      this.reservedProcessIds.delete(processId);
      await lock[Symbol.asyncDispose]();
      return {
        success: false,
        error: `Failed to reserve background process name: ${getErrorMessage(error)}`,
      };
    }
    const claimedId = processId;
    let nameReleased = false;
    let unlocked = false;
    return {
      success: true,
      processId: claimedId,
      releaseName: () => {
        if (nameReleased) return;
        nameReleased = true;
        this.reservedProcessIds.delete(claimedId);
      },
      [Symbol.asyncDispose]: async () => {
        if (unlocked) return;
        unlocked = true;
        await lock[Symbol.asyncDispose]();
      },
    };
  }

  /**
   * Spawn a new process with background-style infrastructure.
   *
   * All processes are spawned with nohup/setsid and file-based output,
   * enabling seamless fg→bg transition via sendToBackground().
   *
   * @param runtime Runtime to spawn the process on
   * @param workspaceId Workspace ID for tracking/filtering
   * @param script Bash script to execute
   * @param config Execution configuration
   */
  async spawn(
    runtime: Runtime,
    workspaceId: string,
    script: string,
    config: {
      cwd: string;
      env?: Record<string, string>;
      pathEnv?: Record<string, string>;
      /** Human-readable name for the process - used to generate the process ID */
      displayName: string;
      /** If true, process is foreground (being waited on). Default: false (background) */
      isForeground?: boolean;
      /** Optional write-time monitor for background output. */
      monitor?: BackgroundProcessMonitorConfig;
      /** Wake the owner when the process exits on its own (bash-only calls). */
      exitWake?: boolean;
      /** BackgroundProcess.delegatedWork. */
      delegatedWork?: boolean;
      /** BackgroundProcess.workspaceTurnHandleId. */
      workspaceTurnHandleId?: string;
      /** Auto-terminate after this many seconds (background processes only) */
      timeoutSecs?: number;
      /** "off" only for a bash call the user approved to run outside the macOS agent sandbox. */
      sandbox?: "off";
      sandboxReadPaths?: string[];
      unsetHostEnv?: readonly string[];
      /** The process exits with its process group (SpawnOptions.waitForProcessGroup). */
      waitForProcessGroup?: boolean;
    }
  ): Promise<
    | { success: true; processId: string; outputDir: string; pid: number }
    | { success: false; error: string }
  > {
    log.debug(`BackgroundProcessManager.spawn() called for workspace ${workspaceId}`);

    // B2: no spawn may start while the workspace is sealed (cleanup, archive, removal), and an
    // admitted one is pending until this method returns: disposed last (declared first), after
    // the name lock and after the process is registered in `processes` or the spawn failed.
    using admission = this.admitSpawn(workspaceId);
    if (admission === null) return { success: false, error: SPAWN_REFUSED_WHILE_SEALED_ERROR };

    // Watcher wakes put the run ID in a user-role prompt. Never derive it from agent-written text.
    const watcher = config.monitor?.durable != null;
    const baseId = watcher ? randomUUID() : config.displayName;
    let processId = this.generateUniqueProcessId(baseId);
    // Reserved synchronously in the same tick each candidate is chosen (see
    // reservedProcessIds): the awaits below would otherwise let a concurrent same-name spawn
    // allocate the same directory. Released when this spawn registers or returns — the
    // disposer reads the current processId, which the disk loop keeps in sync. Failed
    // non-host-record spawns keep their reservation for the app session (see below).
    this.reservedProcessIds.add(processId);
    let retainReservationAfterFailure = false;
    using _reservation = {
      [Symbol.dispose]: () => {
        if (!retainReservationAfterFailure) {
          this.reservedProcessIds.delete(processId);
        }
      },
    };
    // Restart-unique directories: the in-memory allocator resets with the app, so skip names
    // whose durable directory already exists. Reusing a surviving crash orphan's directory
    // would hand two live processes one meta.json/exit_code and blind archive gating, and
    // reusing a settled one may clobber a record the other backend still tracks (see
    // recordDirIsFree). Host-local records are probed on the local filesystem; all other
    // layouts (SSH/Coder, Docker, devcontainer) live in the runtime's exec namespace and are
    // claimed through the runtime with an exclusive marker create instead (claimRuntimeSpawnDir).
    // Cross-process claim (#4873): two backends on one XUM_ROOT (desktop + `xum server`) have
    // separate in-memory reservations but share the host records root, so both could probe a
    // name as free and spawn into one directory. Host-local spawns therefore hold a
    // per-workspace host file lock from the probe below until meta.json records the new
    // process as running (end of this method), after which every other backend's probe reads
    // the name as held. Holding it across the whole spawn adds no pre-spawn on-disk state, and
    // spawnProcess's own failure cleanup runs while no one else can claim the name.
    let claimLock: AsyncDisposable | null = null;
    if (spawnRecordsAreHostLocal(runtime)) {
      try {
        claimLock = await acquireProcessFileLock({
          lockPath: nodePath.join(localBgWorkspaceDir(workspaceId), SPAWN_NAME_LOCK_FILENAME),
          timeoutMs: SPAWN_NAME_LOCK_TIMEOUT_MS,
          label: "background spawn lock",
        });
      } catch (error) {
        return {
          success: false,
          error: `Failed to reserve background process name: ${getErrorMessage(error)}`,
        };
      }
    }
    await using _claimLock = claimLock;
    if (spawnRecordsAreHostLocal(runtime)) {
      let suffix = 2;
      try {
        while (
          !(await recordDirIsFree(nodePath.join(localBgWorkspaceDir(workspaceId), processId)))
        ) {
          this.reservedProcessIds.delete(processId);
          do {
            processId = `${baseId} (${suffix})`;
            suffix++;
          } while (this.idInUse(processId));
          this.reservedProcessIds.add(processId);
        }
      } catch (error) {
        // Unprobeable records root: nothing was written under this name, so the reservation
        // is safe to release.
        return {
          success: false,
          error: `Failed to reserve background process name: ${getErrorMessage(error)}`,
        };
      }
    } else {
      let suffix = 2;
      for (;;) {
        // One exec tries a batch of candidates (#5485). Every candidate is reserved before the
        // await, like processId itself, so a concurrent same-name spawn in this backend never
        // targets one of them and never releases a name this spawn claimed.
        const candidates = [processId];
        while (candidates.length < RUNTIME_SPAWN_NAME_CLAIM_BATCH) {
          let candidate: string;
          do {
            candidate = `${baseId} (${suffix})`;
            suffix++;
          } while (this.idInUse(candidate));
          this.reservedProcessIds.add(candidate);
          candidates.push(candidate);
        }
        const claim = await this.claimRuntimeSpawnDir(runtime, workspaceId, candidates);
        // Keep only the claimed name reserved (processId on error: the disposer releases it).
        const kept = typeof claim === "number" ? candidates[claim] : processId;
        for (const candidate of candidates) {
          if (candidate !== kept) this.reservedProcessIds.delete(candidate);
        }
        if (typeof claim === "number") {
          processId = kept;
          break;
        }
        if (claim !== "held") {
          // Unreachable/garbled reply: abort rather than loop forever against a dead host.
          // Releasing the reservations is safe even if a mkdir landed before the reply was
          // lost: a same-session retry then finds the directory and takes a suffix.
          return { success: false, error: claim.error };
        }
        this.reservedProcessIds.delete(processId);
        do {
          processId = `${baseId} (${suffix})`;
          suffix++;
        } while (this.idInUse(processId));
        this.reservedProcessIds.add(processId);
      }
    }

    // B2: a cleanup that sealed the workspace while this spawn waited for its name is waiting
    // for it; refuse rather than start a child that cleanup would only have to stop.
    if (this.admissionSeals.has(workspaceId)) {
      // A non-host claim already created the (empty) record directory: drop it so it neither
      // holds the name nor fails the remote crash-orphan probe closed for the archive or
      // removal that sealed the workspace.
      if (!spawnRecordsAreHostLocal(runtime)) {
        await this.releaseRuntimeSpawnDir(runtime, workspaceId, processId);
      }
      return { success: false, error: SPAWN_REFUSED_WHILE_SEALED_ERROR };
    }

    // Spawn via executor with background infrastructure
    // spawnProcess uses runtime.tempDir() internally for output directory
    const result = await spawnProcess(runtime, script, {
      cwd: config.cwd,
      workspaceId,
      processId,
      env: config.env,
      pathEnv: config.pathEnv,
      recordDirClaimed: !spawnRecordsAreHostLocal(runtime),
      sandbox: config.sandbox,
      sandboxReadPaths: config.sandboxReadPaths,
      unsetHostEnv: config.unsetHostEnv,
      waitForProcessGroup: watcher || config.waitForProcessGroup,
    });

    if (!result.success) {
      log.debug(`BackgroundProcessManager: Failed to spawn: ${result.error}`);
      // Non-host record layouts: a failed spawn may leave the record directory holding a
      // live detached process (preserved ambiguous PID echo, post-dispatch transport throw,
      // or a failed best-effort cleanup), and the local disk probe above cannot see those
      // layouts for a same-session retry. Retain the name reservation for this app session
      // so a retry of the same display name allocates a fresh directory instead of
      // truncating the survivor's output and sharing its exit marker (fail closed — the
      // only cost is a suffixed name).
      retainReservationAfterFailure = !spawnRecordsAreHostLocal(runtime);
      return { success: false, error: result.error };
    }

    const { handle, pid, outputDir } = result;
    // Process start time: stored in meta.json, shown and compared with wake origins (#7282).
    const startTime = nodeClock.nowMs();

    const proc: BackgroundProcess = {
      id: processId,
      pid,
      identity: handle.localProcess?.identity,
      workspaceId,
      outputDir,
      script,
      startTime,
      status: "running",
      handle,
      displayName: config.displayName,
      isForeground: config.isForeground ?? false,
      ...delegatedWorkField(config.delegatedWork),
      ...workspaceTurnHandleField(config.workspaceTurnHandleId),
      outputBytesRead: 0,
      shownThroughOffset: 0,
      terminalStatusShownToAgent: false,
      outputLock: new AsyncMutex(),
      getOutputCallCount: 0,
      incompleteLineBuffer: "",
    };

    try {
      await this.writeInitialMeta(proc, spawnRecordsAreHostLocal(runtime));
    } catch (error) {
      // The durable spawn record is what lets crash-orphan archive gating see this process
      // after an unclean restart — a process that cannot be recorded must not run (fail
      // closed). terminate() also writes the exit_code marker, so even this directory reads
      // as exited to the unreadable-record probe; if termination fails too, the markerless
      // directory keeps failing that probe closed.
      await handle.terminate();
      await handle.dispose();
      // Same retention rationale as the spawn-failure path above: if the termination also
      // failed (e.g. the same transport fault that broke writeMeta), a non-host record
      // directory may still hold the live process.
      retainReservationAfterFailure = !spawnRecordsAreHostLocal(runtime);
      return {
        success: false,
        error: `Failed to persist the spawn record (meta.json): ${getErrorMessage(error)}`,
      };
    }

    this.processes.set(processId, proc);

    this.armSpawnMonitor(proc, config, runtime);

    log.debug(
      `Process ${processId} spawned successfully with PID ${pid} (foreground: ${proc.isForeground})`
    );

    // Schedule auto-termination for background processes with timeout
    const timeoutSecs = config.timeoutSecs;
    if (!config.isForeground && timeoutSecs !== undefined && timeoutSecs > 0) {
      this.hostClock.setTimer(() => {
        void this.terminate(processId, { monitorDisposition: "flush" }).then((result) => {
          if (result.success) {
            log.debug(`Process ${processId} auto-terminated after ${timeoutSecs}s timeout`);
          }
        });
      }, timeoutSecs * 1000);
    }

    // Emit change event (only if background - foreground processes don't show in list)
    if (!proc.isForeground) {
      this.emitChange(workspaceId);
    }

    return { success: true, processId, outputDir, pid };
  }

  /**
   * Register a foreground process that can be sent to background.
   * Called by bash tool when starting foreground execution.
   *
   * @param workspaceId Workspace the process belongs to
   * @param toolCallId Tool call ID (for UI to identify which bash row)
   * @param script Script being executed
   * @param onBackground Callback invoked when user requests backgrounding
   * @returns Cleanup function to call when process completes
   */
  registerForegroundProcess(
    workspaceId: string,
    toolCallId: string,
    script: string,
    displayName: string,
    onBackground: () => void
  ): { unregister: () => void; addOutput: (line: string) => void } {
    const proc: ForegroundProcess = {
      workspaceId,
      toolCallId,
      script,
      displayName,
      onBackground,
      output: [],
    };
    this.foregroundProcesses.set(toolCallId, proc);
    log.debug(
      `Registered foreground process for workspace ${workspaceId}, toolCallId ${toolCallId}`
    );
    this.emitChange(workspaceId);

    return {
      unregister: () => {
        this.foregroundProcesses.delete(toolCallId);
        log.debug(`Unregistered foreground process toolCallId ${toolCallId}`);
        this.emitChange(workspaceId);
      },
      addOutput: (line: string) => {
        proc.output.push(line);
      },
    };
  }

  /**
   * Register a migrated foreground process as a tracked background process.
   *
   * Called by bash tool when migration completes, after migrateToBackground()
   * has created the output directory and started file writing.
   *
   * @param handle The BackgroundHandle from migrateToBackground()
   * @param processId The generated process ID
   * @param workspaceId Workspace the process belongs to
   * @param script Original script being executed
   * @param outputDir Directory containing output files
   * @param displayName Optional human-readable name
   */
  async registerMigratedProcess(
    handle: BackgroundHandle,
    processId: string,
    workspaceId: string,
    script: string,
    outputDir: string,
    displayName?: string,
    /**
     * exitWake: wake the owner when the process exits on its own (bash-only calls).
     * delegatedWork: BackgroundProcess.delegatedWork.
     * workspaceTurnHandleId: BackgroundProcess.workspaceTurnHandleId.
     */
    options?: { exitWake?: boolean; delegatedWork?: boolean; workspaceTurnHandleId?: string }
  ): Promise<void> {
    // Process start time: stored in meta.json, shown and compared with wake origins (#7282).
    const startTime = nodeClock.nowMs();

    const proc: BackgroundProcess = {
      id: processId,
      pid: handle.localProcess?.pid ?? 0,
      identity: handle.localProcess?.identity,
      workspaceId,
      outputDir,
      script,
      startTime,
      status: "running",
      handle,
      displayName,
      isForeground: false, // Now in background
      ...delegatedWorkField(options?.delegatedWork),
      ...workspaceTurnHandleField(options?.workspaceTurnHandleId),
      outputBytesRead: 0,
      shownThroughOffset: 0,
      terminalStatusShownToAgent: false,
      outputLock: new AsyncMutex(),
      getOutputCallCount: 0,
      incompleteLineBuffer: "",
    };

    await this.writeInitialMeta(proc, true);
    this.processes.set(processId, proc);

    // A migrated handle reads host-local files and an in-memory exit code, so it polls at the
    // local cadence whatever the runtime. Its exec records the exit, a SIGKILL of the whole
    // group included, so it needs no check of the group.
    if (options?.exitWake === true) {
      this.armExitWake(proc, MONITOR_POLL_INTERVAL_MS_LOCAL, { hostSpawn: false });
    }

    log.debug(`Migrated process ${processId} registered for workspace ${workspaceId}`);
    this.emitChange(workspaceId);
  }

  /**
   * Send a foreground process to background.
   *
   * For processes started with background infrastructure (isForeground=true in spawn):
   * - Marks as background and emits 'backgrounded' event
   *
   * For processes started via runtime.exec (tracked via registerForegroundProcess):
   * - Invokes the onBackground callback to trigger early return
   *
   * @param toolCallId The tool call ID of the bash to background
   * @returns Success status
   */
  sendToBackground(toolCallId: string): { success: true } | { success: false; error: string } {
    log.debug(`BackgroundProcessManager.sendToBackground(${toolCallId}) called`);

    const fgProc = this.foregroundProcesses.get(toolCallId);
    if (fgProc) {
      fgProc.onBackground();
      log.debug(`Foreground process toolCallId ${toolCallId} sent to background`);
      return { success: true };
    }

    return { success: false, error: "No foreground process found with that tool call ID" };
  }

  /**
   * Get all foreground tool call IDs for a workspace.
   * Returns empty array if no foreground processes are running.
   */
  getForegroundToolCallIds(workspaceId: string): string[] {
    const ids: string[] = [];
    // Check exec-based foreground processes
    for (const [toolCallId, proc] of this.foregroundProcesses) {
      if (proc.workspaceId === workspaceId) {
        ids.push(toolCallId);
      }
    }
    return ids;
  }

  // Publish to the processes map only after this write. A refresh observing an immediate
  // exit could otherwise overwrite just the start of the longer running record.
  private async writeInitialMeta(proc: BackgroundProcess, hostLocal: boolean): Promise<void> {
    const meta: BackgroundProcessMeta = {
      id: proc.id,
      pid: proc.pid,
      identity: proc.identity,
      script: proc.script,
      startTime: proc.startTime,
      status: "running",
      displayName: proc.displayName,
    };
    await proc.handle.writeMeta(JSON.stringify(meta, null, 2));
    if (this.sessions && hostLocal) proc.recordGeneration = await recordGeneration(proc.outputDir);
  }

  /**
   * Write/update meta.json for a process
   */
  private async updateMetaFile(proc: BackgroundProcess): Promise<void> {
    const meta: BackgroundProcessMeta = {
      id: proc.id,
      pid: proc.pid,
      identity: proc.identity,
      script: proc.script,
      startTime: proc.startTime,
      status: proc.status,
      exitCode: proc.exitCode,
      exitTime: proc.exitTime,
    };
    const metaJson = JSON.stringify(meta, null, 2);

    await proc.handle.writeMeta(metaJson);
    // Keep live evidence in the shared temp root for older backends. Only an observed
    // exit (including group drain), never a best-effort kill, earns a durable receipt.
    // Do not recreate a removed session. A failed write just leaves review necessary.
    if (this.sessions && proc.recordGeneration && meta.status === "exited") {
      try {
        const path = await this.exitReceiptsPath(proc.workspaceId);
        await using file = await openRecordFile(
          path,
          constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
        );
        await file.write(`${proc.recordGeneration}\n`);
      } catch (error) {
        log.debug(`Could not retain background exit receipt: ${getErrorMessage(error)}`);
      }
    }
  }

  private async exitReceiptsPath(workspaceId: string): Promise<string> {
    assert(this.sessions, "Exit receipts need a workspace session");
    const dir = await realpathKeepingBackslash(this.sessions.getSessionDir(workspaceId));
    return nodePath.join(dir, "background-exits");
  }

  private async readExitReceipts(workspaceId: string): Promise<Set<string>> {
    try {
      const raw = await readRecordFile(await this.exitReceiptsPath(workspaceId));
      return new Set(raw.split("\n"));
    } catch {
      return new Set();
    }
  }

  /** Return the in-memory process without probing its runtime handle. */
  peekProcess(processId: string): BackgroundProcess | null {
    return this.processes.get(processId) ?? null;
  }

  /**
   * Get a background process by ID.
   * Refreshes status if the process is still marked as running.
   */
  async getProcess(processId: string): Promise<BackgroundProcess | null> {
    log.debug(`BackgroundProcessManager.getProcess(${processId}) called`);
    const proc = this.processes.get(processId);
    if (!proc) return null;

    // Refresh status if still running (exit code null = still running)
    if (proc.status === "running") {
      const exitCode = await proc.handle.getExitCode();
      if (exitCode !== null) {
        log.debug(`Background process ${proc.id} has exited`);
        proc.status = "exited";
        proc.exitCode = exitCode;
        // Record time: wall clock until #7282 moves its consumers to HostClock.
        proc.exitTime = nodeClock.nowMs();
        await this.updateMetaFile(proc).catch((err: unknown) => {
          log.debug(
            `BackgroundProcessManager: Failed to update meta.json: ${getErrorMessage(err)}`
          );
        });
        this.emitChange(proc.workspaceId);
      }
    }

    return proc;
  }

  /**
   * Register a read that same-process monitor delivery must wait for. Unfiltered reads participate
   * because they can advance the shown frontier. Filtered task_await reads also participate so the
   * wake cannot interrupt the await that is already watching this process; after the await settles,
   * the unchanged frontier still allows filtered-out matched output to wake the agent.
   */
  private trackMonitorWakeBlockingRead(
    proc: BackgroundProcess,
    filter: string | undefined,
    noteToolName: string | undefined
  ): Disposable {
    if (filter && noteToolName !== "task_await" && noteToolName !== "job_await") {
      return { [Symbol.dispose]: () => undefined };
    }
    let resolve!: () => void;
    const settled = new Promise<void>((r) => {
      resolve = r;
    });
    proc.monitorWakeBlockingReadSettled = settled;
    return {
      [Symbol.dispose]: () => {
        // A later read only starts after this one releases outputLock, so the field is still ours.
        if (proc.monitorWakeBlockingReadSettled === settled) {
          proc.monitorWakeBlockingReadSettled = undefined;
        }
        resolve();
      },
    };
  }

  /**
   * Snapshot whether same-process monitor delivery is currently blocked by an output read. Returning
   * the blocking promise lets the workspace defer only this process's wake while continuing to
   * deliver unrelated monitor matches from the same workspace.
   *
   * `originNotAfterMs` binds the answer to the process instance that produced the wake. Process IDs
   * are reclaimed across restarts, so a newer instance must not suppress an older instance's wake.
   */
  pullMonitorWakeSignals(ownerWorkspaceId: string): readonly BashMonitorProcessSnapshot[] {
    const snapshots: BashMonitorProcessSnapshot[] = [];
    for (const proc of this.processes.values()) {
      const monitor = proc.monitor;
      if (proc.workspaceId !== ownerWorkspaceId || monitor == null) continue;
      // Offsets only: the wake prompt carries no process output (see bashMonitorWakeReconciler).
      const throughOffset = pendingMatchOffset(monitor, proc.shownThroughOffset);
      snapshots.push({
        processId: proc.id,
        taskId: monitor.armMetadata.taskId,
        ownerWorkspaceId: proc.workspaceId,
        ...(proc.displayName !== undefined ? { displayName: proc.displayName } : {}),
        filter: monitor.filter,
        filterExclude: monitor.exclude,
        script: boundBashMonitorRegistryScript(proc.script),
        createdAt: monitor.armMetadata.createdAt,
        ...(monitor.armMetadata.exitWake != null ? { exitWake: monitor.armMetadata.exitWake } : {}),
        ...delegatedWorkField(monitor.armMetadata.delegatedWork),
        // From the process, never the registry row: a restarted process has none.
        ...workspaceTurnHandleField(proc.workspaceTurnHandleId),
        ...(throughOffset != null ? { match: { throughOffset } } : {}),
        ...(monitor.settlementDisposition != null
          ? {
              terminal: {
                status: monitor.settlementDisposition.status,
                ...(monitor.settlementDisposition.exitCode !== undefined
                  ? { exitCode: monitor.settlementDisposition.exitCode }
                  : {}),
                settledAt: monitor.settlementDisposition.settledAt,
                wakeOnExit: monitor.settlementDisposition.wakeOnExit,
                terminalStatusShown: monitor.settlementDisposition.terminalStatusShown,
                ...(monitor.settlementDisposition.matchedThroughOffset != null
                  ? { matchedThroughOffset: monitor.settlementDisposition.matchedThroughOffset }
                  : {}),
              },
            }
          : {}),
        retired: monitor.stopped,
        durable: monitor.armMetadata.durable,
        matchesCount: monitor.matchesCount,
      });
    }
    return snapshots;
  }

  acknowledgeMonitorWake(
    processId: string,
    originNotAfterMs: number,
    matchedThroughOffset?: number,
    terminalSettledAt?: string
  ): void {
    if (matchedThroughOffset != null) {
      this.dropMonitorMatchedLineBatchesThrough(processId, originNotAfterMs, matchedThroughOffset);
    }
    if (terminalSettledAt != null) {
      const proc = this.processes.get(processId);
      if (
        proc != null &&
        proc.startTime <= originNotAfterMs &&
        proc.monitor?.settlementDisposition?.settledAt === terminalSettledAt
      ) {
        proc.monitor.settlementDisposition = undefined;
      }
    }
  }

  dropRetiredMonitor(processId: string, createdAt: string): void {
    const proc = this.processes.get(processId);
    if (proc?.monitor?.stopped && proc.monitor.armMetadata.createdAt === createdAt) {
      proc.monitor = undefined;
    }
  }

  dropMonitorMatchedLineBatchesThrough(
    processId: string,
    originNotAfterMs: number,
    matchedThroughOffset: number
  ): void {
    const proc = this.processes.get(processId);
    if (proc == null || !(proc.startTime <= originNotAfterMs)) return;
    const monitor = proc.monitor;
    if (monitor == null) return;
    monitor.retainedMatches = monitor.retainedMatches.filter(
      (batch) => batch.matchedThroughOffset > matchedThroughOffset
    );
  }

  getMonitorWakeDeliveryState(
    processId: string,
    originNotAfterMs?: number
  ): Promise<MonitorWakeDeliveryState | undefined> {
    const proc = this.processes.get(processId);
    if (proc == null || (originNotAfterMs != null && !(proc.startTime <= originNotAfterMs))) {
      return Promise.resolve(undefined);
    }
    if (proc.monitorWakeBlockingReadSettled) {
      return Promise.resolve({
        status: "blocked",
        readSettled: proc.monitorWakeBlockingReadSettled,
      });
    }
    return Promise.resolve({
      status: "settled",
      shownThroughOffset: proc.shownThroughOffset,
      terminalStatusShown: proc.terminalStatusShownToAgent,
      // Same start offset getOutput uses (shownRegionStart): bytes the cursor moved past but kept
      // buffered are still unread.
      readCursorOffset: proc.outputBytesRead - Buffer.byteLength(proc.incompleteLineBuffer, "utf8"),
      ...(proc.monitor != null ? { outputThroughOffset: proc.monitor.lastReadOffset } : {}),
    });
  }

  /**
   * The shown-frontier after all same-process blocking reads settle. Kept as a convenience for
   * callers that need the final value rather than a non-blocking delivery decision.
   */
  async getSettledShownThroughOffset(
    processId: string,
    originNotAfterMs?: number
  ): Promise<number | undefined> {
    while (true) {
      const state = await this.getMonitorWakeDeliveryState(processId, originNotAfterMs);
      if (state == null) return undefined;
      if (state.status === "settled") return state.shownThroughOffset;
      await state.readSettled;
    }
  }

  /**
   * Get incremental output from a background process.
   * Returns only NEW output since the last call (tracked per process).
   * @param processId Process ID to get output from
   * @param filter Optional regex pattern to filter output lines (non-matching lines are discarded permanently)
   * @param filterExclude When true, invert filter to exclude matching lines instead of keeping them
   * @param timeout Seconds to wait for output if none available (default 0 = non-blocking)
   * @param abortSignal Optional signal to abort waiting early (e.g., when stream is cancelled)
   * @param workspaceId Optional caller workspace ID for output-consumption attribution
   * @param noteToolName Optional tool name to use in polling guidance notes
   * @param hasQueuedMessages Live caller queue decision; returning true interrupts only this wait
   */
  async getOutput(
    processId: string,
    filter?: string,
    filterExclude?: boolean,
    timeout?: number,
    abortSignal?: AbortSignal,
    workspaceId?: string,
    noteToolName?: string,
    hasQueuedMessages?: (dispatchMode?: "tool-end" | "turn-end") => boolean
  ): Promise<
    | {
        success: true;
        status: "running" | "exited" | "killed" | "failed" | "interrupted";
        output: string;
        exitCode?: number;
        elapsed_ms: number;
        note?: string;
      }
    | { success: false; error: string }
  > {
    const timeoutSecs = Math.max(timeout ?? 0, 0);
    log.debug(
      `BackgroundProcessManager.getOutput(${processId}, filter=${filter ?? "none"}, exclude=${filterExclude ?? false}, timeout=${timeoutSecs}s) called`
    );

    // Validate: filter_exclude requires filter
    if (filterExclude && !filter) {
      return { success: false, error: "filter_exclude requires filter to be set" };
    }

    const proc = await this.getProcess(processId);
    if (!proc) {
      return { success: false, error: `Process not found: ${processId}` };
    }

    // Acquire per-process mutex to serialize concurrent getOutput() calls.
    // This prevents race conditions where parallel tool calls both read from
    // the same offset before either updates the read position.
    await using _lock = await proc.outputLock.acquire();

    // Register reads that same-process monitor delivery must not race. This includes filtered
    // task_await calls even though they do not advance shownThroughOffset: the wake waits for the
    // await to settle, then remains deliverable if its matched output was filtered out.
    using _readTracker = this.trackMonitorWakeBlockingRead(proc, filter, noteToolName);

    // Track call count for polling detection. Reading what a capped read left unread is paging,
    // not polling, so it does not count.
    if (proc.lastReadCapped !== true && !proc.incompleteLineBuffer.includes("\n")) {
      proc.getOutputCallCount++;
    }
    const callCount = proc.getOutputCallCount;

    log.debug(
      `BackgroundProcessManager.getOutput: proc.outputDir=${proc.outputDir}, offset=${proc.outputBytesRead}, callCount=${callCount}`
    );

    // Pre-compile regex if filter is provided
    let filterRegex: RegExp | undefined;
    if (filter) {
      try {
        filterRegex = new RegExp(filter);
      } catch (e) {
        return { success: false, error: `Invalid filter regex: ${getErrorMessage(e)}` };
      }
    }
    const keepLine = (line: string) =>
      !filterRegex || filterRegex.test(line) !== (filterExclude === true);
    // A split line's stored decision holds only under the filter that made it: an unfiltered
    // read after a filtered one must not skip the tail of a line that filter dropped.
    const lineFilter = filterKey(filter, filterExclude);
    if (proc.unreadLineFilter !== lineFilter) proc.unreadLineDecision = undefined;
    proc.unreadLineFilter = lineFilter;

    const startTime = this.hostClock.nowMs();
    // File offset where this read's processable content begins (start cursor minus the buffered
    // output that cursor already advanced past). Used below to detect a gap left by a prior
    // filtered read so the shown-frontier never jumps over lines this read never showed.
    const shownRegionStart =
      proc.outputBytesRead - Buffer.byteLength(proc.incompleteLineBuffer, "utf8");
    const window = await this.readOutputWindow(proc, {
      keepLine,
      filtered: filterRegex != null,
      filterExclude: filterExclude === true,
      timeoutMs: timeoutSecs * 1000,
      abortSignal,
      hasQueuedMessages,
    });
    if (window == null) {
      return {
        success: true,
        status: "interrupted",
        output: "(waiting interrupted)",
        elapsed_ms: this.hostClock.nowMs() - startTime,
      };
    }
    const currentStatus = window.status;

    // On exit at the end of the file, include the incomplete line; otherwise keep it buffered.
    // The page also leaves everything past the per-read cap buffered for the next call.
    const page = takeBackgroundOutputPage(
      window.pending,
      currentStatus !== "running",
      window.reachedEnd,
      window.decision,
      keepLine
    );
    // Capped too when output.log goes on past the window.
    const capped = page.capped === true || !window.reachedEnd;
    proc.incompleteLineBuffer = page.unread;
    proc.unreadLineDecision = page.unreadLineDecision;
    proc.lastReadCapped = capped;
    // What stays in memory plus what output.log holds past the cursor.
    const unreadBytes =
      Buffer.byteLength(page.unread, "utf8") + Math.max(window.fileSize - proc.outputBytesRead, 0);
    const shownThroughOffsetBeforeRead = proc.shownThroughOffset;
    const terminalStatusShownBeforeRead = proc.terminalStatusShownToAgent;

    // Wake suppression must track what the OWNER workspace's agent saw: task_await lets an
    // ancestor workspace read a descendant agent's bash task, and marking the frontier or
    // terminal status shown on such a cross-workspace read would suppress the owner's wake even
    // though the owning agent never saw the report (it would stay idle instead of resuming).
    // A missing workspaceId (internal/test callers; both model-visible tools pass one) counts as
    // the owner: over-marking there can only suppress, so default to the historical behavior.
    const consumerIsOwner = workspaceId == null || workspaceId === proc.workspaceId;

    // A read that reports a terminal status has shown the settlement to the agent — filtered or
    // not (status/exitCode are never filtered out of tool results, and the exit drain above
    // returned all remaining output). getOutput's only callers are model-visible (task_await and
    // bash_output); UI previews go through peekOutput/list, which never mark.
    if (currentStatus !== "running" && consumerIsOwner) {
      proc.terminalStatusShownToAgent = true;
    }

    // Advance the monitor's "shown through" mark only on unfiltered reads. A filtered read may have
    // dropped matched lines, so it must not count as having shown them. End-of-last-complete-line =
    // read cursor minus the trailing fragment we just buffered (cleared, hence 0, on exit). Offsets
    // only grow; Math.max guards against any out-of-order/partial call regressing the mark.
    //
    // Contiguity guard: outputBytesRead is a shared cursor that *filtered* reads also advance while
    // dropping non-matching complete lines. If a prior filtered read consumed lines past our last
    // shown frontier, this read starts beyond that frontier (shownRegionStart > shownThroughOffset)
    // and those skipped lines were never shown to the agent. Advancing across that gap would let a
    // wake for filtered-out output be wrongly suppressed, so only advance when this read's content
    // is contiguous with the frontier. A gap pins the frontier low (safe: it can only over-wake).
    if (!filter && consumerIsOwner && shownRegionStart <= proc.shownThroughOffset) {
      const shownThrough =
        proc.outputBytesRead - Buffer.byteLength(proc.incompleteLineBuffer, "utf8");
      proc.shownThroughOffset = Math.max(proc.shownThroughOffset, shownThrough);
      this.checkpointShownMatch(proc, shownThroughOffsetBeforeRead);
    }

    log.debug(
      `BackgroundProcessManager.getOutput: read through offset ${proc.outputBytesRead}, returnedChars=${page.output.length}, capped=${capped}`
    );

    if (
      proc.shownThroughOffset > shownThroughOffsetBeforeRead ||
      (proc.terminalStatusShownToAgent && !terminalStatusShownBeforeRead)
    ) {
      // A wake can queue between sequential task_await reads. Notify the workspace after each
      // frontier advance so it can retract that queued wake before the next turn accepts it.
      // The terminal-shown transition emits too: a filtered post-exit read or a zero-output exit
      // never advances the offset, yet must still retract a queued settlement wake.
      this.emit("output:shown", proc.workspaceId, {
        processId: proc.id,
        processStartTime: proc.startTime,
        shownThroughOffset: proc.shownThroughOffset,
        terminalStatusShown: proc.terminalStatusShownToAgent,
      });
    }

    const pollingToolName = noteToolName ?? "bash_output";
    // A capped read must say how to read the rest; polling advice would contradict it.
    const note = capped
      ? formatCappedReadNote(
          processId,
          unreadBytes,
          page.unreadLineDecision === "kept",
          pollingToolName,
          filter,
          filterExclude
        )
      : formatPollingNote(callCount, filterExclude, currentStatus === "running", pollingToolName);

    return {
      success: true,
      status: currentStatus,
      output: page.output,
      exitCode:
        currentStatus !== "running"
          ? ((await this.getProcess(processId))?.exitCode ?? undefined)
          : undefined,
      elapsed_ms: this.hostClock.nowMs() - startTime,
      note: appendDecidedOnHeadNote(note, filterRegex != null, [window, page]),
    };
  }

  /**
   * getOutput's read: what earlier reads left unread, then output.log from the cursor, in
   * bounded handle reads (see MAX_RETAINED_UNREAD_BYTES), until there is output to return, the
   * process ends, or the timeout elapses. Returns null when interrupted; the output read so far
   * then stays buffered for the next call.
   */
  private async readOutputWindow(
    proc: BackgroundProcess,
    options: OutputWaitOptions
  ): Promise<OutputWindow | null> {
    const startTime = this.hostClock.nowMs();
    const window: OutputWindow = {
      pending: proc.incompleteLineBuffer,
      decision: proc.unreadLineDecision,
      reachedEnd: true,
      fileSize: proc.outputBytesRead,
      status: proc.status,
      sawCompleteLine: false,
      decidedOnHead: false,
    };
    const isInterrupted = () => this.isWaitInterrupted(options);

    // Blocking wait loop: poll for output up to the timeout
    while (true) {
      if (!(await readOutputStep(proc, window, options, isInterrupted))) {
        return keepInterruptedWindow(proc, window);
      }
      window.status = await this.refreshedStatus(proc);
      if (!options.filtered && lineRunsOnInWindow(window)) continue;
      if (windowHasOutputToReturn(window, options)) break;
      if (nextWaitStep(window, this.hostClock.nowMs() - startTime, options.timeoutMs) === "stop")
        break;
      if (isInterrupted()) return keepInterruptedWindow(proc, window);
      await sleepMs(this.hostClock, OUTPUT_POLL_INTERVAL_MS);
    }
    await drainAfterExit(proc, window, this.hostClock);
    return window;
  }

  /** The process status, refreshed (an exit may have been recorded since `proc` was read). */
  private async refreshedStatus(proc: BackgroundProcess): Promise<BackgroundProcess["status"]> {
    return (await this.getProcess(proc.id))?.status ?? proc.status;
  }

  /** True when the user sent a message or the caller stopped waiting. */
  private isWaitInterrupted(options: OutputWaitOptions): boolean {
    if (options.abortSignal?.aborted === true) return true;
    return options.hasQueuedMessages?.("tool-end") === true;
  }

  /**
   * Peek output from a background process without advancing its incremental cursor.
   *
   * Used by the UI to display buffered output for background bashes. Unlike getOutput(),
   * this must NOT mutate proc.outputBytesRead/proc.incompleteLineBuffer (which are used by
   * bash_output + task_await).
   */
  async peekOutput(
    processId: string,
    options?: { fromOffset?: number; tailBytes?: number }
  ): Promise<
    | {
        success: true;
        status: "running" | "exited" | "killed" | "failed";
        output: string;
        nextOffset: number;
        truncatedStart: boolean;
      }
    | { success: false; error: string }
  > {
    const fromOffset = options?.fromOffset;
    const tailBytesRaw = options?.tailBytes;

    log.debug(
      `BackgroundProcessManager.peekOutput(${processId}, fromOffset=${fromOffset ?? "tail"}, tailBytes=${tailBytesRaw ?? DEFAULT_BACKGROUND_BASH_TAIL_BYTES}) called`
    );

    if (fromOffset !== undefined && (!Number.isFinite(fromOffset) || fromOffset < 0)) {
      return { success: false, error: `Invalid fromOffset: ${fromOffset}` };
    }

    const tailBytes = tailBytesRaw ?? DEFAULT_BACKGROUND_BASH_TAIL_BYTES;
    if (!Number.isFinite(tailBytes) || tailBytes <= 0) {
      return { success: false, error: `Invalid tailBytes: ${String(tailBytesRaw)}` };
    }
    const clampedTailBytes = Math.min(tailBytes, MAX_BACKGROUND_BASH_TAIL_BYTES);

    const proc = await this.getProcess(processId);
    if (!proc) {
      return { success: false, error: `Process not found: ${processId}` };
    }

    let offset = fromOffset;
    let truncatedStart = false;

    if (offset === undefined) {
      const fileSizeBytes = await proc.handle.getOutputFileSize();
      offset = computeTailStartOffset(fileSizeBytes, clampedTailBytes);
      truncatedStart = offset > 0;
    }

    const result = await proc.handle.readOutput(offset);
    assert(
      result.newOffset >= offset,
      `BackgroundHandle.readOutput returned newOffset < offset (offset=${offset}, newOffset=${result.newOffset})`
    );

    return {
      success: true,
      status: proc.status,
      output: result.content,
      nextOffset: result.newOffset,
      truncatedStart,
    };
  }

  getRestartBlockingProcessCount(durableMonitorGenerations?: ReadonlyMap<string, string>): number {
    let count = 0;
    for (const process of this.processes.values()) {
      if (process.status !== "running") continue;
      if (
        !process.isForeground &&
        process.monitor != null &&
        !process.monitor.stopped &&
        // Registry recovery cannot restore match lines awaiting flush or wake acceptance.
        process.monitor.pendingLines.length === 0 &&
        process.monitor.retainedMatches.length === 0 &&
        durableMonitorGenerations?.get(process.id) === process.monitor.armMetadata.createdAt
      ) {
        continue;
      }
      count++;
    }
    return count;
  }

  /**
   * Synchronous snapshot: whether any tracked background (non-foreground) process for the
   * workspace is still marked running. Statuses refresh lazily (see list()), so a just-exited
   * process may briefly read as running; archive admission gates treat that as fail-safe
   * over-refusal — callers wanting fresh statuses should await list() first.
   */
  hasRunningBackgroundProcesses(workspaceId: string): boolean {
    assert(workspaceId.length > 0, "hasRunningBackgroundProcesses requires workspaceId");
    return Array.from(this.processes.values()).some(
      (p) => !p.isForeground && p.workspaceId === workspaceId && p.status === "running"
    );
  }

  /**
   * Crash-orphan probe: whether a durable spawn record shows a still-running process for this
   * workspace that this manager does not track. Processes run under nohup/setsid, so they
   * survive an unclean app shutdown while the in-memory map resets; without this probe the
   * archive gates would report "no background processes" after a restart and a model-driven
   * snapshot archive could remove the checkout while the surviving process still writes to it.
   * The spawn layout persists per-process meta.json plus an exit_code file written by the
   * wrapper's exit trap even when the app is gone, so orphans stay detectable: a record still
   * marked running with no exit_code file and a live PID fails the gate closed. A record with
   * the process_group marker (BG_PROCESS_GROUP_FILENAME) also fails it while its group has a
   * live process, with or without exit_code.
   *
   * Host filesystem only: remote (SSH/Docker) spawn records live on the remote host, and the
   * checkout-deletion hazard this guards is limited to local managed worktrees. Devcontainer
   * records live inside the container under `<workspace>/.xum/tmp` — host-visible through the
   * workspace bind mount — so callers pass that root via extraRecordDirs; its PIDs are
   * container-namespace and cannot be probed from the host, so markerless records remain unknown.
   * Qualified host identity detects retired processes and PID reuse. Legacy live PIDs still block deletion.
   * Unknown records also block automatic mutation. Only explicit user consent can bypass that uncertainty.
   */
  async hasOrphanedRunningBackgroundProcesses(
    workspaceId: string,
    options?: { extraRecordDirs?: string[] }
  ): Promise<boolean> {
    return (await this.getOrphanedBackgroundProcessBlockers(workspaceId, options)).length > 0;
  }

  /** Report live and unknown records without deleting evidence or signaling untracked processes. */
  async getOrphanedBackgroundProcessBlockers(
    workspaceId: string,
    options?: { extraRecordDirs?: string[] }
  ): Promise<WorkspaceBackgroundProcessBlocker[]> {
    assert(workspaceId.length > 0, "getOrphanedBackgroundProcessBlockers requires workspaceId");
    const candidates: Array<{
      dir: string;
      pidsAreHostNamespace: boolean;
      skipTrackedNames: boolean;
    }> = [
      // Local spawns and (in production) migrations: the shared host root.
      { dir: localBgWorkspaceDir(workspaceId), pidsAreHostNamespace: true, skipTrackedNames: true },
      // This manager's own migrations (bgOutputDir is the shared root in production).
      {
        dir: nodePath.join(this.bgOutputDir, workspaceId),
        pidsAreHostNamespace: true,
        skipTrackedNames: true,
      },
      // Builds before the shared root migrated under os.tmpdir() (macOS /var/folders/...,
      // TMPDIR): keep their live commands visible across an upgrade. Nothing this manager tracks
      // lives here unless it is also one of the roots above (deduplicated below, first wins), so
      // a tracked name must not hide another backend's same-named record.
      {
        dir: nodePath.join(legacyMigratedBgRecordsRoot(), workspaceId),
        pidsAreHostNamespace: true,
        skipTrackedNames: false,
      },
      ...(options?.extraRecordDirs ?? []).map((dir) => ({
        dir,
        pidsAreHostNamespace: false,
        skipTrackedNames: true,
      })),
    ];
    // Deduplicate by filesystem identity, not spelling: TMPDIR=/private/tmp on macOS (where
    // /tmp -> /private/tmp) names the shared root again, and rescanning it without the tracked
    // name skip would read this manager's own migrated command as foreign evidence.
    const seen = new Set<string>();
    const blockers: WorkspaceBackgroundProcessBlocker[] = [];
    for (const root of candidates) {
      const identity = await realpathKeepingBackslash(root.dir).catch(() =>
        nodePath.resolve(root.dir)
      );
      if (seen.has(identity)) continue;
      seen.add(identity);
      blockers.push(
        ...(await this.recordRootBlockers(
          workspaceId,
          root.dir,
          root.pidsAreHostNamespace,
          root.skipTrackedNames
        ))
      );
    }
    return blockers;
  }

  private armSpawnMonitor(
    proc: BackgroundProcess,
    config: {
      displayName: string;
      monitor?: BackgroundProcessMonitorConfig;
      exitWake?: boolean;
    },
    runtime: Runtime
  ): void {
    if (proc.isForeground) return;
    // The fast tick is only affordable when the handle probes host-local record files with
    // fs (see spawnProcess); devcontainer records need a docker exec per probe, so they
    // poll at the remote cadence like SSH.
    const pollIntervalMs = spawnRecordsAreHostLocal(runtime)
      ? MONITOR_POLL_INTERVAL_MS_LOCAL
      : MONITOR_POLL_INTERVAL_MS_REMOTE;
    if (config.monitor) {
      const armMetadata: MonitorArmedPayload = {
        processId: proc.id,
        taskId: `bash:${proc.id}`,
        workspaceId: proc.workspaceId,
        displayName: config.displayName,
        filter: config.monitor.filter,
        filterExclude: config.monitor.exclude,
        script: proc.script,
        // Record time: wall clock until #7282 moves its consumers to HostClock.
        createdAt: new Date(nodeClock.nowMs()).toISOString(),
        ...delegatedWorkField(proc.delegatedWork),
        ...(config.monitor.durable != null
          ? {
              durable: {
                ...config.monitor.durable,
                outputDir: proc.outputDir,
                spawned: { pid: proc.pid, identity: proc.identity, startTime: proc.startTime },
              },
            }
          : {}),
      };
      proc.monitor = this.createMonitorState(config.monitor, { pollIntervalMs, armMetadata });
      this.startMonitorTail(proc);
      // spawn() is the only place a filter monitor is ever armed (registerMigratedProcess arms
      // only exit wakes, which are not persisted), so this single emit keeps the persisted
      // armed-monitor registry complete.
      this.emit("monitor:armed", proc.workspaceId, armMetadata);
    } else if (config.exitWake === true) {
      // A bash call passes one or the other; a filter monitor takes precedence because it
      // already wakes at settlement unless wake_on_exit=false said not to.
      this.armExitWake(proc, pollIntervalMs, { hostSpawn: spawnRecordsAreHostLocal(runtime) });
    }
  }

  /**
   * Arms a bash-only exit wake. It stays in memory: no "monitor:armed", no registry record.
   * `hostSpawn`: a spawn whose record is host-local, written by a wrapper Xum can check here.
   */
  private armExitWake(
    proc: BackgroundProcess,
    pollIntervalMs: number,
    options: { hostSpawn: boolean }
  ): void {
    const armMetadata: MonitorArmedPayload = {
      processId: proc.id,
      taskId: `bash:${proc.id}`,
      workspaceId: proc.workspaceId,
      ...(proc.displayName !== undefined ? { displayName: proc.displayName } : {}),
      filter: EXIT_WAKE_MONITOR_CONFIG.filter,
      filterExclude: EXIT_WAKE_MONITOR_CONFIG.exclude,
      script: proc.script,
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      createdAt: new Date(nodeClock.nowMs()).toISOString(),
      ...delegatedWorkField(proc.delegatedWork),
      exitWake: {
        // A command moved from a remote exec records pid 0: Xum has no process group to name.
        ...(proc.pid > 0 ? { pid: proc.pid } : {}),
        logPath: backgroundOutputLogPath(proc.outputDir),
      },
    };
    proc.monitor = this.createMonitorState(EXIT_WAKE_MONITOR_CONFIG, {
      pollIntervalMs,
      armMetadata,
    });
    if (options.hostSpawn && proc.pid > 0) {
      proc.monitor.hostSpawnRecord = {
        processGroup: proc.pid,
        exitCodePath: nodePath.join(proc.outputDir, BG_EXIT_CODE_FILENAME),
      };
    }
    this.startMonitorTail(proc);
  }

  /**
   * A user Stop ends this exit wake for good: the process keeps running and never wakes its
   * owner, even if it already exited and its wake is still undelivered. `createdAt` names the
   * generation the Stop saw, so a newer process under the same ID keeps its wake.
   */
  cancelExitWake(processId: string, createdAt: string): void {
    const proc = this.processes.get(processId);
    const monitor = proc?.monitor;
    if (proc == null || monitor == null || watchesOutput(monitor)) return;
    if (monitor.armMetadata.createdAt !== createdAt) return;
    this.cancelMonitor(proc);
  }

  // Temp cleaners unlink the files but leave a newly modified directory. Only an exact
  // receipt for an empty host directory can clear it, never partial or live evidence.
  private emptyRecordExitProbe(workspaceId: string, hostLocal: boolean) {
    let exits: Set<string> | undefined;
    return async (recordPath: string): Promise<boolean> => {
      if (!this.sessions || !hostLocal) return false;
      exits ??= await this.readExitReceipts(workspaceId);
      if (exits.size === 0) return false;
      const key = await recordGeneration(recordPath);
      if (!key || !exits.has(key)) return false;
      return (await fsPromises.readdir(recordPath).catch(() => undefined))?.length === 0;
    };
  }

  private async recordRootBlockers(
    workspaceId: string,
    workspaceDir: string,
    pidsAreHostNamespace: boolean,
    skipTrackedNames: boolean
  ): Promise<WorkspaceBackgroundProcessBlocker[]> {
    let entries: Dirent[];
    try {
      entries = await fsPromises.readdir(workspaceDir, { withFileTypes: true });
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) return [];
      return [
        {
          workspaceId,
          processId: "(process records)",
          recordPath: workspaceDir,
          state: "unknown",
          reason: "The process records cannot be read.",
        },
      ];
    }
    const tracked = [...this.processes.values()].filter((proc) => proc.workspaceId === workspaceId);
    const trackedNames = new Set(tracked.map((proc) => proc.id));
    const trackedPids = new Set(tracked.map((proc) => proc.pid));
    const blockers: WorkspaceBackgroundProcessBlocker[] = [];
    const verifiedExit = this.emptyRecordExitProbe(workspaceId, pidsAreHostNamespace);
    for (const entry of entries.filter((entry) => entry.isDirectory())) {
      if (skipTrackedNames && trackedNames.has(entry.name)) continue;
      const recordPath = nodePath.join(workspaceDir, entry.name);
      const activity = await this.inspectOrphanRecord(
        recordPath,
        pidsAreHostNamespace,
        trackedPids
      );
      if (activity == null) continue;
      if (activity.state === "unknown" && (await verifiedExit(recordPath))) continue;
      blockers.push({ workspaceId, processId: entry.name, recordPath, ...activity });
    }
    return blockers;
  }

  private async inspectOrphanRecord(
    recordPath: string,
    pidsAreHostNamespace: boolean,
    trackedPids: ReadonlySet<number>
  ): Promise<Pick<WorkspaceBackgroundProcessBlocker, "state" | "reason"> | undefined> {
    // Only an exit marker or process death proves settlement after a crash. The wrapper of a
    // record that exits with its group writes exit_code when the script ends, while what the
    // script started runs on.
    const hasExit = await recordFileExists(recordPath, BG_EXIT_CODE_FILENAME);
    if (hasExit && !(await recordFileExists(recordPath, BG_PROCESS_GROUP_FILENAME))) {
      return undefined;
    }
    // Empty directories can also belong to a migration that crashes before its first write.
    const raw = await fsPromises
      .readFile(nodePath.join(recordPath, BG_META_FILENAME), "utf-8")
      .catch(() => "");
    const meta = parseSpawnRecordMeta(raw);
    if (meta == null) {
      return this.inspectDamagedRecord(recordPath, raw, hasExit && pidsAreHostNamespace);
    }
    if (["exited", "killed", "failed"].includes(meta.status)) return undefined;
    if (meta.status !== "running")
      return { state: "unknown", reason: "The process status is invalid." };
    if (!pidsAreHostNamespace)
      return { state: "unknown", reason: "The process runs in a container PID namespace." };
    if (meta.pid <= 1)
      return { state: "unknown", reason: "The process has no recorded operating-system PID." };
    if (trackedPids.has(meta.pid)) return undefined;
    return this.inspectOrphanPid(meta, recordPath);
  }

  /**
   * Kill a crash orphan. After a crash no handle exists, so terminate() cannot reach the process,
   * and a restarted durable watcher would run beside its old copy. `spawned` is the pid and
   * identity the caller kept from the spawn where sandboxed commands cannot write: the spawn
   * record under outputDir can be rewritten by them, so it never names the process to signal.
   * Signals only when that identity proves the process still runs; "unknown" means it cannot be
   * proved, and nothing is signaled, or the OS refused a signal.
   */
  async killOrphanRecord(
    processId: string,
    outputDir: string,
    spawned: SpawnedProcess
  ): Promise<"tracked" | "settled" | "killed" | "unknown"> {
    assert(nodePath.isAbsolute(outputDir), "killOrphanRecord requires an absolute outputDir");
    // Ids start over with each manager: after a restart another workspace's run can hold this one.
    if (this.processes.get(processId)?.outputDir === outputDir) return "tracked";
    const orphan = await this.provenOrphan(spawned);
    if (typeof orphan === "string") return orphan;
    return await killProcessGroupWithGrace(orphan.pid, this.hostClock);
  }

  /** The running process a spawn's identity proves, or why it proves none. */
  private async provenOrphan(
    spawned: SpawnedProcess
  ): Promise<SpawnRecordMeta | "settled" | "unknown"> {
    // A spawn without an identity cannot tell its process from one that reused the pid.
    if (spawned.identity == null) return "unknown";
    const orphan: SpawnRecordMeta = { ...spawned, status: "running" };
    // Orphan records have no live owner token here, even when a restarted backend reuses their PID.
    const verdict = judgeHolder({ pid: orphan.pid, identity: orphan.identity }, false);
    // A gone leader can leave group members running. Nothing proves they are the spawn's (the pid,
    // and so the group ID, may have been reused), so they are not signaled.
    if (verdict.dead) return (await groupRuns(orphan, verdict.dead)) ? "unknown" : "settled";
    if (verdict.running !== true) return "unknown";
    return (await recordStillNamesItsProcess(orphan)) ? orphan : "unknown";
  }

  private async inspectDamagedRecord(
    recordPath: string,
    raw: string,
    hasHostGroupExit: boolean
  ): Promise<Pick<WorkspaceBackgroundProcessBlocker, "state" | "reason"> | undefined> {
    if (hasHostGroupExit) {
      const recovered = overlappingMigration(raw, nodePath.basename(recordPath));
      // Even a complete exit record is not proof that a surviving child has stopped.
      if (recovered != null) return this.inspectOrphanPid(recovered, recordPath);
    }
    return {
      state: "unknown",
      reason: "Process metadata or exit information is missing or unreadable.",
    };
  }

  private async inspectOrphanPid(
    holder: HolderEvidence,
    recordPath: string
  ): Promise<Pick<WorkspaceBackgroundProcessBlocker, "state" | "reason"> | undefined> {
    // Orphan records have no live owner token here, even when a restarted backend reuses their PID.
    const verdict = judgeHolder(holder, false);
    // Only the group shows whether a record that exits with it runs: its leader can exit first,
    // or stay a zombie that no init reaps (the official Docker image) after the group drained.
    if (verdict.dead || verdict.running === true) {
      if (await recordFileExists(recordPath, BG_PROCESS_GROUP_FILENAME)) {
        return (await groupRuns(holder, verdict.dead))
          ? { state: "running", reason: `Process group ${holder.pid} still has a running process.` }
          : undefined;
      }
    }
    if (verdict.dead) return undefined;
    return {
      state: verdict.running ? "running" : "unknown",
      reason: `Operating-system process ${holder.pid}: ${verdict.why}.`,
    };
  }

  /**
   * Counterpart of spawn()'s host-local name probe (recordDirIsFree) for runtimes whose spawn
   * records are NOT host-local (SSH/Coder, Docker, devcontainer, multi-project — see
   * spawnRecordsAreHostLocal): the record layout lives in the runtime's exec namespace, so the
   * name is claimed through the runtime. No host file lock can serialise backends there, so
   * the claim is an exclusive create of an empty marker file in the record directory: the
   * shell's noclobber redirect (`set -C`) opens it with O_EXCL, so of two backends spawning
   * the same name (or one spawning after the other) exactly one creates the marker, and the
   * other moves on to a suffixed name (#4889). `mkdir` only makes the directory and never
   * decides the claim: uutils coreutils mkdir before 0.11.0 (Ubuntu 25.10 and 26.04) can exit 0
   * for both of two concurrent creates of one directory (uutils/coreutils#13970, #7256).
   *
   * An existing directory is never reused, not even a settled one with an exit marker: nothing
   * on the runtime says which backend spawned it, another backend on this Xum root may still
   * track it (its output/status reads would then describe the new command), and a markerless
   * one may hold a live detached process from a previous session or a preserved ambiguous
   * spawn. Cost: a name used before gets a suffix until its old record is removed (the
   * host-local age-based prune needs the name lock, which remote runtimes lack, #5485).
   *
   * The script tries `candidates` in order and stops at the first directory it creates, so
   * taken names cost no extra round-trips (#5485). Returns the claimed candidate's index, or
   * "held" when every candidate exists.
   *
   * Marker matching is substring-based because SSH login banners can prefix stdout (the same
   * garbling that produces ambiguous PID echoes); a reply with neither marker or a failed
   * exec is an error so callers abort instead of looping forever against a dead host.
   */
  private async claimRuntimeSpawnDir(
    runtime: Runtime,
    workspaceId: string,
    candidates: readonly string[]
  ): Promise<number | "held" | { error: string }> {
    assert(candidates.length > 0, "claimRuntimeSpawnDir requires at least one candidate");
    const firstName = JSON.stringify(candidates[0]);
    try {
      const tempDir = await runtime.tempDir();
      const workspaceDir = `${tempDir}/${BG_OUTPUT_SUBDIR}/${workspaceId}`;
      // A name that exists before the claim is held, whatever made it: the check comes first
      // because a buggy mkdir can exit 0 for a directory that exists. `[ -L ]` too: a dangling
      // symlink planted at the name makes mkdir fail but `[ -e ]` false. A directory that
      // appeared between the check and the mkdir is held by whoever created its marker.
      // Any other mkdir or marker failure exits 1, so the caller aborts instead of skipping
      // the name. A backend without the marker (older Xum) still claims with mkdir alone.
      const marker = `"$1"/${RUNTIME_SPAWN_CLAIM_MARKER_FILENAME}`;
      const script = [
        `mkdir -p ${quotePathForShell(workspaceDir)} || exit 1`,
        `claim() {`,
        `  if [ -e "$1" ] || [ -L "$1" ]; then return 0; fi`,
        `  if ! mkdir "$1" 2>/dev/null; then [ -e "$1" ] || [ -L "$1" ] || exit 1; return 0; fi`,
        `  if (set -C; : > ${marker}) 2>/dev/null; then echo "__MUX_SPAWN_NAME_CLAIMED__:$2:"; exit 0; fi`,
        `  [ -e ${marker} ] || [ -L ${marker} ] || exit 1`,
        `}`,
        ...candidates.map(
          (candidate, index) =>
            `claim ${quotePathForShell(`${workspaceDir}/${candidate}`)} ${index}`
        ),
        `echo __MUX_SPAWN_NAME_HELD__`,
      ].join("\n");
      // Xum's own record keeping, not agent code: outside the macOS agent sandbox.
      const result = await execBuffered(runtime, script, {
        cwd: "/tmp",
        timeout: 10,
        sandbox: "internal",
      });
      if (result.exitCode === 0) {
        const claimed = /__MUX_SPAWN_NAME_CLAIMED__:(\d+):/.exec(result.stdout);
        if (claimed) {
          const index = Number(claimed[1]);
          assert(
            Number.isInteger(index) && index >= 0 && index < candidates.length,
            `claimRuntimeSpawnDir: claimed index ${claimed[1]} out of range`
          );
          return index;
        }
        if (result.stdout.includes("__MUX_SPAWN_NAME_HELD__")) return "held";
      }
      return {
        error: `Could not claim background process name ${firstName} on the runtime (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
      };
    } catch (error) {
      return {
        error: `Could not claim background process name ${firstName} on the runtime: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Undo claimRuntimeSpawnDir for a spawn that is refused before anything ran: remove the claim
   * marker, then `rmdir`, which removes only an empty directory, so it cannot delete output
   * another process wrote. Best-effort: a
   * leftover empty directory only costs a suffixed name and fails the remote orphan probe closed.
   */
  private async releaseRuntimeSpawnDir(
    runtime: Runtime,
    workspaceId: string,
    processId: string
  ): Promise<void> {
    try {
      const tempDir = await runtime.tempDir();
      const processDir = `${tempDir}/${BG_OUTPUT_SUBDIR}/${workspaceId}/${processId}`;
      const marker = `${processDir}/${RUNTIME_SPAWN_CLAIM_MARKER_FILENAME}`;
      const script = `rm -f -- ${quotePathForShell(marker)}; rmdir -- ${quotePathForShell(processDir)}`;
      // Xum's own record keeping, not agent code: outside the macOS agent sandbox.
      await execBuffered(runtime, script, {
        cwd: "/tmp",
        timeout: 10,
        sandbox: "internal",
      });
    } catch (error) {
      log.debug(`Keeping claimed background record ${processId}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Remote counterpart of the crash-orphan probe for SSH/Coder targets, executed through the
   * runtime because those spawn records live on the remote host. Called before a
   * model-driven archive stops a running Coder workspace: stopping the VM would kill any
   * detached job that survived an unclean Xum exit. Trusts only exit markers and
   * remote-namespace liveness — a markerless meta-less record (a preserved ambiguous or
   * transport-failure spawn) or a running-status record whose PID is alive (or unprobeable,
   * including recycled-PID EPERM via /proc) reports Ok(true); a garbled or failed probe
   * reports Err so the caller fails closed. Marker matching is substring-based because SSH
   * login banners can prefix stdout.
   */
  async hasUnsettledRemoteSpawnRecords(
    runtime: Runtime,
    workspaceId: string
  ): Promise<Result<boolean>> {
    assert(workspaceId.length > 0, "hasUnsettledRemoteSpawnRecords requires workspaceId");
    try {
      const tempDir = await runtime.tempDir();
      const root = `${tempDir}/${BG_OUTPUT_SUBDIR}/${workspaceId}`;
      // One POSIX-shell pass over the per-process record dirs (see recordRootBlockers for the
      // host-local equivalent of these rules):
      // - exit marker present → settled; missing meta.json (or one without a "status" field,
      //   i.e. torn/unreadable) → unsettled; non-"running" status → settled.
      // - running status: dead PID means SIGKILL/reboot skipped the trap → settled; a live or
      //   recycled PID (kill -0 success, or /proc entry on EPERM) → unsettled.
      // Process IDs derive from display names, which may legally start with "." (only "." and
      // ".." themselves are rejected), so also enumerate hidden record dirs — a bare "*/" glob
      // would silently skip them and report CLEAR under a live dot-named job.
      // Only a genuinely absent root proves no records: an existing root that is not a
      // readable+searchable directory (ownership/permission change, or replaced by a file)
      // would leave the glob unmatched and read as CLEAR while records may sit beneath it,
      // so those cases emit UNREADABLE and fail the probe closed. `test -e` also returns
      // false when an ancestor is unsearchable, so absence is only trusted when the parent
      // directory itself is traversable.
      const script = [
        `root=${quotePathForShell(root)}`,
        `if [ -d "$root" ]; then`,
        `  if [ ! -r "$root" ] || [ ! -x "$root" ]; then echo __MUX_BG_REMOTE_UNREADABLE__; exit 0; fi`,
        `elif [ -e "$root" ] || [ -L "$root" ]; then`,
        `  echo __MUX_BG_REMOTE_UNREADABLE__; exit 0`,
        `else`,
        `  parent=$(dirname "$root")`,
        `  if [ -d "$parent" ] && { [ ! -r "$parent" ] || [ ! -x "$parent" ]; }; then echo __MUX_BG_REMOTE_UNREADABLE__; exit 0; fi`,
        `  echo __MUX_BG_REMOTE_CLEAR__; exit 0`,
        `fi`,
        `unsettled=0`,
        `for p in "$root"/*/ "$root"/.*/; do`,
        `  case "$p" in */./|*/../) continue ;; esac`,
        `  [ -d "$p" ] || continue`,
        `  [ -e "$p/${BG_EXIT_CODE_FILENAME}" ] && continue`,
        `  if ! grep -q '"status"' "$p/${BG_META_FILENAME}" 2>/dev/null; then unsettled=1; break; fi`,
        `  grep -q '"status"[[:space:]]*:[[:space:]]*"running"' "$p/${BG_META_FILENAME}" 2>/dev/null || continue`,
        `  pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$p/${BG_META_FILENAME}" 2>/dev/null | head -n 1)`,
        `  if [ -z "$pid" ] || [ "$pid" -le 1 ]; then unsettled=1; break; fi`,
        `  if kill -0 "$pid" 2>/dev/null || [ -e "/proc/$pid" ]; then unsettled=1; break; fi`,
        `done`,
        `if [ "$unsettled" = 1 ]; then echo __MUX_BG_REMOTE_UNSETTLED__; else echo __MUX_BG_REMOTE_CLEAR__; fi`,
      ].join("\n");
      // Xum's own record keeping, not agent code: outside the macOS agent sandbox.
      const result = await execBuffered(runtime, script, {
        cwd: "/tmp",
        timeout: 15,
        sandbox: "internal",
      });
      if (result.exitCode === 0) {
        if (result.stdout.includes("__MUX_BG_REMOTE_UNREADABLE__")) {
          return Err(
            `remote spawn-record root ${root} exists but is not a readable directory; cannot verify background jobs are settled`
          );
        }
        if (result.stdout.includes("__MUX_BG_REMOTE_UNSETTLED__")) return Ok(true);
        if (result.stdout.includes("__MUX_BG_REMOTE_CLEAR__")) return Ok(false);
      }
      return Err(
        `remote spawn-record probe failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
      );
    } catch (error) {
      return Err(`remote spawn-record probe failed: ${getErrorMessage(error)}`);
    }
  }

  /**
   * List background processes (not including foreground ones being waited on).
   * Optionally filtered by workspace.
   * Refreshes status of running processes before returning.
   */
  async list(workspaceId?: string): Promise<BackgroundProcess[]> {
    log.debug(`BackgroundProcessManager.list(${workspaceId ?? "all"}) called`);
    await this.refreshRunningStatuses();
    // Only return background processes (not foreground ones being waited on)
    const backgroundProcesses = Array.from(this.processes.values()).filter((p) => !p.isForeground);
    return workspaceId
      ? backgroundProcesses.filter((p) => p.workspaceId === workspaceId)
      : backgroundProcesses;
  }

  /**
   * Check all "running" processes and update status if they've exited.
   * Called lazily from list() to avoid polling overhead.
   */
  private async refreshRunningStatuses(): Promise<void> {
    const runningProcesses = Array.from(this.processes.values()).filter(
      (p) => p.status === "running"
    );

    for (const proc of runningProcesses) {
      const exitCode = await proc.handle.getExitCode();
      if (exitCode !== null) {
        log.debug(`Background process ${proc.id} has exited`);
        proc.status = "exited";
        proc.exitCode = exitCode;
        // Record time: wall clock until #7282 moves its consumers to HostClock.
        proc.exitTime = nodeClock.nowMs();
        await this.updateMetaFile(proc).catch((err: unknown) => {
          log.debug(
            `BackgroundProcessManager: Failed to update meta.json: ${getErrorMessage(err)}`
          );
        });
        this.emitChange(proc.workspaceId);
      }
    }
  }

  /**
   * Terminate a background process
   */
  async terminate(
    processId: string,
    options: { monitorDisposition: "discard" | "flush" }
  ): Promise<{ success: true } | { success: false; error: string }> {
    log.debug(`BackgroundProcessManager.terminate(${processId}) called`);
    const shouldFlushMonitor = options.monitorDisposition === "flush";

    // Get process from Map
    const proc = this.processes.get(processId);
    if (!proc) {
      return { success: false, error: `Process not found: ${processId}` };
    }

    // If already terminated, return success (idempotent) after resolving any pending monitor flush.
    if (proc.status === "exited" || proc.status === "killed" || proc.status === "failed") {
      if (shouldFlushMonitor) {
        const reservation = this.claimMonitorSettlement(proc);
        if (reservation) {
          await this.emitClaimedMonitorSettlement(reservation, {
            status: proc.status,
            ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
          });
        } else if (!proc.monitor?.settled) {
          // Shutdown or already-stopped monitor: legacy flush (no-op when stopped). A held claim
          // instead means the tail loop (or a concurrent terminate) owns the settlement emit.
          this.stopMonitor(proc, true);
        }
      } else {
        this.cancelMonitor(proc);
      }
      log.debug(`Process ${processId} already terminated with status: ${proc.status}`);
      return { success: true };
    }

    // Claim settlement synchronously BEFORE the kill so the tail loop cannot settle concurrently
    // and the kill's terminal payload is deterministic. Discard-mode termination (task_stop,
    // workspace cleanup) is an explicit cancellation: it must never produce a settlement wake.
    const reservation = shouldFlushMonitor ? this.claimMonitorSettlement(proc) : null;
    if (!shouldFlushMonitor) {
      this.cancelMonitor(proc);
    } else if (!reservation && !proc.monitor?.settled) {
      // Shutdown suppressed the claim: keep the legacy pre-kill flush (registry survives for the
      // restart monitor-lost notice).
      this.stopMonitor(proc, true);
    }

    try {
      await proc.handle.terminate();

      // Update process status and exit code
      proc.status = "killed";
      proc.exitCode = (await proc.handle.getExitCode()) ?? undefined;
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      proc.exitTime ??= nodeClock.nowMs();

      // Update meta.json
      await this.updateMetaFile(proc).catch((err: unknown) => {
        log.debug(`BackgroundProcessManager: Failed to update meta.json: ${getErrorMessage(err)}`);
      });

      // Settle before dispose: the settlement helper still reads output.log through the handle.
      // The "killed" disposition mirrors proc.status, which terminate() force-sets on the same
      // best-effort semantics task_await/bash_output have always reported (runtime handles
      // swallow transport/kill failures). The wake's own claims stay accurate either way: the
      // monitor IS stopped (no further wakes) and Xum's bookkeeping considers the task killed.
      // Verifying that a remote kill actually landed belongs to the RuntimeBackgroundHandle
      // layer, where any improvement flows into every status surface at once.
      if (reservation) {
        await this.emitClaimedMonitorSettlement(reservation, {
          status: "killed",
          ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
        });
      }

      await proc.handle.dispose();

      log.debug(`Process ${processId} terminated successfully`);
      this.emitChange(proc.workspaceId);
      return { success: true };
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      log.debug(`Error terminating process ${processId}: ${errorMessage}`);
      // Mark as killed even if there was an error (process likely already dead)
      proc.status = "killed";
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      proc.exitTime ??= nodeClock.nowMs();
      // Update meta.json
      await this.updateMetaFile(proc).catch((err: unknown) => {
        log.debug(`BackgroundProcessManager: Failed to update meta.json: ${getErrorMessage(err)}`);
      });
      // The force-marked kill still settles: the claimed reservation owns the only wake emit.
      if (reservation) {
        await this.emitClaimedMonitorSettlement(reservation, {
          status: "killed",
          ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
        });
      }
      // Ensure handle is cleaned up even on error
      await proc.handle.dispose();
      this.emitChange(proc.workspaceId);
      return { success: true };
    }
  }

  /**
   * Terminate all background processes across all workspaces.
   * Called during app shutdown to prevent orphaned processes.
   */
  async terminateAll(): Promise<void> {
    log.debug(`BackgroundProcessManager.terminateAll() called`);
    // terminateAll only runs at shutdown; set the flag defensively in case a caller
    // skipped beginShutdown(), so retiring monitors keep their registry records.
    this.shuttingDown = true;
    const allProcesses = Array.from(this.processes.values());
    await Promise.all(
      allProcesses.map((p) => this.terminate(p.id, { monitorDisposition: "flush" }))
    );
    this.processes.clear();
    log.debug(`Terminated ${allProcesses.length} background process(es)`);
  }

  /**
   * Clean up all processes for a workspace.
   * Terminates running processes and removes from memory.
   * Output directories are left on disk (cleaned by OS for /tmp, or on workspace deletion for local).
   */
  async cleanup(
    workspaceId: string,
    options?: {
      /**
       * Archive and removal (they delete the checkout afterwards): throw instead of waiting
       * longer than PENDING_ADMISSION_DRAIN_TIMEOUT_MS for pending spawns and migrations
       * (#5477). Session disposal keeps waiting: it lifts the seal on return, so a spawn it gave
       * up on could register afterwards with no cleanup left to stop it.
       */
      failClosedAfterDrainTimeout?: boolean;
      /**
       * Session disposal: a durable watcher's run belongs to Xum, not to the session, and must
       * survive it (startup recovery disposes a temporary session right after watchers restart).
       */
      keepWatcherRuns?: boolean;
    }
  ): Promise<void> {
    log.debug(`BackgroundProcessManager.cleanup(${workspaceId}) called`);
    const drainDeadline =
      options?.failClosedAfterDrainTimeout === true
        ? this.hostClock.nowMs() + PENDING_ADMISSION_DRAIN_TIMEOUT_MS
        : null;
    // #4967, B2: no migration or spawn may begin while cleanup runs; a migration that tries is
    // refused and its command terminated, a spawn is refused. The seal lifts when cleanup
    // returns, so session disposal leaves the workspace able to background commands again; a
    // removal or archive holds its own seal until it settles.
    using _seal = this.sealAdmissions(workspaceId);
    // A migrating command registers in `processes` once its migration settles (#4805), an
    // admitted spawn once its child runs (B2).
    await this.drainPendingAdmissions(workspaceId, drainDeadline);
    const keep = options?.keepWatcherRuns === true;
    const matching = Array.from(this.processes.values()).filter(
      (p) => p.workspaceId === workspaceId && !(keep && p.monitor?.armMetadata.durable != null)
    );

    // Terminate all running processes
    await Promise.all(matching.map((p) => this.terminate(p.id, { monitorDisposition: "discard" })));

    // Remove from memory (output dirs left on disk for OS/workspace cleanup)
    // All per-process state (outputBytesRead, outputLock) is stored in the
    // BackgroundProcess object, so cleanup is automatic when we delete here.
    for (const p of matching) {
      this.processes.delete(p.id);
    }
    // Commands refused by the seal meanwhile are still stopping; wait for them too.
    await this.drainPendingAdmissions(workspaceId, drainDeadline);

    log.debug(`Cleaned up ${matching.length} process(es) for workspace ${workspaceId}`);
  }
}
