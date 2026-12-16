import { shellQuote } from "@/common/utils/shell";
import { buildGuardedCommand, buildShellExport } from "./shellEnv";
export { shellQuote };

/** Exit code for process killed by SIGKILL (128 + 9) */
export const EXIT_CODE_SIGKILL = 137;

/** Exit code for process killed by SIGTERM (128 + 15) */
export const EXIT_CODE_SIGTERM = 143;

/** Where buildSpawnCommand keeps BASH_ENV while the wrapper starts. */
const HIDDEN_BASH_ENV = "__MUX_BASH_ENV";

/** Exit codes for a process killed by SIGINT (128 + 2) and SIGQUIT (128 + 3) */
const EXIT_CODE_SIGINT = 130;
const EXIT_CODE_SIGQUIT = 131;

/**
 * Parse exit code from file content.
 * Returns null if content is empty or not a valid number.
 */
export function parseExitCode(content: string): number | null {
  const code = parseInt(content.trim(), 10);
  return isNaN(code) ? null : code;
}
/**
 * Parse PID from buildSpawnCommand output.
 * Returns the PID or null if invalid.
 */
export function parsePid(output: string): number | null {
  const pid = parseInt(output.trim(), 10);
  return isNaN(pid) || pid <= 0 ? null : pid;
}

/**
 * Shared command builders for background process management.
 * Used by both LocalRuntime and SSHRuntime for parity.
 */

/**
 * Options for building the wrapper script that runs inside bash.
 */
export interface WrapperScriptOptions {
  /** Path where exit code will be written */
  exitCodePath: string;
  /** Path of the empty file the wrapper creates when it receives SIGTERM (see buildWrapperScript) */
  exitSignalPath: string;
  /** Working directory for the script */
  cwd: string;
  /** Name of the environment variable containing the translated cwd; takes precedence over cwd. */
  cwdEnvVar?: string;
  /** Environment variables to export */
  env?: Record<string, string>;
}

/**
 * Build the wrapper script that captures exit code and sets up environment.
 * Pattern: set -- "$1" "$0" "$BASH" && trap 'echo $? > exit_code' EXIT && trap ': > exit_signal; exit 143' TERM && (INT 130, QUIT 131) && exec 3>&- && restore BASH_ENV && cd /path && export K=V || exit; trap 'S=$?; : > exit_signal; exit $S' TERM INT QUIT; "$3" -c "$1" "$2"
 *
 * The user script is not part of the wrapper: buildSpawnCommand passes it as `$1`, and the
 * wrapper runs it in a child bash. The wrapper stays alive as the recorded PID (the process group
 * leader) and owns the traps, so the exit code is recorded even when the script:
 * - ends with `exec <cmd>`, which would otherwise replace the shell that holds the EXIT trap;
 * - sets its own EXIT or TERM trap, which would otherwise replace the wrapper's;
 * - changes `__MUX_EXIT_CODE_PATH` or the directory the trap writes from.
 * Not a `( script )` subshell: bash parses a compound command whole before it runs it, so
 * `shopt -s extglob` would not apply to later lines, a trailing backslash would join the closing
 * `)`, and a syntax error anywhere would run no line. The child bash parses the script line by
 * line, like `bash -c script`. The script is an argument, not quoted text inside the wrapper, so
 * the spawn command is no longer than before.
 *
 * The signal traps (TERM, INT, QUIT) also create the empty exit_signal file before they exit, so
 * the record shows that a signal, not the script, ended the wrapper whatever code it records (an
 * exit wake reads it). The file exists before exit_code does. SIGKILL leaves neither file, and
 * nohup makes the wrapper ignore SIGHUP.
 *
 * The wrapper closes fd 3, which buildSpawnCommand points at the spawn command's output, once its
 * traps are set: the spawn command, and so the PID it prints, ends only then. A kill as soon as
 * the caller has the PID would otherwise land before the traps and leave no exit_code at all.
 * The wrapper's bash sources no BASH_ENV (buildSpawnCommand), so nothing it starts holds fd 3.
 *
 * A kill that lands while the script's bash is between its fork and its exec reaches only the
 * wrapper, which is where most kills sent as soon as the spawn returns land (measured on Linux):
 * the script runs on, and the wrapper records its status with the marker when it ends. Bash 3.2
 * (macOS) can drop the wrapper's trap too (6 of 40), so the record reads as the script's own
 * exit. A stop escalates to SIGKILL after 2 s and records 137. Running the script in the
 * background and waiting for it would close that window, but bash 3.2 starts a background job
 * with SIGINT and SIGQUIT ignored for good, so the script would ignore both at any time.
 *
 * Known differences: `$$` in the script is the child's PID, not the process group ID, and a stop
 * prints `Terminated` with the child command line instead of the script's command. Bash does not
 * exec the child in place of the wrapper (its last-command optimization) while traps are set.
 */
