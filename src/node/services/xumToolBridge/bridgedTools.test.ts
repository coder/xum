import { describe, expect, test } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { createTestToolConfig, TestTempDir } from "@/node/services/tools/testHelpers";
import { createWorkflowResumeTool } from "@/node/services/tools/workflow_resume";
import { createWorkflowRunTool } from "@/node/services/tools/workflow_run";
import {
  bridgedTool,
  bridgedToolNames,
  describeBridgedTool,
  parseBridgedInput,
  type ParsedToolInput,
} from "./bridgedTools";

const local = (): Tool =>
  tool({ description: "", inputSchema: z.object({}), execute: () => Promise.resolve({}) });

const DESKTOP_TOOLS = [
  "desktop_screenshot",
  "desktop_move_mouse",
  "desktop_click",
  "desktop_double_click",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type",
  "desktop_key_press",
];

/** A refusal with the offending key replaced, so two refusals compare by their shape alone. */
function refusalOf(parsed: ParsedToolInput, key: string): string {
  expect(parsed.ok).toBe(false);
  return JSON.stringify(parsed).replaceAll(key, "<key>");
}

describe("bridgedTools", () => {
  test("workspace commands replace task creation, messaging and removal, not background jobs", () => {
    const flatOnly = [
      "task",
      "task_send_message",
      "task_remove",
      "task_retitle",
      "task_apply_git_patch",
      "task_workspace_lifecycle",
    ];
    const tools = Object.fromEntries(
      [...flatOnly, "task_list", "task_stop", "task_await"].map((name) => [name, local()])
    );
    expect(bridgedToolNames(tools)).toEqual(["job_await", "job_list", "job_stop"]);
    expect(tools.task_list === bridgedTool(tools, "job_list")).toBe(true);
    expect(tools.task_await === bridgedTool(tools, "job_await")).toBe(true);
    expect(tools.task_stop === bridgedTool(tools, "job_stop")).toBe(true);
    expect(bridgedTool({}, "job_stop")).toBeUndefined();
    for (const name of Object.keys(tools)) {
      expect(bridgedTool(tools, name)).toBeUndefined();
    }
  });

  // A script could chain mouse and keyboard actions that the user sees as one bash step.
  test("serves no desktop or computer tool: each input action stays its own model step", () => {
    const tools = Object.fromEntries(
      [...DESKTOP_TOOLS, "computer", "memory"].map((name) => [name, local()])
    );
    expect(bridgedToolNames(tools)).toEqual(["memory"]);
    for (const name of DESKTOP_TOOLS) expect(bridgedTool(tools, name)).toBeUndefined();
  });

  test("blocking bash-only calls refuse run_in_background as an unknown key", async () => {
    using dir = new TestTempDir("bridged-tools-handle-fields");
    const config = { ...createTestToolConfig(dir.path), bashVariant: "bashOnly" as const };
    const cases: Array<[string, Tool, Record<string, unknown>]> = [
      ["workflow_run", createWorkflowRunTool(config), { script_path: "./workflows/w.js" }],
      ["workflow_resume", createWorkflowResumeTool(config), { run_id: "wfr_existing" }],
    ];
    for (const [name, bashOnlyTool, input] of cases) {
      const described = await describeBridgedTool(name, bashOnlyTool);
      expect(JSON.stringify(described)).not.toContain("run_in_background");
      expect(await parseBridgedInput(bashOnlyTool, input)).toMatchObject({ ok: true });

      const background = await parseBridgedInput(bashOnlyTool, {
        ...input,
        run_in_background: true,
      });
      const unknown = await parseBridgedInput(bashOnlyTool, { ...input, not_a_field: true });
      expect(refusalOf(background, "run_in_background")).toBe(refusalOf(unknown, "not_a_field"));
    }
  });
});
