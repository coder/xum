import { toolExcludesProjectSkillContent } from "./projectSkillContentGate";
import { tool } from "ai";
import assert from "@/common/utils/assert";
import type { MemoryToolResult } from "@/common/types/tools";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS, buildMemoryToolDescription } from "@/common/utils/tools/toolDefinitions";
import { getErrorMessage } from "@/common/utils/errors";
import {
  GLOBAL_WRITE_SANDBOX_ERROR,
  agentSandboxCoversTools,
} from "@/node/services/agentSandbox/fileToolSandbox";
import {
  MEMORY_SCOPES,
  MEMORY_VIEW_DEFAULT_PAGE_BYTES,
  MEMORY_VIRTUAL_ROOT,
  SHARED_MEMORY_SCOPES,
  type MemoryScope,
  type MemoryScopeAccess,
} from "@/common/constants/memory";
import type { z } from "zod";
import {
  formatMemoryIndexForToolDescription,
  parseMemoryPath,
  type MemoryScopeContext,
  type MemoryService,
  type MemoryWriteOptions,
} from "@/node/services/memoryService";
import { resolveSourceInput, type SourceCheck } from "@/node/services/memorySources";

/**
 * Safe default: without an explicit policy, every shared scope is read-only. The session scope is
 * the agent's own checkpoint, which no other agent reads, so read-only agents may write it too.
 */
const READ_ONLY_ACCESS: MemoryScopeAccess = {
  global: "read",
  project: "read",
  workspace: "read",
  session: "readwrite",
};

/** Full write access to every scope, shared by plan-like and exec-like agents. */
const READ_WRITE_ACCESS: MemoryScopeAccess = {
  global: "readwrite",
  project: "readwrite",
  workspace: "readwrite",
  session: "readwrite",
};

/**
 * Map an agent class onto the per-scope memory write matrix
 * (see MemoryScopeAccess in src/common/constants/memory.ts):
 * - Plan-like and editing-capable (exec-like) agents get read-write everywhere;
 *   project memory is host-local (opt-in settings backup aside) and never
 *   mutates the repo checkout, so even plan agents may write it.
 * - Everything else (explore/read-only agents) is view-only, except its own session scope.
 */
export function resolveMemoryAccessPolicy(options: {
  planLike: boolean;
  editingCapable: boolean;
}): MemoryScopeAccess {
  if (options.planLike || options.editingCapable) {
    return READ_WRITE_ACCESS;
  }
  return READ_ONLY_ACCESS;
}

/**
 * The session scope only holds the rollover checkpoint, which has no purpose outside
 * token-budget mode, so other agents never see it.
 */
export function resolveMemoryScopes(tokenBudgetEnabled: boolean): readonly MemoryScope[] {
  return tokenBudgetEnabled ? MEMORY_SCOPES : SHARED_MEMORY_SCOPES;
}

/** Safe default, like READ_ONLY_ACCESS: without an explicit list, the session scope stays hidden. */
function toolMemoryScopes(config: ToolConfiguration): readonly MemoryScope[] {
  return config.memoryScopes ?? resolveMemoryScopes(false);
}

/**
 * Build the dynamic memory tool description: the base description plus the
 * session-segment memory index (same disclosure mechanic as skills — index
 * advertised next to the tool schema, contents fetched on demand). Falls back
 * to the base description when no snapshot was resolved.
 */
function buildMemoryDescription(config: ToolConfiguration): string {
  const scopes = toolMemoryScopes(config);
  const baseDescription = buildMemoryToolDescription({ sessionScope: scopes.includes("session") });
  if (config.memoryIndexEntries == null) {
    return baseDescription;
  }
  const entries = config.memoryIndexEntries.filter((entry) =>
    scopes.some((scope) => entry.path.startsWith(`${MEMORY_VIRTUAL_ROOT}/${scope}/`))
  );
  return `${baseDescription}\n\n${formatMemoryIndexForToolDescription(entries)}`;
}

/** Share exactly the same scope identity between direct and headless memory reads. */
export function memoryScopeContextFromToolConfig(config: ToolConfiguration): MemoryScopeContext {
  return {
    runtime: config.runtime,
    // Storage is host-local; checkoutCwd is retained for the shared context shape only.
    checkoutCwd: config.cwd,
    workspaceId: config.workspaceId ?? "",
    // Stable project identity for the host-local project store and sidecar
    // logical keys (never the checkout cwd). Multi-project workspaces have no
    // single identity — their workspaceProjectPath is the FIRST project's path,
    // so "" disables project-keyed memory (same resolution as
    // resolveMemoryProjectIdentity; config.projects mirrors metadata.projects).
    projectPath: (config.projects?.length ?? 0) > 1 ? "" : (config.workspaceProjectPath ?? ""),
    ...(config.memoryWriteCarriesProjectSkillContent === true
      ? { writeProvenance: { carriesProjectSkillContent: true as const } }
      : {}),
    scopes: toolMemoryScopes(config),
  };
}

