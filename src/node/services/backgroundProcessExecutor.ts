/**
 * Unified executor for background bash processes.
 *
 * ALL bash commands are spawned through this executor with background-style
 * infrastructure (nohup, file output, exit code trap). This enables:
 *
 * 1. Uniform code path - one spawn mechanism for all bash commands
 * 2. Crash resilience - output always persisted to files
 * 3. Seamless fg→bg transition - "background this" = "stop waiting"
 *
 * Uses runtime.tempDir() for runtime-agnostic temp directory resolution.
 * Works identically for local and SSH runtimes.
 */

import type {
  Runtime,
  BackgroundHandle,
  BackgroundMonitorProbeResult,
  BackgroundOutputRead,
  ExecOptions,
  ExecStream,
  LocalChildProcess,
  OutputReadOptions,
} from "@/node/runtime/Runtime";
import { constants } from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { log } from "./log";
import {
  buildWrapperScript,
  buildSpawnCommand,
  parsePid,
  parseExitCode,
  buildKillGroupCommand,
  buildPublishExitCodeCommand,
  shellQuote,
  type SpawnCommandOptions,
} from "@/node/runtime/backgroundCommands";
import { execBuffered, writeFileString } from "@/node/utils/runtime/helpers";
import {
  openRecordFile,
  readRecordFile,
  realRecordPath,
  recordFileSize,
  writeRecordFile,
} from "./backgroundRecordFiles";
import {
  getLocalProcessEvidence,
  LocalBaseRuntime,
  localRuntimeTempRoot,
} from "@/node/runtime/LocalBaseRuntime";
import { DevcontainerRuntime } from "@/node/runtime/DevcontainerRuntime";
import { isAgentSandboxStartError } from "@/node/runtime/sandbox/agentSandboxTargets";
import { PROTECTED_BASH } from "@/node/runtime/sandbox/sandboxPaths";
import { NON_INTERACTIVE_ENV_VARS } from "@/common/constants/env";
import { toPosixPath } from "@/node/utils/paths";
import { isErrnoWithCode } from "@/node/utils/fs";
import { getErrorMessage } from "@/common/utils/errors";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import assert from "@/common/utils/assert";
import type { HolderEvidence } from "@/node/utils/concurrency/processLiveness";
import { hasProcessGroups, ProcessGroupCheck } from "@/node/utils/processGroup";

/**
 * Quote a path for shell commands.
 * On Windows, first converts to POSIX format, then shell-quotes.
 * On Unix, just shell-quotes (handles spaces, special chars).
 */
export function quotePathForShell(p: string): string {
  const posixPath = toPosixPath(p);
  return shellQuote(posixPath);
}

/**
 * Whether this runtime's background spawn records live on the HOST filesystem at
 * localBgWorkspaceDir with host-namespace PIDs. Only such records can be probed via local fs
 * reads and process.kill (crash-orphan archive gating, restart-unique name allocation).
 * DevcontainerRuntime extends LocalBaseRuntime but execs inside the container: its records
 * live under the container-side tempDir() (host-visible only through the workspace bind
 * mount) and its recorded PIDs are container-namespace, so it must be treated like a remote
 * runtime everywhere a probe would otherwise trust host paths or host PID checks.
 */
export function spawnRecordsAreHostLocal(runtime: Runtime): boolean {
  // MultiProjectRuntime runs exec() and tempDir() in its first project's runtime.
  const execRuntime = runtime.wrappedRuntimes?.[0] ?? runtime;
  return execRuntime instanceof LocalBaseRuntime && !(execRuntime instanceof DevcontainerRuntime);
}

/**
 * Safe fallback cwd for runtime.exec() calls that don't need a specific workspace cwd.
 *
 * NOTE: Local runtimes validate that cwd exists before spawning, so this must be a real directory.
 */
const FALLBACK_CWD = process.platform === "win32" ? (process.env.TEMP ?? "C:\\") : "/tmp";
/** The workspace and its scratch folder, which the sandbox opens like a cwd. */
function backgroundSandboxRoots(options: SpawnOptions): string[] {
  const scratchDir = options.env?.XUM_SCRATCH_DIR;
  return scratchDir ? [options.cwd, scratchDir] : [options.cwd];
}

/**
 * The env the background wrapper exports again, none on a host runtime: that runtime starts the
 * spawn shell with this env, and the macOS agent sandbox changes it there (it puts its own proxy
 * and temp folders over it, and an opt-out clears BASH_ENV). Exports in the wrapper would bring
 * the project's values back, so a background command could go around the sandbox's proxy (Codex
 * review).
 */
function wrapperExports(
  runtime: Runtime,
  env: Record<string, string>
): Record<string, string> | undefined {
  return spawnRecordsAreHostLocal(runtime) ? undefined : env;
}

/**
 * Xum's own record keeping (spawn records, the kill sequence), not agent code, so it runs
 * outside the macOS agent sandbox: a sandboxed kill cannot signal another sandbox. Writes and
 * deletes of a record do not use it (creating the record folder, writeMeta, a stop's exit code,
 * removing a failed spawn's record): agent commands can put a symlink on the record's path or in
 * place of its folder (see backgroundRecordFiles.ts), and the sandbox refuses a write or delete
 * through it.
 */
const XUM_INTERNAL: Pick<ExecOptions, "sandbox"> = { sandbox: "internal" };
const BACKGROUND_CWD_ENV = "XUM_INTERNAL_BACKGROUND_CWD";

type RecordWrite = (script: string) => ReturnType<typeof execBuffered>;

/**
 * Runs record writes and deletes of one spawn in the sandbox when it applies (see XUM_INTERNAL).
 * A call the user approved to run outside the sandbox runs also when the sandbox cannot start
 * (agent-sandbox.mdx), so only then do its record writes run outside too.
 */
function recordWriter(runtime: Runtime, sandbox: SpawnOptions["sandbox"]): RecordWrite {
  return async (script) => {
    try {
      return await execBuffered(runtime, script, { cwd: FALLBACK_CWD, timeout: 10 });
    } catch (error) {
      if (sandbox !== "off" || !isAgentSandboxStartError(error)) throw error;
      return execBuffered(runtime, script, { cwd: FALLBACK_CWD, timeout: 10, ...XUM_INTERNAL });
    }
  };
}
// Upper bound on waiting for a killed migrated process to report its exit.
const MIGRATED_PROCESS_EXIT_JOIN_MS = 5_000;

/** Helper to extract error message for logging */
function errorMsg(error: unknown): string {
  return getErrorMessage(error);
}

/** Subdirectory under temp for background process output */
export const BG_OUTPUT_SUBDIR = "mux-bashes";

/** Output filename for combined stdout/stderr */
const OUTPUT_FILENAME = "output.log";

