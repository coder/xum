// A bash-only parent holds a child with `xum tool task … > out.md &`: the call prints what the
// child answers, and the shell sends it to the file. Xum's stop or crash ends that call, so the
// child's next output would reach no file. The next start stops such a child (as the call stops
// what it started when its CLI dies) and tells the parent once how to re-attach it.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert";
import * as path from "path";
import { createMuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { BridgeCallLog, readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";

const PARENT = "parent-bash-only";
const CHILD = "child-held";
const OUT = "/tmp/probe/out.md";
const BASH_CALL = { messageId: "assistant-parent-1", parentToolCallId: "bash-1" };

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

type SendArgs = Parameters<WorkspaceHost["sendMessage"]>;

/** The parent ran `xum tool task … > OUT &`, and Xum stopped while that call held the child. */
async function cutHolder(childStatus: "running" | "interrupted") {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      projectWorkspace(projectPath, "parent", PARENT, { runtimeConfig: { type: "local" } }),
      projectWorkspace(projectPath, "child", CHILD, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId: PARENT,
        agentId: "explore",
        agentType: "explore",
        taskStatus: childStatus,
        title: "Probe",
      }),
    ],
    testTaskSettings()
  );
  const sendMessage = mock(async (...args: SendArgs) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  const bashCall = createMuxMessage(BASH_CALL.messageId, "assistant", "Started it.", {
    timestamp: 1_000,
    toolMode: "bashOnly",
  });
  bashCall.parts.push({
    type: "dynamic-tool",
    toolCallId: BASH_CALL.parentToolCallId,
    toolName: "bash",
    state: "output-available",
    input: {
      command: `xum tool task --json '{"prompt":"compare a > b"}' > ${OUT} 2>&1 &`,
      description: "Start the probe",
      async_after_ms: 0,
    },
    output: { success: true, output: "" },
  });
  assert((await historyService.appendToHistory(PARENT, bashCall)).success);
  // The side log of the cut call: started and recorded its child, never ended.
  const key = {
    workspaceId: PARENT,
    callId: "xumtool-cut",
    toolName: "task",
    ...BASH_CALL,
  };
  const sideLog = new BridgeCallLog({ sessionsDir: config.sessionsDir });
  await sideLog.start(key, { prompt: "compare a > b" }, "bash:Start the probe");
  await sideLog.spawned(key, { kind: "tasks", taskIds: [CHILD] });
  await Bun.sleep(5);
  return { config, sendMessage, taskService };
}

function sendsTo(sendMessage: ReturnType<typeof mock<(...args: SendArgs) => unknown>>, id: string) {
  return sendMessage.mock.calls.filter(([workspaceId]) => workspaceId === id);
}

describe("the next start after a restart cut a bash-only child's holder", () => {
  test.each(["running", "interrupted"] as const)(
    "a %s child stays stopped, and the parent is told once how to re-attach it to its file",
    async (childStatus) => {
      const { config, sendMessage, taskService } = await cutHolder(childStatus);

      await taskService.recoverInterruptedTasks();

      // No restart nudge runs the child: its answer would reach no file.
      expect(sendsTo(sendMessage, CHILD)).toHaveLength(0);
      expect(findWorkspaceInConfig(config, CHILD)?.taskStatus).toBe("interrupted");
      const notices = sendsTo(sendMessage, PARENT).map((args) => args[1]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(
        `xum tool task_send_message --task_id ${CHILD} --wait --message `
      );
      expect(notices[0]).toContain(`>> ${OUT} 2>&1`);
      const [call] = await readBridgeCalls(path.join(config.sessionsDir, PARENT));
      expect(call?.result?.ok).toBe(false);

      // The call ended in its side log, so a later start tells the parent nothing again.
      await taskService.recoverInterruptedTasks();
      expect(sendsTo(sendMessage, PARENT)).toHaveLength(1);
    }
  );
});
