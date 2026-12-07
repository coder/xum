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
 * send("anthropic:claude-opus-5-5", "high") // → effort "high", not its default medium; display "summarized"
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
 * For every model a docs row covers, every route whose upstream is documented and every level a
 * caller can send, listed or not, the body carries only thinking values the provider documents
 * for that model and no value or pairing it documents as an error ("documented values"). For
 * every custom name with `mappedToModel`, on every route that takes one, and every listed level,
 * the thinking fields equal what the target model's own id sends at that level on the same route
 * ("mapped names"). For every documented model and route, two listed levels send different
 * thinking fields unless the provider documents the two as equal for that model ("distinct
 * levels"). For every model whose ladder lists "off" and every route whose upstream documents an
 * off request for it, "off" sends that request: `disabled` where Claude accepts it,
 * `between_tools` on Sonnet 5.5, effort `none`, `reasoning: {enabled: false}` for Claude on
 * OpenRouter, `thinking: {type: "disabled"}` on DeepSeek, `minimal` on the Gemini 3 Flash models
 * that take it ("off is off"). For every model and route, a higher listed level never sends less
 * thinking: never off where a lower level thinks, never a lower effort, never a smaller budget
 * ("monotone"). For every documented model and route, a level other than off, listed or not,
 * whose request thinks asks for the thinking back where the docs give a field for it:
 * `includeThoughts` on Gemini, `display: "summarized"` on Claude 5 and later, `reasoning.summary`
 * on Responses, never OpenRouter's `exclude` ("thinking is shown"). Where a docs row names the
 * default a model's effort or Gemini level runs at, every level, listed or not and off included,
 * sets the field unless the policy clamps it to off or that default, so it does not run at the
 * default; where a Claude model does not think without `thinking`, every level the policy clamps
 * above off sets it ("the level is sent"). Every request
 * sends `between_tools` only where the route takes it, the Claude API through the built-in
 * provider or an anthropic-typed Coder instance, whatever form the model id takes ("between_tools
 * by route"). Building and sending at any level, listed or not, never throws, and the same inputs
 * give the same thinking fields ("no throw, same request").
 *
 * The model is that docs table and a route table, both in `thinkingWireModel.ts`, written from the
 * providers' pages with no Xum code. The histories are every place a user sends from: each route,
 * each model id (known, retired, named by a thinking rule, or a snapshot form of one) and each raw
 * string a user picks there (Google's `models/<id>` form and Bedrock ids on Coder too), after
 * each kind of earlier turn the request depends on. The universe is small enough to enumerate,
 * so no law samples it.
 * Mapped histories put a custom name on the built-in provider, Chat Completions, a Coder instance
 * and a custom provider. The driver sends every level through the factory and
 * `buildProviderOptions` into the real SDK against a fake fetch, once per process, and records
 * the body; the no-throw law sends one level of each history a second time. The listed levels
 * that "mapped names", "distinct levels", "off is off" and "monotone" read are the policy's
 * ladder, and the level "the level is sent" judges a request at is the policy's clamp; this
 * oracle judges neither.
 *
 * Limits: no page documents Copilot's or a custom provider's thinking fields, so those routes (and
 * a Coder OpenAI-compatible instance) are outside the laws that read the docs, as are the rows the
 * docs leave open (GPT-6.2's values beyond "no `none`", Gemini 3.5 Flash, Gemini 2.5,
 * `grok-4-1-fast`, `grok-4`, `deepseek-chat`, `kimi-k2`, `glm-4.6`). No level changes the request
 * for Claude 4.5 and older on Bedrock, which sends no thinking (#7180), and Luna on Chat
 * Completions calls tools only at `none`; Sonnet 5.5's "off" runs as "low" where `between_tools`
 * cannot go (OpenRouter documents none, and Bedrock's is not confirmed by a live call), so those
 * pairs are outside "distinct levels", and Sonnet 5.5 "off" on Bedrock outside "off is off". No
 * page gives a field that returns the thinking on xAI, DeepSeek, Z.ai, Moonshot or Meta, or says
 * what `display` defaults to on Opus 4.7, Opus 4.8 and Mythos Preview; none names the default of
 * OpenRouter, GPT-6.2, GPT-6 Astra, Gemini 3.7 Flash or GLM 5.3 Flash. An off request that still
 * thinks is outside "thinking is shown": a user who picked off should not see thinking.
 * Catalog-only ids (`grok-4.3`, Azure or Fireworks names) are not generated. One turn's history
 * holds only the levels earlier turns recorded.
 */

import { oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import {
  CELLS,
  LEVELS,
  MAPPINGS,
  ROUTES,
  amountOf,
  canonical,
  documentedEqual,
  documentedErrors,
  documentedDefault,
  documentedFor,
  familyOf,
  hiddenThinking,
  offRule,
  priorsFor,
  record,
  setsLevelField,
  thinkingFields,
  viewOf,
  wireOf,
  type Cell,
  type Documented,
  type Level,
  type Mapping,
  type Prior,
  type Route,
  type RouteName,
  type ThinkingView,
} from "./thinkingWireModel";
import { ladderSends, sendAgain, type Sent, type Setup } from "./thinkingWireDriver";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD_PL6 =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const DOCS =
  "The provider pages in thinkingWireModel.ts's source key, fetched 2026-12-05 (O2a, G5a and the OpenRouter defaults on 2026-12-06); each rule names its row (A1b, R1k ...).";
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
/** The label of the history that sends `raw` on `route` after `prior`, for a calibration. */
const at = (route: RouteName, raw: string, prior: Prior = []): string =>
  `${route} ${raw}${priorText(prior)}`;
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
  | { requests: { level: Level; url: string; settings: Record<string, unknown> }[] } {
  const requests: { level: Level; url: string; settings: Record<string, unknown> }[] = [];
  for (const level of levels) {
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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
      "For every model a docs row covers, every route whose upstream is documented and every level a caller can send, listed or not, the request carries only thinking values the provider documents for that model, and no value or pairing it documents as an error (budget below 1,024 or not below max_tokens, `disabled` where rejected or with effort above high, `between_tools` off Sonnet 5.5, outside low..high, with another field or after a turn above low, `minimal` where Google rejects it, `none` where the API rejects it).",
    authority: `${DOCS} providerOptions.ts geminiThinkingConfig and thinking.ts getOpenAIReasoningEffort clamp so "a caller bypassing policy cannot trigger the error"; resolveAnthropicThinkingShape omits rather than "hard-erroring"; branchSummary sends "off" without asking the policy. ${DECISION}: a Coder instance counts as its upstream; L1 adopted as written; Claude Mythos Preview follows its docs (max, no xhigh). ${LEAD}: L1 judges every level a caller can send.`,
    limits: `${UNDOCUMENTED} Gemini levels a page lists only for one API are read for both; Bedrock Claude follows the Claude API table (BA: the same per-model table).`,
  },
  histories: {
    enumerated: WIRE_HISTORIES,
    states: Object.keys(DOCUMENTED_STATES),
  },
  label: labelWire,
  resolve: resolveWire,
  reached: reachedIn(DOCUMENTED_STATES),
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
  calibrations: [
    {
      name: "a planted minimal on Gemini 4 Neon",
      law: "documented values",
      history: { enumerated: at("direct", "google:gemini-4-neon") },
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

/** A mapped history is the mapping's index in MAPPINGS. */
const MAPPED_HISTORIES = MAPPINGS.map((_, index) => index);
const labelMapped = (index: number): string => `${MAPPINGS[index].kind} ${MAPPINGS[index].alias}`;
/** The label of the history that maps a custom name of `kind` to `id`, for a calibration. */
const mappedLabel = (kind: Mapping["kind"], id: string): string => {
  const mapping = MAPPINGS.find((entry) => entry.kind === kind && entry.id === id);
  if (mapping === undefined) throw new Error(`no mapping ${kind} ${id}`);
  return `${kind} ${mapping.alias}`;
};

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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
    enumerated: MAPPED_HISTORIES,
    states: Object.keys(MAPPED_STATES),
  },
  label: labelMapped,
  resolve: (index: number) => MAPPINGS[index],
  reached: (mapping) =>
    Object.entries(MAPPED_STATES).flatMap(([name, entered]) => (entered(mapping) ? [name] : [])),
  // The target's own request is the expected one: the model only pairs each level with it.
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
  calibrations: [
    {
      // The bug this law found: the OpenAI SDK dropped `reasoning` for an id it does not know.
      // Every level loses it, so the wrong answer stays wrong whichever levels the ladder lists.
      name: "the mapped name sends no reasoning",
      law: "mapped names",
      history: { enumerated: mappedLabel("built-in", "openai:gpt-6.2-sol") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (!observation.checkpoint.startsWith("send ") || !("settings" in sent)) {
            return observation;
          }
          const { reasoning: _dropped, ...settings } = sent.settings;
          return { ...observation, value: { ...sent, settings } };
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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
    enumerated: WIRE_HISTORIES,
    states: Object.keys(DISTINCT_STATES),
  },
  label: labelWire,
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
      // The bug this law found: OpenRouter sent xhigh and max as high. The top listed level
      // takes the request of the level below it, so the wrong answer stays wrong whichever
      // levels the ladder lists.
      name: "OpenRouter's top level sends what the level below it sends",
      law: "distinct levels",
      history: { enumerated: at("openrouter", "openrouter:openai/gpt-6.2-sol") },
      corrupt: (trace) => {
        const ladder = ladderIn(trace);
        const below = trace.find(
          (observation) => observation.checkpoint === `send ${ladder.at(-2)}`
        );
        return trace.map((observation) =>
          observation.checkpoint === `send ${ladder.at(-1)}` && below
            ? { ...observation, value: below.value }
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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
    enumerated: WIRE_HISTORIES,
    states: Object.keys(OFF_STATES),
  },
  label: labelWire,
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
      history: { enumerated: at("direct", "anthropic:claude-haiku-5-5") },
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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
    enumerated: WIRE_HISTORIES,
    states: Object.keys(MONOTONE_STATES),
  },
  label: labelWire,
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
      history: { enumerated: at("direct", "anthropic:claude-opus-5-5") },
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
// thinking is shown
// ---------------------------------------------------------------------------------------------

const SHOWN_STATES: StateTable = {
  "Claude that hides thinking by default": (plan) => docsOf(plan)?.claude?.display === "omitted",
  "Claude on Bedrock Converse": (plan) =>
    plan.route.name.startsWith("bedrock") && docsOf(plan)?.claude?.display === "omitted",
  "OpenAI Responses": (plan) =>
    docsOf(plan)?.upstream === "openai" && plan.route.name !== "openai-chat",
  "native Gemini": (plan) => docsOf(plan)?.upstream === "gemini",
  "Gemini's OpenAI layer": (plan) => docsOf(plan)?.upstream === "gemini-openai",
  OpenRouter: (plan) => docsOf(plan)?.upstream === "openrouter",
};

oracleProperty({
  id: "thinking-wire-thinking-shown",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
      'For every model and route whose upstream documents how a request asks for the thinking to come back, and every level other than off that a caller can send, listed or not, whose request thinks, the request asks for it: `includeThoughts: true` on Gemini (G5a) and `include_thoughts: true` in its OpenAI layer (G4d), `display: "summarized"` on Claude 5 and later, where `display` defaults to `omitted` (A2b), `reasoning.summary` on OpenAI Responses at any effort but `none` (O2a), and never `reasoning.exclude: true` on OpenRouter (R1e).',
    authority: `${DOCS} ${LEAD}: thinking is shown, as proposed: Xum shows the model's thinking, so a request that thinks asks for it back. ${LEAD}: PL-5 widens it, like documented values, to every level a caller can send. ${LEAD_PL6}: a user who picked off should not see thinking.`,
    limits: `${UNDOCUMENTED} No page gives such a field for xAI, DeepSeek, Z.ai, Moonshot or Meta, or states the display default of Opus 4.7, Opus 4.8 and Mythos Preview; Chat Completions has no summary field. "disabled" and "between_tools" take no display (B1e, A5b), so a level that sends one is not judged. An off request that still thinks is not judged by "thinking is shown".`,
  },
  histories: {
    enumerated: WIRE_HISTORIES,
    states: Object.keys(SHOWN_STATES),
  },
  label: labelWire,
  resolve: resolveWire,
  reached: reachedIn(SHOWN_STATES),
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
  calibrations: [
    {
      name: "Opus 5.5 at high without display",
      law: "thinking is shown",
      history: { enumerated: at("direct", "anthropic:claude-opus-5-5") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          return observation.checkpoint === "send high" && "settings" in sent
            ? {
                ...observation,
                value: { ...sent, settings: { ...sent.settings, thinking: { type: "adaptive" } } },
              }
            : observation;
        }),
    },
    {
      // TH M217's wrong answer, at a level GPT-5.5's ladder does not list.
      name: "GPT-5.5 at max without a summary",
      law: "thinking is shown",
      history: { enumerated: at("direct", "openai:gpt-5.5") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (observation.checkpoint !== "send max" || !("settings" in sent)) return observation;
          const { summary: _summary, ...reasoning } = record(sent.settings.reasoning) ?? {};
          return { ...observation, value: { ...sent, settings: { ...sent.settings, reasoning } } };
        }),
    },
  ],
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

const SENT_STATES: StateTable = {
  "a Claude effort default below the top": (plan) =>
    docsOf(plan)?.claude?.defaultEffort === "medium",
  "a budget model with an effort": is("direct", "anthropic:claude-opus-4-5"),
  "a Gemini level default": (plan) =>
    docsOf(plan)?.gemini !== undefined && docsOf(plan)?.upstream !== "openrouter",
  "an OpenAI effort default": (plan) => docsOf(plan)?.openai?.defaultEffort !== undefined,
  // Every level runs at max, Kimi K3's only effort and its default, so no level must set it.
  "a model whose every level runs at its default": is("direct", "moonshotai:kimi-k3"),
  // Off has no near-off level to go to, so the policy clamps it to low (PL-6b).
  "a Gemini model without minimal": (plan) => {
    const docs = docsOf(plan);
    return (
      docs?.gemini !== undefined &&
      !docs.gemini.includes("minimal") &&
      docs.upstream !== "openrouter"
    );
  },
  "a Claude model that does not think without thinking": (plan) =>
    sentRule(plan)?.needsThinking === true,
};

oracleProperty({
  id: "thinking-wire-level-sent",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
      "For every model and route whose docs row names the default of the model's effort or Gemini thinking level, every level a caller can send, listed or not and off included, sets the field unless the policy clamps it to off or to that default (the level the request runs at): Claude's effort (A1e: medium on Opus 5.5 and Haiku 5.5, high on the others), OpenAI's (medium on GPT-6 Luna, GPT-6.1 Sol, GPT-5.6 and GPT-5.5: O1d, O1e, O1g, O1h), Gemini's level (G1a, G1b, G1g), Grok's effort (high, X1d), DeepSeek's (high, D1a), Kimi K3's (max, K1a), Muse's (max on Wonder and Ember, high on Spark, M1c) and GLM 5.3's (max, Z1a). For every Claude model whose docs row says a request without `thinking` does not think (A2c), on the Claude API and Bedrock, every level a caller can send that the policy clamps to a level other than off sets `thinking`.",
    authority: `${DOCS} ${LEAD}: PL-3 adopted for the routes where a docs row names the default. ${LEAD}: PL-5 widens it to every level a caller can send, judged at the level the policy clamps it to, so a level that runs at the default may leave the field out (Kimi K3 without an effort runs at max, K1a). ${LEAD_PL6}: PL-6a adopted (a Claude model off by default sets \`thinking\` at every level the policy clamps above off) and PL-6b adopted (off is judged at the level the policy clamps it to, like every other level).`,
    limits: `${UNDOCUMENTED} OpenRouter names no default (R1i: each model's metadata decides), and no page names one for GPT-6.2, GPT-6 Astra, Gemini 3.7 Flash or GLM 5.3 Flash. Claude 4.5 and older on Bedrock Converse send no thinking at any level (#7180), and OpenRouter decides per model whether a request without reasoning thinks (R1i). Off that the policy keeps as off is judged by "off is off", and the value a field takes by "documented values", "distinct levels" and "monotone". The clamp is the policy's (the policy oracle judges it, probe 14).`,
  },
  histories: {
    enumerated: WIRE_HISTORIES,
    states: Object.keys(SENT_STATES),
  },
  label: labelWire,
  resolve: resolveWire,
  reached: reachedIn(SENT_STATES),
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
  calibrations: [
    {
      name: "Opus 5.5 at high without its effort",
      law: "the level is sent",
      history: { enumerated: at("direct", "anthropic:claude-opus-5-5") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (observation.checkpoint !== "send high" || !("settings" in sent)) return observation;
          const { output_config: _effort, ...settings } = sent.settings;
          return { ...observation, value: { ...sent, settings } };
        }),
    },
    {
      // PO M84's wrong answer: medium, which Gemini 3 Pro does not list and the policy clamps to
      // low, runs at the default high.
      name: "Gemini 3 Pro at medium without its level",
      law: "the level is sent",
      history: { enumerated: at("direct", "google:gemini-3-pro-preview") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (observation.checkpoint !== "send medium" || !("settings" in sent)) return observation;
          const generationConfig = record(sent.settings.generationConfig) ?? {};
          const { thinkingLevel: _level, ...thinkingConfig } =
            record(generationConfig.thinkingConfig) ?? {};
          return {
            ...observation,
            value: {
              ...sent,
              settings: {
                ...sent.settings,
                generationConfig: { ...generationConfig, thinkingConfig },
              },
            },
          };
        }),
    },
    {
      // TH M90's wrong answer: max, which the policy clamps to high, sends no budget.
      name: "Sonnet 4.5 at max without thinking",
      law: "the level is sent",
      history: { enumerated: at("direct", "anthropic:claude-sonnet-4-5") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (observation.checkpoint !== "send max" || !("settings" in sent)) return observation;
          const { thinking: _thinking, ...settings } = sent.settings;
          return { ...observation, value: { ...sent, settings } };
        }),
    },
    {
      // The off a caller bypassing the policy sent before PL-6b: no level, so Gemini 4 Neon runs
      // at its default high where the policy clamps off to low.
      name: "Gemini 4 Neon at off without its level",
      law: "the level is sent",
      history: { enumerated: at("direct", "google:gemini-4-neon") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          if (observation.checkpoint !== "send off" || !("settings" in sent)) return observation;
          const { generationConfig: _config, ...settings } = sent.settings;
          return { ...observation, value: { ...sent, settings } };
        }),
    },
  ],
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

const BETWEEN_TOOLS_STATES: StateTable = {
  "Sonnet 5.5 where between_tools goes": (plan) =>
    familyOf(plan.cell.id) === "claude-sonnet-5-5" && takesBetweenTools(plan),
  "Sonnet 5.5 by a Bedrock id on Coder": is(
    "coder",
    "coder:prod-bedrock/anthropic.claude-sonnet-5-5-v1:0"
  ),
  "Sonnet 5.5 on Bedrock Converse": (plan) =>
    plan.route.name.startsWith("bedrock") && familyOf(plan.cell.id) === "claude-sonnet-5-5",
};

oracleProperty({
  id: "thinking-wire-between-tools-route",
  owns: [
    "src/common/utils/ai/providerOptions.ts#geminiThinkingConfig",
    "src/common/utils/ai/providerOptions.ts#resolveAnthropicThinkingShape",
    "src/common/utils/ai/providerOptions.ts#bedrockClaudeCapabilityModel",
    "src/common/utils/ai/providerOptions.ts#buildBedrockClaudeOptions",
    "src/common/utils/ai/providerOptions.ts#DIRECT_REASONING_BUILDERS",
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
      'For every request, `thinking: {type: "between_tools"}` is sent only where anthropicBetweenToolsRouteAvailable says the route takes it: the Claude API through the built-in Anthropic provider or a Coder instance typed anthropic.',
    authority: `providerOptions.ts anthropicBetweenToolsRouteAvailable: between_tools "must reach the API verbatim", which the direct anthropic route and an anthropic-typed Coder instance do; "Everything else fails closed". ${LEAD}: PL-4 adopted; the same model resolves the same way whatever its id form.`,
    limits:
      "Whether Bedrock itself accepts `between_tools` is not confirmed by a live call: the law binds Xum to its own route table, not to Bedrock. Mapped names are judged by mapped names.",
  },
  histories: {
    enumerated: WIRE_HISTORIES,
    states: Object.keys(BETWEEN_TOOLS_STATES),
  },
  label: labelWire,
  resolve: resolveWire,
  reached: reachedIn(BETWEEN_TOOLS_STATES),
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
  calibrations: [
    {
      name: "between_tools behind a Bedrock-typed Coder instance",
      law: "between_tools by route",
      history: { enumerated: at("coder", "coder:prod-bedrock/anthropic.claude-sonnet-5-5-v1:0") },
      corrupt: (trace) =>
        trace.map((observation) => {
          const sent = observation.value as Sent;
          return observation.checkpoint === "send off" && "settings" in sent
            ? {
                ...observation,
                value: {
                  ...sent,
                  settings: { ...sent.settings, thinking: { type: "between_tools" } },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// no throw, same request
// ---------------------------------------------------------------------------------------------

/**
 * The level a history sends a second time. One per history keeps the oracle fast; the level
 * rotates with the history's index, so each route's ids are sent again at every level.
 */
const againLevel = (plan: WirePlan): Level => LEVELS[plan.index % LEVELS.length];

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
    "src/common/utils/ai/providerOptions.ts#meta",
    "src/common/utils/ai/providerOptions.ts#deepseek",
    "src/common/utils/ai/providerOptions.ts#moonshotai",
    "src/common/utils/ai/providerOptions.ts#zai",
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
      "For every model id, route and level, listed or not, building and sending the request never throws, and sending the same inputs again gives the same thinking fields.",
    authority: `${DECISION}: L6 adopted as written.`,
    limits:
      "A route that refuses to build a model (a missing key, an unknown Coder model) is not a throw. Each history sends one level twice, the level rotating across histories, and the two sends share one providers setup and process.",
  },
  histories: {
    enumerated: WIRE_HISTORIES,
    states: Object.keys(SAME_STATES),
  },
  label: labelWire,
  resolve: resolveWire,
  reached: reachedIn(SAME_STATES),
  // The level the driver sends twice; its second send is owed the first one's fields.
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
  calibrations: [
    {
      name: "a planted field that changes between sends",
      law: "no throw, same request",
      history: { enumerated: at("coder", "coder:prod-bedrock/claude-opus-5-5") },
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
