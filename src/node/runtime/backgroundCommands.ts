import { shellQuote } from "@/common/utils/shell";
import { buildGuardedCommand, buildShellExport } from "./shellEnv";
export { shellQuote };

/** Exit code for process killed by SIGKILL (128 + 9) */
export const EXIT_CODE_SIGKILL = 137;

/** Exit code for process killed by SIGTERM (128 + 15) */
export const EXIT_CODE_SIGTERM = 143;

/**
 * Where the wrapper's runner leaves the script's status for the wrapper (buildWrapperScript). It
 * stays in the record: the wrapper runs only builtins once the env exports may have changed PATH.
 */
const SCRIPT_STATUS_PATH = "$__MUX_EXIT_CODE_PATH.script";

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
 * Pattern: __MUX_EXIT_CODE_PATH=… && set -- "$1" "$0" "$BASH" && trap 'echo $? > exit_code' EXIT
 *   && trap ': > exit_signal; exit 143' TERM && (INT 130, QUIT 131) && restore BASH_ENV
 *   && cd /path && export K=V || exit;
 *   trap 'signaled=1' TERM INT QUIT;
 *   { ( trap - INT QUIT; exec "$3" -c "$1" "$2" 3>&- ) & trap '' TERM INT QUIT; exec 3>&-;
 *     wait $!; echo $? > exit_code.script; } & runner=$!; exec 3>&-;
 *   while wait $runner; [ $? -gt 128 ] && kill -0 $runner; do :; done; read status < exit_code.script;
 *   [ -z "$signaled" ] || : > exit_signal; exit $status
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
 * The signal traps (TERM, INT, QUIT) also create the empty exit_signal file before the wrapper
 * exits, so the record shows that a signal, not the script, ended the wrapper whatever code it
 * records (an exit wake reads it). The file exists before exit_code does. SIGKILL leaves neither
 * file, and nohup makes the wrapper ignore SIGHUP.
 *
 * fd 3 is the spawn command's output (buildSpawnCommand): the spawn command, and so the PID it
 * prints, ends only when every process that holds it has closed it. The wrapper closes it once it
 * has forked the runner, the runner once it has forked the script's bash and ignores signals, and
 * the script's bash as it starts, after its signal reset. So a signal sent once the caller has the
 * PID finds every trap set and the script running to receive it. A kill during the setup steps
 * exits 128 plus the signal. Bash would defer a trap until a foreground child ends, and a signal
 * that landed before the fork would never reach that child, so the group would run on: the script
 * runs in the background instead. The wrapper's `wait` returns at each signal, and bash can then
 * lose the status of a child that ended at the same time, so the runner, which ignores signals
 * and so waits without that race, hands the status over in a file. The wrapper records it: 128
 * plus the signal when the signal killed the script, or the code of the script's own trap, which a
 * stop must keep. The script's bash resets INT and QUIT because bash starts a background job
 * without job control with both ignored, and the ignore would survive its exec. A SIGQUIT in the
 * instant that bash starts can still be lost: `bash -c` drops it, with or without the wrapper.
 *
 * Known differences: `$$` in the script is its own PID, not the process group ID, and `$PPID` is
 * the runner's.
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
  // and so the `bash: line N:` prefix of its error messages, the same as the wrapper's. The
  // signal note is cleared first, so an env export of the same name cannot fake a signal. With no
  // status file, something killed the runner itself, which only SIGKILL can: the wrapper records
  // that kill's code. The loop waits again only after a signal cut the wait short while the runner
  // lives; a runner that is gone ends it, even when bash lost its status (`wait` then says 127).
  return buildGuardedCommand(
    parts,
    [
      "__MUX_SIGNALED=",
      "trap '__MUX_SIGNALED=1' TERM INT QUIT",
      `{ ( trap - INT QUIT; exec "$3" -c "$1" "$2" 3>&- ) & trap '' TERM INT QUIT; exec 3>&-; wait "$!"; echo "$?" > "${SCRIPT_STATUS_PATH}"; } & __MUX_RUNNER=$!`,
      "exec 3>&-",
      'while wait "$__MUX_RUNNER" 2>/dev/null; [ "$?" -gt 128 ] && kill -0 "$__MUX_RUNNER" 2>/dev/null; do :; done',
      `__MUX_STATUS=${EXIT_CODE_SIGKILL}`,
      `{ read -r __MUX_STATUS < "${SCRIPT_STATUS_PATH}"; } 2>/dev/null`,
      '[ -z "$__MUX_SIGNALED" ] || : > "$__MUX_EXIT_SIGNAL_PATH"',
      'exit "$__MUX_STATUS"',
    ].join("; ")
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

/**
 * Build the command that kills a process group and prints the exit code a stop publishes.
 *
 * Uses negative PID to kill entire process group.
 * Relies on set -m ensuring PID === PGID (process is its own group leader).
 * Sends SIGTERM, waits 2 seconds, then SIGKILL if still running, and prints EXIT_CODE_SIGKILL
 * after a force kill, else EXIT_CODE_SIGTERM. buildPublishExitCodeCommand writes that code: the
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
  // After sleep 2, either the process exited (SIGTERM code) or we escalate to SIGKILL.
  return (
    `kill -15 ${negPid} 2>/dev/null || true; ` +
    `sleep 2; ` +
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
