import { Buffer } from "node:buffer";
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  spyOn,
  mock,
  setDefaultTimeout,
} from "bun:test";
import { Ok } from "@/common/types/result";
import {
  BackgroundProcessManager,
  parseSpawnRecordMeta,
  type BackgroundProcess,
  type BackgroundProcessMeta,
  type MonitorArmedPayload,
  type MonitorMatchPayload,
  type MonitorStoppedPayload,
  type OutputShownPayload,
} from "./backgroundProcessManager";
import { shellQuote } from "@/node/runtime/backgroundCommands";
import {
  BG_EXIT_CODE_FILENAME,
  localBgWorkspaceDir,
  migrateToBackground,
  spawnProcess,
} from "./backgroundProcessExecutor";
import assert from "@/common/utils/assert";
import {
  getSelfIdentity,
  linuxBirth,
  setSelfIdentityForTests,
} from "@/node/utils/concurrency/processLiveness";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { psGroupMembers } from "@/node/utils/processGroup";
import { makeTestEffectRunner } from "./di/testEffectRunner";
import type { BackgroundHandle, Runtime } from "@/node/runtime/Runtime";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { BASH_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { createBashTool } from "@/node/services/tools/bash";
import { createBashOutputTool } from "@/node/services/tools/bash_output";
import {
  TestTempDir,
  createTestToolConfig,
  readExitCodeWhenWritten,
} from "@/node/services/tools/testHelpers";
import { waitForCondition } from "@/node/services/testDispatchHelpers";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import type { BashToolResult, BashOutputToolResult } from "@/common/types/tools";

interface ProbeFailureControl {
  value: boolean;
  calls: number;
  exitCode?: number;
}

interface RemoteLikeRuntimeOptions {
  throwOnSpawn?: { value: boolean };
  outputProbeFailure?: ProbeFailureControl;
  exitProbeFailure?: ProbeFailureControl;
  /** Counts the output.log reads (`tail -c` execs) and the bytes they send back. */
  tailReads?: { calls: number; bytes: number };
}

/**
 * Delegates to a real LocalRuntime but is NOT an instanceof LocalBaseRuntime, so the
 * manager treats it like a remote runtime (exec-based record-directory probing, name
 * reservation retention on failure). Optionally throws on the spawn command itself to
 * simulate a transport-level (SSH/Coder channel) error after dispatch.
 */
function createRemoteLikeRuntime(base: LocalRuntime, options?: RemoteLikeRuntimeOptions): Runtime {
  return new Proxy({} as Runtime, {
    get(_target, prop) {
      if (prop === "exec") {
        return (command: string, opts: never) => {
          if (options?.throwOnSpawn?.value === true && command.includes("output.log")) {
            throw new Error("SSH channel error after dispatch");
          }
          if (
            options?.outputProbeFailure?.value === true &&
            (command.includes("wc -c <") || command.includes("tail -c +"))
          ) {
            options.outputProbeFailure.calls += 1;
            if (options.outputProbeFailure.exitCode != null) {
              return base.exec(`exit ${options.outputProbeFailure.exitCode}`, opts);
            }
            throw new Error("SSH output probe failed");
          }
          if (
            options?.exitProbeFailure?.value === true &&
            command.includes("cat ") &&
            command.includes("exit_code")
          ) {
            options.exitProbeFailure.calls += 1;
            if (options.exitProbeFailure.exitCode != null) {
              return base.exec(`exit ${options.exitProbeFailure.exitCode}`, opts);
            }
            throw new Error("SSH exit probe failed");
          }
          const tailReads = options?.tailReads;
          if (tailReads != null && command.includes("tail -c +")) {
            tailReads.calls += 1;
            return base.exec(command, opts).then((stream) => ({
              ...stream,
              stdout: stream.stdout.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, controller) {
                    tailReads.bytes += chunk.byteLength;
                    controller.enqueue(chunk);
                  },
                })
              ),
            }));
          }
          return base.exec(command, opts);
        };
      }
      const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(base)
        : value;
    },
  });
}

async function captureProbeError(action: () => Promise<unknown>): Promise<Error | null> {
  try {
    await action();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

async function expectProbeCallNotToThrow(action: () => Promise<unknown>): Promise<void> {
  expect(await captureProbeError(action)).toBeNull();
}

// These tests spawn real shell processes, and every spawn, read and stop runs shell commands. Each
// takes a few seconds or less on an idle machine, but that time stretches with CPU contention (a
// loaded CI runner or developer host), and Bun's 5 s default then fails tests that are not
// broken. A timed-out test also keeps running after its teardown, so one slow test can show up
// as several failures.
setDefaultTimeout(30_000);

// A remote monitor polls once a second and every poll runs shell commands, so a monitor test
// that waits for a state change needs a deadline in the tens of seconds on a busy host. The
// deadline stays below the file's test timeout, so a real hang still fails with a message. A test
// that waits twice in a row needs its own timeout above the sum of the waits.
const MONITOR_WAIT = { timeoutMs: 20_000, intervalMs: 50 };

function waitForMonitorMatch(
  manager: BackgroundProcessManager,
  timeoutMs = 20_000
): Promise<{ workspaceId: string; payload: MonitorMatchPayload }> {
  const match = new Promise<{ workspaceId: string; payload: MonitorMatchPayload }>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        manager.off("monitor:match", handler);
        reject(new Error("Timed out waiting for monitor match"));
      }, timeoutMs);

      const handler = (workspaceId: string, payload: MonitorMatchPayload) => {
        clearTimeout(timeout);
        manager.off("monitor:match", handler);
        resolve({ workspaceId, payload });
      };

      manager.on("monitor:match", handler);
    }
  );
  // A test that fails before it awaits the match leaves this promise to reject on its timer, and
  // an unhandled rejection can fail a later test. An await still sees the rejection.
  match.catch(() => undefined);
  return match;
}

