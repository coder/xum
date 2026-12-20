import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import { createMuxMessage } from "@/common/types/message";
import assert from "node:assert/strict";
import { WorkspaceCliHost } from "@/node/orpc/workspaceCliHost";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import { ServerLockfile } from "@/node/services/serverLockfile";
import { WorkspaceBindings } from "@/node/services/workspaceBindings";
import { randomUUID } from "node:crypto";
import { test, expect, spyOn } from "bun:test";
import { connectWorkspaceCli, type WorkspaceConnection } from "@/cli/workspaceClient";
import type { CliReceipt } from "@/common/orpc/schemas/workspaceCli";
import { createConfigStores } from "@/node/config";
import { ServiceContainer } from "@/node/services/serviceContainer";
import {
  createTestProject,
  saveLocalParentWorkspace,
} from "@/node/services/taskService.testHarness";
import { DisposableTempDir } from "@/node/services/tempDir";

async function withServer(
  exercise: (fixture: {
    person: WorkspaceConnection;
    agent: WorkspaceConnection;
    services: ServiceContainer;
    parentId: string;
    projectPath: string;
  }) => Promise<void>,
  options?: { noAuth?: boolean; git?: boolean }
) {
  using home = new DisposableTempDir("workspace-cli");
  const stores = createConfigStores(home.path);
  const { parentId, projectPath } = await saveLocalParentWorkspace(stores.config, home.path);
  if (options?.git) await createTestProject(home.path);
  const previous = process.env.XUM_MOCK_AI;
  process.env.XUM_MOCK_AI = "1";
  const services = new ServiceContainer(stores);
  try {
    await services.initializeCore();
    await services.serverService.startServer({
      xumHome: home.path,
      context: services.toORPCContext(),
      authToken: options?.noAuth ? "" : randomUUID(),
    });
    const person = await connectWorkspaceCli({ XUM_ROOT: home.path });
    const agent = await connectWorkspaceCli(await services.workspaceCli.bindings.envFor(parentId));
    if (!person || !agent) throw new Error("Server discovery failed");
    await exercise({ person, agent, services, parentId, projectPath });
  } finally {
    await services.serverService.stopServer();
    await services.dispose();
    if (previous == null) delete process.env.XUM_MOCK_AI;
    else process.env.XUM_MOCK_AI = previous;
  }
}

test("one workspace launches five children while a user watches, reconnects and follows up", async () => {
  await withServer(async ({ person, agent, parentId }) => {
    expect(agent.parentId).toBe(parentId);
    const input = Array.from({ length: 5 }, (_, i) => ({
      requestId: randomUUID(),
      message: `[mock:list-languages] Check ${i}`,
      parentId,
      title: `Check ${i}`,
      detach: true,
    }));
    const children = await Promise.all(input.map((request) => agent.client.run(request)));
    const ids = new Set(children.map((item) => item.workspaceId));
    expect(ids.size).toBe(5);
    const rows = await person.client.list({});
    expect(
      rows.filter((row) => row.parentId === parentId && ids.has(row.workspaceId))
    ).toHaveLength(5);
    expect((await agent.client.run(input[0])).workspaceId).toBe(children[0].workspaceId);
    const wait = async ({ requestId }: CliReceipt) => {
      const stream = await person.client.follow(
        { requestId },
        { signal: AbortSignal.timeout(35000) }
      );
      for await (const event of stream) {
        if (event.state === "completed") return event.answer;
        if ("error" in event) throw new Error(event.error);
      }
      throw new Error("No terminal outcome");
    };
    const answers = await Promise.all(children.map(wait));
    expect(answers.every((answer) => answer.length > 0)).toBe(true);
    const target = children[0].workspaceId;
    const followup = await agent.client.send({
      workspaceId: target,
      requestId: randomUUID(),
      message: "[mock:list-languages] Check once more",
    });
    expect((await wait(followup)).length).toBeGreaterThan(0);
    const logs = await person.client.logs(
      { workspaceId: target },
      { signal: AbortSignal.timeout(10000) }
    );
    const history = await Array.fromAsync(logs);
    expect(history.filter((row) => row.role === "assistant").length).toBeGreaterThanOrEqual(2);
    const parent = await person.client.logs(
      { workspaceId: parentId },
      { signal: AbortSignal.timeout(10000) }
    );
    expect(await Array.fromAsync(parent)).toHaveLength(0);
  });
}, 90000);

