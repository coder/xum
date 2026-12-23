/**
 * How text the model reads names a Xum tool. In a bash-only turn the model calls bash and
 * attach_file, and every other tool is a `xum tool` command, so the text names the command there.
 */
export function toolMention(toolName: string, bashOnly: boolean): string {
  return bashOnly ? `\`xum tool ${toolName}\`` : toolName;
}
