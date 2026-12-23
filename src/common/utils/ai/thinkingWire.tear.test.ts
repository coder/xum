/**
 * Property tests (tear) of the thinking wire: the level a user picks for a model becomes
 * thinking fields of the HTTP request, on the route the request takes, that the provider
 * documents for that model. Each send runs the request a headless caller builds: the factory
 * picks the route and model from a providers config (`createModelWithPinnedOptions`),
 * `buildProviderOptions` and `buildRequestHeaders` build the options, and the real AI SDK writes
 * the body to a fake fetch that answers 400. What the tests read is that body: the OpenAI SDK
 * drops a whole `reasoning` object for a model id it does not know, and only the body shows it.
 *
 * Ported from the thinkingWire oracle (@tanstack/oracles): its docs table and route table
 * (written from the providers' pages, never from Xum's code; each rule names its row), its
 * driver, and its nine laws with their statements and authorities, kept below as data: documented
 * values, mapped names, distinct levels, off is off, monotone, thinking is shown, the level is
 * sent, between_tools by route, no throw and the same request. The universe of histories (each
 * route, model id and raw string a user picks there, after each kind of earlier turn) is small
 * enough to enumerate: every history is a pinned example.
 *
 * Limits (the oracle's): no page documents Copilot's or a custom provider's thinking fields, so
 * those routes are outside the laws that read the docs, as are the rows the docs leave open; the
 * ladder and the policy's clamp are the policy's to judge, not these tests'.
 */

