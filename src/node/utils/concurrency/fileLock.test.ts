import { describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { DisposableTempDir } from "@/node/services/tempDir";
import { getSelfIdentity, probeProcessBirth } from "./processLiveness";
import { acquireProcessFileLock, getProcessBirth, type ReclaimSeamPhase } from "./fileLock";
import { lockOnWorkerThread } from "./workerThreadLock.testHarness";

const FILE_LOCK_MODULE = path.join(import.meta.dir, "fileLock.ts");

/** A token in the format acquire writes, with identity fields overridden. */
function v2Token(pid: number, nonce: string, fields: Record<string, unknown>): string {
  const identity = { ...getSelfIdentity(), ...fields };
  return `${pid}:${nonce}::${Buffer.from(JSON.stringify(identity)).toString("hex")}`;
}

async function expectTimeout(lockPath: string): Promise<void> {
  try {
    await (
      await acquireProcessFileLock({ lockPath, timeoutMs: 150, label: "test" })
    )[Symbol.asyncDispose]();
  } catch (error) {
    expect(String(error)).toContain("Timed out");
    return;
  }
  throw new Error(`expected ${lockPath} to stay held`);
}

/** A verified-live token for this process (the format acquire writes). */
function liveToken(nonce: string): string {
  const birth = getProcessBirth(process.pid);
  return birth === null
    ? `${process.pid}:${nonce}`
    : `${process.pid}:${nonce}:${Buffer.from(birth).toString("hex")}`;
}

/** A provably dead pid (a short-lived child that has already exited). */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["--version"]);
  expect(child.pid).toBeGreaterThan(0);
  return child.pid;
}

async function lockExists(lockPath: string): Promise<boolean> {
  return fs.access(lockPath).then(
    () => true,
    () => false
  );
}

