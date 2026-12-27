/**
 * Tests for provider options builder
 */

import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText } from "ai";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { createMuxMessage } from "@/common/types/message";
import type { ThinkingLevel } from "@/common/types/thinking";
import { createOpenAICachedSystemMessage } from "./cacheStrategy";
import { describe, test, expect, mock } from "bun:test";
import * as RealLogModule from "@/node/services/log";
import { restoreModulesAfterSuite } from "../../../../tests/ui/moduleMocks";
import { openaiDirectProviderOptionsAvailable } from "./openaiProviderOptionsAvailability";
import {
  buildProviderOptions,
  buildRequestHeaders,
  isAnthropic1MEffectivelyEnabled,
  openaiProModeAvailable,
  resolveProviderOptionsNamespaceKey,
  ANTHROPIC_1M_CONTEXT_HEADER,
  MUX_WORKSPACE_ID_HEADER,
  anthropicNativeWebFetchRouteAvailable,
} from "./providerOptions";

// Mock the log module to avoid console noise. The stub covers only what this file
// needs, so restore the real logger once the suite ends: bun keeps module mocks for
// every later file in the process, which then crashed on log.withFields/debug_obj.
restoreModulesAfterSuite([["@/node/services/log", { ...RealLogModule }]]);
void mock.module("@/node/services/log", () => ({
  log: {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  },
}));

describe("Meta Responses options", () => {
  test.each(["off", "low", "medium", "high", "xhigh", "max"] as const)(
    "preserves the supported effort for %s without leaking OpenAI-only controls",
    (thinking) => {
      const options = buildProviderOptions(
        "meta:muse-wonder-1.0",
        thinking,
        undefined,
        undefined,
        { openai: { serviceTier: "priority", store: true, wireFormat: "chatCompletions" } },
        "workspace-id"
      );
      expect(options).toEqual({
        openai: {
          forceReasoning: true,
          store: false,
          include: ["reasoning.encrypted_content"],
          reasoningEffort: thinking === "off" ? "low" : thinking,
          reasoningSummary: "auto",
        },
      });
    }
  );

  test("uses gateway options rather than direct Meta options when routed through OpenRouter", () => {
    const options = buildProviderOptions(
      "meta:muse-wonder-1.0",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openrouter"
    );
    expect(options).toHaveProperty("openrouter.reasoning.effort", "high");
    expect(options).not.toHaveProperty("openai");
  });
});

function createMockProvidersConfig(mappings: Record<string, string>): ProvidersConfigMap {
  const config: ProvidersConfigMap = {};

  for (const [customModelId, baseModelId] of Object.entries(mappings)) {
    const [provider, modelId] = customModelId.split(":", 2);
    if (!provider || !modelId) {
      continue;
    }

    const existingProviderConfig = config[provider];
    config[provider] = {
      apiKeySet: existingProviderConfig?.apiKeySet ?? false,
      isEnabled: existingProviderConfig?.isEnabled ?? true,
      isConfigured: existingProviderConfig?.isConfigured ?? true,
      models: [
        ...(existingProviderConfig?.models ?? []),
        { id: modelId, mappedToModel: baseModelId },
      ],
    };
  }

  return config;
}

describe("resolveProviderOptionsNamespaceKey", () => {
  test("maps direct Meta extras to OpenAI while preserving transforming gateway namespaces", () => {
    expect(resolveProviderOptionsNamespaceKey("meta")).toBe("openai");
    expect(resolveProviderOptionsNamespaceKey("meta", "meta")).toBe("openai");
    expect(resolveProviderOptionsNamespaceKey("meta", "openrouter")).toBe("openrouter");
  });

  test("merges Google Vertex AI extras into the namespace its thinking options use", () => {
    // Saved provider extras merge under this key; a Vertex model reads `googleVertex`
    // before `google`, so a split namespace would drop the thinking options or the extras.
    const thinkingOptions = buildProviderOptions("google-vertex:gemini-2.5-pro", "medium");
    expect(Object.keys(thinkingOptions)).toEqual([
      resolveProviderOptionsNamespaceKey("google-vertex"),
    ]);
    expect(resolveProviderOptionsNamespaceKey("google-vertex")).toBe("googleVertex");
  });

  test("returns the canonical provider for direct routing", () => {
    expect(resolveProviderOptionsNamespaceKey("openai")).toBe("openai");
  });

  test("returns the canonical provider for same-provider routing", () => {
    expect(resolveProviderOptionsNamespaceKey("openai", "openai")).toBe("openai");
  });

  test("returns the canonical provider for the passthrough Coder gateway", () => {
    expect(resolveProviderOptionsNamespaceKey("openai", "coder")).toBe("openai");
  });

  test("returns the route provider for non-passthrough OpenRouter routing", () => {
    expect(resolveProviderOptionsNamespaceKey("openai", "openrouter")).toBe("openrouter");
  });

  test("returns the route provider for non-passthrough Copilot routing", () => {
    expect(resolveProviderOptionsNamespaceKey("openai", "github-copilot")).toBe("github-copilot");
  });
});

const baseAnthropicOptions = {
  disableParallelToolUse: false,
  sendReasoning: true,
};

function anthropicProviderOptions(
  result: ReturnType<typeof buildProviderOptions>
): Record<string, unknown> {
  return (result as Record<string, unknown>).anthropic as Record<string, unknown>;
}

