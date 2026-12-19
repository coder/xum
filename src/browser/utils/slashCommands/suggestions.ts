/**
 * Slash command suggestions generation
 */

import {
  filterAndRankByNameMatch,
  matchesTextByWordPrefix,
} from "@/browser/utils/suggestionMatching";
import type { InvocableSkill } from "@/common/types/agentSkill";
import { MODEL_ABBREVIATIONS } from "@/common/constants/knownModels";
import { formatSkillMenuDescription } from "@/common/utils/agentSkills/skillLookupName";
import { formatModelDisplayName } from "@/common/utils/ai/modelDisplay";
import { getSlashCommandDefinitions } from "./parser";
import { isSlashCommandVisible, SLASH_COMMAND_DEFINITION_MAP } from "./registry";
import type { SlashCommandDefinition, SlashSuggestion, SlashSuggestionContext } from "./types";

const COMMAND_DEFINITIONS = getSlashCommandDefinitions();

/** One entry a source offers, before the typed partial picks among them. */
interface SlashCandidate {
  /** What name matching runs on (the command key, skill name or prompt key). */
  name: string;
  suggestion: SlashSuggestion;
}

/**
 * Lists every name match first, best match first (exact name, then whole-name
 * prefix, then segment prefix, so "/lint" puts a `lint` skill above
 * `auto-lint`), then the candidates found only by a word of their displayed
 * description, each tier in source order. Matching the shown description
 * (plugin and server suffixes included) keeps what a row says and what finds it
 * the same. An empty partial lists everything in source order.
 */
function selectMatchingSuggestions(
  candidates: readonly SlashCandidate[],
  partial: string
): SlashSuggestion[] {
  const nameMatches = filterAndRankByNameMatch(candidates, partial, (candidate) => candidate.name);
  const named = new Set(nameMatches);
  const descriptionMatches = candidates.filter(
    (candidate) =>
      !named.has(candidate) && matchesTextByWordPrefix(candidate.suggestion.description, partial)
  );
  return [...nameMatches, ...descriptionMatches].map((candidate) => candidate.suggestion);
}

function buildCommandCandidates(context: SlashSuggestionContext): SlashCandidate[] {
  return COMMAND_DEFINITIONS.filter((definition) => isSlashCommandVisible(definition, context)).map(
    (definition) => {
      const appendSpace = definition.appendSpace ?? true;
      return {
        name: definition.key,
        suggestion: {
          id: `command:${definition.key}`,
          display: `/${definition.key}`,
          description: definition.description,
          replacement: `/${definition.key}${appendSpace ? " " : ""}`,
        },
      };
    }
  );
}

const formatScopeLabel = (scope: string): string => (scope === "global" ? "user" : scope);

// user-invocable: false skills are hidden from user-facing invocation surfaces
// (this covers both the chat slash menu and the command palette skill list).
function listInvocableSkillsForMenu(context: SlashSuggestionContext): InvocableSkill[] {
  return (context.agentSkills ?? [])
    .filter((skill) => skill.userInvocable !== false)
    .filter((skill) => !SLASH_COMMAND_DEFINITION_MAP.has(skill.name));
}

function buildSkillCandidates(invocableSkills: readonly InvocableSkill[]): SlashCandidate[] {
  return invocableSkills.map((skill) => ({
    name: skill.name,
    suggestion: {
      id: `skill:${skill.name}`,
      // Skills with an argument-hint show it next to the name (e.g.
      // "/fix-issue [issue-number]") so users learn the expected arguments in
      // the invocation UI itself; matching/replacement still use only the name.
      display:
        skill.argumentHint === undefined
          ? `/${skill.name}`
          : `/${skill.name} ${skill.argumentHint}`,
      description: formatSkillMenuDescription(skill, formatScopeLabel(skill.scope)),
      kind: "skill" as const,
      replacement: `/${skill.name} `,
    },
  }));
}

// Agent Plugins: manifest-contributed commands are pure data-driven entries
// whose replacement IS the expansion text (no parser/send-path involvement).
// Built-in command keys and skill names take precedence on collision.
function buildPluginCommandCandidates(
  context: SlashSuggestionContext,
  claimedSkillNames: ReadonlySet<string>
): SlashCandidate[] {
  return (context.pluginCommands ?? [])
    .filter(
      (command) =>
        !SLASH_COMMAND_DEFINITION_MAP.has(command.name) && !claimedSkillNames.has(command.name)
    )
    .map((command) => ({
      name: command.name,
      suggestion: {
        id: `plugin-command:${command.name}`,
        display: `/${command.name}`,
        description: `${command.description ?? "Plugin command"} (plugin:${command.pluginName})`,
        replacement: command.expansion,
      },
    }));
}

