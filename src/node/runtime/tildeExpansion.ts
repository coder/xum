/**
 * Utilities for handling tilde path expansion
 *
 * For SSH commands, tilde paths need special handling:
 * - Quoted tildes won't expand: `cd '~'` fails, but `cd "$HOME"` works
 * - Must escape special shell characters when using $HOME expansion
 *
 * For local paths, tildes should be expanded to actual file system paths.
 */

import path from "path";
import { getLocalProductHomeTildeSuffix } from "@/common/compat/legacyMux";
import { getXumHome } from "@/common/constants/paths";
import { PlatformPaths } from "@/node/utils/paths.main";

/**
 * Expand tilde to actual home directory path for local file system operations.
 *
 * Converts:
 * - "~" → "/home/user" (actual home directory)
 * - "~/path" → "/home/user/path"
 * - "/abs/path" → "/abs/path" (unchanged)
 *
 * @param filePath - Path that may contain tilde prefix
 * @returns Fully expanded absolute path
 *
 * @example
 * expandTilde("~")           // => "/home/user"
 * expandTilde("~/workspace") // => "/home/user/workspace"
 * expandTilde("/abs/path")   // => "/abs/path"
 */
export function expandTilde(filePath: string): string {
  // Canonical and legacy local homes expand through getXumHome so XUM_ROOT/MUX_ROOT
  // and development suffixes preserve test/sandbox isolation.
  const productHomeSuffix = getLocalProductHomeTildeSuffix(filePath, path.sep === "\\");
  if (productHomeSuffix !== undefined) {
    return path.join(getXumHome(), productHomeSuffix);
  }

  return PlatformPaths.expandUserHome(filePath);
}

/**
 * Expand tilde path to $HOME-based path for use in SSH commands.
 *
 * Converts:
 * - "~" → "$HOME"
 * - "~/path" → "$HOME/path"
 * - "/abs/path" → quoted absolute path (no expansion)
 *
 * The result is safe to use in bash commands and will properly expand at runtime.
 * Special characters in paths are escaped for use inside double quotes.
 *
 * @param path - Path that may contain tilde prefix
 * @returns Bash-safe string ready to use in commands
 *
 * @example
 * expandTildeForSSH("~")           // => "$HOME"
 * expandTildeForSSH("~/workspace") // => "$HOME/workspace"
 * expandTildeForSSH("/abs/path")   // => '"/abs/path"'
 */
export function expandTildeForSSH(path: string): string {
  if (path === "~") {
    return '"$HOME"';
  } else if (path.startsWith("~/")) {
    return `"$HOME/${escapeForDoubleQuotes(path.slice(2))}"`;
  } else {
    // No tilde - quote the path as-is
    return quoteForSSH(path);
  }
}

/**
 * Quote a path for a bash command as the path itself: one double-quoted word in which bash
 * expands nothing, so the command reads back the exact path. A leading `~` stays a name here;
 * expandTildeForSSH is the form that expands it.
 *
 * @example
 * quoteForSSH("/abs/my dir")  // => '"/abs/my dir"'
 * quoteForSSH("/abs/$x")      // => '"/abs/\\$x"'
 */
export function quoteForSSH(path: string): string {
  return `"${escapeForDoubleQuotes(path)}"`;
}

// Escapes what keeps a meaning inside bash double quotes: backslashes, `"`, `$` and backticks.
// dry-duplicate-ok: escapeXmlAttribute shares only the shape (a chain of replaces); bash and XML
// attribute escaping change apart.
function escapeForDoubleQuotes(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
}

/**
 * Generate a cd command for use in SSH exec, handling tilde paths correctly.
 *
 * @param path - Working directory path (may contain tilde)
 * @returns Bash command string like `cd "$HOME/path"`
 *
 * @example
 * cdCommandForSSH("~")           // => 'cd "$HOME"'
 * cdCommandForSSH("~/workspace") // => 'cd "$HOME/workspace"'
 * cdCommandForSSH("/abs/path")   // => 'cd "/abs/path"'
 */
export function cdCommandForSSH(path: string): string {
  return `cd ${expandTildeForSSH(path)}`;
}
