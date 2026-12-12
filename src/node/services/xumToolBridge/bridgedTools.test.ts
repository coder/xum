import { describe, expect, test } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { createTaskTool } from "@/node/services/tools/task";
import { createTestToolConfig, TestTempDir } from "@/node/services/tools/testHelpers";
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
  // A script could chain mouse and keyboard actions that the user sees as one bash step.
  test("serves no desktop or computer tool: each input action stays its own model step", () => {
    const tools = Object.fromEntries(
      [...DESKTOP_TOOLS, "computer", "task"].map((name) => [name, local()])
    );
    expect(bridgedToolNames(tools)).toEqual(["task"]);
    for (const name of DESKTOP_TOOLS) expect(bridgedTool(tools, name)).toBeUndefined();
  });

  // Bash-only backgrounds work with the shell's `&` only: its task and workflow_run have no
  // background mode, so a call that still names one is refused as any key the tool lacks.
  test("bash-only task and workflow_run take no run_in_background: it is refused as an unknown key", async () => {
    using dir = new TestTempDir("bridged-tools-handle-fields");
    const config = { ...createTestToolConfig(dir.path), bashVariant: "bashOnly" as const };
    const cases: Array<[string, Tool, Record<string, unknown>]> = [
      ["task", createTaskTool(config), { agentId: "explore", prompt: "Look", title: "Reader" }],
      ["workflow_run", createWorkflowRunTool(config), { script_path: "./workflows/w.js" }],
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
