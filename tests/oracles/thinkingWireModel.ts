/**
 * The model of the thinking-wire oracle (thinkingWire.oracle.ts): the route table its histories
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
export const LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type Level = (typeof LEVELS)[number];

/** A value read from a request body: JSON, so objects are plain records. */
type Json = unknown;
export type Fields = Record<string, Json>;

/** A body value as text: a string as it is, anything else as its JSON. */
export function text(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function record(value: Json): Fields | undefined {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

// ---------------------------------------------------------------------------------------------
// The model ids the histories pick: Xum's known and retired models, the ids its thinking rules
// name, and snapshot forms of them. Each is the canonical `provider:model` id a user selects.
// ---------------------------------------------------------------------------------------------

export const MODELS: readonly string[] = [
  "anthropic:claude-fable-5-2",
  "anthropic:claude-fable-5-1",
  "anthropic:claude-fable-5",
  "anthropic:claude-mythos-5-2",
  "anthropic:claude-mythos-5-1",
  "anthropic:claude-mythos-preview",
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

export function providerOf(id: string): string {
  return id.slice(0, id.indexOf(":"));
}
export function bareOf(id: string): string {
  return id.slice(id.indexOf(":") + 1);
}
/** The model a snapshot id serves: the id without its date. */
export function familyOf(id: string): string {
  return bareOf(id).replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

// ---------------------------------------------------------------------------------------------
// The route table: the providers config, route priority and request options of each route, the
// raw model strings a user picks there for a canonical id, and the upstream API the request
// reaches. A Coder instance counts as its upstream (decision by Thomas Kosiewski (GitHub
// ThomasK33), 2026-12-06): its type names the API behind the gateway.
// ---------------------------------------------------------------------------------------------

export type Upstream =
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

export const CODER_URL = "https://coder.example.com";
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

export type RouteName =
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

export interface Route {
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

export const ROUTES: readonly Route[] = [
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
export type Prior = readonly (Level | null)[];
/**
 * The earlier turns a history sends after. Only Claude Sonnet 5.5's request depends on them
 * (A5c: between_tools only while the effort stayed pinned), so its cells take each kind of
 * earlier turn and the others take none. Its dated snapshot reads the same rule, so the
 * snapshot's cells take none either: they show that the snapshot is read as Sonnet 5.5.
 */
const SONNET_PRIORS: readonly Prior[] = [[], ["off"], ["low"], [null], ["high"], ["low", "medium"]];
export function priorsFor(id: string): readonly Prior[] {
  return id === "anthropic:claude-sonnet-5-5" ? SONNET_PRIORS : [[]];
}

/** One place a history can send from: a route, a canonical model id and the raw string. */
export interface Cell {
  route: number;
  id: string;
  raw: string;
}
export const CELLS: readonly Cell[] = ROUTES.flatMap((route, index) =>
  MODELS.flatMap((id) => route.raw(id).map((raw) => ({ route: index, id, raw })))
);
export function cellIndex(routeName: RouteName, raw: string): number {
  const index = CELLS.findIndex(
    (cell) => ROUTES[cell.route].name === routeName && cell.raw === raw
  );
  if (index < 0) throw new Error(`no cell ${routeName} ${raw}`);
  return index;
}

// ---------------------------------------------------------------------------------------------
// Mapped names: a custom model name with `mappedToModel`, on each route that takes one. The
// target is the same route's raw string for the model's own id.
// ---------------------------------------------------------------------------------------------

export type MappingKind = "built-in" | "openai-chat" | "coder" | "custom";
export interface Mapping {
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
export const MAPPINGS: readonly Mapping[] = MODELS.flatMap(mappingsFor);
export function mappingIndex(kind: MappingKind, id: string): number {
  const index = MAPPINGS.findIndex((mapping) => mapping.kind === kind && mapping.id === id);
  if (index < 0) throw new Error(`no mapping ${kind} ${id}`);
  return index;
}

// ---------------------------------------------------------------------------------------------
// Reading a request body. The driver records the request settings (the body without the
// conversation, tools and identity); these read the fields the providers document for thinking.
// ---------------------------------------------------------------------------------------------

export type Wire =
  | "anthropic-messages"
  | "bedrock-converse"
  | "openai-responses"
  | "chat-completions"
  | "gemini"
  | "other";

export function wireOf(url: string): Wire {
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
export function thinkingFields(settings: Fields): Fields {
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
export function canonical(value: Json): string {
  return JSON.stringify(value, (_key, inner: Json) => {
    const fields = record(inner);
    return fields
      ? Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)))
      : inner;
  });
}

/** The documented thinking fields of one request, wherever its wire puts them. */
export interface ThinkingView {
  /** `thinking` (Anthropic, Bedrock, DeepSeek, Z.ai). */
  thinking?: Fields;
  /** `output_config.effort`, `reasoning.effort` or `reasoning_effort`. */
  effort?: Json;
  /** OpenRouter's unified `reasoning`. */
  reasoning?: Fields;
  /** Gemini's thinking config, native or in the OpenAI layer's `extra_body.google`. */
  gemini?: { level?: Json; budget?: Json; includeThoughts?: Json };
  /** OpenAI Responses' `reasoning.summary`. */
  summary?: Json;
  /** `reasoning_effort` beside the OpenAI layer's thinking config. */
  geminiOpenAIEffort?: Json;
  maxTokens?: Json;
}

export function viewOf(wire: Wire, settings: Fields): ThinkingView {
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
export interface Amount {
  on: boolean;
  effort?: number;
  budget?: number;
}
export function amountOf(view: ThinkingView): Amount | undefined {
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
export interface Documented {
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
export function documentedFor(upstream: Upstream | null, id: string): Documented | undefined {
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
export function documentedErrors(
  docs: Documented,
  view: ThinkingView,
  priorAboveLow: boolean
): string[] {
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

function valueErrors(field: string, value: Json, documented: readonly string[]): string[] {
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

function openaiErrors(row: OpenAIRow, effort: Json): string[] {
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

function xaiErrors(family: string, effort: Json): string[] {
  if (effort == null) return [];
  if (effort === "none") return ["X1c effort none (400: reasoning cannot be disabled)"];
  return valueErrors("X1a effort", effort, XAI[family] ?? []);
}

/**
 * The "off" request the docs give a model on one upstream (L4), as a test of the request, or
 * undefined where the upstream documents no off request for it. `priorAboveLow` says an earlier
 * turn of the conversation ran above effort low.
 */
export function offRule(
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
export function documentedEqual(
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
export function hiddenThinking(
  docs: Documented,
  wire: Wire,
  view: ThinkingView
): string | undefined {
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
export function documentedDefault(docs: Documented): string | undefined {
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
export function setsLevelField(view: ThinkingView): boolean {
  return view.effort != null || view.gemini?.level != null || view.geminiOpenAIEffort != null;
}
