import { z } from "zod";
import { BASH_ONLY_DEFAULT_ASYNC_AFTER_MS } from "@/common/constants/toolLimits";
import type { BashToolArgs } from "@/common/types/tools";
import { getDefaultBashDisplayName } from "@/common/utils/tools/bashDisplayName";
import {
  BashInternalArgsSchema,
  BashOnlyBashArgsSchema,
} from "@/common/utils/tools/toolDefinitions";

// Strict, so a flat call that spells `script` as `command` (and keeps its other flat keys) is
// read as flat, not as one of these shapes with its keys dropped.
const StoredBashOnlyArgsSchema = BashOnlyBashArgsSchema.strict();

// Anthropic's native bash tool. Its `restart` asks for a fresh shell, which every call here
// already gets, so a restart alone runs a no-op.
const NativeBashArgsSchema = z
  .object({ command: z.string().nullish(), restart: z.boolean().nullish() })
  .strict();
const NATIVE_RESTART_SCRIPT = ":";

/**
 * The internal view of a stored bash call input, or null when it is no bash input. History keeps
 * the bytes the model sent, in one of three shapes:
 * - bash-only `{command, description, async_after_ms?}`
 * - flat `{script, display_name, ...}`, with its `command` and `description` aliases
 * - Anthropic's native `{command, restart?}`
 * Every reader (execute, cards, summaries, formatters) maps through here. A bash-only or native
 * call's view always carries async_after_ms, so its presence marks a call with no default
 * deadline that moves to the background.
 */
export function bashInput(input: unknown): BashToolArgs | null {
  const bashOnly = StoredBashOnlyArgsSchema.safeParse(input);
  if (bashOnly.success) {
    return internalView(
      bashOnly.data.command,
      bashOnly.data.description,
      bashOnly.data.async_after_ms
    );
  }
  const native = NativeBashArgsSchema.safeParse(input);
  if (native.success) {
    const { command, restart } = native.data;
    if (command != null)
      return internalView(command, getDefaultBashDisplayName(command), undefined);
    if (restart === true) return internalView(NATIVE_RESTART_SCRIPT, "restart", undefined);
  }
  const flat = BashInternalArgsSchema.safeParse(input);
  return flat.success ? flat.data : null;
}

function internalView(
  script: string,
  displayName: string,
  asyncAfterMs: number | null | undefined
): BashToolArgs {
  return BashInternalArgsSchema.parse({
    script,
    display_name: displayName,
    async_after_ms: asyncAfterMs ?? BASH_ONLY_DEFAULT_ASYNC_AFTER_MS,
  });
}
