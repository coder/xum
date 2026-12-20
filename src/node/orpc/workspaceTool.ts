import { ORPCError, os, streamToEventIterator } from "@orpc/server";
import { z } from "zod";
import type { BridgeEvent } from "@/common/types/xumToolBridge";
import type { WorkspaceCliContext } from "./workspaceCli";

/** The authenticated sender, never an inherited or explicit parent, owns the turn. */
export const workspaceToolProcedure = os
  .$context<WorkspaceCliContext>()
  .input(
    z.object({
      traceId: z.string().min(1),
      op: z.enum(["list", "whoami", "describe", "call"]),
      input: z.unknown(),
    })
  )
  .handler(async function* ({ context, input, signal }): AsyncGenerator<BridgeEvent> {
    const { origin } = context;
    if (origin.kind !== "workspace")
      throw new ORPCError("FORBIDDEN", { message: "Run xum tool in a Xum bash call." });
    context.assertActive();
    const disconnected = new AbortController();
    const lifetime = AbortSignal.any([
      context.accessSignal,
      disconnected.signal,
      ...(signal ? [signal] : []),
    ]);
    // A quiet tool can run for hours. Start streaming before it finishes and cancel it if
    // the iterator closes, even if the transport supplied no request signal.
    let settled = false;
    const events = new ReadableStream<BridgeEvent>({
      async start(controller) {
        const answer = await context.tools.dispatch({
          ...input,
          workspaceId: origin.workspaceId,
          signal: lifetime,
          notice: (notice) => {
            if (!lifetime.aborted) controller.enqueue({ notice });
          },
        });
        settled = true;
        if (!lifetime.aborted) {
          controller.enqueue(answer);
          controller.close();
        }
      },
    });
    try {
      for await (const event of streamToEventIterator(events, { signal: lifetime })) {
        context.assertActive();
        yield event;
      }
    } finally {
      if (!settled) disconnected.abort();
    }
  });
