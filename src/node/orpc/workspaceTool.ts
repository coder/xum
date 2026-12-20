import { ORPCError, os } from "@orpc/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BridgeEvent } from "@/common/types/xumToolBridge";
import type { WorkspaceCliContext } from "./workspaceCli";

const traceId = z.string().min(1);
const request = z.object({
  traceId,
  op: z.enum(["list", "whoami", "describe", "call"]),
  input: z.unknown(),
});
const resume = z.object({ traceId, op: z.literal("resume"), continuation: z.uuid() });
interface Reader {
  workspaceId: string;
  generation: string;
  traceId: string;
  expiresAt: number;
}
type ToolEvent = BridgeEvent | { renew: string };
export type ToolHandoffs = Map<string, (reader: Reader) => ToolInvocation>;

// Only the reader changes on rotation. The original dispatch owns the event queue and the
// cancellation signal, so a quiet workflow is neither interrupted nor invoked twice.
class ToolInvocation {
  private readonly stopped = new AbortController();
  private sink?: ReadableStreamDefaultController<ToolEvent>;
  readonly events = new ReadableStream<ToolEvent>({
    start: (controller) => {
      this.sink = controller;
    },
  });

  constructor(context: WorkspaceCliContext, workspaceId: string, input: z.infer<typeof request>) {
    context.tools
      .dispatch({
        ...input,
        workspaceId,
        signal: this.stopped.signal,
        notice: (notice) => this.sink?.enqueue({ notice }),
      })
      .then(
        (answer) => {
          this.sink?.enqueue(answer);
          this.close();
        },
        (error: unknown) => {
          this.sink?.error(error);
          this.sink = undefined;
        }
      );
  }

  private close() {
    this.sink?.close();
    this.sink = undefined;
  }

  cancel = () => {
    if (!this.sink) return;
    this.close();
    this.stopped.abort();
  };

  scheduleRenewal(expiresAt: number) {
    // Ask after the issuer normally replaces the file, leaving time for discovery and a new RPC.
    const delay = Math.max(0, expiresAt - Date.now() - 3 * 60_000);
    const timer = setTimeout(() => this.sink?.enqueue({ renew: randomUUID() }), delay);
    timer.unref();
    return timer;
  }
}

function refused() {
  return new ORPCError("FORBIDDEN", { message: "Cannot renew this tool call." });
}

function continueTool(handoffs: ToolHandoffs, id: string, reader: Reader) {
  const take = handoffs.get(id);
  if (!take) throw refused();
  return take(reader);
}

// Keep the first RPC alive until its replacement has authenticated. Losing the caller before
// that point still cancels the tool, as do revocation, expiry and shutdown on either reader.
async function* handOff(
  context: WorkspaceCliContext,
  current: Reader,
  event: { renew: string },
  lifetime: AbortSignal,
  invocation: ToolInvocation
) {
  const taken = Promise.withResolvers<void>();
  const finish = () => taken.resolve();
  lifetime.addEventListener("abort", finish, { once: true });
  context.toolHandoffs.set(event.renew, (next) => {
    context.assertActive();
    if (
      lifetime.aborted ||
      next.workspaceId !== current.workspaceId ||
      next.generation !== current.generation ||
      next.traceId !== current.traceId ||
      next.expiresAt <= current.expiresAt
    )
      throw refused();
    context.toolHandoffs.delete(event.renew);
    lifetime.removeEventListener("abort", invocation.cancel);
    finish();
    return invocation;
  });
  try {
    yield event;
    await taken.promise;
  } finally {
    lifetime.removeEventListener("abort", finish);
    if (context.toolHandoffs.delete(event.renew)) invocation.cancel();
  }
}

/** The authenticated sender, never an inherited or explicit parent, owns the turn. */
export const workspaceToolProcedure = os
  .$context<WorkspaceCliContext>()
  .input(z.discriminatedUnion("op", [request, resume]))
  .handler(async function* ({ context, input, signal }): AsyncGenerator<ToolEvent> {
    const { origin } = context;
    if (origin.kind !== "workspace")
      throw new ORPCError("FORBIDDEN", { message: "Run xum tool in a Xum bash call." });
    context.assertActive();
    const lifetime = signal
      ? AbortSignal.any([context.accessSignal, signal])
      : context.accessSignal;
    lifetime.throwIfAborted();
    const owner = {
      workspaceId: origin.workspaceId,
      generation: origin.generation,
      traceId: input.traceId,
      expiresAt: context.expiresAt ?? Infinity,
    };
    const invocation =
      input.op === "resume"
        ? continueTool(context.toolHandoffs, input.continuation, owner)
        : new ToolInvocation(context, origin.workspaceId, input);
    lifetime.addEventListener("abort", invocation.cancel, { once: true });
    const timer =
      context.expiresAt != null ? invocation.scheduleRenewal(context.expiresAt) : undefined;
    const reader = invocation.events.getReader();
    let renewing = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        lifetime.throwIfAborted();
        context.assertActive();
        if ("renew" in value) {
          reader.releaseLock();
          renewing = true;
          yield* handOff(context, owner, value, lifetime, invocation);
          return;
        }
        yield value;
      }
    } finally {
      clearTimeout(timer);
      lifetime.removeEventListener("abort", invocation.cancel);
      if (!renewing) {
        reader.releaseLock();
        invocation.cancel();
      }
    }
  });
