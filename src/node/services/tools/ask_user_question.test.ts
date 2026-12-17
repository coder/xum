import { describe, expect, it } from "bun:test";
import type { ToolExecutionOptions } from "ai";

import type { AskUserQuestionToolArgs } from "@/common/types/tools";
import { isAsyncAskUserQuestionOutput } from "@/common/utils/tools/askUserQuestionSummary";
import { askUserQuestionManager } from "@/node/services/askUserQuestionManager";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import { createAskUserQuestionTool } from "./ask_user_question";
import { TestTempDir, createTestToolConfig } from "./testHelpers";

/** The bash call a bridged call runs under. */
const BASH_CALL = { messageId: "msg-1", toolCallId: "bash-1" };

const args: AskUserQuestionToolArgs = {
  questions: [
    {
      header: "Choice",
      question: "Which option?",
      options: [
        { label: "First", description: "Use first" },
        { label: "Second", description: "Use second" },
      ],
      multiSelect: false,
    },
  ],
};

function toolOptions(toolCallId: string): ToolExecutionOptions<unknown> {
  return { toolCallId, messages: [], context: undefined };
}

describe("ask_user_question tool", () => {
  it("returns without waiting outside plan agents and stays answerable", async () => {
    using tempDir = new TestTempDir("test-ask-user-question-async");
    const workspaceId = "ws-ask-async";
    const tool = createAskUserQuestionTool(createTestToolConfig(tempDir.path, { workspaceId }));

    const result: unknown = await Promise.resolve(tool.execute!(args, toolOptions("ask-async")));

    expect(isAsyncAskUserQuestionOutput(result)).toBe(true);
    // Nothing blocks on the user: there is no pending (blocking) entry to answer or cancel.
    expect(askUserQuestionManager.getLatestPending(workspaceId)).toBeNull();
  });

  // Bash-only: the model's own call is the bash call, so the answer message's id must be printed.
  it("tells a bridged caller the tool call id its answer message names", async () => {
    using tempDir = new TestTempDir("test-ask-user-question-bridged");
    const tool = createAskUserQuestionTool(
      createTestToolConfig(tempDir.path, { workspaceId: "ws-ask-bridged" })
    );
    const summaryOf = async (options: ToolExecutionOptions<unknown>) =>
      ((await Promise.resolve(tool.execute!(args, options))) as { summary: string }).summary;

    expect(
      await summaryOf({
        ...toolOptions("xumtool-1"),
        context: bridgedCallContext({
          started: () => Promise.resolve(),
          isHeld: () => false,
          answered: () => undefined,
          bashCall: BASH_CALL,
        }),
      })
    ).toContain("tool call xumtool-1");
    expect(await summaryOf(toolOptions("model-call"))).not.toContain("model-call");
  });

  it("still waits for the answers in plan agents", async () => {
    using tempDir = new TestTempDir("test-ask-user-question-plan");
    const workspaceId = "ws-ask-plan";
    const tool = createAskUserQuestionTool({
      ...createTestToolConfig(tempDir.path, { workspaceId }),
      planFileOnly: true,
    });

    const resultPromise = Promise.resolve(tool.execute!(args, toolOptions("ask-plan")));
    expect(askUserQuestionManager.getLatestPending(workspaceId)?.toolCallId).toBe("ask-plan");

    askUserQuestionManager.answer(workspaceId, "ask-plan", { "Which option?": "First" });
    const result: unknown = await resultPromise;

    expect(isAsyncAskUserQuestionOutput(result)).toBe(false);
    expect(result).toMatchObject({
      ui_only: { ask_user_question: { answers: { "Which option?": "First" } } },
    });
  });
});