/** The file that receives a background process's combined output, in its output directory. */
export function backgroundOutputLogPath(outputDir: string): string {
  return `${outputDir}/${OUTPUT_FILENAME}`;
}

/** Exit code filename */
const EXIT_CODE_FILENAME = "exit_code";

/** The empty file the wrapper's TERM traps create (buildWrapperScript): a signal ended it. */
const EXIT_SIGNAL_FILENAME = "exit_signal";

/** Per-process spawn-record filenames that survive an app crash (see localBgWorkspaceDir). */
export const BG_META_FILENAME = "meta.json";
export const BG_EXIT_CODE_FILENAME = EXIT_CODE_FILENAME;
/**
 * The empty file of a record that exits with its process group (SpawnOptions.waitForProcessGroup,
 * ExecOptions.keepProcessGroup), whose ID is the record's PID. The record settles when that group
 * drains, not when exit_code appears or its PID exits.
 */
export const BG_PROCESS_GROUP_FILENAME = "process_group";

/**
 * Local-filesystem directory holding this workspace's background spawn records (one
 * subdirectory per process with meta.json, output.log, and the wrapper's exit_code trap
 * file). Mirrors LocalBaseRuntime.tempDir(), which spawnProcess resolves when the process
 * was spawned on a local runtime. Crash-orphan detection scans this layout because the
 * records outlive the app while nohup/setsid children keep running.
 */
export function localBgWorkspaceDir(workspaceId: string): string {
  return `${localBgRecordsRoot()}/${workspaceId}`;
}

/**
 * The one host-local background record root (`<localRuntimeTempRoot()>/mux-bashes`). Local
 * spawns write here (LocalBaseRuntime.tempDir()), production migrations write here (the
 * BackgroundProcessManager bgOutputDir in di/layers/core.ts), both take their name lock here,
 * and other backends' mutation gates scan it (hasOrphanedRunningBackgroundProcesses).
 */
export function localBgRecordsRoot(): string {
  return `${localRuntimeTempRoot()}/${BG_OUTPUT_SUBDIR}`;
}

/**
 * Where builds before the shared root wrote migrated records: path.join(os.tmpdir(),
 * "mux-bashes"), which differs from localBgRecordsRoot() on macOS or with TMPDIR set. Gates keep
 * scanning it so an older backend's live migrated command stays visible during an upgrade.
 */
export function legacyMigratedBgRecordsRoot(): string {
  return path.join(os.tmpdir(), BG_OUTPUT_SUBDIR);
}

/**
 * Compute paths for a background process output directory.
 * @param bgOutputDir Base directory (e.g., /tmp/mux-bashes or ~/.xum/sessions)
 * @param workspaceId Workspace identifier
 * @param processId Process identifier
 */
function computeOutputPaths(
  bgOutputDir: string,
  workspaceId: string,
  processId: string
): { outputDir: string; outputPath: string; exitCodePath: string; exitSignalPath: string } {
  const outputDir = `${bgOutputDir}/${workspaceId}/${processId}`;
  return {
    outputDir,
    outputPath: backgroundOutputLogPath(outputDir),
    exitCodePath: `${outputDir}/${EXIT_CODE_FILENAME}`,
    exitSignalPath: `${outputDir}/${EXIT_SIGNAL_FILENAME}`,
  };
}

/**
 * Options for spawning a process
 */
export interface SpawnOptions {
  /** Working directory for command execution */
  cwd: string;
  /** Workspace ID for output directory organization */
  workspaceId: string;
  /** Process ID (e.g., "bash_1") - generated by BackgroundProcessManager */
  processId: string;
  /** Environment variables to inject */
  env?: Record<string, string>;
  /** Host-namespace paths to translate before injecting as environment variables. */
  pathEnv?: Record<string, string>;
  /**
   * The caller created the record directory for this spawn (BackgroundProcessManager's
   * exclusive claim on non-host runtimes, #4889), so a failure before the spawn may remove it.
   */
  recordDirClaimed?: boolean;
  /** "off" only for a bash call the user approved to run outside the macOS agent sandbox. */
  sandbox?: "off";
  /** Extra paths the sandbox opens for reads (ExecOptions.sandboxReadPaths). */
  sandboxReadPaths?: string[];
  /** Host variables the process must not inherit (ExecOptions.unsetHostEnv). */
  unsetHostEnv?: readonly string[];
  /**
   * The process exits once its group has no live process left, not when the script does: a
   * process the script starts with `&` runs on in the group (bash-only calls). Host-local Unix
   * records only; others exit with the script.
   */
  waitForProcessGroup?: boolean;
}

/**
 * Result of spawning a process
 */
export type SpawnResult =
  | { success: true; handle: BackgroundHandle; pid: number; outputDir: string }
  | { success: false; error: string };

async function createEmptyOutputLog(
  runtime: Runtime,
  tempDir: string,
  outputPath: string
): Promise<void> {
  if (spawnRecordsAreHostLocal(runtime)) {
    await writeRecordFile(await realRecordPath(tempDir, outputPath), "");
    return;
  }
  await writeFileString(runtime, outputPath, "");
}

/**
 * The launcher of a call that the user approved to run outside the agent sandbox. Its PATH is the
 * user's, which can hold a folder that sandboxed commands write (an activated .venv/bin), and the
 * approval card shows only the script, so `nohup` and `bash` do not come from that PATH (Codex
 * review): macOS protects both.
 */
function approvedLauncher(
  sandbox: SpawnOptions["sandbox"]
): Pick<SpawnCommandOptions, "bashPath" | "nohupPath"> {
  return sandbox === "off" ? { bashPath: PROTECTED_BASH, nohupPath: "/usr/bin/nohup" } : {};
}

/**
 * Spawn a background process using runtime.exec (works for both local and SSH).
 *
 * All processes get the same infrastructure:
 * - nohup/setsid for process isolation
 * - stdout/stderr merged into single output.log with 2>&1
 * - Exit code captured via bash trap
 *
 * Uses runtime.tempDir() for output directory, making the code runtime-agnostic.
 *
 * @param runtime Runtime to spawn on
 * @param script Script to execute
 * @param options Spawn options
 */
