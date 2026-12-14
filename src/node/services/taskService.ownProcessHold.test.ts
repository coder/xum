// A bash-only sub-agent waits for its own background job (`&`, async_after_ms) by ending its
// turn: the job's exit wake resumes it. So the turn that ends while the job runs is no report:
// the parent must get the reply the child writes once the job is done. Every 10 minutes a job
// still runs, Xum asks the child (the nudge) whether it forgot to stop it or still waits for it,
// so a server it leaves running cannot keep the parent waiting unasked. A job that ends without
// its wake (a Terminate, a signal, an archive) sends no wake, so Xum resumes the child instead,
// and a nudge or resume that cannot run releases the report the child already wrote.
import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  BASH_ONLY_REPORT_HOLD_MAX_WAIT_MS,
  BASH_ONLY_REPORT_HOLD_MS,
  BASH_ONLY_REPORT_HOLD_NUDGES,
  BASH_ONLY_REPORT_HOLD_SAMPLE_MS,
  BASH_ONLY_REPORT_HOLD_TASK_MAX_MS,
} from "@/common/constants/toolLimits";
import { createMuxMessage } from "@/common/types/message";
import { Err, Ok } from "@/common/types/result";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import {
  BackgroundProcessManager,
  type RunningExitWakeProcess,
} from "@/node/services/backgroundProcessManager";
import type { RetiredExitWake } from "@/node/services/bashMonitorWakeReconciler";
import type { HistoryService } from "@/node/services/historyService";
import type { TaskService } from "@/node/services/taskService";
import type { MutexMap } from "@/node/utils/concurrency/mutexMap";
import type { JobActivity } from "@/node/utils/processGroupActivity";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamAbort,
  streamEnd,
  streamError,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnManagerInternals,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { waitForCondition } from "@/node/services/testDispatchHelpers";
import assert from "@/common/utils/assert";

const PARENT = "parent-own-process";
const CHILD = "child-own-process";

/** `vi` with the fake-timer method bun implements but bun-types does not declare. */
const fakeTimers = vi as typeof vi & { advanceTimersByTime(ms: number): void };

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

function job(startTimeMs: number, processId = "Run tests"): RunningExitWakeProcess {
  return { processId, pid: 4242, logPath: `/tmp/${processId}/output.log`, startTimeMs };
}

/**
 * `listing` stands in for the child's running exit-wake processes (default: `running`), and
 * `retired` for the exit wakes Xum ends as the child reports.
 */