export function buildWrapperScript(options: WrapperScriptOptions): string {
  const parts: string[] = [];

  // Set up trap first to capture exit code.
  //
  // IMPORTANT: Do NOT inline shellQuote(exitCodePath) inside a double-quoted trap string.
  // If the path contains a single quote (e.g. processId derived from script contains quotes),
  // shellQuote() will emit the POSIX escape pattern '\''"'"'\'', which contains double quotes
  // and will break the surrounding double quotes.
  //
  // Instead, assign the (quoted) path to a variable and reference it from the trap.
  parts.push(`__MUX_EXIT_CODE_PATH=${shellQuote(options.exitCodePath)}`);
  parts.push(`__MUX_EXIT_SIGNAL_PATH=${shellQuote(options.exitSignalPath)}`);
  // Bash sets $BASH to its own path at startup. It is saved as positional parameter $3 (after
  // the script in $1 and buildSpawnCommand's $0 in $2), not in a variable: the env exports below
  // can replace any variable, including BASH, but not a positional parameter.
  parts.push(`set -- "$1" "$0" "$BASH"`);
  parts.push(`trap 'echo $? > "$__MUX_EXIT_CODE_PATH"' EXIT`);
  // Without a TERM trap, bash killed by SIGTERM runs the EXIT trap with `$?` = 0, so a stopped
  // process would record 0. This trap runs only on SIGTERM and makes the EXIT trap record 128+15,
  // which lets buildPublishExitCodeCommand publish a stop's code only when no file exists.
  parts.push(`trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit ${EXIT_CODE_SIGTERM}' TERM`);
  // Untrapped, SIGINT ends bash the same way (the EXIT trap records 0) and SIGQUIT records 131
  // with no marker: both would read as the script's own exit.
  parts.push(`trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit ${EXIT_CODE_SIGINT}' INT`);
  parts.push(`trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit ${EXIT_CODE_SIGQUIT}' QUIT`);
  parts.push("exec 3>&-");
  // buildSpawnCommand hid BASH_ENV from this shell, so it sourced nothing that could inherit fd 3;
  // the script's own bash gets it back and sources it, as it did before the handshake.
  parts.push(`{ [ -z "\${${HIDDEN_BASH_ENV}+x}" ] || export BASH_ENV="$${HIDDEN_BASH_ENV}"; }`);
  parts.push(`unset ${HIDDEN_BASH_ENV}`);

  // Change to working directory
  if (options.cwdEnvVar) {
    parts.push(`__MUX_CWD="$${options.cwdEnvVar}"`);
    parts.push(`unset ${options.cwdEnvVar}`);
    parts.push('cd "$__MUX_CWD"');
  } else {
    parts.push(`cd ${shellQuote(options.cwd)}`);
  }

  // Add environment variable exports
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      parts.push(buildShellExport(key, value));
    }
  }

  // A failed step skips the script (#5192). `"$2"` (the wrapper's `$0`) keeps the child's `$0`,
  // and so the `bash: line N:` prefix of its error messages, the same as the wrapper's.
  //
  // While the child runs, a signal to the group reaches the child too, and bash runs the
  // wrapper's trap only after the child exits, with `$?` set to the child's status: 128 plus the
  // signal when it killed the child, or the code of the script's own trap, which a stop must
  // keep. During the setup steps above there is no child status yet, so the traps there exit
  // 128 plus the signal. A signal in the instant between this trap and the child's fork records
  // 0, with the marker; one between the fork and the child's exec reaches only the wrapper, whose
  // trap then waits for the script to end. The trap saves `$?` before the marker write replaces it.
  return buildGuardedCommand(
    parts,
    `trap '__MUX_TERM_STATUS=$?; : > "$__MUX_EXIT_SIGNAL_PATH"; exit $__MUX_TERM_STATUS' TERM INT QUIT; "$3" -c "$1" "$2"`
  );
}

/**
 * Options for building the spawn command.
 */
export interface SpawnCommandOptions {
  /** The wrapper script to execute */
  wrapperScript: string;
  /** The user script, passed to the wrapper as `$1` (see buildWrapperScript) */
  script: string;
  /** Path for unified output (stdout + stderr) redirection */
  outputPath: string;
  /** Path to bash executable (defaults to "bash") */
  bashPath?: string;
  /** Path to nohup (defaults to "nohup") */
  nohupPath?: string;
  /** Function to quote paths for shell (default: shellQuote). Use expandTildeForSSH for SSH. */
  quotePath?: (path: string) => string;
}

/**
 * Build the spawn command using subshell + nohup pattern.
 *
 * Uses subshell (...) to isolate the process group so the outer shell exits immediately.
 * set -m: enables job control so backgrounded process gets its own process group (PID === PGID)
 * nohup: ignores SIGHUP (survives terminal hangup)
 *
 * stdout and stderr are merged into a single output file with 2>&1 for unified display.
 * fd 3 keeps the command's own output open until the wrapper's traps are set (buildWrapperScript).
 * BASH_ENV, the one file a non-interactive bash sources at start, is hidden from the wrapper
 * until then: a daemon it starts (`eval "$(ssh-agent -s)"`) would inherit fd 3 and hold the
 * command for as long as it lives.
 *
 * Returns PID via echo. With set -m, PID === PGID (process is its own group leader).
 */
