/**
 * This oracle owns the thinking wire: the level a user picks for a model becomes thinking fields
 * of the HTTP request, on the route the request takes, that the provider documents for that
 * model. It reads the body the AI SDK wrote, and owns the thinking helpers of
 * `src/common/utils/ai/providerOptions.ts`, the effort tables of `src/common/types/thinking.ts`
 * and `resolveBetweenToolsThinkingLevel`.
 *
 * ```ts
 * send("anthropic:claude-haiku-5-5", "off") // → thinking {type: "disabled"}, output_config.effort "low"
 * send("openai:team-sol", "max") // → the reasoning openai:gpt-6.2-sol sends at max, when team-sol maps to it
 * send("openrouter:openai/gpt-6.2-sol", "xhigh") // → reasoning.effort "xhigh", not what "high" sends
 * send("openrouter:anthropic/claude-haiku-5-5", "off") // → reasoning {enabled: false}
 * send("google:gemini-3.7-flash", "off") // → never thinkingLevel "minimal", which Google rejects
 * ```
 *
 * A custom name `team-sol` with `mappedToModel: "openai:gpt-6.2-sol"` gets the effort in its
 * provider options at every level, so why does its request run at the model's default? The
 * OpenAI SDK decides from the wire model id whether a model reasons, and drops the whole
 * `reasoning` object for an id it does not know. Only the body shows that, so the oracle reads
 * the body.
 *
 * Three parts make the behavior. The route decides which documented API the request reaches: a
 * provider's own API, Bedrock, OpenRouter, a Coder instance (which counts as the upstream its type
 * names), or an upstream no page documents (Copilot, a custom provider's server). The docs table
 * says, per upstream and model, which values the thinking fields take, which values and pairings
 * are errors, which request turns thinking off, and which levels the provider runs alike. The
 * body reader finds those fields in each wire's body.
 *
 * For every model a docs row covers, every route whose upstream is documented and every listed
 * level, the body carries only thinking values the provider documents for that model and no
 * value or pairing it documents as an error ("documented values"). For every custom name with
 * `mappedToModel`, on every route that takes one, and every listed level, the thinking fields
 * equal what the target model's own id sends at that level on the same route ("mapped names").
 * For every documented model and route, two listed levels send different thinking fields unless
 * the provider documents the two as equal for that model ("distinct levels"). For every model
 * whose ladder lists "off" and every route whose upstream documents an off request for it, "off"
 * sends that request: `disabled` where Claude accepts it, `between_tools` on Sonnet 5.5, effort
 * `none`, `reasoning: {enabled: false}` for Claude on OpenRouter, `thinking: {type: "disabled"}`
 * on DeepSeek, `minimal` on the Gemini 3 Flash models that take it ("off is off"). For every model
 * and route, a higher listed level never sends less thinking: never off where a lower level
 * thinks, never a lower effort, never a smaller budget ("monotone"). Building and sending never
 * throws, and the same inputs give the same thinking fields ("no throw, same request").
 *
 * The model is that docs table and a route table, both in `thinkingWireModel.ts`, written from the
 * providers' pages with no Xum code. A history picks a route, a model id (known, retired, named by
 * a thinking rule, or a snapshot form of one) and the raw string a user picks there, and the
 * levels earlier turns recorded. Mapped histories put a custom name on the built-in provider,
 * Chat Completions, a Coder instance and a custom provider. The driver sends every listed level
 * through the factory and `buildProviderOptions` into the real SDK against a fake fetch, and
 * records the body; the ladder it reads is the policy's (the thinking-policy oracle judges it).
 *
 * Limits: no page documents Copilot's or a custom provider's thinking fields, so those routes (and
 * a Coder OpenAI-compatible instance) are outside the first, third and fourth laws, as are the
 * rows the docs leave open (GPT-6.2's values beyond "no `none`", Gemini 3.5 Flash, Gemini 2.5,
 * `grok-4-1-fast`, `grok-4`, `deepseek-chat`, `kimi-k2`). No level changes the request for Claude
 * 4.5 and older on Bedrock, which sends no thinking (#7180), and Luna on Chat Completions calls
 * tools only at `none`; Sonnet 5.5's "off" runs as "low" where `between_tools` cannot go
 * (OpenRouter documents none, and Bedrock's is not confirmed by a live call), so those pairs are
 * outside the third law, and Sonnet 5.5 "off" on Bedrock outside the fourth. Catalog-only ids
 * (`grok-4.3`, Azure or Fireworks names) are not generated. One turn's history holds only the
 * levels earlier turns recorded.
 */

