/**
 * Holder liveness judgment shared by the two cross-process lock kits
 * (crossProcessLock, fileLock), so both apply one death rule (#4415).
 *
 * DEPLOYMENT CONTRACT (user decision, #4415): every cooperating Xum process
 * sharing one XUM_ROOT runs in one PID domain; a replaced domain (restarted
 * or replaced container, rebooted host) is retired and cannot resume before
 * a new one accesses the root. Concurrent cross-domain sharing is
 * unsupported, not prevented.
 *
 * CONCURRENT BACKENDS (#4311, #4414, #4446, #4545): two full backends can share one root, the
 * desktop app beside a `xum server` that started first (the desktop then skips only its API
 * server) or any pair under XUM_ALLOW_MULTIPLE_INSTANCES=1. One rule governs them:
 *   A backend turns in-memory knowledge into a durable claim only about state it owns. It
 *   re-checks the claim's precondition against durable state under the lock that serializes the
 *   claim's write. It never judges a durable record whose liveness lives in another backend's
 *   memory; when it would need that knowledge, it leaves the record alone, answers
 *   "indeterminate", or refuses.
 * Serialized across backends: config.json edits (editConfig CAS), history appends (the history
 * write lock), and the crossProcessLock/fileLock kits (including the workspace-turn live-owner
 * locks). Per process: streams, Stop, owned attempts and settlement ledgers, send/rename/remove/
 * busy guards, and delegated-turn reservations, so peer admission and instance discovery honor
 * another backend's delegated turn only as a courtesy (the airtight version needs a cross-process
 * admission registry, #4476).
 * A structural mutation (rename, remove, an archive that deletes the checkout, snapshot restore,
 * worktree deletion) refuses while another backend has a turn or terminal lease or a host-local
 * background process in the workspace (#4476, workspaceUseLeases.ts).
 * Using one workspace from two backends at once is supported (user decision). Host-local background
 * spawns claim their names under a per-workspace host lock (#4873). Known gap: SSH/Docker/
 * devcontainer/multi-project background records are neither probed by the gate nor name-claimed
 * (#4889). Two guarantees hold for the attempt-fenced orchestration writes (report publication,
 * settlement receipts, the plan-handoff boundary, task-state transitions): a superseded attempt's
 * writes never land on its successor, and for a retired attempt a workflow accepts either the
 * late report or the replacement, never both. Not fenced: the effects of an execution that is already running (its
 * stream, tool calls, file changes and history rows continue until that backend stops it). Not
 * guaranteed: startup recovery skips a `starting`/`running`/`awaiting_report` sub-agent task only
 * while a live backend holds a use lease on its workspace (#4801), so it can still re-drive a task
 * that backend runs but is idle in (reservation, between turns, waiting on descendants), a
 * duplicate execution whose original is fenced as superseded; UIs do not observe the other
 * backend's writes until they resubscribe; mixed Xum versions on one root (#4480).
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import * as os from "node:os";
import { isMainThread } from "node:worker_threads";

/**
 * Identity of the process occupying `pid` right now, uncached, or null when
 * the platform offers no probe (or the process vanished mid-probe). Callers
 * judging liveness must never compare against a cached birth of a previous
 * pid incarnation (fileLock's getProcessBirth caches for token creation).
 */
export function probeProcessBirth(pid: number): string | null {
  // Linux: /proc/<pid>/stat field 22 (starttime, clock ticks since boot) is
  // unique per pid incarnation. The comm field can embed spaces/parens, so
  // fields are parsed after the LAST ')' where the format is well-defined
  // (state is field 3 → starttime is offset 19).
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const starttime = rest[19];
    if (starttime !== undefined && /^\d+$/.test(starttime)) {
      return `linux-ticks:${starttime}`;
    }
  } catch {
    // Not Linux (or the process vanished); try the portable fallback.
  }
  // macOS/BSD: full start timestamp, stable per process incarnation.
  try {
    const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf-8" });
    const line = out.stdout?.trim();
    if (out.status === 0 && line !== undefined && line.length > 0) {
      return `ps-lstart:${line}`;
    }
  } catch {
    // ps unavailable (e.g. Windows): undeterminable.
  }
  return null;
}

