import { computeActiveToolNames, prepareToolSearch } from "@/common/utils/tools/toolCatalog";
import { tool } from "ai";
import { z } from "zod";
import { getContextBudgetHardCeiling } from "@/common/utils/compaction/contextBudget";
import { ContextBudgetExceededError } from "./contextBudgetError";
import { estimateAssembledRequestTokensForModel } from "./contextBudgetCounting";
import { getTokenizerForModel } from "@/node/utils/main/tokenizer";
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE } from "@/common/constants/coderOAuth";
import { CONTEXT_BOUNDARY_KINDS } from "@/common/constants/contextBoundary";
import { MULTI_PROJECT_CONFIG_KEY } from "@/common/constants/multiProject";
import { EXPERIMENT_IDS, type ExperimentId } from "@/common/constants/experiments";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { addInterruptedSentinel } from "@/browser/utils/messages/modelMessageTransform";
import { buildWorkflowRunCardMessage } from "@/common/utils/workflowRunMessages";
import * as providerOptionsModule from "@/common/utils/ai/providerOptions";
import { ProvidersConfigStore, SecretsStore, type ProvidersConfig } from "@/node/config";
import { InitStateManager } from "./initStateManager";
import { ProviderModelFactory } from "./providerModelFactory";
import { ProviderService } from "./providerService";
import { StreamManager } from "./streamManager";
import { createTestHistoryService } from "./testHistoryService";
import {
  TurnRequestBuilder,
  assembleBudgetCheckedPromptPayload,
  prepareProviderRequestMessages,
  resolveBashVariant,
  resolveMuxProjectRootForHostFs,
  resolveXumToolScope,
  isRunningToolCall,
  type PrepareModelAttemptOptions,
} from "./turnRequestBuilder";
import { WorkspaceMcpOverridesService } from "./workspaceMcpOverridesService";
import { makeTestEffectRunner } from "./di/testEffectRunner";
import type { HostClock } from "@/node/utils/hostClock";
import type { EffectRunner } from "./di/effectRunner";
import { Ok } from "@/common/types/result";
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";

type TurnRequestBuilderDependencies = ConstructorParameters<typeof TurnRequestBuilder>[0];

async function createPreparationHarness(
  overrides: { runner?: EffectRunner; dependencies?: Partial<TurnRequestBuilderDependencies> } = {}
) {
  const testHistory = await createTestHistoryService();
  const { config, historyService } = testHistory;
  const providerService = new ProviderService(config);
  const providersConfigStore = new ProvidersConfigStore(config.rootDir);
  const streamManager = new StreamManager(
    historyService,
    undefined,
    () => providerService.getConfig(),
    () => undefined,
    overrides.runner
  );
  const builder = new TurnRequestBuilder({
    config,
    providersConfigStore,
    secretsStore: new SecretsStore(config.rootDir),
    historyService,
    initStateManager: new InitStateManager(config),
    providerService,
    providerModelFactory: new ProviderModelFactory(config, providerService),
    streamManager,
    workspaceMcpOverridesService: new WorkspaceMcpOverridesService(config),
    lastLlmRequestByWorkspace: new Map(),
    bindings: {},
    hostServices: {},
    runtimeFactory: nodeRuntimeFactory,
    emit: () => false,
    createAbortedTurnHandle: (messageId) => ({
      messageId,
      completion: Promise.resolve({ status: "aborted", abortReason: "startup" }),
    }),
    createSettledTurnHandle: (messageId, completion) => ({
      messageId,
      completion: Promise.resolve(completion),
    }),
    getWorkspaceMetadata: () => Promise.reject(new Error("not used by request preparation tests")),
    createWorkspaceRuntimeContext: () => {
      throw new Error("not used by request preparation tests");
    },
    isClaudeSkillsCompatEnabled: () => false,
    wrapToolsForDelegation: (_workspaceId, tools) => tools,
    durableEventJournalFor: () => {
      throw new Error("not used by request preparation tests");
    },
    shouldAllowLegacyInvalidWorkflowAgentOutputSchema: () => Promise.resolve(false),
    isStreaming: () => false,
    trackPendingDevToolsRunMetadata: () => undefined,
    ...overrides.dependencies,
  });
  return { ...testHistory, builder, providerService, providersConfigStore };
}