export async function spawnProcess(
  runtime: Runtime,
  script: string,
  options: SpawnOptions
): Promise<SpawnResult> {
  log.debug(`BackgroundProcessExecutor.spawnProcess: Spawning in ${options.cwd}`);

  // Get temp directory from runtime (absolute path, runtime-agnostic)
  const tempDir = await runtime.tempDir();
  const bgOutputDir = `${tempDir}/${BG_OUTPUT_SUBDIR}`;

  // Use shell-safe quoting for paths (handles spaces, special chars)
  const quotePath = quotePathForShell;

  // Compute output paths (unified output.log instead of separate stdout/stderr)
  const { outputDir, outputPath, exitCodePath, exitSignalPath } = computeOutputPaths(
    bgOutputDir,
    options.workspaceId,
    options.processId
  );
  const exitsWithGroup = spawnExitsWithGroup(runtime, options);

  // A failed spawn must not leave a recordless process directory behind: the crash-orphan
  // probe fails closed on directories without readable metadata or an exit marker.
  const writeRecord = recordWriter(runtime, options.sandbox);
  const removeOutputDirBestEffort = async () => {
    try {
      await writeRecord(`rm -rf ${quotePath(outputDir)}`);
    } catch {
      // Best-effort: a leftover directory only over-refuses model-driven archives.
    }
  };

  // Verify working directory exists. Nothing is dispatched yet, so a directory the caller
  // claimed for this spawn (non-host runtimes, #4889) must not outlive a failure here, whether
  // the check fails or its exec throws (e.g. a transport error). Otherwise nothing was created.
  let cwdCheck: Awaited<ReturnType<typeof execBuffered>>;
  try {
    cwdCheck = await execBuffered(
      runtime,
      `printf '%s\n' "$${BACKGROUND_CWD_ENV}"; cd "$${BACKGROUND_CWD_ENV}"`,
      {
        cwd: FALLBACK_CWD,
        pathEnv: { [BACKGROUND_CWD_ENV]: options.cwd },
        timeout: 10,
        ...XUM_INTERNAL,
      }
    );
  } catch (error) {
    if (options.recordDirClaimed === true) await removeOutputDirBestEffort();
    throw error;
  }
  if (cwdCheck.exitCode !== 0) {
    const execCwd = cwdCheck.stdout.trim() || options.cwd;
    if (options.recordDirClaimed === true) await removeOutputDirBestEffort();
    return { success: false, error: `Working directory does not exist: ${execCwd}` };
  }

  // Create output directory and empty file
  try {
    // Process IDs are display-name based and only deduplicated within one app session, so a
    // restart can reuse a previous session's directory. A stale exit_code from that prior
    // process would be trusted as proof that the NEW process exited — both by getExitCode()
    // and by crash-orphan archive gating — so it must be gone before the wrapper's trap owns
    // the file again. A stale exit_signal would likewise withhold the new process's exit wake.
    // In the sandbox (see recordWriter), so a link a command put in place of a record folder
    // cannot make Xum create a folder where it points.
    const prepared = await writeRecord(
      `mkdir -p ${quotePath(outputDir)} && rm -f ${quotePath(exitCodePath)} ${quotePath(exitSignalPath)}`
    );
    if (prepared.exitCode !== 0) {
      await removeOutputDirBestEffort();
      return {
        success: false,
        error: `Failed to create output directory: ${prepared.stderr}`,
      };
    }
    await createEmptyOutputLog(runtime, tempDir, outputPath);
  } catch (error) {
    await removeOutputDirBestEffort();
    return {
      success: false,
      error: `Failed to create output directory: ${errorMsg(error)}`,
    };
  }

  // The outer spawn shell exports the translated pathEnv (and cwd var) before
  // the wrapper runs; wrapper-level env exports would overwrite those
  // translations, so pathEnv-owned keys are stripped from the wrapper env.
  // The spawn shell gets this env too, so the sandbox policy hides the files that the project's
  // secrets name, such as HF_TOKEN_PATH (Codex review).
  const wrapperEnv: Record<string, string> = { ...options.env, ...NON_INTERACTIVE_ENV_VARS };
  for (const key of [...Object.keys(options.pathEnv ?? {}), BACKGROUND_CWD_ENV]) {
    delete wrapperEnv[key];
  }

  const wrapperScript = buildWrapperScript({
    exitCodePath,
    exitSignalPath,
    cwd: options.cwd,
    cwdEnvVar: BACKGROUND_CWD_ENV,
    env: wrapperExports(runtime, wrapperEnv),
  });

  const spawnCommand = buildSpawnCommand({
    wrapperScript,
    script,
    outputPath,
    quotePath,
    ...approvedLauncher(options.sandbox),
  });

  // The spawn shell exits as soon as it has started the process, which keeps running and needs
  // its network allow list until it ends: the handle releases it then.
  let releaseSandboxNetwork = (): void => undefined;
  try {
    // No exec timeout: the spawn command backgrounds the process and returns once the wrapper's
    // traps are set, and execSpawnCommand stops waiting for that past its deadline.
    const result = await execSpawnCommand(runtime, spawnCommand, {
      cwd: FALLBACK_CWD,
      env: wrapperEnv,
      pathEnv: { ...options.pathEnv, [BACKGROUND_CWD_ENV]: options.cwd },
      // The command starts in FALLBACK_CWD and cd's into the workspace, which the sandbox opens.
      sandboxRoots: backgroundSandboxRoots(options),
      sandboxReadPaths: options.sandboxReadPaths,
      unsetHostEnv: options.unsetHostEnv,
      sandbox: options.sandbox,
      keepSandboxNetwork: (release) => (releaseSandboxNetwork = release),
    });

    if (result.exitCode !== 0) {
      log.debug(`BackgroundProcessExecutor.spawnProcess: spawn command failed: ${result.stderr}`);
      releaseSandboxNetwork();
      await removeOutputDirBestEffort();
      return {
        success: false,
        error: `Failed to spawn background process: ${result.stderr}`,
      };
    }

    const pid = parsePid(result.stdout);
    if (!pid) {
      // Ambiguous launch: the spawn command succeeded (exit 0), so the detached shell is
      // likely running — only its PID echo was garbled (e.g. an SSH login banner prefixing
      // the output). Unlike the clean failures above, do NOT remove the directory: the
      // wrapper owns output.log/exit_code there, and on local runtimes a meta-less record
      // without an exit marker keeps hasOrphanedRunningBackgroundProcesses fail closed
      // until the trap writes the exit marker (self-healing). Deleting it would leave the
      // command running with no durable trace for archive gating to see. (Remote records
      // cannot feed the local probe; remote crash-orphan gating is tracked in #3944.)
      log.debug(`BackgroundProcessExecutor.spawnProcess: Invalid PID: ${result.stdout}`);
      // No handle will exist to release the allow list later.
      releaseSandboxNetwork();
      return {
        success: false,
        error: `Failed to get valid PID from spawn: ${result.stdout}`,
      };
    }

    log.debug(`BackgroundProcessExecutor.spawnProcess: Spawned with PID ${pid}`);
    // Monitors poll this handle every 100ms on local runtimes. A shell probe there forks the
    // (multi-GB) main process for each wc/tail/cat, which profiled as the main thread spending
    // over half its time inside fork(); host-local records are plain files, so read them
    // with fs and keep the local poll path spawn-free. Remote/devcontainer records are only
    // reachable through runtime.exec.
    const probe = await spawnRecordProbe(
      runtime,
      tempDir,
      { outputPath, exitCodePath, exitSignalPath, quotePath },
      { pid, exitsWithGroup }
    );
    const handle = new RuntimeBackgroundHandle(
      runtime,
      pid,
      outputDir,
      quotePath,
      probe,
      releaseSandboxNetwork,
      writeRecord,
      groupMarkerCommand(exitsWithGroup, outputDir, quotePath)
    );
    return { success: true, handle, pid, outputDir };
  } catch (error) {
    releaseSandboxNetwork();
    const errorMessage = errorMsg(error);
    log.debug(`BackgroundProcessExecutor.spawnProcess: Error: ${errorMessage}`);
    // Post-dispatch ambiguity: a transport-level throw (an SSH/Coder channel or container
    // exec error after the spawn command was sent) cannot prove the detached shell never
    // started — a remote/container exec can reject after dispatch while the nohup job
    // survives. Keep the directory as durable evidence: the wrapper's trap settles it with
    // an exit marker if the job did run, and non-host crash-orphan gating (#3944, plus the
    // devcontainer bind-mount scan) consumes exactly these records. Host-local exec throws
    // happen before anything is dispatched (spawn syscall failures), so those directories
    // are still removed — keeping one would permanently over-refuse archives with a record
    // no process will ever settle.
    if (spawnRecordsAreHostLocal(runtime)) {
      await removeOutputDirBestEffort();
    }
    return {
      success: false,
      error: `Failed to spawn background process: ${errorMessage}`,
    };
  }
}

