// A delegated workspace turn (task kind "workspace") runs in a target with no parent workspace: a
// root workspace, or one the turn created. A bash-only target waits for a background job it
// started (`&`, async_after_ms) by ending its turn, as a sub-agent does: the job's exit wake
// continues the delegated turn. So the turn that ends while its job runs is no reply yet: the
// owner gets the reply once the job is done, as from a sub-agent (the reactivated child's rows in
// taskService.ownProcessHold.test.ts are this file's anchor). Only the delegated turn's own
// exit-wake jobs hold it, and only its own turns are held: the target is also the user's
// workspace, whose own turns and jobs owe the owner nothing.
import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  BASH_ONLY_REPORT_HOLD_MS,
  BASH_ONLY_REPORT_HOLD_NUDGES,
} from "@/common/constants/toolLimits";
import { createMuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import assert from "@/common/utils/assert";
import type { Config } from "@/node/config";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import {
  BackgroundProcessManager,
  type RunningExitWakeProcess,
} from "@/node/services/backgroundProcessManager";
import type { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  streamAbort,
  streamEnd,
  streamError,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import type { WorkspaceTurnCreateArgs } from "@/node/services/workspaceTurnManager";
import { waitForCondition } from "@/node/services/testDispatchHelpers";
import type { MutexMap } from "@/node/utils/concurrency/mutexMap";
import type { JobActivity } from "@/node/utils/processGroupActivity";

/** The workspace makeWorkspaceTurnCreateMock creates: a root workspace (no parentWorkspaceId). */
const TARGET = "childworkspace";
const HELD_REPLY = "The API check is running; waiting for it.";
/** The model every stream of the target runs (endTargetTurn). */
const TURN_MODEL = "anthropic:claude-sonnet-4-6";

/** `vi` with the fake-timer method bun implements but bun-types does not declare. */
const fakeTimers = vi as typeof vi & { advanceTimersByTime(ms: number): void };

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

function job(startTimeMs: number, processId = "Check API reference"): RunningExitWakeProcess {
  return { processId, pid: 4242, logPath: `/tmp/${processId}/output.log`, startTimeMs };
}

/** A job's processes as readProcessActivity shows them: one that uses no CPU time. */
const QUIET_JOB: JobActivity = {
  cpuMsByPid: new Map([[5000, 0]]),
  cpuIncludesReaped: true,
  fileBytes: new Map(),
};

/** One Xum backend on the test's root: TaskService with the turn manager, as in production. */
function startBackend(
  config: Config,
  options: {
    listing: WorkspaceHost["listRunningExitWakeProcesses"];
    retire?: WorkspaceHost["retireExitWakes"];
    create?: ReturnType<typeof makeWorkspaceTurnCreateMock>;
  }
) {
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService, remove } = createWorkspaceServiceMocks({
    ...(options.create != null ? { create: options.create } : {}),
    sendMessage,
    listRunningExitWakeProcesses: mock(options.listing),
    readProcessActivity: mock(
      (_workspaceId: string, processes: readonly RunningExitWakeProcess[]) =>
        Promise.resolve(processes.map(() => QUIET_JOB))
    ),
    retireExitWakes: mock(options.retire ?? (() => [])),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  return { sendMessage, remove, historyService, taskService };
}

/** A turn of the target ends; its assistant message lands in history first, as a stream's does. */
async function endTargetTurn(
  backend: { taskService: TaskService; historyService: HistoryService },
  messageId: string,
  text: string,
  muxMetadata: ReturnType<typeof workspaceTurnMuxMetadata> | null
) {
  const metadata = {
    model: TURN_MODEL,
    agentId: "exec",
    finishReason: "stop" as const,
    ...(muxMetadata != null ? { muxMetadata } : {}),
  };
  const appended = await backend.historyService.appendToHistory(
    TARGET,
    createMuxMessage(messageId, "assistant", text, metadata)
  );
  assert(appended.success, "the stream's message must reach history");
  await streamEnd(backend.taskService, {
    type: "stream-end",
    workspaceId: TARGET,
    messageId,
    metadata,
    parts: [{ type: "text", text }],
  });
}

/**
 * The owner's backend, with the owner's first delegated turn running in a new root workspace.
 * `listing` stands in for the target's running exit-wake processes (default: `running`).
 */
async function setUp(
  options: {
    listing?: WorkspaceHost["listRunningExitWakeProcesses"];
    retire?: WorkspaceHost["retireExitWakes"];
    /** The first turn's target is disposable, as a workflow step's is. */
    disposable?: boolean;
  } = {}
) {
  const config = await createTestConfig(rootDir);
  stubStableIds(config, ["handle", "turn", "handle2", "turn2"]);
  const { parentId: ownerId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
  const running: RunningExitWakeProcess[] = [];
  const backend = startBackend(config, {
    listing: options.listing ?? ((workspaceId) => (workspaceId === TARGET ? [...running] : [])),
    ...(options.retire != null ? { retire: options.retire } : {}),
    create: makeWorkspaceTurnCreateMock(config, projectPath),
  });
  const { taskService, sendMessage } = backend;
  const locks = (taskService as unknown as { workspaceEventLocks: MutexMap<string> })
    .workspaceEventLocks;
  const settle = async () => {
    await locks.withLock(TARGET, () => Promise.resolve());
    await flushTerminalAttentionDrains(taskService);
  };

  /** The owner delegates a turn to the target (a new one by default). */
  async function delegate(workspace: WorkspaceTurnCreateArgs["workspace"] = { mode: "new" }) {
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: ownerId,
      prompt: "Check the API reference.",
      title: "API check",
      workspace,
    });
    assert(created.success, "the owner must delegate the turn");
    assert(created.data.workspaceId === TARGET, "the turn must run in the root target");
    const handleId = created.data.taskId;
    const record = await workspaceTurnSnapshot(taskService, ownerId, handleId);
    assert(record != null, "the delegated turn's handle must exist");
    const muxMetadata = workspaceTurnMuxMetadata(ownerId, handleId, record.turnId);
    return {
      handleId,
      muxMetadata,
      /** The handle as a backend (this one by default) reads it. */
      snapshot: (reader: TaskService = taskService) =>
        workspaceTurnSnapshot(reader, ownerId, handleId),
      status: async () => (await workspaceTurnSnapshot(taskService, ownerId, handleId))?.status,
      /** What a send that blocks for this turn (`--wait`) prints: the turn's reply. */
      answer: () =>
        workspaceTurnManagerFor(taskService).waitForWorkspaceTurn(handleId, {
          requestingWorkspaceId: ownerId,
          ownerWorkspaceId: ownerId,
          timeoutMs: 24 * 60 * 60_000,
        }),
      /** A turn of the delegated turn ends: its own, a job's wake's, or Xum's. */
      end: async (messageId: string, text: string) => {
        await endTargetTurn(backend, messageId, text, muxMetadata);
        await settle();
      },
    };
  }

  return {
    config,
    taskService,
    running,
    settle,
    delegate,
    ownerId,
    turn: await delegate({
      mode: "new",
      ...(options.disposable === true ? { disposable: true } : {}),
    }),
    /** The workspaces Xum removed. */
    removed: (): unknown[] => backend.remove.mock.calls.map((call: unknown[]) => call[0]),
    /** The user's own turn in the target ends. */
    endUserTurn: async (messageId: string, text: string) => {
      await endTargetTurn(backend, messageId, text, null);
      await settle();
    },
    /** The turns Xum starts in the held target: its nudges while the jobs run. */
    nudges: () =>
      sendMessage.mock.calls.filter(
        ([workspaceId, content]) =>
          workspaceId === TARGET &&
          content.startsWith(BACKGROUND_WORK_WAKE_OPENINGS.ownProcessHoldNudge)
      ),
    /**
     * Xum restarts: this backend dies (its shutdown ended the target's jobs, and its handle locks
     * go stale), and a new backend on the same root recovers at startup.
     */
    restart: async () => {
      const ownerLocks = (
        workspaceTurnManagerFor(taskService) as unknown as {
          turnOwnerLocks: Map<string, () => Promise<void>>;
        }
      ).turnOwnerLocks;
      for (const release of ownerLocks.values()) await release();
      ownerLocks.clear();
      running.length = 0;
      const next = startBackend(await createTestConfig(rootDir), { listing: () => [] });
      await next.taskService.recoverInterruptedTasks();
      return next.taskService;
    },
  };
}

interface JobSpawn {
  exitWake?: boolean;
  delegatedWork?: boolean;
  /** The delegated turn whose stream spawns it, as the bash tool tags it. */
  workspaceTurnHandleId?: string;
}

/**
 * The target's jobs are real (BackgroundProcessManager), spawned as each `spawnJob` says, and
 * cleaned up after `run`. retireExitWakes ends their wakes as WorkspaceService's does: only those
 * of the jobs in its scope.
 */
async function withRealJob(
  run: (
    ctx: Awaited<ReturnType<typeof setUp>>,
    spawnJob: (spawn: JobSpawn) => Promise<string>,
    manager: BackgroundProcessManager
  ) => Promise<void>
): Promise<void> {
  const managerRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "delegated-turn-hold-"));
  const manager = new BackgroundProcessManager(managerRoot);
  try {
    const ctx = await setUp({
      // Every argument goes through: what the listing counts as the turn's own is its to say.
      listing: (...args) => manager.listRunningExitWakeProcesses(...args),
      retire: (workspaceId, scope) => {
        const only =
          scope != null ? manager.listExitWakeScopeProcessIds(workspaceId, scope) : undefined;
        for (const signal of manager.pullMonitorWakeSignals(workspaceId)) {
          if (only?.has(signal.processId) ?? true) {
            manager.cancelExitWake(signal.processId, signal.createdAt);
          }
        }
        return [];
      },
    });
    const spawnJob = async (spawn: JobSpawn) => {
      const spawned = await manager.spawn(new LocalRuntime(process.cwd()), TARGET, "sleep 30", {
        cwd: process.cwd(),
        displayName: "server",
        ...spawn,
      });
      if (!spawned.success) throw new Error(spawned.error);
      expect((await manager.getProcess(spawned.processId))?.status).toBe("running");
      return spawned.processId;
    };
    await run(ctx, spawnJob, manager);
  } finally {
    await manager.cleanup(TARGET);
    await fsPromises.rm(managerRoot, { recursive: true, force: true });
  }
}

