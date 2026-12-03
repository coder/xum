import type { RemovedProcess } from "@/common/utils/tools/toolDefinitions";
import { shellQuote } from "@/common/utils/shell";
import { log } from "@/node/services/log";
import { execBuffered } from "@/node/utils/runtime/helpers";
import type { Runtime } from "./Runtime";

/**
 * Stops the processes a removed sub-agent left running (task_remove, the user's sub-agent
 * removal). Removal's background cleanup stops only the process groups of running background
 * tasks, so these survive it: a daemon a finished task left in its group (`server &`), a job a
 * call detached with `setsid -f`, and a grandchild that left its task's group (`setsid`,
 * `timeout`). Every bash call of a workspace, foreground or background, runs with
 * `XUM_WORKSPACE_ID=<id>`, and descendants inherit it, so the sweep finds them by that entry in
 * /proc/<pid>/environ, as remoteExecMarker.ts does for remote execs (#6923). A process that
 * clears its environment (`env -i`) escapes, and without /proc (macOS) nothing is checked.
 */
export interface WorkspaceProcessSweep {
  processes: RemovedProcess[];
  /** "unavailable": no /proc, or the sweep did not finish, so unlisted processes may still run. */
  processCheck?: "unavailable";
}

const NO_PROC_LINE = "NOPROC";
const DONE_LINE = "DONE";
const SWEEP_TIMEOUT_SECS = 20;

/**
 * Bash that SIGTERMs every process whose environment holds the exact entry
 * `XUM_WORKSPACE_ID=<id>`, SIGKILLs the ones left after 1 s, and prints one line per process:
 * `P <pid> <pgid> <name>` when found, then `S <pid>` (stopped) or `R <pid>` (still running).
 *
 * `<name>` is /proc/<pid>/comm (the executable's name, which the kernel caps at 15 bytes), never
 * the command line: argv can hold the project's secrets (`server --token "$TOKEN"`), and the
 * result goes to the model and to disk.
 *
 * The script and its ancestors never match, even when they run with that entry in their
 * environment: Xum's own process (an ancestor) is spared. `ppid_of` reads PPid with builtins, so
 * walking the chain forks nothing. The script's only child during the scan is its `grep`, which
 * has exited (and so fails the exact check) before any candidate is checked. A pid is checked for
 * the marker again right before each signal and each verdict, so a recycled pid or a zombie
 * (whose environ is empty) reads as stopped.
 */
export function buildWorkspaceProcessSweepScript(workspaceId: string): string {
  const marker = shellQuote(`XUM_WORKSPACE_ID=${workspaceId}`);
  return [
    `m=${marker}`,
    `if [ ! -d /proc/self ]; then echo ${NO_PROC_LINE}; exit 0; fi`,
    'ppid_of() { PP=; while read -r k v _; do if [ "$k" = PPid: ]; then PP=$v; return 0; fi; done < "/proc/$1/status"; } 2>/dev/null',
    'marked() { while IFS= read -r -d \'\' e; do [ "$e" = "$m" ] && return 0; done < "/proc/$1/environ"; return 1; } 2>/dev/null',
    // The script and its ancestors.
    'own=" "; p=$$; n=0',
    'while [ -n "$p" ] && [ "$p" != 0 ] && [ $n -lt 256 ]; do own="$own$p "; ppid_of "$p"; p=$PP; n=$((n + 1)); done',
    "found=",
    // One grep reads every environ (a substring prefilter); `marked` then checks the exact entry.
    'for f in $(grep -lF -- "$m" /proc/[0-9]*/environ 2>/dev/null); do',
    "  c=${f#/proc/}; c=${c%/environ}",
    '  case "$own" in *" $c "*) continue ;; esac',
    '  marked "$c" || continue',
    '  s=; read -r s < "/proc/$c/stat" 2>/dev/null || continue',
    "  s=${s##*) }; set -- $s",
    // `read` is a builtin and stops at the newline the kernel appends.
    '  nm=; read -r nm < "/proc/$c/comm" 2>/dev/null',
    '  printf \'P\\t%s\\t%s\\t%s\\n\' "$c" "$3" "$nm"',
    '  found="$found $c"',
    "done",
    'alive() { a=; for c in $found; do kill -0 "$c" 2>/dev/null && marked "$c" && a="$a $c"; done; }',
    'if [ -n "$found" ]; then',
    '  for c in $found; do marked "$c" && kill -TERM "$c" 2>/dev/null; done',
    // Up to 1 s for SIGTERM; `sleep 0.1` falls back to whole seconds where sleep takes no fractions.
    '  n=0; alive; while [ -n "$a" ] && [ $n -lt 10 ]; do sleep 0.1 2>/dev/null || sleep 1; alive; n=$((n + 1)); done',
    '  if [ -n "$a" ]; then for c in $a; do marked "$c" && kill -KILL "$c" 2>/dev/null; done; sleep 0.2 2>/dev/null || sleep 1; fi',
    '  for c in $found; do if kill -0 "$c" 2>/dev/null && marked "$c"; then printf \'R\\t%s\\n\' "$c"; else printf \'S\\t%s\\n\' "$c"; fi; done',
    "fi",
    `echo ${DONE_LINE}`,
  ].join("\n");
}