async function setUp(
  options: {
    listing?: (workspaceId: string) => RunningExitWakeProcess[];
    retired?: RetiredExitWake[];
    /** The child row's attempt; none by default (a row from before attempt ids). */
    attemptId?: string;
    /** Runs inside each send to the child, before it returns, as WorkspaceService's gates do. */
    onChildSend?: (internal: Parameters<WorkspaceHost["sendMessage"]>[3]) => Promise<void>;
  } = {}
) {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      projectWorkspace(projectPath, "parent", PARENT, { runtimeConfig: { type: "local" } }),
      projectWorkspace(projectPath, "child", CHILD, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId: PARENT,
        agentId: "exec",
        agentType: "exec",
        taskStatus: "running",
        title: "Tester",
        ...(options.attemptId != null ? { taskAttemptId: options.attemptId } : {}),
      }),
    ],
    testTaskSettings()
  );
  const running: RunningExitWakeProcess[] = [];
  // What each job's processes show (readProcessActivity), by process ID: one process of its own
  // that uses no CPU time by default.
  const activity = new Map<string, JobActivity>();
  const activityOf = (processId: string): JobActivity => {
    let read = activity.get(processId);
    if (read == null) {
      read = {
        cpuMsByPid: new Map([[5000 + activity.size, 0]]),
        cpuIncludesReaped: true,
        fileBytes: new Map(),
      };
      activity.set(processId, read);
    }
    return read;
  };
  // WorkspaceService refuses every send to a workspace that is being archived or is archived.
  let archived = false;
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    if (archived && args[0] === CHILD) {
      return Err({ type: "unknown" as const, raw: "Workspace is archived." });
    }
    if (args[0] === CHILD) await options.onChildSend?.(args[3]);
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  // The child's task status each time Xum ends the wakes of its exited processes.
  const statusAtRetire: Array<string | undefined> = [];
  // Another turn of the child runs or waits to start (a peer's message), and one queued
  // continues the delegated turn (the parent's guidance).
  const runtime = { busy: false, continuing: false };
  // The dedupe-key prefixes whose queued messages Xum removed from a workspace's queue.
  const removedQueuePrefixes: string[] = [];
  const { workspaceService } = createWorkspaceServiceMocks({
    sendMessage,
    removeQueuedMessagesByDedupeKeyPrefix: mock((_workspaceId: string, prefix: string) => {
      removedQueuePrefixes.push(prefix);
      return Ok(0);
    }),
    hasPendingQueuedOrPreparingTurn: mock((workspaceId: string) =>
      workspaceId === CHILD ? runtime.busy : false
    ),
    hasPendingWorkspaceTurnContinuation: mock((workspaceId: string) =>
      workspaceId === CHILD ? runtime.continuing : false
    ),
    listRunningExitWakeProcesses: mock(
      options.listing ?? ((workspaceId: string) => (workspaceId === CHILD ? [...running] : []))
    ),
    readProcessActivity: mock(
      (_workspaceId: string, processes: readonly RunningExitWakeProcess[]) =>
        Promise.resolve(processes.map((process) => activityOf(process.processId)))
    ),
    retireExitWakes: mock((workspaceId: string) => {
      if (workspaceId !== CHILD) return [];
      statusAtRetire.push(findWorkspaceInConfig(config, CHILD)?.taskStatus);
      return options.retired ?? [];
    }),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  // The turns Xum starts in the held child: a nudge while its jobs run, a resume once they ended.
  const turnsOpening = (opening: string) => () =>
    sendMessage.mock.calls.filter(
      ([workspaceId, content]) => workspaceId === CHILD && content.startsWith(opening)
    );
  const locks = (taskService as unknown as { workspaceEventLocks: MutexMap<string> })
    .workspaceEventLocks;
  return {
    config,
    historyService,
    removedQueuePrefixes,
    running,
    runtime,
    /** The job's process used `cpuMs` more CPU time (readProcessActivity). */
    burnCpu: (processId: string, cpuMs: number) => {
      const was = activityOf(processId);
      const pid = [...was.cpuMsByPid.keys()][0];
      activity.set(processId, {
        ...was,
        cpuMsByPid: new Map([[pid, (was.cpuMsByPid.get(pid) ?? 0) + cpuMs]]),
      });
    },
    /** A file the job writes grew by `bytes`. */
    growFile: (processId: string, filePath: string, bytes: number) => {
      const was = activityOf(processId);
      const size = (was.fileBytes.get(filePath) ?? 0) + bytes;
      activity.set(processId, { ...was, fileBytes: new Map([[filePath, size]]) });
    },
    sendMessage,
    nudges: turnsOpening(BACKGROUND_WORK_WAKE_OPENINGS.ownProcessHoldNudge),
    resumes: turnsOpening(BACKGROUND_WORK_WAKE_OPENINGS.ownProcessesEnded),
    statusAtRetire,
    taskService,
    /** Waits for what Xum started for the child (a nudge, a resume, a release) to finish. */
    settle: async () => {
      await locks.withLock(CHILD, () => Promise.resolve());
      await flushTerminalAttentionDrains(taskService);
    },
    status: () => findWorkspaceInConfig(config, CHILD)?.taskStatus,
    /** As another backend does when it stops the child and reactivates it under a new attempt. */
    reactivateElsewhere: async (attemptId: string) => {
      await config.editConfig((cfg) => {
        for (const project of cfg.projects.values()) {
          const child = project.workspaces.find((workspace) => workspace.id === CHILD);
          if (child != null) child.taskAttemptId = attemptId;
        }
        return cfg;
      });
    },
    setArchived: async (value: boolean) => {
      archived = value;
      await config.editConfig((cfg) => {
        for (const project of cfg.projects.values()) {
          const child = project.workspaces.find((workspace) => workspace.id === CHILD);
          if (child == null) continue;
          if (value) child.archivedAt = new Date().toISOString();
          else child.unarchivedAt = new Date(Date.now() + 1).toISOString();
        }
        return cfg;
      });
    },
  };
}

/** Ends the child's turn with `text`, or with its parts as the stream split them. */
async function endChildTurn(
  taskService: TaskService,
  messageId: string,
  text: string | readonly string[]
) {
  const texts = typeof text === "string" ? [text] : text;
  await streamEnd(taskService, {
    type: "stream-end",
    workspaceId: CHILD,
    messageId,
    metadata: { model: "anthropic:claude-sonnet-4-6", finishReason: "stop" },
    parts: texts.map((part) => ({ type: "text" as const, text: part })),
  });
  await flushTerminalAttentionDrains(taskService);
}

async function reportsInParent(historyService: HistoryService): Promise<string[]> {
  const history = await collectFullHistory(historyService, PARENT);
  return history.flatMap((message) => {
    if (message.role !== "user") return [];
    const text = message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const report = parseSubagentReportEnvelope(text);
    return report?.taskId === CHILD ? [report.reportMarkdown] : [];
  });
}

describe("TaskService: a sub-agent's own background processes hold its report", () => {
  test("a turn that ends while the child's job runs is no report; the turn after the job reports", async () => {
    const { config, historyService, running, taskService } = await setUp();
    running.push(job(Date.now()));

    await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("running");
    expect(await reportsInParent(historyService)).toEqual([]);

    // The job exited, and its wake started the child's next turn.
    running.length = 0;
    await endChildTurn(taskService, "child-done", "Tests: 2 failed (cart, coupon).");
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("reported");
    expect(await reportsInParent(historyService)).toEqual(["Tests: 2 failed (cart, coupon)."]);
  });

  describe("the nudge at the cap (fake clock)", () => {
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

    // A job left running past the cap: Xum watches it for a minute instead of 10 more, and asks
    // only if it showed no progress in that minute.
    test.each([
      ["asks the child about a job that showed no progress", false],
      ["asks nothing about a job that worked", true],
    ] as const)(
      "a job that started before the cap is watched for a minute: then Xum %s",
      async (_case, works) => {
        const ctx = await setUp();
        ctx.running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS - 60_000));
        await endChildTurn(ctx.taskService, "child-final", "Served the site; the title is Quokka.");
        expect(ctx.status()).toBe("running");

        await advance(BASH_ONLY_REPORT_HOLD_SAMPLE_MS - 1_000, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
        if (works) ctx.burnCpu("Run tests", 30_000);
        await advance(1_000, ctx.settle);
        expect(ctx.nudges()).toHaveLength(works ? 0 : 1);
        expect(await reportsInParent(ctx.historyService)).toEqual([]);
      }
    );

    test("at the cap, Xum nudges the held child, naming each running job, its process ID and runtime", async () => {
      const { nudges, running, settle, status, taskService } = await setUp();
      running.push(job(Date.now()));
      await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");

      await advance(BASH_ONLY_REPORT_HOLD_MS - 1_000, settle);
      expect(nudges()).toHaveLength(0);
      await advance(1_000, settle);
      expect(nudges()).toHaveLength(1);
      const nudge = nudges()[0][1];
      expect(nudge).toContain("Run tests");
      expect(nudge).toContain("4242");
      expect(nudge).toContain("/tmp/Run tests/output.log");
      expect(nudge).toContain(`${BASH_ONLY_REPORT_HOLD_MS / 60_000} minutes`);
      expect(status()).toBe("running");
    });

    test("stop and report: a nudged child that stops its jobs and reports delivers one final report", async () => {
      const { historyService, nudges, running, settle, status, taskService } = await setUp();
      running.push(job(Date.now()));
      await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");
      await advance(BASH_ONLY_REPORT_HOLD_MS, settle);
      expect(nudges()).toHaveLength(1);

      // The nudged turn stops the job, then reports.
      running.length = 0;
      await endChildTurn(
        taskService,
        "child-final",
        "Stopped the stale test run; nothing to report."
      );
      expect(status()).toBe("reported");
      expect(await reportsInParent(historyService)).toEqual([
        "Stopped the stale test run; nothing to report.",
      ]);
      await advance(BASH_ONLY_REPORT_HOLD_MS, settle);
      expect(nudges()).toHaveLength(1);
    });

    test("still going: a nudged child that keeps waiting is held for another cap and nudged again", async () => {
      const { historyService, nudges, running, settle, status, taskService } = await setUp();
      running.push(job(Date.now()));
      await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");
      await advance(BASH_ONLY_REPORT_HOLD_MS, settle);
      expect(nudges()).toHaveLength(1);

      // The nudged turn answers "still going": its end is no report, and the hold starts over.
      await endChildTurn(taskService, "child-still-going", "The suite is still running.");
      expect(status()).toBe("running");
      expect(await reportsInParent(historyService)).toEqual([]);
      await advance(BASH_ONLY_REPORT_HOLD_MS - 1_000, settle);
      expect(nudges()).toHaveLength(1);
      await advance(1_000, settle);
      expect(nudges()).toHaveLength(2);
      expect(nudges()[1][1]).toContain(`${(2 * BASH_ONLY_REPORT_HOLD_MS) / 60_000} minutes`);

      running.length = 0;
      await endChildTurn(taskService, "child-final", "Tests: all 812 passed.");
      expect(status()).toBe("reported");
      expect(await reportsInParent(historyService)).toEqual(["Tests: all 812 passed."]);
    });

    // The operator's case: a mutant run whose output goes to its own file. A cap that finds the
    // job at work asks nothing; only a job that showed no progress for a whole cap is asked.
    test.each([
      [
        "used CPU time",
        (ctx: Awaited<ReturnType<typeof setUp>>) => ctx.burnCpu("Run tests", 90_000),
      ],
      [
        "grew a file it writes",
        (ctx: Awaited<ReturnType<typeof setUp>>) =>
          ctx.growFile("Run tests", "/repo/mutants.log", 120),
      ],
    ] as const)(
      "a job that %s gets no nudge at any cap; once it shows no progress for a cap, Xum asks",
      async (_signal, work) => {
        const ctx = await setUp();
        ctx.running.push(job(Date.now()));
        // The job's redirect target exists as it starts.
        ctx.growFile("Run tests", "/repo/mutants.log", 0);
        await endChildTurn(ctx.taskService, "child-waiting", "Mutants are running; waiting.");
        for (let cap = 1; cap <= 4; cap++) {
          work(ctx);
          await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
          expect(ctx.nudges()).toHaveLength(0);
        }
        expect(ctx.status()).toBe("running");

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        expect(ctx.nudges()[0][1]).toContain("This is nudge 1 of");
        expect(ctx.nudges()[0][1]).toContain("no progress");
      }
    );

    /** The first nudge, answered with `answer`; returns when Xum checks the job next. */
    async function answerFirstNudge(
      ctx: Awaited<ReturnType<typeof setUp>>,
      answer: string | readonly string[]
    ) {
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Mutants are running; waiting.");
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      await endChildTurn(ctx.taskService, "child-still-going", answer);
      expect(ctx.status()).toBe("running");
    }

    // The answer means something: the child names the time its jobs still need, and Xum checks
    // them then, at least a cap and at most an hour later.
    test.each([
      ["Still going: 25 minutes left.", 25 * 60_000],
      ["7 of 28 done. Still going: about 40 min left.", 40 * 60_000],
      ["Still going: 3 minutes left.", BASH_ONLY_REPORT_HOLD_MS],
      ["Still going: 240 minutes left.", BASH_ONLY_REPORT_HOLD_MAX_WAIT_MS],
      // The stream splits a reply into parts, even inside a word or a number.
      [["Still going: 25 min", "utes left."], 25 * 60_000],
      [["Still going: 2", "5 minutes left."], 25 * 60_000],
      // An answer Xum cannot read waits a cap, as before; so does prose that is not the asked line.
      ["Still going, 7 of 28 done.", BASH_ONLY_REPORT_HOLD_MS],
      ["The build has 40 minutes left in its budget.", BASH_ONLY_REPORT_HOLD_MS],
    ] as const)("an answer %p moves the next check %d ms on", async (answer, waitMs) => {
      const ctx = await setUp();
      await answerFirstNudge(ctx, answer);

      await advance(waitMs - 1_000, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      await advance(1_000, ctx.settle);
      expect(ctx.nudges()).toHaveLength(2);
    });

    // A job that keeps working keeps the report no longer than before: the task's two hours of
    // holds end with one last nudge, then the release.
    test("a job that keeps working is nudged once, last, before the two-hour cap releases the report", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Mutants are running; waiting.");
      const lastNudgeMs = BASH_ONLY_REPORT_HOLD_TASK_MAX_MS - BASH_ONLY_REPORT_HOLD_MS;
      for (
        let atMs = BASH_ONLY_REPORT_HOLD_MS;
        atMs < lastNudgeMs;
        atMs += BASH_ONLY_REPORT_HOLD_MS
      ) {
        ctx.burnCpu("Run tests", 90_000);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
      }
      ctx.burnCpu("Run tests", 90_000);
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      expect(ctx.nudges()[0][1]).toContain("This is the last nudge");
      await endChildTurn(ctx.taskService, "child-still-going", "Still going: 30 minutes left.");

      ctx.burnCpu("Run tests", 90_000);
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.status()).toBe("reported");
      const reports = await reportsInParent(ctx.historyService);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toStartWith("Mutants are running; waiting.");
      expect(reports[0]).toContain("/tmp/Run tests/output.log");
    });

    // An orchestrator's `xum tool task … > report.md &` prints nothing until its worker reports.
    // While the worker is active the report waits for it first (holdChildForNonblockingWork); a
    // hold armed before the worker existed yields to it the same way at each cap.
    describe("a child whose own sub-agents are active", () => {
      /** Writes sub-agents of the child with this status, as the bridged calls created them. */
      async function setWorkers(
        ctx: Awaited<ReturnType<typeof setUp>>,
        taskStatus: "running" | "interrupted"
      ) {
        await ctx.config.editConfig((cfg) => {
          const project = [...cfg.projects.values()][0];
          project.workspaces = project.workspaces.filter(
            (workspace) => !workspace.id?.startsWith("worker-")
          );
          for (const id of ["worker-1", "worker-2"]) {
            project.workspaces.push(
              projectWorkspace(path.join(rootDir, "repo"), id, id, {
                runtimeConfig: { type: "local" },
                parentWorkspaceId: CHILD,
                agentId: "exec",
                taskStatus,
              })
            );
          }
          return cfg;
        });
      }

      test("a hold armed before its workers existed asks nothing while they are active, and their time does not count", async () => {
        const ctx = await setUp();
        ctx.running.push(job(Date.now(), "worker 1 call"), job(Date.now(), "worker 2 call"));
        // The turn ended before the bridged calls created the workers.
        await endChildTurn(ctx.taskService, "child-waiting", "Two workers are running.");
        await setWorkers(ctx, "running");

        const caps = BASH_ONLY_REPORT_HOLD_TASK_MAX_MS / BASH_ONLY_REPORT_HOLD_MS + 3;
        for (let cap = 1; cap <= caps; cap++) await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
        expect(ctx.status()).toBe("running");

        // Both workers stopped with their calls still open: the quiet calls are asked about, as
        // the first nudge, since the time the workers were active did not count.
        await setWorkers(ctx, "interrupted");
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        expect(ctx.nudges()[0][1]).toContain("/tmp/worker 1 call/output.log");
        expect(ctx.nudges()[0][1]).toContain("This is nudge 1 of");
        expect(await reportsInParent(ctx.historyService)).toEqual([]);
      });
    });

    /** Each nudge of the hold comes a cap after the last answer, and each is answered "still going". */
    async function answerEveryNudge(ctx: Awaited<ReturnType<typeof setUp>>, nudgesBefore = 0) {
      for (let nudge = 1; nudge <= BASH_ONLY_REPORT_HOLD_NUDGES; nudge++) {
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(nudgesBefore + nudge);
        expect(ctx.nudges()[nudgesBefore + nudge - 1][1]).toContain(
          `${nudge} of ${BASH_ONLY_REPORT_HOLD_NUDGES}`
        );
        await endChildTurn(ctx.taskService, `child-still-going-${nudge}`, "Still running.");
        expect(ctx.status()).toBe("running");
      }
      expect(await reportsInParent(ctx.historyService)).toEqual([]);
    }

    // A check that asks nothing keeps the jobs that ended meanwhile: the child's next turn names
    // them with the rest.
    test("a job that ended before a check that asked nothing is named when the last one ends", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now(), "lint"), job(Date.now(), "test"));
      await endChildTurn(ctx.taskService, "child-waiting", "Lint and tests are running.");
      ctx.running.splice(0, 1);
      ctx.taskService.noteExitWakeEndedWithoutWake(CHILD);
      await ctx.settle();
      ctx.burnCpu("test", 300_000);
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(0);

      ctx.running.length = 0;
      ctx.taskService.noteExitWakeEndedWithoutWake(CHILD);
      await ctx.settle();
      expect(ctx.resumes()).toHaveLength(1);
      expect(ctx.resumes()[0][1]).toContain("/tmp/lint/output.log");
      expect(ctx.resumes()[0][1]).toContain("/tmp/test/output.log");
    });

    // The cap after the last nudge releases the report without any job's result, so that nudge
    // names a job that showed progress too; the nudges before it ask only about the quiet one.
    test("the last nudge by count names every job, the ones before it only the quiet one", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()), job(Date.now(), "Build docs"));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests are running; waiting for them.");
      for (let nudge = 1; nudge <= BASH_ONLY_REPORT_HOLD_NUDGES; nudge++) {
        ctx.burnCpu("Build docs", 300_000);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(nudge);
        await endChildTurn(ctx.taskService, `child-still-going-${nudge}`, "Still running.");
      }
      const [first, last] = [ctx.nudges()[0][1], ctx.nudges()[BASH_ONLY_REPORT_HOLD_NUDGES - 1][1]];
      expect(first).toContain("/tmp/Run tests/output.log");
      expect(first).not.toContain("/tmp/Build docs/output.log");
      expect(last).toContain(`${BASH_ONLY_REPORT_HOLD_NUDGES} of ${BASH_ONLY_REPORT_HOLD_NUDGES}`);
      expect(last).toContain("/tmp/Run tests/output.log");
      expect(last).toContain("/tmp/Build docs/output.log");
    });

    // A job that never exits costs the parent a bounded wait: after the last nudge's cap the
    // report the child wrote goes out, with the jobs it lacks named, and no wake reawakens it.
    test("after the last nudge's cap, the held report is released with a note of the running jobs, and no nudge follows", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests are running; waiting for them.");
      await answerEveryNudge(ctx);

      await advance(BASH_ONLY_REPORT_HOLD_MS - 1_000, ctx.settle);
      expect(ctx.status()).toBe("running");
      await advance(1_000, ctx.settle);
      expect(ctx.status()).toBe("reported");
      expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES);
      const reports = await reportsInParent(ctx.historyService);
      expect(reports).toHaveLength(1);
      // The report the child wrote, not its last "still going".
      expect(reports[0]).toStartWith("Tests are running; waiting for them.");
      expect(reports[0]).not.toContain("Still running.");
      expect(reports[0]).toContain("Run tests");
      expect(reports[0]).toContain("4242");
      expect(reports[0]).toContain("/tmp/Run tests/output.log");
      const heldMinutes = ((BASH_ONLY_REPORT_HOLD_NUDGES + 1) * BASH_ONLY_REPORT_HOLD_MS) / 60_000;
      expect(reports[0]).toContain(`${heldMinutes} minutes`);
      expect(ctx.statusAtRetire).toHaveLength(1);
      expect(ctx.statusAtRetire[0]).not.toBe("reported");

      await advance(2 * BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES);
      expect(await reportsInParent(ctx.historyService)).toHaveLength(1);
    });

    test("a job that exits after the last nudge, before the release, gives one normal report", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests are running; waiting for them.");
      await answerEveryNudge(ctx);

      await advance(BASH_ONLY_REPORT_HOLD_MS - 1_000, ctx.settle);
      // The job exited, and its wake started the child's next turn.
      ctx.running.length = 0;
      await endChildTurn(ctx.taskService, "child-final", "Tests: all 812 passed.");
      expect(ctx.status()).toBe("reported");
      expect(await reportsInParent(ctx.historyService)).toEqual(["Tests: all 812 passed."]);

      await advance(2 * BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES);
      expect(await reportsInParent(ctx.historyService)).toHaveLength(1);
    });

    /**
     * A first assignment whose turns of its own keep ending while a server runs, each a new hold
     * at nudge 0, until the task's holds have lasted 2 hours in all and a cap releases the report.
     * Returns the number of the last check, whose report the release sends.
     */
    async function holdUntilTaskLimit(ctx: Awaited<ReturnType<typeof setUp>>): Promise<number> {
      ctx.running.push(job(Date.now(), "Serve docs"));
      await endChildTurn(ctx.taskService, "child-waiting", "Docs are up; waiting for the checks.");
      // Each check's exit wakes the child, which starts the next and ends its turn before the cap.
      const holdMs = BASH_ONLY_REPORT_HOLD_MS - 1_000;
      const resets = Math.floor(
        (BASH_ONLY_REPORT_HOLD_TASK_MAX_MS - BASH_ONLY_REPORT_HOLD_MS) / holdMs
      );
      for (let check = 1; check <= resets; check++) {
        await advance(holdMs, ctx.settle);
        ctx.running.splice(1, 1, job(Date.now(), `Check ${check}`));
        await endChildTurn(ctx.taskService, `child-check-${check}`, `Check ${check} passed.`);
        expect(ctx.status()).toBe("running");
      }
      expect(ctx.nudges()).toHaveLength(0);
      // The next cap comes before 2 hours of holds, so it nudges, the last time.
      expect(resets * holdMs + BASH_ONLY_REPORT_HOLD_MS).toBeLessThan(
        BASH_ONLY_REPORT_HOLD_TASK_MAX_MS
      );
      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      expect(ctx.nudges()[0][1]).toContain("This is the last nudge");
      await endChildTurn(ctx.taskService, "child-still-going", "Still running.");
      expect(ctx.status()).toBe("running");

      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.status()).toBe("reported");
      return resets;
    }

    // Each turn of the child's own that ends while a job runs starts a new hold at nudge 0, so the
    // nudge count alone cannot bound the parent's wait: the task's held time in all does.
    test("across holds, the first cap after the task's reports were held 2 hours in all releases the report", async () => {
      const ctx = await setUp();
      const lastCheck = await holdUntilTaskLimit(ctx);
      expect(ctx.nudges()).toHaveLength(1);
      const reports = await reportsInParent(ctx.historyService);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toStartWith(`Check ${lastCheck} passed.`);
      expect(reports[0]).toContain("/tmp/Serve docs/output.log");
      expect(reports[0]).toContain(`/tmp/Check ${lastCheck}/output.log`);
      await advance(2 * BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
    });

    describe("a reactivated child's continuation", () => {
      const HELD_REPLY = "The API check is running; waiting for it.";

      /** The delegated turn the child runs now (its continuation). */
      async function currentTurn(ctx: Awaited<ReturnType<typeof setUp>>) {
        const handleId = findWorkspaceInConfig(ctx.config, CHILD)?.taskExecutionId;
        assert(handleId != null, "the reactivation must start a continuation");
        const record = await workspaceTurnSnapshot(ctx.taskService, PARENT, handleId);
        assert(record != null, "the continuation's handle must exist");
        return {
          muxMetadata: workspaceTurnMuxMetadata(PARENT, handleId, record.turnId),
          status: async () =>
            (await workspaceTurnSnapshot(ctx.taskService, PARENT, handleId))?.status,
          /** What a send that blocks for this turn (`--wait`) prints: the turn's reply. */
          answer: () =>
            workspaceTurnManagerFor(ctx.taskService).waitForWorkspaceTurn(handleId, {
              requestingWorkspaceId: PARENT,
              ownerWorkspaceId: PARENT,
              timeoutMs: 24 * 60 * 60_000,
            }),
          /** A turn of the child's in the delegated turn ends: its own, a wake's or Xum's. */
          end: async (
            messageId: string,
            text: string,
            finishReason: "stop" | "length" = "stop"
          ) => {
            await streamEnd(ctx.taskService, {
              type: "stream-end",
              workspaceId: CHILD,
              messageId,
              metadata: {
                model: "anthropic:claude-sonnet-4-6",
                finishReason,
                muxMetadata: workspaceTurnMuxMetadata(PARENT, handleId, record.turnId),
              },
              parts: [{ type: "text", text }],
            });
            await ctx.settle();
          },
        };
      }

      async function reactivateByParent(ctx: Awaited<ReturnType<typeof setUp>>) {
        const sent = await ctx.taskService.sendMessageToDescendantAgentTask(
          PARENT,
          CHILD,
          "Check the API reference too.",
          "tool-end"
        );
        assert(sent.success, "the parent's new work must reawaken the child");
        return await currentTurn(ctx);
      }

      async function reactivateByMonitor(ctx: Awaited<ReturnType<typeof setUp>>) {
        const woken = await ctx.taskService.reactivateInactiveAgentTaskFromBashMonitorWake(
          CHILD,
          "A background bash monitor matched output.",
          mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
            await args[3]?.onAccepted?.();
            return Ok(undefined);
          })
        );
        expect(woken).toEqual(Ok(undefined));
        return await currentTurn(ctx);
      }

      // A reactivated child's reply waits for its jobs, then goes out as written: the turn after
      // the job tells the parent more only through agent_report.
      test("a reply that ends while the child's job runs waits, and goes out when the turn after the job ends", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));

        await turn.end("child-waiting", HELD_REPLY);
        expect(await reportsInParent(ctx.historyService)).toEqual(["Docs are fine."]);
        expect(await turn.status()).toBe("running");

        // The job exited, and its wake continued the delegated turn.
        ctx.running.length = 0;
        await turn.end("child-reply", "API reference: 3 broken links.");
        expect(await turn.status()).toBe("completed");
        expect(await reportsInParent(ctx.historyService)).toEqual(["Docs are fine.", HELD_REPLY]);
      });

      // Live (verifier d833e65c59 on #8612): the parent's second message reached the child while
      // its first message's sleep ran, and the child answered it; the sleep's exit wake then ended
      // the delegated turn with its own text, and the parent never got the answer.
      test("the answer to a message the child gets while its job runs reaches the parent", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        const answer = turn.answer();
        ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
        const guided = await ctx.taskService.sendMessageToDescendantAgentTask(
          PARENT,
          CHILD,
          "Reply with the word PINEAPPLE and nothing else.",
          "tool-end"
        );
        expect(guided.success).toBe(true);
        await turn.end("child-answer", "PINEAPPLE");
        expect(await turn.status()).toBe("running");

        ctx.running.length = 0;
        await turn.end("child-after-wake", "The background sleep finished.\n\nSLEPT");
        expect(await turn.status()).toBe("completed");
        expect((await answer).reportMarkdown).toBe("PINEAPPLE");
      });

      // The parent's first message started the job, and the child's reply to it was held; then
      // the parent sent a second message, which the child answered while the job still ran.
      test("the answer to a later message takes the place of the reply held before it", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
        await turn.end("child-started", "The sleep runs in the background.");
        expect(await turn.status()).toBe("running");

        const guided = await ctx.taskService.sendMessageToDescendantAgentTask(
          PARENT,
          CHILD,
          "Reply with the word PINEAPPLE and nothing else.",
          "tool-end"
        );
        expect(guided.success).toBe(true);
        await turn.end("child-answer", "PINEAPPLE");
        expect(await turn.status()).toBe("running");

        ctx.running.length = 0;
        await turn.end("child-after-wake", "The background sleep finished.\n\nSLEPT");
        expect(await turn.status()).toBe("completed");
        expect(await reportsInParent(ctx.historyService)).toEqual(["READY", "PINEAPPLE"]);
      });

      // The held reply answers an earlier message, so it is no answer to this one.
      test("a turn that fails to answer a later message fails the delegated turn", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
        await turn.end("child-started", "The sleep runs in the background.");
        const guided = await ctx.taskService.sendMessageToDescendantAgentTask(
          PARENT,
          CHILD,
          "Reply with the word PINEAPPLE and nothing else.",
          "tool-end"
        );
        expect(guided.success).toBe(true);
        await ctx.taskService.reportAgentProgress(CHILD, "call-news", {
          reportMarkdown: "Working on PINEAPPLE.",
        });

        await streamError(ctx.taskService, {
          type: "error",
          workspaceId: CHILD,
          messageId: "child-answer",
          error: "The model refused.",
          errorType: "model_refusal",
        });
        await ctx.settle();
        expect(await turn.status()).toBe("error");
        expect(await reportsInParent(ctx.historyService)).toEqual(["READY"]);
        // An update sent during the failed turn dies with it.
        const update = ctx.sendMessage.mock.calls.find(
          ([workspaceId, content]) => workspaceId === PARENT && content.includes("PINEAPPLE.")
        );
        expect(update?.[3]?.admissionStale?.()).toBe(true);
      });

      test("a wake turn that fails still sends the held answer", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-answer", HELD_REPLY);

        ctx.running.length = 0;
        await streamError(ctx.taskService, {
          type: "error",
          workspaceId: CHILD,
          messageId: "child-after-wake",
          error: "The model refused.",
          errorType: "model_refusal",
        });
        await ctx.settle();
        expect(await turn.status()).toBe("completed");
        expect((await reportsInParent(ctx.historyService)).at(-1)).toBe(HELD_REPLY);
      });

      test("a wake that ends the held turn while another job runs keeps the held answer", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check 1"), job(Date.now(), "Check 2"));
        await turn.end("child-answer", HELD_REPLY);

        ctx.running.splice(0, 1);
        await turn.end("child-after-check-1", "Check 1 passed; check 2 still runs.");
        expect(await turn.status()).toBe("running");
        ctx.running.length = 0;
        await turn.end("child-after-check-2", "Both checks passed.");
        expect(await turn.status()).toBe("completed");
        expect((await reportsInParent(ctx.historyService)).at(-1)).toBe(HELD_REPLY);
      });

      test("a nudged child that stops its job sends the answer it wrote while the job ran", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-answer", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);

        ctx.running.length = 0;
        await turn.end("child-nudged", "I stopped the check.");
        expect(await turn.status()).toBe("completed");
        expect((await reportsInParent(ctx.historyService)).at(-1)).toBe(HELD_REPLY);
      });

      test("a turn after the held answer that is cut off still sends that answer", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-answer", HELD_REPLY);

        ctx.running.length = 0;
        await turn.end("child-after-wake", "The check finish", "length");
        expect(await turn.status()).toBe("completed");
        expect((await reportsInParent(ctx.historyService)).at(-1)).toBe(HELD_REPLY);
      });

      // The same hold goes on through Xum's resume, so a child cannot restart its nudges by
      // starting another job.
      test("a child that starts another job in Xum's resume keeps the hold's count of nudges", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-answer", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        await turn.end("child-still-going", "Still running.");

        ctx.running.length = 0;
        ctx.taskService.noteExitWakeEndedWithoutWake(CHILD);
        await ctx.settle();
        expect(ctx.resumes()).toHaveLength(1);
        ctx.running.push(job(Date.now(), "Check API reference again"));
        await turn.end("child-restarted", "Started the check again.");
        expect(await turn.status()).toBe("running");

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(2);
        expect(ctx.nudges()[1][1]).toContain(`2 of ${BASH_ONLY_REPORT_HOLD_NUDGES}`);
      });

      // The parent may be busy (in a blocking send), so the update waits in its queue while the
      // held answer settles the turn; that settlement must leave it there.
      test("an update the child sends after its held answer outlives the answer's settlement", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
        await turn.end("child-answer", "PINEAPPLE");

        ctx.running.length = 0;
        await ctx.taskService.reportAgentProgress(CHILD, "call-news", {
          reportMarkdown: "The sleep finished: SLEPT.",
        });
        // What Xum removed from the parent's queue before the update was queued is not at stake.
        ctx.removedQueuePrefixes.length = 0;
        await turn.end("child-after-wake", "SLEPT");
        expect(await turn.status()).toBe("completed");
        const update = ctx.sendMessage.mock.calls.find(
          ([workspaceId, content]) => workspaceId === PARENT && content.includes("SLEPT.")
        );
        const key = update?.[3]?.queueDedupeKey;
        assert(key != null, "the update must wait under a dedupe key");
        expect(ctx.removedQueuePrefixes.filter((prefix) => key.startsWith(prefix))).toEqual([]);
        expect(update?.[3]?.admissionStale?.()).toBe(false);

        // The parent's next message starts a newer turn, which the update no longer belongs to.
        const next = await reactivateByParent(ctx);
        expect(next.muxMetadata.taskHandleId).not.toBe(turn.muxMetadata.taskHandleId);
        expect(update?.[3]?.admissionStale?.()).toBe(true);
      });

      // Codex security review on #8622: a Stop of Xum's nudge sends the held reply, so the turn
      // completes, yet the Stop still revokes what the child sent during the nudge.
      test("a Stop during Xum's nudge revokes an update the child sent in it", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-answer", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        await ctx.taskService.reportAgentProgress(CHILD, "call-news", {
          reportMarkdown: "The API check is halfway.",
        });
        const update = ctx.sendMessage.mock.calls.find(
          ([workspaceId, content]) => workspaceId === PARENT && content.includes("halfway.")
        );
        expect(update?.[3]?.admissionStale?.()).toBe(false);

        await streamAbort(ctx.taskService, {
          type: "stream-abort",
          workspaceId: CHILD,
          messageId: "child-nudged",
          abortReason: "user",
          metadata: {},
        });
        await ctx.settle();
        expect(await turn.status()).toBe("completed");
        expect(update?.[3]?.admissionStale?.()).toBe(true);
      });

      // Codex security review on #8622: the update outlives the turn's completion, not a Stop.
      test("a Stop of the child revokes an update it sent while its reply was held", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "READY");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Sleep for 45 seconds"));
        await turn.end("child-answer", "PINEAPPLE");
        await ctx.taskService.reportAgentProgress(CHILD, "call-news", {
          reportMarkdown: "The sleep finished: SLEPT.",
        });
        const update = ctx.sendMessage.mock.calls.find(
          ([workspaceId, content]) => workspaceId === PARENT && content.includes("SLEPT.")
        );
        expect(update?.[3]?.admissionStale?.()).toBe(false);

        await streamAbort(ctx.taskService, {
          type: "stream-abort",
          workspaceId: CHILD,
          messageId: "child-after-wake",
          abortReason: "user",
          metadata: {},
        });
        await ctx.settle();
        expect(await turn.status()).toBe("interrupted");
        expect(update?.[3]?.admissionStale?.()).toBe(true);
      });

      test("its nudges continue the delegated turn, and the cap after the last settles it with the held reply", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);

        for (let nudge = 1; nudge <= BASH_ONLY_REPORT_HOLD_NUDGES; nudge++) {
          await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
          expect(ctx.nudges()).toHaveLength(nudge);
          // The nudge's turn belongs to the delegated turn, so its end decides the reply.
          expect(ctx.nudges()[nudge - 1][2]?.muxMetadata).toEqual(turn.muxMetadata);
          await turn.end(`child-still-going-${nudge}`, "Still running.");
          expect(await turn.status()).toBe("running");
        }
        expect(await reportsInParent(ctx.historyService)).toEqual(["Docs are fine."]);

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(await turn.status()).toBe("completed");
        expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES);
        const reports = await reportsInParent(ctx.historyService);
        expect(reports).toHaveLength(2);
        expect(reports[1]).toStartWith(HELD_REPLY);
        expect(reports[1]).toContain("/tmp/Check API reference/output.log");
      });

      test("a nudge that cannot be sent releases the held reply", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        expect(await reportsInParent(ctx.historyService)).toEqual(["Docs are fine."]);
        await ctx.setArchived(true);

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(await turn.status()).toBe("completed");
        const reports = await reportsInParent(ctx.historyService);
        expect(reports).toHaveLength(2);
        expect(reports[1]).toStartWith(HELD_REPLY);
      });

      // Only a reply waits: a turn cut off before it completed fails the delegated turn at once,
      // as it would with no job running.
      test("a turn cut off at the output limit is no reply to hold", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));

        await streamEnd(ctx.taskService, {
          type: "stream-end",
          workspaceId: CHILD,
          messageId: "child-cut-off",
          metadata: {
            model: "anthropic:claude-sonnet-4-6",
            finishReason: "length",
            muxMetadata: turn.muxMetadata,
          },
          parts: [{ type: "text", text: "The API check is runn" }],
        });
        await ctx.settle();
        expect(await turn.status()).toBe("error");
        expect(ctx.taskService.heldWorkspaceTurnCorrelation(CHILD)).toBeUndefined();
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
      });

      // As in a first report, the jobs that exited during the turn are named in its reply.
      test("a reply names the jobs that exited during its turn", async () => {
        const ctx = await setUp({
          retired: [{ processId: "build", logPath: "/tmp/build/output.log", exitCode: 2 }],
        });
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);

        await turn.end("child-done", "The API reference is fine.");
        expect(await turn.status()).toBe("completed");
        const reports = await reportsInParent(ctx.historyService);
        expect(reports).toHaveLength(2);
        expect(reports[1]).toStartWith("The API reference is fine.");
        expect(reports[1]).toContain("/tmp/build/output.log");
      });

      // The user's own message to the child takes the delegated turn over, so the reply the hold
      // kept is owed to no one: a job's wake is the child's own again, and no nudge follows.
      test("a user's message that takes the held turn over ends the hold", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        expect(ctx.taskService.heldWorkspaceTurnCorrelation(CHILD)?.taskHandleId).toBe(
          turn.muxMetadata.taskHandleId
        );
        await ctx.taskService.reportAgentProgress(CHILD, "call-news", {
          reportMarkdown: "The API check is halfway.",
        });

        await endChildTurn(ctx.taskService, "child-for-user", "Sure, I will look at the logs.");
        expect(await turn.status()).toBe("interrupted");
        expect(ctx.taskService.heldWorkspaceTurnCorrelation(CHILD)).toBeUndefined();
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
        // The update the held turn sent dies with it.
        const update = ctx.sendMessage.mock.calls.find(
          ([workspaceId, content]) => workspaceId === PARENT && content.includes("halfway.")
        );
        expect(update?.[3]?.admissionStale?.()).toBe(true);
      });

      // Another delegated turn that takes the child over (registered in its place) leaves the
      // held reply owed to no one.
      test("a delegated turn that takes the held turn's place ends the hold", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);

        workspaceTurnManagerInternals(ctx.taskService).activeWorkspaceTurnHandleByWorkspaceId.set(
          CHILD,
          { handleId: "wst_other", ownerWorkspaceId: PARENT, accepted: true }
        );
        expect(ctx.taskService.heldWorkspaceTurnCorrelation(CHILD)).toBeUndefined();
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
      });

      // A sibling's message runs a turn outside the delegated turn: the hold keeps that turn's
      // reply, and its next nudge continues that turn.
      test("a turn outside the held turn leaves the hold as it was", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);

        await streamEnd(ctx.taskService, {
          type: "stream-end",
          workspaceId: CHILD,
          messageId: "child-for-sibling",
          metadata: {
            model: "anthropic:claude-sonnet-4-6",
            finishReason: "stop",
            muxMetadata: {
              type: "agent-peer-message",
              fromWorkspaceId: "sibling",
              relationship: "sibling",
            },
          },
          parts: [{ type: "text", text: "Answered my sibling." }],
        });
        await ctx.settle();
        expect(await turn.status()).toBe("running");
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        expect(ctx.nudges()[0][2]?.muxMetadata).toEqual(turn.muxMetadata);
      });

      // A peer's message turn that runs across the cap holds the hold's step back; its end
      // takes that step.
      test("a turn outside the held turn that runs past the cap: its end nudges", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);

        ctx.runtime.busy = true;
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(0);
        ctx.runtime.busy = false;
        await streamEnd(ctx.taskService, {
          type: "stream-end",
          workspaceId: CHILD,
          messageId: "child-for-sibling",
          metadata: {
            model: "anthropic:claude-sonnet-4-6",
            finishReason: "stop",
            muxMetadata: {
              type: "agent-peer-message",
              fromWorkspaceId: "sibling",
              relationship: "sibling",
            },
          },
          parts: [{ type: "text", text: "Answered my sibling." }],
        });
        await ctx.settle();
        expect(ctx.nudges()).toHaveLength(1);
        expect(ctx.nudges()[0][2]?.muxMetadata).toEqual(turn.muxMetadata);
      });

      // The parent's guidance queued behind Xum's nudge continues the delegated turn past the
      // nudge's end: that guidance still answers the nudge, so the hold keeps its count.
      test("a nudge whose answer the delegated turn goes on past keeps the nudge count", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);

        ctx.runtime.continuing = true;
        await turn.end("child-nudged", "Still running.");
        ctx.runtime.continuing = false;
        await turn.end("child-guided", "Still running; the API reference looks fine so far.");
        expect(await turn.status()).toBe("running");
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(2);
        expect(ctx.nudges()[1][1]).toContain(`2 of ${BASH_ONLY_REPORT_HOLD_NUDGES}`);
      });

      // As for a first report: Xum's turn that ends in failure sends the reply the child wrote.
      test.each([
        { failure: "is interrupted" },
        { failure: "fails", errorType: "model_refusal" },
        { failure: "runs out of context", errorType: "context_exceeded" },
      ] as const)("a nudge that $failure releases the held reply", async (c) => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);

        if ("errorType" in c) {
          await streamError(ctx.taskService, {
            type: "error",
            workspaceId: CHILD,
            messageId: "child-nudged",
            error: "The turn failed.",
            errorType: c.errorType,
          });
        } else {
          await streamAbort(ctx.taskService, {
            type: "stream-abort",
            workspaceId: CHILD,
            messageId: "child-nudged",
            abortReason: "user",
            metadata: {},
          });
        }
        await ctx.settle();
        expect(await turn.status()).toBe("completed");
        const reports = await reportsInParent(ctx.historyService);
        expect(reports).toHaveLength(2);
        expect(reports[1]).toStartWith(HELD_REPLY);
        expect(reports[1]).toContain("/tmp/Check API reference/output.log");
      });

      // A nudge's turn that its context recovery retries answers through the retry.
      test("a nudge that recovers from running out of context keeps the hold", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);

        // The recovery's retry waits to start.
        ctx.runtime.busy = true;
        await streamError(ctx.taskService, {
          type: "error",
          workspaceId: CHILD,
          messageId: "child-nudged",
          error: "The context window is full.",
          errorType: "context_exceeded",
        });
        await ctx.settle();
        ctx.runtime.busy = false;
        expect(await turn.status()).toBe("running");
        await turn.end("child-retried", "Still running.");
        expect(await turn.status()).toBe("running");
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(2);
        expect(ctx.nudges()[1][1]).toContain(`2 of ${BASH_ONLY_REPORT_HOLD_NUDGES}`);
      });

      // A tool step's stream end handled late finds its turn's final reply in history already;
      // the reply waits, and the final reply's own stream end decides again.
      test("a late tool step whose final reply already landed holds that reply", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        const metadata = { model: "anthropic:claude-sonnet-4-6", muxMetadata: turn.muxMetadata };
        for (const row of [
          createMuxMessage("child-step", "assistant", "Starting the check.", {
            ...metadata,
            finishReason: "tool-calls",
          }),
          createMuxMessage("child-waiting", "assistant", HELD_REPLY, {
            ...metadata,
            finishReason: "stop",
          }),
        ]) {
          assert((await ctx.historyService.appendToHistory(CHILD, row)).success, "append");
        }

        await streamEnd(ctx.taskService, {
          type: "stream-end",
          workspaceId: CHILD,
          messageId: "child-step",
          metadata: { ...metadata, finishReason: "tool-calls" },
          parts: [{ type: "text", text: "Starting the check." }],
        });
        await ctx.settle();
        expect(await turn.status()).toBe("running");
        await turn.end("child-waiting", HELD_REPLY);
        expect(await turn.status()).toBe("running");

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        expect(ctx.nudges()[0][2]?.muxMetadata).toEqual(turn.muxMetadata);
      });

      // Codex review on #8622: the held reply was the tool step's stream end, whose replay
      // settles with the latest reply in history, by then the wake turn's.
      test("a late tool step's held reply is the one that goes out after the wake turn", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        const metadata = { model: "anthropic:claude-sonnet-4-6", muxMetadata: turn.muxMetadata };
        const append = async (id: string, text: string, finishReason: "tool-calls" | "stop") => {
          const row = createMuxMessage(id, "assistant", text, { ...metadata, finishReason });
          assert((await ctx.historyService.appendToHistory(CHILD, row)).success, "append");
        };
        await append("child-step", "Starting the check.", "tool-calls");
        await append("child-waiting", HELD_REPLY, "stop");
        await streamEnd(ctx.taskService, {
          type: "stream-end",
          workspaceId: CHILD,
          messageId: "child-step",
          metadata: { ...metadata, finishReason: "tool-calls" },
          parts: [{ type: "text", text: "Starting the check." }],
        });
        await ctx.settle();
        expect(await turn.status()).toBe("running");

        ctx.running.length = 0;
        await append("child-after-wake", "The check finished.", "stop");
        await turn.end("child-after-wake", "The check finished.");
        expect(await turn.status()).toBe("completed");
        expect((await reportsInParent(ctx.historyService)).at(-1)).toBe(HELD_REPLY);
      });

      // The 2 hours count the time replies waited: once one went out, the time until the next
      // hold does not count.
      test("the time after a held reply went out does not count toward the 2 hours", async () => {
        const ctx = await setUp();
        await endChildTurn(ctx.taskService, "child-final", "Docs are fine.");
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(1);
        // The job ended while the child answered the nudge: that answer is the reply.
        ctx.running.length = 0;
        await turn.end("child-nudged", "API reference: 3 broken links.");
        expect(await turn.status()).toBe("completed");

        await advance(BASH_ONLY_REPORT_HOLD_TASK_MAX_MS, ctx.settle);
        const next = await reactivateByMonitor(ctx);
        ctx.running.push(job(Date.now(), "Check API reference again"));
        await next.end("child-waiting-again", HELD_REPLY);
        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(2);
        expect(await next.status()).toBe("running");
      });

      // The 2 hours bound one assignment: new work is the parent's decision.
      test("a parent's new work after the child used its 2 hours gets a fresh budget", async () => {
        const ctx = await setUp();
        await holdUntilTaskLimit(ctx);
        // The parent stopped the server the released report named.
        ctx.running.length = 0;
        const turn = await reactivateByParent(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        const nudgesBefore = ctx.nudges().length;

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(nudgesBefore + 1);
        expect(ctx.nudges()[nudgesBefore][1]).toContain(`1 of ${BASH_ONLY_REPORT_HOLD_NUDGES}`);
        expect(await turn.status()).toBe("running");
        expect(await reportsInParent(ctx.historyService)).toHaveLength(1);
      });

      // A monitor's wake is the child's own job, not new work: the spent budget stays spent.
      test("a monitor wake that reactivates the child after it used its 2 hours gets no fresh budget", async () => {
        const ctx = await setUp();
        await holdUntilTaskLimit(ctx);
        ctx.running.length = 0;
        const turn = await reactivateByMonitor(ctx);
        ctx.running.push(job(Date.now(), "Check API reference"));
        await turn.end("child-waiting", HELD_REPLY);
        expect(await reportsInParent(ctx.historyService)).toHaveLength(1);
        const nudgesBefore = ctx.nudges().length;

        await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
        expect(ctx.nudges()).toHaveLength(nudgesBefore);
        expect(await turn.status()).toBe("completed");
        const reports = await reportsInParent(ctx.historyService);
        expect(reports).toHaveLength(2);
        expect(reports[1]).toStartWith(HELD_REPLY);
        expect(reports[1]).toContain("/tmp/Check API reference/output.log");
      });
    });

    // The hold belongs to the attempt whose turn it holds: a successor another backend admitted
    // owns the row, and an old job's nudge or report must not reach it.
    test("a hold whose child another backend reactivated under a new attempt neither nudges nor releases", async () => {
      const ctx = await setUp({ attemptId: "att_00000000000000c1" });
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests are running; waiting for them.");
      await ctx.reactivateElsewhere("att_00000000000000c2");

      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(0);
      expect(await reportsInParent(ctx.historyService)).toEqual([]);
      // No release ran either: a publish would first end the wakes of the child's jobs.
      expect(ctx.statusAtRetire).toEqual([]);
    });

    test("a nudge waiting to start goes stale once another backend reactivates the child", async () => {
      // WorkspaceService checks this probe at every gate before the turn starts.
      const staleAtGates: Array<boolean | undefined> = [];
      const another: { reactivate?: () => Promise<void> } = {};
      const ctx = await setUp({
        attemptId: "att_00000000000000c1",
        onChildSend: async (internal) => {
          staleAtGates.push(internal?.admissionStale?.());
          await another.reactivate?.();
          staleAtGates.push(internal?.admissionStale?.());
        },
      });
      another.reactivate = () => ctx.reactivateElsewhere("att_00000000000000c2");
      ctx.running.push(job(Date.now()));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests are running; waiting for them.");

      await advance(BASH_ONLY_REPORT_HOLD_MS, ctx.settle);
      expect(ctx.nudges()).toHaveLength(1);
      expect(staleAtGates).toEqual([false, true]);
    });

    // A turn of the child's own that ends while a job runs holds a new report, so its nudges
    // count from the first again.
    test("a new hold counts its nudges from the first", async () => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now(), "Run tests"), job(Date.now(), "Serve docs"));
      await endChildTurn(ctx.taskService, "child-waiting", "Tests and docs are running.");
      await answerEveryNudge(ctx);

      // The tests exited, and their wake started a turn that ends while the docs server runs.
      await advance(BASH_ONLY_REPORT_HOLD_MS / 2, ctx.settle);
      ctx.running.splice(0, 1);
      await endChildTurn(ctx.taskService, "child-tests-done", "Tests passed; docs still serve.");
      expect(ctx.status()).toBe("running");

      // Its cap counts from the child's last answer: the next nudge is the first of this hold.
      await advance(BASH_ONLY_REPORT_HOLD_MS / 2, ctx.settle);
      expect(ctx.status()).toBe("running");
      expect(await reportsInParent(ctx.historyService)).toEqual([]);
      expect(ctx.nudges()).toHaveLength(BASH_ONLY_REPORT_HOLD_NUDGES + 1);
      expect(ctx.nudges()[BASH_ONLY_REPORT_HOLD_NUDGES][1]).toContain(
        `1 of ${BASH_ONLY_REPORT_HOLD_NUDGES}`
      );
      expect(ctx.nudges()[BASH_ONLY_REPORT_HOLD_NUDGES][1]).not.toContain("Run tests");
    });
  });

  // The parent always gets an answer: the report the child wrote before the nudge, with the
  // wakes of its jobs ended so none reawakens it for a late one.
  test.each(["the send is refused", "the turn is interrupted", "the turn fails"] as const)(
    "a nudge that fails (%s) releases the held report and ends the jobs' wakes",
    async (failure) => {
      const ctx = await setUp();
      ctx.running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS - 60_000));
      if (failure === "the send is refused") await ctx.setArchived(true);
      // The hold watches the job for a minute before it asks.
      vi.useFakeTimers();
      try {
        await endChildTurn(
          ctx.taskService,
          "child-waiting",
          "Tests are running; waiting for them."
        );
        for (let check = 0; check < 2; check++) {
          fakeTimers.advanceTimersByTime(BASH_ONLY_REPORT_HOLD_SAMPLE_MS);
          await ctx.settle();
        }
      } finally {
        vi.useRealTimers();
      }
      expect(ctx.nudges()).toHaveLength(1);
      if (failure === "the turn is interrupted") {
        await streamAbort(ctx.taskService, {
          type: "stream-abort",
          workspaceId: CHILD,
          messageId: "child-nudged",
          abortReason: "user",
          metadata: {},
        });
      } else if (failure === "the turn fails") {
        await streamError(ctx.taskService, {
          type: "error",
          workspaceId: CHILD,
          messageId: "child-nudged",
          error: "The model declined to answer.",
          errorType: "model_refusal",
        });
      }
      await ctx.settle();

      expect(ctx.status()).toBe("reported");
      const reports = await reportsInParent(ctx.historyService);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toStartWith("Tests are running; waiting for them.");
      // The job still runs, so the parent learns the report lacks its result.
      expect(reports[0]).toContain("/tmp/Run tests/output.log");
      expect(ctx.statusAtRetire).toHaveLength(1);
      expect(ctx.statusAtRetire[0]).not.toBe("reported");
    }
  );

  // A wake dispatched once the child reads reported reawakens it for a late report.
  test("the wakes of jobs that exited before the report end before the report lands", async () => {
    const { historyService, statusAtRetire, taskService } = await setUp();

    await endChildTurn(taskService, "child-final", "Build BLD-6612: check PASS-3391.");

    expect(await reportsInParent(historyService)).toEqual(["Build BLD-6612: check PASS-3391."]);
    expect(statusAtRetire).toHaveLength(1);
    expect(statusAtRetire[0]).not.toBe("reported");
  });
});

