import { describe, it, expect } from "@jest/globals";
import type { ModelMessage, AssistantModelMessage, ToolModelMessage } from "ai";
import {
  transformModelMessages,
  validateAnthropicCompliance,
  addInterruptedSentinel,
  agentTransitionNote,
  injectAgentTransition,
  filterEmptyAssistantMessages,
  injectPostCompactionAttachments,
  keepSendableParts,
  coalesceAssistantParts,
} from "./modelMessageTransform";
import { MAX_POST_COMPACTION_INJECTION_CHARS } from "@/common/constants/attachments";
import type { AgentTransitionRecord, MuxMessage } from "@/common/types/message";

describe("modelMessageTransform", () => {
  describe("transformModelMessages", () => {
    it("should handle assistant messages with string content", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: "Hi there!",
      };

      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Hello" }],
        },
        assistantMsg,
      ];

      const result = transformModelMessages(messages, "anthropic");
      expect(result).toEqual(messages);
    });

    // One response goes back as one assistant message: the in-turn request repeated it so, and
    // the next turn must repeat the same bytes (prompt cache, preserved thinking).
    it("keeps text after a tool call in its response's message", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: [
          { type: "text", text: "Before" },
          { type: "tool-call", toolCallId: "call1", toolName: "bash", input: { script: "pwd" } },
          { type: "text", text: "After" },
        ],
      };
      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: { stdout: "/home/user" } },
          },
        ],
      };

      for (const provider of ["anthropic", "openai"]) {
        expect(transformModelMessages([assistantMsg, toolMsg], provider)).toEqual([
          assistantMsg,
          toolMsg,
        ]);
      }
    });

    it("keeps a response that calls two tools as one message, both results after it", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: [
          { type: "text", text: "Step 1" },
          { type: "tool-call", toolCallId: "call1", toolName: "bash", input: { script: "pwd" } },
          { type: "text", text: "Step 2" },
          { type: "tool-call", toolCallId: "call2", toolName: "bash", input: { script: "ls" } },
        ],
      };
      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: { stdout: "/workspace" } },
          },
          {
            type: "tool-result",
            toolCallId: "call2",
            toolName: "bash",
            output: { type: "json", value: { stdout: "file.txt" } },
          },
        ],
      };

      expect(transformModelMessages([assistantMsg, toolMsg], "anthropic")).toEqual([
        assistantMsg,
        toolMsg,
      ]);
    });

    it("preserves signed reasoning in assistant messages that contain tool calls when thinking is enabled", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "thinking",
            providerOptions: { anthropic: { signature: "sig" } },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          { type: "text", text: "I'll check." },
          { type: "tool-call", toolCallId: "call1", toolName: "bash", input: { script: "pwd" } },
        ],
      };
      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: { stdout: "/home/user" } },
          },
        ],
      };

      const result = transformModelMessages([assistantMsg, toolMsg], "anthropic", {
        anthropicThinking: "manual",
      });

      expect(result).toHaveLength(2);
      expect((result[0] as AssistantModelMessage).content[0]).toMatchObject({
        type: "reasoning",
        providerOptions: { anthropic: { signature: "sig" } },
      });
    });

    it("adds no placeholder thinking to an open turn without thinking", () => {
      // The SDK drops reasoning without a signature, so a placeholder never reached the wire.
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: "Subagent report text" }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
        { role: "assistant", content: "Partial answer" },
      ];

      for (const anthropicThinking of ["manual", "adaptive"] as const) {
        expect(transformModelMessages(messages, "anthropic", { anthropicThinking })).toEqual(
          messages
        );
      }
    });
    it("merges consecutive text-only assistant messages (Anthropic alternation)", () => {
      // Previously passed through unchanged; since synthetic assistant rows
      // (branch summaries) can follow a streamed assistant turn, consecutive
      // text-only assistant messages now merge like consecutive user messages.
      const assistantMsg1: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Let me help you with that." }],
      };
      const assistantMsg2: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Here's the result." }],
      };
      const messages: ModelMessage[] = [assistantMsg1, assistantMsg2];

      const result = transformModelMessages(messages, "anthropic");
      // Original text parts are preserved as separate blocks so part-level
      // providerOptions survive the merge.
      expect(result).toEqual([
        {
          role: "assistant",
          content: [
            { type: "text", text: "Let me help you with that." },
            { type: "text", text: "Here's the result." },
          ],
        },
      ]);
    });

    it("keeps every no-progress task_await poll the turn sent", () => {
      // The turn's steps sent each poll, so the next request repeats each one (prompt-cache
      // prefix): decision by Thomas Kosiewski, 2026-12-08.
      const input = { task_ids: ["task1"], timeout_secs: 10 };

      const assistantMsg1: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "task_await", input }],
      };
      const toolMsg1: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "task_await",
            output: {
              type: "json",
              value: { results: [{ status: "running", taskId: "task1" }] },
            },
          },
        ],
      };

      const assistantMsg2: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call2", toolName: "task_await", input }],
      };
      const toolMsg2: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call2",
            toolName: "task_await",
            output: {
              type: "json",
              value: { results: [{ status: "running", taskId: "task1" }] },
            },
          },
        ],
      };

      const assistantMsg3: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call3", toolName: "task_await", input }],
      };
      const toolMsg3: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call3",
            toolName: "task_await",
            output: {
              type: "json",
              value: { results: [{ status: "running", taskId: "task1" }] },
            },
          },
        ],
      };

      const result = transformModelMessages(
        [assistantMsg1, toolMsg1, assistantMsg2, toolMsg2, assistantMsg3, toolMsg3],
        "anthropic"
      );

      expect(result).toEqual([
        assistantMsg1,
        toolMsg1,
        assistantMsg2,
        toolMsg2,
        assistantMsg3,
        toolMsg3,
      ]);
    });
  });

  describe("validateAnthropicCompliance", () => {
    it("should validate correct message sequences", () => {
      const assistantMsg1: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} }],
      };
      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: {} },
          },
        ],
      };
      const assistantMsg2: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Done!" }],
      };
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Hello" }],
        },
        assistantMsg1,
        toolMsg,
        assistantMsg2,
      ];

      const result = validateAnthropicCompliance(messages);
      expect(result.valid).toBe(true);
    });

    it("should detect tool calls without results", () => {
      const assistantMsg1: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} }],
      };
      const assistantMsg2: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Something else" }],
      };
      const messages: ModelMessage[] = [assistantMsg1, assistantMsg2];

      const result = validateAnthropicCompliance(messages);
      expect(result.valid).toBe(false);
      expect(result.error).toContain("tool_use blocks found without tool_result");
    });

    it("should detect mismatched tool results", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} }],
      };
      const toolMsg: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call2",
            toolName: "bash",
            output: { type: "json", value: {} },
          },
        ],
      };
      const messages: ModelMessage[] = [assistantMsg, toolMsg];

      const result = validateAnthropicCompliance(messages);
      expect(result.valid).toBe(false);
      expect(result.error).toContain("no corresponding tool_use");
    });

    it("should handle string content in assistant messages", () => {
      const assistantMsg: AssistantModelMessage = {
        role: "assistant",
        content: "Just a string message",
      };
      const messages: ModelMessage[] = [
        assistantMsg,
        {
          role: "user",
          content: [{ type: "text", text: "Reply" }],
        },
      ];

      const result = validateAnthropicCompliance(messages);
      expect(result.valid).toBe(true);
    });
  });

  describe("consecutive user messages", () => {
    it("should keep single user message unchanged", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Hello" }],
        },
      ];

      const result = transformModelMessages(messages, "anthropic");
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe("user");
      expect((result[0].content as Array<{ type: string; text: string }>)[0].text).toBe("Hello");
    });

    // An empty reply between two user rows leaves the request: the rows meet. The earlier row's
    // text stays its own block, so the next request repeats the block the last one ended with.
    it("keeps each consecutive user message's text: blocks, items, or one joined text per wire", () => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "First" }] },
        { role: "user", content: [{ type: "text", text: "Second" }] },
        { role: "user", content: [{ type: "text", text: "Third" }] },
      ];

      // A wire whose SDK sends a block per part: one message, each text its own block.
      for (const provider of ["anthropic", "google", "xai", "bedrock"]) {
        expect(transformModelMessages(messages, provider)).toEqual([
          {
            role: "user",
            content: [
              { type: "text", text: "First" },
              { type: "text", text: "Second" },
              { type: "text", text: "Third" },
            ],
          },
        ]);
      }
      // OpenAI: each its own input item.
      expect(transformModelMessages(messages, "openai")).toEqual(messages);
      // A wire whose SDK runs text parts together or sends a lone text as a string, and a custom
      // OpenAI-compatible provider's own name: one message, the texts joined with a newline.
      for (const provider of ["deepseek", "ollama", "openrouter", "github-copilot", "my-gateway"]) {
        expect(transformModelMessages(messages, provider)).toEqual([
          { role: "user", content: [{ type: "text", text: "First\nSecond\nThird" }] },
        ]);
      }
    });

    // Text, a PNG, then an SVG inlined as text (inlineSvgAsTextForProvider): the model must see
    // the parts in the order the user attached them.
    it("keeps each merged message's parts in order", () => {
      const png = { type: "file" as const, mediaType: "image/png", data: "AAAA" };
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "Context" }] },
        {
          role: "user",
          content: [{ type: "text", text: "Request" }, png, { type: "text", text: "<svg/>" }],
        },
        { role: "user", content: [png] },
        { role: "user", content: "Last" },
      ];

      const result = transformModelMessages(messages, "anthropic");
      expect(result).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Context" },
            { type: "text", text: "Request" },
            png,
            { type: "text", text: "<svg/>" },
            png,
            { type: "text", text: "Last" },
          ],
        },
      ]);
    });

    it("should not merge user messages separated by assistant message", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Hello" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Hi there!" }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "How are you?" }],
        },
      ];

      const result = transformModelMessages(messages, "anthropic");
      expect(result).toHaveLength(3);
      expect(result[0].role).toBe("user");
      expect((result[0].content as Array<{ type: string; text: string }>)[0].text).toBe("Hello");
      expect(result[1].role).toBe("assistant");
      expect(result[2].role).toBe("user");
      expect((result[2].content as Array<{ type: string; text: string }>)[0].text).toBe(
        "How are you?"
      );
    });
  });

  describe("consecutive assistant messages", () => {
    it("merges a text-only synthetic assistant row into the preceding assistant turn", () => {
      // Branch summaries are assistant-role synthetic rows that can land
      // directly after a streamed assistant turn; Anthropic rejects
      // consecutive assistant messages just like consecutive user messages.
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "question" }] },
        { role: "assistant", content: [{ type: "text", text: "branch point answer" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Summary of the abandoned branch: explored a race." }],
        },
        { role: "user", content: [{ type: "text", text: "first send on the fork" }] },
      ];
      const result = transformModelMessages(messages, "anthropic");
      expect(result).toHaveLength(3);
      expect(result[1].role).toBe("assistant");
      // Original text parts preserved verbatim as separate blocks (never
      // re-joined into one string, which would drop part providerOptions).
      expect(result[1].content).toEqual([
        { type: "text", text: "branch point answer" },
        { type: "text", text: "Summary of the abandoned branch: explored a race." },
      ]);
      // Alternation restored for Anthropic.
      expect(result.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    });

    it("preserves part providerOptions and only merges for Anthropic", () => {
      // The folded row's text parts keep their providerOptions (e.g.
      // cacheControl); other providers accept consecutive assistant rows, so
      // the merge must not change their request bytes.
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "question" }] },
        { role: "assistant", content: [{ type: "text", text: "answer" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Summary.",
              providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
            },
          ],
        },
      ];
      const anthropic = transformModelMessages(messages, "anthropic");
      expect(anthropic).toHaveLength(2);
      expect(anthropic[1].content).toEqual([
        { type: "text", text: "answer" },
        {
          type: "text",
          text: "Summary.",
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        },
      ]);
      // Non-Anthropic providers: consecutive assistant rows pass through.
      expect(transformModelMessages(messages, "openai")).toEqual(messages);
      expect(transformModelMessages(messages, "google")).toEqual(messages);
    });

    it("keeps a summary row standalone after a tool-call/tool-result pair", () => {
      // Tool-call/tool-result adjacency must stay intact: when the branch
      // point turn ended in tool calls, the summary follows the TOOL message
      // and must not be folded backwards across it.
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling" },
            { type: "tool-call", toolCallId: "t1", toolName: "bash", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "t1",
              toolName: "bash",
              output: { type: "text", value: "ok" },
            },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Summary of the abandoned branch: stalled." }],
        },
      ];
      const result = transformModelMessages(messages, "anthropic");
      expect(result.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      const validation = validateAnthropicCompliance(result);
      expect(validation.valid).toBe(true);
    });
  });

  describe("addInterruptedSentinel", () => {
    it("should insert user message after partial assistant message", () => {
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Hello" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Let me help..." }],
          metadata: { timestamp: 2000, partial: true },
        },
      ];

      const result = addInterruptedSentinel(messages);

      // Should have 3 messages: user, assistant, [CONTINUE] user
      expect(result).toHaveLength(3);
      expect(result[0].id).toBe("user-1");
      expect(result[1].id).toBe("assistant-1");
      expect(result[2].id).toBe("interrupted-assistant-1");
      expect(result[2].role).toBe("user");
      expect(result[2].parts).toEqual([{ type: "text", text: "[CONTINUE]" }]);
      expect(result[2].metadata?.synthetic).toBe(true);
      expect(result[2].metadata?.timestamp).toBe(2000);
    });

    it("should not insert sentinel for non-partial assistant messages", () => {
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Hello" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Complete response" }],
          metadata: { timestamp: 2000, partial: false },
        },
      ];

      const result = addInterruptedSentinel(messages);

      // Should remain unchanged (no sentinel)
      expect(result).toHaveLength(2);
      expect(result).toEqual(messages);
    });

    it("should insert sentinel for reasoning-only partial messages", () => {
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Calculate something" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "reasoning", text: "Let me think about this..." }],
          metadata: { timestamp: 2000, partial: true },
        },
      ];

      const result = addInterruptedSentinel(messages);

      // Should have 3 messages: user, assistant (reasoning only), [CONTINUE] user
      expect(result).toHaveLength(3);
      expect(result[2].role).toBe("user");
      expect(result[2].parts).toEqual([{ type: "text", text: "[CONTINUE]" }]);
    });

    it("should handle multiple partial messages", () => {
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "First" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Response 1..." }],
          metadata: { timestamp: 2000, partial: true },
        },
        {
          id: "user-2",
          role: "user",
          parts: [{ type: "text", text: "Second" }],
          metadata: { timestamp: 3000 },
        },
        {
          id: "assistant-2",
          role: "assistant",
          parts: [{ type: "text", text: "Response 2..." }],
          metadata: { timestamp: 4000, partial: true },
        },
      ];

      const result = addInterruptedSentinel(messages);

      // Should have 5 messages:
      // - user-1, assistant-1 (partial), user-2 (NO SENTINEL - user follows), assistant-2 (partial), SENTINEL (last message)
      expect(result).toHaveLength(5);
      expect(result[0].id).toBe("user-1");
      expect(result[1].id).toBe("assistant-1");
      expect(result[2].id).toBe("user-2"); // No sentinel between assistant-1 and user-2
      expect(result[3].id).toBe("assistant-2");
      expect(result[4].id).toBe("interrupted-assistant-2"); // Sentinel after last partial
      expect(result[4].role).toBe("user");
    });

    it("should skip sentinel when user message follows partial", () => {
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Question" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Starting response..." }],
          metadata: { timestamp: 2000, partial: true },
        },
        {
          id: "user-2",
          role: "user",
          parts: [{ type: "text", text: "Follow-up question" }],
          metadata: { timestamp: 3000 },
        },
      ];

      const result = addInterruptedSentinel(messages);

      // Should have 3 messages (no sentinel added because user-2 follows partial)
      expect(result).toHaveLength(3);
      expect(result[0].id).toBe("user-1");
      expect(result[1].id).toBe("assistant-1");
      expect(result[2].id).toBe("user-2");
      // No synthetic sentinel should exist
      expect(result.every((msg) => !msg.metadata?.synthetic)).toBe(true);
    });

    it("keeps the sentinel a request already sent after the partial when a user message follows", () => {
      // A resume sent [CONTINUE] after assistant-1 and its turn left nothing (continueSent);
      // user-2 came next. The rebuild repeats the block the resume ended with.
      const messages: MuxMessage[] = [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Question" }],
          metadata: { timestamp: 1000 },
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Starting response..." }],
          metadata: { timestamp: 2000, partial: true, continueSent: true },
        },
        {
          id: "user-2",
          role: "user",
          parts: [{ type: "text", text: "Follow-up question" }],
          metadata: { timestamp: 3000 },
        },
      ];

      const result = addInterruptedSentinel(messages);

      expect(result.map((msg) => msg.id)).toEqual([
        "user-1",
        "assistant-1",
        "interrupted-assistant-1",
        "user-2",
      ]);
      expect(result[2].parts).toEqual([{ type: "text", text: "[CONTINUE]" }]);
    });
  });

  describe("Anthropic preserved thinking blocks", () => {
    // Newer Claude models bind every replayed thinking block to its prefix, so
    // each block must go back as returned: own signature, own position.
    const thinkingOn = { anthropicThinking: "manual" } as const;
    const sig = (signature: string) => ({ anthropic: { signature } });

    function assistantContent(messages: ModelMessage[]) {
      const assistant = messages.find(
        (msg): msg is AssistantModelMessage => msg.role === "assistant"
      );
      expect(assistant).toBeDefined();
      return assistant?.content;
    }

    /** The first assistant message's parts, coalesced per block (the stage's first pass). */
    function coalesced(messages: ModelMessage[]) {
      const content = assistantContent(messages);
      return Array.isArray(content) ? coalesceAssistantParts(content) : content;
    }

    it("joins the streamed deltas of one block but keeps adjacent signed blocks apart", () => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            // Block 1 streamed as two deltas; Anthropic signs the last one.
            { type: "reasoning", text: "pl" },
            { type: "reasoning", text: "an", providerOptions: sig("sig-1") },
            // Block 2 directly follows block 1.
            { type: "reasoning", text: "check", providerOptions: sig("sig-2") },
            // Block 3: empty thinking with only a signature.
            { type: "reasoning", text: "", providerOptions: sig("sig-3") },
            { type: "text", text: "done" },
          ],
        },
      ];

      expect(coalesced(messages)).toEqual([
        { type: "reasoning", text: "plan", providerOptions: sig("sig-1") },
        { type: "reasoning", text: "check", providerOptions: sig("sig-2") },
        { type: "reasoning", text: "", providerOptions: sig("sig-3") },
        { type: "text", text: "done" },
      ]);
    });

    it("keeps redacted_thinking blocks in place and never merges them with neighbors", () => {
      const redacted = { anthropic: { redactedData: "opaque" } };
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "", providerOptions: redacted },
            { type: "reasoning", text: "", providerOptions: redacted },
            // An unsigned delta after a redacted block starts a new block.
            { type: "reasoning", text: "next", providerOptions: sig("sig-1") },
            { type: "text", text: "done" },
          ],
        },
      ];

      expect(coalesced(messages)).toEqual([
        { type: "reasoning", text: "", providerOptions: redacted },
        { type: "reasoning", text: "", providerOptions: redacted },
        { type: "reasoning", text: "next", providerOptions: sig("sig-1") },
        { type: "text", text: "done" },
      ]);
    });

    it("keeps the parts of two OpenAI reasoning items apart", () => {
      const item = (itemId: string, text: string) => ({
        type: "reasoning" as const,
        text,
        providerOptions: { openai: { itemId } },
      });
      // The SDK sends one input item per itemId: a fused part would drop rs_1.
      expect(
        coalesceAssistantParts([item("rs_1", "a"), item("rs_1", "b"), item("rs_2", "c")])
      ).toEqual([item("rs_1", "ab"), item("rs_2", "c")]);
    });

    it("leaves the parts it merges as they were", () => {
      const parts: AssistantModelMessage["content"] = [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
        { type: "reasoning", text: "c" },
        { type: "reasoning", text: "d", providerOptions: sig("sig-1") },
      ];
      const before = structuredClone(parts);
      coalesceAssistantParts(parts);
      expect(parts).toEqual(before);
    });

    it("still merges OpenAI reasoning deltas that carry the itemId on the first part", () => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "a",
              providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
            },
            { type: "reasoning", text: "b" },
            { type: "text", text: "done" },
          ],
        },
      ];

      expect(coalesced(messages)).toEqual([
        {
          type: "reasoning",
          text: "ab",
          providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
        },
        { type: "text", text: "done" },
      ]);
    });

    // #5887: interleaved thinking can put text between two thinking blocks before a tool
    // call. Moving the second block forward edits the prefix every later block is bound to.
    it("replays a tool-call message that starts with thinking in its original block order", () => {
      const redacted = { anthropic: { redactedData: "opaque" } };
      const toolCall = {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "bash",
        input: {},
      } as const;
      const toolResult: ToolModelMessage = {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "bash",
            output: { type: "text", value: "ok" },
          },
        ],
      };
      const openers = [
        { type: "reasoning", text: "plan", providerOptions: sig("sig-1") },
        { type: "reasoning", text: "", providerOptions: redacted },
      ] as const;
      for (const opener of openers) {
        const content: AssistantModelMessage["content"] = [
          opener,
          { type: "text", text: "Let me check." },
          { type: "reasoning", text: "check", providerOptions: sig("sig-2") },
          toolCall,
        ];
        const messages: ModelMessage[] = [
          { role: "user", content: [{ type: "text", text: "go" }] },
          { role: "assistant", content },
          toolResult,
        ];

        expect(assistantContent(transformModelMessages(messages, "anthropic", thinkingOn))).toEqual(
          content
        );
      }
    });

    it("moves thinking first only for manual thinking, in the open turn's first message", () => {
      // Manual extended thinking requires the final assistant turn to start with thinking.
      // Adaptive thinking has no such rule, and a finished turn goes back as it was sent.
      const step = (id: string): ModelMessage[] => [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Let me check." },
            { type: "reasoning", text: "check", providerOptions: sig(`sig-${id}`) },
            { type: "tool-call", toolCallId: id, toolName: "bash", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: id,
              toolName: "bash",
              output: { type: "text", value: "ok" },
            },
          ],
        },
      ];
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "go" }] },
        ...step("c1"),
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
        ...step("c2"),
      ];
      const openers = (anthropicThinking: "manual" | "adaptive") =>
        transformModelMessages(messages, "anthropic", { anthropicThinking }).flatMap((msg) =>
          msg.role === "assistant" && Array.isArray(msg.content) ? [msg.content[0]?.type] : []
        );

      expect(openers("manual")).toEqual(["text", "text", "reasoning"]);
      expect(openers("adaptive")).toEqual(["text", "text", "text"]);
    });
  });

  describe("reasoning part handling for OpenAI", () => {
    it("should preserve reasoning parts for OpenAI provider (managed via explicit history)", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Solve this problem" }],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Let me think about this..." },
            { type: "text", text: "Here's the solution" },
          ],
        },
      ];

      const result = transformModelMessages(messages, "openai");

      // Should have 2 messages, assistant message should keep reasoning + text
      expect(result).toHaveLength(2);
      expect(result[1].role).toBe("assistant");
      expect((result[1] as AssistantModelMessage).content).toEqual([
        { type: "reasoning", text: "Let me think about this..." },
        { type: "text", text: "Here's the solution" },
      ]);
    });

    it("keeps signed reasoning for Anthropic and drops the unsigned run the SDK cannot replay", () => {
      const signed = {
        type: "reasoning" as const,
        text: "Let me think about this...",
        providerOptions: { anthropic: { signature: "sig" } },
      };
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text: "Solve this problem" }] },
        {
          role: "assistant",
          content: [signed, { type: "text", text: "Here's the solution" }],
        },
        { role: "user", content: [{ type: "text", text: "And this one?" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Stopped before its signature" },
            { type: "text", text: "Here's the second" },
          ],
        },
      ];

      const result = transformModelMessages(messages, "anthropic");

      expect(result.map((message) => message.content)).toEqual([
        messages[0].content,
        [signed, { type: "text", text: "Here's the solution" }],
        messages[2].content,
        [{ type: "text", text: "Here's the second" }],
      ]);
    });

    it("should filter out reasoning-only messages for OpenAI", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Calculate something" }],
        },
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "Let me think..." }],
        },
      ];

      const result = transformModelMessages(messages, "openai");

      // Should only have user message, reasoning-only assistant message should be filtered out
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe("user");
    });

    it("should preserve tool calls when stripping reasoning for OpenAI", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Run a command" }],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "I need to check something..." },
            { type: "text", text: "Let me check" },
            { type: "tool-call", toolCallId: "call1", toolName: "bash", input: { script: "pwd" } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call1",
              toolName: "bash",
              output: { type: "json", value: { stdout: "/home/user" } },
            },
          ],
        },
      ];

      const result = transformModelMessages(messages, "openai");

      // Should still contain user, assistant, and tool messages after filtering
      expect(result.length).toBeGreaterThan(2);

      // Find the assistant message with text (reasoning should remain alongside text)
      const textMessage = result.find((msg) => {
        if (msg.role !== "assistant") return false;
        const content = msg.content;
        return Array.isArray(content) && content.some((c) => c.type === "text");
      });
      expect(textMessage).toBeDefined();
      if (textMessage) {
        const content = (textMessage as AssistantModelMessage).content;
        if (Array.isArray(content)) {
          expect(content.some((c) => c.type === "reasoning")).toBe(true);
          expect(content.some((c) => c.type === "text")).toBe(true);
        }
      }

      // Find the assistant message with tool-call
      const toolCallMessage = result.find((msg) => {
        if (msg.role !== "assistant") return false;
        const content = msg.content;
        return Array.isArray(content) && content.some((c) => c.type === "tool-call");
      });
      expect(toolCallMessage).toBeDefined();
    });

    it("should handle multiple reasoning parts for OpenAI", () => {
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: "Complex task" }],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "First, I'll consider..." },
            { type: "reasoning", text: "Then, I'll analyze..." },
            { type: "text", text: "Final answer" },
          ],
        },
      ];

      // Every reasoning part and the text stay (coalescing is the sanitize pass's job).
      expect(transformModelMessages(messages, "openai")).toEqual(messages);
    });
  });
});

