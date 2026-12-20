/**
 * How a tool knows it runs for `xum tool` (bash-only experiment): the bridge passes a BridgedCall
 * in the tool options' `context`. A bridged call blocks until it has a result, and the CLI process
 * owns its lifetime: the call's abort signal fires when that process dies or its bash call is revoked,
 * and the tool then stops what it started. Hooks and the other tool wrappers pass the options
 * through unchanged, so the tool sees the context the bridge set.
 */
import type { TimelineAnchor } from "@/common/orpc/schemas/timeline";
import type { BridgedBashCall } from "@/common/types/stream";
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { StartedWork } from "./bridgeCallLog";

export interface BridgedCall {
  /** Records the workflow run before the call waits for it. */
  readonly started: (work: Extract<StartedWork, { kind: "workflow_run" }>) => Promise<void>;
  /** The bash call that runs this call: the transcript row its timeline entries link to. */
  readonly bashCall: BridgedBashCall;
  /** A background `xum tool job_await` must not wait for its own shell. */
  readonly processIds?: ReadonlySet<string>;
  /** Progress on stderr, separate from the answer on stdout. */
  readonly notice?: (text: string) => void;
}

const BRIDGED_CALL_CONTEXT_KEY = "xumBridgedCall";

/**
 * The longest a bridged call waits on a run (the workflow runner's own limit). The CLI
 * process decides the lifetime: `timeout` in the shell is the usual bound.
 */
export const BRIDGED_CALL_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

export function bridgedCallContext(call: BridgedCall): Record<string, unknown> {
  return { [BRIDGED_CALL_CONTEXT_KEY]: call };
}

function isBridgedCall(value: unknown): value is BridgedCall {
  return (
    isPlainObject(value) && typeof value.started === "function" && isPlainObject(value.bashCall)
  );
}

/** The bridged call the tool options carry; undefined for a call the model made. */
export function bridgedCallOf(options: unknown): BridgedCall | undefined {
  if (!isPlainObject(options) || !isPlainObject(options.context)) return undefined;
  const call = options.context[BRIDGED_CALL_CONTEXT_KEY];
  return isBridgedCall(call) ? call : undefined;
}

/** The bash call that runs a bridged call; undefined for a call the model made. */
export function bridgedBashCallOf(options: unknown): BridgedBashCall | undefined {
  return bridgedCallOf(options)?.bashCall;
}

/**
 * Where a timeline entry of a tool call links: the call's own tool row, or for a bridged call,
 * which has no row, the bash call that ran it. An entry anchored to a
 * bridged call's own id would preview nothing and reveal nothing.
 */
export function toolCallTimelineAnchor(options: {
  toolCallId: string;
}): Pick<TimelineAnchor, "messageId" | "toolCallId"> {
  return bridgedBashCallOf(options) ?? { toolCallId: options.toolCallId };
}
