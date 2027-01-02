import { describe, expect, test } from "bun:test";

import { isCopilotModelAccessible } from "../utils/copilot/modelRouting";
import { createGatewayRouting } from "../utils/providers/gatewayModelCatalog";

import { availableRoutes, isModelAvailable, resolveRoute } from "./resolve";

const MODEL = "anthropic:claude-opus-4-6";
const OPENAI_MODEL = "openai:gpt-5.5";

const EXPLICIT_GATEWAY_MODEL = "openrouter:openai/gpt-5";
const EXPLICIT_COPILOT_MODEL = "github-copilot:gpt-5.5";

function createIsConfigured(configuredProviders: string[]): (provider: string) => boolean {
  const configuredSet = new Set(configuredProviders);
  return (provider: string): boolean => configuredSet.has(provider);
}

function createIsGatewayModelAccessible(
  inaccessibleGatewayModels: Array<[gateway: string, modelId: string]>
): (gateway: string, modelId: string) => boolean {
  const inaccessibleSet = new Set(
    inaccessibleGatewayModels.map(([gateway, modelId]) => `${gateway}:${modelId}`)
  );
  return (gateway: string, modelId: string): boolean =>
    !inaccessibleSet.has(`${gateway}:${modelId}`);
}

function createIsGatewayModelAccessibleFromCopilotCatalog(
  availableCopilotModels: string[]
): (gateway: string, modelId: string) => boolean {
  return (gateway: string, modelId: string): boolean =>
    gateway !== "github-copilot" || isCopilotModelAccessible(modelId, availableCopilotModels);
}

function isModelAvailableForRoutes(options: {
  modelId: string;
  configuredProviders: string[];
  routePriority: string[];
  routeOverrides?: Record<string, string>;
  isGatewayModelAccessible?: (gateway: string, modelId: string) => boolean;
}): boolean {
  return isModelAvailable(
    options.modelId,
    options.routePriority,
    options.routeOverrides ?? {},
    createIsConfigured(options.configuredProviders),
    options.isGatewayModelAccessible
  );
}

