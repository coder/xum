/**
 * The system prompt and tools sections of a turn's request (prompt-cache mechanism 10): the
 * system prompt split into its cached stable block and its volatile tail, and the instruction
 * files, skill index and `Tool: <name>` instructions frozen inside a segment, so a change
 * becomes a system row instead of an edit of the cached system or tools block
 * (volatileSystemTail.ts). assemblePromptPayload plans them around the history rows the
 * request sends (turnContextAssembler.ts).
 */
import assert from "@/common/utils/assert";
import type { MuxMessage, SystemSectionRecords } from "@/common/types/message";
import type { Instructions, ModelMessage, SystemModelMessage, Tool } from "ai";
import { normalizeToCanonical } from "@/common/utils/ai/models";
import { findLatestContextBoundaryIndex } from "@/common/utils/messages/compactionBoundary";
import { cloneToolPreservingDescriptors } from "@/common/utils/tools/cloneToolPreservingDescriptors";
import {
  applyCacheControlToTools,
  createCachedSystemMessage,
  createOpenAICachedSystemMessage,
} from "@/common/utils/ai/cacheStrategy";
import {
  acceptsVolatileSystemTailRow,
  planCustomInstructions,
  planSkillIndex,
  planToolInstructions,
  parseToolInstructions,
  planVolatileSystemTail,
  type VolatileSystemTailPlan,
} from "@/node/utils/messages/volatileSystemTail";
import type { AssemblePromptPayloadOptions, PromptPayload } from "./turnContextAssembler";

/**
 * The stable system prompt with its instruction-file blocks (`<custom-instructions>` and the
 * `<model-...>`/`<mode-...>` sections from those files) frozen inside a segment: a change (an
 * AGENTS.md edit merged into the worktree) becomes a system row, so the cached system block
 * and the history after it stay byte-identical. Replay sends the recorded prompt, which
 * already holds the frozen blocks, so there the records alone decide the rows.
 */
function planStableSystem(
  options: AssemblePromptPayloadOptions,
  liveStable: string,
  history: MuxMessage[],
  rowsSupported: boolean,
  switched: boolean
) {
  if (options.replayedTurn) {
    const record = options.replayedTurn.customInstructions;
    const plan = planCustomInstructions(history, "", rowsSupported, { record });
    return { stableSystem: liveStable, plan };
  }
  const section = options.instructionsSection;
  const valid = section != null && liveStable.startsWith(section.prefix + section.block);
  const plan = planCustomInstructions(
    history,
    section?.block ?? "",
    valid && rowsSupported,
    undefined,
    switched
  );
  const stableSystem = valid
    ? section.prefix +
      plan.systemTail +
      liveStable.slice(section.prefix.length + section.block.length)
    : liveStable;
  return { stableSystem, plan };
}

/**
 * Whether this request's model, route or agent differs from the segment's previous turn. Every
 * system section then re-freezes instead of sending the new model's or agent's sections in a
 * row under the old ones: that costs no cache, since each model has its own prompt cache and an
 * agent switch already changes the `<agent-instructions>` before the instruction blocks
 * (buildSystemMessageFromSources). This holds on an assistant-last request too (Codex
 * PRRT_kwDOPxxmWM6wf11x): a partial turn resumed under another agent must not keep the old
 * agent's frozen Tool: instructions, skill index or tail until the next user turn.
 */
function switchesModelOrAgent(options: AssemblePromptPayloadOptions, history: MuxMessage[]) {
  const previous = history
    .slice(findLatestContextBoundaryIndex(history) + 1)
    .findLast((message) => message.role === "assistant")?.metadata;
  // Rows record the canonical model (Coder ids raw), so compare both sides canonicalized.
  const model = previous?.model == null ? undefined : normalizeToCanonical(previous.model);
  return (
    differs(model, normalizeToCanonical(options.modelString)) ||
    // A route switch for the same model (anthropic: to coder:) is one too: the model section
    // is tagged with the raw model string, and each route has its own cache.
    differs(previous?.routeProvider, options.routeProvider) ||
    differs(previous?.agentId, options.effectiveAgentId)
  );
}

/** Both set and different: an old row without the field forces no re-freeze. */
function differs(before: string | undefined, now: string | undefined): boolean {
  return before != null && now != null && before !== now;
}

/**
 * `options.tools` with the agent_skill_read skill index frozen inside a segment: a skill added
 * mid-session (a skill commit merged into the worktree) becomes a system row naming the new
 * list, so the cached tool block stays byte-identical. The model can still load a skill the
 * frozen description lacks: agent_skill_read reads any skill by name. Replay has no tools,
 * so the records alone decide its rows.
 */
