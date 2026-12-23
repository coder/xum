import { describe, expect, test } from "bun:test";

import { buildDisplayedMessagesForMessage } from "@/browser/utils/messages/displayedMessageBuilder";
import { createMuxMessage } from "@/common/types/message";

import { AgentReportToolCall } from "../AgentReportToolCall";
import { GenericToolCall } from "../GenericToolCall";
import { GoogleSearchToolCall } from "../GoogleSearchToolCall";
import { ToolSearchToolCall } from "../ToolSearchToolCall";
import { WorkspaceLifecycleToolCall } from "../WorkspaceLifecycleToolCall";
import { WorkflowRunToolCall } from "../WorkflowRunToolCall";
import { getToolComponent } from "./getToolComponent";
import { StoredBashToolCall } from "../BashToolCall";
import { TOOL_PAYLOAD_DEPTH_REJECTION } from "@/common/utils/tools/toolPayloadDepth";

describe("getToolComponent", () => {
  test("routes a depth-rejected result to the generic card, even with valid args", () => {
    // Tool-specific cards assume object results; the placeholder string would make them throw.
    const args = { script: "cat huge.json", timeout_secs: 60, display_name: "Dump" };
    expect(getToolComponent("bash", args, TOOL_PAYLOAD_DEPTH_REJECTION)).toBe(GenericToolCall);
    expect(getToolComponent("bash", args, { success: true, output: "ok" })).toBe(
      StoredBashToolCall
    );
  });

  test("routes bash args that omit timeout_secs to the real card", () => {
    // timeout_secs is optional and the handler applies the default, so stored args
    // without it validate and the row keeps its dedicated card. They used to fail the
    // required field and lose the card, which only showed up in the ui lane.
    expect(getToolComponent("bash", { script: "ls" }, { success: true, output: "" })).toBe(
      StoredBashToolCall
    );
  });

  test("routes every stored bash input shape to the bash card, and nothing else", () => {
    const ok = { success: true, output: "" };
    for (const args of [
      // bash-only, including a one-word command the flat alias check rejects
      { command: "ls", description: "List files", async_after_ms: 0 },
      { command: "make test", description: "Run tests" },
      // Anthropic-native
      { command: "pwd" },
      { restart: true },
    ]) {
      expect(getToolComponent("bash", args, ok)).toBe(StoredBashToolCall);
    }
    for (const args of [{}, { description: "no command" }, { restart: false }, "ls"]) {
      expect(getToolComponent("bash", args, ok)).toBe(GenericToolCall);
    }
  });

  test("falls back to generic rendering for removed or unknown tools", () => {
    expect(getToolComponent("workflow_list", {}, undefined)).toBe(GenericToolCall);
    expect(getToolComponent("unknown_tool", {}, undefined)).toBe(GenericToolCall);
  });

  test("renders saved advisor calls through the generic fallback", () => {
    // Removing a tool must not make existing transcripts depend on its deleted renderer/schema.
    for (const args of [{ question: "Review this approach" }, null, "legacy input"]) {
      expect(getToolComponent("advisor", args, { advice: "Keep the change small" })).toBe(
        GenericToolCall
      );
    }
  });

  test("renders saved calls of the removed RLM and family messaging tools generically", () => {
    // Old transcripts keep these calls; their tools and schemas are gone.
    const saved = [
      ["task_message_parent", { message: "Found it" }, { status: "sent" }],
      ["task_message_sibling", { task_id: "ws-sibling", message: "Take the parser" }, undefined],
      ["refinement_rollback", { refinementId: "ref-1" }, { success: true }],
    ] as const;
    for (const [toolName, args, result] of saved) {
      expect(getToolComponent(toolName, args, result)).toBe(GenericToolCall);
    }
  });

  test("renders saved code_execution calls generically, with or without their nested calls", () => {
    // Programmatic tool calling is removed: its renderer and schema are gone, but old
    // transcripts keep its calls, streamed nested calls and compact toolCalls records included.
    const message = createMuxMessage("m1", "assistant", "", undefined, [
      {
        type: "dynamic-tool",
        toolCallId: "streamed",
        toolName: "code_execution",
        state: "output-available",
        input: { code: "return await xum.file_read({ path: 'a.txt' });" },
        output: { success: true, result: "a", toolCalls: [], consoleOutput: [], duration_ms: 4 },
        nestedCalls: [
          {
            toolCallId: "streamed-nested",
            toolName: "file_read",
            input: { path: "a.txt" },
            output: { success: true, content: "a" },
            state: "output-available",
          },
        ],
      },
      {
        type: "dynamic-tool",
        toolCallId: "compact",
        toolName: "code_execution",
        state: "output-available",
        input: { code: "await xum.bash({ script: 'false' });" },
        output: {
          success: false,
          error: "bash failed",
          toolCalls: [{ toolName: "bash", args: { script: "false" }, ok: false, duration_ms: 1 }],
        },
      },
      {
        type: "dynamic-tool",
        toolCallId: "interrupted",
        toolName: "code_execution",
        state: "input-available",
        input: { code: "while (true) {}" },
      },
    ]);
    const rows = buildDisplayedMessagesForMessage({
      message,
      hasActiveStream: false,
      isContextBoundaryMessage: () => false,
    }).filter((row) => row.type === "tool");
    expect(rows.map((row) => row.toolCallId)).toEqual(["streamed", "compact", "interrupted"]);
    for (const row of rows) {
      expect(getToolComponent(row.toolName, row.args, row.result)).toBe(GenericToolCall);
    }
  });

  test("renders legacy file-backed agent_report transcripts", () => {
    expect(
      getToolComponent(
        "agent_report",
        {
          reportMarkdownPath: "report.md",
          structuredOutputPath: "structured-output.json",
          title: null,
        },
        undefined
      )
    ).toBe(AgentReportToolCall);
    expect(getToolComponent("agent_report", {}, undefined)).toBe(AgentReportToolCall);
  });

  test("routes kernel-bounded workflow_run args to the workflow card", () => {
    // Kernel-nested calls with oversized launch args arrive as a marker; the
    // card renders from the attached durable run instead of raw JSON.
    const marker = { __kernelBounded: true, bytes: 18_457, preview: '{"script_path":"skill…' };
    expect(getToolComponent("workflow_run", marker, undefined)).toBe(WorkflowRunToolCall);
    expect(
      getToolComponent(
        "workflow_run",
        { ...marker, script_path: "skill://demo/workflow.js" },
        undefined
      )
    ).toBe(WorkflowRunToolCall);
    // Other tools keep the generic fallback for bounded args.
    expect(getToolComponent("bash", marker, undefined)).toBe(GenericToolCall);
  });

  test("renders historical workspace lifecycle actions", () => {
    expect(
      getToolComponent(
        "task_workspace_lifecycle",
        {
          action: "remove",
          targets: [{ workspaceId: "workspace-id" }],
          force: true,
        },
        undefined
      )
    ).toBe(WorkspaceLifecycleToolCall);
  });

  test("falls back when catalog schema validation fails", () => {
    expect(getToolComponent("agent_skill_list", { includeUnadvertised: "yes" }, undefined)).toBe(
      GenericToolCall
    );
    expect(getToolComponent("agent_report", { reportMarkdown: "" }, undefined)).toBe(
      GenericToolCall
    );
  });

  test("keeps provider-executed Google search calls visible while arguments stream", () => {
    expect(
      getToolComponent("server:GOOGLE_SEARCH_WEB", { queries: ["gemini 3 pricing"] }, undefined)
    ).toBe(GoogleSearchToolCall);
    expect(getToolComponent("server:GOOGLE_SEARCH_WEB", {}, undefined)).toBe(GoogleSearchToolCall);
    expect(
      getToolComponent("server:GOOGLE_SEARCH_WEB", { queries: "not-an-array" }, undefined)
    ).toBe(GenericToolCall);
  });

  test("renders legacy tool_search transcript calls", () => {
    expect(getToolComponent("tool_search", { query: "send slack message" }, undefined)).toBe(
      ToolSearchToolCall
    );
  });

  test("Object.prototype member names fall back instead of throwing", () => {
    expect(getToolComponent("constructor", {}, undefined)).toBe(GenericToolCall);
    expect(getToolComponent("__proto__", {}, undefined)).toBe(GenericToolCall);
    expect(getToolComponent("toString", {}, undefined)).toBe(GenericToolCall);
  });
});