describe("buildProviderOptions - Anthropic", () => {
  describe("Opus 4.5 (effort parameter)", () => {
    for (const { model, thinking, budgetTokens, effort } of [
      { model: "claude-opus-4-5", thinking: "medium", budgetTokens: 10000, effort: "medium" },
      { model: "claude-opus-4-5-20251101", thinking: "high", budgetTokens: 20000, effort: "high" },
    ] as const) {
      test(`uses effort and thinking parameters for ${model}`, () => {
        expect(buildProviderOptions(`anthropic:${model}`, thinking)).toEqual({
          anthropic: {
            ...baseAnthropicOptions,
            thinking: { type: "enabled", budgetTokens },
            effort,
          },
        });
      });
    }

    test("should use effort 'low' with no thinking when off for Opus 4.5", () => {
      expect(buildProviderOptions("anthropic:claude-opus-4-5", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
    });

    // Opus 4.5 rejects effort max; the policy lists no xhigh or max for it, but a caller
    // that bypasses the policy must still get an effort the model takes.
    for (const thinking of ["xhigh", "max"] as const) {
      test(`sends effort high, not max, at ${thinking} for Opus 4.5`, () => {
        expect(
          anthropicProviderOptions(buildProviderOptions("anthropic:claude-opus-4-5", thinking))
        ).toMatchObject({ effort: "high", thinking: { type: "enabled" } });
      });
    }
  });

  // Non-native-xhigh adaptive models: xhigh falls back to "max" effort and
  // adaptive thinking carries no `display` field.
  for (const model of ["claude-opus-4-6", "claude-sonnet-4-6"] as const) {
    describe(`${model} (adaptive thinking + effort)`, () => {
      for (const { thinking, expectedThinking, effort } of [
        { thinking: "medium", expectedThinking: { type: "adaptive" }, effort: "medium" },
        { thinking: "xhigh", expectedThinking: { type: "adaptive" }, effort: "max" },
        { thinking: "off", expectedThinking: { type: "disabled" }, effort: "low" },
      ] as const) {
        test(`maps ${thinking} to ${effort} effort`, () => {
          const anthropic = anthropicProviderOptions(
            buildProviderOptions(`anthropic:${model}`, thinking)
          );

          if (thinking === "medium") {
            expect(anthropic.disableParallelToolUse).toBe(false);
            expect(anthropic.sendReasoning).toBe(true);
          }
          expect(anthropic.thinking).toEqual(expectedThinking);
          expect(anthropic.effort).toBe(effort);
        });
      }
    });
  }

  // Native-xhigh models (Opus 4.7+ / Sonnet 5+ / Haiku 5+): xhigh is a distinct native
  // effort and adaptive thinking requires `display: "summarized"` to return
  // thinking content. Haiku 5.5 rejects `budget_tokens` but accepts `disabled`, so it
  // must take this path rather than the budgetTokens path Haiku 4.5 still uses.
  for (const model of [
    "claude-opus-4-7",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-haiku-5-5",
  ] as const) {
    describe(`${model} (native xhigh effort + summarized display)`, () => {
      for (const { thinking, expectedThinking, effort } of [
        {
          thinking: "medium",
          expectedThinking: { type: "adaptive", display: "summarized" },
          effort: "medium",
        },
        {
          thinking: "xhigh",
          expectedThinking: { type: "adaptive", display: "summarized" },
          effort: "xhigh",
        },
        {
          thinking: "max",
          expectedThinking: { type: "adaptive", display: "summarized" },
          effort: "max",
        },
        { thinking: "off", expectedThinking: { type: "disabled" }, effort: "low" },
      ] as const) {
        test(`maps ${thinking} to ${effort} effort`, () => {
          const anthropic = anthropicProviderOptions(
            buildProviderOptions(`anthropic:${model}`, thinking)
          );

          expect(anthropic.thinking).toEqual(expectedThinking);
          expect(anthropic.effort).toBe(effort);
        });
      }
    });
  }

  describe("claude-fable-5 (Mythos-class: API rejects disabled thinking)", () => {
    test("maps medium to adaptive thinking like other adaptive models", () => {
      const anthropic = anthropicProviderOptions(
        buildProviderOptions("anthropic:claude-fable-5", "medium")
      );
      // Mythos-class models are native-xhigh tier, so adaptive thinking carries
      // the summarized display flag.
      expect(anthropic.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(anthropic.effort).toBe("medium");
      // Fable 5.1 rides the same Mythos-class wildcard matcher.
      const anthropic51 = anthropicProviderOptions(
        buildProviderOptions("anthropic:claude-fable-5-1", "medium")
      );
      expect(anthropic51.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(anthropic51.effort).toBe("medium");
      // Mythos 5.1 does too.
      const mythos51 = anthropicProviderOptions(
        buildProviderOptions("anthropic:claude-mythos-5-1", "medium")
      );
      expect(mythos51.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(mythos51.effort).toBe("medium");
      // Fable 5.2 and Mythos 5.2 too.
      for (const model of ["anthropic:claude-fable-5-2", "anthropic:claude-mythos-5-2"]) {
        const options = anthropicProviderOptions(buildProviderOptions(model, "medium"));
        expect(options.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(options.effort).toBe("medium");
      }
    });

    test("omits thinking instead of sending disabled when off", () => {
      // The API errors on `thinking: { type: "disabled" }` for Mythos-class models;
      // omitting the field lets it default to adaptive. "off" can still reach here
      // when no thinking level was provided upstream (defaults to off).
      expect(buildProviderOptions("anthropic:claude-fable-5", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      expect(buildProviderOptions("anthropic:claude-fable-5-1", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      expect(buildProviderOptions("anthropic:claude-mythos-5-1", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      expect(buildProviderOptions("anthropic:claude-fable-5-2", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      expect(buildProviderOptions("anthropic:claude-mythos-5-2", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      // Opus 5.5 rejects disabled thinking too (breaking change from Opus 5, which
      // keeps `{ type: "disabled" }` in the native-xhigh loop above).
      expect(buildProviderOptions("anthropic:claude-opus-5-5", "off")).toEqual({
        anthropic: { ...baseAnthropicOptions, effort: "low" },
      });
      expect(
        anthropicProviderOptions(buildProviderOptions("anthropic:claude-opus-5-5", "xhigh"))
      ).toMatchObject({ thinking: { type: "adaptive", display: "summarized" }, effort: "xhigh" });
    });
  });

  describe("Sonnet 5.5 'off' → between_tools (#5086)", () => {
    const sonnet55 = "anthropic:claude-sonnet-5-5";
    const directConfig = (
      overrides: Partial<NonNullable<ProvidersConfigMap["anthropic"]>> = {}
    ): ProvidersConfigMap => ({
      anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true, ...overrides },
    });
    const coderConfig: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [{ name: "anthropic", type: "anthropic" }],
      },
    };
    const coderInstance = (name: string, type: string): ProvidersConfigMap => ({
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [{ name, type }],
      },
    });
    const optionsFor = (
      model: string,
      level: Parameters<typeof buildProviderOptions>[1],
      config: ProvidersConfigMap | null | undefined,
      route: Parameters<typeof buildProviderOptions>[8]
    ) =>
      buildProviderOptions(
        model,
        level,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        config,
        route
      );
    const betweenTools = {
      anthropic: {
        disableParallelToolUse: false,
        sendReasoning: true,
        thinking: { type: "between_tools" },
        effort: "low",
      },
    } as const;

    test("sends between_tools only on routes that forward it verbatim", () => {
      const eligible: Array<
        [string, string, ProvidersConfigMap, Parameters<typeof optionsFor>[3]]
      > = [
        ["direct", sonnet55, directConfig(), "anthropic"],
        [
          "direct with a base URL",
          sonnet55,
          directConfig({ baseUrl: "https://gateway.example.com/v1" }),
          "anthropic",
        ],
        ["Coder gateway", "coder:anthropic/claude-sonnet-5-5", coderConfig, "coder"],
        ["canonical id routed through Coder", sonnet55, coderConfig, "coder"],
        [
          "custom-named anthropic-typed Coder instance",
          "coder:prod-claude/claude-sonnet-5-5",
          coderInstance("prod-claude", "anthropic"),
          "coder",
        ],
      ];
      for (const [label, model, config, route] of eligible) {
        expect({ label, options: optionsFor(model, "off", config, route) }).toEqual({
          label,
          options: betweenTools,
        });
      }

      // Everything else runs "off" exactly like "low" adaptive, the #4978 clamp.
      const ineligible: Array<
        [string, string, ProvidersConfigMap | null | undefined, Parameters<typeof optionsFor>[3]]
      > = [
        ["no resolved route", sonnet55, directConfig(), undefined],
        ["no providers config", sonnet55, null, "anthropic"],
        [
          "custom Anthropic-compatible provider",
          "my-claude:claude-sonnet-5-5",
          {
            "my-claude": {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              providerType: "anthropic-messages",
            },
          } as unknown as ProvidersConfigMap,
          undefined,
        ],
        ["OpenRouter", "openrouter:anthropic/claude-sonnet-5-5", directConfig(), "openrouter"],
        ["Bedrock", "bedrock:anthropic.claude-sonnet-5-5", directConfig(), "bedrock"],
        // The Coder route allows only an instance whose type is exactly "anthropic".
        [
          "bedrock-typed Coder instance",
          "coder:bedrock/anthropic.claude-sonnet-5-5",
          coderInstance("bedrock", "bedrock"),
          "coder",
        ],
        [
          "canonical id routed to a bedrock-typed Coder instance",
          sonnet55,
          coderInstance("anthropic", "bedrock"),
          "coder",
        ],
        [
          "unknown-typed Coder instance",
          "coder:prod-claude/claude-sonnet-5-5",
          coderInstance("prod-claude", "future-type"),
          "coder",
        ],
        [
          "Coder instance with no type",
          "coder:prod-claude/claude-sonnet-5-5",
          {
            coder: {
              apiKeySet: false,
              isEnabled: true,
              isConfigured: true,
              discoveredProviders: [{ name: "prod-claude" }],
            },
          } as unknown as ProvidersConfigMap,
          "coder",
        ],
      ];
      for (const [label, model, config, route] of ineligible) {
        expect({ label, options: optionsFor(model, "off", config, route) }).toEqual({
          label,
          options: optionsFor(model, "low", config, route),
        });
      }
    });

    test("sends the same off for a Bedrock id as for the plain id of one model", () => {
      // A bedrock-typed Coder instance lists Bedrock's own ids. Xum once read
      // `claude-sonnet-5-5-v1:0` as another model and built `disabled`, which the Anthropic
      // SDK rewrote to between_tools on a route that does not take it.
      const config = coderInstance("bedrock", "bedrock");
      for (const model of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
        const plain = optionsFor(`coder:bedrock/${model}`, "off", config, "coder");
        for (const bedrockId of [`anthropic.${model}-v1:0`, `us.anthropic.${model}-v1`]) {
          expect({
            bedrockId,
            options: optionsFor(`coder:bedrock/${bedrockId}`, "off", config, "coder"),
          }).toEqual({ bedrockId, options: plain });
        }
      }
      // Sonnet 5.5 off on this route runs as low adaptive; Opus 5.5 off omits `thinking`.
      expect(optionsFor("coder:bedrock/claude-sonnet-5-5", "off", config, "coder")).toEqual(
        optionsFor("coder:bedrock/claude-sonnet-5-5", "low", config, "coder")
      );
      expect(
        anthropicProviderOptions(
          optionsFor("coder:bedrock/claude-opus-5-5", "off", config, "coder")
        ).thinking
      ).toBeUndefined();
    });

    test("pins the effort for headless callers that pass the history", () => {
      const earlierHigh = [
        createMuxMessage("u", "user", "question"),
        createMuxMessage("a", "assistant", "answer", { thinkingLevel: "high" }),
      ];
      expect(
        buildProviderOptions(
          sonnet55,
          "off",
          earlierHigh,
          undefined,
          undefined,
          undefined,
          undefined,
          directConfig(),
          "anthropic"
        )
      ).toEqual(optionsFor(sonnet55, "low", directConfig(), "anthropic"));
    });

    test("the SDK sends the between_tools shape", async () => {
      const bodies: Array<Record<string, unknown>> = [];
      const captureFetch = Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
          bodies.push(JSON.parse(init.body) as Record<string, unknown>);
          const content = [{ type: "text", text: "ok" }];
          const usage = { input_tokens: 1, output_tokens: 1 };
          return Promise.resolve(
            Response.json({ id: "m", type: "message", role: "assistant", content, usage })
          );
        },
        { preconnect: fetch.preconnect.bind(fetch) }
      );
      const send = async (level: "off" | "low") => {
        await generateText({
          model: createAnthropic({ apiKey: "test", fetch: captureFetch })("claude-sonnet-5-5"),
          prompt: "Return ok.",
          providerOptions: optionsFor(sonnet55, level, directConfig(), "anthropic") as Parameters<
            typeof generateText
          >[0]["providerOptions"],
          maxRetries: 0,
        });
        const body = bodies[bodies.length - 1];
        return { thinking: body.thinking, outputConfig: body.output_config };
      };

      // No display, budget_tokens or block_binding: the API rejects each with it.
      expect(await send("off")).toEqual({
        thinking: { type: "between_tools" },
        outputConfig: { effort: "low" },
      });
      expect(await send("low")).toEqual({
        thinking: {
          type: "adaptive",
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
        outputConfig: { effort: "low" },
      });
    });
  });

  describe("thinking block binding", () => {
    const dropBlock = { prefixMismatchBehavior: "drop_block" };
    const directConfig = (
      overrides: Partial<NonNullable<ProvidersConfigMap["anthropic"]>> = {}
    ): ProvidersConfigMap => ({
      anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true, ...overrides },
    });
    const thinkingFor = (
      model: string,
      options: {
        config?: ProvidersConfigMap | null;
        route?: Parameters<typeof buildProviderOptions>[8];
        disableBetaFeatures?: boolean;
      } = {}
    ): Record<string, unknown> =>
      anthropicProviderOptions(
        buildProviderOptions(
          model,
          "high",
          undefined,
          undefined,
          options.disableBetaFeatures ? { anthropic: { disableBetaFeatures: true } } : undefined,
          undefined,
          undefined,
          options.config === undefined ? directConfig() : options.config,
          "route" in options ? options.route : "anthropic"
        )
      ).thinking as Record<string, unknown>;

    test("drops invalidated blocks for prefix-binding models on the direct Anthropic API", () => {
      for (const model of [
        "claude-opus-5-6",
        "claude-sonnet-5-6",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        "claude-fable-5-1",
        // Fable 5.2, Mythos 5.2 and Mythos 5.1 run the prefix check on every account.
        "claude-fable-5-2",
        "claude-mythos-5-2",
        "claude-mythos-5-1",
      ]) {
        expect(thinkingFor(`anthropic:${model}`)).toEqual({
          type: "adaptive",
          display: "summarized",
          blockBinding: dropBlock,
        });
      }
      expect(
        thinkingFor("anthropic:claude-opus-5-5", {
          config: directConfig({ baseUrl: "https://api.anthropic.com/v1" }),
        })
      ).toMatchObject({ blockBinding: dropBlock });
    });

    test("drops invalidated blocks on an anthropic-typed Coder AI Gateway instance", () => {
      // The Coder AI Gateway forwards the beta header and block_binding to the
      // Anthropic API (and converts both for Bedrock). Without drop_block, every
      // prefix change (an app restart reconnecting MCP servers, a plugin update)
      // costs one 400 plus a full retry per conversation.
      const coderInstance = (
        name: string,
        type: string,
        extra: Record<string, unknown> = {}
      ): ProvidersConfigMap =>
        ({
          coder: {
            apiKeySet: false,
            isEnabled: true,
            isConfigured: true,
            discoveredProviders: [{ name, type }],
            ...extra,
          },
        }) as unknown as ProvidersConfigMap;
      const eligible: Array<[string, string, ProvidersConfigMap]> = [
        [
          "gateway-scoped id",
          "coder:anthropic/claude-opus-5-5",
          coderInstance("anthropic", "anthropic"),
        ],
        [
          "canonical id routed to a custom-named instance",
          "anthropic:claude-opus-5-5",
          coderInstance("claude-aws-us-east-2", "anthropic", {
            canonicalRoutes: { anthropic: "claude-aws-us-east-2" },
          }),
        ],
      ];
      for (const [label, model, config] of eligible) {
        expect({ label, thinking: thinkingFor(model, { config, route: "coder" }) }).toEqual({
          label,
          thinking: { type: "adaptive", display: "summarized", blockBinding: dropBlock },
        });
      }

      const ineligible: Array<[string, string, Parameters<typeof thinkingFor>[1]]> = [
        [
          "bedrock-typed instance",
          "coder:bedrock/anthropic.claude-opus-5-5",
          { config: coderInstance("bedrock", "bedrock"), route: "coder" },
        ],
        [
          "canonical id routed to a bedrock-typed instance",
          "anthropic:claude-opus-5-5",
          { config: coderInstance("anthropic", "bedrock"), route: "coder" },
        ],
        [
          "request beta opt-out",
          "coder:anthropic/claude-opus-5-5",
          {
            config: coderInstance("anthropic", "anthropic"),
            route: "coder",
            disableBetaFeatures: true,
          },
        ],
      ];
      for (const [label, model, options] of ineligible) {
        expect({ label, thinking: thinkingFor(model, options) }).toEqual({
          label,
          thinking: { type: "adaptive", display: "summarized" },
        });
      }

      // The backend's `providers.anthropic.disableBetaFeatures` (ZDR) is
      // authoritative for Coder Anthropic instances too: persisted request
      // options that say `false` must not re-enable the beta.
      const zdrConfig = {
        ...coderInstance("anthropic", "anthropic"),
        anthropic: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: false,
          disableBetaFeatures: true,
        },
      } as unknown as ProvidersConfigMap;
      for (const model of ["coder:anthropic/claude-opus-5-5", "anthropic:claude-opus-5-5"]) {
        const thinking = anthropicProviderOptions(
          buildProviderOptions(
            model,
            "high",
            undefined,
            undefined,
            { anthropic: { disableBetaFeatures: false } },
            undefined,
            undefined,
            zdrConfig,
            "coder"
          )
        ).thinking;
        expect({ model, thinking }).toEqual({
          model,
          thinking: { type: "adaptive", display: "summarized" },
        });
      }
    });

    test("leaves models that do not bind thinking to the prefix unchanged", () => {
      for (const model of [
        "claude-opus-5",
        "claude-sonnet-5",
        "claude-fable-5",
        "claude-mythos-5",
      ]) {
        expect(thinkingFor(`anthropic:${model}`)).not.toHaveProperty("blockBinding");
      }
    });

    test("fails closed on routes that may not forward the beta header", () => {
      const cases: Array<[string, Parameters<typeof thinkingFor>[1]]> = [
        ["no resolved route", { route: undefined }],
        ["no providers config", { config: null }],
        ["config base URL", { config: directConfig({ baseUrl: "https://llm.example.com/v1" }) }],
        [
          "env base URL",
          {
            config: directConfig({
              baseUrlSource: "env",
              baseUrlResolved: "https://llm.example.com",
            }),
          },
        ],
        ["config beta opt-out", { config: directConfig({ disableBetaFeatures: true }) }],
        ["request beta opt-out", { disableBetaFeatures: true }],
      ];
      for (const [label, options] of cases) {
        const thinking = thinkingFor("anthropic:claude-opus-5-5", options);
        expect({ label, thinking }).toEqual({
          label,
          thinking: { type: "adaptive", display: "summarized" },
        });
      }
    });

    test("the SDK sends block_binding with its beta header only when eligible", async () => {
      const captured: Array<{ body: Record<string, unknown>; beta: string | null }> = [];
      const captureFetch = Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected a JSON request body");
          }
          captured.push({
            body: JSON.parse(init.body) as Record<string, unknown>,
            beta: new Headers(init.headers).get("anthropic-beta"),
          });
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "msg_test",
                type: "message",
                role: "assistant",
                model: "claude-opus-5-5",
                content: [{ type: "text", text: "ok" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          );
        },
        { preconnect: fetch.preconnect.bind(fetch) }
      );
      const model = createAnthropic({ apiKey: "test", fetch: captureFetch })("claude-opus-5-5");
      for (const route of ["anthropic", undefined] as const) {
        await generateText({
          model,
          prompt: "Return ok.",
          providerOptions: buildProviderOptions(
            "anthropic:claude-opus-5-5",
            "high",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            directConfig(),
            route
          ) as Parameters<typeof generateText>[0]["providerOptions"],
          maxRetries: 0,
        });
      }

      expect(captured).toHaveLength(2);
      expect(captured[0].body.thinking).toMatchObject({
        type: "adaptive",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      });
      expect(captured[0].beta).toContain("thinking-binding-controls-2026-08-01");
      expect(captured[1].body.thinking).not.toHaveProperty("block_binding");
      expect(captured[1].beta ?? "").not.toContain("thinking-binding-controls");
    });
  });

  describe("Other Anthropic models (thinking/budgetTokens)", () => {
    for (const { model, thinking, budgetTokens } of [
      { model: "claude-sonnet-4-5", thinking: "medium", budgetTokens: 10000 },
      { model: "claude-opus-4-1", thinking: "high", budgetTokens: 20000 },
      { model: "claude-haiku-4-5", thinking: "low", budgetTokens: 4000 },
    ] as const) {
      test(`should use thinking.budgetTokens for ${model}`, () => {
        expect(buildProviderOptions(`anthropic:${model}`, thinking)).toEqual({
          anthropic: {
            ...baseAnthropicOptions,
            thinking: { type: "enabled", budgetTokens },
          },
        });
      });
    }

    test("should omit thinking when thinking is off for non-Opus 4.5", () => {
      expect(buildProviderOptions("anthropic:claude-sonnet-4-5", "off")).toEqual({
        anthropic: baseAnthropicOptions,
      });
    });
  });

  describe("Anthropic cache TTL overrides", () => {
    for (const { name, model, thinking, cacheTtl, expected } of [
      {
        name: "should omit top-level cacheControl even when cache TTL is configured",
        model: "claude-sonnet-4-5",
        thinking: "off",
        cacheTtl: "1h",
        expected: baseAnthropicOptions,
      },
      {
        name: "should preserve Opus 4.6 reasoning options without top-level cacheControl",
        model: "claude-opus-4-6",
        thinking: "medium",
        cacheTtl: "5m",
        expected: { ...baseAnthropicOptions, thinking: { type: "adaptive" }, effort: "medium" },
      },
    ] as const) {
      test(name, () => {
        expect(
          buildProviderOptions(`anthropic:${model}`, thinking, undefined, undefined, {
            anthropic: { cacheTtl },
          })
        ).toEqual({ anthropic: expected });
      });
    }
  });

  describe("disableBetaFeatures", () => {
    for (const disableBetaFeatures of [true, false] as const) {
      test(`keeps omitting top-level cacheControl when disableBetaFeatures is ${disableBetaFeatures}`, () => {
        const anthropic = anthropicProviderOptions(
          buildProviderOptions("anthropic:claude-sonnet-4-5", "medium", undefined, undefined, {
            anthropic: { cacheTtl: "1h", disableBetaFeatures },
          })
        );

        expect(anthropic.cacheControl).toBeUndefined();
        expect(anthropic.sendReasoning).toBe(true);
      });
    }
  });
});

describe("buildProviderOptions - mappedToModel resolution", () => {
  // The OpenAI SDK decides from the wire id whether a model reasons and drops the
  // whole `reasoning` object for an id it does not know, such as a mapped name's.
  test("a mapped GPT name's request reasons like its target's", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const captureFetch: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>
        );
        return Promise.resolve(new Response("{}", { status: 400 }));
      },
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    const providersConfig: ProvidersConfigMap = {
      openai: {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
        models: [{ id: "team-sol", mappedToModel: "openai:gpt-6.2-sol" }],
      },
    };
    for (const wireId of ["team-sol", "gpt-6.2-sol"]) {
      const options = buildProviderOptions(
        `openai:${wireId}`,
        "max",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        providersConfig,
        "openai"
      );
      await generateText({
        model: createOpenAI({ apiKey: "test", fetch: captureFetch }).responses(wireId),
        prompt: "Return ok.",
        providerOptions: options as Parameters<typeof generateText>[0]["providerOptions"],
        maxRetries: 0,
      }).catch(() => undefined);
    }
    expect(bodies).toHaveLength(2);
    expect(bodies[0].reasoning).toEqual({ effort: "max", summary: "detailed" });
    expect(bodies[0].reasoning).toEqual(bodies[1].reasoning);
  });

  test("resolves custom alias to claude-sonnet-4-5 for thinking budget", () => {
    const providersConfig = createMockProvidersConfig({
      "anthropic:claude/sonnet": "anthropic:claude-sonnet-4-5-20250514",
    });

    const result = buildProviderOptions(
      "anthropic:claude/sonnet",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      providersConfig
    );

    expect(result).toEqual({
      anthropic: {
        disableParallelToolUse: false,
        sendReasoning: true,
        thinking: {
          type: "enabled",
          budgetTokens: 10000,
        },
      },
    });
  });

  test("resolves custom alias to claude-opus-4-6 for adaptive thinking", () => {
    const providersConfig = createMockProvidersConfig({
      "anthropic:claude/opus": "anthropic:claude-opus-4-6-20260219",
    });

    const result = buildProviderOptions(
      "anthropic:claude/opus",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      providersConfig
    );
    const anthropic = (result as Record<string, unknown>).anthropic as Record<string, unknown>;

    expect(anthropic.thinking).toEqual({ type: "adaptive" });
    expect(anthropic.effort).toBe("high");
  });

  test("works without providersConfig (backward compat)", () => {
    const result = buildProviderOptions("anthropic:claude-sonnet-4-5-20250514", "medium");

    expect(result).toEqual({
      anthropic: {
        disableParallelToolUse: false,
        sendReasoning: true,
        thinking: {
          type: "enabled",
          budgetTokens: 10000,
        },
      },
    });
  });

  test("buildRequestHeaders resolves alias for 1M beta context header", () => {
    const providersConfig = createMockProvidersConfig({
      "anthropic:claude/sonnet": "anthropic:claude-sonnet-4-5-20250929",
    });

    const result = buildRequestHeaders(
      "anthropic:claude/sonnet",
      { anthropic: { use1MContext: true } },
      undefined,
      providersConfig
    );

    expect(result).toEqual({ "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER });
  });
});

describe("Coder gateway-scoped models (wire-canonical option building)", () => {
  // coder:<instance>/<model> strings that stay gateway-scoped (custom-named
  // instances, non-canonical types) must build the same options/headers as
  // the identical model on a default-named instance: the wire is derived
  // from the instance's TYPE, not the "coder" prefix.
  const coderProvidersConfig: ProvidersConfigMap = {
    coder: {
      apiKeySet: false,
      isEnabled: true,
      isConfigured: true,
      discoveredProviders: [
        { name: "prod-anthropic", type: "anthropic" },
        { name: "llm-proxy", type: "openai-compat" },
      ],
    },
  };

  test("custom-named anthropic instance gets Anthropic thinking options", () => {
    const viaCustom = buildProviderOptions(
      "coder:prod-anthropic/claude-opus-4-5",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coderProvidersConfig,
      "coder"
    );
    const viaDefault = buildProviderOptions(
      "coder:anthropic/claude-opus-4-5",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coderProvidersConfig,
      "coder"
    );
    expect(viaCustom).toEqual(viaDefault);
    expect(viaCustom).toHaveProperty("anthropic");
  });

  test("openai-compat instance gets OpenAI-shaped options, not none", () => {
    const options = buildProviderOptions(
      "coder:llm-proxy/gpt-5",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coderProvidersConfig,
      "coder"
    );
    expect(options).toHaveProperty("openai");
  });

  test("user-declared additionalProviders resolve the wire too", () => {
    const options = buildProviderOptions(
      "coder:wif-anthropic/claude-opus-4-5",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          additionalProviders: [{ name: "wif-anthropic", type: "anthropic" }],
        },
      },
      "coder"
    );
    expect(options).toHaveProperty("anthropic");
  });

  describe("google-typed instances send Gemini thinking_config, not reasoning_effort", () => {
    // Gemini's OpenAI compatibility layer emits thoughts only for an explicit
    // include_thoughts and rejects reasoning_effort alongside thinking_config.
    const config: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [
          { name: "agents-google", type: "google" },
          { name: "gemini-proxy", type: "openai-compat" },
        ],
        canonicalRoutes: { google: "agents-google" },
      },
    };
    const build = (modelString: string, thinking: ThinkingLevel): Record<string, unknown> =>
      buildProviderOptions(
        modelString,
        thinking,
        undefined,
        undefined,
        { openai: { wireFormat: "chatCompletions" } },
        undefined,
        undefined,
        config,
        "coder"
      );
    const thinkingConfig = (value: Record<string, unknown>): Record<string, unknown> => ({
      coderGoogle: { extra_body: { google: { thinking_config: value } } },
    });

    const cases: Array<{ model: string; thinking: ThinkingLevel; expected: unknown }> = [
      {
        model: "gemini-4-carbon",
        thinking: "high",
        expected: thinkingConfig({ include_thoughts: true, thinking_level: "high" }),
      },
      {
        model: "gemini-4-carbon",
        thinking: "max",
        expected: thinkingConfig({ include_thoughts: true, thinking_level: "high" }),
      },
      {
        model: "gemini-4-neon",
        thinking: "xhigh",
        expected: thinkingConfig({ include_thoughts: true, thinking_level: "xhigh" }),
      },
      {
        model: "gemini-2.5-pro",
        thinking: "high",
        expected: thinkingConfig({ include_thoughts: true, thinking_budget: 16384 }),
      },
      {
        model: "gemini-3-pro",
        thinking: "off",
        expected: thinkingConfig({ include_thoughts: true, thinking_level: "low" }),
      },
      {
        model: "gemini-3-flash",
        thinking: "off",
        expected: thinkingConfig({ thinking_level: "minimal" }),
      },
      {
        model: "gemini-3.8-flash",
        thinking: "off",
        expected: thinkingConfig({ include_thoughts: true, thinking_level: "low" }),
      },
    ];
    test.each(cases)("$model at $thinking", ({ model, thinking, expected }) => {
      const canonical = build(`google:${model}`, thinking);
      expect(canonical).toEqual(expected as Record<string, unknown>);
      expect(build(`coder:agents-google/${model}`, thinking)).toEqual(canonical);
    });

    test("an openai-compat instance fronting Gemini keeps OpenAI options", () => {
      expect(build("coder:gemini-proxy/gemini-4-carbon", "high")).toMatchObject({
        openai: { reasoningEffort: "high" },
      });
    });
  });

  test("unknown instance names build no options", () => {
    const options = buildProviderOptions(
      "coder:mystery/some-model",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coderProvidersConfig,
      "coder"
    );
    expect(options).toEqual({});
  });

  test("custom-named anthropic instance gets the 1M beta header", () => {
    const headers = buildRequestHeaders(
      "coder:prod-anthropic/claude-sonnet-4-5",
      { anthropic: { use1MContext: true } },
      undefined,
      coderProvidersConfig,
      "coder"
    );
    expect(headers).toEqual({ "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER });
  });

  test("bedrock-typed instance resolves 1M capability through its metadata identity", () => {
    // The wire-canonical string mangles metadata-divergent instances
    // (anthropic:anthropic.claude-* fails the anchored Claude patterns);
    // capability must resolve from the raw identity via the instance type
    // (bedrock:anthropic.claude-* → anthropic:claude-*), with intent keyed
    // by the raw string like the UI's per-model toggles.
    const config: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [{ name: "bedrock", type: "bedrock" }],
      },
    };
    const headers = buildRequestHeaders(
      "coder:bedrock/anthropic.claude-sonnet-4-5",
      {
        anthropic: { use1MContextModels: ["coder:bedrock/anthropic.claude-sonnet-4-5"] },
      },
      undefined,
      config,
      "coder"
    );
    expect(headers).toEqual({ "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER });
  });

  test("non-Anthropic wires never get the 1M beta header", () => {
    // A vercel-typed instance maps Claude vendor models to anthropic:* for
    // metadata, but speaks openai-chat on the wire: the anthropic-beta header
    // cannot be carried, so 1M intent must not attach it.
    const config: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [{ name: "vercel", type: "vercel" }],
      },
    };
    const headers = buildRequestHeaders(
      "coder:vercel/anthropic/claude-sonnet-4-5",
      {
        anthropic: { use1MContextModels: ["coder:vercel/anthropic/claude-sonnet-4-5"] },
      },
      undefined,
      config,
      "coder"
    );
    expect(headers).toBeUndefined();
  });

  describe("bedrock-typed instance serving OpenAI-namespaced models", () => {
    // Mantle keeps openai.<model> on the wire, so the SDK cannot classify the
    // model as reasoning from its ID and Mantle only accepts summary "auto".
    const mantleConfig: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        additionalProviders: [{ name: "bedrock-mantle-us-east-1", type: "bedrock" }],
      },
    };
    const build = (modelString: string, level: "off" | "high" | "max") =>
      buildProviderOptions(
        modelString,
        level,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mantleConfig,
        "coder"
      ) as { openai?: Record<string, unknown> };

    test("forces the reasoning classification and Mantle's summary mode", () => {
      const options = build("coder:bedrock-mantle-us-east-1/openai.gpt-6.1-sol", "high");
      expect(options.openai).toMatchObject({
        forceReasoning: true,
        reasoningEffort: "high",
        reasoningSummary: "auto",
      });
    });

    test("resolves GPT-6 Luna effort semantics from the metadata identity", () => {
      // The wire identity (openai:openai.gpt-6-luna) misses the GPT-6 tier
      // matchers: "off" would be omitted (Mantle defaults to medium) and "max"
      // downgraded to xhigh.
      expect(build("coder:bedrock-mantle-us-east-1/openai.gpt-6-luna", "off").openai).toMatchObject(
        { forceReasoning: true, reasoningEffort: "none" }
      );
      expect(build("coder:bedrock-mantle-us-east-1/openai.gpt-6-luna", "max").openai).toMatchObject(
        { reasoningEffort: "max" }
      );
    });

    test("openai-typed instances keep the default summary", () => {
      const options = buildProviderOptions(
        "coder:openai/gpt-6.1-sol",
        "high",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mantleConfig,
        "coder"
      ) as { openai?: Record<string, unknown> };
      expect(options.openai).toMatchObject({ reasoningSummary: "detailed" });
    });
  });

  // A Mantle deployment can also be registered as an OPENAI-typed instance
  // (it speaks OpenAI Responses natively). The wire model ID stays in
  // Bedrock's openai.<model> namespace, so the SDK's reasoning-model
  // detection misses it exactly like on the bedrock-typed instance above.
  describe("openai-typed instance serving Bedrock Mantle OpenAI-namespaced models", () => {
    const instance = "bedrock-mantle-us-west-2";
    const wireModelId = "openai.gpt-6-astra";
    const modelString = `coder:${instance}/${wireModelId}`;
    const mantleConfig: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        additionalProviders: [{ name: instance, type: "openai" }],
        // Capability alias: the openai-typed metadata identity
        // (openai:openai.gpt-6-astra) misses the Astra matchers on its own.
        models: [{ id: `${instance}/${wireModelId}`, mappedToModel: "openai:gpt-6-astra" }],
      },
    };
    const build = (
      level: Parameters<typeof buildProviderOptions>[1],
      reasoningMode: Parameters<typeof buildProviderOptions>[10]
    ) =>
      buildProviderOptions(
        modelString,
        level,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mantleConfig,
        "coder",
        undefined,
        reasoningMode
      );
    const openaiOptions = (
      level: Parameters<typeof buildProviderOptions>[1],
      reasoningMode: Parameters<typeof buildProviderOptions>[10]
    ): OpenAIResponsesProviderOptions | undefined => {
      const result = build(level, reasoningMode);
      return "openai" in result ? result.openai : undefined;
    };

    test("forces the reasoning classification and Mantle's summary mode", () => {
      expect(openaiOptions("high", undefined)).toMatchObject({
        forceReasoning: true,
        reasoningEffort: "high",
        reasoningSummary: "auto",
      });
    });

    // The actual defect surfaced at the SDK boundary: without forceReasoning
    // @ai-sdk/openai omits the ENTIRE reasoning object for openai.<model> IDs,
    // silently dropping effort AND pro mode while the options looked correct.
    test.each([
      ["max", "pro", { effort: "max", summary: "auto", mode: "pro" }],
      ["xhigh", "standard", { effort: "xhigh", summary: "auto" }],
    ] as const)(
      "serializes %s/%s to the Responses wire with the AWS model ID",
      async (level, reasoningMode, expectedReasoning) => {
        const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
        const captureFetch = Object.assign(
          (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1]
          ): Promise<Response> => {
            if (typeof init?.body !== "string") {
              throw new Error("Expected the OpenAI provider to send a JSON string body");
            }
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            captured.push({
              path: new URL(url).pathname,
              body: JSON.parse(init.body) as Record<string, unknown>,
            });
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  id: "resp_test",
                  model: wireModelId,
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 0 },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              )
            );
          },
          { preconnect: fetch.preconnect.bind(fetch) }
        );
        // Mirrors providerModelFactory's Coder handler: an openai-typed
        // instance is served by createOpenAI(...).responses(<wire model ID>).
        const openai = createOpenAI({
          apiKey: "coder",
          baseURL: "https://coder.example.test/api/v2/aibridge/bedrock-mantle-us-west-2/v1",
          fetch: captureFetch,
        });
        const options = openaiOptions(level, reasoningMode);
        if (!options) {
          throw new Error("Expected OpenAI Responses provider options");
        }

        await generateText({
          model: openai.responses(wireModelId),
          prompt: "Return ok.",
          providerOptions: { openai: options },
          maxRetries: 0,
        });

        expect(captured).toHaveLength(1);
        expect(captured[0].path).toBe("/api/v2/aibridge/bedrock-mantle-us-west-2/v1/responses");
        expect(captured[0].body.model).toBe(wireModelId);
        expect(captured[0].body.reasoning).toEqual(expectedReasoning);
      }
    );

    test("keeps effort and pro independent", () => {
      expect(openaiOptions("xhigh", "pro")).toMatchObject({
        reasoningEffort: "xhigh",
        reasoningMode: "pro",
      });
      const standardMax = openaiOptions("max", "standard");
      expect(standardMax).toMatchObject({ reasoningEffort: "max" });
      expect(standardMax).not.toHaveProperty("reasoningMode");
    });

    test("keeps the real OpenAI upstream's summary on an openai-typed instance", () => {
      const options = buildProviderOptions(
        "coder:openai/gpt-6-astra",
        "max",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mantleConfig,
        "coder",
        undefined,
        "pro"
      ) as { openai?: Record<string, unknown> };
      expect(options.openai).toMatchObject({
        reasoningEffort: "max",
        reasoningMode: "pro",
        reasoningSummary: "detailed",
      });
    });
  });

  // Discovered metadata must win over the instance NAME: a valid instance can
  // use a canonical route name with a different type, and normalizing the name
  // before consulting metadata would emit options for the wrong wire.
  describe("canonical-named instance with a different type", () => {
    const crossTypedConfig: ProvidersConfigMap = {
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [
          { name: "openai", type: "anthropic" },
          { name: "anthropic", type: "openai-compat" },
        ],
      },
    };

    test("anthropic-typed instance named openai gets Anthropic options", () => {
      const options = buildProviderOptions(
        "coder:openai/claude-opus-4-5",
        "high",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        crossTypedConfig,
        "coder"
      );
      expect(options).toHaveProperty("anthropic");
      expect(options).not.toHaveProperty("openai");
    });

    test("anthropic-typed instance named openai gets the 1M beta header", () => {
      const headers = buildRequestHeaders(
        "coder:openai/claude-sonnet-4-5",
        { anthropic: { use1MContext: true } },
        undefined,
        crossTypedConfig,
        "coder"
      );
      expect(headers).toEqual({ "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER });
    });

    test("openai-compat-typed instance named anthropic gets OpenAI options", () => {
      const options = buildProviderOptions(
        "coder:anthropic/gpt-5",
        "medium",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        crossTypedConfig,
        "coder"
      );
      expect(options).toHaveProperty("openai");
      expect(options).not.toHaveProperty("anthropic");
    });
  });

  test("custom OpenAI-compatible provider named coder shadows gateway wire treatment", () => {
    const options = buildProviderOptions(
      "coder:anthropic/claude-opus-4-5",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        coder: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          providerType: "openai-compatible",
          baseUrl: "https://proxy.example.com/v1",
        },
      },
      "coder"
    );
    // The string is the custom provider's identity; it must not be rewritten
    // to anthropic:<model> by name convention or gateway metadata.
    expect(options).not.toHaveProperty("anthropic");
  });
});