describe("keepSendableParts", () => {
  const call = (id: string): ModelMessage => ({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: id, toolName: "bash", input: {} }],
  });
  const results = (...ids: string[]): ModelMessage => ({
    role: "tool",
    content: ids.map((id) => ({
      type: "tool-result" as const,
      toolCallId: id,
      toolName: "bash",
      output: { type: "text" as const, value: id },
    })),
  });

  // Anthropic needs each result in the message right after its call, and the AI SDK throws on
  // a call whose result comes later: a misplaced pair leaves whole (P-DQ3 A, by position).
  it("drops a call whose result sits in a later tool message, and that result", () => {
    const user: ModelMessage = { role: "user", content: [{ type: "text", text: "next" }] };
    expect(keepSendableParts([call("a"), user, call("b"), results("b", "a")], () => true)).toEqual([
      user,
      call("b"),
      results("b"),
    ]);
  });

  it("drops tool calls without results and orphaned tool results", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: "Run it" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call2",
            toolName: "bash",
            output: { type: "json", value: { stdout: "orphan" } },
          },
        ],
      },
    ];

    const result = keepSendableParts(messages, () => true);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
  });

  it("keeps tool results embedded in assistant messages when paired", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} },
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: { stdout: "inline" } },
          },
        ],
      },
    ];

    const result = keepSendableParts(messages, () => true);

    expect(result).toEqual(messages);
  });

  it("drops orphaned tool results embedded in assistant messages", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "No tool call" },
          {
            type: "tool-result",
            toolCallId: "call2",
            toolName: "bash",
            output: { type: "json", value: { stdout: "inline" } },
          },
        ],
      },
    ];

    const result = keepSendableParts(messages, () => true);

    expect(result).toEqual([
      {
        role: "assistant",
        content: [{ type: "text", text: "No tool call" }],
      },
    ]);
  });

  it("keeps tool calls and results when they match", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call1", toolName: "bash", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call1",
            toolName: "bash",
            output: { type: "json", value: { stdout: "ok" } },
          },
        ],
      },
    ];

    const result = keepSendableParts(messages, () => true);

    expect(result).toEqual(messages);
  });
});