function planSkillIndexTool(
  options: AssemblePromptPayloadOptions,
  history: MuxMessage[],
  rowsSupported: boolean,
  switched: boolean
) {
  if (options.replayedTurn) {
    const record = options.replayedTurn.skillIndex;
    return { tools: options.tools, plan: planSkillIndex(history, "", rowsSupported, { record }) };
  }
  const live = locateSkillIndex(options);
  const plan = planSkillIndex(
    history,
    live?.block ?? "",
    live != null && rowsSupported,
    undefined,
    switched
  );
  if (live == null || plan.systemTail === live.block) return { tools: options.tools, plan };
  const frozen = withDescription(live.tool, live.prefix + plan.systemTail + live.rest);
  return { tools: { ...options.tools, agent_skill_read: frozen }, plan };
}

/**
 * The agent_skill_read tool split at its skill index, only while its description still
 * starts with the section the tools were built with (skillIndexSection).
 */
function locateSkillIndex(options: AssemblePromptPayloadOptions) {
  const section = options.skillIndexSection;
  const tool = options.tools?.agent_skill_read;
  const description = typeof tool?.description === "string" ? tool.description : "";
  if (section == null || tool == null) return undefined;
  const head = section.prefix + section.block;
  return description.startsWith(head)
    ? { ...section, tool, rest: description.slice(head.length) }
    : undefined;
}

/**
 * `tools` with the `Tool: <name>` instructions frozen inside a segment (Codex
 * PRRT_kwDOPxxmWM6vgBAW): an edited Tool: section becomes a system row, so the cached tool
 * block stays byte-identical. Replay has no tools, so the records alone decide its rows.
 */
function planToolInstructionsTools(
  options: AssemblePromptPayloadOptions,
  tools: Record<string, Tool> | undefined,
  history: MuxMessage[],
  rowsSupported: boolean,
  switched: boolean
) {
  if (options.replayedTurn) {
    const record = options.replayedTurn.toolInstructions;
    return { tools, plan: planToolInstructions(history, {}, rowsSupported, { record }) };
  }
  const live = locateToolInstructions(options);
  const plan = planToolInstructions(
    history,
    live ?? {},
    live != null && rowsSupported,
    undefined,
    switched
  );
  // A corrupt frozen record keeps the live descriptions (its rows still name the change).
  const frozen = parseToolInstructions(plan.systemTail);
  if (live == null || frozen == null || tools == null) return { tools, plan };
  const withFrozen = { ...tools };
  for (const [name, tool] of Object.entries(tools)) {
    withFrozen[name] = withInstructions(tool, live[name], frozen[name]);
  }
  return { tools: withFrozen, plan };
}

/** `tool` with `frozen` instead of the `live` instructions at the end of its description. */
function withInstructions(tool: Tool, live: string | undefined, frozen: string | undefined) {
  if (frozen === live) return tool;
  // locateToolInstructions checked that the description ends with "\n\n" + live.
  const description = descriptionOf(tool);
  const base = live == null ? description : description.slice(0, -live.length - 2);
  return withDescription(tool, frozen == null ? base : `${base}\n\n${frozen}`);
}

/**
 * The instructions each tool of `options.tools` carries, only while every one of them still
 * ends its description (getToolsForModel appends them): else the request sends as before.
 */
function locateToolInstructions(options: AssemblePromptPayloadOptions) {
  if (options.toolInstructions == null || options.tools == null) return undefined;
  const live: Record<string, string> = {};
  for (const [name, tool] of Object.entries(options.tools)) {
    const instructions = options.toolInstructions[name];
    if (!instructions) continue;
    if (!descriptionOf(tool).endsWith(`\n\n${instructions}`)) return undefined;
    live[name] = instructions;
  }
  return live;
}

function descriptionOf(tool: Tool): string {
  return typeof tool.description === "string" ? tool.description : "";
}