/**
 * How long a spawn waits, from its start, for the wrapper to set its traps and close fd 3
 * (buildWrapperScript). That takes milliseconds: only a process that inherited fd 3 holds it
 * longer, and buildSpawnCommand hides BASH_ENV so that the wrapper's shell starts none.
 */
export const SPAWN_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Runs a spawn command and returns its output and code, like execBuffered. Past `timeoutMs` it
 * stops waiting for the output to end and returns what the command printed by then, with the
 * shell's code (0 when the shell has not reported one): the PID it printed names a process that
 * runs on, as before the handshake, but a kill in its first instant can find no traps.
 */
export async function execSpawnCommand(
  runtime: Runtime,
  command: string,
  options: ExecOptions,
  timeoutMs = SPAWN_HANDSHAKE_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const deadline = new AbortController();
  const stream = await runtime.exec(command, { ...options, abortSignal: deadline.signal });
  await stream.stdin.close();
  const stdout = collectStream(stream.stdout);
  const stderr = collectStream(stream.stderr);
  let shellCode: number | undefined;
  void stream.exitCode.then(
    (code) => (shellCode = code),
    () => undefined
  );
  const ended = await raceWithAbortAndTimeout(
    Promise.all([stdout.ended, stderr.ended, stream.exitCode]),
    { timeoutMs }
  );
  if (ended.kind === "ok") {
    return { stdout: stdout.text(), stderr: stderr.text(), exitCode: ended.value[2] };
  }
  log.debug(`execSpawnCommand: the spawn's output was still open after ${timeoutMs} ms`);
  deadline.abort();
  await Promise.all([stdout.cancel(), stderr.cancel()]);
  return { stdout: stdout.text(), stderr: stderr.text(), exitCode: shellCode ?? 0 };
}

/** Reads a stream to its end, or until `cancel`; `text` is what it read so far. */
function collectStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const ended = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
    }
  })();
  void ended.catch(() => undefined);
  return {
    ended,
    text: () => Buffer.concat(chunks).toString("utf8"),
    cancel: () => reader.cancel().catch(() => undefined),
  };
}

/**
 * Strict reads of a spawn record's output.log and exit_code files, polled on every monitor
 * tick. Every method throws on a missing/unreadable output file or an unreadable (including
 * dangling-symlink) exit marker so the monitor's failure policy can retire the monitor
 * instead of misreading the miss as "empty output" or "still running".
 */
interface SpawnRecordProbe {
  /** Byte size of output.log. */
  outputFileSize(): Promise<number>;
  /**
   * output.log contents from `offset` to (at least) `fileSize`, or about `maxBytes` of them (see
   * decodeOutputBytes), plus the offset read up to.
   */
  readOutputFrom(
    offset: number,
    fileSize: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead>;
  /** Raw exit marker contents; "" when the marker does not exist yet (process still running). */
  readExitCodeMarker(): Promise<string>;
  /** Whether exit_signal exists, as any file type: the wrapper got SIGTERM. */
  hasExitSignalMarker(): Promise<boolean>;
}

/** Bytes a bounded read loads past its limit, to finish a UTF-8 character cut there. */
const UTF8_CHARACTER_MARGIN_BYTES = 3;

/** How many bytes of output.log to load at `offset`: up to `fileSize`, at most about `maxBytes`. */
function outputReadLength(offset: number, fileSize: number, maxBytes?: number): number {
  const available = Math.max(fileSize - offset, 0);
  if (maxBytes == null) return available;
  assert(Number.isInteger(maxBytes) && maxBytes > 0, `maxBytes must be a positive integer`);
  return Math.min(available, maxBytes + UTF8_CHARACTER_MARGIN_BYTES);
}

/**
 * Decode `bytes`, loaded from output.log at `offset`. A bounded read that stopped before the end
 * of the file returns `maxBytes` and then stops at the first place where decoding the bytes on
 * each side apart gives the same text as decoding them together: before a byte that is not a
 * UTF-8 continuation byte (10xxxxxx), or after 3 continuation bytes (no character needs more).
 * So the pages of a log decode to exactly the text of the whole log, invalid bytes included.
 *
 * A bounded read that is not `final` also stops before an incomplete character at its end: the
 * file size was sampled before the read, so a character the process is still writing would
 * otherwise decode to U+FFFD and the cursor would move past its first bytes.
 */
function decodeOutputBytes(
  bytes: Uint8Array,
  offset: number,
  fileSize: number,
  maxBytes?: number,
  options?: OutputReadOptions
): BackgroundOutputRead {
  const end =
    maxBytes == null
      ? bytes.length
      : boundedReadEnd(bytes, offset + bytes.length < fileSize, maxBytes, options);
  const newOffset = offset + end;
  return {
    // ignoreBOM: a read that starts at a U+FEFF must return it, not strip it as a byte-order mark.
    content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, end)),
    newOffset,
    fileSize: Math.max(fileSize, newOffset),
  };
}

/** Where a bounded read stops in the bytes it loaded (see decodeOutputBytes). */
function boundedReadEnd(
  bytes: Uint8Array,
  fileGoesOn: boolean,
  maxBytes: number,
  options?: OutputReadOptions
): number {
  const end = bytes.length > maxBytes && fileGoesOn ? safeCutAfter(bytes, maxBytes) : bytes.length;
  // Only the last loaded byte can end a character that more bytes may complete: a cut before
  // the last one sees the byte after it, so a sequence cut there is already known to be broken.
  if (end < bytes.length || options?.final === true) return end;
  return incompleteCharacterStart(bytes, end);
}

