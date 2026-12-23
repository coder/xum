// Leaf module: the eager command palette reaches toolStatus.ts, which imports this, so anything
// imported here lands in every page's first-load JS (#6349).
import { isPlainObject } from "@/common/utils/isPlainObject";

/**
 * The text transformMCPResult puts first in an MCP error result that carries binary parts: the
 * model-output content shape it rewrites the result into has no error flag.
 */
export const MCP_ERROR_CONTENT_MARKER = "[Tool reported an error]";

/**
 * Whether a tool output is an MCP error result that transformMCPResult rewrote into the content
 * shape (it carried binary parts), where the leading marker text is the only sign of the error.
 */
export function isMCPErrorContentOutput(output: unknown): boolean {
  if (!isPlainObject(output) || output.type !== "content" || !Array.isArray(output.value)) {
    return false;
  }
  const first: unknown = output.value[0];
  return isPlainObject(first) && first.type === "text" && first.text === MCP_ERROR_CONTENT_MARKER;
}

/**
 * Whether a stored tool output is an MCP error result: a text-only result keeps the server's
 * `isError: true`, and one with binary parts keeps the marker in its place.
 */
export function isMCPErrorResult(output: unknown): boolean {
  return (isPlainObject(output) && output.isError === true) || isMCPErrorContentOutput(output);
}