// #2922: Anthropic's native web_fetch is a server tool that only the first-party API runs.
// Vertex, Bedrock and Anthropic-compatible proxies reject the whole request when it is sent.
describe("anthropicNativeWebFetchRouteAvailable", () => {
  const opus = "anthropic:claude-opus-4-6";
  const anthropic = (
    overrides: Partial<NonNullable<ProvidersConfigMap["anthropic"]>> = {}
  ): ProvidersConfigMap => ({
    anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true, ...overrides },
  });
  const coderInstance = (type: string): ProvidersConfigMap => ({
    coder: {
      apiKeySet: false,
      isEnabled: true,
      isConfigured: true,
      discoveredProviders: [{ name: "anthropic", type }],
    },
  });

  test("offers it on the first-party API and gateways that forward to it", () => {
    expect(anthropicNativeWebFetchRouteAvailable(opus, "anthropic", anthropic())).toBe(true);
    expect(
      anthropicNativeWebFetchRouteAvailable(
        opus,
        "anthropic",
        anthropic({ baseUrl: "https://api.anthropic.com/v1" })
      )
    ).toBe(true);
    expect(
      anthropicNativeWebFetchRouteAvailable(
        "coder:anthropic/claude-opus-4-6",
        "coder",
        coderInstance("anthropic")
      )
    ).toBe(true);
  });

  test("withholds it from proxies, Bedrock-backed instances and custom providers", () => {
    const proxied = [
      anthropic({ baseUrl: "https://litellm.example.com/v1" }),
      // An env base URL shows up only as the resolved value.
      anthropic({ baseUrlResolved: "https://vertex-proxy.example.com", baseUrlSource: "env" }),
    ];
    for (const config of proxied) {
      expect(anthropicNativeWebFetchRouteAvailable(opus, "anthropic", config)).toBe(false);
    }
    expect(
      anthropicNativeWebFetchRouteAvailable(
        "coder:anthropic/claude-opus-4-6",
        "coder",
        coderInstance("bedrock")
      )
    ).toBe(false);
    const custom: ProvidersConfigMap = {
      litellm: {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
        isCustom: true,
        providerType: "anthropic-messages",
        baseUrl: "https://litellm.example.com",
      },
    };
    expect(
      anthropicNativeWebFetchRouteAvailable("litellm:claude-opus-4-6", undefined, custom)
    ).toBe(false);
  });
});

describe("isAnthropic1MEffectivelyEnabled", () => {
  test("returns true for beta-only Sonnet models with global 1M flag", () => {
    expect(
      isAnthropic1MEffectivelyEnabled("anthropic:claude-sonnet-4-5", {
        anthropic: { use1MContext: true },
      })
    ).toBe(true);
  });

  test("returns true when use1MContextModels includes an alias mapped to a beta-only model", () => {
    const providersConfig = createMockProvidersConfig({
      "anthropic:claude/sonnet": "anthropic:claude-sonnet-4-5-20250929",
    });

    expect(
      isAnthropic1MEffectivelyEnabled(
        "anthropic:claude/sonnet",
        {
          anthropic: { use1MContextModels: ["anthropic:claude/sonnet"] },
        },
        providersConfig
      )
    ).toBe(true);
  });

  test("returns false when beta features are disabled", () => {
    expect(
      isAnthropic1MEffectivelyEnabled("anthropic:claude-sonnet-4-5", {
        anthropic: { use1MContext: true, disableBetaFeatures: true },
      })
    ).toBe(false);
  });

  test("returns false for native 1M models that no longer need the beta header", () => {
    expect(
      isAnthropic1MEffectivelyEnabled("anthropic:claude-opus-4-6", {
        anthropic: { use1MContext: true },
      })
    ).toBe(false);
  });

  test("returns false for unsupported models", () => {
    expect(
      isAnthropic1MEffectivelyEnabled("anthropic:claude-opus-4-1", {
        anthropic: { use1MContext: true },
      })
    ).toBe(false);
  });

  test("returns false when no 1M intent was provided", () => {
    expect(
      isAnthropic1MEffectivelyEnabled("anthropic:claude-sonnet-4-5", {
        anthropic: {},
      })
    ).toBe(false);
  });

  test("returns false when provider options are missing", () => {
    expect(isAnthropic1MEffectivelyEnabled("anthropic:claude-sonnet-4-5")).toBe(false);
  });
});

