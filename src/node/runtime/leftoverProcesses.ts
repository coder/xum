import { TASK_REMOVE_MAX_LISTED_PROCESSES } from "@/common/constants/toolLimits";
import type { LeftoverProcess } from "@/common/utils/tools/toolDefinitions";
import { shellQuote } from "@/common/utils/shell";
import { log } from "@/node/services/log";
import { execBuffered } from "@/node/utils/runtime/helpers";
import type { Runtime } from "./Runtime";

/**
 * Lists the processes a removed sub-agent left running (task_remove, the user's sub-agent
 * removal). Removal's background cleanup stops only the process groups of running background
 * tasks, so these survive it: a daemon a finished task left in its group (`server &`), a job a
 * call detached with `setsid -f`, and a grandchild that left its task's group (`setsid`,
 * `timeout`). Every bash call of a workspace, foreground or background, runs with
 * `XUM_WORKSPACE_ID=<id>`, and descendants inherit it, so the check finds them by that entry in
 * /proc/<pid>/environ, as remoteExecMarker.ts does for remote execs (#6923). A process that
 * clears its environment (`env -i`) escapes, and without /proc (macOS) nothing is checked.
 *
 * It only lists them and never signals them: the entry is not proof enough to kill. Two Xum
 * installations on one host can share a legacy workspace ID, so a process that carries it may
 * not be this sub-agent's. The caller tells the user or the model which pids still run.
 */
export interface LeftoverProcesses {
  processes: LeftoverProcess[];
  /** How many more processes the check found but left out of `processes`. */
  processesOmitted?: number;
  /**
   * "unavailable": no /proc or no grep, no metadata to reach the runtime with, or the check did
   * not finish, so unlisted processes may still run.
   */
  processCheck?: "unavailable";
}

const NO_PROC_LINE = "NOPROC";
const DONE_LINE = "DONE";
const OMITTED_LINE = "O";
const CHECK_TIMEOUT_SECS = 20;
/**
 * A backstop: the listed-process cap already bounds the output to a few KiB. An output cut here
 * loses its DONE line, so it reads "unavailable".
 */
const CHECK_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Bash that prints `P <pid> <pgid>` for each process whose environment holds the exact entry
 * `XUM_WORKSPACE_ID=<id>`, at most `maxListed` of them, then `O <count>` for the rest and `DONE`.
 *
 * It prints no name and no command line: argv can hold the project's secrets
 * (`server --token "$TOKEN"`), a process can write anything to its own /proc/<pid>/comm, and the
 * result goes to the model and to disk. /proc/<pid>/stat is read whole and cut after its last
 * `) `, so a comm holding `) ` or a newline cannot shift the pgid field.
 *
 * The script and its ancestors never match, even when they run with that entry in their
 * environment: Xum's own process (an ancestor) is not listed. `ppid_of` reads PPid with builtins,
 * so walking the chain forks nothing. The script's only child during the scan is its `grep`,
 * which has exited (and so fails the exact check) before any candidate is checked.
 */
