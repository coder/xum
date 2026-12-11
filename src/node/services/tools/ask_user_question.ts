import assert from "node:assert/strict";

import { tool } from "ai";

import type { AskUserQuestionToolArgs, AskUserQuestionToolResult } from "@/common/types/tools";
import {
  ASK_USER_QUESTION_ASYNC_SUMMARY,
  buildAskUserQuestionSummary,
} from "@/common/utils/tools/askUserQuestionSummary";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { askUserQuestionManager } from "@/node/services/askUserQuestionManager";
import { bridgedCallOf } from "@/node/services/xumToolBridge/bridgedCall";

/** Results that do not wait for the user: pre-filled answers, or a non-blocking question. */
function getImmediateAskUserQuestionResult(
  args: AskUserQuestionToolArgs,
  config: ToolConfiguration,
  bridgedCallId: string | undefined
): AskUserQuestionToolResult | null {
  // Claude Code allows passing pre-filled answers directly. If provided, we can short-circuit
  // and return immediately without prompting.
  if (args.answers && Object.keys(args.answers).length > 0) {
    return {
      summary: buildAskUserQuestionSummary(args.answers),
      ui_only: {
        ask_user_question: {
          questions: args.questions,
          answers: args.answers,
        },
      },
    };
  }

  // Codex-style flow outside plan agents: return at once so the agent keeps working with its
  // best judgment. The card stays answerable and sends the answers as an ordinary user message
  // (it steers after the current step, or starts a new turn when idle). Plan agents still
  // block: their next step is a plan that needs the answers.
  if (config.planFileOnly !== true) {
    return {
      summary:
        bridgedCallId === undefined
          ? ASK_USER_QUESTION_ASYNC_SUMMARY
          : `${ASK_USER_QUESTION_ASYNC_SUMMARY} The answer message names this call as tool call ${bridgedCallId}.`,
      ui_only: {
        ask_user_question: { questions: args.questions, answers: {}, answerDelivery: "message" },
      },
    };
  }
  return null;
}

export const createAskUserQuestionTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.ask_user_question.description,
    inputSchema: TOOL_DEFINITIONS.ask_user_question.schema,
    execute: async (args, options): Promise<AskUserQuestionToolResult> => {
      const { abortSignal, toolCallId } = options;
      // Through `xum tool` the model's own call is a bash call: the answer message names this one.
      const bridgedCallId = bridgedCallOf(options) !== undefined ? toolCallId : undefined;
      const immediate = getImmediateAskUserQuestionResult(args, config, bridgedCallId);
      if (immediate) {
        return immediate;
      }

      assert(config.workspaceId, "ask_user_question requires a workspaceId");
      assert(toolCallId, "ask_user_question requires toolCallId");

      const pendingPromise = askUserQuestionManager.registerPending(
        config.workspaceId,
        toolCallId,
        args.questions
      );

      if (!abortSignal) {
        const answers = await pendingPromise;
        return {
          summary: buildAskUserQuestionSummary(answers),
          ui_only: {
            ask_user_question: {
              questions: args.questions,
              answers,
            },
          },
        };
      }

      if (abortSignal.aborted) {
        // Ensure we don't leak a pending prompt entry.
        try {
          askUserQuestionManager.cancel(config.workspaceId, toolCallId, "Interrupted");
        } catch {
          // ignore
        }
        throw new Error("Interrupted");
      }

      const abortPromise = new Promise<Record<string, string>>((_, reject) => {
        abortSignal.addEventListener(
          "abort",
          () => {
            try {
              // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
              askUserQuestionManager.cancel(config.workspaceId!, toolCallId, "Interrupted");
            } catch {
              // ignore
            }
            reject(new Error("Interrupted"));
          },
          { once: true }
        );
      });

      const answers = await Promise.race([pendingPromise, abortPromise]);
      assert(answers && typeof answers === "object", "Expected answers to be an object");

      return {
        summary: buildAskUserQuestionSummary(answers),
        ui_only: {
          ask_user_question: {
            questions: args.questions,
            answers,
          },
        },
      };
    },
  });
};
