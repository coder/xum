import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import * as path from "node:path";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import assert from "@/common/utils/assert";
import { sliceMessagesForProviderFromLatestContextBoundary } from "@/common/utils/messages/compactionBoundary";
import { SESSION_HISTORY_MAX_LINE_BYTES } from "@/common/constants/contextBudget";
import { Ok } from "@/common/types/result";
import { createAgentSessionHarness } from "./agentSession.testHarness";
import { CompactionHandler } from "./compactionHandler";
import { prepareMessagesForProvider, requireProviderRows } from "./messagePipeline";
import { createTestHistoryService } from "./testHistoryService";

describe("continuous compaction provider replay", () => {
  let store: Awaited<ReturnType<typeof createTestHistoryService>>;
  const workspaceId = "continuous-wire-tests";

  beforeEach(async () => {
    store = await createTestHistoryService();
  });
  afterEach(async () => {
    mock.restore();
    await store.cleanup();
  });

  it("preserves previously pending attachments when a newer fold is abandoned or crashes", async () => {
    const sessionDir = path.join(store.tempDir, "pending");
    await mkdir(sessionDir, { recursive: true });
    const diffs = [{ path: "/tmp/prior.ts", diff: "prior change", truncated: false }];
    await writeFile(
      path.join(sessionDir, "post-compaction.json"),
      JSON.stringify({
        version: 1,
        createdAt: 1,
        diffs,
        loadedSkills: [],
        readFiles: [],
      })
    );
    const makeHandler = () =>
      new CompactionHandler({
        workspaceId,
        historyService: store.historyService,
        sessionDir,
        emitter: new EventEmitter(),
      });
    const handler = makeHandler();
    expect((await handler.peekPendingState())?.diffs).toEqual(diffs);
    const preparation = handler.beginPreparation(() => true);
    expect(
      await handler.persistContinuousCompaction({
        preparation,
        attachmentMessages: [],
        publication: {
          generation: await store.historyService
            .getContinuousCompactionJournal(workspaceId)
            .captureGeneration(),
        },
        messages: [],
        tail: [],
        text: "Unpublished summary",
        model: "anthropic:test",
        systemMessageTokens: 0,
        attachmentTokens: 0,
        shouldPersist: () => false,
      })
    ).toBe(false);
    expect((await handler.peekPendingState())?.diffs).toEqual(diffs);
    expect((await makeHandler().peekPendingState())?.diffs).toEqual(diffs);
  });

  it("retains committed pending state when a completion observer throws", async () => {
    const sessionDir = path.join(store.tempDir, "pending");
    const source = createMuxMessage("edited", "assistant", "Fixed the bug");
    source.parts.push({
      type: "dynamic-tool",
      toolCallId: "edit",
      toolName: "file_edit_replace_string",
      state: "output-available",
      input: { path: "/tmp/fix.ts" },
      output: { success: true, diff: "@@ -1 +1 @@\n-old\n+new\n" },
    });
    expect((await store.historyService.appendToHistory(workspaceId, source)).success).toBe(true);
    const handler = new CompactionHandler({
      workspaceId,
      historyService: store.historyService,
      sessionDir,
      emitter: new EventEmitter(),
      onCompactionComplete: () => {
        throw new Error("observer failed");
      },
    });
    const publication = {
      generation: await store.historyService
        .getContinuousCompactionJournal(workspaceId)
        .captureGeneration(),
    };
    const preparation = handler.beginPreparation(() => true);
    expect(
      await handler
        .persistContinuousCompaction({
          preparation,
          attachmentMessages: [source],
          publication,
          shouldPersist: () => true,
          messages: [source],
          tail: [],
          text: "Fix completed",
          model: "anthropic:test",
          systemMessageTokens: 0,
          attachmentTokens: 0,
        })
        .catch((error: unknown) => error)
    ).toEqual(new Error("observer failed"));
    const restarted = new CompactionHandler({
      workspaceId,
      historyService: store.historyService,
      sessionDir,
      emitter: new EventEmitter(),
    });
    expect((await restarted.peekPendingState())?.diffs).toMatchObject([
      { path: "/tmp/fix.ts", diff: "@@ -1 +1 @@\n-old\n+new\n" },
    ]);
    const rows = await store.historyService.getHistoryFromLatestBoundary(workspaceId);
    assert(rows.success, "Expected committed boundary");
    expect(rows.data).toHaveLength(1);
    expect(rows.data[0].metadata?.compactionBoundary).toBe(true);
  });

  it("builds visible tail copies whose thinking Anthropic requests leave out", async () => {
    // Preserved thinking: the rolling summary replaces the rows the tail's thinking
    // was bound to, so the copies must not replay it. They keep the text for the UI.
    const handler = new CompactionHandler({
      workspaceId,
      historyService: store.historyService,
      sessionDir: path.join(store.tempDir, "pending"),
      emitter: new EventEmitter(),
    });
    const prompt = createMuxMessage("recent-user", "user", "Verify the fix");
    const answer = createMuxMessage("recent-answer", "assistant", "", {
      stepStartPartIndices: [0, 2],
    });
    answer.parts = [
      { type: "reasoning", text: "plan", providerOptions: { anthropic: { signature: "s1" } } },
      {
        type: "dynamic-tool",
        toolCallId: "check",
        toolName: "bash",
        state: "output-available",
        input: { script: "bun test", timeout_secs: 10 },
        output: { success: true, output: "Tests passed" },
      },
      { type: "reasoning", text: "", providerOptions: { anthropic: { redactedData: "r1" } } },
      { type: "reasoning", text: "legacy", signature: "legacy" },
      {
        type: "reasoning",
        text: "gemini thought",
        providerOptions: { google: { thoughtSignature: "g" } },
      },
      { type: "text", text: "Done" },
    ];
    const { boundary, copies } = handler.buildContinuousCompactionRows({
      messages: [],
      text: "Summary",
      model: "anthropic:test-model",
      tail: [prompt, answer],
      systemMessageTokens: 0,
      attachmentTokens: 0,
    });
    const answerCopy = copies[1];
    expect(answerCopy.metadata?.uiVisible).toBe(true);
    expect(answerCopy.parts.map((part) => part.type)).toEqual(
      answer.parts.map((part) => part.type)
    );
    expect(answerCopy.metadata?.stepStartPartIndices).toEqual([0, 2]);
    expect(answerCopy.parts[0]).toEqual({ type: "reasoning", text: "plan" });
    expect(answerCopy.parts[4]).toEqual({ type: "reasoning", text: "gemini thought" });
    for (const part of answerCopy.parts) {
      if (part.type !== "reasoning") continue;
      expect(part.signature).toBeUndefined();
      expect(part.providerOptions?.anthropic).toBeUndefined();
    }

    const toAnthropic = (rows: MuxMessage[]) =>
      prepareMessagesForProvider({
        messagesWithSentinel: requireProviderRows(
          rows.map((row, index) => ({
            ...row,
            metadata: { ...row.metadata, historySequence: index },
          })),
          "test"
        ),
        effectiveAgentId: "exec",
        toolNamesForSentinel: [],
        providerForMessages: "anthropic",
        effectiveThinkingLevel: "high",
        modelString: "anthropic:test-model",
        workspaceId,
      });
    // Replayable Anthropic thinking = a reasoning part with a signature or redacted data.
    // Unsigned "..." placeholders for tool-use turns are not sent by the SDK.
    const replayedThinking = (wire: Awaited<ReturnType<typeof toAnthropic>>) =>
      wire.flatMap((message) =>
        message.role === "assistant" && typeof message.content !== "string"
          ? message.content.filter(
              (part) =>
                part.type === "reasoning" &&
                (part.providerOptions?.anthropic != null || part.text !== "...")
            )
          : []
      );
    // Control: the original rows replay their signed and redacted blocks.
    expect(replayedThinking(await toAnthropic([prompt, answer])).length).toBeGreaterThan(0);
    const wire = await toAnthropic([boundary, ...copies]);
    expect(replayedThinking(wire)).toEqual([]);
    const assistantParts = wire.flatMap((message) =>
      message.role === "assistant" && typeof message.content !== "string" ? message.content : []
    );
    expect(assistantParts.some((part) => part.type === "tool-call")).toBe(true);
  });

  it("builds tail copies whose Gemini requests replay no thought signatures", async () => {
    // Gemini 4 Hydrogen binds each thought signature to the prefix it followed. The summary
    // replaced that prefix, so a replayed signature would fail the request (HTTP 400).
    const handler = new CompactionHandler({
      workspaceId,
      historyService: store.historyService,
      sessionDir: path.join(store.tempDir, "pending"),
      emitter: new EventEmitter(),
    });
    const prompt = createMuxMessage("recent-user", "user", "Verify the fix");
    const answer = createMuxMessage("recent-answer", "assistant", "", {
      stepStartPartIndices: [0],
    });
    answer.parts = [
      {
        type: "reasoning",
        text: "plan",
        providerOptions: { google: { thoughtSignature: "sig-thought" } },
      },
      {
        type: "dynamic-tool",
        toolCallId: "check",
        toolName: "bash",
        state: "output-available",
        input: { script: "bun test", timeout_secs: 10 },
        output: { success: true, output: "Tests passed" },
        providerOptions: { google: { thoughtSignature: "sig-call" } },
      },
      { type: "text", text: "Done" },
    ];
    const { boundary, copies } = handler.buildContinuousCompactionRows({
      messages: [],
      text: "Summary",
      model: "google:gemini-4-hydrogen",
      tail: [prompt, answer],
      systemMessageTokens: 0,
      attachmentTokens: 0,
    });
    const toGemini = async (rows: MuxMessage[]) =>
      JSON.stringify(
        await prepareMessagesForProvider({
          messagesWithSentinel: requireProviderRows(
            rows.map((row, index) => ({
              ...row,
              metadata: { ...row.metadata, historySequence: index },
            })),
            "test"
          ),
          effectiveAgentId: "exec",
          toolNamesForSentinel: [],
          providerForMessages: "google",
          effectiveThinkingLevel: "high",
          modelString: "google:gemini-4-hydrogen",
          workspaceId,
          toolCallReplayNamespace: "google",
        })
      );
    // Control: the original rows replay both signatures.
    const original = await toGemini([prompt, answer]);
    expect(original).toContain("sig-thought");
    expect(original).toContain("sig-call");
    const compacted = await toGemini([boundary, ...copies]);
    expect(compacted).not.toContain("sig-");
    expect(compacted).toContain('"toolCallId":"check"');
    expect(compacted).toContain("Tests passed");
  });

  for (const provider of ["anthropic", "openai"]) {
    it(`replays the durable summary, prompt, and sliced tool pairs through the ${provider} pipeline`, async () => {
      const old = createMuxMessage(
        "old-user",
        "user",
        "Old investigation no longer needed verbatim"
      );
      const prompt = createMuxMessage("recent-user", "user", "Verify the fix");
      const answer = createMuxMessage("recent-answer", "assistant", "", {
        stepStartPartIndices: [0, 1, 2],
        usage: { inputTokens: 60_000, outputTokens: 500, totalTokens: 60_500 },
      });
      answer.parts = [
        { type: "text", text: "Earlier work replaced by the summary" },
        {
          type: "dynamic-tool",
          toolCallId: "first-check",
          toolName: "bash",
          state: "output-available",
          input: { script: "bun test", timeout_secs: 10 },
          output: { success: true, output: "Tests passed" },
        },
        {
          type: "dynamic-tool",
          toolCallId: "second-check",
          toolName: "bash",
          state: "output-available",
          input: { script: "git diff --check", timeout_secs: 10 },
          output: { success: true, output: "No whitespace errors" },
        },
      ];
      for (const message of [old, prompt, answer]) {
        expect((await store.historyService.appendToHistory(workspaceId, message)).success).toBe(
          true
        );
      }
      const before = await store.historyService.getHistoryFromLatestBoundary(workspaceId);
      assert(before.success, "Expected readable seeded history");
      const emitter = new EventEmitter();
      const emitted: MuxMessage[] = [];
      emitter.on("chat-event", (event: { workspaceId: string; message: MuxMessage }) => {
        expect(event.workspaceId).toBe(workspaceId);
        emitted.push(event.message);
      });
      const handler = new CompactionHandler({
        workspaceId,
        historyService: store.historyService,
        sessionDir: path.join(store.tempDir, "pending"),
        emitter,
      });
      const preparation = handler.beginPreparation(() => true);
      const publication = {
        generation: await store.historyService
          .getContinuousCompactionJournal(workspaceId)
          .captureGeneration(),
      };
      const tail = [
        prompt,
        {
          ...answer,
          parts: answer.parts.slice(1),
          metadata: { ...answer.metadata, stepStartPartIndices: [0, 1] },
        },
      ];
      expect(
        await handler.persistContinuousCompaction({
          preparation,
          publication,
          attachmentMessages: before.data,
          shouldPersist: () => true,
          messages: before.data,
          text: "The bug is fixed; verification is in progress.",
          model: `${provider}:test-model`,
          tail,
          systemMessageTokens: 200,
          attachmentTokens: 50,
        })
      ).toBe(true);
      const after = await store.historyService.getHistoryFromLatestBoundary(workspaceId);
      assert(after.success, "Expected durable boundary and tail");
      expect(after.data).toHaveLength(3);
      expect(emitted.map((row) => row.id)).toEqual(after.data.map((row) => row.id));
      expect(after.data.slice(1).every((row) => row.metadata?.uiVisible === true)).toBe(true);
      expect(after.data[2].metadata?.usage).toBeUndefined();
      expect(after.data[2].metadata?.contextUsage).toBeUndefined();
      const wire = await prepareMessagesForProvider({
        messagesWithSentinel: requireProviderRows(
          sliceMessagesForProviderFromLatestContextBoundary(after.data),
          "test"
        ),
        effectiveAgentId: "exec",
        toolNamesForSentinel: [],
        providerForMessages: provider,
        effectiveThinkingLevel: "off",
        modelString: `${provider}:test-model`,
        workspaceId,
      });
      const text = wire.flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      );
      expect(text).toContain("The bug is fixed; verification is in progress.");
      expect(text).toContain("Verify the fix");
      expect(text).not.toContain("Old investigation no longer needed verbatim");
      expect(text).not.toContain("Earlier work replaced by the summary");
      const calls = wire.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "tool-call")
          : []
      );
      const results = wire.flatMap((message) =>
        message.role === "tool" ? message.content.filter((part) => part.type === "tool-result") : []
      );
      expect(calls.map((part) => part.toolCallId)).toEqual(["first-check", "second-check"]);
      expect(results.map((part) => part.toolCallId)).toEqual(calls.map((part) => part.toolCallId));
      expect(calls.map((part) => part.input)).toEqual(
        answer.parts.slice(1).map((part) => (part.type === "dynamic-tool" ? part.input : undefined))
      );
      expect(results.map((part) => part.output)).toEqual([
        { type: "json", value: { success: true, output: "Tests passed" } },
        { type: "json", value: { success: true, output: "No whitespace errors" } },
      ]);
    });
  }

  // #4551: a runaway summary must not push the boundary past the history line limit, where
  // startup recovery (which reads the epoch when tail copies trail the boundary) cannot find it.
  it("bounds a runaway summary so a pending follow-up survives restart behind tail copies", async () => {
    const olderBoundary = createMuxMessage("older-boundary", "assistant", "Older summary", {
      compacted: "user",
      compactionBoundary: true,
      compactionEpoch: 1,
    });
    const prompt = createMuxMessage("recent-user", "user", "Keep going");
    const answer = createMuxMessage("recent-answer", "assistant", "Working on it");
    for (const message of [olderBoundary, prompt, answer]) {
      expect((await store.historyService.appendToHistory(workspaceId, message)).success).toBe(true);
    }
    const before = await store.historyService.getHistoryFromLatestBoundary(workspaceId);
    assert(before.success, "Expected readable seeded history");
    const handler = new CompactionHandler({
      workspaceId,
      historyService: store.historyService,
      sessionDir: path.join(store.tempDir, "pending"),
      emitter: new EventEmitter(),
    });
    const followUp = { text: "follow up after restart", model: "openai:gpt-4o", agentId: "exec" };
    expect(
      await handler.persistContinuousCompaction({
        preparation: handler.beginPreparation(() => true),
        publication: {
          generation: await store.historyService
            .getContinuousCompactionJournal(workspaceId)
            .captureGeneration(),
        },
        attachmentMessages: before.data,
        shouldPersist: () => true,
        messages: before.data,
        text: "s".repeat(SESSION_HISTORY_MAX_LINE_BYTES + 64 * 1024),
        model: "anthropic:test-model",
        tail: [prompt, answer],
        systemMessageTokens: 0,
        attachmentTokens: 0,
        pendingFollowUp: followUp,
      })
    ).toBe(true);

    const { session } = await createAgentSessionHarness({
      workspaceId,
      config: store.config,
      historyService: store.historyService,
    });
    try {
      const dispatched: string[] = [];
      spyOn(session, "sendMessage").mockImplementation((message: string) => {
        dispatched.push(message);
        return Promise.resolve(Ok(undefined));
      });
      await session.runStartupRecovery();
      expect(dispatched).toEqual([followUp.text]);
    } finally {
      await session.dispose();
    }
  });
});