function buildPromptCandidates(context: SlashSuggestionContext): SlashCandidate[] {
  return (context.mcpPrompts ?? []).map((prompt) => {
    const argumentHint = (prompt.arguments ?? [])
      .map((argument) => `[${argument.name}${argument.required ? "" : "?"}]`)
      .join(" ");
    return {
      name: prompt.commandKey,
      suggestion: {
        id: `mcp-prompt:${prompt.commandKey}`,
        display: `/${prompt.commandKey}${argumentHint ? ` ${argumentHint}` : ""}`,
        description: `${prompt.description ?? "MCP prompt"} (${prompt.serverName})`,
        replacement: `/${prompt.commandKey} `,
      },
    };
  });
}

// Model alias one-shot suggestions (e.g., /haiku, /sonnet, /opus+high).
function buildModelAliasCandidates(): SlashCandidate[] {
  return Object.entries(MODEL_ABBREVIATIONS).map(([alias, modelId]) => ({
    name: alias,
    suggestion: {
      id: `model-oneshot:${alias}`,
      display: `/${alias}`,
      description: `Send with ${formatModelDisplayName(modelId.split(":")[1] ?? modelId)} (one message, +level for thinking)`,
      replacement: `/${alias} `,
    },
  }));
}

function buildTopLevelCandidates(context: SlashSuggestionContext): SlashCandidate[] {
  const invocableSkills = listInvocableSkillsForMenu(context);
  return [
    ...buildCommandCandidates(context),
    ...buildSkillCandidates(invocableSkills),
    ...buildPluginCommandCandidates(context, new Set(invocableSkills.map((skill) => skill.name))),
    ...buildPromptCandidates(context),
    ...buildModelAliasCandidates(),
  ];
}

function buildSubcommandCandidates(
  commandDefinition: SlashCommandDefinition,
  prefixTokens: string[],
  context: SlashSuggestionContext
): SlashCandidate[] {
  return (commandDefinition.children ?? [])
    .filter((definition) => isSlashCommandVisible(definition, context))
    .map((definition) => {
      const appendSpace = definition.appendSpace ?? true;
      const replacementTokens = [...prefixTokens, definition.key];
      const replacementBase = `/${replacementTokens.join(" ")}`;
      return {
        name: definition.key,
        suggestion: {
          id: `command:${replacementTokens.join(":")}`,
          display: definition.key,
          description: definition.description,
          replacement: `${replacementBase}${appendSpace ? " " : ""}`,
        },
      };
    });
}

export function getSlashCommandSuggestions(
  input: string,
  context: SlashSuggestionContext = {}
): SlashSuggestion[] {
  if (!input.startsWith("/")) {
    return [];
  }

  const remainder = input.slice(1);
  if (remainder.startsWith(" ")) {
    return [];
  }

  const parts = remainder.split(/\s+/);
  const tokens = parts.filter((part) => part.length > 0);
  const hasTrailingSpace = remainder.endsWith(" ") || remainder.length === 0;
  const completedTokens = hasTrailingSpace ? tokens : tokens.slice(0, -1);
  const partialToken = hasTrailingSpace ? "" : (tokens[tokens.length - 1] ?? "");
  const stage = completedTokens.length;

  if (stage === 0) {
    return selectMatchingSuggestions(buildTopLevelCandidates(context), partialToken);
  }

  const rootKey = completedTokens[0] ?? tokens[0];
  if (!rootKey) {
    return [];
  }

  const rootDefinition = SLASH_COMMAND_DEFINITION_MAP.get(rootKey);
  if (!rootDefinition) {
    return [];
  }

  if (!isSlashCommandVisible(rootDefinition, context)) {
    return [];
  }

  const definitionPath: SlashCommandDefinition[] = [rootDefinition];
  let lastDefinition = rootDefinition;

  for (let i = 1; i < completedTokens.length; i++) {
    const token = completedTokens[i];
    const nextDefinition = (lastDefinition.children ?? []).find((child) => child.key === token);

    if (!nextDefinition) {
      break;
    }
    if (!isSlashCommandVisible(nextDefinition, context)) {
      return [];
    }

    definitionPath.push(nextDefinition);
    lastDefinition = nextDefinition;
  }

  const matchedDefinitionCount = definitionPath.length;

  // Try custom suggestions handler from the last matched definition
  if (lastDefinition.suggestions) {
    const customSuggestions = lastDefinition.suggestions({
      stage,
      partialToken,
      definitionPath,
      completedTokens,
      context,
    });

    if (customSuggestions !== null) {
      return customSuggestions;
    }
  }

  // Fall back to subcommand suggestions if available
  if (stage <= matchedDefinitionCount) {
    const definitionForSuggestions = definitionPath[Math.max(0, stage - 1)];

    if (definitionForSuggestions && (definitionForSuggestions.children ?? []).length > 0) {
      const prefixTokens = completedTokens.slice(0, stage);
      return selectMatchingSuggestions(
        buildSubcommandCandidates(definitionForSuggestions, prefixTokens, context),
        partialToken
      );
    }
  }

  return [];
}
