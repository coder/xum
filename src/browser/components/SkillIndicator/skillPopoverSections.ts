import type { LoadedSkill } from "@/browser/utils/messages/StreamingMessageAggregator";
import type { AgentSkillScope, InvocableSkill } from "@/common/types/agentSkill";
import { formatQualifiedSkillName } from "@/common/utils/agentSkills/skillLookupName";

export type SkillPopoverSectionKey = "loaded" | AgentSkillScope;

export interface SkillPopoverSection {
  key: SkillPopoverSectionKey;
  skills: InvocableSkill[];
}

export const SKILL_SCOPE_ORDER: readonly AgentSkillScope[] = ["project", "global", "built-in"];

const SECTION_ORDER: readonly SkillPopoverSectionKey[] = ["loaded", ...SKILL_SCOPE_ORDER];

/**
 * The skill popover's sections, empty ones omitted: the skills the session loaded, in first-load
 * order, then every other available skill under its scope, in discovery order. A loaded skill
 * moves out of its scope section, so with dozens of skills the loaded ones stay in view.
 *
 * A qualified `<plugin>:<skill>` read folds onto the winning plugin skill that the list shows
 * under its bare name. A loaded row shows the available skill (its real description and display
 * name); a skill loaded via slash command, or no longer available, keeps its loaded descriptor.
 */
export function getSkillPopoverSections(
  loadedSkills: readonly LoadedSkill[],
  availableSkills: readonly InvocableSkill[]
): SkillPopoverSection[] {
  const availableByLookupName = new Map<string, InvocableSkill>();
  for (const skill of availableSkills) {
    availableByLookupName.set(skill.name, skill);
    if (skill.pluginName != null) {
      availableByLookupName.set(formatQualifiedSkillName(skill.pluginName, skill.name), skill);
    }
  }

  // Map insertion order is first-load order; a later read of a folded name keeps that position.
  const loaded = new Map<string, InvocableSkill>();
  for (const skill of loadedSkills) {
    const shown = availableByLookupName.get(skill.name) ?? skill;
    loaded.set(shown.name, shown);
  }

  const skillsByKey: Record<SkillPopoverSectionKey, InvocableSkill[]> = {
    loaded: [...loaded.values()],
    project: [],
    global: [],
    "built-in": [],
  };
  for (const skill of availableSkills) {
    if (!loaded.has(skill.name)) skillsByKey[skill.scope].push(skill);
  }
  return SECTION_ORDER.filter((key) => skillsByKey[key].length > 0).map((key) => ({
    key,
    skills: skillsByKey[key],
  }));
}

/** The popover's badge: one per Loaded row, so the badge and the list cannot disagree. */
export function loadedSkillCount(sections: readonly SkillPopoverSection[]): number {
  return sections.find((section) => section.key === "loaded")?.skills.length ?? 0;
}
