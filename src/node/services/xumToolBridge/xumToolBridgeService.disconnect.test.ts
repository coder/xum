import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The bridge aborts an operation when the `xum tool` process dies, which closes its connection.
// Bun's node:http server emits no event for that, and Xum serves the bridge from Node or
// Electron, so the check runs the bundled service in a node child process.
describe("xum tool bridge under Node", () => {
  let tempDir: string;
  let bundlePath: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "xum-tool-bridge-node-"));
    bundlePath = join(tempDir, "bridge.cjs");
    const bundle = spawnSync(
      "bun",
      [
        "x",
        "esbuild",
        resolve(import.meta.dir, "xumToolBridgeService.ts"),
        "--bundle",
        "--platform=node",
        "--target=node22",
        "--format=cjs",
        `--outfile=${bundlePath}`,
      ],
      { encoding: "utf8" }
    );
    expect(bundle.status, bundle.stderr).toBe(0);
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("aborts an operation when the client's connection closes", () => {
    const callerPath = join(tempDir, "caller.cjs");
    writeFileSync(
      callerPath,
      `
const { XumToolBridgeService } = require(${JSON.stringify(bundlePath)});
const seen = [];
let started;
const bridge = new XumToolBridgeService({
  xumHome: ${JSON.stringify(tempDir)},
  cliLaunch: { execPath: process.execPath, entry: "/xum/dist/cli/index.js", electron: false },
  ops: {
    block: ({ signal }) =>
      new Promise((resolve) => {
        started();
        signal.addEventListener("abort", () => {
          seen.push("aborted");
          resolve(null);
        });
      }),
  },
});
(async () => {
  const grant = await bridge
    .forTurn({ workspaceId: "ws", messageId: "m", turnTools: () => ({}) })
    .openCall("call");
  const controller = new AbortController();
  const blockStarted = new Promise((resolve) => (started = resolve));
  const request = fetch(grant.env.XUM_TOOL_URL + "/block", {
    method: "POST",
    headers: { authorization: "Bearer " + grant.env.XUM_TOOL_TOKEN },
    body: "{}",
    signal: controller.signal,
  }).catch(() => seen.push("client aborted"));
  await blockStarted;
  controller.abort();
  await request;
  const deadline = Date.now() + 5000;
  while (!seen.includes("aborted") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // Before stop(): stopping revokes the token, which aborts the operation too.
  const observed = [...seen].sort();
  await bridge.stop();
  process.stdout.write(JSON.stringify(observed));
})();
`
    );
    const result = spawnSync("node", [callerPath], {
      cwd: tempDir,
      encoding: "utf8",
      env: { ...process.env, XUM_ROOT: tempDir, MUX_ROOT: tempDir, NO_COLOR: "1" },
      timeout: 20_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["aborted", "client aborted"]);
  }, 30_000);
});