/** A copy of `tool` with another description (its other properties and markers kept). */
function withDescription(tool: Tool, description: string): Tool {
  const copy = cloneToolPreservingDescriptors(tool);
  Object.defineProperty(copy, "description", {
    value: description,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

/**
 * Whether this request can send system-section rows. A compaction request (it has a budget)
 * sends as before and records nothing: the trim already fitted `history` to its budget, so
 * rows added now could exceed it. Its system prompt is the compact agent's, so no cached
 * prefix is lost, and its summary starts a new segment anyway.
 */
function acceptsSystemSectionRows(options: AssemblePromptPayloadOptions, liveStable: string) {
  return (
    options.compactionInputBudgetTokens == null &&
    createCachedSystemMessage(
      liveStable,
      options.modelString,
      options.anthropicCacheTtl,
      options.providersConfig
    ) != null &&
    acceptsVolatileSystemTailRow(
      options.modelString,
      options.routeProvider,
      options.providersConfig
    )
  );
}

/**
 * The system prompt split into its cached stable block and the volatile tail, and where the
 * tail goes: a tail change inside a segment becomes a system row instead of a system edit
 * (prompt-cache mechanism 10, volatileSystemTail.ts). The custom-instructions block inside
 * the stable block follows the same rule (planStableSystem).
 */
export function planSystemSections(options: AssemblePromptPayloadOptions, history: MuxMessage[]) {
  const volatileLength = options.volatileSystemSuffixLength ?? 0;
  assert(
    Number.isSafeInteger(volatileLength) &&
      volatileLength >= 0 &&
      (volatileLength === 0 || volatileLength < options.systemMessage.length),
    "volatileSystemSuffixLength must leave a non-empty stable system prefix"
  );
  const liveStable = options.systemMessage.slice(0, options.systemMessage.length - volatileLength);
  const rowsSupported = acceptsSystemSectionRows(options, liveStable);
  const switched = switchesModelOrAgent(options, history);
  const { stableSystem, plan: instructionsPlan } = planStableSystem(
    options,
    liveStable,
    history,
    rowsSupported,
    switched
  );
  const cachedSystemMessage = createCachedSystemMessage(
    stableSystem,
    options.modelString,
    options.anthropicCacheTtl,
    options.providersConfig
  );
  const skills = planSkillIndexTool(options, instructionsPlan.messages, rowsSupported, switched);
  const { tools, plan: toolInstructionsPlan } = planToolInstructionsTools(
    options,
    skills.tools,
    skills.plan.messages,
    rowsSupported,
    switched
  );
  // Length 0 means no volatile sections, or a tail the caller could not split off (middleware
  // edited it; turnRequestBuilder passes 0 then). Either way this request sends as before and
  // records nothing: a row could only claim that sections still in the prompt are gone.
  const tailPlan = planVolatileSystemTail(
    toolInstructionsPlan.messages,
    options.systemMessage.slice(liveStable.length),
    volatileLength > 0 && rowsSupported,
    options.replayedTurn,
    switched
  );
  return {
    stableSystem,
    cachedSystemMessage,
    tailPlan,
    tools,
    sentVolatileLength: volatileLength === 0 ? 0 : tailPlan.systemTail.length,
    ...combineSectionPlans([
      ["customInstructions", instructionsPlan],
      ["skillIndex", skills.plan],
      ["toolInstructions", toolInstructionsPlan],
      ["volatileSystemTail", tailPlan],
    ]),
  };
}

/** The rows and records of the section plans, in the order the plans put their rows back. */
function combineSectionPlans(plans: Array<[keyof SystemSectionRecords, VolatileSystemTailPlan]>) {
  const records: SystemSectionRecords = {};
  for (const [field, plan] of plans) {
    if (plan.record != null) records[field] = plan.record;
  }
  return {
    // The new rows go last, after the newest user row and its request context.
    appendedRows: plans.flatMap(([, plan]) => plan.appendedRow ?? []),
    records,
    rowsText: plans.map(([, plan]) => plan.rowsText).join(""),
  };
}

/** The section plan of one request (planSystemSections). */
export type SystemSectionsPlan = ReturnType<typeof planSystemSections>;

/**
 * The system content and tools a request sends, with its messages: Anthropic takes the cached
 * system block (and the volatile tail after it) as the first messages, other providers take it
 * as the system parameter.
 */
export function sendSystemSections(
  options: AssemblePromptPayloadOptions,
  plan: SystemSectionsPlan,
  messages: ModelMessage[]
): Omit<PromptPayload, "providerRequestMessages" | "toolCallReplayNamespace"> {
  const { stableSystem, cachedSystemMessage, tailPlan, tools } = plan;
  // Without a cached system row nothing is frozen (rowsSupported), so this is also the sent one.
  let system: Instructions | undefined = options.systemMessage;
  // Uncached trailing block: the stable block keeps the cache breakpoint.
  const volatileRows: SystemModelMessage[] =
    tailPlan.systemTail.length > 0 ? [{ role: "system", content: tailPlan.systemTail }] : [];
  if (cachedSystemMessage) {
    // Anthropic requires the cached system row in messages and no separate system parameter.
    messages = [cachedSystemMessage, ...volatileRows, ...messages];
    system = undefined;
  } else {
    const openaiCachedSystem = createOpenAICachedSystemMessage(
      stableSystem,
      options.modelString,
      options.routeProvider,
      options.providersConfig ?? null,
      { openaiWireFormat: options.openaiWireFormat }
    );
    // Providers without explicit breakpoints get the full string; the
    // volatile tail is still last, which suits automatic prefix caching.
    system =
      openaiCachedSystem == null
        ? options.systemMessage
        : volatileRows.length > 0
          ? [openaiCachedSystem, ...volatileRows]
          : openaiCachedSystem;
  }

  return {
    messages,
    system,
    ...plan.records,
    sentSystem: {
      message: stableSystem + tailPlan.systemTail,
      volatileSuffixLength: plan.sentVolatileLength,
      rowsText: plan.rowsText,
    },
    tools: tools
      ? applyCacheControlToTools(
          tools,
          options.modelString,
          options.anthropicCacheTtl,
          options.providersConfig
        )
      : undefined,
  };
}