/** The first cut at or after `maxBytes` where the bytes decode the same apart as together. */
function safeCutAfter(bytes: Uint8Array, maxBytes: number): number {
  let end = maxBytes;
  const limit = maxBytes + UTF8_CHARACTER_MARGIN_BYTES;
  while (end < limit && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
  return end;
}

/**
 * Where an incomplete UTF-8 character at the end of `bytes[0, end)` starts (`end` when there is
 * none): a lead byte followed by fewer continuation bytes than it announces. Invalid leads
 * (0xC0, 0xC1, 0xF5 and above) announce nothing, so they decode at once.
 */
function incompleteCharacterStart(bytes: Uint8Array, end: number): number {
  for (let back = 1; back <= UTF8_CHARACTER_MARGIN_BYTES && back <= end; back++) {
    const byte = bytes[end - back];
    if ((byte & 0xc0) === 0x80) continue;
    return utf8SequenceLength(byte) > back ? end - back : end;
  }
  return end;
}

/** The length a UTF-8 lead byte announces; 1 for ASCII and for bytes that cannot start one. */
function utf8SequenceLength(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 1;
}

/** Read output.log on the host from `offset` (see SpawnRecordProbe.readOutputFrom). */
async function readLocalOutputFile(
  outputPath: string,
  offset: number,
  fileSize: number,
  maxBytes?: number,
  options?: OutputReadOptions
): Promise<BackgroundOutputRead> {
  const fd = await openRecordFile(outputPath, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(outputReadLength(offset, fileSize, maxBytes));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, offset);
    return decodeOutputBytes(buffer.subarray(0, bytesRead), offset, fileSize, maxBytes, options);
  } finally {
    await fd.close();
  }
}

/** All bytes of a stream, undecoded. */
async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Host-local records: plain Node fs calls, no child process per tick. Real paths (realRecordPath). */
class LocalFsSpawnRecordProbe implements SpawnRecordProbe {
  constructor(
    private readonly outputPath: string,
    private readonly exitCodePath: string,
    private readonly exitSignalPath: string,
    /** Set when the record exits with its process group (SpawnOptions.waitForProcessGroup). */
    private readonly group?: ProcessGroupCheck
  ) {}

  outputFileSize(): Promise<number> {
    return recordFileSize(this.outputPath);
  }

  readOutputFrom(
    offset: number,
    fileSize: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead> {
    return readLocalOutputFile(this.outputPath, offset, fileSize, maxBytes, options);
  }

  async readExitCodeMarker(): Promise<string> {
    // lstat does not follow symlinks: only a truly absent path means "still running". A
    // symlink marker passes lstat and then fails readRecordFile (which refuses the link),
    // surfacing as a probe failure like the shell probe's `[ ! -L ]` guard.
    try {
      await fs.lstat(this.exitCodePath);
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return "";
      throw error;
    }
    // The script ended, but what it started in its group runs on: the record exits after it.
    if (this.group != null && (await this.group.hasLiveProcess())) return "";
    return readRecordFile(this.exitCodePath);
  }

  async hasExitSignalMarker(): Promise<boolean> {
    try {
      await fs.lstat(this.exitSignalPath);
      return true;
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return false;
      throw error;
    }
  }
}

/** Whether a spawn's record exits with its group: SpawnOptions.waitForProcessGroup, where it applies. */
function spawnExitsWithGroup(runtime: Runtime, options: SpawnOptions): boolean {
  return (
    options.waitForProcessGroup === true && spawnRecordsAreHostLocal(runtime) && hasProcessGroups()
  );
}

/** The step of writeMeta that creates the record's process_group marker, if it has one. */
function groupMarkerCommand(
  exitsWithGroup: boolean,
  outputDir: string,
  quotePath: (p: string) => string
): string {
  return exitsWithGroup ? ` && : > ${quotePath(`${outputDir}/${BG_PROCESS_GROUP_FILENAME}`)}` : "";
}

/**
 * The reads of a spawned process's record. Host-local records are read with fs, and when they
 * exit with the wrapper's group (spawnExitsWithGroup) they settle when it drains: the spawn
 * command runs the wrapper under `set -m`, so its PID is the group ID.
 */
async function spawnRecordProbe(
  runtime: Runtime,
  tempDir: string,
  record: {
    outputPath: string;
    exitCodePath: string;
    exitSignalPath: string;
    quotePath: (p: string) => string;
  },
  spawned: { pid: number; exitsWithGroup: boolean }
): Promise<SpawnRecordProbe> {
  if (!spawnRecordsAreHostLocal(runtime)) {
    const { outputPath, exitCodePath, exitSignalPath, quotePath } = record;
    return new ShellSpawnRecordProbe(runtime, outputPath, exitCodePath, exitSignalPath, quotePath);
  }
  return new LocalFsSpawnRecordProbe(
    await realRecordPath(tempDir, record.outputPath),
    await realRecordPath(tempDir, record.exitCodePath),
    await realRecordPath(tempDir, record.exitSignalPath),
    spawned.exitsWithGroup ? new ProcessGroupCheck(spawned.pid) : undefined
  );
}

/** What the remote read prints on stderr when tail fails (see readOutputFrom). */
const TAIL_FAILED_MARKER = "xum-tail-exit:";

/** Fail the remote read when tail failed before it sent all `length` bytes (see readOutputFrom). */
function assertTailSucceeded(bytesRead: number, length: number, stderr: string): void {
  if (bytesRead < length && stderr.includes(TAIL_FAILED_MARKER)) {
    throw new Error(`readOutput tail probe failed (${stderr.trim()})`);
  }
}

/** Remote/container records: reachable only through runtime.exec shell commands. */
class ShellSpawnRecordProbe implements SpawnRecordProbe {
  constructor(
    private readonly runtime: Runtime,
    private readonly outputPath: string,
    private readonly exitCodePath: string,
    private readonly exitSignalPath: string,
    private readonly quotePath: (p: string) => string
  ) {}

  private assertProbeSucceeded(operation: string, exitCode: number): void {
    if (exitCode !== 0) {
      throw new Error(`${operation} exited with code ${exitCode}`);
    }
  }

  async outputFileSize(): Promise<number> {
    const filePath = this.quotePath(this.outputPath);
    // No || fallback: a deleted or unreadable output file must fail the strict probe so the
    // monitor's failure policy can retire it instead of parsing the miss as an empty file.
    const sizeResult = await execBuffered(this.runtime, `wc -c < ${filePath} 2>/dev/null`, {
      cwd: FALLBACK_CWD,
      timeout: 10,
      ...XUM_INTERNAL,
    });
    this.assertProbeSucceeded("readOutput file-size probe", sizeResult.exitCode);
    return parseInt(sizeResult.stdout.trim(), 10) || 0;
  }

