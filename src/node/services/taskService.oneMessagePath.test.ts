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
import { buildAgentTaskIndex, isMessagingIsolatedUsingIndex } from "@/node/services/agentTaskIndex";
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

  test("the trigger names the sender as the recipient's creator exactly when it is", async () => {
    const config = await seedTree("running", {}, true);
    const sendMessage = acceptingSendMessage();
    const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });

    const triggers: Record<string, string> = {};
    for (const [sender, target] of [
      ["creator-ws", "child-ws"],
      ["creator-ws", "grandchild-ws"],
      ["child-ws", "creator-ws"],
    ]) {
      expect((await taskService.sendAgentTreeMessage(sender, target, "Status?")).success).toBe(
        true
      );
      // Without the sender's id, which the trigger names too.
      const trigger = (sendMessage.mock.calls.at(-1) as unknown as SendCall)[1];
      triggers[`${sender}->${target}`] = trigger.replaceAll(sender, "");
    }

    expect(triggers["creator-ws->child-ws"]).toContain("creator");
    expect(triggers["creator-ws->grandchild-ws"]).not.toContain("creator");
    expect(triggers["child-ws->creator-ws"]).not.toContain("creator");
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
    expect(text.replaceAll("creator-ws", "")).toContain("creator");
    const payloadRow = internal?.preTurnMessages?.[0];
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
  // prompt reads (isMessagingIsolatedUsingIndex) agrees with the send's own refusal.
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
      isMessagingIsolatedUsingIndex(
        buildAgentTaskIndex(config.loadConfigOrDefault()),
        row.sender,
        () => undefined
      )
    ).toBe(row.isolated);
    expect(sent.success).toBe(!row.isolated);
    if (!sent.success) expect(sent.error.code).toBe("refused");
  });
});