import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { afterAll, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { streamText, type ModelMessage } from "ai";
import { Config, ProvidersConfigStore } from "@/node/config";
import type { ProvidersConfig } from "@/node/config";
import { ProviderService } from "@/node/services/providerService";
import { ProviderModelFactory } from "@/node/services/providerModelFactory";
import type { CoderOauthService } from "@/node/services/coderOauthService";
import { buildProviderOptions, buildRequestHeaders } from "@/common/utils/ai/providerOptions";
import { enforceThinkingPolicy, getAvailableThinkingLevels } from "@/common/utils/thinking/policy";
import { getModelStats, getModelStatsResolved } from "@/common/utils/tokens/modelStats";
import type { MuxMessage } from "@/common/types/message";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import { Ok } from "@/common/types/result";

interface Observation {
  checkpoint: string;
  value: unknown;
}
/** A law's finding: undefined when the law holds, else what broke. */
type Verdict = string | undefined;
const pass: Verdict = undefined;
const violation = (
  where: string,
  message: string,
  law: string,
  detail?: { actual: unknown; expected: unknown }
): Verdict => `${law} (${where}): ${message}${detail ? ` ${JSON.stringify(detail)}` : ""}`;

/** One law of the oracle: its statement and authority, and how one history is judged. */
interface LawSpec<P, E> {
  id: string;
  law: { statement: string; authority: string; limits?: string };
  resolve: (history: number) => P;
  model: (plan: P) => E;
  driver: (plan: P, observe: (checkpoint: string, value: unknown) => void) => Promise<void>;
  check: (plan: P, observations: readonly Observation[], expected: E) => Verdict;
}
const defineLaw = <P, E>(spec: LawSpec<P, E>): LawSpec<P, E> => spec;

/** The law's verdict on one history: its driver's trace, judged against its model. */
async function judge<P, E>(spec: LawSpec<P, E>, history: number): Promise<Verdict> {
  const plan = spec.resolve(history);
  const observations: Observation[] = [];
  await spec.driver(plan, (checkpoint, value) => observations.push({ checkpoint, value }));
  return spec.check(plan, observations, spec.model(plan));
}

/**
 * The model, ported from the thinking-wire oracle: the route table its histories
 * pick from, and a table of what each provider documents about its thinking fields, written from
 * the providers' pages and never from Xum's code. Nothing here imports production. Each rule
 * names its row (A1b, R1k ...) in the evidence table of the oracle's pull request, and each row
 * comes from one page, fetched on 2026-12-05:
 *
 * - AE https://platform.claude.com/docs/en/build-with-claude/effort.md
 * - AT https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting.md
 * - AX https://platform.claude.com/docs/en/build-with-claude/extended-thinking.md
 * - AN https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5.md
 * - BA https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html
 * - OR https://developers.openai.com/api/docs/guides/reasoning.md and the model pages
 *   https://developers.openai.com/api/docs/models/<id>.md (O2a read again on 2026-12-06)
 * - GT https://ai.google.dev/gemini-api/docs/thinking.md, GG .../generate-content/thinking.md,
 *   G37 .../models/gemini-3.7-flash.md, GO .../openai.md
 * - RT https://openrouter.ai/docs/use-cases/reasoning-tokens.md, and on 2026-12-06 its new home
 *   https://openrouter.ai/docs/guides/best-practices/reasoning-tokens.md
 * - XR https://docs.grok.com/developers/model-capabilities/text/reasoning.md
 * - DS https://api-docs.deepseek.com/guides/thinking_mode.md
 * - Z53 https://docs.z.ai/guides/llm/glm-5.3.md, Z53F .../vlm/glm-5.3-flash.md
 * - KM https://platform.moonshot.ai/docs/api/models-overview.md
 * - MR https://dev.meta.ai/docs/reasoning.md
 */

/** The levels a user can pick, lowest first: the order "a higher level" means. */
const LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
type Level = (typeof LEVELS)[number];

type Fields = Record<string, unknown>;

/** A body value as text: a string as it is, anything else as its JSON. */
function text(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function record(value: unknown): Fields | undefined {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

// ---------------------------------------------------------------------------------------------
// The model ids the histories pick: Xum's known and retired models, the ids its thinking rules
// name, and snapshot forms of them. Each is the canonical `provider:model` id a user selects.
// ---------------------------------------------------------------------------------------------

const MODELS: readonly string[] = [
  "anthropic:claude-fable-5-2",
  "anthropic:claude-fable-5-1",
  "anthropic:claude-fable-5",
  "anthropic:claude-mythos-5-2",
  "anthropic:claude-mythos-5-1",
  "anthropic:claude-mythos-preview",
  "anthropic:claude-opus-5-6",
  "anthropic:claude-opus-5-5",
  "anthropic:claude-opus-5-5-20261120",
  "anthropic:claude-opus-5",
  "anthropic:claude-opus-4-8",
  "anthropic:claude-opus-4-7",
  "anthropic:claude-opus-4-6",
  "anthropic:claude-opus-4-5",
  "anthropic:claude-opus-4-5-20251101",
  "anthropic:claude-opus-4-1",
  "anthropic:claude-opus-4-20250514",
  "anthropic:claude-sonnet-5-6",
  "anthropic:claude-sonnet-5-5",
  "anthropic:claude-sonnet-5-5-20261001",
  "anthropic:claude-sonnet-5",
  "anthropic:claude-sonnet-4-6",
  "anthropic:claude-sonnet-4-5",
  "anthropic:claude-sonnet-4-20250514",
  "anthropic:claude-haiku-5-5",
  "anthropic:claude-haiku-4-5",
  "openai:gpt-6.2-sol",
  "openai:gpt-6.3-astra",
  "openai:gpt-6.2-astra",
  "openai:gpt-6-luna",
  "openai:gpt-6-luna-2026-09-22",
  "openai:gpt-6.1-sol",
  "openai:gpt-6-astra",
  "openai:gpt-5.6",
  "openai:gpt-5.6-sol",
  "openai:gpt-5.5",
  "openai:gpt-5.5-2026-04-23",
  "openai:gpt-5.6-cyber",
  // The ids the OpenAI SDK's reasoning rule names: an o-series id, a bare GPT-5 and a chat variant.
  "openai:gpt-5",
  "openai:gpt-5-chat-latest",
  "openai:o3",
  "openai:gpt-4o",
  "google:gemini-4-carbon",
  "google:gemini-4-argon",
  "google:gemini-4-neon",
  "google:gemini-4-hydrogen",
  "google:gemini-3.8-flash",
  "google:gemini-3.7-flash",
  "google:gemini-3.6-flash",
  "google:gemini-3.5-flash",
  "google:gemini-3.1-pro-preview",
  "google:gemini-3.1-flash-lite-preview",
  "google:gemini-3-pro-preview",
  "google:gemini-3-flash-preview",
  "google:gemini-2.5-pro",
  "google:gemini-2.5-flash",
  "xai:grok-4.7",
  "xai:grok-4.6",
  "xai:grok-4.5",
  "xai:grok-4-1-fast",
  "xai:grok-4",
  "deepseek:deepseek-v4-pro",
  "deepseek:deepseek-v4-flash",
  "deepseek:deepseek-chat",
  "moonshotai:kimi-k3",
  "moonshotai:kimi-k2",
  "zai:glm-5.3",
  "zai:glm-5.3-flash",
  // A Z.ai model outside the GLM 5.3 rule, which no docs row covers.
  "zai:glm-4.6",
  "meta:muse-wonder-1.0",
];

function providerOf(id: string): string {
  return id.slice(0, id.indexOf(":"));
}
function bareOf(id: string): string {
  return id.slice(id.indexOf(":") + 1);
}
/** The model a snapshot id serves: the id without its date. */
function familyOf(id: string): string {
  return bareOf(id).replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

// ---------------------------------------------------------------------------------------------
// The route table: the providers config, route priority and request options of each route, the
// raw model strings a user picks there for a canonical id, and the upstream API the request
// reaches. A Coder instance counts as its upstream (decision by Thomas Kosiewski (GitHub
// ThomasK33), 2026-12-06): its type names the API behind the gateway.
// ---------------------------------------------------------------------------------------------

type Upstream =
  | "anthropic"
  | "bedrock"
  | "openai"
  | "gemini"
  | "gemini-openai"
  | "openrouter"
  | "xai"
  | "deepseek"
  | "zai"
  | "moonshot"
  | "meta";

const CODER_URL = "https://coder.example.com";
const CODER_INSTANCES = [
  { name: "prod-anthropic", type: "anthropic" },
  { name: "prod-openai", type: "openai" },
  { name: "prod-google", type: "google" },
  { name: "prod-bedrock", type: "bedrock" },
  { name: "prod-compat", type: "openai-compat" },
] as const;
/** The upstream behind each Coder instance; the OpenAI-compatible one is a user's server. */
const CODER_UPSTREAM: Record<string, Upstream | null> = {
  "prod-anthropic": "anthropic",
  "prod-openai": "openai",
  "prod-google": "gemini-openai",
  "prod-bedrock": "bedrock",
  "prod-compat": null,
};
const CODER_BASE = {
  deploymentUrl: CODER_URL,
  coderOauth: {
    type: "oauth",
    sessionId: "s",
    deploymentUrl: CODER_URL,
    access: "at",
    refresh: "rt",
    expires: 4_102_444_800_000,
    clientId: "c",
    clientSecret: "s",
  },
  discoveredProviders: CODER_INSTANCES,
};
const KEYED = {
  anthropic: { apiKey: "k" },
  openai: { apiKey: "k" },
  google: { apiKey: "k" },
  xai: { apiKey: "k" },
  deepseek: { apiKey: "k" },
  moonshotai: { apiKey: "k" },
  zai: { apiKey: "k" },
  meta: { apiKey: "k" },
};
const BEDROCK = { region: "us-east-1", accessKeyId: "AKIDORACLE", secretAccessKey: "oracle" };
const CUSTOM_URL = "https://llm.example.com";
const CUSTOM = {
  "my-anthropic": { providerType: "anthropic-messages", baseUrl: CUSTOM_URL, apiKey: "k" },
  "my-responses": { providerType: "openai-responses", baseUrl: `${CUSTOM_URL}/v1`, apiKey: "k" },
  "my-compat": { providerType: "openai-compatible", baseUrl: `${CUSTOM_URL}/v1`, apiKey: "k" },
};
/** OpenRouter's namespace for each provider. */
const OPENROUTER_NAMESPACE: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  xai: "x-ai",
  deepseek: "deepseek",
  moonshotai: "moonshotai",
  zai: "z-ai",
};
const DIRECT_UPSTREAM: Record<string, Upstream> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  xai: "xai",
  deepseek: "deepseek",
  moonshotai: "moonshot",
  zai: "zai",
  meta: "meta",
};

type RouteName =
  | "direct"
  | "openai-chat"
  | "vertex"
  | "openrouter"
  | "openrouter-routed"
  | "bedrock"
  | "bedrock-routed"
  | "coder"
  | "coder-routed"
  | "copilot"
  | "copilot-routed"
  | "custom";

interface Route {
  name: RouteName;
  providers: Fields;
  routePriority: readonly string[];
  /** Request provider options (the OpenAI wire format). */
  mux?: Fields;
  /** The raw model strings a user picks on this route for a canonical id. */
  raw: (id: string) => readonly string[];
  /** The documented API the request for `raw` reaches, or null for an undocumented upstream. */
  upstream: (id: string, raw: string) => Upstream | null;
}

const isProvider =
  (...providers: string[]) =>
  (id: string): boolean =>
    providers.includes(providerOf(id));
const isClaude = isProvider("anthropic");

const ROUTES: readonly Route[] = [
  {
    name: "direct",
    providers: KEYED,
    routePriority: ["direct"],
    // Google names its models `models/<id>`, and the Gemini SDK takes either form.
    raw: (id) => (isProvider("google")(id) ? [id, `google:models/${bareOf(id)}`] : [id]),
    upstream: (id) => DIRECT_UPSTREAM[providerOf(id)] ?? null,
  },
  {
    name: "openai-chat",
    providers: KEYED,
    routePriority: ["direct"],
    mux: { openai: { wireFormat: "chatCompletions" } },
    raw: (id) => (isProvider("openai")(id) ? [id] : []),
    // OR, O1j: the model rules hold on Chat Completions as on Responses.
    upstream: () => "openai",
  },
  {
    name: "vertex",
    providers: { "google-vertex": { apiKey: "k", project: "p", location: "global" } },
    routePriority: ["direct"],
    raw: (id) => (isProvider("google")(id) ? [`google-vertex:${bareOf(id)}`] : []),
    upstream: () => "gemini",
  },
  {
    name: "openrouter",
    providers: { openrouter: { apiKey: "k" } },
    routePriority: ["direct"],
    raw: (id) => {
      const namespace = OPENROUTER_NAMESPACE[providerOf(id)];
      return namespace ? [`openrouter:${namespace}/${bareOf(id)}`] : [];
    },
    upstream: () => "openrouter",
  },
  {
    name: "openrouter-routed",
    providers: { openrouter: { apiKey: "k" } },
    routePriority: ["openrouter"],
    raw: (id) =>
      isProvider("anthropic", "openai", "google", "xai", "deepseek", "moonshotai")(id) ? [id] : [],
    upstream: () => "openrouter",
  },
  {
    name: "bedrock",
    providers: { bedrock: BEDROCK },
    routePriority: ["direct"],
    raw: (id) =>
      isClaude(id)
        ? [
            `bedrock:anthropic.${bareOf(id)}`,
            `bedrock:us.anthropic.${bareOf(id)}`,
            `bedrock:global.anthropic.${bareOf(id)}`,
            `bedrock:us.anthropic.${bareOf(id)}-v1:0`,
          ]
        : [],
    upstream: () => "bedrock",
  },
  {
    name: "bedrock-routed",
    providers: { bedrock: BEDROCK },
    routePriority: ["bedrock"],
    raw: (id) => (isClaude(id) ? [id] : []),
    upstream: () => "bedrock",
  },
  {
    name: "coder",
    providers: { coder: { ...CODER_BASE, models: [] } },
    routePriority: ["direct"],
    raw: (id) => {
      const model = bareOf(id);
      switch (providerOf(id)) {
        case "anthropic":
          // A Bedrock-typed instance also lists Bedrock's own ids.
          return [
            `coder:prod-anthropic/${model}`,
            `coder:prod-bedrock/${model}`,
            `coder:prod-bedrock/anthropic.${model}-v1:0`,
          ];
        case "openai":
          return [`coder:prod-openai/${model}`, `coder:prod-compat/${model}`];
        case "google":
          // A Coder catalog lists Google models in their `models/<id>` form.
          return [`coder:prod-google/${model}`, `coder:prod-google/models/${model}`];
        default:
          return [`coder:prod-compat/${model}`];
      }
    },
    upstream: (_id, raw) => CODER_UPSTREAM[raw.slice("coder:".length, raw.indexOf("/"))] ?? null,
  },
  {
    name: "coder-routed",
    providers: {
      coder: {
        ...CODER_BASE,
        models: [],
        canonicalRoutes: {
          anthropic: "prod-anthropic",
          openai: "prod-openai",
          google: "prod-google",
        },
      },
    },
    routePriority: ["coder"],
    raw: (id) => (isProvider("anthropic", "openai", "google")(id) ? [id] : []),
    upstream: (id) =>
      (({ anthropic: "anthropic", openai: "openai", google: "gemini-openai" }) as const)[
        providerOf(id) as "anthropic" | "openai" | "google"
      ],
  },
  // C1: no GitHub page documents a Copilot request field for thinking.
  {
    name: "copilot",
    providers: { "github-copilot": { apiKey: "k" } },
    routePriority: ["direct"],
    raw: (id) =>
      isProvider("anthropic", "openai", "google")(id) ? [`github-copilot:${bareOf(id)}`] : [],
    upstream: () => null,
  },
  {
    name: "copilot-routed",
    providers: { "github-copilot": { apiKey: "k" } },
    routePriority: ["github-copilot"],
    raw: (id) => (isProvider("anthropic", "openai", "google")(id) ? [id] : []),
    upstream: () => null,
  },
  // A custom provider's base URL is the user's server, whatever wire it speaks.
  {
    name: "custom",
    providers: {
      ...KEYED,
      "my-anthropic": { ...CUSTOM["my-anthropic"], models: [] },
      "my-responses": { ...CUSTOM["my-responses"], models: [] },
      "my-compat": { ...CUSTOM["my-compat"], models: [] },
    },
    routePriority: ["direct"],
    raw: (id) => {
      const model = bareOf(id);
      if (isClaude(id)) return [`my-anthropic:${model}`, `my-compat:${model}`];
      if (isProvider("openai")(id)) return [`my-responses:${model}`, `my-compat:${model}`];
      return [`my-compat:${model}`];
    },
    upstream: () => null,
  },
];

/** The levels an earlier turn recorded; null is a turn that recorded none. */
type Prior = ReadonlyArray<Level | null>;
/**
 * The earlier turns a history sends after. Only Claude Sonnet 5.5's request depends on them
 * (A5c: between_tools only while the effort stayed pinned), so its cells take each kind of
 * earlier turn and the others take none. Its dated snapshot reads the same rule, so the
 * snapshot's cells take none either: they show that the snapshot is read as Sonnet 5.5.
 */
const SONNET_PRIORS: readonly Prior[] = [[], ["off"], ["low"], [null], ["high"], ["low", "medium"]];
function priorsFor(id: string): readonly Prior[] {
  return id === "anthropic:claude-sonnet-5-5" ? SONNET_PRIORS : [[]];
}

/** One place a history can send from: a route, a canonical model id and the raw string. */
interface Cell {
  route: number;
  id: string;
  raw: string;
}
const CELLS: readonly Cell[] = ROUTES.flatMap((route, index) =>
  MODELS.flatMap((id) => route.raw(id).map((raw) => ({ route: index, id, raw })))
);

// ---------------------------------------------------------------------------------------------
// Mapped names: a custom model name with `mappedToModel`, on each route that takes one. The
// target is the same route's raw string for the model's own id.
// ---------------------------------------------------------------------------------------------

type MappingKind = "built-in" | "openai-chat" | "coder" | "custom";
interface Mapping {
  kind: MappingKind;
  id: string;
  alias: string;
  target: string;
  providers: Fields;
  mux?: Fields;
}

function aliasOf(id: string): string {
  return `team-${bareOf(id)}`;
}
function mappingsFor(id: string): Mapping[] {
  const provider = providerOf(id);
  const model = bareOf(id);
  const alias = aliasOf(id);
  const entry = (aliasId: string) => [{ id: aliasId, mappedToModel: id }];
  const out: Mapping[] = [
    {
      kind: "built-in",
      id,
      alias: `${provider}:${alias}`,
      target: id,
      providers: { ...KEYED, [provider]: { apiKey: "k", models: entry(alias) } },
    },
  ];
  if (provider === "openai") {
    out.push({
      kind: "openai-chat",
      id,
      alias: `openai:${alias}`,
      target: id,
      providers: { ...KEYED, openai: { apiKey: "k", models: entry(alias) } },
      mux: { openai: { wireFormat: "chatCompletions" } },
    });
  }
  const instance =
    provider === "anthropic"
      ? "prod-anthropic"
      : provider === "openai"
        ? "prod-openai"
        : provider === "google"
          ? "prod-google"
          : undefined;
  if (instance) {
    out.push({
      kind: "coder",
      id,
      alias: `coder:${instance}/${alias}`,
      target: `coder:${instance}/${model}`,
      providers: { coder: { ...CODER_BASE, models: entry(`${instance}/${alias}`) } },
    });
  }
  const custom =
    provider === "anthropic"
      ? "my-anthropic"
      : provider === "openai"
        ? "my-responses"
        : "my-compat";
  out.push({
    kind: "custom",
    id,
    alias: `${custom}:${alias}`,
    target: `${custom}:${model}`,
    providers: { ...KEYED, [custom]: { ...CUSTOM[custom], models: entry(alias) } },
  });
  return out;
}
const MAPPINGS: readonly Mapping[] = MODELS.flatMap(mappingsFor);

// ---------------------------------------------------------------------------------------------
// Reading a request body. The driver records the request settings (the body without the
// conversation, tools and identity); these read the fields the providers document for thinking.
// ---------------------------------------------------------------------------------------------

type Wire =
  | "anthropic-messages"
  | "bedrock-converse"
  | "openai-responses"
  | "chat-completions"
  | "gemini"
  | "other";

function wireOf(url: string): Wire {
  if (/\/v1\/messages(?:\?|$)/.test(url)) return "anthropic-messages";
  if (/\/converse(?:-stream)?(?:\?|$)/.test(url)) return "bedrock-converse";
  if (/\/responses(?:\?|$)/.test(url)) return "openai-responses";
  if (/\/chat\/completions(?:\?|$)/.test(url)) return "chat-completions";
  if (/:(?:stream)?[gG]enerateContent/.test(url)) return "gemini";
  return "other";
}

/** Fields no thinking level sets: the model, limits, streaming and transport settings. */
const NOT_THINKING = new Set([
  "model",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "maxOutputTokens",
  "parallel_tool_calls",
  "truncation",
  "store",
  "service_tier",
  "inferenceConfig",
  "additionalModelResponseFieldPaths",
  "tool_stream",
  "usage",
  "safetySettings",
  "labels",
]);

/**
 * The thinking fields of a request: its settings without the fields no level sets, with the
 * Gemini generation config narrowed to its thinking config. Two requests that differ only
 * outside these fields think alike.
 */
function thinkingFields(settings: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(settings)) {
    if (NOT_THINKING.has(key)) continue;
    if (key === "generationConfig") {
      const config = record(value)?.thinkingConfig;
      if (config !== undefined) out.thinkingConfig = config;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** A canonical JSON text: object keys sorted, so equal fields compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    const fields = record(inner);
    return fields
      ? Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)))
      : inner;
  });
}

