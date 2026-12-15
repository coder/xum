import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { jsonSchema, tool, type Tool } from "ai";
import { z } from "zod";
import { DisposableTempDir } from "@/node/services/tempDir";
import {
  XUM_TOOL_NOTICES_MEDIA_TYPE,
  XUM_TOOL_TOKEN_ENV,
  XUM_TOOL_URL_ENV,
} from "@/common/constants/xumToolBridge";
import {
  MAX_BASH_RESULT_MEDIA_BYTES,
  MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST,
} from "@/common/constants/imageAttachments";
import type { BridgeCallRecord, EndedBridgeCallRecord } from "@/common/types/stream";
import { MODEL_ONLY_TOOL_NOTIFICATIONS_FIELD } from "@/common/utils/tools/internalToolResultFields";
import { readBridgeCalls } from "./bridgeCallLog";
import { bridgedCallOf } from "./bridgedCall";
import type { XumCliLaunch } from "./shim";
import { BashCallResultTake } from "./tokenRegistry";
import {
  BRIDGE_OPS,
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
const tempDirs: DisposableTempDir[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  for (const dir of tempDirs.splice(0)) dir[Symbol.dispose]();
});

function createBridge(ops?: Record<string, BridgeOp>): {
  bridge: XumToolBridgeService;
  xumHome: string;
} {
  const home = new DisposableTempDir("xum-tool-bridge");
  tempDirs.push(home);
  const bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: SOURCE_CLI, ops });
  services.push(bridge);
  return { bridge, xumHome: home.path };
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

interface Answer {
  status: number;
  body: { ok?: boolean; result?: unknown; error?: { message?: string } };
}

async function post(
  grant: BashCallBridgeGrant,
  op: string,
  init?: { url?: string; token?: string; headers?: Record<string, string> }
): Promise<Answer> {
  const response = await fetch(`${init?.url ?? grant.env[XUM_TOOL_URL_ENV]}/${op}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${init?.token ?? grant.env[XUM_TOOL_TOKEN_ENV]}`,
      ...init?.headers,
    },
    body: "{}",
  });
  return { status: response.status, body: (await response.json()) as Answer["body"] };
}