describe("resolveRoute", () => {
  test("walks route priority: bedrock, then openrouter, then direct", () => {
    const routePriority = ["bedrock", "openrouter", "direct"];

    const firstConfigured = resolveRoute(
      MODEL,
      routePriority,
      {},
      createIsConfigured(["bedrock", "openrouter", "anthropic"])
    );
    expect(firstConfigured.routeProvider).toBe("bedrock");
    expect(firstConfigured.routeModelId).toBe("anthropic.claude-opus-4-6");

    const secondConfigured = resolveRoute(
      MODEL,
      routePriority,
      {},
      createIsConfigured(["openrouter", "anthropic"])
    );
    expect(secondConfigured.routeProvider).toBe("openrouter");
    expect(secondConfigured.routeModelId).toBe("anthropic/claude-opus-4-6");

    const thirdConfigured = resolveRoute(
      MODEL,
      routePriority,
      {},
      createIsConfigured(["anthropic"])
    );
    expect(thirdConfigured.routeProvider).toBe("anthropic");
    expect(thirdConfigured.routeModelId).toBe("claude-opus-4-6");
  });

  test("falls through to the next route when a gateway rejects the model", () => {
    const resolved = resolveRoute(
      OPENAI_MODEL,
      ["github-copilot", "direct"],
      {},
      createIsConfigured(["github-copilot", "openai"]),
      createIsGatewayModelAccessible([["github-copilot", "gpt-5.5"]])
    );

    expect(resolved.routeProvider).toBe("openai");
    expect(resolved.routeModelId).toBe("gpt-5.5");
  });

  test("selects GitHub Copilot when the gateway accepts the model", () => {
    const resolved = resolveRoute(
      OPENAI_MODEL,
      ["github-copilot", "direct"],
      {},
      createIsConfigured(["github-copilot", "openai"]),
      createIsGatewayModelAccessible([])
    );

    expect(resolved.routeProvider).toBe("github-copilot");
    expect(resolved.routeModelId).toBe("gpt-5.5");
  });

  test("routes Anthropic models through GitHub Copilot when the catalog stores a dot-form model ID", () => {
    const resolved = resolveRoute(
      MODEL,
      ["github-copilot", "direct"],
      {},
      createIsConfigured(["github-copilot", "anthropic"]),
      createIsGatewayModelAccessibleFromCopilotCatalog(["claude-opus-4.6"])
    );

    expect(resolved.routeProvider).toBe("github-copilot");
    expect(resolved.routeModelId).toBe("claude-opus-4-6");
  });

  test("routes OpenAI models through GitHub Copilot without adding a prefix when no callback is provided", () => {
    const resolved = resolveRoute(
      OPENAI_MODEL,
      ["github-copilot", "direct"],
      {},
      createIsConfigured(["github-copilot", "openai"])
    );

    expect(resolved.routeProvider).toBe("github-copilot");
    expect(resolved.routeModelId).toBe("gpt-5.5");
  });

  test("preserves explicit gateway-scoped OpenAI routes without double-prefixing", () => {
    const resolved = resolveRoute(
      EXPLICIT_GATEWAY_MODEL,
      ["openrouter", "direct"],
      {},
      createIsConfigured(["openrouter"])
    );

    expect(resolved.routeProvider).toBe("openrouter");
    expect(resolved.routeModelId).toBe("openai/gpt-5");
  });

  test("falls back from explicit gateway to another gateway when explicit is unconfigured", () => {
    const resolved = resolveRoute(
      EXPLICIT_GATEWAY_MODEL,
      ["openrouter", "coder", "direct"],
      {},
      createIsConfigured(["coder"])
    );

    expect(resolved.routeProvider).toBe("coder");
    expect(resolved.routeModelId).toBe("openai/gpt-5");
  });

  test("explicit gateway input uses canonical route override on fallback", () => {
    const route = resolveRoute(
      EXPLICIT_GATEWAY_MODEL,
      ["direct"],
      { "openai:gpt-5": "coder" },
      createIsConfigured(["coder"])
    );

    expect(route).not.toBeNull();
    expect(route.routeProvider).toBe("coder");
    expect(route.canonical).toBe("openai:gpt-5");
  });

  test("falls back to direct for explicit gateway when nothing is configured", () => {
    const resolved = resolveRoute(
      EXPLICIT_GATEWAY_MODEL,
      ["openrouter", "coder", "direct"],
      {},
      () => false
    );

    expect(resolved.routeProvider).toBe("openai");
    expect(resolved.routeModelId).toBe("gpt-5");
  });

  test("falls back from explicit gateway input when the explicit route rejects the model", () => {
    const resolved = resolveRoute(
      EXPLICIT_GATEWAY_MODEL,
      ["direct"],
      {},
      createIsConfigured(["openrouter", "openai"]),
      createIsGatewayModelAccessible([["openrouter", "openai/gpt-5"]])
    );

    expect(resolved.routeProvider).toBe("openai");
    expect(resolved.routeModelId).toBe("gpt-5");
  });

  test("supports per-model override to specific gateway", () => {
    const resolved = resolveRoute(
      MODEL,
      ["bedrock", "direct"],
      { [MODEL]: "openrouter" },
      createIsConfigured(["openrouter", "bedrock", "anthropic"])
    );

    expect(resolved.routeProvider).toBe("openrouter");
    expect(resolved.routeModelId).toBe("anthropic/claude-opus-4-6");
  });

  test("supports per-model override to GitHub Copilot for OpenAI models", () => {
    const resolved = resolveRoute(
      OPENAI_MODEL,
      ["direct"],
      { [OPENAI_MODEL]: "github-copilot" },
      createIsConfigured(["github-copilot"])
    );

    expect(resolved.routeProvider).toBe("github-copilot");
    expect(resolved.routeModelId).toBe("gpt-5.5");
  });

  test("direct override still resolves directly when origin is configured", () => {
    const resolved = resolveRoute(
      MODEL,
      ["bedrock", "openrouter"],
      { [MODEL]: "direct" },
      createIsConfigured(["bedrock", "openrouter", "anthropic"])
    );

    expect(resolved.routeProvider).toBe("anthropic");
    expect(resolved.routeModelId).toBe("claude-opus-4-6");
  });

  test("direct override falls through when origin is not configured", () => {
    const resolved = resolveRoute(
      MODEL,
      ["bedrock", "openrouter", "direct"],
      { [MODEL]: "direct" },
      createIsConfigured(["bedrock", "openrouter"])
    );

    expect(resolved.routeProvider).toBe("bedrock");
    expect(resolved.routeModelId).toBe("anthropic.claude-opus-4-6");
  });

  test("origin-name override falls through when origin is not configured", () => {
    const resolved = resolveRoute(
      MODEL,
      ["openrouter", "direct"],
      { [MODEL]: "anthropic" },
      createIsConfigured(["openrouter"])
    );

    expect(resolved.routeProvider).toBe("openrouter");
    expect(resolved.routeModelId).toBe("anthropic/claude-opus-4-6");
  });

  test("falls through priority list when override gateway is unconfigured", () => {
    const resolved = resolveRoute(
      MODEL,
      ["bedrock", "direct"],
      { [MODEL]: "openrouter" },
      createIsConfigured(["bedrock", "anthropic"])
    );

    expect(resolved.routeProvider).toBe("bedrock");
  });

  test("empty overrides ignores per-model override and walks priority list", () => {
    // With the override, resolves to openrouter:
    const withOverride = resolveRoute(
      MODEL,
      ["direct", "openrouter"],
      { [MODEL]: "openrouter" },
      createIsConfigured(["anthropic", "openrouter"])
    );
    expect(withOverride.routeProvider).toBe("openrouter");

    // With empty overrides (Auto), walks priority and picks direct:
    const withoutOverride = resolveRoute(
      MODEL,
      ["direct", "openrouter"],
      {},
      createIsConfigured(["anthropic", "openrouter"])
    );
    expect(withoutOverride.routeProvider).toBe("anthropic");
    expect(withoutOverride.routeModelId).toBe("claude-opus-4-6");
  });

  test('matches "direct" route entry when origin is configured', () => {
    const resolved = resolveRoute(
      MODEL,
      ["direct", "openrouter"],
      {},
      createIsConfigured(["anthropic", "openrouter"])
    );

    expect(resolved.routeProvider).toBe("anthropic");
    expect(resolved.routeModelId).toBe("claude-opus-4-6");
  });

  test("falls through when GitHub Copilot rejects an Anthropic model", () => {
    const resolved = resolveRoute(
      MODEL,
      ["github-copilot", "direct"],
      {},
      createIsConfigured(["github-copilot", "anthropic"]),
      createIsGatewayModelAccessible([["github-copilot", "claude-opus-4-6"]])
    );

    expect(resolved.routeProvider).toBe("anthropic");
    expect(resolved.routeModelId).toBe("claude-opus-4-6");
  });

  test("falls back to direct when nothing is configured", () => {
    const resolved = resolveRoute(MODEL, ["bedrock", "openrouter", "direct"], {}, () => false);

    expect(resolved.routeProvider).toBe("anthropic");
    expect(resolved.routeModelId).toBe("claude-opus-4-6");
  });

  test("routes Anthropic models through Bedrock with dot-separated format", () => {
    const resolved = resolveRoute(
      MODEL,
      ["bedrock", "direct"],
      {},
      createIsConfigured(["bedrock", "anthropic"])
    );

    expect(resolved.routeProvider).toBe("bedrock");
    expect(resolved.routeModelId).toBe("anthropic.claude-opus-4-6");
  });
});

