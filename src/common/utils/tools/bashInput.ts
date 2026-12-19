import { z } from "zod";
import {
  BASH_DEFAULT_TIMEOUT_SECS,
  BASH_ONLY_DEFAULT_ASYNC_AFTER_MS,
} from "@/common/constants/toolLimits";
import type { BashOnlyBashArgs, BashToolArgs } from "@/common/types/tools";
import { getDefaultBashDisplayName } from "@/common/utils/tools/bashDisplayName";
import {
  BashInternalArgsSchema,
  BashOnlyBashArgsSchema,
} from "@/common/utils/tools/toolDefinitions";

export { bashStartsInBackground } from "@/common/utils/tools/toolDefinitions";

// Anthropic's native bash tool. Its `restart` asks for a fresh shell, which every call here
// already gets, so a restart alone runs a no-op.
const NativeBashArgsSchema = z
  .object({ command: z.string().nullish(), restart: z.boolean().nullish() })
  .strict();
const NATIVE_RESTART_SCRIPT = ":";

/**
 * The internal view of a stored bash call input, or null when it is no bash input. History keeps
 * the bytes the model sent, in one of three shapes:
 * - bash-only `{command, description, async_after_ms?, ...}`
 * - flat `{script, display_name, ...}`, with its `command` and `description` aliases
 * - Anthropic's native `{command, restart?}`
 * Every reader (execute, cards, summaries, formatters) maps through here. A bash-only or native
 * call's view always carries async_after_ms, so its presence marks a call with no default
 * deadline that moves to the background.
 */
export function bashInput(input: unknown): BashToolArgs | null {
  const bashOnly = BashOnlyBashArgsSchema.safeParse(input);
  if (bashOnly.success) return internalView(bashOnly.data);
  const native = NativeBashArgsSchema.safeParse(input);
  if (native.success) {
    const { command, restart } = native.data;
    if (command != null)
      return internalView({ command, description: getDefaultBashDisplayName(command) });
    if (restart === true)
      return internalView({ command: NATIVE_RESTART_SCRIPT, description: "restart" });
  }
  const flat = BashInternalArgsSchema.safeParse(input);
  return flat.success ? flat.data : null;
}

function internalView({ command, description, ...options }: BashOnlyBashArgs): BashToolArgs {
  return BashInternalArgsSchema.parse({
    ...options,
    script: command,
    display_name: description,
    async_after_ms: options.async_after_ms ?? BASH_ONLY_DEFAULT_ASYNC_AFTER_MS,
  });
}

/**
 * The kill deadline a foreground run of the call gets, or undefined for none: a bash-only call
 * has no default deadline (it moves to the background after async_after_ms), only an explicit one.
 */
export function bashForegroundDeadlineSecs(view: BashToolArgs): number | undefined {
  return view.timeout_secs ?? (view.async_after_ms != null ? undefined : BASH_DEFAULT_TIMEOUT_SECS);
}

/**
 * The purpose the call shows the user: model_intent, else a bash-only call's description (its
 * display_name), which that schema tells the model is shown to the user.
 */
export function bashIntent(view: BashToolArgs): string | undefined {
  if (view.model_intent != null) return view.model_intent;
  // A name derived from the command (the native shape sends none) says nothing the command does not.
  const describedByModel =
    view.async_after_ms != null && view.display_name !== getDefaultBashDisplayName(view.script);
  return describedByModel ? view.display_name : undefined;
}
