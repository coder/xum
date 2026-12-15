import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import { AttachmentService } from "@/node/services/attachmentService";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import { startWorkspaceTurnForTest } from "@/node/services/taskService.shared.testHarness";
import {
  streamEnd,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";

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

describe("a workspace turn's structured output", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-turn-structured-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /**
   * Starts a turn whose target owes OUTPUT_SCHEMA (a workflow step), writes the target's history
   * (`earlier` rows, then the turn's prompt and its final reply) and ends the turn.
   */
  async function runStepTurn(options: {
    dir: string;
    finalParts: StreamEndEvent["parts"];
    earlier?: Array<ReturnType<typeof createMuxMessage>>;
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
    ]) {
      expect((await historyService.appendToHistory("childworkspace", row)).success).toBe(true);
    }
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: "childworkspace",
      messageId: "msg_final",
      metadata,
      parts: options.finalParts,
    });
    const snapshot = await workspaceTurnSnapshot(taskService, parentId);
    const stored = await readSubagentReportArtifact(
      path.join(config.sessionsDir, parentId),
      "wst_handle"
    );
    return { config, parentId, snapshot, stored };
  }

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