describe("injectAgentTransition", () => {
  /**
   * The rows a request under `agentId` sends, with its own note (agentTransitionNote) after its
   * newest row, as messagePipeline puts it there.
   */
  const injectFor = (
    messages: MuxMessage[],
    agentId?: string,
    toolNames?: string[],
    planContent?: string,
    planFilePath?: string
  ) => {
    const text = agentTransitionNote(messages, agentId, toolNames, planContent, planFilePath);
    const rowId = messages.at(-1)?.id;
    return injectAgentTransition(
      messages,
      text === undefined || rowId === undefined || agentId === undefined
        ? undefined
        : { rowId, record: { agentId, text } }
    );
  };
  const row = (id: string, role: "user" | "assistant", metadata: MuxMessage["metadata"] = {}) => {
    const message: MuxMessage = { id, role, parts: [{ type: "text", text: id }], metadata };
    return message;
  };
  const ids = (messages: MuxMessage[]) =>
    messages.map((message) =>
      message.metadata?.synthetic === true && message.parts[0]?.type === "text"
        ? `note: ${message.parts[0].text}`
        : message.id
    );

  it("puts each recorded note back right after its row and after that row's [CONTINUE]", () => {
    const messages = addInterruptedSentinel([
      row("user-1", "user"),
      row("plan-reply", "assistant", { agentId: "plan" }),
      row("user-2", "user", { agentTransition: [{ agentId: "exec", text: "to exec" }] }),
      row("partial", "assistant", {
        agentId: "exec",
        partial: true,
        agentTransition: [
          { agentId: "plan", text: "to plan" },
          { agentId: "exec", text: "back to exec" },
        ],
      }),
    ]);

    expect(ids(injectFor(messages, "exec"))).toEqual([
      "user-1",
      "plan-reply",
      "user-2",
      "note: to exec",
      "partial",
      "note: [CONTINUE]",
      "note: to plan",
      "note: back to exec",
    ]);
  });

  it("puts each row sent after a row among its notes where it went out", () => {
    const messages = addInterruptedSentinel([
      row("user-1", "user"),
      row("plan-reply", "assistant", { agentId: "plan" }),
      row("partial", "assistant", {
        agentId: "plan",
        partial: true,
        agentTransition: [
          { agentId: "exec", text: "to exec" },
          { agentId: "plan", text: "back to plan" },
        ],
      }),
    ]);
    const block = (id: string, notes: number) => ({ message: row(id, "user"), notes });
    const after = new Map([
      // A count over the notes the row holds (chat.jsonl is untrusted) follows them all.
      ["partial", [block("first", 0), block("second", 1), block("third", 9)]],
    ]);

    expect(ids(injectAgentTransition(messages, undefined, after))).toEqual([
      "user-1",
      "plan-reply",
      "partial",
      "note: [CONTINUE]",
      "first",
      "note: to exec",
      "second",
      "note: back to plan",
      "third",
    ]);
  });

  it("puts a new note right after the newest row, and switches from the agent a note left", () => {
    // A turn under exec left no reply row; its note, recorded on its user row, switched to exec.
    const messages = [
      row("user-1", "user"),
      row("plan-reply", "assistant", { agentId: "plan" }),
      row("user-2", "user", { agentTransition: [{ agentId: "exec", text: "to exec" }] }),
      row("user-3", "user"),
    ];

    expect(ids(injectFor(messages, "plan"))).toEqual([
      "user-1",
      "plan-reply",
      "user-2",
      "note: to exec",
      "user-3",
      "note: [Agent switched from exec to plan. Follow plan agent instructions.]",
    ]);
    expect(injectFor(messages, "exec")).toEqual(injectAgentTransition(messages));
  });

  it("puts a switch turn's note right before the user row its send wrote, the user's text last", () => {
    // user-2's send switched to exec (recorded before it); a resume under plan followed exec's
    // partial reply (recorded after it); user-3's send switches back to exec.
    const messages = addInterruptedSentinel([
      row("user-1", "user"),
      row("plan-reply", "assistant", { agentId: "plan" }),
      row("user-2", "user", {
        agentTransition: [{ agentId: "exec", text: "to exec", before: true }],
      }),
      row("partial", "assistant", {
        agentId: "exec",
        partial: true,
        agentTransition: [{ agentId: "plan", text: "to plan" }],
      }),
      row("user-3", "user"),
    ]);

    expect(
      ids(
        injectAgentTransition(messages, {
          rowId: "user-3",
          record: { agentId: "exec", text: "back to exec", before: true },
        })
      )
    ).toEqual([
      "user-1",
      "plan-reply",
      "note: to exec",
      "user-2",
      "partial",
      "note: to plan",
      "note: back to exec",
      "user-3",
    ]);
  });

  it("sends no note before any reply or on an assistant-last request, and skips a corrupt record", () => {
    const beforeReply = [row("user-1", "user"), row("user-2", "user")];
    expect(injectFor(beforeReply, "exec")).toEqual(beforeReply);

    const corrupt = [
      row("user-1", "user"),
      row("plan-reply", "assistant", { agentId: "plan" }),
      row("user-2", "user", {
        agentTransition: [42, { agentId: "exec" }] as unknown as AgentTransitionRecord[],
      }),
      row("exec-reply", "assistant", {
        agentId: "exec",
        agentTransition: "sent note" as unknown as AgentTransitionRecord[],
      }),
    ];
    expect(injectFor(corrupt, "plan")).toEqual(corrupt);
  });

  it("should inject transition message when agent changes", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan a feature" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Here's the plan..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Now execute it" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, "exec");

    // Should have 4 messages: user, assistant, user, agent-transition
    expect(result.length).toBe(4);

    // The newest row is followed by the agent transition
    expect(result[3].role).toBe("user");
    expect(result[3].metadata?.synthetic).toBe(true);
    expect(result[3].parts[0]).toMatchObject({
      type: "text",
      text: "[Agent switched from plan to exec. Follow exec agent instructions.]",
    });

    // Original messages should be preserved
    expect(result[0]).toEqual(messages[0]);
    expect(result[1]).toEqual(messages[1]);
    expect(result[2]).toEqual(messages[2]);
  });

  it("injects the transition after the newest row, a trailing Token Budget warning included", () => {
    const messages: MuxMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Here's the plan..." }],
        metadata: { timestamp: 1000, agentId: "plan" },
      },
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Now execute it" }],
        metadata: { timestamp: 2000 },
      },
      {
        id: "warning-1",
        role: "user",
        parts: [{ type: "text", text: "Token budget warning" }],
        metadata: {
          timestamp: 3000,
          synthetic: true,
          uiVisible: true,
          muxMetadata: {
            type: "context-budget-warning",
            contextTokens: 80,
            maxTokens: 100,
            budgetTokens: 90,
          },
        },
      },
    ];

    const result = injectFor(messages, "exec");

    expect(result.map((message) => message.id)).toEqual([
      "assistant-1",
      "user-1",
      "warning-1",
      result[3].id,
    ]);
    expect(result[3].parts[0]).toMatchObject({
      text: "[Agent switched from plan to exec. Follow exec agent instructions.]",
    });
  });

  it("should not inject transition when agent is the same", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Planning..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Continue planning" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, "plan");

    // Should be unchanged
    expect(result.length).toBe(3);
    expect(result).toEqual(messages);
  });

  it("should not inject transition when no previous agent exists", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
        metadata: { timestamp: 1000 },
      },
    ];

    const result = injectFor(messages, "exec");

    // Should be unchanged (no assistant message to compare)
    expect(result.length).toBe(1);
    expect(result).toEqual(messages);
  });

  it("should not inject transition when no agent specified", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Hi" }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, undefined);

    // Should be unchanged
    expect(result.length).toBe(3);
    expect(result).toEqual(messages);
  });

  it("should handle conversation with no user messages", () => {
    const messages: MuxMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Hi" }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
    ];

    const result = injectFor(messages, "exec");

    // Should be unchanged (no user message to inject before)
    expect(result.length).toBe(1);
    expect(result).toEqual(messages);
  });

  it("should include tool names in transition message when provided", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan a feature" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Here's the plan..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Now execute it" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const toolNames = ["file_read", "bash", "file_edit_replace_string", "web_search"];
    const result = injectFor(messages, "exec", toolNames);

    // Should have 4 messages: user, assistant, user, agent-transition
    expect(result.length).toBe(4);

    // The newest row is followed by the agent transition with tool names
    expect(result[3].role).toBe("user");
    expect(result[3].metadata?.synthetic).toBe(true);
    expect(result[3].parts[0]).toMatchObject({
      type: "text",
      text: "[Agent switched from plan to exec. Follow exec agent instructions. Available tools: file_read, bash, file_edit_replace_string, web_search.]",
    });
  });

  it("should handle agent transition without tools parameter (backward compatibility)", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Planning..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Execute" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, "exec");

    // Should have 4 messages with transition, but no tool info
    expect(result.length).toBe(4);
    expect(result[3].parts[0]).toMatchObject({
      type: "text",
      text: "[Agent switched from plan to exec. Follow exec agent instructions.]",
    });
  });

  it("should handle agent transition with empty tool list", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Planning..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Execute" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, "exec", []);

    // Should have 4 messages with transition, but no tool info (empty array handled gracefully)
    expect(result.length).toBe(4);
    expect(result[3].parts[0]).toMatchObject({
      type: "text",
      text: "[Agent switched from plan to exec. Follow exec agent instructions.]",
    });
  });

  it("should include plan content when transitioning from plan to exec", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan a feature" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Here's the plan..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Now execute it" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const planContent = "# My Plan\n\n## Step 1\nDo something\n\n## Step 2\nDo more";
    const planFilePath = "~/.mux/plans/demo/ws-123.md";
    const result = injectFor(messages, "exec", undefined, planContent, planFilePath);

    expect(result.length).toBe(4);
    const transitionMessage = result[3];
    expect(transitionMessage.role).toBe("user");
    expect(transitionMessage.metadata?.synthetic).toBe(true);

    const textPart = transitionMessage.parts[0];
    expect(textPart.type).toBe("text");
    if (textPart.type === "text") {
      expect(textPart.text).toContain(
        "[Agent switched from plan to exec. Follow exec agent instructions.]"
      );
      expect(textPart.text).toContain(`Plan file path: ${planFilePath}`);
      expect(textPart.text).toContain("The following plan was developed in the plan agent");
      expect(textPart.text).toContain("<plan>");
      expect(textPart.text).toContain(planContent);
      expect(textPart.text).toContain("</plan>");
    }
  });

  it("should NOT include plan content when transitioning from exec to plan", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Done with feature" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Feature complete" }],
        metadata: { timestamp: 2000, agentId: "exec" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Let's plan the next one" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const planContent = "# Old Plan\n\nSome content";
    const result = injectFor(messages, "plan", undefined, planContent);

    expect(result.length).toBe(4);
    const transitionMessage = result[3];
    const textPart = transitionMessage.parts[0];
    if (textPart.type === "text") {
      expect(textPart.text).toBe(
        "[Agent switched from exec to plan. Follow plan agent instructions.]"
      );
      expect(textPart.text).not.toContain("<plan>");
    }
  });

  it("should NOT include plan content when no plan content provided", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Let's plan" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Planning..." }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Execute" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const result = injectFor(messages, "exec", undefined, undefined);

    expect(result.length).toBe(4);
    const transitionMessage = result[3];
    const textPart = transitionMessage.parts[0];
    if (textPart.type === "text") {
      expect(textPart.text).toBe(
        "[Agent switched from plan to exec. Follow exec agent instructions.]"
      );
      expect(textPart.text).not.toContain("<plan>");
    }
  });

  it("should include both tools and plan content in transition message", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Plan done" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Plan ready" }],
        metadata: { timestamp: 2000, agentId: "plan" },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Go" }],
        metadata: { timestamp: 3000 },
      },
    ];

    const toolNames = ["file_read", "bash"];
    const planContent = "# Plan\n\nDo stuff";
    const result = injectFor(messages, "exec", toolNames, planContent);

    expect(result.length).toBe(4);
    const textPart = result[3].parts[0];
    if (textPart.type === "text") {
      expect(textPart.text).toContain("Available tools: file_read, bash.]");
      expect(textPart.text).toContain("<plan>");
      expect(textPart.text).toContain(planContent);
    }
  });
});

