import { describe, expect, test } from "bun:test";
import { getNestedToolStatus } from "@/browser/features/Tools/Shared/toolStatus";
import { createMuxMessage } from "@/common/types/message";
// eslint-disable-next-line local/no-cross-boundary-imports -- test-only: the output the real MCP tool stores
import { transformMCPResult } from "@/node/services/mcpResultTransform";
import { buildDisplayedMessagesForMessage } from "./displayedMessageBuilder";

const IMAGE = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };

/** The output an MCP tool's execute stores for the server's result. */
function stored(result: { content: unknown[]; isError?: boolean }): unknown {
  return transformMCPResult(result);
}

/** The status the flat card shows, and the status a code_execution nested card shows. */
function statuses(output: unknown) {
  const [row] = buildDisplayedMessagesForMessage({
    message: createMuxMessage("m1", "assistant", "", undefined, [
      {
        type: "dynamic-tool",
        toolCallId: "call-1",
        toolName: "mcp__docs__search",
        state: "output-available",
        input: {},
        output,
        nestedCalls: [
          {
            toolCallId: "nested-1",
            toolName: "mcp__docs__search",
            input: {},
            output,
            state: "output-available",
          },
        ],
      },
    ]),
    hasActiveStream: false,
    isContextBoundaryMessage: () => false,
  }).filter((m) => m.type === "tool");
  const nested = row.nestedCalls?.[0];
  return {
    flat: row.status,
    nested: nested && getNestedToolStatus(nested.state, nested.output, false, nested.failed),
  };
}

describe("an MCP error result's tool card", () => {
  test("shows failed for a text-only result with isError", () => {
    const output = stored({ content: [{ type: "text", text: "not found" }], isError: true });
    expect(statuses(output)).toEqual({ flat: "failed", nested: "failed" });
  });

  test("shows failed for an error result that carries an image", () => {
    const output = stored({
      content: [{ type: "text", text: "render failed" }, IMAGE],
      isError: true,
    });
    expect(statuses(output)).toEqual({ flat: "failed", nested: "failed" });
  });

  test("shows completed for a result without isError", () => {
    expect(statuses(stored({ content: [{ type: "text", text: "ok" }] }))).toEqual({
      flat: "completed",
      nested: "completed",
    });
    expect(
      statuses(stored({ content: [{ type: "text", text: "ok" }, IMAGE], isError: false }))
    ).toEqual({
      flat: "completed",
      nested: "completed",
    });
  });
});
