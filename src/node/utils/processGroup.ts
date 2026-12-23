/**
 * Whether a Unix process group still has a live process, and which processes are in it.
 *
 * A bash-only call's `&` processes stay in its shell's group (exec spawns the shell detached, so
 * its PID is the group ID) and outlive the shell, as in a terminal: the call ends when the group
 * drains. A signal to the group (`kill -0 -<pgid>`) succeeds while any member exists, zombies
 * included, and the official Docker image runs Xum as PID 1 with no init, so an orphan that exits
 * there stays a zombie for good. On Linux a /proc scan therefore confirms a group the signal finds;
 * other platforms (an init reaps orphans) trust the signal.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { isErrnoWithCode } from "./fs";
import { nodeClock, type HostClock } from "./hostClock";

export interface ProcessGroupMember {
  readonly pid: number;
  /**
   * The program's name, never its arguments: the shell expands a variable such as a project
   * secret into the arguments, and the name reaches the model.
   */
  readonly name: string;
}

/** Up to a limit of a group's live processes, oldest PID first, and how many it has in all. */
export interface ProcessGroupMembers {
  readonly listed: readonly ProcessGroupMember[];
  readonly total: number;
}

/**
 * The gap between two /proc scans of one group starts short, so a group that drains to zombies
 * right after its shell's exit is seen as drained within the bash tool's grace, and doubles up to
 * a few seconds, so a long-running group costs about one scan per few seconds.
 */
const FIRST_SCAN_GAP_MS = 25;
const MAX_SCAN_GAP_MS = 3_000;

/** A drain watch polls at a tenth of the time it has run, within these bounds. */
const MIN_DRAIN_POLL_MS = 25;
const MAX_DRAIN_POLL_MS = 1_000;

/** Whether a signal reaches the group: ESRCH when no process (not even a zombie) is left. */
function groupSignalable(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM: the group exists, owned by another user.
    return isErrnoWithCode(error, "EPERM");
  }
}

/** Whether no process is left in group `pgid`, not even a zombie: only ESRCH proves it. */
export function processGroupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return isErrnoWithCode(error, "ESRCH");
  }
}

/** Fields of a /proc/<pid>/stat line after the command name, which can hold spaces and parens. */
export function statFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/** How many /proc stat files one scan reads at once: each read holds a file descriptor. */
export const SCAN_READS_AT_ONCE = 32;

/** Whether group `pgid` holds `pid`, alive; undefined when the process is gone. */
async function procGroupMember(pid: number, pgid: number): Promise<boolean | undefined> {
  try {
    // After the name: state, ppid, pgrp.
    const [state, , pgrp] = statFields(await fs.readFile(`/proc/${pid}/stat`, "utf8"));
    return Number(pgrp) === pgid && state !== "Z";
  } catch (error) {
    // The process exited during the scan. Any other failure (EMFILE) proves nothing, so it
    // fails the scan and the caller trusts the signal.
    if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ESRCH")) return undefined;
    throw error;
  }
}

/** The live (non-zombie) processes of group `pgid`, from /proc, oldest PID first. */
async function procGroupPids(pgid: number): Promise<number[]> {
  const entries = await fs.readdir("/proc");
  const pids = entries
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .sort((a, b) => a - b);
  const members: number[] = [];
  for (let start = 0; start < pids.length; start += SCAN_READS_AT_ONCE) {
    const batch = pids.slice(start, start + SCAN_READS_AT_ONCE);
    const inGroup = await Promise.all(batch.map((pid) => procGroupMember(pid, pgid)));
    batch.forEach((pid, i) => {
      if (inGroup[i] === true) members.push(pid);
    });
  }
  return members;
}

/** The program name /proc gives `pid` (its stat line's second field), or "" once it is gone. */
async function procName(pid: number): Promise<string> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
  } catch {
    return "";
  }
}

/** The live processes of group `pgid` from `ps`, for platforms without /proc. */
export async function psGroupMembers(pgid: number): Promise<ProcessGroupMember[]> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,pgid=,stat=,comm="]);
  const members: ProcessGroupMember[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match == null || Number(match[2]) !== pgid || match[3].startsWith("Z")) continue;
    // macOS ps gives comm as the executable's path.
    members.push({ pid: Number(match[1]), name: path.basename(match[4]) });
  }
  return members.sort((a, b) => a.pid - b.pid);
}

