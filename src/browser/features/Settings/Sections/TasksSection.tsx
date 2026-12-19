import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAPI, useLiveAPI } from "@/browser/contexts/API";
import { useWorkspaceContext } from "@/browser/contexts/WorkspaceContext";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/browser/components/Tooltip/Tooltip";
import { Switch } from "@/browser/components/Switch/Switch";
import { Button } from "@/browser/components/Button/Button";
import { ModelSelector } from "@/browser/components/ModelSelector/ModelSelector";
import { ThinkingSelectorControl } from "@/browser/components/ThinkingSelector/ThinkingSelector";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/browser/components/SelectPrimitive/SelectPrimitive";
import { copyToClipboard } from "@/browser/utils/clipboard";
import { useExperimentValue } from "@/browser/hooks/useExperiments";
import { getDefaultModel, useModelsFromSettings } from "@/browser/hooks/useModelsFromSettings";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { useWorkspaceAiSelection } from "@/browser/utils/workspaceAiSettingsSync";
import { resolveInheritedLayerModel } from "@/browser/utils/workspaceModeAi";
import {
  getAppConfigStore,
  updateUserPreferences,
  useUserPreferences,
} from "@/browser/stores/AppConfigStore";
import { CUSTOM_EVENTS, createCustomEvent } from "@/common/constants/events";
import { SCRATCH_PROJECT_CONFIG_KEY } from "@/common/constants/scratch";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import type { AgentAiProfile } from "@/common/types/agentAiSettings";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import {
  AGENT_AI_DEFAULTS_SCALAR_FIELDS,
  AGENT_AI_SUBAGENT_PROFILE_FIELDS,
  isEmptyAgentAiDefaultsEntry,
  isEmptyAgentAiSubagentProfile,
  normalizeAgentAiDefaults,
  type AgentAiDefaults,
  type AgentAiDefaultsEntry,
  type AgentAiSubagentProfile,
} from "@/common/types/agentAiDefaults";
import {
  DEFAULT_TASK_SETTINGS,
  TASK_SETTINGS_LIMITS,
  normalizeTaskSettings,
  type TaskSettings,
} from "@/common/types/tasks";
import {
  coerceThinkingLevel,
  THINKING_LEVEL_OFF,
  type OpenAIReasoningMode,
  type ThinkingLevel,
} from "@/common/types/thinking";
import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import {
  aiSettingsBaseOf,
  collectDeclaredAncestorLayers,
  getAgentAiSettingsBases,
} from "@/common/utils/ai/agentAncestorLayers";
import { CacheTtlSchema, type ServiceTier } from "@/common/config/schemas/providersConfig";
import type { AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import { resolveAgentCacheTtl } from "@/common/utils/ai/resolveAgentAiSettings";
import { useProvidersConfig } from "@/browser/hooks/useProvidersConfig";
import { getErrorMessage } from "@/common/utils/errors";
import { isConnectionLostError } from "@/browser/contexts/connectionLink";
import { enforceThinkingPolicy } from "@/common/utils/thinking/policy";
import { normalizeAgentId } from "@/common/utils/agentIds";
import { WORKSPACE_DEFAULTS } from "@/constants/workspaceDefaults";
import {
  FALLBACK_AGENTS,
  deriveTasksSectionAgentGroups,
  isSubagentOnlyAgent,
} from "./TasksSection.agents";
import { SettingRow, SettingsGroup, SettingsMark } from "../Components/SettingsLayout";
import { CompactionStrategySetting } from "./CompactionStrategySetting";
import { KeepScreenAwakeSetting } from "./KeepScreenAwakeSetting";
import { UsageTelemetrySetting } from "./UsageTelemetrySetting";
import { TaskLimitInput } from "./TaskLimitInput";

const INHERIT = "__inherit__";
/** Shown while an autosave waits for the connection. */
const OFFLINE_SAVE_MESSAGE =
  "Not connected to the Xum server. Your changes save after it reconnects.";

// Agents whose requests run outside the send path (raw streamText: Dream in
// memoryConsolidation, Name Workspace in workspaceTitleGenerator) and never
// apply reasoningMode. Never offer a Pro/Cyber toggle that cannot affect requests.
// Compact stays eligible: compaction goes through the send path, which
// threads reasoningMode.
const HEADLESS_REASONING_AGENT_IDS = new Set(["dream", "name_workspace"]);
/** The status page agent runs with thinking off (raw streamText, no provider options). */
const NO_REASONING_AGENT_IDS = new Set(["status_page"]);
/** Raw streamText agents never take the send path, so a prompt-cache TTL there does nothing. */
const NO_CACHE_TTL_AGENT_IDS = new Set([
  ...HEADLESS_REASONING_AGENT_IDS,
  ...NO_REASONING_AGENT_IDS,
]);
const CACHE_TTL_LABELS: Record<AnthropicCacheTtl, string> = {
  "5m": "5 minutes",
  "1h": "1 hour",
};

/**
 * The status page agent only runs when Artifacts, Agent interface view and Status page agent are
 * all on (see statusPageAgentService); its Settings card mirrors that gate.
 */
function useStatusPageAgentEnabled(): boolean {
  const artifactsEnabled = useExperimentValue(EXPERIMENT_IDS.ARTIFACTS);
  const agentInterfaceEnabled = useExperimentValue(EXPERIMENT_IDS.ARTIFACTS_AGENT_INTERFACE);
  const statusPageAgentFlag = useExperimentValue(EXPERIMENT_IDS.ARTIFACTS_STATUS_PAGE_AGENT);
  return artifactsEnabled && agentInterfaceEnabled && statusPageAgentFlag;
}

function getAgentDefinitionPath(agent: AgentDefinitionDescriptor): string | null {
  switch (agent.scope) {
    case "project":
      return `.xum/agents/${agent.id}.md`;
    case "global":
      return `~/.xum/agents/${agent.id}.md`;
    default:
      return null;
  }
}

function updateAgentDefaultEntry(
  previous: AgentAiDefaults,
  agentId: string,
  update: (entry: AgentAiDefaultsEntry) => void
): AgentAiDefaults {
  const normalizedId = normalizeAgentId(agentId, WORKSPACE_DEFAULTS.agentId);

  const next = { ...previous };
  const existing = next[normalizedId] ?? {};
  const updated: AgentAiDefaultsEntry = { ...existing };
  update(updated);

  if (updated.modelString && updated.thinkingLevel) {
    updated.thinkingLevel = enforceThinkingPolicy(updated.modelString, updated.thinkingLevel);
  }

  if (isEmptyAgentAiDefaultsEntry(updated)) {
    delete next[normalizedId];
  } else {
    next[normalizedId] = updated;
  }

  return next;
}

/** Updates an agent's sparse delegated-run override profile (entry.subagent). */
function updateAgentSubagentProfile(
  previous: AgentAiDefaults,
  agentId: string,
  update: (profile: AgentAiSubagentProfile) => void
): AgentAiDefaults {
  return updateAgentDefaultEntry(previous, agentId, (entry) => {
    const profile: AgentAiSubagentProfile = { ...entry.subagent };
    update(profile);

    if (profile.modelString && profile.thinkingLevel) {
      profile.thinkingLevel = enforceThinkingPolicy(profile.modelString, profile.thinkingLevel);
    }

    if (isEmptyAgentAiSubagentProfile(profile)) {
      delete entry.subagent;
    } else {
      entry.subagent = profile;
    }
  });
}

interface TasksSectionSavePayload {
  taskSettings: TaskSettings;
  agentAiDefaults: AgentAiDefaults;
}

type TasksSectionPart = "behavior" | "agents";

/**
 * Behavior and Agents each mount their own TasksSection, so each holds a copy of the other's
 * config from its own load. Sending only the owned field keeps a stale copy from overwriting the
 * other section's newer edit (the backend leaves an absent field unchanged).
 */
function ownedSavePayload(
  part: TasksSectionPart,
  payload: TasksSectionSavePayload
): { taskSettings: TaskSettings } | { agentAiDefaults: AgentAiDefaults } {
  return part === "behavior"
    ? { taskSettings: payload.taskSettings }
    : { agentAiDefaults: payload.agentAiDefaults };
}

/** Only Agents edits agent defaults; Behavior must not publish its loaded copy of them. */
function ownedOptimisticConfig(part: TasksSectionPart, agentAiDefaults: AgentAiDefaults) {
  return part === "agents" ? { agentAiDefaults } : {};
}

interface PendingSaveFlushProps {
  part: TasksSectionPart;
  /** Null until the config loaded: a flush before that would save defaults over the config. */
  api: ReturnType<typeof useAPI>["api"];
  saveTimerRef: { current: ReturnType<typeof setTimeout> | null };
  savingRef: { current: boolean };
  pendingSaveRef: { current: TasksSectionSavePayload | null };
}

function usePendingSaveFlush(props: PendingSaveFlushProps): void {
  // Flush any pending debounced save on unmount and on pagehide so changes aren't lost: a
  // reload does not unmount React, so a change made in the last 400 ms was lost (#7157).
  // Best effort: the page can go away before the request leaves.
  const { part, api, saveTimerRef, savingRef, pendingSaveRef } = props;
  useEffect(() => {
    if (!api) return;

    const flushPendingSave = () => {
      clearSaveTimer(saveTimerRef);

      if (savingRef.current) return;
      const payload = pendingSaveRef.current;
      if (!payload) return;

      pendingSaveRef.current = null;
      savingRef.current = true;
      void api.config
        .saveConfig(ownedSavePayload(part, payload))
        .catch(() => undefined)
        .finally(() => {
          savingRef.current = false;
        });
    };
    const onPageHide = () => {
      if (!savingRef.current) {
        flushPendingSave();
        return;
      }
      // An autosave is in flight: its completion would send the newer change, but the page can
      // be gone by then. Send it now too (best effort, after the in-flight save on the channel).
      clearSaveTimer(saveTimerRef);
      const payload = pendingSaveRef.current;
      if (!payload) return;
      pendingSaveRef.current = null;
      void api.config.saveConfig(ownedSavePayload(part, payload)).catch(() => undefined);
    };
    window.addEventListener("pagehide", onPageHide);

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      flushPendingSave();
    };
  }, [part, api, saveTimerRef, savingRef, pendingSaveRef]);
}

