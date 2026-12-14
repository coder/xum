/**
 * What a background job is doing, read from outside it: the CPU time its process group used and
 * the size of the files it writes. A job that redirects its output (`make test > test.log 2>&1`)
 * leaves its own log empty, but its CPU time and its redirect target still grow, while a server
 * nobody uses or a `sleep` shows neither. Each read is a snapshot; the caller compares two.
 *
 * Linux reads /proc: each live member's CPU time, its reaped children's included, and the regular
 * files the members hold open for writing. macOS has no /proc, so it reads each member's CPU time
 * from `ps` and no open files. Every platform reads the size of the job's own log. A read that
 * fails leaves its part out, so the job then shows that much less activity.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import { SCAN_READS_AT_ONCE, statFields } from "./processGroup";

/** What a job showed at one read (readJobActivity). */
export interface JobActivity {
  /** CPU time (user and system) each live process of the job's group used so far, in ms by PID. */
  readonly cpuMsByPid: ReadonlyMap<number, number>;
  /**
   * Whether each process's CPU time includes its reaped children's (Linux). A child that exits
   * then hands its whole time to its parent, so a later read counts it there, not as new work.
   */
  readonly cpuIncludesReaped: boolean;
  /** The size of each file the job writes, in bytes by path. */
  readonly fileBytes: ReadonlyMap<string, number>;
}

/** A read that saw nothing: a job Xum cannot read, or a read that failed. */
export const NO_JOB_ACTIVITY: JobActivity = {
  cpuMsByPid: new Map(),
  cpuIncludesReaped: false,
  fileBytes: new Map(),
};

/** A job to read: its process group (absent when Xum has none) and its log. */
export interface ActivityTarget {
  readonly pgid?: number;
  readonly logPath: string;
}

/** Linux reports CPU time in clock ticks, 100 per second on every architecture Xum runs on. */
const MS_PER_CLOCK_TICK = 10;

/** /proc/<pid>/stat fields after the name: utime, stime, cutime and cstime (proc(5)). */
const CPU_TIME_FIELDS = [11, 12, 13, 14] as const;

/** A member of one of the wanted groups: its PID and CPU time. */
export interface Member {
  readonly pgid: number;
  readonly pid: number;
  readonly cpuMs: number;
}