export function buildSpawnCommand(options: SpawnCommandOptions): string {
  const bash = options.bashPath ?? "bash";
  const nohup = options.nohupPath === undefined ? "nohup" : shellQuote(options.nohupPath);
  const quotePath = options.quotePath ?? shellQuote;

  return (
    `(set -m; [ -z "\${BASH_ENV+x}" ] || { export ${HIDDEN_BASH_ENV}="$BASH_ENV"; unset BASH_ENV; }; ` +
    `${nohup} ${shellQuote(bash)} -c ${shellQuote(options.wrapperScript)} ` +
    `${shellQuote(bash)} ${shellQuote(options.script)} ` +
    `3>&1 > ${quotePath(options.outputPath)} 2>&1 ` +
    `< /dev/null & echo $!)`
  );
}

/** How long a stop waits for a process group to exit on SIGTERM before it sends SIGKILL. */
export const KILL_GROUP_GRACE_MS = 2_000;
/** The grace counted in the 0.1 s polls of buildKillGroupCommand. */
const KILL_GRACE_TENTHS = KILL_GROUP_GRACE_MS / 100;

/**
 * Build the command that kills a process group and prints the exit code a stop publishes.
 *
 * Uses negative PID to kill entire process group.
 * Relies on set -m ensuring PID === PGID (process is its own group leader).
 * Sends SIGTERM, gives the group up to KILL_GROUP_GRACE_MS to exit, then SIGKILL if still running,
 * and prints EXIT_CODE_SIGKILL after a force kill, else EXIT_CODE_SIGTERM. The grace ends as soon
 * as the group is gone, so a stop of a process that exits on SIGTERM returns at once instead of
 * after the whole grace (task_stop, workspace cleanup). A `sleep` without fractional seconds
 * (strict POSIX, some BusyBox builds) fails at once, so that host waits in whole seconds and keeps
 * the full grace. buildPublishExitCodeCommand writes that code: the
 * kill runs outside the macOS agent sandbox (a sandboxed kill cannot signal another sandbox),
 * and the write must not, because a sandboxed command can put a link in place of its record.
 *
 * Still open (#5481): the command signals the group without knowing whether the process
 * already exited. The caller's in-memory status follows a natural exit only when something polls
 * it, so a stop after an unobserved exit still signals the group, whose PGID may by then belong
 * to an unrelated group. The exit_code file is not used to decide this: the script can write it, and neither it nor a live PGID proves the group is this
 * record's.
 *
 * @param pid - Process ID (equals PGID due to set -m in buildSpawnCommand)
 */
export function buildKillGroupCommand(pid: number): string {
  const negPid = -pid; // Negative PID targets process group (PID === PGID due to set -m)
  // The grace counts tenths of a second: 0.1 s per poll, or 1 s where sleep takes whole seconds
  // only. After it, either the group exited (SIGTERM code) or we escalate to SIGKILL.
  return (
    `kill -15 ${negPid} 2>/dev/null || true; ` +
    `xum_grace=0; ` +
    `while [ "$xum_grace" -lt ${KILL_GRACE_TENTHS} ] && kill -0 ${negPid} 2>/dev/null; do ` +
    `if sleep 0.1 2>/dev/null; then xum_grace=$((xum_grace + 1)); ` +
    `else sleep 1; xum_grace=$((xum_grace + 10)); fi; ` +
    `done; ` +
    `if kill -0 ${negPid} 2>/dev/null; then ` +
    `kill -9 ${negPid} 2>/dev/null || true; ` +
    `echo ${EXIT_CODE_SIGKILL}; ` +
    `else ` +
    `echo ${EXIT_CODE_SIGTERM}; ` +
    `fi`
  );
}

/**
 * Build the command that publishes a stopped process's exit code (see buildKillGroupCommand).
 *
 * The command never overwrites an exit_code file: it publishes the code only when no file exists
 * (`[ -e ]`, then noclobber `set -C` so the create is O_EXCL). A code the wrapper's EXIT trap
 * wrote (a natural exit, or 143 from its TERM trap) always wins.
 *
 * @param exitCode - The code buildKillGroupCommand printed
 * @param exitCodePath - Path to write exit code (raw, will be quoted by quotePath)
 * @param quotePath - Function to quote path (default: shellQuote). Use expandTildeForSSH for SSH.
 */
export function buildPublishExitCodeCommand(
  exitCode: number,
  exitCodePath: string,
  quotePath: (p: string) => string = shellQuote
): string {
  const quotedExitCodePath = quotePath(exitCodePath);
  // `[ -e ]` first: noclobber still opens an existing FIFO or device, which can block.
  return `[ -e ${quotedExitCodePath} ] || (set -C; echo ${exitCode} > ${quotedExitCodePath}) 2>/dev/null || true`;
}
