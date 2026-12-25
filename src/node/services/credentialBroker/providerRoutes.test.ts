import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import { Config } from "@/node/config";
import { ProvidersConfigStore, type ProvidersConfig } from "@/node/config/providersConfigStore";
import { ProviderModelFactory } from "@/node/services/providerModelFactory";
import { ProviderService } from "@/node/services/providerService";
import { MODEL_DISCOVERY_BASE_URLS } from "@/constants/modelDiscovery";
import { providerPlaces } from "./sealProviderCredentials";

const KEY = `xumcred_${"a".repeat(32)}`;
let root: string;
let store: ProvidersConfigStore;
let factory: ProviderModelFactory;
/** Every request, as "METHOD /path", with its server. */
let sent: Array<{ origin: string; request: string }>;
let fetchSpy: { mockRestore: () => void };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "xum-provider-routes-"));
  const config = new Config(root);
  store = new ProvidersConfigStore(root);
  factory = new ProviderModelFactory(
    config,
    new ProviderService(config, store),
    {},
    undefined,
    store
  );
  sent = [];
  const record = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    sent.push({ origin: url.origin, request: `${method} ${url.pathname}` });
    return Promise.resolve(new Response("{}", { status: 400 }));
  };
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(record as typeof fetch);
});
afterEach(async () => {
  fetchSpy.mockRestore();
  await fs.rm(root, { recursive: true, force: true });
});

/** The rule of onRoute in broker/proxy.go, for the plain paths that Xum sends. */
function isOnRoute(request: string, routes: string[]): boolean {
  return routes.some((route) =>
    route.endsWith("/*") ? request.startsWith(route.slice(0, -1)) : request === route
  );
}

const proxied = (baseUrl: string, extra: object = {}) => ({ apiKey: KEY, baseUrl, ...extra });
const custom = (providerType: string, baseUrl: string) => ({
  mine: proxied(baseUrl, { providerType, models: ["m"] }),
});

test.each<[string, ProvidersConfig]>([
  ["anthropic:claude-opus-4-5", { anthropic: { apiKey: KEY } }],
  ["anthropic:claude-opus-4-5", { anthropic: proxied("https://proxy.test/a%20b") }],
  ["openai:gpt-5.2", { openai: { apiKey: KEY } }],
  ["openai:gpt-5.2", { openai: { apiKey: KEY, wireFormat: "chatCompletions" } }],
  ["openai:gpt-5.2", { openai: proxied("https://proxy.test") }],
  ["google:gemini-3-pro-preview", { google: { apiKey: KEY } }],
  ["google-vertex:gemini-3-pro-preview", { "google-vertex": proxied("https://vertex.test/v1/x") }],
  ["xai:grok-4-1-fast", { xai: { apiKey: KEY } }],
  ["xai:grok-4.5", { xai: { apiKey: KEY } }],
  ["meta:muse", { meta: { apiKey: KEY } }],
  ["deepseek:deepseek-chat", { deepseek: { apiKey: KEY } }],
  ["moonshotai:kimi-k2", { moonshotai: { apiKey: KEY } }],
  ["zai:glm-5", { zai: { apiKey: KEY } }],
  ["openrouter:openai/gpt-5.2", { openrouter: { apiKey: KEY } }],
  ["github-copilot:gpt-5.2-codex", { "github-copilot": { apiKey: KEY } }],
  ["github-copilot:gpt-4.1", { "github-copilot": { apiKey: KEY } }],
  ["ollama:llama", { ollama: { apiKey: KEY } }],
  ["mine:m", custom("openai-compatible", "https://proxy.test")],
  ["mine:m", custom("openai-compatible", "https://proxy.test/llm/v3/")],
  ["mine:m", custom("openai-responses", "https://proxy.test/llm")],
  ["mine:m", custom("anthropic-messages", "https://proxy.test/llm")],
] as Array<[string, ProvidersConfig]>)(
  "%s sends only requests that its key is for (%o)",
  async (model, config) => {
    store.saveProvidersConfig(config);
    const created = await factory.createModel(model);
    if (!created.success) throw new Error(JSON.stringify(created.error));
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
    await (created.data as LanguageModelV4).doStream({ prompt }).then(undefined, () => undefined);
    const [[provider, section]] = Object.entries(config);
    const { origins, routes } = providerPlaces(provider, section, {});
    expect(sent).not.toEqual([]);
    expect(
      sent.filter(({ origin, request }) => !origins.includes(origin) || !isOnRoute(request, routes))
    ).toEqual([]);
  }
);

test("the evaluator sends only requests that its key is for", async () => {
  const baseURL = "https://proxy.test/v1";
  const model = createTypeSafeAi({ apiKey: KEY, baseURL }).decisionModel("m");
  const state = [{ type: "text" as const, text: "x" }];
  await model.doDecide({ state, questions: {} }).then(undefined, () => undefined);
  expect(
    sent.map(({ request }) =>
      isOnRoute(request, providerPlaces("typesafe", { baseURL }, {}).routes)
    )
  ).toEqual([true]);
});

test("the key works for the model list, and not for files or other accounts' data", () => {
  for (const provider of Object.keys(MODEL_DISCOVERY_BASE_URLS)) {
    const base =
      MODEL_DISCOVERY_BASE_URLS[provider as keyof typeof MODEL_DISCOVERY_BASE_URLS] ?? "";
    const { routes } = providerPlaces(provider, {}, {});
    const below = new URL(base).pathname.replace(/\/$/, "");
    const list = provider === "ollama" ? "tags" : "models";
    expect(isOnRoute(`GET ${below}/${list}`, routes)).toBe(true);
    for (const request of [
      `GET ${below}/files`,
      `DELETE ${below}/models/x`,
      `POST ${below}/keys`,
    ]) {
      expect(isOnRoute(request, routes)).toBe(false);
    }
  }
});
