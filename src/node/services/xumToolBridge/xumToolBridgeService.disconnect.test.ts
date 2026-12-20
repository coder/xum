import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DisposableTempDir } from "@/node/services/tempDir";

// Bun's node:http server emits no event for a dead client. Exercise the Node adapter used by
// the server and Electron, including a quiet operation that has not emitted its first notice.
test("closing the tool RPC connection aborts an operation under Node", () => {
  using dir = new DisposableTempDir("xum-tool-bridge-node-");
  const caller = join(dir.path, "caller.cjs");
  const bundle = spawnSync(
    "bun",
    [
      "run",
      "esbuild",
      "--bundle",
      "--platform=node",
      "--target=node22",
      "--format=cjs",
      `--outfile=${caller}`,
    ],
    {
      cwd: import.meta.dir,
      encoding: "utf8",
      input: `
import { XumToolBridgeService } from "./xumToolBridgeService";
import { serveTestTools,callTestTool } from "./workspaceTool.testHarness";
const started = Promise.withResolvers();
const stopped = Promise.withResolvers();
const bridge = new XumToolBridgeService({
  xumHome: process.cwd(),
  cliLaunch: { execPath: process.execPath, entry: "/xum/dist/cli/index.js", electron: false },
  ops: {
    call: ({signal}) => {
      signal.addEventListener("abort", () => stopped.resolve());
      started.resolve();
      return stopped.promise;
    },
  },
});
(async () => {
  const server = serveTestTools(bridge, process.cwd());
  const grant = await bridge.forTurn({ workspaceId: "ws", messageId: "m", agentId: "exec" }).bash.openCall("call");
  const controller = new AbortController();
  const request = callTestTool(grant, "call", {}, undefined, controller.signal).catch(() => "client aborted");
  await started.promise;
  controller.abort();
  // Observe the abort before stop(), which would cancel the operation itself.
  await stopped.promise;
  process.stdout.write(await request);
  server.close();
  await bridge.stop();
})();
`,
    }
  );
  expect(bundle.status, bundle.stderr).toBe(0);
  const result = spawnSync("node", [caller], {
    cwd: dir.path,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir.path,
      XUM_ROOT: dir.path,
      MUX_ROOT: dir.path,
      NO_COLOR: "1",
    },
    timeout: 10_000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("client aborted");
}, 20_000);
