import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { jsonSchema, type Tool } from "ai";
import { DisposableTempDir } from "@/node/services/tempDir";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import type { XumCliLaunch } from "./shim";
import {
  BRIDGE_OPS,
  XumToolBridgeService,
  type BashCallBridgeGrant,
  type BridgeOp,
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
  turnTools: () => Readonly<Record<string, Tool>> = () => ({})
): Promise<BashCallBridgeGrant> {
  const grant = await bridge
    .forTurn({ workspaceId, messageId: `msg-${toolCallId}`, turnTools })
    .openCall(toolCallId);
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
        .forTurn({ workspaceId: "ws-b", messageId: "m", turnTools: () => ({}) })
        .openCall("call-4")
    ).toBeNull();
  });

  // A Stop or archive revokes while the turn may still run a bash call (a descendant before its
  // stream stops, a call already waiting for the listener): that call gets no token.
  test("a turn that started before its workspace's tokens were revoked gets no new token", async () => {
    const { bridge } = createBridge();
    const before = bridge.forTurn({ workspaceId: "ws-a", messageId: "m1", turnTools: () => ({}) });
    const otherWorkspace = bridge.forTurn({
      workspaceId: "ws-b",
      messageId: "m2",
      turnTools: () => ({}),
    });
    const pending = before.openCall("waiting-for-the-listener");
    bridge.revokeWorkspace("ws-a");
    expect(await pending).toBeNull();
    expect(await before.openCall("after-the-stop")).toBeNull();
    expect(await otherWorkspace.openCall("unaffected")).not.toBeNull();
    // The next turn of the workspace has the bridge again.
    expect(await openCall(bridge, "ws-a", "next-turn")).not.toBeNull();
  });

  test("an operation resolves the tools its turn attempt sent, as they are at request time", async () => {
    const { bridge } = createBridge({
      ...BRIDGE_OPS,
      tools: ({ call }) => Promise.resolve(Object.keys(call.turnTools()).sort()),
    });
    let sent: Readonly<Record<string, Tool>> = {};
    const grant = await openCall(bridge, "ws-a", "call-1", () => sent);
    // The attempt assigns its final tool map after the bash tool was built.
    const stub: Tool = { inputSchema: jsonSchema({ type: "object" }) };
    sent = { file_read: stub, task: stub };
    expect((await post(grant, "tools")).body.result).toEqual(["file_read", "task"]);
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
        .forTurn({ workspaceId: "ws", messageId: "m", turnTools: () => ({}) })
        .openCall("c")
    ).toBeNull();
  });
});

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