describe("TrustedRouter model names", () => {
  const viaTrustedRouter = (model: string) =>
    resolveRoute(model, ["trustedrouter"], {}, createIsConfigured(["trustedrouter"]));

  test.each([
    ["anthropic:claude-opus-5-6", "anthropic/claude-opus-5.6"],
    ["anthropic:claude-opus-5", "anthropic/claude-opus-5"],
    ["openai:gpt-6.2-sol", "openai/gpt-6.2-sol"],
    ["google:gemini-3.8-flash", "google/gemini-3.8-flash"],
    ["xai:grok-4.7", "x-ai/grok-4.7"],
    ["xai:grok-4-1-fast-reasoning", "x-ai/grok-4.1-fast-reasoning"],
    ["meta:muse-wonder-1.0", "meta/muse-wonder"],
    ["deepseek:deepseek-v4-pro", "deepseek/deepseek-v4-pro"],
    ["moonshotai:kimi-k3", "moonshotai/kimi-k3"],
    ["zai:glm-5.3-flash", "z-ai/glm-5.3-flash"],
  ])("sends %s as %s, and reads that name back as the same model", (canonical, routed) => {
    expect(viaTrustedRouter(canonical)).toMatchObject({
      canonical,
      routeProvider: "trustedrouter",
      routeModelId: routed,
    });
    expect(viaTrustedRouter(`trustedrouter:${routed}`)).toMatchObject({
      canonical,
      routeProvider: "trustedrouter",
      routeModelId: routed,
    });
  });

  test("does not read the snapshot date of a Claude model as a minor version", () => {
    expect(viaTrustedRouter("anthropic:claude-opus-4-20250514").routeModelId).toBe(
      "anthropic/claude-opus-4-20250514"
    );
  });

  test("keeps a model of a vendor Xum has no provider for", () => {
    expect(viaTrustedRouter("trustedrouter:qwen/qwen3.8-max")).toMatchObject({
      canonical: "trustedrouter:qwen/qwen3.8-max",
      routeProvider: "trustedrouter",
      routeModelId: "qwen/qwen3.8-max",
    });
  });
});