/**
 * Only Linux starttime is comparable evidence: other encodings (macOS
 * `ps -o lstart`) depend on the probing process's locale/timezone, so a
 * mismatch would not prove a different process.
 */
export function linuxBirth(pid: number): string | null {
  const birth = probeProcessBirth(pid);
  return birth?.startsWith("linux-ticks:") ? birth : null;
}

/**
 * Process identity recorded by holders. Linux: `birth` is the /proc
 * starttime and `bootId`/`pidNs` define the PID domain in which a pid is
 * meaningful. `platform` counts only when both sides have it and they DIFFER
 * (a positively different OS; see judgeHolder()). `machineId` and `hostname`
 * are diagnostic only. /etc/machine-id belongs to the file system, not the PID
 * domain: a `--pid=host` container has its own, and it can be rewritten while a
 * holder runs, so a mismatch would reclaim a live same-domain holder. macOS
 * hostnames change with networks, so refusing on a mismatch would keep a crashed
 * holder's lock refused forever.
 */
export interface ProcessIdentity {
  birth: string | null;
  bootId: string | null;
  pidNs: string | null;
  machineId: string | null;
  platform: string | null;
  hostname: string | null;
}

function readTrimmed(file: string): string | null {
  try {
    const value = readFileSync(file, "utf-8").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

let selfIdentity: ProcessIdentity | undefined;

export function getSelfIdentity(): ProcessIdentity {
  if (selfIdentity === undefined) {
    const linux = process.platform === "linux";
    let pidNs: string | null = null;
    let hostname: string | null = null;
    try {
      pidNs = linux ? readlinkSync("/proc/self/ns/pid") : null;
    } catch {
      pidNs = null;
    }
    try {
      hostname = os.hostname() || null;
    } catch {
      hostname = null;
    }
    selfIdentity = {
      birth: linux ? linuxBirth(process.pid) : null,
      bootId: linux ? readTrimmed("/proc/sys/kernel/random/boot_id") : null,
      pidNs,
      machineId: linux
        ? (readTrimmed("/etc/machine-id") ?? readTrimmed("/var/lib/dbus/machine-id"))
        : null,
      platform: process.platform,
      hostname,
    };
  }
  return selfIdentity;
}

/** Test seam: judge records as if this process had `identity` (undefined restores the probe). */
export function setSelfIdentityForTests(identity: ProcessIdentity | undefined): void {
  selfIdentity = identity;
}

/** Parse a recorded identity object; null fields when absent or malformed. */
export function parseProcessIdentity(record: Record<string, unknown>): ProcessIdentity {
  const str = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  return {
    birth: str(record.birth),
    bootId: str(record.bootId),
    pidNs: str(record.pidNs),
    machineId: str(record.machineId),
    platform: str(record.platform),
    hostname: str(record.hostname),
  };
}

/** Only a verified local PID sets running. Unknown identity evidence still blocks automatic mutation. */
export type Verdict = { dead: true } | { dead: false; why: string; running?: true };
const DEAD: Verdict = { dead: true };
const refuse = (why: string): Verdict => ({ dead: false, why });
const running = (why: string): Verdict => ({ dead: false, why, running: true });

/** Whether no process has `pid`: only ESRCH proves it (EPERM is another user's process). */
export function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM = exists but owned by another user; only ESRCH proves absence.
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

export interface HolderEvidence {
  pid: number;
  /** Recorded identity; absent on legacy records written before #4415. */
  identity?: ProcessIdentity;
  /** Legacy records only: a recorded birth (fileLock tokens carried one). */
  legacyBirth?: string | null;
}

const differs = (a: string | null, b: string | null) => a !== null && b !== null && a !== b;

/**
 * judgeHolder's steps 1 and 2 for a recorded identity: DEAD for a positively different PID
 * domain, a refusal for unknown domain evidence, undefined for this process's domain.
 */
function judgePidDomain(record: ProcessIdentity): Verdict | undefined {
  const self = getSelfIdentity();
  // Positively different PID domain: retired by the deployment contract.
  if (differs(record.platform, self.platform)) {
    return DEAD;
  }
  if (self.bootId !== null && self.pidNs !== null) {
    return judgeLinuxPidDomain(record, self);
  }
  return record.bootId !== null || record.pidNs !== null
    ? refuse("it names a PID domain this process cannot verify")
    : undefined;
}

function judgeLinuxPidDomain(record: ProcessIdentity, self: ProcessIdentity): Verdict | undefined {
  if (record.bootId === null || record.pidNs === null) {
    return refuse("its boot or PID namespace is unknown");
  }
  return record.bootId !== self.bootId || record.pidNs !== self.pidNs ? DEAD : undefined;
}

/** Whether a holder's PID names a process of this PID domain (judgeHolder steps 1, 2 and 3a). */
export function sharesPidDomain(holder: HolderEvidence): boolean {
  return holder.identity === undefined || judgePidDomain(holder.identity) === undefined;
}

/**
 * Throws on a worker thread, before an acquire writes anything. Each lock kit keeps its registry of
 * live tokens as module state, so every thread has its own, and judgeHolder takes a token with this
 * pid that the caller's registry lacks for a leak: a worker thread's lock and the main thread's
 * would each reclaim the other's. A worker that needs a lock asks the main thread to hold it.
 */
export function assertLockOnMainThread(lockPath: string): void {
  if (!isMainThread) {
    throw new Error(
      `Cannot take the lock ${lockPath} on a worker thread: only the main thread may hold process locks`
    );
  }
}

/**
 * Death proof for a lock or guard holder. Anything not judged dead is live
 * or indeterminate and is never reclaimed; age never reclaims.
 *
 * 1. A POSITIVELY different PID domain is retired by contract ⇒ dead:
 *    platforms both recorded and different; on Linux (both sides naming boot
 *    id and PID namespace) a different boot id or namespace. Machine id and
 *    hostname are diagnostic, not evidence: equal boot id and namespace prove
 *    the same domain whatever the machine id says, and an equal machine id
 *    with another boot id (a reboot) is already decided by the boot id.
 * 2. UNKNOWN domain evidence is not dead ⇒ refuse: a record missing its
 *    boot id/namespace while we have ours, or naming one we cannot read.
 * 3. Same domain (proven on Linux): ESRCH or a different starttime ⇒ dead;
 *    a live pid (or EPERM) ⇒ refuse.
 * 3a. macOS/Windows (no qualified PID-domain identity) and legacy records:
 *    ASSUMES the holder shares this host's PID domain (the contract). ESRCH ⇒
 *    dead; a live pid (or EPERM) ⇒ refuse, except that a legacy Linux birth
 *    that differs from the pid's current one ⇒ dead (pid reuse).
 * 4. Same pid (in a domain that passed the checks above) is this process or a
 *    previous one that had our pid: live only while `ownTokenLive` (the
 *    caller's registry of tokens this process may still write).
 */
export function judgeHolder(holder: HolderEvidence, ownTokenLive: boolean): Verdict {
  const { pid, identity: record } = holder;
  if (record === undefined) {
    if (pidGone(pid)) {
      return DEAD;
    }
    const recorded = holder.legacyBirth ?? null;
    const current = recorded?.startsWith("linux-ticks:") ? linuxBirth(pid) : null;
    return current !== null && current !== recorded
      ? DEAD
      : running("it was written by an older Xum build and that pid is running");
  }
  const domain = judgePidDomain(record);
  if (domain !== undefined) {
    return domain;
  }
  const self = getSelfIdentity();
  const linuxDomain = self.bootId !== null && self.pidNs !== null;
  if (pid === process.pid) {
    return ownTokenLive ? running("it is held by this process") : DEAD;
  }
  if (pidGone(pid)) {
    return DEAD;
  }
  if (!linuxDomain) {
    return running("that pid is running");
  }
  if (record.birth === null) {
    return refuse("its process start time is unknown");
  }
  const current = linuxBirth(pid);
  if (current === null) {
    return refuse("its process start time cannot be read");
  }
  return current === record.birth ? running("that process is running") : DEAD;
}
