import { describe, expect, test } from "bun:test";

import type { ProvidersConfigMap } from "@/common/orpc/types";
import {
  getFastModeProvider,
  getFastModeUnavailableReason,
  resolveChatServiceTier,
  resolveFastModeToggle,
  toggleServiceTier,
  ultrafastModeAvailable,
} from "./fastModeServiceTier";

const OPENAI_CONFIG = { apiKeySet: true, isEnabled: true, isConfigured: true };

describe("fast mode service tier", () => {
  test("says whether the model or its route lacks fast mode (#5753)", () => {
    // No route gives these models fast mode.
    expect(getFastModeUnavailableReason("google:gemini-3-pro", null)).toBe("model");
    expect(getFastModeUnavailableReason("anthropic:claude-haiku-4-5", null)).toBe("model");
    expect(getFastModeUnavailableReason("xai:grok-code-fast-1", null)).toBe("model");
    // These models have fast mode, so a null provider means the route cannot send it.
    expect(getFastModeUnavailableReason("openrouter:anthropic/claude-opus-5-5", null)).toBe(
      "route"
    );
    expect(getFastModeUnavailableReason("openrouter:openai/gpt-6-astra", null)).toBe("route");
    expect(getFastModeUnavailableReason("xai:grok-4.7", null)).toBe("route");

    // The capability comes from the provider config, whatever the route.
    const anthropic = { apiKeySet: true, isEnabled: true, isConfigured: true };
    const mapped = {
      anthropic: {
        ...anthropic,
        models: [
          { id: "team-opus", mappedToModel: "anthropic:claude-opus-5-5" },
          { id: "team-haiku", mappedToModel: "anthropic:claude-haiku-4-5" },
        ],
      },
    } as unknown as ProvidersConfigMap;
    expect(getFastModeUnavailableReason("anthropic:team-opus", mapped)).toBe("route");
    expect(getFastModeUnavailableReason("anthropic:team-haiku", mapped)).toBe("model");
    const custom = {
      anthropic,
      "team-claude": { ...anthropic, providerType: "anthropic-messages" },
      "team-compat": { ...anthropic, providerType: "openai-compatible" },
    } as unknown as ProvidersConfigMap;
    // An anthropic-messages provider serving Haiku lacks Fast mode on every endpoint.
    expect(getFastModeUnavailableReason("team-claude:claude-haiku-4-5", custom)).toBe("model");
    // #5764: an unknown identity cannot rule fast mode out, so the route is the reason. A generic
    // OpenAI-compatible dialect, a Copilot model and a bare Coder model have no known identity.
    expect(getFastModeUnavailableReason("team-compat:claude-opus-5-5", custom)).toBe("route");
    expect(getFastModeUnavailableReason("team-compat:claude-haiku-4-5", custom)).toBe("route");
    expect(getFastModeUnavailableReason("github-copilot:claude-opus-5-5", null)).toBe("route");
    expect(getFastModeUnavailableReason("coder:claude-opus-5-5", null)).toBe("route");
    // A local model has no Fast mode on any route.
    expect(getFastModeUnavailableReason("ollama:llama3", null)).toBe("model");
    // A Coder or Bedrock model with a known upstream keeps the model reason.
    expect(getFastModeUnavailableReason("coder:anthropic/claude-haiku-4-5", null)).toBe("model");
    expect(getFastModeUnavailableReason("bedrock:anthropic.claude-haiku-4-5", null)).toBe("model");
  });

  test("resolves direct native providers and rejects gateway routes", () => {
    expect(getFastModeProvider("openai:gpt-5.6-sol", { resolvedRouteProvider: "direct" })).toBe(
      "openai"
    );
    expect(getFastModeProvider("xai:grok-4.7", { resolvedRouteProvider: "direct" })).toBe("xai");
    expect(getFastModeProvider("xai:grok-4.6", { resolvedRouteProvider: "direct" })).toBe("xai");
    expect(getFastModeProvider("xai:grok-4.5", { resolvedRouteProvider: "direct" })).toBe("xai");
    expect(getFastModeProvider("xai:grok-4.7", { resolvedRouteProvider: "openrouter" })).toBeNull();
    expect(
      getFastModeProvider("xai:team-grok", {
        resolvedRouteProvider: "direct",
        providersConfig: {
          xai: {
            apiKeySet: true,
            isEnabled: true,
            isConfigured: true,
            models: [{ id: "team-grok", mappedToModel: "xai:grok-4.5" }],
          },
        },
      })
    ).toBe("xai");
    expect(
      getFastModeProvider("xai:grok-code-fast-1", { resolvedRouteProvider: "direct" })
    ).toBeNull();
    expect(getFastModeProvider("anthropic:claude-sonnet-4-5")).toBeNull();
  });

  test("offers the shared OpenAI tier on explicit and preference-routed gateways", () => {
    for (const route of ["coder", "openrouter", "github-copilot"]) {
      const providersConfig = {
        [route]: { apiKeySet: true, isConfigured: true, isEnabled: true },
        openai: { apiKeySet: false, isEnabled: true, isConfigured: false, codexOauthSet: true },
      };
      expect(
        getFastModeProvider("openai:gpt-6-astra", { resolvedRouteProvider: route, providersConfig })
      ).toBe("openai");
      const modelId = route === "github-copilot" ? "gpt-6-astra" : "openai/gpt-6-astra";
      expect(getFastModeProvider(`${route}:${modelId}`, { providersConfig })).toBe("openai");
    }
  });

  test("uses Coder instance types rather than names or capability mappings", () => {
    const provider = (name: string, type?: string) =>
      getFastModeProvider(`coder:${name}/gpt-6-astra`, {
        resolvedRouteProvider: "coder",
        providersConfig: {
          openai: { apiKeySet: false, isEnabled: true, isConfigured: false },
          coder: {
            apiKeySet: false,
            isEnabled: true,
            isConfigured: true,
            discoveredProviders: type ? [{ name, type }] : [],
            models: [{ id: `${name}/gpt-6-astra`, mappedToModel: "openai:gpt-6-astra" }],
          },
        },
      });
    expect(provider("prod-ai", "openai")).toBe("openai");
    expect(provider("chat-proxy", "openai-compat")).toBe("openai");
    expect(provider("openai", "anthropic")).toBeNull();
    expect(provider("openai", "google")).toBeNull();
    expect(provider("openai", "copilot")).toBeNull();
    expect(provider("unknown-instance")).toBeNull();
  });

  test("offers Ultrafast on the Codex OAuth transport only for supported models", () => {
    const providersConfig = {
      openai: { apiKeySet: false, isEnabled: true, isConfigured: true, codexOauthSet: true },
      coder: {
        apiKeySet: false,
        isConfigured: true,
        isEnabled: false,
        discoveredProviders: [{ name: "prod-ai", type: "openai" }],
      },
    };
    expect(getFastModeProvider("openai:gpt-6.2-astra", { providersConfig })).toBe("openai");
    expect(ultrafastModeAvailable("openai:gpt-6.2-astra", { providersConfig })).toBe(true);
    expect(ultrafastModeAvailable("openai:gpt-6-luna", { providersConfig })).toBe(false);
    // GPT-6.3 Astra keeps Fast but has no Ultrafast.
    expect(getFastModeProvider("openai:gpt-6.3-astra", { providersConfig })).toBe("openai");
    expect(ultrafastModeAvailable("openai:gpt-6.3-astra", { providersConfig })).toBe(false);
    expect(
      ultrafastModeAvailable("openai:gpt-6.2-astra", {
        providersConfig: {
          openai: { ...providersConfig.openai, apiKeySet: true, codexOauthDefaultAuth: "apiKey" },
        },
      })
    ).toBe(true);
    expect(
      getFastModeProvider("coder:prod-ai/gpt-6.2-astra", {
        providersConfig,
        resolvedRouteProvider: "direct",
      })
    ).toBe("openai");
    expect(
      ultrafastModeAvailable("coder:prod-ai/gpt-6.2-astra", {
        providersConfig,
        resolvedRouteProvider: "direct",
      })
    ).toBe(true);
    expect(
      getFastModeProvider("openai:gpt-6.2-astra", {
        providersConfig: {
          openai: { ...providersConfig.openai, apiKeySet: true, wireFormat: "chatCompletions" },
        },
      })
    ).toBe("openai");
  });

  test("follows a custom-named Coder instance's fallback without treating mappings as routes", () => {
    const providersConfig = {
      openai: { apiKeySet: false, isEnabled: true, isConfigured: false },
      coder: {
        apiKeySet: false,
        isConfigured: true,
        isEnabled: false,
        discoveredProviders: [{ name: "prod-ai", type: "openai" }],
      },
    };
    expect(
      getFastModeProvider("coder:prod-ai/gpt-6-astra", {
        providersConfig,
        resolvedRouteProvider: "direct",
      })
    ).toBe("openai");
    for (const model of [
      "openrouter:anthropic/claude-sonnet-4-5",
      "github-copilot:claude-sonnet-4.5",
      "github-copilot:gemini-3-pro",
    ]) {
      expect(getFastModeProvider(model)).toBeNull();
    }
  });

  test("offers Ultrafast only where the request path would send it", () => {
    const openai = { apiKeySet: true, isEnabled: true, isConfigured: true };
    const config = (extra: object = {}): ProvidersConfigMap => ({
      openai: { ...openai, ...extra },
    });
    expect(ultrafastModeAvailable("openai:gpt-6.1-sol", { providersConfig: config() })).toBe(true);
    expect(ultrafastModeAvailable("openai:gpt-6-astra", { providersConfig: config() })).toBe(true);
    // Fast-capable but not Ultrafast-capable model.
    expect(ultrafastModeAvailable("openai:gpt-6-luna", { providersConfig: config() })).toBe(false);
    // Chat Completions rejects the tier.
    expect(
      ultrafastModeAvailable("openai:gpt-6.1-sol", {
        providersConfig: config({ wireFormat: "chatCompletions" }),
      })
    ).toBe(false);
    // Coder pins each instance's wire; the direct OpenAI wire setting must not override it.
    const viaCoder = (type: string) =>
      ultrafastModeAvailable("coder:prod/gpt-6.1-sol", {
        resolvedRouteProvider: "coder",
        providersConfig: {
          openai: { ...openai, wireFormat: "responses" },
          coder: {
            apiKeySet: false,
            isEnabled: true,
            isConfigured: true,
            discoveredProviders: [{ name: "prod", type }],
            models: [{ id: "prod/gpt-6.1-sol", mappedToModel: "openai:gpt-6.1-sol" }],
          },
        },
      });
    expect(viaCoder("openai")).toBe(true);
    expect(viaCoder("openai-compat")).toBe(false);
    // Gateways with their own adapters forward Fast but not Ultrafast: the gate fails closed.
    for (const route of ["github-copilot", "openrouter"]) {
      const gatewayOptions = { resolvedRouteProvider: route, providersConfig: config({}) };
      gatewayOptions.providersConfig[route] = {
        apiKeySet: true,
        isEnabled: true,
        isConfigured: true,
      };
      expect(getFastModeProvider("openai:gpt-6.1-sol", gatewayOptions)).toBe("openai");
      expect(ultrafastModeAvailable("openai:gpt-6.1-sol", gatewayOptions)).toBe(false);
    }
    // Non-OpenAI Fast modes have no Ultrafast tier.
    expect(ultrafastModeAvailable("xai:grok-4.7", { providersConfig: null })).toBe(false);
  });

  test("offers Anthropic Fast mode only for supported models on the direct API", () => {
    const anthropic = { apiKeySet: true, isEnabled: true, isConfigured: true };
    for (const model of [
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "claude-opus-5-5",
      "claude-opus-5",
    ]) {
      expect(
        getFastModeProvider(`anthropic:${model}`, {
          resolvedRouteProvider: "direct",
          providersConfig: { anthropic },
        })
      ).toBe("anthropic");
    }
    // Opus 4.7 errors and Opus 4.6 silently runs at standard speed. Fable/Mythos
    // gained Fast mode with 5.2; earlier versions do not have it. Opus 4.8 loses it
    // on 2026-11-30.
    for (const model of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-sonnet-5",
      "claude-fable-5-1",
      "claude-mythos-5-1",
    ]) {
      expect(getFastModeProvider(`anthropic:${model}`, { resolvedRouteProvider: "direct" })).toBe(
        null
      );
    }
    // Mapped aliases inherit their target's support.
    expect(
      getFastModeProvider("anthropic:team-opus", {
        resolvedRouteProvider: "direct",
        providersConfig: {
          anthropic: {
            ...anthropic,
            models: [{ id: "team-opus", mappedToModel: "anthropic:claude-opus-5-5" }],
          },
        },
      })
    ).toBe("anthropic");
  });

  test("hides Anthropic Fast mode where Xum cannot send it: other wires, ZDR, no Anthropic config", () => {
    const anthropic = { apiKeySet: true, isEnabled: true, isConfigured: true };
    const gateway = { apiKeySet: true, isEnabled: true, isConfigured: true };
    // These gateways build the request with their own SDKs, which have no Anthropic `speed`.
    for (const route of ["openrouter", "bedrock"]) {
      expect(
        getFastModeProvider("anthropic:claude-opus-5-5", {
          resolvedRouteProvider: route,
          providersConfig: { anthropic, [route]: gateway },
        })
      ).toBeNull();
    }
    expect(
      getFastModeProvider("openrouter:anthropic/claude-opus-5-5", {
        providersConfig: { anthropic, openrouter: gateway },
      })
    ).toBeNull();
    expect(
      getFastModeProvider("anthropic:claude-opus-5-5", {
        resolvedRouteProvider: "direct",
        providersConfig: { anthropic: { ...anthropic, disableBetaFeatures: true } },
      })
    ).toBeNull();
    expect(
      getFastModeProvider("anthropic:claude-opus-5-5", {
        resolvedRouteProvider: "direct",
        providersConfig: { openai: anthropic },
      })
    ).toBeNull();
  });

  // Endpoint support keeps changing (Google Cloud and Foundry gained Fast mode after Xum first
  // shipped it), so the endpoint answers for itself: one without Fast mode rejects the request.
  test("offers Anthropic Fast mode on any Anthropic endpoint, whatever its base URL", () => {
    const anthropic = { apiKeySet: true, isEnabled: true, isConfigured: true };
    const withBase = (config: Record<string, string>) =>
      getFastModeProvider("anthropic:claude-opus-5-5", {
        resolvedRouteProvider: "direct",
        providersConfig: { anthropic: { ...anthropic, ...config } },
      });
    expect(withBase({ baseUrl: "https://api.anthropic.com" })).toBe("anthropic");
    expect(withBase({ baseUrl: "https://llm-proxy.example.com/anthropic" })).toBe("anthropic");
    expect(withBase({ baseUrlResolved: "https://dogfood.example/api/v2/ai-gateway/claude" })).toBe(
      "anthropic"
    );
  });

  test("offers Anthropic Fast mode on custom providers and Coder instances that speak the Anthropic wire", () => {
    const anthropic = { apiKeySet: true, isEnabled: true, isConfigured: true };
    const custom = {
      anthropic,
      "team-claude": { ...anthropic, providerType: "anthropic-messages" },
      "team-compat": { ...anthropic, providerType: "openai-compatible" },
    } as unknown as ProvidersConfigMap;
    expect(getFastModeProvider("team-claude:claude-opus-5-5", { providersConfig: custom })).toBe(
      "anthropic"
    );
    expect(getFastModeProvider("team-claude:claude-haiku-4-5", { providersConfig: custom })).toBe(
      null
    );
    expect(getFastModeProvider("team-compat:claude-opus-5-5", { providersConfig: custom })).toBe(
      null
    );

    const coder = (type: string) =>
      getFastModeProvider("coder:claude/claude-opus-5-5", {
        resolvedRouteProvider: "coder",
        providersConfig: {
          anthropic,
          coder: {
            apiKeySet: false,
            isEnabled: true,
            isConfigured: true,
            discoveredProviders: [{ name: "claude", type }],
          },
        } as unknown as ProvidersConfigMap,
      });
    // A bedrock-typed instance speaks the Anthropic wire too; its upstream answers for Fast.
    expect(coder("anthropic")).toBe("anthropic");
    expect(coder("bedrock")).toBe("anthropic");
    expect(coder("openai-compat")).toBeNull();
  });

  test("a chat's speed pick wins over every provider's default, so it survives model switches", () => {
    const providersConfig: ProvidersConfigMap = {
      openai: { ...OPENAI_CONFIG, serviceTier: "flex" },
      xai: { ...OPENAI_CONFIG, serviceTier: "default" },
      anthropic: { ...OPENAI_CONFIG, speed: "fast" },
    };
    // A pick made under one provider reads the same under the others.
    for (const provider of ["openai", "xai", "anthropic"] as const) {
      expect(resolveChatServiceTier(provider, "priority", providersConfig)).toBe("priority");
      expect(resolveChatServiceTier(provider, "default", providersConfig)).toBe("default");
    }
    // Without a pick, the chat inherits the current provider's default.
    expect(resolveChatServiceTier("openai", undefined, providersConfig)).toBe("flex");
    expect(resolveChatServiceTier("xai", undefined, providersConfig)).toBe("default");
    // Anthropic has none: its provider-wide speed reached every endpoint and background call.
    expect(resolveChatServiceTier("anthropic", undefined, providersConfig)).toBeUndefined();
  });

  test("a Settings default picked at launch offers Fast and shows only its own pick", () => {
    const providersConfig: ProvidersConfigMap = {
      openai: { ...OPENAI_CONFIG, serviceTier: "priority" },
    };
    const deferred = { fastModeProvider: null, deferred: true, providersConfig };
    // No provider default leaks in: unset reads as off, so toggling it on stores Fast.
    expect(resolveFastModeToggle({ ...deferred, serviceTier: undefined })).toEqual({
      available: true,
      serviceTier: undefined,
    });
    expect(resolveFastModeToggle({ ...deferred, serviceTier: "priority" }).serviceTier).toBe(
      "priority"
    );
    // A known model on a Fast route still inherits its provider's default.
    expect(
      resolveFastModeToggle({
        fastModeProvider: "openai",
        deferred: false,
        serviceTier: undefined,
        providersConfig,
      })
    ).toEqual({ available: true, serviceTier: "priority" });
    // A known model without Fast shows no toggle and no speed, whatever is stored.
    expect(
      resolveFastModeToggle({
        fastModeProvider: null,
        deferred: false,
        serviceTier: "priority",
        providersConfig,
      })
    ).toEqual({ available: false, serviceTier: undefined });
  });

  test("turning an inherited Fast default off pins Standard on the chat", () => {
    const providersConfig: ProvidersConfigMap = {
      openai: { ...OPENAI_CONFIG, serviceTier: "priority" },
    };
    const inherited = resolveChatServiceTier("openai", undefined, providersConfig);
    expect(toggleServiceTier(inherited, "priority")).toBe("default");
    expect(toggleServiceTier(undefined, "priority")).toBe("priority");
    expect(toggleServiceTier("ultrafast", "priority")).toBe("priority");
  });
});
