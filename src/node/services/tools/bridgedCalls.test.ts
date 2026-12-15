/* eslint-disable @typescript-eslint/await-thenable -- bun:test types `rejects` as non-thenable */
/**
 * `xum tool` calls of task, task_send_message and workflow_run (bash-only experiment): they block
 * until a result, and the CLI process ending stops what they started.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterAll, describe, expect, it, mock } from "bun:test";
import assert from "node:assert";
import type { Tool, ToolExecutionOptions } from "ai";
import { resolveBackgroundWorkAttentionPolicy } from "@/common/types/backgroundWorkAttention";
import { Ok } from "@/common/types/result";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import type { StartedWork } from "@/node/services/xumToolBridge/bridgeCallLog";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { parseBridgedInput } from "@/node/services/xumToolBridge/bridgedTools";
import { createTaskTool } from "./task";
import { createTaskSendMessageTool } from "./task_send_message";
import { createWorkflowRunTool } from "./workflow_run";
import { BridgedHolders } from "@/node/services/xumToolBridge/bridgedHolders";
import { createTestToolConfig, noopWorkspaceTurnWakeHold, TestTempDir } from "./testHelpers";

/** The bash call the bridged calls run under. */
const BASH_CALL = { messageId: "msg-1", toolCallId: "bash-1" };

/** The options of a bridged call; `endsAfterStart` makes its CLI process die once work started. */
function bridgedOptions(endsAfterStart = false): {
  options: ToolExecutionOptions<Record<string, unknown>>;
  started: StartedWork[];
} {
  const started: StartedWork[] = [];
  const cli = new AbortController();
  return {
    started,
    options: {
      toolCallId: "xumtool-1",
      messages: [],
      abortSignal: cli.signal,
      context: bridgedCallContext({
        isHeld: () => false,
        answered: () => undefined,
        bashCall: BASH_CALL,
        started: (work) => {
          started.push(work);
          if (endsAfterStart) cli.abort();
          return Promise.resolve();
        },
      }),
    },
  };
}

interface ExecutableTool {
  execute: (input: unknown, options: unknown) => Promise<unknown>;
}

const tempDir = new TestTempDir("bridged-calls");
afterAll(() => tempDir[Symbol.dispose]());

const LONG_REPORT = "line\n".repeat(20_000);