describe("buildProviderOptions - OpenAI", () => {
  // Helper to extract OpenAI options from the result
  const getOpenAIOptions = (
    result: ReturnType<typeof buildProviderOptions>
  ): OpenAIResponsesProviderOptions | undefined => {
    if ("openai" in result) {
      return result.openai;
    }
    return undefined;
  };

  test("keeps provider-level parallel tool calls enabled for Responses models", () => {
    const result = buildProviderOptions("openai:gpt-5.2", "medium", undefined, undefined, {
      openai: { wireFormat: "responses" },
    });
    const openai = getOpenAIOptions(result);

    expect(openai).toBeDefined();
    expect(openai!.parallelToolCalls).toBe(true);
  });

  describe("store option", () => {
    test("should include store: false when muxProviderOptions sets store to false", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: { store: false },
      });
      const openai = (result as Record<string, unknown>).openai as Record<string, unknown>;
      expect(openai.store).toBe(false);
    });

    test("should not include store key when muxProviderOptions.openai.store is undefined", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: {},
      });
      const openai = (result as Record<string, unknown>).openai as Record<string, unknown>;
      expect("store" in openai).toBe(false);
    });

    test("should include store: true when explicitly set", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: { store: true },
      });
      const openai = (result as Record<string, unknown>).openai as Record<string, unknown>;
      expect(openai.store).toBe(true);
    });
  });

  describe("serviceTier option", () => {
    test("should not include serviceTier key when muxProviderOptions is omitted", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect("serviceTier" in openai!).toBe(false);
    });

    test("should not include serviceTier key when muxProviderOptions.openai.serviceTier is undefined", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: { serviceTier: undefined },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect("serviceTier" in openai!).toBe(false);
    });

    test("should include serviceTier: auto when explicitly set", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: { serviceTier: "auto" },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect("serviceTier" in openai!).toBe(true);
      expect(openai!.serviceTier).toBe("auto");
    });

    test.each(["openai", "openai-compat", "google"])(
      "uses the Coder instance type %s rather than OpenAI-shaped wire or mapped metadata",
      (type) => {
        const options = buildProviderOptions(
          "coder:openai/custom",
          "off",
          undefined,
          undefined,
          { openai: { serviceTier: "priority" } },
          undefined,
          undefined,
          {
            openai: { apiKeySet: false, isConfigured: false, isEnabled: true },
            coder: {
              apiKeySet: false,
              isConfigured: true,
              isEnabled: true,
              discoveredProviders: [{ name: "openai", type }],
              models: [{ id: "openai/custom", mappedToModel: "openai:gpt-6-astra" }],
            },
          },
          "coder"
        );
        expect(getOpenAIOptions(options)?.serviceTier).toBe(
          type === "google" ? undefined : "priority"
        );
      }
    );

    test.each([
      ["priority", "priority"],
      ["default", "default"],
      ["ultrafast", "ultrafast"],
      ["flex", undefined],
      ["auto", undefined],
    ] as const)("applies Codex OAuth tier support to %s", (serviceTier, expected) => {
      const options = buildProviderOptions(
        "openai:gpt-6.2-astra",
        "off",
        undefined,
        undefined,
        { openai: { serviceTier } },
        undefined,
        undefined,
        {
          openai: {
            apiKeySet: false,
            codexOauthSet: true,
            isEnabled: true,
            isConfigured: true,
          },
        },
        "openai"
      );
      expect(getOpenAIOptions(options)?.serviceTier).toBe(expected);
    });

    test("should include explicit non-auto serviceTier", () => {
      const result = buildProviderOptions("openai:gpt-5", "medium", undefined, undefined, {
        openai: { serviceTier: "flex" },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect("serviceTier" in openai!).toBe(true);
      expect(openai!.serviceTier).toBe("flex");
    });

    test.each([
      ["openai:gpt-6-astra", "ultrafast"],
      ["openai:gpt-6.1-sol", "ultrafast"],
      ["openai:gpt-6.1-sol-2026-09-29", "ultrafast"],
      ["openai:gpt-6.2-astra", "ultrafast"],
      ["openai:gpt-6.2-sol", "ultrafast"],
      // GPT-5.6 Sol preview access is no longer supported, so the tier is dropped.
      ["openai:gpt-5.6-sol", undefined],
      ["openai:gpt-5.6", undefined],
      // Unsupported models must not fall back to Fast either.
      ["openai:gpt-6.3-astra", undefined],
      ["openai:gpt-6-luna", undefined],
      ["openai:gpt-6-sol", undefined],
      ["openai:gpt-5.6-terra", undefined],
    ] as const)("gates the Ultrafast tier by model: %s -> %s", (model, expected) => {
      const openai = getOpenAIOptions(
        buildProviderOptions(model, "medium", undefined, undefined, {
          openai: { serviceTier: "ultrafast" },
        })
      );
      expect(openai?.serviceTier).toBe(expected);
    });

    test("keeps Fast on GPT-6.3 Astra, which has Fast but not Ultrafast", () => {
      const openai = getOpenAIOptions(
        buildProviderOptions("openai:gpt-6.3-astra", "medium", undefined, undefined, {
          openai: { serviceTier: "priority" },
        })
      );
      expect(openai?.serviceTier).toBe("priority");
    });

    test("drops Ultrafast on the Chat Completions wire, which rejects it", () => {
      const openai = getOpenAIOptions(
        buildProviderOptions("openai:gpt-6.1-sol", "medium", undefined, undefined, {
          openai: { serviceTier: "ultrafast", wireFormat: "chatCompletions" },
        })
      );
      expect(openai?.serviceTier).toBeUndefined();
    });

    // GPT-6.2 and GPT-6.3 Astra are missing from the Flex pricing table; custom ids keep the
    // route-only gate.
    test.each([
      ["openai:gpt-6.2-sol", undefined],
      ["openai:gpt-6.2-astra", undefined],
      ["openai:gpt-6.3-astra", undefined],
      ["openrouter:openai/gpt-6.2-sol", undefined],
      ["openrouter:openai/gpt-6.1-sol", "flex"],
      ["openai:gpt-6.1-sol", "flex"],
      ["openai:gpt-6-astra", "flex"],
      ["openai:some-custom-model", "flex"],
    ] as const)("gates the Flex tier by model: %s -> %s", (model, expected) => {
      const result = buildProviderOptions(model, "medium", undefined, undefined, {
        openai: { serviceTier: "flex" },
      });
      expect(getOpenAIOptions(result)?.serviceTier).toBe(expected);
    });

    test("drops Flex for a mapped alias of GPT-6.2", () => {
      const openai = getOpenAIOptions(
        buildProviderOptions(
          "openai:team-sol",
          "medium",
          undefined,
          undefined,
          { openai: { serviceTier: "flex" } },
          undefined,
          undefined,
          {
            openai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              models: [{ id: "team-sol", mappedToModel: "openai:gpt-6.2-sol" }],
            },
          },
          "openai"
        )
      );
      expect(openai?.serviceTier).toBeUndefined();
    });

    test("resolves Ultrafast support through a mapped alias", () => {
      const openai = getOpenAIOptions(
        buildProviderOptions(
          "openai:team-astra",
          "medium",
          undefined,
          undefined,
          { openai: { serviceTier: "ultrafast" } },
          undefined,
          undefined,
          {
            openai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
            },
          },
          "openai"
        )
      );
      expect(openai?.serviceTier).toBe("ultrafast");
    });
  });

  describe("promptCacheKey derivation", () => {
    test("should prefer promptCacheScope over workspaceId for promptCacheKey", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        "workspace-abc123",
        undefined,
        undefined,
        undefined,
        "my-project-deadbeef"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.promptCacheKey).toBe("mux-v1-my-project-deadbeef");
      expect(openai!.truncation).toBe("disabled");
    });

    test("should fall back to workspaceId when projectName is not provided", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        "abc123"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.promptCacheKey).toBe("mux-v1-abc123");
      expect(openai!.truncation).toBe("disabled");
    });

    test("should allow auto truncation when explicitly enabled", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        "compaction-workspace",
        "auto"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.truncation).toBe("auto");
    });
    test("should derive promptCacheKey for Coder-routed OpenAI model with promptCacheScope", () => {
      const result = buildProviderOptions(
        "coder:openai/gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        "workspace-xyz",
        undefined,
        undefined,
        undefined,
        "gateway-project-cafebabe"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.promptCacheKey).toBe("mux-v1-gateway-project-cafebabe");
      expect(openai!.truncation).toBe("disabled");
    });
  });

  describe("GPT-6 Chat Completions promptCacheKey", () => {
    const chatWireFormat = { openai: { wireFormat: "chatCompletions" as const } };
    const directOpenAIConfig: ProvidersConfigMap = {
      openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
    };

    function buildChatOptions(
      model: string,
      opts?: {
        providersConfig?: ProvidersConfigMap;
        routeProvider?: Parameters<typeof buildProviderOptions>[8];
      }
    ): OpenAIResponsesProviderOptions | undefined {
      return getOpenAIOptions(
        buildProviderOptions(
          model,
          "medium",
          undefined,
          undefined,
          chatWireFormat,
          "workspace-1",
          undefined,
          opts?.providersConfig ?? directOpenAIConfig,
          opts?.routeProvider,
          "project-scope"
        )
      );
    }

    test("direct GPT-6 Chat Completions receives the stable cache key", () => {
      const openai = buildChatOptions("openai:gpt-6-luna", { routeProvider: "openai" });

      expect(openai?.promptCacheKey).toBe("mux-v1-project-scope");
      // Responses-only fields stay omitted on Chat Completions.
      expect(openai?.truncation).toBeUndefined();
      expect(openai?.include).toBeUndefined();
      expect(openai?.reasoningSummary).toBeUndefined();
    });

    test("mapped GPT-6 aliases inherit the cache key; non-GPT-6 aliases do not", () => {
      const aliasConfig: ProvidersConfigMap = {
        openai: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          models: [
            { id: "team-sol", mappedToModel: "openai:gpt-6.1-sol" },
            { id: "team-old", mappedToModel: "openai:gpt-5.2" },
          ],
        },
      };

      expect(
        buildChatOptions("openai:team-sol", {
          providersConfig: aliasConfig,
          routeProvider: "openai",
        })?.promptCacheKey
      ).toBe("mux-v1-project-scope");
      expect(
        buildChatOptions("openai:team-old", {
          providersConfig: aliasConfig,
          routeProvider: "openai",
        })?.promptCacheKey
      ).toBeUndefined();
    });

    test("older models, missing routes, gateways, Codex OAuth, and custom endpoints get no key", () => {
      // Older model on the eligible route.
      expect(
        buildChatOptions("openai:gpt-5.2", { routeProvider: "openai" })?.promptCacheKey
      ).toBeUndefined();
      // Missing route metadata fails closed.
      expect(buildChatOptions("openai:gpt-6-luna")?.promptCacheKey).toBeUndefined();
      // Passthrough gateway route fails closed.
      expect(
        buildChatOptions("openai:gpt-6-luna", { routeProvider: "coder" })?.promptCacheKey
      ).toBeUndefined();
      // Codex OAuth wins the auth path.
      expect(
        buildChatOptions("openai:gpt-6-luna", {
          routeProvider: "openai",
          providersConfig: {
            openai: { apiKeySet: false, isEnabled: true, isConfigured: true, codexOauthSet: true },
          },
        })?.promptCacheKey
      ).toBeUndefined();
      // Custom base URL fails closed.
      expect(
        buildChatOptions("openai:gpt-6-luna", {
          routeProvider: "openai",
          providersConfig: {
            openai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              baseUrl: "https://proxy.example.com/v1",
            },
          },
        })?.promptCacheKey
      ).toBeUndefined();
    });

    test("GPT-6 Responses keeps the legacy broader key behavior unchanged", () => {
      // Route-absent Responses request: legacy behavior still derives the key.
      const routeAbsent = getOpenAIOptions(
        buildProviderOptions(
          "openai:gpt-6-luna",
          "medium",
          undefined,
          undefined,
          undefined,
          "workspace-1",
          undefined,
          undefined,
          undefined,
          "project-scope"
        )
      );
      expect(routeAbsent?.promptCacheKey).toBe("mux-v1-project-scope");

      // Passthrough gateway Responses request: legacy behavior still applies.
      const passthrough = getOpenAIOptions(
        buildProviderOptions(
          "coder:openai/gpt-6-luna",
          "medium",
          undefined,
          undefined,
          undefined,
          "workspace-1",
          undefined,
          undefined,
          "coder",
          "project-scope"
        )
      );
      expect(passthrough?.promptCacheKey).toBe("mux-v1-project-scope");
    });
  });

  describe("route provider format selection", () => {
    test("uses the transforming route provider format for gateway-routed OpenAI models", () => {
      const result = buildProviderOptions(
        "openrouter:openai/gpt-5.2",
        "medium",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "openrouter"
      );

      expect(result).toEqual({
        openrouter: {
          reasoning: {
            effort: "medium",
          },
        },
      });
    });

    test("falls back to the canonical origin provider format when routeProvider is absent", () => {
      const result = buildProviderOptions("openrouter:openai/gpt-5.2", "medium");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("medium");
      expect("openrouter" in result).toBe(false);
    });

    test("uses the resolved gateway namespace for Copilot-routed OpenAI reasoning controls", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "medium",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "github-copilot"
      );

      expect(result).toEqual({
        "github-copilot": {
          reasoningEffort: "medium",
        },
      });
    });

    test.each(["auto", "default", "flex", "priority"] as const)(
      "preserves Copilot service tier %s when thinking is off",
      (serviceTier) => {
        expect(
          buildProviderOptions(
            "openai:gpt-5.2",
            "off",
            undefined,
            undefined,
            { openai: { serviceTier } },
            undefined,
            undefined,
            undefined,
            "github-copilot"
          )
        ).toEqual({ "github-copilot": { serviceTier } });
      }
    );

    test.each(["auto", "default", "flex", "priority", undefined] as const)(
      "preserves explicit Copilot service tier %s without adding reasoning controls",
      (serviceTier) => {
        for (const thinking of ["off", "medium", "max"] as const) {
          expect(
            buildProviderOptions(
              "github-copilot:gpt-6-astra",
              thinking,
              undefined,
              undefined,
              { openai: { serviceTier } },
              undefined,
              undefined,
              undefined,
              "github-copilot"
            )
          ).toEqual(serviceTier === undefined ? {} : { "github-copilot": { serviceTier } });
        }
      }
    );

    test.each(["github-copilot:claude-sonnet-4.5", "github-copilot:alias"])(
      "does not enable tiers for mapped non-OpenAI Copilot model %s",
      (modelString) => {
        expect(
          buildProviderOptions(
            modelString,
            "medium",
            undefined,
            undefined,
            { openai: { serviceTier: "priority" } },
            undefined,
            undefined,
            createMockProvidersConfig({ [modelString]: "openai:gpt-6-astra" }),
            "github-copilot"
          )
        ).toEqual({});
      }
    );

    test("returns no Copilot-routed OpenAI provider options when thinking is off", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "github-copilot"
      );

      expect(result).toEqual({});
    });

    test("omits Responses-only OpenAI fields for Copilot-routed OpenAI models", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "medium",
        undefined,
        undefined,
        undefined,
        "workspace-copilot",
        "auto",
        undefined,
        "github-copilot"
      ) as Record<string, unknown>;
      const copilotOptions = result["github-copilot"] as Record<string, unknown> | undefined;

      expect(copilotOptions).toEqual({ reasoningEffort: "medium" });
      expect(copilotOptions?.truncation).toBeUndefined();
      expect(copilotOptions?.reasoningSummary).toBeUndefined();
      expect(copilotOptions?.include).toBeUndefined();
      expect(copilotOptions?.promptCacheKey).toBeUndefined();
    });
  });

  describe("reasoning summary compatibility", () => {
    test("should include reasoningSummary for supported OpenAI reasoning models", () => {
      const result = buildProviderOptions("openai:gpt-5.2", "medium");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("medium");
      expect(openai!.reasoningSummary).toBe("detailed");
      expect(openai!.include).toEqual(["reasoning.encrypted_content"]);
    });
  });

  describe("GPT-6 native max reasoning effort", () => {
    test("maps ThinkingLevel max to the native max effort on GPT-6.1 Sol", () => {
      const result = buildProviderOptions("openai:gpt-6.1-sol", "max");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("max");
    });

    test("keeps xhigh distinct from max on GPT-6.1 Sol", () => {
      const result = buildProviderOptions("openai:gpt-6.1-sol", "xhigh");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("xhigh");
    });

    test("maps max to the native effort across the GPT-6 tiers", () => {
      for (const model of ["openai:gpt-6-astra", "openai:gpt-6-luna"]) {
        const result = buildProviderOptions(model, "max");
        const openai = getOpenAIOptions(result);

        expect(openai).toBeDefined();
        expect(openai!.reasoningEffort).toBe("max");
      }
    });

    test("keeps max -> xhigh for older OpenAI models", () => {
      const result = buildProviderOptions("openai:gpt-5.5-pro", "max");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("xhigh");
    });

    test("sends the explicit none effort for GPT-6 Luna off (omission defaults to medium)", () => {
      const result = buildProviderOptions("openai:gpt-6-luna", "off");
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      // Effort-less GPT-6 Luna requests run at medium; none + summary coexist.
      expect(openai!.reasoningEffort).toBe("none");
    });

    test("sends GPT-5.5's documented none for off, and omits it for older OpenAI off", () => {
      expect(getOpenAIOptions(buildProviderOptions("openai:gpt-5.5", "off"))!.reasoningEffort).toBe(
        "none"
      );
      const older = getOpenAIOptions(buildProviderOptions("openai:gpt-5.4", "off"));
      expect(older).toBeDefined();
      expect(older!.reasoningEffort).toBeUndefined();
    });

    test("omits the effort for GPT-6 Luna off on the Copilot gateway (none unpublished upstream)", () => {
      const result = buildProviderOptions(
        "openai:gpt-6-luna",
        "off",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "github-copilot"
      );

      expect(result).toEqual({});
    });

    test("preserves native max on the chatCompletions wire format", () => {
      // @ai-sdk/openai 4.0.11 added "max" to its Chat Completions schema.
      const result = buildProviderOptions("openai:gpt-6.1-sol", "max", undefined, undefined, {
        openai: { wireFormat: "chatCompletions" },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("max");
    });

    test("degrades native max to xhigh through the Copilot-routed gateway call site", () => {
      // Copilot's Chat Completions upstream has not published native-max
      // support, so the gateway path degrades to the older top effort.
      const result = buildProviderOptions(
        "openai:gpt-6.1-sol",
        "max",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "github-copilot"
      );

      expect(result).toEqual({
        "github-copilot": {
          reasoningEffort: "xhigh",
        },
      });
    });

    // Mapped aliases inherit capabilities from their target like the other
    // capability checks (resolveModelForMetadata), so a custom entry mapped to
    // GPT-6.1 Sol must also get the native max effort.
    test("resolves mapped aliases to the target for native max effort", () => {
      const providersConfig = createMockProvidersConfig({
        "openai:team-sol": "openai:gpt-6.1-sol",
      });

      const result = buildProviderOptions(
        "openai:team-sol",
        "max",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        providersConfig
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("max");
    });
  });

  describe("Coder Pro mode", () => {
    const providersConfig: ProvidersConfigMap = {
      // Direct OpenAI settings must not disable Coder's independent Responses route.
      openai: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        codexOauthSet: true,
        wireFormat: "chatCompletions",
        models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
      },
      coder: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        discoveredProviders: [
          { name: "prod-openai", type: "openai" },
          { name: "compat", type: "openai-compat" },
        ],
      },
      openrouter: { apiKeySet: true, isEnabled: true, isConfigured: true },
    };

    test.each([
      ["coder:openai/gpt-6-astra", true],
      ["coder:prod-openai/gpt-6-astra", true],
      ["openai:gpt-6-astra", true],
      ["openai:team-astra", true],
      ["coder:prod-openai/team-astra", true],
      ["coder:openai/gpt-6.1-sol", true],
      ["coder:openai/gpt-6-astra-mini", false],
      ["coder:compat/gpt-6-astra", false],
      ["coder:unknown/gpt-6-astra", false],
      ["openrouter:openai/gpt-6-astra", false],
    ] as const)("gates the picker and request consistently for %s", (model, available) => {
      expect(
        openaiProModeAvailable(model, { providersConfig, resolvedRouteProvider: "coder" })
      ).toBe(available);
      // The request builder pins wireFormat to the Coder instance's protocol.
      const options = buildProviderOptions(
        model,
        "high",
        undefined,
        undefined,
        { openai: { wireFormat: "responses" } },
        undefined,
        undefined,
        providersConfig,
        "coder",
        undefined,
        "pro"
      );
      expect(getOpenAIOptions(options)?.reasoningMode).toBe(available ? "pro" : undefined);
      // Pro eligibility must not broaden the shared direct-only Fast mode gate.
      expect(
        openaiDirectProviderOptionsAvailable(model, {
          providersConfig,
          resolvedRouteProvider: "coder",
        })
      ).toBe(false);
    });

    test.each([
      { scoped: "openai:gpt-6-astra", upstream: "openai:gpt-5.2", type: "openai", pro: true },
      { scoped: "openai:gpt-5.2", upstream: "openai:gpt-6-astra", type: "openai", pro: false },
      {
        scoped: "openai:gpt-6-astra",
        upstream: "openai:gpt-6-astra",
        type: "openai-compat",
        pro: false,
      },
    ])("scoped aliases control capabilities, not Coder's wire: %j", (testCase) => {
      const model = "coder:prod-openai/team-astra";
      const config: ProvidersConfigMap = {
        openai: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          models: [{ id: "team-astra", mappedToModel: testCase.upstream }],
        },
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          discoveredProviders: [{ name: "prod-openai", type: testCase.type }],
          models: [{ id: "prod-openai/team-astra", mappedToModel: testCase.scoped }],
        },
      };
      expect(openaiProModeAvailable(model, { providersConfig: config })).toBe(testCase.pro);
      const options = buildProviderOptions(
        model,
        "high",
        undefined,
        undefined,
        { openai: { wireFormat: "responses" } },
        undefined,
        undefined,
        config,
        "coder",
        undefined,
        "pro"
      );
      expect(getOpenAIOptions(options)?.reasoningMode).toBe(testCase.pro ? "pro" : undefined);
    });

    const fallbackAvailability: Array<Partial<NonNullable<ProvidersConfigMap["coder"]>>> = [
      { isEnabled: false, isConfigured: true },
      { isEnabled: true, isConfigured: false },
      { isEnabled: true, isConfigured: true, discoveredModels: [] },
      { isEnabled: true, isConfigured: true, removedModels: ["prod-openai/gpt-6-astra"] },
    ];
    test.each(fallbackAvailability)(
      "preserves Pro on custom-instance direct fallback (%j)",
      (availability) => {
        const config: ProvidersConfigMap = {
          ...providersConfig,
          openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
          coder: { ...providersConfig.coder, ...availability },
        };
        const model = "coder:prod-openai/gpt-6-astra";
        expect(
          openaiProModeAvailable(model, {
            providersConfig: config,
            resolvedRouteProvider: "direct",
          })
        ).toBe(true);
        expect(
          openaiProModeAvailable(model, {
            providersConfig: config,
            resolvedRouteProvider: "openrouter",
          })
        ).toBe(false);
        expect(
          openaiProModeAvailable(model, {
            providersConfig: config,
            resolvedRouteProvider: "direct",
            openaiWireFormat: "chatCompletions",
          })
        ).toBe(false);
        expect(
          openaiProModeAvailable(model, {
            providersConfig: { ...config, openai: { ...config.openai, codexOauthSet: true } },
            resolvedRouteProvider: "direct",
          })
        ).toBe(false);
      }
    );

    test.each(["compat", "unknown"])(
      "does not invent an upstream for %s on fallback",
      (instance) => {
        expect(
          openaiProModeAvailable(`coder:${instance}/gpt-6-astra`, {
            providersConfig: {
              ...providersConfig,
              openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
              coder: { ...providersConfig.coder, isEnabled: false },
            },
            resolvedRouteProvider: "direct",
          })
        ).toBe(false);
      }
    );

    test.each(["anthropic", "openai-compat"])(
      "does not trust an OpenAI-named instance whose type is %s",
      (type) => {
        const config = {
          ...providersConfig,
          coder: {
            ...providersConfig.coder,
            discoveredProviders: [{ name: "openai", type }],
          },
        };
        expect(
          openaiProModeAvailable("coder:openai/gpt-6-astra", { providersConfig: config })
        ).toBe(false);
      }
    );

    test("does not treat a custom provider shadowing coder as the gateway", () => {
      expect(
        openaiProModeAvailable("coder:openai/gpt-6-astra", {
          providersConfig: {
            coder: {
              ...providersConfig.coder,
              providerType: "openai-responses",
            },
          },
          resolvedRouteProvider: "coder",
        })
      ).toBe(false);
    });
  });

  describe("native pro reasoning mode", () => {
    const buildWithMode = (
      model: string,
      reasoningMode: Parameters<typeof buildProviderOptions>[10],
      options?: {
        thinkingLevel?: Parameters<typeof buildProviderOptions>[1];
        muxProviderOptions?: Parameters<typeof buildProviderOptions>[4];
        providersConfig?: Parameters<typeof buildProviderOptions>[7];
        routeProvider?: Parameters<typeof buildProviderOptions>[8];
      }
    ): OpenAIResponsesProviderOptions | undefined =>
      getOpenAIOptions(
        buildProviderOptions(
          model,
          options?.thinkingLevel ?? "off",
          undefined,
          undefined,
          options?.muxProviderOptions,
          undefined,
          undefined,
          options?.providersConfig,
          options?.routeProvider,
          undefined,
          reasoningMode
        )
      );

    test("sets the native Responses option independently of reasoning effort", () => {
      const openai = buildWithMode("openai:gpt-6.1-sol", "pro", { thinkingLevel: "max" });

      expect(openai?.reasoningEffort).toBe("max");
      expect(openai?.reasoningMode).toBe("pro");
    });

    test.each(["openai:gpt-6-luna"])(
      "preserves none/max and gates pro by wire format for %s",
      (model) => {
        expect(buildWithMode(model, "standard")?.reasoningEffort).toBe("none");
        const options = buildWithMode(model, "pro", { thinkingLevel: "max" });
        expect(options?.reasoningEffort).toBe("max");
        expect(options?.reasoningMode).toBe("pro");
        expect(buildWithMode(model, "standard")?.reasoningMode).toBeUndefined();
        expect(
          buildWithMode(model, "pro", {
            muxProviderOptions: { openai: { wireFormat: "chatCompletions" } },
          })?.reasoningMode
        ).toBeUndefined();
        expect(buildWithMode(`${model}-mini`, "pro")?.reasoningMode).toBeUndefined();
        for (const id of [model, `${model}-2026-09-22`, "openai:team-model"]) {
          const chatOptions = buildWithMode(id, "pro", {
            thinkingLevel: "max",
            muxProviderOptions: { openai: { wireFormat: "chatCompletions" } },
            providersConfig: createMockProvidersConfig({ "openai:team-model": model }),
          });
          expect(chatOptions?.reasoningEffort).toBe("none");
          expect(chatOptions?.reasoningMode).toBeUndefined();
        }
      }
    );

    test("supports pro mode across the GPT-6 tiers", () => {
      for (const model of ["openai:gpt-6-astra", "openai:gpt-6.1-sol", "openai:gpt-6-luna"]) {
        expect(buildWithMode(model, "pro")?.reasoningMode).toBe("pro");
      }
    });

    test("sends native max, explicit none, and pro mode for catalogue GPT-5.6 Sol", () => {
      const max = buildWithMode("openai:gpt-5.6-sol", "pro", { thinkingLevel: "max" });
      expect(max?.reasoningEffort).toBe("max");
      expect(max?.reasoningMode).toBe("pro");
      expect(buildWithMode("openai:gpt-5.6-sol", "standard")?.reasoningEffort).toBe("none");
    });

    test("omits pro mode for standard mode, unsupported models, and Chat Completions", () => {
      const cases = [
        buildWithMode("openai:gpt-6.1-sol", "standard"),
        buildWithMode("openai:gpt-6-astra", "standard"),
        buildWithMode("openai:gpt-6-astra", undefined),
        buildWithMode("openai:gpt-6-astra", "pro", {
          muxProviderOptions: { openai: { wireFormat: "chatCompletions" } },
        }),
        buildWithMode("openai:gpt-5.5-pro", "pro"),
        buildWithMode("openai:gpt-6.1-sol", "pro", {
          muxProviderOptions: { openai: { wireFormat: "chatCompletions" } },
        }),
      ];

      for (const openai of cases) {
        expect(openai?.reasoningMode).toBeUndefined();
      }
    });

    test("resolves mapped aliases before applying the pro-mode capability gate", () => {
      const providersConfig = createMockProvidersConfig({
        "openai:team-sol": "openai:gpt-6.1-sol",
      });

      expect(buildWithMode("openai:team-sol", "pro", { providersConfig })?.reasoningMode).toBe(
        "pro"
      );
    });

    test.each([
      ["gpt-6.1-sol", "openai"],
      ["gpt-6-astra", "openai"],
      ["gpt-6-astra", "coder"],
      // The SDK's effort allowlist covers only GPT-6+ ids, so catalogue GPT-5.6
      // relies on the SDK passing "max" through unchanged.
      ["gpt-5.6-sol", "openai"],
    ] as const)(
      "serializes native max and pro for %s via %s through the OpenAI SDK",
      async (model, routeProvider) => {
        const capturedBodies: Array<Record<string, unknown>> = [];
        const captureFetch = Object.assign(
          (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1]
          ): Promise<Response> => {
            if (typeof init?.body !== "string") {
              throw new Error("Expected the OpenAI provider to send a JSON string body");
            }
            capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const responseBody = url.endsWith("/responses")
              ? {
                  id: "resp_test",
                  model: model,
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 0 },
                }
              : {
                  id: "chat_test",
                  model: model,
                  choices: [
                    {
                      index: 0,
                      message: { role: "assistant", content: "ok" },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                };
            return Promise.resolve(
              new Response(JSON.stringify(responseBody), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            );
          },
          { preconnect: fetch.preconnect.bind(fetch) }
        );
        const openai = createOpenAI({
          apiKey: "test",
          baseURL: "https://example.test/v1",
          fetch: captureFetch,
        });
        const responsesOptions = buildWithMode(
          routeProvider === "coder" ? `coder:openai/${model}` : `openai:${model}`,
          "pro",
          { thinkingLevel: "max", routeProvider }
        );
        if (!responsesOptions) {
          throw new Error("Expected OpenAI Responses provider options");
        }

        const chatOptions = getOpenAIOptions(
          buildProviderOptions(`openai:${model}`, "max", undefined, undefined, {
            openai: { wireFormat: "chatCompletions" },
          })
        );
        if (!chatOptions) {
          throw new Error("Expected OpenAI Chat Completions provider options");
        }

        await generateText({
          model: openai.responses(model),
          prompt: "Return ok.",
          providerOptions: { openai: responsesOptions },
          maxRetries: 0,
        });
        await generateText({
          model: openai.chat(model),
          prompt: "Return ok.",
          providerOptions: { openai: chatOptions },
          maxRetries: 0,
        });

        expect(capturedBodies[0].reasoning).toEqual({
          effort: "max",
          summary: "detailed",
          mode: "pro",
        });
        expect(capturedBodies[1].reasoning_effort).toBe("max");
      }
    );
  });

  describe("Cyber access program", () => {
    const openaiConfig = {
      apiKeySet: true,
      isEnabled: true,
      isConfigured: true,
      cyberModelEnabled: true,
    };
    const buildCyber = (options?: {
      model?: string;
      reasoningMode?: Parameters<typeof buildProviderOptions>[10];
      wireFormat?: "responses" | "chatCompletions";
      openai?: Partial<NonNullable<ProvidersConfigMap["openai"]>>;
      routeProvider?: Parameters<typeof buildProviderOptions>[8];
    }): Record<string, unknown> | undefined =>
      getOpenAIOptions(
        buildProviderOptions(
          options?.model ?? "openai:gpt-6.1-sol",
          "high",
          undefined,
          undefined,
          { openai: { wireFormat: options?.wireFormat ?? "responses" } },
          undefined,
          undefined,
          { openai: { ...openaiConfig, ...options?.openai } },
          options?.routeProvider,
          undefined,
          options?.reasoningMode ?? "cyber"
        )
      );

    test.each([undefined, "openai"])(
      "emits the model's program instead of a reasoning mode on direct Responses (route %p)",
      (routeProvider) => {
        const openai = buildCyber({ routeProvider });
        expect(openai?.cyberAccessProgram).toBe("daybreak_blue");
        expect(openai?.reasoningMode).toBeUndefined();
        expect(openai?.reasoningEffort).toBe("high");
      }
    );

    test.each([
      ["standard mode", { reasoningMode: "standard" as const }],
      ["pro mode", { reasoningMode: "pro" as const }],
      ["the setting off", { openai: { cyberModelEnabled: false } }],
      ["an unmapped model", { model: "openai:gpt-6-luna" }],
      ["Chat Completions", { wireFormat: "chatCompletions" as const }],
      ["a gateway route", { routeProvider: "coder" as const }],
      ["Codex OAuth", { openai: { apiKeySet: false, codexOauthSet: true } }],
    ])("omits the program for %s", (_name, options) => {
      expect(buildCyber(options)).not.toHaveProperty("cyberAccessProgram");
    });
  });

  // Astra supports Pro independently of native max effort, but still rejects "none".
  describe("GPT-6 Astra reasoning options", () => {
    test("maps max to the native max effort and clamps off to low instead of none", () => {
      expect(getOpenAIOptions(buildProviderOptions("openai:gpt-6-astra", "max"))).toMatchObject({
        reasoningEffort: "max",
        reasoningSummary: "detailed",
        include: ["reasoning.encrypted_content"],
      });
      expect(getOpenAIOptions(buildProviderOptions("openai:gpt-6-astra", "xhigh"))).toMatchObject({
        reasoningEffort: "xhigh",
      });
      expect(getOpenAIOptions(buildProviderOptions("openai:gpt-6-astra", "off"))).toMatchObject({
        reasoningEffort: "low",
      });
    });

    test("preserves native max on the chatCompletions wire format", () => {
      const result = buildProviderOptions("openai:gpt-6-astra", "max", undefined, undefined, {
        openai: { wireFormat: "chatCompletions" },
      });
      expect(getOpenAIOptions(result)?.reasoningEffort).toBe("max");
    });

    test("degrades max to xhigh and keeps the low clamp through the Copilot-routed gateway", () => {
      const build = (level: Parameters<typeof buildProviderOptions>[1]) =>
        buildProviderOptions(
          "openai:gpt-6-astra",
          level,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          "github-copilot"
        );
      expect(build("max")).toEqual({ "github-copilot": { reasoningEffort: "xhigh" } });
      expect(build("off")).toEqual({ "github-copilot": { reasoningEffort: "low" } });
    });

    test("delivers pro mode independently of effort on the direct Responses route", () => {
      const result = buildProviderOptions(
        "openai:gpt-6-astra",
        "max",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "pro"
      );
      const openai = getOpenAIOptions(result);
      expect(openai?.reasoningEffort).toBe("max");
      expect(openai?.reasoningMode).toBe("pro");
    });

    test("resolves mapped aliases to Astra for the native effort mapping", () => {
      const providersConfig = createMockProvidersConfig({
        "openai:team-astra": "openai:gpt-6-astra",
      });
      const build = (level: Parameters<typeof buildProviderOptions>[1]) =>
        getOpenAIOptions(
          buildProviderOptions(
            "openai:team-astra",
            level,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            providersConfig
          )
        );
      expect(build("max")?.reasoningEffort).toBe("max");
      expect(build("off")?.reasoningEffort).toBe("low");
    });

    test("keeps named Astra variants on the legacy OpenAI mapping", () => {
      expect(
        getOpenAIOptions(buildProviderOptions("openai:gpt-6-astra-mini", "max"))
      ).toMatchObject({ reasoningEffort: "xhigh" });
      expect(
        getOpenAIOptions(buildProviderOptions("openai:gpt-6-astra-mini", "off"))?.reasoningEffort
      ).toBeUndefined();
    });
  });

  describe("GPT-6 explicit prompt caching serialization", () => {
    // Production-path wire test: createOpenAI + capture fetch + streamText
    // (the same streaming parser Xum uses), not intermediate TS objects.
    const providersConfig: ProvidersConfigMap = {
      openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
    };

    function sseResponse(events: unknown[]): Response {
      const body =
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }

    // Synthetic usage: 1200 input = 48 uncached + 1024 cache-read + 128 cache-write.
    const responsesSse = [
      {
        type: "response.created",
        response: { id: "resp_1", created_at: 0, model: "gpt-6-luna" },
      },
      {
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 1200,
            input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 128 },
            output_tokens: 5,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      },
    ];
    const chatCompletionsSse = [
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 0,
        model: "gpt-6-luna",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 0,
        model: "gpt-6-luna",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 5,
          total_tokens: 1205,
          prompt_tokens_details: { cached_tokens: 1024, cache_write_tokens: 128 },
        },
      },
    ];

    test("serializes the breakpoint and cache key without disabling implicit mode on both wire formats", async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const captureFetch = Object.assign(
        (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1]
        ): Promise<Response> => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected the OpenAI provider to send a JSON string body");
          }
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          return Promise.resolve(
            sseResponse(url.endsWith("/responses") ? responsesSse : chatCompletionsSse)
          );
        },
        { preconnect: fetch.preconnect.bind(fetch) }
      );
      const openai = createOpenAI({ apiKey: "test", fetch: captureFetch });

      // Production system-message shape from the cache strategy helper.
      const cachedSystem = createOpenAICachedSystemMessage(
        "You are Xum.",
        "openai:gpt-6-luna",
        "openai",
        providersConfig
      );
      if (!cachedSystem) {
        throw new Error("Expected an eligible cached system message");
      }

      const responsesOptions = getOpenAIOptions(
        buildProviderOptions(
          "openai:gpt-6-luna",
          "medium",
          undefined,
          undefined,
          undefined,
          "workspace-1",
          undefined,
          providersConfig,
          "openai",
          "test-scope"
        )
      );
      const chatOptions = getOpenAIOptions(
        buildProviderOptions(
          "openai:gpt-6-luna",
          "medium",
          undefined,
          undefined,
          { openai: { wireFormat: "chatCompletions" } },
          "workspace-1",
          undefined,
          providersConfig,
          "openai",
          "test-scope"
        )
      );
      if (!responsesOptions || !chatOptions) {
        throw new Error("Expected OpenAI provider options for both wire formats");
      }

      const responsesResult = streamText({
        model: openai.responses("gpt-6-luna"),
        system: cachedSystem,
        prompt: "hi",
        providerOptions: { openai: responsesOptions },
        maxRetries: 0,
      });
      for await (const _part of responsesResult.fullStream) {
        // Fully consume the stream so usage resolves through the SSE parser.
      }
      const responsesUsage = await responsesResult.usage;

      const chatResult = streamText({
        model: openai.chat("gpt-6-luna"),
        system: cachedSystem,
        prompt: "hi",
        providerOptions: { openai: chatOptions },
        maxRetries: 0,
      });
      for await (const _part of chatResult.fullStream) {
        // Fully consume the stream so usage resolves through the SSE parser.
      }
      const chatUsage = await chatResult.usage;

      // Responses wire format: input_text block carrying the breakpoint.
      const responsesBody = capturedBodies[0];
      const responsesInput = responsesBody.input as Array<Record<string, unknown>>;
      const responsesSystem = responsesInput.find(
        (message) => message.role === "system" || message.role === "developer"
      );
      expect(responsesSystem?.content).toEqual([
        {
          type: "input_text",
          text: "You are Xum.",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ]);
      expect(responsesBody.prompt_cache_key).toBe("mux-v1-test-scope");
      expect(responsesBody.prompt_cache_options).toBeUndefined();

      // Chat Completions wire format: text block carrying the breakpoint.
      const chatBody = capturedBodies[1];
      const chatMessages = chatBody.messages as Array<Record<string, unknown>>;
      const chatSystem = chatMessages.find(
        (message) => message.role === "system" || message.role === "developer"
      );
      expect(chatSystem?.content).toEqual([
        {
          type: "text",
          text: "You are Xum.",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ]);
      expect(chatBody.prompt_cache_key).toBe("mux-v1-test-scope");
      expect(chatBody.prompt_cache_options).toBeUndefined();

      // Both parsers expose cache reads and writes on nested v7 usage details.
      expect(responsesUsage.inputTokenDetails?.cacheReadTokens).toBe(1024);
      expect(responsesUsage.inputTokenDetails?.cacheWriteTokens).toBe(128);
      expect(chatUsage.inputTokenDetails?.cacheReadTokens).toBe(1024);
      expect(chatUsage.inputTokenDetails?.cacheWriteTokens).toBe(128);
    });
  });

  describe("OpenAI conversation state management", () => {
    test("does not reuse previousResponseId when Xum already sends explicit GPT-5.5 history", () => {
      const messages = [
        createMuxMessage("assistant-1", "assistant", "", {
          model: "coder:openai/gpt-5.5",
          providerMetadata: { openai: { responseId: "resp_123" } },
        }),
      ];
      const result = buildProviderOptions("coder:openai/gpt-5.5", "medium", messages);
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.previousResponseId).toBeUndefined();
    });
  });
  describe("wireFormat gating", () => {
    test("includes Responses-only fields by default when wireFormat is unset", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        undefined,
        "workspace-default"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.truncation).toBe("disabled");
      expect(openai!.promptCacheKey).toBe("mux-v1-workspace-default");
    });

    test("includes Responses-only fields when wireFormat is responses", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        {
          openai: { wireFormat: "responses" },
        },
        "workspace-responses"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.truncation).toBe("disabled");
      expect(openai!.promptCacheKey).toBe("mux-v1-workspace-responses");
    });

    test("omits Responses-only truncation and promptCacheKey when wireFormat is chatCompletions", () => {
      const result = buildProviderOptions(
        "openai:gpt-5.2",
        "off",
        undefined,
        undefined,
        {
          openai: { wireFormat: "chatCompletions" },
        },
        "workspace-chat"
      );
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.truncation).toBeUndefined();
      expect(openai!.promptCacheKey).toBeUndefined();
    });

    test("omits previousResponseId when wireFormat is chatCompletions", () => {
      const messages = [
        createMuxMessage("assistant-1", "assistant", "", {
          model: "openai:gpt-5.2",
          providerMetadata: { openai: { responseId: "resp_chat_123" } },
        }),
      ];
      const result = buildProviderOptions("openai:gpt-5.2", "medium", messages, undefined, {
        openai: { wireFormat: "chatCompletions" },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.previousResponseId).toBeUndefined();
    });

    test("omits Responses-only reasoning fields but keeps reasoningEffort when wireFormat is chatCompletions", () => {
      const result = buildProviderOptions("openai:gpt-5.2", "medium", undefined, undefined, {
        openai: { wireFormat: "chatCompletions" },
      });
      const openai = getOpenAIOptions(result);

      expect(openai).toBeDefined();
      expect(openai!.reasoningEffort).toBe("medium");
      expect(openai!.reasoningSummary).toBeUndefined();
      expect(openai!.include).toBeUndefined();
    });
  });
});