describe("isModelAvailable", () => {
  test("returns true when direct route is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["anthropic"],
        routePriority: ["direct"],
      })
    ).toBe(true);
  });

  test("returns true for explicit gateway-scoped models when only the direct provider is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: EXPLICIT_GATEWAY_MODEL,
        configuredProviders: ["openai"],
        routePriority: ["direct"],
      })
    ).toBe(true);
  });

  test("returns true for explicit gateway-scoped models when the gateway is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: EXPLICIT_GATEWAY_MODEL,
        configuredProviders: ["openrouter"],
        routePriority: ["openrouter", "direct"],
      })
    ).toBe(true);
  });

  test("returns true for explicit gateway models when a fallback route is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: EXPLICIT_GATEWAY_MODEL,
        configuredProviders: ["coder"],
        routePriority: ["openrouter", "coder", "direct"],
      })
    ).toBe(true);
  });

  test("returns false for explicit gateway models when the configured gateway rejects the model", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: EXPLICIT_COPILOT_MODEL,
        configuredProviders: ["github-copilot"],
        routePriority: ["direct"],
        isGatewayModelAccessible: createIsGatewayModelAccessible([["github-copilot", "gpt-5.5"]]),
      })
    ).toBe(false);
  });

  test("returns true when gateway route is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["openrouter"],
        routePriority: ["openrouter", "direct"],
      })
    ).toBe(true);
  });

  test("returns true when Bedrock can route the model", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["bedrock"],
        routePriority: ["bedrock", "direct"],
      })
    ).toBe(true);
  });

  test("returns true when GitHub Copilot can route an OpenAI model", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: OPENAI_MODEL,
        configuredProviders: ["github-copilot"],
        routePriority: ["github-copilot", "direct"],
      })
    ).toBe(true);
  });

  test("returns false when a configured gateway is absent from routePriority", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["openrouter"],
        routePriority: ["direct"],
      })
    ).toBe(false);
  });

  test("returns false when the only gateway route rejects the model", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: OPENAI_MODEL,
        configuredProviders: ["github-copilot"],
        routePriority: ["github-copilot"],
        isGatewayModelAccessible: createIsGatewayModelAccessible([["github-copilot", "gpt-5.5"]]),
      })
    ).toBe(false);
  });

  test("returns true when an override selects a configured gateway outside routePriority", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["openrouter"],
        routePriority: ["direct"],
        routeOverrides: { [MODEL]: "openrouter" },
      })
    ).toBe(true);
  });

  test("falls through an unconfigured override to a viable priority route", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: ["bedrock"],
        routePriority: ["bedrock", "direct"],
        routeOverrides: { [MODEL]: "openrouter" },
      })
    ).toBe(true);
  });

  test("returns false when no route is configured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: MODEL,
        configuredProviders: [],
        routePriority: ["bedrock", "openrouter", "direct"],
      })
    ).toBe(false);
  });
  test("explicit gateway model finds canonical route override on fallback", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: EXPLICIT_GATEWAY_MODEL,
        configuredProviders: ["coder"],
        routePriority: ["direct"],
        routeOverrides: { "openai:gpt-5": "coder" },
      })
    ).toBe(true);
  });

  test("explicit bedrock model falls back to direct anthropic when bedrock is unconfigured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: "bedrock:anthropic.claude-opus-4-6",
        configuredProviders: ["anthropic"],
        routePriority: ["direct"],
      })
    ).toBe(true);
  });

  test("explicit bedrock model falls back to another gateway when bedrock is unconfigured", () => {
    expect(
      isModelAvailableForRoutes({
        modelId: "bedrock:anthropic.claude-opus-4-6",
        configuredProviders: ["openrouter"],
        routePriority: ["openrouter", "direct"],
      })
    ).toBe(true);
  });
});

