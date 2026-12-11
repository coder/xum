/**
 * How a tool knows it runs for `xum tool` (bash-only experiment): the bridge passes a BridgedCall
 * in the tool options' `context`. A bridged call blocks until it has a result, and the CLI process
 * owns its lifetime: the call's abort signal fires when that process dies or its token is revoked,
 * and the tool then stops what it started. Hooks and the other tool wrappers pass the options
 * through unchanged, so the tool sees the context the bridge set.
 */
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { StartedWork } from "./bridgeCallLog";

export interface BridgedCall {
  /** Records the child tasks or the workflow run the call started, before it waits on them. */
  readonly started: (work: StartedWork) => Promise<void>;
}

const BRIDGED_CALL_CONTEXT_KEY = "xumBridgedCall";

/**
 * The longest a bridged call waits on a child or a run (the workflow runner's own limit). The CLI
 * process decides the lifetime: `timeout` in the shell is the usual bound.
 */
export const BRIDGED_CALL_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

export function bridgedCallContext(call: BridgedCall): Record<string, unknown> {
  return { [BRIDGED_CALL_CONTEXT_KEY]: call };
}

function isBridgedCall(value: unknown): value is BridgedCall {
  return isPlainObject(value) && typeof value.started === "function";
}

/** The bridged call the tool options carry; undefined for a call the model made. */
export function bridgedCallOf(options: unknown): BridgedCall | undefined {
  if (!isPlainObject(options) || !isPlainObject(options.context)) return undefined;
  const call = options.context[BRIDGED_CALL_CONTEXT_KEY];
  return isBridgedCall(call) ? call : undefined;
}