function renderPolicySummary(agent: AgentDefinitionDescriptor): React.ReactNode {
  const isCompact = agent.id === "compact";

  const baseDescription = (() => {
    if (isCompact) {
      return {
        title: "Base: compact",
        note: "Internal no-tools mode.",
      };
    }

    if (agent.base) {
      return {
        title: `Base: ${agent.base}`,
        note: "Inherits prompt/tools from base.",
      };
    }

    return {
      title: "Base: (none)",
      note: "No base agent configured.",
    };
  })();

  const pieces: React.ReactNode[] = [
    <Tooltip key="base-policy">
      <TooltipTrigger asChild>
        <span className="cursor-help underline decoration-dotted underline-offset-2">
          {baseDescription.title.toLowerCase()}
        </span>
      </TooltipTrigger>
      <TooltipContent align="start" className="max-w-80 whitespace-normal">
        <div className="font-medium">{baseDescription.title}</div>
        <div className="text-muted mt-2 text-xs">{baseDescription.note}</div>
      </TooltipContent>
    </Tooltip>,
  ];

  const toolAdd = agent.tools?.add ?? [];
  const toolRemove = agent.tools?.remove ?? [];
  const toolRuleCount = toolAdd.length + toolRemove.length;

  if (toolRuleCount > 0 || agent.base) {
    pieces.push(
      <Tooltip key="tools">
        <TooltipTrigger asChild>
          <span className="cursor-help underline decoration-dotted underline-offset-2">
            {toolRuleCount > 0 ? `tools: ${toolRuleCount}` : "tools: inherited"}
          </span>
        </TooltipTrigger>
        <TooltipContent align="start" className="max-w-80 whitespace-normal">
          <div className="font-medium">Tools</div>
          {toolRuleCount > 0 ? (
            <ul className="mt-1 space-y-0.5">
              {toolAdd.map((pattern) => (
                <li key={`add:${pattern}`}>
                  <span className="text-success-text">+</span> <code>{pattern}</code>
                </li>
              ))}
              {toolRemove.map((pattern) => (
                <li key={`remove:${pattern}`}>
                  <span className="text-red-500">−</span> <code>{pattern}</code>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted mt-1 text-xs">Inherited from base.</div>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <>
      {pieces.map((piece, idx) => (
        <React.Fragment key={idx}>
          {idx > 0 ? " • " : null}
          {piece}
        </React.Fragment>
      ))}
    </>
  );
}

function areTaskSettingsEqual(a: TaskSettings, b: TaskSettings): boolean {
  return (
    a.maxParallelAgentTasks === b.maxParallelAgentTasks &&
    a.maxTaskNestingDepth === b.maxTaskNestingDepth &&
    a.proposePlanImplementReplacesChatHistory === b.proposePlanImplementReplacesChatHistory
  );
}

function areSubagentProfilesEqual(
  a: AgentAiSubagentProfile | undefined,
  b: AgentAiSubagentProfile | undefined
): boolean {
  return AGENT_AI_SUBAGENT_PROFILE_FIELDS.every(
    (field) => (a?.[field] ?? undefined) === (b?.[field] ?? undefined)
  );
}

function areAgentAiDefaultsEqual(a: AgentAiDefaults, b: AgentAiDefaults): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }

  aKeys.sort();
  bKeys.sort();

  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i];
    if (key !== bKeys[i]) {
      return false;
    }

    const aEntry = a[key];
    const bEntry = b[key];
    if (
      AGENT_AI_DEFAULTS_SCALAR_FIELDS.some(
        (field) => (aEntry?.[field] ?? undefined) !== (bEntry?.[field] ?? undefined)
      )
    ) {
      return false;
    }
    if (!areSubagentProfilesEqual(aEntry?.subagent, bEntry?.subagent)) {
      return false;
    }
  }

  return true;
}
/** Offline, or before a load answered: an edit then would be lost or replaced. */
function areControlsLocked(offline: boolean, loaded: boolean): boolean {
  return offline || !loaded;
}

function clearSaveTimer(timerRef: { current: ReturnType<typeof setTimeout> | null }): void {
  if (timerRef.current) clearTimeout(timerRef.current);
  timerRef.current = null;
}

function coerceAgentId(value: unknown): string {
  return normalizeAgentId(value, WORKSPACE_DEFAULTS.agentId);
}

interface AiDefaultsControlsProps {
  modelValue: string;
  thinkingValue: string;
  reasoningModeValue: OpenAIReasoningMode;
  reasoningModeInherited?: boolean;
  modelCapabilitiesDeferred?: boolean;
  /** Forwarded to the picker; false hides the Pro and Cyber toggles (e.g. Dream, whose requests never apply reasoningMode). */
  allowReasoningModes?: boolean;
  /** False hides the Reasoning control for agents whose runs never apply a thinking level. */
  showReasoning?: boolean;
  effectiveModel: string | undefined;
  models: string[];
  hiddenModelsForSelector: string[];
  inheritLabel?: string;
  showThinkingResetButton?: boolean;
  modelAutoRouting?: { active: boolean; onSelect: () => void };
  thinkingAutoRouting?: { active: boolean; onSelect: () => void };
  /** Absent hides the Prompt cache control (headless agents). */
  cacheTtl?: PromptCacheTtlControlProps;
  /** Absent hides Fast mode (internal agents; see agentSpeedField). */
  speed?: SpeedControlProps;
  onModelChange: (value: string) => void;
  onThinkingChange: (value: string) => void;
  onReasoningModeChange: (mode: OpenAIReasoningMode) => void;
}

interface SpeedControlProps {
  /** The card's own Settings value; undefined inherits. */
  value: ServiceTier | undefined;
  /** The speed a declared base's Settings give this agent when it sets none. */
  inheritedValue?: ServiceTier;
  onChange: (tier: ServiceTier) => void;
}

/**
 * Which stored speed a card edits: a UI agent's card sets the speed the composer starts its chats
 * at, a sub-agent's card the speed of its delegated runs, which never read the chat speed.
 */
type AgentSpeedField = "chatServiceTier" | "serviceTier";

function agentSpeedField(agent: AgentDefinitionDescriptor): AgentSpeedField | null {
  if (agent.uiSelectable) return "chatServiceTier";
  return isSubagentOnlyAgent(agent) ? "serviceTier" : null;
}

/**
 * Stores a card's Fast toggle. A pick equal to what the card inherits (a base's speed, else
 * Standard) deletes the field so the map stays sparse; any other pick is stored, so turning Fast
 * off under a Fast base saves Standard.
 */
function applyAgentSpeed(
  target: { chatServiceTier?: ServiceTier; serviceTier?: ServiceTier },
  field: AgentSpeedField,
  tier: ServiceTier,
  inherited: ServiceTier | undefined
): void {
  if (tier === (inherited ?? "default")) {
    delete target[field];
  } else {
    target[field] = tier;
  }
}

/**
 * The speed an agent inherits from its declared bases' Settings, as the resolver ranks them for
 * that kind of run: for chats each base's chat speed; for a sub-agent run each base's delegated
 * profile, then its entry. The implicit Exec fallback contributes no speed (it is reasoning-only
 * in resolveAgentAiSettings).
 */
/** A base's speed for that kind of run: its chat speed, else its delegated profile, then entry. */
function storedAgentSpeed(
  entry: AgentAiDefaultsEntry | undefined,
  field: AgentSpeedField
): ServiceTier | undefined {
  if (field === "chatServiceTier") return entry?.chatServiceTier;
  return entry?.subagent?.serviceTier ?? entry?.serviceTier;
}

function inheritedAgentSpeed(
  agentId: string,
  field: AgentSpeedField,
  bases: ReadonlyMap<string, string | undefined>,
  agentAiDefaults: AgentAiDefaults
): ServiceTier | undefined {
  const visited = new Set<string>([agentId]);
  for (let base = bases.get(agentId); base != null && !visited.has(base); base = bases.get(base)) {
    visited.add(base);
    const tier = storedAgentSpeed(agentAiDefaults[base], field);
    if (tier != null) return tier;
  }
  return undefined;
}

/**
 * The picker's Fast props for a card: none without a speed control. A card shows its own value,
 * else what its bases give it, never the provider's default speed: unset reads as off, so
 * turning Fast off returns the card to inherit.
 */
function fastModeSelectorProps(speed: SpeedControlProps | undefined): {
  allowFastMode: boolean;
  serviceTier: ServiceTier;
  onServiceTierChange?: (tier: ServiceTier) => void;
} {
  if (speed == null) return { allowFastMode: false, serviceTier: "default" };
  return {
    allowFastMode: true,
    serviceTier: speed.value ?? speed.inheritedValue ?? "default",
    onServiceTierChange: speed.onChange,
  };
}

/** A card's Fast control over the speed stored on `target` (its entry or delegated profile). */
/**
 * An agent card's Fast control over the speed its kind of card stores (agentSpeedField), or none
 * for internal agents. Kept outside TasksSection so the component's branching does not grow.
 */
function agentCardSpeedControl(
  agent: AgentDefinitionDescriptor,
  entry: AgentAiDefaultsEntry | undefined,
  bases: ReadonlyMap<string, string | undefined>,
  agentAiDefaults: AgentAiDefaults,
  onChange: (field: AgentSpeedField, tier: ServiceTier) => void
): SpeedControlProps | undefined {
  const field = agentSpeedField(agent);
  if (field == null) return undefined;
  return {
    value: entry?.[field],
    inheritedValue: inheritedAgentSpeed(agent.id, field, bases, agentAiDefaults),
    onChange: (tier) => onChange(field, tier),
  };
}

function speedControlOf(
  target: { serviceTier?: ServiceTier } | undefined,
  onChange: (tier: ServiceTier) => void,
  inheritedValue?: ServiceTier
): SpeedControlProps {
  return { value: target?.serviceTier, inheritedValue, onChange };
}

interface PromptCacheTtlControlProps {
  /** Distinct per card: the UI Exec and delegated Exec cards both show one. */
  ariaLabel: string;
  /** The agent's own Settings value for this kind of run; undefined inherits. */
  value: AnthropicCacheTtl | undefined;
  /** What Inherit resolves to, shown in its label. */
  inheritedValue: AnthropicCacheTtl;
  onChange: (value: AnthropicCacheTtl | undefined) => void;
}

function PromptCacheTtlControl(props: PromptCacheTtlControlProps) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-muted text-xs">Prompt cache</div>
      <Select
        value={props.value ?? INHERIT}
        onValueChange={(next) => props.onChange(CacheTtlSchema.safeParse(next).data)}
      >
        <SelectTrigger className="bg-modal-bg h-9 w-full max-w-60" aria-label={props.ariaLabel}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={INHERIT}>
            Inherit ({CACHE_TTL_LABELS[props.inheritedValue]})
          </SelectItem>
          <SelectItem value="5m">{CACHE_TTL_LABELS["5m"]}</SelectItem>
          <SelectItem value="1h">{CACHE_TTL_LABELS["1h"]}</SelectItem>
        </SelectContent>
      </Select>
      <div className="text-muted text-xs">Applies to Anthropic models only.</div>
    </div>
  );
}