describe("XumToolBridgeService", () => {
  test("whoami answers with the bash call the token was minted for", async () => {
    const { bridge } = createBridge();
    const grant = await openCall(bridge, "ws-a", "call-1");
    expect(await post(grant, "whoami")).toEqual({
      status: 200,
      body: {
        ok: true,
        result: { workspaceId: "ws-a", toolCallId: "call-1", messageId: "msg-call-1" },
      },
    });
  });

  test("an operation that throws answers 500: an Error's message, else a fixed message", async () => {
    const { bridge } = createBridge({
      broken: () => Promise.reject(new Error("the disk is gone")),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      odd: () => Promise.reject({ secret: "kept on the host" }),
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    expect(await post(grant, "broken")).toEqual({
      status: 500,
      body: { ok: false, error: { message: "the disk is gone" } },
    });
    const odd = await post(grant, "odd");
    expect(odd.status).toBe(500);
    expect(JSON.stringify(odd.body)).not.toContain("kept on the host");
    expect((await post(grant, "toString")).status).toBe(404);
  });

  test("an operation's notices go only to a client that asks for them, before its answer", async () => {
    const { bridge } = createBridge({
      waits: ({ notice }) => {
        notice("2nd in line");
        notice("1st in line");
        return Promise.resolve({ started: true });
      },
      refused: ({ notice }) => {
        notice("1st in line");
        return Promise.reject(new BridgeRefusal(409, "the slot went elsewhere"));
      },
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    const asking = async (op: string) => {
      const response = await fetch(`${grant.env[XUM_TOOL_URL_ENV]}/${op}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}`,
          accept: XUM_TOOL_NOTICES_MEDIA_TYPE,
        },
        body: "{}",
      });
      const lines = (await response.text()).split("\n");
      return {
        status: response.status,
        lines: lines.map((line): unknown => line && JSON.parse(line)),
      };
    };

    expect(await post(grant, "waits")).toEqual({
      status: 200,
      body: { ok: true, result: { started: true } },
    });
    expect(await asking("waits")).toEqual({
      status: 200,
      lines: [
        { notice: "2nd in line" },
        { notice: "1st in line" },
        { ok: true, result: { started: true }, status: 200 },
        "",
      ],
    });
    // The status line went out with the first notice: the answer line carries the refusal's.
    expect(await asking("refused")).toEqual({
      status: 200,
      lines: [
        { notice: "1st in line" },
        { ok: false, error: { message: "the slot went elsewhere" }, status: 409 },
        "",
      ],
    });
  });

  test("a token reaches only its own workspace's bridge", async () => {
    const { bridge } = createBridge();
    const a = await openCall(bridge, "ws-a", "call-1");
    const b = await openCall(bridge, "ws-b", "call-2");
    expect((await post(a, "whoami", { url: b.env[XUM_TOOL_URL_ENV] })).status).toBe(401);
    expect((await post(a, "whoami", { token: "xumtool_forged" })).status).toBe(401);
  });

  test("refuses a request whose Host is not the listener (DNS rebinding)", async () => {
    const { bridge } = createBridge();
    const grant = await openCall(bridge, "ws-a", "call-1");
    const url = new URL(grant.env[XUM_TOOL_URL_ENV]);
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: url.port,
          path: `${url.pathname}/whoami`,
          method: "POST",
          headers: {
            host: `evil.example:${url.port}`,
            authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}`,
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        }
      );
      request.on("error", reject);
      request.end("{}");
    });
    expect(status).toBe(403);
  });

  test("revokes per workspace, per background process, and everything on stop", async () => {
    const { bridge } = createBridge();
    const a1 = await openCall(bridge, "ws-a", "call-1");
    const a2 = await openCall(bridge, "ws-a", "call-2");
    const b = await openCall(bridge, "ws-b", "call-3");
    a2.bindProcess("bash_7");

    bridge.revokeProcess("ws-a", "bash_7");
    expect((await post(a1, "whoami")).status).toBe(200);
    expect((await post(a2, "whoami")).status).toBe(401);

    bridge.revokeWorkspace("ws-a");
    expect((await post(a1, "whoami")).status).toBe(401);
    expect((await post(b, "whoami")).status).toBe(200);

    await bridge.stop();
    // The listener is closed: the request cannot connect.
    expect(
      await post(b, "whoami").then(
        () => "answered",
        () => "unreachable"
      )
    ).toBe("unreachable");
    expect(
      await bridge
        .forTurn({ workspaceId: "ws-b", messageId: "m", agentId: "exec" })
        .bash.openCall("call-4")
    ).toBeNull();
  });

  // A Stop or archive revokes while the turn may still run a bash call (a descendant before its
  // stream stops, a call already waiting for the listener): that call gets no token.
  test("a turn that started before its workspace's tokens were revoked gets no new token", async () => {
    const { bridge } = createBridge();
    const before = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    const otherWorkspace = bridge.forTurn({
      workspaceId: "ws-b",
      messageId: "m2",
      agentId: "exec",
    });
    const pending = before.bash.openCall("waiting-for-the-listener");
    bridge.revokeWorkspace("ws-a");
    expect(await pending).toBeNull();
    expect(await before.bash.openCall("after-the-stop")).toBeNull();
    expect(await otherWorkspace.bash.openCall("unaffected")).not.toBeNull();
    // The next turn of the workspace has the bridge again.
    expect(await openCall(bridge, "ws-a", "next-turn")).not.toBeNull();
  });

  test("an operation resolves the tools the workspace's latest turn attempt sent", async () => {
    const { bridge } = createBridge({
      ...BRIDGE_OPS,
      tools: ({ call }) => Promise.resolve(Object.keys(call.turnTools()).sort()),
    });
    const toolNames = async (grant: BashCallBridgeGrant) =>
      (await post(grant, "tools")).body.result;
    const first = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    const early = await openCall(bridge, "ws-a", "call-1", first);
    const other = await openCall(bridge, "ws-b", "call-2");
    // The attempt publishes its final tool map after its bash tool was built.
    first.publishTools(toolMap("file_read", "task"));
    expect(await toolNames(early)).toEqual(["file_read", "task"]);

    // What the first turn left running resolves the next turn's tools.
    bridge
      .forTurn({ workspaceId: "ws-a", messageId: "m2", agentId: "exec" })
      .publishTools(toolMap("file_read"));
    expect(await toolNames(early)).toEqual(["file_read"]);
    expect(await toolNames(other)).toEqual([]);

    // A turn from before a Stop no longer publishes to the workspace.
    bridge.revokeWorkspace("ws-a");
    const next = bridge.forTurn({ workspaceId: "ws-a", messageId: "m3", agentId: "exec" });
    const late = await openCall(bridge, "ws-a", "call-3", next);
    next.publishTools(toolMap("bash"));
    first.publishTools(toolMap("stale"));
    expect(await toolNames(late)).toEqual(["bash"]);
  });

  test("a workspace keeps only its latest turn's tools alive, however many tokens it holds", async () => {
    const { bridge } = createBridge();
    const published: Array<WeakRef<object>> = [];
    for (let turn = 0; turn < 20; turn++) await runTurn(bridge, turn, published);
    Bun.gc(true);
    // One map stays: the latest, which every live token resolves. Tokens that each held their
    // own turn's tools would keep all 20.
    expect(published.filter((ref) => ref.deref() !== undefined).length).toBeLessThanOrEqual(2);
  });

  // Disconnects are checked under Node (xumToolBridgeService.disconnect.test.ts): Bun's
  // node:http server emits no event when a client goes away.
  test("an operation's signal aborts when its token is revoked", async () => {
    let started: () => void = () => undefined;
    const { bridge } = createBridge({
      block: ({ signal }) =>
        new Promise((resolve) => {
          started();
          signal.addEventListener("abort", () => resolve("aborted"));
        }),
    });
    const grant = await openCall(bridge, "ws-a", "call-1");
    const blockStarted = new Promise<void>((resolve) => (started = resolve));
    const answer = post(grant, "block");
    await blockStarted;
    bridge.revokeWorkspace("ws-a");
    expect((await answer).status).toBe(401);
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
  /**
   * A bridge with a blocking `task` stand-in that records child c1 and runs until `finish` or its
   * signal aborts, and a `task_send_message` stand-in that answers whether its target is held.
   */
  async function holdingBridge(sideLog?: { sessionsDir: string }) {
    const home = new DisposableTempDir("xum-tool-bridge-holders");
    tempDirs.push(home);
    const bridge = new XumToolBridgeService({
      xumHome: home.path,
      cliLaunch: SOURCE_CLI,
      ...(sideLog != null ? { sideLog } : {}),
    });
    services.push(bridge);
    const recorded = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const turn = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", agentId: "exec" });
    turn.publishTools({
      task: tool({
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
      task_send_message: tool({
        inputSchema: z.object({ task_id: z.string() }),
        execute: (input, options) => ({ held: bridgedCallOf(options)?.isHeld(input.task_id) }),
      }),
    });
    const grant = await openCall(bridge, "ws-a", "bash-1", turn);
    const call = (name: string, input: object) =>
      fetch(`${grant.env[XUM_TOOL_URL_ENV]}/call`, {
        method: "POST",
        headers: { authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}` },
        body: JSON.stringify({ name, input }),
      }).then((answer) => answer.text());
    const isHeld = async (taskId: string) => {
      const answer = JSON.parse(await call("task_send_message", { task_id: taskId })) as {
        result: { parts: Array<{ text: string }> };
      };
      return (JSON.parse(answer.result.parts[0]?.text ?? "{}") as { held?: boolean }).held;
    };
    return { bridge, call, isHeld, recorded: recorded.promise, finish };
  }

  test("a child is held from the moment its call records it until that call ends", async () => {
    const { call, isHeld, recorded, finish } = await holdingBridge();
    expect(await isHeld("c1")).toBe(false);

    const task = call("task", { prompt: "go" });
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
      const task = call("task", { prompt: "go" });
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
    const bridge = new XumToolBridgeService({
      xumHome: home.path,
      cliLaunch: SOURCE_CLI,
      sideLog: { sessionsDir },
    });
    services.push(bridge);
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

    const answer = await fetch(`${grant.env[XUM_TOOL_URL_ENV]}/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}` },
      body: JSON.stringify({ name: "todo_write", input: {} }),
    });
    expect(await answer.text()).toContain(nudge);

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

  // A send that returns on delivery waits on nothing: its card never shows it running. Only a send
  // with wait blocks on the answer, so only it is live before it ends.
  test("only a task_send_message with wait is live before it ends", async () => {
    const { bridge } = createBridge();
    const live: BridgeCallRecord[] = [];
    const turn = bridge.forTurn({
      workspaceId: "ws-a",
      messageId: "m1",
      agentId: "exec",
      emitBridgeCall: (record) => live.push(record),
    });
    turn.publishTools({
      task_send_message: tool({
        inputSchema: z
          .object({ task_id: z.string(), message: z.string(), wait: z.boolean() })
          .partial(),
        execute: () => ({ success: true }),
      }),
    });
    const grant = await openCall(bridge, "ws-a", "bash-1", turn);
    const send = (input: object) =>
      fetch(`${grant.env[XUM_TOOL_URL_ENV]}/call`, {
        method: "POST",
        headers: { authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}` },
        body: JSON.stringify({ name: "task_send_message", input }),
      }).then((answer) => answer.text());

    await send({ task_id: "t1", message: "hi" });
    expect(live.map((record) => record.result !== null)).toEqual([true]);

    live.length = 0;
    await send({ task_id: "t1", message: "hi", wait: true });
    expect(live.map((record) => record.result !== null)).toEqual([false, true]);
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
    const call = fetch(`${grant.env[XUM_TOOL_URL_ENV]}/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}` },
      body: JSON.stringify({ name: "attach_file", input: { path: "a.png" } }),
    });
    // Admitted and running when bash takes its result; it ends after that.
    await running.promise;
    expect(grant.takeResultCalls()).toEqual([]);
    release.resolve();
    expect((await call).status).toBe(409);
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
