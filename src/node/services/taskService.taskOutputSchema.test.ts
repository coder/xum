import * as path from "path";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import { createMuxMessage } from "@/common/types/message";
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

// A sub-agent its creator spawned with the task tool's output_schema: no workflow run, the schema
// lives on the child's own row. Its final report needs a valid structured output, submitted with
// agent_report, exactly as a workflow step's does.
const OUTPUT_SCHEMA = {
  type: "object",
  required: ["answer"],
  properties: { answer: { type: "string" } },
  additionalProperties: false,
} as const;

describe("TaskService: a task spawned with an output schema", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUpChild(ids: { parentId: string; childId: string }, taskOutputSchema: unknown) {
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
          taskOutputSchema,
        }),
      ],
      testTaskSettings()
    );
    const { aiService } = createAIServiceMocks(config);
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { historyService, taskService } = createTaskServiceHarness(config, {
      aiService,
      workspaceService,
    });
    const readReport = () =>
      readSubagentReportArtifact(path.join(config.sessionsDir, ids.parentId), ids.childId);
    const prompts = () =>
      (sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
        .filter((call) => call[0] === ids.childId)
        .map((call) => call[1] as string);
    return { config, historyService, taskService, readReport, prompts };
  }

  const agentReportPart = (toolCallId: string, input: unknown) => ({
    type: "dynamic-tool" as const,
    toolCallId,
    toolName: "agent_report",
    input,
    state: "output-available" as const,
    output: { success: true, message: "Structured output recorded." },
  });

  test("a valid agent_report call becomes the report's structuredOutput", async () => {
    const ids = { parentId: "parent-schema-valid", childId: "child-schema-valid" };
    const child = await setUpChild(ids, OUTPUT_SCHEMA);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [
        agentReportPart("report-1", { answer: "forty-two" }),
        { type: "text", text: "Found it." },
      ],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("reported");
    const report = await child.readReport();
    expect(report?.reportMarkdown).toBe("Found it.");
    expect(report?.structuredOutput).toEqual({ answer: "forty-two" });
    expect(child.prompts()).toEqual([]);
  });

  test("a valid call from an earlier turn still counts", async () => {
    const ids = { parentId: "parent-schema-earlier", childId: "child-schema-earlier" };
    const child = await setUpChild(ids, OUTPUT_SCHEMA);
    const earlier = createMuxMessage("assistant-earlier", "assistant", "", { timestamp: 1 }, [
      agentReportPart("report-earlier", { answer: "persisted" }),
    ]);
    expect((await child.historyService.appendToHistory(ids.childId, earlier)).success).toBe(true);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [{ type: "text", text: "Done after an earlier submission." }],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("reported");
    expect((await child.readReport())?.structuredOutput).toEqual({ answer: "persisted" });
  });

  test("a final message without agent_report is refused and the task is asked for it", async () => {
    const ids = { parentId: "parent-schema-missing", childId: "child-schema-missing" };
    const child = await setUpChild(ids, OUTPUT_SCHEMA);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [{ type: "text", text: "Here is prose instead." }],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("awaiting_report");
    expect(await child.readReport()).toBeNull();
    const [prompt, ...rest] = child.prompts();
    expect(rest).toEqual([]);
    expect(prompt).toContain("agent_report");
    expect(prompt).toContain("$.structuredOutput: Required property is missing");
  });

  test("a structured output the schema rejects is refused with the validator's diagnostic", async () => {
    const ids = { parentId: "parent-schema-invalid", childId: "child-schema-invalid" };
    const child = await setUpChild(ids, OUTPUT_SCHEMA);

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [agentReportPart("report-1", { answer: 42 }), { type: "text", text: "Done." }],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("awaiting_report");
    expect(await child.readReport()).toBeNull();
    const [prompt] = child.prompts();
    expect(prompt).toContain("$.answer: Expected string, got number");
  });

  // Self-healing: the task tool validates output_schema at spawn, so a schema this build rejects
  // comes only from a hand edit or a newer build's wider subset. It must not leave the task
  // unable to finish: the task reports with its final message, as one without a schema does.
  test("a persisted schema this build rejects reads as no schema", async () => {
    const ids = { parentId: "parent-schema-unsupported", childId: "child-schema-unsupported" };
    const child = await setUpChild(ids, { type: "string" });

    await streamEnd(child.taskService, {
      type: "stream-end",
      workspaceId: ids.childId,
      messageId: "assistant-final",
      metadata: { model: "openai:gpt-4o-mini", finishReason: "stop" },
      parts: [{ type: "text", text: "Plain report." }],
    });

    expect(findWorkspaceInConfig(child.config, ids.childId)?.taskStatus).toBe("reported");
    expect((await child.readReport())?.reportMarkdown).toBe("Plain report.");
    expect(child.prompts()).toEqual([]);
  });
});