/**
 * Where each kind of run keeps an agent's own prompt-cache TTL: interactive runs in its entry,
 * delegated runs in its `subagent` profile, so delegated Exec can differ from UI Exec.
 */
const CACHE_TTL_SLOTS: Record<
  AgentAiProfile,
  {
    ariaLabel: (agentId: string) => string;
    read: (entry: AgentAiDefaultsEntry | undefined) => AnthropicCacheTtl | undefined;
    update: (
      previous: AgentAiDefaults,
      agentId: string,
      update: (target: { cacheTtl?: AnthropicCacheTtl }) => void
    ) => AgentAiDefaults;
  }
> = {
  interactive: {
    ariaLabel: (agentId) => `${agentId} prompt cache duration`,
    read: (entry) => entry?.cacheTtl,
    update: updateAgentDefaultEntry,
  },
  subagent: {
    ariaLabel: (agentId) => `${agentId} sub-agent prompt cache duration`,
    read: (entry) => entry?.subagent?.cacheTtl,
    update: updateAgentSubagentProfile,
  },
};

function withAgentCacheTtl(
  previous: AgentAiDefaults,
  agentId: string,
  profile: AgentAiProfile,
  value: AnthropicCacheTtl | undefined
): AgentAiDefaults {
  return CACHE_TTL_SLOTS[profile].update(previous, agentId, (target) => {
    if (value === undefined) {
      delete target.cacheTtl;
    } else {
      target.cacheTtl = value;
    }
  });
}

/**
 * The Prompt cache control of one agent card, or undefined where a TTL does nothing. Inherit
 * shows what the backend resolves for this kind of run without the agent's own value: the
 * shared per-agent walk (a delegated run first reads the agent's interactive value; then its
 * frontmatter and each declared base), then the global Anthropic TTL.
 */
