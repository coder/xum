import { ORPCError } from "@orpc/server";
import {
  normalizeUserPreferences,
  UserPreferencesSchema,
  type UserPreferences,
} from "@/common/config/schemas/userPreferences";
import { applyMergePatch } from "@/common/utils/applyMergePatch";

/**
 * The stored preferences after `patches` (RFC 7386 merge patches, applied in order), normalized
 * the way loading reads them. Config.updateUserPreferences writes the result.
 */
export function applyUserPreferencesPatches(
  stored: UserPreferences | undefined,
  patches: readonly unknown[]
): UserPreferences | undefined {
  const merged = patches.reduce<unknown>((prefs, patch) => applyMergePatch(prefs, patch), stored);
  // Normalization drops invalid fields, so an invalid patch would silently delete the
  // stored value; refuse it instead.
  if (!UserPreferencesSchema.safeParse(merged ?? {}).success) {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid user preferences patch" });
  }
  return normalizeUserPreferences(merged);
}