describe("availableRoutes", () => {
  test("includes GitHub Copilot for OpenAI models when configured", () => {
    const routes = availableRoutes(OPENAI_MODEL, createIsConfigured(["github-copilot"]));

    expect(routes).toEqual([
      {
        route: "openrouter",
        displayName: "OpenRouter",
        isConfigured: false,
      },
      {
        route: "trustedrouter",
        displayName: "TrustedRouter",
        isConfigured: false,
      },
      {
        route: "github-copilot",
        displayName: "GitHub Copilot",
        isConfigured: true,
      },
      {
        route: "coder",
        displayName: "Coder",
        isConfigured: false,
      },
      {
        route: "direct",
        displayName: "Direct (OpenAI)",
        isConfigured: false,
      },
    ]);
  });

  test("includes GitHub Copilot for built-in Anthropic models when Copilot is configured and accepts the model", () => {
    const routes = availableRoutes(
      MODEL,
      createIsConfigured(["anthropic", "github-copilot"]),
      createIsGatewayModelAccessibleFromCopilotCatalog(["claude-opus-4.6"])
    );

    expect(routes).toContainEqual({
      route: "github-copilot",
      displayName: "GitHub Copilot",
      isConfigured: true,
    });
    expect(routes).toContainEqual({
      route: "direct",
      displayName: "Direct (Anthropic)",
      isConfigured: true,
    });
  });

  test("excludes GitHub Copilot for Anthropic models when the catalog rejects the model", () => {
    const routes = availableRoutes(
      MODEL,
      createIsConfigured(["anthropic", "github-copilot"]),
      createIsGatewayModelAccessibleFromCopilotCatalog(["claude-sonnet-4.5"])
    );

    expect(routes.some((route) => route.route === "github-copilot")).toBe(false);
    expect(routes).toContainEqual({
      route: "direct",
      displayName: "Direct (Anthropic)",
      isConfigured: true,
    });
  });

  test("returns all eligible gateways plus direct with configuration status", () => {
    const routes = availableRoutes(MODEL, createIsConfigured(["openrouter", "bedrock"]));

    expect(routes).toEqual([
      {
        route: "openrouter",
        displayName: "OpenRouter",
        isConfigured: true,
      },
      {
        route: "trustedrouter",
        displayName: "TrustedRouter",
        isConfigured: false,
      },
      {
        route: "github-copilot",
        displayName: "GitHub Copilot",
        isConfigured: false,
      },
      {
        route: "coder",
        displayName: "Coder",
        isConfigured: false,
      },
      {
        route: "bedrock",
        displayName: "Bedrock",
        isConfigured: true,
      },
      {
        route: "direct",
        displayName: "Direct (Anthropic)",
        isConfigured: false,
      },
    ]);
  });

  test("excludes direct routes for explicit gateway models that the catalog rejects", () => {
    const routes = availableRoutes(
      EXPLICIT_COPILOT_MODEL,
      createIsConfigured(["github-copilot"]),
      createIsGatewayModelAccessible([["github-copilot", "gpt-5.5"]])
    );

    expect(routes).toEqual([]);
  });

  test("excludes gateway routes that cannot access the model", () => {
    const routes = availableRoutes(
      OPENAI_MODEL,
      createIsConfigured(["github-copilot"]),
      // Coder is excluded via its own catalog entry to prove the gate applies
      // to every gateway, not just Copilot.
      createIsGatewayModelAccessible([
        ["github-copilot", "gpt-5.5"],
        ["coder", "openai/gpt-5.5"],
      ])
    );

    expect(routes).toEqual([
      {
        route: "openrouter",
        displayName: "OpenRouter",
        isConfigured: false,
      },
      {
        route: "trustedrouter",
        displayName: "TrustedRouter",
        isConfigured: false,
      },
      {
        route: "direct",
        displayName: "Direct (OpenAI)",
        isConfigured: false,
      },
    ]);
  });
});

