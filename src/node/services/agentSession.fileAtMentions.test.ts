import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import type { MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { createAgentSessionHarness, type AgentSessionHarness } from "./agentSession.testHarness";

/**
 * An `@path` mention reads the file into the turn only when the user typed it. Text a model wrote
 * (a task prompt, guidance to a sub-agent, an automatic turn) arrives agentInitiated, and an
 * `@path` in it must not pull workspace files into the request on the model's behalf.
 */
describe("AgentSession @file mentions", () => {
  let fixture: AgentSessionHarness | undefined;
  let projectDir: string | undefined;

  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
    projectDir = undefined;
  });

  async function sendMentioning(internal?: { agentInitiated: true }): Promise<MuxMessage[]> {
    projectDir = await realpath(await mkdtemp(join(tmpdir(), "xum-at-mentions-")));
    await writeFile(join(projectDir, "notes.md"), "first line\nsecond line\n");
    const dir = projectDir;
    fixture = await createAgentSessionHarness({
      workspaceId: "ws-at-mentions",
      aiServiceOverrides: {
        getWorkspaceMetadata: (workspaceId: string) =>
          Promise.resolve(
            Ok({
              id: workspaceId,
              name: workspaceId,
              projectName: "project",
              projectPath: dir,
              namedWorkspacePath: dir,
              runtimeConfig: { type: "local" as const },
            })
          ),
      },
    });
    const result = await fixture.session.sendMessage(
      "please look at @notes.md",
      { model: "openai:gpt-4o", agentId: "exec" },
      internal
    );
    expect(result.success).toBe(true);
    const history = await fixture.historyService.getHistoryFromLatestBoundary("ws-at-mentions");
    if (!history.success) throw new Error(String(history.error));
    return history.data;
  }

  const snapshotRows = (history: MuxMessage[]) =>
    history.filter((message) => message.metadata?.fileAtMentionSnapshot !== undefined);

  test("a user's send reads the mentioned file into a snapshot row", async () => {
    const rows = snapshotRows(await sendMentioning());
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata?.fileAtMentionSnapshot).toEqual(["notes.md"]);
  });

  test("a model-written send reads no file", async () => {
    expect(snapshotRows(await sendMentioning({ agentInitiated: true }))).toEqual([]);
  });
});
