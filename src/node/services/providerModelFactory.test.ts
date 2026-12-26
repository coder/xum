import { ProvidersConfigStore, type ProvidersConfig } from "@/node/config";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type ModelMessage,
  type Tool,
} from "ai";
import type { GoogleVertexProviderSettings } from "@ai-sdk/google-vertex";
import type { Experimental_DecisionModelV4, SharedV4ProviderOptions } from "@ai-sdk/provider";
import { xai } from "@ai-sdk/xai";
import { z } from "zod";
import { Cause, Effect, Exit, Option } from "effect";
import { makeEvaluationService } from "@/node/services/evaluation/evaluationService";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Config } from "@/node/config";
import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import type { ThinkingLevel } from "@/common/types/thinking";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { CODEX_ENDPOINT, CODEX_OAUTH_ROUTED_HEADER } from "@/common/constants/codexOAuth";
import { PROVIDER_REGISTRY } from "@/common/constants/providers";
import { CUSTOM_PROVIDER_TYPES } from "@/common/utils/providers/customProviders";
import {
  buildProviderOptions,
  buildRequestHeaders,
  resolveProviderOptionsNamespaceKey,
} from "@/common/utils/ai/providerOptions";
import { Ok } from "@/common/types/result";
import { enforceThinkingPolicy } from "@/common/utils/thinking/policy";
import { TOOL_PAYLOAD_DEPTH_REJECTION } from "@/common/utils/tools/toolPayloadDepth";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { MAX_CREDENTIAL_FILE_BYTES } from "@/node/utils/providerRequirements";
import {
  ProviderModelFactory,
  buildAIProviderRequestHeaders,
  classifyCopilotInitiator,
  XUM_AI_PROVIDER_USER_AGENT,
  normalizeCodexResponsesBody,
  markCodexOauthRoutedResponse,
  normalizeOpenAICompatibleBaseURL,
  resolveAIProviderHeaderSource,
  requestEndpoint,
  resolveOpenAIWebSocketResponsesUrl,
  wrapFetchWithAnthropicCacheControl,
  wrapFetchWithXAIServiceTier,
  withAnthropicEvaluationEffort,
  type OauthServiceBindings,
} from "./providerModelFactory";
import { hasLanguageModelCleanup, runLanguageModelCleanup } from "./languageModelCleanup";
import * as openAIWebSocketTransport from "./openAIWebSocketTransportFetch";
import type { DevToolsService } from "./devToolsService";
import { CodexOauthService } from "./codexOauthService";
import type { CoderOauthService } from "./coderOauthService";
import { ProviderService } from "./providerService";
import type { TimelineEventDraft } from "@/common/orpc/schemas/timeline";

const LOCAL_VLLM_BASE_URL = "http://localhost:8000/v1";
const LOCAL_VLLM_MODEL = "qwen3-coder";
const COPILOT_TOKEN = "copilot-token";

function saveLocalVllmConfig(config: Config, overrides: Record<string, unknown> = {}): void {
  new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
    "local-vllm": {
      providerType: "openai-compatible",
      baseUrl: LOCAL_VLLM_BASE_URL,
      ...overrides,
    },
  } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
}

function saveCopilotConfig(config: Config, models: unknown): void {
  new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
    "github-copilot": {
      apiKey: COPILOT_TOKEN,
      models,
    },
  } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
}

async function saveRoutePriority(
  config: Config,
  routePriority: string[],
  overrides: Record<string, unknown> = {}
): Promise<void> {
  await config.editConfig(() => ({
    ...config.loadConfigOrDefault(),
    ...overrides,
    routePriority,
  }));
}

type ResolveAndCreateModelResult = Awaited<
  ReturnType<ProviderModelFactory["resolveAndCreateModel"]>
>;
type SuccessfulResolvedModel = Extract<ResolveAndCreateModelResult, { success: true }>["data"];

function expectSuccessfulRouteResult(
  result: ResolveAndCreateModelResult,
  expected: {
    effectiveModelString: string;
    routeProvider: SuccessfulResolvedModel["routeProvider"];
  }
): void {
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error(`Expected route creation to succeed, got ${result.error.type}`);
  }
  expect(result.data.effectiveModelString).toBe(expected.effectiveModelString);
  expect(result.data.routeProvider).toBe(expected.routeProvider);
}

async function withTempConfig(
  run: (
    config: Config,
    factory: ProviderModelFactory,
    oauth: OauthServiceBindings,
    providersConfigStore: ProvidersConfigStore
  ) => Promise<void> | void
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mux-provider-model-factory-"));

  try {
    const config = new Config(tmpDir);
    const providersConfigStore = new ProvidersConfigStore(config.rootDir);
    const providerService = new ProviderService(config, providersConfigStore);
    const oauth: OauthServiceBindings = {};
    const factory = new ProviderModelFactory(
      config,
      providerService,
      oauth,
      undefined,
      providersConfigStore
    );
    await run(config, factory, oauth, providersConfigStore);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function withOpenAIBaseUrlEnvUnset(run: () => Promise<void>): Promise<void> {
  const savedBaseUrl = process.env.OPENAI_BASE_URL;
  const savedApiBase = process.env.OPENAI_API_BASE;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_API_BASE;
  try {
    await run();
  } finally {
    if (savedBaseUrl === undefined) {
      delete process.env.OPENAI_BASE_URL;
    } else {
      process.env.OPENAI_BASE_URL = savedBaseUrl;
    }
    if (savedApiBase === undefined) {
      delete process.env.OPENAI_API_BASE;
    } else {
      process.env.OPENAI_API_BASE = savedApiBase;
    }
  }
}

/**
 * Unsets `names` for every test in the calling describe block and restores them afterwards.
 * Coder workspaces export gateway base URLs (ANTHROPIC_BASE_URL, OPENAI_BASE_URL) that would
 * silently move these cases off the first-party route they test (#5414).
 */
function unsetEnvForEachTest(...names: string[]): void {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const name of names) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    saved.clear();
  });
}

describe("resolveOpenAIWebSocketResponsesUrl", () => {
  it("uses the official default when no base URL is configured", () => {
    expect(resolveOpenAIWebSocketResponsesUrl(undefined)).toBeUndefined();
  });

  it("maps HTTPS and HTTP OpenAI base URLs to Responses WebSocket URLs", () => {
    expect(resolveOpenAIWebSocketResponsesUrl("https://api.openai.com/v1")).toBe(
      "wss://api.openai.com/v1/responses"
    );
    expect(resolveOpenAIWebSocketResponsesUrl("http://localhost:8080/openai/v1/")).toBe(
      "ws://localhost:8080/openai/v1/responses"
    );
  });
});

describe("normalizeOpenAICompatibleBaseURL", () => {
  it.each([
    ["http://localhost:8080", "http://localhost:8080/v1"],
    // Explicit trailing slash opts out for APIs mounted at the origin root.
    ["http://localhost:8080/", "http://localhost:8080/"],
    // new URL() tolerates surrounding whitespace; the opt-out must too.
    ["http://localhost:8080/ ", "http://localhost:8080/"],
    [" http://localhost:8080 ", "http://localhost:8080/v1"],
    ["http://localhost:8080/v1", "http://localhost:8080/v1"],
    ["http://localhost:8080/custom/prefix", "http://localhost:8080/custom/prefix"],
  ])("normalizes %s", (baseURL, expected) => {
    expect(normalizeOpenAICompatibleBaseURL(baseURL)).toBe(expected);
  });
});

describe("markCodexOauthRoutedResponse", () => {
  it("marks error responses and preserves status and body", async () => {
    const marked = markCodexOauthRoutedResponse(
      new Response('{"error":"bad"}', { status: 400, statusText: "Bad Request" })
    );

    expect(marked.headers.get(CODEX_OAUTH_ROUTED_HEADER)).toBe("1");
    expect(marked.status).toBe(400);
    expect(await marked.text()).toBe('{"error":"bad"}');
  });

  it("passes success responses through unwrapped", () => {
    const response = new Response("ok", { status: 200 });

    expect(markCodexOauthRoutedResponse(response)).toBe(response);
    expect(response.headers.get(CODEX_OAUTH_ROUTED_HEADER)).toBeNull();
  });
});

describe("normalizeCodexResponsesBody", () => {
  it("enforces Codex-compatible fields, strips truncation, and lifts system prompts into instructions", () => {
    const normalized = JSON.parse(
      normalizeCodexResponsesBody(
        JSON.stringify({
          model: "gpt-5.3-codex",
          input: [
            { role: "system", content: "Follow project rules." },
            {
              role: "developer",
              content: [{ type: "text", text: "Use concise updates." }],
            },
            { role: "user", content: "Ship the fix." },
            { type: "item_reference", id: "rs_123" },
          ],
          store: true,
          truncation: "server-default",
          temperature: 0.2,
          metadata: { ignored: true },
          text: { format: { type: "json_schema", name: "result" } },
        })
      )
    ) as {
      instructions: string;
      input: Array<Record<string, unknown>>;
      metadata?: unknown;
      store: boolean;
      temperature: number;
      text: unknown;
      truncation?: unknown;
    };

    expect(normalized.store).toBe(false);
    expect(normalized.truncation).toBeUndefined();
    expect(normalized.temperature).toBe(0.2);
    expect(normalized.text).toEqual({ format: { type: "json_schema", name: "result" } });
    expect(normalized.metadata).toBeUndefined();
    expect(normalized.instructions).toBe("Follow project rules.\n\nUse concise updates.");
    expect(normalized.input).toEqual([{ role: "user", content: "Ship the fix." }]);
  });

  it("strips explicit truncation because the Codex endpoint rejects it", () => {
    const normalized = JSON.parse(
      normalizeCodexResponsesBody(
        JSON.stringify({
          model: "gpt-5.3-codex",
          input: [{ role: "user", content: "Hello" }],
          truncation: "auto",
        })
      )
    ) as { truncation?: unknown; store: boolean };

    expect(normalized.truncation).toBeUndefined();
    expect(normalized.store).toBe(false);
  });

  it("strips reasoning.mode while preserving effort/summary (Codex backend must never see it)", () => {
    const normalized = JSON.parse(
      normalizeCodexResponsesBody(
        JSON.stringify({
          model: "gpt-5.6-sol",
          input: [{ role: "user", content: "Hello" }],
          reasoning: { effort: "high", summary: "auto", mode: "pro" },
        })
      )
    ) as { reasoning?: Record<string, unknown> };

    expect(normalized.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it("drops the reasoning object entirely when mode was its only key", () => {
    const normalized = JSON.parse(
      normalizeCodexResponsesBody(
        JSON.stringify({
          model: "gpt-5.6-sol",
          input: [{ role: "user", content: "Hello" }],
          reasoning: { mode: "pro" },
        })
      )
    ) as { reasoning?: unknown };

    expect(normalized.reasoning).toBeUndefined();
  });
});

describe("ProviderModelFactory.createModel", () => {
  it("returns provider_disabled when a non-gateway provider is disabled", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          enabled: false,
        },
      });

      const result = await factory.createModel("openai:gpt-5");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toEqual({
          type: "provider_disabled",
          provider: "openai",
        });
      }
    });
  });

  it("does not return provider_disabled when provider is enabled and credentials exist", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
        },
      });

      const result = await factory.createModel("openai:gpt-5");

      if (!result.success) {
        expect(result.error.type).not.toBe("provider_disabled");
      }
    });
  });

  it("routes allowlisted models through gateway automatically", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
        },
      });

      await saveRoutePriority(config, ["openrouter", "direct"]);

      const result = await factory.createModel("openai:gpt-5");
      if (!result.success) {
        expect(result.error.type).not.toBe("provider_disabled");
      }
    });
  });

  it("creates keyless custom OpenAI-compatible models and does not treat models as an allowlist", async () => {
    await withTempConfig(async (config, factory) => {
      saveLocalVllmConfig(config, { models: [LOCAL_VLLM_MODEL] });

      const listedModel = await factory.createModel("local-vllm:qwen3-coder");
      expect(listedModel.success).toBe(true);
      if (!listedModel.success) {
        return;
      }

      // `<name>.chat` is the OpenAI-compatible Chat adapter's provider id (the completion
      // adapter reports `<name>.completion`). createModel wraps every v4 model in the
      // tool-input depth guard, so the concrete class is no longer observable here.
      expect((listedModel.data as { provider?: unknown }).provider).toBe("local-vllm.chat");

      const unlistedModel = await factory.createModel("local-vllm:any-other-id");
      expect(unlistedModel.success).toBe(true);
      if (!unlistedModel.success) {
        return;
      }

      expect((unlistedModel.data as { provider?: unknown }).provider).toBe("local-vllm.chat");
    });
  });

  it("creates a model with the selected custom provider adapter", async () => {
    const expectedProviders = {
      "openai-compatible": "local-vllm.chat",
      "openai-responses": "openai.responses",
      "anthropic-messages": "anthropic.messages",
    } as const;

    for (const providerType of CUSTOM_PROVIDER_TYPES) {
      await withTempConfig(async (config, factory) => {
        saveLocalVllmConfig(config, { providerType });

        const result = await factory.createModel(`local-vllm:${LOCAL_VLLM_MODEL}`);
        expect(result.success).toBe(true);
        if (result.success) {
          expect((result.data as { provider?: unknown }).provider).toBe(
            expectedProviders[providerType]
          );
        }
      });
    }
  });

  // #4231: a gateway such as OpenCode Go names a header that must carry one
  // stable id per conversation. The header must reach the wire on every
  // custom provider adapter, with the workspace id as its value.
  it("sends the configured session header with the workspace id on every adapter", async () => {
    const seen: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("x-opencode-session"));
        return Response.json({ error: { message: "stop here" } }, { status: 400 });
      },
    });
    try {
      for (const providerType of CUSTOM_PROVIDER_TYPES) {
        await withTempConfig(async (config, factory) => {
          saveLocalVllmConfig(config, {
            providerType,
            baseUrl: `${server.url.origin}/v1`,
            sessionHeader: "x-opencode-session",
          });
          const result = await factory.createModelWithPinnedOptions(
            `local-vllm:${LOCAL_VLLM_MODEL}`,
            {}
          );
          if (!result.success) throw new Error(result.error.type);
          const before = seen.length;
          await generateText({
            model: result.data.model,
            prompt: "hello",
            maxRetries: 0,
            headers: buildRequestHeaders(
              result.data.optionsModelString,
              result.data.optionsMuxProviderOptions,
              "ws-4231",
              result.data.optionsProvidersConfig,
              result.data.optionsRouteProvider
            ),
          }).catch(() => undefined);
          expect(seen.slice(before)).toEqual(["ws-4231"]);
        });
      }
    } finally {
      await server.stop(true);
    }
  });

  it("keys the wire identity on the custom provider's API format", async () => {
    const expectedWire = {
      "openai-compatible": "local-vllm",
      "openai-responses": "openai",
      "anthropic-messages": "anthropic",
    } as const;

    for (const providerType of CUSTOM_PROVIDER_TYPES) {
      await withTempConfig(async (config, factory) => {
        saveLocalVllmConfig(config, { providerType });

        const result = await factory.resolveAndCreateModel(`local-vllm:${LOCAL_VLLM_MODEL}`, "off");
        expect(result.success).toBe(true);
        if (result.success) {
          // Message preparation and options namespaces key on the wire the
          // request speaks, not the custom prefix.
          expect(result.data.wireProviderName).toBe(expectedWire[providerType]);
          // Custom adapters are direct routes: leaking the raw custom id as
          // routeProvider would make namespace selection treat the request
          // as a transforming gateway and drop provider options entirely.
          expect(result.data.routeProvider).toBeUndefined();
        }
      });
    }
  });

  it("merges backend OpenAI store policy for custom openai-responses providers", async () => {
    await withTempConfig(async (config, factory) => {
      // ZDR: providers.openai.store applies to every Responses-wire route,
      // including custom Responses adapters.
      saveLocalVllmConfig(config, { providerType: "openai-responses" });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        openai: { store: false },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel(`local-vllm:${LOCAL_VLLM_MODEL}`, muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.openai?.store).toBe(false);
    });
  });

  it("merges backend disableBetaFeatures for custom anthropic-messages providers", async () => {
    await withTempConfig(async (config, factory) => {
      // The providerType, not the provider name, classifies the request as
      // Anthropic-wire: without it providers.anthropic.disableBetaFeatures
      // never merges and cache_control is injected despite the user
      // disabling beta features.
      saveLocalVllmConfig(config, { providerType: "anthropic-messages" });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        anthropic: { disableBetaFeatures: true },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel(`local-vllm:${LOCAL_VLLM_MODEL}`, muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.anthropic?.disableBetaFeatures).toBe(true);
    });
  });

  it("returns provider_disabled for disabled custom OpenAI-compatible providers", async () => {
    await withTempConfig(async (config, factory) => {
      saveLocalVllmConfig(config, { enabled: false });

      const result = await factory.createModel("local-vllm:qwen3-coder");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toEqual({
          type: "provider_disabled",
          provider: "local-vllm",
        });
      }
    });
  });

  it("returns a clear missing_base_url error for custom OpenAI-compatible providers without a base URL", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        "local-vllm": {
          providerType: "openai-compatible",
          models: ["qwen3-coder"],
        },
      });

      const result = await factory.createModel("local-vllm:qwen3-coder");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.type).toBe("unknown");
        if (result.error.type === "unknown") {
          expect(result.error.raw).not.toContain("missing_base_url");
          expect(result.error.raw).toContain("local-vllm");
          expect(result.error.raw).toContain("baseUrl");
          expect(result.error.raw).not.toContain("baseURL");
        }
      }
    });
  });

  it("returns a path-specific API key file error for custom providers", async () => {
    await withTempConfig(async (config, factory) => {
      const missingPath = path.join(os.tmpdir(), "mux-missing-custom-provider-key");
      saveLocalVllmConfig(config, { apiKeyFile: missingPath, models: [LOCAL_VLLM_MODEL] });

      const result = await factory.createModel("local-vllm:qwen3-coder");

      expect(result.success).toBe(false);
      if (!result.success && result.error.type === "unknown") {
        expect(result.error.raw).toContain(missingPath);
        expect(result.error.raw).toContain("the file does not exist");
        expect(result.error.raw).not.toContain("not_file");
        expect(result.error.raw).not.toContain("too_large");
      }
    });
  });

  it("returns provider_not_supported for unknown provider entries without a custom provider type", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        "local-vllm": { baseUrl: LOCAL_VLLM_BASE_URL, models: [LOCAL_VLLM_MODEL] },
      });

      const result = await factory.createModel("local-vllm:qwen3-coder");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toEqual({
          type: "provider_not_supported",
          provider: "local-vllm",
        });
      }
    });
  });
});

describe("ProviderModelFactory xAI API selection", () => {
  it("uses Responses for frontier Grok so exact billed cost metadata is available", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: { apiKey: "xai-test-key" },
      });

      for (const model of ["xai:grok-4.7", "xai:grok-4.6", "xai:grok-4.5"]) {
        const result = await factory.createModel(model);

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect((result.data as { provider?: unknown }).provider).toBe("xai.responses");
      }
    });
  });

  it("surfaces exact xAI billed cost metadata through the installed Responses SDK", async () => {
    await withTempConfig(async (config, factory) => {
      const originalXaiRegistry = PROVIDER_REGISTRY.xai;
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: { apiKey: "xai-test-key" },
      });

      PROVIDER_REGISTRY.xai = async () => {
        const module = await originalXaiRegistry();
        return {
          ...module,
          createXai: (options) => {
            const responseFetch = Object.assign(
              () =>
                Promise.resolve(
                  new Response(
                    JSON.stringify({
                      id: "resp_test",
                      created_at: 1,
                      model: "grok-4.5",
                      object: "response",
                      output: [
                        {
                          type: "message",
                          role: "assistant",
                          content: [{ type: "output_text", text: "ok", annotations: [] }],
                          id: "msg_test",
                          status: "completed",
                        },
                      ],
                      usage: {
                        input_tokens: 10,
                        output_tokens: 2,
                        total_tokens: 12,
                        cost_in_usd_ticks: 12_345,
                      },
                      status: "completed",
                    }),
                    { headers: { "content-type": "application/json" } }
                  )
                ),
              fetch
            ) as typeof fetch;
            return module.createXai({ ...options, fetch: responseFetch });
          },
        };
      };

      try {
        const result = await factory.createModel("xai:grok-4.5");
        expect(result.success).toBe(true);
        if (!result.success) return;

        const generated = await generateText({
          model: result.data,
          prompt: "hi",
          tools: {
            x_search: xai.tools.xSearch({
              // xAI documents a 20-handle limit; exercise >10 to guard the SDK patch.
              allowedXHandles: Array.from({ length: 11 }, (_, index) => `handle_${index}`),
            }) as Tool,
          },
        });
        expect(generated.providerMetadata).toEqual({ xai: { costInUsdTicks: 12_345 } });
      } finally {
        PROVIDER_REGISTRY.xai = originalXaiRegistry;
      }
    });
  });

  it("uses Responses for Grok 4.5 aliases", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: { apiKey: "xai-test-key" },
      });

      const result = await factory.createModel("xai:grok-4.5-latest");

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect((result.data as { provider?: unknown }).provider).toBe("xai.responses");
    });
  });

  it("uses Responses for mapped aliases that target Grok 4.5", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: {
          apiKey: "xai-test-key",
          models: [{ id: "team-grok", mappedToModel: "xai:grok-4.5" }],
        },
      });

      const result = await factory.createModel("xai:team-grok");

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect((result.data as { provider?: unknown }).provider).toBe("xai.responses");
    });
  });

  it("keeps legacy custom Grok model strings on Chat Completions", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: { apiKey: "xai-test-key" },
      });

      const result = await factory.createModel("xai:grok-4-1-fast");

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect((result.data as { provider?: unknown }).provider).toBe("xai.chat");
    });
  });

  it("defaults Grok 4.5 Responses requests to store=false for ZDR parity", async () => {
    await withTempConfig(async (config, factory) => {
      const originalXaiRegistry = PROVIDER_REGISTRY.xai;
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        xai: { apiKey: "xai-test-key" },
      });

      let capturedBody: Record<string, unknown> | undefined;

      PROVIDER_REGISTRY.xai = async () => {
        const module = await originalXaiRegistry();
        return {
          ...module,
          createXai: (options) => {
            const mockFetch = Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
              if (typeof init?.body === "string") {
                capturedBody = JSON.parse(init.body) as Record<string, unknown>;
              }
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    id: "resp_test",
                    created_at: 1,
                    model: "grok-4.5",
                    object: "response",
                    output: [
                      {
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "ok", annotations: [] }],
                        id: "msg_test",
                        status: "completed",
                      },
                    ],
                    usage: {
                      input_tokens: 10,
                      output_tokens: 2,
                      total_tokens: 12,
                      cost_in_usd_ticks: 1,
                    },
                    status: "completed",
                  }),
                  { headers: { "content-type": "application/json" } }
                )
              );
            }, fetch) as typeof fetch;

            // Install mock as the base fetch so factory wrappers still run and we
            // observe the final request body (including store injection).
            return module.createXai({ ...options, fetch: mockFetch });
          },
        };
      };

      try {
        const result = await factory.createModel("xai:grok-4.5");
        expect(result.success).toBe(true);
        if (!result.success) return;

        // Omit store in providerOptions: factory default injection must supply store=false.
        await generateText({
          model: result.data,
          prompt: "hi",
          providerOptions: {
            xai: {
              reasoningEffort: "medium",
            },
          },
        });

        expect(capturedBody).toBeDefined();
        expect(capturedBody?.store).toBe(false);
        // @ai-sdk/xai auto-includes encrypted reasoning when store=false.
        expect(capturedBody?.include).toEqual(
          expect.arrayContaining(["reasoning.encrypted_content"])
        );
      } finally {
        PROVIDER_REGISTRY.xai = originalXaiRegistry;
      }
    });
  });
});