describe("Coder canonicalRoutes resolver", () => {
  const coderOnly = createIsConfigured(["coder"]);
  const mappedCoder = createGatewayRouting({
    coder: {
      canonicalRoutes: { anthropic: "claude-aws-us-east-2", google: "agents-google" },
      discoveredProviders: [
        { name: "claude-aws-us-east-2", type: "anthropic" },
        { name: "agents-google", type: "google" },
      ],
    },
  });

  test("routes canonical models to the mapped instance; explicit selections stay literal", () => {
    const route = resolveRoute(
      MODEL,
      ["coder"],
      {},
      coderOnly,
      mappedCoder.isGatewayModelAccessible,
      mappedCoder.resolveGatewayModelId
    );
    expect(route.routeProvider).toBe("coder");
    expect(route.routeModelId).toBe("claude-aws-us-east-2/claude-opus-4-6");
    expect(route.canonical).toBe(MODEL);

    const explicit = resolveRoute(
      "coder:anthropic/claude-opus-4-6",
      ["coder"],
      {},
      coderOnly,
      mappedCoder.isGatewayModelAccessible,
      mappedCoder.resolveGatewayModelId
    );
    expect(explicit.routeModelId).toBe("anthropic/claude-opus-4-6");
  });

  test("a direct override still wins over the mapped instance", () => {
    const route = resolveRoute(
      MODEL,
      ["coder"],
      { [MODEL]: "direct" },
      createIsConfigured(["coder", "anthropic"]),
      mappedCoder.isGatewayModelAccessible,
      mappedCoder.resolveGatewayModelId
    );
    expect(route.routeProvider).toBe("anthropic");
  });

  test("google is routable through Coder only when mapped to a known google instance", () => {
    const geminiModel = "google:gemini-3.8-flash";
    const unmapped = createGatewayRouting({ coder: {} });
    const mismatched = createGatewayRouting({
      coder: {
        canonicalRoutes: { google: "claude-aws-us-east-2" },
        discoveredProviders: [{ name: "claude-aws-us-east-2", type: "anthropic" }],
      },
    });
    const availableVia = (routing: typeof unmapped) => ({
      available: isModelAvailable(
        geminiModel,
        ["coder"],
        {},
        coderOnly,
        routing.isGatewayModelAccessible,
        routing.resolveGatewayModelId
      ),
      routes: availableRoutes(
        geminiModel,
        coderOnly,
        routing.isGatewayModelAccessible,
        routing.resolveGatewayModelId
      ).map((route) => route.route),
    });

    expect(availableVia(mappedCoder).available).toBe(true);
    expect(availableVia(mappedCoder).routes).toContain("coder");
    expect(availableVia(unmapped).available).toBe(false);
    expect(availableVia(unmapped).routes).not.toContain("coder");
    expect(availableVia(mismatched).available).toBe(false);
  });

  test("a mapping to an unknown instance makes the origin unroutable through Coder", () => {
    const stale = createGatewayRouting({
      coder: {
        canonicalRoutes: { anthropic: "deleted-instance" },
        discoveredProviders: [{ name: "anthropic", type: "anthropic" }],
      },
    });
    expect(
      isModelAvailable(
        MODEL,
        ["coder"],
        {},
        coderOnly,
        stale.isGatewayModelAccessible,
        stale.resolveGatewayModelId
      )
    ).toBe(false);
  });

  test("without a mapping anthropic keeps the default-named instance", () => {
    const unmapped = createGatewayRouting({ coder: {} });
    const route = resolveRoute(
      MODEL,
      ["coder"],
      {},
      coderOnly,
      unmapped.isGatewayModelAccessible,
      unmapped.resolveGatewayModelId
    );
    expect(route.routeModelId).toBe("anthropic/claude-opus-4-6");
  });
});
