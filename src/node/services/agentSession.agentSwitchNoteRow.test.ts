/**
 * A send's agent switch note goes right before the user row the send wrote (decision F5, Option
 * A), so AgentSession names that row to the request build. A resume writes no row, and the row its
 * request ends with already went out without the note, so it names none.
 */
import { expect, test } from "bun:test";
import type { MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import { createAgentSessionHarness, createTestStreamManager } from "./agentSession.testHarness";
import { makeTestEffectRunner } from "./di/testEffectRunner";

const options = { model: "anthropic:claude-sonnet-4-5", agentId: "exec" };

interface Request {
  turnUserRowId?: string;
  messages: MuxMessage[];
}

test("a send names the user row it wrote for the agent switch note; a resume names none", async () => {
  const workspaceId = "agent-switch-note-row";
  const clock = makeTestEffectRunner();
  const requests: Request[] = [];
  const h = await createAgentSessionHarness({
    workspaceId,
    streamManager: createTestStreamManager(undefined, clock.runner),
    aiServiceOverrides: {
      streamMessage: (request: Request) => {
        requests.push({ turnUserRowId: request.turnUserRowId, messages: request.messages });
        const messageId = `assistant-${requests.length}`;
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
    expect((await h.session.sendMessage("hello", options)).success).toBe(true);
    await h.session.waitForIdle();
    expect((await h.session.resumeStream({ ...options, agentId: "plan" })).success).toBe(true);
    await h.session.waitForIdle();

    expect(requests).toHaveLength(2);
    const [send, resume] = requests;
    const named = send.messages.find((message) => message.id === send.turnUserRowId);
    expect(named?.role).toBe("user");
    expect(named?.parts).toMatchObject([{ type: "text", text: "hello" }]);
    expect(resume.turnUserRowId).toBeUndefined();
  } finally {
    await h.session.dispose();
    await h.cleanup();
    await clock.dispose();
  }
});