import fc from "fast-check";
import { oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import {
  CELLS,
  LEVELS,
  MAPPINGS,
  ROUTES,
  amountOf,
  canonical,
  cellIndex,
  documentedEqual,
  documentedErrors,
  documentedFor,
  familyOf,
  mappingIndex,
  offRule,
  thinkingFields,
  viewOf,
  wireOf,
  type Cell,
  type Documented,
  type Level,
  type Mapping,
  type Route,
  type RouteName,
} from "./thinkingWireModel";
import { ladderOf, send, withEnv, type Sent } from "./thinkingWireDriver";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DOCS =
  "The provider pages in thinkingWireModel.ts's source key, fetched 2026-12-05; each rule names its row (A1b, R1k ...).";
const UNDOCUMENTED =
  "Copilot (no GitHub page documents a thinking field), custom providers and a Coder OpenAI-compatible instance (the user's server), and models no docs row covers (GPT-6.2's values beyond no `none`, Gemini 3.5 Flash and 2.5, grok-4-1-fast, grok-4, deepseek-chat, kimi-k2) are outside it. Catalog-only ids such as grok-4.3 are not generated.";

// ---------------------------------------------------------------------------------------------
// Histories: a place to send from and the levels earlier turns recorded.
// ---------------------------------------------------------------------------------------------

interface WireHistory {
  cell: number;
  prior: Level[];
}
interface WirePlan {
  cell: Cell;
  route: Route;
  prior: readonly Level[];
}
const wireHistory: fc.Arbitrary<WireHistory> = fc.record({
  cell: fc.nat({ max: CELLS.length - 1 }),
  prior: fc.array(fc.constantFrom(...LEVELS), { maxLength: 2 }),
});
const resolveWire = (history: WireHistory): WirePlan => ({
  cell: CELLS[history.cell],
  route: ROUTES[CELLS[history.cell].route],
  prior: history.prior,
});
/** A history that sends `raw` on `route` after turns at `prior`. */
const at =
  (route: RouteName, raw: string, prior: Level[] = []) =>
  (): WireHistory => ({
    cell: cellIndex(route, raw),
    prior,
  });

/** Whether an earlier turn ran above effort low (#5086: then the effort changed). */
const priorAboveLow = (plan: WirePlan): boolean =>
  plan.prior.some((level) => level !== "off" && level !== "low");
const docsOf = (plan: WirePlan): Documented | undefined =>
  documentedFor(plan.route.upstream(plan.cell.id, plan.cell.raw), plan.cell.id);

/** Every listed level of the plan's model, sent once (twice with `again`). */
async function driveLadder(
  plan: WirePlan,
  observe: (checkpoint: string, value: unknown) => void,
  again = false
): Promise<void> {
  await withEnv(plan.route, async (env) => {
    const ladder = ladderOf(env, plan.cell.raw);
    observe("ladder", ladder);
    for (const level of ladder) {
      observe(`send ${level}`, await send(env, plan.cell.raw, level, plan.route.mux, plan.prior));
      if (again)
        observe(
          `again ${level}`,
          await send(env, plan.cell.raw, level, plan.route.mux, plan.prior)
        );
    }
  });
}
const driveWire = (plan: WirePlan, observe: (checkpoint: string, value: unknown) => void) =>
  driveLadder(plan, observe);

// ---------------------------------------------------------------------------------------------
// Reading the trace.
// ---------------------------------------------------------------------------------------------

function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}
function ladderIn(observations: readonly Observation[]): Level[] {
  return (observed(observations, "ladder") as Level[] | undefined) ?? [];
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
/** Each listed level's request, in ladder order, or the first throw's verdict. */
function requestsOf(
  observations: readonly Observation[]
):
  | { verdict: Verdict }
  | { requests: { level: Level; url: string; settings: Record<string, unknown> }[] } {
  const requests: { level: Level; url: string; settings: Record<string, unknown> }[] = [];
  for (const level of ladderIn(observations)) {
    const read = readSend(observations, `send ${level}`, level);
    if ("verdict" in read) return read;
    if (read.request) requests.push({ level, ...read.request });
  }
  return { requests };
}
const fieldsText = (request: { settings: Record<string, unknown> }) =>
  canonical(thinkingFields(request.settings));

// ---------------------------------------------------------------------------------------------
// The states the laws need, each a predicate on the plan.
// ---------------------------------------------------------------------------------------------

type StateTable = Record<string, (plan: WirePlan) => boolean>;
const is = (route: RouteName, raw: string) => (plan: WirePlan) =>
  plan.route.name === route && plan.cell.raw === raw;
const reachedIn = (table: StateTable) => (plan: WirePlan) =>
  Object.entries(table).flatMap(([name, entered]) => (entered(plan) ? [name] : []));

// ---------------------------------------------------------------------------------------------
// documented values
// ---------------------------------------------------------------------------------------------

const DOCUMENTED_STATES: StateTable = {
  "Gemini 3.7 Flash": (plan) =>
    familyOf(plan.cell.id) === "gemini-3.7-flash" && docsOf(plan) != null,
  "a Claude Opus 4 snapshot": (plan) => plan.cell.id === "anthropic:claude-opus-4-20250514",
  "Claude Mythos Preview": (plan) => familyOf(plan.cell.id) === "claude-mythos-preview",
  "Claude on OpenRouter": (plan) =>
    plan.route.upstream(plan.cell.id, plan.cell.raw) === "openrouter" &&
    plan.cell.id.startsWith("anthropic:"),
  "Sonnet 5.5 after a turn above low": (plan) =>
    familyOf(plan.cell.id) === "claude-sonnet-5-5" && priorAboveLow(plan),
  "Claude on Bedrock Converse": (plan) => plan.route.name.startsWith("bedrock"),
  "Gemini's OpenAI layer": (plan) =>
    plan.route.upstream(plan.cell.id, plan.cell.raw) === "gemini-openai",
  "Gemini thinking level": (plan) => is("direct", "google:gemini-4-neon")(plan),
};

oracleProperty({
  id: "thinking-wire-documented-values",
  // Every law reads the whole thinking wire, so each owns the same thinking helpers.
  // buildProviderOptions itself is not owned: no law reads its service-tier or cache-key fields.
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      "For every model a docs row covers, every route whose upstream is documented and every listed level, the request carries only thinking values the provider documents for that model, and no value or pairing it documents as an error (budget below 1,024 or not below max_tokens, `disabled` where rejected or with effort above high, `between_tools` off Sonnet 5.5, outside low..high, with another field or after a turn above low, `minimal` where Google rejects it, `none` where the API rejects it).",
    authority: `${DOCS} providerOptions.ts geminiThinkingConfig and thinking.ts getOpenAIReasoningEffort clamp so "a caller bypassing policy cannot trigger the error"; resolveAnthropicThinkingShape omits rather than "hard-erroring". ${DECISION}: a Coder instance counts as its upstream; L1 adopted as written; Claude Mythos Preview follows its docs (max, no xhigh).`,
    limits: `${UNDOCUMENTED} Gemini levels a page lists only for one API are read for both; Bedrock Claude follows the Claude API table (BA: the same per-model table).`,
  },
  histories: {
    arbitrary: wireHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(DOCUMENTED_STATES),
    constructed: [
      {
        name: "Gemini 3.7 Flash on the Gemini API",
        enters: ["Gemini 3.7 Flash"],
        build: at("direct", "google:gemini-3.7-flash"),
      },
      {
        name: "Gemini 3.7 Flash on Vertex",
        enters: ["Gemini 3.7 Flash"],
        build: at("vertex", "google-vertex:gemini-3.7-flash"),
      },
      {
        name: "Gemini 3.7 Flash through a Coder instance",
        enters: ["Gemini 3.7 Flash", "Gemini's OpenAI layer"],
        build: at("coder", "coder:prod-google/gemini-3.7-flash"),
      },
      {
        name: "a Claude Opus 4 snapshot",
        enters: ["a Claude Opus 4 snapshot"],
        build: at("direct", "anthropic:claude-opus-4-20250514"),
      },
      {
        name: "Claude Mythos Preview",
        enters: ["Claude Mythos Preview"],
        build: at("direct", "anthropic:claude-mythos-preview"),
      },
      {
        name: "Haiku 5.5 on OpenRouter",
        enters: ["Claude on OpenRouter"],
        build: at("openrouter", "openrouter:anthropic/claude-haiku-5-5"),
      },
      {
        name: "Sonnet 5.5 after a medium turn",
        enters: ["Sonnet 5.5 after a turn above low"],
        build: at("direct", "anthropic:claude-sonnet-5-5", ["medium"]),
      },
      {
        name: "Sonnet 5.5 on Bedrock",
        enters: ["Claude on Bedrock Converse"],
        build: at("bedrock", "bedrock:us.anthropic.claude-sonnet-5-5"),
      },
      {
        name: "Gemini 4 Neon on the Gemini API",
        enters: ["Gemini thinking level"],
        build: at("direct", "google:gemini-4-neon"),
      },
    ],
  },
  resolve: resolveWire,
  reached: reachedIn(DOCUMENTED_STATES),
  model: (plan) => ({ docs: docsOf(plan), priorAboveLow: priorAboveLow(plan) }),
  driver: driveWire,
  check: (_plan, observations, expected) => {
    const read = requestsOf(observations);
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
  calibrations: [
    {
      name: "a planted minimal on Gemini 4 Neon",
      law: "documented values",
      history: { constructed: "Gemini 4 Neon on the Gemini API" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "send low"
            ? {
                ...observation,
                value: plantedGemini(observation.value as Sent, "minimal"),
              }
            : observation
        ),
    },
  ],
});

function plantedGemini(sent: Sent, level: string): Sent {
  if (!("settings" in sent)) return sent;
  return {
    ...sent,
    settings: {
      ...sent.settings,
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: level } },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// mapped names
// ---------------------------------------------------------------------------------------------

interface MappedHistory {
  mapping: number;
}
const mappedHistory: fc.Arbitrary<MappedHistory> = fc.record({
  mapping: fc.nat({ max: MAPPINGS.length - 1 }),
});
const mappedTo = (kind: Mapping["kind"], id: string) => (): MappedHistory => ({
  mapping: mappingIndex(kind, id),
});

const MAPPED_STATES: Record<string, (mapping: Mapping) => boolean> = {
  "a mapped GPT on Responses": (mapping) =>
    mapping.kind === "built-in" && mapping.id.startsWith("openai:gpt-"),
  "a mapped name on a Coder instance": (mapping) => mapping.kind === "coder",
  "a mapped name on a custom provider": (mapping) => mapping.kind === "custom",
  "a mapped name on Chat Completions": (mapping) => mapping.kind === "openai-chat",
};

oracleProperty({
  id: "thinking-wire-mapped-names",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      "For every custom name with mappedToModel, on every route that takes one (the built-in provider, OpenAI Chat Completions, a Coder instance, a custom provider), and every level both ladders list, the thinking fields of the request equal what the target model's own id sends at that level on the same route.",
    authority: `providerOptions.ts openaiReasoningOptions: "Use capabilityModel so mapped aliases (mappedToModel) inherit their target's native effort"; modelEntries.ts: "Explicit user override always wins". ${DECISION}: L2 adopted as written; mapped GPT names send reasoning on Responses.`,
    limits:
      "A level only one of the two ladders lists is not compared (the policy decides ladders). One mapped name per history, mapped to a model of the same provider.",
  },
  histories: {
    arbitrary: mappedHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(MAPPED_STATES),
    constructed: [
      {
        name: "a mapped GPT-6.2 Sol",
        enters: ["a mapped GPT on Responses"],
        build: mappedTo("built-in", "openai:gpt-6.2-sol"),
      },
      {
        name: "a mapped GPT-6 Luna on Coder",
        enters: ["a mapped name on a Coder instance"],
        build: mappedTo("coder", "openai:gpt-6-luna"),
      },
      {
        name: "a mapped GPT-6.2 Sol on a custom Responses provider",
        enters: ["a mapped name on a custom provider"],
        build: mappedTo("custom", "openai:gpt-6.2-sol"),
      },
      {
        name: "a mapped GPT-5.5 on Chat Completions",
        enters: ["a mapped name on Chat Completions"],
        build: mappedTo("openai-chat", "openai:gpt-5.5"),
      },
    ],
  },
  resolve: (history) => MAPPINGS[history.mapping],
  reached: (mapping) =>
    Object.entries(MAPPED_STATES).flatMap(([name, entered]) => (entered(mapping) ? [name] : [])),
  // The target's own request is the expected one: the model only pairs each level with it.
  model: () => undefined,
  driver: async (mapping, observe) => {
    await withEnv({ providers: mapping.providers, routePriority: ["direct"] }, async (env) => {
      const aliasLadder = ladderOf(env, mapping.alias);
      const targetLadder = ladderOf(env, mapping.target);
      const levels = aliasLadder.filter((level) => targetLadder.includes(level));
      observe("ladder", levels);
      for (const level of levels) {
        observe(`send ${level}`, await send(env, mapping.alias, level, mapping.mux, []));
        observe(`target ${level}`, await send(env, mapping.target, level, mapping.mux, []));
      }
    });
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
  calibrations: [
    {
      name: "the mapped name sends the next lower effort",
      law: "mapped names",
      history: { constructed: "a mapped GPT-6.2 Sol" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          return observation.checkpoint === "send max" && "settings" in sent
            ? {
                ...observation,
                value: {
                  ...sent,
                  settings: {
                    ...sent.settings,
                    reasoning: { effort: "xhigh", summary: "detailed" },
                  },
                },
              }
            : observation;
        }),
    },
  ],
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

const DISTINCT_STATES: StateTable = {
  "OpenRouter's top levels": is("openrouter", "openrouter:openai/gpt-6.2-sol"),
  "DeepSeek V4 on its API": (plan) =>
    plan.route.name === "direct" && familyOf(plan.cell.id) === "deepseek-v4-pro",
  "levels the docs call equal": (plan) =>
    familyOf(plan.cell.id) === "claude-sonnet-5-5" &&
    priorAboveLow(plan) &&
    plan.route.name === "direct",
  "Claude 4.6 top levels on OpenRouter": is("openrouter", "openrouter:anthropic/claude-opus-4-6"),
};

oracleProperty({
  id: "thinking-wire-distinct-levels",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      "For every documented model and route, two listed levels send different thinking fields, unless the provider documents the two as equal for that model: Luna on Chat Completions (O1d), Sonnet 5.5 off after a turn above low (A5c), Claude via OpenRouter at xhigh and max (R1g), Grok 4.5 at xhigh and high (X1b), DeepSeek at medium and high (D1b).",
    authority: `providerOptions.ts: Claude on Bedrock gets the per-model shape (#5839) because "without it the level picker did nothing there". ${DECISION}: L3 adopted as a general rule; OpenRouter sends its documented xhigh and max; the routes where no level changes the request are limits until the thinking policy lists levels per route. ${DOCS}`,
    limits: `${UNDOCUMENTED} Claude 4.5 and older on Bedrock Converse (no thinking at any level, #7180), Luna on Chat Completions (O1d), and Sonnet 5.5's off and low where between_tools cannot go (OpenRouter, Bedrock, a Coder Bedrock instance) are outside it.`,
  },
  histories: {
    arbitrary: wireHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(DISTINCT_STATES),
    constructed: [
      {
        name: "GPT-6.2 Sol on OpenRouter",
        enters: ["OpenRouter's top levels"],
        build: at("openrouter", "openrouter:openai/gpt-6.2-sol"),
      },
      {
        name: "DeepSeek V4 Pro on its API",
        enters: ["DeepSeek V4 on its API"],
        build: at("direct", "deepseek:deepseek-v4-pro"),
      },
      {
        name: "Sonnet 5.5 off after a high turn",
        enters: ["levels the docs call equal"],
        build: at("direct", "anthropic:claude-sonnet-5-5", ["high"]),
      },
      {
        name: "Opus 4.6 on OpenRouter",
        enters: ["Claude 4.6 top levels on OpenRouter"],
        build: at("openrouter", "openrouter:anthropic/claude-opus-4-6"),
      },
    ],
  },
  resolve: resolveWire,
  reached: reachedIn(DISTINCT_STATES),
  model: (plan) => {
    const docs = docsOf(plan);
    if (docs === undefined) return { pairs: [] as [Level, Level][] };
    const equal = documentedEqual(docs, plan.route.name, priorAboveLow(plan));
    const limit = limitPair(plan, docs);
    // The level pairs the law owes distinct requests.
    const pairs = LEVELS.flatMap((a, i) =>
      LEVELS.slice(i + 1).flatMap((b): [Level, Level][] =>
        equal(a, b) || limit(a, b) ? [] : [[a, b]]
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
  calibrations: [
    {
      name: "OpenRouter xhigh sends what high sends",
      law: "distinct levels",
      history: { constructed: "GPT-6.2 Sol on OpenRouter" },
      corrupt: (trace) => {
        const high = trace.find((observation) => observation.checkpoint === "send high");
        return trace.map((observation) =>
          observation.checkpoint === "send xhigh" && high
            ? { ...observation, value: high.value }
            : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// off is off
// ---------------------------------------------------------------------------------------------

const OFF_STATES: StateTable = {
  "effort none on the API": is("direct", "openai:gpt-5.5"),
  "effort none through OpenRouter": is("openrouter", "openrouter:openai/gpt-6-luna"),
  "DeepSeek off": is("direct", "deepseek:deepseek-v4-pro"),
  "Claude off through OpenRouter": is("openrouter", "openrouter:anthropic/claude-opus-5"),
  "Sonnet 5.5 off on its API": (plan) =>
    is("direct", "anthropic:claude-sonnet-5-5")(plan) && !priorAboveLow(plan),
  "Gemini Flash minimal": is("direct", "google:gemini-3.6-flash"),
  "Haiku 5.5 off on its API": is("direct", "anthropic:claude-haiku-5-5"),
};

oracleProperty({
  id: "thinking-wire-off-is-off",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      'For every model whose ladder lists off and every route whose upstream documents an off request for that model, the off request is that request: `disabled` where Claude accepts it (A4e; at effort high or below on Opus 5 and Haiku 5.5, A4d), or no `thinking` on a Claude model off by default (A2c); `between_tools` on Sonnet 5.5 (A5d); effort `none` (O1d, O1g, O1h, R1b); `reasoning: {enabled: false}` for Claude on OpenRouter (R1k); `thinking: {type: "disabled"}` on DeepSeek (D1a); `minimal` on the Gemini 3 Flash models that take it (G1e).',
    authority: `thinking.ts getOpenAIReasoningEffort: omitting the effort "would silently ignore the user's off selection"; providerOptions.ts openRouterReasoning ("off must disable it explicitly") and geminiThinkingConfig ("send minimal explicitly so Xum's off setting means lowest-effort behavior"). ${DECISION}: off is off where documented; Claude off via OpenRouter is reasoning {enabled: false}. ${DOCS}`,
    limits: `${UNDOCUMENTED} Models that cannot turn thinking off list "off" only by the policy's decision. Sonnet 5.5 off on Bedrock (between_tools there is not confirmed by a live call), on OpenRouter (no documented between_tools) and after a turn above low (A5c: between_tools cannot follow an effort change) is outside it.`,
  },
  histories: {
    arbitrary: wireHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(OFF_STATES),
    constructed: [
      {
        name: "GPT-5.5 off",
        enters: ["effort none on the API"],
        build: at("direct", "openai:gpt-5.5"),
      },
      {
        name: "Luna off through OpenRouter",
        enters: ["effort none through OpenRouter"],
        build: at("openrouter", "openrouter:openai/gpt-6-luna"),
      },
      {
        name: "DeepSeek V4 Pro off",
        enters: ["DeepSeek off"],
        build: at("direct", "deepseek:deepseek-v4-pro"),
      },
      {
        name: "Opus 5 off through OpenRouter",
        enters: ["Claude off through OpenRouter"],
        build: at("openrouter", "openrouter:anthropic/claude-opus-5"),
      },
      {
        name: "Sonnet 5.5 off",
        enters: ["Sonnet 5.5 off on its API"],
        build: at("direct", "anthropic:claude-sonnet-5-5"),
      },
      {
        name: "Gemini 3.6 Flash off",
        enters: ["Gemini Flash minimal"],
        build: at("direct", "google:gemini-3.6-flash"),
      },
      {
        name: "Haiku 5.5 off",
        enters: ["Haiku 5.5 off on its API"],
        build: at("direct", "anthropic:claude-haiku-5-5"),
      },
    ],
  },
  resolve: resolveWire,
  reached: reachedIn(OFF_STATES),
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
  calibrations: [
    {
      name: "Haiku 5.5 off sends adaptive low",
      law: "off is off",
      history: { constructed: "Haiku 5.5 off" },
      corrupt: (trace) => {
        const low = trace.find((observation) => observation.checkpoint === "send low");
        return trace.map((observation) =>
          observation.checkpoint === "send off" && low
            ? { ...observation, value: low.value }
            : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// monotone
// ---------------------------------------------------------------------------------------------

const MONOTONE_STATES: StateTable = {
  "a budget ladder": is("direct", "anthropic:claude-opus-4-5"),
  "an effort ladder": is("direct", "anthropic:claude-opus-5-5"),
};

oracleProperty({
  id: "thinking-wire-monotone",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      "For every model and route, a higher listed level never sends less thinking: never off where a lower level thinks, never a lower effort, never a smaller budget.",
    authority: `The level order (thinking.ts THINKING_LEVELS, lowest first) and the budget ladder (ANTHROPIC_THINKING_BUDGETS: "Quick", "Standard", "Deep"). ${DECISION}: L5 adopted as a general rule.`,
    limits:
      "A level that sets no thinking field (the provider's default) is not compared. Efforts compare on the one order every documented ladder shares (none, minimal, low, medium, high, xhigh, max).",
  },
  histories: {
    arbitrary: wireHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(MONOTONE_STATES),
    constructed: [
      {
        name: "Opus 4.5's budgets",
        enters: ["a budget ladder"],
        build: at("direct", "anthropic:claude-opus-4-5"),
      },
      {
        name: "Opus 5.5's efforts",
        enters: ["an effort ladder"],
        build: at("direct", "anthropic:claude-opus-5-5"),
      },
    ],
  },
  resolve: resolveWire,
  reached: reachedIn(MONOTONE_STATES),
  // The law compares a plan's requests with each other; the level order is the whole model.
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
  calibrations: [
    {
      name: "medium and high swapped on Opus 5.5",
      law: "monotone",
      history: { constructed: "Opus 5.5's efforts" },
      corrupt: (trace) => {
        const medium = trace.find((observation) => observation.checkpoint === "send medium");
        const high = trace.find((observation) => observation.checkpoint === "send high");
        return trace.map((observation) =>
          observation.checkpoint === "send medium" && high
            ? { ...observation, value: high.value }
            : observation.checkpoint === "send high" && medium
              ? { ...observation, value: medium.value }
              : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// no throw, same request
// ---------------------------------------------------------------------------------------------

const SAME_STATES: StateTable = {
  "a Coder instance": (plan) => plan.route.name === "coder",
  "Bedrock Converse": (plan) => plan.route.name === "bedrock",
};

oracleProperty({
  id: "thinking-wire-no-throw-same-request",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#deepseekV4Thinking",
    "src/common/utils/ai/providerOptions.ts#glm53ReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#openaiCompatibleGlm53Options",
    "src/common/utils/ai/providerOptions.ts#anthropicBetweenToolsRouteAvailable",
    "src/common/utils/ai/providerOptions.ts#openaiReasoningOptions",
    "src/common/utils/ai/providerOptions.ts#openRouterReasoning",
    "src/common/utils/ai/providerOptions.ts#xaiReasoningEffort",
    "src/common/utils/ai/providerOptions.ts#copilotReasoningEffort",
    "src/common/types/thinking.ts#getAnthropicEffort",
    "src/common/types/thinking.ts#getOpenAIReasoningEffort",
    "src/common/types/thinking.ts#ANTHROPIC_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_BUDGETS",
    "src/common/types/thinking.ts#GEMINI_THINKING_LEVELS",
    "src/common/types/thinking.ts#OPENROUTER_REASONING_EFFORT",
    "src/common/types/thinking.ts#OPENAI_REASONING_EFFORT",
    "src/common/utils/thinking/policy.ts#resolveBetweenToolsThinkingLevel",
  ],
  law: {
    statement:
      "For every model id, route and listed level, building and sending the request never throws, and sending the same inputs again gives the same thinking fields.",
    authority: `${DECISION}: L6 adopted as written.`,
    limits:
      "A route that refuses to build a model (a missing key, an unknown Coder model) is not a throw. Two sends in one providers setup are compared, not two processes.",
  },
  histories: {
    arbitrary: wireHistory,
    runs: 25,
    fixedSeeds: [1],
    bases: 1,
    states: Object.keys(SAME_STATES),
    constructed: [
      {
        name: "Opus 5.5 through a Coder Bedrock instance",
        enters: ["a Coder instance"],
        build: at("coder", "coder:prod-bedrock/claude-opus-5-5"),
      },
      {
        name: "Haiku 5.5 on Bedrock with a version suffix",
        enters: ["Bedrock Converse"],
        build: at("bedrock", "bedrock:us.anthropic.claude-haiku-5-5-v1:0"),
      },
    ],
  },
  resolve: resolveWire,
  reached: reachedIn(SAME_STATES),
  // Each level's second send is owed the first one's fields.
  model: () => undefined,
  driver: (plan, observe) => driveLadder(plan, observe, true),
  check: (_plan, observations) => {
    for (const level of ladderIn(observations)) {
      const first = readSend(observations, `send ${level}`, level);
      if ("verdict" in first) return first.verdict;
      const second = readSend(observations, `again ${level}`, level);
      if ("verdict" in second) return second.verdict;
      const firstFields = first.request ? fieldsText(first.request) : "(refused)";
      const secondFields = second.request ? fieldsText(second.request) : "(refused)";
      if (firstFields !== secondFields) {
        return violation(
          `again ${level}`,
          `sent ${firstFields}, then ${secondFields}`,
          "no throw, same request"
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "a planted field that changes between sends",
      law: "no throw, same request",
      history: { constructed: "Opus 5.5 through a Coder Bedrock instance" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          return observation.checkpoint.startsWith("again ") && "settings" in sent
            ? {
                ...observation,
                value: { ...sent, settings: { ...sent.settings, planted: observation.checkpoint } },
              }
            : observation;
        }),
    },
  ],
});
