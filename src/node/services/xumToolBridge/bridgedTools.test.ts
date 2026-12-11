import { describe, expect, test } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { bridgedTool, bridgedToolNames } from "./bridgedTools";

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

describe("bridgedTools", () => {
  // A script could chain mouse and keyboard actions that the user sees as one bash step.
  test("serves no desktop or computer tool: each input action stays its own model step", () => {
    const tools = Object.fromEntries(
      [...DESKTOP_TOOLS, "computer", "task"].map((name) => [name, local()])
    );
    expect(bridgedToolNames(tools)).toEqual(["task"]);
    for (const name of DESKTOP_TOOLS) expect(bridgedTool(tools, name)).toBeUndefined();
  });
});