describe("BackgroundProcessManager", () => {
  let manager: BackgroundProcessManager;
  let runtime: Runtime;
  let bgOutputDir: string;
  const probeHandles: BackgroundHandle[] = [];
  // Unique workspace IDs per test run: spawn records live in the shared /tmp/mux-bashes/<id>, and
  // afterEach deletes that directory. A Date.now() ID collided between runs started in the same
  // millisecond, so one run's cleanup freed the other's claimed record names (#5591).
  const testRunId = randomUUID().slice(0, 12);
  const testWorkspaceId = `test-ws1-${testRunId}`;
  const testWorkspaceId2 = `test-ws2-${testRunId}`;

  beforeEach(async () => {
    // Create isolated temp directory for each test to avoid cross-test pollution
    bgOutputDir = await fs.mkdtemp(path.join(os.tmpdir(), "bg-proc-test-"));
    manager = new BackgroundProcessManager(bgOutputDir);
    runtime = new LocalRuntime(process.cwd());
  });

  // Stopping each leftover process runs shell commands, so this cleanup passes the 5 s hook
  // default on a busy host (the failure reads "a beforeEach/afterEach hook timed out").
  afterEach(async () => {
    await Promise.all(probeHandles.splice(0).map((handle) => handle.terminate()));
    // Cleanup: terminate all processes
    await manager.cleanup(testWorkspaceId);
    await manager.cleanup(testWorkspaceId2);
    // Remove temp sessions directory (legacy)
    await fs.rm(bgOutputDir, { recursive: true, force: true }).catch(() => undefined);
    // Remove actual output directories from /tmp/mux-bashes (where executor writes)
    await fs
      .rm(`/tmp/mux-bashes/${testWorkspaceId}`, { recursive: true, force: true })
      .catch(() => undefined);
    await fs
      .rm(`/tmp/mux-bashes/${testWorkspaceId2}`, { recursive: true, force: true })
      .catch(() => undefined);
  }, 30_000);

  describe("spawn", () => {
    it("should spawn a background process and return process ID and outputDir", async () => {
      const displayName = `test-${Date.now()}`;
      const result = await manager.spawn(runtime, testWorkspaceId, "echo hello", {
        cwd: process.cwd(),
        displayName,
      });

      expect(result.success).toBe(true);
      if (result.success) {
        // Process ID is now the display name directly
        expect(result.processId).toBe(displayName);
        // outputDir is now under runtime.tempDir()/mux-bashes/<workspaceId>/<processId>
        expect(result.outputDir).toContain("mux-bashes");
        expect(result.outputDir).toContain(testWorkspaceId);
        expect(result.outputDir).toContain(result.processId);
      }
    });

    it("gives concurrent same-name spawns from two backends distinct record directories", async () => {
      // Two backends (desktop + `xum server` on one XUM_ROOT) each have their own manager
      // with separate in-memory reservations, but share the host records root.
      const otherBackend = new BackgroundProcessManager(bgOutputDir);
      try {
        const [first, second] = await Promise.all(
          [manager, otherBackend].map((m) =>
            m.spawn(runtime, testWorkspaceId, "sleep 30", {
              cwd: process.cwd(),
              displayName: "dev server",
            })
          )
        );
        expect(first.success).toBe(true);
        expect(second.success).toBe(true);
        if (!first.success || !second.success) return;
        expect(first.outputDir).not.toBe(second.outputDir);
        // Each record describes its own process (no shared meta.json).
        const metaPids = await Promise.all(
          [first, second].map(async (r) => {
            const raw = await fs.readFile(path.join(r.outputDir, "meta.json"), "utf-8");
            return (JSON.parse(raw) as BackgroundProcessMeta).pid;
          })
        );
        expect(metaPids).toEqual([first.pid, second.pid]);
      } finally {
        await otherBackend.cleanup(testWorkspaceId);
      }
    });

    it("does not reuse a record directory whose exited process another backend still tracks", async () => {
      // #4882: backend A's command exits (writes exit_code) while A still tracks it. Backend B
      // cannot see A's in-memory map, so reusing the settled directory would make A's later
      // output and status reads describe B's command.
      const otherBackend = new BackgroundProcessManager(bgOutputDir);
      try {
        const first = await manager.spawn(runtime, testWorkspaceId, "echo from-a", {
          cwd: process.cwd(),
          displayName: "job",
        });
        expect(first.success).toBe(true);
        if (!first.success) return;
        expect(await readExitCodeWhenWritten(first.outputDir)).toBe("0");

        const second = await otherBackend.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "job",
        });
        expect(second.success).toBe(true);
        if (!second.success) return;
        expect(second.outputDir).not.toBe(first.outputDir);
        const output = await manager.getOutput(first.processId);
        expect(output.success).toBe(true);
        if (!output.success) return;
        expect(output.status).toBe("exited");
        expect(output.output).toContain("from-a");
      } finally {
        await otherBackend.cleanup(testWorkspaceId);
      }
    });

    it("does not prune a recently settled record another backend tracks", async () => {
      // #4893: A has observed its command's exit (meta.json reads exited), so only the age
      // threshold protects A's record from B's pruning. It must still get a fresh directory.
      const otherBackend = new BackgroundProcessManager(bgOutputDir);
      try {
        const first = await manager.spawn(runtime, testWorkspaceId, "echo from-a", {
          cwd: process.cwd(),
          displayName: "job",
        });
        expect(first.success).toBe(true);
        if (!first.success) return;
        const deadline = Date.now() + 5000;
        while ((await manager.getProcess(first.processId))?.status === "running") {
          expect(Date.now()).toBeLessThan(deadline);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const meta = JSON.parse(
          await fs.readFile(path.join(first.outputDir, "meta.json"), "utf-8")
        ) as BackgroundProcessMeta;
        expect(meta.status).toBe("exited");

        const second = await otherBackend.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "job",
        });
        expect(second.success).toBe(true);
        if (!second.success) return;
        expect(second.processId).toBe("job (2)");
        const output = await manager.getOutput(first.processId);
        expect(output.success).toBe(true);
        if (!output.success) return;
        expect(output.output).toContain("from-a");
      } finally {
        await otherBackend.cleanup(testWorkspaceId);
      }
    });

    it("should return error on spawn failure", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo test", {
        cwd: "/nonexistent/path/that/does/not/exist",
        displayName: "test",
      });

      expect(result.success).toBe(false);
    });

    it("should write stdout and stderr to unified output file", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo hello; echo world >&2", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (result.success) {
        // The wrapper writes the exit code after the command's output, so wait for it:
        // a fixed delay lost that race on a busy host.
        expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

        const outputPath = path.join(result.outputDir, "output.log");
        const output = await fs.readFile(outputPath, "utf-8");

        // Both stdout and stderr go to the same file
        expect(output).toContain("hello");
        expect(output).toContain("world");
      }
    }, 30_000);

    it("should write meta.json with process info", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (result.success) {
        const metaPath = path.join(result.outputDir, "meta.json");
        const metaContent = await fs.readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaContent) as BackgroundProcessMeta;

        expect(meta.id).toBe(result.processId);
        expect(meta.pid).toBeGreaterThan(0);
        expect(meta.script).toBe("sleep 60");
        expect(meta.identity).toEqual({ ...getSelfIdentity(), birth: linuxBirth(meta.pid) });
        expect((await manager.getProcess(result.processId))?.identity).toEqual(meta.identity);
        expect(parseSpawnRecordMeta(metaContent)?.identity).toEqual(meta.identity);
        expect(meta.status).toBe("running");
        expect(meta.startTime).toBeGreaterThan(0);
      }
    });

    it("stamps meta.json start and exit times on the wall clock under a TestClock", async () => {
      // meta.json is read by other backends and shown by bash_background_list, and the wake
      // reconciler compares startTime with Date.now() origins, so these record times read the
      // wall clock until #7282. The TestClock starts months before wall time.
      const clock = makeTestEffectRunner();
      const clocked = new BackgroundProcessManager(bgOutputDir, clock.hostClock);
      try {
        const before = Date.now();
        const result = await clocked.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "wall-clock-meta",
        });
        if (!result.success) throw new Error(result.error);
        const metaPath = path.join(result.outputDir, "meta.json");
        const initialMeta = parseSpawnRecordMeta(await fs.readFile(metaPath, "utf-8"));
        expect(initialMeta?.identity).toBeDefined();
        expect(
          await clocked.terminate(result.processId, { monitorDisposition: "discard" })
        ).toEqual({ success: true });
        const proc = await clocked.getProcess(result.processId);
        expect(parseSpawnRecordMeta(await fs.readFile(metaPath, "utf-8"))?.identity).toEqual(
          initialMeta?.identity
        );
        const after = Date.now();
        for (const stamp of [proc?.startTime, proc?.exitTime]) {
          expect(stamp).toBeGreaterThanOrEqual(before);
          expect(stamp).toBeLessThanOrEqual(after);
        }
      } finally {
        await clocked.cleanup(testWorkspaceId);
        await clock.dispose();
      }
    });

    it("does not reuse a preserved record directory when retrying a failed remote spawn", async () => {
      // A transport-level throw after dispatch preserves the remote record directory as
      // fail-closed orphan evidence. A same-session retry of the same display name must not
      // reuse that directory: truncating its output.log and sharing its exit_code would let
      // either detached process settle the other and blind the Coder-stop archive gate.
      const throwOnSpawn = { value: true };
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), { throwOnSpawn });

      const first = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: process.cwd(),
        displayName: "retry-job",
      });
      expect(first.success).toBe(false);
      await fs.access(`/tmp/mux-bashes/${testWorkspaceId}/retry-job/output.log`);

      throwOnSpawn.value = false;
      const second = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: process.cwd(),
        displayName: "retry-job",
      });
      expect(second.success).toBe(true);
      if (!second.success) return;
      expect(second.processId).toBe("retry-job (1)");
      // The preserved evidence stays untouched for crash-orphan gating.
      await fs.access(`/tmp/mux-bashes/${testWorkspaceId}/retry-job/output.log`);
    });

    it("probes runtime record directories for non-host runtimes before reusing a name", async () => {
      // A markerless record directory on the runtime (previous-session survivor or preserved
      // ambiguous spawn) holds the name, and so does an exit-marker-settled one: another
      // backend may still track it (#4889).
      const heldDir = `/tmp/mux-bashes/${testWorkspaceId}/held-job`;
      await fs.mkdir(heldDir, { recursive: true });
      await fs.writeFile(path.join(heldDir, "output.log"), "previous session output");
      const settledDir = `/tmp/mux-bashes/${testWorkspaceId}/settled-job`;
      await fs.mkdir(settledDir, { recursive: true });
      await fs.writeFile(path.join(settledDir, "exit_code"), "0");

      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const held = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: process.cwd(),
        displayName: "held-job",
      });
      expect(held.success).toBe(true);
      if (!held.success) return;
      expect(held.processId).toBe("held-job (2)");
      expect(await fs.readFile(path.join(heldDir, "output.log"), "utf-8")).toBe(
        "previous session output"
      );

      const settled = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: process.cwd(),
        displayName: "settled-job",
      });
      expect(settled.success).toBe(true);
      if (!settled.success) return;
      expect(settled.processId).toBe("settled-job (2)");
      expect(await fs.readFile(path.join(settledDir, "exit_code"), "utf-8")).toBe("0");
    });

    it("claims a name used in earlier sessions in one runtime exec on a non-host runtime", async () => {
      // #5485: every taken candidate used to cost one exec round-trip, so a name used in k
      // earlier sessions cost k+1 execs per spawn. One exec now tries a batch of candidates.
      for (const name of ["reused-job", "reused-job (2)", "reused-job (3)"]) {
        const dir = `/tmp/mux-bashes/${testWorkspaceId}/${name}`;
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "exit_code"), "0");
      }
      const base = new LocalRuntime(process.cwd());
      let claimExecs = 0;
      const remote = new Proxy({} as Runtime, {
        get(_target, prop) {
          if (prop === "exec") {
            return (command: string, opts: never) => {
              if (command.includes("__MUX_SPAWN_NAME_CLAIMED__")) claimExecs++;
              return base.exec(command, opts);
            };
          }
          const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(base)
            : value;
        },
      });

      const result = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: process.cwd(),
        displayName: "reused-job",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.processId).toBe("reused-job (4)");
      expect(claimExecs).toBe(1);
      // The earlier sessions' records are untouched.
      expect(
        await fs.readFile(`/tmp/mux-bashes/${testWorkspaceId}/reused-job (3)/exit_code`, "utf-8")
      ).toBe("0");
    });

    it("gives concurrent same-name spawns from one backend distinct claimed names on a non-host runtime", async () => {
      // Batched candidates are reserved in memory before the claim exec, so a concurrent
      // same-name spawn in this backend never targets (or releases) another spawn's name.
      const busyDir = `/tmp/mux-bashes/${testWorkspaceId}/busy-job`;
      await fs.mkdir(busyDir, { recursive: true });
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const results = await Promise.all(
        [0, 1, 2].map(() =>
          manager.spawn(remote, testWorkspaceId, "echo hi", {
            cwd: process.cwd(),
            displayName: "busy-job",
          })
        )
      );
      expect(results.every((r) => r.success)).toBe(true);
      const dirs = results.map((r) => (r.success ? r.outputDir : r.error));
      expect(new Set(dirs).size).toBe(3);
      expect(dirs).not.toContain(busyDir);
      // The held directory is untouched: no spawn wrote into it.
      expect(await fs.readdir(busyDir)).toEqual([]);
    });

    it("gives concurrent same-name spawns from two backends distinct directories on a non-host runtime", async () => {
      // No cross-backend lock serialises non-host runtimes: the atomic mkdir claim must pick
      // exactly one winner per directory (#4889).
      const other = new BackgroundProcessManager(bgOutputDir);
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      try {
        const results = await Promise.all(
          [manager, other].map((m) =>
            m.spawn(remote, testWorkspaceId, "sleep 5", {
              cwd: process.cwd(),
              displayName: "race-job",
            })
          )
        );
        const dirs = results.map((r) => (r.success ? r.outputDir : r.error));
        expect(results.every((r) => r.success)).toBe(true);
        expect(new Set(dirs).size).toBe(2);
      } finally {
        await other.cleanup(testWorkspaceId);
      }
    });

    it("gives two backends distinct directories when the runtime's mkdir exits 0 for an existing directory", async () => {
      // uutils coreutils mkdir before 0.11.0 (Ubuntu 25.10, 26.04) can exit 0 for both of two
      // concurrent creates of one directory (uutils/coreutils#13970, #7256). This fake mkdir
      // always behaves that way: it waits until both claims reached it, then runs `mkdir -p`.
      // So mkdir cannot pick the winner, and only the exclusive marker create can.
      const realMkdir = Bun.which("mkdir");
      if (realMkdir == null) throw new Error("the test needs a mkdir on PATH");
      const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "bgpm-fake-mkdir-"));
      const arrivals = path.join(fakeBin, "arrivals");
      await fs.mkdir(arrivals);
      await fs.writeFile(
        path.join(fakeBin, "mkdir"),
        [
          "#!/bin/sh",
          `case "$1" in -*) exec ${realMkdir} "$@" ;; esac`,
          `: > ${arrivals}/$$`,
          "i=0",
          `while [ "$(ls ${arrivals} | wc -l)" -lt 2 ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done`,
          `exec ${realMkdir} -p "$@"`,
        ].join("\n"),
        { mode: 0o755 }
      );
      const base = new LocalRuntime(process.cwd());
      const remote = new Proxy({} as Runtime, {
        get(_target, prop) {
          if (prop === "exec") {
            return (command: string, opts: never) =>
              base.exec(
                command.includes("__MUX_SPAWN_NAME_CLAIMED__")
                  ? `PATH=${fakeBin}:$PATH\n${command}`
                  : command,
                opts
              );
          }
          const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(base)
            : value;
        },
      });
      const other = new BackgroundProcessManager(bgOutputDir);
      try {
        const results = await Promise.all(
          [manager, other].map((m) =>
            m.spawn(remote, testWorkspaceId, "sleep 5", {
              cwd: process.cwd(),
              displayName: "uutils-race-job",
            })
          )
        );
        const dirs = results.map((r) => (r.success ? r.outputDir : r.error));
        expect(results.every((r) => r.success)).toBe(true);
        expect(new Set(dirs).size).toBe(2);
      } finally {
        await other.cleanup(testWorkspaceId);
        await fs.rm(fakeBin, { recursive: true, force: true });
      }
    });

    it("removes the claimed record directory when a seal refuses a non-host spawn", async () => {
      // A cleanup, archive or removal that seals the workspace while the remote claim runs
      // refuses the spawn after its mkdir; the empty claimed directory must not stay behind.
      const base = new LocalRuntime(process.cwd());
      const seals: Disposable[] = [];
      const remote = new Proxy({} as Runtime, {
        get(_target, prop) {
          if (prop === "exec") {
            return async (command: string, opts: never) => {
              const stream = await base.exec(command, opts);
              if (command.includes("__MUX_SPAWN_NAME_CLAIMED__")) {
                seals.push(manager.sealAdmissions(testWorkspaceId));
              }
              return stream;
            };
          }
          const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(base)
            : value;
        },
      });
      try {
        const result = await manager.spawn(remote, testWorkspaceId, "echo hi", {
          cwd: process.cwd(),
          displayName: "sealed-job",
        });
        expect(result.success).toBe(false);
        expect(seals.length).toBe(1);
        expect(
          await fs.stat(`/tmp/mux-bashes/${testWorkspaceId}/sealed-job`).catch(() => null)
        ).toBeNull();
      } finally {
        for (const seal of seals) seal[Symbol.dispose]();
      }
    });

    it("removes the claimed record directory when a non-host spawn fails its cwd check", async () => {
      // The claim creates the directory before spawnProcess runs; a leftover empty directory
      // would hold the name and fail the remote crash-orphan probe closed.
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const result = await manager.spawn(remote, testWorkspaceId, "echo hi", {
        cwd: path.join(bgOutputDir, "missing-cwd"),
        displayName: "cwd-job",
      });
      expect(result.success).toBe(false);
      expect(await fs.stat(`/tmp/mux-bashes/${testWorkspaceId}/cwd-job`).catch(() => null)).toBe(
        null
      );
    });
  });

  describe("monitor", () => {
    async function spawnRuntimeProbeHandle(
      options: RemoteLikeRuntimeOptions
    ): Promise<BackgroundHandle> {
      const result = await spawnProcess(
        createRemoteLikeRuntime(new LocalRuntime(process.cwd()), options),
        "sleep 10",
        {
          cwd: process.cwd(),
          workspaceId: testWorkspaceId,
          processId: "monitor-probe-matrix",
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) throw new Error(result.error);
      probeHandles.push(result.handle);
      return result.handle;
    }

    it("keeps repeated readOutput transport failures fail-open outside monitor polling", async () => {
      const outputProbeFailure = { value: true, calls: 0, exitCode: 255 };
      const handle = await spawnRuntimeProbeHandle({ outputProbeFailure });

      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          await expectProbeCallNotToThrow(() => handle.readOutput(0));
        }
      } finally {
        outputProbeFailure.value = false;
      }
    });

    it("keeps repeated getExitCode transport failures fail-open outside monitor polling", async () => {
      const exitProbeFailure = { value: true, calls: 0, exitCode: 255 };
      const handle = await spawnRuntimeProbeHandle({ exitProbeFailure });

      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          expect(await handle.getExitCode()).toBeNull();
        }
      } finally {
        exitProbeFailure.value = false;
      }
    });

    it("keeps simultaneous transport failures fail-open outside monitor polling", async () => {
      const outputProbeFailure = { value: true, calls: 0 };
      const exitProbeFailure = { value: true, calls: 0 };
      const handle = await spawnRuntimeProbeHandle({ outputProbeFailure, exitProbeFailure });

      try {
        await expectProbeCallNotToThrow(() => handle.readOutput(0));
        expect(await handle.getExitCode()).toBeNull();
      } finally {
        outputProbeFailure.value = false;
        exitProbeFailure.value = false;
      }
    });

    it("emits a match for a final unterminated line", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'READY'", {
        cwd: process.cwd(),
        displayName: "monitor-unterminated-line",
        monitor: {
          filter: "READY",
          pattern: /READY/,
          exclude: false,
          cooldownMs: 0,
        },
      });

      expect(result.success).toBe(true);
      const event = await eventPromise;
      expect(event.workspaceId).toBe(testWorkspaceId);
      // The unterminated line only matches at settlement, so the payload is the combined
      // settlement wake: the matched line plus the terminal status.
      expect(event.payload.lines[0]).toBe("READY");
      expect(event.payload.totalMatches).toBe(1);
      expect(event.payload.filter).toBe("READY");
      expect(event.payload.filterExclude).toBe(false);
      expect(event.payload.terminal).toEqual({ status: "exited", exitCode: 0 });
    });

    it("coalesces burst matches within the cooldown window", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR one\\nERR two\\n'",
        {
          cwd: process.cwd(),
          displayName: "monitor-coalesce",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 50,
          },
        }
      );

      expect(result.success).toBe(true);
      const event = await eventPromise;
      // Depending on whether the exit is observed in the same poll, the burst arrives as a plain
      // cooldown flush or coalesced into the settlement payload; the matched lines lead either way.
      expect(event.payload.lines.slice(0, 2)).toEqual(["ERR one", "ERR two"]);
      expect(event.payload.totalMatches).toBe(2);
    });

    it("supports inverted filtering", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'progress\\ndone\\n'", {
        cwd: process.cwd(),
        displayName: "monitor-inverted",
        monitor: {
          filter: "progress",
          pattern: /progress/,
          exclude: true,
          cooldownMs: 0,
        },
      });

      expect(result.success).toBe(true);
      const event = await eventPromise;
      expect(event.payload.lines[0]).toBe("done");
    });

    it("stops monitoring after maxEvents without killing the process", async () => {
      // spawn() resolves only after it releases its name lock, and the monitor's first poll can
      // run before that. A script that prints at once can match and retire the monitor (maxEvents)
      // before the assert below, so the script waits for a gate file the test writes after it.
      const gate = path.join(bgOutputDir, "start-printing");
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `while [ ! -e ${shellQuote(gate)} ]; do sleep 0.02; done; for i in 1 2 3; do echo ERR$i; sleep 0.05; done; sleep 2`,
        {
          cwd: process.cwd(),
          displayName: "monitor-max-events",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            maxEvents: 1,
            cooldownMs: 0,
          },
        }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Armed monitor on a running process counts as active workspace monitoring.
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(1);
      expect(manager.getActiveMonitorCount(testWorkspaceId2)).toBe(0);
      expect(manager.getActiveMonitorCount(testWorkspaceId, "keep-warm")).toBe(1);

      const eventPromise = waitForMonitorMatch(manager);
      await fs.writeFile(gate, "");
      const event = await eventPromise;
      expect(event.payload.lines).toEqual(["ERR1"]);
      expect(event.payload.totalMatches).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 200));
      const proc = await manager.getProcess(result.processId);
      expect(proc?.status).toBe("running");
      expect(proc ? manager.getMonitorSnapshot(proc)?.totalMatches : undefined).toBe(1);
      expect(proc ? manager.getMonitorSnapshot(proc)?.stopped : undefined).toBe(true);
      // The monitor stopped (maxEvents) while the process kept running: no longer active.
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
    });

    it("emits a change event when the monitor tail fails", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "monitor-tail-failure",
        monitor: {
          filter: "NEVER_MATCHES",
          pattern: /NEVER_MATCHES/,
          exclude: false,
          cooldownMs: 0,
        },
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      const proc = await manager.getProcess(result.processId);
      expect(proc).not.toBeNull();
      if (!proc) return;
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(1);

      const changedWorkspaceIds: string[] = [];
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("change", (wsId) => changedWorkspaceIds.push(wsId));
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));
      // Simulate a runtime read failure inside the monitor-only probe path.
      spyOn(proc.handle, "readOutputForMonitor").mockImplementation(() =>
        Promise.resolve({ success: false, error: "read failure" })
      );

      for (let attempt = 0; attempt < 40; attempt++) {
        if (manager.getActiveMonitorCount(testWorkspaceId) === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // The failed tail must disarm the monitor AND broadcast the change so
      // activity consumers (sidebar watching indicator) can clear.
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
      expect(changedWorkspaceIds).toContain(testWorkspaceId);
      const stoppedEvent = stoppedEvents.find(
        (event) => event.processId === result.processId && event.reason === "failed"
      );
      expect(stoppedEvent?.failureMessage).toContain("3 consecutive times");
      expect(stoppedEvent?.failureMessage).toContain("read failure");
      expect(stoppedEvent?.armMetadata).toMatchObject({
        processId: result.processId,
        taskId: `bash:${result.processId}`,
        filter: "NEVER_MATCHES",
      });
    });

    it("folds a same-poll read chunk into the failure payload when the exit probe escalates", async () => {
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));
      const matchEvents: MonitorMatchPayload[] = [];
      manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));

      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "monitor-exit-probe-chunk",
        monitor: {
          filter: "READY",
          pattern: /READY/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const proc = await manager.getProcess(result.processId);
      expect(proc).not.toBeNull();
      if (!proc) return;

      // The matched chunk must arrive on the poll whose exit probe records the third (fatal)
      // consecutive failure, so the escalation throw is the only step between the read chunk
      // and the failure payload. Keying the chunk to two already-recorded exit failures makes
      // the setup phase-independent: the spies may land mid-iteration (between a read and its
      // exit probe), shifting which read precedes the fatal probe.
      let exitProbes = 0;
      spyOn(proc.handle, "readOutputForMonitor").mockImplementation(() =>
        Promise.resolve(
          exitProbes >= 2
            ? { success: true as const, value: { content: "READY\n", newOffset: 6 } }
            : { success: true as const, value: { content: "", newOffset: 0 } }
        )
      );
      spyOn(proc.handle, "getExitCodeForMonitor").mockImplementation(() => {
        exitProbes += 1;
        return Promise.resolve({ success: false as const, error: "exit probe down" });
      });

      for (let attempt = 0; attempt < 60 && stoppedEvents.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const stoppedEvent = stoppedEvents.find(
        (event) => event.processId === result.processId && event.reason === "failed"
      );
      expect(stoppedEvent?.failedOperations).toEqual(["getExitCode"]);
      expect(stoppedEvent?.failedMatch).toMatchObject({ lines: ["READY"], totalMatches: 1 });
      expect(matchEvents).toEqual([]);
      expect(
        manager
          .pullMonitorWakeSignals(testWorkspaceId)
          .find((snapshot) => snapshot.processId === result.processId)?.match?.throughOffset
      ).toBeGreaterThan(0);
    });

    it("retires a monitor after repeated output failures while exit probes stay healthy", async () => {
      const outputProbeFailure = { value: false, calls: 0 };
      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), {
        outputProbeFailure,
      });
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      // The process outlives the waits below (a process that exits retires the monitor as
      // completed, not failed); afterEach stops it.
      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "echo READY; sleep 60", {
        cwd: process.cwd(),
        displayName: "monitor-persistent-output-failure",
        monitor: {
          filter: "READY",
          pattern: /READY/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        await waitForCondition(() => {
          const proc = manager.peekProcess(result.processId);
          return proc != null && manager.getMonitorSnapshot(proc)?.totalMatches === 1;
        }, MONITOR_WAIT);
        outputProbeFailure.value = true;
        await waitForCondition(() => stoppedEvents.length > 0, MONITOR_WAIT);
        expect(outputProbeFailure.calls).toBeGreaterThanOrEqual(3);
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failureMessage).toContain("3 consecutive times");
        expect(stoppedEvent?.failedOperations).toEqual(["readOutput"]);
        expect(stoppedEvent?.armMetadata?.processId).toBe(result.processId);
        expect(stoppedEvent?.failedMatch).toMatchObject({
          lines: ["READY"],
          totalMatches: 1,
        });
      } finally {
        outputProbeFailure.value = false;
      }
    }, 60_000);

    it("suppresses already-shown matches from the failed stop payload", async () => {
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const outputProbeFailure = { value: false, calls: 0 };
      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), {
        outputProbeFailure,
      });
      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "echo READY; sleep 60", {
        cwd: process.cwd(),
        displayName: "monitor-shown-failed-match",
        monitor: {
          filter: "READY",
          pattern: /READY/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        await waitForCondition(() => {
          const proc = manager.peekProcess(result.processId);
          return proc != null && manager.getMonitorSnapshot(proc)?.totalMatches === 1;
        }, MONITOR_WAIT);
        // An unfiltered read advances the shown frontier past the matched line before the failure.
        const output = await manager.getOutput(result.processId, undefined, false, 1);
        expect(output.success).toBe(true);
        outputProbeFailure.value = true;
        await waitForCondition(() => stoppedEvents.length > 0, MONITOR_WAIT);
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failedMatch).toMatchObject({ lines: [], totalMatches: 1 });
        expect(stoppedEvent?.failedMatch?.matchedThroughOffset).toBeUndefined();
      } finally {
        outputProbeFailure.value = false;
      }
    }, 60_000);

    it("retires the monitor when the output file disappears mid-run", async () => {
      // Budget (#7531): the monitor's first remote poll can run before the file changes. Then
      // it needs three more failed polls, 1 s apart, and terminate() adds its 2 s SIGTERM
      // grace, so the test runs past the 5 s default. The same holds for the two tests below.
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-output-file-gone",
        monitor: {
          filter: "NEVER",
          pattern: /NEVER/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        await fs.rm(path.join(result.outputDir, "output.log"), { force: true });
        for (let attempt = 0; attempt < 120 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failedOperations).toEqual(["readOutput"]);
      } finally {
        await manager.terminate(result.processId, { monitorDisposition: "discard" });
      }
    }, 15_000);

    it("retires the monitor when the exit marker is corrupted", async () => {
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-exit-marker-corrupt",
        monitor: {
          filter: "NEVER",
          pattern: /NEVER/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        await fs.writeFile(path.join(result.outputDir, "exit_code"), "garbage\n", "utf-8");
        for (let attempt = 0; attempt < 120 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failedOperations).toEqual(["getExitCode"]);
      } finally {
        await manager.terminate(result.processId, { monitorDisposition: "discard" });
      }
    }, 15_000);

    it("retires the monitor when the exit marker becomes unreadable", async () => {
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-exit-marker-unreadable",
        monitor: {
          filter: "NEVER",
          pattern: /NEVER/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        // A directory where the marker file should be makes cat fail without the marker
        // reading as absent (running).
        await fs.mkdir(path.join(result.outputDir, "exit_code"), { recursive: true });
        for (let attempt = 0; attempt < 120 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failedOperations).toEqual(["getExitCode"]);
      } finally {
        await manager.terminate(result.processId, { monitorDisposition: "discard" });
      }
    }, 15_000);

    it("resets consecutive output failures after an output probe succeeds", async () => {
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-output-probe-recovery",
        monitor: {
          filter: "NEVER_MATCHES",
          pattern: /NEVER_MATCHES/,
          exclude: false,
          cooldownMs: 0,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const proc = manager.peekProcess(result.processId);
      expect(proc).not.toBeNull();
      if (proc == null) return;

      let probeCalls = 0;
      let persistentlyFail = false;
      spyOn(proc.handle, "readOutputForMonitor").mockImplementation((offset) => {
        probeCalls++;
        if (persistentlyFail || probeCalls <= 2 || (probeCalls >= 4 && probeCalls <= 5)) {
          return Promise.resolve({ success: false, error: "read failure" });
        }
        return Promise.resolve({ success: true, value: { content: "", newOffset: offset } });
      });

      for (let attempt = 0; attempt < 40 && probeCalls < 6; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(probeCalls).toBeGreaterThanOrEqual(6);
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(1);

      const callsBeforePersistentFailure = probeCalls;
      persistentlyFail = true;
      for (let attempt = 0; attempt < 40 && stoppedEvents.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(probeCalls - callsBeforePersistentFailure).toBeGreaterThanOrEqual(3);
      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
      expect(stoppedEvents[0]?.failedOperations).toEqual(["readOutput"]);
    });

    it("keeps task output readable after exit-probe failure retires the monitor", async () => {
      const exitProbeFailure = { value: false, calls: 0 };
      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), {
        exitProbeFailure,
      });
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const result = await manager.spawn(
        remoteRuntime,
        testWorkspaceId,
        "echo readable-output; sleep 10",
        {
          cwd: process.cwd(),
          displayName: "monitor-exit-probe-failure",
          monitor: {
            filter: "NEVER_MATCHES",
            pattern: /NEVER_MATCHES/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        exitProbeFailure.value = true;
        for (let attempt = 0; attempt < 60 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent?.failedOperations).toEqual(["getExitCode"]);
        expect((await manager.getProcess(result.processId))?.id).toBe(result.processId);
        expect((await manager.list(testWorkspaceId)).map((proc) => proc.id)).toContain(
          result.processId
        );
        expect(await manager.list(testWorkspaceId2)).toEqual([]);

        const output = await manager.getOutput(result.processId, undefined, undefined, 0);
        expect(output.success).toBe(true);
        if (output.success) expect(output.output).toContain("readable-output");
      } finally {
        exitProbeFailure.value = false;
      }
    });

    // Two poll windows of up to 2 s against a remote monitor that polls once a second put the
    // body close to the 5 s default.
    it("retires a real runtime monitor only after both transport probes fail", async () => {
      const outputProbeFailure = { value: false, calls: 0 };
      const exitProbeFailure = { value: false, calls: 0 };
      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), {
        outputProbeFailure,
        exitProbeFailure,
      });
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-transport-failure",
        monitor: {
          filter: "NEVER_MATCHES",
          pattern: /NEVER_MATCHES/,
          exclude: false,
          cooldownMs: 0,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        outputProbeFailure.value = true;
        for (let attempt = 0; attempt < 40 && outputProbeFailure.calls === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(outputProbeFailure.calls).toBeGreaterThan(0);
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(1);

        exitProbeFailure.value = true;
        for (let attempt = 0; attempt < 40 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(exitProbeFailure.calls).toBeGreaterThan(0);
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failureMessage).toContain("Background process monitor probes failed");
        expect([...(stoppedEvent?.failedOperations ?? [])].sort()).toEqual([
          "getExitCode",
          "readOutput",
        ]);
      } finally {
        outputProbeFailure.value = false;
        exitProbeFailure.value = false;
      }
    }, 30_000);

    // Two poll windows of up to 2 s against a remote monitor that polls once a second put the
    // body close to the 5 s default.
    it("retires a real runtime monitor after both probes resolve nonzero", async () => {
      const outputProbeFailure = { value: false, calls: 0, exitCode: 255 };
      const exitProbeFailure = { value: false, calls: 0, exitCode: 255 };
      const remoteRuntime = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), {
        outputProbeFailure,
        exitProbeFailure,
      });
      const stoppedEvents: MonitorStoppedPayload[] = [];
      manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

      const result = await manager.spawn(remoteRuntime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "monitor-nonzero-transport-failure",
        monitor: {
          filter: "NEVER_MATCHES",
          pattern: /NEVER_MATCHES/,
          exclude: false,
          cooldownMs: 0,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      try {
        outputProbeFailure.value = true;
        for (let attempt = 0; attempt < 40 && outputProbeFailure.calls === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(outputProbeFailure.calls).toBeGreaterThan(0);
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(1);

        exitProbeFailure.value = true;
        for (let attempt = 0; attempt < 40 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(exitProbeFailure.calls).toBeGreaterThan(0);
        expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
        const stoppedEvent = stoppedEvents.find(
          (event) => event.processId === result.processId && event.reason === "failed"
        );
        expect(stoppedEvent).toBeDefined();
        expect(stoppedEvent?.failureMessage).toContain("exited with code 255");
        expect([...(stoppedEvent?.failedOperations ?? [])].sort()).toEqual([
          "getExitCode",
          "readOutput",
        ]);
      } finally {
        outputProbeFailure.value = false;
        exitProbeFailure.value = false;
      }
    }, 30_000);

    describe("armed/stopped registry events", () => {
      function recordEvents(target: BackgroundProcessManager): {
        armed: Array<{ workspaceId: string; payload: MonitorArmedPayload }>;
        stopped: Array<{ workspaceId: string; payload: MonitorStoppedPayload }>;
      } {
        const events: {
          armed: Array<{ workspaceId: string; payload: MonitorArmedPayload }>;
          stopped: Array<{ workspaceId: string; payload: MonitorStoppedPayload }>;
        } = { armed: [], stopped: [] };
        target.on("monitor:armed", (workspaceId, payload) => {
          events.armed.push({ workspaceId, payload });
        });
        target.on("monitor:stopped", (workspaceId, payload) => {
          events.stopped.push({ workspaceId, payload });
        });
        return events;
      }

      it("emits monitor:armed on monitored spawn but not on unmonitored spawn", async () => {
        const events = recordEvents(manager);

        const unmonitored = await manager.spawn(runtime, testWorkspaceId, "sleep 5", {
          cwd: process.cwd(),
          displayName: "no-monitor",
        });
        expect(unmonitored.success).toBe(true);
        expect(events.armed).toHaveLength(0);

        const monitored = await manager.spawn(runtime, testWorkspaceId, "sleep 5", {
          cwd: process.cwd(),
          displayName: "with-monitor",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(monitored.success).toBe(true);
        if (!monitored.success) return;
        expect(events.armed).toHaveLength(1);
        expect(events.armed[0].workspaceId).toBe(testWorkspaceId);
        expect(events.armed[0].payload).toMatchObject({
          processId: monitored.processId,
          taskId: `bash:${monitored.processId}`,
          workspaceId: testWorkspaceId,
          filter: "NEVER",
          filterExclude: false,
          script: "sleep 5",
        });
      });

      // Three spawns and two poll windows of up to 3 s each pass the 5 s default on a busy host.
      it("emits monitor:stopped on natural exit, maxEvents, and terminate", async () => {
        const events = recordEvents(manager);

        // Natural exit
        const exiting = await manager.spawn(runtime, testWorkspaceId, "echo done", {
          cwd: process.cwd(),
          displayName: "stopped-on-exit",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(exiting.success).toBe(true);
        if (!exiting.success) return;
        for (let attempt = 0; attempt < 60 && events.stopped.length < 1; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(events.stopped.map((e) => e.payload.processId)).toEqual([exiting.processId]);

        // maxEvents (process keeps running)
        const maxed = await manager.spawn(runtime, testWorkspaceId, "echo ERR; sleep 5", {
          cwd: process.cwd(),
          displayName: "stopped-on-max-events",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            maxEvents: 1,
            cooldownMs: 0,
          },
        });
        expect(maxed.success).toBe(true);
        if (!maxed.success) return;
        for (let attempt = 0; attempt < 60 && events.stopped.length < 2; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(events.stopped.map((e) => e.payload.processId)).toContain(maxed.processId);

        // terminate()
        const terminated = await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
          cwd: process.cwd(),
          displayName: "stopped-on-terminate",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(terminated.success).toBe(true);
        if (!terminated.success) return;
        await manager.terminate(terminated.processId, { monitorDisposition: "discard" });
        const canceled = events.stopped.find(
          (event) => event.payload.processId === terminated.processId
        );
        expect(canceled?.workspaceId).toBe(testWorkspaceId);
        expect(canceled?.payload).toMatchObject({
          processId: terminated.processId,
          reason: "canceled",
        });
      }, 30_000);

      it("suppresses monitor:stopped after beginShutdown so registry records survive restarts", async () => {
        const events = recordEvents(manager);

        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
          cwd: process.cwd(),
          displayName: "shutdown-monitor",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(result.success).toBe(true);
        expect(events.armed).toHaveLength(1);

        manager.beginShutdown();
        // Both the per-workspace cleanup path (AgentSession.dispose) and terminateAll
        // run during shutdown; neither may retire registry records.
        await manager.cleanup(testWorkspaceId);
        await manager.terminateAll();
        expect(events.stopped).toHaveLength(0);
      });
    });

    it("resolves a pending cooldown flush into one settlement wake on exit", async () => {
      // Previously a 10s cooldown timer could outlive the exited process until terminate()
      // cleared it. Settlement now claims the monitor at exit: the timer is cancelled, the
      // pending match coalesces into ONE combined settlement payload, and a later terminate on
      // the already-exited process stays idempotent (no second wake).
      const matches: MonitorMatchPayload[] = [];
      manager.on("monitor:match", (_workspaceId, payload) => matches.push(payload));

      const result = await manager.spawn(runtime, testWorkspaceId, "echo ERR", {
        cwd: process.cwd(),
        displayName: "monitor-exited-terminate",
        monitor: {
          filter: "ERR",
          pattern: /ERR/,
          exclude: false,
          cooldownMs: 10_000,
        },
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 60; attempt++) {
        proc = await manager.getProcess(result.processId);
        if (proc?.monitor?.stopped) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(proc?.status).toBe("exited");
      expect(proc?.monitor?.stopped).toBe(true);
      expect(proc?.monitor?.flushTimer).toBeUndefined();
      expect(matches).toHaveLength(1);
      expect(matches[0].lines[0]).toBe("ERR");
      expect(matches[0].terminal).toEqual({ status: "exited", exitCode: 0 });

      const terminateResult = await manager.terminate(result.processId, {
        monitorDisposition: "flush",
      });
      expect(terminateResult.success).toBe(true);
      expect(matches).toHaveLength(1);
    });

    it("discards deferred monitor matches on explicit termination", async () => {
      const matches: MonitorMatchPayload[] = [];
      manager.on("monitor:match", (_workspaceId, payload) => matches.push(payload));

      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'FAILED pending\\n'; sleep 5",
        {
          cwd: process.cwd(),
          displayName: "monitor-canceled-match",
          monitor: {
            filter: "FAILED",
            pattern: /FAILED/,
            exclude: false,
            cooldownMs: 10_000,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 60; attempt++) {
        proc = await manager.getProcess(result.processId);
        if ((proc?.monitor?.pendingLines.length ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(proc?.monitor?.pendingLines).toEqual(["FAILED pending"]);

      await manager.terminate(result.processId, { monitorDisposition: "discard" });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(matches).toHaveLength(0);
      expect(proc?.monitor?.pendingLines).toEqual([]);
    });

    it("does not consume the task_await output cursor", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR one\\nkeep me\\n'",
        {
          cwd: process.cwd(),
          displayName: "monitor-cursor",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      await eventPromise;

      const output = await manager.getOutput(result.processId, undefined, false, 1);
      expect(output.success).toBe(true);
      if (output.success) {
        expect(output.output).toContain("ERR one");
        expect(output.output).toContain("keep me");
      }
    });

    it("drops a deferred monitor wake once the agent reads past the matched output", async () => {
      // Regression: a monitor must not wake the agent about output the agent has already read
      // inline (e.g. via a concurrent task_await / bash_output on the same bash task). Without
      // the cursor guard in emitMonitorMatch the deferred flush double-reports the matched line.
      let matchCount = 0;
      const handler = () => {
        matchCount++;
      };
      manager.on("monitor:match", handler);

      // Print a matching line, then stay alive so the only flush we trigger is the explicit
      // terminate() below -- never the cooldown timer (kept large) nor process exit.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR boom\\n'; sleep 30",
        {
          cwd: process.cwd(),
          displayName: "monitor-already-read",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 10_000,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      // Wait until the monitor has scanned and queued the match (flush deferred by the cooldown).
      let proc = await manager.getProcess(result.processId);
      await waitForCondition(async () => {
        proc = await manager.getProcess(result.processId);
        return (proc?.monitor?.pendingLines.length ?? 0) > 0;
      }, MONITOR_WAIT);
      expect(proc?.monitor?.pendingLines.length ?? 0).toBeGreaterThan(0);

      // Agent reads the output inline, advancing its cursor to the monitor's scan position.
      const output = await manager.getOutput(result.processId, undefined, false, 1);
      expect(output.success).toBe(true);
      if (output.success) expect(output.output).toContain("ERR boom");

      // Precondition for the drop: the read cursor has caught up to the monitor's scan offset.
      proc = await manager.getProcess(result.processId);
      expect(proc?.outputBytesRead ?? 0).toBeGreaterThanOrEqual(proc?.monitor?.lastReadOffset ?? 0);

      // Force the deferred flush. The cursor has caught up, so it must drop instead of waking.
      await manager.terminate(result.processId, { monitorDisposition: "discard" });
      expect(matchCount).toBe(0);

      manager.off("monitor:match", handler);
    });

    it("still wakes when the matched line was only buffered (unterminated), not shown", async () => {
      // getOutput advances outputBytesRead past an unterminated trailing line but keeps it in
      // incompleteLineBuffer (not returned). The monitor only matches that line on exit, when the
      // agent still hasn't seen it -- so the wake must NOT be suppressed by the read cursor.
      // The script waits for a gate file, so the process exits only after the read below: a script
      // that exits on its own can finish first when the host is busy.
      const gate = path.join(bgOutputDir, "buffered-gate");
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `printf 'ERR boom'; while [ ! -e ${shellQuote(gate)} ]; do sleep 0.02; done`,
        {
          cwd: process.cwd(),
          displayName: "monitor-buffered-unterminated",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      // Read while running: "ERR boom" has no trailing newline, so it is buffered (cursor advances)
      // rather than returned to the agent.
      const reading = await manager.getOutput(result.processId, undefined, false, 1);
      expect(reading.success).toBe(true);
      const proc = await manager.getProcess(result.processId);
      expect(proc?.incompleteLineBuffer).toContain("ERR boom");
      await fs.writeFile(gate, "");

      // On exit the monitor finalizes the buffered line; the agent never saw it, so it still wakes
      // as part of the combined settlement payload (matched line first).
      const event = await eventPromise;
      expect(event.payload.lines[0]).toBe("ERR boom");
      expect(event.payload.matchedThroughOffset).toBeDefined();
      expect(event.payload.terminal?.status).toBe("exited");
    });

    it("drops the wake for a matched line even when a trailing fragment follows it", async () => {
      // A complete matched line followed by an unterminated fragment: getOutput returns the line
      // and buffers only the fragment, so the agent HAS seen the match. The monitor's raw scan
      // cursor (lastReadOffset) includes the fragment, so comparing against it would wrongly wake;
      // matchedThroughOffset (end of the matched line) must drive the suppression instead.
      let matchCount = 0;
      const handler = () => {
        matchCount++;
      };
      manager.on("monitor:match", handler);

      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR foo\\npartial'; sleep 30",
        {
          cwd: process.cwd(),
          displayName: "monitor-line-plus-fragment",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 10_000,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      // Wait until the monitor has recorded the match and parked the trailing fragment.
      let proc = await manager.getProcess(result.processId);
      await waitForCondition(async () => {
        proc = await manager.getProcess(result.processId);
        return (
          (proc?.monitor?.pendingLines.length ?? 0) > 0 &&
          Boolean(proc?.monitor?.incompleteLineBuffer)
        );
      }, MONITOR_WAIT);
      expect(proc?.monitor?.pendingLines ?? []).toEqual(["ERR foo"]);
      expect(proc?.monitor?.incompleteLineBuffer).toContain("partial");
      // matchedThroughOffset ends at the matched line; the raw scan cursor sits past it.
      expect(proc?.monitor?.matchedThroughOffset ?? 0).toBeLessThan(
        proc?.monitor?.lastReadOffset ?? 0
      );

      // Agent reads inline: gets "ERR foo", buffers "partial".
      const output = await manager.getOutput(result.processId, undefined, false, 1);
      expect(output.success).toBe(true);
      if (output.success) expect(output.output).toContain("ERR foo");

      // The agent has been shown through the matched line, so the deferred flush must drop.
      await manager.terminate(result.processId, { monitorDisposition: "discard" });
      expect(matchCount).toBe(0);

      manager.off("monitor:match", handler);
    });

    it("anchors matchedThroughOffset to the matched line, not later output in the same chunk", async () => {
      // A matched line followed by a non-matching complete line in one poll: matchedThroughOffset
      // must point at the end of the matched line (byte 8 of "ERR foo\n"), not the end of the whole
      // complete region (byte 16 of "...nomatch\n"). Otherwise an agent that read only the matched
      // line stays below the inflated offset and gets a redundant wake.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR foo\\nnomatch\\n'; sleep 5",
        {
          cwd: process.cwd(),
          displayName: "monitor-matched-line-anchor",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 10_000,
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      // Wait until both lines have been scanned (cursor at 16, no fragment buffered).
      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 60; attempt++) {
        proc = await manager.getProcess(result.processId);
        if (
          (proc?.monitor?.lastReadOffset ?? 0) >= 16 &&
          (proc?.monitor?.pendingLines.length ?? 0) > 0
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(proc?.monitor?.pendingLines ?? []).toEqual(["ERR foo"]);
      expect(proc?.monitor?.matchedThroughOffset).toBe(8);
      expect(proc?.monitor?.lastReadOffset).toBe(16);
    });

    it("still wakes on natural exit when a filtered read did not show the matched line", async () => {
      // A filtered task_await / bash_output read advances outputBytesRead past every complete line
      // but returns only lines matching its own filter. A pending monitor match for "ERR" must still
      // wake on natural exit: the error line was never shown to the agent.
      const eventPromise = waitForMonitorMatch(manager, 6_000);

      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'ERR boom\\nDONE\\n'; sleep 0.5",
        {
          cwd: process.cwd(),
          displayName: "monitor-filtered-read",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            cooldownMs: 10_000, // defer the flush so the filtered read happens first
          },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      // Wait until the monitor has matched "ERR boom" (flush deferred by the cooldown).
      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 60; attempt++) {
        proc = await manager.getProcess(result.processId);
        if ((proc?.monitor?.pendingLines.length ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(proc?.monitor?.pendingLines ?? []).toEqual(["ERR boom"]);

      // Agent reads with a filter that excludes the error line: it sees only "DONE". printf writes
      // the two lines separately (bash line-buffers stdout), and a filtered read that consumed only
      // "ERR boom" returns an empty page, so read again until "DONE" arrives (#7256).
      let filteredOutput = "";
      while (!filteredOutput.includes("DONE")) {
        const filtered = await manager.getOutput(result.processId, "DONE", false, 1);
        expect(filtered.success).toBe(true);
        if (!filtered.success) return;
        filteredOutput += filtered.output;
      }
      expect(filteredOutput).not.toContain("ERR boom");
      // The filtered read must not have advanced the shown mark.
      proc = await manager.getProcess(result.processId);
      expect(proc?.shownThroughOffset ?? -1).toBe(0);

      // Natural exit flushes the deferred match because the error was never shown; it leads the
      // combined settlement payload and keeps its matched-output offset.
      const event = await eventPromise;
      expect(event.payload.lines[0]).toBe("ERR boom");
      expect(event.payload.matchedThroughOffset).toBeDefined();
      expect(event.payload.terminal?.status).toBe("exited");
    }, 15_000);

    it(
      "does not advance the shown frontier across lines a prior filtered read consumed",
      async () => {
        // Regression for the drain-time suppression edge case Codex flagged: outputBytesRead is a
        // shared cursor, so a filtered read that consumes a matched complete line (without ever
        // showing it) advances the cursor past that line while leaving shownThroughOffset behind. A
        // later unfiltered read with no new output must not let the frontier jump that gap -- else
        // getSettledShownThroughOffset would report the filtered-out line as shown and the drain gate
        // would supersede the only wake for output the agent never saw.
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'ERR boom\\nDONE\\n'; sleep 5",
          { cwd: process.cwd(), displayName: "frontier-gap-filtered" }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        // Filtered reads consume both complete lines (cursor advances to 14) but show only "DONE".
        // A read returns as soon as "DONE" arrives. Its budget only has to outlast a slow spawn:
        // 2 s was too short on a loaded CI runner, and the read came back empty.
        // bash line-buffers stdout, so printf writes the two lines separately. A filtered read
        // that lands between the writes returns as soon as it consumed "ERR boom", with an empty
        // page, so read again until "DONE" arrives (#7256).
        let filteredOutput = "";
        while (!filteredOutput.includes("DONE")) {
          const filtered = await manager.getOutput(result.processId, "DONE", false, 20);
          expect(filtered.success).toBe(true);
          if (!filtered.success) return;
          filteredOutput += filtered.output;
        }
        expect(filteredOutput).not.toContain("ERR boom");
        let proc = await manager.getProcess(result.processId);
        expect(proc?.outputBytesRead ?? 0).toBeGreaterThanOrEqual(14);
        expect(proc?.shownThroughOffset ?? -1).toBe(0);

        // Unfiltered read finds no new output; the contiguity guard must keep the frontier pinned.
        const unfiltered = await manager.getOutput(result.processId, undefined, false, 1);
        expect(unfiltered.success).toBe(true);
        proc = await manager.getProcess(result.processId);
        expect(proc?.shownThroughOffset ?? -1).toBe(0);
        // The delivery gate therefore still treats the filtered-out ERR line as unshown.
        expect(await manager.getSettledShownThroughOffset(result.processId)).toBe(0);

        await manager.terminate(result.processId, { monitorDisposition: "discard" });
      },
      { timeout: 30_000 }
    );

    it("strips ANSI before matching and emitting matched lines", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf '\\033[31mFAILED\\033[0m\\n'",
        {
          cwd: process.cwd(),
          displayName: "monitor-ansi",
          monitor: {
            filter: "^FAILED$",
            pattern: /^FAILED$/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );

      expect(result.success).toBe(true);
      const event = await eventPromise;
      expect(event.payload.lines[0]).toBe("FAILED");
    });

    // bun's startup alone can pass the 2 s default match wait and the 5 s test timeout on a
    // busy host.
    it("matches long complete lines when the token appears after the prompt cap", async () => {
      const eventPromise = waitForMonitorMatch(manager, 20_000);
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `bun -e "process.stdout.write('A'.repeat(16384) + ' FAILED tail\\n')"`,
        {
          cwd: process.cwd(),
          displayName: "monitor-long-line-suffix",
          monitor: {
            filter: "FAILED tail",
            pattern: /FAILED tail/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );

      expect(result.success).toBe(true);
      const event = await eventPromise;
      expect(event.payload.lines[0]).toContain("FAILED tail");
      expect(event.payload.lines[0]).toContain("truncated");
    }, 30_000);

    it("bounds incomplete monitor lines while a process keeps running", async () => {
      const longByteCount = 1_100_000;
      // The process outlives the polling below (afterEach stops it): its exit flushes the
      // incomplete line, so a poll that came after it would read an empty buffer.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `bun -e "process.stdout.write('A'.repeat(${longByteCount})); setTimeout(() => {}, 60000)"`,
        {
          cwd: process.cwd(),
          displayName: "monitor-incomplete-bound",
          monitor: {
            filter: "NEVER_MATCHES",
            pattern: /NEVER_MATCHES/,
            exclude: false,
            cooldownMs: 0,
          },
        }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // bun's startup and the monitor's first read both stretch under host load: wait on a
      // deadline, not on a fixed number of polls.
      const deadline = Date.now() + 20_000;
      let incompleteLineBytes = 0;
      while (incompleteLineBytes === 0 && Date.now() < deadline) {
        const proc = await manager.getProcess(result.processId);
        incompleteLineBytes = Buffer.byteLength(proc?.monitor?.incompleteLineBuffer ?? "", "utf8");
        if (incompleteLineBytes === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(incompleteLineBytes).toBeGreaterThan(0);
      expect(incompleteLineBytes).toBeLessThanOrEqual(1_000_000);
    }, 30_000);

    it("retains matched lines until the reconciler acknowledges their offset", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'READY\n'; sleep 30", {
        cwd: process.cwd(),
        displayName: "retained-monitor-match",
        monitor: { filter: "READY", pattern: /READY/, exclude: false, cooldownMs: 0 },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      await eventPromise;

      const before = manager.pullMonitorWakeSignals(testWorkspaceId);
      const snapshot = before.find((candidate) => candidate.processId === result.processId);
      expect(snapshot?.match?.throughOffset).toBeGreaterThan(0);

      manager.acknowledgeMonitorWake(
        result.processId,
        Date.parse(snapshot?.createdAt ?? ""),
        snapshot?.match?.throughOffset
      );
      const after = manager.pullMonitorWakeSignals(testWorkspaceId);
      expect(
        after.find((candidate) => candidate.processId === result.processId)?.match
      ).toBeUndefined();
      await manager.terminate(result.processId, { monitorDisposition: "discard" });
    });

    it("cancellation after max-events retirement clears retained wake state", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'READY\n'; sleep 30", {
        cwd: process.cwd(),
        displayName: "retired-then-canceled",
        monitor: {
          filter: "READY",
          pattern: /READY/,
          exclude: false,
          cooldownMs: 0,
          maxEvents: 1,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      await eventPromise;
      expect(
        manager
          .pullMonitorWakeSignals(testWorkspaceId)
          .find((snapshot) => snapshot.processId === result.processId)?.match?.throughOffset
      ).toBeGreaterThan(0);

      await manager.terminate(result.processId, { monitorDisposition: "discard" });

      expect(
        manager
          .pullMonitorWakeSignals(testWorkspaceId)
          .find((snapshot) => snapshot.processId === result.processId)?.match
      ).toBeUndefined();
    });

    it("acknowledging one flush preserves only later retained batches", async () => {
      const events: MonitorMatchPayload[] = [];
      manager.on("monitor:match", (_workspaceId, payload) => events.push(payload));
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "printf 'BATCH_A\n'; sleep 0.5; printf 'BATCH_B\n'; sleep 30",
        {
          cwd: process.cwd(),
          displayName: "retained-monitor-batches",
          monitor: { filter: "BATCH_", pattern: /BATCH_/, exclude: false, cooldownMs: 0 },
        }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;
      for (let attempt = 0; attempt < 80 && events.length < 1; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const first = manager
        .pullMonitorWakeSignals(testWorkspaceId)
        .find((snapshot) => snapshot.processId === result.processId);
      const firstThrough = first?.match?.throughOffset;
      expect(firstThrough).toBeGreaterThan(0);
      for (let attempt = 0; attempt < 80 && events.length < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      manager.acknowledgeMonitorWake(
        result.processId,
        Date.parse(first?.createdAt ?? ""),
        first?.match?.throughOffset
      );

      const remaining = manager
        .pullMonitorWakeSignals(testWorkspaceId)
        .find((snapshot) => snapshot.processId === result.processId);
      expect(remaining?.match?.throughOffset).toBeGreaterThan(firstThrough ?? Infinity);
      await manager.terminate(result.processId, { monitorDisposition: "discard" });
    });

    describe("settlement wakes", () => {
      it("wakes with a terminal payload when the process exits without any match, before monitor:stopped", async () => {
        // Incident regression (workspace 31d3dfd254): a watcher script exits printing a failure
        // line that never matches the filter -> previously the monitor retired silently and the
        // idle owner was never woken.
        const order: string[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        const matchEvents: MonitorMatchPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => {
          order.push("match");
          matchEvents.push(payload);
        });
        manager.on("monitor:stopped", (_workspaceId, payload) => {
          order.push("stopped");
          stoppedEvents.push(payload);
        });

        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'Unresolved review comments found\\n'; exit 1",
          {
            cwd: process.cwd(),
            displayName: "settle-no-match",
            monitor: {
              filter: "All checks passed",
              pattern: /All checks passed/,
              exclude: false,
              cooldownMs: 0,
            },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        expect(matchEvents).toHaveLength(1);
        const payload = matchEvents[0];
        expect(payload.terminal).toEqual({ status: "exited", exitCode: 1 });
        // Terminal-only settlement: no undelivered matched output, so no offset signal that
        // could ever falsely suppress the wake (EOF == shown offset for unread output is fine).
        expect(payload.matchedThroughOffset).toBeUndefined();
        expect(payload.lines).toEqual([]);
        const wakeSignal = manager
          .pullMonitorWakeSignals(testWorkspaceId)
          .find((snapshot) => snapshot.processId === result.processId);
        expect(wakeSignal?.match).toBeUndefined();
        expect(wakeSignal?.terminal).toMatchObject({
          status: "exited",
          exitCode: 1,
          wakeOnExit: true,
        });
        // Durability ordering: the wake emit precedes registry deletion.
        expect(order).toEqual(["match", "stopped"]);
        expect(stoppedEvents[0]).toMatchObject({
          processId: result.processId,
          reason: "completed",
          terminal: { status: "exited", exitCode: 1, wakeOnExit: true },
        });
      });

      it("wakes for a zero-output process (never suppressed by the offset gate)", async () => {
        const eventPromise = waitForMonitorMatch(manager, 6_000);
        const result = await manager.spawn(runtime, testWorkspaceId, "exit 3", {
          cwd: process.cwd(),
          displayName: "settle-zero-output",
          monitor: { filter: "READY", pattern: /READY/, exclude: false, cooldownMs: 0 },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        const event = await eventPromise;
        expect(event.payload.terminal).toEqual({ status: "exited", exitCode: 3 });
        expect(event.payload.matchedThroughOffset).toBeUndefined();
        expect(event.payload.lines).toEqual([]);
      });

      it("timeout auto-termination settles with a deterministic killed payload", async () => {
        const eventPromise = waitForMonitorMatch(manager);
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "settle-timeout-kill",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
          timeoutSecs: 1,
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        const event = await eventPromise;
        expect(event.payload.terminal?.status).toBe("killed");
        expect(event.payload.lines).toEqual([]);
      });

      it("emits ONE coalesced payload for pending matched lines plus exit", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));

        // The 10s cooldown guarantees the match is still pending when the exit is observed.
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'ERR boom\\n'; sleep 0.5; exit 2",
          {
            cwd: process.cwd(),
            displayName: "settle-coalesced",
            monitor: { filter: "ERR", pattern: /ERR/, exclude: false, cooldownMs: 10_000 },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && matchEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        // Give a possible (buggy) second emit time to surface before asserting exactly one.
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(matchEvents).toHaveLength(1);
        const payload = matchEvents[0];
        expect(payload.lines[0]).toBe("ERR boom");
        expect(payload.matchedThroughOffset).toBeDefined();
        expect(payload.terminal).toEqual({ status: "exited", exitCode: 2 });
        expect(payload.lines).toEqual(["ERR boom"]);
        const wakeSignal = manager
          .pullMonitorWakeSignals(testWorkspaceId)
          .find((snapshot) => snapshot.processId === result.processId);
        expect(wakeSignal?.match?.throughOffset).toBe(payload.matchedThroughOffset);
      });

      it("emits no settlement wake on discard-mode termination (task_stop)", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "settle-canceled",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        await manager.terminate(result.processId, { monitorDisposition: "discard" });
        await new Promise((resolve) => setTimeout(resolve, 400));

        expect(matchEvents).toHaveLength(0);
        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0]).toMatchObject({ processId: result.processId, reason: "canceled" });
      });

      it("wake_on_exit=false suppresses the terminal wake entirely on a no-match exit", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "printf 'nope\\n'; exit 1", {
          cwd: process.cwd(),
          displayName: "settle-opt-out",
          monitor: {
            filter: "NEVER",
            pattern: /NEVER/,
            exclude: false,
            cooldownMs: 0,
            wakeOnExit: false,
          },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0]).toMatchObject({
          processId: result.processId,
          reason: "completed",
          terminal: { status: "exited", exitCode: 1, wakeOnExit: false },
        });
        expect(matchEvents).toHaveLength(0);
      });

      it("wake_on_exit=false still flushes pending matched lines without terminal metadata", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'ERR boom\\n'; sleep 0.5",
          {
            cwd: process.cwd(),
            displayName: "settle-opt-out-flush",
            monitor: {
              filter: "ERR",
              pattern: /ERR/,
              exclude: false,
              cooldownMs: 10_000,
              wakeOnExit: false,
            },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && matchEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        expect(matchEvents).toHaveLength(1);
        expect(matchEvents[0].lines).toEqual(["ERR boom"]);
        expect(matchEvents[0].terminal).toBeUndefined();
        expect(matchEvents[0].matchedThroughOffset).toBeDefined();
        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0].terminal?.matchedThroughOffset).toBe(
          matchEvents[0].matchedThroughOffset
        );
      });

      it("does not settle after maxEvents retirement", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        // Match + retire while the process is still running, then let it exit.
        const result = await manager.spawn(runtime, testWorkspaceId, "echo ERR1; sleep 1; exit 7", {
          cwd: process.cwd(),
          displayName: "settle-max-events",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            maxEvents: 1,
            cooldownMs: 0,
          },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        // Wait until the process has exited (well past the maxEvents retirement).
        let proc = await manager.getProcess(result.processId);
        for (let attempt = 0; attempt < 80; attempt++) {
          proc = await manager.getProcess(result.processId);
          if (proc?.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(matchEvents).toHaveLength(1);
        expect(matchEvents[0].terminal).toBeUndefined();
        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0]).toMatchObject({
          processId: result.processId,
          reason: "completed",
        });
      });

      it("maxEvents reached inside the settlement scan still yields one combined payload", async () => {
        // The matching line is unterminated, so it can only match during the settlement scan
        // (includeIncompleteLine) — maxEvents retirement must not fire there and split the wake.
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "printf 'ERR final'", {
          cwd: process.cwd(),
          displayName: "settle-max-events-scan",
          monitor: {
            filter: "ERR",
            pattern: /ERR/,
            exclude: false,
            maxEvents: 1,
            cooldownMs: 0,
          },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && stoppedEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        expect(matchEvents).toHaveLength(1);
        expect(matchEvents[0].lines[0]).toBe("ERR final");
        // The matched line appears once in the settlement payload's lines.
        expect(matchEvents[0].lines.filter((line) => line === "ERR final")).toHaveLength(1);
        expect(matchEvents[0].terminal).toEqual({ status: "exited", exitCode: 0 });
        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0]).toMatchObject({
          processId: result.processId,
          reason: "completed",
          terminal: { status: "exited", exitCode: 0, wakeOnExit: true },
        });
      });

      it("honors max_events while accumulating settlement matches", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));

        // Three matching lines then immediate exit. Whether they process in the settlement scan
        // (exit observed before the poll) or a pre-exit poll wins the race, the max_events cap
        // must hold: at most one matched line ever persists and totalMatches never exceeds 1.
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'ERR one\\nERR two\\nERR three'",
          {
            cwd: process.cwd(),
            displayName: "settle-max-events-cap",
            monitor: {
              filter: "ERR",
              pattern: /ERR/,
              exclude: false,
              maxEvents: 1,
              cooldownMs: 5_000,
            },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        for (let attempt = 0; attempt < 80 && matchEvents.length === 0; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 300));

        const matchedLines = matchEvents.flatMap((event) =>
          event.lines.filter((line) => line.startsWith("ERR"))
        );
        expect(matchedLines).toEqual(["ERR one"]);
        expect(Math.max(...matchEvents.map((event) => event.totalMatches))).toBe(1);
      });

      it("abandons a claimed settlement when shutdown begins mid-flight", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        // The script waits for a gate file so the scan-read spy below is installed before the
        // monitor can settle. A script that exits at once can settle first (a busy host is enough),
        // and then the test waits for a scan read that already happened.
        const gate = path.join(bgOutputDir, "settle-gate");
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          `while [ ! -e ${shellQuote(gate)} ]; do sleep 0.02; done; printf 'bye\\n'`,
          {
            cwd: process.cwd(),
            displayName: "settle-shutdown-midflight",
            monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        const proc = await manager.getProcess(result.processId);
        expect(proc).not.toBeNull();
        if (proc == null) return;

        // Hold the settlement helper inside its final scan read so beginShutdown deterministically
        // lands after the claim (claimMonitorSettlement's own shutdown guard is already past).
        let releaseScan!: () => void;
        const scanGate = new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        let scanStarted!: () => void;
        const scanStartedPromise = new Promise<void>((resolve) => {
          scanStarted = resolve;
        });
        let held = false;
        const realReadOutput = proc.handle.readOutput.bind(proc.handle);
        spyOn(proc.handle, "readOutput").mockImplementation(async (offset: number) => {
          // Only the settlement scan reads under the settled latch; hold that one read.
          if (proc.monitor?.settled && !held) {
            held = true;
            scanStarted();
            await scanGate;
          }
          return realReadOutput(offset);
        });

        await fs.writeFile(gate, "");
        await scanStartedPromise;
        manager.beginShutdown();
        releaseScan();
        await new Promise((resolve) => setTimeout(resolve, 300));

        // No settlement wake may be persisted or queued during ServiceContainer.dispose, and no
        // monitor:stopped may erase the registry record the restart monitor-lost notice needs.
        expect(matchEvents).toHaveLength(0);
        expect(stoppedEvents).toHaveLength(0);
      });

      it("abandons pending matches when shutdown lands during a failed settlement scan (wake_on_exit=false)", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          "printf 'ERR pending\\n'; sleep 0.5",
          {
            cwd: process.cwd(),
            displayName: "settle-shutdown-scan-failure",
            monitor: {
              filter: "ERR",
              pattern: /ERR/,
              exclude: false,
              cooldownMs: 60_000,
              wakeOnExit: false,
            },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        const proc = await manager.getProcess(result.processId);
        expect(proc).not.toBeNull();
        if (proc == null) return;

        // Wait until the match is pending (unflushed under the long cooldown).
        for (let attempt = 0; attempt < 80; attempt++) {
          if ((proc.monitor?.pendingLines.length ?? 0) > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(proc.monitor?.pendingLines).toEqual(["ERR pending"]);

        // Fail the settlement scan read (only reads under the settled latch) while holding it
        // open so beginShutdown deterministically lands mid-scan. This is the only guard between
        // the failed scan and the legacy pending-match emit.
        let releaseScan!: () => void;
        const scanGate = new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        let scanStarted!: () => void;
        const scanStartedPromise = new Promise<void>((resolve) => {
          scanStarted = resolve;
        });
        const realReadOutput = proc.handle.readOutput.bind(proc.handle);
        spyOn(proc.handle, "readOutput").mockImplementation(async (offset: number) => {
          if (proc.monitor?.settled) {
            scanStarted();
            await scanGate;
            throw new Error("scan read failed");
          }
          return realReadOutput(offset);
        });

        await scanStartedPromise;
        manager.beginShutdown();
        releaseScan();
        await new Promise((resolve) => setTimeout(resolve, 300));

        // The pending match must not be emitted during dispose; the armed registry record
        // survives for the restart monitor-lost notice instead.
        expect(matchEvents).toHaveLength(0);
        expect(stoppedEvents).toHaveLength(0);
      });

      it("cancellation during the claimed settlement window wins (no terminal wake, one canceled stop)", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        // The script waits for a gate file so the scan-read spy below is installed before the
        // monitor can settle. A script that exits at once can settle first (a busy host is enough),
        // and then the test waits for a scan read that already happened.
        const gate = path.join(bgOutputDir, "settle-gate");
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          `while [ ! -e ${shellQuote(gate)} ]; do sleep 0.02; done; printf 'out\\n'`,
          {
            cwd: process.cwd(),
            displayName: "settle-cancel-race",
            monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
          }
        );
        expect(result.success).toBe(true);
        if (!result.success) return;

        const proc = await manager.getProcess(result.processId);
        expect(proc).not.toBeNull();
        if (proc == null) return;

        // Hold the settlement helper inside its final scan read so the cancel deterministically
        // lands in the claimed window.
        let releaseScan!: () => void;
        const scanGate = new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        let scanStarted!: () => void;
        const scanStartedPromise = new Promise<void>((resolve) => {
          scanStarted = resolve;
        });
        let held = false;
        const realReadOutput = proc.handle.readOutput.bind(proc.handle);
        spyOn(proc.handle, "readOutput").mockImplementation(async (offset: number) => {
          // Only the settlement scan reads under the settled latch; hold that one read.
          if (proc.monitor?.settled && !held) {
            held = true;
            scanStarted();
            await scanGate;
          }
          return realReadOutput(offset);
        });

        await fs.writeFile(gate, "");
        await scanStartedPromise;
        // Explicit cancel (task_stop path) while the settlement helper awaits the scan read.
        await manager.terminate(result.processId, { monitorDisposition: "discard" });
        releaseScan();
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(matchEvents).toHaveLength(0);
        expect(stoppedEvents).toHaveLength(1);
        expect(stoppedEvents[0]).toMatchObject({ processId: result.processId, reason: "canceled" });
      });

      // It polls for up to 4 s before its final 300 ms wait, so it has its own timeout.
      it("emits no settlement wakes during shutdown", async () => {
        const matchEvents: MonitorMatchPayload[] = [];
        const stoppedEvents: MonitorStoppedPayload[] = [];
        manager.on("monitor:match", (_workspaceId, payload) => matchEvents.push(payload));
        manager.on("monitor:stopped", (_workspaceId, payload) => stoppedEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "printf 'bye\\n'; exit 1", {
          cwd: process.cwd(),
          displayName: "settle-shutdown",
          monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 },
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        manager.beginShutdown();

        let proc = await manager.getProcess(result.processId);
        for (let attempt = 0; attempt < 80; attempt++) {
          proc = await manager.getProcess(result.processId);
          if (proc?.status !== "running" && proc?.monitor?.stopped) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 300));

        // No terminal wake and no monitor:stopped: the registry record must survive shutdown so
        // the next startup delivers the monitor-lost notice instead.
        expect(matchEvents).toHaveLength(0);
        expect(stoppedEvents).toHaveLength(0);
      }, 15_000);

      it("marks terminalStatusShown on a filtered post-exit read without advancing the offset", async () => {
        const shownEvents: OutputShownPayload[] = [];
        manager.on("output:shown", (_workspaceId, payload) => shownEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "printf 'data\\n'", {
          cwd: process.cwd(),
          displayName: "terminal-shown-filtered",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        // Wait for exit, then read with a filter that matches nothing.
        let proc = await manager.getProcess(result.processId);
        for (let attempt = 0; attempt < 80; attempt++) {
          proc = await manager.getProcess(result.processId);
          if (proc?.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const output = await manager.getOutput(result.processId, "NOMATCH", false, 1);
        expect(output.success).toBe(true);
        if (output.success) {
          expect(output.status).toBe("exited");
          expect(output.output).toBe("");
        }

        expect(shownEvents).toHaveLength(1);
        // Filtered reads never advance the shown offset, yet the terminal status was reported.
        expect(shownEvents[0].shownThroughOffset).toBe(0);
        expect(shownEvents[0].terminalStatusShown).toBe(true);
      });

      it("a cross-workspace consumer read leaves the owner's wake suppression state untouched", async () => {
        const shownEvents: OutputShownPayload[] = [];
        manager.on("output:shown", (_workspaceId, payload) => shownEvents.push(payload));

        const result = await manager.spawn(runtime, testWorkspaceId, "printf 'data\\n'", {
          cwd: process.cwd(),
          displayName: "terminal-shown-ancestor",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;

        let proc = await manager.getProcess(result.processId);
        for (let attempt = 0; attempt < 80; attempt++) {
          proc = await manager.getProcess(result.processId);
          if (proc?.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        // task_await lets an ancestor workspace await a descendant agent's bash task. That report
        // goes to the ancestor, not the owning agent, so it must not mark the terminal status or
        // shown frontier (either would suppress the owner's wake while its agent stays idle).
        const ancestorRead = await manager.getOutput(
          result.processId,
          undefined,
          false,
          1,
          undefined,
          "ancestor-workspace",
          "task_await"
        );
        expect(ancestorRead.success).toBe(true);
        if (ancestorRead.success) expect(ancestorRead.status).toBe("exited");
        expect(proc?.terminalStatusShownToAgent).toBe(false);
        expect(proc?.shownThroughOffset).toBe(0);
        expect(shownEvents).toHaveLength(0);

        // The owner's own read still marks the terminal status shown and emits the retraction.
        const ownerRead = await manager.getOutput(
          result.processId,
          undefined,
          false,
          1,
          undefined,
          testWorkspaceId,
          "task_await"
        );
        expect(ownerRead.success).toBe(true);
        expect(proc?.terminalStatusShownToAgent).toBe(true);
        expect(shownEvents).toHaveLength(1);
        expect(shownEvents[0].terminalStatusShown).toBe(true);
      });
    });
  });

  // A bash-only call in the background wakes its owner once, when the process exits on its own
  // with a code. The manager's side of that promise is the settlement it records: `wakeOnExit`
  // on the snapshot the wake reconciler reads says whether a wake is owed.
  describe("exit wakes", () => {
    function stoppedEvent(processId: string): Promise<MonitorStoppedPayload> {
      return new Promise((resolve) => {
        const handler = (_workspaceId: string, payload: MonitorStoppedPayload) => {
          if (payload.processId !== processId) return;
          manager.off("monitor:stopped", handler);
          resolve(payload);
        };
        manager.on("monitor:stopped", handler);
      });
    }

    function wakeSnapshot(processId: string) {
      return manager
        .pullMonitorWakeSignals(testWorkspaceId)
        .find((snapshot) => snapshot.processId === processId);
    }

    function recordEvents() {
      const armed: MonitorArmedPayload[] = [];
      const matches: MonitorMatchPayload[] = [];
      manager.on("monitor:armed", (_workspaceId, payload) => armed.push(payload));
      manager.on("monitor:match", (_workspaceId, payload) => matches.push(payload));
      return { armed, matches };
    }

    /** A command started in the foreground and moved to the background, as bash.ts does. */
    async function migrate(script: string, processId: string) {
      const stream = await runtime.exec(script, { cwd: process.cwd(), timeout: 60 });
      const migrated = await migrateToBackground(
        stream,
        { cwd: process.cwd(), workspaceId: testWorkspaceId, processId, script, existingOutput: [] },
        bgOutputDir
      );
      assert(migrated.success, "migration failed");
      const stopped = stoppedEvent(processId);
      await manager.registerMigratedProcess(
        migrated.handle,
        processId,
        testWorkspaceId,
        script,
        migrated.outputDir,
        processId,
        { exitWake: true }
      );
      const pid = migrated.handle.localProcess?.pid;
      assert(pid != null, "a local exec records its pid");
      return { handle: migrated.handle, outputDir: migrated.outputDir, pid, stopped };
    }

    // A sub-agent's report waits while one of these runs (TaskService.holdForOwnProcesses): a
    // listed process must be one whose exit still wakes its owner. Six spawns: on a busy host
    // (load average 25) a full run took 34 s, and a test past its limit has afterEach end its
    // processes while it still reads them.
    it("lists a process as a running exit wake only while its exit can still wake its owner", async () => {
      // Long enough to outlast a slow run on a busy host: afterEach's cleanup ends them.
      const running = await manager.spawn(runtime, testWorkspaceId, "sleep 300", {
        cwd: process.cwd(),
        displayName: "exit-wake-listed",
        exitWake: true,
      });
      const canceled = await manager.spawn(runtime, testWorkspaceId, "sleep 300", {
        cwd: process.cwd(),
        displayName: "exit-wake-canceled",
        exitWake: true,
      });
      const exited = await manager.spawn(runtime, testWorkspaceId, "exit 0", {
        cwd: process.cwd(),
        displayName: "exit-wake-exited",
        exitWake: true,
      });
      const flat = await manager.spawn(runtime, testWorkspaceId, "sleep 300", {
        cwd: process.cwd(),
        displayName: "no-exit-wake",
      });
      const elsewhere = await manager.spawn(runtime, testWorkspaceId2, "sleep 300", {
        cwd: process.cwd(),
        displayName: "exit-wake-other-workspace",
        exitWake: true,
      });
      // A SIGKILL of the whole group also kills the wrapper that records the exit.
      const groupKilled = await manager.spawn(runtime, testWorkspaceId, "sleep 300", {
        cwd: process.cwd(),
        displayName: "exit-wake-group-killed",
        exitWake: true,
      });
      assert(
        running.success &&
          canceled.success &&
          exited.success &&
          flat.success &&
          elsewhere.success &&
          groupKilled.success,
        "spawn failed"
      );
      process.kill(-groupKilled.pid, "SIGKILL");
      await waitForCondition(() => {
        try {
          process.kill(-groupKilled.pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      await stoppedEvent(exited.processId);
      const canceledSnapshot = wakeSnapshot(canceled.processId);
      assert(canceledSnapshot != null, "the exit wake is armed");
      manager.cancelExitWake(canceled.processId, canceledSnapshot.createdAt);

      const listed = manager.listRunningExitWakeProcesses(testWorkspaceId);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        processId: running.processId,
        pid: running.pid,
        logPath: `${running.outputDir}/output.log`,
      });
    }, 90_000);

    // Between a process's exit and its settlement, whether its exit wakes, and with which code, is
    // not recorded yet: a report decided then would go out without the result or a note of it.
    it("lists a process that exited until its exit wake settles", async () => {
      // The listing at each change Xum emits while the process reads exited, the first as it
      // records the exit, before the settlement it then starts.
      const listedOnceExited: string[][] = [];
      let processId: string | undefined;
      const onChange = (workspaceId: string) => {
        if (workspaceId !== testWorkspaceId || processId == null) return;
        if (manager.peekProcess(processId)?.status !== "exited") return;
        listedOnceExited.push(
          manager.listRunningExitWakeProcesses(testWorkspaceId).map((listed) => listed.processId)
        );
      };
      manager.on("change", onChange);
      try {
        const exiting = await manager.spawn(runtime, testWorkspaceId, "sleep 0.3; exit 0", {
          cwd: process.cwd(),
          displayName: "exit-wake-settling",
          exitWake: true,
        });
        assert(exiting.success, "spawn failed");
        processId = exiting.processId;
        await stoppedEvent(exiting.processId);

        expect(listedOnceExited[0]).toEqual([exiting.processId]);
        expect(manager.listRunningExitWakeProcesses(testWorkspaceId)).toEqual([]);
      } finally {
        manager.off("change", onChange);
      }
    });

    // The wrapper writes exit_code, exits, and its group drains; Xum records the exit at the tail
    // loop's next poll. In between, the drained group is no SIGKILL: the record holds the exit.
    it("lists a job whose group drained after its exit was written, until Xum records the exit", async () => {
      // Timers wait until released: after its first poll, the tail loop reads nothing more.
      let holdTimers = true;
      const heldTimers: Array<() => void> = [];
      const clock: HostClock = {
        nowMs: () => nodeClock.nowMs(),
        setTimer: (fn, ms, options) => {
          if (!holdTimers) return nodeClock.setTimer(fn, ms, options);
          heldTimers.push(fn);
          return () => undefined;
        },
      };
      manager = new BackgroundProcessManager(bgOutputDir, clock);
      const job = await manager.spawn(runtime, testWorkspaceId, "sleep 0.3; exit 3", {
        cwd: process.cwd(),
        displayName: "exit-wake-unread",
        exitWake: true,
        waitForProcessGroup: true,
      });
      assert(job.success, "spawn failed");
      await waitForCondition(
        () => {
          try {
            process.kill(-job.pid, 0);
            return false;
          } catch {
            return fsSync.existsSync(path.join(job.outputDir, BG_EXIT_CODE_FILENAME));
          }
        },
        { timeoutMs: 10_000 }
      );
      expect(manager.peekProcess(job.processId)?.status).toBe("running");
      expect(
        manager.listRunningExitWakeProcesses(testWorkspaceId).map((listed) => listed.processId)
      ).toEqual([job.processId]);

      const stopped = stoppedEvent(job.processId);
      holdTimers = false;
      for (const fire of heldTimers.splice(0)) fire();
      await stopped;
      expect(manager.peekProcess(job.processId)?.exitCode).toBe(3);
      expect(manager.listRunningExitWakeProcesses(testWorkspaceId)).toEqual([]);
    });

    // On SSH or in a devcontainer the PID is the runtime's, not the host's: no host process group
    // says whether that job still runs.
    it("lists a running job of a runtime whose PIDs are not the host's, whatever the host's groups read", async () => {
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));
      const job = await manager.spawn(remote, testWorkspaceId, "sleep 300", {
        cwd: process.cwd(),
        displayName: "exit-wake-remote",
        exitWake: true,
      });
      assert(job.success, "spawn failed");
      // As if no host group had this number: the record still reads running.
      process.kill(-job.pid, "SIGKILL");
      await waitForCondition(() => {
        try {
          process.kill(-job.pid, 0);
          return false;
        } catch {
          return true;
        }
      });

      expect(
        manager.listRunningExitWakeProcesses(testWorkspaceId).map((listed) => listed.processId)
      ).toEqual([job.processId]);
    });

    // 200 and 255 (ssh's code for an ordinary failure) are above 128 but no signal ended them.
    it.each([0, 3, 200, 255])(
      "owes one wake for its own exit with code %i, naming its process group and log",
      async (code) => {
        const events = recordEvents();
        const result = await manager.spawn(
          runtime,
          testWorkspaceId,
          `printf 'exit wake output\\n'; exit ${code}`,
          { cwd: process.cwd(), displayName: `exit-wake-${code}`, exitWake: true }
        );
        assert(result.success, "spawn failed");
        const stopped = await stoppedEvent(result.processId);

        expect(stopped).toMatchObject({
          reason: "completed",
          terminal: { status: "exited", exitCode: code, wakeOnExit: true },
        });
        const snapshot = wakeSnapshot(result.processId);
        expect(snapshot?.terminal).toMatchObject({
          status: "exited",
          exitCode: code,
          wakeOnExit: true,
        });
        const logPath = `${result.outputDir}/output.log`;
        expect(snapshot?.exitWake).toEqual({ pid: result.pid, logPath });
        expect(await fs.readFile(logPath, "utf8")).toBe("exit wake output\n");
        // One settlement notice, carrying no output, and nothing for the persisted registry.
        expect(events.matches).toHaveLength(1);
        expect(events.matches[0]).toMatchObject({
          lines: [],
          terminal: { status: "exited", exitCode: code },
        });
        expect(events.armed).toEqual([]);
      }
    );

    it.each([
      ["an exit wake", false, { exitWake: true }],
      // Calibration: a filter monitor still wakes on any settlement, as before exit wakes.
      [
        "a filter monitor",
        true,
        { monitor: { filter: "NEVER", pattern: /NEVER/, exclude: false, cooldownMs: 0 } },
      ],
    ] as const)(
      "%s settles on a kill of its process group, owing a wake: %p",
      async (_kind, owed, options) => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "exit-wake-signal",
          ...options,
        });
        assert(result.success, "spawn failed");
        const stopped = stoppedEvent(result.processId);
        process.kill(-result.pid, "SIGTERM");

        expect((await stopped).terminal).toMatchObject({
          status: "exited",
          exitCode: 143,
          wakeOnExit: owed,
        });
      }
    );

    it.each([
      ["SIGINT", 130],
      ["SIGQUIT", 131],
    ] as const)("owes no wake for a %s to its process group", async (signal, code) => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo ready; sleep 30", {
        cwd: process.cwd(),
        displayName: `exit-wake-${signal}`,
        exitWake: true,
      });
      assert(result.success, "spawn failed");
      const stopped = stoppedEvent(result.processId);
      const logPath = `${result.outputDir}/output.log`;
      await waitForCondition(
        async () => (await fs.readFile(logPath, "utf8")).includes("ready"),
        MONITOR_WAIT
      );
      process.kill(-result.pid, signal);

      expect((await stopped).terminal).toMatchObject({
        status: "exited",
        exitCode: code,
        wakeOnExit: false,
      });
    });

    // A slow BASH_ENV makes every shell of the spawn slow to start: a kill as soon as spawn
    // returns must still find the wrapper's traps, and the script's shell is still starting.
    it("owes no wake for a kill of its process group as soon as spawn returns", async () => {
      const startup = path.join(os.tmpdir(), `slow-bash-env-${randomUUID()}.sh`);
      await fs.writeFile(startup, "sleep 0.5\n");
      try {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
          cwd: process.cwd(),
          displayName: "exit-wake-early-kill",
          env: { BASH_ENV: startup },
          exitWake: true,
        });
        assert(result.success, "spawn failed");
        const stopped = stoppedEvent(result.processId);
        process.kill(-result.pid, "SIGTERM");

        const settled = await Promise.race([
          stopped,
          new Promise<"unsettled">((resolve) => setTimeout(() => resolve("unsettled"), 5_000)),
        ]);
        assert(settled !== "unsettled", "the record never settled");
        expect(settled.terminal).toMatchObject({
          status: "exited",
          exitCode: 143,
          wakeOnExit: false,
        });
      } finally {
        await fs.rm(startup, { force: true });
      }
    });

    it("owes no wake when the script's own TERM trap exits 0 after a kill of its group", async () => {
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "trap 'exit 0' TERM; sleep 30 & echo ready; wait",
        { cwd: process.cwd(), displayName: "exit-wake-own-trap", exitWake: true }
      );
      assert(result.success, "spawn failed");
      const stopped = stoppedEvent(result.processId);
      const logPath = `${result.outputDir}/output.log`;
      // The kill must land after the script's trap is set, not during the wrapper's setup.
      await waitForCondition(
        async () => (await fs.readFile(logPath, "utf8")).includes("ready"),
        MONITOR_WAIT
      );
      process.kill(-result.pid, "SIGTERM");

      // The recorded code stays the script's own; only the wake is withheld.
      expect((await stopped).terminal).toMatchObject({
        status: "exited",
        exitCode: 0,
        wakeOnExit: false,
      });
    });

    it("owes no wake when Xum terminates the process", async () => {
      const timedOut = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
        cwd: process.cwd(),
        displayName: "exit-wake-timeout",
        exitWake: true,
        timeoutSecs: 1,
      });
      const stopped = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
        cwd: process.cwd(),
        displayName: "exit-wake-task-stop",
        exitWake: true,
      });
      assert(timedOut.success && stopped.success, "spawn failed");
      const timeoutSettled = stoppedEvent(timedOut.processId);
      const stopSettled = stoppedEvent(stopped.processId);
      await manager.terminate(stopped.processId, { monitorDisposition: "discard" });

      expect((await timeoutSettled).terminal).toMatchObject({
        status: "killed",
        wakeOnExit: false,
      });
      expect(await stopSettled).toMatchObject({ reason: "canceled" });
      expect(wakeSnapshot(stopped.processId)?.terminal).toBeUndefined();
    });

    it.each([
      ["exits with code 3", "exit 3", { status: "exited", exitCode: 3, wakeOnExit: true }],
      // A local exec reports a signal death as code 0; flat results keep reporting that.
      ["is killed by a signal", "sleep 30", { status: "exited", exitCode: 0, wakeOnExit: false }],
    ] as const)(
      "a process moved from the foreground owes a wake as a spawned one does when it %s",
      async (_case, script, terminal) => {
        const migrated = await migrate(script, "exit-wake-migrated");
        if (script === "sleep 30") process.kill(-migrated.pid, "SIGTERM");

        expect((await migrated.stopped).terminal).toMatchObject(terminal);
        expect(await migrated.handle.getExitCode()).toBe(terminal.exitCode);
        expect(wakeSnapshot("exit-wake-migrated")?.exitWake).toEqual({
          pid: migrated.pid,
          logPath: `${migrated.outputDir}/output.log`,
        });
      }
    );

    it("is not an armed monitor: it counts apart, and the process list leaves it out", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 30", {
        cwd: process.cwd(),
        displayName: "exit-wake-listing",
        exitWake: true,
      });
      assert(result.success, "spawn failed");
      const proc = await manager.getProcess(result.processId);
      assert(proc != null, "process is tracked");

      expect(manager.getActiveMonitorCount(testWorkspaceId)).toBe(0);
      expect(manager.getArmedExitWakeCount(testWorkspaceId)).toBe(1);
      expect(manager.getMonitorSnapshot(proc)).toBeUndefined();
      expect(wakeSnapshot(result.processId)?.retired).toBe(false);
    });

    it("a canceled exit wake never wakes, though the process keeps running and exits later", async () => {
      const gate = path.join(bgOutputDir, "exit-wake-gate");
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `while [ ! -f ${shellQuote(gate)} ]; do sleep 0.05; done; exit 0`,
        { cwd: process.cwd(), displayName: "exit-wake-canceled", exitWake: true }
      );
      assert(result.success, "spawn failed");
      const events = recordEvents();
      const createdAt = wakeSnapshot(result.processId)?.createdAt;
      assert(createdAt != null, "the exit wake is armed");
      // Another generation's Stop does not reach this one.
      manager.cancelExitWake(result.processId, "2000-01-01T00:00:00.000Z");
      expect(wakeSnapshot(result.processId)?.retired).toBe(false);

      const canceled = stoppedEvent(result.processId);
      manager.cancelExitWake(result.processId, createdAt);
      expect(await canceled).toMatchObject({ reason: "canceled" });
      expect((await manager.getProcess(result.processId))?.status).toBe("running");

      await fs.writeFile(gate, "");
      await waitForCondition(
        async () => (await manager.getProcess(result.processId))?.status === "exited",
        MONITOR_WAIT
      );
      // A wake left armed would settle now; a canceled one is already retired.
      await waitForCondition(() => wakeSnapshot(result.processId)?.retired === true, MONITOR_WAIT);
      expect(wakeSnapshot(result.processId)?.terminal).toBeUndefined();
      expect(events.matches).toEqual([]);
    });
  });

  it("emits output:shown when an unfiltered read advances the shown frontier", async () => {
    const shownEvents: Array<{ workspaceId: string; payload: OutputShownPayload }> = [];
    manager.on("output:shown", (workspaceId, payload) => {
      shownEvents.push({ workspaceId, payload });
    });

    const result = await manager.spawn(runtime, testWorkspaceId, "printf 'line\\n'", {
      cwd: process.cwd(),
      displayName: "shown-event",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;

    const proc = await manager.getProcess(result.processId);
    expect(proc).not.toBeNull();
    if (proc == null) return;

    const output = await manager.getOutput(result.processId, undefined, false, 1);
    expect(output.success).toBe(true);
    expect(shownEvents).toEqual([
      {
        workspaceId: testWorkspaceId,
        payload: {
          processId: result.processId,
          processStartTime: proc.startTime,
          shownThroughOffset: 5,
          // Whether the same read already reported the exit is timing-dependent (the exit
          // marker can land after the first content poll), so only the offset is exact here.
          terminalStatusShown: expect.any(Boolean) as unknown as boolean,
        },
      },
    ]);
  });

  describe("wake signal snapshots", () => {
    it("reads the delivery frontier without probing process transport", async () => {
      const processId = "non-probing-wake-frontier";
      const startTime = Date.now();
      const getExitCode = mock(() => Promise.reject(new Error("persistent transport failure")));
      const processRecord = {
        id: processId,
        workspaceId: testWorkspaceId,
        startTime,
        status: "running",
        shownThroughOffset: 0,
        terminalStatusShownToAgent: false,
        outputBytesRead: 0,
        incompleteLineBuffer: "",
        handle: { getExitCode } as unknown as BackgroundHandle,
      } as unknown as BackgroundProcess;
      const internal = manager as unknown as {
        processes: Map<string, BackgroundProcess>;
      };
      internal.processes.set(processId, processRecord);

      const state = await manager.getMonitorWakeDeliveryState(processId, startTime);

      expect(state).toMatchObject({ status: "settled", shownThroughOffset: 0 });
      expect(getExitCode).not.toHaveBeenCalled();
      internal.processes.delete(processId);
    });

    it("bounds scripts exposed through live wake snapshots", async () => {
      const script = "sleep 30\n#" + "x".repeat(10_000);
      const result = await manager.spawn(runtime, testWorkspaceId, script, {
        cwd: process.cwd(),
        displayName: "bounded-live-wake-script",
        monitor: { filter: "READY", pattern: /READY/, exclude: false, cooldownMs: 0 },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const snapshot = manager
        .pullMonitorWakeSignals(testWorkspaceId)
        .find((candidate) => candidate.processId === result.processId);

      expect(Buffer.byteLength(snapshot?.script ?? "", "utf8")).toBeLessThan(2_200);
      expect(snapshot?.script.endsWith("… [truncated]")).toBe(true);
      await manager.terminate(result.processId, { monitorDisposition: "discard" });
    });
  });

  describe("getSettledShownThroughOffset", () => {
    it("resolves to the advanced frontier only after an in-flight unfiltered read settles", async () => {
      // Delay output so the unfiltered read is observably in flight (long-polling) when we query the
      // frontier. getSettledShownThroughOffset must await that read and return the post-read offset,
      // never the stale pre-read 0 -- this is what lets the drain gate see a settled frontier.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "sleep 0.5; printf 'line\\n'; sleep 3",
        { cwd: process.cwd(), displayName: "settled-unfiltered" }
      );
      expect(result.success).toBe(true);
      if (!result.success) return;

      const readPromise = manager.getOutput(result.processId, undefined, false, 2);

      // Wait until the read is in flight (tracker set); the frontier has not advanced yet.
      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 200; attempt++) {
        proc = await manager.getProcess(result.processId);
        if (proc?.monitorWakeBlockingReadSettled) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(proc?.monitorWakeBlockingReadSettled).toBeDefined();
      expect(proc?.shownThroughOffset ?? -1).toBe(0);

      const settled = await manager.getSettledShownThroughOffset(result.processId);
      const read = await readPromise;
      expect(read.success).toBe(true);
      // "line\n" is 5 bytes; the settled frontier reflects the completed read, not the stale 0.
      expect(settled).toBe(5);
    });

    it("waits for an in-flight filtered task_await before reporting the frontier", async () => {
      // A monitor wake should not interrupt task_await on the same bash process. Even though a
      // filtered await cannot advance shownThroughOffset, the delivery gate must wait for that await
      // to settle; afterward it can deliver any matched lines that the filter did not show.
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 3", {
        cwd: process.cwd(),
        displayName: "settled-filtered-task-await",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const controller = new AbortController();
      const filteredRead = manager.getOutput(
        result.processId,
        "NOMATCH",
        false,
        10,
        controller.signal,
        testWorkspaceId,
        "task_await"
      );

      let proc = await manager.getProcess(result.processId);
      for (let attempt = 0; attempt < 200; attempt++) {
        proc = await manager.getProcess(result.processId);
        if ((proc?.getOutputCallCount ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(proc?.getOutputCallCount).toBe(1);

      const settledPromise = manager.getSettledShownThroughOffset(result.processId);
      const settledBeforeAwait = await Promise.race([
        settledPromise.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ]);
      expect(settledBeforeAwait).toBe(false);

      controller.abort();
      expect(await filteredRead).toMatchObject({ success: true, status: "interrupted" });
      expect(await settledPromise).toBe(0);
    });

    it("does not block on an in-flight filtered read", async () => {
      // A filtered read with no matching output long-polls, holding outputLock. Filtered reads never
      // advance shownThroughOffset, so the frontier query must return immediately rather than wait
      // out the read's timeout.
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 3", {
        cwd: process.cwd(),
        displayName: "settled-filtered",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const filteredRead = manager.getOutput(result.processId, "NOMATCH", false, 2);
      const start = Date.now();
      const settled = await manager.getSettledShownThroughOffset(result.processId);
      expect(Date.now() - start).toBeLessThan(500);
      expect(settled).toBe(0);

      await manager.terminate(result.processId, { monitorDisposition: "discard" });
      await filteredRead;
    });

    it("emits matchedThroughOffset on the monitor:match payload", async () => {
      const eventPromise = waitForMonitorMatch(manager);
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'FAILED\\n'", {
        cwd: process.cwd(),
        displayName: "monitor-payload-offset",
        monitor: { filter: "FAILED", pattern: /FAILED/, exclude: false, cooldownMs: 0 },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const event = await eventPromise;
      expect(event.payload.lines[0]).toBe("FAILED");
      // End of "FAILED\n" (6 chars + newline).
      expect(event.payload.matchedThroughOffset).toBe(7);
    });

    it("returns undefined when the live process started after the wake's origin (reused ID)", async () => {
      // Process IDs are display-name-derived and reclaimed after a restart, so a pending wake for a
      // dead instance could otherwise be answered with an unrelated newer process's frontier. The
      // caller passes the wake record's createdAt: the originating instance necessarily started
      // before its first match created the record, so a live process whose startTime is *after*
      // createdAt reused the ID and the query returns undefined -- the drain then fails open.
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'x\\n'; sleep 3", {
        cwd: process.cwd(),
        displayName: "reused-id",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const proc = await manager.getProcess(result.processId);
      const liveStartTime = proc?.startTime ?? 0;
      expect(liveStartTime).toBeGreaterThan(0);

      // Origin created at/after this instance started -> the real frontier (0 here, nothing read).
      expect(await manager.getSettledShownThroughOffset(result.processId, liveStartTime)).toBe(0);
      expect(
        await manager.getSettledShownThroughOffset(result.processId, liveStartTime + 1000)
      ).toBe(0);
      // Origin predates this instance -> a reused ID from a newer process, so undefined and the
      // prior instance's wake is never wrongly superseded.
      expect(
        await manager.getSettledShownThroughOffset(result.processId, liveStartTime - 1)
      ).toBeUndefined();
      // A malformed persisted marker parses to NaN: it must degrade to the same fail-open
      // undefined rather than silently disable the generation check (startTime > NaN is false,
      // which would let an unrelated instance's frontier answer for the dead generation).
      expect(
        await manager.getSettledShownThroughOffset(result.processId, Number.NaN)
      ).toBeUndefined();
      // No origin bound -> unconditional frontier, preserving the legacy-record fail path.
      expect(await manager.getSettledShownThroughOffset(result.processId)).toBe(0);

      await manager.terminate(result.processId, { monitorDisposition: "discard" });
    });
  });

  describe("getProcess", () => {
    it("should return process by ID", async () => {
      const spawnResult = await manager.spawn(runtime, testWorkspaceId, "sleep 1", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (spawnResult.success) {
        const proc = await manager.getProcess(spawnResult.processId);
        expect(proc).not.toBeNull();
        expect(proc?.id).toBe(spawnResult.processId);
        expect(proc?.status).toBe("running");
      }
    });

    it("should return null for non-existent process", async () => {
      const proc = await manager.getProcess("bg-nonexistent");
      expect(proc).toBeNull();
    });
  });

  describe("list", () => {
    it("should list all processes", async () => {
      // Use unique display names since they're now used as process IDs
      await manager.spawn(runtime, testWorkspaceId, "sleep 1", {
        cwd: process.cwd(),
        displayName: "test-list-1",
      });
      await manager.spawn(runtime, testWorkspaceId, "sleep 1", {
        cwd: process.cwd(),
        displayName: "test-list-2",
      });

      const processes = await manager.list();
      expect(processes.length).toBeGreaterThanOrEqual(2);
    });

    it("should filter by workspace ID", async () => {
      // Use unique display names since they're now used as process IDs
      await manager.spawn(runtime, testWorkspaceId, "sleep 1", {
        cwd: process.cwd(),
        displayName: "test-filter-ws1",
      });
      await manager.spawn(runtime, testWorkspaceId2, "sleep 1", {
        cwd: process.cwd(),
        displayName: "test-filter-ws2",
      });

      const ws1Processes = await manager.list(testWorkspaceId);
      const ws2Processes = await manager.list(testWorkspaceId2);

      expect(ws1Processes.length).toBeGreaterThanOrEqual(1);
      expect(ws2Processes.length).toBeGreaterThanOrEqual(1);
      expect(ws1Processes.every((p) => p.workspaceId === testWorkspaceId)).toBe(true);
      expect(ws2Processes.every((p) => p.workspaceId === testWorkspaceId2)).toBe(true);
    });
  });

  describe("terminate", () => {
    it("should terminate a running process", async () => {
      const spawnResult = await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (spawnResult.success) {
        const terminateResult = await manager.terminate(spawnResult.processId, {
          monitorDisposition: "discard",
        });
        expect(terminateResult.success).toBe(true);

        const proc = await manager.getProcess(spawnResult.processId);
        expect(proc?.status).toMatch(/killed|exited/);
      }
    });

    it("should return error for non-existent process", async () => {
      const result = await manager.terminate("bg-nonexistent", { monitorDisposition: "discard" });
      expect(result.success).toBe(false);
    });

    it("should be idempotent (double-terminate succeeds)", async () => {
      const spawnResult = await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (spawnResult.success) {
        const result1 = await manager.terminate(spawnResult.processId, {
          monitorDisposition: "discard",
        });
        expect(result1.success).toBe(true);

        const result2 = await manager.terminate(spawnResult.processId, {
          monitorDisposition: "discard",
        });
        expect(result2.success).toBe(true);
      }
    });

    it("should deliver SIGTERM to the bash process (TERM trap executes)", async () => {
      const sentinelPath = path.join(bgOutputDir, `term-sentinel-${Date.now()}`);
      const readyPath = path.join(bgOutputDir, `term-ready-${Date.now()}`);
      const displayName = `test-term-trap-${Date.now()}`;

      // The script marks the trap as installed: spawn() returns once the process starts, and a
      // SIGTERM that lands before the `trap` line runs kills bash without the trap (#7256).
      const spawnResult = await manager.spawn(
        runtime,
        testWorkspaceId,
        `trap "echo term > '${sentinelPath}'; exit 0" TERM; : > '${readyPath}'; sleep 60`,
        {
          cwd: process.cwd(),
          displayName,
        }
      );

      expect(spawnResult.success).toBe(true);
      if (!spawnResult.success) return;
      while (!(await fs.stat(readyPath).catch(() => null))) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const terminateResult = await manager.terminate(spawnResult.processId, {
        monitorDisposition: "discard",
      });
      expect(terminateResult.success).toBe(true);

      // The trap writes the sentinel before bash exits. Wait for it without a deadline of our
      // own: a trap that never runs fails on the test timeout.
      let sentinel: string | null = null;
      while (sentinel === null) {
        sentinel = await fs.readFile(sentinelPath, "utf-8").catch(() => null);
        if (sentinel === null) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(sentinel).toContain("term");
    }, 20_000);
  });

  describe("cleanup", () => {
    it("should kill all processes for a workspace and remove from memory", async () => {
      await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "test",
      });
      await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
        cwd: process.cwd(),
        displayName: "test",
      });
      await manager.spawn(runtime, testWorkspaceId2, "sleep 60", {
        cwd: process.cwd(),
        displayName: "test",
      });

      await manager.cleanup(testWorkspaceId);

      const ws1Processes = await manager.list(testWorkspaceId);
      const ws2Processes = await manager.list(testWorkspaceId2);
      // All testWorkspaceId processes should be removed from memory
      expect(ws1Processes.length).toBe(0);
      // workspace-2 processes should still exist and be running
      expect(ws2Processes.length).toBeGreaterThanOrEqual(1);
      expect(ws2Processes.some((p) => p.status === "running")).toBe(true);
    });

    it("lets session disposal finish once a migration it waits for becomes stopping", async () => {
      // #5589: disposal can start while a migration is still on its way to registering. If the
      // migration then fails and its command's exit is never confirmed, it never settles; the
      // disposal drain must notice the stopping transition instead of waiting on it forever.
      const migration = manager.beginMigration(testWorkspaceId);
      expect(migration.admitted).toBe(true);
      const disposal = manager.cleanup(testWorkspaceId).then(() => "finished");
      await Bun.sleep(50);
      migration.markStopping();
      expect(await Promise.race([disposal, Bun.sleep(2_000).then(() => "waiting")])).toBe(
        "finished"
      );
      // Removal still waits for it (and fails closed at its drain deadline).
      const removal = manager
        .cleanup(testWorkspaceId, { failClosedAfterDrainTimeout: true })
        .then(() => "finished");
      expect(await Promise.race([removal, Bun.sleep(200).then(() => "waiting")])).toBe("waiting");
      migration[Symbol.dispose]();
      expect(await removal).toBe("finished");
    });
  });

  describe("cleanup with a hung spawn", () => {
    it("gives up on a spawn stuck in a hung runtime call and fails closed", async () => {
      // #5477 item 2: cleanup() waits for admitted spawns, and archive/removal wait for
      // cleanup() before deleting a checkout. A spawn hung in a runtime call must not hold them
      // open forever: the drain is bounded and throws, so the caller keeps the checkout.
      const base = new LocalRuntime(process.cwd());
      const hang = Promise.withResolvers<void>();
      const hungRuntime = new Proxy({} as Runtime, {
        get(_target, prop) {
          if (prop === "tempDir") {
            return async () => {
              await hang.promise;
              return base.tempDir();
            };
          }
          const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(base)
            : value;
        },
      });
      // The drain deadline runs on a TestClock: only the adjust below can reach it.
      const clock = makeTestEffectRunner();
      const clocked = new BackgroundProcessManager(bgOutputDir, clock.hostClock);
      const spawned = clocked.spawn(hungRuntime, testWorkspaceId, "true", {
        cwd: process.cwd(),
        displayName: "hung-spawn",
      });

      let outcome: "pending" | "resolved" | Error = "pending";
      try {
        const cleanupDone = clocked
          .cleanup(testWorkspaceId, { failClosedAfterDrainTimeout: true })
          .then(
            () => {
              outcome = "resolved";
            },
            (error: unknown) => {
              outcome = error instanceof Error ? error : new Error(String(error));
            }
          );
        await clock.adjust(10 * 60_000);
        await cleanupDone;
        expect(outcome).toBeInstanceOf(Error);
      } finally {
        hang.resolve();
        await spawned;
        await clocked.cleanup(testWorkspaceId);
        await clock.dispose();
      }
    });

    it("keeps waiting for a hung spawn when session disposal cleans up", async () => {
      // Disposal lifts the seal when cleanup() returns, so giving up there would let the spawn
      // register later with no cleanup left to stop it: only archive and removal are bounded.
      const base = new LocalRuntime(process.cwd());
      const hang = Promise.withResolvers<void>();
      const hungRuntime = new Proxy({} as Runtime, {
        get(_target, prop) {
          if (prop === "tempDir") {
            return async () => {
              await hang.promise;
              return base.tempDir();
            };
          }
          const value = (base as unknown as Record<PropertyKey, unknown>)[prop];
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(base)
            : value;
        },
      });
      const clock = makeTestEffectRunner();
      const clocked = new BackgroundProcessManager(bgOutputDir, clock.hostClock);
      const spawned = clocked.spawn(hungRuntime, testWorkspaceId, "true", {
        cwd: process.cwd(),
        displayName: "hung-dispose",
      });

      let settled = false;
      let cleanupDone: Promise<void> | undefined;
      try {
        cleanupDone = clocked.cleanup(testWorkspaceId).finally(() => {
          settled = true;
        });
        await clock.adjust(10 * 60_000);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(settled).toBe(false);
      } finally {
        hang.resolve();
        await spawned;
        await cleanupDone;
        await clock.dispose();
      }
      // The spawn settled before cleanup() returned, so nothing is left running.
      expect((await clocked.list(testWorkspaceId)).length).toBe(0);
    });
  });

  describe("terminateAll", () => {
    it(
      "should kill all processes across all workspaces",
      async () => {
        // Spawn processes in multiple workspaces (unique display names since they're process IDs)
        await manager.spawn(runtime, testWorkspaceId, "sleep 10", {
          cwd: process.cwd(),
          displayName: "test-termall-ws1",
        });
        await manager.spawn(runtime, testWorkspaceId2, "sleep 10", {
          cwd: process.cwd(),
          displayName: "test-termall-ws2",
        });

        // Verify both workspaces have running processes
        const beforeWs1 = await manager.list(testWorkspaceId);
        const beforeWs2 = await manager.list(testWorkspaceId2);
        expect(beforeWs1.length).toBe(1);
        expect(beforeWs2.length).toBe(1);

        // Terminate all
        await manager.terminateAll();

        // Both workspaces should have no processes
        const afterWs1 = await manager.list(testWorkspaceId);
        const afterWs2 = await manager.list(testWorkspaceId2);
        expect(afterWs1.length).toBe(0);
        expect(afterWs2.length).toBe(0);

        // Total list should also be empty
        const allProcesses = await manager.list();
        expect(allProcesses.length).toBe(0);
      },
      { timeout: 20_000 }
    );

    it("should handle empty process list gracefully", async () => {
      // No processes spawned - terminateAll should not throw
      await manager.terminateAll();
      const allProcesses = await manager.list();
      expect(allProcesses.length).toBe(0);
    });
  });

  describe("process state tracking", () => {
    it("should track process exit and update meta.json", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "exit 42", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (result.success) {
        expect(await readExitCodeWhenWritten(result.outputDir)).toBe("42");

        const proc = await manager.getProcess(result.processId);
        expect(proc?.status).toBe("exited");
        expect(proc?.exitCode).toBe(42);
        expect(proc?.exitTime).not.toBeNull();

        // Verify meta.json was updated
        const metaPath = path.join(result.outputDir, "meta.json");
        const metaContent = await fs.readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaContent) as BackgroundProcessMeta;
        expect(meta.status).toBe("exited");
        expect(meta.exitCode).toBe(42);
      }
    });

    it("should keep output files after process exits", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo test; exit 0", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (result.success) {
        expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

        const proc = await manager.getProcess(result.processId);
        expect(proc?.status).toBe("exited");

        // Verify output file still contains output
        const outputPath = path.join(result.outputDir, "output.log");
        const output = await fs.readFile(outputPath, "utf-8");
        expect(output).toContain("test");
      }
    });

    it("should preserve killed status after terminate", async () => {
      // Spawn a long-running process
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (result.success) {
        // Terminate it
        await manager.terminate(result.processId, { monitorDisposition: "discard" });

        // Status should be "killed", not "exited"
        const proc = await manager.getProcess(result.processId);
        expect(proc?.status).toBe("killed");
      }
    });

    it("should report non-zero exit code for signal-terminated processes", async () => {
      // Spawn a long-running process
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "test",
      });

      if (result.success) {
        // Terminate it (sends SIGTERM, then SIGKILL after 2s)
        await manager.terminate(result.processId, { monitorDisposition: "discard" });

        const proc = await manager.getProcess(result.processId);
        expect(proc).not.toBeNull();
        // Exit code should be 128 + signal number (SIGTERM=15 → 143, SIGKILL=9 → 137)
        // Either is acceptable depending on timing
        expect(proc!.exitCode).toBeGreaterThanOrEqual(128);
      }
    });
  });

  describe("process group termination", () => {
    it("should terminate child processes when parent is killed", async () => {
      // This test validates that set -m creates a process group where PID === PGID,
      // allowing kill -PID to terminate the entire process tree.

      // Spawn a parent that creates a child process
      // The parent runs: (sleep 60 &); wait
      // This creates: parent bash -> child sleep
      const result = await manager.spawn(runtime, testWorkspaceId, "bash -c 'sleep 60 & wait'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Give the child process time to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify process is running
      const procBefore = await manager.getProcess(result.processId);
      expect(procBefore?.status).toBe("running");

      // Terminate - this should kill both parent and child via process group
      await manager.terminate(result.processId, { monitorDisposition: "discard" });

      // Verify parent is killed
      const procAfter = await manager.getProcess(result.processId);
      expect(procAfter?.status).toBe("killed");

      // Wait a moment for any orphaned processes to show up
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Verify no orphaned sleep processes from our test
      // (checking via ps would be flaky, so we rely on the exit code being set,
      // which only happens after the entire process group is dead)
      const exitCode = procAfter?.exitCode;
      expect(exitCode).not.toBeNull();
      expect(exitCode).toBeGreaterThanOrEqual(128); // Signal exit code
    });
  });

  describe("killOrphanRecord", () => {
    /** What the watcher row keeps of a spawn, where sandboxed commands cannot write. */
    async function spawnedOf(processId: string) {
      const proc = await manager.getProcess(processId);
      return { pid: proc?.pid ?? -1, identity: proc?.identity, startTime: proc?.startTime ?? 0 };
    }

    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    it("kills a crash orphan that a restarted manager does not track, and only that", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "orphan",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const spawned = await spawnedOf(result.processId);

      // A restarted backend: a fresh manager has no handle for the process.
      const restarted = new BackgroundProcessManager(bgOutputDir);
      const kill = (target: BackgroundProcessManager) =>
        target.killOrphanRecord(result.processId, result.outputDir, spawned);
      expect(await kill(manager)).toBe("tracked");
      expect(await kill(restarted)).toBe("killed");
      expect(isAlive(spawned.pid)).toBe(false);
      expect(await kill(restarted)).toBe("settled");
    });

    it("kills an orphan by its record when its id now names another tracked run", async () => {
      const orphan = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "orphan",
      });
      expect(orphan.success).toBe(true);
      if (!orphan.success) return;
      const spawned = await spawnedOf(orphan.processId);

      // After a restart ids start over: the new manager's run of another workspace holds the id.
      const restarted = new BackgroundProcessManager(bgOutputDir);
      const other = await restarted.spawn(runtime, "other-workspace", "sleep 60", {
        cwd: process.cwd(),
        displayName: "other",
      });
      expect(other.success).toBe(true);
      if (!other.success) return;
      try {
        expect(await restarted.killOrphanRecord(other.processId, orphan.outputDir, spawned)).toBe(
          "killed"
        );
        expect(isAlive(spawned.pid)).toBe(false);
        expect((await restarted.getProcess(other.processId))?.status).toBe("running");
      } finally {
        await restarted.terminateAll();
      }
    });

    it("never signals a process a sandboxed command named by rewriting the spawn record", async () => {
      const orphan = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "rewritten-orphan",
      });
      const victim = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "victim",
      });
      expect(orphan.success && victim.success).toBe(true);
      if (!orphan.success || !victim.success) return;
      const spawned = await spawnedOf(orphan.processId);
      const victimSpawn = await spawnedOf(victim.processId);
      // The record is sandbox-writable: it now names the victim, with the victim's identity.
      const metaPath = path.join(orphan.outputDir, "meta.json");
      const meta = JSON.parse(await fs.readFile(metaPath, "utf-8")) as Record<string, unknown>;
      await fs.writeFile(metaPath, JSON.stringify({ ...meta, ...victimSpawn }));

      const restarted = new BackgroundProcessManager(bgOutputDir);
      expect(await restarted.killOrphanRecord(orphan.processId, orphan.outputDir, spawned)).toBe(
        "killed"
      );
      expect(isAlive(victimSpawn.pid)).toBe(true);
      expect(isAlive(spawned.pid)).toBe(false);
    });

    it("calls an orphan it may not signal unknown, never settled", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "unsignalable-orphan",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const spawned = await spawnedOf(result.processId);

      const restarted = new BackgroundProcessManager(bgOutputDir);
      const realKill = process.kill.bind(process);
      const kill = spyOn(process, "kill").mockImplementation((target, signal) => {
        if (target === -spawned.pid) {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        return realKill(target, signal);
      });
      try {
        expect(await restarted.killOrphanRecord(result.processId, result.outputDir, spawned)).toBe(
          "unknown"
        );
      } finally {
        kill.mockRestore();
      }
      expect(isAlive(spawned.pid)).toBe(true);
    });

    it("never signals a pid whose spawn recorded no identity", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "legacy-orphan",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const { identity: _identity, ...legacy } = await spawnedOf(result.processId);

      const restarted = new BackgroundProcessManager(bgOutputDir);
      expect(await restarted.killOrphanRecord(result.processId, result.outputDir, legacy)).toBe(
        "unknown"
      );
      expect(isAlive(legacy.pid)).toBe(true);
    });

    it("a gone leader whose group still runs is unknown, never settled", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60 & exit 0", {
        cwd: process.cwd(),
        displayName: "group-survivor",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      const spawned = await spawnedOf(result.processId);
      for (let i = 0; i < 200 && isAlive(spawned.pid); i++) {
        await manager.getProcess(result.processId);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(isAlive(spawned.pid)).toBe(false);

      try {
        const restarted = new BackgroundProcessManager(bgOutputDir);
        expect(await restarted.killOrphanRecord(result.processId, result.outputDir, spawned)).toBe(
          "unknown"
        );
        // The survivor still holds the group.
        expect(() => process.kill(-spawned.pid, 0)).not.toThrow();
      } finally {
        try {
          process.kill(-spawned.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });

    // macOS records no comparable birth: the pid's own start time must match the spawn's.
    describe("on a host whose identity has no birth", () => {
      const birthless = {
        birth: null,
        bootId: null,
        pidNs: null,
        machineId: null,
        platform: process.platform,
        hostname: null,
      };

      beforeEach(() => setSelfIdentityForTests(birthless));
      afterEach(() => setSelfIdentityForTests(undefined));

      it.each([
        { label: "its own start time", startedMsAgo: 0, outcome: "killed", alive: false },
        {
          label: "an hour earlier (pid reuse)",
          startedMsAgo: 3_600_000,
          outcome: "unknown",
          alive: true,
        },
      ])("a spawn started at $label is $outcome", async (row) => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "birthless-orphan",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const spawned = await spawnedOf(result.processId);

        const restarted = new BackgroundProcessManager(bgOutputDir);
        expect(
          await restarted.killOrphanRecord(result.processId, result.outputDir, {
            ...spawned,
            identity: birthless,
            startTime: spawned.startTime - row.startedMsAgo,
          })
        ).toBe(row.outcome);
        expect(isAlive(spawned.pid)).toBe(row.alive);
      });
    });
  });

  describe("getOutput", () => {
    it("should return stdout from a running process", async () => {
      // Spawn a process that writes output in two phases.
      // Use a file-gated barrier rather than timing sleeps to avoid CI flakiness.
      const triggerFile = path.join(bgOutputDir, `trigger-${Date.now()}`);

      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `echo 'line 1'; while [ ! -f ${triggerFile} ]; do sleep 0.05; done; echo 'line 2'`,
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Get output - wait up to 1s for the first line
      const output1 = await manager.getOutput(result.processId, undefined, undefined, 1);
      expect(output1.success).toBe(true);
      if (!output1.success) return;

      expect(output1.output).toContain("line 1");
      expect(output1.output).not.toContain("line 2");

      // Unblock the process so it can emit the second line
      await fs.writeFile(triggerFile, "go", "utf-8");

      // Get output again - wait up to 1s for incremental output (line 2)
      const output2 = await manager.getOutput(result.processId, undefined, undefined, 1);
      expect(output2.success).toBe(true);
      if (!output2.success) return;

      // Second call should only return new content (line 2)
      expect(output2.output).toContain("line 2");
      // And should NOT contain line 1 again (incremental reads)
      expect(output2.output).not.toContain("line 1");
    });

    it("preserves buffered output when a read is interrupted before a newline arrives", async () => {
      // Regression: aborting a pending getOutput (e.g. task_await returning early once
      // min_completed is satisfied) must not drop bytes already consumed from the log. We append
      // to the log directly so the scenario is deterministic and not dependent on stdio flushing.
      const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
        cwd: process.cwd(),
        displayName: "test",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;

      const outputPath = path.join(result.outputDir, "output.log");
      // A line fragment with no trailing newline yields no "meaningful" (complete) line, so the
      // read falls through to the interrupt check after consuming (and advancing past) the bytes.
      await fs.appendFile(outputPath, "partial", "utf-8");

      const controller = new AbortController();
      controller.abort();
      const interrupted = await manager.getOutput(
        result.processId,
        undefined,
        undefined,
        2,
        controller.signal
      );
      expect(interrupted.success).toBe(true);
      if (!interrupted.success) return;
      expect(interrupted.status).toBe("interrupted");

      // Complete the line; the next read must include the previously-consumed fragment.
      await fs.appendFile(outputPath, "done\n", "utf-8");
      const resumed = await manager.getOutput(result.processId, undefined, undefined, 1);
      expect(resumed.success).toBe(true);
      if (!resumed.success) return;
      expect(resumed.output).toContain("partialdone");
    });

    describe("per-read cap", () => {
      // Reads every page of the process's pending output (timeout 0 each), checking each page
      // against foreground bash's byte cap.
      async function readAllPages(processId: string, filter?: string, filterExclude?: boolean) {
        const pages: string[] = [];
        const notes: Array<string | undefined> = [];
        for (let attempt = 0; attempt < 50; attempt++) {
          const read = await manager.getOutput(processId, filter, filterExclude, 0);
          expect(read.success).toBe(true);
          if (!read.success) throw new Error(read.error);
          expect(Buffer.byteLength(read.output, "utf8")).toBeLessThanOrEqual(BASH_MAX_TOTAL_BYTES);
          pages.push(read.output);
          notes.push(read.note);
          if (!read.note?.includes("more bytes are unread")) return { pages, notes, last: read };
        }
        throw new Error("output never drained");
      }

      it("pages output over the cap instead of returning it in one read", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const lines = Array.from({ length: 1_000 }, (_, i) => `line ${i} ${"é".repeat(30)}`);
        await fs.appendFile(path.join(result.outputDir, "output.log"), `${lines.join("\n")}\n`);

        const { pages, notes } = await readAllPages(result.processId);
        expect(pages.length).toBeGreaterThan(2);
        expect(notes[0]).toContain(
          `bash_output(process_id: "${result.processId}", timeout_secs: 0)`
        );
        expect(pages.join("\n")).toBe(lines.join("\n"));
      });

      it("splits a single line over the byte cap across reads", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const longLine = "x".repeat(BASH_MAX_TOTAL_BYTES * 2 + 5);
        await fs.appendFile(path.join(result.outputDir, "output.log"), `${longLine}\nafter\n`);

        const { pages } = await readAllPages(result.processId);
        // Two full pages of the line's head, then its tail and the next line.
        expect(pages).toHaveLength(3);
        expect(pages.join("")).toBe(`${longLine}\nafter`);
      });

      // The tail of a split line no longer starts with what made its whole line match ("^M"),
      // or starts with what the exclude filter drops ("^x"). It must still be returned.
      it.each([
        { name: "filter", filter: "^M", exclude: false },
        { name: "filter_exclude", filter: "^x", exclude: true },
      ])("keeps a split line's tail under its line's $name decision", async (testCase) => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const longLine = `M${"x".repeat(BASH_MAX_TOTAL_BYTES * 2)}`;
        const log = [longLine, testCase.exclude ? "xdrop" : "skip", "M after", ""].join("\n");
        await fs.appendFile(path.join(result.outputDir, "output.log"), log);

        const { pages } = await readAllPages(result.processId, testCase.filter, testCase.exclude);
        expect(pages.join("")).toBe(`${longLine}\nM after`);
      });

      it("names the filter mode in the next-read call", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const lines = Array.from({ length: 1_000 }, (_, i) => `keep ${i} ${"y".repeat(40)}`);
        await fs.appendFile(path.join(result.outputDir, "output.log"), `${lines.join("\n")}\n`);

        const read = await manager.getOutput(result.processId, "^drop", true, 0);
        expect(read.success && read.note).toContain(
          `bash_output(process_id: "${result.processId}", timeout_secs: 0, filter: "^drop", filter_exclude: true)`
        );
      });

      it("keeps at most a few pages of unread output in memory", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        // About 30 pages of output, plus one line longer than the retention bound.
        const lines = Array.from({ length: 8_000 }, (_, i) => `line ${i} ${"z".repeat(50)}`);
        lines.splice(4_000, 0, "L".repeat(BASH_MAX_TOTAL_BYTES * 5));
        const text = `${lines.join("\n")}\n`;
        await fs.appendFile(path.join(result.outputDir, "output.log"), text);

        const first = await manager.getOutput(result.processId, undefined, undefined, 0);
        expect(first.success).toBe(true);
        const proc = await manager.getProcess(result.processId);
        if (proc == null) throw new Error("process missing");
        const retained = Buffer.byteLength(proc.incompleteLineBuffer, "utf8");
        expect(retained).toBeLessThanOrEqual(4 * BASH_MAX_TOTAL_BYTES);
        // The rest stays on disk: the cursor sits right after what is in memory.
        expect(proc.outputBytesRead).toBeLessThan(Buffer.byteLength(text, "utf8"));

        // Nothing lost or read twice. (A split line's pieces come back as separate pages, so
        // compare without line breaks.)
        const { pages } = await readAllPages(result.processId);
        const all = [first.success ? first.output : "", ...pages].join("").replaceAll("\n", "");
        expect(all).toBe(lines.join(""));
      });

      // The cursor counts raw bytes and the text is decoded: an invalid byte decodes to U+FFFD
      // (3 UTF-8 bytes for 1 raw byte), so a rewind by the text's size moved it too far back.
      describe("output that is not valid UTF-8", () => {
        async function readEverything(processId: string, logSize: number) {
          const pages: string[] = [];
          for (let attempt = 0; attempt < 200; attempt++) {
            const read = await manager.getOutput(processId, undefined, undefined, 0);
            expect(read.success).toBe(true);
            if (!read.success) throw new Error(read.error);
            const proc = await manager.getProcess(processId);
            expect(proc?.outputBytesRead).toBeGreaterThanOrEqual(0);
            expect(proc?.outputBytesRead).toBeLessThanOrEqual(logSize);
            pages.push(read.output);
            if (!read.note?.includes("more bytes are unread")) return pages;
          }
          throw new Error("output never drained");
        }

        it("reads 120 KB of 0xff bytes back once, in order", async () => {
          const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
            cwd: process.cwd(),
            displayName: "test",
          });
          expect(result.success).toBe(true);
          if (!result.success) return;
          // 120 lines of 1,000 0xff bytes: each decodes to 1,000 U+FFFD (3,000 bytes).
          const line = Buffer.alloc(1_000, 0xff);
          const raw = Buffer.concat(
            Array.from({ length: 120 }, (_, i) =>
              Buffer.concat([Buffer.from(`${i}:`), line, Buffer.from("\n")])
            )
          );
          await fs.appendFile(path.join(result.outputDir, "output.log"), raw);

          const pages = await readEverything(result.processId, raw.length);
          expect(pages.length).toBeGreaterThan(4);
          const expected = Array.from({ length: 120 }, (_, i) => `${i}:${"\uFFFD".repeat(1_000)}`);
          expect(pages.join("\n")).toBe(expected.join("\n"));
        });

        it("keeps memory bounded after an invalid byte", async () => {
          const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
            cwd: process.cwd(),
            displayName: "test",
          });
          expect(result.success).toBe(true);
          if (!result.success) return;
          const lines = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${"z".repeat(50)}`);
          const raw = Buffer.concat([
            Buffer.from([0xff, 0x0a]),
            Buffer.from(`${lines.join("\n")}\n`),
          ]);
          await fs.appendFile(path.join(result.outputDir, "output.log"), raw);

          const first = await manager.getOutput(result.processId, undefined, undefined, 0);
          expect(first.success).toBe(true);
          const retained = (await manager.getProcess(result.processId))?.incompleteLineBuffer ?? "";
          expect(Buffer.byteLength(retained, "utf8")).toBeLessThanOrEqual(4 * BASH_MAX_TOTAL_BYTES);
          const rest = await readEverything(result.processId, raw.length);
          const pages = [first.success ? first.output : "", ...rest];
          // The invalid byte is in the first page: the rest is valid, so memory stays bounded.
          expect(pages.join("\n")).toBe(["\uFFFD", ...lines].join("\n"));
        });

        it("holds a character cut at the end of the log until its second half arrives", async () => {
          const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
            cwd: process.cwd(),
            displayName: "test",
          });
          expect(result.success).toBe(true);
          if (!result.success) return;
          const outputPath = path.join(result.outputDir, "output.log");
          // Many pages, so the reads go through the window before they reach the cut.
          const lines = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${"z".repeat(50)}`);
          // The log ends inside "é" (0xC3 0xA9) while the process runs: the read that reaches
          // the end holds the first half back until the second one arrives.
          const head = Buffer.concat([
            Buffer.from(`${lines.join("\n")}\ncut-`),
            Buffer.from([0xc3]),
          ]);
          await fs.appendFile(outputPath, head);
          const first = await readEverything(result.processId, head.length);
          expect(first.length).toBeGreaterThan(4);
          const tail = Buffer.concat([Buffer.from([0xa9]), Buffer.from("-end\nafter\n")]);
          await fs.appendFile(outputPath, tail);

          const rest = await readEverything(result.processId, head.length + tail.length);
          const all = [...first, ...rest].join("\n");
          expect(all).toBe([...lines, "cut-é-end", "after"].join("\n"));
        });
      });

      // Reads every page and joins them as the notes say: a capped read whose next part
      // continues the current line joins directly, every other read ends a line.
      async function drainAndRebuild(processId: string, filter?: string, exclude?: boolean) {
        let text = "";
        const notes: Array<string | undefined> = [];
        for (let attempt = 0; attempt < 1_000; attempt++) {
          const read = await manager.getOutput(processId, filter, exclude, 0);
          if (!read.success) throw new Error(read.error);
          expect(Buffer.byteLength(read.output, "utf8")).toBeLessThanOrEqual(BASH_MAX_TOTAL_BYTES);
          notes.push(read.note);
          text += read.output;
          if (!read.note?.includes("continues the current line")) text += "\n";
          // At most the read window of raw bytes stays in memory (decoded: no more UTF-16 units).
          // peekProcess: getProcess would also probe the exit marker, one more exec per page on a
          // remote runtime, and this check only reads a field of the tracked process.
          const retained = manager.peekProcess(processId)?.incompleteLineBuffer ?? "";
          expect(retained.length).toBeLessThanOrEqual(4 * BASH_MAX_TOTAL_BYTES + 3);
          if (read.note?.includes("more bytes are unread")) continue;
          // Paging is not polling: the last read gets no polling advice.
          expect(read.note ?? "").not.toMatch(/polling/i);
          return { text, notes };
        }
        throw new Error("output never drained");
      }

      it("says whether the next part continues the current line", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "sleep 60", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        // JSONL with a record over the cap: the pages must rebuild every record.
        const records = Array.from({ length: 400 }, (_, i) => ({
          i,
          s: "z".repeat(i === 7 ? BASH_MAX_TOTAL_BYTES * 2 : 60),
        }));
        const jsonl = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
        await fs.appendFile(path.join(result.outputDir, "output.log"), jsonl);

        const { text } = await drainAndRebuild(result.processId);
        expect(text).toBe(jsonl);
      });

      describe("bounded log reads", () => {
        // A log of lines that cut multi-byte characters at many read edges, with invalid bytes, a
        // truncated sequence, lines that start with a byte-order mark, empty lines, a line over
        // one page and a line longer than the read window.
        function mixedLog(targetBytes: number): Buffer {
          const bom = Buffer.from([0xef, 0xbb, 0xbf]);
          const lines: Buffer[] = [];
          let size = 0;
          for (let i = 0; size < targetBytes; i++) {
            const line = [
              Buffer.from(`{"i":${i},"s":"${"é€😀".repeat(i % 40)}"}`),
              Buffer.concat([
                Buffer.from(`${i} bad `),
                Buffer.from([0xff, 0xe2, 0x82]),
                Buffer.from("x"),
              ]),
              Buffer.concat([bom, Buffer.from(`bom ${i} ${"€".repeat(i % 9)}`)]),
              Buffer.from(""),
              Buffer.from(i % 50 === 4 ? "😀".repeat(BASH_MAX_TOTAL_BYTES / 2 + i) : `${i}`),
              Buffer.from(i === 5 ? `${"é".repeat(BASH_MAX_TOTAL_BYTES * 3)}` : "short"),
            ][i % 6];
            lines.push(line, Buffer.from("\n"));
            size += line.length + 1;
          }
          return Buffer.concat(lines);
        }

        // The maxBytes of each handle read the manager makes, from now on.
        async function recordHandleReads(processId: string): Promise<Array<number | undefined>> {
          const proc = await manager.getProcess(processId);
          if (proc == null) throw new Error("process missing");
          const limits: Array<number | undefined> = [];
          const realReadOutput = proc.handle.readOutput.bind(proc.handle);
          spyOn(proc.handle, "readOutput").mockImplementation((offset, maxBytes) => {
            limits.push(maxBytes);
            return realReadOutput(offset, maxBytes);
          });
          return limits;
        }

        async function spawnWithLog(raw: Buffer | string, runtimeToUse: Runtime = runtime) {
          const result = await manager.spawn(runtimeToUse, testWorkspaceId, "sleep 60", {
            cwd: process.cwd(),
            displayName: "test",
          });
          if (!result.success) throw new Error(result.error);
          const outputPath = path.join(result.outputDir, "output.log");
          await fs.appendFile(outputPath, raw);
          return { processId: result.processId, outputPath };
        }

        const decode = (raw: Buffer) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
        const FILTERED_SCAN_CHUNK_BYTES = 1024 * 1024;
        const headNote = "was filtered on its first";

        // It drains a 2 MB log one 16 KB page at a time, about 130 reads that are each checked, so
        // the body takes seconds when the host is busy and has its own timeout.
        it("reads a large log one page at a time, and its pages rebuild it exactly", async () => {
          const raw = mixedLog(2 * 1024 * 1024);
          const { processId } = await spawnWithLog(raw);
          const limits = await recordHandleReads(processId);

          expect((await drainAndRebuild(processId)).text).toBe(decode(raw));
          // Every read is bounded by one page: reading to the end of the file each time read the
          // log about 64 times.
          expect(limits.length).toBeGreaterThan(raw.length / BASH_MAX_TOTAL_BYTES);
          for (const limit of limits) {
            expect(limit).toBeDefined();
            expect(limit).toBeLessThanOrEqual(BASH_MAX_TOTAL_BYTES);
          }
        }, 30_000);

        // The drain makes about 170 shell execs (each read on a remote runtime runs a few): about a
        // second alone and several times that on a busy host, so this test has its own timeout.
        it("reads a large remote log once, and its pages rebuild it exactly", async () => {
          const tailReads = { calls: 0, bytes: 0 };
          const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), { tailReads });
          const raw = mixedLog(512 * 1024);
          const { processId } = await spawnWithLog(raw, remote);

          expect((await drainAndRebuild(processId)).text).toBe(decode(raw));
          // What tail sent back: each byte about once (plus a few to finish a character per read).
          expect(tailReads.bytes).toBeGreaterThanOrEqual(raw.length);
          expect(tailReads.bytes).toBeLessThan(raw.length * 1.05);
        }, 60_000);

        // A line longer than the read window is decided on its head, and its tail, which
        // matches differently, follows that decision; the note says so. A line that fits in the
        // window is decided whole, though it spans pages. The other lines go past many page edges.
        it.each([
          { name: "filter", filter: "^M|keep", exclude: false },
          { name: "filter_exclude", filter: "^D|drop", exclude: true },
        ])("keeps each line's $name decision across read windows", async (testCase) => {
          const kept = `M${"x".repeat(BASH_MAX_TOTAL_BYTES * 5)}`;
          const dropped = `D${"x".repeat(BASH_MAX_TOTAL_BYTES * 5)}keep`;
          const keptWhole = `${"w".repeat(BASH_MAX_TOTAL_BYTES * 2)} keep`;
          const droppedWhole = `${"w".repeat(BASH_MAX_TOTAL_BYTES * 2)} drop`;
          const lines: string[] = [];
          for (let i = 0; i < 3_000; i++)
            lines.push(`keep ${i} ${"y".repeat(i % 90)}`, `drop ${i}`);
          lines.splice(1_000, 0, kept);
          // After dropped lines, so the window holds little else when each one starts.
          const dropRun = Array.from({ length: 500 }, () => "drop run");
          lines.splice(2_000, 0, ...dropRun, keptWhole, ...dropRun, droppedWhole);
          lines.splice(3_000, 0, dropped);
          const { processId } = await spawnWithLog(`${lines.join("\n")}\n`);
          const limits = await recordHandleReads(processId);

          const { text, notes } = await drainAndRebuild(
            processId,
            testCase.filter,
            testCase.exclude
          );
          const expected = lines.filter(
            (line) => line.startsWith("keep") || line === kept || line === keptWhole
          );
          expect(text).toBe(`${expected.join("\n")}\n`);
          // The two lines over the window, each named once in the read that decided it.
          expect(notes.filter((note) => note?.includes(headNote))).toHaveLength(2);
          for (const limit of limits) expect(limit).toBeLessThanOrEqual(FILTERED_SCAN_CHUNK_BYTES);
        });

        // A sparse filter over a remote log far larger than the window: one call scans it all
        // in a few large reads, instead of returning one empty window per call. It moves 4 MB
        // through a remote runtime's exec streams, so it has its own timeout.
        it("scans a large remote log for a sparse filter in one call", async () => {
          const tailReads = { calls: 0, bytes: 0 };
          const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()), { tailReads });
          const lines = Array.from({ length: 80_000 }, (_, i) =>
            i % 4_000 === 0 ? `MATCH ${i}` : `noise ${i} ${"n".repeat(40)}`
          );
          const raw = Buffer.from(`${lines.join("\n")}\n`);
          expect(raw.length).toBeGreaterThan(60 * 4 * BASH_MAX_TOTAL_BYTES);
          const { processId } = await spawnWithLog(raw, remote);

          const read = await manager.getOutput(processId, "^MATCH", false, 0);
          if (!read.success) throw new Error(read.error);
          expect(read.output).toBe(lines.filter((line) => line.startsWith("MATCH")).join("\n"));
          expect(read.note ?? "").not.toContain("more bytes are unread");
          // Chunks double from one page to 1 MB: about 10 reads for 4 MB, not about 250 pages.
          expect(tailReads.calls).toBeLessThanOrEqual(12);
          // Each byte once, plus at most 3 per read to finish a character.
          expect(tailReads.bytes).toBeGreaterThanOrEqual(raw.length);
          expect(tailReads.bytes).toBeLessThanOrEqual(raw.length + 3 * tailReads.calls);
        }, 30_000);

        // Blank lines are kept by filter_exclude: while it waits for a line that is not blank,
        // they stay in the window and come back with that line, as when a read held the whole log.
        it("returns the blank lines filter_exclude keeps while it waits", async () => {
          const drops = Array.from({ length: 6_000 }, (_, i) => `drop ${i} ${"d".repeat(20)}`);
          const { processId, outputPath } = await spawnWithLog([...drops, "", "", ""].join("\n"));
          const proc = await manager.getProcess(processId);
          if (proc == null) throw new Error("process missing");
          const realReadOutput = proc.handle.readOutput.bind(proc.handle);
          let appended = false;
          spyOn(proc.handle, "readOutput").mockImplementation(async (offset, maxBytes) => {
            // The first read at the end of the log (the wait's next poll) finds the kept line.
            if (!appended && offset >= (await fs.stat(outputPath)).size) {
              appended = true;
              await fs.appendFile(outputPath, "keep\n");
            }
            return realReadOutput(offset, maxBytes);
          });

          const read = await manager.getOutput(processId, "^drop", true, 5);
          expect(appended).toBe(true);
          expect(read.success && read.output).toBe("\n\nkeep");
        });

        // A split line's decision belongs to the filter that made it: an unfiltered read after
        // a filtered one returns the tail of a line that filter dropped.
        it("does not carry a split line's decision over to another filter", async () => {
          const head = `D${"x".repeat(BASH_MAX_TOTAL_BYTES * 6)}`;
          const { processId, outputPath } = await spawnWithLog(head);
          const filtered = await manager.getOutput(processId, "^ok", false, 0);
          expect(filtered.success && filtered.output).toBe("");
          expect(filtered.success && filtered.note).toContain(headNote);
          await fs.appendFile(outputPath, "TAIL\nok\n");

          const { text } = await drainAndRebuild(processId);
          expect(text).toEndWith("xTAIL\nok\n");
        });

        // A bounded read holds back a character the process may still be writing. Output that
        // really ends in a truncated character must still settle once the process has exited.
        it.each([
          { name: "unfiltered", filter: undefined },
          { name: "filtered", filter: "^a" },
        ])("settles $name reads of output that end in a truncated character", async (testCase) => {
          const result = await manager.spawn(runtime, testWorkspaceId, "printf 'ab\\342\\202'", {
            cwd: process.cwd(),
            displayName: "test",
          });
          if (!result.success) throw new Error(result.error);
          for (let attempt = 0; attempt < 100; attempt++) {
            if ((await manager.getProcess(result.processId))?.status !== "running") break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }

          const read = await manager.getOutput(result.processId, testCase.filter, false, 0);
          if (!read.success) throw new Error(read.error);
          expect(read.status).toBe("exited");
          expect(read.output).toBe("ab\uFFFD");
          expect(read.note ?? "").not.toContain("more bytes are unread");
          const proc = await manager.getProcess(result.processId);
          expect(proc?.outputBytesRead).toBe(4);
        });

        // A filtered call scans to the file size its first read saw; output that arrives
        // meanwhile is left for the next call, so a fast writer cannot keep one call scanning.
        it("leaves output that arrives during a filtered scan for the next call", async () => {
          const lines = Array.from({ length: 30_000 }, (_, i) =>
            i % 1_000 === 0 ? `keep ${i}` : `drop ${i} ${"d".repeat(30)}`
          );
          const { processId, outputPath } = await spawnWithLog(`${lines.join("\n")}\n`);
          const proc = await manager.getProcess(processId);
          if (proc == null) throw new Error("process missing");
          const realReadOutput = proc.handle.readOutput.bind(proc.handle);
          let appended = 0;
          let growing = true;
          spyOn(proc.handle, "readOutput").mockImplementation(async (offset, maxBytes) => {
            const read = await realReadOutput(offset, maxBytes);
            if (growing) await fs.appendFile(outputPath, `keep late ${appended++}\n`);
            return read;
          });

          const first = await manager.getOutput(processId, "^keep", false, 0);
          growing = false;
          if (!first.success) throw new Error(first.error);
          expect(appended).toBeGreaterThan(1);
          expect(first.output).toBe(lines.filter((line) => line.startsWith("keep")).join("\n"));
          expect(first.note).toContain("more bytes are unread");
          const { text } = await drainAndRebuild(processId, "^keep", false);
          const late = Array.from({ length: appended }, (_, i) => `keep late ${i}`);
          expect(text).toBe(`${late.join("\n")}\n`);
        });
      });

      it("keeps the rest after exit readable", async () => {
        const result = await manager.spawn(runtime, testWorkspaceId, "seq 1 20000", {
          cwd: process.cwd(),
          displayName: "test",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await manager.getProcess(result.processId))?.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        const { pages, last } = await readAllPages(result.processId);
        expect(last.success && last.status).toBe("exited");
        const expected = Array.from({ length: 20_000 }, (_, i) => String(i + 1)).join("\n");
        expect(pages.join("\n")).toBe(expected);
      });
    });

    it("should return stderr from a running process", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo 'error message' >&2", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      const output = await manager.getOutput(result.processId);
      expect(output.success).toBe(true);
      if (!output.success) return;

      expect(output.output).toContain("error message");
    }, 30_000);

    it("should return error for non-existent process", async () => {
      const output = await manager.getOutput("bash_nonexistent");
      expect(output.success).toBe(false);
      if (output.success) return;
      expect(output.error).toContain("not found");
    });

    it("should return correct status for running vs exited process", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo done; exit 0", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Immediately should be running
      const output1 = await manager.getOutput(result.processId);
      expect(output1.success).toBe(true);
      if (!output1.success) return;
      // Status could be running or already exited depending on timing

      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      const output2 = await manager.getOutput(result.processId);
      expect(output2.success).toBe(true);
      if (!output2.success) return;
      expect(output2.status).toBe("exited");
      expect(output2.exitCode).toBe(0);
    });

    it("should filter output with regex when provided", async () => {
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "echo 'INFO: message'; echo 'DEBUG: noise'; echo 'INFO: another'",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Filter for INFO lines only
      const output = await manager.getOutput(result.processId, "INFO");
      expect(output.success).toBe(true);
      if (!output.success) return;

      expect(output.output).toContain("INFO: message");
      expect(output.output).toContain("INFO: another");
      expect(output.output).not.toContain("DEBUG");
    }, 30_000);

    it("should exclude matching lines when filter_exclude is true", async () => {
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "echo 'INFO: message'; echo 'DEBUG: noise'; echo 'INFO: another'",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Exclude DEBUG lines (invert filter)
      const output = await manager.getOutput(result.processId, "DEBUG", true);
      expect(output.success).toBe(true);
      if (!output.success) return;

      expect(output.output).toContain("INFO: message");
      expect(output.output).toContain("INFO: another");
      expect(output.output).not.toContain("DEBUG");
    }, 30_000);

    it("should return error when filter_exclude is true but no filter provided", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo hello", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // filter_exclude without filter should error
      const output = await manager.getOutput(result.processId, undefined, true);
      expect(output.success).toBe(false);
      if (output.success) return;
      expect(output.error).toContain("filter_exclude requires filter");
    });

    it("should keep waiting when only excluded lines arrive", async () => {
      const signalPath = path.join(bgOutputDir, `signal-${Date.now()}`);

      // Spawn a process that spams excluded output until we create a signal file.
      // This avoids flakiness from the spawn itself taking long enough that "DONE"
      // is already present by the time we call getOutput.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        `while [ ! -f "${signalPath}" ]; do echo 'PROGRESS'; sleep 0.1; done; echo 'DONE'`,
        { cwd: process.cwd(), displayName: "test", timeoutSecs: 5 }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      const outputPromise = manager.getOutput(result.processId, "PROGRESS", true, 2);

      // Ensure getOutput is waiting before we allow the process to produce
      // meaningful output.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await fs.writeFile(signalPath, "go");

      const output = await outputPromise;
      expect(output.success).toBe(true);
      if (!output.success) return;

      // Should only see DONE, not PROGRESS lines
      expect(output.output).toContain("DONE");
      expect(output.output).not.toContain("PROGRESS");
      expect(output.elapsed_ms).toBeGreaterThanOrEqual(250);
    });

    it("should return when process exits even if only excluded lines", async () => {
      // Script outputs ONLY excluded lines then exits
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "echo 'PROGRESS'; echo 'PROGRESS'; exit 0",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Should return (not hang) even though all output is excluded
      const output = await manager.getOutput(result.processId, "PROGRESS", true, 2);
      expect(output.success).toBe(true);
      if (!output.success) return;

      // Output should be empty (all lines excluded), but we should have status
      expect(output.output.trim()).toBe("");
      expect(output.status).toBe("exited");
    });

    it("should timeout and return even if only excluded lines arrived", async () => {
      // Script outputs progress indefinitely
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "while true; do echo 'PROGRESS'; sleep 0.1; done",
        { cwd: process.cwd(), displayName: "test", timeoutSecs: 10 }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Short timeout - should return with empty output, not hang
      const output = await manager.getOutput(result.processId, "PROGRESS", true, 0.3);
      expect(output.success).toBe(true);
      if (!output.success) return;

      // Should have returned due to timeout, output empty (all excluded)
      expect(output.output.trim()).toBe("");
      expect(output.status).toBe("running");
      expect(output.elapsed_ms).toBeGreaterThanOrEqual(250);
      expect(output.elapsed_ms).toBeLessThan(1000); // Didn't hang
    });

    it("should serialize concurrent getOutput calls to prevent duplicate output", async () => {
      // This test verifies the fix for the race condition where parallel bash_output
      // calls could both read from the same offset before either updates the position.
      // Without serialization, both calls would return the same output.
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "echo 'line1'; echo 'line2'; echo 'line3'",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Call getOutput twice in parallel - without serialization, both would
      // read from offset 0 and return duplicate "line1\nline2\nline3"
      const [output1, output2] = await Promise.all([
        manager.getOutput(result.processId),
        manager.getOutput(result.processId),
      ]);

      expect(output1.success).toBe(true);
      expect(output2.success).toBe(true);
      if (!output1.success || !output2.success) return;

      // Combine outputs - should contain all lines exactly once
      const combinedOutput = output1.output + output2.output;
      const line1Count = (combinedOutput.match(/line1/g) ?? []).length;
      const line2Count = (combinedOutput.match(/line2/g) ?? []).length;
      const line3Count = (combinedOutput.match(/line3/g) ?? []).length;

      // Each line should appear exactly once across both outputs (no duplicates)
      expect(line1Count).toBe(1);
      expect(line2Count).toBe(1);
      expect(line3Count).toBe(1);

      // One call should get the content, the other should get empty (already read)
      const hasContent = output1.output.trim().length > 0 || output2.output.trim().length > 0;
      expect(hasContent).toBe(true);
    });
  });

  describe("peekOutput", () => {
    it("should not advance the output cursor used by getOutput", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo hello; sleep 0.2", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      const peek = await manager.peekOutput(result.processId, { fromOffset: 0 });
      expect(peek.success).toBe(true);
      if (!peek.success) return;
      expect(peek.output).toContain("hello");

      // peekOutput should not affect getOutput's cursor
      const output = await manager.getOutput(result.processId, undefined, undefined, 1);
      expect(output.success).toBe(true);
      if (!output.success) return;
      expect(output.output).toContain("hello");
    }, 30_000);
  });

  describe("integration: spawn and getOutput", () => {
    it("should retrieve output after spawn using same manager instance", async () => {
      // This test verifies the core workflow: spawn -> getOutput
      // Both must use the SAME manager instance

      // Spawn process that produces output
      const result = await manager.spawn(runtime, testWorkspaceId, "echo 'hello from bg'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Wait for output using the SAME manager (avoid sleep-based flakiness)
      const output = await manager.getOutput(result.processId, undefined, undefined, 2);
      expect(output.success).toBe(true);
      if (!output.success) return;

      expect(output.output).toContain("hello from bg");
    });

    it("should read from offset 0 on first call even if file already has content", async () => {
      // Spawn a process that writes output immediately
      const result = await manager.spawn(runtime, testWorkspaceId, "echo 'initial output'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Verify the file has content
      const outputPath = path.join(result.outputDir, "output.log");
      const fileContent = await fs.readFile(outputPath, "utf-8");
      expect(fileContent).toContain("initial output");

      // Now call getOutput - first call should read from offset 0
      const output = await manager.getOutput(result.processId);
      expect(output.success).toBe(true);
      if (!output.success) return;

      // Should have the output even though some time has passed
      expect(output.output).toContain("initial output");
    });

    it("DEBUG: verifies outputDir from spawn matches getProcess", async () => {
      // Verify that outputDir returned from spawn is the same as what getProcess returns
      const result = await manager.spawn(runtime, testWorkspaceId, "echo 'verify test'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      const proc = await manager.getProcess(result.processId);
      expect(proc).not.toBeNull();

      // CRITICAL: outputDir from spawn MUST match outputDir from getProcess
      expect(proc!.outputDir).toBe(result.outputDir);

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Verify file exists at the expected path
      const outputPath = path.join(result.outputDir, "output.log");
      const content = await fs.readFile(outputPath, "utf-8");
      expect(content).toContain("verify test");

      // Now getOutput should return the content
      const output = await manager.getOutput(result.processId);
      expect(output.success).toBe(true);
      if (output.success) {
        expect(output.output).toContain("verify test");
      }
    }, 30_000);

    it("should work when spawned via bash tool and read via bash_output tool", async () => {
      // This simulates the exact flow in the real system:
      // 1. bash tool with run_in_background=true spawns process
      // 2. bash_output tool reads output

      const tempDir = new TestTempDir("test-bg-integration");

      // Create shared config with the SAME manager instance
      const config = createTestToolConfig(tempDir.path, {
        workspaceId: testWorkspaceId,
        sessionsDir: tempDir.path,
      });
      config.backgroundProcessManager = manager;
      config.runtime = runtime;

      // Create bash tool and spawn background process
      const bashTool = createBashTool(config);
      const spawnResult = (await bashTool.execute!(
        { script: "echo 'hello from integration test'", run_in_background: true },
        { toolCallId: "test", messages: [], context: undefined }
      )) as BashToolResult;

      expect(spawnResult).toBeDefined();
      expect(spawnResult.success).toBe(true);
      expect("backgroundProcessId" in spawnResult).toBe(true);

      // Type narrowing for background process result
      if (!("backgroundProcessId" in spawnResult)) {
        throw new Error("Expected background process result");
      }
      const processId: string = spawnResult.backgroundProcessId;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      const spawned = await manager.getProcess(processId);
      expect(spawned).not.toBeNull();
      if (!spawned) return;
      expect(await readExitCodeWhenWritten(spawned.outputDir)).toBe("0");

      // Create bash_output tool and read output
      const outputTool = createBashOutputTool(config);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const rawOutputResult = await outputTool.execute!(
        { process_id: processId },
        { toolCallId: "test2", messages: [], context: undefined }
      );

      const outputResult = rawOutputResult as BashOutputToolResult;

      expect(outputResult).toBeDefined();

      // This is the key assertion - should succeed AND have content
      expect(outputResult.success).toBe(true);
      if (outputResult.success) {
        expect(outputResult.output).toContain("hello from integration test");
      } else {
        throw new Error(`bash_output failed: ${outputResult.error}`);
      }

      tempDir[Symbol.dispose]();
    });

    it("should fail to get output if using different manager instance", async () => {
      // This test documents what happens if manager instances differ
      // (which would be a bug in the real system)

      // Spawn with first manager
      const result = await manager.spawn(runtime, testWorkspaceId, "echo 'test'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Create a DIFFERENT manager instance
      const otherManager = new BackgroundProcessManager(bgOutputDir);

      // Trying to get output from different manager should fail
      // because the process isn't in its internal map
      const output = await otherManager.getOutput(result.processId);
      expect(output.success).toBe(false);
      if (!output.success) {
        expect(output.error).toContain("Process not found");
      }
    });
  });

  describe("exit_code file", () => {
    it("should write exit_code file when process exits", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "exit 42", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("42");
    });
  });

  describe("hasOrphanedRunningBackgroundProcesses", () => {
    // Unique per run: the probe scans the real durable spawn layout (/tmp/mux-bashes/<ws>),
    // which is shared machine-wide, so collisions with other runs must be impossible.
    const orphanWorkspaceId = `orphan-ws-${testRunId}-${process.pid}`;
    const workspaceDir = localBgWorkspaceDir(orphanWorkspaceId);

    afterEach(async () => {
      await manager.cleanup(orphanWorkspaceId);
      await fs.rm(workspaceDir, { recursive: true, force: true });
    });

    async function writeSpawnRecord(
      processName: string,
      meta: { pid: number; status: string } | string,
      options?: { exitCode?: string }
    ): Promise<void> {
      const processDir = path.join(workspaceDir, processName);
      await fs.mkdir(processDir, { recursive: true });
      await fs.writeFile(
        path.join(processDir, "meta.json"),
        typeof meta === "string" ? meta : JSON.stringify(meta)
      );
      if (options?.exitCode != null) {
        await fs.writeFile(path.join(processDir, "exit_code"), options.exitCode);
      }
    }

    it("returns false when the workspace has no spawn records", async () => {
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("reports empty records as unknown instead of verified running processes", async () => {
      const recordPath = path.join(workspaceDir, "empty-record");
      await fs.mkdir(recordPath, { recursive: true });

      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toMatchObject([
        {
          workspaceId: orphanWorkspaceId,
          processId: "empty-record",
          recordPath,
          state: "unknown",
        },
      ]);
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);
    });

    it("reports live records even when an unknown record appears first", async () => {
      await fs.mkdir(path.join(workspaceDir, "a-empty-record"), { recursive: true });
      await writeSpawnRecord("z-survivor", { pid: process.pid, status: "running" });

      const blockers = await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId);
      expect(blockers).toHaveLength(2);
      expect(blockers.find((blocker) => blocker.processId === "z-survivor")?.state).toBe("running");
    });

    it.each([process.ppid, process.pid])("ignores a record after PID reuse (%s)", async (pid) => {
      if (process.platform !== "linux") return;
      const recordPath = path.join(workspaceDir, "reused-pid");
      await fs.mkdir(recordPath, { recursive: true });
      await fs.writeFile(
        path.join(recordPath, "meta.json"),
        JSON.stringify({
          pid,
          status: "running",
          identity: { ...getSelfIdentity(), birth: "linux-ticks:0" },
        })
      );

      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toEqual([]);
    });

    it("keeps unknown PID-domain evidence unknown even when that host PID exists", async () => {
      if (process.platform !== "linux") return;
      await writeSpawnRecord(
        "unknown-domain",
        JSON.stringify({
          pid: process.pid,
          status: "running",
          identity: { ...getSelfIdentity(), pidNs: null },
        })
      );
      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toMatchObject([
        { processId: "unknown-domain", state: "unknown" },
      ]);
    });

    it("clears a record from a retired boot without probing an unrelated host PID", async () => {
      if (process.platform !== "linux") return;
      await writeSpawnRecord(
        "retired-boot",
        JSON.stringify({
          pid: process.pid,
          status: "running",
          identity: { ...getSelfIdentity(), bootId: "previous-boot" },
        })
      );
      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toEqual([]);
    });

    it("reports matching local identity as running", async () => {
      // This backend owns no orphan command. Use another live process for the running case.
      await writeSpawnRecord(
        "matching-identity",
        JSON.stringify({
          pid: process.ppid,
          status: "running",
          identity: { ...getSelfIdentity(), birth: linuxBirth(process.ppid) },
        })
      );
      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toMatchObject([
        { processId: "matching-identity", state: "running" },
      ]);
    });

    it("keeps an invalid process status unknown", async () => {
      await writeSpawnRecord("invalid-status", { pid: process.pid, status: "invalid" });
      expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toMatchObject([
        { processId: "invalid-status", state: "unknown" },
      ]);
    });

    it("detects an untracked running record with a live PID", async () => {
      // This test process itself is the "surviving child": alive and unknown to the manager,
      // exactly what an unclean app restart leaves behind.
      await writeSpawnRecord("survivor", { pid: process.pid, status: "running" });

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);
    });

    it("trusts the exit trap over the stale running status", async () => {
      // A crash freezes meta.json at "running", but the wrapper's exit trap still writes
      // exit_code when the process later exits — that must clear the gate even if the PID
      // was recycled by another live process.
      await writeSpawnRecord(
        "exited-after-crash",
        { pid: process.pid, status: "running" },
        {
          exitCode: "0",
        }
      );

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("ignores running records whose PID is dead", async () => {
      // SIGKILL (or a reboot) skips the exit trap: no exit_code file, but the PID is gone.
      const dead = spawnSync("true");
      expect(dead.pid).toBeGreaterThan(1);
      await writeSpawnRecord("killed-by-crash", { pid: dead.pid, status: "running" });

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("ignores non-running and marker-settled records", async () => {
      await writeSpawnRecord("clean-exit", { pid: process.pid, status: "exited" });
      // A migrated process (pid 0) whose in-process handle wrote the exit marker is settled.
      await writeSpawnRecord("migrated-exited", { pid: 0, status: "running" }, { exitCode: "0" });

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("probes remote spawn records through the runtime before a Coder stop", async () => {
      // The remote-like runtime executes the probe locally against the same /tmp layout the
      // records were written to, so PID semantics match the probe's namespace.
      const remote = createRemoteLikeRuntime(new LocalRuntime(process.cwd()));

      // No records at all: clear.
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(false)
      );

      // A markerless, meta-less directory (preserved ambiguous/transport-failure spawn)
      // cannot prove its process exited: unsettled.
      await fs.mkdir(path.join(workspaceDir, "ambiguous"), { recursive: true });
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(true)
      );
      await fs.rm(path.join(workspaceDir, "ambiguous"), { recursive: true, force: true });

      // Running record with a live PID (this test process): unsettled.
      await writeSpawnRecord("remote-survivor", { pid: process.pid, status: "running" });
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(true)
      );

      // The exit trap settles it even though the stale status still says running.
      await fs.writeFile(path.join(workspaceDir, "remote-survivor", "exit_code"), "0");
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(false)
      );
      await fs.rm(path.join(workspaceDir, "remote-survivor"), { recursive: true, force: true });

      // Running record whose PID is dead (SIGKILL/reboot skipped the trap): settled.
      const dead = spawnSync("true");
      expect(dead.pid).toBeGreaterThan(1);
      await writeSpawnRecord("remote-killed", { pid: dead.pid, status: "running" });
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(false)
      );

      // Display names may legally start with "." (only "." and ".." are rejected), hiding the
      // record dir from a bare "*/" glob — a live dot-named job must still report unsettled.
      await writeSpawnRecord(".hidden-survivor", { pid: process.pid, status: "running" });
      expect(await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId)).toEqual(
        Ok(true)
      );
      await fs.rm(path.join(workspaceDir, ".hidden-survivor"), { recursive: true, force: true });

      // A root that exists but is not a directory (torn/replaced state) proves nothing about
      // records beneath the expected layout: probe error, never CLEAR.
      await fs.rm(workspaceDir, { recursive: true, force: true });
      await fs.writeFile(workspaceDir, "not a directory");
      const nonDirProbe = await manager.hasUnsettledRemoteSpawnRecords(remote, orphanWorkspaceId);
      expect(nonDirProbe.success).toBe(false);
      await fs.rm(workspaceDir, { force: true });
      await fs.mkdir(workspaceDir, { recursive: true });

      // An unreadable/unsearchable root would leave the shell glob unmatched and read as
      // CLEAR while records may sit beneath it — must fail the probe closed instead.
      // kill/access semantics differ for uid 0 (root reads anything), so skip there.
      if (process.getuid?.() !== 0) {
        await writeSpawnRecord("hidden-by-perms", { pid: process.pid, status: "running" });
        await fs.chmod(workspaceDir, 0o000);
        try {
          const unreadableProbe = await manager.hasUnsettledRemoteSpawnRecords(
            remote,
            orphanWorkspaceId
          );
          expect(unreadableProbe.success).toBe(false);
        } finally {
          await fs.chmod(workspaceDir, 0o755);
        }
      }
    });

    // A record that exits with its process group (process_group marker), its ID the record's
    // PID: what a crash leaves of a bash-only call whose & processes outlive its shell.
    describe("a record that exits with its process group", () => {
      const groups: number[] = [];
      afterEach(() => {
        for (const pgid of groups.splice(0)) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {
            // Drained.
          }
        }
      });

      /** A process group whose leader exited while its sleep runs on, or whose leader runs. */
      async function startGroup(leaderExits: boolean): Promise<number> {
        const script = leaderExits ? "sleep 30 & exit 0" : "sleep 30";
        const leader = spawn("bash", ["-c", script], { detached: true, stdio: "ignore" });
        assert(leader.pid != null, "spawn failed");
        groups.push(leader.pid);
        if (leaderExits) await new Promise((resolve) => leader.once("exit", resolve));
        return leader.pid;
      }

      async function writeGroupRecord(name: string, pid: number, identity: object) {
        await writeSpawnRecord(name, JSON.stringify({ pid, status: "running", identity }), {
          exitCode: "0",
        });
        await fs.writeFile(path.join(workspaceDir, name, "process_group"), "");
      }

      // Both writers opened meta.json with O_TRUNC before either wrote. The shorter exit
      // record overwrote just the start of the running record, leaving part of displayName.
      async function writeOverlappingMigration(pid: number) {
        const displayName = "Run the workspace checks and report any failures";
        const id = `${displayName} (2)`;
        const common = {
          id,
          pid,
          identity: { ...getSelfIdentity(), birth: linuxBirth(pid) },
          script: "echo '✓'",
          startTime: 1700000000000,
        };
        const running = JSON.stringify({ ...common, status: "running", displayName }, null, 2);
        const exited = JSON.stringify(
          { ...common, status: "exited", exitCode: 0, exitTime: common.startTime + 1 },
          null,
          2
        );
        const bytes = Buffer.from(running);
        bytes.write(exited);
        await writeSpawnRecord(id, bytes.toString(), { exitCode: "0" });
        await fs.writeFile(path.join(workspaceDir, id, "process_group"), "");
        return path.join(workspaceDir, id);
      }

      it("recovers an overlapping migration write only with its exit marker and exact tail", async () => {
        const dir = await writeOverlappingMigration(spawnSync("true").pid);
        const blockers = () => manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId);
        expect(await blockers()).toEqual([]);
        await fs.unlink(path.join(dir, "exit_code"));
        expect(await blockers()).toMatchObject([{ state: "unknown" }]);
        await fs.writeFile(path.join(dir, "exit_code"), "0");
        await fs.appendFile(path.join(dir, "meta.json"), "other data");
        expect(await blockers()).toMatchObject([{ state: "unknown" }]);
      });

      it("still blocks on a surviving child after an overlapping migration write", async () => {
        await writeOverlappingMigration(await startGroup(true));
        expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toMatchObject(
          [{ state: "running" }]
        );
      });

      // A crash between the spawn and its meta.json leaves the wrapper's exit marker as the only
      // settlement proof, as for any spawn: the record must not stay unknown after the exit.
      it("is settled by its exit marker when a crash came before its meta.json", async () => {
        const result = await spawnProcess(new LocalRuntime(process.cwd()), "exit 0", {
          cwd: process.cwd(),
          workspaceId: orphanWorkspaceId,
          processId: "crash-before-meta",
          waitForProcessGroup: true,
        });
        assert(result.success, "spawn failed");
        await readExitCodeWhenWritten(result.outputDir);

        expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toEqual([]);
      });

      it("settles an orphan with a reaped leader only after its last child exits", async () => {
        const pid = await startGroup(true);
        const identity = { ...getSelfIdentity(), birth: linuxBirth(pid) };
        const recover = () =>
          manager.killOrphanRecord("reaped-leader", workspaceDir, { pid, identity, startTime: 0 });

        expect(await recover()).toBe("unknown");
        expect(await psGroupMembers(pid)).not.toEqual([]);
        process.kill(-pid, "SIGKILL");
        await waitForCondition(async () => (await psGroupMembers(pid)).length === 0);
        expect(await recover()).toBe("settled");
      });

      // The official Docker image runs Xum as PID 1 with no init, so an orphaned leader stays a
      // zombie after its group drained.
      it("is settled when its group drained and its leader is a zombie", async () => {
        if (process.platform !== "linux") return;
        const pidFile = path.join(os.tmpdir(), `zombie-leader-${randomUUID()}`);
        // The leader runs in a group of its own (set -m) under a parent that never reaps it.
        const parent = spawn(
          "bash",
          ["-c", `set -m; sleep 0.3 & echo $! > ${shellQuote(pidFile)}; exec sleep 30`],
          { detached: true, stdio: "ignore" }
        );
        assert(parent.pid != null, "spawn failed");
        groups.push(parent.pid);
        try {
          const written = () => fs.readFile(pidFile, "utf8").catch(() => "");
          await waitForCondition(async () => (await written()).trim() !== "", { timeoutMs: 5_000 });
          const leader = Number((await fs.readFile(pidFile, "utf8")).trim());
          const identity = { ...getSelfIdentity(), birth: linuxBirth(leader) };
          await waitForCondition(
            async () =>
              (await fs.readFile(`/proc/${leader}/stat`, "utf8")).split(") ")[1]?.startsWith("Z"),
            { timeoutMs: 5_000 }
          );
          await writeGroupRecord("zombie-leader", leader, identity);

          expect(await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId)).toEqual([]);
        } finally {
          await fs.rm(pidFile, { force: true });
        }
      });

      it.each([
        ["blocks while its leader runs", false, {}, "running"],
        ["blocks while its group runs after its leader exited", true, {}, "running"],
        // The group of a retired boot is gone, whatever group now has that ID.
        ["is settled when it names another boot", true, { bootId: "previous-boot" }, undefined],
        // The ID of a live group is never a new process's PID: its leader's PID was reused.
        ["is settled when a new process holds its leader's PID", false, { birth: "x" }, undefined],
      ] as const)("%s", async (_case, leaderExits, identityChange, state) => {
        if (process.platform !== "linux") return;
        const pgid = await startGroup(leaderExits);
        const identity = { ...getSelfIdentity(), birth: linuxBirth(pgid), ...identityChange };
        await writeGroupRecord("group-record", pgid, identity);

        const blockers = await manager.getOrphanedBackgroundProcessBlockers(orphanWorkspaceId);
        expect(blockers.map((blocker) => blocker.state)).toEqual(state == null ? [] : [state]);
      });
    });

    it("treats running records under extra record dirs as live without host PID probes", async () => {
      // Devcontainer records (passed via extraRecordDirs) carry container-namespace PIDs: a
      // host ESRCH proves nothing about the container process, so a running record without
      // an exit marker must fail closed instead of trusting the host PID probe.
      const extraRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bg-extra-root-"));
      try {
        const dead = spawnSync("true");
        expect(dead.pid).toBeGreaterThan(1);
        const processDir = path.join(extraRoot, "container-survivor");
        await fs.mkdir(processDir, { recursive: true });
        await fs.writeFile(
          path.join(processDir, "meta.json"),
          JSON.stringify({ pid: dead.pid, status: "running" })
        );

        // Host layout is empty, and the same record under the HOST root would read as dead.
        expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
        expect(
          await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId, {
            extraRecordDirs: [extraRoot],
          })
        ).toBe(true);

        // The exit trap still settles extra-root records.
        await fs.writeFile(path.join(processDir, "exit_code"), "0");
        expect(
          await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId, {
            extraRecordDirs: [extraRoot],
          })
        ).toBe(false);
      } finally {
        await fs.rm(extraRoot, { recursive: true, force: true });
      }
    });

    it("fails closed on untracked migrated records without an exit marker", async () => {
      // Migrated processes record pid 0 (unprobeable) and their exit marker is written by
      // the in-process handle: after an unclean shutdown the child may survive with nothing
      // left to prove it exited, so the gate must refuse rather than skip.
      await writeSpawnRecord("migrated-survivor", { pid: 0, status: "running" });

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);
    });

    it("skips migrated records only after their initial write completes", async () => {
      await writeSpawnRecord("migrated-live", { pid: 0, status: "running" });
      // While Xum runs, the migrated process is tracked in-memory under the same ID (the
      // record's directory name); the in-memory live-activity gates own it, so the probe
      // must not double-report it as a crash orphan.
      const write = Promise.withResolvers<void>();
      const stubHandle: BackgroundHandle = {
        outputDir: path.join(workspaceDir, "migrated-live"),
        getExitCode: () => Promise.resolve(null),
        exitedBySignal: () => Promise.resolve(false),
        terminate: () => Promise.resolve(),
        dispose: () => Promise.resolve(),
        writeMeta: () => write.promise,
        getOutputFileSize: () => Promise.resolve(0),
        readOutput: () => Promise.resolve({ content: "", newOffset: 0, fileSize: 0 }),
      };
      const registration = manager.registerMigratedProcess(
        stubHandle,
        "migrated-live",
        orphanWorkspaceId,
        "echo hi",
        path.join(workspaceDir, "migrated-live"),
        "migrated-live"
      );

      // An immediate status refresh must not start a competing exit write.
      try {
        expect(await manager.getProcess("migrated-live")).toBeNull();
      } finally {
        write.resolve();
        await registration;
      }
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("fails closed on unreadable records without an exit marker", async () => {
      // A crash mid-write can truncate meta.json while the detached process survives; an
      // unreadable record cannot prove the process exited, so only the exit marker clears it.
      await writeSpawnRecord("torn-write", '{"pid": 12');

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);

      await fs.writeFile(path.join(workspaceDir, "torn-write", "exit_code"), "137");
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("aborts the spawn (and self-heals the record) when meta.json cannot be persisted", async () => {
      // Fail exactly the meta.json heredoc write; every other exec (spawn, terminate)
      // proceeds normally. Proxy keeps original-receiver calls so runtime internals work.
      const proxyHandler: ProxyHandler<Runtime> = {
        get(target, prop, receiver) {
          if (prop === "exec") {
            const failingExec: Runtime["exec"] = (command, options) => {
              if (command.includes("METAEOF")) {
                throw new Error("injected meta write failure");
              }
              return target.exec(command, options);
            };
            return failingExec;
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === "function") {
            return (value as (...args: unknown[]) => unknown).bind(target);
          }
          return value;
        },
      };
      const failingRuntime = new Proxy(runtime, proxyHandler);

      const result = await manager.spawn(failingRuntime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "unrecordable",
      });

      // Without a durable spawn record the crash-orphan gate could never see this process
      // after a restart, so the spawn must fail closed instead of running unrecorded.
      expect(result.success).toBe(false);
      expect(await manager.getProcess("unrecordable")).toBeNull();
      // The abort terminated the process, which wrote the exit marker — so the markerless
      // unreadable-record probe reads the leftover directory as exited, not as an orphan.
      const exitMarker = await fs.readFile(
        path.join(workspaceDir, "unrecordable", "exit_code"),
        "utf-8"
      );
      expect(exitMarker.length).toBeGreaterThan(0);
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("fails closed when the spawn-record directory is unreadable", async () => {
      // chmod-based EACCES cannot be provoked when running as root (e.g. some CI containers).
      if (process.getuid?.() === 0) return;
      await writeSpawnRecord("settled", { pid: process.pid, status: "exited" });
      await fs.chmod(workspaceDir, 0o000);
      try {
        // Records exist but cannot be read: absence of a surviving process is unprovable, so
        // the gate must refuse rather than let a snapshot archive proceed blind.
        expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);
      } finally {
        await fs.chmod(workspaceDir, 0o755);
      }
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });

    it("allocates distinct directories for concurrent same-name spawns", async () => {
      // Both spawns pass the in-memory allocator before either registers; the synchronous
      // reservation must still keep their directories (and meta.json/exit_code) disjoint,
      // or the first exit would settle the shared record under the other process.
      const [a, b] = await Promise.all([
        manager.spawn(runtime, orphanWorkspaceId, "sleep 2", {
          cwd: process.cwd(),
          displayName: "dup",
        }),
        manager.spawn(runtime, orphanWorkspaceId, "sleep 2", {
          cwd: process.cwd(),
          displayName: "dup",
        }),
      ]);
      expect(a.success).toBe(true);
      expect(b.success).toBe(true);
      if (!a.success || !b.success) return;
      expect(a.processId).not.toBe(b.processId);
      expect(a.outputDir).not.toBe(b.outputDir);
    });

    it("does not reuse a surviving orphan's directory for a same-name spawn", async () => {
      await writeSpawnRecord("survivor", { pid: process.pid, status: "running" });

      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "survivor",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      // The in-memory allocator resets across restarts, so the disk pass must skip the
      // survivor's directory: sharing it would hand both processes one exit_code/meta.json
      // and settle the survivor's record once the new process exits.
      expect(result.processId).toBe("survivor (2)");
      const survivorMeta = parseSpawnRecordMeta(
        await fs.readFile(path.join(workspaceDir, "survivor", "meta.json"), "utf-8")
      );
      expect(survivorMeta?.pid).toBe(process.pid);
      // The survivor still trips the crash-orphan gate even while the new process runs.
      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(true);
    });

    it("does not reuse a settled record directory from a previous session", async () => {
      // Process IDs are display-name based and deduplicated only in memory, so after a
      // restart a new spawn could land in a prior session's directory whose exit trap already
      // wrote exit_code. Settled directories are never reused (the other backend may still
      // track them, #4882), so the new process gets a fresh directory and the stale marker
      // can neither flip it to "exited" nor hide it from crash-orphan gating.
      const displayName = "reused-name";
      const processDir = path.join(workspaceDir, displayName);
      await fs.mkdir(processDir, { recursive: true });
      await fs.writeFile(path.join(processDir, "exit_code"), "0");

      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 2", {
        cwd: process.cwd(),
        displayName,
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.outputDir).not.toBe(processDir);
      expect(await fs.readFile(path.join(processDir, "exit_code"), "utf-8")).toBe("0");
      const processes = await manager.list(orphanWorkspaceId);
      expect(processes.find((p) => p.id === result.processId)?.status).toBe("running");
    });

    // #4893: records settled long enough ago are pruned so reused names stop growing suffixes.
    const settledLongAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    it("reuses the name of a record settled more than a day ago", async () => {
      const processDir = path.join(workspaceDir, "dev");
      await writeSpawnRecord("dev", { pid: 999_999, status: "exited" }, { exitCode: "0" });
      await fs.writeFile(path.join(processDir, "output.log"), "old output\n");
      for (const file of ["exit_code", "meta.json"]) {
        await fs.utimes(path.join(processDir, file), settledLongAgo, settledLongAgo);
      }

      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "dev",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.processId).toBe("dev");
      expect(result.outputDir).toBe(processDir);
      const processes = await manager.list(orphanWorkspaceId);
      expect(processes.find((p) => p.id === "dev")?.status).toBe("running");
      expect(await fs.readFile(path.join(processDir, "output.log"), "utf-8")).not.toContain(
        "old output"
      );
    });

    it("keeps a record whose old exit its owner has only just observed", async () => {
      // The owner rewrites meta.json when it observes the exit (possibly long after exit_code
      // was written) and then reads the output, so the recent meta.json write protects it.
      await writeSpawnRecord("dev", { pid: 999_999, status: "exited" }, { exitCode: "0" });
      const markerPath = path.join(workspaceDir, "dev", "exit_code");
      await fs.utimes(markerPath, settledLongAgo, settledLongAgo);

      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "dev",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.processId).toBe("dev (2)");
      expect(await fs.readFile(markerPath, "utf-8")).toBe("0");
    });

    // The prune age compares file mtimes, which the OS stamps on the wall clock, so it must
    // read the wall clock too (#7282). The TestClock starts months before wall time and the
    // second test sets it days ahead, so a HostClock read would flip both outcomes.
    it("prunes an old settled record under a TestClock behind wall time", async () => {
      const clock = makeTestEffectRunner();
      const clocked = new BackgroundProcessManager(bgOutputDir, clock.hostClock);
      try {
        const processDir = path.join(workspaceDir, "dev");
        await writeSpawnRecord("dev", { pid: 999_999, status: "exited" }, { exitCode: "0" });
        for (const file of ["exit_code", "meta.json"]) {
          await fs.utimes(path.join(processDir, file), settledLongAgo, settledLongAgo);
        }

        const result = await clocked.spawn(runtime, orphanWorkspaceId, "sleep 5", {
          cwd: process.cwd(),
          displayName: "dev",
        });
        if (!result.success) throw new Error(result.error);
        expect(result.processId).toBe("dev");
      } finally {
        await clocked.cleanup(orphanWorkspaceId);
        await clock.dispose();
      }
    });

    it("keeps a freshly settled record after the TestClock moves days ahead", async () => {
      const clock = makeTestEffectRunner();
      const clocked = new BackgroundProcessManager(bgOutputDir, clock.hostClock);
      try {
        await writeSpawnRecord("dev", { pid: 999_999, status: "exited" }, { exitCode: "0" });
        await clock.setTime(Date.now() + 2 * 24 * 60 * 60 * 1000);

        const result = await clocked.spawn(runtime, orphanWorkspaceId, "sleep 5", {
          cwd: process.cwd(),
          displayName: "dev",
        });
        if (!result.success) throw new Error(result.error);
        expect(result.processId).toBe("dev (2)");
        expect(await fs.readFile(path.join(workspaceDir, "dev", "exit_code"), "utf-8")).toBe("0");
      } finally {
        await clocked.cleanup(orphanWorkspaceId);
        await clock.dispose();
      }
    });

    it("keeps a record whose owner records the exit while the probe reads meta.json", async () => {
      await writeSpawnRecord("dev", { pid: 999_999, status: "running" }, { exitCode: "0" });
      const metaPath = path.join(workspaceDir, "dev", "meta.json");
      for (const file of ["exit_code", "meta.json"]) {
        await fs.utimes(path.join(workspaceDir, "dev", file), settledLongAgo, settledLongAgo);
      }
      // The owner observes the old exit and rewrites meta.json right as the probe reads it.
      const realReadFile = fs.readFile;
      const readSpy = spyOn(fs, "readFile").mockImplementation((async (
        ...args: Parameters<typeof fs.readFile>
      ) => {
        if (args[0] === metaPath) {
          await fs.writeFile(metaPath, JSON.stringify({ pid: 999_999, status: "exited" }));
        }
        return realReadFile(...args);
      }) as typeof fs.readFile);
      try {
        const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
          cwd: process.cwd(),
          displayName: "dev",
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.processId).toBe("dev (2)");
      } finally {
        readSpy.mockRestore();
      }
    });

    it("keeps an old settled record whose meta.json still reads running", async () => {
      // The exit marker is there, but the owning backend has not observed the exit yet (its
      // in-memory status is still running), so its later terminate() would write exit_code
      // and meta.json into the directory. Reusing it would stamp the new process as exited.
      await writeSpawnRecord("dev", { pid: 999_999, status: "running" }, { exitCode: "0" });
      const markerPath = path.join(workspaceDir, "dev", "exit_code");
      await fs.utimes(markerPath, settledLongAgo, settledLongAgo);

      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "dev",
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.processId).toBe("dev (2)");
      expect(await fs.readFile(markerPath, "utf-8")).toBe("0");
    });

    it("skips processes the manager still tracks", async () => {
      // A live tracked process writes the same durable "running" record an orphan would,
      // but in-memory gates already cover it — the probe must not double-report it.
      const result = await manager.spawn(runtime, orphanWorkspaceId, "sleep 5", {
        cwd: process.cwd(),
        displayName: "tracked",
      });
      expect(result.success).toBe(true);

      expect(await manager.hasOrphanedRunningBackgroundProcesses(orphanWorkspaceId)).toBe(false);
    });
  });

  describe("line-buffered filtering", () => {
    it("should only filter complete lines, not fragments", async () => {
      // Process that outputs lines that should be filtered and one that shouldn't
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        // Output lines: some with 'progress', one without
        "echo 'progress 1'; echo 'progress 2'; echo 'FINAL RESULT'",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Filter out lines containing 'progress', should only get 'FINAL RESULT'
      const output = await manager.getOutput(result.processId, "progress", true, 0.5);
      expect(output.success).toBe(true);
      if (!output.success) return;
      expect(output.output).toContain("FINAL RESULT");
      expect(output.output).not.toContain("progress");
    });

    it("should buffer incomplete lines across calls", async () => {
      // Process that outputs progress lines
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "echo 'progress: 50%'; sleep 0.1; echo 'progress: 100%'; echo 'DONE'",
        { cwd: process.cwd(), displayName: "test" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // The wrapper writes the exit code after the output: wait for it, not a fixed delay.
      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Filter out progress lines, should only get 'DONE'
      const output = await manager.getOutput(result.processId, "progress", true, 0.5);
      expect(output.success).toBe(true);
      if (!output.success) return;
      expect(output.output).toContain("DONE");
      expect(output.output).not.toContain("progress");
    });

    it("should include incomplete line on process exit", async () => {
      // Process that exits without final newline
      const result = await manager.spawn(runtime, testWorkspaceId, "printf 'no newline at end'", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      const output = await manager.getOutput(result.processId, undefined, undefined, 0.5);
      expect(output.success).toBe(true);
      if (!output.success) return;
      expect(output.output).toContain("no newline at end");
      expect(output.status).not.toBe("running");
    });
  });

  describe("polling detection", () => {
    it("should return note after 3+ calls without filter_exclude on running process", async () => {
      // Long-running process
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "while true; do echo 'tick'; sleep 0.5; done",
        { cwd: process.cwd(), displayName: "test", timeoutSecs: 30 }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // First two calls should not have a note
      const output1 = await manager.getOutput(result.processId, undefined, undefined, 0.1);
      expect(output1.success).toBe(true);
      if (!output1.success) return;
      expect(output1.note).toBeUndefined();

      const output2 = await manager.getOutput(result.processId, undefined, undefined, 0.1);
      expect(output2.success).toBe(true);
      if (!output2.success) return;
      expect(output2.note).toBeUndefined();

      // Third call should have the suggestion note
      const output3 = await manager.getOutput(result.processId, undefined, undefined, 0.1);
      expect(output3.success).toBe(true);
      if (!output3.success) return;
      expect(output3.note).toContain("filter_exclude");
      expect(output3.note).toContain("3+ times");
    });

    it("should return better pattern note when filter_exclude is used but still polling", async () => {
      const result = await manager.spawn(
        runtime,
        testWorkspaceId,
        "while true; do echo 'tick'; sleep 0.5; done",
        { cwd: process.cwd(), displayName: "test", timeoutSecs: 30 }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      // Make 3+ calls with filter_exclude - should get "better pattern" note
      let lastNote: string | undefined;
      for (let i = 0; i < 4; i++) {
        const output = await manager.getOutput(result.processId, "nomatch", true, 0.1);
        expect(output.success).toBe(true);
        if (!output.success) return;
        lastNote = output.note;
      }
      // Should get the "better pattern" note since we're using filter_exclude but still polling
      expect(lastNote).toContain("filter_exclude but still polling");
      expect(lastNote).toContain("broader pattern");
    });

    it("should NOT return note when process has exited", async () => {
      const result = await manager.spawn(runtime, testWorkspaceId, "echo done; exit 0", {
        cwd: process.cwd(),
        displayName: "test",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;

      expect(await readExitCodeWhenWritten(result.outputDir)).toBe("0");

      // Make 3+ calls on exited process
      for (let i = 0; i < 4; i++) {
        const output = await manager.getOutput(result.processId, undefined, undefined, 0.1);
        expect(output.success).toBe(true);
        if (!output.success) return;
        // Should not get note since process is not running
        expect(output.note).toBeUndefined();
      }
    });
  });
});