describe("ProviderModelFactory GitHub Copilot", () => {
  it("creates routed gpt-5.5 models with the chat completions API mode", async () => {
    await withTempConfig(async (config, factory) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      let capturedProviderName: string | undefined;

      saveCopilotConfig(config, ["gpt-5.5"]);

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            capturedProviderName = options?.name;
            return module.createOpenAI(options);
          },
        };
      };

      try {
        await saveRoutePriority(config, ["github-copilot", "direct"]);

        const result = await factory.resolveAndCreateModel("openai:gpt-5.5", "off");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        expect(capturedProviderName).toBe(
          resolveProviderOptionsNamespaceKey("openai", "github-copilot")
        );
        expect((result.data.model as { provider?: unknown }).provider).toBe("github-copilot.chat");
        expect(result.data.routeProvider).toBe("github-copilot");
        expect(result.data.effectiveModelString).toBe("github-copilot:gpt-5.5");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("streams Copilot tool calls whose indexes start above zero", async () => {
    await withTempConfig(async (config, factory) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;

      saveCopilotConfig(config, ["claude-sonnet-4.5"]);

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            const choiceChunk = (
              delta: Record<string, unknown>,
              finishReason: string | null = null
            ) => ({
              id: "chatcmpl_test",
              object: "chat.completion.chunk",
              created: 1,
              model: "claude-sonnet-4.5",
              choices: [{ index: 0, delta, finish_reason: finishReason }],
            });
            const chunks = [
              choiceChunk({
                role: "assistant",
                tool_calls: [
                  {
                    index: 1,
                    id: "call_1",
                    type: "function",
                    function: { name: "get_weather", arguments: "" },
                  },
                ],
              }),
              choiceChunk({
                tool_calls: [
                  {
                    index: 1,
                    function: { arguments: '{"location":' },
                  },
                ],
              }),
              choiceChunk({
                tool_calls: [
                  {
                    index: 1,
                    function: { arguments: '"Paris"}' },
                  },
                ],
              }),
              choiceChunk({}, "tool_calls"),
              {
                id: "chatcmpl_test",
                object: "chat.completion.chunk",
                created: 1,
                model: "claude-sonnet-4.5",
                choices: [],
                usage: {
                  prompt_tokens: 1,
                  completion_tokens: 1,
                  total_tokens: 2,
                },
              },
            ];
            const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
            const mockFetch = Object.assign(
              () =>
                Promise.resolve(
                  new Response(body, { headers: { "content-type": "text/event-stream" } })
                ),
              fetch
            ) as typeof fetch;
            return module.createOpenAI({ ...options, fetch: mockFetch });
          },
        };
      };

      try {
        const result = await factory.createModel("github-copilot:claude-sonnet-4.5");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        const stream = streamText({
          model: result.data,
          prompt: "What is the weather in Paris?",
          tools: {
            get_weather: tool({
              inputSchema: jsonSchema<{ location: string }>({
                type: "object",
                properties: { location: { type: "string" } },
                required: ["location"],
                additionalProperties: false,
              }),
            }),
          },
        });
        const parts = [];
        for await (const part of stream.fullStream) {
          parts.push(part);
        }

        expect(parts.filter((part) => part.type === "error")).toEqual([]);
        const toolCallParts = parts.filter((part) => part.type === "tool-call");
        expect(toolCallParts).toHaveLength(1);
        expect(toolCallParts[0]?.toolName).toBe("get_weather");
        expect(toolCallParts[0]?.input).toEqual({ location: "Paris" });
        expect(parts.find((part) => part.type === "finish")?.finishReason).toBe("tool-calls");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("rewrites Claude model ids back to Copilot's dot form before creating chat models", async () => {
    await withTempConfig(async (config, factory) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      let capturedModelId: string | undefined;

      saveCopilotConfig(config, ["claude-opus-4.6"]);

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            const provider = module.createOpenAI(options);
            return Object.assign(
              ((requestedModelId: Parameters<typeof provider>[0]) =>
                provider(requestedModelId)) as typeof provider,
              provider,
              {
                chat(requestedModelId: Parameters<typeof provider.chat>[0]) {
                  capturedModelId = requestedModelId;
                  return provider.chat(requestedModelId);
                },
              }
            );
          },
        };
      };

      try {
        const result = await factory.createModel("github-copilot:claude-opus-4-6");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        expect(capturedModelId).toBe("claude-opus-4.6");
        expect((result.data as { provider?: unknown }).provider).toBe("github-copilot.chat");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("routes Codex models through the Copilot Responses API path", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, ["gpt-5.3-codex"]);

      await saveRoutePriority(config, ["github-copilot", "direct"]);

      const result = await factory.resolveAndCreateModel("openai:gpt-5.3-codex", "off");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect((result.data.model as { provider?: unknown }).provider).toBe(
        "github-copilot.responses"
      );
      expect(result.data.routeProvider).toBe("github-copilot");
      expect(result.data.effectiveModelString).toBe("github-copilot:gpt-5.3-codex");
      // The depth guard wraps every object model, so the v2 Copilot Responses class is
      // observable only through its provider id; the wrapper reports the SDK-adapted v4.
      expect((result.data.model as { specificationVersion?: unknown }).specificationVersion).toBe(
        "v4"
      );
    });
  });

  it("normalizes Request bodies for the Codex OAuth responses endpoint", async () => {
    await withTempConfig(async (_config, factory, oauth, providersConfigStore) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      const requests: Array<{
        input: Parameters<typeof fetch>[0];
        init?: Parameters<typeof fetch>[1];
      }> = [];
      let capturedFetch: typeof fetch | undefined;
      const auth = {
        type: "oauth" as const,
        access: "test-access-token",
        refresh: "test-refresh-token",
        expires: Date.now() + 60_000,
        accountId: "test-account-id",
      };

      const baseFetch = (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1]
      ) => {
        requests.push({ input, init });

        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "resp_test",
              created_at: 0,
              model: "gpt-6.1-sol",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  id: "msg_test",
                  content: [{ type: "output_text", text: "ok", annotations: [] }],
                },
              ],
              usage: {
                input_tokens: 1,
                output_tokens: 1,
              },
            }),
            {
              headers: {
                "Content-Type": "application/json",
              },
            }
          )
        );
      };

      spyOn(providersConfigStore, "loadProvidersConfig").mockReturnValue({
        openai: {
          codexOauth: auth,
          fetch: baseFetch,
        },
      });

      const codexOauthService = Object.create(CodexOauthService.prototype) as CodexOauthService;
      codexOauthService.getValidAuth = () => Promise.resolve(Ok(auth));
      oauth.codexOauthService = codexOauthService;

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            capturedFetch = options?.fetch;
            return module.createOpenAI(options);
          },
        };
      };

      try {
        const result = await factory.createModel("openai:gpt-6.1-sol");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        if (!capturedFetch) {
          throw new Error("Expected OpenAI fetch wrapper to be captured");
        }

        const originalBody = JSON.stringify({
          model: "gpt-6.1-sol",
          input: [
            { role: "user", content: [{ type: "input_text", text: "Ship the fix." }] },
            { type: "item_reference", id: "rs_123" },
          ],
          store: true,
          truncation: "server-default",
          metadata: { ignored: true },
        });
        const request = new Request("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer sdk-key",
          },
          body: originalBody,
        });

        await capturedFetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: originalBody,
        });

        expect(requests).toHaveLength(1);
        expect(requests[0]?.input).toBe(CODEX_ENDPOINT);
        expect(requests[0]?.init?.body).toBe(normalizeCodexResponsesBody(originalBody));
        const normalizedBody = JSON.parse(
          (requests[0]?.init?.body as string | undefined) ?? "{}"
        ) as {
          truncation?: unknown;
        };
        expect(normalizedBody.truncation).toBeUndefined();

        const headers = new Headers(requests[0]?.init?.headers);
        expect(headers.get("authorization")).toBe("Bearer test-access-token");
        expect(headers.get("chatgpt-account-id")).toBe("test-account-id");
        expect(headers.get("content-type")).toBe("application/json");
        expect(headers.get("session-id")).toBeNull();

        for (const [promptCacheKey, sessionId, expectedSessionId] of [
          ["mux-v1-project-scope", undefined, "mux-v1-project-scope"],
          ["mux-v1-日本語-scope", undefined, "mux-v1-%E6%97%A5%E6%9C%AC%E8%AA%9E-scope"],
          ["mux-v1-project\nscope", undefined, "mux-v1-project%0Ascope"],
          ["mux-v1-\ud800-scope", undefined, "mux-v1-%EF%BF%BD-scope"],
          ["mux-v1-project-scope", "explicit-session", "explicit-session"],
        ] as const) {
          const cacheHeaders = new Headers(request.headers);
          if (sessionId) cacheHeaders.set("session-id", sessionId);
          for (let turn = 0; turn < 2; turn++) {
            await capturedFetch(request.url, {
              method: "POST",
              headers: cacheHeaders,
              body: JSON.stringify({
                model: "gpt-6.1-sol",
                input: [{ role: "user", content: `Turn ${turn}` }],
                prompt_cache_key: promptCacheKey,
                store: true,
                truncation: "auto",
              }),
            });
            const outgoing = requests.at(-1);
            expect(outgoing?.input).toBe(CODEX_ENDPOINT);
            expect(JSON.parse(outgoing?.init?.body as string)).toMatchObject({ store: false });
            expect(JSON.parse(outgoing?.init?.body as string)).not.toHaveProperty("truncation");
            expect(new Headers(outgoing?.init?.headers).get("session-id")).toBe(expectedSessionId);
          }
        }
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("does not force store=false for Copilot Responses requests", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, ["gpt-5.3-codex"]);

      const result = await factory.createModel("github-copilot:gpt-5.3-codex");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect((result.data as { provider?: unknown }).provider).toBe("github-copilot.responses");
      expect((result.data as { specificationVersion?: unknown }).specificationVersion).toBe("v4");
    });
  });

  it.each([
    ["deep (depth 2100) arguments are rejected before parsing and never executed", 2100, false],
    ["shallow arguments pass through and execute", 1, true],
  ])(
    "guards the v2 Copilot Responses model via the actual factory route: %s",
    async (_label, depth, expectExecuted) => {
      await withTempConfig(async (_config, factory, _oauth, providersConfigStore) => {
        const argumentsText = `{"payload":${"[".repeat(depth - 1)}1${"]".repeat(depth - 1)}}`;
        const responsesFetch = () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                id: "resp_deep",
                created_at: 0,
                model: "gpt-5.3-codex",
                output: [
                  {
                    type: "function_call",
                    id: "fc_1",
                    call_id: "call_deep",
                    name: "permissive",
                    arguments: argumentsText,
                    status: "completed",
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
              { headers: { "Content-Type": "application/json" } }
            )
          );
        spyOn(providersConfigStore, "loadProvidersConfig").mockReturnValue({
          "github-copilot": {
            apiKey: COPILOT_TOKEN,
            models: ["gpt-5.3-codex"],
            fetch: responsesFetch,
          },
        } as unknown as ProvidersConfig);

        const created = await factory.createModel("github-copilot:gpt-5.3-codex");
        expect(created.success).toBe(true);
        if (!created.success) return;
        expect((created.data as { provider?: unknown }).provider).toBe("github-copilot.responses");

        const executed: unknown[] = [];
        const result = await generateText({
          model: created.data,
          prompt: "call the tool",
          tools: {
            // Accepts ANY object: a valid-JSON replacement would validate and execute.
            permissive: tool({
              description: "permissive",
              inputSchema: z.record(z.string(), z.unknown()),
              execute: (input: unknown) => {
                executed.push(input);
                return Promise.resolve({ ok: true });
              },
            }),
          },
        });
        const toolCall = result.content.find((part) => part.type === "tool-call");
        if (toolCall?.type !== "tool-call") throw new Error("Expected a tool-call part");
        if (expectExecuted) {
          expect(executed).toEqual([JSON.parse(argumentsText)]);
          expect(toolCall.invalid).not.toBe(true);
        } else {
          expect(executed).toEqual([]);
          expect(toolCall.invalid).toBe(true);
          expect(toolCall.input).toBe(TOOL_PAYLOAD_DEPTH_REJECTION);
        }
      });
    }
  );

  it.each([
    [true, "agent"],
    [undefined, "user"],
  ] as const)(
    "a pinned model with agentInitiated=%p sends Copilot X-Initiator %s",
    async (agentInitiated, expectedInitiator) => {
      await withTempConfig(async (_config, factory, _oauth, providersConfigStore) => {
        // Copilot bills X-Initiator "user" as a premium request; headless summaries and titles
        // pass agentInitiated so their user-role prompts do not.
        const initiators: Array<string | null> = [];
        const recordingFetch = (_input: unknown, init?: RequestInit) => {
          initiators.push(new Headers(init?.headers).get("X-Initiator"));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "resp_initiator",
                created_at: 0,
                model: "gpt-5.3-codex",
                output: [
                  {
                    type: "message",
                    id: "msg_1",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "ok", annotations: [] }],
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
              { headers: { "Content-Type": "application/json" } }
            )
          );
        };
        spyOn(providersConfigStore, "loadProvidersConfig").mockReturnValue({
          "github-copilot": {
            apiKey: COPILOT_TOKEN,
            models: ["gpt-5.3-codex"],
            fetch: recordingFetch,
          },
        } as unknown as ProvidersConfig);

        const created = await factory.createModelWithPinnedOptions("github-copilot:gpt-5.3-codex", {
          agentInitiated,
        });
        if (!created.success) throw new Error(created.error.type);
        await generateText({ model: created.data.model, prompt: "summarize", maxRetries: 0 });

        expect(initiators).toEqual([expectedInitiator]);
      });
    }
  );

  it("returns api_key_not_found before checking a stale Copilot model catalog", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        "github-copilot": {
          models: ["gpt-4.1"],
        },
      });

      const result = await factory.createModel("github-copilot:gpt-5.5");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toEqual({
          type: "api_key_not_found",
          provider: "github-copilot",
        });
      }
    });
  });

  it("fails when the requested model is missing from the stored Copilot model list", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, ["gpt-4.1"]);

      const result = await factory.createModel("github-copilot:gpt-5.5");

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toEqual({
          type: "model_not_available",
          provider: "github-copilot",
          modelId: "gpt-5.5",
        });
      }
    });
  });

  it("allows Copilot model creation when the stored model list is malformed", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, "not-an-array");

      const result = await factory.createModel("github-copilot:gpt-5.5");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toHaveProperty("provider", "github-copilot.chat");
    });
  });

  it("allows Copilot model creation when the stored model list contains malformed entries", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, ["   ", null]);

      const result = await factory.createModel("github-copilot:gpt-5.5");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toHaveProperty("provider", "github-copilot.chat");
    });
  });

  it("allows Copilot model creation when no stored model list exists yet", async () => {
    await withTempConfig(async (config, factory) => {
      saveCopilotConfig(config, []);

      const result = await factory.createModel("github-copilot:gpt-5.5");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toHaveProperty("provider", "github-copilot.chat");
    });
  });
});

describe("ProviderModelFactory Meta", () => {
  const metaOptions = (thinking: ThinkingLevel) => {
    const options = buildProviderOptions("meta:muse-wonder-1.0", thinking);
    if (!("openai" in options)) throw new Error("Meta must use the OpenAI SDK namespace");
    return { openai: options.openai };
  };

  unsetEnvForEachTest(
    "META_MODEL_API_KEY",
    "MODEL_API_KEY",
    "META_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL"
  );

  it("never uses ambient OpenAI credentials for Meta", async () => {
    process.env.OPENAI_API_KEY = "openai-only-key";
    await withTempConfig(async (_config, factory) => {
      expect(await factory.createModel("meta:muse-wonder-1.0")).toEqual({
        success: false,
        error: { type: "api_key_not_found", provider: "meta" },
      });
    });
  });

  it.each([
    [undefined, "https://api.meta.ai/v1/responses"],
    ["https://meta-proxy.example.com", "https://meta-proxy.example.com/v1/responses"],
    [
      "https://meta-proxy.example.com/custom/v1/",
      "https://meta-proxy.example.com/custom/v1/responses",
    ],
  ])("uses Meta credentials and the configured endpoint %s", async (baseUrl, expectedUrl) => {
    process.env.OPENAI_API_KEY = "wrong-key";
    process.env.OPENAI_BASE_URL = "https://wrong.example.com/v1";
    process.env.META_MODEL_API_KEY = "env-meta-key";
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({
        meta: { apiKey: "config-meta-key", baseUrl, headers: { "x-meta-test": "value" } },
      });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("meta:muse-wonder-1.0");
        if (!result.success) throw new Error(result.error.type);
        await generateText({
          model: result.data,
          prompt: "hello",
          providerOptions: metaOptions("max"),
          maxRetries: 0,
        }).catch(() => undefined);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(expectedUrl);
        const headers = new Headers(calls[0].init.headers);
        expect(headers.get("authorization")).toBe("Bearer config-meta-key");
        expect(headers.get("x-meta-test")).toBe("value");
        expect(parseSentBody(calls[0])).toMatchObject({
          model: "muse-wonder-1.0",
          store: false,
          include: ["reasoning.encrypted_content"],
          reasoning: { effort: "max", summary: "auto" },
        });
        expect(parseSentBody(calls[0])).not.toHaveProperty("service_tier");
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("replays encrypted reasoning and tool results across Responses steps", async () => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ meta: { apiKey: "meta-key" } });
      const calls: CapturedFetchCall[] = [];
      const fakeFetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: input instanceof Request ? input.url : input.toString(),
          init: init ?? {},
        });
        const output =
          calls.length === 1
            ? [
                {
                  type: "reasoning",
                  id: "rs_meta",
                  summary: [],
                  encrypted_content: "encrypted-meta-reasoning",
                },
                {
                  type: "function_call",
                  id: "fc_meta",
                  call_id: "call_meta",
                  name: "multiply",
                  arguments: '{"a":17,"b":19}',
                },
              ]
            : [
                {
                  type: "message",
                  id: "msg_meta",
                  role: "assistant",
                  content: [{ type: "output_text", text: "323", annotations: [] }],
                },
              ];
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `resp_meta_${calls.length}`,
              created_at: 0,
              status: "completed",
              model: "muse-wonder-1.0",
              output,
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { headers: { "content-type": "application/json" } }
          )
        );
      }, fetch) as typeof fetch;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const model = await factory.createModel("meta:muse-wonder-1.0");
        if (!model.success) throw new Error(model.error.type);
        const result = await generateText({
          model: model.data,
          prompt: "Multiply 17 by 19 using the tool.",
          providerOptions: metaOptions("high"),
          tools: {
            multiply: tool({
              inputSchema: z.object({ a: z.number(), b: z.number() }),
              execute: ({ a, b }) => Promise.resolve(a * b),
            }),
          },
          stopWhen: stepCountIs(2),
          maxRetries: 0,
        });
        expect(result.text).toBe("323");
        expect(calls).toHaveLength(2);
        expect(parseSentBody(calls[1]).input).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "reasoning",
              encrypted_content: "encrypted-meta-reasoning",
            }),
            expect.objectContaining({
              type: "function_call_output",
              call_id: "call_meta",
              output: "323",
            }),
          ])
        );
        expect(parseSentBody(calls[1])).not.toHaveProperty("previous_response_id");
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });
});

describe("ProviderModelFactory Google Vertex AI", () => {
  unsetEnvForEachTest(
    "GOOGLE_VERTEX_API_KEY",
    "GOOGLE_VERTEX_PROJECT",
    "GOOGLE_VERTEX_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS"
  );

  const sendOnce = async (
    factory: ProviderModelFactory,
    modelString: string
  ): Promise<CapturedFetchCall[]> => {
    const options = buildProviderOptions(modelString, "medium");
    if (!("googleVertex" in options)) throw new Error("Vertex must use the googleVertex namespace");
    const { calls, fakeFetch } = createCapturingFetch();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
    try {
      const result = await factory.createModel(modelString);
      if (!result.success) throw new Error(result.error.type);
      await generateText({
        model: result.data,
        prompt: "hello",
        providerOptions: { googleVertex: options.googleVertex },
        maxRetries: 0,
      }).catch(() => undefined);
      return calls;
    } finally {
      fetchSpy.mockRestore();
    }
  };

  it("sends express mode requests to the Vertex publisher path with the API key", async () => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({
        "google-vertex": { apiKey: "vertex-key", project: "ignored-project" },
      });

      const calls = await sendOnce(factory, "google-vertex:gemini-2.5-flash");

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(
        "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent"
      );
      expect(new Headers(calls[0].init.headers).get("x-goog-api-key")).toBe("vertex-key");
      // Thinking options must land in the namespace the Vertex model reads.
      expect(parseSentBody(calls[0])).toMatchObject({
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      });
    });
  });

  it.each([
    { name: "the saved key file", source: "config" },
    { name: "the GOOGLE_APPLICATION_CREDENTIALS key file", source: "env" },
  ] as const)(
    "uses ADC with the project, the default global location, and $name",
    async ({ source }) => {
      await withTempConfig(async (config, factory, _oauth, store) => {
        const keyFilename = path.join(config.rootDir, "sa.json");
        // A real private key, so the up-front key file check must accept it.
        const { privateKey } = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        await writeFile(
          keyFilename,
          JSON.stringify({
            type: "service_account",
            client_email: "xum@my-project.iam.gserviceaccount.com",
            private_key: privateKey,
          })
        );
        if (source === "env") {
          process.env.GOOGLE_APPLICATION_CREDENTIALS = keyFilename;
        }
        store.saveProvidersConfig({
          "google-vertex": { project: "my-project", ...(source === "config" && { keyFilename }) },
        });
        const originalRegistry = PROVIDER_REGISTRY["google-vertex"];
        let authOptions: GoogleVertexProviderSettings["googleAuthOptions"];
        PROVIDER_REGISTRY["google-vertex"] = async () => {
          const module = await originalRegistry();
          return {
            ...module,
            createVertex: (options?: GoogleVertexProviderSettings) => {
              authOptions = options?.googleAuthOptions;
              // Stand in for Google's credential lookup so no metadata server is contacted.
              const authClient = {
                getAccessToken: () => Promise.resolve({ token: "adc-token" }),
              } as unknown as NonNullable<
                GoogleVertexProviderSettings["googleAuthOptions"]
              >["authClient"];
              return module.createVertex({
                ...options,
                googleAuthOptions: { ...options?.googleAuthOptions, authClient },
              });
            },
          };
        };

        try {
          const calls = await sendOnce(factory, "google-vertex:gemini-2.5-flash");

          // The env key file stays with Google's own ADC lookup (see the factory).
          expect(authOptions).toEqual(source === "config" ? { keyFilename } : undefined);
          expect(calls).toHaveLength(1);
          expect(calls[0].url).toBe(
            "https://aiplatform.googleapis.com/v1beta1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-flash:generateContent"
          );
          const headers = new Headers(calls[0].init.headers);
          expect(headers.get("authorization")).toBe("Bearer adc-token");
          expect(headers.get("x-goog-api-key")).toBeNull();
        } finally {
          PROVIDER_REGISTRY["google-vertex"] = originalRegistry;
        }
      });
    }
  );

  it.each([
    { name: "missing", prepare: (_keyFilename: string) => Promise.resolve() },
    { name: "a directory", prepare: (keyFilename: string) => mkdir(keyFilename) },
    { name: "not JSON", prepare: (keyFilename: string) => writeFile(keyFilename, "-----BEGIN") },
    { name: "a JSON array", prepare: (keyFilename: string) => writeFile(keyFilename, "[]") },
    { name: "JSON null", prepare: (keyFilename: string) => writeFile(keyFilename, "null") },
    { name: "a JSON string", prepare: (keyFilename: string) => writeFile(keyFilename, '"key"') },
    {
      name: "a JSON object with a private_key that is not a key",
      prepare: (keyFilename: string) =>
        writeFile(
          keyFilename,
          JSON.stringify({
            client_email: "xum@my-project.iam.gserviceaccount.com",
            private_key: "not-a-pem",
          })
        ),
    },
    // A JSON object, so only the size check rejects it.
    {
      name: "over the size cap",
      prepare: (keyFilename: string) =>
        writeFile(keyFilename, JSON.stringify({ padding: "x".repeat(MAX_CREDENTIAL_FILE_BYTES) })),
    },
    // POSIX only: Windows has no mkfifo. Reading a FIFO with no writer blocks forever.
    ...(process.platform === "win32"
      ? []
      : [
          {
            name: "a FIFO",
            prepare: (keyFilename: string) => {
              execFileSync("mkfifo", [keyFilename]);
              return Promise.resolve();
            },
          },
        ]),
  ])(
    "fails a service account key file that is $name before sending a request",
    async ({ prepare }) => {
      await withTempConfig(async (config, factory, _oauth, store) => {
        const keyFilename = path.join(config.rootDir, "sa.json");
        await prepare(keyFilename);
        store.saveProvidersConfig({ "google-vertex": { project: "my-project", keyFilename } });

        // A non-retryable configuration error, not a request-time auth error that
        // auto-retry repeats and that echoes the path or file contents into the chat.
        expect(await factory.createModel("google-vertex:gemini-2.5-flash")).toEqual({
          success: false,
          error: { type: "api_key_not_found", provider: "google-vertex" },
        });
      });
    }
  );

  it("fails a missing GOOGLE_APPLICATION_CREDENTIALS key file before sending a request", async () => {
    await withTempConfig(async (config, factory, _oauth, store) => {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(config.rootDir, "missing.json");
      store.saveProvidersConfig({ "google-vertex": { project: "my-project" } });

      expect(await factory.createModel("google-vertex:gemini-2.5-flash")).toEqual({
        success: false,
        error: { type: "api_key_not_found", provider: "google-vertex" },
      });
    });
  });

  it("ignores a missing GOOGLE_APPLICATION_CREDENTIALS key file in express mode", async () => {
    await withTempConfig(async (config, factory, _oauth, store) => {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(config.rootDir, "missing.json");
      store.saveProvidersConfig({ "google-vertex": { apiKey: "vertex-key" } });

      const result = await factory.createModel("google-vertex:gemini-2.5-flash");

      expect(result.success).toBe(true);
    });
  });

  it("reports a tuned model with an express mode API key as an invalid model", async () => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ "google-vertex": { apiKey: "vertex-key" } });

      const result = await factory.createModel("google-vertex:endpoints/1234567890");

      expect(result).toMatchObject({ success: false, error: { type: "invalid_model_string" } });
    });
  });

  it("reports an unconfigured provider without a project or API key", async () => {
    await withTempConfig(async (_config, factory) => {
      expect(await factory.createModel("google-vertex:gemini-2.5-flash")).toEqual({
        success: false,
        error: { type: "api_key_not_found", provider: "google-vertex" },
      });
    });
  });
});

