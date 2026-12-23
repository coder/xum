import { z } from "zod";
import { assemblePromptPayload } from "./turnContextAssembler";
import type { ActiveTurnThinkingOverride } from "./thinkingOverride";
import { prepareMessagesForProvider } from "./messagePipeline";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as ai from "ai";
import * as atomicWrite from "@/node/utils/writeFileAtomic";
import * as journalFs from "node:fs/promises";
import * as fileLock from "@/node/utils/concurrency/fileLock";
import * as path from "node:path";
import { HistoryService } from "./historyService";
import { historyWriteLockPath, removeSessionDirUnderMemoryLocks } from "./workspaceRemoval";
import { createAnthropic } from "@ai-sdk/anthropic";
import { readFile, writeFile } from "node:fs/promises";
import assert from "@/common/utils/assert";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import {
  ContinuousCompactionJournalSchema,
  type ContinuousCompactionJournal,
} from "@/common/orpc/schemas/continuousCompaction";
import { countToolReferences } from "@/common/utils/tools/toolCatalog";
import type { StreamManager, TurnEngineEvent, TurnExecutionOptions } from "./streamManager";
import { createStreamManagerForTests, fakeStreamText } from "./streamManager.testHarness";
import { prepareStepForTests, type PreparedStepForTests } from "./streamManager.suite.testHarness";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { createTestHistoryService } from "./testHistoryService";
import {
  exactJson,
  stripMessageCacheControl,
  rebuildContinuousPrefix,
  type ContinuousPrefixSwap,
} from "./continuousCompactionJournal";

const workspaceId = "swap-tests";
const model = createAnthropic({ apiKey: "test" })("claude-sonnet-4-5");
const cache = { anthropic: { cacheControl: { type: "ephemeral" } } };
const originalMessages: ai.ModelMessage[] = [
  { role: "system", content: "system", providerOptions: cache },
  { role: "user", content: "old prompt" },
  { role: "assistant", content: [{ type: "text", text: "old output" }] },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "keep",
        toolName: "bash",
        input: {},
        providerOptions: cache,
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "keep",
        toolName: "bash",
        output: { type: "text", value: "kept output" },
        providerOptions: cache,
      },
    ],
  },
];

function journalFixture(): ContinuousCompactionJournal {
  const boundary = createMuxMessage("summary", "assistant", "summary", {
    compactionBoundary: true,
    compactionEpoch: 1,
    compacted: "user",
    muxMetadata: { type: "compaction-summary", strategy: "continuous" },
  });
  return {
    version: 1,
    boundary,
    staticCopies: [],
    liveTailCopySpec: {
      sourceMessageId: "live",
      sourceHistorySequence: 1,
      copyId: "copy",
      partIndex: 1,
      metadataTemplate: { synthetic: true, rlmPreservedTailCopy: true },
    },
    postCompactionAttachments: [],
    prefixSourceRows: [boundary, createMuxMessage("user-copy", "user", "current prompt")],
    systemPrefix: [{ role: "system", content: "system", providerOptions: cache }],
    cacheEnabled: true,
    preparation: {
      modelString: "anthropic:claude-sonnet-4-5",
      providerForMessages: "anthropic",
      effectiveThinkingLevel: "off",
      effectiveAgentId: "exec",
      toolNamesForSentinel: [],
    },
    providerFamily: "anthropic",
    parentModel: "anthropic:claude-sonnet-4-5",
    summaryModel: "anthropic:claude-sonnet-4-5",
    headFingerprint: "head",
    sourceFingerprint: "source",
    headEnd: { id: "head", sequence: 0 },
    epoch: 0,
    streamMessageId: "live",
    streamHistorySequence: 1,
    stepNumber: 0,
    firstTailToolCallId: "keep",
  };
}

type StreamTextOptions = Parameters<typeof ai.streamText>[0];

/** Provider stream that stays open until the turn is aborted. */
async function* hangUntilAborted(signal: AbortSignal | undefined) {
  await new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
  yield* [];
}

async function* answer() {
  await Promise.resolve();
  yield { type: "text-delta", text: "answer" };
  yield { type: "finish", finishReason: "stop" };
}