// Only an exit of the job's own sends a wake. WorkspaceService tells TaskService of every other
// end (noteExitWakeEndedWithoutWake), and the hold's timer checks the processes instead of
// counting on a wake.
describe("TaskService: a held child resumes however its job ends", () => {
  test("past the cap, a held child whose job ended without a wake is resumed", async () => {
    const { historyService, running, resumes, status, taskService } = await setUp();
    running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS + 300));
    await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");

    // Gone, and no wake and no note came: the timer alone must not leave the child waiting.
    running.length = 0;
    await waitForCondition(() => resumes().length > 0, { timeoutMs: 5_000 });
    expect(resumes()).toHaveLength(1);
    expect(resumes()[0][1]).toContain("/tmp/Run tests/output.log");

    await endChildTurn(taskService, "child-final", "The tests were stopped before they finished.");
    expect(status()).toBe("reported");
    expect(await reportsInParent(historyService)).toEqual([
      "The tests were stopped before they finished.",
    ]);
  });

  test("a held child resumes once its last job ends without a wake, naming every job that ended", async () => {
    const { running, resumes, status, taskService } = await setUp();
    running.push(job(Date.now(), "lint"), job(Date.now(), "test"));
    await endChildTurn(taskService, "child-waiting", "Lint and tests are running.");

    // One ended without a wake; the other still holds the report.
    running.splice(0, 1);
    taskService.noteExitWakeEndedWithoutWake(CHILD);
    await flushTerminalAttentionDrains(taskService);
    expect(resumes()).toHaveLength(0);
    expect(status()).toBe("running");

    running.length = 0;
    taskService.noteExitWakeEndedWithoutWake(CHILD);
    await waitForCondition(() => resumes().length > 0, { timeoutMs: 5_000 });
    expect(resumes()).toHaveLength(1);
    expect(resumes()[0][1]).toContain("/tmp/lint/output.log");
    expect(resumes()[0][1]).toContain("/tmp/test/output.log");
  });

  // An interrupt pauses a running child; a later end of its job must not start it again.
  test("a Stop of a held child ends its hold: neither a job end nor the timer resumes it", async () => {
    const { running, resumes, taskService } = await setUp();
    running.push(job(Date.now() - BASH_ONLY_REPORT_HOLD_MS + 300));
    await endChildTurn(taskService, "child-waiting", "Tests are running; waiting for them.");

    // As WorkspaceService.interruptStream does first; the Stop then ends the job's exit wake.
    taskService.markParentWorkspaceInterrupted(CHILD);
    running.length = 0;
    taskService.noteExitWakeEndedWithoutWake(CHILD);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(resumes()).toHaveLength(0);
  });

  test("a report names the jobs that exited during its turn, whose wakes Xum ends", async () => {
    const { historyService, taskService } = await setUp({
      retired: [{ processId: "build", logPath: "/tmp/build/output.log", exitCode: 2 }],
    });

    await endChildTurn(taskService, "child-final", "The build is running; waiting for it.");

    const [report] = await reportsInParent(historyService);
    expect(report.startsWith("The build is running; waiting for it.")).toBe(true);
    expect(report).toContain("/tmp/build/output.log");
    expect(report).toContain("code 2");
  });
});