function preparationOptions(
  providersConfigSnapshot: ProvidersConfigMap,
  overrides: Partial<PrepareModelAttemptOptions> = {}
): PrepareModelAttemptOptions {
  const modelString = "anthropic:claude-sonnet-4-5";
  return {
    rawModelString: modelString,
    canonicalModelString: modelString,
    canonicalProviderName: "anthropic",
    effectiveModelString: modelString,
    optionsModelString: modelString,
    wireProviderName: "anthropic",
    effectiveThinkingLevel: "medium",
    minThinkingLevel: "off",
    providerRequestMessages: [createMuxMessage("user", "user", "continue")],
    muxProviderOptions: {},
    workspaceId: "workspace",
    truncationMode: undefined,
    providersConfigSnapshot,
    promptCacheScope: "project-scope",
    reasoningMode: undefined,
    ...overrides,
  };
}

afterEach(() => mock.restore());

describe("TurnRequestBuilder message preparation", () => {
  it.each([
    {
      name: "uses the latest valid reset boundary",
      messages: [
        createMuxMessage("old", "user", "old", { historySequence: 1 }),
        createMuxMessage("reset", "assistant", "", {
          historySequence: 2,
          contextBoundaryKind: CONTEXT_BOUNDARY_KINDS.RESET,
        }),
        createMuxMessage("latest", "user", "latest", { historySequence: 3 }),
      ],
      expected: ["latest"],
    },
    {
      name: "ignores malformed boundary metadata",
      messages: [
        createMuxMessage("before", "assistant", "before", { historySequence: 1 }),
        createMuxMessage("malformed", "assistant", "not a durable boundary", {
          historySequence: 2,
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 0,
        }),
        createMuxMessage("latest", "user", "latest", { historySequence: 3 }),
      ],
      expected: ["before", "malformed", "latest"],
    },
  ])("$name", ({ messages, expected }) => {
    const prepared = prepareProviderRequestMessages([...messages], "openai", "off");
    expect(prepared.providerRequestMessages.map((message) => message.id)).toEqual([...expected]);
  });

  it.each([
    { provider: "openai" as const, level: "off" as const, expected: ["latest"] },
    {
      provider: "anthropic" as const,
      level: "high" as const,
      expected: ["latest", "partial", "interrupted-partial"],
    },
  ])("prepares $provider fallback continuations", ({ provider, level, expected }) => {
    const partial: MuxMessage = {
      id: "partial",
      role: "assistant",
      metadata: { partial: true, historySequence: 2 },
      parts: [{ type: "reasoning", text: "unfinished" }],
    };
    const prepared = prepareProviderRequestMessages(
      [createMuxMessage("latest", "user", "continue"), partial],
      provider,
      level
    );
    expect(
      addInterruptedSentinel(prepared.providerRequestMessages).map((message) => message.id)
    ).toEqual([...expected]);
  });

  it("filters workflow display rows while preserving the provider-visible result", () => {
    const trigger = createMuxMessage("workflow-command", "user", "/review", {
      historySequence: 1,
      muxMetadata: {
        type: "workflow-trigger-display",
        rawCommand: "/review",
        commandPrefix: "/review",
        runId: "wfr_1",
      },
    });
    const card = buildWorkflowRunCardMessage(
      { name: "review", args: {} },
      { runId: "wfr_1", status: "running", result: null },
      2
    );
    card.metadata = {
      historySequence: 2,
      synthetic: true,
      uiVisible: true,
      muxMetadata: { type: "workflow-run-card-display", runId: "wfr_1" },
    };
    const result = createMuxMessage("workflow-result", "user", "result", {
      historySequence: 3,
      muxMetadata: {
        type: "workflow-result",
        rawCommand: "/review",
        commandPrefix: "/review",
        runId: "wfr_1",
      },
    });

    const prepared = prepareProviderRequestMessages(
      [trigger, card, result, createMuxMessage("next", "user", "continue")],
      "openai",
      "off"
    );
    expect(prepared.providerRequestMessages.map((message) => message.id)).toEqual([
      "workflow-result",
      "next",
    ]);
  });

  it.each([
    { keepRecentTail: true, expected: ["head", "compact"] },
    { keepRecentTail: false, expected: ["head", "tail", "compact"] },
  ])("prepares compaction requests with keepRecentTail=$keepRecentTail", (testCase) => {
    const request = createMuxMessage("compact", "user", "/compact", {
      historySequence: 3,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
        ...(testCase.keepRecentTail ? { keepRecentTail: { startHistorySequence: 2 } } : {}),
      },
    });
    const prepared = prepareProviderRequestMessages(
      [
        createMuxMessage("head", "user", "old", { historySequence: 1 }),
        createMuxMessage("tail", "user", "recent", { historySequence: 2 }),
        request,
      ],
      "openai",
      "off"
    );
    expect(prepared.providerRequestMessages.map((message) => message.id)).toEqual([
      ...testCase.expected,
    ]);
  });
});

