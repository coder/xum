import { WorkspaceConfigSchema } from "@/common/schemas/project";
import type { Workspace as WorkspaceConfigEntry } from "@/common/types/project";
import { applyToolPolicyToNames, type ToolPolicy } from "@/common/utils/tools/toolPolicy";

type LaunchRecord = NonNullable<WorkspaceConfigEntry["launchToolPolicy"]>;

/** A launch policy that enables no tool: what a stored record that fails to parse bounds to. */
const NO_TOOLS: ToolPolicy = [{ regex_match: ".*", action: "disable" }];

/**
 * A persisted launch record as Xum reads it. A value that fails the schema, or holds a rule whose
 * regex does not compile, reads as a launch whose bound enables no tool: dropping it would let the
 * next automatic send run unbounded. The user's next launch overwrites it. No value reads as none.
 */
export function sanitizeLaunchToolPolicy(raw: unknown): LaunchRecord | undefined {
  if (raw == null) return undefined;
  const parsed = WorkspaceConfigSchema.shape.launchToolPolicy.safeParse(raw);
  if (parsed.success && parsed.data != null && compiles(parsed.data.toolPolicy)) return parsed.data;
  return { agentId: agentIdOf(raw), toolPolicy: NO_TOOLS };
}

function compiles(policy: ToolPolicy): boolean {
  try {
    // Compiles every rule's regex; an empty name list matches nothing.
    applyToolPolicyToNames([], policy);
    return true;
  } catch {
    return false;
  }
}

function agentIdOf(raw: unknown): string {
  const agentId = (raw as { agentId?: unknown } | null)?.agentId;
  return typeof agentId === "string" ? agentId : "";
}