describe("bridged task", () => {
  function setup(waitForAgentReport: TaskService["waitForAgentReport"]) {
    const create = mock((_args: { attentionPolicy?: string }) =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    );
    const stopDescendantAgentTask = mock(() =>
      Promise.resolve(Ok({ stoppedTaskIds: ["child-1"] }))
    );
    const waits = mock(waitForAgentReport);
    const taskService = {
      create,
      waitForAgentReport: waits,
      stopDescendantAgentTask,
    } as unknown as TaskService;
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      taskService,
    }) as unknown as ExecutableTool;
    return { tool, create, waits, stopDescendantAgentTask };
  }

  it("blocks until the report and returns it whole, with no handle to await", async () => {
    const { tool, create, waits } = setup(() => Promise.resolve({ reportMarkdown: LONG_REPORT }));
    const { options, started } = bridgedOptions();

    const result = (await tool.execute(
      { agentId: "explore", prompt: "look", title: "Look" },
      options
    )) as { status: string; taskId: string; reportMarkdown: string; nextCharOffset?: number };

    expect(result).toMatchObject({ status: "completed", taskId: "child-1" });
    expect(result.reportMarkdown).toBe(LONG_REPORT);
    expect(result.nextCharOffset).toBeUndefined();
    expect(started).toEqual([{ kind: "tasks", taskIds: ["child-1"] }]);
    // A parent's stream end must not hold for the child: the CLI process waits for it.
    expect(create.mock.calls[0]?.[0]?.attentionPolicy).toBe("notify_on_terminal");
    // A queued message must not end the wait early.
    expect(waits.mock.calls[0]?.[1]).toMatchObject({ backgroundOnMessageQueued: false });
  });

  it("stops the child when the CLI process ends first", async () => {
    const report = Promise.withResolvers<{ reportMarkdown: string }>();
    const { tool, stopDescendantAgentTask } = setup(() => report.promise);
    stopDescendantAgentTask.mockImplementation(() => {
      report.reject(new Error("Task stopped"));
      return Promise.resolve(Ok({ stoppedTaskIds: ["child-1"] }));
    });
    const { options } = bridgedOptions(true);

    const call = tool.execute({ agentId: "explore", prompt: "look", title: "Look" }, options);

    await expect(call).rejects.toThrow(/stopped/);
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-1");
  });

  it("stops every child its creates made when the CLI process ends during creation", async () => {
    const { tool, create, stopDescendantAgentTask } = setup(() => new Promise(() => undefined));
    const cli = new AbortController();
    const started: StartedWork[] = [];
    const late = Promise.withResolvers<ReturnType<typeof create>>();
    create.mockImplementationOnce(() =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    );
    // The CLI process ends while the second create is still running; that create then succeeds.
    create.mockImplementationOnce(() => {
      cli.abort();
      return late.promise as unknown as ReturnType<typeof create>;
    });
    const call = tool.execute(
      { agentId: "explore", prompt: "look", title: "Look", n: 2 },
      {
        toolCallId: "xumtool-1",
        messages: [],
        abortSignal: cli.signal,
        context: bridgedCallContext({
          isHeld: () => false,
          answered: () => undefined,
          bashCall: BASH_CALL,
          started: (work) => {
            started.push(work);
            return Promise.resolve();
          },
        }),
      }
    );
    late.resolve(Ok({ taskId: "child-2", kind: "agent" as const, status: "running" as const }));

    await expect(call).rejects.toThrow(/process ended/);
    expect(stopDescendantAgentTask).toHaveBeenCalledTimes(2);
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-1");
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-2");
    expect(started.at(-1)).toEqual({ kind: "tasks", taskIds: ["child-1", "child-2"] });
  });

  it("records each child as its create succeeds, before the other creates settle", async () => {
    const { tool, create } = setup((taskId) =>
      Promise.resolve({ reportMarkdown: `report of ${taskId}` })
    );
    const late = Promise.withResolvers<ReturnType<typeof create>>();
    create.mockImplementationOnce(() =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    );
    create.mockImplementationOnce(() => late.promise as unknown as ReturnType<typeof create>);
    const started: StartedWork[] = [];
    const firstRecord = Promise.withResolvers<string>();
    const call = tool.execute(
      { agentId: "explore", prompt: "look", title: "Look", n: 2 },
      {
        toolCallId: "xumtool-1",
        messages: [],
        abortSignal: new AbortController().signal,
        context: bridgedCallContext({
          isHeld: () => false,
          answered: () => undefined,
          bashCall: BASH_CALL,
          started: (work) => {
            started.push(work);
            firstRecord.resolve("recorded");
            return Promise.resolve();
          },
        }),
      }
    );
    // The side log names the first child while the second create runs. A watchdog turns a
    // missing record into a failed assertion.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      firstRecord.promise,
      new Promise<string>((resolve) => {
        watchdog = setTimeout(() => resolve("no record"), 3_000);
      }),
    ]);
    clearTimeout(watchdog);
    expect(first).toBe("recorded");
    expect(started).toEqual([{ kind: "tasks", taskIds: ["child-1"] }]);

    late.resolve(Ok({ taskId: "child-2", kind: "agent" as const, status: "running" as const }));
    await call;
    expect(started).toEqual([
      { kind: "tasks", taskIds: ["child-1"] },
      { kind: "tasks", taskIds: ["child-1", "child-2"] },
    ]);
  });

  it("waits on each child's report as soon as its create settles", async () => {
    const waited = Promise.withResolvers<string>();
    const { tool, create } = setup((taskId) => {
      waited.resolve(taskId);
      return Promise.resolve({ reportMarkdown: `report of ${taskId}` });
    });
    const late = Promise.withResolvers<ReturnType<typeof create>>();
    create.mockImplementationOnce(() =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    );
    create.mockImplementationOnce(() => late.promise as unknown as ReturnType<typeof create>);
    const { options } = bridgedOptions();

    const call = tool.execute({ agentId: "explore", prompt: "look", title: "Look", n: 2 }, options);
    // While the second create runs, a report the first child gives must reach a waiter, or it
    // would go to the parent's chat. A watchdog turns a missing waiter into a failed assertion.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      waited.promise,
      new Promise<string>((resolve) => {
        watchdog = setTimeout(() => resolve("no waiter"), 3_000);
      }),
    ]);
    clearTimeout(watchdog);
    expect(first).toBe("child-1");

    late.resolve(Ok({ taskId: "child-2", kind: "agent" as const, status: "running" as const }));
    const result = (await call) as { reports: Array<{ taskId: string; reportMarkdown: string }> };
    expect(result.reports.map((report) => report.reportMarkdown)).toEqual([
      "report of child-1",
      "report of child-2",
    ]);
  });

  // A message to a child whose report the call already has would get an answer no call prints.
  // The call records all its children again as each create settles: an answered one stays out.
  it("stops holding each child once it has that child's report", async () => {
    const reports = {
      "child-1": Promise.withResolvers<{ reportMarkdown: string }>(),
      "child-2": Promise.withResolvers<{ reportMarkdown: string }>(),
    };
    const { tool, create } = setup((taskId) =>
      taskId === "child-1" ? reports["child-1"].promise : reports["child-2"].promise
    );
    const late = Promise.withResolvers<ReturnType<typeof create>>();
    create.mockImplementationOnce(() =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    );
    create.mockImplementationOnce(() => late.promise as unknown as ReturnType<typeof create>);
    // As the bridge wires a call: the children it records are held until it has their answers.
    const holders = new BridgedHolders();
    const holds = holders.open();
    const options = {
      toolCallId: "xumtool-1",
      messages: [],
      context: bridgedCallContext({
        bashCall: BASH_CALL,
        isHeld: (taskId) => holders.isHeld(taskId),
        answered: holds.drop,
        started: (work) => {
          if (work.kind === "tasks") holds.add(work.taskIds);
          return Promise.resolve();
        },
      }),
    };
    const until = async (done: () => boolean) => {
      for (let tries = 0; tries < 100 && !done(); tries++) await Bun.sleep(10);
    };

    const call = tool.execute({ agentId: "explore", prompt: "look", title: "Look", n: 2 }, options);
    await until(() => holders.isHeld("child-1"));
    reports["child-1"].resolve({ reportMarkdown: "one" });
    await until(() => !holders.isHeld("child-1"));
    late.resolve(Ok({ taskId: "child-2", kind: "agent" as const, status: "running" as const }));
    await until(() => holders.isHeld("child-2"));

    expect([holders.isHeld("child-1"), holders.isHeld("child-2")]).toEqual([false, true]);
    reports["child-2"].resolve({ reportMarkdown: "two" });
    await call;
    expect(holders.isHeld("child-2")).toBe(false);
  });

  it("fails and stops the child when the child fails", async () => {
    const { tool, stopDescendantAgentTask } = setup(() =>
      Promise.reject(new Error("Task interrupted"))
    );
    const { options } = bridgedOptions();

    await expect(
      tool.execute({ agentId: "explore", prompt: "look", title: "Look" }, options)
    ).rejects.toThrow("Task interrupted");
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-1");
  });
});

