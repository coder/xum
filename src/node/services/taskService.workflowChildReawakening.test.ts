import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import * as boundedJsonSchemaCheck from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { upsertSubagentGitPatchArtifact } from "@/node/services/subagentGitPatchArtifacts";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import {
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
  streamEnd,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";
import { WorkflowRunStore } from "@/node/services/workflows/WorkflowRunStore";

const PARENT = "wfparent01";
const CHILD = "wfchild001";
const RUN = "wfr_reawaken";
const MODEL = "anthropic:claude-sonnet-4-6";
const OUTPUT_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

/** A parent whose live workflow run owns CHILD, a reported step sub-agent that owes a schema. */
async function setUp() {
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
        taskStatus: "reported",
        taskModelString: MODEL,
        title: "Collect",
        workflowTask: { runId: RUN, stepId: "collect", outputSchema: OUTPUT_SCHEMA },
      }),
    ],
    testTaskSettings()
  );
  const runStore = new WorkflowRunStore({ sessionDir: path.join(config.sessionsDir, PARENT) });
  await runStore.createRun({
    id: RUN,
    workspaceId: PARENT,
    workflow: { name: "collect", description: "Collect", scope: "built-in", executable: true },
    source: "export default function workflow() { return {}; }\n",
    args: {},
    now: "2026-06-04T00:00:00.000Z",
  });
  await runStore.appendStatus(RUN, "running", "2026-06-04T00:00:01.000Z");
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  const toolConfig = {
    ...createTestToolConfig(rootDir, { workspaceId: PARENT }),
    workspaceSessionDir: path.join(config.sessionsDir, PARENT),
    taskService,
    workspaceTurnManager: workspaceTurnManagerFor(taskService),
  };
  return { config, historyService, taskService, toolConfig };
}

/** Runs `body` while TaskService's schema checks go to a worker that cannot start. */
async function withUnstartableWorker(body: () => Promise<void>): Promise<void> {
  const unstartable = new boundedJsonSchemaCheck.BoundedJsonSchemaChecker({
    startWorker: () => {
      throw new Error("no thread is free");
    },
  });
  const checker = spyOn(boundedJsonSchemaCheck, "jsonSchemaChecker").mockReturnValue(unstartable);
  try {
    await body();
  } finally {
    checker.mockRestore();
    await unstartable.dispose();
  }
}

// A parent's task_send_message reawakens its reported workflow step sub-agent on a workspace turn
// on the step's own row, which owes the step's schema. That turn hands back what any sub-agent's
// continuation does: its output reaches the run through the sub-agent's report, so the turn
// stores none of its own, and no schema check of the turn can fail it.
/** Sends the parent's message to CHILD and ends the reawakening turn; its wst_ ID. */
async function reawakenAndFinish(s: Awaited<ReturnType<typeof setUp>>): Promise<string> {
  const { config, historyService, taskService, toolConfig } = s;
  const sent: unknown = await Promise.resolve(
    createTaskSendMessageTool(toolConfig).execute!(
      { task_id: CHILD, message: "Answer again" },
      mockToolCallOptions
    )
  );
  expect(sent).toMatchObject({ status: "reactivated", taskId: CHILD });
  const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
  if (handleId == null) throw new Error("the message must reawaken the child on a turn");
  const turn = await workspaceTurnSnapshot(taskService, PARENT, handleId);
  if (turn == null) throw new Error("the reawakening turn must exist");
  const muxMetadata = workspaceTurnMuxMetadata(PARENT, handleId, turn.turnId);
  const metadata = { model: MODEL, agentId: "exec", finishReason: "stop" as const, muxMetadata };
  const parts = [
    {
      type: "dynamic-tool" as const,
      toolCallId: "call_report",
      toolName: "agent_report",
      // A step's report is its schema's shape (the agent_report a workflow step submits).
      input: { answer: "42" },
      state: "output-available" as const,
      output: { success: true },
    },
    { type: "text" as const, text: "Done" },
  ];
  for (const row of [
    createMuxMessage("msg_prompt", "user", "Answer again", { muxMetadata }),
    createMuxMessage("msg_final", "assistant", "", metadata, parts),
  ]) {
    expect((await historyService.appendToHistory(CHILD, row)).success).toBe(true);
  }
  await streamEnd(taskService, {
    type: "stream-end",
    workspaceId: CHILD,
    messageId: "msg_final",
    metadata,
    parts,
  });
  await flushTerminalAttentionDrains(taskService);
  return handleId;
}

