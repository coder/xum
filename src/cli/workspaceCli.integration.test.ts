import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import { createMuxMessage } from "@/common/types/message";
import { BACKGROUND_WORK_WAKE_OPENINGS } from "@/common/utils/machineTurnPrompts";
import { Ok } from "@/common/types/result";
import assert from "node:assert/strict";
import { WorkspaceCliHost } from "@/node/orpc/workspaceCliHost";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import { ServerLockfile } from "@/node/services/serverLockfile";
import { WorkspaceBindings } from "@/node/services/workspaceBindings";
import { randomUUID } from "node:crypto";
import { test, expect, spyOn } from "bun:test";
import { connectWorkspaceCli, type WorkspaceConnection } from "@/cli/workspaceClient";
import type { CliReceipt } from "@/common/orpc/schemas/workspaceCli";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import { listCheckoutBorrowers } from "@/node/config/sharedTaskCheckouts";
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

test("one workspace launches five workspaces while a user watches, reconnects and follows up", async () => {
  await withServer(async ({ person, agent, parentId }) => {
    expect(agent.parentId).toBe(parentId);
    const input = Array.from({ length: 5 }, (_, i) => ({
      requestId: randomUUID(),
      message: `[mock:list-languages] Check ${i}`,
      parentId,
      title: `Check ${i}`,
      detach: true,
    }));
    const runs = await Promise.all(input.map((request) => agent.client.run(request)));
    const ids = new Set(runs.map((item) => item.workspaceId));
    expect(ids.size).toBe(5);
    const rows = await person.client.list({});
    expect(
      rows.filter((row) => row.parentId === parentId && ids.has(row.workspaceId))
    ).toHaveLength(5);
    expect((await agent.client.run(input[0])).workspaceId).toBe(runs[0].workspaceId);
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
    const answers = await Promise.all(runs.map(wait));
    expect(answers.every((answer) => answer.length > 0)).toBe(true);
    const target = runs[0].workspaceId;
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

async function readAnswer(
  { client, traceId }: WorkspaceConnection,
  requestId: string
): Promise<CliReceipt | undefined> {
  const receipts = await client.follow(
    { requestId, traceId },
    { signal: AbortSignal.timeout(20000) }
  );
  return (await Array.fromAsync(receipts)).at(-1);
}

test("a detached run wakes the agent that started it once, unless that agent waited for it", async () => {
  await withServer(async ({ person, agent, services, parentId }) => {
    const isWake = (row: { text: string }) =>
      row.text.startsWith(BACKGROUND_WORK_WAKE_OPENINGS.cliRunsTerminal);
    const readSource = (follow: boolean) =>
      person.client.logs({ workspaceId: parentId, follow }, { signal: AbortSignal.timeout(20000) });
    const start = async (options: { notify: boolean }) => {
      const requestId = randomUUID();
      const message = "[mock:list-languages] Check";
      const receipt = await agent.client.run({
        requestId,
        message,
        parentId,
        detach: true,
        ...options,
      });
      expect(await agent.client.runRequest({ workspaceId: receipt.workspaceId })).toEqual({
        requestId,
      });
      return receipt;
    };

    // The waiter has a trace, as a command of the agent's bash does; an observer has none.
    const waited = await start({ notify: true });
    expect(await readAnswer({ ...agent, traceId: "bash" }, waited.requestId)).toMatchObject({
      state: "completed",
    });
    const silent = await start({ notify: false });
    await readAnswer(person, silent.requestId);

    const owed = await start({ notify: true });
    await readAnswer(person, owed.requestId);
    for await (const row of await readSource(true)) if (isWake(row)) break;
    await services.workspaceService.waitForIdleAndNoQueuedMessages(parentId);
    const wakes = (await Array.fromAsync(await readSource(false))).filter(isWake);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain(`${owed.workspaceId} (completed)`);
    // Level-triggered: the answer stays readable after the run and the wake.
    expect(await readAnswer(agent, owed.requestId)).toMatchObject({ state: "completed" });
  });
}, 90000);

test("a sub-agent cannot leave a run behind that its report would not wait for", async () => {
  await withServer(async ({ agent, person, services, parentId }) => {
    const run = { requestId: randomUUID(), message: "[mock:list-languages] Check", parentId };
    await services.config.editConfig((config) => {
      const entry = findWorkspaceEntry(config, parentId);
      assert(entry);
      entry.workspace.parentWorkspaceId = "creator";
      return config;
    });
    await assert.rejects(agent.client.run({ ...run, detach: true, notify: true }), /--wait/);
    expect(await person.client.list({})).toHaveLength(1);
  });
}, 30000);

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

async function waitForRun(person: WorkspaceConnection, { requestId }: CliReceipt) {
  const events = await person.client.follow({ requestId }, { signal: AbortSignal.timeout(15000) });
  const last = (await Array.fromAsync(events)).at(-1);
  expect(last).toMatchObject({ state: "completed" });
}

test("only the launching agent's run assigns work, even if send repeats the same brief", async () => {
  await withServer(async ({ agent, person, parentId, services }) => {
    const message = '[mock:list-languages] {"assignment":"check the project"}';
    const run = await agent.client.run({ parentId, requestId: randomUUID(), message });
    await waitForRun(person, run);
    const { workspaceId } = run;
    await waitForRun(
      person,
      await agent.client.send({ workspaceId, requestId: randomUUID(), message })
    );

    const history = await services.toORPCContext().historyService.getLastMessages(workspaceId, 10);
    assert(history.success);
    const payloads = history.data.filter((row) => getAuthenticAgentPeerPayload(row) != null);
    const triggers = history.data.filter((row) => row.role === "user");
    expect(payloads).toHaveLength(2);
    expect(triggers).toHaveLength(2);
    const notices = payloads.map((payload, index) => {
      const peer = getAuthenticAgentPeerPayload(payload);
      assert(peer);
      expect(peer.envelope).toMatchObject({ from: parentId, message });
      const meta = payload.metadata?.muxMetadata;
      assert(meta?.type === "agent-peer-message");
      expect(meta.workspaceAssignment).toBe(index === 0 ? true : undefined);
      const trigger = triggers[index];
      expect(trigger.metadata).toMatchObject({
        synthetic: true,
        muxMetadata: { payloadMessageId: payload.id },
      });
      const text = trigger.parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      expect(text).toContain(payload.id);
      expect(text).not.toContain("check the project");
      if (peer.envelope.fromTitle) expect(text).not.toContain(peer.envelope.fromTitle);
      return text.replace(payload.id, "ID");
    });
    // The launch must not get the ordinary peer notification that led agents to decline it.
    expect(notices[0]).not.toBe(notices[1]);
  });
}, 45000);

test("a source is provenance, not a task or a sender, even past the flat depth limit", async () => {
  await withServer(async ({ person, agent, parentId, services }) => {
    const { config } = services;
    await config.editConfig((cfg) => ({
      ...cfg,
      taskSettings: { maxParallelAgentTasks: 1, maxTaskNestingDepth: 1 },
    }));
    const source = await agent.client.run({
      requestId: randomUUID(),
      parentId,
      message: "[mock:list-languages] Source",
    });
    await waitForRun(person, source);
    const input = {
      requestId: randomUUID(),
      parentId: source.workspaceId,
      agentId: "explore",
      model: "sonnet",
      thinking: "medium",
      message: "[mock:list-languages] Check the project",
    };
    const run = await agent.client.run(input);
    await waitForRun(person, run);
    const { workspaceId } = run;
    const row = config.findRegisteredWorkspace(
      workspaceId,
      config.loadConfigOrDefault()
    )?.workspace;
    assert(row);
    expect(row).toMatchObject({
      creatorWorkspaceId: source.workspaceId,
      agentId: "explore",
      aiSettingsByAgent: {
        explore: { model: normalizeModelInput("sonnet").model, thinkingLevel: "medium" },
      },
    });
    expect(row.parentWorkspaceId).toBeUndefined();
    expect(row.taskStatus).toBeUndefined();
    expect(row.taskCli).toBeUndefined();
    expect(services.taskService.listArchiveCascadeDescendants(source.workspaceId)).toEqual([]);
    expect(row.delegatedCreation).toBeUndefined();
    expect(row.unrelatedWorkspaceConsent).toBeUndefined();
    const peer = await connectWorkspaceCli(
      await services.workspaceCli.bindings.envFor(workspaceId)
    );
    assert(peer);
    const send = {
      workspaceId: parentId,
      requestId: randomUUID(),
      message: "[mock:list-languages] Reply",
    };
    await waitForRun(person, await peer.client.send(send));
    expect((await peer.client.send(send)).state).toBe("completed");
    const messages = async (id: string) =>
      (await Array.fromAsync(await person.client.logs({ workspaceId: id }))).filter(
        (item) => item.role === "workspace"
      );
    expect(await messages(workspaceId)).toMatchObject([
      { fromWorkspaceId: parentId, text: input.message },
    ]);
    expect(await messages(parentId)).toMatchObject([
      { fromWorkspaceId: workspaceId, text: send.message },
    ]);
    // A source can be archived without taking the workspace (or its CLI access) with it.
    await peer.client.archive({ workspaceId: source.workspaceId });
    const remaining = await peer.client.list({});
    expect(remaining.find((item) => item.workspaceId === workspaceId)?.parentId).toBe(
      source.workspaceId
    );
    expect(remaining.some((item) => item.workspaceId === source.workspaceId)).toBe(false);
    const all = await peer.client.list({ scope: "all" });
    expect(all.map((item) => item.workspaceId).sort()).toEqual(
      [parentId, source.workspaceId, workspaceId].sort()
    );
    expect(all.find((item) => item.workspaceId === source.workspaceId)?.status).toBe("archived");
  });
}, 60000);

test("archive hides a workspace and revokes its binding; unarchive restores the chat, not the binding", async () => {
  await withServer(async ({ person, agent, parentId: workspaceId, services }) => {
    const target = { workspaceId };
    const user = createMuxMessage("user", "user", "saved question");
    const history = services.toORPCContext().historyService;
    assert((await history.appendToHistory(workspaceId, user)).success);
    await person.client.archive(target);
    expect(await person.client.list({})).toEqual([]);
    expect(await person.client.list({ activeOnly: true })).toEqual([]);
    const archived = await person.client.list({ scope: "archived" });
    expect(archived).toMatchObject([{ workspaceId, status: "archived" }]);
    expect(await person.client.list({ scope: "all" })).toEqual(archived);
    await assert.rejects(agent.client.list({}));
    await assert.rejects(person.client.remove({ ...target, confirmed: true }), {
      code: "NOT_FOUND",
    });

    await person.client.unarchive(target);
    expect(await person.client.list({ scope: "archived" })).toEqual([]);
    expect(await person.client.list({})).toMatchObject([{ workspaceId, status: "idle" }]);
    expect(await Array.fromAsync(await person.client.logs(target))).toMatchObject([
      { role: "user", text: "saved question" },
    ]);
    await assert.rejects(agent.client.list({}));
  });
}, 15000);

test("only a person can restore or archive a dedicated Coder workspace from the CLI", async () => {
  await withServer(async ({ agent, person, services, projectPath }) => {
    const workspaceId = "remote";
    const workspaceName = "dedicated";
    await services.config.addWorkspace(projectPath, {
      id: workspaceId,
      name: workspaceId,
      projectPath,
      projectName: "repo",
      namedWorkspacePath: "/home/coder/src/remote",
      runtimeConfig: {
        type: "ssh",
        host: "coder.invalid",
        srcBaseDir: "/home/coder/src",
        coder: { workspaceName, existingWorkspace: false },
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const status = spyOn(services.coderService, "getWorkspaceStatus").mockResolvedValue({
      kind: "ok",
      status: "stopped",
    });
    const start = spyOn(services.coderService, "startWorkspace").mockResolvedValue(Ok(undefined));
    const stop = spyOn(services.coderService, "stopWorkspace").mockResolvedValue(Ok(undefined));
    try {
      await assert.rejects(agent.client.unarchive({ workspaceId }), { code: "FORBIDDEN" });
      expect(await person.client.list({ scope: "archived" })).toMatchObject([{ workspaceId }]);
      expect(status).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();

      await person.client.unarchive({ workspaceId });
      expect(start.mock.calls.map(([name]) => name)).toEqual([workspaceName]);
      await assert.rejects(agent.client.archive({ workspaceId }), { code: "FORBIDDEN" });
      expect(stop).not.toHaveBeenCalled();
      expect(await person.client.list({ scope: "archived" })).toEqual([]);
    } finally {
      status.mockRestore();
      start.mockRestore();
      stop.mockRestore();
    }
  });
}, 15000);

test("CLI archive never approves losing an untracked file or deleting a checkout", async () => {
  await withServer(
    async ({ agent, person, parentId, services }) => {
      const run = await agent.client.run({
        requestId: randomUUID(),
        parentId,
        isolation: "fork",
        message: "[mock:list-languages] Fork",
      });
      await waitForRun(person, run);
      const { workspaceId } = run;
      const checkout = services.config.findWorkspace(workspaceId);
      assert(checkout);
      const file = Bun.file(`${checkout.workspacePath}/untracked.txt`);
      await Bun.write(file, "keep me");
      for (const worktreeArchiveBehavior of ["delete", "snapshot"] as const) {
        await services.config.editConfig((cfg) => ({ ...cfg, worktreeArchiveBehavior }));
        await assert.rejects(agent.client.archive({ workspaceId }), { code: "BAD_REQUEST" });
        expect(await file.text()).toBe("keep me");
        expect(await person.client.list({ scope: "archived" })).toEqual([]);
      }
      await services.config.editConfig((cfg) => ({ ...cfg, worktreeArchiveBehavior: "keep" }));
      await agent.client.archive({ workspaceId });
      expect(await agent.client.list({ scope: "archived" })).toMatchObject([{ workspaceId }]);
      expect(await file.text()).toBe("keep me");
      await agent.client.unarchive({ workspaceId });
      expect(await agent.client.list({ scope: "archived" })).toEqual([]);
    },
    { git: true }
  );
}, 45000);

test("Stop cancels an accepted run waiting for capacity without dispatching it", async () => {
  await withServer(async ({ person, agent, parentId, services }) => {
    await services.config.editConfig((cfg) => ({
      ...cfg,
      taskSettings: { maxParallelAgentTasks: 1, maxTaskNestingDepth: 1 },
    }));
    const release = await services.taskService.cliSlots.acquireCliSlot(
      parentId,
      new AbortController().signal
    );
    assert(release);
    const run = await agent.client.run({
      requestId: randomUUID(),
      parentId,
      message: "[mock:list-languages] Queued",
      detach: true,
    });
    try {
      expect(run.state).toBe("queued");
      const { workspaceId, requestId } = run;
      expect(
        (await person.client.list({ activeOnly: true })).find(
          (row) => row.workspaceId === workspaceId
        )?.status
      ).toBe("queued");
      await assert.rejects(person.client.archive({ workspaceId }), { code: "BAD_REQUEST" });
      await person.client.stop({ workspaceId });
      const events = await person.client.follow(
        { requestId },
        { signal: AbortSignal.timeout(10000) }
      );
      expect((await Array.fromAsync(events)).at(-1)?.state).toBe("stopped");
      expect(services.taskService.cliSlots.isCliQueued(workspaceId)).toBe(false);
    } finally {
      release();
    }
    await waitForRun(
      person,
      await person.client.send({
        workspaceId: run.workspaceId,
        requestId: randomUUID(),
        message: "[mock:list-languages] Resume",
      })
    );
    expect(
      (await Array.fromAsync(await person.client.logs({ workspaceId: run.workspaceId }))).filter(
        (row) => row.role === "assistant"
      )
    ).toHaveLength(1);
  });
}, 35000);

test("a run from scratch gets an independent scratch directory without a task", async () => {
  await withServer(async ({ person, services }) => {
    const source = await services.workspaceService.createScratch();
    assert(source.success);
    const parentId = source.data.metadata.id;
    const run = await person.client.run({
      parentId,
      requestId: randomUUID(),
      message: "[mock:list-languages] Scratch",
    });
    await waitForRun(person, run);
    const target = await services.aiService.getWorkspaceMetadata(run.workspaceId);
    assert(target.success);
    expect(target.data.kind).toBe("scratch");
    expect(target.data.sourceWorkspaceId).toBe(parentId);
    expect(target.data.creatorWorkspaceId).toBeUndefined();
    expect(target.data.parentWorkspaceId).toBeUndefined();
    expect(services.config.findWorkspace(run.workspaceId)?.workspacePath).not.toBe(
      services.config.findWorkspace(parentId)?.workspacePath
    );
  });
}, 25000);

test("a shared workspace can be removed without removing its source checkout", async () => {
  await withServer(
    async ({ person, agent, parentId, services }) => {
      const source = await agent.client.run({
        requestId: randomUUID(),
        parentId,
        isolation: "fork",
        message: "[mock:list-languages] Fork",
      });
      await waitForRun(person, source);
      const run = await agent.client.run({
        requestId: randomUUID(),
        parentId: source.workspaceId,
        isolation: "none",
        message: "[mock:list-languages] Share",
      });
      await waitForRun(person, run);
      const owner = services.config.findWorkspace(source.workspaceId);
      assert(owner);
      expect(owner.workspacePath).not.toBe(services.config.findWorkspace(parentId)?.workspacePath);
      expect(services.config.findWorkspace(run.workspaceId)?.workspacePath).toBe(
        owner.workspacePath
      );
      expect(services.taskService.listArchiveCascadeDescendants(source.workspaceId)).toEqual([]);
      const { projects } = services.config.loadConfigOrDefault();
      expect(listCheckoutBorrowers(projects, source.workspaceId).map((row) => row.id)).toEqual([
        run.workspaceId,
      ]);
      await person.client.remove({ workspaceId: run.workspaceId, confirmed: true });
      expect(await Bun.file(`${owner.workspacePath}/.git`).exists()).toBe(true);
      await waitForRun(
        person,
        await person.client.send({
          workspaceId: source.workspaceId,
          requestId: randomUUID(),
          message: "[mock:list-languages] Continue",
        })
      );
    },
    { git: true }
  );
}, 60000);

test("a top-level run keeps its settings for user and unrelated workspace sends without flat consent", async () => {
  await withServer(async ({ person, agent, parentId, projectPath, services }) => {
    const run = await person.client.run({
      requestId: randomUUID(),
      dir: projectPath,
      runtime: "local",
      agentId: "plan",
      model: "sonnet",
      thinking: "medium",
      message: "[mock:list-languages] First turn",
    });
    await waitForRun(person, run);
    const { workspaceId } = run;
    const workspace = services.config.findRegisteredWorkspace(
      workspaceId,
      services.config.loadConfigOrDefault()
    )?.workspace;
    const settings = { model: normalizeModelInput("sonnet").model, thinkingLevel: "medium" };
    expect(workspace).toMatchObject({ agentId: "plan", aiSettingsByAgent: { plan: settings } });
    await waitForRun(
      person,
      await person.client.send({
        workspaceId,
        requestId: randomUUID(),
        message: "[mock:list-languages] Follow up",
      })
    );
    // This run has no creator or messaging tags and has never opted into flat-tool messaging.
    expect(workspace?.creatorWorkspaceId).toBeUndefined();
    expect(workspace?.unrelatedWorkspaceConsent).toBeUndefined();
    const message = "[mock:list-languages] From an unrelated workspace";
    await waitForRun(
      person,
      await agent.client.send({ workspaceId, requestId: randomUUID(), message })
    );
    const logs = await Array.fromAsync(await person.client.logs({ workspaceId }));
    expect(logs.filter((item) => item.role === "workspace")).toMatchObject([
      { fromWorkspaceId: parentId, text: message },
    ]);
    const history = await services.toORPCContext().historyService.getLastMessages(workspaceId, 10);
    assert(history.success);
    const turns = history.data.filter((row) => row.role === "user");
    expect(turns).toHaveLength(3);
    expect(turns[2].metadata?.synthetic).toBe(true);
    for (const turn of turns.slice(1)) {
      expect(turn.metadata?.retrySendOptions).toMatchObject({
        agentId: "plan",
        ...settings,
        skipAiSettingsPersistence: true,
      });
    }
  });
}, 45000);

test("a model slug sets a run's thinking and speed, and explicit choices win", async () => {
  await withServer(async ({ person, projectPath, services }) => {
    const slug = { model: "claude-opus-5-5-xhigh-fast" };
    for (const [choice, saved] of [
      [slug, { thinkingLevel: "xhigh", serviceTier: "priority" }],
      [
        { ...slug, thinking: "low", speed: "standard" as const },
        { thinkingLevel: "low", serviceTier: "default" },
      ],
    ] as const) {
      const run = await person.client.run({
        requestId: randomUUID(),
        dir: projectPath,
        runtime: "local",
        agentId: "exec",
        ...choice,
        message: "[mock:list-languages] First turn",
      });
      await waitForRun(person, run);
      const workspace = services.config.findRegisteredWorkspace(
        run.workspaceId,
        services.config.loadConfigOrDefault()
      )?.workspace;
      expect(workspace?.aiSettingsByAgent?.exec).toEqual({
        model: "anthropic:claude-opus-5-5",
        ...saved,
      });
    }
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

test("a server restart during a detached run still wakes its source workspace", async () => {
  using home = new DisposableTempDir("workspace-cli-restart");
  const stores = createConfigStores(home.path);
  const { parentId } = await saveLocalParentWorkspace(stores.config, home.path);
  const requestId = randomUUID();
  const crashed = new ServiceContainer(stores);
  try {
    await crashed.taskService.cliRunWakes.expect(parentId, requestId);
    await crashed.workspaceCli.receipts.submit(
      { kind: "run", input: { requestId, parentId, message: "work", detach: true } },
      { kind: "workspace", workspaceId: parentId, generation: "old" },
      () => Promise.resolve({ workspaceId: parentId, state: "running" })
    );
  } finally {
    await crashed.dispose();
  }
  const previous = process.env.XUM_MOCK_AI;
  process.env.XUM_MOCK_AI = "1";
  const restarted = new ServiceContainer(createConfigStores(home.path));
  const woken = Promise.withResolvers<string>();
  const session = restarted.workspaceService.getOrCreateSession(parentId);
  const unsubscribe = session.onChatEvent(({ message }) => {
    if (message.type !== "message" || message.role !== "user") return;
    woken.resolve(
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join()
    );
  });
  try {
    await restarted.initialize();
    expect(await woken.promise).toContain(`${parentId} (unknown)`);
  } finally {
    unsubscribe();
    await restarted.dispose();
    if (previous == null) delete process.env.XUM_MOCK_AI;
    else process.env.XUM_MOCK_AI = previous;
  }
}, 30000);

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

test("a busy workspace keeps queued CLI sends separate and refuses archive and removal", async () => {
  await withServer(async ({ person, agent, parentId }) => {
    const run = await agent.client.run({
      requestId: randomUUID(),
      parentId,
      detach: true,
      message: "[mock:long-stream] first request",
    });
    const workspaceId = run.workspaceId;
    await assert.rejects(agent.client.archive({ workspaceId }), { code: "BAD_REQUEST" });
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
