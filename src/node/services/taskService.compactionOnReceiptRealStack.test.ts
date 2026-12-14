import { describe, expect, spyOn, test } from "bun:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import type { MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { HistoryService } from "@/node/services/historyService";
import type {
  ProviderModelFactory,
  ResolveAndCreateModelResult,
} from "@/node/services/providerModelFactory";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";
import {
  cleanupTestEnvironment,
  createTestEnvironment,
  setupProviders,
  type TestEnvironment,
} from "../../../tests/ipc/setup";
import {
  HAIKU_MODEL,
  cleanupTempGitRepo,
  createTempGitRepo,
  createWorkspace,
  generateBranchName,
} from "../../../tests/ipc/helpers";

// The real ServiceContainer (TaskService, WorkspaceService, AgentSession, AIService); only the
// language model is substituted.

const BRIEF = "Survey the repository and list every TODO";
const NEW_JOB = "Second job: count the files";
const SUMMARY = "Summary: the child surveyed the TODOs.";
const ANSWER = "There are 3 files.";
// Above the default 70% on-send compaction threshold of the child's 1M-token model, below the
// mid-stream one: the brief ends normally, and the next message arrives past the threshold.
const NEAR_THRESHOLD_INPUT_TOKENS = 720_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) return false;
    await sleep(20);
  }
  return true;
}

function answer(text: string, inputTokens: number): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" });
      controller.enqueue({ type: "text-delta", id: "a", delta: text });
      controller.enqueue({ type: "text-end", id: "a" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      });
      controller.close();
    },
  });
}

function lastUserText(options: LanguageModelV3CallOptions): string {
  const last = options.prompt.findLast((message) => message.role === "user");
  return JSON.stringify(last?.content ?? "");
}

/**
 * The child's brief leaves its context near full, a tool-less request is a compaction, and a
 * request that carries the parent's message answers it. The parent's own turns say "ok".
 */
function childModel(): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doStream: (options) => {
      const lastUser = lastUserText(options);
      const stream =
        options.tools == null || options.tools.length === 0
          ? answer(SUMMARY, 1_000)
          : // The message's text rides its receive_agent_message payload, not the trigger.
            JSON.stringify(options.prompt).includes(NEW_JOB)
            ? answer(ANSWER, 1_000)
            : lastUser.includes(BRIEF)
              ? answer("done", NEAR_THRESHOLD_INPUT_TOKENS)
              : answer("ok", 1_000);
      return Promise.resolve({ stream });
    },
  });
}

function useModel(env: TestEnvironment, model: MockLanguageModelV3): void {
  const factory = (
    env.services.aiService as unknown as { providerModelFactory: ProviderModelFactory }
  ).providerModelFactory;
  spyOn(factory, "resolveAndCreateModel").mockImplementation(() =>
    Promise.resolve(
      Ok({
        model,
        effectiveModelString: HAIKU_MODEL,
        canonicalModelString: HAIKU_MODEL,
        canonicalProviderName: "anthropic",
        canonicalModelId: HAIKU_MODEL.slice(HAIKU_MODEL.indexOf(":") + 1),
        wireProviderName: "anthropic",
      } satisfies ResolveAndCreateModelResult)
    )
  );
}

function historyOf(env: TestEnvironment): HistoryService {
  return (env.services as unknown as { historyService: HistoryService }).historyService;
}

function taskStatusOf(env: TestEnvironment, taskId: string): string | undefined {
  for (const project of env.config.loadConfigOrDefault().projects.values()) {
    const row = project.workspaces.find((workspace) => workspace.id === taskId);
    if (row != null) return row.taskStatus;
  }
  return undefined;
}

function textOf(message: MuxMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * `xum tool task_send_message --wait` from a bash-only parent's bash: a bridged call that waits for
 * the answer (without --wait it returns once the message is delivered).
 */
function sendLikeXumTool(env: TestEnvironment, parentId: string, taskId: string) {
  const tool = createTaskSendMessageTool({
    workspaceId: parentId,
    bashVariant: "bashOnly",
    taskService: env.services.taskService,
    workspaceTurnManager: env.services.workspaceTurnManager,
  } as unknown as ToolConfiguration);
  if (tool.execute == null) throw new Error("task_send_message has no execute");
  return tool.execute({ task_id: taskId, message: NEW_JOB, wait: true }, {
    toolCallId: "bridged-send",
    messages: [],
    context: bridgedCallContext({
      isHeld: () => false,
      answered: () => undefined,
      started: () => Promise.resolve(),
      bashCall: { messageId: "parent-bash-message", toolCallId: "parent-bash-call" },
    }),
  } as unknown as Parameters<typeof tool.execute>[1]) as Promise<unknown>;
}

describe("a message to a sub-agent past its on-send compaction threshold", () => {
  test("reaches the turn that answers it, runs once, and its blocking send returns the answer", async () => {
    const env = await createTestEnvironment();
    const repoPath = await createTempGitRepo();
    try {
      await setupProviders(env, { anthropic: { apiKey: "mock-model-key" } });
      const parent = await createWorkspace(env, repoPath, generateBranchName("compact-receipt"));
      if (!parent.success) throw new Error(parent.error);
      const parentId = parent.metadata.id;
      await env.services.initStateManager.waitForInit(parentId);
      useModel(env, childModel());

      const created = await env.services.taskService.create({
        parentWorkspaceId: parentId,
        kind: "agent",
        agentId: "explore",
        prompt: BRIEF,
        title: "Compaction-on-receipt child",
      });
      if (!created.success) throw new Error(JSON.stringify(created.error));
      const childId = created.data.taskId;
      expect(await waitFor(() => taskStatusOf(env, childId) === "reported", 30_000)).toBe(true);

      const sent = await sendLikeXumTool(env, parentId, childId);

      expect(sent).toMatchObject({ status: "reported", reportMarkdown: ANSWER });
      // The message stays in the context its answer was written in: a compaction on receipt that
      // summarized its payload away would leave the trigger naming a result that is gone.
      const epoch = await historyOf(env).getHistoryFromLatestBoundary(childId);
      if (!epoch.success) throw new Error(epoch.error);
      const rows = epoch.data.map((message) => ({ role: message.role, text: textOf(message) }));
      const carriers = rows.filter((row) => row.text.includes(NEW_JOB));
      const answers = rows.filter((row) => row.role === "assistant" && row.text === ANSWER);
      expect(carriers).toHaveLength(1);
      expect(answers).toHaveLength(1);
      expect(rows.at(-1)?.text).toBe(ANSWER);
      expect(rows.findIndex((row) => row.text.includes(NEW_JOB))).toBeLessThan(rows.length - 1);
    } finally {
      await cleanupTestEnvironment(env);
      await cleanupTempGitRepo(repoPath);
    }
  }, 120_000);
});