function buildPromptCacheTtlProps(input: {
  agentId: string;
  profile: AgentAiProfile;
  definition: AgentDefinitionDescriptor | undefined;
  listedAgents: readonly AgentDefinitionDescriptor[];
  agentAiDefaults: AgentAiDefaults;
  providersConfig: ProvidersConfigMap | null;
  onChange: (value: AnthropicCacheTtl | undefined) => void;
}): PromptCacheTtlControlProps | undefined {
  if (NO_CACHE_TTL_AGENT_IDS.has(input.agentId)) return undefined;
  // agents.list resolves each agent's layers as a run does. Only the fallback list and agents
  // whose definition did not resolve walk the listed agents' declared bases instead.
  const layers = input.definition?.aiLayers ?? {
    targetDefinitionAiDefaults: input.definition?.aiDefaults,
    ancestors: collectDeclaredAncestorLayers(
      input.agentId,
      new Map(
        input.listedAgents.map((agent) => [
          agent.id,
          {
            base: aiSettingsBaseOf(agent),
            // A resolved agent's aiDefaults merge its bases' frontmatter, which the backend
            // ranks below those bases' Settings, so the walk takes only its own layer.
            definitionAiDefaults: agent.aiLayers
              ? agent.aiLayers.targetDefinitionAiDefaults
              : agent.aiDefaults,
          },
        ])
      )
    ),
  };
  const slot = CACHE_TTL_SLOTS[input.profile];
  const inherited = resolveAgentCacheTtl({
    targetAgentId: input.agentId,
    profile: input.profile,
    agentAiDefaults: withAgentCacheTtl(
      input.agentAiDefaults,
      input.agentId,
      input.profile,
      undefined
    ),
    ...layers,
  });
  return {
    ariaLabel: slot.ariaLabel(input.agentId),
    value: slot.read(input.agentAiDefaults[input.agentId]),
    inheritedValue: inherited?.value ?? input.providersConfig?.anthropic?.cacheTtl ?? "5m",
    onChange: input.onChange,
  };
}

