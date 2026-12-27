/**
 * The JSON object that a workspace command printed, or null. The output can start with other text:
 * login shells print banners, and a project's `.xum/tool_env` can print a warning.
 */
export function parseCommandJson(output: string): Record<string, unknown> | null {
  const start = output.search(/^\{/m);
  if (start === -1) return null;
  try {
    const parsed: unknown = JSON.parse(output.slice(start));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