test("another owner cannot publish discovery, and a claimed root cannot fall back to private work", async () => {
  using home = new DisposableTempDir("workspace-cli-owner");
  const stores = createConfigStores(home.path);
  await saveLocalParentWorkspace(stores.config, home.path);
  const owner = new WorkspaceBindings(stores.config);
  const services = new ServiceContainer(stores);
  const published = spyOn(ServerLockfile.prototype, "acquire");
  try {
    await owner.setEndpoint("http://127.0.0.1:1234");
    await assert.rejects(
      services.serverService.startServer({
        xumHome: home.path,
        context: services.toORPCContext(),
        authToken: "",
      })
    );
    expect(published.mock.calls.length).toBe(0);
    await assert.rejects(connectWorkspaceCli({ XUM_ROOT: home.path }));
  } finally {
    published.mockRestore();
    await owner.stop();
    await services.dispose();
  }
}, 15000);

test("a no-auth server accepts local top-level runs and rejects unknown agents before creation", async () => {
  await withServer(
    async ({ person, projectPath, services }) => {
      const request = {
        requestId: randomUUID(),
        dir: projectPath,
        runtime: "local" as const,
        message: "[mock:list-languages] First turn",
        thinking: "MED",
        agentId: "exec",
        model: "sonnet",
      };
      await assert.rejects(
        person.client.run({ ...request, requestId: randomUUID(), agentId: "not-installed" })
      );
      await assert.rejects(
        person.client.run({ ...request, requestId: randomUUID(), model: "not-a-model" }),
        { code: "BAD_REQUEST" }
      );
      expect(await person.client.list({})).toHaveLength(1);
      const launched = await person.client.run(request);
      const stream = await person.client.follow(
        { requestId: request.requestId },
        { signal: AbortSignal.timeout(15000) }
      );
      const receipt = (await Array.fromAsync(stream)).at(-1);
      expect(receipt?.state).toBe("completed");
      const rows = await person.client.list({});
      expect(rows).toHaveLength(2);
      expect(
        rows.find((row) => row.workspaceId === launched.workspaceId)?.parentId
      ).toBeUndefined();
      const worktree = await person.client.run({
        ...request,
        requestId: randomUUID(),
        runtime: undefined,
      });
      const workspace = services.config.findRegisteredWorkspace(
        worktree.workspaceId,
        services.config.loadConfigOrDefault()
      )?.workspace;
      expect(workspace?.runtimeConfig?.type).toBe("worktree");
      const results = await person.client.follow(
        { requestId: worktree.requestId },
        { signal: AbortSignal.timeout(15000) }
      );
      expect((await Array.fromAsync(results)).at(-1)?.state).toBe("completed");
      await assert.rejects(person.client.status({ requestId: randomUUID() }), {
        code: "NOT_FOUND",
      });
    },
    { noAuth: true, git: true }
  );
}, 45000);

