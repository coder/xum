import * as path from "node:path";
import { resolveTurnAnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import { getSendProviderOptions } from "@/common/utils/ai/chatServiceTier";
import { agentPluginHookService } from "./agentPlugins/hookService";
import { resolveAgentPluginsMcpContext } from "./agentPlugins/mcpConfig";
import { eventSpine, type RequestAssembleContext } from "./events/eventSpine";
import { sharedDurableEventJournal } from "@/node/utils/journal/durableEventJournal";
import { isWorkspaceProjectTrusted } from "@/node/utils/projectTrust";
import { prepareProviderRequestMessages } from "./turnContextAssembler";
import { addInterruptedSentinel } from "@/browser/utils/messages/modelMessageTransform";
import { streamText, wrapLanguageModel } from "ai";
import assert from "@/common/utils/assert";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage } from "@/common/types/message";
import { coerceThinkingLevel } from "@/common/types/thinking";
import {
  anthropicBetweenToolsRouteAvailable,
  buildProviderOptions,
  buildRequestHeaders,
  isAnthropic1MEffectivelyEnabled,
  resolveRequestProviderOptionsNamespaceKey,
} from "@/common/utils/ai/providerOptions";
import {
  assistantThinkingLevels,
  enforceThinkingPolicy,
  resolveBetweenToolsThinkingLevel,
} from "@/common/utils/thinking/policy";
import { sliceMessagesForProviderFromLatestContextBoundary } from "@/common/utils/messages/compactionBoundary";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import { buildCompactionMessageText } from "@/common/utils/compaction/compactionPrompt";
import { getEffectiveContextLimit } from "@/common/utils/compaction/contextLimit";
import { estimateMuxMessageTokens } from "@/common/utils/messages/messageTokenEstimate";
import { SUMMARIZER_INPUT_FRACTION } from "@/constants/continuousCompaction";
import type { Config } from "@/node/config";
import { resolveWorkspaceRootPath } from "@/node/runtime/runtimeHelpers";
import type { AgentSessionAIService } from "./agentSession";
import { resolveAgentForStream } from "./agentResolution";
import {
  resolveAgentBody,
  getSkipScopesAboveForKnownScope,
} from "./agentDefinitions/agentDefinitionsService";
import { resolveChainAgentCacheTtl } from "./agentDefinitions/resolveNodeAgentAiSettings";
import type { ContinuousCompactionContext } from "./continuousCompactor";
import { looksLikeRawJsonObject } from "./compactionHandler";
import { prepareMessagesForProvider, requireProviderRows } from "./messagePipeline";
import { runLanguageModelCleanup } from "./languageModelCleanup";
import type { SessionUsageService } from "./sessionUsageService";

