// A bash-only parent holds a child with `xum tool task … > out.md &`: the call prints what the
// child answers, and the shell sends it to the file. Xum's stop or crash ends that call, so the
// child's next output would reach no file. The next start stops such a child (as the call stops
// what it started when its CLI dies) and tells the parent once how to re-attach it.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "path";
import { CONTEXT_BOUNDARY_KINDS } from "@/common/constants/contextBoundary";
import { createMuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import type { SendMessageError } from "@/common/types/errors";
import type { Workspace } from "@/common/types/project";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { HistoryService } from "@/node/services/historyService";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  withStopBoundsPassed,
} from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  testTaskSettings,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { workspaceUseLeasesFor } from "@/node/services/workspaceUseLeases";
import { getSelfIdentity, linuxBirth } from "@/node/utils/concurrency/processLiveness";
import { createContextResetBoundaryMessageId } from "@/node/services/utils/messageIds";
import {
  BRIDGE_CALL_LOG_FILE,
  BridgeCallLog,
  readBridgeCalls,
} from "@/node/services/xumToolBridge/bridgeCallLog";

const PARENT = "parent-bash-only";
const CHILD = "child-held";
const GRANDCHILD = "grandchild-held";
const OUT = "/tmp/probe/out.md";
/** A workspace a held child's own task(kind: "workspace") turn created. */
const DELEGATED_TARGET = "delegated-target";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

type SendArgs = Parameters<WorkspaceHost["sendMessage"]>;

/** A sub-agent row under `parent`, in the given state. */
function child(id: string, parent: string, row: Partial<Workspace>) {
  return { id, parent, row };
}

/**
 * `holder` ran `xum tool task … > OUT &` in a bash call, and Xum stopped while that call held
 * `taskId`: the call's side log has its start and its child, and no end.
 */
async function cutHolderCall(
  historyService: HistoryService,
  sessionsDir: string,
  cut: CutCall,
  reportNow: (taskId: string) => Promise<void>
) {
  const { holder, taskId } = cut;
  const tag = `${holder}-${cut.tag ?? "1"}`;
  const out = cut.out ?? OUT;
  const messageId = `assistant-${tag}`;
  const bashCall = createMuxMessage(messageId, "assistant", "Started it.", {
    timestamp: 1_000,
    toolMode: "bashOnly",
  });
  bashCall.parts.push({
    type: "dynamic-tool",
    toolCallId: `bash-${tag}`,
    toolName: "bash",
    state: "output-available",
    input: {
      command: `xum tool task --json '{"prompt":"compare a > b"}' > ${out} 2>&1 &`,
      description: "Start the probe",
      async_after_ms: 0,
    },
    output: { success: true, output: "" },
  });
  assert((await historyService.appendToHistory(holder, bashCall)).success);
  const key = {
    workspaceId: holder,
    callId: `xumtool-${tag}`,
    messageId,
    parentToolCallId: `bash-${tag}`,
    toolName: "task",
  };
  const sideLog = new BridgeCallLog({ sessionsDir });
  await sideLog.start(key, { prompt: "compare a > b" }, "bash:Start the probe");
  await sideLog.spawned(key, { kind: "tasks", taskIds: [taskId, ...(cut.alsoHeld ?? [])] });
  if (cut.deliversAfterReport === true) {
    await reportNow(taskId);
    await sideLog.delivered(key);
  }
  const startRow = startRowOf(cut);
  if (startRow != null) await editStartRow(sessionsDir, holder, key.callId, startRow);
}

/** How a cut call's start row differs from one this process writes. */
function startRowOf(cut: CutCall): ((row: Record<string, unknown>) => void) | null {
  if (cut.olderBuild === true) {
    // A build before this one wrote neither field.
    return (row) => {
      delete row.holdsAcrossRestart;
      delete row.holderProcess;
    };
  }
  const pid = cut.runByLiveProcess;
  if (pid == null) return null;
  return (row) => {
    row.holderProcess = { pid, identity: { ...getSelfIdentity(), birth: linuxBirth(pid) } };
  };
}

async function editStartRow(
  sessionsDir: string,
  holder: string,
  callId: string,
  edit: (row: Record<string, unknown>) => void
) {
  const file = path.join(sessionsDir, holder, BRIDGE_CALL_LOG_FILE);
  const rows = (await fs.readFile(file, "utf8")).split("\n").filter((line) => line.length > 0);
  const rewritten = rows.map((line) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    if (row.callId === callId && row.kind === "start") edit(row);
    return JSON.stringify(row);
  });
  await fs.writeFile(file, `${rewritten.join("\n")}\n`);
}