/** Up to `limit` of the live processes of group `pgid`, and their count. */
export async function listProcessGroupMembers(
  pgid: number,
  limit: number
): Promise<ProcessGroupMembers> {
  if (!groupSignalable(pgid)) return { listed: [], total: 0 };
  try {
    if (process.platform !== "linux") {
      const members = await psGroupMembers(pgid);
      return { listed: members.slice(0, limit), total: members.length };
    }
    const pids = await procGroupPids(pgid);
    const listed = await Promise.all(
      pids.slice(0, limit).map(async (pid) => ({ pid, name: await procName(pid) }))
    );
    return { listed, total: pids.length };
  } catch {
    // No listing; the group itself is still there.
    return { listed: [], total: 0 };
  }
}

/** Answers whether one process group still has a live process (see the file comment). */
export class ProcessGroupCheck {
  private lastScanMs: number | undefined;
  private scanGapMs = FIRST_SCAN_GAP_MS;

  constructor(
    readonly pgid: number,
    private readonly clock: HostClock = nodeClock
  ) {}

  /**
   * False once no live process is left in the group: the signal finds none, or on Linux a scan
   * finds only zombies. Between scans a group the signal finds counts as live. Never rejects.
   */
  async hasLiveProcess(): Promise<boolean> {
    if (!groupSignalable(this.pgid)) return false;
    if (process.platform !== "linux") return true;
    const now = this.clock.nowMs();
    if (this.lastScanMs !== undefined && now - this.lastScanMs < this.scanGapMs) return true;
    if (this.lastScanMs !== undefined) {
      this.scanGapMs = Math.min(this.scanGapMs * 2, MAX_SCAN_GAP_MS);
    }
    this.lastScanMs = now;
    return scansFindLiveProcess(this.pgid);
  }
}

/** Whether /proc shows group `pgid` a live process; true when /proc cannot be read. */
async function scansFindLiveProcess(pgid: number): Promise<boolean> {
  try {
    if ((await procGroupPids(pgid)).length > 0) return true;
    // A scan is no snapshot: a member that forks and exits between the scan's listing and its
    // read leaves a child that the listing missed. Only a second scan, listed after the first
    // ended, that also finds no live process proves the group drained.
    return groupSignalable(pgid) && (await procGroupPids(pgid)).length > 0;
  } catch {
    // No /proc to read: trust the signal.
    return true;
  }
}

/** Whether this platform has process groups to signal: Windows has none. */
export function hasProcessGroups(): boolean {
  return process.platform !== "win32";
}

/** A check of group `pgid`, or undefined where there are no process groups. */
export function checkProcessGroup(
  pgid: number,
  clock: HostClock = nodeClock
): ProcessGroupCheck | undefined {
  return hasProcessGroups() ? new ProcessGroupCheck(pgid, clock) : undefined;
}

export interface ProcessGroupDrain {
  /** Resolves once the check finds no live process in the group. Never rejects. */
  readonly drained: Promise<void>;
  /** Whether the last check found the group drained. */
  isDrained(): boolean;
}

/**
 * Polls `check` from now until the group drains. The timers do not keep the host process alive,
 * and the watch ends only with the group: a group that runs on is a process Xum still tracks.
 */
export function watchProcessGroupDrain(
  check: ProcessGroupCheck,
  clock: HostClock = nodeClock
): ProcessGroupDrain {
  let drained = false;
  const startedMs = clock.nowMs();
  const promise = new Promise<void>((resolve) => {
    const poll = async () => {
      if (await check.hasLiveProcess()) {
        const ranMs = clock.nowMs() - startedMs;
        const delayMs = Math.min(Math.max(ranMs / 10, MIN_DRAIN_POLL_MS), MAX_DRAIN_POLL_MS);
        clock.setTimer(() => void poll(), delayMs, { unref: true });
        return;
      }
      drained = true;
      resolve();
    };
    void poll();
  });
  return { drained: promise, isDrained: () => drained };
}