  async readOutputFrom(
    offset: number,
    fileSize: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead> {
    const filePath = this.quotePath(this.outputPath);
    // Read from offset using tail -c (faster than dd bs=1); tail -c +N means "start at byte N"
    // (1-indexed). head -c stops at fileSize, or after one page for a bounded read.
    //
    // A pipeline exits with head's status, so tail reports its own failure on stderr (its
    // messages go to /dev/null). Plain POSIX sh, BusyBox ash included: no pipefail. A tail that
    // failed only because head stopped early (SIGPIPE, exit 141, or EPIPE where SIGPIPE is
    // ignored) still sent all `length` bytes, so only a short read with a tail failure fails.
    const length = outputReadLength(offset, fileSize, maxBytes);
    const command =
      `{ tail -c +${offset + 1} ${filePath} 2>/dev/null || echo "${TAIL_FAILED_MARKER}$?" >&2; }` +
      ` | head -c ${length}`;
    const stream = await this.runtime.exec(command, {
      cwd: FALLBACK_CWD,
      timeout: 30,
      ...XUM_INTERNAL,
    });
    await stream.stdin.close();
    // Raw bytes, not execBuffered's text: the offset counts bytes, and a decoded U+FFFD or a
    // stripped byte-order mark has a different size than the bytes it came from.
    const [bytes, stderr, exitCode] = await Promise.all([
      readStreamBytes(stream.stdout),
      readStreamBytes(stream.stderr),
      stream.exitCode,
    ]);
    this.assertProbeSucceeded("readOutput tail probe", exitCode);
    assertTailSucceeded(bytes.length, length, stderr.toString("utf8"));
    return decodeOutputBytes(bytes, offset, fileSize, maxBytes, options);
  }

  async readExitCodeMarker(): Promise<string> {
    const exitCodePath = this.quotePath(this.exitCodePath);
    // Absent marker means still running (exit 0, empty). File operators other than -h/-L
    // follow symlinks, so a dangling-symlink marker reads as absent to -e; require -L to
    // also fail before declaring absence, letting cat surface the dangling link (like any
    // other unreadable/replaced marker) as a probe failure instead of "running" forever.
    const result = await execBuffered(
      this.runtime,
      `{ [ ! -e ${exitCodePath} ] && [ ! -L ${exitCodePath} ]; } || cat ${exitCodePath} 2>/dev/null`,
      {
        cwd: FALLBACK_CWD,
        timeout: 10,
        ...XUM_INTERNAL,
      }
    );
    this.assertProbeSucceeded("getExitCode", result.exitCode);
    return result.stdout;
  }

  async hasExitSignalMarker(): Promise<boolean> {
    const exitSignalPath = this.quotePath(this.exitSignalPath);
    // Exit 0 when the marker exists (-L: a dangling link too), 1 when it does not; anything else
    // is a failed probe.
    const result = await execBuffered(
      this.runtime,
      `[ -e ${exitSignalPath} ] || [ -L ${exitSignalPath} ]`,
      { cwd: FALLBACK_CWD, timeout: 10, ...XUM_INTERNAL }
    );
    if (result.exitCode === 1) return false;
    this.assertProbeSucceeded("exitedBySignal", result.exitCode);
    return true;
  }
}

/**
 * Unified handle to a background process.
 * Lifecycle operations (terminate, writeMeta) go through runtime.exec for every runtime;
 * per-tick record reads go through the SpawnRecordProbe selected at spawn time.
 *
 * Output files (output.log, exit_code) are on the runtime's filesystem.
 */
class RuntimeBackgroundHandle implements BackgroundHandle {
  readonly localProcess?: HolderEvidence;
  private termination: Promise<void> | undefined;

  constructor(
    private readonly runtime: Runtime,
    private readonly pid: number,
    public readonly outputDir: string,
    private readonly quotePath: (p: string) => string,
    private readonly probe: SpawnRecordProbe,
    /** Ends the process's sandbox network allow list (ExecOptions.keepSandboxNetwork). */
    private readonly releaseSandboxNetwork: () => void,
    private readonly writeRecord: RecordWrite,
    /** Runs after each meta.json write (groupMarkerCommand). */
    private readonly afterMetaWrite: string
  ) {
    if (spawnRecordsAreHostLocal(runtime)) {
      this.localProcess = getLocalProcessEvidence(pid);
    }
  }

  private async probeForMonitor<T>(
    probe: () => Promise<T>
  ): Promise<BackgroundMonitorProbeResult<T>> {
    try {
      return { success: true, value: await probe() };
    } catch (error) {
      return { success: false, error: errorMsg(error) };
    }
  }

  private async getExitCodeStrict(): Promise<number | null> {
    const marker = await this.probe.readExitCodeMarker();
    const parsed = parseExitCode(marker);
    // A nonempty marker that fails to parse is a corrupted write, not a still-running process.
    if (parsed == null && marker.trim().length > 0) {
      throw new Error(`getExitCode marker is not a number: ${marker.trim().slice(0, 32)}`);
    }
    if (parsed != null) this.releaseSandboxNetwork();
    return parsed;
  }

  /**
   * Get the exit code from the exit_code file.
   * Returns null if process is still running (file doesn't exist yet).
   */
  async getExitCode(): Promise<number | null> {
    try {
      return await this.getExitCodeStrict();
    } catch (error) {
      log.debug(`RuntimeBackgroundHandle.getExitCode: Error: ${errorMsg(error)}`);
      return null;
    }
  }

  getExitCodeForMonitor(): Promise<BackgroundMonitorProbeResult<number | null>> {
    return this.probeForMonitor(() => this.getExitCodeStrict());
  }

  /** Reads the marker the wrapper's TERM traps create; a failed read is no evidence. */
  async exitedBySignal(): Promise<boolean> {
    try {
      return await this.probe.hasExitSignalMarker();
    } catch (error) {
      log.debug(`RuntimeBackgroundHandle.exitedBySignal: Error: ${errorMsg(error)}`);
      return false;
    }
  }

  /**
   * Terminate the process group.
   * Sends SIGTERM to process group, waits briefly, then SIGKILL if still running.
   */
  terminate(): Promise<void> {
    // Memoized synchronously, before the first await: concurrent callers (task_stop and the
    // timeout timer, cleanup) share one kill sequence instead of each running their own.
    this.termination ??= this.runTerminate();
    return this.termination;
  }

