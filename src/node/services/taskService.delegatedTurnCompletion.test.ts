import * as path from "path";
import { describe, test, expect, beforeEach, afterEach, type mock } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";
import type { TaskService } from "@/node/services/taskService";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  startWorkspaceTurnForTest,
} from "@/node/services/taskService.shared.testHarness";

// A creator delegates work either as a sub-agent (task kind "subagent") or as a turn in a
// workspace (task kind "workspace", a wst_ handle). How the delegated work ends must not depend on
// which of the two the creator picked: each table below runs the same endings on both paths and
// expects the same outcome.

/** The marker of the prompt that asks delegated work to finish (pinned by the sub-agent tests). */
const RECOVERY_PROMPT_MARKER = "Your stream ended without a final assistant response";

type DelegationPath = "sub-agent" | "workspace turn";
const DELEGATION_PATHS: readonly DelegationPath[] = ["sub-agent", "workspace turn"];

/** Delegated work whose stream a test ends. */
interface DelegatedWork {
  taskService: TaskService;
  /** The workspace the delegated work runs in. */
  workspaceId: string;
  /** Metadata a stream of this work carries (a turn's correlation, the agent it runs). */
  streamMetadata: Partial<StreamEndEvent["metadata"]>;
  /** The host's sendMessage: every prompt Xum sends to a workspace. */
  sendMessage: ReturnType<typeof mock>;
  /** The status of the work's handle: the sub-agent's task status, or the turn handle's. */
  readStatus: () => Promise<string | undefined>;
  /** The status the handle has while the work is still asked to finish. */
  openStatus: string;
}

function isRecoveryPromptTo(workspaceId: string, call: unknown[]): boolean {
  return (
    call[0] === workspaceId &&
    typeof call[1] === "string" &&
    call[1].includes(RECOVERY_PROMPT_MARKER)
  );
}

describe("delegated turn completion parity", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  /** A running explore sub-agent of a root workspace. */
  async function startSubAgent(): Promise<DelegatedWork> {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const parentId = "parent-111";
    const childId = "child-222";
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", parentId),
        projectWorkspace(projectPath, "child", childId, {
          name: "agent_explore_child",
          parentWorkspaceId: parentId,
          agentType: "explore",
          taskStatus: "running",
          taskModelString: "openai:gpt-5.5-pro",
        }),
      ],
      testTaskSettings(1, 3)
    );
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return {
      taskService,
      workspaceId: childId,
      streamMetadata: { agentId: "explore" },
      sendMessage,
      readStatus: () => Promise.resolve(findWorkspaceInConfig(config, childId)?.taskStatus),
      openStatus: "awaiting_report",
    };
  }

  /** A running exec turn in a new workspace of a root workspace. */
  async function startTurn(): Promise<DelegatedWork> {
    const { parentId, taskService, workspaceMocks, created } =
      await startWorkspaceTurnForTest(rootDir);
    // Only the turn's own prompt so far; what follows is the stream end's doing.
    workspaceMocks.sendMessage.mockClear();
    return {
      taskService,
      workspaceId: created.workspaceId,
      streamMetadata: {
        agentId: "exec",
        muxMetadata: workspaceTurnMuxMetadata(parentId, created.taskId),
      },
      sendMessage: workspaceMocks.sendMessage,
      readStatus: async () =>
        (await workspaceTurnSnapshot(taskService, parentId, created.taskId))?.status,
      openStatus: "running",
    };
  }

  const startDelegatedWork: Record<DelegationPath, () => Promise<DelegatedWork>> = {
    "sub-agent": startSubAgent,
    "workspace turn": startTurn,
  };

  // Endings that are not a final response: the model stopped early, said nothing, or the provider
  // did not say how the stream ended (a missing finish reason is no proof of a clean stop).
  const UNFINISHED_ENDINGS: ReadonlyArray<{
    ending: string;
    finishReason: StreamEndEvent["metadata"]["finishReason"];
    parts: StreamEndEvent["parts"];
  }> = [
    {
      ending: "a length finish with text",
      finishReason: "length",
      parts: [{ type: "text", text: "Partial findings, cut off" }],
    },
    { ending: "a stop finish with no text parts", finishReason: "stop", parts: [] },
    {
      ending: "a stop finish with an empty text part",
      finishReason: "stop",
      parts: [{ type: "text", text: "" }],
    },
    {
      ending: "no finish reason, with text",
      finishReason: undefined,
      parts: [{ type: "text", text: "Halfway through the survey" }],
    },
  ];

  // For every ending of a delegated turn that is not a final response (a non-stop finish, no
  // final text, no finish reason), the delegated work is asked to finish on the same handle, as a
  // sub-agent is, and the handle is not settled yet.
  test.each(
    DELEGATION_PATHS.flatMap((delegation) =>
      UNFINISHED_ENDINGS.map((row) => ({ delegation, ...row }))
    )
  )("$delegation: $ending asks the work to finish on the same handle", async (row) => {
    const work = await startDelegatedWork[row.delegation]();

    await streamEnd(work.taskService, {
      type: "stream-end",
      workspaceId: work.workspaceId,
      messageId: "msg-unfinished",
      metadata: {
        model: "openai:gpt-5.5-pro",
        ...work.streamMetadata,
        ...(row.finishReason != null ? { finishReason: row.finishReason } : {}),
      },
      parts: row.parts,
    });
    await flushTerminalAttentionDrains(work.taskService);

    expect({
      askedToFinish: work.sendMessage.mock.calls.some((call) =>
        isRecoveryPromptTo(work.workspaceId, call)
      ),
      status: await work.readStatus(),
    }).toEqual({ askedToFinish: true, status: work.openStatus });
  });
});
