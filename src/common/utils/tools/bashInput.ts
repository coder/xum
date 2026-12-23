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

// History keeps the original field names. Bash-only and Anthropic native calls need an
// async_after_ms value even when omitted so they do not inherit the flat kill deadline.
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
