/**
 * A server's tool allowlist after one tool is switched on or off; undefined means no
 * restriction. A list that holds every tool the server offers is dropped. Membership, not
 * length, decides that: a saved list can name tools the server has since retired.
 */
export function toggleToolInAllowlist(
  allowlist: readonly string[] | undefined,
  allTools: readonly string[],
  toolName: string,
  allowed: boolean
): string[] | undefined {
  let next: string[];
  if (allowed) {
    if (!allowlist) return undefined;
    next = allowlist.includes(toolName) ? [...allowlist] : [...allowlist, toolName];
  } else {
    next = (allowlist ?? allTools).filter((t) => t !== toolName);
  }
  // Before the tool list loads nothing proves the list complete.
  if (allTools.length === 0) return next;
  return allTools.every((t) => next.includes(t)) ? undefined : next;
}

/**
 * The offered tools a server allows. Retired names stay in the saved list (a save keeps them)
 * but are not shown or counted as enabled.
 */
export function offeredAllowedTools(
  allowlist: readonly string[] | undefined,
  tools: readonly string[] | null | undefined
): string[] {
  const allowed = allowlist ?? tools ?? [];
  return tools ? allowed.filter((tool) => tools.includes(tool)) : [...allowed];
}