  private async runTerminate(): Promise<void> {
    try {
      const killed = await execBuffered(this.runtime, buildKillGroupCommand(this.pid), {
        cwd: FALLBACK_CWD,
        timeout: 15,
        ...XUM_INTERNAL,
      });
      log.debug(`RuntimeBackgroundHandle: Terminated process group ${this.pid}`);
      const exitCode = parseExitCode(killed.stdout);
      if (exitCode != null) {
        const exitCodePath = `${this.outputDir}/${EXIT_CODE_FILENAME}`;
        await this.writeRecord(buildPublishExitCodeCommand(exitCode, exitCodePath, this.quotePath));
      }
    } catch (error) {
      // Process may already be dead - that's fine
      log.debug(`RuntimeBackgroundHandle.terminate: Error: ${errorMsg(error)}`);
    }
    this.releaseSandboxNetwork();
  }

  /** Called once the manager is done with the process, which runs independently via nohup. */
  dispose(): Promise<void> {
    this.releaseSandboxNetwork();
    return Promise.resolve();
  }

  /**
   * Write meta.json to the output directory.
   */
  async writeMeta(metaJson: string): Promise<void> {
    // Persistence failures propagate: the initial spawn record is load-bearing for
    // crash-orphan archive gating (BackgroundProcessManager.spawn aborts the spawn when it
    // cannot be written); status-update callers wrap this in their own best-effort catch.
    const metaPath = this.quotePath(`${this.outputDir}/${BG_META_FILENAME}`);
    // In the sandbox (see recordWriter), which refuses a write through a symlink out of /tmp.
    // The process_group marker comes after meta.json: until meta.json exists, a crash leaves
    // the exit marker to settle the record, as for any spawn.
    const result = await this.writeRecord(
      `cat > ${metaPath} << 'METAEOF'${this.afterMetaWrite}\n${metaJson}\nMETAEOF`
    );
    if (result.exitCode !== 0) {
      throw new Error(`writeMeta failed with exit code ${result.exitCode}: ${result.stderr}`);
    }
  }

  async getOutputFileSize(): Promise<number> {
    try {
      return await this.probe.outputFileSize();
    } catch (error) {
      log.debug(`RuntimeBackgroundHandle.getOutputFileSize: Error: ${errorMsg(error)}`);
      return 0;
    }
  }

