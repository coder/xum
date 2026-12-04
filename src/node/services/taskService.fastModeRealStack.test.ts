import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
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
// The reply is a recorded real exchange (tests/fixtures/anthropic/opus-5-5-fast-mode.json):
// Anthropic accepted this request shape from a Fast explore child and reported `speed: "fast"`
// in its usage. Re-record it when the request shape changes.

const FAST_MODEL = "anthropic:claude-opus-5-5";

interface FastModeFixture {
  request: { model: string; speed: string; anthropicBeta: string };
  response: { status: number; contentType: string; body: string };
}

const fixture = JSON.parse(
  await readFile(
    path.join(import.meta.dir, "../../../tests/fixtures/anthropic/opus-5-5-fast-mode.json"),
    "utf-8"
  )
) as FastModeFixture;

interface CapturedMessagesCall {
  body: Record<string, unknown>;
  betaHeader: string;
}

function recordedFastReply(): Response {
  return new Response(fixture.response.body, {
    status: fixture.response.status,
    headers: { "content-type": fixture.response.contentType },
  });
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
    return Promise.resolve(recordedFastReply());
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
      // The request carries the fields of the recorded exchange that Anthropic accepted.
      expect(childCall()?.body).toMatchObject({
        model: fixture.request.model,
        speed: fixture.request.speed,
      });
      expect(childCall()?.betaHeader).toContain("fast-mode-2026-02-01");

      await env.services.taskService.terminateAllDescendantAgentTasks(parent.metadata.id);
    } finally {
      restoreFetch?.();
      await cleanupTestEnvironment(env);
      await cleanupTempGitRepo(repoPath);
    }
  }, 120_000);
});