/** The documented thinking fields of one request, wherever its wire puts them. */
interface ThinkingView {
  /** `thinking` (Anthropic, Bedrock, DeepSeek, Z.ai). */
  thinking?: Fields;
  /** `output_config.effort`, `reasoning.effort` or `reasoning_effort`. */
  effort?: unknown;
  /** OpenRouter's unified `reasoning`. */
  reasoning?: Fields;
  /** Gemini's thinking config, native or in the OpenAI layer's `extra_body.google`. */
  gemini?: { level?: unknown; budget?: unknown; includeThoughts?: unknown };
  /** OpenAI Responses' `reasoning.summary`. */
  summary?: unknown;
  /** `reasoning_effort` beside the OpenAI layer's thinking config. */
  geminiOpenAIEffort?: unknown;
  maxTokens?: unknown;
}

function viewOf(wire: Wire, settings: Fields): ThinkingView {
  switch (wire) {
    case "anthropic-messages":
      return {
        thinking: record(settings.thinking),
        effort: record(settings.output_config)?.effort,
        maxTokens: settings.max_tokens,
      };
    case "bedrock-converse": {
      const fields = record(settings.additionalModelRequestFields);
      return {
        thinking: record(fields?.thinking),
        effort: record(fields?.output_config)?.effort,
        maxTokens: record(settings.inferenceConfig)?.maxTokens,
      };
    }
    case "openai-responses": {
      const reasoning = record(settings.reasoning);
      return { effort: reasoning?.effort, summary: reasoning?.summary };
    }
    case "chat-completions": {
      const config = record(record(record(settings.extra_body)?.google)?.thinking_config);
      return {
        thinking: record(settings.thinking),
        effort: config ? undefined : settings.reasoning_effort,
        reasoning: record(settings.reasoning),
        ...(config && {
          gemini: {
            level: config.thinking_level,
            budget: config.thinking_budget,
            includeThoughts: config.include_thoughts,
          },
          geminiOpenAIEffort: settings.reasoning_effort,
        }),
      };
    }
    case "gemini": {
      const config = record(record(settings.generationConfig)?.thinkingConfig);
      return config
        ? {
            gemini: {
              level: config.thinkingLevel,
              budget: config.thinkingBudget,
              includeThoughts: config.includeThoughts,
            },
          }
        : {};
    }
    case "other":
      return {};
  }
}

/** The shared effort order of every documented effort ladder. */
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/**
 * How much a request asks the model to think: whether it turns thinking off, its effort rank and
 * its budget; undefined where the request sets no thinking field (the provider's default).
 */
interface Amount {
  on: boolean;
  effort?: number;
  budget?: number;
}
function amountOf(view: ThinkingView): Amount | undefined {
  const effortValue = view.effort ?? view.reasoning?.effort ?? view.gemini?.level;
  const budgetValue =
    view.thinking?.budget_tokens ?? view.gemini?.budget ?? view.reasoning?.max_tokens;
  if (
    effortValue == null &&
    budgetValue == null &&
    view.thinking == null &&
    view.reasoning == null
  ) {
    return undefined;
  }
  const off =
    view.thinking?.type === "disabled" ||
    view.thinking?.type === "between_tools" ||
    effortValue === "none" ||
    view.reasoning?.enabled === false;
  return {
    on: !off,
    ...(typeof effortValue === "string" &&
      effortValue in EFFORT_RANK && { effort: EFFORT_RANK[effortValue] }),
    ...(typeof budgetValue === "number" && { budget: budgetValue }),
  };
}

// ---------------------------------------------------------------------------------------------
// The documentation. Each family row says what the provider documents for one model.
// ---------------------------------------------------------------------------------------------

const ALL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** One Claude model on the Claude API and on Bedrock (BA, B1c: the same table). */
interface ClaudeRow {
  /** `output_config.effort` values (A1a-A1d); empty where the model has no effort parameter. */
  efforts: readonly string[];
  /** `thinking.type: "adaptive"` (A3e: 4.5 and earlier models reject it). */
  adaptive: boolean;
  /** `thinking.type: "enabled"` with a budget (A3c: 4.7 and later reject it). */
  enabled: boolean;
  /** `thinking.type: "disabled"` (A4a-A4e); "high-or-below" where xhigh and max reject it. */
  disabled: "any" | "high-or-below" | "never" | "unstated";
  /** `thinking.type: "between_tools"` (A5d: Sonnet 5.5 only). */
  betweenTools: boolean;
  /** Whether a request without `thinking` thinks (A2c). */
  default: "always" | "on" | "off";
  /** The `display` a thinking request gets without one (A2b); "unstated" where no page says. */
  display: "omitted" | "summarized" | "unstated";
  /** The effort a request without `output_config.effort` runs at (A1e). */
  defaultEffort?: string;
}

// A2b: `display` is `omitted` by default on Claude 5 and later, `summarized` on Opus 4.6,
// Sonnet 4.6 and earlier. A1e: "Most Claude models default to high effort".
const ALWAYS_ON: ClaudeRow = {
  efforts: ALL_EFFORTS,
  adaptive: true,
  enabled: false,
  disabled: "never",
  betweenTools: false,
  default: "always",
  display: "omitted",
  defaultEffort: "high",
};
const EXTENDED_ONLY: ClaudeRow = {
  efforts: [],
  adaptive: false,
  enabled: true,
  disabled: "unstated",
  betweenTools: false,
  default: "off",
  display: "summarized",
};
const CLAUDE: Record<string, ClaudeRow> = {
  // A2c, A3c, A4c: Fable and Mythos always think, reject `enabled` and `disabled`.
  "claude-fable-5-2": ALWAYS_ON,
  "claude-fable-5-1": ALWAYS_ON,
  "claude-fable-5": ALWAYS_ON,
  "claude-mythos-5-2": ALWAYS_ON,
  "claude-mythos-5-1": ALWAYS_ON,
  "claude-mythos-5": ALWAYS_ON,
  // A1b: "Not every model that supports `max` supports `xhigh`": Mythos Preview has max, not
  // xhigh. A3c: it accepts both thinking modes.
  "claude-mythos-preview": {
    ...ALWAYS_ON,
    efforts: ["low", "medium", "high", "max"],
    enabled: true,
    display: "unstated",
  },
  // Both 5.6 models always think. Sonnet 5.6 rejects Sonnet 5.5's `between_tools`.
  // https://platform.claude.com/docs/en/models/overview
  // https://platform.claude.com/docs/en/models/sonnet-5-6/whats-new-sonnet-5-6
  "claude-opus-5-6": { ...ALWAYS_ON, defaultEffort: "medium" },
  "claude-sonnet-5-6": { ...ALWAYS_ON, defaultEffort: "medium" },
  // A4a: Opus 5.5 rejects `disabled` at every effort. A1e: it defaults to medium.
  "claude-opus-5-5": { ...ALWAYS_ON, defaultEffort: "medium" },
  // A4d: Opus 5 and Haiku 5.5 accept `disabled` at effort high or below.
  "claude-opus-5": { ...ALWAYS_ON, disabled: "high-or-below", default: "on" },
  "claude-opus-4-8": { ...ALWAYS_ON, disabled: "any", default: "off", display: "unstated" },
  "claude-opus-4-7": { ...ALWAYS_ON, disabled: "any", default: "off", display: "unstated" },
  // A1c: the 4.6 models have max, not xhigh. A3d: `enabled` still succeeds there.
  "claude-opus-4-6": {
    ...ALWAYS_ON,
    efforts: ["low", "medium", "high", "max"],
    enabled: true,
    disabled: "any",
    default: "off",
    display: "summarized",
  },
  // A4b, A5d: Sonnet 5.5 rejects `disabled` and takes `between_tools` in its place.
  "claude-sonnet-5-5": { ...ALWAYS_ON, betweenTools: true, default: "on" },
  "claude-sonnet-5": { ...ALWAYS_ON, disabled: "any", default: "on" },
  "claude-sonnet-4-6": {
    ...ALWAYS_ON,
    efforts: ["low", "medium", "high", "max"],
    enabled: true,
    disabled: "any",
    default: "off",
    display: "summarized",
  },
  "claude-haiku-5-5": {
    ...ALWAYS_ON,
    disabled: "high-or-below",
    default: "on",
    defaultEffort: "medium",
  },
  // A1d: Opus 4.5 has effort low, medium and high. A3e: extended thinking only.
  "claude-opus-4-5": {
    ...EXTENDED_ONLY,
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
  },
  "claude-sonnet-4-5": EXTENDED_ONLY,
  "claude-haiku-4-5": EXTENDED_ONLY,
  "claude-opus-4-1": EXTENDED_ONLY,
  "claude-opus-4": EXTENDED_ONLY,
  "claude-sonnet-4": EXTENDED_ONLY,
};

/** OpenAI `reasoning.effort` (Responses) and `reasoning_effort` (Chat Completions), O1a-O1k. */
interface OpenAIRow {
  /** The documented values, or undefined where the page lists none. */
  efforts?: readonly string[];
  /** The page says the API rejects `none`. */
  rejectsNone: boolean;
  /** The effort a request without one runs at, where the page names it. */
  defaultEffort?: string;
}
const WITH_NONE = ["none", ...ALL_EFFORTS];
const OPENAI: Record<string, OpenAIRow> = {
  "gpt-6.2-sol": { rejectsNone: true }, // O1b
  "gpt-6.2-astra": { rejectsNone: true }, // O1c
  // O1k: https://developers.openai.com/api/docs/models/gpt-6.3-astra (2026-12-11) lists low,
  // medium, high, xhigh and max, and no none.
  "gpt-6.3-astra": { efforts: ALL_EFFORTS, rejectsNone: true },
  "gpt-6-luna": { efforts: WITH_NONE, rejectsNone: false, defaultEffort: "medium" }, // O1d
  "gpt-6.1-sol": { efforts: ALL_EFFORTS, rejectsNone: true, defaultEffort: "medium" }, // O1e
  "gpt-6-astra": { efforts: ALL_EFFORTS, rejectsNone: true }, // O1f
  "gpt-5.6": { efforts: WITH_NONE, rejectsNone: false, defaultEffort: "medium" }, // O1g
  // O1g: gpt-5.6 aliases gpt-5.6-sol.
  "gpt-5.6-sol": { efforts: WITH_NONE, rejectsNone: false, defaultEffort: "medium" },
  "gpt-5.5": {
    efforts: ["none", "low", "medium", "high", "xhigh"],
    rejectsNone: false,
    defaultEffort: "medium",
  }, // O1h
};