/** The live members of the wanted groups from /proc; a process that exits meanwhile is left out. */
async function procMembers(pgids: ReadonlySet<number>): Promise<Member[]> {
  const pids = (await fs.readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  const members: Member[] = [];
  for (let start = 0; start < pids.length; start += SCAN_READS_AT_ONCE) {
    const batch = pids.slice(start, start + SCAN_READS_AT_ONCE);
    const read = await Promise.all(batch.map((pid) => procMember(Number(pid), pgids)));
    for (const member of read) if (member != null) members.push(member);
  }
  return members;
}

async function procMember(pid: number, pgids: ReadonlySet<number>): Promise<Member | undefined> {
  try {
    const fields = statFields(await fs.readFile(`/proc/${pid}/stat`, "utf8"));
    const pgid = Number(fields[2]);
    if (!pgids.has(pgid) || fields[0] === "Z") return undefined;
    const ticks = CPU_TIME_FIELDS.reduce((sum, field) => sum + Number(fields[field]), 0);
    return { pgid, pid, cpuMs: ticks * MS_PER_CLOCK_TICK };
  } catch {
    return undefined;
  }
}

/** The regular file `fd` of `pid` names when the process opened it for writing. */
async function writtenFile(pid: number, fd: string): Promise<string | undefined> {
  try {
    const target = await fs.readlink(`/proc/${pid}/fd/${fd}`);
    // Pipes, sockets and anonymous files name no path.
    if (!target.startsWith("/")) return undefined;
    const flags = /^flags:\s*([0-7]+)/m.exec(
      await fs.readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8")
    );
    // O_WRONLY (1) or O_RDWR (2) in the access mode bits.
    return flags != null && (parseInt(flags[1], 8) & 3) !== 0 ? target : undefined;
  } catch {
    return undefined;
  }
}

/** The files the process holds open for writing, by path. */
async function writtenFiles(pid: number): Promise<string[]> {
  let fds: string[];
  try {
    fds = await fs.readdir(`/proc/${pid}/fd`);
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (let start = 0; start < fds.length; start += SCAN_READS_AT_ONCE) {
    const batch = fds.slice(start, start + SCAN_READS_AT_ONCE);
    for (const path of await Promise.all(batch.map((fd) => writtenFile(pid, fd)))) {
      if (path != null) paths.push(path);
    }
  }
  return paths;
}

/** The size of a regular file, or undefined when it is gone or no regular file. */
async function regularFileBytes(path: string): Promise<number | undefined> {
  try {
    const stat = await fs.stat(path);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * CPU time from `ps` for platforms without /proc: `time` is `[[dd-]hh:]mm:ss[.cc]`. A child's
 * time leaves the count once it exits, so a job of many short steps shows less than on Linux.
 */
export function parsePsCpuMs(time: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(time.trim());
  if (match == null) return undefined;
  const [, days, hours, minutes, seconds] = match;
  const totalSeconds =
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes) * 60 +
    Number(seconds);
  return Math.round(totalSeconds * 1_000);
}

/** The live members of the wanted groups from `ps`, which macOS and Linux both have. */
export async function psMembers(pgids: ReadonlySet<number>): Promise<Member[]> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,pgid=,stat=,time="]);
  const members: Member[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (match == null || !pgids.has(Number(match[2])) || match[3].startsWith("Z")) continue;
    const cpuMs = parsePsCpuMs(match[4]);
    if (cpuMs != null) members.push({ pgid: Number(match[2]), pid: Number(match[1]), cpuMs });
  }
  return members;
}

async function groupMembers(pgids: ReadonlySet<number>): Promise<Member[]> {
  if (pgids.size === 0 || process.platform === "win32") return [];
  try {
    return process.platform === "linux" ? await procMembers(pgids) : await psMembers(pgids);
  } catch {
    return [];
  }
}

/** What each job shows now, in the order of `jobs`. Never rejects. */
export async function readJobActivity(jobs: readonly ActivityTarget[]): Promise<JobActivity[]> {
  const pgids = new Set(
    jobs.flatMap((job) => (job.pgid != null && job.pgid > 0 ? [job.pgid] : []))
  );
  const members = await groupMembers(pgids);
  return await Promise.all(
    jobs.map(async (job) => {
      const own = members.filter((member) => member.pgid === job.pgid);
      const opened =
        process.platform === "linux"
          ? (await Promise.all(own.map((member) => writtenFiles(member.pid)))).flat()
          : [];
      const fileBytes = new Map<string, number>();
      for (const path of new Set([job.logPath, ...opened])) {
        const bytes = await regularFileBytes(path);
        if (bytes != null) fileBytes.set(path, bytes);
      }
      return {
        cpuMsByPid: new Map(own.map((member) => [member.pid, member.cpuMs])),
        cpuIncludesReaped: process.platform === "linux",
        fileBytes,
      };
    })
  );
}

/**
 * The share of the time between two reads that a job's CPU time must grow by to count as work.
 * Measured over 60 s on Linux (2026-12-14): a build or test run used 106% to 502%; a shell loop
 * polling with `sleep 0.1` used 3.5% (`sleep 0.2` 1.8%), an idle vite server 0.25%, `sleep` 0%.
 * A job between the two is asked, as a job with no signal is: an answer defers the next check by
 * up to an hour, while a forgotten poll loop counted as work would hold the report two hours.
 */
export const BUSY_CPU_SHARE = 0.1;

/**
 * The CPU time a job's group used between two reads: what its processes added, a process that
 * started since counted whole. Where a reaped child's time moves to its parent (Linux), the
 * time a process that has exited since showed is taken off again, since its parent counts it
 * now; a process reaped outside the group then counts less, never more. An earlier read that
 * saw no process of the group (it failed) counts none.
 */
function cpuMsBetween(before: JobActivity, now: JobActivity): number {
  if (before.cpuMsByPid.size === 0) return 0;
  let cpuMs = 0;
  for (const [pid, ms] of now.cpuMsByPid) cpuMs += ms - (before.cpuMsByPid.get(pid) ?? 0);
  if (!now.cpuIncludesReaped) return cpuMs;
  for (const [pid, ms] of before.cpuMsByPid) if (!now.cpuMsByPid.has(pid)) cpuMs -= ms;
  return cpuMs;
}

/**
 * Whether a job worked between two reads `elapsedMs` apart: its group used more CPU time than
 * BUSY_CPU_SHARE of it (cpuMsBetween), or a file it writes grew. Only a file both reads saw
 * counts, so a read that failed shows no growth.
 */
export function showsWork(before: JobActivity, now: JobActivity, elapsedMs: number): boolean {
  if (cpuMsBetween(before, now) > elapsedMs * BUSY_CPU_SHARE) return true;
  for (const [path, bytes] of now.fileBytes) {
    const was = before.fileBytes.get(path);
    if (was != null && bytes > was) return true;
  }
  return false;
}
