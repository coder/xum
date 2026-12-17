/**
 * The launch row AgentSession writes is what the launch policy reads (launchToolPolicy.ts): a
 * launching send's row carries its own id as launchId, so the row launches its turn once, and a
 * copy under a new id (token budget recovery, a rollover continuation) is the same launch.
 */
import { expect, test } from "bun:test";
import type { MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { createAgentSessionHarness, createTestStreamManager } from "./agentSession.testHarness";
import { makeTestEffectRunner } from "./di/testEffectRunner";
import { sendLaunchesTurn } from "./launchToolPolicy";

const options = { model: "anthropic:claude-sonnet-4-5", agentId: "exec" };

test("a launching send's row launches once; its copies and other sends' rows do not", async () => {
  const workspaceId = "launch-row";
  const clock = makeTestEffectRunner();
  const rows: MuxMessage[] = [];
  const h = await createAgentSessionHarness({
    workspaceId,
    streamManager: createTestStreamManager(undefined, clock.runner),
    aiServiceOverrides: {
      streamMessage: (request: { turnUserRowId?: string; messages: MuxMessage[] }) => {
        const row = request.messages.find((message) => message.id === request.turnUserRowId);
        if (row != null) rows.push(row);
        const messageId = `assistant-${rows.length}`;
        const streamEnd: StreamEndEvent = {
          type: "stream-end",
          workspaceId,
          messageId,
          metadata: { model: options.model },
          parts: [{ type: "text", text: "done" }],
        };
        return Promise.resolve(
          Ok({
            messageId,
            completion: Promise.resolve({ status: "completed" as const, streamEnd }),
          })
        );
      },
    },
  });
  try {
    expect((await h.session.sendMessage("launch", options, { launchesTurn: true })).success).toBe(
      true
    );
    await h.session.waitForIdle();
    expect((await h.session.sendMessage("follow-up", options)).success).toBe(true);
    await h.session.waitForIdle();

    expect(rows).toHaveLength(2);
    const [launch, followUp] = rows;
    expect(sendLaunchesTurn(launch, { agentId: "exec", toolPolicy: [] })).toBe(true);
    const stored = { agentId: "exec", toolPolicy: [], turnUserRowId: launch.id };
    // A retry of the launch row, its copy under a new id, and a send that launched nothing.
    expect(sendLaunchesTurn(launch, stored)).toBe(false);
    const copy = { ...launch, id: "recovery", metadata: { ...launch.metadata } };
    expect(sendLaunchesTurn(copy, stored)).toBe(false);
    expect(sendLaunchesTurn(followUp, stored)).toBe(false);
  } finally {
    await h.session.dispose();
    await h.cleanup();
    await clock.dispose();
  }
});