/**
 * Memory tool factory: dispatches the six Anthropic-style memory commands
 * (view, create, str_replace, insert, delete, rename) to the MemoryService.
 * Write policy is enforced per command + scope via config.memoryAccess.
 */
export const createMemoryTool: ToolFactory = (config: ToolConfiguration) => {
  const memoryService = config.memoryService;
  assert(memoryService != null, "memory tool requires config.memoryService");
  const access = config.memoryAccess ?? READ_ONLY_ACCESS;

  const baseCtx = memoryScopeContextFromToolConfig(config);
  // Write provenance can also arise DURING the turn: a view of a file carrying
  // project skill provenance puts that content in the model's context, so
  // every later write of this tool instance (one provider request) inherits
  // it — the assembly-time flag alone would let a view-then-create launder it.
  let contextTainted = baseCtx.writeProvenance?.carriesProjectSkillContent === true;
  const commandCtx = (): MemoryScopeContext =>
    contextTainted || config.projectSkillContentInContext?.() === true
      ? { ...baseCtx, writeProvenance: { carriesProjectSkillContent: true as const } }
      : baseCtx;

  /**
   * Returns a recoverable error result when the (parsed) scope is read-only
   * for this agent; null when the mutation may proceed. Invalid paths fall
   * through (null) so the service produces its canonical validation error.
   */
  function checkWriteAccess(virtualPath: string): MemoryToolResult | null {
    let scope: MemoryScope | null;
    try {
      scope = parseMemoryPath(virtualPath).scope;
    } catch {
      return null;
    }
    if (scope !== null && access[scope] !== "readwrite") {
      return {
        success: false,
        error: `The ${scope} memory scope is read-only for this agent; only 'view' is allowed.`,
      };
    }
    if (scope === "global" && agentSandboxCoversTools(config)) {
      return { success: false, error: GLOBAL_WRITE_SANDBOX_ERROR };
    }
    return null;
  }

  return tool({
    description: buildMemoryDescription(config),
    inputSchema: TOOL_DEFINITIONS.memory.schema,
    execute: async (input, { toolCallId, abortSignal }): Promise<MemoryToolResult> => {
      // A stopped stream must not commit a late write. Project and global memory reach other
      // workspaces' models, and an agent copies tool output into memory as readily as harvest and
      // dream do, so this tool refuses credential-like text with the same guard they use.
      const result = await executeMemoryCommand(
        memoryService,
        commandCtx(),
        input,
        checkWriteAccess,
        toolCallId,
        {
          abortSignal,
          rejectSecretLike: true,
          checkSources: toolSourceCheck(config),
          viewPageBytes: MEMORY_VIEW_DEFAULT_PAGE_BYTES,
          // Re-evaluated per call: a routed turn's trust can be revoked mid-turn.
          excludeProjectSkillContent: await toolExcludesProjectSkillContent(config),
        }
      );
      if (result.success && result.carriesProjectSkillContent === true) contextTainted = true;
      return result;
    },
  });
};

/**
 * This agent's check of the citations it adds: its own transcript (`self:`) and the workspaces of
 * its project's history index.
 */
function toolSourceCheck(config: ToolConfiguration): SourceCheck {
  const workspaceId = config.workspaceId;
  return (raw) =>
    resolveSourceInput(raw, {
      workspaceId,
      readableWorkspaceIds: () => {
        const scope = workspaceId ? config.historyIndexService?.projectScope(workspaceId) : null;
        return scope ? new Set(scope.map((entry) => entry.workspaceId)) : null;
      },
    });
}

const SOURCED_COMMANDS: ReadonlySet<MemoryCommandInput["command"]> = new Set([
  "create",
  "str_replace",
  "insert",
]);

/** Whether `command` takes a `sources` input: the commands that write text. */
export function memoryCommandTakesSources(command: MemoryCommandInput["command"]): boolean {
  return SOURCED_COMMANDS.has(command);
}

/**
 * Throws when `input.sources` names a command that writes no text, which would drop it silently.
 * MemoryService checks the rest with the caller's `checkSources`, and refuses them without one.
 */
function assertSourcesUsable(input: MemoryCommandInput): void {
  if (input.sources == null || input.sources.length === 0) return;
  if (!memoryCommandTakesSources(input.command)) {
    throw new Error("sources applies only to create, str_replace and insert");
  }
}

/** Parsed memory tool input (post-schema; shared by the tool and the consolidation runner). */
export type MemoryCommandInput = z.infer<(typeof TOOL_DEFINITIONS.memory)["schema"]>;

/**
 * Dispatch one validated memory command to the MemoryService.
 *
 * Shared by the agent memory tool (above) and the memory-consolidation
 * runner, which supplies its own `checkWriteAccess` guard (pin protection,
 * scope restriction, op budget, dry-run interception). The guard runs for
 * every mutating command with the path(s) it would touch; returning a result
 * short-circuits the dispatch.
 *
 * `toolCallId` (absent for the consolidation runner) is threaded into the
 * refinement journal row each mutating command appends (evidence attribution).
 */
