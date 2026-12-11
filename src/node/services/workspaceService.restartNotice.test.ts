/**
 * The restart notice of a blocking `xum tool` call a Xum restart ended (bash-only experiment). The
 * workspace may be busy when it is sent: startup recovery resumed its turn, or another wake took
 * it first. The notice must still reach the workspace, after that turn.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Err, Ok } from "@/common/types/result";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { SendMessageInternalOptions } from "./taskWorkspaceSeam";
import {
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

describe("WorkspaceService.sendRestartNotice", () => {
  let harness: WorkspaceServiceHarness;
  beforeEach(async () => {
    harness = await createWorkspaceServiceHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  test("a busy workspace gets the notice after its current turn", async () => {
    const service = harness.service;
    const sendOptions: SendMessageOptions = {
      model: "anthropic:claude-haiku-5-5",
      agentId: "exec",
    };
    spyOn(service, "getWorkflowContinuationSendOptions").mockResolvedValue(sendOptions);
    // As sendMessage behaves while a turn runs: an idle-only send is skipped, any other queues.
    const queued: Array<{ text: string; options: SendMessageOptions }> = [];
    spyOn(service, "sendMessage").mockImplementation(
      (_workspaceId, text, options, internal?: SendMessageInternalOptions) => {
        if (internal?.requireIdle === true) {
          return Promise.resolve(
            Err({ type: "unknown" as const, raw: "Workspace is busy; idle-only send was skipped." })
          );
        }
        queued.push({ text, options });
        return Promise.resolve(Ok(undefined));
      }
    );

    await service.sendRestartNotice("ws-1", "background call `xum tool task Review` was ended");

    expect(queued.map((entry) => entry.text)).toEqual([
      "background call `xum tool task Review` was ended",
    ]);
    // Turn end: a tool-end entry would cut the running turn at its next tool call.
    expect(queued[0]?.options.queueDispatchMode).toBe("turn-end");
  });
});