/** A `P` (found) or `S` (stopped) line of the script's output. */
type SweepLine =
  | { kind: "found"; pid: number; processGroup: number; name: string }
  | { kind: "stopped"; pid: number };

/** One line of the script's output; undefined for any other line (`R`, `DONE`, noise). */
function parseSweepLine(line: string): SweepLine | undefined {
  const [kind, pidText, processGroupText, ...name] = line.split("\t");
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (kind === "P") {
    const processGroup = Number(processGroupText);
    return { kind: "found", pid, processGroup, name: name.join(" ").trim() };
  }
  return kind === "S" ? { kind: "stopped", pid } : undefined;
}

function removedProcess(
  line: Extract<SweepLine, { kind: "found" }>,
  taskIdByProcessGroup: ReadonlyMap<number, string>,
  stopped: ReadonlySet<number>
): RemovedProcess {
  const taskId = taskIdByProcessGroup.get(line.processGroup);
  return {
    pid: line.pid,
    name: line.name,
    ...(taskId != null ? { taskId } : {}),
    outcome: stopped.has(line.pid) ? "stopped" : "still_running",
  };
}

/**
 * The sweep's report from the script's output. `taskIdByProcessGroup` maps the process group of
 * each background task the workspace had (its recorded pid) to its task ID. A process with no
 * verdict line (the sweep was cut off) is reported still running.
 */
export function parseWorkspaceProcessSweep(
  stdout: string,
  taskIdByProcessGroup: ReadonlyMap<number, string>
): WorkspaceProcessSweep {
  const lines = stdout.split("\n");
  if (lines.includes(NO_PROC_LINE)) return { processes: [], processCheck: "unavailable" };
  const parsed = lines.map(parseSweepLine).filter((line) => line != null);
  const stopped = new Set(parsed.filter((line) => line.kind === "stopped").map((line) => line.pid));
  const processes = parsed
    .filter((line) => line.kind === "found")
    .map((line) => removedProcess(line, taskIdByProcessGroup, stopped));
  return lines.includes(DONE_LINE) ? { processes } : { processes, processCheck: "unavailable" };
}

/**
 * Runs the sweep on the workspace's runtime. Never throws: a runtime that cannot be created or a
 * failed run reads "unavailable".
 */
export async function sweepWorkspaceProcesses(
  getRuntime: () => Runtime,
  workspaceId: string,
  taskIdByProcessGroup: ReadonlyMap<number, string>
): Promise<WorkspaceProcessSweep> {
  try {
    const script = buildWorkspaceProcessSweepScript(workspaceId);
    const result = await execBuffered(getRuntime(), script, {
      cwd: "/tmp",
      timeout: SWEEP_TIMEOUT_SECS,
      // A fixed Xum script that runs no agent code, and its kill must reach sandboxed processes.
      sandbox: "internal",
    });
    return parseWorkspaceProcessSweep(result.stdout, taskIdByProcessGroup);
  } catch (error) {
    log.warn("Sweeping a removed workspace's processes failed", { workspaceId, error });
    return { processes: [], processCheck: "unavailable" };
  }
}