describe("filterEmptyAssistantMessages", () => {
  it("should filter out assistant messages with only reasoning when preserveReasoningOnly=false", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Let me think about this..." }],
        metadata: { timestamp: 2000 },
      },
    ];

    const result = filterEmptyAssistantMessages(messages, false);

    // Reasoning-only message should be filtered out
    expect(result.length).toBe(1);
    expect(result[0].id).toBe("user-1");
  });

  it("should filter out assistant messages with empty parts array (placeholder messages)", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [], // Empty placeholder message
        metadata: { timestamp: 2000 },
      },
      {
        id: "assistant-2",
        role: "assistant",
        parts: [], // Another empty placeholder
        metadata: { timestamp: 3000 },
      },
    ];

    // Empty messages should be filtered out regardless of preserveReasoningOnly
    const result1 = filterEmptyAssistantMessages(messages, false);
    expect(result1.length).toBe(1);
    expect(result1[0].id).toBe("user-1");

    const result2 = filterEmptyAssistantMessages(messages, true);
    expect(result2.length).toBe(1);
    expect(result2[0].id).toBe("user-1");
  });

  it("should preserve assistant messages with only reasoning when preserveReasoningOnly=true", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Let me think about this..." }],
        metadata: { timestamp: 2000 },
      },
    ];

    const result = filterEmptyAssistantMessages(messages, true);

    // Reasoning-only message should be preserved when preserveReasoningOnly=true
    expect(result.length).toBe(2);
    expect(result[1].id).toBe("assistant-1");
    expect(result[1].parts).toEqual([{ type: "reasoning", text: "Let me think about this..." }]);
  });

  it("should preserve assistant messages with text content regardless of preserveReasoningOnly", () => {
    const messages: MuxMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "Thinking..." },
          { type: "text", text: "Here's my answer" },
        ],
        metadata: { timestamp: 2000 },
      },
    ];

    // With preserveReasoningOnly=false
    const result1 = filterEmptyAssistantMessages(messages, false);
    expect(result1.length).toBe(1);
    expect(result1[0].id).toBe("assistant-1");

    // With preserveReasoningOnly=true
    const result2 = filterEmptyAssistantMessages(messages, true);
    expect(result2.length).toBe(1);
    expect(result2[0].id).toBe("assistant-1");
  });

  it("keeps an assistant message of calls a Stop left running (input-available)", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Run a command" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            state: "input-available",
            toolCallId: "call-1",
            toolName: "bash",
            input: { script: "pwd" },
          },
        ],
        metadata: { timestamp: 2000, partial: true },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
        metadata: { timestamp: 3000 },
      },
    ];

    // The request answers each running call as interrupted (answerInterruptedToolCalls), so the
    // row has content to send.
    const result = filterEmptyAssistantMessages(messages, false);
    expect(result.map((m) => m.id)).toEqual(["user-1", "assistant-1", "user-2"]);
  });

  it("should preserve assistant messages with completed tool calls (output-available)", () => {
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Run a command" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            state: "output-available",
            toolCallId: "call-1",
            toolName: "bash",
            input: { script: "pwd" },
            output: { stdout: "/home/user" },
          },
        ],
        metadata: { timestamp: 2000 },
      },
    ];

    const result = filterEmptyAssistantMessages(messages, false);
    expect(result.map((m) => m.id)).toEqual(["user-1", "assistant-1"]);
  });
  it("should filter out assistant messages with only empty/whitespace text regardless of preserveReasoningOnly", () => {
    const emptyTexts = ["", "\n\n", "   "];

    for (const text of emptyTexts) {
      const messages: MuxMessage[] = [
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text }],
          metadata: { timestamp: 2000 },
        },
      ];

      // With preserveReasoningOnly=false
      const result1 = filterEmptyAssistantMessages(messages, false);
      expect(result1.length).toBe(0);

      // With preserveReasoningOnly=true
      const result2 = filterEmptyAssistantMessages(messages, true);
      expect(result2.length).toBe(0);
    }
  });

  it("should preserve messages interrupted during thinking phase when preserveReasoningOnly=true", () => {
    // Simulates an interrupted stream during Extended Thinking
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Solve this problem" }],
        metadata: { timestamp: 1000 },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Let me analyze this step by step..." }],
        metadata: { timestamp: 2000, partial: true },
      },
    ];

    // When thinking is disabled, filter out reasoning-only message
    const result1 = filterEmptyAssistantMessages(messages, false);
    expect(result1.length).toBe(1);
    expect(result1[0].id).toBe("user-1");

    // When thinking is enabled, preserve it for API compliance
    const result2 = filterEmptyAssistantMessages(messages, true);
    expect(result2.length).toBe(2);
    expect(result2[1].id).toBe("assistant-1");
    expect(result2[1].metadata?.partial).toBe(true);
  });

  it("keeps the agent switch notes of a row it drops, after the notes of the row before it", () => {
    // A resume under exec followed a plan Stop in thinking alone, so its note is recorded on the
    // partial row; a request with thinking off drops that row but still sends the note.
    const toPlan = { agentId: "plan", text: "[Agent switched from exec to plan.]" };
    const toExec = { agentId: "exec", text: "[Agent switched from plan to exec.]" };
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Start the job." }],
        metadata: { timestamp: 1000, agentTransition: [toPlan] },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Planning..." }],
        metadata: { timestamp: 2000, partial: true, agentId: "plan", agentTransition: [toExec] },
      },
    ];

    const result = filterEmptyAssistantMessages(messages, false);

    expect(result.map((message) => message.id)).toEqual(["user-1"]);
    expect(result[0].metadata?.agentTransition).toEqual([toPlan, toExec]);
    expect(injectAgentTransition(result).map((message) => message.id)).toEqual([
      "user-1",
      "agent-transition-user-1-0",
      "agent-transition-user-1-1",
    ]);
    // Request-only: the history row keeps its own record.
    expect(messages[0].metadata?.agentTransition).toEqual([toPlan]);
  });

  it("keeps the MCP Apps context blocks a row it drops records, counted after the moved notes", () => {
    // A resume after a Stop in thinking alone sent its block after the partial row; a request with
    // thinking off drops that row but still sends the block where it went out.
    const toPlan = { agentId: "plan", text: "[Agent switched from exec to plan.]" };
    const toExec = { agentId: "exec", text: "[Agent switched from plan to exec.]" };
    const messages: MuxMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Start the job." }],
        metadata: {
          timestamp: 1000,
          agentTransition: [toPlan],
          mcpAppContext: { before: "VIEW-1", after: [{ text: "VIEW-2", notes: 1 }] },
        },
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Planning..." }],
        metadata: {
          timestamp: 2000,
          partial: true,
          agentTransition: [toExec],
          mcpAppContext: {
            after: [
              { text: "VIEW-3", notes: 0 },
              { text: "VIEW-4", notes: 1 },
            ],
          },
        },
      },
    ];

    const result = filterEmptyAssistantMessages(messages, false);

    expect(result.map((message) => message.id)).toEqual(["user-1"]);
    expect(result[0].metadata?.agentTransition).toEqual([toPlan, toExec]);
    expect(result[0].metadata?.mcpAppContext).toEqual({
      before: "VIEW-1",
      after: [
        { text: "VIEW-2", notes: 1 },
        { text: "VIEW-3", notes: 1 },
        { text: "VIEW-4", notes: 2 },
      ],
    });
    // Request-only: the history row keeps its own record.
    expect(messages[0].metadata?.mcpAppContext).toEqual({
      before: "VIEW-1",
      after: [{ text: "VIEW-2", notes: 1 }],
    });
  });
});