/** The Reasoning half of AiDefaultsControls. */
function ReasoningDefaultsControl(props: AiDefaultsControlsProps & { inheritLabel: string }) {
  return (
    <div className="space-y-1">
      <div className="text-muted text-xs">Reasoning</div>
      <div className="flex items-center gap-2">
        {/* Reasoning defaults share the composer picker. Speed stays a per-chat choice for
            interactive runs, so only sub-agent cards offer Fast. */}
        <ThinkingSelectorControl
          modelString={props.effectiveModel}
          modelCapabilitiesDeferred={props.modelCapabilitiesDeferred}
          thinkingLevel={coerceThinkingLevel(props.thinkingValue) ?? THINKING_LEVEL_OFF}
          onThinkingLevelChange={(level) => props.onThinkingChange(level)}
          reasoningMode={props.reasoningModeValue}
          reasoningModeInherited={props.reasoningModeInherited}
          onReasoningModeChange={props.onReasoningModeChange}
          allowReasoningModes={props.allowReasoningModes}
          {...fastModeSelectorProps(props.speed)}
          variant="box"
          inheritOption={{
            label: props.inheritLabel,
            // Inherit remains the fallback, but only Auto reads as selected.
            selected: props.thinkingValue === INHERIT && props.thinkingAutoRouting?.active !== true,
            onSelect: () => props.onThinkingChange(INHERIT),
          }}
          autoRouting={props.thinkingAutoRouting}
        />
        {props.showThinkingResetButton === true && props.thinkingValue !== INHERIT ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-9 px-2"
            onClick={() => props.onThinkingChange(INHERIT)}
          >
            Reset
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function AiDefaultsControls(props: AiDefaultsControlsProps) {
  const inheritLabel = props.inheritLabel ?? "Inherit";

  return (
    <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
      <div className="space-y-1">
        <div className="text-muted text-xs">Model</div>
        <div className="flex items-center gap-2">
          {/* Match the Reasoning dropdown styling for inherit defaults. */}
          <ModelSelector
            value={props.modelValue === INHERIT ? "" : props.modelValue}
            emptyLabel={inheritLabel}
            onChange={(value) => props.onModelChange(value.trim().length > 0 ? value : INHERIT)}
            models={props.models}
            hiddenModels={props.hiddenModelsForSelector}
            variant="box"
            className="bg-modal-bg"
            autoRouting={props.modelAutoRouting}
          />
          {props.modelValue !== INHERIT || props.modelAutoRouting?.active === true ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 px-2"
              onClick={() => props.onModelChange(INHERIT)}
            >
              Reset
            </Button>
          ) : null}
        </div>
      </div>

      {props.showReasoning === false ? null : (
        <ReasoningDefaultsControl {...props} inheritLabel={inheritLabel} />
      )}

      {props.cacheTtl ? <PromptCacheTtlControl {...props.cacheTtl} /> : null}
    </div>
  );
}

/**
 * Task settings and agent defaults load and autosave together (one saveConfig payload), so both
 * sections mount this component and differ only in what they render: `behavior` is the task,
 * context and system rows (the Behavior section), `agents` the per-agent model defaults.
 */
export function TasksSection(props: { part: TasksSectionPart }) {
  const { api } = useAPI();
  // The autosave sends only through a live client. Offline it keeps the change pending and says
  // so: the reload after the reconnect keeps a pending change, and the autosave sends it then.
  const liveApi = useLiveAPI();
  const liveApiRef = useRef(liveApi);
  useEffect(() => {
    liveApiRef.current = liveApi;
  }, [liveApi]);
  const { selectedWorkspace, pendingNewWorkspaceProject } = useWorkspaceContext();
  // Settings opened over a project page has no workspace; list that project's agents so its
  // overrides reach the cards (the Prompt cache Inherit label included). Scratch is no project.
  const agentsProjectPath =
    selectedWorkspace?.projectPath ??
    (pendingNewWorkspaceProject !== SCRATCH_PROJECT_CONFIG_KEY
      ? (pendingNewWorkspaceProject ?? undefined)
      : undefined);
  const agentsWorkspaceId = selectedWorkspace?.workspaceId;

  const agentsScopeRef = useRef({ projectPath: agentsProjectPath, workspaceId: agentsWorkspaceId });
  useEffect(() => {
    agentsScopeRef.current = { projectPath: agentsProjectPath, workspaceId: agentsWorkspaceId };
  }, [agentsProjectPath, agentsWorkspaceId]);

  const [taskSettings, setTaskSettings] = useState<TaskSettings>(DEFAULT_TASK_SETTINGS);
  const [agentAiDefaults, setAgentAiDefaults] = useState<AgentAiDefaults>({});

  const [agents, setAgents] = useState<AgentDefinitionDescriptor[]>([]);
  const [enabledAgentIds, setEnabledAgentIds] = useState<string[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentsLoadFailed, setAgentsLoadFailed] = useState(false);

  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingRef = useRef(false);
  const pendingSaveRef = useRef<TasksSectionSavePayload | null>(null);

  const { models, hiddenModelsForSelector } = useModelsFromSettings();
  const { config: providersConfig } = useProvidersConfig();
  const newWorkspaceDefaultAgentId = coerceAgentId(
    useUserPreferences((preferences) => preferences.ai?.globalDefaults?.agentId)
  );
  const portableDesktopEnabled = useExperimentValue(EXPERIMENT_IDS.PORTABLE_DESKTOP);
  const autoModelRoutingEnabled = useExperimentValue(EXPERIMENT_IDS.AUTO_MODEL_ROUTING);
  // Dream only runs when both flags are on (see memoryConsolidationService);
  // mirror that gate for its Settings card.
  const memoryEnabled = useExperimentValue(EXPERIMENT_IDS.MEMORY);
  const memoryConsolidationFlag = useExperimentValue(EXPERIMENT_IDS.MEMORY_CONSOLIDATION);
  const memoryConsolidationEnabled = memoryEnabled && memoryConsolidationFlag;
  const statusPageAgentEnabled = useStatusPageAgentEnabled();

  // Resolve the workspace's active model so that when a sub-agent's model is
  // "Inherit", we show thinking levels for the workspace model (falling back to
  // the global default). This mirrors the workspace model resolution chain used when sending messages.
  const selectedWorkspaceId = selectedWorkspace?.workspaceId ?? "";
  const workspaceModel = useWorkspaceAiSelection(selectedWorkspaceId).model;
  const inheritedEffectiveModel = selectedWorkspaceId ? workspaceModel : getDefaultModel();

  const lastSyncedTaskSettingsRef = useRef<TaskSettings | null>(null);
  const lastSyncedAgentAiDefaultsRef = useRef<AgentAiDefaults | null>(null);
  const shownAgentsScopeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!api) return;

    setLoaded(false);
    setLoadFailed(false);
    setSaveError(null);

    void api.config
      .getConfig()
      .then((cfg) => {
        // A reload after a reconnect keeps values the user changed and not yet saved: the
        // autosave sends them through the new client once `loaded` is back.
        if (pendingSaveRef.current != null || savingRef.current) {
          setLoaded(true);
          return;
        }
        const normalizedTaskSettings = normalizeTaskSettings(cfg.taskSettings);
        setTaskSettings(normalizedTaskSettings);
        const normalizedAgentDefaults = normalizeAgentAiDefaults(cfg.agentAiDefaults);
        setAgentAiDefaults(normalizedAgentDefaults);

        setLoadFailed(false);
        lastSyncedTaskSettingsRef.current = normalizedTaskSettings;
        lastSyncedAgentAiDefaultsRef.current = normalizedAgentDefaults;

        setLoaded(true);
      })
      .catch((error: unknown) => {
        // A lost connection is no load failure: the reconnect loads again.
        if (isConnectionLostError(error)) return;
        setSaveError(getErrorMessage(error));
        setLoadFailed(true);
        setLoaded(true);
      });
  }, [api]);

  useEffect(() => {
    if (!api) return;

    const projectPath = agentsProjectPath;
    const workspaceId = agentsWorkspaceId;
    if (!projectPath) {
      setAgents([]);
      setEnabledAgentIds(FALLBACK_AGENTS.map((agent) => agent.id));
      setAgentsLoaded(true);
      setAgentsLoadFailed(false);
      return;
    }

    let cancelled = false;
    // Only a new scope shows "Loading agents…": a new client (reconnect) reloads the same
    // scope behind the shown list.
    const scope = JSON.stringify([projectPath, workspaceId]);
    if (shownAgentsScopeRef.current !== scope) {
      shownAgentsScopeRef.current = scope;
      setAgentsLoaded(false);
      setAgentsLoadFailed(false);
    }

    void Promise.all([
      api.agents.list({ projectPath, workspaceId }),
      api.agents.list({ projectPath, workspaceId, includeDisabled: true }),
    ])
      .then(([enabled, all]) => {
        if (cancelled) return;
        setAgents(all);
        setEnabledAgentIds(enabled.map((agent) => agent.id));
        setAgentsLoadFailed(false);
        setAgentsLoaded(true);
      })
      .catch((error: unknown) => {
        if (cancelled || isConnectionLostError(error)) return;
        setAgents([]);
        setEnabledAgentIds(FALLBACK_AGENTS.map((agent) => agent.id));
        setAgentsLoadFailed(true);
        setAgentsLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [api, agentsProjectPath, agentsWorkspaceId]);

  useEffect(() => {
    if (!loaded) return;
    if (loadFailed) return;

    pendingSaveRef.current = {
      taskSettings,
      agentAiDefaults,
    };
    const lastTaskSettings = lastSyncedTaskSettingsRef.current;
    const lastAgentDefaults = lastSyncedAgentAiDefaultsRef.current;

    if (
      lastTaskSettings &&
      lastAgentDefaults &&
      areTaskSettingsEqual(lastTaskSettings, taskSettings) &&
      areAgentAiDefaultsEqual(lastAgentDefaults, agentAiDefaults)
    ) {
      pendingSaveRef.current = null;
      clearSaveTimer(saveTimerRef);
      return;
    }

    if (!liveApi) {
      // Offline: the change stays pending (the reload after the reconnect keeps it) and the
      // autosave sends it once this effect runs with the new client.
      clearSaveTimer(saveTimerRef);
      setSaveError(OFFLINE_SAVE_MESSAGE);
      return;
    }

    // Readers of the shared store see the edit before the debounced save lands.
    getAppConfigStore().updateOptimistically(ownedOptimisticConfig(props.part, agentAiDefaults));

    clearSaveTimer(saveTimerRef);

    saveTimerRef.current = setTimeout(() => {
      const flush = () => {
        if (savingRef.current) return;
        // The live client now, not this effect's: a retry after a lost connection must not take
        // the pending change while offline (it would fail again and lose it).
        const client = liveApiRef.current;
        if (!client) return;

        const payload = pendingSaveRef.current;
        if (!payload) return;

        pendingSaveRef.current = null;
        savingRef.current = true;
        void client.config
          .saveConfig(ownedSavePayload(props.part, payload))
          .then(() => {
            const previousAgentDefaults = lastSyncedAgentAiDefaultsRef.current;
            const agentDefaultsChanged =
              !previousAgentDefaults ||
              !areAgentAiDefaultsEqual(previousAgentDefaults, payload.agentAiDefaults);

            lastSyncedTaskSettingsRef.current = payload.taskSettings;
            lastSyncedAgentAiDefaultsRef.current = payload.agentAiDefaults;
            setSaveError(null);

            if (agentDefaultsChanged) {
              window.dispatchEvent(createCustomEvent(CUSTOM_EVENTS.AGENTS_REFRESH_REQUESTED));

              const { projectPath, workspaceId } = agentsScopeRef.current;
              if (!projectPath) {
                return;
              }

              // Refresh in the background so enablement inheritance stays accurate after saving
              // defaults, but keep the existing list rendered to avoid a "Loading agents…" flash
              // while the user tweaks values.
              setAgentsLoadFailed(false);
              void Promise.all([
                client.agents.list({ projectPath, workspaceId }),
                client.agents.list({ projectPath, workspaceId, includeDisabled: true }),
              ])
                .then(([enabled, all]) => {
                  setAgents(all);
                  setEnabledAgentIds(enabled.map((agent) => agent.id));
                  setAgentsLoadFailed(false);
                  setAgentsLoaded(true);
                })
                .catch(() => {
                  setAgents([]);
                  setEnabledAgentIds(FALLBACK_AGENTS.map((agent) => agent.id));
                  setAgentsLoadFailed(true);
                  setAgentsLoaded(true);
                });
            }
          })
          .catch((error: unknown) => {
            setSaveError(getErrorMessage(error));
          })
          .finally(() => {
            savingRef.current = false;
            flush();
          });
      };

      flush();
    }, 400);

    return () => {
      clearSaveTimer(saveTimerRef);
    };
  }, [liveApi, agentAiDefaults, loaded, loadFailed, taskSettings, props.part]);

  usePendingSaveFlush({
    part: props.part,
    api: loaded && !loadFailed ? api : null,
    saveTimerRef,
    savingRef,
    pendingSaveRef,
  });

  // TaskLimitInput decides when a typed value is ready (#6384); this clamps and saves it.
  const setMaxParallelAgentTasks = (value: number) => {
    setTaskSettings((prev) => normalizeTaskSettings({ ...prev, maxParallelAgentTasks: value }));
  };

  // TaskLimitInput decides when a typed value is ready (#6384); this clamps and saves it.
  const setMaxTaskNestingDepth = (value: number) => {
    setTaskSettings((prev) => normalizeTaskSettings({ ...prev, maxTaskNestingDepth: value }));
  };

  const setProposePlanImplementReplacesChatHistory = (value: boolean) => {
    setTaskSettings((prev) =>
      normalizeTaskSettings({ ...prev, proposePlanImplementReplacesChatHistory: value })
    );
  };

  const setNewWorkspaceDefaultAgentId = (agentId: string) => {
    updateUserPreferences({ ai: { globalDefaults: { agentId: coerceAgentId(agentId) } } });
  };

  const setAgentModel = (agentId: string, value: string) => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        // Any non-Auto model selection exits Auto.
        delete updated.autoModelRouting;
        if (value === INHERIT || value.trim().length === 0) {
          delete updated.modelString;
        } else {
          updated.modelString = value;
        }
      })
    );
  };

  const setAgentThinking = (agentId: string, value: string) => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        delete updated.autoThinkingLevel;
        if (value === INHERIT) {
          // The Inherit row resets the whole reasoning config: a retained
          // reasoning override would be invisible (explicit "standard" renders
          // identically to absent) with no other way to remove it. Speed too: its
          // toggle hides on models without Fast.
          delete updated.thinkingLevel;
          delete updated.reasoningMode;
          delete updated.serviceTier;
          delete updated.chatServiceTier;
          return;
        }

        updated.thinkingLevel = value as ThinkingLevel;
      })
    );
  };

  // Selecting Auto keeps any concrete value as the routing fallback.
  const setAgentAutoRouting = (agentId: string, flag: "autoModelRouting" | "autoThinkingLevel") => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        updated[flag] = true;
      })
    );
  };

  // Unknown IDs may be UI agents defined elsewhere, so keep stored Auto flags clearable.
  // Delegated and internal agents never route prompts.
  const getAutoRoutingProps = (
    agentId: string,
    entry: AgentAiDefaultsEntry | undefined
  ): Pick<AiDefaultsControlsProps, "modelAutoRouting" | "thinkingAutoRouting"> =>
    autoModelRoutingEnabled
      ? {
          modelAutoRouting: {
            active: entry?.autoModelRouting === true,
            onSelect: () => setAgentAutoRouting(agentId, "autoModelRouting"),
          },
          thinkingAutoRouting: {
            active: entry?.autoThinkingLevel === true,
            onSelect: () => setAgentAutoRouting(agentId, "autoThinkingLevel"),
          },
        }
      : {};

  // Mirrors resolveAgentAiSettings' field-wise base-chain walk (ACP
  // resolution): agents without their own default inherit each field from the
  // closest ancestor that sets it, so the card must display and gate against
  // the same inherited model/mode the backend resolves.
  const resolveBaseChainDefaults = (
    agentId: string
  ): { modelString?: string; reasoningMode?: OpenAIReasoningMode } => {
    const aiSettingsBases = getAgentAiSettingsBases(listedAgents);
    const visited = new Set<string>([agentId]);
    let cursor = agentId;
    let modelString: string | undefined;
    let reasoningMode: OpenAIReasoningMode | undefined;
    while (modelString === undefined || reasoningMode === undefined) {
      const base = aiSettingsBases.get(cursor) ?? (cursor === "plan" ? "plan" : "exec");
      if (base === cursor || visited.has(base)) {
        break;
      }
      const inherited = agentAiDefaults[base];
      modelString ??= inherited?.modelString;
      reasoningMode ??= inherited?.reasoningMode;
      visited.add(base);
      cursor = base;
    }
    return { modelString, reasoningMode };
  };

  const baseChainSuppliesNonStandardMode = (agentId: string): boolean => {
    const inherited = resolveBaseChainDefaults(agentId).reasoningMode;
    return inherited !== undefined && inherited !== "standard";
  };

  // Definitions may pin ai.model (possibly an alias like "sonnet"); ACP/task
  // resolution slots it below Settings overrides and above the ambient
  // fallback (resolveAgentAiSettings), so display gating must match.
  const resolveDefinitionModel = (agent: AgentDefinitionDescriptor): string | undefined =>
    normalizeModelInput(agent.aiDefaults?.model).model ?? undefined;

  const setAgentReasoningMode = (agentId: string, mode: OpenAIReasoningMode) => {
    // "standard" is the wire default; keep entries sparse by only persisting
    // non-standard modes, unless a base agent supplies one, where deleting the
    // override would silently fall back to it.
    const inheritsNonStandard = baseChainSuppliesNonStandardMode(agentId);
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        if (mode !== "standard") {
          updated.reasoningMode = mode;
        } else if (inheritsNonStandard) {
          updated.reasoningMode = "standard";
        } else {
          delete updated.reasoningMode;
        }
      })
    );
  };

  const setSubagentModel = (agentId: string, value: string) => {
    setAgentAiDefaults((prev) =>
      updateAgentSubagentProfile(prev, agentId, (profile) => {
        if (value === INHERIT || value.trim().length === 0) {
          delete profile.modelString;
        } else {
          profile.modelString = value;
        }
      })
    );
  };

  const setSubagentThinking = (agentId: string, value: string) => {
    setAgentAiDefaults((prev) =>
      updateAgentSubagentProfile(prev, agentId, (profile) => {
        if (value === INHERIT) {
          // Clear the reasoning and speed overrides too (same rationale as setAgentThinking).
          delete profile.thinkingLevel;
          delete profile.reasoningMode;
          delete profile.serviceTier;
          return;
        }

        profile.thinkingLevel = value as ThinkingLevel;
      })
    );
  };

  const setSubagentReasoningMode = (agentId: string, mode: OpenAIReasoningMode) => {
    // The calling chat is unknown here: Standard must remain explicit even if
    // global Exec is Standard, or a Pro calling chat would override the choice.
    setAgentAiDefaults((prev) =>
      updateAgentSubagentProfile(prev, agentId, (profile) => {
        profile.reasoningMode = mode;
      })
    );
  };

  const setSubagentServiceTier = (agentId: string, tier: ServiceTier) => {
    setAgentAiDefaults((prev) =>
      // The calling chat's speed is unknown here, so off always returns this card to inherit.
      updateAgentSubagentProfile(prev, agentId, (profile) =>
        applyAgentSpeed(profile, "serviceTier", tier, undefined)
      )
    );
  };

  const setAgentSpeed = (agentId: string, field: AgentSpeedField, tier: ServiceTier) => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) =>
        applyAgentSpeed(
          updated,
          field,
          tier,
          inheritedAgentSpeed(agentId, field, getAgentAiSettingsBases(listedAgents), prev)
        )
      )
    );
  };

  const setAgentEnabled = (agentId: string, value: boolean) => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        updated.enabled = value;
      })
    );
  };

  const getCacheTtlProps = (
    agentId: string,
    definition: AgentDefinitionDescriptor | undefined,
    profile: AgentAiProfile = "interactive"
  ) =>
    buildPromptCacheTtlProps({
      agentId,
      profile,
      definition,
      listedAgents,
      agentAiDefaults,
      providersConfig,
      onChange: (value) =>
        setAgentAiDefaults((prev) => withAgentCacheTtl(prev, agentId, profile, value)),
    });

  const resetAgentEnabled = (agentId: string) => {
    setAgentAiDefaults((prev) =>
      updateAgentDefaultEntry(prev, agentId, (updated) => {
        delete updated.enabled;
      })
    );
  };

  const listedAgents = agents.length > 0 ? agents : FALLBACK_AGENTS;
  const enabledAgentIdSet = new Set(enabledAgentIds);

  const { uiAgents, subagents, internalAgents, unknownAgentIds } = useMemo(
    () =>
      deriveTasksSectionAgentGroups({
        listedAgents,
        agentAiDefaults,
        portableDesktopEnabled,
        memoryConsolidationEnabled,
        statusPageAgentEnabled,
      }),
    [
      agentAiDefaults,
      listedAgents,
      portableDesktopEnabled,
      memoryConsolidationEnabled,
      statusPageAgentEnabled,
    ]
  );
  const execSubagentAgent = listedAgents.find(
    (agent) => agent.id === "exec" && agent.subagentRunnable && agent.uiSelectable
  );

  const newWorkspaceDefaultAgentOptions = useMemo(() => {
    const options = uiAgents.map((agent) => ({
      id: agent.id,
      label: agent.name,
    }));

    if (!options.some((option) => option.id === newWorkspaceDefaultAgentId)) {
      options.unshift({
        id: newWorkspaceDefaultAgentId,
        label: `${newWorkspaceDefaultAgentId} (unavailable)`,
      });
    }

    return options;
  }, [newWorkspaceDefaultAgentId, uiAgents]);

  const renderAgentDefaults = (agent: AgentDefinitionDescriptor) => {
    const entry = agentAiDefaults[agent.id];
    const modelValue = entry?.modelString ?? INHERIT;
    const thinkingValue = entry?.thinkingLevel ?? INHERIT;
    const enabledOverride = entry?.enabled;

    const enablementLocked =
      agent.id === "exec" || agent.id === "plan" || agent.id === "compact" || agent.id === "mux";

    const enabledValue = enablementLocked
      ? true
      : typeof enabledOverride === "boolean"
        ? enabledOverride
        : enabledAgentIdSet.has(agent.id);

    const enablementTitle = enablementLocked
      ? "Core agent. Can't be disabled."
      : enabledOverride === undefined
        ? enabledValue
          ? "Enabled by agent definition."
          : "Disabled by agent definition."
        : enabledOverride
          ? "Enabled (local override)."
          : "Disabled (local override).";

    const enablementHint =
      !enablementLocked && enabledOverride === undefined && !enabledValue
        ? "Disabled by default"
        : null;
    // When model is "Inherit", resolve the effective model so the dropdown
    // shows the correct thinking levels (e.g. "max" for Opus 4.6, not "xhigh")
    // and Pro gating matches ACP resolution: the agent's own definition model
    // precedes ancestor configuration (resolveAgentAiSettings tier order), and
    // a base-chain model wins over the ambient default (otherwise an agent
    // inheriting GPT-5.6+pro from its base would hide the Pro toggle whenever
    // the ambient model isn't pro-capable).
    const inheritedDefaults = resolveBaseChainDefaults(agent.id);
    const effectiveModel =
      modelValue !== INHERIT
        ? modelValue
        : ((agent.aiLayers
            ? resolveInheritedLayerModel(agent.id, agent.aiLayers, agentAiDefaults)
            : (resolveDefinitionModel(agent) ?? inheritedDefaults.modelString)) ??
          inheritedEffectiveModel);

    const agentDefinitionPath = getAgentDefinitionPath(agent);
    const scopeNode = agentDefinitionPath ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="hover:text-foreground cursor-copy bg-transparent p-0 underline decoration-dotted underline-offset-2"
            onClick={(e) => {
              e.stopPropagation();
              void copyToClipboard(agentDefinitionPath);
            }}
          >
            {agent.scope}
          </button>
        </TooltipTrigger>
        <TooltipContent align="start" className="max-w-80 whitespace-normal">
          <div className="font-medium">Agent file</div>
          <div className="mt-1">
            <code>{agentDefinitionPath}</code>
          </div>
          <div className="text-muted mt-2 text-xs">Click to copy</div>
        </TooltipContent>
      </Tooltip>
    ) : (
      <span>{agent.scope}</span>
    );

    return (
      <div
        key={agent.id}
        className="border-border-medium bg-background-secondary rounded-md border p-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-foreground text-sm font-medium">{agent.name}</div>
            <div className="text-muted text-xs">
              {agent.id} • {scopeNode} • {renderPolicySummary(agent)}
              {agent.uiSelectable && agent.subagentRunnable ? (
                <>
                  {" "}
                  •{" "}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="cursor-help underline decoration-dotted underline-offset-2">
                        sub-agent
                      </span>
                    </TooltipTrigger>
                    <TooltipContent align="start" className="max-w-80 whitespace-normal">
                      Can be invoked as a sub-agent.
                    </TooltipContent>
                  </Tooltip>
                </>
              ) : null}
            </div>

            {agent.description ? (
              <div className="text-muted mt-1 text-xs">{agent.description}</div>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-col items-end gap-2">
            <div className="flex items-center gap-3">
              {enablementHint ? <div className="text-muted text-xs">{enablementHint}</div> : null}
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="flex items-center gap-2">
                    <div className="text-muted text-xs">Enabled</div>
                    <Switch
                      checked={enabledValue}
                      disabled={enablementLocked}
                      onCheckedChange={(checked) => setAgentEnabled(agent.id, checked)}
                      aria-label={`Toggle ${agent.id} enabled`}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent>{enablementTitle}</TooltipContent>
              </Tooltip>
              {enabledOverride !== undefined ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="px-2"
                  onClick={() => resetAgentEnabled(agent.id)}
                >
                  Reset
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <AiDefaultsControls
          modelValue={modelValue}
          thinkingValue={thinkingValue}
          reasoningModeValue={entry?.reasoningMode ?? inheritedDefaults.reasoningMode ?? "standard"}
          allowReasoningModes={!HEADLESS_REASONING_AGENT_IDS.has(agent.id)}
          showReasoning={!NO_REASONING_AGENT_IDS.has(agent.id)}
          effectiveModel={effectiveModel}
          models={models}
          hiddenModelsForSelector={hiddenModelsForSelector}
          {...(agent.uiSelectable ? getAutoRoutingProps(agent.id, entry) : {})}
          cacheTtl={getCacheTtlProps(agent.id, agent)}
          speed={agentCardSpeedControl(
            agent,
            entry,
            getAgentAiSettingsBases(listedAgents),
            agentAiDefaults,
            (field, tier) => setAgentSpeed(agent.id, field, tier)
          )}
          onModelChange={(value) => setAgentModel(agent.id, value)}
          onThinkingChange={(value) => setAgentThinking(agent.id, value)}
          onReasoningModeChange={(mode) => setAgentReasoningMode(agent.id, mode)}
        />
      </div>
    );
  };

  const renderExecSubagentDefaults = (agent: AgentDefinitionDescriptor) => {
    const entry = agentAiDefaults.exec?.subagent;
    const modelValue = entry?.modelString ?? INHERIT;
    const thinkingValue = entry?.thinkingLevel ?? INHERIT;

    return (
      <div
        key="exec-subagent"
        role="group"
        aria-label="Exec defaults"
        className="border-border-medium bg-background-secondary rounded-md border p-3"
      >
        <div className="min-w-0 flex-1">
          <div className="text-foreground text-sm font-medium">Exec</div>
          <div className="text-muted text-xs">
            {agent.id} • {agent.scope} • {renderPolicySummary(agent)}
          </div>
          <div className="text-muted mt-1 text-xs">
            Unset fields use the calling chat’s Exec settings at task creation, falling back to UI
            Exec defaults when no chat selection exists. Model capabilities are enforced at launch.
            Enabled settings stay shared with UI Exec.
          </div>
        </div>

        <AiDefaultsControls
          modelValue={modelValue}
          thinkingValue={thinkingValue}
          reasoningModeValue={entry?.reasoningMode ?? "standard"}
          reasoningModeInherited={entry?.reasoningMode === undefined}
          modelCapabilitiesDeferred={entry?.modelString === undefined}
          effectiveModel={entry?.modelString}
          models={models}
          hiddenModelsForSelector={hiddenModelsForSelector}
          inheritLabel="Use calling chat’s Exec"
          showThinkingResetButton
          speed={speedControlOf(entry, (tier) => setSubagentServiceTier("exec", tier))}
          cacheTtl={getCacheTtlProps("exec", agent, "subagent")}
          onModelChange={(value) => setSubagentModel("exec", value)}
          onThinkingChange={(value) => setSubagentThinking("exec", value)}
          onReasoningModeChange={(mode) => setSubagentReasoningMode("exec", mode)}
        />
      </div>
    );
  };

  const renderUnknownAgentDefaults = (agentId: string) => {
    const entry = agentAiDefaults[agentId];
    const modelValue = entry?.modelString ?? INHERIT;
    const thinkingValue = entry?.thinkingLevel ?? INHERIT;
    // Base-chain model wins over the ambient default (see renderAgentDefaults).
    const inheritedDefaults = resolveBaseChainDefaults(agentId);
    const effectiveModel =
      modelValue !== INHERIT
        ? modelValue
        : (inheritedDefaults.modelString ?? inheritedEffectiveModel);

    return (
      <div
        key={agentId}
        className="border-border-medium bg-background-secondary rounded-md border p-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-foreground text-sm font-medium">{agentId}</div>
            <div className="text-muted text-xs">Not discovered in the current workspace</div>
          </div>
        </div>

        <AiDefaultsControls
          modelValue={modelValue}
          thinkingValue={thinkingValue}
          reasoningModeValue={entry?.reasoningMode ?? inheritedDefaults.reasoningMode ?? "standard"}
          effectiveModel={effectiveModel}
          models={models}
          hiddenModelsForSelector={hiddenModelsForSelector}
          {...getAutoRoutingProps(agentId, entry)}
          cacheTtl={getCacheTtlProps(agentId, undefined)}
          onModelChange={(value) => setAgentModel(agentId, value)}
          onThinkingChange={(value) => setAgentThinking(agentId, value)}
          onReasoningModeChange={(mode) => setAgentReasoningMode(agentId, mode)}
        />
      </div>
    );
  };

  return (
    // Offline every control is disabled: an edit kept only in this section's state is lost when
    // the user leaves the section before the reconnect. Until a load answers, too: the autosave
    // does not track an edit made then, so the answer would replace it.
    <fieldset disabled={areControlsLocked(liveApi == null, loaded)} className="min-w-0 space-y-8">
      {props.part === "behavior" ? (
        <AgentBehaviorGroups
          defaultAgentId={newWorkspaceDefaultAgentId}
          defaultAgentOptions={newWorkspaceDefaultAgentOptions}
          onDefaultAgentChange={setNewWorkspaceDefaultAgentId}
          taskSettings={taskSettings}
          onMaxParallelAgentTasksChange={setMaxParallelAgentTasks}
          onMaxTaskNestingDepthChange={setMaxTaskNestingDepth}
          onPlanImplementReplacesChange={setProposePlanImplementReplacesChatHistory}
          saveError={saveError}
        />
      ) : (
        <AgentDefaultsGroups
          loadFailed={agentsLoadFailed}
          loaded={agentsLoaded}
          uiAgents={uiAgents}
          subagents={subagents}
          execSubagentAgent={execSubagentAgent}
          internalAgents={internalAgents}
          unknownAgentIds={unknownAgentIds}
          renderAgentDefaults={renderAgentDefaults}
          renderExecSubagentDefaults={renderExecSubagentDefaults}
          renderUnknownAgentDefaults={renderUnknownAgentDefaults}
          saveError={saveError}
        />
      )}
    </fieldset>
  );
}

function SaveError(props: { error: string | null }) {
  return props.error ? <div className="text-danger-light text-xs">{props.error}</div> : null;
}

/** Settings → Behavior. */
export function AgentBehaviorSection() {
  // The telemetry switch sits outside the task settings fieldset: a privacy control must not
  // lock while (or because) the task settings load.
  return (
    <div className="min-w-0 space-y-8">
      <TasksSection part="behavior" />
      <UsageTelemetrySetting />
    </div>
  );
}

/** Settings → Agents (route id `tasks`, kept so existing deep links still land here). */
export function AgentDefaultsSection() {
  return <TasksSection part="agents" />;
}

/** The Behavior section: default agent, task limits, plan handoff, compaction, screen awake. */
function AgentBehaviorGroups(props: {
  defaultAgentId: string;
  defaultAgentOptions: ReadonlyArray<{ id: string; label: string }>;
  onDefaultAgentChange: (agentId: string) => void;
  taskSettings: TaskSettings;
  onMaxParallelAgentTasksChange: (value: number) => void;
  onMaxTaskNestingDepthChange: (value: number) => void;
  onPlanImplementReplacesChange: (value: boolean) => void;
  saveError: string | null;
}) {
  return (
    <>
      <SettingsGroup title="Tasks">
        <SettingRow id="default-agent">
          <Select value={props.defaultAgentId} onValueChange={props.onDefaultAgentChange}>
            <SelectTrigger
              aria-label="Default new-workspace agent"
              className="border-border-medium bg-surface-primary h-9 w-56"
            >
              <SelectValue placeholder="Select agent" />
            </SelectTrigger>
            <SelectContent>
              {props.defaultAgentOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingRow
          id="max-parallel-tasks"
          hint={
            <div className="text-muted text-xs">
              Default {TASK_SETTINGS_LIMITS.maxParallelAgentTasks.default}, range{" "}
              {TASK_SETTINGS_LIMITS.maxParallelAgentTasks.min}–
              {TASK_SETTINGS_LIMITS.maxParallelAgentTasks.max}
            </div>
          }
        >
          <TaskLimitInput
            label="Max Parallel Agent Tasks"
            value={props.taskSettings.maxParallelAgentTasks}
            min={TASK_SETTINGS_LIMITS.maxParallelAgentTasks.min}
            max={TASK_SETTINGS_LIMITS.maxParallelAgentTasks.max}
            onCommit={props.onMaxParallelAgentTasksChange}
          />
        </SettingRow>

        <SettingRow
          id="max-nesting-depth"
          hint={
            <div className="text-muted text-xs">
              Default {TASK_SETTINGS_LIMITS.maxTaskNestingDepth.default}, range{" "}
              {TASK_SETTINGS_LIMITS.maxTaskNestingDepth.min}–
              {TASK_SETTINGS_LIMITS.maxTaskNestingDepth.max}
            </div>
          }
        >
          <TaskLimitInput
            label="Max Task Nesting Depth"
            value={props.taskSettings.maxTaskNestingDepth}
            min={TASK_SETTINGS_LIMITS.maxTaskNestingDepth.min}
            max={TASK_SETTINGS_LIMITS.maxTaskNestingDepth.max}
            onCommit={props.onMaxTaskNestingDepthChange}
          />
        </SettingRow>

        <SettingRow id="plan-implement-replaces">
          <Switch
            checked={props.taskSettings.proposePlanImplementReplacesChatHistory ?? false}
            onCheckedChange={props.onPlanImplementReplacesChange}
            aria-label="Toggle plan Implement replaces conversation with plan"
          />
        </SettingRow>
      </SettingsGroup>
      <SaveError error={props.saveError} />

      <SettingsGroup title="Context">
        <CompactionStrategySetting />
      </SettingsGroup>

      <KeepScreenAwakeSetting />
    </>
  );
}

function AgentDefaultsList(props: { title: string; children: React.ReactNode[] }) {
  if (props.children.length === 0) return null;
  return (
    <div>
      <h4 className="text-foreground mb-3 px-1 text-sm font-medium">{props.title}</h4>
      <div className="space-y-4">{props.children}</div>
    </div>
  );
}

/** The Agents section: model, reasoning and prompt cache defaults per agent. */
function AgentDefaultsGroups(props: {
  loadFailed: boolean;
  loaded: boolean;
  uiAgents: AgentDefinitionDescriptor[];
  subagents: AgentDefinitionDescriptor[];
  execSubagentAgent: AgentDefinitionDescriptor | undefined;
  internalAgents: AgentDefinitionDescriptor[];
  unknownAgentIds: string[];
  renderAgentDefaults: (agent: AgentDefinitionDescriptor) => React.ReactNode;
  renderExecSubagentDefaults: (agent: AgentDefinitionDescriptor) => React.ReactNode;
  renderUnknownAgentDefaults: (agentId: string) => React.ReactNode;
  saveError: string | null;
}) {
  const execSubagent = props.execSubagentAgent
    ? [props.renderExecSubagentDefaults(props.execSubagentAgent)]
    : [];
  return (
    <>
      <div className="px-1">
        <SettingsMark id="agent-defaults" />
        <h3 className="text-muted text-[11px] font-medium tracking-wider uppercase">
          Agent defaults
        </h3>
        <div className="text-muted mt-1 text-xs">
          Defaults apply globally. Changing model/reasoning in a workspace creates a workspace
          override.
        </div>
        {props.loadFailed ? (
          <div className="text-danger-light mt-3 text-xs">
            Failed to load agent definitions for this workspace.
          </div>
        ) : null}
        {!props.loaded ? <div className="text-muted mt-3 text-xs">Loading agents…</div> : null}
      </div>
      <SaveError error={props.saveError} />

      <AgentDefaultsList title="UI agents">
        {props.uiAgents.map(props.renderAgentDefaults)}
      </AgentDefaultsList>
      <AgentDefaultsList title="Sub-agents">
        {[...execSubagent, ...props.subagents.map(props.renderAgentDefaults)]}
      </AgentDefaultsList>
      <AgentDefaultsList title="Internal">
        {props.internalAgents.map(props.renderAgentDefaults)}
      </AgentDefaultsList>
      <AgentDefaultsList title="Unknown agents">
        {props.unknownAgentIds.map(props.renderUnknownAgentDefaults)}
      </AgentDefaultsList>
    </>
  );
}
