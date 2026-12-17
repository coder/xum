/**
 * Capability grants (substrate 4 of the shared agent foundation): one small
 * vocabulary for "what can this guest / hook / tool-set do".
 *
 * Enforced at tool assembly (applyCapabilityGrants filter over the assembled
 * tool set) and by plugin hooks (which tools their tool.execute hooks see).
 *
 * Scope model (surfaces through existing Project Trust concepts):
 * - `session` scope: the user's own session. Gets every tool, matching
 *   pre-grants behavior.
 * - `project` scope: repo-controlled code (future Tier-1 plugin hooks).
 *   Defaults to least privilege; an untrusted project always resolves to
 *   least privilege regardless of requested scope.
 */

export interface CapabilityGrants {
  version: 1;
  /** Which tools are granted. */
  bridgeTools: { allow: "all" } | { allow: readonly string[] };
}

/** Everything the session's own agent code may already do today. */
export const FULL_GRANTS: CapabilityGrants = {
  version: 1,
  bridgeTools: { allow: "all" },
};

/** Deny-by-default: no tools. */
export const LEAST_PRIVILEGE_GRANTS: CapabilityGrants = {
  version: 1,
  bridgeTools: { allow: [] },
};

export interface ResolveCapabilityGrantsOptions {
  /** Who authored the code the grants govern. */
  scope: "session" | "project";
}

/**
 * Resolve default grants from code scope. Session-scoped (model-authored)
 * code keeps every tool; project-scoped (repo-controlled) code is least
 * privilege — capabilities must be granted explicitly (e.g. via a future
 * plugin manifest gated on Project Trust), never implicitly.
 */
export function resolveCapabilityGrants(options: ResolveCapabilityGrantsOptions): CapabilityGrants {
  if (options.scope === "session") {
    return FULL_GRANTS;
  }
  return LEAST_PRIVILEGE_GRANTS;
}

/** Check whether a tool is granted. */
export function isBridgeToolGranted(grants: CapabilityGrants, toolName: string): boolean {
  if (grants.bridgeTools.allow === "all") {
    return true;
  }
  return grants.bridgeTools.allow.includes(toolName);
}