describe("continuous prefix prepareStep and journal", () => {
  let history: Awaited<ReturnType<typeof createTestHistoryService>>;
  beforeEach(async () => {
    history = await createTestHistoryService();
    await history.historyService.appendToHistory(
      workspaceId,
      createMuxMessage("live", "assistant", "placeholder")
    );
  });
  // Streams started by a test; stopped before the session dir is removed.
  let liveTurns: Array<{ stop: () => Promise<unknown>; completion: Promise<unknown> }> = [];
  afterEach(async () => {
    await Promise.all(liveTurns.map((turn) => turn.stop()));
    await Promise.all(liveTurns.map((turn) => turn.completion));
    liveTurns = [];
    mock.restore();
    await history.cleanup();
  });

  async function setup() {
    const journal = journalFixture();
    const prefix = await rebuildContinuousPrefix(journal, workspaceId);
    const swap: ContinuousPrefixSwap = { journal, prefix, firstTailToolCallId: "keep" };
    const store = history.historyService.getContinuousCompactionJournal(workspaceId);
    return { store, swap };
  }

  type Attempt = (
    options: StreamTextOptions,
    manager: StreamManager
  ) => AsyncGenerator<unknown, void, unknown>;

  /**
   * Starts the live turn the journal names (message "live" on the parent model)
   * through startStream. Each provider attempt gets the streamText options the
   * engine built; the default attempt stays open so the test can play its steps.
   */
  async function startLiveTurn(
    input: {
      requestOptions?: Partial<TurnExecutionOptions>;
      attempts?: Attempt[];
      eventSink?: (event: TurnEngineEvent, manager: StreamManager) => void;
    } = {}
  ) {
    const calls: StreamTextOptions[] = [];
    const attempts = input.attempts ? [...input.attempts] : undefined;
    const controller = new AbortController();
    let latestMessages: ai.ModelMessage[] | undefined;
    const manager: StreamManager = createStreamManagerForTests(history.historyService, {
      eventSink: (event) => input.eventSink?.(event, manager),
      streamText: fakeStreamText((options) => {
        calls.push(options);
        const attempt: Attempt | undefined = attempts
          ? attempts.shift()
          : () => hangUntilAborted(options.abortSignal);
        assert(attempt, `Unexpected provider attempt ${calls.length}`);
        return {
          fullStream: attempt(options, manager),
          usage: Promise.resolve(undefined),
          totalUsage: Promise.resolve(undefined),
          providerMetadata: Promise.resolve(undefined),
          steps: Promise.resolve([]),
        };
      }),
    });
    const started = await manager.startStream({
      workspaceId,
      messageId: "live",
      model,
      modelString: "anthropic:claude-sonnet-4-5",
      providerForMessages: "anthropic",
      messages: originalMessages,
      historySequence: 1,
      system: "system",
      runtime: createRuntime({ type: "local", srcBaseDir: "/tmp" }),
      providedRuntimeTempDir: "",
      abortSignal: controller.signal,
      // The transcript each prepared step sends (the engine's latest step messages).
      onStepMessages: (messages) => {
        latestMessages = messages;
      },
      ...input.requestOptions,
    });
    assert(started.success, "Expected the live turn to start");
    const completion = started.data.completion;
    // The session settles an aborted turn through stopStream (a bare abort
    // signal only halts the provider request).
    const stop = () => manager.stopStream(workspaceId, { abortReason: "system" });
    liveTurns.push({ stop, completion });
    const first = calls[0];
    assert(first, "Expected startStream to build the provider request");
    return {
      manager,
      controller,
      stop,
      calls,
      completion,
      latestMessages: () => latestMessages,
      swapState: () => manager.getPrefixSwapState(workspaceId),
      run: (messages: ai.ModelMessage[] = originalMessages, stepNumber?: number) =>
        prepareStepForTests(first, messages, stepNumber),
    };
  }

  /** setup() plus a live turn whose swap was activated through setPrefixSwap. */
  async function setupLiveSwap(requestOptions?: Partial<TurnExecutionOptions>) {
    const fixture = await setup();
    const turn = await startLiveTurn({ requestOptions });
    expect(turn.manager.setPrefixSwap(workspaceId, fixture.swap)).toBe(true);
    expect(turn.swapState()).toBe("pending");
    return { ...fixture, ...turn };
  }

  it("cannot overwrite or clear a foreign journal revision in the same generation", async () => {
    const { store, swap } = await setup();
    const original = await store.write(swap.journal, swap.prefix, () => true);
    assert(original, "Expected original journal");
    const foreign = new HistoryService(history.config).getContinuousCompactionJournal(workspaceId);
    expect(await foreign.write(swap.journal, swap.prefix, () => true)).toBeNull();
    const successor = await foreign.recordFallbackPrefix(
      original,
      { modelString: "anthropic:fallback", prefix: swap.prefix },
      () => true
    );
    assert(successor, "Expected fallback revision");
    await store.clear(original);
    await store.clear(undefined);
    expect(
      await store.recordFallbackPrefix(
        original,
        { modelString: "anthropic:stale", prefix: swap.prefix },
        () => true
      )
    ).toBeNull();
    const receipt = mock();
    const folded = await history.historyService.persistBoundaryWithTailCopies(
      workspaceId,
      structuredClone(original.boundary),
      [],
      false,
      () => true,
      {
        publication: { generation: original.publicationGeneration, journal: original },
        onCommitted: receipt,
      }
    );
    expect(folded.success).toBe(false);
    expect(receipt).not.toHaveBeenCalled();
    expect(await foreign.read()).toEqual(successor);
    const rows = await history.historyService.getLastMessages(workspaceId, 10);
    assert(rows.success, "Expected history");
    expect(rows.data.map((row) => row.id)).toEqual(["live"]);
    await foreign.clear(successor);
    expect(await store.read()).toBeNull();
  });

  it("captures durable generations across instances without activating destructive resets", async () => {
    const { store, swap } = await setup();
    const foreign = new HistoryService(history.config).getContinuousCompactionJournal(workspaceId);
    const original = await store.write(swap.journal, swap.prefix, () => true);
    assert(original, "Expected legacy journal");
    await foreign.advanceGeneration();
    expect(await store.write(swap.journal, swap.prefix, () => true)).toBeNull();
    expect(
      await store.recordFallbackPrefix(
        original,
        { modelString: "anthropic:stale", prefix: swap.prefix },
        () => true
      )
    ).toBeNull();
    expect(await store.read()).toBeNull();
    const generation = await store.captureGeneration();
    expect(generation).toBeDefined();
    const candidate = { ...swap.journal, publicationGeneration: generation };
    const fresh = await store.write(candidate, swap.prefix, () => true);
    expect(await foreign.read()).toEqual(fresh);
    const failure = spyOn(foreign, "advanceGenerationUnderHistoryLock").mockRejectedValueOnce(
      new Error("generation unavailable")
    );
    expect(await foreign.advanceGeneration().catch((error: unknown) => error)).toEqual(
      new Error("generation unavailable")
    );
    failure.mockRestore();
    expect(await store.captureGeneration()).toBe(generation);
    expect(await store.read()).toEqual(fresh);
  });

  it.each(["initial", "fallback"] as const)(
    "reset fences a queued %s publication even when its caller predicate stays true",
    async (kind) => {
      const { store, swap } = await setup();
      const original =
        kind === "fallback" ? await store.write(swap.journal, swap.prefix, () => true) : null;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const capture = store.captureGenerationUnderHistoryLock.bind(store);
      spyOn(store, "captureGenerationUnderHistoryLock").mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return capture();
      });
      const blocking = store.captureGeneration();
      const receipt = mock();
      const writing = original
        ? store.recordFallbackPrefix(
            original,
            { modelString: "anthropic:next", prefix: swap.prefix },
            () => true,
            receipt
          )
        : store.write(swap.journal, swap.prefix, () => true, receipt);
      let resetting: Promise<void> | undefined;
      try {
        await entered.promise;
        resetting = store.clearForReset();
        release.resolve();
        await blocking;
        expect(await writing).toBeNull();
        await resetting;
        expect(receipt).not.toHaveBeenCalled();
        expect(await store.read()).toBeNull();
      } finally {
        release.resolve();
        await Promise.all([blocking, writing, resetting]);
      }
    }
  );

  it.each(["initial", "fallback"] as const)(
    "reset fences an in-flight %s publication through its final rename",
    async (kind) => {
      const { store, swap } = await setup();
      const original =
        kind === "fallback" ? await store.write(swap.journal, swap.prefix, () => true) : null;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const atomic = atomicWrite.default;
      spyOn(atomicWrite, "default").mockImplementationOnce(
        Object.assign(
          async (filename: string, data: string | Buffer) => {
            await atomic(filename, data);
            entered.resolve();
            await release.promise;
          },
          { sync: atomic.sync }
        )
      );
      const receipt = mock();
      const writing = original
        ? store.recordFallbackPrefix(
            original,
            { modelString: "anthropic:next", prefix: swap.prefix },
            () => true,
            receipt
          )
        : store.write(swap.journal, swap.prefix, () => true, receipt);
      let resetting: Promise<void> | undefined;
      try {
        await entered.promise;
        resetting = store.clearForReset();
        release.resolve();
        expect(await writing).toBeNull();
        await resetting;
        expect(receipt).not.toHaveBeenCalled();
        expect(await store.read()).toBeNull();
      } finally {
        release.resolve();
        await Promise.all([writing, resetting]);
      }
    }
  );

  it("publishes a receipt before cleanup and preserves success when cleanup or its observer fails", async () => {
    const { store, swap } = await setup();
    const receipt = mock<(journal: ContinuousCompactionJournal) => void>(() => {
      throw new Error("observer failed");
    });
    let cleanupObserved = false;
    const remove = journalFs.rm;
    spyOn(journalFs, "rm").mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(`${store.path}.continuous-`)) {
        cleanupObserved = true;
        expect(receipt).toHaveBeenCalledTimes(1);
        const persisted = JSON.parse(await readFile(store.path, "utf8")) as unknown;
        expect(persisted).toEqual(receipt.mock.calls[0]?.[0]);
        throw new Error("cleanup unavailable");
      }
      return remove(...args);
    });
    const published = await store.write(swap.journal, swap.prefix, () => true, receipt);
    expect(cleanupObserved).toBe(true);
    expect(published).not.toBeNull();
    expect(await store.read()).toEqual(published);
  });

  it("cleans only the committed initial prefix when ownership changes during staged cleanup", async () => {
    const { store, swap } = await setup();
    let current = true;
    const remove = journalFs.rm;
    spyOn(journalFs, "rm").mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(`${store.path}.continuous-`)) current = false;
      return remove(...args);
    });
    const receipt = mock();
    expect(await store.write(swap.journal, swap.prefix, () => current, receipt)).toBeNull();
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(await store.read()).toBeNull();
  });

  it("cannot recreate a removed workspace through journal capture, publication or cleanup", async () => {
    const { store, swap } = await setup();
    const original = await store.write(swap.journal, swap.prefix, () => true);
    assert(original, "Expected journal");
    const sessionDir = path.dirname(store.path);
    await removeSessionDirUnderMemoryLocks({
      rootDir: history.config.rootDir,
      sessionDir,
      workspaceId,
      attemptId: "journal-removal-test",
    });
    for (const operation of [
      () => store.captureGeneration(),
      () => store.write(original, swap.prefix, () => true),
      () => store.clear(original),
    ])
      expect(await operation().catch((error: unknown) => error)).toHaveProperty(
        "message",
        expect.stringContaining("was removed")
      );
    await store.clear(undefined);
    expect(await journalFs.stat(sessionDir).catch((error: unknown) => error)).toHaveProperty(
      "code",
      "ENOENT"
    );
  });

  it("publishes the history receipt before asynchronous cleanup without reporting a failed commit", async () => {
    const { swap } = await setup();
    const receipt = mock();
    let cleanupObserved = false;
    const remove = journalFs.rm;
    spyOn(journalFs, "rm").mockImplementation(async (...args) => {
      if (String(args[0]).includes("chat.jsonl.continuous-")) {
        cleanupObserved = true;
        expect(receipt).toHaveBeenCalledTimes(1);
        throw new Error("history staging cleanup failed");
      }
      return remove(...args);
    });
    const result = await history.historyService.persistBoundaryWithTailCopies(
      workspaceId,
      structuredClone(swap.journal.boundary),
      [],
      false,
      () => true,
      { publication: { generation: undefined }, onCommitted: receipt }
    );
    expect(cleanupObserved).toBe(true);
    expect(result.success).toBe(true);
    const rows = await history.historyService.getHistoryFromLatestBoundary(workspaceId);
    assert(rows.success, "Expected history");
    expect(rows.data.map((row) => row.id)).toEqual([swap.journal.boundary.id]);
  });

  it("waits for a foreign process holding the history lock before admitting a journal write", async () => {
    const { store, swap } = await setup();
    const foreign = {
      ...swap.journal,
      boundary: { ...swap.journal.boundary, id: "foreign-boundary" },
    };
    const script = `
      import { acquireProcessFileLock } from "./src/node/utils/concurrency/fileLock.ts";
      import { writeFile } from "node:fs/promises";
      const [lockPath, journalPath, journal] = process.argv.slice(-3);
      await using lock = await acquireProcessFileLock({ lockPath, timeoutMs: 5000, label: "journal test" });
      process.stdout.write("locked\\n");
      await Bun.stdin.text();
      await writeFile(journalPath, journal);
    `;
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        script,
        historyWriteLockPath(history.config.rootDir, workspaceId),
        store.path,
        JSON.stringify(foreign),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" }
    );
    let writing: ReturnType<typeof store.write> | undefined;
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("locked\n");
      reader.releaseLock();
      const entered = Promise.withResolvers<void>();
      const acquire = fileLock.acquireProcessFileLock;
      spyOn(fileLock, "acquireProcessFileLock").mockImplementationOnce((options) => {
        entered.resolve();
        return acquire(options);
      });
      writing = store.write(swap.journal, swap.prefix, () => true);
      await entered.promise;
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(await writing).toBeNull();
      expect(await store.read()).toEqual(foreign);
    } finally {
      child.kill();
      await child.exited;
      await writing;
    }
  });

  it("journals before returning, swaps once by content identity, and strips retained cache markers", async () => {
    const { run, latestMessages, swapState, store, swap } = await setupLiveSwap();
    const result = await run();
    assert(result?.messages, "Expected swapped messages");
    const persisted = ContinuousCompactionJournalSchema.parse(
      JSON.parse(await readFile(store.path, "utf8"))
    );
    expect(persisted.stepNumber).toBe(1);
    expect(persisted.prefix).toEqual(swap.prefix.map(exactJson));
    expect(result.messages.slice(0, swap.prefix.length)).toEqual(swap.prefix);
    expect(JSON.stringify(result.messages)).not.toContain("old output");
    expect(JSON.stringify(result.messages)).toContain("kept output");
    // System + prefix are the two message breakpoints; tools supply the third.
    expect(JSON.stringify(result.messages).match(/cacheControl/g)?.length).toBe(2);
    expect(latestMessages()).toBe(result.messages);
    expect(swapState()).toBe("consumed");
    expect(swap.consumed).toBe(true);
    const write = spyOn(store, "write");
    expect(await run(result.messages, 2)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(latestMessages()).toEqual(result.messages);
  });

  for (const carries of [true, false]) {
    it(`hands the consumed swap's project provenance to the consent gate: ${carries}`, async () => {
      // The swapped prefix is ModelMessages without row provenance; the routed
      // turn's per-step gate learns about project skill content kept under
      // trust from the swap itself, so a trust revocation before the prefix
      // ships still refuses the step.
      const gate = mock((_context?: unknown) => Promise.resolve(null));
      const { run, swap, swapState } = await setupLiveSwap({ preDispatchConsentGate: gate });
      swap.carriesProjectSkillContent = carries;
      const result = await run();
      assert(result?.messages, "Expected swapped messages");
      expect(swapState()).toBe("consumed");
      // The live turn gates its opening request too; the swapped step's gate call is the last one.
      expect(gate).toHaveBeenCalledTimes(2);
      expect(gate.mock.calls.at(-1)?.[0]).toMatchObject({
        midStream: true,
        swappedPrefixCarriesProjectSkillContent: carries,
      });
    });
  }

  it("a swap lifts each volatile-tail row to the front once, in order", async () => {
    // Mechanism 10 rows are system messages inside the history, and the swap moves every
    // system message to the front. The cut lies in the live turn's steps, after every row.
    const warning = (text: string) => `\n\n[Warning: ${text}]`;
    const tail = warning("C");
    const payload = await assemblePromptPayload({
      modelString: "anthropic:claude-opus-5-5",
      providerForMessages: "anthropic",
      routeProvider: "anthropic",
      effectiveThinkingLevel: "off",
      effectiveAgentId: "exec",
      toolNamesForSentinel: [],
      workspaceId,
      systemMessage: `stable${tail}`,
      volatileSystemSuffixLength: tail.length,
      history: [
        createMuxMessage("u1", "user", "first"),
        createMuxMessage("a1", "assistant", "one", {
          volatileSystemTail: { text: warning("A"), placement: "system" },
        }),
        createMuxMessage("u2", "user", "second"),
        createMuxMessage("a2", "assistant", "two", {
          volatileSystemTail: { text: warning("B"), placement: "row" },
        }),
        createMuxMessage("u3", "user", "current prompt"),
      ],
    });
    // Frozen A in the system prompt, row B restored, row C appended after the newest user row.
    expect(payload.volatileSystemTail).toEqual({ text: tail, placement: "row" });
    const systemTexts = (messages: ai.ModelMessage[]) =>
      messages.flatMap((message) =>
        message.role === "system" ? [message.content.replace(/^Update: [^\n]*/, "row")] : []
      );
    const expected = ["stable", warning("A"), `row${warning("B")}`, `row${tail}`];
    expect(systemTexts(payload.messages)).toEqual(expected);

    const turn = await startLiveTurn({ requestOptions: { messages: payload.messages } });
    const prepared = turn.manager.getPrefixSwapPreparation(workspaceId);
    assert(prepared, "Expected a live stream to prepare");
    const journal = journalFixture();
    journal.systemPrefix = z.array(z.json()).parse(exactJson(prepared.systemPrefix));
    const prefix = await rebuildContinuousPrefix(journal, workspaceId);
    expect(
      turn.manager.setPrefixSwap(workspaceId, { journal, prefix, firstTailToolCallId: "keep" })
    ).toBe(true);
    // The live turn's first step called the anchor tool.
    const result = await turn.run([...payload.messages, ...originalMessages.slice(3)]);
    assert(result?.messages, "Expected swapped messages");
    expect(turn.swapState()).toBe("consumed");
    // Each row once, in its order, before any other message: the last one (the live tail) wins.
    expect(systemTexts(result.messages)).toEqual(expected);
    expect(result.messages.slice(0, expected.length).every((m) => m.role === "system")).toBe(true);
    expect(JSON.stringify(result.messages)).not.toContain("first");
  });

  const searchResult = (toolCallId: string): ai.ModelMessage => {
    const raw: unknown = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "tool_catalog_search",
          output: {
            type: "content",
            value: [
              {
                type: "custom",
                providerOptions: {
                  anthropic: { type: "tool-reference", toolName: "zulip_send_message" },
                },
              },
            ],
          },
        },
      ],
    };
    return raw as ai.ModelMessage;
  };
  const withRepeatedReference = (): ai.ModelMessage[] => [
    ...originalMessages.slice(0, 3),
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "old-search", toolName: "bash", input: {} }],
    },
    searchResult("old-search"),
    ...originalMessages.slice(3),
    searchResult("keep"),
  ];

  it("dedupes native tool_references against the swapped prefix, not the dropped one", async () => {
    // The only earlier reference to the tool lives in the dropped prefix; the
    // retained tail repeats it. Deduping before the swap would project the tail
    // against the dropped prefix and lose the turn's only surviving reference.
    const { run, swapState } = await setupLiveSwap();
    const result = await run(withRepeatedReference());
    assert(result?.messages, "Expected swapped messages");
    expect(swapState()).toBe("consumed");
    const references = JSON.stringify(result.messages).match(/"tool-reference"/g);
    expect(references).toHaveLength(1);
    expect(JSON.stringify(result.messages)).not.toContain("old-search");
  });

  it("restores a reference projected on an earlier step when the swap drops its anchor", async () => {
    // The dedupe projection is request-only, but the SDK accumulates the next
    // step's input from the returned (projected) messages. A later swap that
    // drops the first occurrence must fall back to the retained result's raw
    // reference, not the carried projection that already removed it.
    const fixture = await setup();
    const turn = await startLiveTurn();
    const first = await turn.run(withRepeatedReference());
    assert(first?.messages, "Expected deduped messages");
    // Count wire references via outputs: the projected result's stash keeps
    // the raw reference bytes in providerOptions, off the wire.
    expect([...countToolReferences(first.messages).values()]).toEqual([1]);
    expect(turn.manager.setPrefixSwap(workspaceId, fixture.swap)).toBe(true);
    // The SDK carries the projected first-step messages into the next step.
    const second = await turn.run(first.messages, 2);
    assert(second?.messages, "Expected swapped messages");
    expect(turn.swapState()).toBe("consumed");
    const references = JSON.stringify(second.messages).match(/"tool-reference"/g) ?? [];
    expect(references).toHaveLength(1);
    expect(JSON.stringify(second.messages)).not.toContain("old-search");
    // The retained bash result reuses the search result's toolCallId ("keep");
    // restoration must match the projected occurrence, not the reusable ID.
    expect(JSON.stringify(second.messages)).toContain("kept output");
  });

  it.each([
    [{ type: "between_tools" }, false],
    [{ type: "adaptive" }, false],
  ] as const)(
    "after a prefix swap, thinking=%o replays in-turn reasoning: %p (#5086)",
    async (thinking, replayed) => {
      // Preserved thinking: a thinking block replayed after the swap edited everything
      // before it would fail the prefix check on enforced accounts, for every thinking
      // mode (between_tools cannot carry blockBinding; only the direct route sends
      // drop_block for adaptive).
      const withReasoning = originalMessages.map((message, index) =>
        index === 3 && Array.isArray(message.content)
          ? {
              ...message,
              content: [
                {
                  type: "reasoning" as const,
                  text: "note",
                  providerOptions: { anthropic: { signature: "s" } },
                },
                ...message.content,
              ],
            }
          : message
      ) as ai.ModelMessage[];
      const replaysReasoning = (messages: ai.ModelMessage[]) =>
        JSON.stringify(messages).includes('"type":"reasoning"');
      const { run, swapState } = await setupLiveSwap({
        providerOptions: { anthropic: { thinking, effort: "low" } },
      });
      const result = await run(withReasoning);
      assert(result?.messages, "Expected swapped messages");
      expect(swapState()).toBe("consumed");
      expect(JSON.stringify(result.messages)).toContain("kept output");
      expect({ thinking, replayed: replaysReasoning(result.messages) }).toEqual({
        thinking,
        replayed,
      });
    }
  );

  for (const tail of [[], originalMessages.slice(4)]) {
    it("drops a missing/non-assistant locator without slicing or writing", async () => {
      const { run, latestMessages, swapState, store } = await setupLiveSwap();
      expect(await run(tail)).toBeUndefined();
      expect(latestMessages()).toBe(tail);
      expect(swapState()).toBe("none");
      expect(await store.read()).toBeNull();
    });
  }

  it("drops a pending swap when thinking options change before the first prepared step", async () => {
    const { run, latestMessages, swapState, store } = await setupLiveSwap({
      thinkingOverrideState: { pending: "off" },
    });
    expect(await run(originalMessages, 0)).toBeUndefined();
    expect(swapState()).toBe("none");
    expect(latestMessages()).toBe(originalMessages);
    expect(await store.read()).toBeNull();
  });

  it.each(["historical", "live-steps", "same-message"] as const)(
    "declines ambiguous %s anchors before journaling",
    async (mode) => {
      const { run, store, latestMessages, swapState } = await setupLiveSwap();
      const duplicate: ai.AssistantModelMessage = {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "keep", toolName: "bash", input: { step: "duplicate" } },
        ],
      };
      assert(Array.isArray(duplicate.content), "Duplicate fixture requires content parts");
      const messages: ai.ModelMessage[] =
        mode === "same-message"
          ? [{ role: "assistant", content: [...duplicate.content, ...duplicate.content] }]
          : [
              ...originalMessages,
              ...(mode === "historical" ? [{ role: "user" as const, content: "Next turn" }] : []),
              duplicate,
              originalMessages[4],
            ];
      const write = spyOn(store, "write");
      expect(await run(messages)).toBeUndefined();
      expect(latestMessages()).toEqual(messages);
      expect(swapState()).toBe("none");
      expect(write).not.toHaveBeenCalled();
      expect(await store.read()).toBeNull();
    }
  );

  it("rebuilds a flattened committed step cut in the prefix and swaps at the live anchor", async () => {
    const { run, swapState, store, swap } = await setupLiveSwap();
    // No stepStartPartIndices: a row from before they were persisted, the case where the
    // rebuild still folds the tool-first step into the previous one (flattened cut).
    const committed = createMuxMessage("committed", "assistant", "", {});
    committed.parts = [
      { type: "text", text: "summarized head must not return" },
      {
        type: "dynamic-tool",
        toolCallId: "old-call",
        toolName: "bash",
        state: "output-available",
        input: {},
        output: { success: true },
      },
      {
        type: "dynamic-tool",
        toolCallId: "static-keep",
        toolName: "bash",
        state: "output-available",
        input: {},
        output: { success: true },
      },
    ];
    swap.journal.headEnd = { id: committed.id, sequence: 0 };
    swap.journal.headPartIndex = 2;
    swap.journal.liveTailCopySpec.partIndex = 0;
    const liveUser = createMuxMessage("live-user", "user", "continue");
    const live = createMuxMessage("live", "assistant", "", { stepStartPartIndices: [0] });
    live.parts = [
      {
        type: "dynamic-tool",
        toolCallId: "keep",
        toolName: "bash",
        state: "output-available",
        input: {},
        output: { success: true },
      },
    ];
    swap.journal.staticCopies = [
      {
        ...committed,
        id: "static-copy",
        parts: committed.parts.slice(2),
        metadata: { synthetic: true, rlmPreservedTailCopy: true, stepStartPartIndices: [0] },
      },
      { ...liveUser, id: "live-user-copy" },
    ];
    swap.journal.prefixSourceRows = [swap.journal.boundary, ...swap.journal.staticCopies];
    swap.prefix = await rebuildContinuousPrefix(swap.journal, workspaceId);
    const { deferLoadingToolNames: _deferred, ...preparation } = swap.journal.preparation;
    const messages = await prepareMessagesForProvider({
      ...preparation,
      workspaceId,
      messagesWithSentinel: [
        createMuxMessage("user", "user", "request"),
        committed,
        liveUser,
        live,
      ],
    });
    const assistant = messages.find(
      (message) =>
        message.role === "assistant" &&
        JSON.stringify(message.content).includes('"toolCallId":"static-keep"')
    );
    expect(JSON.stringify(assistant)).toContain("summarized head must not return");
    const result = await run(messages);
    assert(result?.messages, "Expected a seamless swap at the live anchor");
    expect(JSON.stringify(result.messages)).not.toContain("summarized head must not return");
    const calls = result.messages.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : []))
        : []
    );
    expect(calls).toEqual(["static-keep", "keep"]);
    expect(swapState()).toBe("consumed");
    expect(swap.consumed).toBe(true);
    expect((await store.read())?.prefixSourceRows).toEqual(swap.journal.prefixSourceRows);
  });

  it.each(["during-write", "after-write"] as const)(
    "thinking change %s rejects the old prefix and still rebuilds step zero",
    async (phase) => {
      const { store, swap } = await setup();
      swap.journal.preparation.effectiveThinkingLevel = "high";
      swap.prefix = await rebuildContinuousPrefix(swap.journal, workspaceId);
      const state: ActiveTurnThinkingOverride = { applied: "high" };
      const providerOptions = { anthropic: { thinking: { type: "enabled", budgetTokens: 1024 } } };
      const rebuilt = mock(() => Promise.resolve({ messages: originalMessages }));
      const { run, manager, swapState } = await startLiveTurn({
        requestOptions: {
          thinkingLevel: "high",
          thinkingOverrideState: state,
          providerOptions,
          rebuildProviderOptionsForThinkingLevel: () => ({
            effectiveLevel: "off",
            providerOptions: { anthropic: { thinking: { type: "disabled" } } },
          }),
          rebuildFirstStepForThinkingLevel: rebuilt,
        },
      });
      expect(manager.setPrefixSwap(workspaceId, swap)).toBe(true);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const enteredWrite = new Promise<void>((resolve) => {
        entered = resolve;
      });
      if (phase === "during-write") {
        const atomic = atomicWrite.default;
        spyOn(atomicWrite, "default").mockImplementationOnce(
          Object.assign(
            async (filename: string, data: string | Buffer) => {
              await atomic(filename, data);
              entered();
              await gate;
            },
            { sync: atomic.sync }
          )
        );
      } else {
        const write = store.write.bind(store);
        spyOn(store, "write").mockImplementationOnce(async (...args) => {
          const journal = await write(...args);
          state.pending = "off";
          return journal;
        });
      }
      const preparing = run(originalMessages, 0);
      if (phase === "during-write") {
        await enteredWrite;
        state.pending = "off";
        release();
      }
      const result = await preparing;
      expect(swapState()).toBe("none");
      expect(swap.consumed).toBeUndefined();
      expect(await store.read()).toBeNull();
      expect(rebuilt).toHaveBeenCalledTimes(1);
      expect(result?.messages).toEqual(originalMessages);
      expect(result?.providerOptions).toEqual({ anthropic: { thinking: { type: "disabled" } } });
    }
  );

  it("rejects a prefix whose prepared thinking level is stale at activation or consumption", async () => {
    const { store, swap } = await setup();
    swap.journal.preparation.effectiveThinkingLevel = "high";
    // Activation: the live turn runs at "off", not the level the prefix was prepared at.
    const offTurn = await startLiveTurn();
    expect(offTurn.manager.setPrefixSwap(workspaceId, swap)).toBe(false);
    expect(offTurn.swapState()).toBe("none");
    await offTurn.stop();
    await offTurn.completion;
    // Consumption: the turn activated at "high", but the level applied since is "off".
    const state: ActiveTurnThinkingOverride = { applied: "high" };
    const highTurn = await startLiveTurn({
      requestOptions: { thinkingLevel: "high", thinkingOverrideState: state },
    });
    expect(highTurn.manager.setPrefixSwap(workspaceId, swap)).toBe(true);
    state.applied = "off";
    expect(await highTurn.run()).toBeUndefined();
    expect(highTurn.swapState()).toBe("none");
    expect(swap.consumed).toBeUndefined();
    expect(await store.read()).toBeNull();
  });

  it.each(["off", "high"] as const)(
    "prefix replay uses normal provider filtering and interrupted context under %s thinking",
    async (thinking) => {
      const journal = journalFixture();
      journal.preparation.effectiveThinkingLevel = thinking;
      const interrupted = createMuxMessage("interrupted", "assistant", "Interrupted answer", {
        partial: true,
      });
      const display = createMuxMessage("workflow-display", "user", "UI-only workflow content", {
        muxMetadata: {
          type: "workflow-trigger-display",
          rawCommand: "/flow",
          commandPrefix: "/flow",
          runId: "wfr_test",
        },
      });
      const reasoning = createMuxMessage("reasoning-only", "assistant", "", { partial: true });
      reasoning.parts = [{ type: "reasoning", text: "old reasoning" }];
      journal.prefixSourceRows = [
        journal.boundary,
        interrupted,
        display,
        reasoning,
        createMuxMessage("next-assistant", "assistant", "Later answer"),
      ];
      const { deferLoadingToolNames: _deferred, ...preparation } = journal.preparation;
      const expected = await assemblePromptPayload({
        ...preparation,
        workspaceId,
        history: journal.prefixSourceRows,
        systemMessage: "",
        postCompactionAttachments: journal.postCompactionAttachments,
      });
      const actual = (await rebuildContinuousPrefix(journal, workspaceId)).filter(
        (message) => message.role !== "system"
      );
      expect(actual).toEqual(expected.messages.filter((message) => message.role !== "system"));
      expect(JSON.stringify(actual)).not.toContain("UI-only workflow content");
    }
  );

  it("prefix replay honors a thinking-repair receipt on an empty kept row (#5886)", async () => {
    const journal = journalFixture();
    journal.preparation.modelString = "anthropic:claude-opus-5-5";
    journal.preparation.effectiveThinkingLevel = "high";
    const signed = createMuxMessage("signed", "assistant", "", undefined, [
      {
        type: "reasoning",
        text: "removed thinking",
        providerOptions: { anthropic: { signature: "sig-removed" } },
      },
      { type: "text", text: "kept answer" },
    ]);
    // A repaired turn that failed before output: commitPartial kept only its receipt.
    const receiptOnly: MuxMessage = {
      id: "repaired-no-output",
      role: "assistant",
      metadata: { anthropicThinkingReplay: "off" },
      parts: [],
    };
    journal.prefixSourceRows = [
      journal.boundary,
      createMuxMessage("user-1", "user", "first"),
      signed,
      createMuxMessage("user-2", "user", "second"),
      receiptOnly,
      createMuxMessage("user-3", "user", "third"),
    ];
    const { deferLoadingToolNames: _deferred, ...preparation } = journal.preparation;
    const expected = await assemblePromptPayload({
      ...preparation,
      workspaceId,
      history: journal.prefixSourceRows,
      systemMessage: "",
      postCompactionAttachments: journal.postCompactionAttachments,
    });
    const actual = (await rebuildContinuousPrefix(journal, workspaceId)).filter(
      (message) => message.role !== "system"
    );
    expect(actual).toEqual(expected.messages.filter((message) => message.role !== "system"));
    const serialized = JSON.stringify(actual);
    expect(serialized).toContain("kept answer");
    expect(serialized).not.toContain("removed thinking");
  });

  it("prefix replay keeps the thinking after a server tool out, tool pairs intact (#5887)", async () => {
    const journal = journalFixture();
    journal.preparation.modelString = "anthropic:claude-opus-5-5";
    journal.preparation.effectiveThinkingLevel = "high";
    // The row a server-tool turn commits (streamManager.preservedThinking.test.ts): the
    // server tool stored as a client tool call, thinking after it, and the receipt.
    const serverToolRow = createMuxMessage(
      "server-tool-turn",
      "assistant",
      "",
      { anthropicThinkingReplay: "off" },
      [
        {
          type: "reasoning",
          text: "plan",
          providerOptions: { anthropic: { signature: "sig-plan" } },
        },
        {
          type: "dynamic-tool",
          toolCallId: "srvtoolu_1",
          toolName: "web_search",
          state: "output-available",
          input: { query: "xum" },
          output: [
            {
              url: "https://example.com/xum",
              title: "Xum",
              pageAge: null,
              type: "web_search_result",
            },
          ],
        },
        {
          type: "reasoning",
          text: "read",
          providerOptions: { anthropic: { signature: "sig-read" } },
        },
        {
          type: "dynamic-tool",
          toolCallId: "toolu_2",
          toolName: "bash",
          state: "output-available",
          input: { script: "pwd" },
          output: "/tmp",
        },
        { type: "text", text: "kept answer" },
      ]
    );
    journal.prefixSourceRows = [
      journal.boundary,
      createMuxMessage("user-1", "user", "search"),
      serverToolRow,
      createMuxMessage("user-2", "user", "next"),
    ];
    const { deferLoadingToolNames: _deferred, ...preparation } = journal.preparation;
    const expected = await assemblePromptPayload({
      ...preparation,
      workspaceId,
      history: journal.prefixSourceRows,
      systemMessage: "",
      postCompactionAttachments: journal.postCompactionAttachments,
    });
    const actual = (await rebuildContinuousPrefix(journal, workspaceId)).filter(
      (message) => message.role !== "system"
    );
    expect(actual).toEqual(expected.messages.filter((message) => message.role !== "system"));
    const parts = actual.flatMap((message) =>
      Array.isArray(message.content) ? (message.content as Array<{ type: string }>) : []
    );
    // No signed thinking is left (an unsigned placeholder never reaches the wire).
    expect(JSON.stringify(actual)).not.toContain("sig-");
    expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(2);
    expect(parts.filter((part) => part.type === "tool-result")).toHaveLength(2);
    expect(JSON.stringify(actual)).toContain("kept answer");
  });

  it("prefix replay keeps native tool search results as tool references (#5262)", async () => {
    const journal = journalFixture();
    journal.preparation.deferLoadingToolNames = ["slack_send_message"];
    journal.prefixSourceRows = [
      journal.boundary,
      createMuxMessage("search", "assistant", "", undefined, [
        {
          type: "dynamic-tool",
          toolCallId: "call-1",
          toolName: "tool_catalog_search",
          state: "output-available",
          input: { query: "slack" },
          output: {
            query: "slack",
            matches: [{ name: "slack_send_message", description: "Send a message" }],
            totalDeferred: 1,
          },
        },
      ]),
      createMuxMessage("next", "user", "continue"),
    ];
    const outputs = (await rebuildContinuousPrefix(journal, workspaceId)).flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.output] : []))
        : []
    );
    expect(outputs).toEqual([
      {
        type: "content",
        value: [
          {
            type: "custom",
            providerOptions: {
              anthropic: { type: "tool-reference", toolName: "slack_send_message" },
            },
          },
        ],
      },
    ]);
  });

  it.each<{ route: string; toolCallReplayNamespace: string; sent: unknown }>([
    {
      route: "a google-typed Coder instance",
      toolCallReplayNamespace: "coderGoogle",
      sent: { coderGoogle: { thoughtSignature: "sig-coder" } },
    },
    {
      route: "the native Gemini API",
      toolCallReplayNamespace: "google",
      sent: { google: { thoughtSignature: "sig-native" } },
    },
    { route: "Anthropic", toolCallReplayNamespace: "anthropic", sent: undefined },
  ])(
    "prefix rebuild of a signed source row sends $route only that route's signature",
    async ({ toolCallReplayNamespace, sent }) => {
      // Compaction copies carry no signatures (stripPrefixBoundReplayFromTailCopy), so this
      // hand-built signed row pins only that the rebuild never hands one route's signature
      // to another.
      const journal = journalFixture();
      journal.preparation.toolCallReplayNamespace = toolCallReplayNamespace;
      journal.prefixSourceRows = [
        journal.boundary,
        createMuxMessage("call", "assistant", "", undefined, [
          {
            type: "dynamic-tool",
            toolCallId: "call-1",
            toolName: "bash",
            state: "output-available",
            input: { script: "ls" },
            output: "README.md",
            providerOptions: {
              coderGoogle: { thoughtSignature: "sig-coder" },
              google: { thoughtSignature: "sig-native" },
            },
          },
        ]),
        createMuxMessage("next", "user", "continue"),
      ];
      const sentOptions = (await rebuildContinuousPrefix(journal, workspaceId))
        .flatMap((message) =>
          message.role === "assistant" && Array.isArray(message.content) ? message.content : []
        )
        .filter((part) => part.type === "tool-call")
        .map((part) => part.providerOptions as unknown);
      expect(sentOptions).toEqual([sent]);
    }
  );

  it.each([
    { route: "anthropic" },
    { route: "openrouter" },
    { route: "bedrock" },
    { route: "github-copilot" },
  ] as const)(
    "a swap prefix on the $route route sends a native web search as the live request did",
    async ({ route }) => {
      // A native Anthropic search replays natively only to the Anthropic Messages client; a
      // gateway's client gets its client form (anthropicServerToolsForClient). The chat keeps
      // its Claude model and a route preference sends it through the gateway.
      const modelString = "anthropic:claude-opus-5-5";
      const journal = journalFixture();
      journal.prefixSourceRows = [
        journal.boundary,
        createMuxMessage("user-1", "user", "search"),
        createMuxMessage("search", "assistant", "", undefined, [
          {
            type: "dynamic-tool",
            toolCallId: "srvtoolu_1",
            toolName: "web_search",
            state: "output-available",
            input: { query: "xum" },
            output: [
              {
                type: "web_search_result",
                url: "https://example.com/xum",
                title: "Xum",
                encryptedContent: "ciphertext",
                pageAge: null,
              },
            ],
            providerExecuted: true,
          },
          { type: "text", text: "found it" },
        ]),
        createMuxMessage("user-2", "user", "current prompt"),
      ];
      const live = await assemblePromptPayload({
        modelString,
        routeProvider: route,
        providerForMessages: "anthropic",
        effectiveThinkingLevel: "off",
        effectiveAgentId: "exec",
        toolNamesForSentinel: [],
        workspaceId,
        systemMessage: "",
        history: journal.prefixSourceRows,
        postCompactionAttachments: journal.postCompactionAttachments,
      });
      const turn = await startLiveTurn({
        requestOptions: {
          modelString,
          messages: live.messages,
          toolCallReplayNamespace: live.toolCallReplayNamespace,
        },
      });
      const prepared = turn.manager.getPrefixSwapPreparation(workspaceId);
      assert(prepared, "Expected a live stream to prepare");
      journal.preparation = prepared.preparation;
      const conversation = (messages: ai.ModelMessage[]) =>
        stripMessageCacheControl(messages.filter((message) => message.role !== "system"));
      expect(conversation(await rebuildContinuousPrefix(journal, workspaceId))).toEqual(
        conversation(live.messages)
      );
    }
  );

  it.each([
    { modelString: "anthropic:claude-opus-5-5", wire: "anthropic" },
    { modelString: "openrouter:anthropic/claude-opus-5-5", wire: "anthropic" },
    { modelString: "bedrock:anthropic.claude-opus-5-5", wire: "anthropic" },
    { modelString: "coder:prod-ai/claude-opus-5-5", wire: "anthropic" },
    { modelString: "openrouter:openai/gpt-5", wire: "openai" },
    { modelString: "coder:google/gemini-3-pro", wire: "openai" },
  ] as const)(
    "a swap prefix for $modelString prepares its rows for the $wire wire as the live request did",
    async ({ modelString, wire }) => {
      // The live request prepares its messages for the wire its model speaks
      // (wireProviderName), not for the model string's prefix: Claude behind OpenRouter gets
      // Anthropic's PDF names and one user message per turn, GPT behind OpenRouter one item per row.
      const journal = journalFixture();
      journal.prefixSourceRows = [
        journal.boundary,
        createMuxMessage("user-1", "user", "first, this"),
        createMuxMessage("user-2", "user", "read this", undefined, [
          {
            type: "file",
            mediaType: "application/pdf",
            url: "data:application/pdf;base64,JVBERi0xLjQK",
            filename: "q3.report_final.pdf",
          },
        ]),
        createMuxMessage("user-3", "user", "current prompt"),
      ];
      const live = await assemblePromptPayload({
        modelString,
        providerForMessages: wire,
        effectiveThinkingLevel: "off",
        effectiveAgentId: "exec",
        toolNamesForSentinel: [],
        workspaceId,
        systemMessage: "",
        history: journal.prefixSourceRows,
        postCompactionAttachments: journal.postCompactionAttachments,
      });
      const turn = await startLiveTurn({
        requestOptions: {
          modelString,
          messages: live.messages,
          providerForMessages: wire,
          toolCallReplayNamespace: live.toolCallReplayNamespace,
        },
      });
      const prepared = turn.manager.getPrefixSwapPreparation(workspaceId);
      assert(prepared, "Expected a live stream to prepare");
      // As the journal writer does (ContinuousCompactor.activateSwap).
      journal.preparation = prepared.preparation;
      journal.cacheEnabled = prepared.cacheEnabled;
      const conversation = (messages: ai.ModelMessage[]) =>
        stripMessageCacheControl(messages.filter((message) => message.role !== "system"));
      expect(conversation(await rebuildContinuousPrefix(journal, workspaceId))).toEqual(
        conversation(live.messages)
      );
    }
  );

  it("a swapped prefix lists only deferred tools a retained search still loads (#5262)", async () => {
    const journal = journalFixture();
    journal.preparation.deferLoadingToolNames = ["jira_create_issue", "slack_send_message"];
    // jira_create_issue was loaded by a search that the summary replaced.
    journal.preparation.toolNamesForSentinel = ["bash", "jira_create_issue", "slack_send_message"];
    journal.prefixSourceRows = [
      journal.boundary,
      createMuxMessage("search", "assistant", "", { agentId: "plan" }, [
        {
          type: "dynamic-tool",
          toolCallId: "call-1",
          toolName: "tool_catalog_search",
          state: "output-available",
          input: { query: "slack" },
          output: {
            query: "slack",
            matches: [{ name: "slack_send_message", description: "Send a message" }],
            totalDeferred: 2,
          },
        },
      ]),
      createMuxMessage("next", "user", "continue"),
    ];
    const prefix = JSON.stringify(await rebuildContinuousPrefix(journal, workspaceId));
    expect(prefix).toContain("Available tools: bash, slack_send_message.");
  });

  it("swap preparation carries native deferred tools and lists only loaded ones (#5262)", async () => {
    const execute = () => Promise.resolve("ok");
    const tools = {
      bash: ai.tool({ description: "bash", inputSchema: z.object({}), execute }),
      slack_send_message: ai.tool({
        description: "Send a message",
        inputSchema: z.object({}),
        execute,
        providerOptions: { anthropic: { deferLoading: true } },
      }),
      tool_catalog_search: ai.tool({ description: "search", inputSchema: z.object({}), execute }),
    };
    const toolSearchState = {
      catalog: [{ name: "slack_send_message", description: "Send a message", paramText: "" }],
      deferredToolNames: new Set(["slack_send_message"]),
      allToolNames: Object.keys(tools),
      activatedToolNames: new Set<string>(),
      native: true,
    };
    const { manager } = await startLiveTurn({ requestOptions: { tools, toolSearchState } });

    const before = manager.getPrefixSwapPreparation(workspaceId)?.preparation;
    expect(before?.toolNamesForSentinel).toEqual(["bash", "tool_catalog_search"]);
    expect(before?.deferLoadingToolNames).toEqual(["slack_send_message"]);
    toolSearchState.activatedToolNames.add("slack_send_message");
    expect(manager.getPrefixSwapPreparation(workspaceId)?.preparation.toolNamesForSentinel).toEqual(
      ["bash", "slack_send_message", "tool_catalog_search"]
    );
  });

  it("does not return a swap when atomic journal persistence fails", async () => {
    const { run, latestMessages, swapState, swap, store } = await setupLiveSwap();
    spyOn(atomicWrite, "default").mockImplementationOnce(
      Object.assign(() => Promise.reject(new Error("disk full")), {
        sync: atomicWrite.default.sync,
      })
    );
    expect(await run()).toBeUndefined();
    expect(latestMessages()).toBe(originalMessages);
    expect(swapState()).toBe("none");
    expect(swap.consumed).toBeUndefined();
    expect(await store.read()).toBeNull();
  });

  it.each(["reset-before-write", "abort-after-write"] as const)(
    "%s fences the swap return and deletes the stale journal",
    async (mode) => {
      const { run, manager, swap, store, controller } = await setupLiveSwap();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const original = atomicWrite.default;
      spyOn(atomicWrite, "default").mockImplementationOnce(
        Object.assign(
          async (filename: string, data: string | Buffer) => {
            if (mode === "abort-after-write") await original(filename, data);
            entered();
            await gate;
            if (mode === "reset-before-write") await original(filename, data);
          },
          { sync: original.sync }
        )
      );
      const preparing = run();
      await started;
      let cleared = Promise.resolve();
      if (mode === "reset-before-write") {
        manager.clearPrefixSwap(workspaceId);
        cleared = store.clearForReset();
      } else {
        controller.abort();
      }
      release();
      expect(await preparing).toBeUndefined();
      await cleared;
      expect(await store.read()).toBeNull();
      expect(swap.consumed).toBeUndefined();
    }
  );

  it("rejects lossy options rather than silently JSON-dropping them", async () => {
    const { run, swapState, swap, store } = await setupLiveSwap();
    // A request-affecting function is intentionally outside the SDK's JSON option contract.
    Reflect.set(swap.prefix[0], "unknownRequestField", () => "must not disappear");
    expect(await run()).toBeUndefined();
    expect(swapState()).toBe("none");
    expect(swap.consumed).toBeUndefined();
    expect(await store.read()).toBeNull();
  });

  it("rebuilds unrepresentable wire from pinned source rows and actual attachments", async () => {
    const journal = journalFixture();
    journal.prefixSourceRows.push({
      id: "file",
      role: "user",
      parts: [{ type: "file", mediaType: "image/png", url: "https://example.com/image.png" }],
    });
    const prefix = await rebuildContinuousPrefix(journal, workspaceId);
    const store = history.historyService.getContinuousCompactionJournal(workspaceId);
    const persisted = await store.write(journal, prefix, () => true);
    assert(persisted, "Source pipeline must reproduce its own prefix");
    expect(persisted.prefix).toBeUndefined();
    expect(await rebuildContinuousPrefix(persisted, workspaceId)).toEqual(prefix);
    expect(await store.read()).toEqual(persisted);
  });

  for (const consumed of [false, true]) {
    it(`step-boundary retry ${consumed ? "retains the consumed view" : "discards a pending swap"}`, async () => {
      const { swap, store } = await setup();
      const retried: {
        state?: string;
        persisted?: boolean;
        retryStep?: PreparedStepForTests;
      } = {};
      const first: { step?: PreparedStepForTests } = {};
      let activated = false;
      const turn = await startLiveTurn({
        // A previousResponseId rejection after a completed step retries at that step boundary.
        requestOptions: { providerOptions: { openai: { previousResponseId: "resp_abc123" } } },
        attempts: [
          async function* (options, manager) {
            if (consumed) {
              activated = manager.setPrefixSwap(workspaceId, swap);
              first.step = await prepareStepForTests(options, originalMessages);
            } else {
              first.step = await prepareStepForTests(options, originalMessages);
              // Compaction finished while this step was streaming: the swap is still pending.
              activated = manager.setPrefixSwap(workspaceId, swap);
            }
            yield { type: "start-step" };
            yield { type: "text-delta", text: "completed" };
            yield {
              type: "finish-step",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
            yield {
              type: "error",
              error: new ai.APICallError({
                message: "Previous response with id 'resp_abc123' not found.",
                url: "https://api.openai.com/v1/responses",
                requestBodyValues: {},
                statusCode: 400,
                responseBody: "Previous response with id 'resp_abc123' not found.",
                isRetryable: false,
                data: { error: { code: "previous_response_not_found" } },
              }),
            };
          },
          async function* (options, manager) {
            retried.state = manager.getPrefixSwapState(workspaceId);
            retried.persisted = (await store.read()) !== null;
            assert(options.messages, "Expected the retry to resend messages");
            retried.retryStep = await prepareStepForTests(
              options,
              options.messages ?? originalMessages
            );
            yield* answer();
          },
        ],
      });
      expect((await turn.completion) as { status: string }).toMatchObject({ status: "completed" });

      expect(activated).toBe(true);
      expect(turn.calls).toHaveLength(2);
      expect(retried.state).toBe(consumed ? "consumed" : "none");
      expect(retried.persisted).toBe(consumed);
      // The retry resends the step transcript it had: the swapped view, or full context.
      expect(turn.calls[1]?.messages).toEqual(consumed ? first.step?.messages : originalMessages);
      // A discarded pending swap is not consumed by the retried step.
      expect(retried.retryStep).toBeUndefined();
      expect(swap.consumed).toBe(consumed ? true : undefined);
    });
  }

  it("a fallback over a consumed prefix sends none of that prefix's thinking (#5886)", async () => {
    const { swap } = await setup();
    swap.journal.liveTailCopySpec.partIndex = 0;
    // The swapped prefix predates the turn's thinking-repair receipt.
    const systemCount = swap.prefix.filter((message) => message.role === "system").length;
    swap.prefix = [
      ...swap.prefix.slice(0, systemCount),
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "removed prefix thinking",
            providerOptions: { anthropic: { signature: "sig-removed" } },
          },
          { type: "text", text: "kept prefix answer" },
        ],
      },
      ...swap.prefix.slice(systemCount),
    ];
    const nextModel = "anthropic:fallback-model";
    const rebuilt = createMuxMessage("live", "assistant", "", { stepStartPartIndices: [0] });
    rebuilt.parts = [
      { type: "text", text: "retained step" },
      {
        type: "dynamic-tool",
        toolCallId: "keep",
        toolName: "bash",
        state: "output-available",
        input: {},
        output: { success: true },
      },
    ];
    const { deferLoadingToolNames: _deferred, ...preparation } = swap.journal.preparation;
    const payload = await assemblePromptPayload({
      ...preparation,
      modelString: nextModel,
      systemMessage: "Fresh fallback system",
      workspaceId,
      history: [createMuxMessage("prompt", "user", "original request"), rebuilt],
    });
    let firstFallbackStep: ai.ModelMessage[] | undefined;
    const turn = await startLiveTurn({
      requestOptions: {
        initialMetadata: { anthropicThinkingReplay: "off" },
        modelFallback: {
          chain: [nextModel],
          prepare: () =>
            Promise.resolve({
              success: true as const,
              data: {
                model,
                modelString: nextModel,
                providerForMessages: "anthropic",
                messages: payload.messages,
                system: payload.system,
                tools: payload.tools,
                thinkingLevel: "off" as const,
              },
            }),
        },
      },
      attempts: [
        async function* (options, manager) {
          expect(manager.setPrefixSwap(workspaceId, swap)).toBe(true);
          await prepareStepForTests(options, originalMessages);
          yield { type: "start-step" };
          yield { type: "text-delta", text: "retained step" };
          yield { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          yield { type: "finish", finishReason: "content-filter" };
        },
        async function* (options) {
          // The messages the fallback's first provider request actually carries.
          const step = await prepareStepForTests(options, options.messages ?? [], 0);
          firstFallbackStep = step?.messages ?? options.messages;
          yield* answer();
        },
      ],
    });
    await turn.completion;

    expect(turn.calls).toHaveLength(2);
    // The fallback request carries the swapped prefix as recorded (thinking included):
    // prepareStep's prefix-swap guard (#5086) removes it before the provider call.
    const requested = JSON.stringify(turn.calls[1]?.messages);
    expect(requested).toContain("kept prefix answer");
    expect(requested).toContain("removed prefix thinking");
    const sent = JSON.stringify(firstFallbackStep);
    expect(sent).toContain("kept prefix answer");
    expect(sent).not.toContain("removed prefix thinking");
  });

  it("after a refusal fallback, a swap prefix converts its rows for the fallback's client", async () => {
    // GPT behind an OpenRouter model string: the OpenAI wire, read through OpenRouter's namespace.
    const nextModel = "openrouter:openai/fallback-model";
    let fallbackStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      fallbackStarted = resolve;
    });
    const turn = await startLiveTurn({
      requestOptions: {
        toolCallReplayNamespace: "anthropic",
        modelFallback: {
          chain: [nextModel],
          prepare: () =>
            Promise.resolve({
              success: true as const,
              data: {
                model,
                modelString: nextModel,
                messages: originalMessages,
                system: "system",
                tools: undefined,
                thinkingLevel: "off" as const,
                providerForMessages: "openai",
                toolCallReplayNamespace: "openrouter",
              },
            }),
        },
      },
      attempts: [
        async function* () {
          await Promise.resolve();
          yield { type: "start-step" };
          yield { type: "text-delta", text: "refused" };
          yield { type: "finish-step", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          yield { type: "finish", finishReason: "content-filter" };
        },
        async function* (options) {
          fallbackStarted();
          yield* hangUntilAborted(options.abortSignal);
        },
      ],
    });
    await started;
    expect(turn.manager.getPrefixSwapPreparation(workspaceId)?.preparation).toMatchObject({
      providerForMessages: "openai",
      toolCallReplayNamespace: "openrouter",
    });
  });

  for (const family of ["anthropic", "openai"]) {
    for (const mode of [
      "pending",
      "whole-row",
      "static-cut",
      "sliced-row",
      "journal-failure",
      "ambiguous-anchor",
      "native-mismatch",
    ] as const) {
      const consumed = mode !== "pending";
      const sliced = mode === "sliced-row";
      it(`${family} fallback ${mode} preserves the correct view and emits only after the hop commits`, async () => {
        const { swap, store } = await setup();
        // The parent deferred a tool natively; the fallback's tools do not.
        if (mode === "native-mismatch") {
          swap.journal.preparation.deferLoadingToolNames = ["slack_send_message"];
        }
        if (sliced) {
          swap.journal.headEnd = { id: "live", sequence: 1 };
          swap.journal.headPartIndex = 2;
          swap.journal.liveTailCopySpec.partIndex = 2;
        } else {
          swap.journal.liveTailCopySpec.partIndex = 0;
        }
        const committed =
          mode === "static-cut"
            ? createMuxMessage("committed", "assistant", "", { stepStartPartIndices: [0, 1] })
            : undefined;
        if (committed) {
          committed.parts = [
            {
              type: "dynamic-tool",
              toolCallId: "discard-static",
              toolName: "bash",
              state: "output-available",
              input: {},
              output: { success: true },
            },
            {
              type: "dynamic-tool",
              toolCallId: "keep-static",
              toolName: "bash",
              state: "output-available",
              input: {},
              output: { success: true },
            },
          ];
          swap.journal.headEnd = { id: committed.id, sequence: 0 };
          swap.journal.headPartIndex = 1;
          const userCopy = swap.journal.prefixSourceRows[1];
          swap.journal.staticCopies = [
            {
              ...committed,
              id: "static-copy",
              parts: committed.parts.slice(1),
              metadata: { synthetic: true, rlmPreservedTailCopy: true, stepStartPartIndices: [0] },
            },
            userCopy,
          ];
          swap.journal.prefixSourceRows = [swap.journal.boundary, ...swap.journal.staticCopies];
          swap.prefix = await rebuildContinuousPrefix(swap.journal, workspaceId);
        }
        const nextModel = `${family}:fallback-model`;
        // Sliced: no stepStartPartIndices, so the rebuild folds the tool-first step into the
        // head step (a row from before the indices were persisted).
        const rebuilt = createMuxMessage(
          "live",
          "assistant",
          "",
          sliced ? {} : { stepStartPartIndices: [0] }
        );
        rebuilt.parts = [
          ...(sliced
            ? [
                { type: "text" as const, text: "summarized live head" },
                {
                  type: "dynamic-tool" as const,
                  toolCallId: "head-call",
                  toolName: "bash",
                  state: "output-available" as const,
                  input: {},
                  output: { success: true },
                },
              ]
            : []),
          ...(!sliced ? [{ type: "text" as const, text: "retained step" }] : []),
          {
            type: "dynamic-tool",
            toolCallId: "keep",
            toolName: "bash",
            state: "output-available",
            input: {},
            output: { success: true },
          },
        ];
        const obsolete = createMuxMessage("obsolete-assistant", "assistant", "");
        obsolete.parts = [
          {
            type: "dynamic-tool",
            toolCallId: "keep",
            toolName: "bash",
            state: "output-available",
            input: { obsolete: true },
            output: { result: "obsolete result" },
          },
        ];
        const { deferLoadingToolNames: _deferred, ...preparation } = swap.journal.preparation;
        const payload = await assemblePromptPayload({
          ...preparation,
          modelString: nextModel,
          providerForMessages: family,
          systemMessage: `Fresh fallback system for ${nextModel} with nextTool`,
          tools: {
            nextTool: ai.tool({ description: "Fallback-only tool", inputSchema: z.object({}) }),
          },
          anthropicCacheTtl: "1h",
          workspaceId,
          history: [
            ...(mode === "ambiguous-anchor"
              ? [createMuxMessage("obsolete-user", "user", "Obsolete turn"), obsolete]
              : []),
            ...(committed
              ? [createMuxMessage("earlier-prompt", "user", "earlier request"), committed]
              : []),
            createMuxMessage("prompt", "user", "original request"),
            rebuilt,
          ],
        });
        const preparedMessages = payload.messages;
        const fallbackOptions =
          family === "anthropic"
            ? { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } }
            : undefined;
        if (sliced) {
          const containing = preparedMessages.findLast(
            (message) =>
              message.role === "assistant" &&
              JSON.stringify(message.content).includes('"toolCallId":"keep"')
          );
          expect(JSON.stringify(containing)).toContain("summarized live head");
        }
        const invalidates =
          consumed &&
          (family === "openai" ||
            sliced ||
            mode === "journal-failure" ||
            mode === "ambiguous-anchor" ||
            mode === "native-mismatch");
        const originalAtomicWrite = atomicWrite.default;
        let failJournalWrites = false;
        if (mode === "journal-failure" && family === "anthropic") {
          // Fail only the fallback's journal record: the swap journal and partial writes succeed.
          spyOn(atomicWrite, "default").mockImplementation(
            Object.assign(
              async (filename: string, data: string | Buffer) => {
                if (failJournalWrites && filename.startsWith(store.path)) {
                  throw new Error("fallback journal disk full");
                }
                await originalAtomicWrite(filename, data);
              },
              { sync: originalAtomicWrite.sync }
            )
          );
        }
        const hop: { prepareState?: string; events?: string[]; eventModel?: string } = {};
        const hopEvents: string[] = [];
        let liveManager: StreamManager | undefined;
        let activated = false;
        let blocked: unknown;
        let sessionStop: Promise<unknown> | undefined;
        const turn = await startLiveTurn({
          eventSink: (event, manager) => {
            if (hop.prepareState === undefined) return;
            hopEvents.push(event.type);
            if (event.type === "prefix-swap-invalidated") {
              hop.eventModel = manager.getStreamInfo(workspaceId, true)?.model;
            }
          },
          requestOptions: {
            modelFallback: {
              chain: [nextModel],
              prepare: () => {
                hop.prepareState = liveManager?.getPrefixSwapState(workspaceId);
                return Promise.resolve({
                  success: true as const,
                  data: {
                    model,
                    modelString: nextModel,
                    providerForMessages: family,
                    messages: preparedMessages,
                    system: payload.system,
                    tools: payload.tools,
                    providerOptions: fallbackOptions,
                    thinkingLevel: "off" as const,
                  },
                });
              },
            },
          },
          attempts: [
            async function* (options, manager) {
              liveManager = manager;
              activated = manager.setPrefixSwap(workspaceId, swap);
              if (consumed) await prepareStepForTests(options, originalMessages);
              yield { type: "start-step" };
              yield { type: "text-delta", text: "retained step" };
              yield {
                type: "finish-step",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
              failJournalWrites = true;
              yield { type: "finish", finishReason: "content-filter" };
            },
            async function* (options, manager) {
              hop.events = [...hopEvents];
              if (invalidates) {
                // Until the session stops the stream, the fallback cannot send the
                // invalidated prefix: preparing its first step waits for the stop and fails.
                assert(options.messages, "Expected fallback messages");
                const step = prepareStepForTests(
                  options,
                  options.messages ?? originalMessages,
                  0
                ).catch((error: unknown) => error);
                // The session stops the stream for a durable fold; that stop waits
                // for this attempt to exit, so it is awaited after the turn settles.
                sessionStop = manager.stopStream(workspaceId, { abortReason: "system" });
                blocked = await step;
                return;
              }
              yield* answer();
            },
          ],
        });
        const completion = await turn.completion;
        await sessionStop;

        expect(activated).toBe(true);
        expect(turn.calls).toHaveLength(2);
        // The refused step's pending swap is dropped before the fallback is prepared.
        expect(hop.prepareState).toBe(consumed ? "consumed" : "none");
        // The hop takes back the refused output, and emits the invalidation only after the
        // fallback committed.
        expect(hop.events).toEqual([
          "stream-rewind",
          ...(invalidates ? ["prefix-swap-invalidated"] : []),
        ]);
        if (invalidates) expect(hop.eventModel).toBe(nextModel);
        const sent = turn.calls[1];
        assert(sent, "Expected the fallback request");
        const sentMessages = sent.messages;
        assert(sentMessages, "Expected fallback messages");
        if (consumed && !invalidates) {
          expect(JSON.stringify(sentMessages)).not.toContain("original request");
          expect(JSON.stringify(sentMessages)).not.toContain("obsolete result");
          const systems = preparedMessages.filter((message) => message.role === "system");
          expect(sentMessages.filter((message) => message.role === "system")).toEqual(systems);
          const sentPrefix = sentMessages.slice(
            0,
            systems.length + swap.prefix.filter((message) => message.role !== "system").length
          );
          expect(
            stripMessageCacheControl(sentPrefix.filter((message) => message.role !== "system"))
          ).toEqual(
            stripMessageCacheControl(swap.prefix.filter((message) => message.role !== "system"))
          );
          const persisted = await store.read();
          expect(persisted?.prefix).toEqual(swap.prefix.map(exactJson));
          expect(persisted?.fallbackPrefixes?.at(-1)?.prefix).toEqual(sentPrefix.map(exactJson));
          expect(persisted?.fallbackPrefixes?.at(-1)?.modelString).toBe(nextModel);
          if (committed) {
            const calls = sentMessages.flatMap((message) =>
              message.role === "assistant" && Array.isArray(message.content)
                ? message.content.flatMap((part) =>
                    part.type === "tool-call" ? [part.toolCallId] : []
                  )
                : []
            );
            expect(calls).toEqual(["keep-static", "keep"]);
          }
        } else {
          expect(sentMessages).toEqual(preparedMessages);
        }
        if (mode === "journal-failure") {
          const preserved = await store.read();
          expect(preserved?.prefix).toEqual(swap.prefix.map(exactJson));
          expect(preserved?.fallbackPrefixes).toBeUndefined();
        }
        expect(sent.system).toEqual(payload.system);
        expect(sent.tools).toHaveProperty("nextTool");
        if (invalidates) {
          expect(blocked).toBeInstanceOf(Error);
          expect(completion.status).toBe("aborted");
        } else {
          expect(completion.status).toBe("completed");
        }
      });
    }
  }

  it("retains original and successive fallback prefixes and refuses stale or lossy updates", async () => {
    const { run, store, swap } = await setupLiveSwap();
    expect((await run())?.messages).toBeDefined();
    const initial = swap.journal;
    const prefix: ai.ModelMessage[] = [
      { role: "system", content: "First fallback system" },
      ...swap.prefix.filter((message) => message.role !== "system"),
    ];
    const first = await store.recordFallbackPrefix(
      initial,
      { modelString: "anthropic:first", prefix },
      () => true
    );
    assert(first, "Expected first fallback record");
    const nextPrefix: ai.ModelMessage[] = [
      { role: "system", content: "Second fallback system" },
      ...prefix.filter((message) => message.role !== "system"),
    ];
    const second = await store.recordFallbackPrefix(
      first,
      { modelString: "anthropic:second", prefix: nextPrefix },
      () => true
    );
    assert(second, "Expected second fallback record");
    expect(second.prefix).toEqual(initial.prefix);
    expect(second.fallbackPrefixes?.map((entry) => entry.prefix)).toEqual([
      prefix.map(exactJson),
      nextPrefix.map(exactJson),
    ]);
    const bytes = await readFile(store.path, "utf8");
    expect(
      await store.recordFallbackPrefix(
        initial,
        { modelString: "anthropic:stale", prefix },
        () => true
      )
    ).toBeNull();
    expect(
      await store.recordFallbackPrefix(
        second,
        {
          modelString: "anthropic:lossy",
          prefix,
          providerOptions: { invalid: () => "must not disappear" },
        },
        () => true
      )
    ).toBeNull();
    expect(await readFile(store.path, "utf8")).toBe(bytes);
    expect(await store.read()).toEqual(second);
  });

  it("schema validates and self-heals corrupt journal files", async () => {
    const { store, swap } = await setup();
    expect(await store.write(swap.journal, swap.prefix, () => true)).not.toBeNull();
    await writeFile(store.path, JSON.stringify({ version: 9 }));
    expect(await store.read()).toBeNull();
    expect(await store.read()).toBeNull();
  });

  it.each(["corrupt", "stale-generation"] as const)(
    "keeps %s journal cleanup failure from blocking recovery",
    async (kind) => {
      const { store, swap } = await setup();
      if (kind === "corrupt") await writeFile(store.path, "{");
      else {
        const original = await store.write(swap.journal, swap.prefix, () => true);
        assert(original, "Expected valid journal before generation change");
        const foreign = new HistoryService(history.config).getContinuousCompactionJournal(
          workspaceId
        );
        await foreign.advanceGeneration();
        expect(await store.captureGeneration()).not.toBe(original.publicationGeneration);
      }
      const bytes = await readFile(store.path, "utf8");
      const remove = journalFs.rm;
      const failure = spyOn(journalFs, "rm").mockImplementation((...args) =>
        args[0] === store.path ? Promise.reject(new Error("cleanup unavailable")) : remove(...args)
      );
      expect(await store.read().catch((error: unknown) => error)).toBeNull();
      expect(await readFile(store.path, "utf8")).toBe(bytes);
      const rows = await history.historyService.getLastMessages(workspaceId, 10);
      assert(rows.success, "Expected source history");
      expect(rows.data.map((row) => row.id)).toEqual(["live"]);
      failure.mockRestore();
      expect(await store.read()).toBeNull();
      expect(await store.exists()).toBe(false);
      const fresh = await store.write(
        { ...swap.journal, publicationGeneration: await store.captureGeneration() },
        swap.prefix,
        () => true
      );
      expect(fresh).not.toBeNull();
      expect(await store.read()).toEqual(fresh);
    }
  );
});
