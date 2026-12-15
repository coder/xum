import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import { AttachmentService } from "@/node/services/attachmentService";
import * as boundedJsonSchemaCheck from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import {
  inThreadJsonSchemaChecker,
  type JsonSchemaChecker,
} from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { log } from "@/node/services/log";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import { startWorkspaceTurnForTest } from "@/node/services/taskService.shared.testHarness";
import {
  streamEnd,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";

const OUTPUT_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

function agentReportPart(input: unknown, toolCallId = "call_report") {
  return {
    type: "dynamic-tool" as const,
    toolCallId,
    toolName: "agent_report",
    input,
    state: "output-available" as const,
    output: { success: true },
  };
}

/**
 * Starts a turn whose target owes OUTPUT_SCHEMA (a workflow step), writes the target's history
 * (`earlier` rows, then the turn's prompt and its final reply) and ends the turn.
 */
async function prepareStepTurn(options: {
  dir: string;
  finalParts: StreamEndEvent["parts"];
  earlier?: Array<ReturnType<typeof createMuxMessage>>;
  /** Rows after the turn's final message: a later interaction on the same target. */
  later?: Array<ReturnType<typeof createMuxMessage>>;
}) {
  await fsPromises.mkdir(options.dir);
  const started = await startWorkspaceTurnForTest(options.dir);
  const { config, parentId, taskService, historyService } = started;
  await config.editConfig((cfg) => {
    const target = Array.from(cfg.projects.values())
      .flatMap((project) => project.workspaces)
      .find((workspace) => workspace.id === "childworkspace");
    if (target == null) throw new Error("turn target must exist");
    target.workflowTask = { runId: "wfr_run", stepId: "step", outputSchema: OUTPUT_SCHEMA };
    return cfg;
  });
  const muxMetadata = workspaceTurnMuxMetadata(parentId);
  const metadata = {
    model: "anthropic:claude-opus-4-6",
    agentId: "exec",
    finishReason: "stop" as const,
    muxMetadata,
  };
  for (const row of [
    ...(options.earlier ?? []),
    createMuxMessage("msg_prompt", "user", "Answer", { muxMetadata }),
    createMuxMessage("msg_final", "assistant", "", metadata, options.finalParts),
    ...(options.later ?? []),
  ]) {
    expect((await historyService.appendToHistory("childworkspace", row)).success).toBe(true);
  }
  const endTurn = () =>
    streamEnd(taskService, {
      type: "stream-end",
      workspaceId: "childworkspace",
      messageId: "msg_final",
      metadata,
      parts: options.finalParts,
    });
  return { ...started, endTurn };
}

async function runStepTurn(options: Parameters<typeof prepareStepTurn>[0]) {
  const { config, parentId, taskService, endTurn } = await prepareStepTurn(options);
  await endTurn();
  const snapshot = await workspaceTurnSnapshot(taskService, parentId);
  const stored = await readSubagentReportArtifact(
    path.join(config.sessionsDir, parentId),
    "wst_handle"
  );
  return { config, parentId, snapshot, stored };
}

describe("a workspace turn's structured output", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-turn-structured-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  test("only the turn's own agent_report that passes the schema is stored", async () => {
    const valid = await runStepTurn({
      dir: path.join(rootDir, "valid"),
      finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
    });
    expect(valid.snapshot?.status).toBe("completed");
    expect(valid.stored).toMatchObject({
      childTaskId: "wst_handle",
      parentWorkspaceId: valid.parentId,
      ancestorWorkspaceIds: [valid.parentId],
      reportMarkdown: "Done",
      structuredOutput: { answer: "42" },
    });
    // Unbound: no attempt reader can settle an attempt from it.
    expect(valid.stored?.taskAttemptId).toBeUndefined();

    const invalid = await runStepTurn({
      dir: path.join(rootDir, "invalid"),
      finalParts: [agentReportPart({ answer: 42 }), { type: "text", text: "Done" }],
    });
    expect(invalid.snapshot?.status).toBe("completed");
    expect(invalid.stored).toBeNull();

    // An agent_report from an earlier turn on the same target is not this turn's output.
    const earlierTurn = workspaceTurnMuxMetadata("1111111111", "wst_earlier", "earlier");
    const missing = await runStepTurn({
      dir: path.join(rootDir, "missing"),
      earlier: [
        createMuxMessage("msg_earlier_prompt", "user", "Before", { muxMetadata: earlierTurn }),
        createMuxMessage("msg_earlier", "assistant", "", { muxMetadata: earlierTurn }, [
          agentReportPart({ answer: "stale" }, "call_earlier"),
          { type: "text", text: "Earlier" },
        ]),
      ],
      finalParts: [{ type: "text", text: "Done" }],
    });
    expect(missing.snapshot?.status).toBe("completed");
    expect(missing.stored).toBeNull();
  });

  test("a later interaction's agent_report after the turn's final message is not the turn's", async () => {
    // The user talks to the target after the turn ended; its reply calls agent_report again.
    const later = () => [
      createMuxMessage("msg_later_prompt", "user", "One more thing"),
      createMuxMessage("msg_later", "assistant", "", {}, [
        agentReportPart({ answer: "later" }, "call_later"),
        { type: "text", text: "Later" },
      ]),
    ];
    const own = await runStepTurn({
      dir: path.join(rootDir, "own-report"),
      finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
      later: later(),
    });
    expect(own.stored?.structuredOutput).toEqual({ answer: "42" });

    const none = await runStepTurn({
      dir: path.join(rootDir, "no-own-report"),
      finalParts: [{ type: "text", text: "Done" }],
      later: later(),
    });
    expect(none.snapshot?.status).toBe("completed");
    expect(none.stored).toBeNull();
  });

  test("a step turn's stored output is its run's: the owner's completed-report index skips it", async () => {
    const { config, parentId, stored } = await runStepTurn({
      dir: path.join(rootDir, "index"),
      finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
    });
    expect(stored?.structuredOutput).toEqual({ answer: "42" });

    // As a workflow-owned sub-agent's report, it reaches the owner through the run's report.
    const index = await AttachmentService.generateCompletedReportsAttachment({
      workspaceId: parentId,
      sessionDir: path.join(config.sessionsDir, parentId),
      completedBeforeMs: Date.now() + 60_000,
    });
    expect(index).toBeNull();
  });
});