describe("ProviderModelFactory native OpenAI tiers", () => {
  it("sends Codex Fast, Ultrafast, and Standard with the same OAuth credentials", async () => {
    await withTempConfig(async (_config, factory, oauth, store) => {
      const auth = {
        type: "oauth" as const,
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 60_000,
      };
      store.saveProvidersConfig({ openai: { codexOauth: auth, serviceTier: "priority" } });
      oauth.codexOauthService = Object.create(CodexOauthService.prototype) as CodexOauthService;
      oauth.codexOauthService.getValidAuth = () => Promise.resolve(Ok(auth));
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("openai:gpt-6.2-astra");
        if (!result.success) throw new Error(result.error.type);
        for (const serviceTier of [undefined, "ultrafast", "default", "flex"] as const) {
          await streamText({
            model: result.data,
            providerOptions: serviceTier == null ? undefined : { openai: { serviceTier } },
            prompt: "hello",
            maxRetries: 0,
          }).consumeStream({ onError: () => undefined });
        }
        const luna = await factory.createModel("openai:gpt-6-luna");
        if (!luna.success) throw new Error(luna.error.type);
        await streamText({
          model: luna.data,
          providerOptions: { openai: { serviceTier: "ultrafast" } },
          prompt: "hello",
          maxRetries: 0,
        }).consumeStream({ onError: () => undefined });
        expect(calls.map((call) => parseSentBody(call).service_tier)).toEqual([
          "priority",
          "ultrafast",
          undefined,
          undefined,
          undefined,
        ]);
        for (const call of calls) {
          expect(call.url).toBe(CODEX_ENDPOINT);
          expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer test-access");
          expect(parseSentBody(call).store).toBe(false);
        }
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it.each(["responses", "chatCompletions"] as const)(
    "retains SDK tier gating for unmapped native models over %s",
    async (wireFormat) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: { apiKey: "native-key", wireFormat, serviceTier: "priority" },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel("openai:gpt-5-nano");
          if (!result.success) throw new Error(result.error.type);
          await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
          expect(calls).toHaveLength(1);
          expect(parseSentBody(calls[0])).not.toHaveProperty("service_tier");
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  it.each([
    ["responses", "team-astra", "openai:gpt-5-nano"],
    ["chatCompletions", "team-astra", "openai:gpt-5-nano"],
    ["responses", "gpt-5-nano", "openai:gpt-6-astra"],
    ["chatCompletions", "gpt-5-nano", "openai:gpt-6-astra"],
  ] as const)(
    "forwards %s tier for %s mapped to %s and surfaces upstream rejection",
    async (wireFormat, modelId, mappedToModel) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: {
            apiKey: "native-key",
            baseUrl: "https://native.example.com/v1",
            wireFormat,
            serviceTier: "priority",
            models: [{ id: modelId, mappedToModel }],
          },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const message = "This model does not support the requested service tier.";
        const rejectingFetch = Object.assign(async (...args: Parameters<typeof fakeFetch>) => {
          await fakeFetch(...args);
          return new Response(
            JSON.stringify({
              error: {
                message,
                type: "invalid_request_error",
                param: "service_tier",
                code: "unsupported_value",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          );
        }, fakeFetch);
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(rejectingFetch);
        try {
          const result = await factory.createModel(`openai:${modelId}`);
          if (!result.success) throw new Error(result.error.type);
          // Keep SDK retries enabled: an upstream 400 must surface, not retry a downgraded tier.
          // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun mistypes rejection matchers.
          await expect(generateText({ model: result.data, prompt: "hello" })).rejects.toMatchObject(
            {
              statusCode: 400,
              message,
            }
          );
          expect(calls).toHaveLength(1);
          expect(parseSentBody(calls[0])).toMatchObject({
            model: modelId,
            service_tier: "priority",
          });
          const endpoint = wireFormat === "responses" ? "responses" : "chat/completions";
          expect(calls[0].url).toBe(`https://native.example.com/v1/${endpoint}`);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  it.each(["responses", "chatCompletions"] as const)(
    "preserves tier and store precedence over %s without changing the raw alias",
    async (wireFormat) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        const provider = {
          apiKey: "native-key",
          baseUrl: "https://native.example.com/v1",
          wireFormat,
          serviceTier: "priority" as const,
          store: false,
          models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
        };
        store.saveProvidersConfig({ openai: provider });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel("openai:team-astra");
          if (!result.success) throw new Error(result.error.type);
          store.saveProvidersConfig({ openai: { ...provider, serviceTier: "auto", store: true } });
          for (const [providerOptions, tier, storeValue] of [
            [undefined, "priority", false],
            [{ openai: { serviceTier: "flex", store: true } }, "flex", true],
          ] as const) {
            for (const stream of [false, true]) {
              const before = calls.length;
              const request = {
                model: result.data,
                providerOptions,
                prompt: "hello",
                maxRetries: 0,
              };
              if (stream) {
                await streamText(request).consumeStream({ onError: () => undefined });
              } else {
                await generateText(request).catch(() => undefined);
              }
              expect(calls.length).toBe(before + 1);
              expect(parseSentBody(calls[before])).toMatchObject({
                model: "team-astra",
                service_tier: tier,
                store: storeValue,
              });
              const endpoint = wireFormat === "responses" ? "responses" : "chat/completions";
              expect(calls[before].url).toBe(`https://native.example.com/v1/${endpoint}`);
              expect(new Headers(calls[before].init.headers).get("authorization")).toBe(
                "Bearer native-key"
              );
            }
          }
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  it.each([
    ["gpt-6-astra", "responses", "ultrafast"],
    ["gpt-6.1-sol", "responses", "ultrafast"],
    ["gpt-6.2-astra", "responses", "ultrafast"],
    ["gpt-6.2-sol", "responses", "ultrafast"],
    // Ultrafast is model-gated: other models drop the tier instead of sending one
    // OpenAI rejects (and never fall back to the separately billed Fast tier).
    ["gpt-6-luna", "responses", undefined],
    ["gpt-6-sol", "responses", undefined],
    // GPT-6.3 Astra supports Fast but not Ultrafast.
    ["gpt-6.3-astra", "responses", undefined],
    // Chat Completions' service_tier enum has no "ultrafast", so the stored wire drops it.
    ["gpt-6.1-sol", "chatCompletions", undefined],
  ] as const)(
    "sends the configured Ultrafast tier for %s over %s only when supported",
    async (model, wireFormat, tier) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: {
            apiKey: "native-key",
            baseUrl: "https://native.example.com/v1",
            serviceTier: "ultrafast",
            wireFormat,
          },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel(`openai:${model}`);
          if (!result.success) throw new Error(result.error.type);
          await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
          expect(calls.length).toBe(1);
          expect(parseSentBody(calls[0]).service_tier).toBe(tier);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  // OpenAI's pricing page has no Flex row for GPT-6.2 or GPT-6.3 Astra, so a configured
  // Flex tier is dropped (Standard) for them; the ids the aliases left keep Flex.
  it.each([
    ["gpt-6.2-sol", undefined],
    ["gpt-6.2-astra", undefined],
    ["gpt-6.3-astra", undefined],
    ["gpt-6.2-sol-2026-11-17", undefined],
    ["gpt-6.1-sol", "flex"],
    ["gpt-6-astra", "flex"],
    ["gpt-6-luna", "flex"],
  ] as const)("sends the configured Flex tier for %s only when offered", async (model, tier) => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({
        openai: {
          apiKey: "native-key",
          baseUrl: "https://native.example.com/v1",
          serviceTier: "flex",
        },
      });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel(`openai:${model}`);
        if (!result.success) throw new Error(result.error.type);
        await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
          () => undefined
        );
        expect(calls.length).toBe(1);
        expect(parseSentBody(calls[0]).service_tier).toBe(tier);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });
});

async function sendWithCyberKey(
  model: LanguageModel,
  stream: boolean,
  cyberAccessProgram: string | null = "daybreak_blue"
): Promise<void> {
  const request = {
    model,
    prompt: "hello",
    maxRetries: 0,
    providerOptions: cyberAccessProgram == null ? undefined : { openai: { cyberAccessProgram } },
  };
  if (stream) {
    await streamText(request).consumeStream({ onError: () => undefined });
  } else {
    await generateText(request).catch(() => undefined);
  }
}

describe("ProviderModelFactory Cyber access program", () => {
  unsetEnvForEachTest("OPENAI_BASE_URL", "OPENAI_API_BASE");
  it.each(["responses", "chatCompletions"] as const)(
    "serializes the private Cyber key only into direct OpenAI %s bodies",
    async (wireFormat) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: {
            apiKey: "native-key",
            baseUrl: "https://native.example.com/v1",
            wireFormat,
            webSocketTransportEnabled: false,
          },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel("openai:gpt-6.1-sol");
          if (!result.success) throw new Error(result.error.type);
          for (const stream of [false, true]) {
            await sendWithCyberKey(result.data, stream);
            await sendWithCyberKey(result.data, stream, null);
          }
          expect(calls.map((call) => parseSentBody(call).access_programs)).toEqual(
            wireFormat === "responses"
              ? [{ cyber: "daybreak_blue" }, undefined, { cyber: "daybreak_blue" }, undefined]
              : [undefined, undefined, undefined, undefined]
          );
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  it("never sends access programs through Codex OAuth or custom Responses providers", async () => {
    await withTempConfig(async (_config, factory, oauth, store) => {
      const auth = {
        type: "oauth" as const,
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      };
      store.saveProvidersConfig({
        openai: { codexOauth: auth },
        "responses-proxy": {
          providerType: "openai-responses",
          baseUrl: "https://proxy.example.com/v1",
          apiKey: "custom-key",
        },
      });
      oauth.codexOauthService = Object.create(CodexOauthService.prototype) as CodexOauthService;
      oauth.codexOauthService.getValidAuth = () => Promise.resolve(Ok(auth));
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        for (const model of ["openai:gpt-6.1-sol", "responses-proxy:gpt-6.1-sol"]) {
          const result = await factory.createModel(model);
          if (!result.success) throw new Error(result.error.type);
          await sendWithCyberKey(result.data, false);
        }
        expect(calls.map((call) => call.url)).toEqual([
          CODEX_ENDPOINT,
          "https://proxy.example.com/v1/responses",
        ]);
        for (const call of calls) {
          expect(parseSentBody(call)).not.toHaveProperty("access_programs");
        }
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });
});

describe("ProviderModelFactory Responses tool strict mode", () => {
  // @ai-sdk/openai 4.0.77+ sends `strict: false` for a function tool without a strict
  // mode; before, it omitted the key and OpenAI applied strict mode, which
  // schemaSanitizer's nullable widening of optional properties is built for.
  const inputSchema = jsonSchema<{ query: string }>({
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  });
  const codexAuth = {
    type: "oauth" as const,
    access: "test-access",
    refresh: "test-refresh",
    expires: Date.now() + 3_600_000,
  };

  unsetEnvForEachTest("OPENAI_BASE_URL", "OPENAI_API_BASE", "META_BASE_URL");

  it.each([
    ["openai:gpt-5", "https://api.openai.com/v1/responses"],
    ["codex:gpt-6.1-sol", CODEX_ENDPOINT],
    ["responses-proxy:gpt-5", "https://proxy.example.com/v1/responses"],
    ["meta:muse-wonder-1.0", "https://api.meta.ai/v1/responses"],
  ])(
    "omits strict for tools without a strict mode and keeps explicit ones via %s",
    async (route, expectedUrl) => {
      await withTempConfig(async (_config, factory, oauth, store) => {
        const codex = route.startsWith("codex:");
        store.saveProvidersConfig({
          openai: codex
            ? { codexOauth: codexAuth }
            : { apiKey: "native-key", webSocketTransportEnabled: false },
          "responses-proxy": {
            providerType: "openai-responses",
            baseUrl: "https://proxy.example.com/v1",
            apiKey: "custom-key",
          },
          meta: { apiKey: "meta-key" },
        });
        if (codex) {
          oauth.codexOauthService = Object.create(CodexOauthService.prototype) as CodexOauthService;
          oauth.codexOauthService.getValidAuth = () => Promise.resolve(Ok(codexAuth));
        }
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel(route.replace(/^codex:/, "openai:"));
          if (!result.success) throw new Error(result.error.type);
          await generateText({
            model: result.data,
            prompt: "hello",
            tools: {
              unset: tool({ inputSchema }),
              strictOn: tool({ inputSchema, strict: true }),
              strictOff: tool({ inputSchema, strict: false }),
            },
            maxRetries: 0,
          }).catch(() => undefined);
          expect(calls.map((call) => call.url)).toEqual([expectedUrl]);
          const tools = parseSentBody(calls[0]).tools as Array<Record<string, unknown>>;
          expect(
            tools.map((sent) => ({
              name: sent.name,
              hasStrict: "strict" in sent,
              strict: sent.strict,
            }))
          ).toEqual([
            { name: "unset", hasStrict: false, strict: undefined },
            { name: "strictOn", hasStrict: true, strict: true },
            { name: "strictOff", hasStrict: true, strict: false },
          ]);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );
});

describe("ProviderModelFactory GPT-6 Chat Completions tool reasoning", () => {
  // Headless tool loops (Dream, harvest, refine, sidebar status) call
  // streamText with tools and no provider options. Luna Chat Completions
  // accepts function calling only with reasoning_effort "none", so the model
  // itself must fill it in for tool-bearing requests that asked for no effort;
  // Responses, tool-free requests and Astra keep the provider default, and an
  // explicit caller effort is preserved (covered by the "requested effort"
  // cases in "GPT-6 Luna reasoning effort none").
  it.each([
    ["chatCompletions", "gpt-6-luna", true],
    ["chatCompletions", "team-luna", true],
    ["chatCompletions", "gpt-6-astra", false],
    ["responses", "gpt-6-luna", false],
  ] as const)(
    "clamps %s tool requests for %s at the model boundary (%p)",
    async (wireFormat, modelId, clamped) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: {
            apiKey: "native-key",
            baseUrl: "https://native.example.com/v1",
            wireFormat,
            models: [{ id: "team-luna", mappedToModel: "openai:gpt-6-luna" }],
          },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel(`openai:${modelId}`);
          if (!result.success) throw new Error(result.error.type);
          const probe = tool({
            inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
          });
          for (const tools of [{ probe }, undefined]) {
            const before = calls.length;
            await streamText({
              model: result.data,
              prompt: "hello",
              tools,
              maxRetries: 0,
            }).consumeStream({ onError: () => undefined });
            expect(calls.length).toBe(before + 1);
            const body = parseSentBody(calls[before]);
            expect(Array.isArray(body.tools)).toBe(tools != null);
            const expectedEffort = clamped && tools != null ? "none" : undefined;
            if (wireFormat === "chatCompletions") {
              expect(body.reasoning_effort).toBe(expectedEffort);
            } else {
              expect(body.reasoning).toBeUndefined();
            }
          }
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );
});

describe("ProviderModelFactory OpenAI WebSocket transport", () => {
  it("reuses one transport for tiered native aliases and runs cleanup once", async () => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      const provider = {
        apiKey: "native-key",
        baseUrl: "https://native.example.com/v1",
        webSocketTransportEnabled: true,
        serviceTier: "priority" as const,
        store: false,
        models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
      };
      store.saveProvidersConfig({ openai: provider });
      const http = createCapturingFetch();
      const ws = createCapturingFetch();
      const createTransport = openAIWebSocketTransport.createOpenAIWebSocketTransportFetch;
      let transports = 0;
      let webSocketFetches = 0;
      let closes = 0;
      const transportSpy = spyOn(
        openAIWebSocketTransport,
        "createOpenAIWebSocketTransportFetch"
      ).mockImplementation((options) => {
        transports++;
        return createTransport({
          ...options,
          createWebSocketFetch: (options) => {
            webSocketFetches++;
            expect(options?.url).toBe("wss://native.example.com/v1/responses");
            return Object.assign(ws.fakeFetch, {
              close: () => {
                closes++;
              },
            });
          },
        });
      });
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(http.fakeFetch);
      let model: LanguageModel | undefined;
      try {
        const result = await factory.createModel("openai:team-astra");
        if (!result.success) throw new Error(result.error.type);
        model = result.data;
        expect(hasLanguageModelCleanup(model)).toBe(true);
        store.saveProvidersConfig({
          openai: { ...provider, serviceTier: "auto", webSocketTransportEnabled: false },
        });
        for (const serviceTier of [undefined, "flex"] as const) {
          await streamText({
            model,
            prompt: "hello",
            maxRetries: 0,
            ...(serviceTier ? { providerOptions: { openai: { serviceTier } } } : {}),
          }).consumeStream({ onError: () => undefined });
        }
        await generateText({ model, prompt: "hello", maxRetries: 0 }).catch(() => undefined);
        expect(ws.calls.map((call) => parseSentBody(call).service_tier)).toEqual([
          "priority",
          "flex",
        ]);
        expect(http.calls).toHaveLength(1);
        expect(parseSentBody(http.calls[0])).toMatchObject({
          model: "team-astra",
          service_tier: "priority",
          store: false,
        });
        for (const call of ws.calls) {
          expect(parseSentBody(call)).toMatchObject({ model: "team-astra", store: false });
          expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer native-key");
        }
        expect(transports).toBe(1);
        expect(webSocketFetches).toBe(1);
        expect(closes).toBe(0);
        runLanguageModelCleanup(model);
        runLanguageModelCleanup(model);
        expect(closes).toBe(1);
        expect(hasLanguageModelCleanup(model)).toBe(false);
      } finally {
        runLanguageModelCleanup(model);
        fetchSpy.mockRestore();
        transportSpy.mockRestore();
      }
    });
  });

  it("attaches cleanup when enabled for Responses models", async () => {
    await withOpenAIBaseUrlEnvUnset(async () =>
      withTempConfig(async (config, factory) => {
        new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
          openai: {
            apiKey: "sk-test",
            webSocketTransportEnabled: true,
          },
        });

        const result = await factory.createModel("openai:gpt-4.1-mini");

        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }
        expect(hasLanguageModelCleanup(result.data)).toBe(true);
      })
    );
  });

  it("does not attach cleanup for Codex OAuth routed models", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          webSocketTransportEnabled: true,
          codexOauth: {
            type: "oauth",
            access: "test-access-token",
            refresh: "test-refresh-token",
            expires: Date.now() + 60_000,
            accountId: "test-account-id",
          },
        },
      });

      const result = await factory.createModel(KNOWN_MODELS.GPT.id);

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(hasLanguageModelCleanup(result.data)).toBe(false);
      expect(result.data).toMatchObject({ provider: "openai.responses" });
    });
  });

  it("attaches cleanup when a custom OpenAI base URL is configured", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          baseURL: "https://proxy.openai.test/v1",
          webSocketTransportEnabled: true,
        },
      });

      const result = await factory.createModel("openai:gpt-4.1-mini");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(hasLanguageModelCleanup(result.data)).toBe(true);
    });
  });

  it("preserves cleanup when DevTools wraps an OpenAI WebSocket model", async () => {
    await withOpenAIBaseUrlEnvUnset(async () =>
      withTempConfig(async (config) => {
        new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
          openai: {
            apiKey: "sk-test",
            webSocketTransportEnabled: true,
          },
        });
        const providerService = new ProviderService(config);
        const devToolsService = { enabled: true } as unknown as DevToolsService;
        const factory = new ProviderModelFactory(
          config,
          providerService,
          undefined,
          devToolsService
        );

        const result = await factory.createModel("openai:gpt-4.1-mini", undefined, {
          workspaceId: "devtools-workspace",
        });

        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }
        expect(hasLanguageModelCleanup(result.data)).toBe(true);
      })
    );
  });

  it("does not attach cleanup when Chat Completions is selected", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          wireFormat: "chatCompletions",
          webSocketTransportEnabled: true,
        },
      });

      const result = await factory.createModel("openai:gpt-4.1-mini");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(hasLanguageModelCleanup(result.data)).toBe(false);
    });
  });

  it("ignores invalid persisted WebSocket transport values", async () => {
    await withTempConfig(async (config, factory) => {
      // eslint-disable-next-line local/no-sync-fs-methods -- Test setup writes intentionally invalid config bytes.
      fs.writeFileSync(
        path.join(config.rootDir, "providers.jsonc"),
        JSON.stringify({
          openai: {
            apiKey: "sk-test",
            webSocketTransportEnabled: "true",
          },
        })
      );

      const result = await factory.createModel("openai:gpt-4.1-mini");

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(hasLanguageModelCleanup(result.data)).toBe(false);
    });
  });
});

describe("ProviderModelFactory Codex authentication", () => {
  it("creates a Responses model with only Codex OAuth credentials", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          codexOauth: {
            type: "oauth",
            access: "test-access-token",
            refresh: "test-refresh-token",
            expires: Date.now() + 60_000,
            accountId: "test-account-id",
          },
        },
      });

      const result = await factory.createModel(KNOWN_MODELS.GPT.id);
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toMatchObject({ provider: "openai.responses" });
    });
  });

  it("routes a custom OpenAI model through Codex OAuth when it inherits from a compatible model", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          codexOauth: {
            type: "oauth",
            access: "test-access-token",
            refresh: "test-refresh-token",
            expires: Date.now() + 60_000,
            accountId: "test-account-id",
          },
          models: [{ id: "team-codex", mappedToModel: KNOWN_MODELS.GPT.id }],
        },
      });

      const result = await factory.createModel("openai:team-codex");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toMatchObject({ provider: "openai.responses" });
    });
  });

  it("uses the API key for Chat Completions even when Codex OAuth is preferred", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          wireFormat: "chatCompletions",
          codexOauthDefaultAuth: "oauth",
          codexOauth: {
            type: "oauth",
            access: "test-access-token",
            refresh: "test-refresh-token",
            expires: Date.now() + 60_000,
            accountId: "test-account-id",
          },
        },
      });

      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      // @ai-sdk/openai types apiKey as Resolvable<string>; the factory passes a string.
      let capturedApiKey: unknown;
      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            capturedApiKey = options?.apiKey;
            return module.createOpenAI(options);
          },
        };
      };

      try {
        // Codex OAuth serves only the Responses API, so the factory must hand the
        // SDK the real key instead of the "codex-oauth" placeholder.
        const result = await factory.createModel(KNOWN_MODELS.GPT.id);
        expect(result.success).toBe(true);
        expect(capturedApiKey).toBe("sk-test");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("creates a Responses model with only API key credentials", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
        },
      });

      const result = await factory.createModel(KNOWN_MODELS.GPT.id);
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data).toMatchObject({ provider: "openai.responses" });
    });
  });
});
describe("ProviderModelFactory.resolveGatewayModelString modelKey", () => {
  it("routes model variants when the base model has a route override", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openrouter: { apiKey: "or-test" },
      });
      await saveRoutePriority(config, ["direct"], {
        routeOverrides: { "xai:grok-4-1-fast": "openrouter" },
      });

      const resolved = factory.resolveGatewayModelString(
        "xai:grok-4-1-fast-reasoning",
        "xai:grok-4-1-fast"
      );

      expect(resolved).toBe("openrouter:xai/grok-4-1-fast-reasoning");
    });
  });
});

describe("ProviderModelFactory routing", () => {
  it("honors gateway routes end-to-end", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
        },
      });

      await saveRoutePriority(config, ["openrouter", "direct"]);

      const resolved = factory.resolveGatewayModelString("openai:gpt-5", "openai:gpt-5");
      expect(resolved).toBe("openrouter:openai/gpt-5");

      const created = await factory.createModel("openai:gpt-5");
      expect(created.success).toBe(true);

      const result = await factory.resolveAndCreateModel("openai:gpt-5", "off");
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "openrouter:openai/gpt-5",
        routeProvider: "openrouter",
      });
    });
  });

  it("passes gateway model accessibility to routing by skipping inaccessible Copilot models", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
        },
        "github-copilot": {
          apiKey: "copilot-token",
          models: ["gpt-4.1"],
        },
      });

      await saveRoutePriority(config, ["github-copilot", "direct"]);

      const result = await factory.resolveAndCreateModel("openai:gpt-5.5", "off");
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "openai:gpt-5.5",
        routeProvider: "openai",
      });
    });
  });

  it("does not treat custom gateway model entries as an exhaustive routed catalog", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openrouter: {
          apiKey: "or-test",
          models: ["team-only-model"],
        },
      });

      await saveRoutePriority(config, ["openrouter", "direct"]);

      const result = await factory.resolveAndCreateModel("openai:gpt-5", "off");
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "openrouter:openai/gpt-5",
        routeProvider: "openrouter",
      });
    });
  });

  it("omits configured model catalog from OpenRouter request body", async () => {
    await withTempConfig(async (config, factory) => {
      const originalOpenRouterRegistry = PROVIDER_REGISTRY.openrouter;
      let capturedExtraBody: unknown;

      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openrouter: {
          apiKey: "or-test",
          models: [
            "openai/gpt-5",
            "anthropic/claude-sonnet-4.6",
            "google/gemini-3-pro",
            "x-ai/grok-4",
          ],
          allow_fallbacks: false,
        },
      });

      PROVIDER_REGISTRY.openrouter = async () => {
        const module = await originalOpenRouterRegistry();
        return {
          ...module,
          createOpenRouter: (options) => {
            capturedExtraBody = options?.extraBody;
            return module.createOpenRouter(options);
          },
        };
      };

      try {
        const result = await factory.createModel("openrouter:openai/gpt-5");
        expect(result.success).toBe(true);
        expect(capturedExtraBody).toEqual({ provider: { allow_fallbacks: false } });
      } finally {
        PROVIDER_REGISTRY.openrouter = originalOpenRouterRegistry;
      }
    });
  });

  it("routes Anthropic models through Bedrock when Bedrock is configured and prioritized", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        anthropic: { apiKey: "ant-test", enabled: false },
        bedrock: { region: "us-east-1" },
      });

      await saveRoutePriority(config, ["bedrock", "direct"]);

      const result = await factory.resolveAndCreateModel("anthropic:claude-sonnet-4-5", "off");
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "bedrock:anthropic.claude-sonnet-4-5",
        routeProvider: "bedrock",
      });
    });
  });

  it("skips disabled gateway providers even when credentials exist", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        anthropic: {
          apiKey: "sk-ant-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
          enabled: false,
        },
        bedrock: { region: "us-east-1" },
      });

      await saveRoutePriority(config, ["openrouter", "bedrock", "direct"]);

      const resolved = factory.resolveGatewayModelString(
        "anthropic:claude-sonnet-4-5",
        "anthropic:claude-sonnet-4-5"
      );
      expect(resolved).toBe("bedrock:anthropic.claude-sonnet-4-5");
    });
  });

  it("keeps shadowed custom OpenAI-compatible providers on the direct route", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          providerType: "openai-compatible",
          baseUrl: "http://localhost:8000/v1",
        },
        openrouter: {
          apiKey: "or-test",
        },
      });

      await saveRoutePriority(config, ["openrouter", "direct"]);

      const resolved = factory.resolveGatewayModelString("openai:gpt-5", "openai:gpt-5");
      expect(resolved).toBe("openai:gpt-5");
    });
  });

  it("keeps gateway-form model IDs on a shadowed custom provider's endpoint", async () => {
    await withTempConfig(async (config, factory) => {
      // Regression: an upgraded install can carry a custom OpenAI-compatible
      // provider named "coder" from before the built-in existed. Its
      // slash-form model IDs (coder:openai/foo) must NOT be canonicalized by
      // the new gateway definition into openai:foo — that would silently
      // bypass the user's custom endpoint. The shadow check must inspect the
      // RAW prefix before gateway canonicalization.
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        coder: {
          providerType: "openai-compatible",
          baseUrl: "http://localhost:9000/v1",
          apiKey: "sk-custom",
          models: ["openai/foo"],
        },
        openai: {
          apiKey: "sk-openai",
        },
      });

      const resolved = factory.resolveGatewayModelString("coder:openai/foo", "coder:openai/foo");
      expect(resolved).toBe("coder:openai/foo");

      // And creation targets the custom provider, not built-in OpenAI/Coder.
      const created = await factory.createModel("coder:openai/foo");
      expect(created.success).toBe(true);
      if (created.success) {
        expect((created.data as { modelId?: unknown }).modelId).toBe("openai/foo");
      }
    });
  });

  it("resolveAndCreateModel keeps shadowed custom provider models outside built-in Coder routes", async () => {
    await withTempConfig(async (config, factory) => {
      // Regression: the production AIService path goes through
      // resolveAndCreateModel, which canonicalizes BEFORE calling
      // resolveGatewayModelString — so its raw-prefix guard alone can't help.
      // For a model whose origin is outside the built-in Coder routes
      // (google is not in ["anthropic", "openai"]), the explicit-prefix
      // restoration can never recover the custom model either:
      // coder:google/gemini-2.5-pro would be rewritten to
      // google:gemini-2.5-pro and bypass the user's custom endpoint.
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        coder: {
          providerType: "openai-compatible",
          baseUrl: "http://localhost:9000/v1",
          apiKey: "sk-custom",
          models: ["google/gemini-2.5-pro"],
        },
        google: {
          apiKey: "g-key",
        },
      });

      const result = await factory.resolveAndCreateModel("coder:google/gemini-2.5-pro", "off");
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.effectiveModelString).toBe("coder:google/gemini-2.5-pro");
        expect(result.data.canonicalModelString).toBe("coder:google/gemini-2.5-pro");
        expect((result.data.model as { modelId?: unknown }).modelId).toBe("google/gemini-2.5-pro");
      }
    });
  });

  it("falls back deterministically to the next configured route", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
        },
      });

      await saveRoutePriority(config, ["github-copilot", "openrouter", "direct"]);

      const resolved = factory.resolveGatewayModelString("openai:gpt-5", "openai:gpt-5");
      expect(resolved).toBe("openrouter:openai/gpt-5");

      const created = await factory.createModel("openai:gpt-5");
      expect(created.success).toBe(true);
    });
  });

  it("preserves explicit OpenRouter model strings when OpenRouter is configured", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
        },
        "github-copilot": {
          apiKey: "copilot-token",
          models: ["gpt-5"],
        },
      });

      await saveRoutePriority(config, ["github-copilot", "direct"]);

      const resolved = factory.resolveGatewayModelString(
        "openrouter:openai/gpt-5",
        "openai:gpt-5",
        "openrouter"
      );
      expect(resolved).toBe("openrouter:openai/gpt-5");

      const result = await factory.resolveAndCreateModel("openrouter:openai/gpt-5", "off");
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "openrouter:openai/gpt-5",
        routeProvider: "openrouter",
      });
    });
  });

  it("falls back from explicit OpenRouter model strings when OpenRouter is unavailable", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        anthropic: {
          apiKey: "sk-ant-test",
          enabled: false,
        },
        openrouter: {
          apiKey: "or-test",
          enabled: false,
        },
        bedrock: { region: "us-east-1" },
      });

      await saveRoutePriority(config, ["openrouter", "bedrock", "direct"]);

      const resolved = factory.resolveGatewayModelString(
        "openrouter:anthropic/claude-sonnet-4-5",
        "anthropic:claude-sonnet-4-5",
        "openrouter"
      );
      expect(resolved).toBe("bedrock:anthropic.claude-sonnet-4-5");

      const result = await factory.resolveAndCreateModel(
        "openrouter:anthropic/claude-sonnet-4-5",
        "off"
      );
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "bedrock:anthropic.claude-sonnet-4-5",
        routeProvider: "bedrock",
      });
    });
  });

  describe("OpenRouter session_id", () => {
    type OpenRouterModule = Awaited<ReturnType<(typeof PROVIDER_REGISTRY)["openrouter"]>>;
    type CreateOpenRouterOptions = Parameters<OpenRouterModule["createOpenRouter"]>[0];

    async function withCapturedOpenRouterOptions(
      run: (captured: CreateOpenRouterOptions[]) => Promise<void>,
      // Lets wire-level tests swap the fetch handed to the real factory while
      // still capturing the options mux built (captured pre-wrap).
      wrapOptions?: (options: CreateOpenRouterOptions) => CreateOpenRouterOptions
    ): Promise<void> {
      const originalRegistry = PROVIDER_REGISTRY.openrouter;
      const module = await originalRegistry();
      const captured: CreateOpenRouterOptions[] = [];
      PROVIDER_REGISTRY.openrouter = () =>
        Promise.resolve({
          ...module,
          createOpenRouter: (options: CreateOpenRouterOptions) => {
            captured.push(options);
            return module.createOpenRouter(wrapOptions ? wrapOptions(options) : options);
          },
        });
      try {
        await run(captured);
      } finally {
        PROVIDER_REGISTRY.openrouter = originalRegistry;
      }
    }

    it("stamps a per-workspace session_id into extraBody", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test" },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured).toHaveLength(1);
          expect(captured[0]?.extraBody).toEqual({ session_id: "xum-ws1234abcd" });
        });
      });
    });

    it("stamps through the resolveAndCreateModel seam production callers use", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test" },
          });

          const result = await factory.resolveAndCreateModel(
            "openrouter:openai/gpt-5",
            "off",
            undefined,
            { workspaceId: "ws1234abcd" }
          );
          expect(result.success).toBe(true);
          expect(captured[0]?.extraBody).toEqual({ session_id: "xum-ws1234abcd" });
        });
      });
    });

    it("lets an explicit config session_id win over the workspace default", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", session_id: "static-session" },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured[0]?.extraBody).toEqual({ session_id: "static-session" });
        });
      });
    });

    it("treats config session_id: null as a full opt-out (nothing sent)", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", session_id: null },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured).toHaveLength(1);
          expect(captured[0]?.extraBody).toBeUndefined();
        });
      });
    });

    it("does not stamp over a configured x-session-id header", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", headers: { "X-Session-Id": "my-static" } },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured[0]?.extraBody).toBeUndefined();
        });
      });
    });

    it("honors a session_id set via the SDK-conventional config extraBody", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", extraBody: { session_id: "team-shared" } },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          // Lifted to the body root — no literal nested "extraBody" field.
          expect(captured[0]?.extraBody).toEqual({ session_id: "team-shared" });
        });
      });
    });

    it("clamps overlong session_ids to the 256-char cap without merging distinct ids", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test" },
          });

          // Legacy workspace ids are `<project>-<branch>` basenames: two
          // workspaces under one long project name differ only in the tail,
          // so a plain prefix truncation would merge their sessions.
          const longProject = "p".repeat(280);
          for (const branch of ["alpha", "beta"]) {
            const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
              workspaceId: `${longProject}-${branch}`,
            });
            expect(result.success).toBe(true);
          }
          const sessionIds = captured.map((options) => options?.extraBody?.session_id);
          expect(sessionIds).toHaveLength(2);
          for (const sessionId of sessionIds) {
            if (typeof sessionId !== "string") {
              throw new Error("expected a stamped string session_id");
            }
            expect(sessionId).toHaveLength(256);
            expect(sessionId.startsWith("xum-ppp")).toBe(true);
          }
          expect(sessionIds[0]).not.toBe(sessionIds[1]);
        });
      });
    });

    it("clamps an overlong explicit config session_id instead of forwarding it", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", session_id: "s".repeat(300) },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          const sessionId = captured[0]?.extraBody?.session_id;
          if (typeof sessionId !== "string") {
            throw new Error("expected a session_id string");
          }
          expect(sessionId).toHaveLength(256);
          expect(sessionId.startsWith("sss")).toBe(true);
          // Still the user's static override, not the workspace stamp.
          expect(sessionId).not.toContain("ws1234abcd");
        });
      });
    });

    it("keeps mux-internal config keys out of the request body", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: {
              apiKey: "or-test",
              apiKeyFile: "/tmp/never-send-this",
              baseUrl: "https://openrouter.ai/api/v1",
              enabled: true,
              displayName: "My OpenRouter",
            },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured[0]?.extraBody).toEqual({ session_id: "xum-ws1234abcd" });
        });
      });
    });

    it("omits session_id when no workspace context is available", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test" },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5");
          expect(result.success).toBe(true);
          expect(captured).toHaveLength(1);
          expect(captured[0]?.extraBody).toBeUndefined();
        });
      });
    });

    it("sends session_id at the top level of the request body", async () => {
      const bodies: unknown[] = [];
      // Object.assign preserves fetch statics (matching this file's mock-fetch
      // pattern) so runtimes touching e.g. fetch.preconnect keep working.
      const respondingFetch = Object.assign(
        (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const body = init?.body;
          bodies.push(typeof body === "string" ? JSON.parse(body) : body);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "gen-test",
                object: "chat.completion",
                created: 1,
                model: "openai/gpt-5",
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
        fetch
      ) as typeof fetch;

      await withCapturedOpenRouterOptions(
        async () => {
          await withTempConfig(async (config, factory) => {
            new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
              openrouter: { apiKey: "or-test" },
            });

            const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
              workspaceId: "ws1234abcd",
            });
            expect(result.success).toBe(true);
            if (!result.success) return;

            await generateText({ model: result.data, prompt: "hi" });
            expect(bodies[0]).toMatchObject({ session_id: "xum-ws1234abcd" });
          });
        },
        (options) => ({ ...options, fetch: respondingFetch })
      );
    });

    it("composes session_id with nested provider routing options", async () => {
      await withCapturedOpenRouterOptions(async (captured) => {
        await withTempConfig(async (config, factory) => {
          new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
            openrouter: { apiKey: "or-test", sort: "price" },
          });

          const result = await factory.createModel("openrouter:openai/gpt-5", undefined, {
            workspaceId: "ws1234abcd",
          });
          expect(result.success).toBe(true);
          expect(captured[0]?.extraBody).toEqual({
            provider: { sort: "price" },
            session_id: "xum-ws1234abcd",
          });
        });
      });
    });
  });

  it("treats OpenAI as available for routing when only Codex OAuth is configured", async () => {
    // Temporarily remove OPENAI_API_KEY so the test only succeeds via Codex OAuth,
    // not by falling through to an env-var credential path.
    const savedKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await withTempConfig(async (config, factory) => {
        new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
          openai: {
            // No apiKey — only Codex OAuth credentials.
            codexOauth: {
              type: "oauth",
              access: "test-access-token",
              refresh: "test-refresh-token",
              expires: Date.now() + 60_000,
            },
          },
          openrouter: {
            apiKey: "or-test",
          },
        });

        await saveRoutePriority(config, ["direct", "openrouter"]);

        // Direct OpenAI should win because Codex OAuth makes it available for routing.
        // Use a model from CODEX_OAUTH_ALLOWED_MODELS so createModel can route through OAuth.
        const result = await factory.resolveAndCreateModel("openai:gpt-6-luna", "off");
        expectSuccessfulRouteResult(result, {
          effectiveModelString: "openai:gpt-6-luna",
          routeProvider: "openai",
        });
      });
    } finally {
      if (savedKey !== undefined) {
        process.env.OPENAI_API_KEY = savedKey;
      }
    }
  });

  it("leaves direct-provider model strings unchanged when direct routing wins", async () => {
    await withTempConfig(async (config, factory) => {
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        openai: {
          apiKey: "sk-test",
        },
        openrouter: {
          apiKey: "or-test",
        },
      });

      await saveRoutePriority(config, ["direct", "openrouter"]);

      const result = await factory.resolveAndCreateModel("openai:gpt-5", "off");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data.effectiveModelString).toBe("openai:gpt-5");
      expect(result.data.canonicalModelString).toBe("openai:gpt-5");
      expect(result.data.routeProvider).toBe("openai");
    });
  });
});