/**
 * A workspace turn's stored record, and the wakes recorded as delivered: what a restart reads to
 * decide whether the turn's owner is still owed a wake.
 */
function turnRecordDouble() {
  const record = { status: "running", updatedAt: "2026-12-11T00:00:00.000Z" };
  const consumed: unknown[] = [];
  return {
    consumed,
    settle: (status: "completed" | "interrupted") => {
      record.status = status;
      record.updatedAt = "2026-12-11T00:00:01.000Z";
    },
    methods: {
      getWorkspaceTurnRecord: () => Promise.resolve({ ...record }),
      markWorkspaceTurnTerminalAttentionConsumed: (params: unknown) => {
        consumed.push(params);
        return Promise.resolve();
      },
    },
  };
}

describe("bridged task with kind workspace", () => {
  it("returns the turn's result and records its wake as delivered", async () => {
    const turnManager = turnRecordDouble();
    const workspaceTurnManager = {
      holdWorkspaceTurnWakes: noopWorkspaceTurnWakeHold,
      createWorkspaceTurnWhenSlotFree: () =>
        Promise.resolve(Ok({ taskId: "wst_ws", workspaceId: "ws-2", status: "running" })),
      waitForWorkspaceTurn: () => {
        turnManager.settle("completed");
        return Promise.resolve({
          taskId: "wst_ws",
          workspaceId: "ws-2",
          updatedAt: "2026-12-11T00:00:01.000Z",
          reportMarkdown: "done",
        });
      },
      ...turnManager.methods,
    } as unknown as WorkspaceTurnManager;
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      taskService: {} as unknown as TaskService,
      workspaceTurnManager,
    }) as unknown as ExecutableTool;
    const { options } = bridgedOptions();

    const result = await tool.execute({ kind: "workspace", prompt: "go", title: "W" }, options);

    expect(result).toMatchObject({ status: "completed", taskId: "wst_ws", reportMarkdown: "done" });
    expect(turnManager.consumed).toEqual([
      {
        ownerWorkspaceId: "parent",
        consumingWorkspaceId: "parent",
        handleId: "wst_ws",
        status: "completed",
        updatedAt: "2026-12-11T00:00:01.000Z",
      },
    ]);
  });
});