// A report no schema-check worker could check is neither valid nor invalid (#8698): the step on
// the turn fails with the worker's cause, as a sub-agent's step does, instead of reading as a
// turn that owed no output (which the runner retries as missing output).
describe("a workspace turn's structured output when the schema-check worker cannot start", () => {
  let rootDir: string;
  const CAUSE = "no thread is free";

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-turn-unchecked-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /** Runs `body` while TaskService's schema checks go to a worker that cannot start. */
  async function withUnstartableWorker<T>(body: () => Promise<T>): Promise<T> {
    const unstartable = new boundedJsonSchemaCheck.BoundedJsonSchemaChecker({
      startWorker: () => {
        throw new Error(CAUSE);
      },
    });
    const checker = spyOn(boundedJsonSchemaCheck, "jsonSchemaChecker").mockReturnValue(unstartable);
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    try {
      return await body();
    } finally {
      checker.mockRestore();
      logged.mockRestore();
      await unstartable.dispose();
    }
  }

  const unavailable = boundedJsonSchemaCheck.checkUnavailableError("report", CAUSE).message;

  test("the capture says the output was not checked, and stores no report entry", async () => {
    await withUnstartableWorker(async () => {
      const { config, parentId, taskService } = await prepareStepTurn({
        dir: path.join(rootDir, "capture"),
        finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
      });
      const running = await workspaceTurnSnapshot(taskService, parentId);
      if (running == null) throw new Error("the turn must exist");

      const capture = await taskService.recordWorkspaceTurnStructuredOutput({
        ...running,
        status: "completed",
        messageId: "msg_final",
        reportMarkdown: "Done",
      });
      expect(capture.kind).toBe("unchecked");
      expect(capture.kind === "unchecked" ? capture.message : null).toContain(unavailable);
      expect(
        await readSubagentReportArtifact(path.join(config.sessionsDir, parentId), "wst_handle")
      ).toBeNull();
    });
  });

  test("a check that ran out of time stays a rejection: the capture stores none", async () => {
    // Only a check that never ran is unchecked; one past its limit refused the report (#8698).
    const timedOut: JsonSchemaChecker = {
      ...inThreadJsonSchemaChecker,
      checkReport: (_schema, value) =>
        Promise.resolve({
          normalized: value,
          validation: {
            success: false,
            errors: [boundedJsonSchemaCheck.checkTimedOutError("report", 1_000)],
          },
        }),
    };
    const checker = spyOn(boundedJsonSchemaCheck, "jsonSchemaChecker").mockReturnValue(
      timedOut as boundedJsonSchemaCheck.BoundedJsonSchemaChecker
    );
    try {
      const { parentId, taskService } = await prepareStepTurn({
        dir: path.join(rootDir, "timed-out"),
        finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
      });
      const running = await workspaceTurnSnapshot(taskService, parentId);
      if (running == null) throw new Error("the turn must exist");
      expect(
        await taskService.recordWorkspaceTurnStructuredOutput({
          ...running,
          status: "completed",
          messageId: "msg_final",
        })
      ).toEqual({ kind: "none" });
    } finally {
      checker.mockRestore();
    }
  });

  test("the turn fails with the cause for its waiters and task_await, and starts no patch", async () => {
    await withUnstartableWorker(async () => {
      const { config, parentId, taskService, endTurn } = await prepareStepTurn({
        dir: path.join(rootDir, "settle"),
        finalParts: [agentReportPart({ answer: "42" }), { type: "text", text: "Done" }],
      });
      const patchStarts = spyOn(
        taskService,
        "maybeStartPatchGenerationForReportedTask"
      ).mockResolvedValue(undefined);
      const waited = workspaceTurnManagerFor(taskService)
        .waitForWorkspaceTurn("wst_handle", { requestingWorkspaceId: parentId, timeoutMs: 10_000 })
        .then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );

      await endTurn();

      expect(await waited).toContain(unavailable);
      const settled = await workspaceTurnSnapshot(taskService, parentId);
      expect(settled?.status).toBe("error");
      expect(settled?.error).toContain(unavailable);
      const awaitTool = createTaskAwaitTool({
        ...createTestToolConfig(path.join(rootDir, "settle"), { workspaceId: parentId }),
        workspaceSessionDir: path.join(config.sessionsDir, parentId),
        taskService,
        workspaceTurnManager: workspaceTurnManagerFor(taskService),
      });
      const awaited = (await Promise.resolve(
        awaitTool.execute!({ task_ids: ["wst_handle"], timeout_secs: 0 }, mockToolCallOptions)
      )) as { results: Array<Record<string, unknown>> };
      expect(awaited.results).toHaveLength(1);
      const [result] = awaited.results;
      expect(Object.keys(result ?? {}).sort()).toEqual(["error", "status", "taskId"]);
      expect(result).toMatchObject({ status: "error", taskId: "wst_handle" });
      expect(result?.error).toContain(unavailable);
      expect(patchStarts).not.toHaveBeenCalled();
    });
  });
});