describe("buildProviderOptions - Google", () => {
  test("maps Gemini 3.5 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.5-flash", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps namespaced Gemini 3.5 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:models/gemini-3.5-flash", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps versioned Gemini 3.5 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.5-flash-001", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps Gemini 3.6 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.6-flash", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps Gemini 3.6 Flash medium to thinkingLevel medium with thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.6-flash", "medium")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "medium",
        },
      },
    });
  });

  test("maps Gemini 3.6 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.6-flash", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps Gemini 3.7 Flash medium to thinkingLevel medium with thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.7-flash", "medium")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "medium",
        },
      },
    });
  });

  test("clamps Gemini 3.7 and 3.8 Flash off to low thinking because the API rejects minimal", () => {
    // Policy already excludes "off" for them; this guards callers that bypass it.
    for (const model of ["google:gemini-3.7-flash", "google:gemini-3.8-flash"]) {
      expect(buildProviderOptions(model, "off")).toEqual({
        google: {
          thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: "low",
          },
        },
      });
    }
    // Older Flash tiers keep the minimal mapping.
    expect(buildProviderOptions("google:gemini-3.6-flash", "off")).toEqual({
      google: { thinkingConfig: { thinkingLevel: "minimal" } },
    });
  });

  test("sends Gemini 3 Pro medium as low because the model takes only low and high", () => {
    // Policy lists only low and high and clamps medium to low; this guards callers that bypass it.
    expect(buildProviderOptions("google:gemini-3-pro-preview", "medium")).toEqual({
      google: { thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } },
    });
    // Gemini 3.1 Pro documents medium, so it keeps it.
    expect(buildProviderOptions("google:gemini-3.1-pro-preview", "medium")).toEqual({
      google: { thinkingConfig: { includeThoughts: true, thinkingLevel: "medium" } },
    });
  });

  test("maps Gemini 3.8 Flash low/medium/high to the matching thinkingLevel with thoughts", () => {
    for (const level of ["low", "medium", "high"] as const) {
      expect(buildProviderOptions("google:gemini-3.8-flash", level)).toEqual({
        google: {
          thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: level,
          },
        },
      });
    }
  });

  test("maps gateway-prefixed Gemini 3.8 Flash to thinkingLevel config", () => {
    expect(buildProviderOptions("openrouter:google/gemini-3.8-flash", "high")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "high",
        },
      },
    });
  });

  test("maps Gemini 3.5 Flash medium to thinkingLevel medium with thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.5-flash", "medium")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "medium",
        },
      },
    });
  });

  test("uses mapped model capabilities for custom Gemini 3.5 Flash aliases", () => {
    const providersConfig = createMockProvidersConfig({
      "google:custom-flash": "google:gemini-3.5-flash",
    });

    expect(
      buildProviderOptions(
        "google:custom-flash",
        "off",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        providersConfig
      )
    ).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps non-preview Gemini 3 Flash off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3-flash", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps Gemini 3 Flash Preview off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3-flash-preview", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("maps versioned Gemini 3 Flash Preview off to minimal thinking without thoughts", () => {
    expect(buildProviderOptions("google:gemini-3-flash-preview-latest", "off")).toEqual({
      google: {
        thinkingConfig: {
          thinkingLevel: "minimal",
        },
      },
    });
  });

  test("sends native xhigh only to Gemini models that have it, on Gemini API and Vertex AI", () => {
    const level = (model: string, provider: "google" | "googleVertex"): unknown => {
      const options = buildProviderOptions(model, "xhigh") as Record<
        string,
        { thinkingConfig?: { thinkingLevel?: string } }
      >;
      return options[provider]?.thinkingConfig?.thinkingLevel;
    };
    expect(level("google:gemini-4-neon", "google")).toBe("xhigh");
    expect(level("google-vertex:gemini-4-neon", "googleVertex")).toBe("xhigh");
    expect(level("google:gemini-4-hydrogen", "google")).toBe("xhigh");
    expect(level("google-vertex:gemini-4-hydrogen", "googleVertex")).toBe("xhigh");
    expect(level("google:gemini-4-carbon", "google")).toBe("high");
    expect(level("google-vertex:gemini-4-carbon", "googleVertex")).toBe("high");
  });

  test("defensively maps unsupported Gemini 3.5 Flash xhigh to high", () => {
    expect(buildProviderOptions("google:gemini-3.5-flash", "xhigh")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "high",
        },
      },
    });
  });

  test("passes Gemini 3.1 Pro low through as thinkingLevel low with thoughts", () => {
    expect(buildProviderOptions("google:gemini-3.1-pro-preview", "low")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "low",
        },
      },
    });
  });

  test("defensively maps unsupported Gemini 3.5 Flash max to high", () => {
    expect(buildProviderOptions("google:gemini-3.5-flash", "max")).toEqual({
      google: {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "high",
        },
      },
    });
  });

  test("sends off on a Gemini model without an off level as the low its policy clamps it to", () => {
    // A caller bypassing the policy (branchSummary sends "off") would otherwise run at the
    // model's default level: high on Gemini 3.1 Pro and 4 Neon, medium on 4 Carbon.
    for (const model of [
      "google:gemini-3.1-pro-preview",
      "google:gemini-3-pro-preview",
      "google:gemini-3.1-flash-lite-preview",
      "google:gemini-4-neon",
      "google:gemini-4-carbon",
    ]) {
      expect(buildProviderOptions(model, "off")).toEqual(buildProviderOptions(model, "low"));
      expect(buildProviderOptions(model, "off")).toEqual({
        google: { thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } },
      });
    }
    // Gemini 2.5 lists off, so off still sends no thinking config.
    expect(buildProviderOptions("google:gemini-2.5-pro", "off")).toEqual({
      google: { thinkingConfig: undefined },
    });
  });
});