describe("TurnRequestBuilder assembled preflight", () => {
  function options(modelString = "openai:custom-context-model") {
    return {
      history: [createMuxMessage("user", "user", "small user request")],
      systemMessage: "system instructions ".repeat(500),
      tools: {
        big_schema: tool({
          description: "schema ".repeat(1000),
          inputSchema: z.object({ value: z.string().describe("parameter ".repeat(1000)) }),
        }),
      },
      modelString,
      providerForMessages: "openai",
      effectiveThinkingLevel: "off" as const,
      effectiveAgentId: "exec",
      toolNamesForSentinel: ["big_schema"],
      workspaceId: "workspace",
      providersConfig: {
        openai: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          models: [
            { id: "custom-context-model", contextWindowTokens: 10000 },
            { id: "large-context-model", contextWindowTokens: 100000 },
          ],
        },
      },
    };
  }

  it("refuses a known over-ceiling assembled request with a typed error before dispatch", async () => {
    try {
      await assembleBudgetCheckedPromptPayload(options(), { enabled: true });
      throw new Error("Expected preflight refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ContextBudgetExceededError);
      if (!(error instanceof ContextBudgetExceededError)) throw error;
      expect(error.details.type).toBe("context_budget_exceeded");
      expect(error.details.model).toBe("openai:custom-context-model");
      expect(error.details.hardCeiling).toBe(getContextBudgetHardCeiling(10000));
      expect(error.details.estimate).toBeGreaterThan(error.details.hardCeiling);
    }
  });

  it("applies the claude-encoding correction only when Token Budget is on", async () => {
    // Same request and window for both encodings: its OpenAI-encoded estimate fits the 8100-token
    // ceiling, while the corrected claude-encoded estimate does not (#5219).
    const window = 10_800;
    const request = (modelString: string) => {
      const base = options(modelString);
      return {
        ...base,
        providersConfig: {
          ...base.providersConfig,
          openai: {
            ...base.providersConfig.openai,
            models: [{ id: "custom-context-model", contextWindowTokens: window }],
          },
          anthropic: {
            apiKeySet: true,
            isEnabled: true,
            isConfigured: true,
            models: [{ id: "custom-claude", contextWindowTokens: window }],
          },
        },
      };
    };
    const openai = await assembleBudgetCheckedPromptPayload(
      request("openai:custom-context-model"),
      {
        enabled: true,
      }
    );
    expect(openai.contextBudgetLimit).toBe(window);
    const refused = await assembleBudgetCheckedPromptPayload(request("anthropic:custom-claude"), {
      enabled: true,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ContextBudgetExceededError);
    // Token Budget off: no estimate gates the request, so it is sent unchanged.
    const off = await assembleBudgetCheckedPromptPayload(request("anthropic:custom-claude"), {
      enabled: false,
    });
    expect(off.contextBudgetLimit).toBeUndefined();
    expect(off.messages.length).toBeGreaterThan(0);
  });

  it("rechecks the target limit when a large-window primary falls back to a smaller model", async () => {
    const primary = await assembleBudgetCheckedPromptPayload(
      options("openai:large-context-model"),
      { enabled: true }
    );
    expect(primary.messages.length).toBeGreaterThan(0);
    const error = await assembleBudgetCheckedPromptPayload(options(), { enabled: true }).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(ContextBudgetExceededError);
  });

  it("uses the request-level auth route when checking the assembled context ceiling", async () => {
    const base = options("openai:gpt-6-astra");
    const request = {
      ...base,
      systemMessage: "x".repeat(1_500_000),
      providersConfig: {
        openai: {
          ...base.providersConfig.openai,
          codexOauthSet: true,
          codexOauthDefaultAuth: "oauth" as const,
        },
      },
    };
    const error = await assembleBudgetCheckedPromptPayload(request, { enabled: true }).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(ContextBudgetExceededError);
    const payload = await assembleBudgetCheckedPromptPayload(
      { ...request, openaiWireFormat: "chatCompletions" },
      { enabled: true, providerOptions: { openai: { wireFormat: "chatCompletions" } } }
    );
    expect(payload.messages.length).toBeGreaterThan(0);
  });

  it.each(["漢".repeat(10000), "🦊".repeat(4000), "a0b1c2d3e4f5".repeat(1500)])(
    "blocks token-dense assembled input that character estimation would admit",
    async (text) => {
      const request = {
        ...options(),
        systemMessage: "Short system",
        tools: {},
        history: [createMuxMessage("dense", "user", text)],
      };
      const error = await assembleBudgetCheckedPromptPayload(request, { enabled: true }).catch(
        (error: unknown) => error
      );
      expect(error).toBeInstanceOf(ContextBudgetExceededError);
      if (!(error instanceof ContextBudgetExceededError))
        throw new Error("Expected dense request refusal");
      expect(error.details.model).toBe(request.modelString);
      expect(error.details.estimate).toBeGreaterThan(error.details.hardCeiling);
      const fitting = await assembleBudgetCheckedPromptPayload(
        {
          ...request,
          history: [createMuxMessage("small", "user", "你好，简短问题。 Explain this function.")],
        },
        { enabled: true }
      );
      expect(fitting.messages.length).toBeGreaterThan(0);
    }
  );

  it.each(["inactive", "activated", "search-off"] as const)(
    "budgets only advertised catalog schemas (%s)",
    async (mode) => {
      const request = {
        ...options(),
        systemMessage: "Short system",
        tools: {
          tool_catalog_search: tool({
            description: "Search the catalog",
            inputSchema: z.object({}),
          }),
          mcp_large: tool({ description: "漢".repeat(10000), inputSchema: z.object({}) }),
        },
      };
      const prepared = prepareToolSearch({ tools: request.tools, mcpToolNames: ["mcp_large"] });
      expect(prepared.state).toBeDefined();
      if (mode === "activated") prepared.state!.activatedToolNames.add("mcp_large");
      const activeTools =
        mode === "search-off" ? undefined : computeActiveToolNames(prepared.state);
      const result = await assembleBudgetCheckedPromptPayload(
        { ...request, tools: prepared.tools },
        {
          enabled: true,
          activeTools,
        }
      ).catch((error: unknown) => error);
      if (mode === "inactive") {
        expect(result).not.toBeInstanceOf(Error);
        expect(result).toHaveProperty("tools.mcp_large");
      } else expect(result).toBeInstanceOf(ContextBudgetExceededError);
    }
  );

  it("leaves legacy behavior unchanged when the effective budget flag is disabled", async () => {
    const payload = await assembleBudgetCheckedPromptPayload(options(), { enabled: false });
    expect(payload.messages.length).toBeGreaterThan(0);
  });

  // #5286: turn-start stage decisions read E from the payload instead of counting it again.
  it("keeps the enforced estimate on the payload", async () => {
    const request = options("openai:large-context-model");
    const payload = await assembleBudgetCheckedPromptPayload(request, { enabled: true });
    expect(payload.contextBudgetEstimate).toBe(
      (await estimateAssembledRequestTokensForModel(payload, {
        model: request.modelString,
        modelContextLimit: payload.contextBudgetLimit,
      }))!.estimate
    );
    const off = await assembleBudgetCheckedPromptPayload(request, { enabled: false });
    expect(off.contextBudgetEstimate).toBeUndefined();
  });

  // #7662: after a completed reply, E is that reply's provider input plus the messages after it.
  it("anchors the enforced estimate to the newest reply's provider input", async () => {
    const base = options("openai:large-context-model");
    const reply = createMuxMessage("reply", "assistant", "done", {
      model: base.modelString,
      metadataModel: base.modelString,
      agentId: "exec",
      thinkingLevel: base.effectiveThinkingLevel,
      systemMessageTokens: 0,
      contextUsage: { inputTokens: 50_000, outputTokens: 10, totalTokens: 50_010 },
    });
    const request = {
      ...base,
      history: [createMuxMessage("earlier", "user", "earlier request"), reply, ...base.history],
    };
    const payload = await assembleBudgetCheckedPromptPayload(request, { enabled: true });
    const full = (await estimateAssembledRequestTokensForModel(payload, {
      model: request.modelString,
      modelContextLimit: payload.contextBudgetLimit,
    }))!.estimate;
    expect(full).toBeLessThan(50_000);
    expect(payload.contextBudgetTurnAnchor!.providerTokens).toBeGreaterThan(50_000);
    expect(payload.contextBudgetEstimate).toBeGreaterThan(
      payload.contextBudgetTurnAnchor!.providerTokens
    );
    // A compaction request's trim can drop rows the provider count holds.
    const compaction = await assembleBudgetCheckedPromptPayload(
      { ...request, compactionInputBudgetTokens: 90_000 },
      { enabled: true }
    );
    expect(compaction.contextBudgetTurnAnchor).toBeUndefined();
  });

  // #7662: the reply's systemMessageTokens counted the system message and its rows, so a system
  // message that grows by less than the retained rows still adds its growth.
  it("adds system growth when the earlier request also sent system rows", async () => {
    const opus = {
      ...options(),
      modelString: "anthropic:claude-opus-5-5",
      providerForMessages: "anthropic",
      routeProvider: "anthropic",
    };
    const stable = "stable instructions";
    const tail = `\n\n[Warning: ${"retained row ".repeat(300)}]`;
    const withSystem = (system: string, history: MuxMessage[]) =>
      assembleBudgetCheckedPromptPayload(
        { ...opus, history, systemMessage: system + tail, volatileSystemSuffixLength: tail.length },
        { enabled: true }
      );
    const u1 = createMuxMessage("u1", "user", "first");
    const a1 = createMuxMessage("a1", "assistant", "answer a1", {
      volatileSystemTail: { text: "\n\n[Warning: A]", placement: "system" },
    });
    const u2 = createMuxMessage("u2", "user", "second");
    const earlier = await withSystem(stable, [u1, a1, u2]);
    expect(earlier.sentSystem.rowsText).not.toBe("");
    const tokenizer = await getTokenizerForModel(opus.modelString);
    const reply = createMuxMessage("a2", "assistant", "answer a2", {
      model: opus.modelString,
      metadataModel: opus.modelString,
      agentId: "exec",
      routeProvider: "anthropic",
      thinkingLevel: opus.effectiveThinkingLevel,
      volatileSystemTail: { text: tail, placement: "row" },
      systemMessageTokens: await tokenizer.countTokens(
        earlier.sentSystem.message + earlier.sentSystem.rowsText
      ),
      contextUsage: { inputTokens: 50_000, outputTokens: 10, totalTokens: 50_010 },
    });
    const history = [u1, a1, u2, reply, createMuxMessage("u3", "user", "third")];
    const same = await withSystem(stable, history);
    expect(same.contextBudgetTurnAnchor!.providerTokens).toBe(50_000);
    const grown = await withSystem(`${stable} and more instructions`, history);
    expect(grown.contextBudgetTurnAnchor!.providerTokens).toBeGreaterThan(50_000);
  });
});

describe("TurnRequestBuilder MCP overrides deadline", () => {
  it("leaves MCPServerManager a positive reread budget when the turn's TestClock trails wall time", async () => {
    // MCPServerManager computes the reread budget as deadline - Date.now(). A deadline on the
    // TestClock (months behind wall time) would leave 0 ms, skip the mandatory reread and serve
    // closed, so the deadline reads the wall clock until #7282 moves both sides.
    const clock = makeTestEffectRunner();
    const getToolsForWorkspace = mock((_options: { overridesReadDeadlineAt?: number }) =>
      Promise.resolve({})
    );
    let readClock: HostClock | undefined;
    const metadata: WorkspaceMetadata = {
      id: "workspace",
      name: "workspace",
      projectName: "project",
      projectPath: "/tmp/project",
      runtimeConfig: { type: "local" },
    };
    const harness = await createPreparationHarness({
      runner: clock.runner,
      dependencies: {
        bindings: {
          mcpServerManager: { getToolsForWorkspace } as unknown as NonNullable<
            TurnRequestBuilderDependencies["bindings"]["mcpServerManager"]
          >,
        },
        workspaceMcpOverridesService: {
          getOverridesForWorkspace: (_workspaceId: string, options: { clock?: HostClock }) => {
            readClock = options.clock;
            return Promise.resolve({ overrides: undefined, authoritative: false });
          },
        } as unknown as WorkspaceMcpOverridesService,
        getWorkspaceMetadata: () => Promise.resolve(Ok(metadata)),
        createWorkspaceRuntimeContext: () =>
          Ok({
            runtime: { ensureReady: () => Promise.resolve({ ready: true }) },
            workspacePath: "/tmp/project",
          }) as unknown as ReturnType<
            TurnRequestBuilderDependencies["createWorkspaceRuntimeContext"]
          >,
      },
    });
    try {
      const started = await harness.builder.startWorkspaceMcpServers(
        "workspace",
        new AbortController().signal
      );

      expect(started).toBe(true);
      const deadline = getToolsForWorkspace.mock.calls[0]?.[0].overridesReadDeadlineAt;
      if (deadline == null) throw new Error("expected a non-authoritative reread deadline");
      expect(deadline - Date.now()).toBeGreaterThan(0);
      // The overrides read arms its timeout on the turn's TestClock, not on the Node clock.
      expect(readClock?.nowMs()).toBe(clock.hostClock.nowMs());
    } finally {
      await harness.cleanup();
      await clock.dispose();
    }
  });
});

describe("TurnRequestBuilder tool scope", () => {
  it.each([
    { projectPath: "/system", projectKind: "system" as const, expected: "global" },
    { projectPath: MULTI_PROJECT_CONFIG_KEY, projectKind: "system" as const, expected: "project" },
  ])("uses $expected scope for $projectPath", async ({ projectPath, projectKind, expected }) => {
    const { config, cleanup } = await createTestHistoryService();
    try {
      await config.editConfig((current) => {
        current.projects.set(projectPath, { workspaces: [], projectKind });
        return current;
      });
      const metadata: WorkspaceMetadata = {
        id: "workspace",
        name: "workspace",
        projectName: "project",
        projectPath,
        runtimeConfig: { type: "local" },
      };
      expect(resolveXumToolScope(config, metadata, projectPath).type).toBe(expected);
    } finally {
      await cleanup();
    }
  });
});

describe("resolveBashVariant", () => {
  const onlyEnabled =
    (...enabled: ExperimentId[]) =>
    (id: ExperimentId) =>
      enabled.includes(id);
  const allBut = (disabled: ExperimentId) => (id: ExperimentId) => id !== disabled;

  it("selects bash-only bash only with the bash-only experiment and XUM_TEST_BASH_ONLY_BASH=1", () => {
    const forced = { XUM_TEST_BASH_ONLY_BASH: "1" };
    expect(resolveBashVariant(onlyEnabled(EXPERIMENT_IDS.BASH_ONLY), forced)).toBe("bashOnly");

    expect(resolveBashVariant(onlyEnabled(), forced)).toBe("flat");
    expect(resolveBashVariant(allBut(EXPERIMENT_IDS.BASH_ONLY), forced)).toBe("flat");
    expect(resolveBashVariant(onlyEnabled(EXPERIMENT_IDS.BASH_ONLY), {})).toBe("flat");
    expect(
      resolveBashVariant(onlyEnabled(EXPERIMENT_IDS.BASH_ONLY), { XUM_TEST_BASH_ONLY_BASH: "0" })
    ).toBe("flat");
  });
});

describe("isRunningToolCall", () => {
  it("is true only for a tool call that has not ended in the stream of its own message", () => {
    const stream = { messageId: "m1", toolCompletionTimestamps: new Map([["done", 1]]) };
    expect(isRunningToolCall(stream, "m1", "running")).toBe(true);
    // A bash call that went to the background has ended as a tool call.
    expect(isRunningToolCall(stream, "m1", "done")).toBe(false);
    expect(isRunningToolCall(stream, "m2", "running")).toBe(false);
    expect(isRunningToolCall(undefined, "m1", "running")).toBe(false);
  });
});

describe("TurnRequestBuilder model attempt preparation", () => {
  it("merges saved Meta extras into the Responses SDK namespace", async () => {
    const harness = await createPreparationHarness();
    try {
      harness.providersConfigStore.saveProvidersConfig({
        meta: { modelParameters: { "*": { parallelToolCalls: false } } },
      });
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(harness.providerService.getConfig() ?? {}, {
          rawModelString: "meta:muse-wonder-1.0",
          canonicalModelString: "meta:muse-wonder-1.0",
          canonicalProviderName: "meta",
          effectiveModelString: "meta:muse-wonder-1.0",
          optionsModelString: "meta:muse-wonder-1.0",
          wireProviderName: "meta",
          routeProvider: "meta",
          effectiveThinkingLevel: "high",
        })
      );
      expect(prepared.providerOptions).toMatchObject({
        openai: { parallelToolCalls: false, reasoningEffort: "high", store: false },
      });
      expect(prepared.providerOptions).not.toHaveProperty("meta");
    } finally {
      await harness.cleanup();
    }
  });

  it("merges call settings and provider extras at the resolved namespace", async () => {
    const harness = await createPreparationHarness();
    try {
      harness.providersConfigStore.saveProvidersConfig({
        openai: {
          modelParameters: {
            "*": { temperature: 0.7, reasoning: { max_tokens: 4096 } },
          },
        },
      });
      spyOn(providerOptionsModule, "buildProviderOptions").mockReturnValue({
        openrouter: { reasoning: { effort: "high" } },
      });
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(harness.providerService.getConfig() ?? {}, {
          rawModelString: "openai:gpt-5.2",
          canonicalModelString: "openai:gpt-5.2",
          canonicalProviderName: "openai",
          effectiveModelString: "openrouter:openai/gpt-5.2",
          optionsModelString: "openai:gpt-5.2",
          wireProviderName: "openai",
          routeProvider: "openrouter",
        })
      );

      expect(prepared.resolvedOverrides.standard).toEqual({ temperature: 0.7 });
      expect(prepared.providerOptions).toEqual({
        openrouter: {
          reasoning: { effort: "high", max_tokens: 4096 },
        },
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("clamps thinking rebuilds and tracks the applied level", async () => {
    const harness = await createPreparationHarness();
    try {
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(harness.providerService.getConfig() ?? {}, {
          effectiveThinkingLevel: "medium",
          minThinkingLevel: "medium",
        })
      );

      expect(prepared.rebuildProviderOptionsForThinkingLevel("off")).toBeNull();
      const rebuilt = prepared.rebuildProviderOptionsForThinkingLevel("high");
      expect(rebuilt?.effectiveLevel).toBe("high");
      expect(rebuilt?.providerOptions.anthropic).toMatchObject({
        thinking: { type: "enabled", budgetTokens: 20000 },
      });
      expect(prepared.rebuildProviderOptionsForThinkingLevel("high")).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it("runs a mid-turn switch to 'off' on Sonnet 5.5 as low adaptive, not between_tools", async () => {
    // #5086: effort stays pinned for the conversation, and a mid-turn level change
    // is a change within it.
    const harness = await createPreparationHarness();
    try {
      const sonnet55 = "anthropic:claude-sonnet-5-5";
      const snapshot: ProvidersConfigMap = {
        anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true },
      };
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(snapshot, {
          rawModelString: sonnet55,
          canonicalModelString: sonnet55,
          effectiveModelString: sonnet55,
          optionsModelString: sonnet55,
          routeProvider: "anthropic",
          effectiveThinkingLevel: "medium",
        })
      );

      const rebuilt = prepared.rebuildProviderOptionsForThinkingLevel("off");
      expect(rebuilt?.effectiveLevel).toBe("low");
      expect(rebuilt?.providerOptions.anthropic).toMatchObject({
        thinking: { type: "adaptive", display: "summarized" },
        effort: "low",
      });
      // Already at low: "off" resolves to the same level, so nothing is rebuilt.
      expect(prepared.rebuildProviderOptionsForThinkingLevel("off")).toBeNull();
      // A pre-stream override (before any provider call) looks only at the history.
      const folded = prepared.computeRebuiltProviderOptions("off", "medium", true);
      expect(folded?.effectiveLevel).toBe("off");
      expect(folded?.providerOptions.anthropic).toMatchObject({
        thinking: { type: "between_tools" },
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("resolves a Sonnet 5.5 'off' override consumed before the first provider request as between_tools", async () => {
    // #5279: StreamManager can consume an override at step 0, after the pre-construction
    // fold but before any request; it must resolve as it would at turn start.
    const harness = await createPreparationHarness();
    try {
      const sonnet55 = "anthropic:claude-sonnet-5-5";
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(
          { anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true } },
          {
            rawModelString: sonnet55,
            canonicalModelString: sonnet55,
            effectiveModelString: sonnet55,
            optionsModelString: sonnet55,
            routeProvider: "anthropic",
            effectiveThinkingLevel: "medium",
          }
        )
      );

      const rebuilt = prepared.rebuildProviderOptionsForThinkingLevel("off", true);
      expect(rebuilt?.effectiveLevel).toBe("off");
      expect(rebuilt?.providerOptions.anthropic).toMatchObject({
        thinking: { type: "between_tools" },
        effort: "low",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it.each([
    { routeProvider: "openai" as const, hasCacheKey: true },
    { routeProvider: "coder" as const, hasCacheKey: false },
  ])("sets Chat Completions cache keys for $routeProvider routes", async (testCase) => {
    const harness = await createPreparationHarness();
    try {
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(
          { openai: { apiKeySet: true, isEnabled: true, isConfigured: true } },
          {
            rawModelString: "openai:gpt-6-luna",
            canonicalModelString: "openai:gpt-6-luna",
            canonicalProviderName: "openai",
            effectiveModelString: "openai:gpt-6-luna",
            optionsModelString: "openai:gpt-6-luna",
            wireProviderName: "openai",
            routeProvider: testCase.routeProvider,
            effectiveThinkingLevel: "off",
            muxProviderOptions: { openai: { wireFormat: "chatCompletions" } },
          }
        )
      );
      const openai = prepared.providerOptions.openai as Record<string, unknown>;
      expect(typeof openai.promptCacheKey === "string").toBe(testCase.hasCacheKey);
    } finally {
      await harness.cleanup();
    }
  });

  it.each([
    {
      name: "maps a cross-typed Coder instance to its Anthropic wire",
      rawConfig: {
        anthropic: { modelParameters: { "*": { anthropicKnob: "yes" } } },
        openai: { modelParameters: { "*": { openaiKnob: "no" } } },
      },
      snapshot: {
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          additionalProviders: [{ name: "openai", type: "anthropic" }],
        },
      },
      options: {
        rawModelString: "coder:openai/claude-opus-4-5",
        canonicalModelString: "openai:claude-opus-4-5",
        canonicalProviderName: "openai" as const,
        effectiveModelString: "coder:openai/claude-opus-4-5",
        optionsModelString: "coder:openai/claude-opus-4-5",
        wireProviderName: "anthropic",
        routeProvider: "coder" as const,
        coderSelectedInstance: { name: "openai", type: "anthropic" },
      },
      namespace: "anthropic",
      included: "anthropicKnob",
      excluded: "openaiKnob",
    },
    {
      name: "keeps unmappable Coder overrides gateway-scoped",
      rawConfig: {
        anthropic: { modelParameters: { "*": { anthropicKnob: "no" } } },
        coder: { modelParameters: { "*": { coderKnob: "yes" } } },
      },
      snapshot: {
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          discoveredProviders: [{ name: "anthropic", type: "openai-compat" }],
        },
      },
      options: {
        rawModelString: "coder:anthropic/gpt-5",
        canonicalModelString: "anthropic:gpt-5",
        canonicalProviderName: "anthropic" as const,
        effectiveModelString: "coder:anthropic/gpt-5",
        optionsModelString: "coder:anthropic/gpt-5",
        wireProviderName: "openai",
        routeProvider: "coder" as const,
        coderSelectedInstance: { name: "anthropic", type: "openai-compat" },
      },
      namespace: "openai",
      included: "coderKnob",
      excluded: "anthropicKnob",
    },
    {
      name: "merges extras where a google-typed Coder instance's client reads them",
      rawConfig: {
        google: { modelParameters: { "*": { googleKnob: "yes" } } },
        openai: { modelParameters: { "*": { openaiKnob: "no" } } },
      },
      snapshot: {
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          discoveredProviders: [{ name: "agents-google", type: "google" }],
          canonicalRoutes: { google: "agents-google" },
        },
      },
      options: {
        rawModelString: "google:gemini-4-carbon",
        canonicalModelString: "google:gemini-4-carbon",
        canonicalProviderName: "google" as const,
        effectiveModelString: "google:gemini-4-carbon",
        optionsModelString: "google:gemini-4-carbon",
        wireProviderName: "openai",
        routeProvider: "coder" as const,
      },
      namespace: CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE,
      included: "googleKnob",
      excluded: "openaiKnob",
    },
  ])("$name", async (testCase) => {
    const harness = await createPreparationHarness();
    try {
      harness.providersConfigStore.saveProvidersConfig(
        testCase.rawConfig as unknown as ProvidersConfig
      );
      const prepared = harness.builder.prepareModelAttempt(
        preparationOptions(
          testCase.snapshot as unknown as ProvidersConfigMap,
          testCase.options as Partial<PrepareModelAttemptOptions>
        )
      );
      const namespace = prepared.providerOptions[testCase.namespace] as Record<string, unknown>;
      expect(namespace[testCase.included]).toBe("yes");
      expect(namespace).not.toHaveProperty(testCase.excluded);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("resolveMuxProjectRootForHostFs", () => {
  const projectPath = "/home/user/projects/my-app";
  const workspacePath = "/home/user/.mux/src/my-app/feature-branch";

  function createMetadata(runtimeConfig: WorkspaceMetadata["runtimeConfig"]): WorkspaceMetadata {
    return {
      id: "workspace-id",
      name: "feature-branch",
      projectName: "my-app",
      projectPath,
      runtimeConfig,
    };
  }

  it("returns workspacePath for local runtime", () => {
    expect(resolveMuxProjectRootForHostFs(createMetadata({ type: "local" }), workspacePath)).toBe(
      workspacePath
    );
  });

  it("returns workspacePath for worktree runtime", () => {
    expect(
      resolveMuxProjectRootForHostFs(
        createMetadata({ type: "worktree", srcBaseDir: "/home/user/.mux/src" }),
        workspacePath
      )
    ).toBe(workspacePath);
  });

  it("returns workspacePath for devcontainer runtime", () => {
    expect(
      resolveMuxProjectRootForHostFs(
        createMetadata({ type: "devcontainer", configPath: ".devcontainer/devcontainer.json" }),
        workspacePath
      )
    ).toBe(workspacePath);
  });

  it("returns projectPath for ssh runtime", () => {
    expect(
      resolveMuxProjectRootForHostFs(
        createMetadata({
          type: "ssh",
          host: "remote",
          srcBaseDir: "/home/remote/.mux/src",
        }),
        "/remote/workspace/path"
      )
    ).toBe(projectPath);
  });

  it("returns projectPath for docker runtime", () => {
    expect(
      resolveMuxProjectRootForHostFs(
        createMetadata({ type: "docker", image: "ubuntu:22.04" }),
        "/src"
      )
    ).toBe(projectPath);
  });
});