describe("a workflow step sub-agent reawakened by its parent's message", () => {
  test.each([
    { label: "a schema-check worker that runs", run: (body: () => Promise<void>) => body() },
    { label: "a schema-check worker that cannot start", run: withUnstartableWorker },
  ])("with $label, its turn completes and hands back no output of its own", async ({ run }) => {
    await run(async () => {
      const { config, historyService, taskService, toolConfig } = await setUp();
      const sent: unknown = await Promise.resolve(
        createTaskSendMessageTool(toolConfig).execute!(
          { task_id: CHILD, message: "Answer again" },
          mockToolCallOptions
        )
      );
      expect(sent).toMatchObject({ status: "reactivated", taskId: CHILD });
      const handleId = findWorkspaceInConfig(config, CHILD)?.taskExecutionId;
      if (handleId == null) throw new Error("the message must reawaken the child on a turn");
      const turn = await workspaceTurnSnapshot(taskService, PARENT, handleId);
      if (turn == null) throw new Error("the reawakening turn must exist");

      const muxMetadata = workspaceTurnMuxMetadata(PARENT, handleId, turn.turnId);
      const metadata = {
        model: MODEL,
        agentId: "exec",
        finishReason: "stop" as const,
        muxMetadata,
      };
      const parts = [
        {
          type: "dynamic-tool" as const,
          toolCallId: "call_report",
          toolName: "agent_report",
          // A step's report is its schema's shape (the agent_report a workflow step submits).
          input: { answer: "42" },
          state: "output-available" as const,
          output: { success: true },
        },
        { type: "text" as const, text: "Done" },
      ];
      for (const row of [
        createMuxMessage("msg_prompt", "user", "Answer again", { muxMetadata }),
        createMuxMessage("msg_final", "assistant", "", metadata, parts),
      ]) {
        expect((await historyService.appendToHistory(CHILD, row)).success).toBe(true);
      }
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId: CHILD,
        messageId: "msg_final",
        metadata,
        parts,
      });
      await flushTerminalAttentionDrains(taskService);

      const awaited = (await Promise.resolve(
        createTaskAwaitTool(toolConfig).execute!(
          { task_ids: [CHILD, handleId], timeout_secs: 0 },
          mockToolCallOptions
        )
      )) as { results: Array<Record<string, unknown>> };
      expect(
        awaited.results.map((result) => [result.taskId, result.status, result.structuredOutput])
      ).toEqual([
        [CHILD, "completed", undefined],
        [handleId, "completed", undefined],
      ]);
      expect(await readSubagentReportArtifact(toolConfig.workspaceSessionDir, handleId)).toBeNull();
    });
  });

  // The turn refreshes no patch of a workflow step (its run owns the step's patch and replays it).
  // The step's own ID hands back the patch its store keeps, as any sub-agent's await does; the
  // turn's handle hands back none, since the step has had runs before this turn.
  test("its turn's handle hands back no patch its step made earlier, and the step's ID hands back the step's", async () => {
    const s = await setUp();
    await upsertSubagentGitPatchArtifact({
      locks: nodeSessionLocks,
      workspaceId: PARENT,
      workspaceSessionDir: s.toolConfig.workspaceSessionDir,
      childTaskId: CHILD,
      updater: () => ({
        childTaskId: CHILD,
        parentWorkspaceId: PARENT,
        createdAtMs: 1,
        updatedAtMs: 1,
        status: "ready",
        projectArtifacts: [
          {
            projectPath: "/repo",
            projectName: "repo",
            storageKey: "repo",
            status: "ready",
            commitCount: 1,
          },
        ],
        readyProjectCount: 1,
        failedProjectCount: 0,
        skippedProjectCount: 0,
        totalCommitCount: 1,
      }),
    });

    const handleId = await reawakenAndFinish(s);

    const awaited = (await Promise.resolve(
      createTaskAwaitTool(s.toolConfig).execute!(
        { task_ids: [CHILD, handleId], timeout_secs: 0 },
        mockToolCallOptions
      )
    )) as { results: Array<Record<string, unknown>> };
    const [step, turn] = awaited.results;
    expect(step).toMatchObject({
      taskId: CHILD,
      status: "completed",
      artifacts: { gitFormatPatch: { childTaskId: CHILD, totalCommitCount: 1 } },
    });
    expect(turn).toMatchObject({ taskId: handleId, status: "completed" });
    expect(turn?.artifacts).toBeUndefined();
  });
});