export function buildLeftoverProcessScript(
  workspaceId: string,
  maxListed = TASK_REMOVE_MAX_LISTED_PROCESSES
): string {
  const marker = shellQuote(`XUM_WORKSPACE_ID=${workspaceId}`);
  return [
    `m=${marker}`,
    // Without grep the scan would find nothing and still print DONE, a false clean check.
    `if [ ! -d /proc/self ] || ! command -v grep >/dev/null 2>&1; then echo ${NO_PROC_LINE}; exit 0; fi`,
    'ppid_of() { PP=; while read -r k v _; do if [ "$k" = PPid: ]; then PP=$v; return 0; fi; done < "/proc/$1/status"; } 2>/dev/null',
    'marked() { while IFS= read -r -d \'\' e; do [ "$e" = "$m" ] && return 0; done < "/proc/$1/environ"; return 1; } 2>/dev/null',
    // The script and its ancestors.
    'own=" "; p=$$; n=0',
    'while [ -n "$p" ] && [ "$p" != 0 ] && [ $n -lt 256 ]; do own="$own$p "; ppid_of "$p"; p=$PP; n=$((n + 1)); done',
    "listed=0; omitted=0",
    // One grep reads every environ (a substring prefilter); `marked` then checks the exact entry.
    'for f in $(grep -lF -- "$m" /proc/[0-9]*/environ 2>/dev/null); do',
    "  c=${f#/proc/}; c=${c%/environ}",
    '  case "$own" in *" $c "*) continue ;; esac',
    '  marked "$c" || continue',
    `  if [ $listed -ge ${maxListed} ]; then omitted=$((omitted + 1)); continue; fi`,
    // `read -d ''` reads the whole file (it holds no NUL) and fails at its end, so test the text.
    '  s=; read -r -d \'\' s < "/proc/$c/stat" 2>/dev/null; [ -n "$s" ] || continue',
    "  s=${s##*) }; set -- $s",
    '  printf \'P\\t%s\\t%s\\n\' "$c" "$3"',
    "  listed=$((listed + 1))",
    "done",
    `if [ $omitted -gt 0 ]; then printf '${OMITTED_LINE}\\t%s\\n' "$omitted"; fi`,
    `echo ${DONE_LINE}`,
  ].join("\n");
}

/** A `P` (listed) or `O` (omitted) line of the script's output. */
type CheckLine =
  | { kind: "listed"; pid: number; processGroup: number }
  | { kind: "omitted"; count: number };

/** One line of the script's output; undefined for any other line (`DONE`, noise). */
function parseCheckLine(line: string): CheckLine | undefined {
  const [kind, valueText, processGroupText] = line.split("\t");
  // The pid, or on an `O` line the count.
  const value = Number(valueText);
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  if (kind === "P") return { kind: "listed", pid: value, processGroup: Number(processGroupText) };
  if (kind === OMITTED_LINE) return { kind: "omitted", count: value };
  return undefined;
}

/**
 * The check's report from the script's output. `taskIdByProcessGroup` maps the process group of
 * each background task the workspace had (its recorded pid) to its task ID.
 */
export function parseLeftoverProcesses(
  stdout: string,
  taskIdByProcessGroup: ReadonlyMap<number, string>
): LeftoverProcesses {
  const lines = stdout.split("\n");
  if (lines.includes(NO_PROC_LINE)) return { processes: [], processCheck: "unavailable" };
  const parsed = lines.map(parseCheckLine).filter((line) => line != null);
  const processes = parsed
    .filter((line) => line.kind === "listed")
    .map((line): LeftoverProcess => {
      const taskId = taskIdByProcessGroup.get(line.processGroup);
      return { pid: line.pid, ...(taskId != null ? { taskId } : {}) };
    });
  const omitted = parsed.find((line) => line.kind === "omitted");
  return {
    processes,
    ...(omitted != null ? { processesOmitted: omitted.count } : {}),
    ...(lines.includes(DONE_LINE) ? {} : { processCheck: "unavailable" }),
  };
}

/**
 * Runs the check on the workspace's runtime. Never throws: a runtime that cannot be created or a
 * failed run reads "unavailable".
 */
export async function listLeftoverProcesses(
  getRuntime: () => Runtime,
  workspaceId: string,
  taskIdByProcessGroup: ReadonlyMap<number, string>
): Promise<LeftoverProcesses> {
  try {
    const script = buildLeftoverProcessScript(workspaceId);
    const result = await execBuffered(getRuntime(), script, {
      cwd: "/tmp",
      timeout: CHECK_TIMEOUT_SECS,
      maxOutputBytes: CHECK_MAX_OUTPUT_BYTES,
      // A fixed Xum script that runs no agent code, and it must read sandboxed processes' /proc.
      sandbox: "internal",
    });
    return parseLeftoverProcesses(result.stdout, taskIdByProcessGroup);
  } catch (error) {
    log.warn("Listing a removed workspace's leftover processes failed", { workspaceId, error });
    return { processes: [], processCheck: "unavailable" };
  }
}