describe("acquireProcessFileLock", () => {
  test("acquire/release round-trip installs and removes the lockfile", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    {
      await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });
      expect(await lockExists(lockPath)).toBe(true);
    }
    expect(await lockExists(lockPath)).toBe(false);
  });

  test("reclaims a lock whose recorded owner pid is provably dead", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const child = spawnSync(process.execPath, ["--version"]);
    expect(child.pid).toBeGreaterThan(0);
    await fs.writeFile(lockPath, `${child.pid}:deadbeef`, { encoding: "utf-8", flag: "wx" });

    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
    expect(await lockExists(lockPath)).toBe(true);
  });

  test.skipIf(process.platform !== "linux")(
    "reclaims a live-pid legacy lock whose recorded process birth does not match (PID reuse)",
    async () => {
      using tmp = new DisposableTempDir("file-lock-test");
      const lockPath = path.join(tmp.path, "x.lock");
      // Our own pid is definitely alive, but the recorded birth identity is a
      // different (crashed) process's: the OS handed its PID to us. Without
      // birth verification this lock is judged live forever. Only Linux
      // starttimes are comparable evidence (#4415), so the bogus birth uses
      // that format (formerly an arbitrary string).
      const bogusBirth = Buffer.from("linux-ticks:1").toString("hex");
      await fs.writeFile(lockPath, `${process.pid}:cafe:${bogusBirth}`, {
        encoding: "utf-8",
        flag: "wx",
      });

      await using _lock = await acquireProcessFileLock({
        lockPath,
        timeoutMs: 2_000,
        label: "test",
      });
      expect(await lockExists(lockPath)).toBe(true);
    }
  );

  test("never lease-breaks an undetermined-birth live-pid lock, however old (#4415)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    // Formerly reclaimed once the lease expired: a live pid whose birth
    // cannot be proven is indeterminate, and age is not evidence of death
    // (a stopped or starved holder resumes and keeps writing).
    await fs.writeFile(lockPath, `${process.pid}:cafe`, { encoding: "utf-8", flag: "wx" });
    const ancient = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(lockPath, ancient, ancient);
    await expectTimeout(lockPath);
  });

  test("a malformed token still ages out after the lease (no owner to judge)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await fs.writeFile(lockPath, "garbage", { encoding: "utf-8", flag: "wx" });
    await expectTimeout(lockPath);
    const ancient = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(lockPath, ancient, ancient);
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  });

  test("content that merely starts with a live pid is malformed: it ages out after the lease", async () => {
    // Codex P2 on #4464: a numeric-prefix parse read these as legacy holder
    // evidence, so a live unrelated pid refused the lock forever.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
      stdio: "ignore",
    });
    const livePid = other.pid!;
    try {
      for (const content of [
        `${livePid}`,
        `${livePid}:`,
        `${livePid}garbage`,
        `${livePid}:nonce:nothex`,
        `${livePid}:nonce:`,
        `${livePid}:nonce::${Buffer.from("[1]").toString("hex")}`,
        `${livePid}:nonce:ab:cd:ef`,
      ]) {
        using tmp = new DisposableTempDir("file-lock-test");
        const lockPath = path.join(tmp.path, "x.lock");
        await fs.writeFile(lockPath, content, "utf-8");
        const ancient = new Date(Date.now() - 60 * 60 * 1000);
        await fs.utimes(lockPath, ancient, ancient);
        await (
          await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" })
        )[Symbol.asyncDispose]();
      }
      // Well-formed tokens naming the same live pid are still refused, however old.
      for (const content of [
        `${livePid}:cafe`,
        `${livePid}:cafe:${Buffer.from(probeProcessBirth(livePid) ?? "x").toString("hex")}`,
        v2Token(livePid, "cafe", { birth: probeProcessBirth(livePid) }),
      ]) {
        using tmp = new DisposableTempDir("file-lock-test");
        const lockPath = path.join(tmp.path, "x.lock");
        await fs.writeFile(lockPath, content, "utf-8");
        const ancient = new Date(Date.now() - 60 * 60 * 1000);
        await fs.utimes(lockPath, ancient, ancient);
        await expectTimeout(lockPath);
      }
    } finally {
      other.kill("SIGKILL");
    }
  });

  test("writes an additive identity segment older readers ignore", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });
    const parts = (await fs.readFile(lockPath, "utf-8")).split(":");
    expect(Number(parts[0])).toBe(process.pid);
    // Older builds compare this birth segment.
    expect(parts[2]).toBe(Buffer.from(getProcessBirth(process.pid) ?? "").toString("hex"));
    const identity = JSON.parse(Buffer.from(parts[3], "hex").toString("utf-8")) as {
      platform: string;
    };
    expect(identity.platform).toBe(process.platform);
  });

  test("a lock leaked by this process (token no longer registered) is reclaimable", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await fs.writeFile(lockPath, v2Token(process.pid, "leaked", {}), {
      encoding: "utf-8",
      flag: "wx",
    });
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  });

  test("a live holder of this process (registered token) is refused", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await using _held = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });
    await expectTimeout(lockPath);
  });

  test.skipIf(process.platform !== "linux")(
    "Linux identity: foreign domains are retired; unknown evidence and live same-domain pids are refused",
    async () => {
      using tmp = new DisposableTempDir("file-lock-test");
      const lockPath = path.join(tmp.path, "x.lock");
      const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
        stdio: "ignore",
      });
      const otherPid = other.pid!;
      try {
        // Positively different PID domain (single-PID-domain contract):
        // reclaimed even though a process with that pid number runs here
        // (with its real start time, so only the domain fields decide).
        const birth = probeProcessBirth(otherPid);
        for (const fields of [
          { pidNs: "pid:[1]" },
          { bootId: "earlier-boot", machineId: null },
          { platform: "darwin" },
        ]) {
          await fs.writeFile(lockPath, v2Token(otherPid, "foreign", { birth, ...fields }), "utf-8");
          await (
            await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" })
          )[Symbol.asyncDispose]();
        }
        // Unknown domain evidence: refused even with a dead pid.
        await fs.writeFile(lockPath, v2Token(deadPid(), "unknown", { pidNs: null }), "utf-8");
        await expectTimeout(lockPath);
        // Same domain, live pid with its real birth: refused, also under
        // another machine id (diagnostic only); a different birth (pid
        // reuse): reclaimed. Hostname alone is diagnostic.
        await fs.writeFile(lockPath, v2Token(otherPid, "live", { birth }), "utf-8");
        await expectTimeout(lockPath);
        const otherMachine = { birth, machineId: "0".repeat(32) };
        await fs.writeFile(lockPath, v2Token(otherPid, "machine", otherMachine), "utf-8");
        await expectTimeout(lockPath);
        await fs.writeFile(
          lockPath,
          v2Token(otherPid, "reused", { birth: "linux-ticks:1", hostname: "renamed" }),
          "utf-8"
        );
        await (
          await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" })
        )[Symbol.asyncDispose]();
      } finally {
        other.kill("SIGKILL");
      }
    }
  );

  // #4480: like crossProcessLock's CrossProcessLockTimeoutError, the timeout names the live holder
  // (pid, start time, host) and why it was not taken over, so the user can stop the right process.
  test("a timeout names the live holder and why it was not taken over", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const script =
      `const { acquireProcessFileLock } = await import(${JSON.stringify(FILE_LOCK_MODULE)});` +
      `await acquireProcessFileLock({ lockPath: ${JSON.stringify(lockPath)}, timeoutMs: 2000, label: "child" });` +
      `console.log("acquired"); setTimeout(() => {}, 120000);`;
    const holder = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("acquired")) resolve();
        });
        holder.on("exit", () => reject(new Error("holder exited before acquiring")));
      });
      const holderPid = holder.pid!;
      let message = "";
      try {
        await (
          await acquireProcessFileLock({ lockPath, timeoutMs: 150, label: "test lock" })
        )[Symbol.asyncDispose]();
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(`Timed out acquiring test lock ${lockPath}`);
      expect(message).toContain(`held by pid ${holderPid}`);
      const hostname = getSelfIdentity().hostname;
      if (hostname != null) expect(message).toContain(`on ${hostname}`);
      expect(message).toContain("was not taken over because");
      expect(message).toContain("Stop that process to free the lock.");
    } finally {
      holder.kill("SIGKILL");
    }
  }, 20_000);

  test("a timeout names a live reclaim-guard holder that blocks taking over a dead owner", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const guard = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
      stdio: "ignore",
    });
    try {
      const guardPid = guard.pid!;
      // The lock's owner is dead, but a live process holds the takeover guard.
      await fs.writeFile(lockPath, v2Token(deadPid(), "dead", {}), "utf-8");
      await fs.writeFile(
        `${lockPath}.reclaim`,
        v2Token(guardPid, "guard", { birth: probeProcessBirth(guardPid) }),
        "utf-8"
      );
      let message = "";
      try {
        await (
          await acquireProcessFileLock({ lockPath, timeoutMs: 150, label: "test lock" })
        )[Symbol.asyncDispose]();
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(`Its reclaim guard ${lockPath}.reclaim is held by pid ${guardPid}`);
      expect(message).toContain("Stop that process to free the lock.");
    } finally {
      guard.kill("SIGKILL");
    }
  });

  test.skipIf(process.platform === "win32")(
    "a SIGSTOPped holder with an ancient lockfile is refused; a SIGKILLed one is reclaimed",
    async () => {
      using tmp = new DisposableTempDir("file-lock-test");
      const lockPath = path.join(tmp.path, "x.lock");
      const script =
        `const { acquireProcessFileLock } = await import(${JSON.stringify(FILE_LOCK_MODULE)});` +
        `await acquireProcessFileLock({ lockPath: ${JSON.stringify(lockPath)}, timeoutMs: 2000, label: "child", renewIntervalMs: 50 });` +
        `console.log("acquired"); setTimeout(() => {}, 120000);`;
      const holder = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      try {
        await new Promise<void>((resolve, reject) => {
          holder.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("acquired")) resolve();
          });
          holder.on("exit", () => reject(new Error("holder exited before acquiring")));
        });
        holder.kill("SIGSTOP");
        // Older builds would lease-break this; this build must not.
        const ancient = new Date(Date.now() - 60 * 60 * 1000);
        await fs.utimes(lockPath, ancient, ancient);
        await expectTimeout(lockPath);
        holder.kill("SIGCONT");
        holder.kill("SIGKILL");
        await new Promise((resolve) => holder.once("exit", resolve));
        await using _lock = await acquireProcessFileLock({
          lockPath,
          timeoutMs: 2_000,
          label: "test",
        });
      } finally {
        holder.kill("SIGKILL");
      }
    },
    20_000
  );

  test("retains a fresh undetermined-birth live-pid lock (lease not expired)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await fs.writeFile(lockPath, `${process.pid}:cafe`, { encoding: "utf-8", flag: "wx" });
    try {
      await acquireProcessFileLock({ lockPath, timeoutMs: 150, label: "test" });
      expect.unreachable("a fresh live-pid lock must not be reclaimed");
    } catch (error) {
      expect(String(error)).toContain("Timed out");
    }
  });

  test("a reclaimer acting on a stale read can never displace a fresh owner (B+C double entry)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    // Round-11 interleaving: reclaimer R1 judges token X stale; a concurrent
    // reclaimer R2 removes X and fresh owner B acquires; R1 (still acting on
    // its pre-removal read) displaces B's live lock, and third process C
    // claims the emptied path — B and C both inside the protected section.
    await fs.writeFile(lockPath, `${deadPid()}:deadbeef`, { encoding: "utf-8", flag: "wx" });
    const bToken = liveToken("bbbb");

    let seamFired = false;
    let cAcquired = false;
    const seam = async (phase: ReclaimSeamPhase): Promise<void> => {
      if (phase === "post-guard" && !seamFired) {
        seamFired = true;
        // R2's completed reclaim of X, then B's acquisition — all while R1
        // sits between its staleness judgment and its displacement.
        await fs.unlink(lockPath);
        await fs.writeFile(lockPath, bToken, { encoding: "utf-8", flag: "wx" });
      }
      if (phase === "pre-restore") {
        // C races the canonical path. Reaching this phase at all means B was
        // wrongfully displaced; C succeeds only if the path was left empty.
        try {
          await fs.writeFile(lockPath, liveToken("cccc"), { encoding: "utf-8", flag: "wx" });
          cAcquired = true;
        } catch {
          // canonical still occupied — C correctly excluded
        }
      }
    };

    try {
      await acquireProcessFileLock({
        lockPath,
        timeoutMs: 400,
        label: "test",
        testOnlyReclaimSeam: seam,
      });
      expect.unreachable("R1 must not acquire while fresh owner B holds the lock");
    } catch (error) {
      expect(String(error)).toContain("Timed out");
    }
    expect(seamFired).toBe(true);
    // Invariant: exactly one believed owner. B's canonical record survived
    // and C never entered the section.
    expect(await fs.readFile(lockPath, "utf-8")).toBe(bToken);
    expect(cAcquired).toBe(false);
  });

  test("a live reclaim guard defers other reclaimers (conservative skip)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    // Reclaimable canonical lock, but another live process holds the guard:
    // reclamation must wait its turn rather than judge/displace concurrently.
    await fs.writeFile(lockPath, `${deadPid()}:deadbeef`, { encoding: "utf-8", flag: "wx" });
    await fs.writeFile(`${lockPath}.reclaim`, liveToken("9999"), { encoding: "utf-8", flag: "wx" });
    try {
      await acquireProcessFileLock({ lockPath, timeoutMs: 200, label: "test" });
      expect.unreachable("reclamation must not proceed while a live guard is held");
    } catch (error) {
      expect(String(error)).toContain("Timed out");
    }
    // Guard released → the stale lock is reclaimed normally.
    await fs.unlink(`${lockPath}.reclaim`);
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  });

  test("a crash-remnant reclaim guard (dead pid) does not deadlock reclamation", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const dead = deadPid();
    await fs.writeFile(lockPath, `${dead}:deadbeef`, { encoding: "utf-8", flag: "wx" });
    await fs.writeFile(`${lockPath}.reclaim`, `${dead}:feedface`, {
      encoding: "utf-8",
      flag: "wx",
    });
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  });

  test("a dead reclaim guard is taken over only under its own guard, never plain-unlinked", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const dead = deadPid();
    const deadGuard = `${dead}:feedface`;
    await fs.writeFile(lockPath, `${dead}:deadbeef`, { encoding: "utf-8", flag: "wx" });
    await fs.writeFile(`${lockPath}.reclaim`, deadGuard, { encoding: "utf-8", flag: "wx" });
    // A live process is taking the dead guard over: the guard must stay put
    // (a plain unlink could remove a fresh guard linked after our judgment)
    // and reclamation waits its turn.
    await fs.writeFile(`${lockPath}.reclaim.reclaim`, liveToken("9999"), {
      encoding: "utf-8",
      flag: "wx",
    });
    await expectTimeout(lockPath);
    expect(await fs.readFile(`${lockPath}.reclaim`, "utf-8")).toBe(deadGuard);
    await fs.unlink(`${lockPath}.reclaim.reclaim`);
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  });

  test("concurrent acquirers behind nested dead guards take the lock one at a time", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const dead = deadPid();
    await fs.writeFile(lockPath, `${dead}:deadbeef`, { encoding: "utf-8", flag: "wx" });
    await fs.writeFile(`${lockPath}.reclaim`, `${dead}:feedface`, {
      encoding: "utf-8",
      flag: "wx",
    });
    await fs.writeFile(`${lockPath}.reclaim.reclaim`, `${dead}:cafe`, {
      encoding: "utf-8",
      flag: "wx",
    });
    let inside = 0;
    let maxInside = 0;
    let acquisitions = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        await using lock = await acquireProcessFileLock({
          lockPath,
          timeoutMs: 5_000,
          label: "test",
        });
        inside++;
        maxInside = Math.max(maxInside, inside);
        await lock.assertStillOwned();
        await new Promise((resolve) => setTimeout(resolve, 5));
        inside--;
        acquisitions++;
      })
    );
    expect(acquisitions).toBe(4);
    expect(maxInside).toBe(1);
    // Every remnant was reclaimed and every guard released: nothing is left.
    expect(await fs.readdir(tmp.path)).toEqual([]);
  });

  test("assertStillOwned passes for the live owner and throws after displacement", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await using lock = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });
    await lock.assertStillOwned(); // owner in place → passes

    const original = await fs.readFile(lockPath, "utf-8");
    await fs.writeFile(lockPath, liveToken("hijacked"), "utf-8");
    try {
      await lock.assertStillOwned();
      expect.unreachable("a displaced holder must fail its ownership assertion");
    } catch (error) {
      expect(String(error)).toContain("no longer owned");
    }
    // Restore so the handle's release finds its own token (clean disposal).
    await fs.writeFile(lockPath, original, "utf-8");
  });

  test("a live holder renews its lease while held, and stops at release (r59)", async () => {
    // On birth-less platforms the lease is the ONLY reclaim guard: without
    // renewal, a live holder stalled past the lease (target mutation wedged
    // in filesystem I/O) was judged stale and displaced — double entry.
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const lock = await acquireProcessFileLock({
      lockPath,
      timeoutMs: 500,
      label: "test",
      renewIntervalMs: 20,
    });
    // Age the lockfile far past any lease; a renewal tick must refresh it.
    const past = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(lockPath, past, past);
    const refreshDeadline = Date.now() + 5_000;
    for (;;) {
      const { mtimeMs } = await fs.stat(lockPath);
      if (Date.now() - mtimeMs < 60_000) break; // renewed to "now"
      if (Date.now() > refreshDeadline) {
        throw new Error("lease was never renewed while the lock was held");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await lock[Symbol.asyncDispose]();
    expect(await lockExists(lockPath)).toBe(false);
  });

  test("a displaced holder never refreshes the successor's lease (r59)", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const lock = await acquireProcessFileLock({
      lockPath,
      timeoutMs: 500,
      label: "test",
      renewIntervalMs: 20,
    });
    // Simulate a (wrongful) reclaim + new owner, then age the successor's
    // lockfile: the displaced holder's renewal re-verifies the token and
    // must leave the foreign mtime alone.
    await fs.writeFile(lockPath, liveToken("successor"), "utf-8");
    const past = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(lockPath, past, past);
    await new Promise((resolve) => setTimeout(resolve, 120)); // several ticks
    const { mtimeMs } = await fs.stat(lockPath);
    expect(Math.abs(mtimeMs - past.getTime())).toBeLessThan(1_000);
    // Disposal leaves the successor's lock in place (ownership-verified).
    await lock[Symbol.asyncDispose]();
    expect(await lockExists(lockPath)).toBe(true);
  });

  test("never lease-breaks a verified-live holder, no matter how old the lock is", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const realBirth = getProcessBirth(process.pid);
    if (realBirth === null) {
      // Platform without a birth probe: the lease governs instead; the
      // "retains a fresh lock" test covers the conservative path.
      return;
    }
    // Same pid AND same birth = provably the original holder, still alive: a
    // wedged-but-live holder must never be displaced (double-entry risk),
    // even past the lease age.
    await fs.writeFile(lockPath, `${process.pid}:cafe:${Buffer.from(realBirth).toString("hex")}`, {
      encoding: "utf-8",
      flag: "wx",
    });
    const ancient = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(lockPath, ancient, ancient);
    try {
      await acquireProcessFileLock({ lockPath, timeoutMs: 150, label: "test" });
      expect.unreachable("a verified-live holder must never be reclaimed");
    } catch (error) {
      expect(String(error)).toContain("Timed out");
    }
  });
});