describe("bridged task_send_message", () => {
  interface Answer {
    reportMarkdown: string;
    title?: string;
  }
  function setup(params: {
    descendant: boolean;
    delivery?: { delivery: "accepted" } | { delivery: "reactivated"; executionTaskId: string };
    liveTurn?: { ownerWorkspaceId: string; handleId: string };
    /** The turn the child runs once the send went out, when it differs from the one before. */
    liveTurnAfterSend?: { ownerWorkspaceId: string; handleId: string };
    /** The snapshot after the send fails, e.g. on an unreadable config. */
    snapshotFailsAfterSend?: boolean;
    /** The relation the send found, when it differs from the one checked before it. */
    relation?: "target_ancestor";
    sendThrows?: boolean;
    /** The tool of a bash-only turn, whose schema takes wait. */
    bashOnly?: boolean;
  }) {
    const report = Promise.withResolvers<Answer>();
    const turn = Promise.withResolvers<Answer>();
    const order: string[] = [];
    const released: string[] = [];
    // As the real hold: a release ends the wait without a report.
    const holdNextAgentReport = mock(() => {
      order.push("hold");
      return {
        report: report.promise,
        release: () => {
          released.push("hold");
          report.reject(new Error("The report hold was released"));
        },
      };
    });
    report.promise.catch(() => undefined);
    const sendAgentTreeMessage = mock(() => {
      order.push("send");
      if (params.sendThrows === true) return Promise.reject(new Error("config write failed"));
      return Promise.resolve(
        Ok({
          ...(params.delivery ?? { delivery: "accepted" as const }),
          relation:
            params.relation ??
            (params.descendant ? ("target_descendant" as const) : ("peer" as const)),
        })
      );
    });
    const stopDescendantAgentTask = mock(() => {
      report.reject(new Error("Task stopped"));
      turn.reject(new Error("Workspace turn interrupted"));
      return Promise.resolve(Ok({ stoppedTaskIds: ["child-1"] }));
    });
    const taskService = {
      isDescendantAgentTask: () => Promise.resolve(params.descendant),
      holdNextAgentReport,
      getDescendantAgentTaskExecutionSnapshot: () => {
        const sent = order.includes("send");
        order.push("snapshot");
        if (sent && params.snapshotFailsAfterSend === true) {
          return Promise.reject(new Error("config read failed"));
        }
        const live = sent ? (params.liveTurnAfterSend ?? params.liveTurn) : params.liveTurn;
        return Promise.resolve(
          live != null
            ? {
                ownerWorkspaceId: live.ownerWorkspaceId,
                record: { handleId: live.handleId, status: "running" },
              }
            : null
        );
      },
      sendAgentTreeMessage,
      stopDescendantAgentTask,
    } as unknown as TaskService;
    const waitForWorkspaceTurn = mock(
      (_handleId: string, _options: { ownerWorkspaceId?: string }) => turn.promise
    );
    const turnManager = turnRecordDouble();
    const tool = createTaskSendMessageTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      ...(params.bashOnly === true ? { bashVariant: "bashOnly" as const } : {}),
      taskService,
      workspaceTurnManager: {
        waitForWorkspaceTurn,
        ...turnManager.methods,
      } as unknown as WorkspaceTurnManager,
    }) as unknown as ExecutableTool;
    void turn.promise.then(
      () => turnManager.settle("completed"),
      () => turnManager.settle("interrupted")
    );
    return {
      tool,
      report,
      turn,
      order,
      consumed: turnManager.consumed,
      released,
      holdNextAgentReport,
      waitForWorkspaceTurn,
      stopDescendantAgentTask,
    };
  }

  it("to a running descendant, takes the hold before the send and returns the child's next report", async () => {
    const { tool, report, order, waitForWorkspaceTurn } = setup({ descendant: true });
    const { options, started } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    report.resolve({ reportMarkdown: "next report" });

    expect(await call).toEqual({
      status: "reported",
      taskId: "child-1",
      reportMarkdown: "next report",
    });
    // The hold comes before the send; a snapshot after it finds no turn to wait on.
    expect(order).toEqual(["hold", "snapshot", "send", "snapshot"]);
    expect(started).toEqual([{ kind: "tasks", taskIds: ["child-1"] }]);
    expect(waitForWorkspaceTurn).not.toHaveBeenCalled();
  });

  // The send can reactivate the child, whose turn is then persisted and prepared for seconds: a
  // stop or crash in them must find the child in the call's side log, and a report before the
  // delivery answered an earlier message (lostHolders.ts).
  it("records the child before the send, and the delivery after it", async () => {
    const { tool, report, order } = setup({ descendant: true });
    const options = {
      toolCallId: "xumtool-1",
      messages: [],
      abortSignal: new AbortController().signal,
      context: bridgedCallContext({
        isHeld: () => false,
        answered: () => undefined,
        bashCall: BASH_CALL,
        started: () => {
          order.push("record");
          return Promise.resolve();
        },
        delivered: () => {
          order.push("delivered");
          return Promise.resolve();
        },
      }),
    };

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    report.resolve({ reportMarkdown: "next report" });
    await call;

    expect(order).toEqual(["hold", "snapshot", "record", "send", "delivered", "snapshot"]);
  });

  // A reported child's turn publishes no report: only the turn's result answers the send.
  it("to a reported descendant, returns the result of the turn the send starts", async () => {
    const { tool, turn, released, waitForWorkspaceTurn } = setup({
      descendant: true,
      delivery: { delivery: "reactivated", executionTaskId: "wst_turn" },
    });
    const { options } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    turn.resolve({ reportMarkdown: "TWO" });

    expect(await call).toEqual({ status: "reported", taskId: "child-1", reportMarkdown: "TWO" });
    expect(waitForWorkspaceTurn.mock.calls[0]?.[0]).toBe("wst_turn");
    expect(waitForWorkspaceTurn.mock.calls[0]?.[1]).toMatchObject({ ownerWorkspaceId: "parent" });
    expect(released).toEqual(["hold"]);
  });

  // The CLI printed the turn's answer: a restart must not wake the parent for that turn again.
  it.each([
    ["the turn answers", false, "completed"],
    ["the CLI process ends first", true, "interrupted"],
  ] as const)("records the turn's wake as delivered when %s", async (_case, cliDies, status) => {
    const { tool, turn, consumed } = setup({
      descendant: true,
      delivery: { delivery: "reactivated", executionTaskId: "wst_turn" },
    });
    const { options } = bridgedOptions(cliDies);

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    if (!cliDies) turn.resolve({ reportMarkdown: "TWO" });
    await call.catch(() => undefined);

    expect(consumed).toEqual([
      {
        ownerWorkspaceId: "parent",
        consumingWorkspaceId: "parent",
        handleId: "wst_turn",
        status,
        updatedAt: "2026-12-11T00:00:01.000Z",
      },
    ]);
  });

  it("answers with the turn the send starts, not a report that landed before the send", async () => {
    const { tool, report, turn } = setup({
      descendant: true,
      delivery: { delivery: "reactivated", executionTaskId: "wst_turn" },
    });
    // The child reports its previous task after the hold, then the send reactivates it.
    report.resolve({ reportMarkdown: "previous report" });
    const { options } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    turn.resolve({ reportMarkdown: "TWO" });

    expect(await call).toEqual({ status: "reported", taskId: "child-1", reportMarkdown: "TWO" });
  });

  // Another send reactivated the child between this send's snapshot and its send, which then
  // joined that turn: the turn found after the send answers.
  it("into a turn another send started meanwhile, returns that turn's result", async () => {
    const { tool, turn, waitForWorkspaceTurn } = setup({
      descendant: true,
      liveTurnAfterSend: { ownerWorkspaceId: "parent", handleId: "wst_other" },
    });
    const { options } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);
    turn.resolve({ reportMarkdown: "THREE" });

    expect(await call).toEqual({ status: "reported", taskId: "child-1", reportMarkdown: "THREE" });
    expect(waitForWorkspaceTurn.mock.calls[0]?.[0]).toBe("wst_other");
  });

  // A hold left in place would take the child's next report from the parent for good.
  it("releases the hold when the snapshot after the send fails", async () => {
    const { tool, released } = setup({ descendant: true, snapshotFailsAfterSend: true });
    const { options } = bridgedOptions();

    await expect(
      tool.execute({ task_id: "child-1", message: "go on", wait: true }, options)
    ).rejects.toThrow("config read failed");
    expect(released).toEqual(["hold"]);
  });

  it("into a turn the descendant already runs, returns that turn's result", async () => {
    const { tool, turn, waitForWorkspaceTurn } = setup({
      descendant: true,
      liveTurn: { ownerWorkspaceId: "grandparent", handleId: "wst_live" },
    });
    const { options } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "also this", wait: true }, options);
    turn.resolve({ reportMarkdown: "both done" });

    expect(await call).toEqual({
      status: "reported",
      taskId: "child-1",
      reportMarkdown: "both done",
    });
    expect(waitForWorkspaceTurn.mock.calls[0]?.[0]).toBe("wst_live");
    expect(waitForWorkspaceTurn.mock.calls[0]?.[1]).toMatchObject({
      ownerWorkspaceId: "grandparent",
    });
  });

  it("to anyone else, answers with the delivery at once", async () => {
    const { tool, holdNextAgentReport } = setup({ descendant: false });
    const { options } = bridgedOptions();

    expect(await tool.execute({ task_id: "peer-1", message: "hi" }, options)).toEqual({
      status: "accepted",
      taskId: "peer-1",
      targetRelation: "sibling",
    });
    expect(holdNextAgentReport).not.toHaveBeenCalled();
  });

  // A workspace turn's target that holds a parallel slot can message its owner while the owner
  // waits for a slot in its own task call: a wait there would hold the slot the owner waits for.
  it("to the workspace that is not its descendant, with --wait, answers with the delivery at once", async () => {
    const { tool, holdNextAgentReport, waitForWorkspaceTurn } = setup({ descendant: false });
    const { options } = bridgedOptions();

    expect(
      await tool.execute({ task_id: "owner-1", message: "need your call", wait: true }, options)
    ).toEqual({ status: "accepted", taskId: "owner-1", targetRelation: "sibling" });
    expect(holdNextAgentReport).not.toHaveBeenCalled();
    expect(waitForWorkspaceTurn).not.toHaveBeenCalled();
  });

  // A hold left registered would swallow the child's next report and keep the parent blocked.
  it("releases the hold when the send throws", async () => {
    const { tool, released } = setup({ descendant: true, sendThrows: true });
    const { options } = bridgedOptions();

    await expect(
      tool.execute({ task_id: "child-1", message: "go on", wait: true }, options)
    ).rejects.toThrow("config write failed");
    expect(released).toEqual(["hold"]);
  });

  it("answers with the delivery, and stops nothing, when the send finds another relation", async () => {
    const { tool, released, stopDescendantAgentTask } = setup({
      descendant: true,
      relation: "target_ancestor",
    });
    const { options } = bridgedOptions();

    expect(
      await tool.execute({ task_id: "child-1", message: "go on", wait: true }, options)
    ).toEqual({
      status: "accepted",
      taskId: "child-1",
      targetRelation: "ancestor",
    });
    expect(released).toEqual(["hold"]);
    expect(stopDescendantAgentTask).not.toHaveBeenCalled();
  });

  /** Settles to "pending" when the call is still waiting once its send went out. */
  async function settledAtOnce(call: Promise<unknown>): Promise<unknown> {
    return await Promise.race([call, Bun.sleep(50).then(() => "pending")]);
  }

  it.each([
    [
      "an idle reported descendant",
      { delivery: "reactivated" as const, executionTaskId: "wst_turn" },
    ],
    ["a running descendant", { delivery: "accepted" as const }],
  ])(
    "without wait, returns the delivery to %s at once and stops nothing",
    async (_case, delivery) => {
      const { tool, holdNextAgentReport, waitForWorkspaceTurn, stopDescendantAgentTask } = setup({
        descendant: true,
        delivery,
      });
      const { options } = bridgedOptions(true);

      expect(
        await settledAtOnce(tool.execute({ task_id: "child-1", message: "go on" }, options))
      ).toMatchObject({ status: delivery.delivery, taskId: "child-1" });
      // Nothing waits for the answer, so the CLI process ending stops nothing.
      expect(holdNextAgentReport).not.toHaveBeenCalled();
      expect(waitForWorkspaceTurn).not.toHaveBeenCalled();
      expect(stopDescendantAgentTask).not.toHaveBeenCalled();
    }
  );

  it("without wait, a broadcast to several descendants returns every delivery at once", async () => {
    const { tool } = setup({ descendant: true });
    const sends = ["child-1", "child-2", "child-3"].map((taskId) =>
      settledAtOnce(tool.execute({ task_id: taskId, message: "status?" }, bridgedOptions().options))
    );

    expect(await Promise.all(sends)).toEqual([
      { status: "accepted", taskId: "child-1", targetRelation: "descendant" },
      { status: "accepted", taskId: "child-2", targetRelation: "descendant" },
      { status: "accepted", taskId: "child-3", targetRelation: "descendant" },
    ]);
  });

  it("takes wait only in a bash-only turn, where it returns the child's answer", async () => {
    const { tool: flatTool } = setup({ descendant: true });
    const { tool, turn } = setup({
      descendant: true,
      delivery: { delivery: "reactivated", executionTaskId: "wst_turn" },
      bashOnly: true,
    });
    const input = { task_id: "child-1", message: "go on", wait: true };
    // A flat turn waits with task_await, so its schema has no wait.
    expect((await parseBridgedInput(flatTool as unknown as Tool, input)).ok).toBe(false);
    const parsed = await parseBridgedInput(tool as unknown as Tool, input);
    assert(parsed.ok, "a bash-only turn's schema must take wait");

    const call = tool.execute(parsed.value, bridgedOptions().options);
    expect(await settledAtOnce(call)).toBe("pending");
    turn.resolve({ reportMarkdown: "TWO" });

    expect(await call).toEqual({ status: "reported", taskId: "child-1", reportMarkdown: "TWO" });
  });

  it("stops the child when the CLI process ends before the answer", async () => {
    const { tool, stopDescendantAgentTask } = setup({
      descendant: true,
      delivery: { delivery: "reactivated", executionTaskId: "wst_turn" },
    });
    const { options } = bridgedOptions(true);

    const call = tool.execute({ task_id: "child-1", message: "go on", wait: true }, options);

    await expect(call).rejects.toThrow(/stopped/);
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-1");
  });
});

