/**
 * `xum tool` calls of task, task_send_message and workflow_run (bash-only experiment): they block
 * until a result, and the CLI process ending stops what they started.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterAll, describe, expect, it, mock } from "bun:test";
import type { ToolExecutionOptions } from "ai";
import { Ok } from "@/common/types/result";
import type { TaskService } from "@/node/services/taskService";
import type { StartedWork } from "@/node/services/xumToolBridge/bridgeCallLog";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { createTaskTool } from "./task";
import { createTaskSendMessageTool } from "./task_send_message";
import { createWorkflowRunTool } from "./workflow_run";
import { createTestToolConfig, TestTempDir } from "./testHelpers";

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
        started: (work) => {
          started.push(work);
          if (endsAfterStart) cli.abort();
          return Promise.resolve();
        },
      }),
    },
  };
}

type ExecutableTool = { execute: (input: unknown, options: unknown) => Promise<unknown> };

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

describe("bridged task_send_message", () => {
  function setup(params: { descendant: boolean }) {
    const report = Promise.withResolvers<{ reportMarkdown: string; title?: string }>();
    const release = mock(() => undefined);
    const holdNextAgentReport = mock(() => ({ report: report.promise, release }));
    const sendAgentTreeMessage = mock(() =>
      Promise.resolve(
        Ok({
          delivery: "accepted" as const,
          relation: params.descendant ? ("target_descendant" as const) : ("peer" as const),
        })
      )
    );
    const stopDescendantAgentTask = mock(() => {
      report.reject(new Error("Task stopped"));
      return Promise.resolve(Ok({ stoppedTaskIds: ["child-1"] }));
    });
    const taskService = {
      isDescendantAgentTask: () => Promise.resolve(params.descendant),
      holdNextAgentReport,
      sendAgentTreeMessage,
      stopDescendantAgentTask,
    } as unknown as TaskService;
    const tool = createTaskSendMessageTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      taskService,
    }) as unknown as ExecutableTool;
    return { tool, report, holdNextAgentReport, sendAgentTreeMessage, stopDescendantAgentTask };
  }

  it("to a descendant, takes the hold before the send and returns the child's next report", async () => {
    const { tool, report, holdNextAgentReport, sendAgentTreeMessage } = setup({ descendant: true });
    const order: string[] = [];
    holdNextAgentReport.mockImplementation(() => {
      order.push("hold");
      return { report: report.promise, release: () => undefined };
    });
    sendAgentTreeMessage.mockImplementation(() => {
      order.push("send");
      return Promise.resolve(
        Ok({ delivery: "accepted" as const, relation: "target_descendant" as const })
      );
    });
    const { options, started } = bridgedOptions();

    const call = tool.execute({ task_id: "child-1", message: "go on" }, options);
    report.resolve({ reportMarkdown: "next report" });

    expect(await call).toEqual({
      status: "reported",
      taskId: "child-1",
      reportMarkdown: "next report",
    });
    expect(order).toEqual(["hold", "send"]);
    expect(started).toEqual([{ kind: "tasks", taskIds: ["child-1"] }]);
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

  it("stops the child when the CLI process ends before the report", async () => {
    const { tool, stopDescendantAgentTask } = setup({ descendant: true });
    const { options } = bridgedOptions(true);

    const call = tool.execute({ task_id: "child-1", message: "go on" }, options);

    await expect(call).rejects.toThrow(/stopped/);
    expect(stopDescendantAgentTask).toHaveBeenCalledWith("parent", "child-1");
  });
});

describe("bridged workflow_run", () => {
  it("keeps the run in the foreground and records it once it exists", async () => {
    const script = path.join(tempDir.path, "workflows", "w.js");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, "export default function workflow() { return null; }\n");
    const startWorkflow = mock(
      async (input: {
        backgroundOnMessageQueued?: boolean;
        onRunCreated?: (event: {
          runId: string;
          status: "pending";
          result: null;
          run: unknown;
        }) => Promise<void> | void;
      }) => {
        await input.onRunCreated?.({ runId: "wfr_1", status: "pending", result: null, run: null });
        return { runId: "wfr_1", status: "completed", result: { answer: 42 } };
      }
    );
    const tool = createWorkflowRunTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent" }),
      trusted: true,
      workflowService: { startWorkflow, getRun: () => Promise.resolve(null) },
    }) as unknown as ExecutableTool;
    const { options, started } = bridgedOptions();

    const result = await tool.execute({ script_path: "./workflows/w.js" }, options);

    expect(result).toMatchObject({ status: "completed", runId: "wfr_1", result: { answer: 42 } });
    expect(started).toEqual([{ kind: "workflow_run", runId: "wfr_1" }]);
    // A queued message must not move the run to the background and end the call early.
    expect(startWorkflow.mock.calls[0]?.[0]?.backgroundOnMessageQueued).toBe(false);
  });
});