/** Gemini `thinkingLevel` per model (G1a-G1d). Gemini 3 and 4 cannot turn thinking off (G1e, G1f). */
const GEMINI: Record<string, readonly string[]> = {
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-3.8-flash": ["low", "medium", "high"],
  // G1c: "Note: `minimal` is not supported and returns an error."
  "gemini-3.7-flash": ["low", "medium", "high"],
  "gemini-3.6-flash": ["minimal", "low", "medium", "high"],
  "gemini-3.1-flash-lite-preview": ["minimal", "low", "medium", "high"],
  "gemini-3.1-pro-preview": ["low", "medium", "high"],
  // G1b: "gemini-3-pro-preview | On (high) | low, high".
  "gemini-3-pro-preview": ["low", "high"],
  "gemini-3-flash-preview": ["minimal", "low", "medium", "high"],
};
/** The level Gemini runs at when the request names none (G1g), per G1a and G1b. */
const GEMINI_DEFAULT: Record<string, string> = {
  "gemini-4-carbon": "medium",
  "gemini-4-argon": "medium",
  "gemini-4-neon": "high",
  "gemini-4-hydrogen": "high",
  "gemini-3.8-flash": "medium",
  "gemini-3.6-flash": "medium",
  "gemini-3.1-flash-lite-preview": "minimal",
  "gemini-3.1-pro-preview": "high",
  "gemini-3-pro-preview": "high",
  "gemini-3-flash-preview": "high",
};

/** xAI `reasoning.effort` (X1a-X1d). */
const XAI: Record<string, readonly string[]> = {
  "grok-4.7": ["low", "medium", "high", "xhigh"],
  "grok-4.6": ["low", "medium", "high", "xhigh"],
  // X1b: "On `grok-4.5`, requests with `"xhigh"` are treated as `"high"`."
  "grok-4.5": ["low", "medium", "high", "xhigh"],
};

/** DeepSeek V4 (D1a, D1b). D1c: the guide names deepseek-v4-pro; Xum lists the flash id too. */
const DEEPSEEK_V4 = new Set(["deepseek-v4-pro", "deepseek-v4-flash"]);
/** D1b's effort table: the canonical values and the ones it maps onto them. */
const DEEPSEEK_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** GLM 5.3 and its Flash (Z1a-Z1c): always on, effort low, high or max. */
const GLM_53 = new Set(["glm-5.3", "glm-5.3-flash"]);
/** Kimi K3 (K1a, K1b): always on, effort low, high or max, no `thinking` field. */
const KIMI_K3 = new Set(["kimi-k3"]);
/** Muse models with every effort but `none` (M1a, M1b), and the effort each defaults to (M1c). */
const MUSE_DEFAULT: Record<string, string> = {
  "muse-wonder-1.0": "max",
  "muse-ember-1.0": "max",
  "muse-spark-1.3": "high",
};

/** The documented model behind a canonical id on one upstream, or undefined where no row covers it. */
interface Documented {
  upstream: Upstream;
  family: string;
  claude?: ClaudeRow;
  openai?: OpenAIRow;
  gemini?: readonly string[];
}

/** Whether one of the family tables has a row for the model. */
function hasRow(provider: string, family: string): boolean {
  switch (provider) {
    case "anthropic":
      return family in CLAUDE;
    case "openai":
      return family in OPENAI;
    case "google":
      return family in GEMINI;
    case "xai":
      return family in XAI;
    case "deepseek":
      return DEEPSEEK_V4.has(family);
    case "zai":
      return GLM_53.has(family);
    case "moonshotai":
      return KIMI_K3.has(family);
    case "meta":
      return family in MUSE_DEFAULT;
    default:
      return false;
  }
}

/**
 * What the docs cover for a request: the upstream and the model's row, or undefined where the
 * upstream is undocumented or no row covers the model there. OpenRouter's rules (R1a-R1k) hold
 * for every model it serves; each direct API covers its own models.
 */
function documentedFor(upstream: Upstream | null, id: string): Documented | undefined {
  if (upstream == null) return undefined;
  const family = familyOf(id);
  const provider = providerOf(id);
  if (!hasRow(provider, family)) return undefined;
  const fits =
    upstream === "openrouter" ||
    DIRECT_UPSTREAM[provider] === upstream ||
    (provider === "anthropic" && upstream === "bedrock") ||
    (provider === "google" && upstream === "gemini-openai");
  if (!fits) return undefined;
  return {
    upstream,
    family,
    ...(provider === "anthropic" && { claude: CLAUDE[family] }),
    ...(provider === "openai" && { openai: OPENAI[family] }),
    ...(provider === "google" && { gemini: GEMINI[family] }),
  };
}

const OPENROUTER_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"]; // R1a

/**
 * The documented errors and undocumented values one request carries (L1). `priorAboveLow` says
 * an earlier turn of the conversation ran above effort low.
 */
function documentedErrors(docs: Documented, view: ThinkingView, priorAboveLow: boolean): string[] {
  switch (docs.upstream) {
    case "anthropic":
    case "bedrock":
      return docs.claude ? claudeErrors(docs.claude, docs.family, view, priorAboveLow) : [];
    case "openai":
      return docs.openai ? openaiErrors(docs.openai, view.effort) : [];
    case "gemini":
    case "gemini-openai":
      return docs.gemini ? geminiErrors(docs.gemini, docs.family, view) : [];
    case "openrouter":
      return openrouterErrors(docs, view.reasoning);
    case "xai":
      return xaiErrors(docs.family, view.effort);
    case "deepseek":
      return valueErrors("D1b reasoning_effort", view.effort, DEEPSEEK_EFFORTS).concat(
        view.thinking?.type == null || ["enabled", "disabled"].includes(text(view.thinking.type))
          ? []
          : [`D1a thinking.type ${text(view.thinking.type)}`]
      );
    case "zai":
      return valueErrors("Z1a reasoning_effort", view.effort, ["low", "high", "max"]).concat(
        view.thinking?.type === "disabled"
          ? ["Z1b thinking disabled (fails: reasoning cannot be disabled)"]
          : []
      );
    case "moonshot":
      return valueErrors("K1a reasoning_effort", view.effort, ["low", "high", "max"]).concat(
        view.thinking != null ? ["K1b a thinking field (not supported on K3)"] : []
      );
    case "meta":
      return view.effort === "none" ? ["M1b effort none (HTTP 400)"] : [];
  }
}

function valueErrors(field: string, value: unknown, documented: readonly string[]): string[] {
  return value == null || documented.includes(text(value))
    ? []
    : [`${field} ${text(value)} is undocumented`];
}

function claudeErrors(
  row: ClaudeRow,
  family: string,
  view: ThinkingView,
  priorAboveLow: boolean
): string[] {
  const errors: string[] = [];
  const effort = view.effort;
  if (effort != null) {
    if (row.efforts.length === 0)
      errors.push(`A1d effort ${text(effort)} on a model without effort`);
    else errors.push(...valueErrors(`A1 effort on ${family}:`, effort, row.efforts));
  }
  const thinking = view.thinking;
  const type = thinking?.type;
  if (thinking?.effort !== undefined) errors.push("B1d effort inside thinking (400)");
  if (thinking?.display != null && !["summarized", "omitted"].includes(text(thinking.display))) {
    errors.push(`A2a display ${text(thinking.display)}`);
  }
  switch (type) {
    case undefined:
      break;
    case "adaptive":
      if (!row.adaptive) errors.push("A3e adaptive thinking on a 4.5-or-earlier model (400)");
      break;
    case "enabled": {
      if (!row.enabled) errors.push("A3c enabled thinking on a model that rejects it (400)");
      const budget = thinking?.budget_tokens;
      if (typeof budget !== "number" || budget < 1024) errors.push("A3a budget below 1,024");
      else if (typeof view.maxTokens === "number" && budget >= view.maxTokens) {
        errors.push("A3b budget not below max_tokens");
      }
      break;
    }
    case "disabled":
      if (row.disabled === "never")
        errors.push("A4 disabled thinking on a model that rejects it (400)");
      if (row.disabled === "high-or-below" && (effort === "xhigh" || effort === "max")) {
        errors.push("A4d disabled thinking with effort above high (400)");
      }
      if (thinking?.display != null) errors.push("B1e display with disabled thinking");
      break;
    case "between_tools":
      if (!row.betweenTools) errors.push("A5d between_tools on a model other than Sonnet 5.5");
      if (!["low", "medium", "high"].includes(text(effort)))
        errors.push("A5a between_tools outside effort low..high");
      if (
        thinking?.display != null ||
        thinking?.budget_tokens != null ||
        thinking?.block_binding != null
      ) {
        errors.push("A5b between_tools with another thinking field (400)");
      }
      // A5c: "With `between_tools`, effort can't change mid-conversation"; decision on #5086:
      // an earlier turn above low changed it.
      if (priorAboveLow) errors.push("A5c between_tools after a turn above effort low");
      break;
    default:
      errors.push(`A2 thinking.type ${text(type)}`);
  }
  return errors;
}

function openaiErrors(row: OpenAIRow, effort: unknown): string[] {
  if (effort == null) return [];
  if (effort === "none" && row.rejectsNone)
    return ["O1 effort none on a model that rejects it (400)"];
  return row.efforts ? valueErrors("O1 effort", effort, row.efforts) : [];
}

function geminiErrors(levels: readonly string[], family: string, view: ThinkingView): string[] {
  const errors: string[] = [];
  if (view.gemini?.level != null && view.geminiOpenAIEffort != null) {
    errors.push("G4c reasoning_effort with thinking_config");
  }
  const level = view.gemini?.level;
  if (level != null && view.gemini?.budget != null && family.startsWith("gemini-4")) {
    errors.push("G3 thinkingLevel with thinkingBudget (400)");
  }
  if (level != null && !levels.includes(text(level))) {
    errors.push(`G1 thinkingLevel ${text(level)} is not one of ${family}'s levels`);
  }
  return errors;
}

function openrouterErrors(docs: Documented, reasoning: Fields | undefined): string[] {
  if (reasoning == null) return [];
  const errors = valueErrors("R1a effort", reasoning.effort, OPENROUTER_EFFORTS);
  if (reasoning.effort != null && reasoning.max_tokens != null)
    errors.push("R1d effort with max_tokens");
  // R1j: "Claude accepts `low`, `medium`, `high`, `xhigh`, and `max` (... `none` is rejected)".
  if (docs.claude && reasoning.effort === "none")
    errors.push("R1j effort none on Claude (rejected)");
  // R1k: `enabled: false` is Claude's `thinking: {type: "disabled"}`, which A4 says some reject.
  if (docs.claude?.disabled === "never" && reasoning.enabled === false) {
    errors.push("R1k reasoning disabled on a Claude model that rejects disabled thinking (A4)");
  }
  return errors;
}

function xaiErrors(family: string, effort: unknown): string[] {
  if (effort == null) return [];
  if (effort === "none") return ["X1c effort none (400: reasoning cannot be disabled)"];
  return valueErrors("X1a effort", effort, XAI[family] ?? []);
}

/**
 * The "off" request the docs give a model on one upstream (L4), as a test of the request, or
 * undefined where the upstream documents no off request for it. `priorAboveLow` says an earlier
 * turn of the conversation ran above effort low.
 */