describe("buildProviderOptions - Moonshot", () => {
  test("sends the explicit max reasoning effort for direct Kimi K3", () => {
    expect(buildProviderOptions("moonshotai:kimi-k3", "max")).toEqual({
      moonshotai: { reasoningEffort: "max" },
    });
  });

  test("emits no provider options for other Moonshot models", () => {
    expect(buildProviderOptions("moonshotai:kimi-k2.5", "medium")).toEqual({});
  });
});

describe("buildProviderOptions - Z.ai", () => {
  test("enables thinking and maps every GLM 5.3 policy level", () => {
    for (const [level, reasoningEffort] of [
      ["low", "low"],
      ["high", "high"],
      ["max", "max"],
    ] as const) {
      expect(buildProviderOptions("zai:glm-5.3-flash", level)).toEqual({
        zai: {
          thinking: { type: "enabled" },
          reasoningEffort,
          toolStream: true,
        },
      });
    }
  });

  test("does not apply forced GLM 5.3 options to other Z.ai models", () => {
    expect(buildProviderOptions("zai:glm-4.7-flash", "high")).toEqual({});
  });
});

describe("buildProviderOptions - GLM 5.3 on custom OpenAI-compatible providers", () => {
  const openaiCompatibleConfig = (
    name: string,
    models?: Array<{ id: string; mappedToModel?: string }>
  ): ProvidersConfigMap => ({
    [name]: {
      apiKeySet: true,
      isEnabled: true,
      isConfigured: true,
      isCustom: true,
      providerType: "openai-compatible",
      ...(models && { models }),
    },
  });

  /** The reasoning_effort the real OpenAI-compatible SDK puts on the wire for one request. */
  async function wireReasoningEffort(
    providerName: string,
    modelId: string,
    thinking: Parameters<typeof buildProviderOptions>[1],
    providersConfig = openaiCompatibleConfig(providerName)
  ): Promise<unknown> {
    let body: Record<string, unknown> | undefined;
    const captureFetch: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
        body = JSON.parse(init.body) as Record<string, unknown>;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chat_test",
              object: "chat.completion",
              created: 0,
              model: modelId,
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            { headers: { "content-type": "application/json" } }
          )
        );
      },
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    const providerOptions = buildProviderOptions(
      `${providerName}:${modelId}`,
      thinking,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      providersConfig
    ) as Parameters<typeof generateText>[0]["providerOptions"];
    await generateText({
      model: createOpenAICompatible({
        name: providerName,
        baseURL: "http://127.0.0.1:1/v1",
        fetch: captureFetch,
      })(modelId),
      prompt: "Return ok.",
      providerOptions,
      maxRetries: 0,
    });
    expect(body).toBeDefined();
    return body?.reasoning_effort;
  }

  test("sends the GLM template's effort strings for every level", async () => {
    for (const [level, effort] of [
      ["off", "low"],
      ["low", "low"],
      ["medium", "low"],
      ["high", "high"],
      ["xhigh", "high"],
      ["max", "max"],
    ] as const) {
      expect(await wireReasoningEffort("omlx", "GLM-5.3-Flash-oQ4e-mtp", level)).toBe(effort);
    }
    expect(await wireReasoningEffort("local-glm", "glm-5.3-flash", "high")).toBe("high");
  });

  test("recognizes GLM 5.3 behind a mappedToModel alias", async () => {
    const config = openaiCompatibleConfig("omlx", [
      { id: "house-model", mappedToModel: "zai:glm-5.3-flash" },
    ]);
    expect(await wireReasoningEffort("omlx", "house-model", "max", config)).toBe("max");
  });

  test("sends no reasoning_effort to models it does not recognize as GLM 5.3", async () => {
    expect(await wireReasoningEffort("omlx", "Qwen3.8-Flash-Next-oQ4e-mtp", "max")).toBeUndefined();
    expect(await wireReasoningEffort("omlx", "glm-5.3-flashx", "high")).toBeUndefined();
  });
});

describe("buildProviderOptions - OpenRouter service tiers", () => {
  test.each(["auto", "default", "flex", "priority", undefined] as const)(
    "serializes service tier %s independently of reasoning",
    async (serviceTier) => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const captureFetch: typeof fetch = Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit) => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected a JSON request body");
          }
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chat_test",
                object: "chat.completion",
                created: 0,
                model: "openai/gpt-5.2",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }),
              { headers: { "content-type": "application/json" } }
            )
          );
        },
        { preconnect: fetch.preconnect.bind(fetch) }
      );
      const model = createOpenRouter({ apiKey: "test", fetch: captureFetch })("openai/gpt-5.2");
      for (const thinking of ["off", "medium"] as const) {
        const options = buildProviderOptions(
          "openrouter:openai/gpt-5.2",
          thinking,
          undefined,
          undefined,
          { openai: { serviceTier } },
          undefined,
          undefined,
          undefined,
          "openrouter"
        );
        await generateText({
          model,
          prompt: "Return ok.",
          providerOptions: "openrouter" in options ? { openrouter: options.openrouter } : {},
          maxRetries: 0,
        });
      }
      expect(capturedBodies).toHaveLength(2);
      for (const body of capturedBodies) {
        expect(body.service_tier).toBe(serviceTier);
        expect(body).not.toHaveProperty("serviceTier");
        if (serviceTier === undefined) {
          expect(body).not.toHaveProperty("service_tier");
        }
      }
      expect(capturedBodies[0]).not.toHaveProperty("reasoning");
      expect(capturedBodies[0]).not.toHaveProperty("reasoning_effort");
      expect(capturedBodies[1].reasoning).toMatchObject({ effort: "medium" });
    }
  );
});

