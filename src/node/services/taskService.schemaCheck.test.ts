import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { JSON_SCHEMA_CHECK_TIMEOUT_MS } from "@/common/constants/jsonSchema";
import { checkTimedOutError } from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import * as shapes from "@/node/services/jsonSchemaCheck/jsonSchemaCheck.fixtures";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import { WorkflowRunStore } from "@/node/services/workflows/WorkflowRunStore";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

// A workflow step's schema and its child's report are model-written, so TaskService checks the
// report in the schema-check worker: a check past its limit refuses the report with a diagnostic
// the child can act on, and the host keeps running (Decision by Thomas Kosiewski (GitHub
// ThomasK33), 2026-12-14, Option A).
const MARGIN_MS = 3_000;
const LOOP_GAP_MS = 250;

/** How long `run` took, and the longest the event loop went without a 10 ms tick. */
async function whileLoopRuns(run: () => Promise<void>) {
  let last = performance.now();
  let gapMs = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
  }, 10);
  const started = performance.now();
  try {
    await run();
    return { elapsedMs: performance.now() - started, gapMs };
  } finally {
    clearInterval(ticker);
  }
}

describe("TaskService checks a workflow report in the schema-check worker", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  test("refuses a report whose check runs out, and asks the child for one that fits", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const parentId = "parent-costly-report";
    const childId = "child-costly-report";
    const workflowRunId = "wfr_costly_report";
    // uniqueItems over many arrays: a pairwise deep compare, seconds past the production limit.
    const costly = shapes.uniqueItemsShape(60_000);

    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", parentId),
        projectWorkspace(projectPath, "child", childId, {
          name: "agent_exec_child",
          parentWorkspaceId: parentId,
          agentType: "exec",
          taskStatus: "awaiting_report",
          taskModelString: "openai:gpt-4o-mini",
          workflowTask: { runId: workflowRunId, stepId: "collect", outputSchema: costly.schema },
        }),
      ],
      testTaskSettings()
    );
    const runStore = new WorkflowRunStore({ sessionDir: path.join(config.sessionsDir, parentId) });
    await runStore.createRun({
      id: workflowRunId,
      workspaceId: parentId,
      workflow: {
        name: "costly-report",
        description: "Costly report",
        scope: "built-in",
        executable: true,
      },
      source: "export default function workflow() { return {}; }\n",
      args: {},
      now: "2026-06-04T00:00:00.000Z",
    });
    await runStore.appendStatus(workflowRunId, "running", "2026-06-04T00:00:01.000Z");

    const { aiService } = createAIServiceMocks(config);
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { aiService, workspaceService });

    const { elapsedMs, gapMs } = await whileLoopRuns(() =>
      streamEnd(taskService, {
        type: "stream-end",
        workspaceId: childId,
        messageId: "assistant-child-output",
        metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
        parts: [
          {
            type: "dynamic-tool",
            toolCallId: "agent-report-call-1",
            toolName: "agent_report",
            // A workflow step's agent_report input is its structured output.
            input: costly.value,
            state: "output-available",
            output: { success: true },
          },
          { type: "text", text: "Final summary." },
        ],
      })
    );

    expect(sendMessage).toHaveBeenCalledWith(
      childId,
      expect.stringContaining(checkTimedOutError("report", JSON_SCHEMA_CHECK_TIMEOUT_MS).message),
      expect.any(Object),
      expect.objectContaining({ synthetic: true, agentInitiated: true })
    );
    expect(findWorkspaceInConfig(config, childId)?.taskStatus).toBe("awaiting_report");
    expect(
      await readSubagentReportArtifact(path.join(config.sessionsDir, parentId), childId)
    ).toBeNull();
    expect(elapsedMs).toBeLessThan(JSON_SCHEMA_CHECK_TIMEOUT_MS + MARGIN_MS);
    expect(gapMs).toBeLessThan(LOOP_GAP_MS);
  }, 30_000);
});