function offRule(
  docs: Documented,
  priorAboveLow: boolean
): ((view: ThinkingView) => boolean) | undefined {
  switch (docs.upstream) {
    case "anthropic":
    case "bedrock": {
      const row = docs.claude;
      if (!row || row.default === "always") return undefined;
      // A5d, B1g: Sonnet 5.5's off is between_tools. Bedrock's is unconfirmed live (a limit), and
      // A5c leaves no off request after a turn above low: between_tools cannot follow it.
      if (row.betweenTools) {
        return docs.upstream === "anthropic" && !priorAboveLow
          ? (view) => view.thinking?.type === "between_tools"
          : undefined;
      }
      // A4e: `disabled` where accepted; A2c: a model off by default is off without `thinking`.
      return (view) =>
        (view.thinking?.type === "disabled" &&
          (row.disabled === "any" || row.disabled === "high-or-below")) ||
        (view.thinking == null && row.default === "off");
    }
    case "openai":
      // O1d, O1g, O1h: effort none.
      return docs.openai?.efforts?.includes("none") ? (view) => view.effort === "none" : undefined;
    case "gemini":
    case "gemini-openai":
      // G1e: minimal is the near-off level of the Gemini 3 Flash models that take it.
      return docs.gemini?.includes("minimal")
        ? (view) => view.gemini?.level === "minimal"
        : undefined;
    case "openrouter": {
      const row = docs.claude;
      if (row) {
        // R1k: Claude's off is `reasoning: {enabled: false}`; A2c: default-off models are off without it.
        if (row.default === "always" || row.betweenTools) return undefined;
        return (view) =>
          view.reasoning?.enabled === false || (view.reasoning == null && row.default === "off");
      }
      // R1b: `"effort": "none"` "Disables reasoning entirely", for models whose API takes it.
      return docs.openai?.efforts?.includes("none") || DEEPSEEK_V4.has(docs.family)
        ? (view) => view.reasoning?.effort === "none"
        : undefined;
    }
    case "deepseek":
      // D1a: thinking is on by default; `thinking: {type: "disabled"}` turns it off.
      return (view) => view.thinking?.type === "disabled";
    case "xai":
    case "zai":
    case "moonshot":
    case "meta":
      return undefined;
  }
}

/**
 * The pairs of levels the docs call equal for a model on one route (L3): two such levels may
 * send the same request.
 */
function documentedEqual(
  docs: Documented,
  route: RouteName,
  priorAboveLow: boolean
): (a: Level, b: Level) => boolean {
  const pair = (x: Level, y: Level) => (a: Level, b: Level) =>
    (a === x && b === y) || (a === y && b === x);
  const none = () => false;
  switch (docs.upstream) {
    case "anthropic":
    case "bedrock":
      // A5c with the #5086 decision: after a turn above low, Sonnet 5.5 cannot drop to
      // between_tools, so "off" runs as "low".
      return docs.claude?.betweenTools && priorAboveLow ? pair("off", "low") : none;
    case "openai":
      // O1d: on Chat Completions, GPT-6 Luna calls functions only at effort none.
      return route === "openai-chat" && docs.family === "gpt-6-luna" ? () => true : none;
    case "openrouter":
      // R1g: Claude's xhigh and max get one budget.
      if (docs.claude) return pair("xhigh", "max");
      // D1b: DeepSeek runs medium as high.
      return DEEPSEEK_V4.has(docs.family) ? pair("medium", "high") : none;
    case "xai":
      // X1b: Grok 4.5 runs xhigh as high.
      return docs.family === "grok-4.5" ? pair("high", "xhigh") : none;
    case "deepseek":
      return pair("medium", "high");
    default:
      return none;
  }
}

/**
 * Why a request that thinks would not return its thinking (L6), or undefined where it asks for it
 * or the upstream documents no field that does. `wire` is the API the body went to.
 */
function hiddenThinking(docs: Documented, wire: Wire, view: ThinkingView): string | undefined {
  switch (docs.upstream) {
    case "anthropic":
    case "bedrock": {
      // A2b: `display` defaults to `omitted` on Claude 5 and later. B1e, A5b: `disabled` and
      // `between_tools` take no `display`; neither thinks at every step.
      const type = view.thinking?.type;
      if (docs.claude?.display !== "omitted" || type === "disabled" || type === "between_tools") {
        return undefined;
      }
      return view.thinking?.display === "summarized"
        ? undefined
        : `A2b thinking ${type == null ? "by default" : text(type)} without display "summarized"`;
    }
    case "openai":
      // O2a: Responses returns a summary only when `reasoning.summary` asks for one.
      if (wire !== "openai-responses" || view.effort === "none") return undefined;
      return ["auto", "concise", "detailed"].includes(text(view.summary))
        ? undefined
        : `O2a effort ${text(view.effort ?? "default")} without reasoning.summary`;
    case "gemini":
      // G5a: thought summaries need `includeThoughts: true`.
      return view.gemini?.includeThoughts === true ? undefined : "G5a no includeThoughts: true";
    case "gemini-openai":
      // G4d: the OpenAI layer's `thinking_config` carries `include_thoughts`.
      return view.gemini?.includeThoughts === true ? undefined : "G4d no include_thoughts: true";
    case "openrouter":
      // R1e, RT: reasoning tokens come back unless `exclude` drops them.
      return view.reasoning?.exclude === true ? "R1e reasoning.exclude true" : undefined;
    case "xai":
    case "deepseek":
    case "zai":
    case "moonshot":
    case "meta":
      return undefined;
  }
}

/**
 * The value a model's thinking field runs at when the request omits it, where a docs row names
 * it (L7): Claude's effort (A1e), OpenAI's (O1d, O1e, O1g, O1h), Gemini's level (G1a, G1b, G1g),
 * Grok's effort (X1d), DeepSeek's (D1a), Kimi K3's (K1a), Muse's (M1c) and GLM 5.3's (Z1a).
 * OpenRouter names none (R1i: each model's metadata decides).
 */
function documentedDefault(docs: Documented): string | undefined {
  switch (docs.upstream) {
    case "anthropic":
    case "bedrock":
      return docs.claude?.defaultEffort;
    case "openai":
      return docs.openai?.defaultEffort;
    case "gemini":
    case "gemini-openai":
      return GEMINI_DEFAULT[docs.family];
    case "xai":
    case "deepseek":
      return "high";
    case "moonshot":
      return "max";
    case "meta":
      return MUSE_DEFAULT[docs.family];
    case "zai":
      return docs.family === "glm-5.3" ? "max" : undefined;
    case "openrouter":
      return undefined;
  }
}

/** Whether a request sets the field a default names: an effort or a Gemini thinking level. */
function setsLevelField(view: ThinkingView): boolean {
  return view.effort != null || view.gemini?.level != null || view.geminiOpenAIEffort != null;
}
// A base URL from the host moves a route, and a host key must never reach a recorded request.
const HOST_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_VERTEX_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "META_API_KEY",
  "GITHUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
];
/** Unsets the host keys for the run; the returned function puts them back. */
function withoutHostKeys(): () => void {
  const saved = HOST_KEYS.map((name) => [name, process.env[name]] as const);
  for (const name of HOST_KEYS) Reflect.deleteProperty(process.env, name);
  return () => {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  };
}

// The SDK warns about provider options it ignores; the oracle reads the body instead.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

/** The last request the SDK sent: its URL and its JSON body. */
let lastRequest: { url: string; body: unknown } | undefined;
async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body);
  return input instanceof Request ? input.clone().text() : "";
}
/** Installs the recording fetch for the run; the returned function puts the real one back. */
function withFakeFetch(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  return () => {
    globalThis.fetch = real;
  };
}
const fakeFetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const text = await bodyText(input, init);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // A non-JSON body stays text; no documented thinking field is in it.
    }
    lastRequest = { url, body };
    return new Response(
      JSON.stringify({ error: { type: "invalid_request_error", message: "oracle" } }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      }
    );
  },
  { preconnect: () => undefined }
);

const coderOauthService = {
  getValidAuth: () =>
    Promise.resolve(
      Ok({
        type: "oauth" as const,
        sessionId: "s",
        deploymentUrl: CODER_URL,
        access: "at",
        refresh: "rt",
        expires: 4_102_444_800_000,
        clientId: "c",
        clientSecret: "s",
      })
    ),
} as unknown as CoderOauthService;

/** A providers config, the route priority and the request options a send runs under. */
interface Setup {
  providers: Fields;
  routePriority: readonly string[];
  mux?: Fields;
}

/** One providers setup: a Xum root with its providers config and route priority. */
interface Env {
  factory: ProviderModelFactory;
  providers: () => ReturnType<ProviderService["getConfig"]>;
}

/**
 * One Env per setup and process: the histories of one route share their setup. Nothing writes
 * the providers file after setup, so the service's file watcher is released at once.
 */
const envs = new Map<string, Promise<Env>>();

/**
 * Every send reads providers.jsonc from a root. One temporary directory per run holds a root per
 * setup (named by its digest), in memory where Linux offers it, and the run removes it after.
 */
let roots: Promise<string> | undefined;
/** A root per setup digest, made once: setups that share a digest share the root. */
const rootsByDigest = new Map<string, Promise<string>>();
function rootsDir(): Promise<string> {
  roots ??= fsp.access("/dev/shm").then(
    () => fsp.mkdtemp(path.join("/dev/shm", "thinking-wire-")),
    () => fsp.mkdtemp(path.join(os.tmpdir(), "thinking-wire-"))
  );
  return roots;
}
/** Removes the run's roots and forgets every setup and send made over them. */
async function removeRoots(): Promise<void> {
  if (roots !== undefined) await fsp.rm(await roots, { recursive: true, force: true });
  roots = undefined;
  rootsByDigest.clear();
  envs.clear();
  ladders.clear();
}
async function makeRoot(setup: Setup, digest: string): Promise<string> {
  const root = path.join(await rootsDir(), digest);
  await fsp.mkdir(root);
  new ProvidersConfigStore(root).saveProvidersConfig(setup.providers as ProvidersConfig);
  await new Config(root).editConfig((current) => ({
    ...current,
    routePriority: [...setup.routePriority],
  }));
  return root;
}
function rootOf(setup: Setup): Promise<string> {
  const digest = createHash("sha256")
    .update(JSON.stringify(["v1", setup.providers, setup.routePriority]))
    .digest("hex")
    .slice(0, 32);
  let root = rootsByDigest.get(digest);
  if (root === undefined) {
    root = makeRoot(setup, digest);
    rootsByDigest.set(digest, root);
  }
  return root;
}

async function createEnv(setup: Setup): Promise<Env> {
  const config = new Config(await rootOf(setup));
  const store = new ProvidersConfigStore(config.rootDir);
  const providerService = new ProviderService(config, store);
  providerService.dispose();
  const factory = new ProviderModelFactory(
    config,
    providerService,
    { coderOauthService },
    undefined,
    store
  );
  return {
    factory,
    providers: () => providerService.getConfig(store.loadProvidersConfig() ?? {}),
  };
}
async function withEnv<T>(setup: Setup, run: (env: Env) => Promise<T>): Promise<T> {
  const key = JSON.stringify([setup.providers, setup.routePriority]);
  let env = envs.get(key);
  if (env === undefined) {
    env = createEnv(setup);
    envs.set(key, env);
  }
  return run(await env);
}

/** The levels the picker lists for a model with the floor lowered to "off". */
function ladderOf(env: Env, raw: string): Level[] {
  return [...getAvailableThinkingLevels(raw, "off", env.providers())];
}

/**
 * The listed levels, or every level where listing them throws. The policy's throw is for
 * thinking/policy.test.ts to judge (probe 14); a caller that skips the policy still sends each
 * level, so the laws judge those requests instead of the history failing with no verdict.
 */
function listedOrEvery(env: Env, raw: string): Level[] {
  try {
    return ladderOf(env, raw);
  } catch {
    return [...LEVELS];
  }
}

/**
 * The level the policy clamps each level to, the level a request at it runs at; each level
 * itself where clamping throws (see listedOrEvery). The clamp is policy.test.ts's to judge.
 */
function clampedOrSelf(env: Env, raw: string): Record<Level, Level> {
  return Object.fromEntries(
    LEVELS.map((level) => {
      try {
        return [level, enforceThinkingPolicy(raw, level, "off", env.providers())];
      } catch {
        return [level, level];
      }
    })
  ) as Record<Level, Level>;
}