/** A call the restart cut: `holder` held `taskIds`, its bash command wrote stdout to `out`. */
interface CutCall {
  holder: string;
  taskId: string;
  /** More children the same grouped call held. */
  alsoHeld?: readonly string[];
  tag?: string;
  out?: string;
  /** Written by a build before this one, whose start rows carry no holdsAcrossRestart. */
  olderBuild?: boolean;
  /** A waiting send: the child reports after the send recorded it and before the delivery. */
  deliversAfterReport?: boolean;
  /** Another Xum process on this root, still running, ran the call. */
  runByLiveProcess?: number;
}

/** The previous process's state, and a TaskService that starts over it. */
async function restartOver(
  children: ReadonlyArray<ReturnType<typeof child>>,
  cut: readonly CutCall[],
  options: {
    refuseFirstSendTo?: string;
    /** This child reports after the first cut call began and before the next one. */
    reportsBetweenCalls?: string;
    /** Records this workspace's kept prompt at each send. */
    watchPromptOf?: string;
    /** More top-level workspaces besides PARENT. */
    moreParents?: readonly string[];
    /**
     * This workspace runs a turn until its first idle wait: an idle-only send to it is refused
     * as busy, and any other is queued behind that turn. `onIdleWait` runs as that turn ends.
     */
    busyUntilIdle?: string;
    onIdleWait?: (
      historyService: HistoryService,
      resetContext: (workspaceId: string, historyService: HistoryService) => Promise<void>
    ) => Promise<void>;
    /**
     * The user's turn in this workspace starts and settles while the first notice to it is on
     * its way, after its restrictions were read, and it disables this policy.
     */
    turnDuringFirstNotice?: { to: string; toolPolicy: ToolPolicy };
    /** The user resets this workspace's context while the first notice to it is on its way. */
    resetDuringFirstNoticeTo?: string;
    /**
     * The parent's follow-up turn on this child runs: the child streams again in the new process
     * before task recovery (a durable watcher's wake can start first), and its stream stop never
     * returns.
     */
    hungTurnOn?: string;
    /** This child's own task(kind: "workspace") turn runs in a workspace it created. */
    delegatedTurnOf?: string;
  } = {}
) {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      ...[PARENT, ...(options.moreParents ?? [])].map((id) =>
        projectWorkspace(projectPath, id, id, { runtimeConfig: { type: "local" } })
      ),
      ...(options.delegatedTurnOf != null
        ? [
            projectWorkspace(projectPath, DELEGATED_TARGET, DELEGATED_TARGET, {
              runtimeConfig: { type: "local" },
              creatorWorkspaceId: options.delegatedTurnOf,
            }),
          ]
        : []),
      ...children.map(({ id, parent, row }) =>
        projectWorkspace(projectPath, id, id, {
          runtimeConfig: { type: "local" },
          parentWorkspaceId: parent,
          agentId: "explore",
          agentType: "explore",
          title: "Probe",
          ...row,
        })
      ),
    ],
    testTaskSettings()
  );
  let refuse = options.refuseFirstSendTo;
  const promptsAtSends: Array<{ to: string; prompt: string | undefined }> = [];
  let busy = options.busyUntilIdle;
  let turnDuringFirstNotice = options.turnDuringFirstNotice;
  const settledListeners: Array<(workspaceId: string, turnGeneration: symbol) => void> = [];
  const late: { historyService?: HistoryService } = {};
  const turnDuringNotice = async (turn: { to: string; toolPolicy: ToolPolicy }) => {
    assert(late.historyService != null);
    await late.historyService.appendToHistory(
      turn.to,
      createMuxMessage("manual-during-notice", "user", "stop using bash", {
        timestamp: 3_000,
        toolPolicy: turn.toolPolicy,
      })
    );
    for (const listener of settledListeners) listener(turn.to, Symbol("manual turn"));
  };
  let contextEpoch = 0;
  let resetDuringFirstNoticeTo = options.resetDuringFirstNoticeTo;
  // WorkspaceService's context reset: a durable boundary row, then the epoch advances.
  const resetContext = async (workspaceId: string, historyService: HistoryService) => {
    await historyService.appendToHistory(
      workspaceId,
      createMuxMessage(createContextResetBoundaryMessageId(), "assistant", "", {
        timestamp: 4_000,
        contextBoundaryKind: CONTEXT_BOUNDARY_KINDS.RESET,
      })
    );
    contextEpoch++;
  };
  const sendMessage = mock(async (...args: SendArgs): Promise<Result<void, SendMessageError>> => {
    if (options.watchPromptOf != null) {
      const prompt = findWorkspaceInConfig(config, options.watchPromptOf)?.taskPrompt;
      promptsAtSends.push({ to: args[0], prompt });
    }
    const turn = turnDuringFirstNotice;
    if (turn != null && args[0] === turn.to) {
      turnDuringFirstNotice = undefined;
      await turnDuringNotice(turn);
      // The session's admission gates refuse a send whose probe went stale.
      if (args[3]?.admissionStale?.() === true) {
        return Err({ type: "unknown", raw: "The send's admission went stale." });
      }
    }
    if (resetDuringFirstNoticeTo != null && args[0] === resetDuringFirstNoticeTo) {
      resetDuringFirstNoticeTo = undefined;
      assert(late.historyService != null);
      await resetContext(args[0], late.historyService);
      if (args[3]?.admissionStale?.() === true) {
        return Err({ type: "unknown", raw: "The send's admission went stale." });
      }
    }
    if (args[0] === busy && args[3]?.requireIdle === true) {
      // WorkspaceService's refusal of an idle-only send to a busy workspace.
      return Err({ type: "unknown", raw: "Workspace is busy; idle-only send was skipped." });
    }
    if (args[0] === refuse) {
      refuse = undefined;
      return Err({ type: "unknown", raw: "The workspace is busy." });
    }
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const idle = { wait: (): Promise<void> => Promise.resolve() };
  const waitForIdleAndNoQueuedMessages = mock(async () => {
    await idle.wait();
    busy = undefined;
  });
  const onWorkspaceTurnSettled = mock(
    (listener: (workspaceId: string, turnGeneration: symbol) => void) => {
      settledListeners.push(listener);
      return () => {
        settledListeners.splice(settledListeners.indexOf(listener), 1);
      };
    }
  );
  const { workspaceService } = createWorkspaceServiceMocks({
    sendMessage,
    waitForIdleAndNoQueuedMessages,
    onWorkspaceTurnSettled,
    getContextMutationEpoch: mock(() => contextEpoch),
  });
  if (options.delegatedTurnOf != null) {
    await new TaskHandleStore(config).upsertWorkspaceTurn(
      workspaceTurnRecord(options.delegatedTurnOf, DELEGATED_TARGET, "wst_delegated", "running", {
        createdWorkspace: true,
      })
    );
  }
  const live = new Set([
    options.hungTurnOn,
    options.delegatedTurnOf != null ? DELEGATED_TARGET : undefined,
  ]);
  const hungTurnOn = options.hungTurnOn;
  if (hungTurnOn != null) {
    await new TaskHandleStore(config).upsertWorkspaceTurn(
      workspaceTurnRecord(PARENT, hungTurnOn, "wst_followup", "running")
    );
  }
  const { aiService } = createAIServiceMocks(config, {
    isStreaming: mock((workspaceId: string) => live.has(workspaceId)),
    stopStream: mock(
      (workspaceId: string): Promise<Result<void>> =>
        workspaceId === hungTurnOn ? new Promise(() => undefined) : Promise.resolve(Ok(undefined))
    ),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, {
    workspaceService,
    aiService,
  });
  late.historyService = historyService;
  const onIdleWait = options.onIdleWait;
  if (onIdleWait != null) idle.wait = () => onIdleWait(historyService, resetContext);
  const reportNow = async (taskId: string) => {
    await Bun.sleep(5);
    const reportedAt = new Date().toISOString();
    await config.editConfig((cfg) => {
      for (const project of cfg.projects.values()) {
        for (const workspace of project.workspaces) {
          if (workspace.id === taskId) workspace.reportedAt = reportedAt;
        }
      }
      return cfg;
    });
    await Bun.sleep(5);
  };
  for (const [index, call] of cut.entries()) {
    if (index === 1 && options.reportsBetweenCalls != null) {
      await reportNow(options.reportsBetweenCalls);
    }
    await cutHolderCall(historyService, config.sessionsDir, call, reportNow);
  }
  await Bun.sleep(5);
  const sendsTo = (id: string) => sendMessage.mock.calls.filter(([to]) => to === id);
  const callOf = async (holder: string, tag = "1") =>
    (await readBridgeCalls(path.join(config.sessionsDir, holder))).find(
      (record) => record.callId === `xumtool-${holder}-${tag}`
    );
  return {
    config,
    taskService,
    historyService,
    sendsTo,
    callOf,
    promptsAtSends,
    resetContext,
    workspaceService,
  };
}

/** The end rows a holder's side log has for its call. */
async function endRowsOf(sessionsDir: string, holder: string, tag = "1") {
  const file = path.join(sessionsDir, holder, BRIDGE_CALL_LOG_FILE);
  return (await fs.readFile(file, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.callId === `xumtool-${holder}-${tag}` && row.kind === "end");
}

describe("the next start after a restart cut a bash-only child's holder", () => {
  test.each(["running", "interrupted"] as const)(
    "a %s child stays stopped, and the parent is told once how to re-attach it to its file",
    async (taskStatus) => {
      const { config, taskService, sendsTo, callOf } = await restartOver(
        [child(CHILD, PARENT, { taskStatus })],
        [{ holder: PARENT, taskId: CHILD }]
      );

      await taskService.recoverInterruptedTasks();

      // No restart nudge runs the child: its answer would reach no file.
      expect(sendsTo(CHILD)).toHaveLength(0);
      expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("interrupted");
      const notices = sendsTo(PARENT).map((args) => args[1]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(
        `xum tool task_send_message --task_id ${CHILD} --wait --message `
      );
      expect(notices[0]).toContain(`>> ${OUT} 2>&1`);
      expect((await callOf(PARENT))?.result?.ok).toBe(false);

      // The call ended in its side log, so a later start tells the parent nothing again.
      await taskService.recoverInterruptedTasks();
      expect(sendsTo(PARENT)).toHaveLength(1);
    }
  );

  // The child's stop interrupts the parent's follow-up turn on it first, and that turn's stream
  // stop never returns: each turn costs the stop at most the stop bound, so startup still finishes
  // and the parent is told. Calibration: an unbounded turn interrupt never lets recovery end.
  test("a child with a follow-up turn whose stream never stops is stopped, and startup recovery finishes", async () => {
    const { config, taskService, sendsTo } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "running" })],
      [{ holder: PARENT, taskId: CHILD }],
      { hungTurnOn: CHILD }
    );

    const recovered = await withStopBoundsPassed(() =>
      Promise.race([
        taskService.recoverInterruptedTasks().then(() => "finished"),
        Bun.sleep(5_000).then(() => "hung"),
      ])
    );

    expect({
      recovered,
      status: findWorkspaceInConfig(config, CHILD)?.taskStatus,
      notices: sendsTo(PARENT).length,
    }).toEqual({ recovered: "finished", status: "interrupted", notices: 1 });
  }, 30_000);

  // Recovery stops lost holders' children one after another and drains the queue once at its
  // end: a drain between those stops could launch a queued child it cancels next. A child's
  // stop that also ends the turn the child delegated schedules no drain of its own either.
  test("stopping a held child that delegated a turn ends that turn and schedules no queue drain", async () => {
    const { config, taskService } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "running" })],
      [{ holder: PARENT, taskId: CHILD }],
      { delegatedTurnOf: CHILD }
    );
    let stopping = 0;
    let drainsDuringStops = 0;
    const stop = taskService.stopDescendantAgentTask.bind(taskService);
    spyOn(taskService, "stopDescendantAgentTask").mockImplementation(async (...args) => {
      stopping++;
      try {
        return await stop(...args);
      } finally {
        stopping--;
      }
    });
    const schedule = taskService.scheduleMaybeStartQueuedTasks.bind(taskService);
    spyOn(taskService, "scheduleMaybeStartQueuedTasks").mockImplementation(() => {
      if (stopping > 0) drainsDuringStops++;
      schedule();
    });

    await taskService.recoverInterruptedTasks();

    const turn = await new TaskHandleStore(config).getWorkspaceTurn(CHILD, "wst_delegated");
    expect({ turn: turn?.status, drainsDuringStops }).toEqual({
      turn: "interrupted",
      drainsDuringStops: 0,
    });
  });

  // Two backends can share one root (the desktop app beside a `xum server`), and both start over
  // the same cut call: one of them tells the parent, once.
  test("two backends that start over the same cut call tell the parent once", async () => {
    const { config, taskService, workspaceService, sendsTo } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "running" })],
      [{ holder: PARENT, taskId: CHILD }]
    );
    const otherBackend = createTaskServiceHarness(config, { workspaceService }).taskService;

    await Promise.all([
      taskService.recoverInterruptedTasks(),
      otherBackend.recoverInterruptedTasks(),
    ]);

    expect(sendsTo(PARENT)).toHaveLength(1);
    expect(await endRowsOf(config.sessionsDir, PARENT)).toHaveLength(1);
    expect(sendsTo(CHILD)).toHaveLength(0);
  });

  // One claim covers the root: a backend that told the child without knowing its own holder was
  // cut would wake it, and its answer would pass every file.
  test("two backends that start over a nested cut keep the child's notice for its re-attach", async () => {
    const { config, taskService, workspaceService, sendsTo } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child(GRANDCHILD, CHILD, { taskStatus: "running" }),
      ],
      [
        { holder: PARENT, taskId: CHILD },
        { holder: CHILD, taskId: GRANDCHILD },
      ]
    );
    const otherBackend = createTaskServiceHarness(config, { workspaceService }).taskService;

    await Promise.all([
      taskService.recoverInterruptedTasks(),
      otherBackend.recoverInterruptedTasks(),
    ]);

    expect(sendsTo(PARENT)).toHaveLength(1);
    expect(sendsTo(CHILD)).toHaveLength(0);
    expect(sendsTo(GRANDCHILD)).toHaveLength(0);
    const kept = findWorkspaceInConfig(config, CHILD)?.taskPrompt ?? "";
    expect(kept.split(`--task_id ${GRANDCHILD} --wait`)).toHaveLength(2);
  });

  test("a notice the parent does not take leaves the call open, and the next start sends it", async () => {
    const { taskService, sendsTo, callOf } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "interrupted" })],
      [{ holder: PARENT, taskId: CHILD }],
      { refuseFirstSendTo: PARENT }
    );

    await taskService.recoverInterruptedTasks();
    expect((await callOf(PARENT))?.result).toBeNull();

    await taskService.recoverInterruptedTasks();
    expect(sendsTo(PARENT)).toHaveLength(2);
    expect((await callOf(PARENT))?.result?.ok).toBe(false);
  });

  // A send that waits on a reported child holds its follow-up turn (the child stays reported). A
  // report after the call recorded the child went to the call, or on an older build to the
  // parent as a wake: running the child again for it would repeat what it did.
  test.each([
    { reportedAt: "2000-01-01T00:00:00.000Z", order: "before", told: 1 },
    { reportedAt: "2999-01-01T00:00:00.000Z", order: "after", told: 0 },
  ])(
    "a reported child that reported $order its call is named $told time(s)",
    async ({ reportedAt, told }) => {
      const { taskService, sendsTo, callOf } = await restartOver(
        [child(CHILD, PARENT, { taskStatus: "reported", reportedAt })],
        [{ holder: PARENT, taskId: CHILD }]
      );

      await taskService.recoverInterruptedTasks();

      const notices = sendsTo(PARENT);
      expect(notices).toHaveLength(told);
      for (const notice of notices) expect(notice[1]).toContain(`--task_id ${CHILD} --wait`);
      expect(sendsTo(CHILD)).toHaveLength(0);
      expect((await callOf(PARENT))?.result?.ok).toBe(false);
    }
  );

  // A waiting send records its child before it sends; the child's earlier task can report
  // before the message is delivered, and the send then waits on the follow-up the delivery
  // starts.
  test("a child whose report landed before the waiting send delivered its message is named", async () => {
    const { taskService, sendsTo } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "reported" })],
      [{ holder: PARENT, taskId: CHILD, deliversAfterReport: true }]
    );

    await taskService.recoverInterruptedTasks();

    expect(sendsTo(PARENT)).toHaveLength(1);
    expect(sendsTo(PARENT)[0]?.[1]).toContain(`--task_id ${CHILD} --wait`);
  });

  test("a grouped call's child that reported is not run again; its sibling that still ran is named", async () => {
    const sibling = "child-sibling";
    const { taskService, sendsTo } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "reported", reportedAt: "2999-01-01T00:00:00.000Z" }),
        child(sibling, PARENT, { taskStatus: "running" }),
      ],
      [{ holder: PARENT, taskId: CHILD, alsoHeld: [sibling] }]
    );

    await taskService.recoverInterruptedTasks();

    const notice = sendsTo(PARENT)[0]?.[1];
    expect(notice).toContain(`--task_id ${sibling} --wait`);
    expect(notice).not.toContain(`--task_id ${CHILD} `);
  });

  // An upgrade's first start: a build before this one left its crash-cut calls open for good,
  // and their children ran on and reported to the parent as wakes.
  test("an open call a build before this one left gives no notice; this build's open call does", async () => {
    const oldReported = "child-old-reported";
    const oldStopped = "child-old-stopped";
    const { taskService, sendsTo, callOf } = await restartOver(
      [
        child(oldReported, PARENT, {
          taskStatus: "reported",
          reportedAt: "2999-01-01T00:00:00.000Z",
        }),
        child(oldStopped, PARENT, { taskStatus: "interrupted" }),
        child(CHILD, PARENT, { taskStatus: "interrupted" }),
      ],
      [
        {
          holder: PARENT,
          taskId: oldReported,
          alsoHeld: [oldStopped],
          tag: "old",
          olderBuild: true,
        },
        { holder: PARENT, taskId: CHILD, tag: "new" },
      ]
    );

    await taskService.recoverInterruptedTasks();

    const notices = sendsTo(PARENT);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain(`--task_id ${CHILD} --wait`);
    expect(notices[0]?.[1]).not.toContain(oldReported);
    expect(notices[0]?.[1]).not.toContain(oldStopped);
    expect(sendsTo(oldReported)).toHaveLength(0);
    expect((await callOf(PARENT, "old"))?.result).toBeNull();
    expect((await callOf(PARENT, "new"))?.result?.ok).toBe(false);
  });

  // Two backends on one root: the other one's call is live, though it began before this start.
  test("a call another running Xum process holds stays open, and its child runs on", async () => {
    const otherBackend = Bun.spawn(["sleep", "30"]);
    try {
      const { config, taskService, sendsTo, callOf } = await restartOver(
        [child(CHILD, PARENT, { taskStatus: "queued", taskPrompt: "Look at the build." })],
        [{ holder: PARENT, taskId: CHILD, runByLiveProcess: otherBackend.pid }]
      );

      await taskService.recoverInterruptedTasks();

      expect(sendsTo(PARENT)).toHaveLength(0);
      expect((await callOf(PARENT))?.result).toBeNull();
      expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).not.toBe("interrupted");
    } finally {
      otherBackend.kill();
    }
  });

  test("a workspace whose side log can't be read leaves the next workspace's notice", async () => {
    const otherParent = "parent-unreadable";
    const { config, taskService, sendsTo } = await restartOver(
      [
        child("child-of-unreadable", otherParent, { taskStatus: "interrupted" }),
        child(CHILD, PARENT, { taskStatus: "interrupted" }),
      ],
      [{ holder: PARENT, taskId: CHILD }],
      { moreParents: [otherParent] }
    );
    // A directory where the file should be: reading it throws.
    await fs.mkdir(path.join(config.sessionsDir, otherParent, BRIDGE_CALL_LOG_FILE), {
      recursive: true,
    });

    await taskService.recoverInterruptedTasks();

    expect(sendsTo(PARENT)).toHaveLength(1);
  });

  // A grouped call had A's report and waited on another child; a later waiting send held A's
  // follow-up. A owes both; the notice names it once, with the file of the call that asked last.
  test("a child that owes a later call its answer is named with that call's file", async () => {
    const { taskService, sendsTo } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "reported" })],
      [
        { holder: PARENT, taskId: CHILD, tag: "group", out: "/tmp/probe/group.md" },
        { holder: PARENT, taskId: CHILD, tag: "follow-up", out: "/tmp/probe/follow-up.md" },
      ],
      { reportsBetweenCalls: CHILD }
    );

    await taskService.recoverInterruptedTasks();

    const notices = sendsTo(PARENT);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain(">> /tmp/probe/follow-up.md 2>&1");
  });

  // Another live backend runs the child, and its call there may still hold it.
  test("a call whose child another live backend runs stays open", async () => {
    const { config, taskService, callOf } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child("child-other", PARENT, { taskStatus: "interrupted" }),
      ],
      [{ holder: PARENT, taskId: CHILD }]
    );
    await workspaceUseLeasesFor(await createTestConfig(rootDir)).hold(CHILD, "turn");

    await taskService.recoverInterruptedTasks();

    expect((await callOf(PARENT))?.result).toBeNull();
    expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("running");
  });

  // Its CLI is gone, so the queued child must not run between the stops of the call's children.
  test("a queued child of a grouped call is stopped before the queue can launch it", async () => {
    const queued = "child-queued";
    const { config, taskService, sendsTo } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child(queued, PARENT, { taskStatus: "queued", taskPrompt: "Look at the build." }),
      ],
      [{ holder: PARENT, taskId: CHILD, alsoHeld: [queued] }]
    );

    await taskService.recoverInterruptedTasks();

    // No launch was tried, and the brief stays for the re-attaching send to prepend.
    expect(sendsTo(queued)).toHaveLength(0);
    const row = findWorkspaceInConfig(config, queued);
    expect(row?.taskLaunchError).toBeUndefined();
    expect(row?.taskStatus).toBe("interrupted");
    expect(row?.taskPrompt).toBe("Look at the build.");
  });

  // Stopping the held child would stop its descendant, which the other backend runs.
  test("a call whose child's descendant another live backend runs stays open", async () => {
    const { config, taskService, callOf } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "awaiting_report" }),
        child(GRANDCHILD, CHILD, { taskStatus: "running" }),
      ],
      [{ holder: PARENT, taskId: CHILD }]
    );
    await workspaceUseLeasesFor(await createTestConfig(rootDir)).hold(GRANDCHILD, "turn");

    await taskService.recoverInterruptedTasks();

    expect((await callOf(PARENT))?.result).toBeNull();
    expect(findWorkspaceInConfig(config, GRANDCHILD)?.taskStatus).toBe("running");
  });

  // The notice starts a fresh turn: the tools the user's last message disabled stay disabled.
  test("the notice keeps the parent's caller restrictions, and is not sent when history can't tell them", async () => {
    const policy = [{ regex_match: "^bash$", action: "disable" as const }];
    const { taskService, historyService, sendsTo, callOf } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "interrupted" })],
      [{ holder: PARENT, taskId: CHILD }]
    );
    await historyService.appendToHistory(
      PARENT,
      createMuxMessage("manual-restricted", "user", "run the probe", {
        timestamp: 2_000,
        toolPolicy: policy,
      })
    );
    const iterate = historyService.iterateFullHistory.bind(historyService);
    const unreadable = spyOn(historyService, "iterateFullHistory").mockImplementation(() =>
      Promise.resolve(Err("history is unreadable"))
    );

    await taskService.recoverInterruptedTasks();
    expect(sendsTo(PARENT)).toHaveLength(0);
    expect((await callOf(PARENT))?.result).toBeNull();

    unreadable.mockImplementation(iterate);
    await taskService.recoverInterruptedTasks();
    const notices = sendsTo(PARENT);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[2]).toMatchObject({ toolPolicy: policy });
  });

  // Queued behind the user's turn, the notice would run after it with the restrictions read
  // before it: a stricter message the user sent meanwhile must hold for the notice too.
  test("a busy parent is told once its turn ends, with the restrictions that turn set", async () => {
    const policy = [{ regex_match: "^bash$", action: "disable" as const }];
    const { taskService, sendsTo, callOf } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "interrupted" })],
      [{ holder: PARENT, taskId: CHILD }],
      {
        busyUntilIdle: PARENT,
        onIdleWait: async (history) => {
          await history.appendToHistory(
            PARENT,
            createMuxMessage("manual-stricter", "user", "stop using bash", {
              timestamp: 3_000,
              toolPolicy: policy,
            })
          );
        },
      }
    );

    await taskService.recoverInterruptedTasks();
    expect((await callOf(PARENT))?.result).toBeNull();

    await flushTerminalAttentionDrains(taskService);
    const delivered = sendsTo(PARENT).at(-1);
    expect(delivered?.[1]).toContain(`--task_id ${CHILD} --wait`);
    expect(delivered?.[2]).toMatchObject({ toolPolicy: policy });
    expect((await callOf(PARENT))?.result?.ok).toBe(false);
  });

  // The restrictions are read before the wake's own awaits; a user turn that starts and settles
  // in them is gone by the idle check, and only the probe tells the send it read old grants.
  test("a parent's turn that settles while the notice is on its way makes it read the restrictions again", async () => {
    const policy = [{ regex_match: "^bash$", action: "disable" as const }];
    const { taskService, sendsTo, callOf } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "interrupted" })],
      [{ holder: PARENT, taskId: CHILD }],
      { turnDuringFirstNotice: { to: PARENT, toolPolicy: policy } }
    );

    await taskService.recoverInterruptedTasks();
    await flushTerminalAttentionDrains(taskService);

    const notices = sendsTo(PARENT);
    expect(notices).toHaveLength(2);
    expect(notices[1]?.[2]).toMatchObject({ toolPolicy: policy });
    expect((await callOf(PARENT))?.result?.ok).toBe(false);
  });

  // A context reset drops the rows before it from every later request: the notice must not bring
  // back the command (or its file) that only such a row holds.
  test("a holding command from before a context reset is not quoted in the notice", async () => {
    const { taskService, historyService, sendsTo } = await restartOver(
      [child(CHILD, PARENT, { taskStatus: "interrupted" })],
      [{ holder: PARENT, taskId: CHILD }]
    );
    await historyService.appendToHistory(
      PARENT,
      createMuxMessage(createContextResetBoundaryMessageId(), "assistant", "", {
        timestamp: 2_000,
        contextBoundaryKind: CONTEXT_BOUNDARY_KINDS.RESET,
      })
    );

    await taskService.recoverInterruptedTasks();

    const notice = sendsTo(PARENT)[0]?.[1] ?? "";
    expect(notice).toContain(`--task_id ${CHILD} --wait`);
    expect(notice).not.toContain(OUT);
    expect(notice).not.toContain("compare a > b");
  });

  // A reset drops the rows before it from every later request; a notice built before it would
  // bring back the command (and its file) that only those rows hold.
  test.each(["while the busy parent's turn runs", "while the notice is on its way"] as const)(
    "a context reset %s leaves the holding command out of the notice",
    async (when) => {
      const { taskService, sendsTo, callOf } = await restartOver(
        [child(CHILD, PARENT, { taskStatus: "interrupted" })],
        [{ holder: PARENT, taskId: CHILD }],
        when === "while the notice is on its way"
          ? { resetDuringFirstNoticeTo: PARENT }
          : {
              busyUntilIdle: PARENT,
              onIdleWait: (history, resetContext) => resetContext(PARENT, history),
            }
      );

      await taskService.recoverInterruptedTasks();
      await flushTerminalAttentionDrains(taskService);

      const delivered = sendsTo(PARENT).at(-1)?.[1] ?? "";
      expect(delivered).toContain(`--task_id ${CHILD} --wait`);
      expect(delivered).not.toContain(OUT);
      expect((await callOf(PARENT))?.result?.ok).toBe(false);
    }
  );

  // A woken parent re-attaches its child at once, and that send takes the child's kept prompt
  // as it is then: the child's own notice must already be in it.
  test("a child that held a child of its own has its notice kept before its parent is woken", async () => {
    const { taskService, promptsAtSends } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child(GRANDCHILD, CHILD, { taskStatus: "running" }),
      ],
      [
        { holder: PARENT, taskId: CHILD },
        { holder: CHILD, taskId: GRANDCHILD },
      ],
      { watchPromptOf: CHILD }
    );

    await taskService.recoverInterruptedTasks();

    const parentWake = promptsAtSends.find(({ to }) => to === PARENT);
    expect(parentWake?.prompt).toContain(`--task_id ${GRANDCHILD} --wait`);
  });

  // The kept prompt outlives a reset of the child's context: the re-attach prepends it to the
  // context the child has then, so it must not bring back a command only discarded rows held.
  test("a child reset before its re-attach is sent no command from before the reset", async () => {
    const inner = path.join(rootDir, "inner.md");
    const { taskService, historyService, sendsTo, resetContext } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child(GRANDCHILD, CHILD, { taskStatus: "running" }),
      ],
      [
        { holder: PARENT, taskId: CHILD },
        { holder: CHILD, taskId: GRANDCHILD, out: inner },
      ]
    );
    await taskService.recoverInterruptedTasks();
    await resetContext(CHILD, historyService);

    const reattached = await taskService.sendAgentTreeMessage(PARENT, CHILD, "Continue your task.");

    expect(reattached.success).toBe(true);
    const prompts = sendsTo(CHILD).map(([, prompt]) => prompt);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`--task_id ${GRANDCHILD} --wait`);
    expect(prompts[0]).not.toContain(inner);
    expect(prompts[0]).not.toContain("compare a > b");
  });

  // The child would answer its notice before its own parent re-attached it, past every file.
  test("a child that held a child of its own gets its notice with its re-attach, not as a wake", async () => {
    const { config, taskService, sendsTo } = await restartOver(
      [
        child(CHILD, PARENT, { taskStatus: "running" }),
        child(GRANDCHILD, CHILD, { taskStatus: "running" }),
      ],
      [
        { holder: PARENT, taskId: CHILD },
        { holder: CHILD, taskId: GRANDCHILD },
      ]
    );

    await taskService.recoverInterruptedTasks();

    const notices = sendsTo(PARENT);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain(`--task_id ${CHILD} --wait`);
    expect(sendsTo(CHILD)).toHaveLength(0);
    expect(sendsTo(GRANDCHILD)).toHaveLength(0);
    expect(findWorkspaceInConfig(config, CHILD)?.taskPrompt).toContain(
      `--task_id ${GRANDCHILD} --wait`
    );
  });
});