describe("classifyCopilotInitiator", () => {
  it("returns 'user' when last message role is user", () => {
    const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }] });
    expect(classifyCopilotInitiator(body)).toBe("user");
  });

  it("returns 'agent' when last message role is tool", () => {
    const body = JSON.stringify({
      messages: [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", type: "function", function: { name: "test", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "1", content: "result" },
      ],
    });
    expect(classifyCopilotInitiator(body)).toBe("agent");
  });

  it("returns 'agent' when last message role is assistant", () => {
    const body = JSON.stringify({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "..." },
      ],
    });
    expect(classifyCopilotInitiator(body)).toBe("agent");
  });

  it("returns 'user' when the last Responses input item is a user turn", () => {
    const body = JSON.stringify({
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    });
    expect(classifyCopilotInitiator(body)).toBe("user");
  });

  it("returns 'agent' when the last Responses input item is a stored tool reference", () => {
    const body = JSON.stringify({
      input: [
        { role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "item_reference", id: "fc_123" },
      ],
    });
    expect(classifyCopilotInitiator(body)).toBe("agent");
  });

  it("returns 'user' for empty messages array", () => {
    expect(classifyCopilotInitiator(JSON.stringify({ messages: [] }))).toBe("user");
  });

  it("returns 'user' for non-string body", () => {
    expect(classifyCopilotInitiator(undefined)).toBe("user");
    expect(classifyCopilotInitiator(null)).toBe("user");
  });

  it("returns 'user' for malformed JSON", () => {
    expect(classifyCopilotInitiator("not json")).toBe("user");
  });

  it("returns 'user' when body has no messages field", () => {
    expect(classifyCopilotInitiator(JSON.stringify({ model: "gpt-4o" }))).toBe("user");
  });
});

describe("resolveAIProviderHeaderSource", () => {
  it("uses Request headers when init.headers is not provided", () => {
    const input = new Request("https://example.com", {
      headers: {
        Authorization: "Bearer test-token",
      },
    });

    const result = resolveAIProviderHeaderSource(input, undefined);
    const headers = new Headers(result);

    expect(headers.get("authorization")).toBe("Bearer test-token");
  });

  it("prefers init.headers over Request headers", () => {
    const input = new Request("https://example.com", {
      headers: {
        Authorization: "Bearer test-token",
      },
    });

    const result = resolveAIProviderHeaderSource(input, {
      headers: {
        "x-custom": "value",
      },
    });
    const headers = new Headers(result);

    expect(headers.get("x-custom")).toBe("value");
    expect(headers.get("authorization")).toBeNull();
  });

  it("returns undefined for non-Request inputs without init headers", () => {
    const result = resolveAIProviderHeaderSource("https://example.com", undefined);
    expect(result).toBeUndefined();
  });
});

describe("buildAIProviderRequestHeaders", () => {
  it("adds User-Agent when no headers exist", () => {
    const result = buildAIProviderRequestHeaders(undefined);
    expect(result.get("user-agent")).toBe(XUM_AI_PROVIDER_USER_AGENT);
  });

  it("prepends Xum attribution to an existing User-Agent", () => {
    const result = buildAIProviderRequestHeaders({ "User-Agent": "custom-agent/1.0" });
    expect(result.get("user-agent")).toBe(`${XUM_AI_PROVIDER_USER_AGENT} custom-agent/1.0`);
  });

  it("does not duplicate Xum attribution when already present", () => {
    const existing = `${XUM_AI_PROVIDER_USER_AGENT} ai-sdk/anthropic/3.0.37`;
    const result = buildAIProviderRequestHeaders({ "User-Agent": existing });
    expect(result.get("user-agent")).toBe(existing);
  });

  it("preserves existing headers while injecting User-Agent", () => {
    const existing = { "x-custom": "value" };
    const existingSnapshot = { ...existing };

    const result = buildAIProviderRequestHeaders(existing);

    expect(result.get("x-custom")).toBe("value");
    expect(result.get("user-agent")).toBe(XUM_AI_PROVIDER_USER_AGENT);
    expect(existing).toEqual(existingSnapshot);
  });
});

interface CapturedFetchCall {
  url: string;
  init: RequestInit;
}

function createCapturingFetch(): { calls: CapturedFetchCall[]; fakeFetch: typeof fetch } {
  const calls: CapturedFetchCall[] = [];
  const fakeFetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
    calls.push({ url, init: init ?? {} });
    return Promise.resolve(new Response("{}", { status: 200 }));
  };
  // Preserve Bun's fetch extensions (preconnect, certificate) expected by `typeof fetch`.
  const fakeFetch = Object.assign(fakeFetchImpl, fetch) as typeof fetch;
  return { calls, fakeFetch };
}

function parseSentBody(call: CapturedFetchCall): Record<string, unknown> {
  return JSON.parse(call.init.body as string) as Record<string, unknown>;
}

describe("ProviderModelFactory Anthropic Fast mode", () => {
  unsetEnvForEachTest("ANTHROPIC_BASE_URL");
  const sendOnce = async (
    anthropicConfig: Record<string, unknown>,
    modelString: string,
    chatServiceTier?: ServiceTier
  ): Promise<CapturedFetchCall> => {
    let captured: CapturedFetchCall | undefined;
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ anthropic: { apiKey: "test-key", ...anthropicConfig } });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel(
          modelString,
          chatServiceTier != null ? { openai: { serviceTier: chatServiceTier } } : undefined
        );
        if (!result.success) throw new Error(result.error.type);
        await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
          () => undefined
        );
        expect(calls).toHaveLength(1);
        captured = calls[0];
      } finally {
        fetchSpy.mockRestore();
      }
    });
    if (captured == null) throw new Error("expected a captured request");
    return captured;
  };
  const betaHeader = (call: CapturedFetchCall) =>
    new Headers(call.init.headers).get("anthropic-beta") ?? "";

  it("pins speed=fast and the beta header for supported direct models", async () => {
    const call = await sendOnce({}, "anthropic:claude-opus-5-5", "priority");
    expect(parseSentBody(call)).toMatchObject({ speed: "fast" });
    expect(betaHeader(call)).toContain("fast-mode-2026-02-01");
  });

  it.each([
    ["Opus 5.6", {}, "anthropic:claude-opus-5-6", "priority"],
    ["Sonnet 5.6", {}, "anthropic:claude-sonnet-5-6", "priority"],
    ["unsupported model", {}, "anthropic:claude-opus-4-7", "priority"],
    // Anthropic removes Fast mode from Opus 4.8 on 2026-11-30 and then rejects it.
    ["Opus 4.8", {}, "anthropic:claude-opus-4-8", "priority"],
    ["ZDR beta opt-out", { disableBetaFeatures: true }, "anthropic:claude-opus-5-5", "priority"],
    ["no pick", {}, "anthropic:claude-opus-5-5", undefined],
    // The provider-wide default reached every endpoint and background call (titles, helpers),
    // which an endpoint without Fast mode then rejected, so only a pick turns Fast on.
    [
      "a provider-wide speed without a pick",
      { speed: "fast" },
      "anthropic:claude-opus-5-5",
      undefined,
    ],
  ] as const)("omits speed for %s", async (_label, anthropicConfig, modelString, chatTier) => {
    const call = await sendOnce(anthropicConfig, modelString, chatTier);
    expect(parseSentBody(call)).not.toHaveProperty("speed");
    expect(betaHeader(call)).not.toContain("fast-mode-2026-02-01");
  });

  // Which endpoints accept Fast mode keeps changing (Google Cloud and Foundry gained it after
  // Xum first shipped it), so the endpoint answers for itself: an unsupported one rejects the
  // request, and the response's usage.speed bills what actually ran.
  it("sends speed to whatever endpoint the Anthropic base URL names", async () => {
    const call = await sendOnce(
      { baseUrl: "https://llm-proxy.example.com/anthropic" },
      "anthropic:claude-opus-5-5",
      "priority"
    );
    expect(call.url).toStartWith("https://llm-proxy.example.com/anthropic");
    expect(parseSentBody(call)).toMatchObject({ speed: "fast" });
    expect(betaHeader(call)).toContain("fast-mode-2026-02-01");
  });

  it("sends the chat's Fast pick through a custom anthropic-messages provider", async () => {
    await withTempConfig(async (config, factory) => {
      saveLocalVllmConfig(config, { providerType: "anthropic-messages", apiKey: "test-key" });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const send = async (modelId: string) => {
          const result = await factory.createModel(`local-vllm:${modelId}`, {
            openai: { serviceTier: "priority" },
          });
          if (!result.success) throw new Error(result.error.type);
          await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
        };
        await send("claude-opus-5-5");
        // A model with no Fast mode on any endpoint still never gets it.
        await send("claude-haiku-4-5");
        expect(calls.map((call) => parseSentBody(call).speed)).toEqual(["fast", undefined]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  // Speed is the chat's choice, like reasoning: it follows the chat across models.
  it("follows the chat's speed pick, whatever the provider config holds", async () => {
    const fast = await sendOnce({}, "anthropic:claude-opus-5-5", "priority");
    expect(parseSentBody(fast)).toMatchObject({ speed: "fast" });
    expect(betaHeader(fast)).toContain("fast-mode-2026-02-01");

    const standard = await sendOnce({ speed: "fast" }, "anthropic:claude-opus-5-5", "default");
    expect(parseSentBody(standard)).not.toHaveProperty("speed");

    const unsupported = await sendOnce({}, "anthropic:claude-opus-4-7", "priority");
    expect(parseSentBody(unsupported)).not.toHaveProperty("speed");
  });

  it("applies a mid-turn chat speed change to the next call", async () => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ anthropic: { apiKey: "test-key" } });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      const chat: { serviceTier?: ServiceTier } = {};
      try {
        const result = await factory.createModel("anthropic:claude-opus-5-5", undefined, {
          getServiceTierOverride: () => chat.serviceTier,
        });
        if (!result.success) throw new Error(result.error.type);
        const send = () =>
          generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
        await send();
        chat.serviceTier = "priority";
        await send();
        chat.serviceTier = "default";
        await send();
        expect(calls.map((call) => parseSentBody(call).speed)).toEqual([
          undefined,
          "fast",
          undefined,
        ]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });
});

describe("ProviderModelFactory xAI chat speed", () => {
  const sentTiers = async (
    xaiConfig: Record<string, unknown>,
    modelString: string,
    tiers: Array<ServiceTier | undefined>,
    requestTier?: "default" | "priority"
  ): Promise<unknown[]> => {
    let sent: unknown[] = [];
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ xai: { apiKey: "test-key", ...xaiConfig } });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      const chat: { serviceTier?: ServiceTier } = { serviceTier: tiers[0] };
      try {
        const result = await factory.createModel(
          modelString,
          requestTier != null ? { xai: { serviceTier: requestTier } } : undefined,
          { getServiceTierOverride: () => chat.serviceTier }
        );
        if (!result.success) throw new Error(result.error.type);
        for (const tier of tiers) {
          chat.serviceTier = tier;
          await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
        }
        sent = calls.map((call) => parseSentBody(call).service_tier);
      } finally {
        fetchSpy.mockRestore();
      }
    });
    return sent;
  };

  it("follows the chat's pick per request over the provider tier", async () => {
    expect(
      await sentTiers({ serviceTier: "priority" }, "xai:grok-4.7", [
        undefined,
        "default",
        "priority",
        "ultrafast",
      ])
    ).toEqual(["priority", "default", "priority", "default"]);
  });

  it("keeps an explicit xAI request tier over live chat changes", async () => {
    expect(
      await sentTiers({}, "xai:grok-4.7", ["priority", "default", "priority"], "default")
    ).toEqual(["default", "default", "default"]);
  });

  it("keeps non-frontier Grok on the provider tier", async () => {
    expect(await sentTiers({}, "xai:grok-code-fast-1", ["priority"])).toEqual([undefined]);
  });
});

// @ai-sdk/openai strips reasoningEffort "none" for every gpt-6-* ID; Xum must still
// serialize it for Luna (Chat Completions function calling requires it).
describe("ProviderModelFactory GPT-6 Luna reasoning effort none", () => {
  const cases = [
    ["gpt-6-luna", "none", "none"],
    ["gpt-6-luna-2026-09-22", "none", "none"],
    ["gpt-6-luna", "high", "high"],
  ] as const;
  // The SDK gates effort on the raw wire ID, so on Chat Completions an opaque alias
  // mapped to Luna already keeps "none" (and so its tool calls) without the rewrite.
  // On Responses the SDK treats opaque aliases as non-reasoning and drops every
  // effort, a pre-existing alias limitation not specific to "none" or GPT-6.
  const chatOnlyCases = [["team-model", "none", "none"]] as const;
  for (const wireFormat of ["responses", "chatCompletions"] as const) {
    it.each(wireFormat === "chatCompletions" ? [...cases, ...chatOnlyCases] : cases)(
      `sends %s requested effort %s as %s with tools over ${wireFormat}`,
      async (modelId, requestedEffort, expectedEffort) => {
        await withTempConfig(async (_config, factory, _oauth, store) => {
          store.saveProvidersConfig({
            openai: {
              apiKey: "native-key",
              wireFormat,
              webSocketTransportEnabled: false,
              models: [{ id: "team-model", mappedToModel: "openai:gpt-6-luna" }],
            },
          });
          const { calls, fakeFetch } = createCapturingFetch();
          const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
          try {
            const result = await factory.createModel(`openai:${modelId}`);
            if (!result.success) throw new Error(result.error.type);
            await generateText({
              model: result.data,
              prompt: "hello",
              tools: {
                lookup: tool({
                  inputSchema: jsonSchema<{ query: string }>({
                    type: "object",
                    properties: { query: { type: "string" } },
                    required: ["query"],
                  }),
                }),
              },
              providerOptions: { openai: { reasoningEffort: requestedEffort } },
              maxRetries: 0,
            }).catch(() => undefined);
            expect(calls).toHaveLength(1);
            const body = parseSentBody(calls[0]);
            expect(body.tools).toHaveLength(1);
            const sentEffort =
              wireFormat === "chatCompletions"
                ? body.reasoning_effort
                : (body.reasoning as { effort?: unknown } | undefined)?.effort;
            expect(sentEffort).toBe(expectedEffort);
          } finally {
            fetchSpy.mockRestore();
          }
        });
      }
    );
  }

  // Astra rejects "none". @ai-sdk/openai through 4.0.7x stripped it for every GPT-6
  // id; 4.0.117 sends whatever effort it is given, so Xum's own path must never
  // produce "none" for Astra: thinking "off" clamps to low before the request.
  it.each(["responses", "chatCompletions"] as const)(
    "sends gpt-6-astra thinking off as low, never none, over %s",
    async (wireFormat) => {
      await withTempConfig(async (_config, factory, _oauth, store) => {
        store.saveProvidersConfig({
          openai: { apiKey: "native-key", wireFormat, webSocketTransportEnabled: false },
        });
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const modelString = "openai:gpt-6-astra";
          const options = buildProviderOptions(
            modelString,
            enforceThinkingPolicy(modelString, "off")
          );
          if (!("openai" in options)) throw new Error("Astra must use the OpenAI namespace");
          const result = await factory.createModel(modelString);
          if (!result.success) throw new Error(result.error.type);
          await generateText({
            model: result.data,
            prompt: "hello",
            providerOptions: { openai: options.openai },
            maxRetries: 0,
          }).catch(() => undefined);
          expect(calls).toHaveLength(1);
          const body = parseSentBody(calls[0]);
          const sentEffort =
            wireFormat === "chatCompletions"
              ? body.reasoning_effort
              : (body.reasoning as { effort?: unknown } | undefined)?.effort;
          expect(sentEffort).toBe("low");
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );
});

describe("wrapFetchWithXAIServiceTier", () => {
  it("injects priority processing into xAI request bodies", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithXAIServiceTier(fakeFetch, "priority");

    await wrapped("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: { "content-length": "123", "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-4.5", messages: [] }),
    });

    expect(calls).toHaveLength(1);
    expect(parseSentBody(calls[0])).toEqual({
      model: "grok-4.5",
      messages: [],
      service_tier: "priority",
    });
    expect(new Headers(calls[0].init.headers).has("content-length")).toBe(false);
  });

  it("leaves requests unchanged when no tier is configured", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithXAIServiceTier(fakeFetch);
    const body = JSON.stringify({ model: "grok-4.5", messages: [] });

    await wrapped("https://api.x.ai/v1/chat/completions", { method: "POST", body });

    expect(calls).toHaveLength(1);
    expect(calls[0].init.body).toBe(body);
  });
});

// Effort "xhigh" and thinking.display flow through the SDK directly as of
// @ai-sdk/anthropic 4.0.11 (see buildProviderOptions), so the wrapper must NOT
// rewrite reasoning fields — it only normalizes cache_control.
describe("wrapFetchWithAnthropicCacheControl — ZDR stripping", () => {
  it("strips existing cache markers when injection is disabled", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, undefined, {
      injectCacheControl: false,
    });

    // Markers the request pipeline can serialize before the wrapper runs; the
    // wire strips them whatever upstream eligibility checks decided.
    await wrapped("https://proxy.example/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        system: [{ type: "text", text: "cached system", cache_control: { type: "ephemeral" } }],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
          },
        ],
        tools: [{ name: "bash", cache_control: { type: "ephemeral" } }],
      }),
    });

    expect(calls).toHaveLength(1);
    expect(JSON.stringify(parseSentBody(calls[0]))).not.toContain("cache_control");
  });

  it("keeps markers when injection is enabled", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch);

    await wrapped("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        system: [{ type: "text", text: "cached system", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    });

    expect(calls).toHaveLength(1);
    expect(JSON.stringify(parseSentBody(calls[0]))).toContain("cache_control");
  });
});

describe("wrapFetchWithAnthropicCacheControl — one TTL per request", () => {
  /** Every marker's ttl in wire order (tools, system, messages): Anthropic's ordering rule. */
  const markerTtls = (body: unknown): Array<string | undefined> => {
    const ttls: Array<string | undefined> = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (value == null || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "cache_control" || key === "cacheControl") {
          ttls.push((child as { ttl?: string }).ttl);
        } else {
          walk(child);
        }
      }
    };
    const { tools, system, messages } = body as Record<string, unknown>;
    walk([tools, system, messages]);
    return ttls;
  };
  // Markers of mixed TTLs, as a per-model extra or a continuous-compaction prefix can leave them.
  const mixedMessagesBody = {
    tools: [{ name: "bash", cache_control: { type: "ephemeral", ttl: "5m" } }],
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "5m" } }],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "out", cache_control: { type: "ephemeral" } }],
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }],
      },
    ],
  };
  const send = (wrapped: typeof fetch, body: unknown) =>
    wrapped("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify(body),
    });

  it("puts the TTL on every marker", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, () => "1h");

    await send(wrapped, mixedMessagesBody);

    expect(markerTtls(parseSentBody(calls[0]))).toEqual(["1h", "1h", "1h", "1h"]);
  });

  it("samples the TTL getter at each request", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    let ttl: "5m" | "1h" = "1h";
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, () => ttl);

    await send(wrapped, mixedMessagesBody);
    ttl = "5m";
    await send(wrapped, mixedMessagesBody);

    expect(markerTtls(parseSentBody(calls[0]))).toEqual(["1h", "1h", "1h", "1h"]);
    expect(markerTtls(parseSentBody(calls[1]))).toEqual(["5m", "5m", "5m", "5m"]);
  });

  it("leaves existing marker TTLs alone without a TTL", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, () => undefined);

    await send(wrapped, mixedMessagesBody);

    expect(markerTtls(parseSentBody(calls[0]))).toEqual(["5m", "5m", undefined, "1h"]);
  });

  it("sends only Anthropic's marker shape, whatever shape an upstream marker had", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "a", cache_control: { type: "persistent", ttl: "2h" } },
            { type: "text", text: "b", cache_control: { ttl: "1h", note: "kept" } },
          ],
        },
      ],
    };
    await send(
      wrapFetchWithAnthropicCacheControl(fakeFetch, () => undefined),
      body
    );
    await send(wrapFetchWithAnthropicCacheControl(fakeFetch, "1h"), body);

    const shapes = calls.map((call) =>
      (
        parseSentBody(call) as { messages: Array<{ content: Array<{ cache_control?: unknown }> }> }
      ).messages[0].content.map((block) => block.cache_control)
    );
    // Without a TTL, a TTL Anthropic accepts survives; nothing else of the upstream marker does.
    expect(shapes).toEqual([
      [{ type: "ephemeral" }, { type: "ephemeral", ttl: "1h" }],
      [
        { type: "ephemeral", ttl: "1h" },
        { type: "ephemeral", ttl: "1h" },
      ],
    ]);
  });

  it("drops the extra's top-level marker and uses its TTL when no other is set", async () => {
    // A providers.jsonc cacheControl extra reaches the body as a top-level cache_control, which
    // Anthropic counts as a fifth breakpoint beside the four explicit markers of a tool step.
    const { calls, fakeFetch } = createCapturingFetch();
    const extra = { cache_control: { type: "ephemeral", ttl: "1h" } };
    await send(
      wrapFetchWithAnthropicCacheControl(fakeFetch, () => undefined),
      {
        ...mixedMessagesBody,
        ...extra,
      }
    );
    await send(wrapFetchWithAnthropicCacheControl(fakeFetch, "5m"), {
      ...mixedMessagesBody,
      ...extra,
    });
    await send(
      wrapFetchWithAnthropicCacheControl(fakeFetch, undefined, { injectCacheControl: false }),
      { ...mixedMessagesBody, ...extra }
    );

    const [extraTtl, configuredTtl, zdr] = calls.map(parseSentBody);
    expect(calls.map((call) => "cache_control" in parseSentBody(call))).toEqual([
      false,
      false,
      false,
    ]);
    expect(markerTtls(extraTtl)).toEqual(["1h", "1h", "1h", "1h"]);
    expect(markerTtls(configuredTtl)).toEqual(["5m", "5m", "5m", "5m"]);
    expect(markerTtls(zdr)).toEqual([]);
  });
});