describe.each(["openrouter", "github-copilot"] as const)(
  "buildProviderOptions - %s gateway service tiers",
  (routeProvider) => {
    test.each(["anthropic:claude-sonnet-4-5", "google:gemini-2.5-pro"])(
      "does not send an OpenAI tier for %s, even when metadata maps it to OpenAI",
      (modelString) => {
        const config = createMockProvidersConfig({ [modelString]: "openai:gpt-5.2" });
        for (const thinking of ["off", "medium"] as const) {
          const build = (serviceTier?: "priority") =>
            buildProviderOptions(
              modelString,
              thinking,
              undefined,
              undefined,
              { openai: { serviceTier } },
              undefined,
              undefined,
              config,
              routeProvider
            );
          expect(build("priority")).toEqual(build());
        }
      }
    );
  }
);

describe("buildProviderOptions - DeepSeek", () => {
  test("turns DeepSeek V4 thinking off and sends its three efforts", () => {
    const deepseek = (level: ThinkingLevel) =>
      buildProviderOptions("deepseek:deepseek-v4-pro", level);
    expect(deepseek("off")).toEqual({ deepseek: { thinking: { type: "disabled" } } });
    expect(deepseek("low")).toEqual({ deepseek: { reasoningEffort: "low" } });
    // DeepSeek runs medium as high.
    expect(deepseek("medium")).toEqual({ deepseek: { reasoningEffort: "high" } });
    expect(deepseek("high")).toEqual({ deepseek: { reasoningEffort: "high" } });
    expect(deepseek("max")).toEqual({ deepseek: { reasoningEffort: "max" } });
    // Older DeepSeek models keep the API defaults.
    expect(buildProviderOptions("deepseek:deepseek-chat", "off")).toEqual({});
  });
});

describe("buildProviderOptions - TrustedRouter", () => {
  const viaTrustedRouter = (model: string, thinking: ThinkingLevel) =>
    buildProviderOptions(
      model,
      thinking,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "trustedrouter"
    );

  // The efforts each model takes: `reasoning.supported_efforts` and
  // `trustedrouter.capabilities.reasoning_effort` at https://api.trustedrouter.com/v1/models
  test.each<[string, ThinkingLevel, string]>([
    ["anthropic:claude-opus-5-6", "xhigh", "xhigh"],
    ["anthropic:claude-opus-4-6", "xhigh", "max"],
    ["anthropic:claude-sonnet-5", "off", "none"],
    ["anthropic:claude-haiku-5-5", "off", "none"],
    ["anthropic:claude-haiku-5-5", "max", "high"],
    ["openai:gpt-6.2-sol", "max", "max"],
    ["openai:gpt-6-luna", "off", "none"],
    ["openai:gpt-5.4", "high", "high"],
    ["google:gemini-4-neon", "xhigh", "xhigh"],
    ["google:gemini-3.6-flash", "off", "minimal"],
    ["google:gemini-2.5-pro", "medium", "medium"],
    ["xai:grok-4.7", "medium", "medium"],
    ["meta:muse-wonder-1.0", "max", "max"],
    ["deepseek:deepseek-v4-pro", "medium", "high"],
    ["moonshotai:kimi-k3", "max", "max"],
    ["zai:glm-5.3-flash", "low", "low"],
    ["trustedrouter:z-ai/glm-5.3-flash", "high", "high"],
  ])("sends %s at %s as reasoning_effort %s", (model, thinking, reasoningEffort) => {
    expect(viaTrustedRouter(model, thinking)).toEqual({ trustedrouter: { reasoningEffort } });
  });

  test.each<[string, ThinkingLevel]>([
    // Its list has no "none" for these, so "off" leaves the field out.
    ["anthropic:claude-opus-4-8", "off"],
    ["deepseek:deepseek-v4-pro", "off"],
    ["google:gemini-2.5-pro", "off"],
    // Models whose efforts Xum does not know.
    ["openai:gpt-4.1", "medium"],
    ["trustedrouter:mistralai/mistral-large", "medium"],
  ])("sends no effort for %s at %s", (model, thinking) => {
    expect(viaTrustedRouter(model, thinking)).toEqual({});
  });
});

describe("buildProviderOptions - OpenRouter", () => {
  test("sends the explicit max effort for OpenRouter-routed Kimi K3", () => {
    // Without an effort OpenRouter falls back to its default (medium) effort,
    // which K3 does not support, so the effort must be sent explicitly.
    const result = buildProviderOptions(
      "moonshotai:kimi-k3",
      "max",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openrouter"
    );
    expect(result).toEqual({
      openrouter: {
        reasoning: {
          effort: "max",
        },
      },
    });
  });

  test("maps thinking levels to effort for other OpenRouter reasoning models", () => {
    expect(buildProviderOptions("openrouter:z-ai/glm-4.6", "medium")).toEqual({
      openrouter: {
        reasoning: {
          effort: "medium",
        },
      },
    });

    expect(buildProviderOptions("openrouter:z-ai/glm-4.6", "off")).toEqual({});
  });

  // Haiku 5.5 reasons adaptively when `reasoning` is omitted (a live OpenRouter call
  // spent ~200 reasoning tokens on a short prompt), so "off" must disable it, and
  // OpenRouter's Claude docs reject effort "none": `enabled: false` turns it off.
  test.each([
    ["the canonical alias routed to OpenRouter", "anthropic:claude-haiku-5-5"],
    ["an explicit OpenRouter model", "openrouter:anthropic/claude-haiku-5.5"],
  ])("Haiku 5.5 off disables reasoning for %s", async (_label, modelString) => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const captureFetch: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected a JSON request body");
        }
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chat_test",
              object: "chat.completion",
              created: 0,
              model: "anthropic/claude-haiku-5.5",
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            { headers: { "content-type": "application/json" } }
          )
        );
      },
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    const options = buildProviderOptions(
      modelString,
      "off",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "openrouter"
    );

    await generateText({
      model: createOpenRouter({ apiKey: "test", fetch: captureFetch })(
        "anthropic/claude-haiku-5.5"
      ),
      prompt: "Return ok.",
      providerOptions: options as Parameters<typeof generateText>[0]["providerOptions"],
      maxRetries: 0,
    });

    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0].reasoning).toEqual({ enabled: false });
  });

  test("turns reasoning off the way each model's docs do", () => {
    const off = (model: string) =>
      buildProviderOptions(
        model,
        "off",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "openrouter"
      );
    // Claude that accepts disabled thinking, on by default (Opus 5) or not (Haiku 4.5).
    expect(off("openrouter:anthropic/claude-opus-5")).toEqual({
      openrouter: { reasoning: { enabled: false } },
    });
    expect(off("anthropic:claude-haiku-4-5")).toEqual({
      openrouter: { reasoning: { enabled: false } },
    });
    // Claude that cannot turn thinking off keeps its default (the policy offers no "off").
    expect(off("anthropic:claude-opus-5-5")).toEqual({});
    // Models whose own API takes effort none: GPT-6 Luna, GPT-5.6, GPT-5.5 and DeepSeek V4.
    for (const model of [
      "openai:gpt-6-luna",
      "openrouter:openai/gpt-5.6-sol",
      "openai:gpt-5.5",
      "openrouter:deepseek/deepseek-v4-pro",
    ]) {
      expect(off(model)).toEqual({ openrouter: { reasoning: { effort: "none" } } });
    }
    // Anything else keeps omitting `reasoning`.
    expect(off("openrouter:z-ai/glm-4.6")).toEqual({});
  });

  test("sends the documented xhigh and max efforts", () => {
    for (const level of ["xhigh", "max"] as const) {
      expect(
        buildProviderOptions(
          "openrouter:openai/gpt-6.2-sol",
          level,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          "openrouter"
        )
      ).toEqual({
        openrouter: { reasoning: { effort: level } },
      });
    }
  });

  test("leaves other levels on the OpenRouter defaults", () => {
    const openRouterOptions = (model: string, level: Parameters<typeof buildProviderOptions>[1]) =>
      buildProviderOptions(
        model,
        level,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "openrouter"
      );

    expect(openRouterOptions("anthropic:claude-haiku-5-5", "low")).toEqual({
      openrouter: { reasoning: { effort: "low" } },
    });
  });
});

