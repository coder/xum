import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterAll, describe, expect, it, mock } from "bun:test";
import type { ToolExecutionOptions } from "ai";
import { resolveBackgroundWorkAttentionPolicy } from "@/common/types/backgroundWorkAttention";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import type { TaskService } from "@/node/services/taskService";
import type { StartedWork } from "@/node/services/xumToolBridge/bridgeCallLog";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { createWorkflowRunTool } from "./workflow_run";
import { createTestToolConfig, TestTempDir } from "./testHelpers";

/** The bash call the bridged calls run under. */
const BASH_CALL = { messageId: "msg-1", toolCallId: "bash-1" };

/** The options of a bridged workflow call. */
function bridgedOptions(): {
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
        bashCall: BASH_CALL,
        started: (work) => {
          started.push(work);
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
