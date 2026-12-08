import type { UserPreferences } from "@/common/config/schemas/userPreferences";

/**
 * Whether a Token Budget rollover copies the skills the user invoked in the sealed window into
 * the new window's first request (`userPreferences.ai.tokenBudgetCarrySkills`). Off, the new
 * window's lead-in names the skills the sealed window loaded instead. Missing means off: the
 * names cost a few tokens where copies can cost thousands. The backend resolves it fresh on
 * every rollover.
 */
export function resolveTokenBudgetCarrySkills(preferences: UserPreferences | undefined): boolean {
  return preferences?.ai?.tokenBudgetCarrySkills === true;
}