describe("bridged workflow_run", () => {
  async function setup(start: "completes" | "fails") {
    const script = path.join(tempDir.path, "workflows", "w.js");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, "export default function workflow() { return null; }\n");
    // The run as the parent's services read it back: its attention policy and terminal state.
    const runs = new Map<string, WorkflowRunRecord>();
    const startWorkflow = mock(
      async (input: {
        attentionPolicy?: WorkflowRunRecord["attentionPolicy"];
        backgroundOnMessageQueued?: boolean;
        onRunCreated?: (event: {
          runId: string;
          status: "pending";
          result: null;
          run: unknown;
        }) => Promise<void> | void;
      }) => {
        await input.onRunCreated?.({ runId: "wfr_1", status: "pending", result: null, run: null });
        const status = start === "completes" ? "completed" : "failed";
        runs.set("wfr_1", {
          id: "wfr_1",
          workspaceId: "parent",
          workflow: { name: "w", description: "w", scope: "project", executable: true },
          source: "export default function workflow() { return null; }",
          sourceHash: "sha256:test",
          args: {},
          status,
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:01.000Z",
          events: [],
          steps: [],
          ...(input.attentionPolicy != null ? { attentionPolicy: input.attentionPolicy } : {}),
        });
        if (start === "fails") throw new Error("the script threw");
        return { runId: "wfr_1", status: "completed", result: { answer: 42 } };
      }
    );
    const settled: unknown[] = [];
    const taskService = {
      markWorkflowRunTerminalAttentionSettled: (params: unknown) => {
        settled.push(params);
        return Promise.resolve();
      },
    } as unknown as TaskService;
    const tool = createWorkflowRunTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      trusted: true,
      taskService,
      workflowService: {
        startWorkflow,
        getRun: ({ runId }: { runId: string }) => Promise.resolve(runs.get(runId) ?? null),
      },
    }) as unknown as ExecutableTool;
    return { tool, startWorkflow, runs, settled };
  }

  it("keeps the run in the foreground and records it once it exists", async () => {
    const { tool, startWorkflow } = await setup("completes");
    const { options, started } = bridgedOptions();

    const result = await tool.execute({ script_path: "./workflows/w.js" }, options);

    expect(result).toMatchObject({ status: "completed", runId: "wfr_1", result: { answer: 42 } });
    expect(started).toEqual([{ kind: "workflow_run", runId: "wfr_1" }]);
    // A queued message must not move the run to the background and end the call early.
    expect(startWorkflow.mock.calls[0]?.[0]?.backgroundOnMessageQueued).toBe(false);
  });

  // The CLI process waits for the run: the parent's turn end must not hold for it (no prompt
  // to await it), and its end must not wake the parent with the result the CLI printed.
  it.each(["completes", "fails"] as const)(
    "a run that %s neither holds the parent's turn end nor owes it a wake",
    async (start) => {
      const { tool, runs, settled } = await setup(start);
      const { options } = bridgedOptions();

      await tool.execute({ script_path: "./workflows/w.js" }, options).catch(() => undefined);

      expect(resolveBackgroundWorkAttentionPolicy(runs.get("wfr_1")?.attentionPolicy)).toBe(
        "notify_on_terminal"
      );
      expect(settled).toEqual([
        {
          ownerWorkspaceId: "parent",
          runId: "wfr_1",
          status: start === "completes" ? "completed" : "failed",
          runUpdatedAt: "2026-12-11T00:00:01.000Z",
          settledAs: "delivered",
        },
      ]);
    }
  );
});