describe("injectPostCompactionAttachments", () => {
  it("inserts before the request after a compaction summary and enforces a size budget", () => {
    const messages: MuxMessage[] = [
      {
        id: "compaction-summary",
        role: "assistant",
        parts: [{ type: "text", text: "Compacted summary" }],
        metadata: {
          timestamp: 1000,
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 1,
        },
      },
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
        metadata: { timestamp: 1100 },
      },
    ];

    const attachments = [
      {
        type: "edited_files_reference" as const,
        files: [
          {
            path: "src/huge.ts",
            diff: "x".repeat(MAX_POST_COMPACTION_INJECTION_CHARS + 10_000),
            truncated: false,
          },
        ],
      },
    ];

    const result = injectPostCompactionAttachments(messages, attachments);

    expect(result).toHaveLength(3);
    expect(result[0].id).toBe("compaction-summary");
    expect(result[2].id).toBe("user-1");

    const injected = result[1];
    expect(injected.role).toBe("user");
    expect(injected.metadata?.synthetic).toBe(true);

    const text = (injected.parts[0] as { type: "text"; text: string }).text;
    expect(text.length).toBeLessThanOrEqual(MAX_POST_COMPACTION_INJECTION_CHARS);
    expect(text).toContain("post-compaction context truncated");
  });

  it("goes before the newest user message, past Token Budget warnings, or last without one", () => {
    const row = (id: string, role: "user" | "assistant", extra = {}): MuxMessage => ({
      id,
      role,
      parts: [{ type: "text", text: id }],
      metadata: { timestamp: 1000, ...extra },
    });
    const warning = row("warning", "user", { muxMetadata: { type: "context-budget-warning" } });
    const attachments = [
      {
        type: "plan_file_reference" as const,
        planFilePath: "PLAN.md",
        planContent: "Plan",
      },
    ];
    const ids = (messages: MuxMessage[]) =>
      injectPostCompactionAttachments(messages, attachments).map((message) =>
        message.metadata?.synthetic === true ? "attachments" : message.id
      );

    // Request-only and re-injected every few turns: the rows before the current request stay.
    expect(
      ids([row("user-1", "user"), row("assistant-1", "assistant"), row("user-2", "user"), warning])
    ).toEqual(["user-1", "assistant-1", "attachments", "user-2", "warning"]);
    expect(ids([row("assistant-1", "assistant")])).toEqual(["assistant-1", "attachments"]);
  });

  it("inserts before the newest request when multiple summaries exist", () => {
    const messages: MuxMessage[] = [
      {
        id: "summary-1",
        role: "assistant",
        parts: [{ type: "text", text: "Older summary" }],
        metadata: {
          timestamp: 1000,
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 1,
        },
      },
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Between summaries" }],
        metadata: { timestamp: 1100 },
      },
      {
        id: "summary-2",
        role: "assistant",
        parts: [{ type: "text", text: "Latest summary" }],
        metadata: {
          timestamp: 2000,
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 2,
        },
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
        metadata: { timestamp: 2100 },
      },
    ];

    const attachments = [
      {
        type: "plan_file_reference" as const,
        planFilePath: "PLAN.md",
        planContent: "Latest plan",
      },
    ];

    const result = injectPostCompactionAttachments(messages, attachments);

    expect(result).toHaveLength(5);
    expect(result[0].id).toBe("summary-1");
    expect(result[1].id).toBe("user-1");
    expect(result[2].id).toBe("summary-2");

    const injected = result[3];
    expect(injected.metadata?.synthetic).toBe(true);
    const text = (injected.parts[0] as { type: "text"; text: string }).text;
    expect(text).toContain("<system-update>");

    expect(result[4].id).toBe("user-2");
  });
});
