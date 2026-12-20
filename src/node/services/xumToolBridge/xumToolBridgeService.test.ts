import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { WorkspaceCliRouter } from "@/node/orpc/workspaceCli";
import { callTestTool, serveTestTools } from "./workspaceTool.testHarness";
import * as path from "node:path";
import { jsonSchema, tool, type Tool } from "ai";
import { z } from "zod";
import { DisposableTempDir } from "@/node/services/tempDir";
import { XUM_TOOL_CALL_ID_ENV } from "@/common/constants/xumToolBridge";
import {
  MAX_BASH_RESULT_MEDIA_BYTES,
  MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST,
} from "@/common/constants/imageAttachments";
import type { BridgeCallRecord, EndedBridgeCallRecord } from "@/common/types/stream";
import { MODEL_ONLY_TOOL_NOTIFICATIONS_FIELD } from "@/common/utils/tools/internalToolResultFields";
import { readBridgeCalls } from "./bridgeCallLog";
import { bridgedCallOf } from "./bridgedCall";
import type { XumCliLaunch } from "./shim";
import { BashCallResultTake } from "./workspaceTraces";
import {
  BridgeRefusal,
  XumToolBridgeService,
  type BashCallBridgeGrant,
  type BridgeOp,
  type TurnBridge,
} from "./xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
/** This checkout's own CLI router, run by bun from source. */
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};

const services: XumToolBridgeService[] = [];
const endpoints: Array<ReturnType<typeof serveTestTools>> = [];
const tempDirs: DisposableTempDir[] = [];

afterEach(async () => {
  for (const endpoint of endpoints.splice(0)) endpoint.close();
  await Promise.all(services.splice(0).map((service) => service.stop()));
  for (const dir of tempDirs.splice(0)) dir[Symbol.dispose]();
});

function createBridge(ops?: Record<string, BridgeOp>, sideLog?: { sessionsDir: string }) {
  const home = new DisposableTempDir("xum-tool-bridge");
  tempDirs.push(home);
  const bridge = new XumToolBridgeService({
    xumHome: home.path,
    cliLaunch: SOURCE_CLI,
    ops,
    sideLog,
  });
  services.push(bridge);
  const endpoint = serveTestTools(bridge, home.path);
  endpoints.push(endpoint);
  return { bridge, xumHome: home.path, endpoint };
}

async function openCall(
  bridge: XumToolBridgeService,
  workspaceId: string,
  toolCallId: string,
  turn: TurnBridge = bridge.forTurn({
    workspaceId,
    messageId: `msg-${toolCallId}`,
    agentId: "exec",
  })
): Promise<BashCallBridgeGrant> {
  const grant = await turn.bash.openCall(toolCallId);
  if (grant === null) throw new Error("expected a bridge grant");
  return grant;
}

