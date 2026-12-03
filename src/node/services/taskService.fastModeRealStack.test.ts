import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  cleanupTestEnvironment,
  createTestEnvironment,
  setupProviders,
} from "../../../tests/ipc/setup";
import {
  cleanupTempGitRepo,
  createTempGitRepo,
  createWorkspace,
  generateBranchName,
} from "../../../tests/ipc/helpers";

// The real ServiceContainer (TaskService, WorkspaceService, AgentSession, AIService,
// ProviderModelFactory and @ai-sdk/anthropic); only `fetch` is substituted, so the test reads
// the request body the Anthropic SDK actually builds for the child's first send.
//
// No recorded Anthropic exchange with Fast mode exists in the repo. The assertion checks the
// request against Anthropic's published Fast mode contract instead (`speed: "fast"` plus the
// `fast-mode-2026-02-01` beta header; see src/common/utils/ai/anthropicFastMode.ts for the
// source), as the factory tests from #6830 do. The streamed reply below only ends the turn.

const FAST_MODEL = "anthropic:claude-opus-5-5";

interface CapturedMessagesCall {
  body: Record<string, unknown>;
  betaHeader: string;
}

/** A minimal Messages API event stream that ends the turn with a short text reply. */
function endTurnEventStream(): Response {
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fast_child",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  const body = events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Records every Messages API request; any other request gets a 404. */
function captureAnthropicMessages(): { calls: CapturedMessagesCall[]; restore: () => void } {
  const calls: CapturedMessagesCall[] = [];
  const fakeFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://api.anthropic.com/") || !url.endsWith("/messages")) {
      return Promise.resolve(new Response("not found", { status: 404 }));
    }
    calls.push({
      body: JSON.parse(init?.body as string) as Record<string, unknown>,
      betaHeader: new Headers(init?.headers).get("anthropic-beta") ?? "",
    });
    return Promise.resolve(endTurnEventStream());
  };
  // Preserve Bun's fetch extensions (preconnect, certificate) expected by `typeof fetch`.
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fakeFetch, fetch) as typeof fetch
  );
  return { calls, restore: () => spy.mockRestore() };
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

describe("a Fast sub-agent on the real stack", () => {
  // Fast mode is offered only on the first-party API: a host base URL (a gateway) would route
  // the child elsewhere, so the test runs with none.
  let savedBaseUrl: string | undefined;
  beforeEach(() => {
    savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BASE_URL;
  });
  afterEach(() => {
    if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
  });

  test("sends Anthropic speed fast for claude-opus-5-5 on the direct API", async () => {
    const env = await createTestEnvironment();
    const repoPath = await createTempGitRepo();
    let restoreFetch: (() => void) | undefined;
    try {
      await setupProviders(env, { anthropic: { apiKey: "mock-model-key" } });
      const parent = await createWorkspace(env, repoPath, generateBranchName("fast-child"));
      if (!parent.success) throw new Error(parent.error);
      await env.services.initStateManager.waitForInit(parent.metadata.id);
      const capture = captureAnthropicMessages();
      restoreFetch = capture.restore;
      const calls = capture.calls;

      const created = await env.services.taskService.create({
        parentWorkspaceId: parent.metadata.id,
        kind: "agent",
        agentId: "explore",
        prompt: "List every TODO in the repository",
        title: "Fast child",
        modelString: FAST_MODEL,
        serviceTier: "priority",
      });
      if (!created.success) throw new Error(created.error);

      const childCall = () => calls.find((call) => call.body.model === "claude-opus-5-5");
      expect(await waitFor(() => childCall() != null, 30_000)).toBe(true);
      expect(childCall()?.body).toMatchObject({ speed: "fast" });
      expect(childCall()?.betaHeader).toContain("fast-mode-2026-02-01");

      await env.services.taskService.terminateAllDescendantAgentTasks(parent.metadata.id);
    } finally {
      restoreFetch?.();
      await cleanupTestEnvironment(env);
      await cleanupTempGitRepo(repoPath);
    }
  }, 120_000);
});
