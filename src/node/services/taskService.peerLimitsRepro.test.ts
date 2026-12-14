/**
 * Deterministic repros of races that broke the peer-message limits. Each test
 * asserts a documented peer-message bound (src/constants/agentMessaging.ts)
 * that the code broke before the fix.
 *
 * Run: bun test ./src/node/services/taskService.peerLimitsRepro.test.ts
 */
import * as path from "path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import {
  MAX_QUEUED_PEER_MESSAGES_PER_TARGET,
  PEER_MESSAGE_RATE_LIMIT_MAX,
  PEER_MESSAGE_RATE_WINDOW_MS,
} from "@/constants/agentMessaging";
import { Err, Ok } from "@/common/types/result";
import { createUnknownSendMessageError } from "@/node/services/utils/sendMessageError";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts as saveWorkspaces,
  testTaskSettings,
  workspaceTurnManagerInternals,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  startLiveWorkspaceTurn,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

interface SendInternal {
  preTurnMessages?: unknown[];
}

describe("peer-message limits", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    setSystemTime();
    await removeTaskServiceTestRoot(rootDir);
  });

  async function siblingTree() {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "root", "tree-root"),
        projectWorkspace(projectPath, "sib-a", "sib-a", {
          parentWorkspaceId: "tree-root",
          taskStatus: "running",
        }),
        projectWorkspace(projectPath, "sib-b", "sib-b", {
          parentWorkspaceId: "tree-root",
          taskStatus: "running",
          taskModelString: "openai:gpt-5.2",
        }),
      ],
      testTaskSettings()
    );
    return config;
  }

  // The peer route charged the rate slot only after a successful sendMessage. A delivery can
  // persist its payload row and still fail — the family route documents and tests exactly this
  // ("failed family deliveries still consume the rate limit") — so a task_send_message loop against
  // such a target landed rows without limit. Fixed: it charges at admission.
  test("a failing task_send_message delivery that persisted its row consumes the pair rate limit", async () => {
    const config = await siblingTree();
    let rowsLanded = 0;
    const sendMessage = mock(
      (_id: string, _text: string, _options: unknown, internal?: SendInternal) => {
        rowsLanded += internal?.preTurnMessages?.length ?? 0; // persisted, then failure
        return Promise.resolve(
          Err(createUnknownSendMessageError("goal sync failed after persistence"))
        );
      }
    );
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    setSystemTime(new Date(Date.now())); // One rate window for the whole loop.
    for (let i = 0; i < PEER_MESSAGE_RATE_LIMIT_MAX + 3; i++) {
      await taskService.sendAgentTreeMessage("sib-a", "sib-b", `status ${i}`);
    }
    // Bound (agentMessaging.ts:10-11): at most PEER_MESSAGE_RATE_LIMIT_MAX payloads per pair
    // per window reach the target.
    expect(rowsLanded).toBeLessThanOrEqual(PEER_MESSAGE_RATE_LIMIT_MAX);
  });

  // flushParkedPeerSends shifted the next waiting message
  // before its retry took the target's lock, and the retry skips admission. A fresh send holding
  // the lock meanwhile counted one message too few (queued + parked) and was admitted past the
  // cap. Fixed: the retry leaves the parked list only under the target's admission lock.
  test("messages that waited for a delegated turn never push the target's queue past the cap", async () => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const senders = ["sender-1", "sender-2", "sender-3"];
    await saveWorkspaces(
      config,
      projectPath,
      [
        ...senders.map((id) => projectWorkspace(projectPath, id, id)),
        projectWorkspace(projectPath, "owner", "owner"),
        projectWorkspace(projectPath, "target", "target", {
          agentId: "exec",
          unrelatedWorkspaceConsent: "consent",
        }),
      ],
      testTaskSettings()
    );
    // The target is busy with its own turn, so every delivered peer message stays queued.
    let queued = 0;
    let maxQueued = 0;
    const sendMessage = mock(() => {
      queued++;
      maxQueued = Math.max(maxQueued, queued);
      return Promise.resolve(Ok(undefined));
    });
    const countQueuedAgentPeerMessages = mock(() => queued);
    const { workspaceService } = createWorkspaceServiceMocks({
      sendMessage,
      countQueuedAgentPeerMessages,
    });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    // `owner` delegated a turn to the target it created earlier.
    await startLiveWorkspaceTurn(taskService, config, {
      ownerWorkspaceId: "owner",
      workspaceId: "target",
      handleId: "wst_foreign",
      ownerCreatedWorkspace: true,
    });

    let now = Date.now();
    setSystemTime(new Date(now));
    // Fill the cap with messages waiting for the delegated turn (two senders, within both
    // rate limits).
    for (let i = 0; i < MAX_QUEUED_PEER_MESSAGES_PER_TARGET; i++) {
      const sender = senders[i % 2];
      expect(await taskService.sendAgentTreeMessage(sender, "target", `wait ${i}`)).toEqual(
        Ok({ delivery: "queued", relation: "target_unrelated", awaitsDelegatedTurn: true })
      );
    }
    // The rate windows pass while the turn runs; only the cap still binds.
    now += PEER_MESSAGE_RATE_WINDOW_MS + 1;
    setSystemTime(new Date(now));

    // A fresh send claims the target's event lock first, then the delegated turn ends and
    // the drain's first retry queues on the lock behind it.
    const fresh = taskService.sendAgentTreeMessage("sender-3", "target", "fresh");
    workspaceTurnManagerInternals(taskService).activeWorkspaceTurnHandleByWorkspaceId.delete(
      "target"
    );
    await fresh;
    // Let the drain deliver every waiting message (it unregisters the list once empty).
    const parkedByTarget = (
      taskService as unknown as {
        peerSendParking: { parkedPeerSendsByTarget: Map<string, unknown> };
      }
    ).peerSendParking.parkedPeerSendsByTarget;
    for (let spin = 0; spin < 200 && parkedByTarget.has("target"); spin++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Bound (agentMessaging.ts:20-21).
    expect(maxQueued).toBeLessThanOrEqual(MAX_QUEUED_PEER_MESSAGES_PER_TARGET);
  });
});