describe("XumToolBridgeService", () => {
  test("whoami resolves the original provider call through its workspace trace", async () => {
    const { bridge } = createBridge();
    const grant = await openCall(bridge, "ws-a", "call-1");
    expect(Object.keys(grant.env)).not.toContain("XUM_TOOL_TOKEN");
    expect(Object.keys(grant.env)).not.toContain("XUM_TOOL_URL");
    expect(await callTestTool(grant, "whoami")).toEqual({
      ok: true,
      result: { workspaceId: "ws-a", toolCallId: "call-1", messageId: "msg-call-1" },
    });
  });

  test("a trace alone cannot authorize a person or another workspace", async () => {
    const { bridge, endpoint } = createBridge();
    const a = await openCall(bridge, "ws-a", "same");
    const b = await openCall(bridge, "ws-b", "same");
    const traceId = a.env[XUM_TOOL_CALL_ID_ENV];
    expect(
      await callTestTool({ ...b, env: { ...b.env, [XUM_TOOL_CALL_ID_ENV]: traceId } }, "whoami")
    ).toMatchObject({ ok: false, status: 403 });
    const client: RouterClient<{ workspaceCli: WorkspaceCliRouter }> = createORPCClient(
      new RPCLink({ url: "/orpc", origin: await endpoint.endpoint })
    );
    const whoami = async () => {
      const stream = await client.workspaceCli.tool({ traceId, op: "whoami", input: {} });
      return stream.next();
    };
    expect(await whoami().catch((error: unknown) => error)).toMatchObject({ code: "FORBIDDEN" });
  });

  test("an operation that throws answers with an Error's message, else a fixed message", async () => {
    const { bridge } = createBridge({
      list: () => Promise.reject(new Error("the disk is gone")),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      describe: () => Promise.reject({ secret: "kept on the host" }),
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    expect(await callTestTool(grant, "list")).toEqual({
      status: 500,
      ok: false,
      error: { message: "the disk is gone" },
    });
    const odd = await callTestTool(grant, "describe");
    expect(odd).toMatchObject({ ok: false, status: 500 });
    expect(JSON.stringify(odd)).not.toContain("kept on the host");
  });

  test("notices precede a refusal without changing the outcome", async () => {
    const { bridge } = createBridge({
      call: ({ notice }) => {
        notice("2nd in line");
        notice("1st in line");
        return Promise.reject(new BridgeRefusal(409, "the slot went elsewhere"));
      },
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    const notices: string[] = [];
    const answer = await callTestTool(grant, "call", {}, (text) => notices.push(text));
    expect(notices).toEqual(["2nd in line", "1st in line"]);
    expect(answer).toEqual({
      ok: false,
      status: 409,
      error: { message: "the slot went elsewhere" },
    });
  });

  test("only a live foreground call in this workspace may register a scheduler wait", async () => {
    const { bridge } = createBridge();
    const a = await openCall(bridge, "ws-a", "call-1");
    const b = await openCall(bridge, "ws-a", "call-1");
    const active = (grant: BashCallBridgeGrant) =>
      bridge.foregroundLifetime("ws-a", grant.env[XUM_TOOL_CALL_ID_ENV]) != null;
    const background = await bridge
      .forTurn({ workspaceId: "ws-a", messageId: "bg", agentId: "exec" })
      .bash.openCall("bg", true);
    if (!background) throw new Error("expected a background grant");
    // The process manager has not bound the new process yet.
    expect(active(background)).toBe(false);
    expect(active(a)).toBe(true);
    expect(bridge.foregroundLifetime("ws-b", a.env[XUM_TOOL_CALL_ID_ENV])).toBeUndefined();
    a.bindProcess("p");
    expect(active(a)).toBe(false);
    expect(active(b)).toBe(true);
    b.takeResultCalls();
    expect(active(b)).toBe(false);
  });

  test("revokes per workspace, per background process, and everything on stop", async () => {
    const { bridge } = createBridge();
    const a1 = await openCall(bridge, "ws-a", "call-1");
    const a2 = await openCall(bridge, "ws-a", "call-2");
    const b = await openCall(bridge, "ws-b", "call-3");
    a2.bindProcess("bash_7");

    bridge.revokeProcess("ws-a", "bash_7");
    expect((await callTestTool(a1, "whoami")).ok).toBe(true);
    expect((await callTestTool(a2, "whoami")).ok).toBe(false);

    bridge.revokeWorkspace("ws-a");
    expect((await callTestTool(a1, "whoami")).ok).toBe(false);
    expect((await callTestTool(b, "whoami")).ok).toBe(true);

    await bridge.stop();
    expect((await callTestTool(b, "whoami")).ok).toBe(false);
    expect(
      await bridge
        .forTurn({ workspaceId: "ws-b", messageId: "m", agentId: "exec" })
        .bash.openCall("call-4")
    ).toBeNull();
  });

  // A Stop or archive revokes while the turn may still run a bash call (a descendant before its
  // stream stops, a call already waiting for the shim): that call gets no trace.
  test("a turn that started before its workspace's traces were revoked gets no new trace", async () => {
    const { bridge } = createBridge();
    const before = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    const otherWorkspace = bridge.forTurn({
      workspaceId: "ws-b",
      messageId: "m2",
      agentId: "exec",
    });
    const pending = before.bash.openCall("waiting-for-the-shim");
    bridge.revokeWorkspace("ws-a");
    expect(await pending).toBeNull();
    expect(await before.bash.openCall("after-the-stop")).toBeNull();
    expect(await otherWorkspace.bash.openCall("unaffected")).not.toBeNull();
    // The next turn of the workspace has the bridge again.
    expect(await openCall(bridge, "ws-a", "next-turn")).not.toBeNull();
  });

  test("a retried provider call cannot steal a previous attempt's output or use its tools", async () => {
    const { bridge } = createBridge();
    const turn = { workspaceId: "ws-a", messageId: "same-message", agentId: "exec" };
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = bridge.forTurn(turn);
    first.publishTools({
      first: tool({
        inputSchema: z.object({}),
        execute: async () => {
          started.resolve();
          await finish.promise;
          return { success: true };
        },
      }),
    });
    const a = await openCall(bridge, "ws-a", "reused", first);
    const running = callTestTool(a, "call", { name: "first", input: {} });
    await started.promise;
    const retry = bridge.forTurn(turn);
    retry.publishTools({
      second: tool({ inputSchema: z.object({}), execute: () => ({ success: true }) }),
    });
    const b = await openCall(bridge, "ws-a", "reused", retry);
    first.publishTools(toolMap("stale"));
    expect((await callTestTool(a, "call", { name: "second", input: {} })).ok).toBe(false);
    expect(bridge.foregroundLifetime("ws-a", a.env[XUM_TOOL_CALL_ID_ENV])).toBeUndefined();
    expect((await callTestTool(b, "call", { name: "second", input: {} })).ok).toBe(true);
    finish.resolve();
    expect((await running).ok).toBe(true);
    expect(a.takeResultCalls().map(({ record }) => record.toolName)).toEqual(["first"]);
    expect(b.takeResultCalls().map(({ record }) => record.toolName)).toEqual(["second"]);
  });

  test("a workspace keeps only its latest turn's tools alive, however many traces it holds", async () => {
    const { bridge } = createBridge();
    const published: Array<WeakRef<object>> = [];
    for (let turn = 0; turn < 20; turn++) await runTurn(bridge, turn, published);
    Bun.gc(true);
    // One map stays: the latest, which every live trace resolves. Traces that each held their
    // own turn's tools would keep all 20.
    expect(published.filter((ref) => ref.deref() !== undefined).length).toBeLessThanOrEqual(2);
  });

  // Disconnects are checked under Node (xumToolBridgeService.disconnect.test.ts): Bun's
  // node:http server emits no event when a client goes away.
  test("an operation's signal aborts when its trace is revoked", async () => {
    let started: () => void = () => undefined;
    const { bridge } = createBridge({
      call: ({ signal }) =>
        new Promise((resolve) => {
          started();
          signal.addEventListener("abort", () => resolve("aborted"));
        }),
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    const blockStarted = new Promise<void>((resolve) => (started = resolve));
    const answer = callTestTool(grant, "call");
    await blockStarted;
    bridge.revokeWorkspace("ws-a");
    expect(await answer).toMatchObject({ ok: false, status: 403 });
  });

  test("revoking workspace access cuts a quiet tool without exposing a late result", async () => {
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const { bridge, endpoint } = createBridge({
      call: async ({ signal }) => {
        signal.addEventListener("abort", () => stopped.resolve());
        started.resolve();
        await stopped.promise;
        return "late result";
      },
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    const answer = callTestTool(grant, "call").then(
      () => "answered",
      () => "closed"
    );
    await started.promise;
    endpoint.access.abort();
    await stopped.promise;
    expect(await answer).toBe("closed");
  });

  test("the shim on PATH runs this Xum's CLI against the call's bridge", async () => {
    const { bridge, xumHome } = createBridge();
    const grant = await openCall(bridge, "ws-a", "call-1");
    expect(path.relative(xumHome, grant.pathDir).split(path.sep).slice(0, 2)).toEqual([
      "runtime",
      "bin",
    ]);
    const stat = await fs.stat(path.join(grant.pathDir, "xum"));
    expect(stat.mode & 0o777).toBe(0o555);

    const { code, stdout } = await runShell("xum tool whoami", {
      ...process.env,
      ...grant.env,
      PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      workspaceId: "ws-a",
      toolCallId: "call-1",
      messageId: "msg-call-1",
    });

    bridge.revokeWorkspace("ws-a");
    const refused = await runShell("xum tool whoami", {
      ...process.env,
      ...grant.env,
      PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    expect(refused.code).toBe(1);
  });

  test("a process that cannot start its own CLI gives bash no bridge", async () => {
    const home = new DisposableTempDir("xum-tool-bridge-no-cli");
    tempDirs.push(home);
    const bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: null });
    services.push(bridge);
    expect(
      await bridge
        .forTurn({ workspaceId: "ws", messageId: "m", agentId: "exec" })
        .bash.openCall("c")
    ).toBeNull();
  });
});

describe("the calls that hold a sub-agent's output", () => {
  async function holdingBridge(sideLog?: { sessionsDir: string }) {
    const { bridge } = createBridge(undefined, sideLog);
    const recorded = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const turn = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    turn.publishTools({
      workflow_run: tool({
        inputSchema: z.object({ prompt: z.string() }),
        execute: async (_input, options) => {
          await bridgedCallOf(options)?.started({ kind: "tasks", taskIds: ["c1"] });
          recorded.resolve();
          const aborted = new Promise<void>((resolve) =>
            options.abortSignal?.addEventListener("abort", () => resolve(), { once: true })
          );
          await Promise.race([finish.promise, aborted]);
          return options.abortSignal?.aborted === true ? { error: "Interrupted" } : { done: true };
        },
      }),
      held: tool({
        inputSchema: z.object({ task_id: z.string() }),
        execute: (input, options) => ({ held: bridgedCallOf(options)?.isHeld(input.task_id) }),
      }),
    });
    const grant = await openCall(bridge, "ws-a", "bash-1", turn);
    const call = (name: string, input: object) => callTestTool(grant, "call", { name, input });
    const isHeld = async (taskId: string) => {
      const answer = await call("held", { task_id: taskId });
      if (!answer.ok) throw new Error(answer.error.message);
      const result = answer.result as { parts: Array<{ text: string }> };
      return (JSON.parse(result.parts[0]?.text ?? "{}") as { held?: boolean }).held;
    };
    return { bridge, call, isHeld, recorded: recorded.promise, finish };
  }

  test("a child is held from the moment its call records it until that call ends", async () => {
    const { call, isHeld, recorded, finish } = await holdingBridge();
    expect(await isHeld("c1")).toBe(false);

    const task = call("workflow_run", { prompt: "go" });
    await recorded;
    expect(await isHeld("c1")).toBe(true);
    expect(await isHeld("c2")).toBe(false);

    finish.resolve();
    await task;
    expect(await isHeld("c1")).toBe(false);
  });

  // The next start reads the call as open, as after a crash, and tells the workspace that the
  // children lost the call that held their output. A call the agent's own shell ends still ends.
  test.each([
    { stopping: true, ended: false },
    { stopping: false, ended: true },
  ])(
    "a call cut while Xum is stopping ($stopping) gets an end row ($ended)",
    async ({ stopping, ended }) => {
      const home = new DisposableTempDir("xum-tool-bridge-holders-log");
      tempDirs.push(home);
      const sessionsDir = path.join(home.path, "sessions");
      await fs.mkdir(path.join(sessionsDir, "ws-a"), { recursive: true });
      const { bridge, call, recorded } = await holdingBridge({ sessionsDir });
      const task = call("workflow_run", { prompt: "go" });
      await recorded;

      if (stopping) bridge.beginShutdown();
      // As the CLI's death or Xum's stop does: the call's signal aborts while it waits.
      bridge.revokeWorkspace("ws-a");
      await task;

      const [record] = await readBridgeCalls(path.join(sessionsDir, "ws-a"));
      expect(record?.work).toEqual({ kind: "tasks", taskIds: ["c1"] });
      expect(record?.result != null).toBe(ended);
    }
  );
});

describe("a bash call's result and its bridged calls", () => {
  const attached = { type: "media", data: "iVBORw0KGgo=", mediaType: "image/png" } as const;
  const attachFile = (whileRunning?: () => Promise<void>) =>
    tool({
      inputSchema: z.object({ path: z.string() }),
      execute: async () => {
        await whileRunning?.();
        return {
          type: "content",
          value: [{ type: "text", text: "[Attachment prepared]" }, attached],
        };
      },
    });
  const succeeds = tool({ inputSchema: z.object({}), execute: () => ({ success: true }) });

  async function grantWith(tools: Record<string, Tool>): Promise<BashCallBridgeGrant> {
    const { bridge } = createBridge();
    const turn = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    turn.publishTools(tools);
    return await openCall(bridge, "ws-a", "bash-1", turn);
  }

  test("takes the calls that ended; then attach_file and new_context exit 1, others still run", async () => {
    const grant = await grantWith({
      attach_file: attachFile(),
      new_context: succeeds,
      todo_write: succeeds,
    });
    const shell = (script: string) => runCli(script, grant);
    const ran = await shell(
      `xum tool attach_file --json '{"path":"a.png"}' && xum tool todo_write`
    );
    expect(ran.code).toBe(0);

    const taken = grant.takeResultCalls().map((call) => call.record);
    expect(taken.map((call) => [call.toolName, call.result.ok])).toEqual([
      ["attach_file", true],
      ["todo_write", true],
    ]);
    expect(taken[0]?.result.output).toMatchObject({ value: [{ type: "text" }, attached] });

    for (const script of ["xum tool new_context", `xum tool attach_file --json '{"path":"a"}'`]) {
      const refused = await shell(script);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("only while its bash call runs in the foreground");
    }
    // A background process of the call keeps the rest of the bridge.
    expect((await shell("xum tool todo_write")).code).toBe(0);
    expect(grant.takeResultCalls()).toEqual([]);
  });

  // The notifications are for the model alone: it reads them in the CLI's answer, but the side
  // log, the live bash-card event and the bash result's calls never carry them.
  test("a call's model-only notifications reach the CLI's answer, not its record", async () => {
    const home = new DisposableTempDir("xum-tool-bridge-notifications");
    tempDirs.push(home);
    const sessionsDir = path.join(home.path, "sessions");
    // The side log never creates its workspace's session folder.
    await fs.mkdir(path.join(sessionsDir, "ws-a"), { recursive: true });
    const { bridge } = createBridge(undefined, { sessionsDir });
    const live: BridgeCallRecord[] = [];
    const turn = bridge.forTurn({
      workspaceId: "ws-a",
      messageId: "m1",
      agentId: "exec",
      emitBridgeCall: (record) => live.push(record),
    });
    const nudge = "Your todo list has open items.";
    turn.publishTools({
      todo_write: tool({
        inputSchema: z.object({}),
        execute: () => ({ success: true, [MODEL_ONLY_TOOL_NOTIFICATIONS_FIELD]: [nudge] }),
      }),
    });
    const grant = await openCall(bridge, "ws-a", "bash-1", turn);

    const answer = await callTestTool(grant, "call", { name: "todo_write", input: {} });
    expect(JSON.stringify(answer)).toContain(nudge);
    const records = [
      ...grant.takeResultCalls().map((call) => call.record),
      ...live,
      ...(await readBridgeCalls(path.join(sessionsDir, "ws-a"))),
    ];
    expect(records.map((record) => record.result?.output)).toEqual([
      { success: true },
      { success: true },
      { success: true },
    ]);
  });

  test("an attach_file that ends after bash took its result is refused", async () => {
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const grant = await grantWith({
      attach_file: attachFile(() => {
        running.resolve();
        return release.promise;
      }),
    });
    const call = callTestTool(grant, "call", { name: "attach_file", input: { path: "a.png" } });
    // Admitted and running when bash takes its result; it ends after that.
    await running.promise;
    expect(grant.takeResultCalls()).toEqual([]);
    release.resolve();
    expect(await call).toMatchObject({ ok: false, status: 409 });
  });

  // A loop of image calls must not grow one history row (and every later request) without bound.
  test("the result takes each call's media while they fit its budget", () => {
    const record: EndedBridgeCallRecord = {
      callId: "xumtool-1",
      messageId: "m1",
      parentToolCallId: "bash-1",
      toolName: "fixture_snapshot",
      input: {},
      ts: 1,
      processId: null,
      work: null,
      result: { output: null, ui_only: null, ok: true, ts: 2 },
    };
    const part = (length: number) => ({
      type: "media" as const,
      mediaType: "image/png",
      data: "A".repeat(length),
    });
    const bytes = new BashCallResultTake();
    const big = part(MAX_BASH_RESULT_MEDIA_BYTES - 10);
    expect(bytes.add(record, [big, part(11), part(10)])).toEqual([true, false, true]);
    expect(bytes.add(record, [part(1)])).toEqual([false]);
    expect(bytes.take().map((call) => call.media)).toEqual([[big, part(10)], []]);
    expect(bytes.add(record, [part(1)])).toBeUndefined();

    const parts = new BashCallResultTake();
    const many = Array.from({ length: MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST + 1 }, () =>
      part(1)
    );
    expect(parts.add(record, many)?.filter(Boolean)).toHaveLength(
      MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST
    );
  });
});

function runCli(
  script: string,
  grant: BashCallBridgeGrant
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], {
      env: {
        ...process.env,
        ...grant.env,
        PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function toolMap(...names: string[]): Record<string, Tool> {
  const stub: Tool = { inputSchema: jsonSchema({ type: "object" }) };
  return Object.fromEntries(names.map((name) => [name, stub]));
}

/** One turn attempt that publishes a fresh tool map and runs one bash call. */
async function runTurn(
  bridge: XumToolBridgeService,
  turn: number,
  published: Array<WeakRef<object>>
): Promise<void> {
  const turnBridge = bridge.forTurn({ workspaceId: "ws", messageId: `m${turn}`, agentId: "exec" });
  const tools = toolMap(`tool_${turn}`);
  published.push(new WeakRef(tools));
  turnBridge.publishTools(tools);
  await openCall(bridge, "ws", `call-${turn}`, turnBridge);
}

function runShell(
  script: string,
  env: NodeJS.ProcessEnv
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { env, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}