test("a top-level run keeps its agent and model for the next send", async () => {
  await withServer(async ({ person, projectPath, services }) => {
    const wait = async ({ requestId }: CliReceipt) => {
      const events = await person.client.follow(
        { requestId },
        { signal: AbortSignal.timeout(15000) }
      );
      expect((await Array.fromAsync(events)).at(-1)?.state).toBe("completed");
    };
    const run = await person.client.run({
      requestId: randomUUID(),
      dir: projectPath,
      runtime: "local",
      agentId: "plan",
      model: "sonnet",
      thinking: "medium",
      message: "[mock:list-languages] First turn",
    });
    await wait(run);
    const { workspaceId } = run;
    const workspace = services.config.findRegisteredWorkspace(
      workspaceId,
      services.config.loadConfigOrDefault()
    )?.workspace;
    const settings = { model: normalizeModelInput("sonnet").model, thinkingLevel: "medium" };
    expect(workspace).toMatchObject({ agentId: "plan", aiSettingsByAgent: { plan: settings } });
    await wait(
      await person.client.send({
        workspaceId,
        requestId: randomUUID(),
        message: "[mock:list-languages] Follow up",
      })
    );
    const history = await services.toORPCContext().historyService.getLastMessages(workspaceId, 10);
    assert(history.success);
    const turns = history.data.filter((row) => row.role === "user");
    expect(turns).toHaveLength(2);
    expect(turns[1].metadata?.retrySendOptions).toMatchObject({
      agentId: "plan",
      ...settings,
      skipAiSettingsPersistence: true,
    });
  });
}, 45000);

test("a restarted host returns unknown for unproven work and gone for a removed workspace", async () => {
  using home = new DisposableTempDir("workspace-cli-recovery");
  const stores = createConfigStores(home.path);
  const { parentId: workspaceId } = await saveLocalParentWorkspace(stores.config, home.path);
  const services = new ServiceContainer(stores);
  const tools = new XumToolBridgeService({
    xumHome: home.path,
    cliLaunch: { execPath: process.execPath, entry: "index.js", electron: false },
  });
  const host = new WorkspaceCliHost(services.toORPCContext(), tools);
  const requestId = randomUUID();
  try {
    await host.receipts.submit(
      { kind: "send", input: { requestId, workspaceId, message: "work" } },
      { kind: "person" },
      () => Promise.resolve({ workspaceId, state: "running" })
    );
    await host.stop();
    const restarted = new WorkspaceCliHost(services.toORPCContext(), tools);
    try {
      expect(await restarted.receipts.status(requestId)).toMatchObject({ state: "unknown" });
      await stores.config.removeWorkspace(workspaceId);
      expect(await restarted.receipts.status(requestId)).toMatchObject({ state: "gone" });
    } finally {
      await restarted.stop();
    }
  } finally {
    await host.stop();
    await tools.stop();
    await services.dispose();
  }
});

for (const cause of ["background", "disconnect", "revoke"]) {
  test(`a quiet CLI wait releases its scheduler slot on ${cause} without stopping the work`, async () => {
    using home = new DisposableTempDir("workspace-cli-wait");
    const stores = createConfigStores(home.path);
    const { parentId } = await saveLocalParentWorkspace(stores.config, home.path);
    const services = new ServiceContainer(stores);
    const tools = new XumToolBridgeService({
      xumHome: home.path,
      cliLaunch: { execPath: process.execPath, entry: "index.js", electron: false },
    });
    const host = new WorkspaceCliHost(services.toORPCContext(), tools);
    const controller = new AbortController();
    const released = Promise.withResolvers<void>();
    const start = services.taskService.startForegroundAwait.bind(services.taskService);
    const monitor = spyOn(services.taskService, "startForegroundAwait").mockImplementation((id) => {
      const release = start(id);
      return () => {
        release();
        released.resolve();
      };
    });
    try {
      const turn = tools.forTurn({
        workspaceId: parentId,
        messageId: randomUUID(),
        agentId: "exec",
      });
      turn.publishTools({});
      const grant = await turn.bash.openCall("bash");
      if (!grant) throw new Error("No CLI grant");
      const agent = await connectWorkspaceCli(grant.env);
      if (!agent) throw new Error("No workspace connection");
      const requestId = randomUUID();
      const workspaceId = parentId;
      await host.receipts.submit(
        { kind: "send", input: { requestId, workspaceId, message: "next" } },
        { kind: "person" },
        () => Promise.resolve({ workspaceId, state: "queued" })
      );
      const stream = await agent.client.follow(
        { requestId, traceId: agent.traceId },
        { signal: controller.signal }
      );
      expect(await stream.next()).toMatchObject({ done: false, value: { state: "queued" } });
      expect(services.taskService.isForegroundAwaiting(parentId)).toBe(true);
      if (cause === "background") grant.bindProcess("background");
      else if (cause === "disconnect") controller.abort();
      else await stores.config.removeWorkspace(parentId);
      await released.promise;
      expect(services.taskService.isForegroundAwaiting(parentId)).toBe(false);
      expect((await host.receipts.status(requestId)).state).toBe("queued");
      if (cause === "background") {
        await host.receipts.finish({ requestId, workspaceId, state: "completed", answer: "ok" });
        expect(await stream.next()).toMatchObject({ done: false, value: { state: "completed" } });
      }
    } finally {
      controller.abort();
      monitor.mockRestore();
      await host.stop();
      await tools.stop();
      await services.dispose();
    }
  }, 7000);
}

