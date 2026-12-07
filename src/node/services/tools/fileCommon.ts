import * as path from "node:path";
import { createPatch } from "diff";
import type { FileStat, Runtime } from "@/node/runtime/Runtime";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import {
  assertFileToolSandboxAllows,
  type FileToolSandboxContext,
} from "@/node/services/agentSandbox/fileToolSandbox";

/**
 * Maximum file size for file operations (1MB)
 * Files larger than this should be processed with system tools like grep, sed, etc.
 */
export const MAX_FILE_SIZE = 1024 * 1024; // 1MB

export interface PlanModeValidationError {
  success: false;
  error: string;
}

/**
 * Validate file path for plan-mode edit restrictions.
 * Returns an error only when the plan agent is locked to the configured plan file
 * and the requested edit targets any other path or alternate spelling of that path.
 *
 * Returns null if validation passes.
 */
export async function validatePlanModeAccess(
  filePath: string,
  config: ToolConfiguration
): Promise<PlanModeValidationError | null> {
  // Outside plan mode, the configured plan file should stay editable like any other file.
  // Plan-mode agents still lock edits to the exact path string from the instructions.
  // Plan-agent restriction: only allow editing the plan file (and require exact string match).
  if (config.planFileOnly && config.planFilePath) {
    if (filePath !== config.planFilePath) {
      if (await isPlanFilePath(filePath, config)) {
        return {
          success: false,
          error: `In the plan agent, you must use the exact plan file path from the instructions: ${config.planFilePath} (attempted: ${filePath}; this resolves to the plan file but absolute/alternate paths are not allowed)`,
        };
      }

      return {
        success: false,
        error: `In the plan agent, only the plan file can be edited. You must use the exact plan file path: ${config.planFilePath} (attempted: ${filePath})`,
      };
    }
  }

  return null;
}

/**
 * Generate a unified diff between old and new content using jsdiff.
 * Uses createPatch with context of 3 lines.
 *
 * @param filePath - The file path being edited (used in diff header)
 * @param oldContent - The original file content
 * @param newContent - The modified file content
 * @returns Unified diff string
 */
export function generateDiff(filePath: string, oldContent: string, newContent: string): string {
  return createPatch(filePath, oldContent, newContent, "", "", { context: 3 });
}

/**
 * Check if a file path is the configured plan file (any mode).
 * Uses runtime.resolvePath to properly expand tildes for comparison.
 *
 * Why mode-agnostic: the plan file is useful context in both plan + exec modes,
 * and plan-mode agents still need exact-path validation for plan-only edits.
 *
 * @param targetPath - The path being accessed (may contain ~ or be absolute)
 * @param config - Tool configuration containing planFilePath
 * @returns true if this is the configured plan file
 */
export async function isPlanFilePath(
  targetPath: string,
  config: ToolConfiguration
): Promise<boolean> {
  if (!config.planFilePath) {
    return false;
  }
  // Resolve both paths to absolute form for proper comparison.
  // This handles cases where one path uses ~ and the other is fully expanded.
  const [resolvedTarget, resolvedPlan] = await Promise.all([
    config.runtime.resolvePath(targetPath),
    config.runtime.resolvePath(config.planFilePath),
  ]);
  return resolvedTarget === resolvedPlan;
}

/**
 * Validates that a file size is within the allowed limit.
 * Returns an error object if the file is too large, null if valid.
 *
 * @param stats - File stats from fs.stat(), or the byte size of text read another way
 * @returns Error object if file is too large, null if valid
 */
export function validateFileSize(stats: Pick<FileStat, "size">): { error: string } | null {
  if (stats.size > MAX_FILE_SIZE) {
    const sizeMB = (stats.size / (1024 * 1024)).toFixed(2);
    const maxMB = (MAX_FILE_SIZE / (1024 * 1024)).toFixed(2);
    return {
      error: `File is too large (${sizeMB}MB). The maximum file size for file operations is ${maxMB}MB. Please use system tools like grep, sed, awk, or split the file into smaller chunks.`,
    };
  }
  return null;
}

/**
 * A path spelled so that a file tool, given it back, names the same file: the tools drop blanks
 * at either end of a path, so a path whose last name ends in one gets a trailing `/`.
 */
function spellForFileTools(filePath: string): string {
  return /\s$/.test(filePath) ? `${filePath}/` : filePath;
}

/**
 * Resolve a file-tool path, without any access check: for callers that only need the path a file
 * tool touched.
 *
 * The path resolves as POSIX names it, after blanks at either end are dropped: `W//x` and
 * `W/~/x` name files in W, as bash reads them. `reportedPath` is `resolvedPath` spelled so that a
 * file tool given it back names the same file. `warning` tells the model which spelling the tool
 * used when it dropped blanks, and offers the shorter workspace-relative spelling of an absolute
 * path inside `cwd` (it saves tokens). Both name the file the path names.
 */
export function resolveFileToolPath(
  filePath: string,
  cwd: string,
  runtime: Runtime
): { resolvedPath: string; reportedPath: string; warning?: string } {
  const asked = filePath.trim();
  const resolvedPath = runtime.normalizePath(asked, cwd);
  const notes: string[] = [];
  if (asked !== filePath) {
    notes.push(
      `Note: file tools drop blanks at either end of a path, so '${asked}' was used for '${filePath}'.`
    );
  }
  // Remote runtimes keep `//` and `..` in an absolute path until the I/O; the hint names the
  // normalized file, so its spelling never depends on them.
  const named = path.posix.normalize(resolvedPath);
  const base = runtime.normalizePath(".", cwd);
  if (asked.startsWith("/") && named.startsWith(`${base}/`)) {
    // `./` keeps a first name of `~` or a blank in W.
    const relative = spellForFileTools(`./${named.slice(base.length + 1)}`);
    notes.push(`Note: Using relative paths like '${relative}' instead of '${asked}' saves tokens.`);
  }
  return {
    resolvedPath,
    reportedPath: spellForFileTools(resolvedPath),
    warning: notes.join(" ") || undefined,
  };
}

/**
 * resolveFileToolPath() for a file tool about to read or write the path.
 *
 * Despite the historical name, this helper does not enforce a cwd boundary: bash reaches the
 * same files, so file tools resolve the exact path asked for. When the macOS agent sandbox
 * applies, it throws AgentSandboxPathError for a path the sandbox closes to bash for `access`.
 *
 * A NUL names no file on any system, and it is refused here, before any I/O or command on every
 * runtime. Node refuses it in a local path and in a spawned command, but the SSH2 transport
 * sends a command's bytes to the host as they are, NUL included, and what the host then runs is
 * up to the host.
 */
export async function resolvePathWithinCwd(
  filePath: string,
  cwd: string,
  runtime: Runtime,
  access: "read" | "write",
  sandbox?: FileToolSandboxContext
): Promise<{ resolvedPath: string; reportedPath: string; warning?: string }> {
  if (filePath.includes("\u0000")) {
    throw new Error("A file path cannot contain a NUL character");
  }
  const resolved = resolveFileToolPath(filePath, cwd, runtime);
  await assertFileToolSandboxAllows(runtime, cwd, resolved.resolvedPath, access, sandbox);
  return resolved;
}