/**
 * What one send recorded: the request's URL and settings (the body without the conversation,
 * tools and identity); or the route's refusal to build a model, which is not a send; or what
 * threw before a request went out.
 */
type Sent = { url: string; settings: Fields } | { refused: string } | { threw: string };

const CONVERSATION = new Set([
  "messages",
  "input",
  "contents",
  "system",
  "systemInstruction",
  "system_instruction",
  "tools",
  "tool_choice",
  "toolConfig",
  "instructions",
  "prompt_cache_key",
  "metadata",
  "user",
]);
function settingsOf(body: unknown): Fields {
  return Object.fromEntries(
    Object.entries(record(body) ?? {}).filter(([key]) => !CONVERSATION.has(key))
  );
}

const PROMPT: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

/** Earlier assistant turns of the conversation, as message preparation records their levels. */
function historyOf(prior: Prior): MuxMessage[] {
  return prior.map((level, index) => ({
    id: `assistant-${index}`,
    role: "assistant",
    parts: [{ type: "text", text: "ok" }],
    metadata: level === null ? {} : { thinkingLevel: level },
  }));
}

/** Send one turn of `raw` at `level` and record the request the SDK wrote. */
async function send(
  env: Env,
  raw: string,
  level: Level,
  mux: Fields | undefined,
  prior: Prior
): Promise<Sent> {
  try {
    const pinned = await env.factory.createModelWithPinnedOptions(raw, {
      thinkingLevel: level,
      providerOptions: mux as MuxProviderOptions | undefined,
      workspaceId: "oracle-workspace",
    });
    if (!pinned.success) return { refused: pinned.error.type };
    const pinnedOptions = pinned.data;
    const providerOptions = buildProviderOptions(
      pinnedOptions.optionsModelString,
      level,
      historyOf(prior),
      undefined,
      pinnedOptions.optionsMuxProviderOptions,
      "oracle-workspace",
      undefined,
      pinnedOptions.optionsProvidersConfig,
      pinnedOptions.optionsRouteProvider,
      "oracle-scope"
    );
    const headers = buildRequestHeaders(
      pinnedOptions.optionsModelString,
      pinnedOptions.optionsMuxProviderOptions,
      "oracle-workspace",
      pinnedOptions.optionsProvidersConfig,
      pinnedOptions.optionsRouteProvider
    );
    const stats =
      getModelStats(pinnedOptions.effectiveModelString) ??
      getModelStatsResolved(
        pinnedOptions.effectiveModelString,
        pinnedOptions.optionsProvidersConfig
      );
    lastRequest = undefined;
    let streamError: unknown;
    const stream = streamText({
      model: pinnedOptions.model,
      system: "You are the thinking-wire oracle.",
      messages: PROMPT,
      providerOptions: providerOptions as Parameters<typeof streamText>[0]["providerOptions"],
      headers,
      maxOutputTokens: stats?.max_output_tokens,
      maxRetries: 0,
      onError: ({ error }) => {
        streamError = error;
      },
    });
    for await (const _part of stream.fullStream) {
      // Drain: the fake fetch answers 400, which ends the stream.
    }
    const request = lastRequest as { url: string; body: unknown } | undefined;
    if (request === undefined) {
      return {
        threw: `no request was sent${streamError instanceof Error ? `: ${streamError.name}` : ""}`,
      };
    }
    return { url: request.url, settings: settingsOf(request.body) };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/**
 * The levels the picker lists for one model, the level each level runs at, and each level's
 * request, sent on first read.
 */
interface Ladder {
  ladder: Level[];
  runsAt: Record<Level, Level>;
  sendAt: (level: Level) => Promise<Sent>;
}

/**
 * Each level's request of `raw` in one setup after `prior`, sent once per process on its first
 * read and read by every law that judges it. A user picks only the listed levels, but a headless
 * caller can send one the picker does not list (branchSummary sends "off" without asking the
 * policy), so the no-throw law reads every level. Sending is deterministic, and the no-throw law
 * sends a level again itself to show it.
 */
const ladders = new Map<string, Promise<Ladder>>();
// The fake fetch records into one slot, so sends run one at a time.
let lastSend: Promise<unknown> = Promise.resolve();
function serialSend(env: Env, raw: string, level: Level, mux: Fields | undefined, prior: Prior) {
  const sent = lastSend.then(() => send(env, raw, level, mux, prior));
  lastSend = sent;
  return sent;
}
function ladderSends(setup: Setup, raw: string, prior: Prior): Promise<Ladder> {
  const key = JSON.stringify([setup, raw, prior]);
  let ladder = ladders.get(key);
  if (ladder === undefined) {
    ladder = withEnv(setup, (env) => {
      const sends = new Map<Level, Promise<Sent>>();
      const sendAt = (level: Level): Promise<Sent> => {
        let sent = sends.get(level);
        if (sent === undefined) {
          sent = serialSend(env, raw, level, setup.mux, prior);
          sends.set(level, sent);
        }
        return sent;
      };
      return Promise.resolve({
        ladder: listedOrEvery(env, raw),
        runsAt: clampedOrSelf(env, raw),
        sendAt,
      });
    });
    ladders.set(key, ladder);
  }
  return ladder;
}

/** Send `raw` at `level` after `prior` once more in its setup, past the per-process memo. */
function sendAgain(setup: Setup, raw: string, level: Level, prior: Prior): Promise<Sent> {
  return withEnv(setup, (env) => serialSend(env, raw, level, setup.mux, prior));
}
const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD_PL6 =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const DOCS =
  "The provider pages in the source key of the model above, fetched 2026-12-05 (O2a, G5a and the OpenRouter defaults on 2026-12-06); each rule names its row (A1b, R1k ...).";
const UNDOCUMENTED =
  "Copilot (no GitHub page documents a thinking field), custom providers and a Coder OpenAI-compatible instance (the user's server), and models no docs row covers (GPT-6.2's values beyond no `none`, Gemini 3.5 Flash and 2.5, grok-4-1-fast, grok-4, deepseek-chat, kimi-k2, glm-4.6) are outside it. Catalog-only ids such as grok-4.3 are not generated.";

// ---------------------------------------------------------------------------------------------
// Histories: a place to send from and the levels earlier turns recorded.
// ---------------------------------------------------------------------------------------------

/** One place to send from and the turns before it. A history is its index in WIRE_PLANS. */
interface WirePlan {
  index: number;
  cell: Cell;
  route: Route;
  prior: Prior;
}
const WIRE_PLANS: readonly WirePlan[] = CELLS.flatMap((cell) =>
  priorsFor(cell.id).map((prior) => ({ cell, route: ROUTES[cell.route], prior }))
).map((plan, index) => ({ index, ...plan }));
const priorText = (prior: Prior) =>
  prior.length === 0
    ? ""
    : ` after ${prior.map((level) => level ?? "an unrecorded turn").join(", ")}`;
const wireLabel = (plan: WirePlan) => `${plan.route.name} ${plan.cell.raw}${priorText(plan.prior)}`;
const WIRE_LABELS = WIRE_PLANS.map(wireLabel);
if (new Set(WIRE_LABELS).size !== WIRE_LABELS.length) throw new Error("duplicate wire history");
const WIRE_HISTORIES = WIRE_PLANS.map((_, index) => index);
const resolveWire = (index: number): WirePlan => WIRE_PLANS[index];
const labelWire = (index: number): string => WIRE_LABELS[index];
const setupOf = (route: Route): Setup => ({
  providers: route.providers,
  routePriority: route.routePriority,
  ...(route.mux && { mux: route.mux }),
});

/** Whether an earlier turn ran above effort low (#5086: then the effort changed). */
const priorAboveLow = (plan: WirePlan): boolean =>
  plan.prior.some((level) => level !== null && level !== "off" && level !== "low");
const docsOf = (plan: WirePlan): Documented | undefined =>
  documentedFor(plan.route.upstream(plan.cell.id, plan.cell.raw), plan.cell.id);

/**
 * The plan's ladder, the level the policy clamps each level to, and every level's request, listed
 * or not, each sent once per process (see ladderSends): a headless caller sends levels the picker
 * does not list (branchSummary sends "off" without asking the policy), the laws over listed
 * levels read the ladder, and "the level is sent" reads the clamp.
 */
async function driveWire(
  plan: WirePlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const { ladder, runsAt, sendAt } = await ladderSends(
    setupOf(plan.route),
    plan.cell.raw,
    plan.prior
  );
  observe("ladder", ladder);
  observe("runs at", runsAt);
  for (const level of LEVELS) observe(`send ${level}`, await sendAt(level));
}

// ---------------------------------------------------------------------------------------------
// Reading the trace.
// ---------------------------------------------------------------------------------------------

function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}
function ladderIn(observations: readonly Observation[]): Level[] {
  return (observed(observations, "ladder") as Level[] | undefined) ?? [];
}
/** The level a request at `level` runs at: the policy's clamp, or the level where none is recorded. */
function runsAtIn(observations: readonly Observation[], level: Level): Level {
  return (observed(observations, "runs at") as Record<Level, Level> | undefined)?.[level] ?? level;
}
/** The request one level sent, a refusal to build its model, or the first throw. */
type Read =
  | { level: Level; request?: { url: string; settings: Record<string, unknown> } }
  | { verdict: Verdict };
function readSend(observations: readonly Observation[], checkpoint: string, level: Level): Read {
  const sent = observed(observations, checkpoint) as Sent | undefined;
  if (sent === undefined)
    return {
      verdict: violation(checkpoint, "the driver recorded no send", "no throw, same request"),
    };
  if ("threw" in sent)
    return {
      verdict: violation(checkpoint, `the send threw: ${sent.threw}`, "no throw, same request"),
    };
  return "refused" in sent ? { level } : { level, request: sent };
}
/**
 * Each listed level's request, in ladder order (or every level's, in level order), or the first
 * throw's verdict.
 */
function requestsOf(
  observations: readonly Observation[],
  levels: readonly Level[] = ladderIn(observations)
):
  | { verdict: Verdict }
  | { requests: Array<{ level: Level; url: string; settings: Record<string, unknown> }> } {
  const requests: Array<{ level: Level; url: string; settings: Record<string, unknown> }> = [];
  for (const level of levels) {
    const read = readSend(observations, `send ${level}`, level);
    if ("verdict" in read) return read;
    if (read.request) requests.push({ level, ...read.request });
  }
  return { requests };
}
const fieldsText = (request: { settings: Record<string, unknown> }) =>
  canonical(thinkingFields(request.settings));

const LAW_THINKING_WIRE_DOCUMENTED_VALUES = defineLaw({
  id: "thinking-wire-documented-values",
  law: {
    statement:
      "For every model a docs row covers, every route whose upstream is documented and every level a caller can send, listed or not, the request carries only thinking values the provider documents for that model, and no value or pairing it documents as an error (budget below 1,024 or not below max_tokens, `disabled` where rejected or with effort above high, `between_tools` off Sonnet 5.5, outside low..high, with another field or after a turn above low, `minimal` where Google rejects it, `none` where the API rejects it).",
    authority: `${DOCS} providerOptions.ts geminiThinkingConfig and thinking.ts getOpenAIReasoningEffort clamp so "a caller bypassing policy cannot trigger the error"; resolveAnthropicThinkingShape omits rather than "hard-erroring"; branchSummary sends "off" without asking the policy. ${DECISION}: a Coder instance counts as its upstream; L1 adopted as written; Claude Mythos Preview follows its docs (max, no xhigh). ${LEAD}: L1 judges every level a caller can send.`,
    limits: `${UNDOCUMENTED} Gemini levels a page lists only for one API are read for both; Bedrock Claude follows the Claude API table (BA: the same per-model table).`,
  },
  resolve: resolveWire,
  model: (plan) => ({ docs: docsOf(plan), priorAboveLow: priorAboveLow(plan) }),
  driver: driveWire,
  check: (_plan, observations, expected) => {
    const read = requestsOf(observations, LEVELS);
    if ("verdict" in read) return read.verdict;
    if (expected.docs === undefined) return pass;
    for (const request of read.requests) {
      const errors = documentedErrors(
        expected.docs,
        viewOf(wireOf(request.url), request.settings),
        expected.priorAboveLow
      );
      if (errors.length > 0) {
        return violation(`send ${request.level}`, errors.join("; "), "documented values");
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// mapped names
// ---------------------------------------------------------------------------------------------

/** A mapped history is the mapping's index in MAPPINGS. */
const MAPPED_HISTORIES = MAPPINGS.map((_, index) => index);
const labelMapped = (index: number): string => `${MAPPINGS[index].kind} ${MAPPINGS[index].alias}`;

const LAW_THINKING_WIRE_MAPPED_NAMES = defineLaw({
  id: "thinking-wire-mapped-names",
  law: {
    statement:
      "For every custom name with mappedToModel, on every route that takes one (the built-in provider, OpenAI Chat Completions, a Coder instance, a custom provider), and every level both ladders list, the thinking fields of the request equal what the target model's own id sends at that level on the same route.",
    authority: `providerOptions.ts openaiReasoningOptions: "Use capabilityModel so mapped aliases (mappedToModel) inherit their target's native effort"; modelEntries.ts: "Explicit user override always wins". ${DECISION}: L2 adopted as written; mapped GPT names send reasoning on Responses.`,
    limits:
      "A level only one of the two ladders lists is not compared (the policy decides ladders). One mapped name per history, mapped to a model of the same provider.",
  },
  resolve: (index: number) => MAPPINGS[index],
  model: () => undefined,
  driver: async (mapping, observe) => {
    const setup: Setup = {
      providers: mapping.providers,
      routePriority: ["direct"],
      ...(mapping.mux && { mux: mapping.mux }),
    };
    const alias = await ladderSends(setup, mapping.alias, []);
    const target = await ladderSends(setup, mapping.target, []);
    const levels = alias.ladder.filter((level) => target.ladder.includes(level));
    observe("ladder", levels);
    for (const level of levels) {
      observe(`send ${level}`, await alias.sendAt(level));
      observe(`target ${level}`, await target.sendAt(level));
    }
  },
  check: (_mapping, observations) => {
    for (const level of ladderIn(observations)) {
      const alias = readSend(observations, `send ${level}`, level);
      if ("verdict" in alias) return alias.verdict;
      const target = readSend(observations, `target ${level}`, level);
      if ("verdict" in target) return target.verdict;
      const aliasFields = alias.request ? fieldsText(alias.request) : "(no request)";
      const targetFields = target.request ? fieldsText(target.request) : "(no request)";
      if (aliasFields !== targetFields) {
        return violation(
          `send ${level}`,
          `the mapped name sends ${aliasFields}, its target sends ${targetFields}`,
          "mapped names"
        );
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// distinct levels
// ---------------------------------------------------------------------------------------------

/**
 * Pairs outside the law: Claude 4.5 and older on Bedrock Converse sends no thinking at any level
 * (#7180), and Sonnet 5.5's "off" runs as "low" where `between_tools` cannot go.
 */
function limitPair(plan: WirePlan, docs: Documented): (a: Level, b: Level) => boolean {
  if (docs.claude && !docs.claude.adaptive && plan.route.name.startsWith("bedrock"))
    return () => true;
  const betweenToolsCannotGo = docs.upstream === "openrouter" || docs.upstream === "bedrock";
  if (docs.claude?.betweenTools && betweenToolsCannotGo) {
    return (a, b) => (a === "off" && b === "low") || (a === "low" && b === "off");
  }
  return () => false;
}

const LAW_THINKING_WIRE_DISTINCT_LEVELS = defineLaw({
  id: "thinking-wire-distinct-levels",
  law: {
    statement:
      "For every documented model and route, two listed levels send different thinking fields, unless the provider documents the two as equal for that model: Luna on Chat Completions (O1d), Sonnet 5.5 off after a turn above low (A5c), Claude via OpenRouter at xhigh and max (R1g), Grok 4.5 at xhigh and high (X1b), DeepSeek at medium and high (D1b).",
    authority: `providerOptions.ts: Claude on Bedrock gets the per-model shape (#5839) because "without it the level picker did nothing there". ${DECISION}: L3 adopted as a general rule; OpenRouter sends its documented xhigh and max; the routes where no level changes the request are limits until the thinking policy lists levels per route. ${DOCS}`,
    limits: `${UNDOCUMENTED} Claude 4.5 and older on Bedrock Converse (no thinking at any level, #7180), Luna on Chat Completions (O1d), and Sonnet 5.5's off and low where between_tools cannot go (OpenRouter, Bedrock, a Coder Bedrock instance) are outside it.`,
  },
  resolve: resolveWire,
  model: (plan) => {
    const docs = docsOf(plan);
    if (docs === undefined) return { pairs: [] as Array<[Level, Level]> };
    const equal = documentedEqual(docs, plan.route.name, priorAboveLow(plan));
    const limit = limitPair(plan, docs);
    // The level pairs the law owes distinct requests.
    const pairs = LEVELS.flatMap((a, i) =>
      LEVELS.slice(i + 1).flatMap(
        (b): Array<[Level, Level]> => (equal(a, b) || limit(a, b) ? [] : [[a, b]])
      )
    );
    return { pairs };
  },
  driver: driveWire,
  check: (_plan, observations, expected) => {
    const read = requestsOf(observations);
    if ("verdict" in read) return read.verdict;
    const byLevel = new Map(read.requests.map((request) => [request.level, fieldsText(request)]));
    for (const [a, b] of expected.pairs) {
      const fieldsA = byLevel.get(a);
      if (fieldsA !== undefined && fieldsA === byLevel.get(b)) {
        return violation(`send ${b}`, `"${a}" and "${b}" both send ${fieldsA}`, "distinct levels");
      }
    }
    return pass;
  },
});

const LAW_THINKING_WIRE_OFF_IS_OFF = defineLaw({
  id: "thinking-wire-off-is-off",
  law: {
    statement:
      'For every model whose ladder lists off and every route whose upstream documents an off request for that model, the off request is that request: `disabled` where Claude accepts it (A4e; at effort high or below on Opus 5 and Haiku 5.5, A4d), or no `thinking` on a Claude model off by default (A2c); `between_tools` on Sonnet 5.5 (A5d); effort `none` (O1d, O1g, O1h, R1b); `reasoning: {enabled: false}` for Claude on OpenRouter (R1k); `thinking: {type: "disabled"}` on DeepSeek (D1a); `minimal` on the Gemini 3 Flash models that take it (G1e).',
    authority: `thinking.ts getOpenAIReasoningEffort: omitting the effort "would silently ignore the user's off selection"; providerOptions.ts openRouterReasoning ("off must disable it explicitly") and geminiThinkingConfig ("send minimal explicitly so Xum's off setting means lowest-effort behavior"). ${DECISION}: off is off where documented; Claude off via OpenRouter is reasoning {enabled: false}. ${DOCS}`,
    limits: `${UNDOCUMENTED} Models that cannot turn thinking off list "off" only by the policy's decision. Sonnet 5.5 off on Bedrock (between_tools there is not confirmed by a live call), on OpenRouter (no documented between_tools) and after a turn above low (A5c: between_tools cannot follow an effort change) is outside it.`,
  },
  resolve: resolveWire,
  model: (plan) => {
    const docs = docsOf(plan);
    const sonnetOnBedrock = docs?.claude?.betweenTools === true && docs.upstream === "bedrock";
    return { docs: sonnetOnBedrock ? undefined : docs, priorAboveLow: priorAboveLow(plan) };
  },
  driver: driveWire,
  check: (_plan, observations, expected) => {
    const read = requestsOf(observations);
    if ("verdict" in read) return read.verdict;
    const rule = expected.docs ? offRule(expected.docs, expected.priorAboveLow) : undefined;
    const off = read.requests.find((request) => request.level === "off");
    if (rule === undefined || off === undefined) return pass;
    return rule(viewOf(wireOf(off.url), off.settings))
      ? pass
      : violation("send off", `"off" sends ${fieldsText(off)}, which thinks`, "off is off");
  },
});

const LAW_THINKING_WIRE_MONOTONE = defineLaw({
  id: "thinking-wire-monotone",
  law: {
    statement:
      "For every model and route, a higher listed level never sends less thinking: never off where a lower level thinks, never a lower effort, never a smaller budget.",
    authority: `The level order (thinking.ts THINKING_LEVELS, lowest first) and the budget ladder (ANTHROPIC_THINKING_BUDGETS: "Quick", "Standard", "Deep"). ${DECISION}: L5 adopted as a general rule.`,
    limits:
      "A level that sets no thinking field (the provider's default) is not compared. Efforts compare on the one order every documented ladder shares (none, minimal, low, medium, high, xhigh, max).",
  },
  resolve: resolveWire,
  model: () => LEVELS,
  driver: driveWire,
  check: (_plan, observations, order) => {
    const read = requestsOf(observations);
    if ("verdict" in read) return read.verdict;
    const amounts = read.requests
      .map((request) => ({
        level: request.level,
        amount: amountOf(viewOf(wireOf(request.url), request.settings)),
      }))
      .sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
    for (const [i, lower] of amounts.entries()) {
      for (const higher of amounts.slice(i + 1)) {
        if (lower.amount === undefined || higher.amount === undefined) continue;
        const less =
          (lower.amount.on && !higher.amount.on) ||
          (lower.amount.effort !== undefined &&
            higher.amount.effort !== undefined &&
            higher.amount.effort < lower.amount.effort) ||
          (lower.amount.budget !== undefined &&
            higher.amount.budget !== undefined &&
            higher.amount.budget < lower.amount.budget);
        if (less) {
          return violation(
            `send ${higher.level}`,
            `"${higher.level}" asks for less thinking (${JSON.stringify(higher.amount)}) than "${lower.level}" (${JSON.stringify(lower.amount)})`,
            "monotone"
          );
        }
      }
    }
    return pass;
  },
});

const LAW_THINKING_WIRE_THINKING_SHOWN = defineLaw({
  id: "thinking-wire-thinking-shown",
  law: {
    statement:
      'For every model and route whose upstream documents how a request asks for the thinking to come back, and every level other than off that a caller can send, listed or not, whose request thinks, the request asks for it: `includeThoughts: true` on Gemini (G5a) and `include_thoughts: true` in its OpenAI layer (G4d), `display: "summarized"` on Claude 5 and later, where `display` defaults to `omitted` (A2b), `reasoning.summary` on OpenAI Responses at any effort but `none` (O2a), and never `reasoning.exclude: true` on OpenRouter (R1e).',
    authority: `${DOCS} ${LEAD}: thinking is shown, as proposed: Xum shows the model's thinking, so a request that thinks asks for it back. ${LEAD}: PL-5 widens it, like documented values, to every level a caller can send. ${LEAD_PL6}: a user who picked off should not see thinking.`,
    limits: `${UNDOCUMENTED} No page gives such a field for xAI, DeepSeek, Z.ai, Moonshot or Meta, or states the display default of Opus 4.7, Opus 4.8 and Mythos Preview; Chat Completions has no summary field. "disabled" and "between_tools" take no display (B1e, A5b), so a level that sends one is not judged. An off request that still thinks is not judged by "thinking is shown".`,
  },
  resolve: resolveWire,
  model: docsOf,
  driver: driveWire,
  check: (_plan, observations, docs) => {
    const read = requestsOf(observations, LEVELS);
    if ("verdict" in read) return read.verdict;
    if (docs === undefined) return pass;
    for (const request of read.requests) {
      if (request.level === "off") continue;
      const wire = wireOf(request.url);
      const hidden = hiddenThinking(docs, wire, viewOf(wire, request.settings));
      if (hidden !== undefined) {
        return violation(`send ${request.level}`, hidden, "thinking is shown");
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// the level is sent
// ---------------------------------------------------------------------------------------------

/**
 * What a plan's requests must set at every level the policy clamps above off: the default an
 * effort or Gemini level must not fall back to (undefined where no row names one), and whether
 * the request must set `thinking` (A2c: a Claude model off by default does not think without it).
 * Undefined where no row covers the plan, or where no level sends thinking (Claude 4.5 and older
 * on Bedrock Converse, #7180).
 */
interface SentRule {
  fallback?: string;
  needsThinking: boolean;
}
function sentRule(plan: WirePlan): SentRule | undefined {
  const docs = docsOf(plan);
  if (docs === undefined) return undefined;
  if (docs.claude?.adaptive === false && plan.route.name.startsWith("bedrock")) return undefined;
  return {
    fallback: documentedDefault(docs),
    // OpenRouter decides per model whether a request without reasoning thinks (R1i).
    needsThinking:
      docs.claude?.default === "off" &&
      (docs.upstream === "anthropic" || docs.upstream === "bedrock"),
  };
}
const thinks = (view: ThinkingView): boolean =>
  view.thinking?.type === "enabled" || view.thinking?.type === "adaptive";

const LAW_THINKING_WIRE_LEVEL_SENT = defineLaw({
  id: "thinking-wire-level-sent",
  law: {
    statement:
      "For every model and route whose docs row names the default of the model's effort or Gemini thinking level, every level a caller can send, listed or not and off included, sets the field unless the policy clamps it to off or to that default (the level the request runs at): Claude's effort (A1e: medium on Opus 5.6, Sonnet 5.6, Opus 5.5 and Haiku 5.5, high on the others), OpenAI's (medium on GPT-6 Luna, GPT-6.1 Sol, GPT-5.6 and GPT-5.5: O1d, O1e, O1g, O1h), Gemini's level (G1a, G1b, G1g), Grok's effort (high, X1d), DeepSeek's (high, D1a), Kimi K3's (max, K1a), Muse's (max on Wonder and Ember, high on Spark, M1c) and GLM 5.3's (max, Z1a). For every Claude model whose docs row says a request without `thinking` does not think (A2c), on the Claude API and Bedrock, every level a caller can send that the policy clamps to a level other than off sets `thinking`.",
    authority: `${DOCS} ${LEAD}: PL-3 adopted for the routes where a docs row names the default. ${LEAD}: PL-5 widens it to every level a caller can send, judged at the level the policy clamps it to, so a level that runs at the default may leave the field out (Kimi K3 without an effort runs at max, K1a). ${LEAD_PL6}: PL-6a adopted (a Claude model off by default sets \`thinking\` at every level the policy clamps above off) and PL-6b adopted (off is judged at the level the policy clamps it to, like every other level).`,
    limits: `${UNDOCUMENTED} OpenRouter names no default (R1i: each model's metadata decides), and no page names one for GPT-6.2, GPT-6 Astra, Gemini 3.7 Flash or GLM 5.3 Flash. Claude 4.5 and older on Bedrock Converse send no thinking at any level (#7180), and OpenRouter decides per model whether a request without reasoning thinks (R1i). Off that the policy keeps as off is judged by "off is off", and the value a field takes by "documented values", "distinct levels" and "monotone". The clamp is the policy's (policy.test.ts judges it, probe 14).`,
  },
  resolve: resolveWire,
  model: sentRule,
  driver: driveWire,
  check: (_plan, observations, rule) => {
    const read = requestsOf(observations, LEVELS);
    if ("verdict" in read) return read.verdict;
    if (rule === undefined) return pass;
    for (const request of read.requests) {
      const runsAt = runsAtIn(observations, request.level);
      if (runsAt === "off") continue;
      const view = viewOf(wireOf(request.url), request.settings);
      if (rule.needsThinking && !thinks(view)) {
        return violation(
          `send ${request.level}`,
          `"${request.level}" runs at "${runsAt}" but sets no \`thinking\`, so it does not think (A2c)`,
          "the level is sent"
        );
      }
      if (rule.fallback !== undefined && runsAt !== rule.fallback && !setsLevelField(view)) {
        return violation(
          `send ${request.level}`,
          `"${request.level}" runs at "${runsAt}" but sets no effort or level, so it runs at the default "${rule.fallback}"`,
          "the level is sent"
        );
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// between_tools by route
// ---------------------------------------------------------------------------------------------

/**
 * Whether the plan's route takes `between_tools`: it reaches the Claude API verbatim, through
 * the built-in Anthropic provider or a Coder instance typed anthropic. Every other route fails
 * closed (anthropicBetweenToolsRouteAvailable's contract).
 */
const takesBetweenTools = (plan: WirePlan): boolean =>
  plan.route.upstream(plan.cell.id, plan.cell.raw) === "anthropic";

const LAW_THINKING_WIRE_BETWEEN_TOOLS_ROUTE = defineLaw({
  id: "thinking-wire-between-tools-route",
  law: {
    statement:
      'For every request, `thinking: {type: "between_tools"}` is sent only where anthropicBetweenToolsRouteAvailable says the route takes it: the Claude API through the built-in Anthropic provider or a Coder instance typed anthropic.',
    authority: `providerOptions.ts anthropicBetweenToolsRouteAvailable: between_tools "must reach the API verbatim", which the direct anthropic route and an anthropic-typed Coder instance do; "Everything else fails closed". ${LEAD}: PL-4 adopted; the same model resolves the same way whatever its id form.`,
    limits:
      "Whether Bedrock itself accepts `between_tools` is not confirmed by a live call: the law binds Xum to its own route table, not to Bedrock. Mapped names are judged by mapped names.",
  },
  resolve: resolveWire,
  model: takesBetweenTools,
  driver: driveWire,
  check: (_plan, observations, takes) => {
    const read = requestsOf(observations, LEVELS);
    if ("verdict" in read) return read.verdict;
    if (takes) return pass;
    const sent = read.requests.find(
      (request) => viewOf(wireOf(request.url), request.settings).thinking?.type === "between_tools"
    );
    return sent === undefined
      ? pass
      : violation(
          `send ${sent.level}`,
          `"${sent.level}" sends between_tools on a route that does not take it`,
          "between_tools by route"
        );
  },
});

// ---------------------------------------------------------------------------------------------
// no throw, same request
// ---------------------------------------------------------------------------------------------

/**
 * The level a history sends a second time. One per history keeps the oracle fast; the level
 * rotates with the history's index, so each route's ids are sent again at every level.
 */
const againLevel = (plan: WirePlan): Level => LEVELS[plan.index % LEVELS.length];

const LAW_THINKING_WIRE_NO_THROW_SAME_REQUEST = defineLaw({
  id: "thinking-wire-no-throw-same-request",
  law: {
    statement:
      "For every model id, route and level, listed or not, building and sending the request never throws, and sending the same inputs again gives the same thinking fields.",
    authority: `${DECISION}: L6 adopted as written.`,
    limits:
      "A route that refuses to build a model (a missing key, an unknown Coder model) is not a throw. Each history sends one level twice, the level rotating across histories, and the two sends share one providers setup and process.",
  },
  resolve: resolveWire,
  model: againLevel,
  driver: async (plan, observe) => {
    const setup = setupOf(plan.route);
    const { sendAt } = await ladderSends(setup, plan.cell.raw, plan.prior);
    for (const level of LEVELS) observe(`send ${level}`, await sendAt(level));
    const again = againLevel(plan);
    observe(`again ${again}`, await sendAgain(setup, plan.cell.raw, again, plan.prior));
  },
  check: (_plan, observations, again) => {
    for (const level of LEVELS) {
      const read = readSend(observations, `send ${level}`, level);
      if ("verdict" in read) return read.verdict;
    }
    const first = readSend(observations, `send ${again}`, again);
    const second = readSend(observations, `again ${again}`, again);
    if ("verdict" in first) return first.verdict;
    if ("verdict" in second) return second.verdict;
    const firstFields = first.request ? fieldsText(first.request) : "(refused)";
    const secondFields = second.request ? fieldsText(second.request) : "(refused)";
    return firstFields === secondFields
      ? pass
      : violation(
          `again ${again}`,
          `sent ${firstFields}, then ${secondFields}`,
          "no throw, same request"
        );
  },
});

// --- The properties ---------------------------------------------------------------------------

// The fake fetch and the unset host keys hold only while a case runs; the roots outlive the cases
// of one run (setups are shared) and go with it.
afterAll(removeRoots);
async function isolated<T>(run: () => Promise<T>): Promise<T> {
  const restoreKeys = withoutHostKeys();
  const restoreFetch = withFakeFetch();
  try {
    return await run();
  } finally {
    restoreFetch();
    restoreKeys();
  }
}

/** A wire law with its model's type closed over, so laws with different models share one list. */
const wireLaw = <E>(spec: LawSpec<WirePlan, E>) => ({
  id: spec.id,
  verdict: (history: number) => judge(spec, history),
});
const WIRE_LAWS = [
  wireLaw(LAW_THINKING_WIRE_DOCUMENTED_VALUES),
  wireLaw(LAW_THINKING_WIRE_DISTINCT_LEVELS),
  wireLaw(LAW_THINKING_WIRE_OFF_IS_OFF),
  wireLaw(LAW_THINKING_WIRE_MONOTONE),
  wireLaw(LAW_THINKING_WIRE_THINKING_SHOWN),
  wireLaw(LAW_THINKING_WIRE_LEVEL_SENT),
  wireLaw(LAW_THINKING_WIRE_BETWEEN_TOOLS_ROUTE),
  wireLaw(LAW_THINKING_WIRE_NO_THROW_SAME_REQUEST),
];

const wireProperty = property(gen.int(0, WIRE_HISTORIES.length - 1), async (history) => {
  await isolated(async () => {
    for (const law of WIRE_LAWS) {
      expect(await law.verdict(history), `${law.id}: ${labelWire(history)}`).toBeUndefined();
    }
  });
});

propTest(
  "every level a user can send becomes the thinking fields the provider documents, on every route",
  { seed: 1, maxRuns: 1, timeout: 120_000 },
  WIRE_HISTORIES.reduce((p, history) => p.example([history]), wireProperty)
);

const mappedProperty = property(gen.int(0, MAPPED_HISTORIES.length - 1), async (history) => {
  await isolated(async () => {
    expect(
      await judge(LAW_THINKING_WIRE_MAPPED_NAMES, history),
      `${LAW_THINKING_WIRE_MAPPED_NAMES.id}: ${labelMapped(history)}`
    ).toBeUndefined();
  });
});

propTest(
  "a custom name mapped to a model sends that model's thinking fields at every listed level",
  { seed: 1, maxRuns: 1, timeout: 60_000 },
  MAPPED_HISTORIES.reduce((p, history) => p.example([history]), mappedProperty)
);