test("a running child's report cannot discard queued CLI guidance", async () => {
  await withServer(async ({ person, agent, parentId }) => {
    const run = await agent.client.run({
      requestId: randomUUID(),
      parentId,
      detach: true,
      message: "[mock:long-stream] first request",
    });
    const workspaceId = run.workspaceId;
    await assert.rejects(person.client.remove({ workspaceId, confirmed: true }), {
      code: "BAD_REQUEST",
    });
    const peer = await agent.client.send({
      workspaceId,
      requestId: randomUUID(),
      message: "agent guidance",
    });
    const send = await person.client.send({
      workspaceId,
      requestId: randomUUID(),
      message: "[mock:list-languages] additional guidance",
    });
    expect(send.state).toBe("queued");
    const stream = await person.client.follow(
      { requestId: send.requestId },
      { signal: AbortSignal.timeout(35000) }
    );
    const terminal = (await Array.fromAsync(stream)).at(-1);
    expect(terminal?.state).toBe("completed");
    const history = await Array.fromAsync(await agent.client.logs({ workspaceId }));
    expect(
      history.some((row) => row.role === "user" && row.text.includes("additional guidance"))
    ).toBe(true);
    for (const requestId of [run.requestId, peer.requestId]) {
      expect(await person.client.status({ requestId })).toMatchObject({
        state: "completed",
        workspaceId,
      });
    }
    expect(history.filter((row) => row.text === "agent guidance")).toMatchObject([
      { role: "workspace", fromWorkspaceId: parentId, text: "agent guidance" },
    ]);
  });
}, 45000);

test("logs follows a placeholder to its final answer once and ends when its target disappears", async () => {
  await withServer(async ({ person, services, parentId: workspaceId }) => {
    const user = createMuxMessage("user", "user", "question");
    const placeholder = createMuxMessage("assistant", "assistant", "", {}, []);
    for (const message of [user, placeholder]) {
      expect(
        (await services.toORPCContext().historyService.appendToHistory(workspaceId, message))
          .success
      ).toBe(true);
    }
    const signal = AbortSignal.timeout(5000);
    const stream = await person.client.logs({ workspaceId, follow: true }, { signal });
    expect(await stream.next()).toMatchObject({ value: { role: "user", text: "question" } });
    for (const [messageId, sequence] of [
      ["assistant", 1],
      ["next", 2],
    ] as const) {
      services.workspaceService.emitChatEvent(workspaceId, {
        type: "stream-start",
        workspaceId,
        messageId,
        model: "test",
        historySequence: sequence,
        startTime: Date.now(),
      });
      services.workspaceService.emitChatEvent(workspaceId, {
        type: "stream-end",
        workspaceId,
        messageId,
        metadata: { model: "test", historySequence: sequence === 1 ? 1 : undefined },
        parts: [{ type: "text", text: messageId }],
      });
    }
    services.workspaceService.emitChatEvent(workspaceId, {
      ...createMuxMessage("later", "user", "next question", { historySequence: 3 }),
      type: "message",
    });
    for (const text of ["assistant", "next", "next question"])
      expect(await stream.next()).toMatchObject({ value: { text } });
    await services.config.removeWorkspace(workspaceId);
    expect((await stream.next()).done).toBe(true);
    expect(signal.aborted).toBe(false);
  });
}, 10000);