describe("wrapFetchWithAnthropicCacheControl — deferred tools (#5262)", () => {
  it("marks the last non-deferred tool and never leaves cache_control on a deferred one", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, "1h");

    await wrapped("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [
          { name: "bash" },
          { name: "tool_catalog_search" },
          { name: "zulip_list", defer_loading: true, cache_control: { type: "ephemeral" } },
        ],
      }),
    });

    const tools = (parseSentBody(calls[0]) as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.map((tool) => [tool.name, tool.cache_control])).toEqual([
      ["bash", undefined],
      ["tool_catalog_search", { type: "ephemeral", ttl: "1h" }],
      ["zulip_list", undefined],
    ]);
  });
});

describe("wrapFetchWithAnthropicCacheControl — reasoning fields pass through unchanged", () => {
  it("passes native xhigh effort and summarized display through on the direct body", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, null, {
      injectCacheControl: false,
    });
    const body = JSON.stringify({
      model: "claude-opus-4-7",
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "xhigh" },
    });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "POST", body });
    expect(calls.length).toBe(1);
    const sent = parseSentBody(calls[0]);
    expect(sent.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(sent.output_config).toEqual({ effort: "xhigh" });
  });

  it("does not inject display or rewrite effort for adaptive requests without them", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, null, {
      injectCacheControl: false,
    });
    const body = JSON.stringify({
      model: "claude-opus-4-6",
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "POST", body });
    const sent = parseSentBody(calls[0]);
    expect(sent.thinking).toEqual({ type: "adaptive" });
    expect(sent.output_config).toEqual({ effort: "max" });
  });

  it("passes gateway (AI SDK) body providerOptions through unchanged", async () => {
    const { calls, fakeFetch } = createCapturingFetch();
    const wrapped = wrapFetchWithAnthropicCacheControl(fakeFetch, null, {
      injectCacheControl: false,
    });
    const body = JSON.stringify({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: {
        anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort: "xhigh" },
      },
    });
    await wrapped("https://gateway.example.com/v1/language-model", {
      method: "POST",
      body,
      headers: { "ai-model-id": "anthropic/claude-opus-4-7" },
    });
    const sent = parseSentBody(calls[0]) as {
      providerOptions: { anthropic: { thinking: unknown; effort: string } };
    };
    expect(sent.providerOptions.anthropic.thinking).toEqual({
      type: "adaptive",
      display: "summarized",
    });
    expect(sent.providerOptions.anthropic.effort).toBe("xhigh");
  });
});