/** A headless compact-agent call: no workspace stream or compaction request row. */
export async function summarizeContinuousCompaction(args: {
  workspaceId: string;
  config: Config;
  aiService: AgentSessionAIService;
  sessionUsageService?: Pick<SessionUsageService, "recordHeadlessUsage">;
  head: MuxMessage[];
  /**
   * Rows searched for the thinking-repair receipt: the whole segment, head included. Required
   * so a caller cannot silently fall back to the head alone (#5996).
   */
  receiptRows: MuxMessage[];
  signal: AbortSignal;
  context: ContinuousCompactionContext;
  baseOptions: SendMessageOptions;
  compactOptions: SendMessageOptions;
  /**
   * Re-verification run immediately before the provider call (model creation
   * above is a trust-revocation / quarantine window); false → no summary.
   */
  beforeDispatch?: () => Promise<boolean>;
}): Promise<{ text: string; model: string } | null> {
  args.signal.throwIfAborted();
  const providersConfig = args.aiService.getProvidersConfig();
  let options = args.compactOptions;
  const compactLimit = getEffectiveContextLimit(
    options.model,
    isAnthropic1MEffectivelyEnabled(options.model, options.providerOptions, providersConfig),
    providersConfig
  );
  const headTokens = args.head.reduce((total, row) => total + estimateMuxMessageTokens(row), 0);
  if (!compactLimit || headTokens > compactLimit * SUMMARIZER_INPUT_FRACTION) {
    // Do not truncate the head to fit a cheaper compact model: use the active
    // model's configured route, or leave the old compaction safety net in charge.
    options = args.baseOptions;
    if (headTokens > args.context.contextWindowTokens * SUMMARIZER_INPUT_FRACTION) return null;
  }
  const modelString = options.model;
  const initialThinkingLevel = enforceThinkingPolicy(
    modelString,
    coerceThinkingLevel(options.thinkingLevel) ?? "off",
    undefined,
    providersConfig
  );
  const metadata = await args.aiService.getWorkspaceMetadata(args.workspaceId);
  if (!metadata.success) throw new Error(metadata.error);
  args.signal.throwIfAborted();
  const runtimeFactory = args.aiService.runtimeFactory;
  const { runtime, workspacePath } = runtimeFactory.createRuntimeContextForWorkspace(metadata.data);
  const pluginContext = resolveAgentPluginsMcpContext(
    metadata.data,
    resolveWorkspaceRootPath(metadata.data, runtime)
  );
  const sessionDir = path.join(args.config.sessionsDir, args.workspaceId);
  await agentPluginHookService.ensureWorkspaceHooksForRequest({
    workspaceId: args.workspaceId,
    journal: sharedDurableEventJournal(sessionDir),
    xumHome: args.config.rootDir,
    projectRoot: pluginContext?.projectRoot,
    projectKey: pluginContext?.projectKey,
    projectTrusted: isWorkspaceProjectTrusted(args.config, metadata.data),
  });
  const sandboxEnv = await args.aiService.getWorkspaceSandboxEnv(metadata.data);
  args.signal.throwIfAborted();
  const cfg = args.config.loadConfigOrDefault();
  const agent = await resolveAgentForStream({
    workspaceId: args.workspaceId,
    metadata: metadata.data,
    runtime,
    workspacePath,
    runtimeFactory,
    requestedAgentId: "compact",
    disableWorkspaceAgents: options.disableWorkspaceAgents ?? false,
    callerToolPolicy: [{ regex_match: ".*", action: "disable" }],
    cfg,
    launchBound: args.aiService.sendResolutionConfig(args.workspaceId, undefined).launchBound,
    emitError: () => undefined,
    sandboxEnv,
  });
  if (!agent.success) throw new Error(`Cannot resolve compact agent: ${agent.error.type}`);
  // A summary is a Compact run, so it keeps Compact's prompt-cache TTL (its built-in 5m under a
  // global 1h) as a /compact turn does.
  const agentCacheTtl = resolveChainAgentCacheTtl(
    agent.data.effectiveAgentId,
    cfg.agentAiDefaults,
    agent.data.agentAiSettingsChain
  );
  const system = await resolveAgentBody(
    agent.data.agentDiscoveryRuntime,
    agent.data.agentDiscoveryPath,
    agent.data.agentDefinition.id,
    {
      skipScopesAbove: getSkipScopesAboveForKnownScope(agent.data.agentDefinition.scope),
      projectPluginsTrusted: agent.data.projectPluginsTrusted,
      runtimeFactory,
      sandboxEnv,
    }
  );
  args.signal.throwIfAborted();
  const created = await args.aiService.createModelWithPinnedOptions(modelString, {
    workspaceId: args.workspaceId,
    agentInitiated: true,
    thinkingLevel: initialThinkingLevel,
    // Summaries run at the chat's speed, not the provider-wide one.
    providerOptions: getSendProviderOptions(options),
    getAnthropicCacheTtlOverride: () => agentCacheTtl,
  });
  if (!created.success) throw new Error(`Cannot create compact model: ${created.error.type}`);
  try {
    args.signal.throwIfAborted();
    // Resolve Sonnet 5.5 "off" (between_tools or low adaptive, #5086) before message
    // preparation so the prepared messages and the provider options agree.
    const thinkingLevel = resolveBetweenToolsThinkingLevel(
      resolveModelForMetadata(
        created.data.optionsModelString,
        created.data.optionsProvidersConfig ?? null
      ),
      enforceThinkingPolicy(
        created.data.optionsModelString,
        coerceThinkingLevel(options.thinkingLevel) ?? "off",
        undefined,
        created.data.optionsProvidersConfig
      ),
      anthropicBetweenToolsRouteAvailable(
        created.data.optionsModelString,
        created.data.optionsRouteProvider,
        created.data.optionsProvidersConfig
      ),
      assistantThinkingLevels(sliceMessagesForProviderFromLatestContextBoundary(args.head))
    );
    const prepared = prepareProviderRequestMessages(
      args.head,
      created.data.wireProviderName,
      thinkingLevel
    );
    const providerOptions = buildProviderOptions(
      created.data.optionsModelString,
      thinkingLevel,
      // The provider-visible rows: buildProviderOptions re-runs the #5086 effort pin,
      // which must see the same boundary-sliced history as the resolution above.
      prepared.providerRequestMessages,
      undefined,
      created.data.optionsMuxProviderOptions,
      args.workspaceId,
      undefined,
      created.data.optionsProvidersConfig,
      created.data.optionsRouteProvider,
      undefined,
      options.reasoningMode
    );
    const messages = await prepareMessagesForProvider({
      messagesWithSentinel: requireProviderRows(
        addInterruptedSentinel(prepared.providerRequestMessages),
        "summarizeContinuousCompaction"
      ),
      replayReceiptMessages: args.receiptRows,
      effectiveAgentId: "compact",
      toolNamesForSentinel: [],
      postCompactionAttachments: null,
      providerForMessages: created.data.wireProviderName,
      effectiveThinkingLevel: thinkingLevel,
      modelString: created.data.optionsModelString,
      providersConfig: created.data.optionsProvidersConfig,
      // Routes without the Anthropic cache fetch wrapper, such as OpenRouter, send the markers
      // written here as they are, so they need the TTL a /compact turn's markers get.
      anthropicCacheTtl: resolveTurnAnthropicCacheTtl({
        agentCacheTtl,
        modelString: created.data.optionsModelString,
        providersConfig: created.data.optionsProvidersConfig,
        muxProviderOptions: created.data.optionsMuxProviderOptions,
        providerOptions,
      }),
      workspaceId: args.workspaceId,
      toolCallReplayNamespace: resolveRequestProviderOptionsNamespaceKey(
        created.data.wireProviderName,
        created.data.optionsModelString,
        created.data.optionsProvidersConfig,
        created.data.optionsRouteProvider
      ),
    });
    messages.push({
      role: "user",
      content: `${buildCompactionMessageText({})}\nThe most recent steps remain verbatim after this summary.`,
    });
    args.signal.throwIfAborted();
    const assembleContext: RequestAssembleContext = {
      workspaceId: args.workspaceId,
      modelString,
      systemMessage: system,
      tools: {},
    };
    if (eventSpine.hasMiddleware("request.assemble")) {
      await eventSpine.run("request.assemble", assembleContext);
    }
    args.signal.throwIfAborted();
    if (args.beforeDispatch != null && !(await args.beforeDispatch())) return null;
    assert(
      typeof created.data.model !== "string",
      "Pinned model creation must return a model instance"
    );
    const stream = streamText({
      // The SDK checks cancellation only after the next chunk. Piping with a
      // signal also cancels a provider that stalls while ignoring abortSignal.
      model: wrapLanguageModel({
        model: created.data.model,
        middleware: {
          specificationVersion: "v3",
          wrapStream: async ({ doStream }) => {
            const response = await doStream();
            return {
              ...response,
              stream: response.stream.pipeThrough(new TransformStream(), { signal: args.signal }),
            };
          },
        },
      }),
      system: assembleContext.systemMessage,
      tools: Object.keys(assembleContext.tools).length > 0 ? assembleContext.tools : undefined,
      messages,
      abortSignal: args.signal,
      providerOptions: providerOptions as NonNullable<
        Parameters<typeof streamText>[0]["providerOptions"]
      >,
      headers: buildRequestHeaders(
        created.data.optionsModelString,
        created.data.optionsMuxProviderOptions,
        args.workspaceId,
        created.data.optionsProvidersConfig,
        created.data.optionsRouteProvider
      ),
    });
    const text = (await stream.text).trim();
    const [usage, providerMetadata] = await Promise.all([stream.usage, stream.providerMetadata]);
    await args.sessionUsageService?.recordHeadlessUsage(
      args.workspaceId,
      modelString,
      usage,
      providerMetadata,
      {
        metadataModel: created.data.metadataModel,
        analyticsSource: "continuous-compaction",
      }
    );
    args.signal.throwIfAborted();
    assert(
      text.length > 0 && !looksLikeRawJsonObject(text),
      "Continuous compaction requires a prose summary"
    );
    return { text, model: modelString };
  } finally {
    runLanguageModelCleanup(created.data.model);
  }
}
