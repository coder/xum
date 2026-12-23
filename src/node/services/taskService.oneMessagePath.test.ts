import * as path from "path";
import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { Ok, type Result } from "@/common/types/result";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import type { MuxMessage } from "@/common/types/message";
import { PEER_MESSAGE_TARGET_RATE_LIMIT_MAX } from "@/constants/agentMessaging";
import { TASK_FAMILY_MESSAGE_MAX_CHARS } from "@/constants/taskMessages";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts as saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import { AgentPeerMessageBroker } from "@/node/services/agentPeerMessageBroker";
import { buildMessagingIsolation } from "@/node/config/messagingIsolation";
import {
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

// One message path: a creator's task_send_message to its own sub-agent reaches it as the same
// untrusted agent message every other agent's send does. Only lifecycle (reawakening) stays the
// creator's.

type SendCall = [
  string,
  string,
  { queueDispatchMode?: string; muxMetadata?: Record<string, unknown> },
  { preTurnMessages?: MuxMessage[]; honorRecipientHold?: boolean } | undefined,
];

/**
 * The trigger the broker writes for `sender`'s message with this payload ID, as the recipient's
 * creator or not. Comparing with it checks which sentence TaskService asked for, not its words
 * (agentMessageEnvelope.tear.test.ts judges those).
 */
function brokerTrigger(sender: string, payloadId: string, senderIsCreator: boolean): string {
  const prepared = new AgentPeerMessageBroker({
    countQueuedAgentPeerMessages: () => 0,
  }).preparePeerMessage({
    senderWorkspaceId: sender,
    relation: "peer",
    senderIsCreator,
    message: "x",
  });
  return prepared.trigger.replaceAll(prepared.payloadMessageId, payloadId);
}

const acceptingSendMessage = () =>
  mock(
    async (
      _workspaceId: string,
      _message: string,
      _options: unknown,
      internal?: { onAccepted?: () => Promise<void> | void }
    ): Promise<Result<void>> => {
      await internal?.onAccepted?.();
      return Ok(undefined);
    }
  );

describe("TaskService one message path", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function seedTree(
    childStatus: "running" | "reported",
    child: Record<string, unknown> = {},
    grandchild = false
  ) {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "root", "creator-ws", { title: "Planner" }),
        projectWorkspace(projectPath, "child", "child-ws", {
          parentWorkspaceId: "creator-ws",
          runtimeConfig: { type: "local" },
          agentId: "exec",
          agentType: "exec",
          taskStatus: childStatus,
          ...(childStatus === "reported" ? { reportedAt: "2026-12-01T00:00:00.000Z" } : {}),
          ...child,
        }),
        ...(grandchild
          ? [
              projectWorkspace(projectPath, "grandchild", "grandchild-ws", {
                parentWorkspaceId: "child-ws",
                runtimeConfig: { type: "local" },
                agentId: "exec",
                agentType: "exec",
                taskStatus: "running",
              }),
            ]
          : []),
      ],
      testTaskSettings()
    );
    return config;
  }

  test("a creator's message to its running sub-agent arrives as an agent message from the creator", async () => {
    const config = await seedTree("running");
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const result = await taskService.sendAgentTreeMessage(
      "creator-ws",
      "child-ws",
      "Focus on the parser."
    );

    expect(result).toEqual(Ok({ delivery: "accepted", relation: "target_descendant" }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [targetId, text, options, internal] = sendMessage.mock.calls[0] as unknown as SendCall;
    expect(targetId).toBe("child-ws");
    // The user row is the fixed trigger: none of the sender's bytes gain user authority.
    expect(text).not.toContain("Focus on the parser.");
    const payloadRow = internal?.preTurnMessages?.[0];
    expect(internal?.preTurnMessages).toHaveLength(1);
    expect(text).toContain(payloadRow!.id);
    expect(getAuthenticAgentPeerPayload(payloadRow!)?.envelope).toEqual({
      from: "creator-ws",
      fromTitle: "Planner",
      relationship: "ancestor",
      message: "Focus on the parser.",
    });
    // The trigger carries the attribution the transcript folds into the payload card.
    expect(options.muxMetadata).toEqual({
      type: "agent-peer-message",
      fromWorkspaceId: "creator-ws",
      fromTitle: "Planner",
      relationship: "ancestor",
      payloadMessageId: payloadRow!.id,
    });
    expect(internal?.honorRecipientHold).toBe(true);
  });

  test("a sub-agent that holds messages until turn end gets its creator's message at turn end", async () => {
    const config = await seedTree("running", { agentMessageDispatchMode: "turn-end" });
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const result = await taskService.sendAgentTreeMessage(
      "creator-ws",
      "child-ws",
      "Rebase when you can.",
      "tool-end"
    );

    expect(result.success).toBe(true);
    const [, , options] = sendMessage.mock.calls[0] as unknown as SendCall;
    expect(options.queueDispatchMode).toBe("turn-end");
  });

  test("a creator's sends keep the size cap and skip the peer throttles", async () => {
    // The peer throttles bound loops between agents that do not own each other. A creator owns its
    // sub-agent, and an orchestrator that corrects one sub-agent often, or repeats "continue",
    // must not be refused, nor locked out by the budget other agents spent on that sub-agent.
    const config = await seedTree("running");
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const oversized = await taskService.sendAgentTreeMessage(
      "creator-ws",
      "child-ws",
      "x".repeat(TASK_FAMILY_MESSAGE_MAX_CHARS + 1)
    );
    expect(oversized.success).toBe(false);
    if (!oversized.success) expect(oversized.error.code).toBe("refused");

    const sends = [
      ...Array.from({ length: PEER_MESSAGE_TARGET_RATE_LIMIT_MAX + 1 }, (_, i) => `Update ${i}`),
      "Update 0",
    ];
    for (const message of sends) {
      const sent = await taskService.sendAgentTreeMessage("creator-ws", "child-ws", message);
      expect(sent.success).toBe(true);
    }
    expect(sendMessage).toHaveBeenCalledTimes(sends.length);
  });

  test("the trigger is the creator's sentence exactly when the sender created the recipient", async () => {
    const config = await seedTree("running", {}, true);
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    for (const [sender, target, creator] of [
      ["creator-ws", "child-ws", true],
      ["creator-ws", "grandchild-ws", false],
      ["child-ws", "creator-ws", false],
    ] as const) {
      expect((await taskService.sendAgentTreeMessage(sender, target, "Status?")).success).toBe(
        true
      );
      const [, trigger, , internal] = sendMessage.mock.calls.at(-1) as unknown as SendCall;
      const payloadId = internal?.preTurnMessages?.[0]?.id ?? "";
      expect(trigger).toBe(brokerTrigger(sender, payloadId, creator));
    }
  });

  test("a creator's message reawakens its reported sub-agent with the same agent message", async () => {
    const config = await seedTree("reported");
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService, historyService } = createTaskServiceHarness(config, {
      workspaceService,
    });

    const result = await taskService.sendAgentTreeMessage(
      "creator-ws",
      "child-ws",
      "Also cover the lexer."
    );

    expect(result).toMatchObject({ success: true, data: { delivery: "reactivated" } });
    const history = await collectFullHistory(historyService, "child-ws");
    const payloads = history.flatMap((row) => {
      const authentic = getAuthenticAgentPeerPayload(row);
      return authentic == null ? [] : [authentic.envelope];
    });
    expect(payloads).toEqual([
      {
        from: "creator-ws",
        fromTitle: "Planner",
        relationship: "ancestor",
        message: "Also cover the lexer.",
      },
    ]);
    const prompts = sendMessage.mock.calls.map((call) => (call as unknown as SendCall)[1]);
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) expect(prompt).not.toContain("Also cover the lexer.");
    // The reawakening turn's trigger carries the attribution on its correlation, as a live
    // send's does, so the transcript folds it into the payload card it names.
    const payloadRowId = history.find((row) => getAuthenticAgentPeerPayload(row) != null)?.id;
    const [, , options] = sendMessage.mock.calls.at(-1) as unknown as SendCall;
    expect(options?.muxMetadata).toMatchObject({
      type: "workspace-turn-task",
      agentPeerMessageTrigger: {
        fromWorkspaceId: "creator-ws",
        relationship: "ancestor",
        payloadMessageId: payloadRowId,
      },
    });
  });

  test("a restart replays a creator's pending message as the same agent message", async () => {
    const config = await seedTree("running", {
      taskPendingGuidance: [
        {
          id: "pending-1",
          message: "Check the fixtures first.",
          queueDispatchMode: "tool-end",
          fromWorkspaceId: "creator-ws",
        },
      ],
    });
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    await taskService.initialize();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [targetId, text, options, internal] = sendMessage.mock.calls[0] as unknown as SendCall;
    expect(targetId).toBe("child-ws");
    expect(text).not.toContain("Check the fixtures first.");
    const payloadRow = internal?.preTurnMessages?.[0];
    expect(text).toBe(brokerTrigger("creator-ws", payloadRow?.id ?? "", true));
    expect(getAuthenticAgentPeerPayload(payloadRow!)?.envelope).toEqual({
      from: "creator-ws",
      fromTitle: "Planner",
      relationship: "ancestor",
      message: "Check the fixtures first.",
    });
    expect(options.muxMetadata).toMatchObject({
      type: "agent-peer-message",
      fromWorkspaceId: "creator-ws",
      payloadMessageId: payloadRow!.id,
    });
  });

  // The prompt names a creator only where a message to it gets through: the isolation rule the
  // prompt reads (buildMessagingIsolation) agrees with the send's own refusal.
  test.each([
    { name: "a plain sub-agent", sender: "plain-child", creator: "creator-ws", isolated: false },
    { name: "a best-of candidate", sender: "candidate", creator: "creator-ws", isolated: true },
    {
      name: "a sub-agent of a candidate",
      sender: "under-candidate",
      creator: "candidate",
      isolated: true,
    },
    {
      name: "a sub-agent of a workflow task",
      sender: "under-workflow",
      creator: "workflow-child",
      isolated: true,
    },
    {
      name: "a sub-agent of a workspace a candidate created",
      sender: "under-made",
      creator: "made",
      isolated: true,
    },
  ])("$name reaches its creator exactly when the isolation rule allows it", async (row) => {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const running = { runtimeConfig: { type: "local" as const }, taskStatus: "running" as const };
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "root", "creator-ws"),
        projectWorkspace(projectPath, "plain-child", "plain-child", {
          parentWorkspaceId: "creator-ws",
          ...running,
        }),
        projectWorkspace(projectPath, "candidate", "candidate", {
          parentWorkspaceId: "creator-ws",
          bestOf: { groupId: "group-1", index: 0, total: 2 },
          ...running,
        }),
        projectWorkspace(projectPath, "under-candidate", "under-candidate", {
          parentWorkspaceId: "candidate",
          ...running,
        }),
        projectWorkspace(projectPath, "workflow-child", "workflow-child", {
          parentWorkspaceId: "creator-ws",
          workflowTask: { runId: "run-1", stepId: "step-1" },
          ...running,
        }),
        projectWorkspace(projectPath, "under-workflow", "under-workflow", {
          parentWorkspaceId: "workflow-child",
          ...running,
        }),
        projectWorkspace(projectPath, "made", "made", {
          creatorWorkspaceId: "candidate",
          runtimeConfig: { type: "local" },
        }),
        projectWorkspace(projectPath, "under-made", "under-made", {
          parentWorkspaceId: "made",
          ...running,
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks({
      sendMessage: acceptingSendMessage(),
    });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const sent = await taskService.sendAgentTreeMessage(
      row.sender,
      row.creator,
      "Status: halfway."
    );

    expect(
      buildMessagingIsolation(config.loadConfigOrDefault(), () => undefined).has(row.sender)
    ).toBe(row.isolated);
    expect(sent.success).toBe(!row.isolated);
    if (!sent.success) expect(sent.error.code).toBe("refused");
  });
});