describe("ProviderModelFactory Coder", () => {
  unsetEnvForEachTest("OPENAI_BASE_URL", "OPENAI_API_BASE");
  const CODER_DEPLOYMENT_URL = "https://coder.example.com";

  function saveCoderConfig(config: Config, overrides: Record<string, unknown> = {}): void {
    new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
      coder: {
        deploymentUrl: CODER_DEPLOYMENT_URL,
        coderOauth: {
          type: "oauth",
          sessionId: "session_factory",
          deploymentUrl: CODER_DEPLOYMENT_URL,
          access: "at_factory",
          refresh: "rt_factory",
          expires: Date.now() + 3_600_000,
          clientId: "c",
          clientSecret: "s",
        },
        ...overrides,
      },
    } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
  }

  function stubCoderOauthService(
    access = "at_factory",
    deploymentUrl = CODER_DEPLOYMENT_URL
  ): CoderOauthService {
    return {
      getValidAuth: () =>
        Promise.resolve(
          Ok({
            type: "oauth" as const,
            sessionId: "session_factory",
            deploymentUrl,
            access,
            refresh: "rt_factory",
            expires: Date.now() + 3_600_000,
            clientId: "c",
            clientSecret: "s",
          })
        ),
    } as unknown as CoderOauthService;
  }

  it.each([
    "coder:openai/gpt-6-astra",
    "coder:prod-ai/gpt-6-astra",
    "coder:prod-ai/team-astra",
    "coder:chat-proxy/team-astra",
    "coder:chat-proxy/gpt-6-astra",
    "openrouter:openai/gpt-6-astra",
    "github-copilot:gpt-6-astra",
    "github-copilot:gpt-5.4",
    "openai:gpt-6-astra",
    "openai:gpt-6.1-sol",
    "openai:gpt-6-luna",
    "openai:team-astra",
    "responses-proxy:team-astra",
    "openrouter:openai/team-astra",
    "responses-proxy:gpt-6-astra",
  ])("pins Fast tiers and isolates live per-chat speed changes through %s", async (modelString) => {
    await withTempConfig(async (config, factory, oauth, store) => {
      saveCoderConfig(config, {
        models: [
          { id: "prod-ai/team-astra", mappedToModel: "openai:gpt-6-astra" },
          { id: "chat-proxy/team-astra", mappedToModel: "openai:gpt-6-astra" },
        ],
        additionalProviders: [
          { name: "prod-ai", type: "openai" },
          { name: "chat-proxy", type: "openai-compat" },
        ],
      });
      const providersConfig: ProvidersConfig = {
        ...store.loadProvidersConfig(),
        openai: {
          ...(modelString.startsWith("openai:") ? { apiKey: "test-key" } : {}),
          serviceTier: "priority",
          models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
        },
        openrouter: { apiKey: "test-key" },
        "github-copilot": { apiKey: COPILOT_TOKEN, baseUrl: "https://copilot.example.com/v1" },
        "responses-proxy": {
          providerType: "openai-responses",
          baseUrl: "https://proxy.example.com/v1",
          models: [{ id: "team-astra", mappedToModel: "openai:gpt-6-astra" }],
        },
      };
      store.saveProvidersConfig(providersConfig);
      await saveRoutePriority(config, ["direct"]);
      oauth.coderOauthService = stubCoderOauthService();
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        for (const { configTier, explicitTier } of [
          { configTier: "priority", explicitTier: undefined },
          { configTier: "priority", explicitTier: "default" },
          { configTier: undefined, explicitTier: undefined },
        ] as const) {
          const options: MuxProviderOptions = explicitTier
            ? { openai: { serviceTier: explicitTier } }
            : {};
          store.saveProvidersConfig({
            ...providersConfig,
            openai: { ...providersConfig.openai, serviceTier: configTier },
          });
          const result = await factory.createModelWithPinnedOptions(modelString, {
            providerOptions: options,
            thinkingLevel: "off",
          });
          if (!result.success) throw new Error(result.error.type);
          const pinned = result.data;
          // Title generation and metadata-only callers use the model without
          // rebuilding providerOptions. Its creation-time tier must still apply.
          const headless = await factory.createModel(
            modelString,
            explicitTier ? options : undefined
          );
          if (!headless.success) throw new Error(headless.error.type);
          const expectedTier = explicitTier ?? configTier;
          expect(pinned.optionsMuxProviderOptions.openai?.serviceTier).toBe(expectedTier);
          expect(options.openai?.serviceTier).toBe(explicitTier);
          const metadataSnapshot = store.loadProvidersConfig() ?? {};
          // A later preference edit must not change an already-created request.
          store.saveProvidersConfig({
            ...providersConfig,
            openai: { apiKey: "test-key", serviceTier: "flex" },
          });
          // This is the delegation used by createModelWithPinnedMetadata: the
          // supplied snapshot must win even if disk changed before model creation.
          const metadataOnly = await factory.createModel(modelString, undefined, {
            providersConfig: metadataSnapshot,
          });
          if (!metadataOnly.success) throw new Error(metadataOnly.error.type);
          const providerOptions = buildProviderOptions(
            pinned.optionsModelString,
            "off",
            undefined,
            undefined,
            pinned.optionsMuxProviderOptions,
            undefined,
            undefined,
            pinned.optionsProvidersConfig,
            pinned.optionsRouteProvider
          );
          if ("anthropic" in providerOptions)
            throw new Error("Expected OpenAI-wire provider options");
          const tierOverride: Record<string, Record<string, string>> = modelString.startsWith(
            "openrouter:"
          )
            ? { openrouter: { service_tier: "auto" } }
            : modelString.startsWith("github-copilot:")
              ? { "github-copilot": { serviceTier: "auto" } }
              : { openai: { serviceTier: "auto" } };
          for (const { expected, ...request } of [
            { model: pinned.model, providerOptions, expected: expectedTier },
            { model: headless.data, expected: expectedTier },
            { model: metadataOnly.data, expected: configTier },
            { model: headless.data, providerOptions: tierOverride, expected: "auto" as const },
            ...(modelString === "github-copilot:gpt-6-astra"
              ? [
                  {
                    model: headless.data,
                    providerOptions: { openai: { serviceTier: "flex" } },
                    expected: "flex" as const,
                  },
                ]
              : []),
          ]) {
            for (const stream of [false, true]) {
              const before = calls.length;
              if (stream) {
                await streamText({ ...request, prompt: "hello", maxRetries: 0 }).consumeStream({
                  onError: () => undefined,
                });
              } else {
                await generateText({ ...request, prompt: "hello", maxRetries: 0 }).catch(
                  () => undefined
                );
              }
              expect(calls.length).toBe(before + 1);
              const body = parseSentBody(calls[before]);
              if (modelString.startsWith("coder:") && modelString.endsWith("/team-astra")) {
                const instance =
                  modelString === "coder:prod-ai/team-astra" ? "prod-ai" : "chat-proxy";
                const endpoint = instance === "prod-ai" ? "responses" : "chat/completions";
                expect(body.model).toBe("team-astra");
                expect(calls[before].url).toBe(
                  `${CODER_DEPLOYMENT_URL}/api/v2/aibridge/${instance}/v1/${endpoint}`
                );
              }
              if (modelString === "responses-proxy:team-astra") {
                expect(body.model).toBe("team-astra");
                expect(new Headers(calls[before].init.headers).get("authorization")).toBeNull();
                expect(calls[before].url).toBe("https://proxy.example.com/v1/responses");
              }
              expect(body.service_tier).toBe(expected);
            }
          }
        }

        for (const pinnedTier of [undefined, "priority"] as const) {
          store.saveProvidersConfig({
            ...providersConfig,
            openai: { ...providersConfig.openai, serviceTier: pinnedTier },
          });
          // Models can be prepared before a chat has selected a speed. Each
          // callback must stay attached to its own holder, even when unset.
          const chatA: { serviceTier?: ServiceTier } = {};
          const chatB: { serviceTier?: ServiceTier } = {};
          const modelA = await factory.createModel(modelString, undefined, {
            getServiceTierOverride: () => chatA.serviceTier,
          });
          const modelB = await factory.resolveAndCreateModel(modelString, "off", undefined, {
            getServiceTierOverride: () => chatB.serviceTier,
          });
          if (!modelA.success) throw new Error(modelA.error.type);
          if (!modelB.success) throw new Error(modelB.error.type);

          // Preference, credentials, aliases, instance types and wire edits
          // must not be reloaded by existing chats when only A changes speed.
          store.saveProvidersConfig({
            openai: {
              apiKey: "edited-key",
              baseUrl: "https://edited.example.com/v1",
              serviceTier: "flex",
              wireFormat: "chatCompletions",
            },
          });
          const staleOptions: Record<string, Record<string, string>> = modelString.startsWith(
            "openrouter:"
          )
            ? { openrouter: { service_tier: "auto" } }
            : modelString.startsWith("github-copilot:")
              ? { "github-copilot": { serviceTier: "auto" } }
              : { openai: { serviceTier: "auto" } };
          const staleOptionsSnapshot = structuredClone(staleOptions);
          const supportsUltrafast =
            (modelString.startsWith("openai:") && !modelString.endsWith("gpt-6-luna")) ||
            modelString.startsWith("responses-proxy:") ||
            modelString.startsWith("coder:openai/") ||
            modelString.startsWith("coder:prod-ai/");
          let originalCall: CapturedFetchCall | undefined;
          for (const tier of [
            undefined,
            "default",
            "priority",
            "ultrafast",
            "default",
            undefined,
          ] as const) {
            chatA.serviceTier = tier;
            for (const stream of [false, true]) {
              for (const { expected, ...request } of [
                {
                  model: modelA.data,
                  expected:
                    tier === "ultrafast" && !supportsUltrafast ? undefined : (tier ?? pinnedTier),
                },
                {
                  model: modelA.data,
                  providerOptions: staleOptions,
                  expected:
                    tier === "ultrafast" && !supportsUltrafast
                      ? undefined
                      : (tier ?? ("auto" as const)),
                },
                { model: modelB.data.model, expected: pinnedTier },
              ]) {
                const before = calls.length;
                if (stream) {
                  await streamText({ ...request, prompt: "hello", maxRetries: 0 }).consumeStream({
                    onError: () => undefined,
                  });
                } else {
                  await generateText({ ...request, prompt: "hello", maxRetries: 0 }).catch(
                    () => undefined
                  );
                }
                expect(calls.length).toBe(before + 1);
                const call = calls[before];
                const body = parseSentBody(call);
                originalCall ??= call;
                expect(call.url).toBe(originalCall.url);
                expect(body.model).toBe(parseSentBody(originalCall).model);
                expect(new Headers(call.init.headers).get("authorization")).toBe(
                  new Headers(originalCall.init.headers).get("authorization")
                );
                expect(body.service_tier).toBe(expected);
              }
            }
          }
          expect(chatB.serviceTier).toBeUndefined();
          expect(staleOptions).toEqual(staleOptionsSnapshot);
        }
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it.each(["openai", "openai-compat", "openai-responses", "native-responses", "native-chat"])(
    "keeps concurrent tier overrides isolated for %s aliases",
    async (type) => {
      await withTempConfig(async (config, factory, oauth, store) => {
        const custom = type === "openai-responses";
        const native = type === "native-responses" || type === "native-chat";
        if (native) {
          store.saveProvidersConfig({
            openai: {
              apiKey: "custom-key",
              baseUrl: "https://native.example.com/v1",
              wireFormat: type === "native-chat" ? "chatCompletions" : "responses",
              models: [{ id: "astra-alias", mappedToModel: "openai:gpt-6-astra" }],
            },
          });
        } else if (custom) {
          store.saveProvidersConfig({
            "responses-proxy": {
              providerType: "openai-responses",
              baseUrl: "https://proxy.example.com/v1",
              apiKey: "custom-key",
              models: [{ id: "astra-alias", mappedToModel: "openai:gpt-6-astra" }],
            },
          });
        } else {
          saveCoderConfig(config, {
            additionalProviders: [{ name: "team", type }],
            models: [{ id: "team/astra-alias", mappedToModel: "openai:gpt-6-astra" }],
          });
        }
        await saveRoutePriority(config, ["direct"]);
        const requestStarted = Promise.withResolvers<void>();
        const releaseRequest = Promise.withResolvers<void>();
        let requests = 0;
        const interleaveFirstRequest = async () => {
          if (++requests === 1) {
            requestStarted.resolve();
            await releaseRequest.promise;
          }
        };
        const oauthService = stubCoderOauthService();
        const getAuth = oauthService.getValidAuth.bind(oauthService);
        oauthService.getValidAuth = async () => {
          await interleaveFirstRequest();
          return getAuth();
        };
        oauth.coderOauthService = oauthService;
        const { calls, fakeFetch } = createCapturingFetch();
        const interleavedFetch = Object.assign(async (...args: Parameters<typeof fakeFetch>) => {
          if (custom || native) await interleaveFirstRequest();
          return fakeFetch(...args);
        }, fakeFetch);
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(interleavedFetch);
        let first: Promise<unknown> | undefined;
        try {
          const created = await factory.createModel(
            native
              ? "openai:astra-alias"
              : custom
                ? "responses-proxy:astra-alias"
                : "coder:team/astra-alias"
          );
          if (!created.success) throw new Error(created.error.type);
          first = generateText({
            model: created.data,
            prompt: "first",
            providerOptions: { openai: { serviceTier: "priority" } },
            maxRetries: 0,
          }).catch(() => undefined);
          await requestStarted.promise;
          await streamText({
            model: created.data,
            prompt: "second",
            providerOptions: { openai: { serviceTier: "flex" } },
            maxRetries: 0,
          }).consumeStream({ onError: () => undefined });
          releaseRequest.resolve();
          await first;
          expect(calls.map((call) => parseSentBody(call).service_tier)).toEqual([
            "flex",
            "priority",
          ]);
          if (custom || native) {
            expect(
              calls.map((call) => new Headers(call.init.headers).get("authorization"))
            ).toEqual(["Bearer custom-key", "Bearer custom-key"]);
          }
          expect(calls.map((call) => parseSentBody(call).model)).toEqual([
            "astra-alias",
            "astra-alias",
          ]);
        } finally {
          releaseRequest.resolve();
          await first;
          fetchSpy.mockRestore();
        }
      });
    }
  );

  // The gateway's openai-compat instances speak Chat Completions, so the same
  // tool-reasoning clamp applies there. A Coder-scoped "Treat as" mapping is
  // the only capability identity such an alias has; the raw origin id is not.
  it.each([
    ["coder:chat-proxy/team-luna", true],
    ["coder:chat-proxy/gpt-6-luna", true],
    ["coder:chat-proxy/team-astra", false],
  ])(
    "clamps %s tool requests through a Coder openai-compat instance (%p)",
    async (modelString, clamped) => {
      await withTempConfig(async (config, factory, oauth) => {
        saveCoderConfig(config, {
          models: [
            { id: "chat-proxy/team-luna", mappedToModel: "openai:gpt-6-luna" },
            { id: "chat-proxy/team-astra", mappedToModel: "openai:gpt-6-astra" },
          ],
          additionalProviders: [{ name: "chat-proxy", type: "openai-compat" }],
        });
        oauth.coderOauthService = stubCoderOauthService();
        const { calls, fakeFetch } = createCapturingFetch();
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
        try {
          const result = await factory.createModel(modelString);
          if (!result.success) throw new Error(result.error.type);
          const probe = tool({
            inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
          });
          for (const tools of [{ probe }, undefined]) {
            const before = calls.length;
            await streamText({
              model: result.data,
              prompt: "hello",
              tools,
              maxRetries: 0,
            }).consumeStream({ onError: () => undefined });
            expect(calls.length).toBe(before + 1);
            expect(calls[before].url).toContain("/chat/completions");
            const body = parseSentBody(calls[before]);
            expect(Array.isArray(body.tools)).toBe(tools != null);
            expect(body.reasoning_effort).toBe(clamped && tools != null ? "none" : undefined);
          }
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  // @ai-sdk/openai's Chat Completions adapter drops the response's
  // service_tier, so usage through an openai-compat instance priced at base
  // rates even when the upstream billed Fast (#4786). Only a tier the upstream
  // reports counts: compatible upstreams may ignore the requested tier.
  it.each([
    ["priority", "priority"],
    [undefined, undefined],
  ])(
    "reports the upstream service tier %p through a Coder openai-compat instance",
    async (reportedTier, expectedTier) => {
      const tierField = reportedTier == null ? {} : { service_tier: reportedTier };
      const base = { id: "c1", created: 1, model: "team-astra", ...tierField };
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = (await req.json()) as { stream?: boolean };
          if (!body.stream) {
            return Response.json({
              ...base,
              object: "chat.completion",
              choices: [
                { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
              ],
              usage,
            });
          }
          const chunks = [
            { choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
          ].map(
            (chunk) =>
              `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...chunk })}\n\n`
          );
          return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      const deploymentUrl = server.url.origin;
      try {
        await withTempConfig(async (config, factory, oauth) => {
          saveCoderConfig(config, {
            deploymentUrl,
            coderOauth: {
              type: "oauth",
              sessionId: "session_factory",
              deploymentUrl,
              access: "at_factory",
              refresh: "rt_factory",
              expires: Date.now() + 3_600_000,
              clientId: "c",
              clientSecret: "s",
            },
            additionalProviders: [{ name: "chat-proxy", type: "openai-compat" }],
          });
          oauth.coderOauthService = stubCoderOauthService("at_factory", deploymentUrl);
          const result = await factory.createModel("coder:chat-proxy/team-astra");
          if (!result.success) throw new Error(result.error.type);
          const providerOptions = { openai: { serviceTier: "priority" as const } };

          const generated = await generateText({
            model: result.data,
            prompt: "hello",
            providerOptions,
            maxRetries: 0,
          });
          expect(generated.text).toBe("hi");
          expect(generated.providerMetadata?.openai?.serviceTier).toBe(expectedTier);

          const streamed = streamText({
            model: result.data,
            prompt: "hello",
            providerOptions,
            maxRetries: 0,
          });
          expect(await streamed.text).toBe("hi");
          expect((await streamed.providerMetadata)?.openai?.serviceTier).toBe(expectedTier);

          // Raw chunks are requested internally only; a caller that did not ask
          // for them must not receive them (streamText hides them on its own).
          const model = result.data;
          if (typeof model === "string" || model.specificationVersion !== "v4") {
            throw new Error("expected a v4 language model");
          }
          const { stream } = await model.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          });
          const partTypes: string[] = [];
          const reader = stream.getReader();
          for (let next = await reader.read(); !next.done; next = await reader.read()) {
            partTypes.push(next.value.type);
          }
          expect(partTypes).toContain("finish");
          expect(partTypes).not.toContain("raw");
        });
      } finally {
        await server.stop(true);
      }
    }
  );

  it("never sends access programs through Coder's OpenAI Responses route", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("coder:openai/gpt-6.1-sol");
        if (!result.success) throw new Error(result.error.type);
        await sendWithCyberKey(result.data, false);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toEndWith("/responses");
        expect(parseSentBody(calls[0])).not.toHaveProperty("access_programs");
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("pins Codex OAuth tiers but drops them on non-OpenAI Coder upstreams", async () => {
    await withTempConfig(async (config, factory, oauth, store) => {
      saveCoderConfig(config, { additionalProviders: [{ name: "openai", type: "anthropic" }] });
      const auth = {
        type: "oauth" as const,
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      };
      store.saveProvidersConfig({
        ...store.loadProvidersConfig(),
        openai: {
          serviceTier: "priority",
          codexOauth: auth,
          codexOauthDefaultAuth: "oauth",
          models: [{ id: "team-astra", mappedToModel: "openai:gpt-6.2-astra" }],
        },
      });
      await saveRoutePriority(config, ["direct"]);
      oauth.coderOauthService = stubCoderOauthService();
      oauth.codexOauthService = Object.create(CodexOauthService.prototype) as CodexOauthService;
      oauth.codexOauthService.getValidAuth = () => Promise.resolve(Ok(auth));
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        for (const model of [
          "openai:team-astra",
          "openai:gpt-6.2-astra",
          "coder:openai/gpt-6.2-astra",
          "coder:google/gemini-3-pro",
        ]) {
          const result = await factory.createModelWithPinnedOptions(model, {
            providerOptions: { openai: { serviceTier: "priority" } },
          });
          if (!result.success) throw new Error(result.error.type);
          const isCodex = model.startsWith("openai:");
          const configuredTier = isCodex ? "priority" : undefined;
          expect(result.data.optionsMuxProviderOptions.openai?.serviceTier).toBe(configuredTier);
          const before = calls.length;
          await generateText({ model: result.data.model, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
          expect(calls.length).toBe(before + 1);
          if (isCodex) {
            expect(calls[before].url).toBe(CODEX_ENDPOINT);
            expect(parseSentBody(calls[before]).store).toBe(false);
            expect(hasLanguageModelCleanup(result.data.model)).toBe(false);
          }
          expect(parseSentBody(calls[before]).service_tier).toBe(configuredTier);

          const chat: { serviceTier?: ServiceTier } = {};
          const live = await factory.createModel(model, undefined, {
            getServiceTierOverride: () => chat.serviceTier,
          });
          if (!live.success) throw new Error(live.error.type);
          for (const tier of ["priority", "ultrafast", "default"] as const) {
            chat.serviceTier = tier;
            for (const stream of [false, true]) {
              const liveBefore = calls.length;
              const request = { model: live.data, prompt: "hello", maxRetries: 0 };
              if (stream) {
                await streamText(request).consumeStream({ onError: () => undefined });
              } else {
                await generateText(request).catch(() => undefined);
              }
              expect(calls.length).toBe(liveBefore + 1);
              expect(calls[liveBefore].url).toBe(calls[before].url);
              expect(parseSentBody(calls[liveBefore]).model).toBe(
                parseSentBody(calls[before]).model
              );
              expect(parseSentBody(calls[liveBefore]).service_tier).toBe(
                isCodex && tier !== "default" ? tier : undefined
              );
            }
          }
        }
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("applies Fast defaults to ordinary callers and resolved fallback routes only", async () => {
    await withTempConfig(async (config, factory, oauth, store) => {
      saveCoderConfig(config, { models: [], discoveredModels: [] });
      const providersConfig: ProvidersConfig = {
        ...store.loadProvidersConfig(),
        openai: { apiKey: "test-key", serviceTier: "priority" },
        openrouter: { apiKey: "test-key" },
      };
      store.saveProvidersConfig(providersConfig);
      oauth.coderOauthService = stubCoderOauthService();
      await saveRoutePriority(config, ["openrouter", "direct"]);
      const options: MuxProviderOptions = {};
      const result = await factory.resolveAndCreateModel(
        "coder:openai/gpt-6-astra",
        "off",
        options
      );
      expectSuccessfulRouteResult(result, {
        effectiveModelString: "openrouter:openai/gpt-6-astra",
        routeProvider: "openrouter",
      });
      expect(options.openai?.serviceTier).toBe("priority");
      for (const model of [
        "openrouter:anthropic/claude-sonnet-4-5",
        "github-copilot:gemini-3-pro",
      ]) {
        const unrelated: MuxProviderOptions = { openai: { serviceTier: "priority" } };
        store.saveProvidersConfig({
          ...providersConfig,
          "github-copilot": { apiKey: COPILOT_TOKEN },
        });
        const created = await factory.createModel(model, unrelated);
        expect(created.success).toBe(true);
        expect(unrelated.openai?.serviceTier).toBeUndefined();
      }
    });
  });

  it.each([
    {
      available: true,
      excluded: false,
      fallback: "openrouter",
      wire: "chatCompletions",
      alias: true,
      pro: true,
    },
    {
      available: false,
      excluded: false,
      fallback: "openrouter",
      wire: "responses",
      alias: false,
      pro: false,
    },
    {
      available: true,
      excluded: true,
      fallback: "openrouter",
      wire: "responses",
      alias: false,
      pro: false,
    },
    {
      available: false,
      excluded: false,
      fallback: "direct",
      wire: "responses",
      alias: false,
      pro: true,
    },
    {
      available: true,
      excluded: true,
      fallback: "direct",
      wire: "responses",
      alias: false,
      pro: true,
    },
    {
      available: false,
      excluded: false,
      fallback: "direct",
      wire: "chatCompletions",
      alias: false,
      pro: false,
    },
  ] as const)("pins request options to the created Coder/fallback route: %j", async (testCase) => {
    await withTempConfig(async (config, factory, oauth) => {
      const modelId = testCase.alias ? "team-astra" : "gpt-6-astra";
      saveCoderConfig(config, {
        enabled: testCase.available,
        discoveredProviders: [{ name: "prod-openai", type: "openai" }],
        ...(testCase.excluded ? { discoveredModels: [] } : {}),
        models: testCase.alias
          ? [{ id: "prod-openai/team-astra", mappedToModel: "openai:gpt-6-astra" }]
          : [],
      });
      const store = new ProvidersConfigStore(config.rootDir);
      store.saveProvidersConfig({
        ...store.loadProvidersConfig(),
        openai: { apiKey: "test-key", wireFormat: testCase.wire },
        openrouter: { apiKey: "test-key" },
      });
      oauth.coderOauthService = stubCoderOauthService();
      await saveRoutePriority(config, [testCase.fallback]);
      const result = await factory.createModelWithPinnedOptions(`coder:prod-openai/${modelId}`, {
        thinkingLevel: "high",
        agentInitiated: true,
        providerOptions: { openai: { wireFormat: "chatCompletions" } },
      });
      expect(result.success).toBe(true);
      if (!result.success) throw new Error(result.error.type);
      expect(result.data.optionsRouteProvider).toBe(
        testCase.available && !testCase.excluded
          ? "coder"
          : testCase.fallback === "direct"
            ? "openai"
            : "openrouter"
      );
      expect(result.data.metadataModel).toBe("openai:gpt-6-astra");
      const options = buildProviderOptions(
        result.data.optionsModelString,
        "high",
        undefined,
        undefined,
        result.data.optionsMuxProviderOptions,
        undefined,
        undefined,
        result.data.optionsProvidersConfig,
        result.data.optionsRouteProvider,
        undefined,
        "pro"
      );
      // A non-passthrough fallback (OpenRouter) builds its own options namespace.
      const reasoningMode = "openai" in options ? options.openai.reasoningMode : undefined;
      expect(reasoningMode).toBe(testCase.pro ? "pro" : undefined);
    });
  });

  it("pins compatible Coder instances to Chat Completions despite a Responses override", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "compat", type: "openai-compat" }],
        models: [{ id: "compat/team-astra", mappedToModel: "openai:gpt-6-astra" }],
      });
      oauth.coderOauthService = stubCoderOauthService();
      const result = await factory.createModelWithPinnedOptions("coder:compat/team-astra", {
        providerOptions: { openai: { wireFormat: "responses" } },
      });
      if (!result.success) throw new Error(result.error.type);
      const options = buildProviderOptions(
        result.data.optionsModelString,
        "high",
        undefined,
        undefined,
        result.data.optionsMuxProviderOptions,
        undefined,
        undefined,
        result.data.optionsProvidersConfig,
        result.data.optionsRouteProvider,
        undefined,
        "pro"
      );
      if (!("openai" in options)) throw new Error("Expected OpenAI request options");
      expect(options.openai.reasoningMode).toBeUndefined();
      expect(options.openai.truncation).toBeUndefined();
    });
  });

  it.each(["openai:gpt-6-astra", "coder:prod-openai/team-astra"])(
    "does not rebuild the receipt from changed route/config state after creating %s",
    async (modelString) => {
      await withTempConfig(async (config, factory, oauth) => {
        saveCoderConfig(config, {
          discoveredProviders: [{ name: "prod-openai", type: "openai" }],
          models: [{ id: "prod-openai/team-astra", mappedToModel: "openai:gpt-6-astra" }],
        });
        const store = new ProvidersConfigStore(config.rootDir);
        store.saveProvidersConfig({
          ...store.loadProvidersConfig(),
          openai: { apiKey: "test-key" },
        });
        await saveRoutePriority(config, ["direct"]);
        oauth.coderOauthService = stubCoderOauthService();
        const resolve = factory.resolveAndCreateModel.bind(factory);
        spyOn(factory, "resolveAndCreateModel").mockImplementation(async (...args) => {
          const created = await resolve(...args);
          store.saveProvidersConfig({
            openai: { apiKey: "test-key" },
            openrouter: { apiKey: "or-test" },
            coder: {
              discoveredProviders: [{ name: "prod-openai", type: "anthropic" }],
              models: [],
            },
          });
          await saveRoutePriority(config, ["openrouter"]);
          return created;
        });
        const result = await factory.createModelWithPinnedOptions(modelString, {
          thinkingLevel: "high",
        });
        if (!result.success) throw new Error(result.error.type);
        expect(result.data.optionsRouteProvider).toBe(
          modelString.startsWith("coder:") ? "coder" : "openai"
        );
        expect(result.data.wireProviderName).toBe("openai");
        expect(result.data.metadataModel).toBe("openai:gpt-6-astra");
        const options = buildProviderOptions(
          result.data.optionsModelString,
          "high",
          undefined,
          undefined,
          result.data.optionsMuxProviderOptions,
          undefined,
          undefined,
          result.data.optionsProvidersConfig,
          result.data.optionsRouteProvider,
          undefined,
          "pro"
        );
        expect(options).toMatchObject({ openai: { reasoningMode: "pro" } });
      });
    }
  );

  it.each([
    { thinkingLevel: undefined, expected: "grok-4-1-fast" },
    { thinkingLevel: "off", expected: "grok-4-1-fast-non-reasoning" },
    { thinkingLevel: "high", expected: "grok-4-1-fast-reasoning" },
  ] as const)(
    "preserves unset-thinking variant semantics in pinned receipts: %j",
    async (testCase) => {
      await withTempConfig(async (config, factory) => {
        new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
          xai: { apiKey: "test-key" },
        });
        const created = await factory.createModelWithPinnedOptions("xai:grok-4-1-fast", {
          thinkingLevel: testCase.thinkingLevel,
        });
        if (!created.success) throw new Error(created.error.type);
        expect(created.data.effectiveModelString).toBe(`xai:${testCase.expected}`);
        expect(created.data.metadataModel).toBe(`xai:${testCase.expected}`);
      });
    }
  );

  it("creates Anthropic-origin models against the deployment's AI Bridge", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      const originalAnthropicRegistry = PROVIDER_REGISTRY.anthropic;
      let capturedBaseURL: string | undefined;

      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();

      PROVIDER_REGISTRY.anthropic = async () => {
        const module = await originalAnthropicRegistry();
        return {
          ...module,
          createAnthropic: (options) => {
            capturedBaseURL = options?.baseURL;
            return module.createAnthropic(options);
          },
        };
      };

      try {
        const result = await factory.createModel("coder:anthropic/claude-sonnet-4-5");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        expect(capturedBaseURL).toBe(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/anthropic/v1`);
        expect((result.data as { modelId?: unknown }).modelId).toBe("claude-sonnet-4-5");
        expect((result.data as { provider?: unknown }).provider).toBe("anthropic.messages");
      } finally {
        PROVIDER_REGISTRY.anthropic = originalAnthropicRegistry;
      }
    });
  });

  it("creates OpenAI-origin models via the bridge's Responses endpoint", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      let capturedBaseURL: string | undefined;

      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            capturedBaseURL = options?.baseURL;
            return module.createOpenAI(options);
          },
        };
      };

      try {
        const result = await factory.createModel("coder:openai/gpt-5.2");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        expect(capturedBaseURL).toBe(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/openai/v1`);
        expect((result.data as { modelId?: unknown }).modelId).toBe("gpt-5.2");
        expect((result.data as { provider?: unknown }).provider).toBe("openai.responses");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("sends native OpenAI models mapped to Bedrock through Mantle Responses", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "aws-west", type: "bedrock" }],
        canonicalRoutes: { openai: "aws-west" },
        discoveredModels: ["aws-west/openai.gpt-6-luna"],
      });
      await saveRoutePriority(config, ["coder"]);
      oauth.coderOauthService = stubCoderOauthService();
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const pinned = await factory.createModelWithPinnedOptions("openai:gpt-6-luna", {
          thinkingLevel: "high",
        });
        if (!pinned.success) throw new Error(pinned.error.type);
        const { data } = pinned;
        expect(data.metadataModel).toBe("openai:gpt-6-luna");
        await generateText({
          model: data.model,
          prompt: "hello",
          maxRetries: 0,
          providerOptions: buildProviderOptions(
            data.optionsModelString,
            "high",
            undefined,
            undefined,
            data.optionsMuxProviderOptions,
            undefined,
            undefined,
            data.optionsProvidersConfig,
            data.optionsRouteProvider
          ) as SharedV4ProviderOptions,
        }).catch(() => undefined);
        expect(calls[0]?.url).toBe(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/aws-west/v1/responses`);
        expect(parseSentBody(calls[0])).toMatchObject({
          model: "openai.gpt-6-luna",
          reasoning: { effort: "high", summary: "auto" },
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("routes canonical models to the canonicalRoutes-mapped instance with native identity", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [
          { name: "anthropic", type: "anthropic" },
          { name: "claude-aws-us-east-2", type: "anthropic" },
          { name: "agents-google", type: "google" },
        ],
        canonicalRoutes: { anthropic: "claude-aws-us-east-2", google: "agents-google" },
      });
      await saveRoutePriority(config, ["coder"]);
      oauth.coderOauthService = stubCoderOauthService();
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      const sendAndGetUrl = async (model: LanguageModel): Promise<string | undefined> => {
        await generateText({ model, prompt: "hello", maxRetries: 0 }).catch(() => undefined);
        return calls.at(-1)?.url;
      };
      try {
        const routed = await factory.resolveAndCreateModel("anthropic:claude-opus-5-5", "off");
        if (!routed.success) throw new Error(routed.error.type);
        expect(routed.data.effectiveModelString).toBe("coder:claude-aws-us-east-2/claude-opus-5-5");
        expect(routed.data.canonicalModelString).toBe("anthropic:claude-opus-5-5");
        expect(routed.data.wireProviderName).toBe("anthropic");
        expect(factory.resolveEffectiveModelString("anthropic:claude-opus-5-5")).toBe(
          "coder:claude-aws-us-east-2/claude-opus-5-5"
        );
        expect(await sendAndGetUrl(routed.data.model)).toBe(
          `${CODER_DEPLOYMENT_URL}/api/v2/aibridge/claude-aws-us-east-2/v1/messages`
        );

        // An explicit selection keeps addressing the instance literally named in it.
        const explicit = await factory.resolveAndCreateModel(
          "coder:anthropic/claude-opus-5-5",
          "off"
        );
        if (!explicit.success) throw new Error(explicit.error.type);
        expect(explicit.data.effectiveModelString).toBe("coder:anthropic/claude-opus-5-5");
        expect(factory.resolveEffectiveModelString("coder:anthropic/claude-opus-5-5")).toBe(
          "coder:anthropic/claude-opus-5-5"
        );
        expect(await sendAndGetUrl(explicit.data.model)).toBe(
          `${CODER_DEPLOYMENT_URL}/api/v2/aibridge/anthropic/v1/messages`
        );

        const gemini = await factory.resolveAndCreateModel("google:gemini-3.8-flash", "off");
        if (!gemini.success) throw new Error(gemini.error.type);
        expect(gemini.data.effectiveModelString).toBe("coder:agents-google/gemini-3.8-flash");
        expect(gemini.data.canonicalModelString).toBe("google:gemini-3.8-flash");
        expect(await sendAndGetUrl(gemini.data.model)).toBe(
          `${CODER_DEPLOYMENT_URL}/api/v2/aibridge/agents-google/v1/chat/completions`
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("samples live per-chat speed between SDK tool steps without changing an active request", async () => {
    await withTempConfig(async (config, factory, oauth, store) => {
      saveCoderConfig(config, {
        additionalProviders: [{ name: "chat-proxy", type: "openai-compat" }],
        models: [{ id: "chat-proxy/team-astra", mappedToModel: "openai:gpt-6-astra" }],
      });
      store.saveProvidersConfig({
        ...store.loadProvidersConfig(),
        openai: { serviceTier: "priority" },
      });
      await saveRoutePriority(config, ["direct"]);
      oauth.coderOauthService = stubCoderOauthService();
      const chat: { serviceTier: ServiceTier } = { serviceTier: "default" };
      const requestStarted = Promise.withResolvers<void>();
      const releaseFirstRequest = Promise.withResolvers<void>();
      const sse = (chunks: unknown[]) =>
        new Response(
          `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
          {
            headers: { "content-type": "text/event-stream" },
          }
        );
      const responses = [
        sse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_echo",
                      type: "function",
                      function: { name: "echo", arguments: '{"text":"hello"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ]),
        sse([{ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }]),
      ];
      const { calls, fakeFetch: capture } = createCapturingFetch();
      const fakeFetch = Object.assign(async (...args: Parameters<typeof capture>) => {
        await capture(...args);
        const response = responses.shift();
        if (!response) throw new Error("Unexpected extra model request");
        if (calls.length === 1) {
          requestStarted.resolve();
          await releaseFirstRequest.promise;
        }
        return response;
      }, capture);
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const model = await factory.resolveAndCreateModel(
          "coder:chat-proxy/team-astra",
          "off",
          undefined,
          {
            getServiceTierOverride: () => chat.serviceTier,
          }
        );
        if (!model.success) throw new Error(model.error.type);
        const echoed: string[] = [];
        const result = streamText({
          model: model.data.model,
          prompt: "echo hello",
          providerOptions: { openai: { serviceTier: "flex" } },
          maxRetries: 0,
          tools: {
            echo: tool({
              inputSchema: z.object({ text: z.string() }),
              execute: ({ text }) => {
                echoed.push(text);
                return Promise.resolve(text);
              },
            }),
          },
          stopWhen: stepCountIs(2),
        });
        const text = result.text;
        await requestStarted.promise;
        const firstBody = calls[0].init.body;
        // The selector changes while the first request is still awaiting its
        // response. Only the next SDK step may observe the new chat value.
        chat.serviceTier = "priority";
        store.saveProvidersConfig({ openai: { serviceTier: "auto" } });
        releaseFirstRequest.resolve();

        expect(await text).toBe("done");
        expect(echoed).toEqual(["hello"]);
        expect(calls).toHaveLength(2);
        expect(calls[0].init.body).toBe(firstBody);
        expect(calls.map((call) => parseSentBody(call).service_tier)).toEqual([
          "default",
          "priority",
        ]);
        for (const call of calls) {
          expect(call.url).toBe(
            `${CODER_DEPLOYMENT_URL}/api/v2/aibridge/chat-proxy/v1/chat/completions`
          );
          expect(parseSentBody(call).model).toBe("team-astra");
        }
        const second = parseSentBody(calls[1]) as { messages: Array<Record<string, unknown>> };
        expect(
          second.messages
            .filter((message) => message.role === "tool")
            .map((message) => message.tool_call_id)
        ).toEqual(["call_echo"]);
      } finally {
        releaseFirstRequest.resolve();
        fetchSpy.mockRestore();
      }
    });
  });

  it("runs Gemini tool calls streamed without an index through a Coder chat instance", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "agents-google", type: "google" }],
        canonicalRoutes: { google: "agents-google" },
      });
      await saveRoutePriority(config, ["coder"]);
      oauth.coderOauthService = stubCoderOauthService();
      const sse = (chunks: unknown[]) => {
        const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
        // Split the first tool_calls line across network reads.
        const cut = body.indexOf('"tool_calls"') + '"tool'.length;
        const parts = cut < '"tool'.length ? [body] : [body.slice(0, cut), body.slice(cut)];
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const part of parts) controller.enqueue(encoder.encode(part));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      };
      // Gemini's OpenAI-compatible shape: each call whole in its own chunk, no index.
      const toolCallChunk = (id: string, text: string) => ({
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  id,
                  type: "function",
                  function: { name: "echo", arguments: JSON.stringify({ text }) },
                },
              ],
            },
          },
        ],
      });
      const responses = [
        sse([
          toolCallChunk("call_a", "a"),
          toolCallChunk("call_b", "b"),
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]),
        sse([{ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }]),
      ];
      const requestBodies: Array<{ messages?: Array<Record<string, unknown>> }> = [];
      const fakeFetch = Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
        requestBodies.push(JSON.parse(init?.body as string) as (typeof requestBodies)[number]);
        const response = responses.shift();
        return response ? Promise.resolve(response) : Promise.reject(new Error("unexpected"));
      }, fetch) as typeof fetch;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const routed = await factory.resolveAndCreateModel("google:gemini-3.8-flash", "off");
        if (!routed.success) throw new Error(routed.error.type);
        const echoed: string[] = [];
        const result = streamText({
          model: routed.data.model,
          prompt: "echo a and b",
          tools: {
            echo: tool({
              inputSchema: jsonSchema<{ text: string }>({
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              }),
              execute: ({ text }) => {
                echoed.push(text);
                return Promise.resolve(text);
              },
            }),
          },
          stopWhen: stepCountIs(2),
        });

        expect(await result.text).toBe("done");
        expect(echoed).toEqual(["a", "b"]);
        expect(
          requestBodies[1]?.messages
            ?.filter((message) => message.role === "tool")
            .map((message) => message.tool_call_id)
        ).toEqual(["call_a", "call_b"]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("streams Gemini thoughts as reasoning through a google-typed Coder instance", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "agents-google", type: "google" }],
        canonicalRoutes: { google: "agents-google" },
      });
      await saveRoutePriority(config, ["coder"]);
      oauth.coderOauthService = stubCoderOauthService();
      // Gemini's OpenAI-compatible stream: thoughts inline in content, wrapped in
      // <thought>...</thought> and marked with extra_content.google.thought.
      const sse = (chunks: unknown[]) => {
        const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
        const cut = body.indexOf("<thought>") + "<tho".length;
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(body.slice(0, cut)));
              controller.enqueue(encoder.encode(body.slice(cut)));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      };
      const thought = (content: string) => ({
        choices: [{ index: 0, delta: { content, extra_content: { google: { thought: true } } } }],
      });
      const responses = [
        sse([
          thought("<thought>Plan"),
          thought(" the call"),
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      id: "call_a",
                      type: "function",
                      function: { name: "echo", arguments: JSON.stringify({ text: "a" }) },
                      extra_content: { google: { thought_signature: "sig-a" } },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ]),
        sse([
          thought("<thought>Check"),
          { choices: [{ index: 0, delta: { content: "</thought>done" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]),
      ];
      const requestBodies: Array<Record<string, unknown>> = [];
      const fakeFetch = Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
        requestBodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        const response = responses.shift();
        return response ? Promise.resolve(response) : Promise.reject(new Error("unexpected"));
      }, fetch) as typeof fetch;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const pinned = await factory.createModelWithPinnedOptions("google:gemini-4-carbon", {
          thinkingLevel: "high",
        });
        if (!pinned.success) throw new Error(pinned.error.type);
        const result = streamText({
          model: pinned.data.model,
          prompt: "echo a",
          providerOptions: buildProviderOptions(
            pinned.data.optionsModelString,
            "high",
            undefined,
            undefined,
            pinned.data.optionsMuxProviderOptions,
            undefined,
            undefined,
            pinned.data.optionsProvidersConfig,
            pinned.data.optionsRouteProvider
          ) as SharedV4ProviderOptions,
          tools: {
            echo: tool({
              inputSchema: jsonSchema<{ text: string }>({
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              }),
              execute: ({ text }) => Promise.resolve(text),
            }),
          },
          stopWhen: stepCountIs(2),
        });

        expect(await result.text).toBe("done");
        expect((await result.steps).map((step) => step.reasoningText)).toEqual([
          "Plan the call",
          "Check",
        ]);
        for (const body of requestBodies) {
          expect(body).not.toHaveProperty("reasoning_effort");
          // OpenAI-style streams carry token usage only when the request asks for it.
          expect(body.stream_options).toEqual({ include_usage: true });
          expect(body.extra_body).toEqual({
            google: { thinking_config: { include_thoughts: true, thinking_level: "high" } },
          });
        }
        const replayed = (requestBodies[1]?.messages as Array<Record<string, unknown>>).find(
          (message) => message.role === "assistant"
        );
        expect(replayed).not.toHaveProperty("reasoning_content");
        expect(replayed?.tool_calls).toMatchObject([
          { id: "call_a", extra_content: { google: { thought_signature: "sig-a" } } },
        ]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("does not route a canonical model through Coder when its mapped instance is unknown", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "anthropic", type: "anthropic" }],
        canonicalRoutes: { anthropic: "deleted-instance" },
      });
      await saveRoutePriority(config, ["coder", "direct"]);
      oauth.coderOauthService = stubCoderOauthService();

      expect(factory.resolveEffectiveModelString("anthropic:claude-opus-5-5")).toBe(
        "anthropic:claude-opus-5-5"
      );
    });
  });

  it("sends the chat's Fast pick to every instance that speaks the Anthropic wire", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // The instance's upstream decides whether Fast mode works (a bedrock-typed one may reject
      // it); Xum sends it wherever the request is Anthropic-shaped and lets the upstream answer.
      saveCoderConfig(config, {
        discoveredProviders: [
          { name: "claude-direct", type: "anthropic" },
          { name: "claude-aws", type: "bedrock" },
          { name: "compat", type: "openai-compat" },
        ],
      });
      oauth.coderOauthService = stubCoderOauthService();
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        for (const instance of ["claude-direct", "claude-aws", "compat"]) {
          const result = await factory.createModel(`coder:${instance}/claude-opus-5-5`, {
            openai: { serviceTier: "priority" },
          });
          if (!result.success) throw new Error(result.error.type);
          await generateText({ model: result.data, prompt: "hello", maxRetries: 0 }).catch(
            () => undefined
          );
        }
        expect(calls.map((call) => parseSentBody(call).speed)).toEqual(["fast", "fast", undefined]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  it("routes custom-named provider instances using the discovered type", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      const originalOpenAIRegistry = PROVIDER_REGISTRY.openai;
      let capturedBaseURL: string | undefined;

      // A deployment with a custom-named OpenAI provider instance: the model
      // prefix is the instance name (gateway route segment), not a type.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "prod-openai", type: "openai" }],
      });
      oauth.coderOauthService = stubCoderOauthService();

      PROVIDER_REGISTRY.openai = async () => {
        const module = await originalOpenAIRegistry();
        return {
          ...module,
          createOpenAI: (options) => {
            capturedBaseURL = options?.baseURL;
            return module.createOpenAI(options);
          },
        };
      };

      try {
        const result = await factory.createModel("coder:prod-openai/gpt-5.2");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }

        expect(capturedBaseURL).toBe(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/prod-openai/v1`);
        expect((result.data as { modelId?: unknown }).modelId).toBe("gpt-5.2");
        expect((result.data as { provider?: unknown }).provider).toBe("openai.responses");
      } finally {
        PROVIDER_REGISTRY.openai = originalOpenAIRegistry;
      }
    });
  });

  it("speaks chat completions to OpenAI-compatible provider types and honors additionalProviders", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // additionalProviders is the user-managed escape hatch for deployments
      // where the member cannot list providers; openai-compat upstreams only
      // guarantee /chat/completions, not the Responses API.
      saveCoderConfig(config, {
        additionalProviders: [{ name: "llm-proxy", type: "openai-compat" }],
      });
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.createModel("coder:llm-proxy/llama-3.3-70b");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect((result.data as { modelId?: unknown }).modelId).toBe("llama-3.3-70b");
      expect((result.data as { provider?: unknown }).provider).toBe("openai.chat");
    });
  });

  it("speaks the Anthropic wire protocol to bedrock-type provider instances", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // The gateway serves Bedrock through its Anthropic client (/v1/messages).
      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.createModel("coder:bedrock/claude-sonnet-4-5");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect((result.data as { provider?: unknown }).provider).toBe("anthropic.messages");
    });
  });

  it.each([
    { modelId: "openai.gpt-5.6-sol", provider: "openai.responses" },
    { modelId: "global.openai.gpt-6-astra", provider: "openai.responses" },
    { modelId: "anthropic.claude-sonnet-5", provider: "anthropic.messages" },
  ])(
    "selects the wire per model on bedrock-type instances: $modelId",
    async ({ modelId, provider }) => {
      await withTempConfig(async (config, factory, oauth) => {
        // Bedrock Mantle serves OpenAI-namespaced models over /v1/responses and
        // rejects Anthropic-format requests for them; Anthropic models keep
        // /v1/messages on the same instance.
        saveCoderConfig(config, {
          additionalProviders: [{ name: "bedrock-mantle-us-east-1", type: "bedrock" }],
        });
        oauth.coderOauthService = stubCoderOauthService();

        const result = await factory.createModel(`coder:bedrock-mantle-us-east-1/${modelId}`);
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }
        expect((result.data as { modelId?: unknown }).modelId).toBe(modelId);
        expect((result.data as { provider?: unknown }).provider).toBe(provider);
      });
    }
  );

  it("keeps instances named after other direct providers routed through Coder", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // A default-named google instance: canonicalization must NOT rewrite
      // coder:google/x to google:x (which would route to the direct Google
      // provider, bypassing the gateway the user selected — or fail without
      // direct Google credentials). The string stays gateway-scoped and the
      // instance type (google → OpenAI-compatible wire) picks the SDK.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "google", type: "google" }],
        models: ["google/gemini-3-pro"],
        discoveredModels: ["google/gemini-3-pro"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        // Direct Google credentials exist: they must NOT capture the request.
        google: { apiKey: "g-key" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:google/gemini-3-pro", "off");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.data.effectiveModelString).toBe("coder:google/gemini-3-pro");
      expect(result.data.canonicalModelString).toBe("coder:google/gemini-3-pro");
      expect(result.data.routeProvider).toBe("coder");
      expect((result.data.model as { provider?: unknown }).provider).toBe("coderGoogle.chat");
      // Message preparation and options namespaces key on the wire the
      // request speaks (google → OpenAI-compatible), not the "coder" prefix.
      expect(result.data.wireProviderName).toBe("openai");
    });
  });

  it("reports the wire provider from instance metadata, not the instance name", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // {name: "openai", type: "anthropic"}: the request speaks Anthropic on
      // the wire, so message preparation (reasoning transforms, PDF-filename
      // sanitization) must key on anthropic even though the name says openai.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "openai", type: "anthropic" }],
        models: ["openai/claude-opus-4-5"],
        discoveredModels: ["openai/claude-opus-4-5"],
      });
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:openai/claude-opus-4-5", "off");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      // Name-based canonicalization still applies (the explicit-gateway
      // restore keeps routing on the gateway), but the WIRE comes from the
      // instance metadata, and the SDK selection matches it.
      expect(result.data.canonicalProviderName).toBe("openai");
      expect(result.data.effectiveModelString).toBe("coder:openai/claude-opus-4-5");
      expect(result.data.wireProviderName).toBe("anthropic");
      expect((result.data.model as { provider?: unknown }).provider).toBe("anthropic.messages");
    });
  });

  it("merges backend disableBetaFeatures for custom-named Anthropic-wire instances", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // The wire (instance type), not the route name, classifies the request
      // as Anthropic: without wire-based classification the authoritative
      // providers.anthropic.disableBetaFeatures never merges and cache_control
      // is injected despite the user disabling beta features.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "prod-anthropic", type: "anthropic" }],
        models: ["prod-anthropic/claude-opus-4-5"],
        discoveredModels: ["prod-anthropic/claude-opus-4-5"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        anthropic: { disableBetaFeatures: true },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel("coder:prod-anthropic/claude-opus-4-5", muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.anthropic?.disableBetaFeatures).toBe(true);
    });
  });

  it("does not merge Anthropic beta config for cross-typed anthropic-named instances", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // {name: "anthropic", type: "openai-compat"}: the model ID starts with
      // "anthropic/" but the wire is NOT Anthropic — name-based classification
      // would wrongly merge Anthropic-only config into the request options.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "anthropic", type: "openai-compat" }],
        models: ["anthropic/gpt-5"],
        discoveredModels: ["anthropic/gpt-5"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        anthropic: { disableBetaFeatures: true },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel("coder:anthropic/gpt-5", muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.anthropic).toBeUndefined();
    });
  });

  it("merges the OpenAI ZDR store setting for custom-named openai-typed instances", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Type "openai" = the real OpenAI Responses upstream, where the ZDR
      // store flag applies. Name-based classification (modelId startsWith
      // "openai/") misses custom names entirely.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "prod-openai", type: "openai" }],
        models: ["prod-openai/gpt-5.2"],
        discoveredModels: ["prod-openai/gpt-5.2"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        openai: { store: false },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel("coder:prod-openai/gpt-5.2", muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.openai?.store).toBe(false);
    });
  });

  it("does not merge the OpenAI store setting for cross-typed openai-named instances", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // {name: "openai", type: "openai-compat"}: the model ID starts with
      // "openai/" but the upstream is NOT the real OpenAI — the ZDR store
      // flag must not leak onto arbitrary compat upstreams.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "openai", type: "openai-compat" }],
        models: ["openai/gpt-5"],
        discoveredModels: ["openai/gpt-5"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        openai: { store: false },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const muxOptions: MuxProviderOptions = {};
      const result = await factory.createModel("coder:openai/gpt-5", muxOptions);
      expect(result.success).toBe(true);
      expect(muxOptions.openai).toBeUndefined();
    });
  });

  it("falls back to the type-derived provider when the catalog excludes the model", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Cross-typed instance {name: "openai", type: "anthropic"} whose
      // catalog does NOT contain the requested model: the explicit coder
      // route cannot be restored, and the fallback identity comes from the
      // instance TYPE (anthropic) — not from the provider its name
      // resembles. The wire follows the effective route.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "openai", type: "anthropic" }],
        models: ["openai/claude-opus-4-5"],
        discoveredModels: ["openai/claude-opus-4-5"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        // Both direct providers configured: the NAME-alike (openai) must
        // not capture the request; the TYPE-derived provider wins.
        openai: { apiKey: "sk-openai" },
        anthropic: { apiKey: "sk-anthropic" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:openai/claude-sonnet-4-5", "off");
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.data.effectiveModelString).toBe("anthropic:claude-sonnet-4-5");
      expect(result.data.routeProvider).toBe("anthropic");
      expect(result.data.wireProviderName).toBe("anthropic");
      // Fallback-away requests still report the selected instance so callers
      // can pin its type into the request's providers-config snapshot.
      expect(result.data.coderSelectedInstance).toEqual({ name: "openai", type: "anthropic" });
    });
  });

  it("creates the SDK model from the same config snapshot as the wire report", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Another Xum process rewrites providers.jsonc between route/wire
      // resolution and model creation (an authoritative refresh changing the
      // instance's type). The created SDK model must follow the SAME
      // snapshot as the returned coderWire — a fresh reload inside
      // createModel would produce an OpenAI-chat model while the caller
      // assembles Anthropic tools/options from the reported wire.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "prod", type: "anthropic" }],
        models: ["prod/claude-opus-4-5"],
        discoveredModels: ["prod/claude-opus-4-5"],
      });
      oauth.coderOauthService = stubCoderOauthService();

      const realLoad = ProvidersConfigStore.prototype.loadProvidersConfig.bind(
        new ProvidersConfigStore(config.rootDir)
      );
      let loads = 0;
      const loadSpy = spyOn(
        ProvidersConfigStore.prototype,
        "loadProvidersConfig"
      ).mockImplementation(() => {
        loads++;
        // realLoad parses a fresh object per call, so mutating it here never
        // leaks into other reads.
        const current = realLoad();
        if (loads > 1 && current?.coder) {
          // Every read after resolveAndCreateModel's snapshot sees the
          // concurrently rewritten type.
          current.coder.discoveredProviders = [{ name: "prod", type: "openai-compat" }];
        }
        return current;
      });
      try {
        const result = await factory.resolveAndCreateModel("coder:prod/claude-opus-4-5", "off");
        expect(result.success).toBe(true);
        if (!result.success) {
          return;
        }
        expect(loads).toBeGreaterThan(1);
        expect(result.data.wireProviderName).toBe("anthropic");
        expect(result.data.coderWire?.providerType).toBe("anthropic");
        // The SDK model matches the reported wire, not the rewritten config.
        expect((result.data.model as { provider?: unknown }).provider).toBe("anthropic.messages");
      } finally {
        loadSpy.mockRestore();
      }
    });
  });

  it("canonicalizes gateway-scoped type-derived fallback seeds for the wire identity", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // A bedrock-typed instance whose catalog excludes the requested model
      // seeds its fallback from the instance type: bedrock:anthropic.<model>.
      // The seed is itself gateway-scoped — the wire identity must be its
      // CANONICAL origin (anthropic), matching what a direct selection of
      // that Bedrock string prepares with; reporting "bedrock" would skip
      // Anthropic reasoning/PDF transforms for Anthropic-shaped bytes.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "bedrock", type: "bedrock" }],
        models: ["bedrock/anthropic.claude-opus-4-5"],
        discoveredModels: ["bedrock/anthropic.claude-opus-4-5"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        bedrock: { region: "us-east-1" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel(
        "coder:bedrock/anthropic.claude-sonnet-4-5",
        "off"
      );
      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }
      expect(result.data.effectiveModelString).toBe("bedrock:anthropic.claude-sonnet-4-5");
      expect(result.data.routeProvider).toBe("bedrock");
      expect(result.data.wireProviderName).toBe("anthropic");
    });
  });

  it("rejects catalog-excluded models on instances without a canonical fallback", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // openai-compat fronts an arbitrary upstream, so a catalog-excluded
      // model has NO distinct canonical identity to fall back to. Feeding the
      // rejected coder: string back into routing would resolve the last-resort
      // direct Coder route and bypass the catalog decision entirely.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "llm-proxy", type: "openai-compat" }],
        models: ["llm-proxy/allowed-model"],
        discoveredModels: ["llm-proxy/allowed-model"],
      });
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:llm-proxy/excluded-model", "off");
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toEqual({
        type: "model_not_available",
        provider: "coder",
        modelId: "llm-proxy/excluded-model",
      });
    });
  });

  it("rejects catalog-excluded models on canonical-named instances without a canonical fallback", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // {name: "anthropic", type: "openai-compat"}: metadata resolution is
      // null (arbitrary upstream), so the fallback must not adopt the
      // name-derived anthropic:<model> identity — the rejection applies
      // exactly like the equivalent custom-named openai-compat instance.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "anthropic", type: "openai-compat" }],
        models: ["anthropic/allowed-model"],
        discoveredModels: ["anthropic/allowed-model"],
      });
      // Direct Anthropic credentials exist: a name-derived fallback would
      // silently send the rejected gateway selection to direct Anthropic.
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:anthropic/excluded-model", "off");
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error).toEqual({
        type: "model_not_available",
        provider: "coder",
        modelId: "anthropic/excluded-model",
      });
    });
  });

  it("rejects disconnected unmappable canonical-named instances instead of name-canonicalizing", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Coder disconnected (no coderOauth) + {name: "anthropic",
      // type: "openai-compat"} + direct Anthropic credentials: the seed has
      // no canonical fallback identity, so the request must fail on the
      // coder route's own credentials — not name-canonicalize to direct
      // Anthropic.
      saveCoderConfig(config, {
        coderOauth: undefined,
        discoveredProviders: [{ name: "anthropic", type: "openai-compat" }],
        models: ["anthropic/some-model"],
        discoveredModels: ["anthropic/some-model"],
      });
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...new ProvidersConfigStore(config.rootDir).loadProvidersConfig(),
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.resolveAndCreateModel("coder:anthropic/some-model", "off");
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error.type).toBe("api_key_not_found");
    });
  });

  it("rejects unknown provider names with an actionable error", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.createModel("coder:mystery-provider/some-model");
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error.type).toBe("invalid_model_string");
      if (result.error.type === "invalid_model_string") {
        expect(result.error.message).toContain("additionalProviders");
      }
    });
  });

  it("rejects copilot-type provider instances as unsupported", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Copilot gateway routes need request-time tokens only an official
      // Copilot client can mint; Xum's Coder OAuth token is not enough.
      saveCoderConfig(config, {
        discoveredProviders: [{ name: "copilot", type: "copilot" }],
      });
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.createModel("coder:copilot/gpt-5.2");
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error.type).toBe("invalid_model_string");
      if (result.error.type === "invalid_model_string") {
        expect(result.error.message).toContain("not supported");
      }
    });
  });

  it("injects a fresh Bearer token per request and strips the placeholder x-api-key", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      const originalAnthropicRegistry = PROVIDER_REGISTRY.anthropic;
      const originalFetch = globalThis.fetch;
      let capturedFetch: typeof fetch | undefined;
      let forwardedHeaders: Headers | undefined;

      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService("at_fresh");

      PROVIDER_REGISTRY.anthropic = async () => {
        const module = await originalAnthropicRegistry();
        return {
          ...module,
          createAnthropic: (options) => {
            capturedFetch = options?.fetch;
            return module.createAnthropic(options);
          },
        };
      };

      globalThis.fetch = Object.assign(
        (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          forwardedHeaders = new Headers(init?.headers);
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
        { preconnect: () => undefined }
      ) as typeof fetch;

      try {
        const result = await factory.createModel("coder:anthropic/claude-sonnet-4-5");
        expect(result.success).toBe(true);
        expect(capturedFetch).toBeDefined();

        await capturedFetch!(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/anthropic/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "coder", "content-type": "application/json" },
          body: JSON.stringify({ messages: [] }),
        });

        expect(forwardedHeaders).toBeDefined();
        expect(forwardedHeaders!.get("authorization")).toBe("Bearer at_fresh");
        expect(forwardedHeaders!.get("x-api-key")).toBeNull();
      } finally {
        globalThis.fetch = originalFetch;
        PROVIDER_REGISTRY.anthropic = originalAnthropicRegistry;
      }
    });
  });

  it("only routes models from the discovered bridge catalog through Coder", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Coder is logged in and preferred over direct, but its discovered
      // catalog only contains one anthropic model. The AI Bridge cannot serve
      // models outside its catalog, so any other model must fall back to the
      // configured direct provider instead of being rewritten to coder:.
      saveCoderConfig(config, {
        models: ["anthropic/claude-sonnet-4-5"],
        discoveredModels: ["anthropic/claude-sonnet-4-5"],
      });
      const providersConfig = new ProvidersConfigStore(config.rootDir).loadProvidersConfig() ?? {};
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...providersConfig,
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      await saveRoutePriority(config, ["coder", "direct"]);

      // In the catalog: routed through Coder.
      expect(
        factory.resolveGatewayModelString(
          "anthropic:claude-sonnet-4-5",
          "anthropic:claude-sonnet-4-5"
        )
      ).toBe("coder:anthropic/claude-sonnet-4-5");

      // Absent from the catalog: falls back to the direct provider.
      expect(
        factory.resolveGatewayModelString("anthropic:claude-opus-4-1", "anthropic:claude-opus-4-1")
      ).toBe("anthropic:claude-opus-4-1");
    });
  });

  it("keeps routing through Coder while the catalog is unknown", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // No models key: the catalog is unknown (discovery pending or failed
      // transiently after login). Routing stays permissive — blocking would
      // strand Coder routing until the next login even after the bridge
      // recovers.
      saveCoderConfig(config);
      const providersConfig = new ProvidersConfigStore(config.rootDir).loadProvidersConfig() ?? {};
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...providersConfig,
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      await saveRoutePriority(config, ["coder", "direct"]);

      expect(
        factory.resolveGatewayModelString(
          "anthropic:claude-sonnet-4-5",
          "anthropic:claude-sonnet-4-5"
        )
      ).toBe("coder:anthropic/claude-sonnet-4-5");
    });
  });

  it("does not restore an explicit coder: prefix for models absent from the catalog", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // The user explicitly selected coder:anthropic/claude-opus-4-1, but the
      // discovered catalog does not contain it. The explicit-gateway restore
      // must apply the same catalog gate as resolveRoute — otherwise the
      // unsupported model is sent to AI Bridge (and fails there) instead of
      // using the configured direct fallback.
      saveCoderConfig(config, {
        // claude-3-7 is a manually added entry (present in models but not in
        // the discovered catalog): explicit coder: selections must honor it.
        models: ["anthropic/claude-sonnet-4-5", "anthropic/claude-3-7"],
        discoveredModels: ["anthropic/claude-sonnet-4-5"],
      });
      const providersConfig = new ProvidersConfigStore(config.rootDir).loadProvidersConfig() ?? {};
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...providersConfig,
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      await saveRoutePriority(config, ["direct"]);

      // In the catalog: the explicit prefix is honored.
      expect(
        factory.resolveGatewayModelString(
          "coder:anthropic/claude-sonnet-4-5",
          "anthropic:claude-sonnet-4-5",
          "coder"
        )
      ).toBe("coder:anthropic/claude-sonnet-4-5");

      // Manually added entry: also honored.
      expect(
        factory.resolveGatewayModelString(
          "coder:anthropic/claude-3-7",
          "anthropic:claude-3-7",
          "coder"
        )
      ).toBe("coder:anthropic/claude-3-7");

      // Absent from the catalog: falls back to the configured direct route.
      expect(
        factory.resolveGatewayModelString(
          "coder:anthropic/claude-opus-4-1",
          "anthropic:claude-opus-4-1",
          "coder"
        )
      ).toBe("anthropic:claude-opus-4-1");
    });
  });

  it("routes nothing through Coder when the discovered catalog is empty", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Discovery always overwrites the catalog — empty means the bridge
      // exposed no models (e.g. AI Bridge not entitled). Auto-routing must
      // skip Coder entirely rather than send every model to a bridge that
      // rejects them.
      saveCoderConfig(config, { models: [], discoveredModels: [] });
      const providersConfig = new ProvidersConfigStore(config.rootDir).loadProvidersConfig() ?? {};
      new ProvidersConfigStore(config.rootDir).saveProvidersConfig({
        ...providersConfig,
        anthropic: { apiKey: "sk-ant-test" },
      } as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]);
      oauth.coderOauthService = stubCoderOauthService();

      await saveRoutePriority(config, ["coder", "direct"]);

      expect(
        factory.resolveGatewayModelString(
          "anthropic:claude-sonnet-4-5",
          "anthropic:claude-sonnet-4-5"
        )
      ).toBe("anthropic:claude-sonnet-4-5");
    });
  });

  it("refuses to attach credentials minted by a different deployment than the model's", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      const originalAnthropicRegistry = PROVIDER_REGISTRY.anthropic;
      const originalFetch = globalThis.fetch;
      let capturedFetch: typeof fetch | undefined;
      let upstreamCalls = 0;

      saveCoderConfig(config);
      // Model is created while the config points at CODER_DEPLOYMENT_URL, but
      // by request time the user has re-logged into a different deployment:
      // the wrapper must fail instead of sending that bearer token to the
      // model's (old) base URL.
      oauth.coderOauthService = stubCoderOauthService("at_other", "https://other.example.com");

      PROVIDER_REGISTRY.anthropic = async () => {
        const module = await originalAnthropicRegistry();
        return {
          ...module,
          createAnthropic: (options) => {
            capturedFetch = options?.fetch;
            return module.createAnthropic(options);
          },
        };
      };

      globalThis.fetch = Object.assign(
        (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
          upstreamCalls++;
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
        { preconnect: () => undefined }
      ) as typeof fetch;

      try {
        const result = await factory.createModel("coder:anthropic/claude-sonnet-4-5");
        expect(result.success).toBe(true);
        expect(capturedFetch).toBeDefined();

        let thrown: unknown;
        try {
          await capturedFetch!(`${CODER_DEPLOYMENT_URL}/api/v2/aibridge/anthropic/v1/messages`, {
            method: "POST",
            headers: { "x-api-key": "coder" },
            body: "{}",
          });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toContain("deployment changed");
        expect(upstreamCalls).toBe(0);
      } finally {
        globalThis.fetch = originalFetch;
        PROVIDER_REGISTRY.anthropic = originalAnthropicRegistry;
      }
    });
  });

  it("rejects model ids without a supported bridge origin", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      saveCoderConfig(config);
      oauth.coderOauthService = stubCoderOauthService();

      // Known direct origins (e.g. coder:google/...) canonicalize away from the
      // gateway before reaching the coder branch, so only coder-scoped ids
      // (unknown origins or missing separators) exercise the origin validation.
      for (const modelString of ["coder:meta-llama/llama-3", "coder:claude-sonnet-4-5"]) {
        const result = await factory.createModel(modelString);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.type).toBe("invalid_model_string");
        }
      }
    });
  });

  it("fails with api_key_not_found when Coder OAuth is not connected", async () => {
    await withTempConfig(async (config, factory, oauth) => {
      // Deployment URL alone is not enough - login is required. Use a
      // coder-scoped id so canonicalization cannot reroute to a direct
      // provider configured via workstation env keys.
      saveCoderConfig(config, { coderOauth: undefined });
      oauth.coderOauthService = stubCoderOauthService();

      const result = await factory.createModel("coder:meta-llama/llama-3");
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.type).toBe("api_key_not_found");
      }
    });
  });
});

describe("withAnthropicEvaluationEffort", () => {
  const questions = {
    q: { type: "choice", instructions: "Pick one.", criteria: { a: "A", b: "B" } },
  } as const;

  it("defaults always-thinking models to low effort without overriding the caller", async () => {
    const seen: unknown[] = [];
    const inner: Experimental_DecisionModelV4 = {
      specificationVersion: "v4",
      provider: "anthropic.messages",
      modelId: "claude-opus-5-5",
      supportedQuestionTypes: ["choice"],
      doDecide: (options) => {
        seen.push(options.providerOptions);
        return Promise.resolve({ answers: {}, warnings: [] });
      },
    };

    expect(withAnthropicEvaluationEffort(inner, "claude-opus-5")).toBe(inner);
    const wrapped = withAnthropicEvaluationEffort(inner, "claude-opus-5-5");
    await wrapped.doDecide({
      state: [{ type: "text", text: "x" }],
      questions,
      providerOptions: { other: { keep: true } },
    });
    await wrapped.doDecide({
      state: [{ type: "text", text: "x" }],
      questions,
      providerOptions: { anthropic: { effort: "high" } },
    });
    expect(seen).toEqual([
      { other: { keep: true }, anthropic: { effort: "low" } },
      { anthropic: { effort: "high" } },
    ]);
  });

  it("keeps evaluation calls on low adaptive thinking for always-thinking models", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const captureFetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected a JSON request body");
        }
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: "x" },
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          )
        );
      },
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    const { createAnthropic } = await PROVIDER_REGISTRY.anthropic();
    const evaluationModel = (modelId: string) =>
      createAnthropic({ apiKey: "test", fetch: captureFetch }).decisionModel(modelId);

    // Unwrapped, @ai-sdk/anthropic 4.0.67+ maps the evaluation's reasoning "none" to
    // `between_tools` on Sonnet 5.5. #5086 keeps evaluation calls on low adaptive
    // thinking, which the wrapper's explicit effort preserves.
    // eslint-disable-next-line @typescript-eslint/await-thenable -- bun-types mistype .rejects.toThrow as void
    await expect(
      evaluationModel("claude-sonnet-5-5").doDecide({
        state: [{ type: "text", text: "x" }],
        questions,
      })
    ).rejects.toThrow();
    expect(bodies[0].thinking).toEqual({ type: "between_tools" });

    for (const modelId of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
      bodies.length = 0;
      // eslint-disable-next-line @typescript-eslint/await-thenable -- bun-types mistype .rejects.toThrow as void
      await expect(
        withAnthropicEvaluationEffort(evaluationModel(modelId), modelId).doDecide({
          state: [{ type: "text", text: "x" }],
          questions,
        })
      ).rejects.toThrow();
      expect(bodies).toHaveLength(1);
      expect({ modelId, thinking: bodies[0].thinking }).toEqual({ modelId, thinking: undefined });
      expect(bodies[0].output_config).toMatchObject({ effort: "low" });
    }
  });
});

describe("withAnthropicEvaluationEffort billed usage (#4728)", () => {
  it("keeps the usage of an answer the wrapped adapter rejects", async () => {
    const answerFetch = Object.assign(
      (): Promise<Response> =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content: [{ type: "text", text: JSON.stringify({ q0: "c9" }) }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 70, output_tokens: 7 },
            }),
            { headers: { "content-type": "application/json" } }
          )
        ),
      { preconnect: fetch.preconnect.bind(fetch) }
    );
    const { createAnthropic } = await PROVIDER_REGISTRY.anthropic();
    const model = withAnthropicEvaluationEffort(
      createAnthropic({ apiKey: "test", fetch: answerFetch }).decisionModel("claude-opus-5-5"),
      "claude-opus-5-5"
    );
    const exit = await Effect.runPromiseExit(
      makeEvaluationService().evaluate({
        model,
        state: "x",
        questions: {
          q: { type: "choice", instructions: "Pick one.", criteria: { a: "A", b: "B" } },
        },
      })
    );
    const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    expect(Option.isSome(error)).toBe(true);
    if (!Option.isSome(error)) return;
    expect(error.value).toMatchObject({ reason: "invalid-output", code: "invalid-response" });
    expect(error.value.billedUsage?.usage).toEqual({
      inputTokens: 70,
      outputTokens: 7,
      totalTokens: 77,
    });
  });
});

describe("ProviderModelFactory.createEvaluationModel", () => {
  // Credential resolution reads provider env vars; the host may export real
  // keys/base URLs, so every case runs against the temp providers.jsonc only.
  const PROVIDER_ENV_VARS = [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GOOGLE_BASE_URL",
    "XAI_API_KEY",
    "TYPESAFE_API_KEY",
    "TYPESAFE_AI_API_KEY",
    "JEV_API_KEY",
  ] as const;

  async function withEvaluationFixture(
    providers: Record<string, unknown>,
    run: (
      config: Config,
      factory: ProviderModelFactory,
      fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
    ) => Promise<void>
  ): Promise<void> {
    const saved = new Map<string, string | undefined>();
    for (const name of PROVIDER_ENV_VARS) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      await withTempConfig(async (config, factory) => {
        new ProvidersConfigStore(config.rootDir).saveProvidersConfig(
          providers as Parameters<ProvidersConfigStore["saveProvidersConfig"]>[0]
        );
        await run(config, factory, fetchSpy);
      });
    } finally {
      fetchSpy.mockRestore();
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  }

  function expectResolved(
    result: Awaited<ReturnType<ProviderModelFactory["createEvaluationModel"]>>
  ) {
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error(`Expected evaluation model, got ${result.error.reason}`);
    }
    return result.data;
  }

  function expectRejected(
    result: Awaited<ReturnType<ProviderModelFactory["createEvaluationModel"]>>
  ) {
    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected a typed rejection");
    }
    return result.error;
  }

  it.each([
    ["openai:gpt-5", "openai"],
    ["anthropic:claude-haiku-4-5", "anthropic"],
    ["google:gemini-2.5-flash", "google"],
  ] as const)(
    "resolves %s to a direct evaluation model without network I/O",
    async (modelString, providerName) => {
      await withEvaluationFixture(
        {
          openai: { apiKey: "sk-openai" },
          anthropic: { apiKey: "sk-anthropic" },
          google: { apiKey: "sk-google" },
        },
        async (_config, factory, fetchSpy) => {
          const pinned = expectResolved(await factory.createEvaluationModel(modelString));
          expect(pinned.model.specificationVersion).toBe("v4");
          expect(typeof pinned.model.doDecide).toBe("function");
          expect(pinned.model.provider.startsWith(providerName)).toBe(true);
          expect(pinned.model.modelId).toBe(modelString.slice(modelString.indexOf(":") + 1));
          expect(pinned.routeKind).toBe("direct");
          expect(pinned.wireProviderName).toBe(providerName);
          expect(pinned.effectiveModelString).toBe(modelString);
          expect(pinned.modelString).toBe(modelString);
          expect(pinned.configFingerprint).toMatch(/^[0-9a-f]{64}$/);

          const again = expectResolved(await factory.createEvaluationModel(modelString));
          expect(again.configFingerprint).toBe(pinned.configFingerprint);
          expect(fetchSpy).not.toHaveBeenCalled();
        }
      );
    }
  );

  it("changes the fingerprint with the base URL but not with the API key", async () => {
    let baseline: string | undefined;
    await withEvaluationFixture({ openai: { apiKey: "sk-one" } }, async (_c, factory) => {
      baseline = expectResolved(
        await factory.createEvaluationModel("openai:gpt-5")
      ).configFingerprint;
    });
    await withEvaluationFixture({ openai: { apiKey: "sk-two" } }, async (_c, factory) => {
      const pinned = expectResolved(await factory.createEvaluationModel("openai:gpt-5"));
      expect(pinned.configFingerprint).toBe(baseline!);
    });
    await withEvaluationFixture(
      { openai: { apiKey: "sk-one", baseUrl: "https://proxy.example/openai" } },
      async (_c, factory) => {
        const pinned = expectResolved(await factory.createEvaluationModel("openai:gpt-5"));
        expect(pinned.configFingerprint).not.toBe(baseline!);
      }
    );
  });

  it.each([
    ["google", "google:gemini-2.5-flash", "GOOGLE_BASE_URL", "https://proxy.example/google"],
    ["openai", "openai:gpt-5", "OPENAI_BASE_URL", "https://proxy.example/openai/v1"],
    [
      "anthropic",
      "anthropic:claude-haiku-4-5",
      "ANTHROPIC_BASE_URL",
      "https://proxy.example/anthropic/v1",
    ],
  ] as const)(
    "treats a blank configured %s base URL as unset so the env proxy applies",
    async (provider, modelString, envVar, proxyUrl) => {
      // A blank configured baseURL (raw `baseURL` spelling reaches the resolver
      // untrimmed) must not shadow the *_BASE_URL proxy.
      let viaEnv: string | undefined;
      await withEvaluationFixture(
        { [provider]: { apiKey: "k-key", baseURL: "  " } },
        async (_c, factory) => {
          process.env[envVar] = proxyUrl;
          viaEnv = expectResolved(
            await factory.createEvaluationModel(modelString)
          ).configFingerprint;
        }
      );
      let explicit: string | undefined;
      await withEvaluationFixture(
        { [provider]: { apiKey: "k-key", baseUrl: proxyUrl } },
        async (_c, factory) => {
          explicit = expectResolved(
            await factory.createEvaluationModel(modelString)
          ).configFingerprint;
        }
      );
      let none: string | undefined;
      await withEvaluationFixture({ [provider]: { apiKey: "k-key" } }, async (_c, factory) => {
        none = expectResolved(await factory.createEvaluationModel(modelString)).configFingerprint;
      });
      expect(viaEnv).toBeDefined();
      expect(viaEnv).toBe(explicit);
      expect(viaEnv).not.toBe(none);
    }
  );

  // The paths also pin the chat APIs: @ai-sdk/openai and @ai-sdk/google route
  // `.evaluationModel()` to `/decisions` endpoints that serve no gpt-*/gemini-* model.
  it.each([
    ["anthropic", "anthropic:claude-haiku-4-5", "api.anthropic.com", "/v1/messages"],
    ["openai", "openai:gpt-5-mini", "api.openai.com", "/v1/responses"],
    [
      "google",
      "google:gemini-2.5-flash",
      "generativelanguage.googleapis.com",
      "/v1beta/models/gemini-2.5-flash:generateContent",
    ],
  ] as const)(
    "sends %s requests to the provider default when the configured base URL is blank and no env proxy exists",
    async (provider, modelString, defaultHost, chatPath) => {
      // Regression: the blank `baseURL` property used to survive the config
      // spread into the SDK settings, so requests targeted "  /v1/…".
      await withEvaluationFixture(
        { [provider]: { apiKey: "k-key", baseURL: "  " } },
        async (_c, factory, fetchSpy) => {
          const pinned = expectResolved(await factory.createEvaluationModel(modelString));
          const urls: string[] = [];
          fetchSpy.mockImplementation(
            Object.assign(
              (input: Parameters<typeof fetch>[0]) => {
                urls.push(input instanceof Request ? input.url : String(input));
                return Promise.reject(new Error("captured"));
              },
              { preconnect: () => undefined }
            )
          );
          await pinned.model
            .doDecide({
              state: [{ type: "text", text: "hello" }],
              questions: { q: { type: "boolean", instructions: "Is it a greeting?" } },
            })
            .then(
              () => undefined,
              () => undefined
            );
          expect(urls).toHaveLength(1);
          const url = new URL(urls[0] ?? "");
          expect({ host: url.host, path: url.pathname }).toEqual({
            host: defaultHost,
            path: chatPath,
          });
        }
      );
    }
  );

  // @ai-sdk/google maps the adapter's reasoning "none" to thinkingLevel "minimal",
  // which Gemini 4 models reject; older Gemini models keep the SDK mapping.
  it.each([
    ["google:gemini-4-neon", "low"],
    ["google:gemini-4-hydrogen", "low"],
    ["google:gemini-4-carbon", "low"],
    ["google:gemini-3-flash", "minimal"],
  ] as const)(
    "sends %s evaluation requests with thinkingLevel %s",
    async (modelString, expectedLevel) => {
      await withEvaluationFixture(
        { google: { apiKey: "k-key" } },
        async (_c, factory, fetchSpy) => {
          const pinned = expectResolved(await factory.createEvaluationModel(modelString));
          const bodies: unknown[] = [];
          fetchSpy.mockImplementation(
            Object.assign(
              (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
                bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "null"));
                return Promise.reject(new Error("captured"));
              },
              { preconnect: () => undefined }
            )
          );
          await pinned.model
            .doDecide({
              state: [{ type: "text", text: "hello" }],
              questions: { q: { type: "boolean", instructions: "Is it a greeting?" } },
              // A caller's other thinkingConfig fields must not drop the "low" default.
              providerOptions: { google: { thinkingConfig: { includeThoughts: true } } },
            })
            .then(
              () => undefined,
              () => undefined
            );
          expect(bodies).toHaveLength(1);
          expect(bodies[0]).toMatchObject({
            generationConfig: {
              thinkingConfig: { thinkingLevel: expectedLevel, includeThoughts: true },
            },
          });
        }
      );
    }
  );

  it("rejects an OpenAI model the chat path would route through Codex OAuth", async () => {
    const codexOauth = {
      type: "oauth",
      access: "test-access-token",
      refresh: "test-refresh-token",
      expires: Date.now() + 60_000,
      accountId: "test-account-id",
    };
    // OAuth only (no API key): the chat path would reroute to chatgpt.com.
    await withEvaluationFixture({ openai: { codexOauth } }, async (_c, factory) => {
      expect(expectRejected(await factory.createEvaluationModel(KNOWN_MODELS.GPT.id))).toEqual({
        reason: "unsupported-route",
        routeKind: "codex-oauth",
        providerName: "openai",
      });
    });
    // Both credentials, OAuth preferred: still rerouted by the chat path, so rejected.
    await withEvaluationFixture(
      { openai: { apiKey: "sk-test", codexOauth, codexOauthDefaultAuth: "oauth" } },
      async (_c, factory) => {
        expect(
          expectRejected(await factory.createEvaluationModel(KNOWN_MODELS.GPT.id)).routeKind
        ).toBe("codex-oauth");
      }
    );
    // Both credentials, API key preferred: the chat path uses the key, and so does evaluation.
    await withEvaluationFixture(
      { openai: { apiKey: "sk-test", codexOauth, codexOauthDefaultAuth: "apiKey" } },
      async (_c, factory) => {
        expectResolved(await factory.createEvaluationModel(KNOWN_MODELS.GPT.id));
      }
    );
  });

  it("rejects a routePriority that prefers a configured gateway", async () => {
    await withEvaluationFixture(
      { openai: { apiKey: "sk-test" }, openrouter: { apiKey: "or-test" } },
      async (config, factory) => {
        await saveRoutePriority(config, ["openrouter", "direct"]);
        expect(expectRejected(await factory.createEvaluationModel("openai:gpt-5"))).toEqual({
          reason: "unsupported-route",
          routeKind: "gateway",
          providerName: "openrouter",
        });
        // Direct first: the same config resolves.
        await saveRoutePriority(config, ["direct", "openrouter"]);
        expectResolved(await factory.createEvaluationModel("openai:gpt-5"));
      }
    );
  });

  it("rejects explicit gateway prefixes instead of rewriting them to a direct route", async () => {
    await withEvaluationFixture({ openai: { apiKey: "sk-test" } }, async (_c, factory) => {
      expect(
        expectRejected(await factory.createEvaluationModel("openrouter:openai/gpt-5"))
      ).toEqual({ reason: "unsupported-route", routeKind: "gateway", providerName: "openrouter" });
      expect(
        expectRejected(await factory.createEvaluationModel("coder:anthropic/claude-haiku-4-5"))
      ).toMatchObject({ reason: "unsupported-route", providerName: "coder" });
    });
  });

  it("rejects a custom provider shadowing a built-in evaluation provider id", async () => {
    await withEvaluationFixture(
      { openai: { providerType: "openai-compatible", baseUrl: LOCAL_VLLM_BASE_URL, apiKey: "x" } },
      async (_c, factory) => {
        expect(expectRejected(await factory.createEvaluationModel("openai:gpt-5"))).toEqual({
          reason: "unsupported-route",
          routeKind: "custom",
        });
      }
    );
  });

  it("rejects unconfigured or disabled providers as unauthorized", async () => {
    await withEvaluationFixture({}, async (_c, factory) => {
      expect(
        expectRejected(await factory.createEvaluationModel("anthropic:claude-haiku-4-5"))
      ).toEqual({ reason: "unauthorized", providerName: "anthropic" });
    });
    await withEvaluationFixture(
      { google: { apiKey: "sk-google", enabled: false } },
      async (_c, factory) => {
        expect(
          expectRejected(await factory.createEvaluationModel("google:gemini-2.5-flash"))
        ).toEqual({ reason: "unauthorized", providerName: "google" });
      }
    );
  });

  it("rejects providers without an evaluation factory and malformed model strings", async () => {
    await withEvaluationFixture({ xai: { apiKey: "xai-test" } }, async (_c, factory) => {
      expect(expectRejected(await factory.createEvaluationModel("xai:grok-4-1-fast"))).toEqual({
        reason: "unsupported-provider",
        providerName: "xai",
      });
      expect(expectRejected(await factory.createEvaluationModel("nobody:model"))).toEqual({
        reason: "unsupported-provider",
      });
      expect(expectRejected(await factory.createEvaluationModel("gpt-5"))).toEqual({
        reason: "unknown-model",
      });
      expect(expectRejected(await factory.createEvaluationModel("openai:"))).toEqual({
        reason: "unknown-model",
      });
    });
  });

  // `typesafe` is the evaluation-only credential key, not a chat ProviderName:
  // it resolves with no chat provider configured and from its own env vars.
  it("resolves typesafe:jev-latest from the reserved providers.jsonc entry or its env vars", async () => {
    await withEvaluationFixture(
      { typesafe: { apiKey: "ts-key" } },
      async (_c, factory, fetchSpy) => {
        const pinned = expectResolved(await factory.createEvaluationModel("typesafe:jev-latest"));
        expect(pinned.model.provider).toBe("typesafe.decision");
        expect(pinned.model.modelId).toBe("jev-latest");
        expect(pinned.wireProviderName).toBe("typesafe");
        expect(pinned.routeKind).toBe("direct");
        expect(pinned.effectiveModelString).toBe("typesafe:jev-latest");
        expect(pinned.configFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    );
    await withEvaluationFixture({}, async (_c, factory) => {
      process.env.JEV_API_KEY = "env-key";
      expectResolved(await factory.createEvaluationModel("typesafe:jev-latest"));
    });
  });

  it("sends google evaluation requests to the trimmed configured base URL", async () => {
    await withEvaluationFixture(
      { google: { apiKey: "sk-google", baseUrl: "  https://proxy.example/google/v1beta  " } },
      async (_c, factory, fetchSpy) => {
        const pinned = expectResolved(
          await factory.createEvaluationModel("google:gemini-2.5-flash")
        );
        const urls: string[] = [];
        fetchSpy.mockImplementation(
          Object.assign(
            (input: Parameters<typeof fetch>[0]) => {
              urls.push(input instanceof Request ? input.url : String(input));
              return Promise.reject(new Error("captured"));
            },
            { preconnect: () => undefined }
          )
        );
        await pinned.model
          .doDecide({
            state: [{ type: "text", text: "hello" }],
            questions: { q: { type: "boolean", instructions: "Is it a greeting?" } },
          })
          .then(
            () => undefined,
            () => undefined
          );
        expect(urls).toHaveLength(1);
        expect(urls[0]).toStartWith("https://proxy.example/google/v1beta/");
      }
    );
  });

  it("sends typesafe requests to the API default or the configured base URL", async () => {
    const captureUrl = async (
      factory: ProviderModelFactory,
      fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
    ) => {
      const pinned = expectResolved(await factory.createEvaluationModel("typesafe:jev-latest"));
      const urls: string[] = [];
      fetchSpy.mockImplementation(
        Object.assign(
          (input: Parameters<typeof fetch>[0]) => {
            urls.push(input instanceof Request ? input.url : String(input));
            return Promise.reject(new Error("captured"));
          },
          { preconnect: () => undefined }
        )
      );
      await pinned.model
        .doDecide({
          state: [{ type: "text", text: "hello" }],
          questions: { q: { type: "boolean", instructions: "Is it a greeting?" } },
        })
        .then(
          () => undefined,
          () => undefined
        );
      expect(urls).toHaveLength(1);
      return { url: urls[0] ?? "", fingerprint: pinned.configFingerprint };
    };
    let defaultFingerprint: string | undefined;
    await withEvaluationFixture({ typesafe: { apiKey: "ts-key" } }, async (_c, factory, spy) => {
      const { url, fingerprint } = await captureUrl(factory, spy);
      expect(url).toBe("https://api.typesafe.ai/v1/systemone");
      defaultFingerprint = fingerprint;
    });
    await withEvaluationFixture(
      { typesafe: { apiKey: "ts-key", baseUrl: "https://proxy.example/typesafe/v1" } },
      async (_c, factory, spy) => {
        const { url, fingerprint } = await captureUrl(factory, spy);
        expect(url).toBe("https://proxy.example/typesafe/v1/systemone");
        expect(fingerprint).not.toBe(defaultFingerprint!);
      }
    );
    // A hand-edited entry with surrounding whitespace is normalized the same
    // way the credential resolver (and auto model routing) already normalize it.
    await withEvaluationFixture(
      { typesafe: { apiKey: "ts-key", baseUrl: " https://proxy.example/typesafe/v1 " } },
      async (_c, factory, spy) => {
        const { url } = await captureUrl(factory, spy);
        expect(url).toBe("https://proxy.example/typesafe/v1/systemone");
      }
    );
  });

  it("rejects an unconfigured, disabled or custom-shadowed typesafe entry like any provider", async () => {
    await withEvaluationFixture({ openai: { apiKey: "sk-openai" } }, async (_c, factory) => {
      expect(expectRejected(await factory.createEvaluationModel("typesafe:jev-latest"))).toEqual({
        reason: "unauthorized",
        providerName: "typesafe",
      });
    });
    await withEvaluationFixture(
      { typesafe: { apiKey: "ts-key", enabled: false } },
      async (_c, factory) => {
        expect(expectRejected(await factory.createEvaluationModel("typesafe:jev-latest"))).toEqual({
          reason: "unauthorized",
          providerName: "typesafe",
        });
      }
    );
    await withEvaluationFixture(
      {
        typesafe: { providerType: "openai-compatible", baseUrl: LOCAL_VLLM_BASE_URL, apiKey: "x" },
      },
      async (_c, factory) => {
        expect(expectRejected(await factory.createEvaluationModel("typesafe:jev-latest"))).toEqual({
          reason: "unsupported-route",
          routeKind: "custom",
        });
      }
    );
  });
});

// #5372: ollama-ai-provider-v2 4.x is the release whose peer range accepts ai 7. Generation and
// streaming must still decode Ollama's /api/chat replies through the factory's model.
describe("ProviderModelFactory Ollama generate and stream", () => {
  const chatReply = (content: string, done: boolean) => ({
    model: "qwen3:8b",
    created_at: "2026-10-20T00:00:00Z",
    message: { role: "assistant", content },
    done,
    ...(done ? { done_reason: "stop", prompt_eval_count: 7, eval_count: 3 } : {}),
  });
  const withOllama = async (
    reply: (body: Record<string, unknown>) => Response,
    run: (model: LanguageModel) => Promise<void>
  ) => {
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ ollama: { baseUrl: "http://127.0.0.1:11434/api" } });
      const urls: string[] = [];
      const fakeFetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        );
        return Promise.resolve(reply(JSON.parse(init?.body as string) as Record<string, unknown>));
      }, fetch) as typeof fetch;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("ollama:qwen3:8b");
        if (!result.success) throw new Error(result.error.type);
        await run(result.data);
        expect(urls).toEqual(["http://127.0.0.1:11434/api/chat"]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  };

  it("generates text with token usage", async () => {
    await withOllama(
      (body) => {
        expect(body.stream).toBe(false);
        return Response.json(chatReply("Hello from Ollama", true));
      },
      async (model) => {
        const result = await generateText({ model, prompt: "hi", maxRetries: 0 });
        expect(result.text).toBe("Hello from Ollama");
        expect(result.finishReason).toBe("stop");
        expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
      }
    );
  });

  it("streams text deltas from newline-delimited chunks", async () => {
    await withOllama(
      (body) => {
        expect(body.stream).toBe(true);
        const lines = [chatReply("Hel", false), chatReply("lo", false), chatReply("", true)];
        return new Response(lines.map((line) => JSON.stringify(line) + "\n").join(""), {
          headers: { "content-type": "application/x-ndjson" },
        });
      },
      async (model) => {
        const result = streamText({ model, prompt: "hi", maxRetries: 0 });
        const deltas: string[] = [];
        for await (const delta of result.textStream) deltas.push(delta);
        expect(deltas.join("")).toBe("Hello");
        expect(await result.finishReason).toBe("stop");
        expect(await result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
      }
    );
  });
});

describe("ProviderModelFactory Ollama tool schemas", () => {
  // Ollama servers before v0.6.6 parse a tool schema `type` only as a string, so one `type`
  // array fails the whole tool request. zod >= 4.5 emits nullable fields as type arrays, and
  // MCP servers can send them in raw JSON Schema, so the request must carry `anyOf` instead.
  const sendTools = async (tools: Record<string, Tool>): Promise<Record<string, unknown>> => {
    let body: Record<string, unknown> | undefined;
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ ollama: { baseUrl: "http://127.0.0.1:11434/api" } });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("ollama:qwen3:8b");
        if (!result.success) throw new Error(result.error.type);
        await generateText({ model: result.data, prompt: "hello", tools, maxRetries: 0 }).catch(
          () => undefined
        );
        expect(calls).toHaveLength(1);
        body = parseSentBody(calls[0]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
    const sent = body?.tools as Array<{ function: { name: string; parameters: unknown } }>;
    return Object.fromEntries(
      sent.map((entry) => [entry.function.name, entry.function.parameters])
    );
  };
  const rawTool = (schema: Record<string, unknown>) =>
    tool({ inputSchema: jsonSchema<Record<string, unknown>>(schema) });
  const typeArrayPaths = (node: unknown, at = "$"): string[] => {
    if (Array.isArray(node))
      return node.flatMap((item, index) => typeArrayPaths(item, `${at}[${index}]`));
    if (node === null || typeof node !== "object") return [];
    const own = Array.isArray((node as { type?: unknown }).type) ? [at] : [];
    return own.concat(
      Object.entries(node).flatMap(([key, value]) => typeArrayPaths(value, `${at}.${key}`))
    );
  };

  it("rewrites nested nullable type arrays to anyOf", async () => {
    const sent = await sendTools({
      mcp_tool: rawTool({
        type: "object",
        properties: {
          outer: { type: "object", properties: { inner: { type: ["string", "null"] } } },
          list: { type: "array", items: { type: ["integer", "null"], minimum: 0 } },
          single: { type: ["boolean"] },
          both: { type: ["string", "null"], anyOf: [{ minLength: 1 }, { const: null }] },
        },
      }),
    });

    expect(sent.mcp_tool).toEqual({
      type: "object",
      properties: {
        outer: {
          type: "object",
          properties: { inner: { anyOf: [{ type: "string" }, { type: "null" }] } },
        },
        list: {
          type: "array",
          items: { anyOf: [{ type: "integer" }, { type: "null" }], minimum: 0 },
        },
        single: { type: "boolean" },
        both: {
          anyOf: [{ minLength: 1 }, { const: null }],
          allOf: [{ anyOf: [{ type: "string" }, { type: "null" }] }],
        },
      },
    });
  });

  // #6083: a draft-07 `dependencies` entry is a schema when it is an object and a list of
  // property names when it is an array. Only the schema needs the rewrite.
  it("rewrites type arrays in draft-07 schema dependencies and keeps property lists", async () => {
    const sent = await sendTools({
      mcp_tool: rawTool({
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" } },
        dependencies: {
          a: { properties: { c: { type: ["string", "null"] } } },
          b: ["a"],
        },
      }),
    });

    expect(typeArrayPaths(sent.mcp_tool)).toEqual([]);
    expect((sent.mcp_tool as { dependencies: unknown }).dependencies).toEqual({
      a: { properties: { c: { anyOf: [{ type: "string" }, { type: "null" }] } } },
      b: ["a"],
    });
  });

  // Old Ollama's OpenAI-compatible /v1 endpoint decodes tools into the same Go structs, so a
  // custom openai-compatible provider pointed at it needs the same rewrite.
  it("rewrites type arrays for custom openai-compatible providers", async () => {
    let body: Record<string, unknown> | undefined;
    await withTempConfig(async (config, factory) => {
      saveLocalVllmConfig(config, { models: [LOCAL_VLLM_MODEL] });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel(`local-vllm:${LOCAL_VLLM_MODEL}`);
        if (!result.success) throw new Error(result.error.type);
        const tools = {
          mcp_tool: rawTool({
            type: "object",
            properties: {
              outer: { type: "object", properties: { inner: { type: ["string", "null"] } } },
              list: { type: "array", items: { type: ["integer", "null"] } },
            },
          }),
        };
        await generateText({ model: result.data, prompt: "hello", tools, maxRetries: 0 }).catch(
          () => undefined
        );
        expect(calls).toHaveLength(1);
        body = parseSentBody(calls[0]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
    const sent = body?.tools as Array<{ function: { parameters: unknown } }>;
    expect(sent).toHaveLength(1);
    expect(typeArrayPaths(sent[0].function.parameters)).toEqual([]);
    expect(sent[0].function.parameters).toMatchObject({
      properties: {
        outer: { properties: { inner: { anyOf: [{ type: "string" }, { type: "null" }] } } },
        list: { items: { anyOf: [{ type: "integer" }, { type: "null" }] } },
      },
    });
  });

  it("sends real tool definitions without type arrays", async () => {
    const sent = await sendTools({
      session_history: tool({ inputSchema: TOOL_DEFINITIONS.session_history.schema }),
    });

    expect(typeArrayPaths(sent.session_history)).toEqual([]);
    expect(
      (sent.session_history as { properties: Record<string, unknown> }).properties.recent_first
    ).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "null" }] });
  });

  it("leaves schemas without type arrays unchanged", async () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        count: { type: "integer" },
        mode: { enum: ["a", "b"] },
        maybe: { anyOf: [{ type: "string" }, { type: "null" }] },
        // Data under these keywords can look like a schema but must arrive as sent.
        literal: { const: { type: ["a", "b"] } },
        choice: { enum: [{ type: ["a", "b"] }] },
        defaulted: { type: "object", default: { type: ["x", "null"] } },
        sample: { type: "object", examples: [{ type: ["y", "z"] }] },
      },
      required: ["name"],
    };
    const sent = await sendTools({ plain: rawTool(structuredClone(schema)) });

    expect(sent.plain).toEqual(schema);
  });
});

describe("ProviderModelFactory tool schema compaction", () => {
  unsetEnvForEachTest("ANTHROPIC_BASE_URL");

  it("sends Anthropic built-in tool schemas without $schema or optional nulls", async () => {
    let sent: Array<{ name: string; input_schema: Record<string, unknown> }> = [];
    await withTempConfig(async (_config, factory, _oauth, store) => {
      store.saveProvidersConfig({ anthropic: { apiKey: "test-key" } });
      const { calls, fakeFetch } = createCapturingFetch();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      try {
        const result = await factory.createModel("anthropic:claude-opus-5-5");
        if (!result.success) throw new Error(result.error.type);
        const tools = { task_await: tool({ inputSchema: TOOL_DEFINITIONS.task_await.schema }) };
        // The fake response is not a valid message, so only the request matters.
        // eslint-disable-next-line @typescript-eslint/await-thenable -- bun-types mistype .rejects.toThrow as void
        await expect(
          generateText({ model: result.data, prompt: "hello", tools, maxRetries: 0 })
        ).rejects.toThrow();
        expect(calls).toHaveLength(1);
        sent = parseSentBody(calls[0]).tools as typeof sent;
      } finally {
        fetchSpy.mockRestore();
      }
    });

    expect(sent.map((entry) => entry.name)).toEqual(["task_await"]);
    const schema = sent[0].input_schema;
    expect(schema).not.toHaveProperty("$schema");
    expect(JSON.stringify(schema)).not.toContain('"null"');
  });
});

describe("ProviderModelFactory prompt-cache prefix observation", () => {
  const recorded: TimelineEventDraft[] = [];
  const recorder = {
    record: (_workspaceId: string, draft: TimelineEventDraft) => void recorded.push(draft),
    closeWorkspace: () => Promise.resolve(),
    reopenWorkspace: () => undefined,
  };
  beforeEach(() => {
    recorded.length = 0;
  });

  /** A base fetch that records each sent body and answers with a status the observer accepts. */
  function capturingFetch(sent: Array<Record<string, unknown>>): typeof fetch {
    return Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        sent.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    }, fetch) as typeof fetch;
  }

  /** One generateText call; the canned response does not parse, which is fine after dispatch. */
  async function send(model: LanguageModel, messages: ModelMessage[]) {
    await generateText({ model, messages, maxRetries: 0 }).catch(() => undefined);
  }

  it("does not compare requests sent to another Anthropic base URL", async () => {
    await withTempConfig(async (_config, factory) => {
      const sent: Array<Record<string, unknown>> = [];
      const sendTo = async (baseURL: string, text: string) => {
        const scope = factory.createPromptCacheTurnScope("ws-base-url", recorder);
        const result = await factory.createModel(
          "anthropic:claude-sonnet-4-5",
          {},
          {
            promptCacheScope: scope,
            providersConfig: {
              anthropic: { apiKey: "test-key", baseURL, fetch: capturingFetch(sent) },
            } as unknown as ProvidersConfig,
          }
        );
        if (!result.success) throw new Error("expected an Anthropic model");
        await send(result.data, [{ role: "user", content: text }]);
      };
      await sendTo("https://proxy-a.example.com/v1", "first");
      // Another endpoint holds another cache: its first request is a new baseline.
      await sendTo("https://proxy-b.example.com/v1", "second");
      expect(sent).toHaveLength(2);
      expect(recorded).toEqual([]);
      // On the same endpoint a rewritten prompt is still reported.
      await sendTo("https://proxy-b.example.com/v1", "third");
      expect(recorded).toHaveLength(1);
    });
  });

  it("keys a base-URL query by its hash: another tenant is another baseline", async () => {
    await withTempConfig(async (_config, factory) => {
      const sent: Array<Record<string, unknown>> = [];
      const sendTo = async (baseURL: string, text: string) => {
        const scope = factory.createPromptCacheTurnScope("ws-query", recorder);
        const result = await factory.createModel(
          "anthropic:claude-sonnet-4-5",
          {},
          {
            promptCacheScope: scope,
            providersConfig: {
              anthropic: { apiKey: "test-key", baseURL, fetch: capturingFetch(sent) },
            } as unknown as ProvidersConfig,
          }
        );
        if (!result.success) throw new Error("expected an Anthropic model");
        await send(result.data, [{ role: "user", content: text }]);
      };
      // The proxy picks the account by the query: tenant B's first request is a new baseline.
      await sendTo("https://proxy.example.com/v1?token=tenant-a-secret", "first");
      await sendTo("https://proxy.example.com/v1?token=tenant-b-secret", "second");
      expect(sent).toHaveLength(2);
      expect(recorded).toEqual([]);
      // The same query is the same cache, so a rewritten prompt is reported.
      await sendTo("https://proxy.example.com/v1?token=tenant-b-secret", "third");
      expect(recorded).toHaveLength(1);
      expect(JSON.stringify(recorded)).not.toContain("secret");
    });
  });

  it("requestEndpoint keeps no query text, only a stable hash of it", () => {
    const tenantA = requestEndpoint("https://proxy.example.com/v1?token=tenant-a-secret/messages");
    const tenantB = requestEndpoint("https://proxy.example.com/v1?token=tenant-b-secret/messages");
    expect(tenantA).toMatch(/^https:\/\/proxy\.example\.com\/v1\?sha256:[0-9a-f]{16}$/);
    expect(tenantA).not.toBe(tenantB);
    expect(requestEndpoint("https://proxy.example.com/v1?token=tenant-a-secret/messages")).toBe(
      tenantA
    );
    for (const endpoint of [tenantA, tenantB, requestEndpoint("not a url ?token=secret")]) {
      expect(endpoint).not.toContain("token");
      expect(endpoint).not.toContain("secret");
    }
    expect(requestEndpoint("https://api.anthropic.com/v1/messages")).toBe(
      "https://api.anthropic.com/v1/messages"
    );
  });
});