export async function executeMemoryCommand(
  memoryService: MemoryService,
  ctx: MemoryScopeContext,
  input: MemoryCommandInput,
  checkWriteAccess: (virtualPath: string) => MemoryToolResult | null,
  toolCallId?: string,
  // `MemoryWriteOptions` (rejectSecretLike) is handed on to every mutating command whole, so
  // reading it adds no branch here.
  options?: MemoryWriteOptions & {
    /**
     * Staged refine mutations only (r55 deletes, r58 inserts): staging-time
     * fingerprint of the mutation target, re-verified by MemoryService
     * INSIDE its target mutation lock immediately before the write. Deletes
     * have no command-level conflict semantics; inserts carry a numeric line
     * position with no content anchor. Ignored by every other command.
     */
    expectedTargetFingerprint?: string;
    /**
     * Caller-teardown guard (r59): re-checked by MemoryService INSIDE its
     * target mutation lock immediately before the first durable write, so a
     * mutation detached by a cancelled consolidation pass cannot commit (or
     * journal into a deleted session directory) once its wedged pre-commit
     * I/O unblocks. Ignored by reads.
     */
    abortSignal?: AbortSignal;
    /** See ToolConfiguration.excludeProjectSkillContent. */
    excludeProjectSkillContent?: boolean;
    /**
     * Consolidation's pin protection (pinned files are editable but never
     * deleted/renamed), enforced by MemoryService INSIDE its target mutation
     * lock against the owner the command's store is bound to — see
     * MemoryService.assertNotPinnedForRemoval. Ignored by other commands.
     */
    rejectPinned?: boolean;
    /** Page size of a `view` on a file without `limit`; absent returns the whole file. */
    viewPageBytes?: number;
  }
): Promise<MemoryToolResult> {
  // Every text write hands the `sources` input to MemoryService, which checks it with the rest.
  const writeOptions = { ...options, sources: input.sources };
  try {
    assertSourcesUsable(input);
    switch (input.command) {
      case "view": {
        if (input.path == null) {
          return { success: false, error: "view requires 'path'" };
        }
        return await memoryService.view(ctx, input.path, {
          offset: input.offset ?? undefined,
          limit: input.limit ?? undefined,
          excludeProjectSkillContent: options?.excludeProjectSkillContent === true,
          maxBytes: writeOptions.viewPageBytes,
        });
      }
      case "create": {
        if (input.path == null || input.file_text == null) {
          return { success: false, error: "create requires 'path' and 'file_text'" };
        }
        return (
          checkWriteAccess(input.path) ??
          (await memoryService.create(
            ctx,
            input.path,
            input.file_text,
            "agent",
            toolCallId,
            options?.abortSignal,
            writeOptions
          ))
        );
      }
      case "str_replace": {
        if (input.path == null || input.old_str == null) {
          return { success: false, error: "str_replace requires 'path' and 'old_str'" };
        }
        return (
          checkWriteAccess(input.path) ??
          (await memoryService.strReplace(
            ctx,
            input.path,
            input.old_str,
            input.new_str ?? "",
            "agent",
            toolCallId,
            options?.abortSignal,
            writeOptions
          ))
        );
      }
      case "insert": {
        if (input.path == null || input.insert_line == null || input.insert_text == null) {
          return {
            success: false,
            error: "insert requires 'path', 'insert_line' and 'insert_text'",
          };
        }
        return (
          checkWriteAccess(input.path) ??
          (await memoryService.insert(
            ctx,
            input.path,
            input.insert_line,
            input.insert_text,
            "agent",
            toolCallId,
            options?.expectedTargetFingerprint,
            options?.abortSignal,
            writeOptions
          ))
        );
      }
      case "delete": {
        if (input.path == null) {
          return { success: false, error: "delete requires 'path'" };
        }
        return (
          checkWriteAccess(input.path) ??
          (await memoryService.deletePath(
            ctx,
            input.path,
            "agent",
            toolCallId,
            options?.expectedTargetFingerprint,
            options?.abortSignal,
            options
          ))
        );
      }
      case "rename": {
        // Accept `path` as the source for models that emit it instead of old_path.
        const oldPath = input.old_path ?? input.path;
        if (oldPath == null || input.new_path == null) {
          return { success: false, error: "rename requires 'old_path' and 'new_path'" };
        }
        return (
          checkWriteAccess(oldPath) ??
          checkWriteAccess(input.new_path) ??
          (await memoryService.rename(
            ctx,
            oldPath,
            input.new_path,
            "agent",
            toolCallId,
            options?.abortSignal,
            options
          ))
        );
      }
    }
  } catch (error) {
    return { success: false, error: `Memory operation failed: ${getErrorMessage(error)}` };
  }
}