// The same ends driven through a real BackgroundProcessManager: the listing is what Xum sees of a
// real job once it is gone.
describe("TaskService: a held child whose real job ends without a wake", () => {
  async function withRealJob(
    run: (
      ctx: Awaited<ReturnType<typeof setUp>>,
      manager: BackgroundProcessManager,
      spawned: { processId: string; pid: number; outputDir: string }
    ) => Promise<void>,
    /** Moves the job's start back by this much, so the hold ends that much sooner. */
    startedEarlierMs = 0
  ): Promise<void> {
    const managerRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "own-process-hold-"));
    const manager = new BackgroundProcessManager(managerRoot);
    try {
      const ctx = await setUp({
        listing: (workspaceId) =>
          manager
            .listRunningExitWakeProcesses(workspaceId)
            .map((listed) => ({ ...listed, startTimeMs: listed.startTimeMs - startedEarlierMs })),
      });
      const spawned = await manager.spawn(new LocalRuntime(process.cwd()), CHILD, "sleep 30", {
        cwd: process.cwd(),
        displayName: "server",
        exitWake: true,
      });
      if (!spawned.success) throw new Error(spawned.error);
      await endChildTurn(ctx.taskService, "child-waiting", "The server is up; waiting on it.");
      expect(ctx.status()).toBe("running");
      await run(ctx, manager, spawned);
    } finally {
      await manager.cleanup(CHILD);
      await fsPromises.rm(managerRoot, { recursive: true, force: true });
    }
  }

  test.each(["a Xum Terminate", "a SIGTERM of its process group"] as const)(
    "ended by %s, it resumes at once naming the job's log, and that turn reports",
    async (ending) => {
      await withRealJob(async (ctx, manager, spawned) => {
        if (ending === "a Xum Terminate") {
          await manager.terminate(spawned.processId, { monitorDisposition: "discard" });
        } else {
          process.kill(-spawned.pid, "SIGTERM");
        }
        await waitForCondition(() => manager.listRunningExitWakeProcesses(CHILD).length === 0, {
          timeoutMs: 10_000,
        });
        // As WorkspaceService does for an exit wake that ends without waking its owner.
        ctx.taskService.noteExitWakeEndedWithoutWake(CHILD);

        await waitForCondition(() => ctx.resumes().length > 0, { timeoutMs: 5_000 });
        expect(ctx.resumes()).toHaveLength(1);
        expect(ctx.resumes()[0][1]).toContain(`${spawned.outputDir}/output.log`);

        await endChildTurn(ctx.taskService, "child-final", "The server was stopped.");
        expect(ctx.status()).toBe("reported");
        expect(await reportsInParent(ctx.historyService)).toEqual(["The server was stopped."]);
      });
    },
    20_000
  );

  // A SIGKILL of the whole group also kills the wrapper that records the exit, so Xum still
  // lists the job as running: only the hold's own end bounds the wait.
  test("a SIGKILL of its process group resumes it at the cap, naming the job as ended", async () => {
    await withRealJob(async (ctx, _manager, spawned) => {
      process.kill(-spawned.pid, "SIGKILL");

      await waitForCondition(() => ctx.resumes().length > 0, { timeoutMs: 10_000 });
      expect(ctx.resumes()).toHaveLength(1);
      expect(ctx.resumes()[0][1]).toContain(`${spawned.outputDir}/output.log`);
      // Named as ended: no process ID to wait on or stop.
      expect(ctx.resumes()[0][1]).not.toContain(`Process ID: ${spawned.pid}`);

      await endChildTurn(ctx.taskService, "child-final", "The server died.");
      expect(ctx.status()).toBe("reported");
      expect(await reportsInParent(ctx.historyService)).toEqual(["The server died."]);
    }, BASH_ONLY_REPORT_HOLD_MS - 1_500);
  }, 20_000);

  // Archive stops the child's processes, then refuses every send to it: the report it wrote is
  // released instead.
  test("an archive that ends its job releases the report the child wrote", async () => {
    await withRealJob(async (ctx, manager) => {
      await ctx.setArchived(true);
      await manager.cleanup(CHILD);
      ctx.taskService.noteExitWakeEndedWithoutWake(CHILD);
      await waitForCondition(() => ctx.status() === "reported", { timeoutMs: 5_000 });
      await ctx.settle();

      expect(await reportsInParent(ctx.historyService)).toEqual([
        "The server is up; waiting on it.",
      ]);
    });
  }, 20_000);
});
