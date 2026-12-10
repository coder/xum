import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import { main } from "./tool";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))
  );
});

interface Received {
  method?: string;
  path?: string;
  authorization?: string;
}

/** A bridge stand-in that gives every request the same answer. */
async function bridgeAnswering(
  status: number,
  body: string
): Promise<{ env: NodeJS.ProcessEnv; received: Received[] }> {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    received.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    });
  });
  servers.push(server);
  const port = await listen(server);
  return { env: bridgeEnv(`http://127.0.0.1:${port}/workspaces/ws-a`), received };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function bridgeEnv(url: string): NodeJS.ProcessEnv {
  return { [XUM_TOOL_URL_ENV]: url, [XUM_TOOL_TOKEN_ENV]: "xumtool_test" };
}

async function run(
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const err = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    return { code: await main(args, env), stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

describe("xum tool", () => {
  test("posts the operation with the call's token and prints its result as JSON", async () => {
    const bridge = await bridgeAnswering(200, JSON.stringify({ ok: true, result: { id: "ws-a" } }));
    const { code, stdout } = await run(["whoami"], bridge.env);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ id: "ws-a" });
    expect(bridge.received).toEqual([
      { method: "POST", path: "/workspaces/ws-a/whoami", authorization: "Bearer xumtool_test" },
    ]);
  });

  test("exits 1 with the bridge's reason when it refuses the call", async () => {
    const reason = "the token was revoked";
    const bridge = await bridgeAnswering(
      401,
      JSON.stringify({ ok: false, error: { message: reason } })
    );
    const { code, stdout, stderr } = await run(["whoami"], bridge.env);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(reason);
  });

  test("exits 1 with the HTTP status when the answer is not JSON", async () => {
    const bridge = await bridgeAnswering(502, "Bad Gateway");
    const { code, stderr } = await run(["whoami"], bridge.env);
    expect(code).toBe(1);
    expect(stderr).toContain("502");
  });

  test("exits 1 when the bridge cannot be reached or is not configured", async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const unreachable = await run(["whoami"], bridgeEnv(`http://127.0.0.1:${port}/workspaces/ws`));
    expect(unreachable.code).toBe(1);
    expect(unreachable.stdout).toBe("");

    const outsideBash = await run(["whoami"], {});
    expect(outsideBash.code).toBe(1);
    expect(outsideBash.stdout).toBe("");
  });

  test("help exits 0 on stdout; a missing, unknown or extra operation is a usage error", async () => {
    const help = await run(["--help"], {});
    expect(help.code).toBe(0);
    expect(help.stdout).not.toBe("");
    for (const args of [[], ["teleport"], ["whoami", "extra"]]) {
      const usage = await run(args, {});
      expect({ args, code: usage.code, stdout: usage.stdout }).toEqual({
        args,
        code: 2,
        stdout: "",
      });
    }
  });
});
