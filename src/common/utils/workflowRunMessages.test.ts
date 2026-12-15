import { describe, expect, test } from "bun:test";

import { TOOL_TEXT_PAGE_MAX_CHARS } from "@/common/constants/toolLimits";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import { describeFailedWorkflowRunRecovery } from "./workflowRetryEligibility";
import {
  buildWorkflowResultContextMessage,
  buildWorkflowRunToolPart,
  isTerminalWorkflowRunToolOutput,
  stripWorkflowRunRecordForModel,
  textContainsWorkflowResultPayload,
  WORKFLOW_RESULT_XML_TAG,
} from "./workflowRunMessages";

const run: WorkflowRunRecord = {
  id: "wfr_test",
  workspaceId: "workspace-1",
  workflow: {
    name: "nested-parent-simple",
    description: "Nested parent",
    scope: "project",
    executable: true,
  },
  source: "export default function workflow() { return { reportMarkdown: 'done' }; }",
  sourceHash: "sha256:test",
  args: {},
  status: "completed",
  createdAt: "2026-05-29T00:00:00.000Z",
  updatedAt: "2026-05-29T00:00:01.000Z",
  events: [],
  steps: [],
};

function resultMessage(result: unknown): string {
  return buildWorkflowResultContextMessage({
    rawCommand: "workflow_run demo.js",
    name: "demo.js",
    runId: run.id,
    status: "completed",
    result,
    run,
  });
}

function parsePayload(message: string): Record<string, unknown> {
  const open = `<${WORKFLOW_RESULT_XML_TAG}>\n`;
  const start = message.indexOf(open) + open.length;
  const end = message.indexOf(`\n</${WORKFLOW_RESULT_XML_TAG}>`);
  return JSON.parse(message.slice(start, end)) as Record<string, unknown>;
}

describe("workflowRunMessages", () => {
  test("a small result is inlined whole", () => {
    const result = { reportMarkdown: "done", structuredOutput: { ok: true }, extra: [1, 2] };
    expect(parsePayload(resultMessage(result))).toEqual({
      workflow: { name: "demo.js", runId: run.id, status: "completed" },
      reportMarkdown: "done",
      structuredOutput: { ok: true },
      result: { extra: [1, 2] },
    });
  });

  test("a long report is paged with the task_await call for the next page", () => {
    const report = "r".repeat(TOOL_TEXT_PAGE_MAX_CHARS + 10);
    const payload = parsePayload(resultMessage({ reportMarkdown: report }));

    expect(payload.reportMarkdown).toBe(report.slice(0, TOOL_TEXT_PAGE_MAX_CHARS));
    expect(payload.nextCharOffset).toBe(TOOL_TEXT_PAGE_MAX_CHARS);
    expect(payload.note).toContain(
      `task_await(task_ids: ["${run.id}"], timeout_secs: 0, offset_chars: ${TOOL_TEXT_PAGE_MAX_CHARS})`
    );
  });

  test("an oversized structuredOutput or result is replaced by its size", () => {
    const big = { rows: "x".repeat(TOOL_TEXT_PAGE_MAX_CHARS) };
    const message = resultMessage({ reportMarkdown: "done", structuredOutput: big, extra: big });
    const payload = parsePayload(message);
    const chars = JSON.stringify(big).length;

    expect(message.length).toBeLessThan(TOOL_TEXT_PAGE_MAX_CHARS);
    expect(payload.reportMarkdown).toBe("done");
    expect(payload.structuredOutput).toMatchObject({ omitted: true, chars });
    expect(payload.result).toMatchObject({
      omitted: true,
      chars: JSON.stringify({ extra: big }).length,
    });
    // task_await and workflow_resume cap a structured value at the same size, so no note sends
    // the model to a call that would return it whole.
    const notes = [payload.structuredOutput, payload.result] as Array<{ note: string }>;
    for (const { note } of notes) {
      expect(note).not.toContain("task_await");
      expect(note).not.toContain("workflow_resume");
    }
    expect(textContainsWorkflowResultPayload(message, run.id)).toBe(true);
  });

  test.each(["workflow_run", "workflow_resume"])("recognizes terminal %s output", (toolName) => {
    expect(
      isTerminalWorkflowRunToolOutput(
        toolName,
        { status: "completed", runId: run.id, result: { reportMarkdown: "done" } },
        run.id
      )
    ).toBe(true);
    expect(
      isTerminalWorkflowRunToolOutput(
        toolName,
        { status: "running", runId: run.id, result: null },
        run.id
      )
    ).toBe(false);
  });

  test("recognizes terminal workflow output in the SDK JSON wrapper", () => {
    expect(
      isTerminalWorkflowRunToolOutput(
        "workflow_resume",
        {
          type: "json",
          value: {
            status: "completed",
            runId: run.id,
            result: { reportMarkdown: "done" },
          },
        },
        run.id
      )
    ).toBe(true);
  });

  test("the result message of a failed run says how to continue it, and no other does", () => {
    const failedRun: WorkflowRunRecord = {
      ...run,
      status: "failed",
      events: [
        { sequence: 1, type: "error", at: run.updatedAt, message: "TypeError: x is undefined" },
        { sequence: 2, type: "status", at: run.updatedAt, status: "failed" },
      ],
    };
    const message = (subject: WorkflowRunRecord) =>
      buildWorkflowResultContextMessage({
        rawCommand: "workflow_run demo.js",
        name: "demo.js",
        runId: subject.id,
        status: subject.status,
        result: null,
        run: subject,
      });
    const recovery = JSON.stringify(describeFailedWorkflowRunRecovery(failedRun));

    expect(message(failedRun)).toContain(`"recovery": ${recovery}`);
    expect(message(run)).not.toContain('"recovery"');
  });

  test("strips large run snapshots from model-bound workflow tool outputs", () => {
    const stripped = stripWorkflowRunRecordForModel("workflow_run", {
      status: "completed",
      runId: run.id,
      result: { reportMarkdown: "done" },
      run,
    });

    expect(stripped).toEqual({
      status: "completed",
      runId: run.id,
      result: { reportMarkdown: "done" },
    });
  });

  test("strips durable inline run source while preserving original tool input source", () => {
    const inlineSource = "export default function inlineSecretWorkflow() { return null; }";
    const part = buildWorkflowRunToolPart(
      { scriptSource: inlineSource, args: { value: "ok" } },
      {
        runId: run.id,
        status: "completed",
        result: { reportMarkdown: "done" },
        run: { ...run, source: inlineSource },
      },
      1_000
    );

    expect(part.state).toBe("output-available");
    if (part.state !== "output-available") {
      throw new Error("Expected workflow run tool part to include output");
    }
    const stripped = stripWorkflowRunRecordForModel(part.toolName, part.output);

    expect(part.input).toMatchObject({ script_source: inlineSource });
    expect(JSON.stringify(stripped)).not.toContain("inlineSecretWorkflow");
  });

  test("preserves run snapshots in UI workflow card tool parts", () => {
    const part = buildWorkflowRunToolPart(
      { name: "nested-parent-simple", args: {} },
      { runId: run.id, status: "completed", result: { reportMarkdown: "done" }, run },
      1_000
    );

    expect(part.state).toBe("output-available");
    if (part.state !== "output-available") {
      throw new Error("Expected workflow run tool part to include output");
    }
    expect(part.output).toMatchObject({
      status: "completed",
      runId: run.id,
      run: { id: run.id },
    });
  });
});