/** Plant a dead lock and `guards` dead reclaim guards nested over it (<lock>.reclaim, ...). */
async function plantDeadGuards(lockPath: string, guards: number): Promise<void> {
  const dead = deadPid();
  for (let depth = 0; depth <= guards; depth++) {
    await fs.writeFile(lockPath + ".reclaim".repeat(depth), `${dead}:dead${depth}`, "utf-8");
  }
}

// Each test below kills mutants that the phase 4 whole-file mutation run left alive (#7255).
describe("acquireProcessFileLock edges", () => {
  test("takes over dead reclaim guards nested 7 deep and fails closed at 8", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const atBound = path.join(tmp.path, "a.lock");
    await plantDeadGuards(atBound, 7);
    await (
      await acquireProcessFileLock({ lockPath: atBound, timeoutMs: 5_000, label: "test" })
    )[Symbol.asyncDispose]();
    const tooDeep = path.join(tmp.path, "b.lock");
    await plantDeadGuards(tooDeep, 8);
    const refusal = await acquireProcessFileLock({
      lockPath: tooDeep,
      timeoutMs: 150,
      label: "test",
    }).catch((error: unknown) => error);
    expect(String(refusal)).toContain("nested 8 guards deep");
  });

  test("restores a fresh owner's lock that a reclaim displaced after its re-read", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await fs.writeFile(lockPath, `${deadPid()}:deadbeef`, "utf-8");
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    try {
      const fresh = v2Token(owner.pid!, "fresh", { birth: probeProcessBirth(owner.pid!) });
      const realRename = fs.rename;
      let raced = false;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (!raced && String(from) === lockPath) {
          raced = true;
          await fs.writeFile(lockPath, fresh, "utf-8"); // The fresh owner acquires.
        }
        return realRename(from, to);
      });
      try {
        await expectTimeout(lockPath);
      } finally {
        spy.mockRestore();
      }
      expect(raced).toBe(true);
      expect(await fs.readFile(lockPath, "utf-8")).toBe(fresh);
      expect(await fs.readdir(tmp.path)).toEqual(["x.lock"]);
    } finally {
      owner.kill("SIGKILL");
    }
  });

  test("a token with a fifth segment is malformed, not a dead holder: it waits for the lease", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await fs.writeFile(lockPath, `${v2Token(deadPid(), "dead", {})}:ff`, "utf-8");
    await expectTimeout(lockPath);
  });

  test("release waits for a renewal in flight", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const lock = await acquireProcessFileLock({
      lockPath,
      timeoutMs: 500,
      label: "test",
      renewIntervalMs: 20,
    });
    const renewing = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    let blocked = false;
    const readFile = fs.readFile;
    const spy = spyOn(fs, "readFile").mockImplementation(
      new Proxy(readFile, {
        async apply(target, thisArg, args: Parameters<typeof readFile>) {
          if (!blocked && args[0] === lockPath) {
            blocked = true;
            renewing.resolve();
            await unblock.promise;
          }
          return Reflect.apply(target, thisArg, args);
        },
      })
    );
    try {
      await renewing.promise;
      let released = false;
      const release = lock[Symbol.asyncDispose]().then(() => {
        released = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(released).toBe(false);
      unblock.resolve();
      await release;
    } finally {
      spy.mockRestore();
    }
    expect(await lockExists(lockPath)).toBe(false);
  });

  test("release gives up after 40 failed unlinks and retires the token", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    const lock = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });
    const realUnlink = fs.unlink;
    let attempts = 0;
    const spy = spyOn(fs, "unlink").mockImplementation((target) => {
      if (String(target) !== lockPath) return realUnlink(target);
      attempts += 1;
      return Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    });
    try {
      await lock[Symbol.asyncDispose]();
    } finally {
      spy.mockRestore();
    }
    expect(attempts).toBe(40);
    await using _lock = await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "test" });
  }, 10_000);
});

// The registry of tokens this process may still write is module state, one per thread, and a token
// with this pid that the registry lacks is a leak to reclaim: a worker thread's lock and the main
// thread's would each reclaim the other's.
describe("acquireProcessFileLock on a worker thread", () => {
  test("is refused, so the main thread keeps the lock it holds", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");
    await using lock = await acquireProcessFileLock({ lockPath, timeoutMs: 500, label: "test" });

    expect((await lockOnWorkerThread({ kind: "file", lockPath })).kind).toBe("refused");
    await lock.assertStillOwned();
  });

  test("is refused for a free lock too, and leaves no lock file", async () => {
    using tmp = new DisposableTempDir("file-lock-test");
    const lockPath = path.join(tmp.path, "x.lock");

    expect((await lockOnWorkerThread({ kind: "file", lockPath })).kind).toBe("refused");
    expect(await lockExists(lockPath)).toBe(false);
  });
});