describe("buildProviderOptions - xAI", () => {
  test("maps Grok 4.5 thinking levels to reasoning effort without deprecated search defaults", () => {
    // store:false is the default so ZDR and non-ZDR orgs share one request path.
    expect(buildProviderOptions("xai:grok-4.5", "medium")).toEqual({
      xai: { reasoningEffort: "medium", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.5", "max")).toEqual({
      xai: { reasoningEffort: "high", store: false },
    });
  });

  test("passes native xhigh through for Grok 4.6/4.7 while Grok 4.5 clamps to high", () => {
    expect(buildProviderOptions("xai:grok-4.7", "xhigh")).toEqual({
      xai: { reasoningEffort: "xhigh", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.7", "max")).toEqual({
      xai: { reasoningEffort: "xhigh", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.6", "xhigh")).toEqual({
      xai: { reasoningEffort: "xhigh", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.6", "max")).toEqual({
      xai: { reasoningEffort: "xhigh", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.6", "medium")).toEqual({
      xai: { reasoningEffort: "medium", store: false },
    });
    expect(buildProviderOptions("xai:grok-4.5", "xhigh")).toEqual({
      xai: { reasoningEffort: "high", store: false },
    });
  });

  test("omits deprecated search parameters and strips service tier from Grok 4.5 SDK options", () => {
    expect(
      buildProviderOptions("xai:grok-4.5", "high", undefined, undefined, {
        xai: {
          serviceTier: "priority",
          searchParameters: { mode: "off" },
        },
      })
    ).toEqual({
      xai: {
        reasoningEffort: "high",
        store: false,
      },
    });
  });

  test("defaults Grok 4.5 store to false without an explicit override", () => {
    expect(
      buildProviderOptions("xai:grok-4.5", "medium", undefined, undefined, { xai: {} })
    ).toEqual({
      xai: {
        reasoningEffort: "medium",
        store: false,
      },
    });
  });

  test("allows explicit store: true escape hatch on Grok 4.5", () => {
    expect(
      buildProviderOptions("xai:grok-4.5", "medium", undefined, undefined, {
        xai: { store: true },
      })
    ).toEqual({
      xai: {
        reasoningEffort: "medium",
        store: true,
      },
    });
  });

  test("does not force store on legacy non-Grok-4.5 xAI chat models", () => {
    const result = buildProviderOptions("xai:grok-4-1-fast", "off");
    const xai = (result as { xai?: Record<string, unknown> }).xai;
    expect(xai).toBeDefined();
    expect("store" in xai!).toBe(false);
  });
});

describe("buildRequestHeaders", () => {
  for (const { name, model, options, expected } of [
    {
      name: "should return anthropic-beta header for beta-only Sonnet models with use1MContext",
      model: "anthropic:claude-sonnet-4-5",
      options: { anthropic: { use1MContext: true } },
      expected: { "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER },
    },
    {
      name: "should return anthropic-beta header for Coder-routed beta Anthropic model",
      model: "coder:anthropic/claude-sonnet-4-5",
      options: { anthropic: { use1MContext: true } },
      expected: { "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER },
    },
    {
      name: "should return undefined for native 1M Anthropic models even when use1MContext is set",
      model: "anthropic:claude-opus-4-6",
      options: { anthropic: { use1MContext: true } },
      expected: undefined,
    },
    {
      name: "should return undefined when disableBetaFeatures is true even with use1MContext",
      model: "anthropic:claude-sonnet-4-5",
      options: { anthropic: { use1MContext: true, disableBetaFeatures: true } },
      expected: undefined,
    },
    {
      name: "should still return header when disableBetaFeatures is false",
      model: "anthropic:claude-sonnet-4-5",
      options: { anthropic: { use1MContext: true, disableBetaFeatures: false } },
      expected: { "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER },
    },
    {
      name: "should return undefined for non-Anthropic model",
      model: "openai:gpt-5.2",
      options: { anthropic: { use1MContext: true } },
      expected: undefined,
    },
    {
      name: "should return undefined when use1MContext is false",
      model: "anthropic:claude-sonnet-4-5",
      options: { anthropic: { use1MContext: false } },
      expected: undefined,
    },
    {
      name: "should return undefined for unsupported model even with use1MContext",
      model: "anthropic:claude-opus-4-1",
      options: { anthropic: { use1MContext: true } },
      expected: undefined,
    },
    {
      name: "should return header when model is in use1MContextModels list",
      model: "anthropic:claude-sonnet-4-5",
      options: { anthropic: { use1MContextModels: ["anthropic:claude-sonnet-4-5"] } },
      expected: { "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER },
    },
  ] as const) {
    test(name, () => {
      expect(
        buildRequestHeaders(model, options as Parameters<typeof buildRequestHeaders>[1])
      ).toEqual(expected);
    });
  }

  // Native xhigh effort no longer needs a Xum-internal override header: the
  // SDK accepts effort "xhigh" directly (see buildProviderOptions tests above),
  // so buildRequestHeaders is thinking-level-independent.
  test("does not emit any Xum-internal effort header for native-xhigh models", () => {
    expect(buildRequestHeaders("anthropic:claude-opus-4-7")).toBeUndefined();
    expect(buildRequestHeaders("anthropic:claude-sonnet-5")).toBeUndefined();
  });

  describe("openaiDirectProviderOptionsAvailable", () => {
    test("allows fast mode for direct OpenAI models without requiring Pro capability", () => {
      expect(
        openaiDirectProviderOptionsAvailable("openai:gpt-5.5-pro", {
          resolvedRouteProvider: "direct",
        })
      ).toBe(true);
      expect(
        openaiDirectProviderOptionsAvailable("anthropic:claude-opus-4-8", {
          resolvedRouteProvider: "direct",
        })
      ).toBe(false);
    });

    test("fails closed for gateways and Codex OAuth routes", () => {
      expect(
        openaiDirectProviderOptionsAvailable("openai:gpt-5.5-pro", {
          resolvedRouteProvider: "openrouter",
        })
      ).toBe(false);
      expect(
        openaiDirectProviderOptionsAvailable("openrouter:openai/gpt-5.5-pro", {
          providersConfig: {
            openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
            openrouter: { apiKeySet: true, isEnabled: true, isConfigured: true },
          },
          resolvedRouteProvider: "direct",
        })
      ).toBe(false);
      expect(
        openaiDirectProviderOptionsAvailable("openai:gpt-6.1-sol", {
          providersConfig: {
            openai: {
              apiKeySet: false,
              codexOauthSet: true,
              isEnabled: true,
              isConfigured: true,
            },
          },
          resolvedRouteProvider: "direct",
        })
      ).toBe(false);
    });
  });

  describe("openaiProModeAvailable", () => {
    // UI gating must mirror provider-option delivery: direct OpenAI and Coder
    // Responses surface the toggle; other gateways still drop or reject it.
    const cases: Array<[string, boolean]> = [
      ["openai:gpt-6.1-sol", true],
      ["openai:gpt-6-luna", true],
      ["openai:gpt-6-astra", true],
      ["openai:gpt-6-astra-2026-09-03", true],
      ["openai:gpt-6-astra-mini", false],
      // Non-passthrough gateways fail closed.
      ["openrouter:openai/gpt-6.1-sol", false],
      ["github-copilot:gpt-6.1-sol", false],
      // Non-pro-capable models.
      ["openai:gpt-5.5-pro", false],
      ["anthropic:claude-opus-4-8", false],
      ["", false],
    ];

    for (const [model, expected] of cases) {
      test(`${JSON.stringify(model)} -> ${expected}`, () => {
        expect(openaiProModeAvailable(model)).toBe(expected);
      });
    }

    // Explicit gateway prefixes hide the toggle only while that gateway can
    // win the route. When the gateway is disabled/unconfigured the backend
    // (resolveModelString) falls back to the settings-resolved route, which
    // may be direct OpenAI — where the send path delivers pro mode.
    describe("explicit gateway prefix with route fallback", () => {
      const openaiDirect = {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
      };

      test("fails closed while the explicit gateway is configured and enabled", () => {
        const providersConfig: ProvidersConfigMap = {
          openai: openaiDirect,
          openrouter: { apiKeySet: true, isEnabled: true, isConfigured: true },
        };
        expect(
          openaiProModeAvailable("openrouter:openai/gpt-6.1-sol", {
            providersConfig,
            resolvedRouteProvider: "direct",
          })
        ).toBe(false);
      });

      test("allows pro mode when the gateway is unavailable and the route falls back to direct", () => {
        // openrouter absent from config (unconfigured) — backend routing falls
        // back to direct OpenAI, so the toggle must stay visible.
        const unconfigured: ProvidersConfigMap = { openai: openaiDirect };
        expect(
          openaiProModeAvailable("openrouter:openai/gpt-6.1-sol", {
            providersConfig: unconfigured,
            resolvedRouteProvider: "direct",
          })
        ).toBe(true);

        // Disabled gateway behaves the same as unconfigured.
        const disabled: ProvidersConfigMap = {
          openai: openaiDirect,
          openrouter: { apiKeySet: true, isEnabled: false, isConfigured: true },
        };
        expect(
          openaiProModeAvailable("openrouter:openai/gpt-6.1-sol", {
            providersConfig: disabled,
            resolvedRouteProvider: "direct",
          })
        ).toBe(true);
      });

      test("still fails closed when the fallback route is another gateway", () => {
        const providersConfig: ProvidersConfigMap = { openai: openaiDirect };
        expect(
          openaiProModeAvailable("openrouter:openai/gpt-6.1-sol", {
            providersConfig,
            resolvedRouteProvider: "github-copilot",
          })
        ).toBe(false);
      });
    });

    // Mapped aliases (models: [{ id, mappedToModel }]) inherit pro capability
    // from their target via resolveModelForMetadata, matching the send path.
    test("mapped aliases inherit pro capability from their target", () => {
      const providersConfig = createMockProvidersConfig({
        "openai:team-sol": "openai:gpt-6.1-sol",
        "openai:team-pro": "openai:gpt-5.5-pro",
      });

      expect(openaiProModeAvailable("openai:team-sol", { providersConfig })).toBe(true);
      // Targets without pro capability stay hidden.
      expect(openaiProModeAvailable("openai:team-pro", { providersConfig })).toBe(false);
      // Without a mapping the custom id fails closed.
      expect(openaiProModeAvailable("openai:team-sol")).toBe(false);
    });

    // Pro mode is Responses-only: chatCompletions wire format disables it even
    // for pro-capable models on passthrough routes.
    test("chatCompletions wire format disables pro mode", () => {
      expect(
        openaiProModeAvailable("openai:gpt-6.1-sol", { openaiWireFormat: "chatCompletions" })
      ).toBe(false);
      expect(openaiProModeAvailable("openai:gpt-6.1-sol", { openaiWireFormat: "responses" })).toBe(
        true
      );
      expect(openaiProModeAvailable("openai:gpt-6.1-sol", { openaiWireFormat: null })).toBe(true);
    });

    // Canonical model strings can be routed to a non-passthrough gateway by
    // routing settings; the resolved route must gate availability like the
    // send path gates the header.
    test("settings-resolved route gates canonical model strings", () => {
      const route = (r: string) =>
        openaiProModeAvailable("openai:gpt-6.1-sol", { resolvedRouteProvider: r });
      expect(route("direct")).toBe(true);
      expect(route("openrouter")).toBe(false);
      expect(route("github-copilot")).toBe(false);
      // Unknown route names fail closed.
      expect(route("some-future-gateway")).toBe(false);
    });

    // Codex OAuth routes compose the fetch wrapper with inject:false (the
    // ChatGPT backend is stricter than the public API), so when OAuth is the
    // effective auth path pro mode must be unavailable.
    test("Codex OAuth as the effective auth path disables pro mode", () => {
      const withOpenAI = (openai: Partial<NonNullable<ProvidersConfigMap["openai"]>>) =>
        openaiProModeAvailable("openai:gpt-6.1-sol", {
          providersConfig: {
            openai: { isEnabled: true, isConfigured: true, apiKeySet: false, ...openai },
          },
        });

      // OAuth-only: routes through Codex OAuth.
      expect(withOpenAI({ apiKeySet: false, codexOauthSet: true })).toBe(false);
      // Both auth methods, default prefers OAuth (unset -> oauth).
      expect(withOpenAI({ apiKeySet: true, codexOauthSet: true })).toBe(false);
      // Both auth methods, user prefers the API key: pro stays available.
      expect(
        withOpenAI({ apiKeySet: true, codexOauthSet: true, codexOauthDefaultAuth: "apiKey" })
      ).toBe(true);
      // API key only: no OAuth routing.
      expect(withOpenAI({ apiKeySet: true, codexOauthSet: false })).toBe(true);
    });
  });

  for (const { name, model, options, workspaceId, expected } of [
    {
      name: "should include X-Mux-Workspace-Id for non-Anthropic provider when workspaceId provided",
      model: "openai:gpt-5.2",
      options: undefined,
      workspaceId: "a1b2c3d4e5",
      expected: { [MUX_WORKSPACE_ID_HEADER]: "a1b2c3d4e5" },
    },
    {
      name: "should encode non-header-safe workspace IDs before attaching request header",
      model: "openai:gpt-5.2",
      options: undefined,
      workspaceId: "workspace-😀",
      expected: {
        [MUX_WORKSPACE_ID_HEADER]: `b64:${Buffer.from("workspace-😀", "utf8").toString("base64url")}`,
      },
    },
    {
      name: "should include both X-Mux-Workspace-Id and anthropic-beta when both apply",
      model: "anthropic:claude-sonnet-4-20250514",
      options: { anthropic: { use1MContext: true } },
      workspaceId: "a1b2c3d4e5",
      expected: {
        [MUX_WORKSPACE_ID_HEADER]: "a1b2c3d4e5",
        "anthropic-beta": ANTHROPIC_1M_CONTEXT_HEADER,
      },
    },
    {
      name: "should include X-Mux-Workspace-Id but not anthropic-beta for Anthropic without beta 1M intent",
      model: "anthropic:claude-sonnet-4-20250514",
      options: undefined,
      workspaceId: "deadbeef00",
      expected: { [MUX_WORKSPACE_ID_HEADER]: "deadbeef00" },
    },
  ] as const) {
    test(name, () => {
      const headers = buildRequestHeaders(model, options, workspaceId);
      expect(headers).toEqual(expected);
      expect(headers?.["X-Xum-Workspace-Id"]).toBeUndefined();
    });
  }

  describe("per-provider session header", () => {
    const zen = (sessionHeader?: string): ProvidersConfigMap => ({
      zen: {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
        isCustom: true,
        providerType: "openai-compatible",
        ...(sessionHeader != null ? { sessionHeader } : {}),
      },
    });

    test("encodes non-header-safe workspace ids the same way", () => {
      const headers = buildRequestHeaders(
        "zen:kimi-k3",
        undefined,
        "workspace-😀",
        zen("x-opencode-session")
      );
      expect(headers?.["x-opencode-session"]).toBe(headers?.[MUX_WORKSPACE_ID_HEADER]);
    });

    test("applies only to custom providers", () => {
      const config: ProvidersConfigMap = {
        openrouter: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          sessionHeader: "x-router-session",
        },
      };
      expect(
        buildRequestHeaders("openrouter:openai/gpt-5.2", undefined, "ws-1", config, "openrouter")
      ).toEqual({ [MUX_WORKSPACE_ID_HEADER]: "ws-1" });
    });

    test("skips the header without a workspace id or a setting", () => {
      expect(
        buildRequestHeaders("zen:kimi-k3", undefined, undefined, zen("x-opencode-session"))
      ).toBeUndefined();
      expect(buildRequestHeaders("zen:kimi-k3", undefined, "ws-1", zen())).toEqual({
        [MUX_WORKSPACE_ID_HEADER]: "ws-1",
      });
    });

    // providers.jsonc is hand-editable: an invalid or reserved name must not
    // overwrite credentials or make fetch reject the request.
    test("ignores an invalid or reserved name from a hand-edited config", () => {
      for (const name of ["Authorization", "x-api-key", "bad header"]) {
        expect(buildRequestHeaders("zen:kimi-k3", undefined, "ws-1", zen(name))).toEqual({
          [MUX_WORKSPACE_ID_HEADER]: "ws-1",
        });
      }
    });
  });

  test("workspace correlation header uses the mux wire name, not Xum", () => {
    expect(MUX_WORKSPACE_ID_HEADER).toBe("X-Mux-Workspace-Id");
    const headers = buildRequestHeaders("openai:gpt-5.2", undefined, "ws-id");
    expect(headers?.["X-Mux-Workspace-Id"]).toBe("ws-id");
    expect(headers?.["X-Xum-Workspace-Id"]).toBeUndefined();
  });

  test("should return undefined when no workspaceId and no provider-specific headers apply", () => {
    expect(buildRequestHeaders("openai:gpt-5.2")).toBeUndefined();
  });

  test("should return undefined when no muxProviderOptions provided", () => {
    expect(buildRequestHeaders("anthropic:claude-sonnet-4-5")).toBeUndefined();
  });
});

describe("custom provider wire origins", () => {
  const customConfig = (
    providerType: "openai-compatible" | "openai-responses" | "anthropic-messages"
  ): ProvidersConfigMap => ({
    zen: {
      apiKeySet: true,
      isEnabled: true,
      isConfigured: true,
      isCustom: true,
      providerType,
    },
  });

  test("anthropic-messages providers get Anthropic thinking options", () => {
    const result = buildProviderOptions(
      "zen:claude-sonnet-4-5",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      customConfig("anthropic-messages")
    );

    expect(result).toEqual({
      anthropic: {
        disableParallelToolUse: false,
        sendReasoning: true,
        thinking: {
          type: "enabled",
          budgetTokens: 10000,
        },
      },
    });
  });

  test("openai-responses providers get OpenAI reasoning options", () => {
    const result = buildProviderOptions(
      "zen:gpt-5",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      customConfig("openai-responses")
    );

    const openai = "openai" in result ? result.openai : undefined;
    expect(openai).toBeDefined();
    expect(openai!.reasoningEffort).toBe("medium");
    expect("anthropic" in result).toBe(false);
  });

  test("resolves mappedToModel aliases from the raw custom identity", () => {
    const providersConfig: ProvidersConfigMap = {
      zen: {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
        isCustom: true,
        providerType: "anthropic-messages",
        models: [{ id: "my-opus", mappedToModel: "anthropic:claude-opus-4-6-20260219" }],
      },
    };

    const result = buildProviderOptions(
      "zen:my-opus",
      "high",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      providersConfig
    );
    const anthropic = (result as Record<string, unknown>).anthropic as Record<string, unknown>;

    // The alias maps to an adaptive-thinking model; resolving metadata from
    // the wire-remapped identity would miss the mapping and emit legacy
    // budget-based thinking instead.
    expect(anthropic.thinking).toEqual({ type: "adaptive" });
    expect(anthropic.effort).toBe("high");
  });

  test("openai-compatible providers keep their own wire identity", () => {
    const result = buildProviderOptions(
      "zen:claude-sonnet-4-5",
      "medium",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      customConfig("openai-compatible")
    );

    expect("anthropic" in result).toBe(false);
    expect("openai" in result).toBe(false);
  });
});

describe("buildProviderOptions - Claude on Bedrock", () => {
  const bedrockOptions = (model: string, level: Parameters<typeof buildProviderOptions>[1]) =>
    buildProviderOptions(
      model,
      level,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "bedrock"
    );

  /**
   * Sends one request through the real Bedrock Converse provider and returns the
   * JSON body it put on the wire, so these tests check the bytes Bedrock gets,
   * not Xum's option object (the SDK rewrites reasoningConfig into raw fields).
   */
  async function sentBedrockBody(
    bedrockModelId: string,
    options: ReturnType<typeof buildProviderOptions>,
    callSettings: { maxOutputTokens?: number; temperature?: number } = {}
  ): Promise<{ path: string; body: Record<string, unknown> }> {
    const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
    const captureFetch = Object.assign(
      (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1]
      ): Promise<Response> => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected the Bedrock provider to send a JSON string body");
        }
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        captured.push({
          path: decodeURIComponent(new URL(url).pathname),
          body: JSON.parse(init.body) as Record<string, unknown>,
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              output: { message: { role: "assistant", content: [{ text: "ok" }] } },
              stopReason: "end_turn",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      },
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    // Mirrors providerModelFactory's bearer-token Bedrock handler.
    const bedrock = createAmazonBedrock({
      region: "us-east-1",
      apiKey: "test-bearer",
      fetch: captureFetch,
    });

    await generateText({
      model: bedrock(bedrockModelId),
      prompt: "Return ok.",
      providerOptions: options as Parameters<typeof generateText>[0]["providerOptions"],
      maxRetries: 0,
      ...callSettings,
    });

    expect(captured).toHaveLength(1);
    return captured[0];
  }

  // Haiku 5.5 thinks adaptively when `thinking` is omitted, so "off" (the `haiku`
  // alias default and the workspace-naming fallback level) must be explicit. The real
  // Bedrock provider drops `reasoningConfig: { type: "disabled" }` for Claude, so this
  // checks the bytes it actually sends.
  test.each([
    ["the canonical alias routed to Bedrock", "anthropic:claude-haiku-5-5"],
    ["an explicit Bedrock model", "bedrock:anthropic.claude-haiku-5-5"],
  ])("Haiku 5.5 off disables thinking for %s", async (_label, model) => {
    const sent = await sentBedrockBody("anthropic.claude-haiku-5-5", bedrockOptions(model, "off"));
    expect(sent.path).toBe("/model/anthropic.claude-haiku-5-5/converse");
    expect(sent.body.additionalModelRequestFields).toEqual({
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
    });
  });

  // #5839: the selected level must reach Bedrock adaptive models with the same
  // per-model shape as the direct Anthropic route: adaptive thinking plus effort
  // (native-xhigh models also ask for summarized thinking).
  test.each([
    [
      "anthropic:claude-sonnet-5-5",
      "low",
      { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "low" } },
    ],
    [
      "bedrock:anthropic.claude-sonnet-5-5",
      "medium",
      {
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "medium" },
      },
    ],
    [
      "bedrock:anthropic.claude-sonnet-5-5",
      "high",
      { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } },
    ],
    [
      "bedrock:anthropic.claude-opus-5-5",
      "xhigh",
      {
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "xhigh" },
      },
    ],
    // Opus 4.6 has no native xhigh (it maps to "max") and must not get `display`.
    [
      "bedrock:anthropic.claude-opus-4-6",
      "xhigh",
      { thinking: { type: "adaptive" }, output_config: { effort: "max" } },
    ],
    [
      "bedrock:anthropic.claude-sonnet-5",
      "off",
      { thinking: { type: "disabled" }, output_config: { effort: "low" } },
    ],
    // Sonnet 5.5 rejects disabled thinking and its `between_tools` needs the
    // Anthropic payload, so "off" runs as low adaptive on Bedrock.
    [
      "bedrock:anthropic.claude-sonnet-5-5",
      "off",
      { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "low" } },
    ],
  ] as const)("%s at %s sends the matching reasoning fields", async (model, level, expected) => {
    const bedrockModelId = `anthropic.${model.slice(model.indexOf("claude-"))}`;
    const sent = await sentBedrockBody(bedrockModelId, bedrockOptions(model, level));
    expect(sent.body.additionalModelRequestFields).toEqual(expected);
  });

  // Cross-region inference profiles keep the `bedrock:` origin, and Bedrock ids
  // carry a -vN[:M] suffix that the capability matchers do not expect. A missed
  // match must not send `disabled` to a model that rejects it (a 400).
  test.each([
    [
      "bedrock:us.anthropic.claude-sonnet-5-5",
      "high",
      { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } },
    ],
    [
      "bedrock:global.anthropic.claude-opus-4-6-v1",
      "xhigh",
      { thinking: { type: "adaptive" }, output_config: { effort: "max" } },
    ],
    // Like the unversioned id: Sonnet 5.5 "off" runs as low adaptive on Bedrock.
    [
      "bedrock:us.anthropic.claude-sonnet-5-5-v1:0",
      "off",
      { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "low" } },
    ],
    [
      "bedrock:eu.anthropic.claude-haiku-5-5-v1:0",
      "off",
      { thinking: { type: "disabled" }, output_config: { effort: "low" } },
    ],
  ] as const)(
    "Bedrock profile id %s at %s sends the matching fields",
    async (model, level, expected) => {
      const sent = await sentBedrockBody(
        model.slice("bedrock:".length),
        bedrockOptions(model, level)
      );
      expect(sent.body.additionalModelRequestFields).toEqual(expected);
    }
  );

  test("non-Claude Bedrock models get no Claude thinking fields", () => {
    expect(bedrockOptions("bedrock:amazon.nova-pro-v1:0", "high")).toEqual({});
  });

  // Budget-thinking models keep main's Bedrock request exactly, at every level
  // (#7180): no thinking or effort field, and the caller's output ceiling and
  // sampling settings untouched.
  test.each([
    "bedrock:anthropic.claude-opus-4-5",
    "anthropic:claude-sonnet-4-5",
    "bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "bedrock:anthropic.claude-haiku-4-5",
    "bedrock:anthropic.claude-opus-4-1",
    "bedrock:anthropic.claude-3-5-sonnet-20240620-v1:0",
  ])("budget-thinking model %s keeps the Bedrock default at every level", async (model) => {
    const bedrockModelId = model.startsWith("bedrock:")
      ? model.slice("bedrock:".length)
      : `anthropic.${model.slice(model.indexOf("claude-"))}`;
    for (const level of ["off", "low", "medium", "high", "xhigh", "max"] as const) {
      const options = bedrockOptions(model, level);
      expect(options).toEqual({});
      const sent = await sentBedrockBody(bedrockModelId, options, {
        maxOutputTokens: 64000,
        temperature: 0.5,
      });
      expect(sent.body.additionalModelRequestFields).toBeUndefined();
      expect(sent.body.inferenceConfig).toEqual({ maxTokens: 64000, temperature: 0.5 });
    }
  });
});