  private async readOutputStrict(
    offset: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead> {
    const fileSize = await this.probe.outputFileSize();

    if (offset >= fileSize) {
      return { content: "", newOffset: offset, fileSize: offset };
    }

    return this.probe.readOutputFrom(offset, fileSize, maxBytes, options);
  }

  /**
   * Read output from output.log at the given byte offset.
   */
  async readOutput(
    offset: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead> {
    try {
      return await this.readOutputStrict(offset, maxBytes, options);
    } catch (error) {
      log.debug(`RuntimeBackgroundHandle.readOutput: Error: ${errorMsg(error)}`);
      return { content: "", newOffset: offset, fileSize: offset };
    }
  }

  readOutputForMonitor(
    offset: number
  ): Promise<BackgroundMonitorProbeResult<{ content: string; newOffset: number }>> {
    return this.probeForMonitor(() => this.readOutputStrict(offset));
  }
}

/**
 * Options for migrating a foreground process to background
 */
export interface MigrateOptions {
  /** Working directory (for display in meta.json) */
  cwd: string;
  /** Workspace ID */
  workspaceId: string;
  /** Process ID (e.g., "bash_1") - generated by BackgroundProcessManager */
  processId: string;
  /** Original script being executed */
  script: string;
  /**
   * Output already captured while running in foreground, written before the stream. Absent: the
   * file holds only the stream, which replays the output from its start.
   */
  existingOutput?: string[];
  /** Human-readable name for the process */
  displayName?: string;
  /** Kills the running process tree (the foreground exec's abort); see MigratedBackgroundHandle.terminate */
  kill?: () => void;
}

/**
 * Result of migrating a foreground process
 */
export type MigrateResult =
  | { success: true; handle: BackgroundHandle; outputDir: string }
  | {
      success: false;
      error: string;
      /** Confirms exit after the marker publication attempt when the output directory exists. */
      exitCode: Promise<number>;
    };

/**
 * Migrate a foreground process to background tracking.
 *
 * This is called when user clicks "Background" on a running foreground process.
 * The process continues running, but we:
 * 1. Create output directory and write existing output
 * 2. Continue consuming streams and writing to unified output.log
 * 3. Track exit code when process completes
 * 4. Return a BackgroundHandle for the manager to track
 *
 * Note: Output files are written locally (not via runtime), so this works
 * for SSH runtime where streams are already being piped to the local machine.
 *
 * @param execStream The running process's streams
 * @param options Migration options
 * @param bgOutputDir Base directory for output files
 */
export async function migrateToBackground(
  execStream: ExecStream,
  options: MigrateOptions,
  bgOutputDir: string
): Promise<MigrateResult> {
  // Use shared path computation (path.join for local filesystem)
  const { outputDir, outputPath } = computeOutputPaths(
    bgOutputDir,
    options.workspaceId,
    options.processId
  );

  let realOutputDir: string | undefined;
  try {
    // Create output directory
    await fs.mkdir(outputDir, { recursive: true });
    realOutputDir = await realRecordPath(path.dirname(bgOutputDir), outputDir);

    // Write existing output to unified output.log
    await writeRecordFile(
      await realRecordPath(path.dirname(bgOutputDir), outputPath),
      options.existingOutput == null ? "" : options.existingOutput.join("\n") + "\n"
    );
    // Before meta.json: a crash must not leave a running record whose exited shell hides its group.
    if (execStream.processGroup != null) {
      await writeRecordFile(path.join(realOutputDir, BG_PROCESS_GROUP_FILENAME), "");
    }

    // Create handle that will continue writing to file
    const handle = new MigratedBackgroundHandle(execStream, outputDir, realOutputDir, options.kill);

    // Start consuming remaining output in background
    handle.startConsuming();

    return { success: true, handle, outputDir };
  } catch (error) {
    const errorMessage = errorMsg(error);
    log.debug(`migrateToBackground: Error: ${errorMessage}`);
    // Return before exit: the caller starts termination only after migration fails.
    const exitCode =
      realOutputDir === undefined
        ? execStream.exitCode
        : settleFailedMigration(execStream.exitCode, realOutputDir);
    return { success: false, error: `Failed to migrate process: ${errorMessage}`, exitCode };
  }
}

function settleFailedMigration(exitCode: Promise<number>, realOutputDir: string): Promise<number> {
  const settlement = exitCode.then(async (code) => {
    try {
      // Do not create directories or replace another confirmed exit marker.
      await writeRecordFile(path.join(realOutputDir, EXIT_CODE_FILENAME), String(code), {
        exclusive: true,
      });
    } catch (error) {
      if (!isErrnoWithCode(error, "EEXIST")) {
        // Exit is confirmed. Leave the record unknown when publication fails.
        log.debug(`Failed migration exit settlement in ${realOutputDir}: ${errorMsg(error)}`);
      }
    }
    return code;
  });
  // The caller can return before exit. Keep rejection observable without an unhandled rejection.
  void settlement.catch(() => undefined);
  return settlement;
}

/**
 * Handle for a migrated foreground process.
 *
 * Unlike RuntimeBackgroundHandle which uses runtime.exec for file operations,
 * this handle uses local filesystem directly because the streams are already
 * being piped to the local machine (even for SSH runtime).
 *
 * Both stdout and stderr are written to a unified output.log file.
 */
class MigratedBackgroundHandle implements BackgroundHandle {
  // The exec's own evidence object: its exitSignal is set when the command exits.
  readonly localProcess?: LocalChildProcess;
  private exitCodeValue: number | null = null;
  private consuming = false;
  private outputFd: fs.FileHandle | null = null;
  // The manager keeps exited records until workspace cleanup, so the handle drops what only a
  // running command needs. In a long-lived server, 128 finished migrated records kept 1783 MB
  // alive through `kill` (F29 heap snapshot): its closure scope held the turn's tool
  // configuration. `kill` goes at exit (the exec already reaps its tree then), `execStream`
  // once its output is drained too (terminate still cancels a stream held open by a child).
  private kill: (() => void) | undefined;
  private execStream: ExecStream | null;
  private exited = false;
  private drained = false;

  /** Where the handle reads and writes the record: outputDir's real path (realRecordPath). */
  private readonly realOutputDir: string;
  private readonly outputPath: string;

  constructor(
    execStream: ExecStream,
    public readonly outputDir: string,
    realOutputDir: string,
    kill?: () => void
  ) {
    this.realOutputDir = realOutputDir;
    this.outputPath = path.join(realOutputDir, OUTPUT_FILENAME);
    this.execStream = execStream;
    // Keep the evidence when exit and drain release the stream.
    this.localProcess = execStream.localProcess;
    this.kill = kill;
  }

  /**
   * Start consuming remaining output from streams and writing to unified file.
   * Called after handle is created to begin background file writing.
   */
  startConsuming(): void {
    if (this.consuming) return;
    this.consuming = true;
    const execStream = this.execStream;
    assert(execStream != null, "startConsuming runs before the handle releases its stream");

    // Open output file once, consume both streams to it
    void this.consumeStreams(execStream).finally(() => {
      this.drained = true;
      this.releaseIfFinished();
    });

    // Track exit code
    void execStream.exitCode.then((code) => {
      this.exitCodeValue = code;
      this.exited = true;
      this.kill = undefined;
      this.releaseIfFinished();
      // Write exit code to file
      void this.writeExitCode(code);
    });
  }

  private releaseIfFinished(): void {
    if (this.exited && this.drained) this.execStream = null;
  }

  /**
   * Consume both stdout and stderr streams and append to unified output file.
   */
  private async consumeStreams(execStream: ExecStream): Promise<void> {
    try {
      this.outputFd = await openRecordFile(
        this.outputPath,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
      );

      // Consume both streams concurrently, both writing to same file
      await Promise.all([
        this.consumeStream(execStream.stdout),
        this.consumeStream(execStream.stderr),
      ]);
    } catch (error) {
      log.debug(`MigratedBackgroundHandle.consumeStreams: ${errorMsg(error)}`);
    } finally {
      if (this.outputFd) {
        await this.outputFd.close();
        this.outputFd = null;
      }
    }
  }

  /**
   * Consume a stream and append to the shared output file.
   */
  private async consumeStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    try {
      const reader = stream.getReader();

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && this.outputFd) {
            await this.outputFd.write(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      // Stream may have been cancelled or process killed - that's fine
      log.debug(`MigratedBackgroundHandle.consumeStream: ${errorMsg(error)}`);
    }
  }

  /**
   * Write exit code to file.
   */
  private async writeExitCode(code: number): Promise<void> {
    try {
      await writeRecordFile(path.join(this.realOutputDir, EXIT_CODE_FILENAME), String(code));
    } catch (error) {
      log.debug(`MigratedBackgroundHandle.writeExitCode: ${errorMsg(error)}`);
    }
  }

  getExitCode(): Promise<number | null> {
    return Promise.resolve(this.exitCodeValue);
  }

  /** A local exec reports a signal death as exit code 0 and the signal on its evidence. */
  exitedBySignal(): Promise<boolean> {
    return Promise.resolve(this.localProcess?.exitSignal != null);
  }

  async terminate(): Promise<void> {
    // ExecStream has no kill method, so the foreground exec's abort is passed in. Workspace
    // removal terminates processes before deleting the checkout (#4760), so kill the process
    // and join its exit (bounded: a remote exec may never report one) before returning.
    // Released only after exit and drain: nothing is left to kill or cancel.
    const execStream = this.execStream;
    if (execStream == null) return;
    if (this.kill) {
      this.kill();
      await raceWithAbortAndTimeout(execStream.exitCode, {
        timeoutMs: MIGRATED_PROCESS_EXIT_JOIN_MS,
      }).catch(() => undefined);
    }
    try {
      await execStream.stdout.cancel();
      await execStream.stderr.cancel();
    } catch {
      // Streams may already be closed
    }
  }

  async dispose(): Promise<void> {
    // Close any open file handles
    await this.outputFd?.close().catch(() => {
      /* ignore */
    });
  }

  async getOutputFileSize(): Promise<number> {
    try {
      return await recordFileSize(this.outputPath);
    } catch (error) {
      log.debug(`MigratedBackgroundHandle.getOutputFileSize: ${errorMsg(error)}`);
      return 0;
    }
  }

  async writeMeta(metaJson: string): Promise<void> {
    // Swallowed on purpose (unlike RuntimeBackgroundHandle): registerMigratedProcess writes
    // fire-and-forget (a rethrow would surface as an unhandled rejection), and a missing
    // migrated record errs toward over-refusal, never under-refusal — the crash-orphan probe
    // fails closed on markerless pid-0 records and on unreadable ones alike.
    try {
      await writeRecordFile(path.join(this.realOutputDir, BG_META_FILENAME), metaJson);
    } catch (error) {
      log.debug(`MigratedBackgroundHandle.writeMeta: ${errorMsg(error)}`);
    }
  }

  async readOutput(
    offset: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead> {
    try {
      const fileSize = await this.getOutputFileSize();

      if (offset >= fileSize) {
        return { content: "", newOffset: offset, fileSize: offset };
      }

      return await readLocalOutputFile(this.outputPath, offset, fileSize, maxBytes, options);
    } catch (error) {
      log.debug(`MigratedBackgroundHandle.readOutput: ${errorMsg(error)}`);
      return { content: "", newOffset: offset, fileSize: offset };
    }
  }
}
