import { describe, expect, it } from "bun:test";

import type { ORPCContext } from "@/node/orpc/context";
import { Ok } from "@/common/types/result";
import { sendWorkspaceMessage } from "./workspaceOperations";

describe("sendWorkspaceMessage", () => {
  // The user chose this send's agent, so its turn is a launch (launchToolPolicy.ts): without the
  // flag it would run within the previous launch's tools.
  it("sends the user's message as a launch", async () => {
    const calls: unknown[][] = [];
    const context = {
      workspaceService: {
        sendMessage: (...args: unknown[]) => {
          calls.push(args);
          return Promise.resolve(Ok(undefined));
        },
      },
    } as unknown as ORPCContext;
    await sendWorkspaceMessage(context, {
      workspaceId: "ws",
      message: "hi",
      options: { model: "anthropic:claude-sonnet-4-5", agentId: "exec" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0][3]).toEqual({ launchesTurn: true });
  });
});