describe("TaskService: a delegated workspace turn's own background processes hold its reply", () => {
  test("a reply that ends while the target's job runs waits, and goes out when the turn after the job ends", async () => {
    const { running, turn } = await setUp();
    const answer = turn.answer();
    running.push(job(Date.now()));

    await turn.end("target-waiting", HELD_REPLY);
    expect(await turn.status()).toBe("running");

    // The job exited, and its wake continued the delegated turn.
    running.length = 0;
    await turn.end("target-after-wake", "API reference: 3 broken links.");
    expect(await turn.status()).toBe("completed");
    expect((await answer).reportMarkdown).toBe(HELD_REPLY);
  });

  // Unlike a Stop of Xum's nudge, which sends the held reply, a Stop of the target's own turn ends
  // the delegated turn.
  test("a Stop of the target while its reply is held interrupts the delegated turn", async () => {
    const ctx = await setUp();
    ctx.running.push(job(Date.now()));
    await ctx.turn.end("target-waiting", HELD_REPLY);
    expect(await ctx.turn.status()).toBe("running");

    await streamAbort(ctx.taskService, {
      type: "stream-abort",
      workspaceId: TARGET,
      messageId: "target-after-wake",
      abortReason: "user",
      metadata: {},
    });
    await ctx.settle();
    expect(await ctx.turn.status()).toBe("interrupted");
  });

  // The hold lives in the backend's memory, and the backend's shutdown ends the target's jobs: as
  // for a sub-agent's held reply, startup recovery settles the turn with the reply the hold kept,
  // which history has.
  test("a restart while the reply is held settles the turn with that reply", async () => {
    const ctx = await setUp();
    ctx.running.push(job(Date.now()));
    await ctx.turn.end("target-waiting", HELD_REPLY);
    expect(await ctx.turn.status()).toBe("running");

    const recovered = await ctx.restart();
    const settled = await ctx.turn.snapshot(recovered);
    expect(settled?.status).toBe("completed");
    expect(settled?.reportMarkdown).toBe(HELD_REPLY);
  });

  // Only an exit wake (bash-only) wakes the target to continue the turn: a job without one never
  // ends the wait, so it holds nothing.
  test("a job without an exit wake does not hold the reply", async () => {
    await withRealJob(async (ctx, spawnJob) => {
      await spawnJob({
        exitWake: false,
        delegatedWork: true,
        workspaceTurnHandleId: ctx.turn.handleId,
      });
      await ctx.turn.end("target-final", "The server is up.");
      expect(await ctx.turn.status()).toBe("completed");
    });
  }, 20_000);

  // The user's dev server in the target is no job of the delegated turn's: the turn's reply goes
  // out at once, as before.
  test("a job the user's own turn started does not hold a later delegated turn", async () => {
    await withRealJob(async (ctx, spawnJob) => {
      await ctx.turn.end("target-final", "Docs are fine.");
      expect(await ctx.turn.status()).toBe("completed");
      await spawnJob({ exitWake: true });
      await ctx.endUserTurn("target-for-user", "The dev server runs in the background.");

      const next = await ctx.delegate({ mode: "existing", workspaceId: TARGET });
      await next.end("target-next-final", "The API reference is fine.");
      expect(await next.status()).toBe("completed");
    });
  }, 20_000);

  // The user's dev server runs on after the turn's own job ended: it neither keeps the reply
  // waiting nor loses its own exit wake as the reply goes out.
  test("a held reply goes out once the turn's own job ends, and the user's job keeps its wake", async () => {
    await withRealJob(async (ctx, spawnJob, manager) => {
      await ctx.turn.end("target-final", "Docs are fine.");
      const userJob = await spawnJob({ exitWake: true });
      await ctx.endUserTurn("target-for-user", "The dev server runs in the background.");
      const next = await ctx.delegate({ mode: "existing", workspaceId: TARGET });
      const turnJob = await spawnJob({
        exitWake: true,
        delegatedWork: true,
        workspaceTurnHandleId: next.handleId,
      });
      await next.end("target-waiting", HELD_REPLY);
      expect(await next.status()).toBe("running");

      await manager.terminate(turnJob, { monitorDisposition: "discard" });
      await waitForCondition(
        () => !manager.listRunningExitWakeProcesses(TARGET).some((p) => p.processId === turnJob),
        { timeoutMs: 10_000 }
      );
      await next.end("target-after-wake", "The API check finished.");
      expect(await next.status()).toBe("completed");
      expect((await next.snapshot())?.reportMarkdown).toBe(HELD_REPLY);
      expect(manager.listRunningExitWakeProcesses(TARGET).map((p) => p.processId)).toEqual([
        userJob,
      ]);
    });
  }, 20_000);

  // The root target's stream errors take the same path as a child's: the reply the hold kept
  // answers the turn, however the turn after it ended.
  test("a wake turn that fails still sends the held reply", async () => {
    const ctx = await setUp();
    ctx.running.push(job(Date.now()));
    await ctx.turn.end("target-waiting", HELD_REPLY);
    expect(await ctx.turn.status()).toBe("running");

    ctx.running.length = 0;
    await streamError(ctx.taskService, {
      type: "error",
      workspaceId: TARGET,
      messageId: "target-after-wake",
      error: "The model refused.",
      errorType: "model_refusal",
    });
    await ctx.settle();
    expect(await ctx.turn.status()).toBe("completed");
    expect((await ctx.turn.snapshot())?.reportMarkdown).toBe(HELD_REPLY);
  });

  // The owner's message to the held turn's target (task_send_message, which names the workspace)
  // continues the turn, so the reply to that message answers it in place of the one held before.
  test("the answer to the owner's later message takes the place of the held reply", async () => {
    const ctx = await setUp();
    ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
    await ctx.turn.end("target-started", "The sleep runs in the background.");
    expect(await ctx.turn.status()).toBe("running");

    await ctx.config.editConfig((cfg) => {
      const target = [...cfg.projects.values()]
        .flatMap((project) => project.workspaces)
        .find((workspace) => workspace.id === TARGET);
      assert(target != null, "the target must exist");
      target.unrelatedWorkspaceConsent = "consent-1";
      return cfg;
    });
    const guided = await ctx.taskService.sendAgentTreeMessage(
      ctx.ownerId,
      TARGET,
      "Reply with the word PINEAPPLE and nothing else.",
      "tool-end"
    );
    expect(guided.success).toBe(true);
    await ctx.turn.end("target-answer", "PINEAPPLE");
    expect(await ctx.turn.status()).toBe("running");

    ctx.running.length = 0;
    await ctx.turn.end("target-after-wake", "The background sleep finished.\n\nSLEPT");
    expect(await ctx.turn.status()).toBe("completed");
    expect((await ctx.turn.snapshot())?.reportMarkdown).toBe("PINEAPPLE");
  });

  // A workflow step's turn runs in a disposable target, which Xum removes once the turn settles:
  // while the reply waits for the step's job, the target (and so the job) stays.
  test("a disposable target's held turn keeps its workspace until the reply goes out", async () => {
    const ctx = await setUp({ disposable: true });
    ctx.running.push(job(Date.now()));
    await ctx.turn.end("target-waiting", HELD_REPLY);
    expect(await ctx.turn.status()).toBe("running");
    expect(ctx.removed()).toEqual([]);

    ctx.running.length = 0;
    await ctx.turn.end("target-after-wake", "API reference: 3 broken links.");
    expect(await ctx.turn.status()).toBe("completed");
    expect((await ctx.turn.snapshot())?.reportMarkdown).toBe(HELD_REPLY);
    expect(ctx.removed()).toEqual([TARGET]);
  });

  describe("at the cap (fake clock)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms: number, settle: () => Promise<void>) {
      fakeTimers.advanceTimersByTime(ms);
      await settle();
    }

    test("its nudges continue the delegated turn, and the cap after the last settles it with the held reply", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await ctx.turn.end("target-waiting", HELD_REPLY);

      for (let nudge = 1; nudge <= BASH_ONLY_REPORT_HOLD_NUDGES; nudge++) {
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(nudge);
        // The nudge's turn belongs to the delegated turn, so its end decides the reply.
        expect(ctx.nudges()[nudge - 1][2]?.muxMetadata).toEqual(ctx.turn.muxMetadata);
        await ctx.turn.end(`target-still-going-${nudge}`, "Still running.");
        expect(await ctx.turn.status()).toBe("running");
      }

      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(await ctx.turn.status()).toBe("completed");
      expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES);
      const reply = (await ctx.turn.snapshot())?.reportMarkdown;
      expect(reply).toStartWith(HELD_REPLY);
      expect(reply).toContain("/tmp/Check API reference/output.log");
    });

    // The target is the user's workspace, whose own settings are no task's: Xum's nudge runs as the
    // held turn ran and saves nothing on it.
    test("the nudge runs on the held turn's model and saves nothing on the target", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await ctx.turn.end("target-waiting", HELD_REPLY);

      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()[0]?.[2]).toMatchObject({
        model: TURN_MODEL,
        agentId: "exec",
        skipAiSettingsPersistence: true,
      });
    });

    // Each delegated turn is its owner's own work: what an earlier turn's hold waited, or when it
    // said to check next, does not move a later turn's cap.
    test("a later delegated turn in the same target starts with a fresh cap", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await ctx.turn.end("target-waiting", HELD_REPLY);
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      // This answer sets the turn's next check an hour out.
      await ctx.turn.end("target-still-going", "Still going: about 60 minutes left.");
      ctx.running.length = 0;
      await ctx.turn.end("target-after-wake", "The API check finished.");
      expect(await ctx.turn.status()).toBe("completed");

      const next = await ctx.delegate({ mode: "existing", workspaceId: TARGET });
      ctx.running.push(job(Date.now(), "Check the changelog"));
      await next.end("target-next-waiting", "The changelog check is running.");
      expect(await next.status()).toBe("running");
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(2);
      expect(ctx.nudges()[1][2]?.muxMetadata).toEqual(next.muxMetadata);
    });

    // The user's own turn in the target owes no one a reply: its jobs hold nothing, and Xum never
    // nudges the user's workspace about them.
    test("the user's own turn in the target is not held by its jobs", async () => {
      const ctx = await setUp();
      await ctx.turn.end("target-final", "Docs are fine.");
      expect(await ctx.turn.status()).toBe("completed");

      ctx.running.push(job(Date.now(), "Serve the docs"));
      await ctx.endUserTurn("target-for-user", "The docs server runs in the background.");
      expect(ctx.taskService.heldWorkspaceTurnCorrelation(TARGET)).toBeUndefined();
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(0);
      expect(await ctx.turn.status()).toBe("completed");
    });
  });
});
