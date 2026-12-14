import * as path from "path";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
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

// The task tool takes no output_schema (Decision by Thomas Kosiewski (GitHub ThomasK33),
// 2026-12-14, Option C): only `xum run --output-schema` writes taskOutputSchema, on its run's root
// row. A sub-agent row that still carries one (an earlier build's task output_schema wrote it)
// owes no structured result: its final message is its report, and no model-written schema or
// structured output reaches its parent.
const OUTPUT_SCHEMA = {
  type: "object",
  required: ["answer"],
  properties: { answer: { type: "string" } },
  additionalProperties: false,
} as const;

describe("TaskService: a sub-agent row that carries a task output schema", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUpChild(ids: { parentId: string; childId: string }) {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", ids.parentId),
        projectWorkspace(projectPath, "child", ids.childId, {
          name: "agent_exec_child",
          parentWorkspaceId: ids.parentId,
          agentType: "exec",
          taskStatus: "running",
          taskModelString: "openai:gpt-4o-mini",
          taskOutputSchema: OUTPUT_SCHEMA,
        }),
      ],
      testTaskSettings()
    );
    const { aiService } = createAIServiceMocks(config);
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { aiService, workspaceService });
    const readReport = () =>
      readSubagentReportArtifact(path.join(config.sessionsDir, ids.parentId), ids.childId);
    const prompts = () =>
      (sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
        .filter((call) => call[0] === ids.childId)
        .map((call) => call[1] as string);
    return { config, taskService, readReport, prompts };
  }

  test("reports with its final message, and is asked for no agent_report", async () => {
    const ids = { parentId: "parent-row-schema-prose", childId: "child-row-schema-prose" };
    const child = await setUpChild(ids);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [{ type: "text", text: "Here is the answer in prose." }],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("reported");
    expect((await child.readReport())?.reportMarkdown).toBe("Here is the answer in prose.");
    expect(child.prompts()).toEqual([]);
  });

  test("passes no structured output to its parent, even from an agent_report call", async () => {
    const ids = { parentId: "parent-row-schema-call", childId: "child-row-schema-call" };
    const child = await setUpChild(ids);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [
        {
          type: "dynamic-tool" as const,
          toolCallId: "report-1",
          toolName: "agent_report",
          input: { answer: "forty-two" },
          state: "output-available" as const,
          output: { success: true, message: "Structured output recorded." },
        },
        { type: "text", text: "Found it." },
      ],
    });

    const report = await child.readReport();
    expect(report?.reportMarkdown).toBe("Found it.");
    expect(report).not.toHaveProperty("structuredOutput");
  });
});
