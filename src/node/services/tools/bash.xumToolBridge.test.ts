import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
import { randomUUID } from "crypto";
import type { BashToolResult } from "@/common/types/tools";
import { bashInput } from "@/common/utils/tools/bashInput";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { AgentSandboxPolicy } from "@/node/runtime/sandbox/agentSandboxTargets";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import { createBashTool } from "./bash";
import { createTestToolConfig, mockToolCallOptions, TestTempDir } from "./testHelpers";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const HOST_TOKEN = "host-instance-api-token";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setHostEnv(name: string, value: string): void {
  const previous = process.env[name];
  process.env[name] = value;
  cleanups.push(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function setup(options: { bridge: boolean }) {
  const dir = new TestTempDir("bash-xum-tool-bridge");
  cleanups.push(() => dir[Symbol.dispose]());
  const workspaceId = `bridge-${randomUUID().slice(0, 8)}`;
  const bridge = new XumToolBridgeService({
    xumHome: path.join(dir.path, "home"),
    cliLaunch: {
      execPath: process.execPath,
      entry: path.join(REPO_ROOT, "src/cli/index.ts"),
      electron: false,
    },
  });
  cleanups.push(() => bridge.stop());
  const manager = new BackgroundProcessManager(path.join(dir.path, "bg"));
  cleanups.push(async () => {
    await manager.terminateAll();
    await fs.rm(`/tmp/mux-bashes/${workspaceId}`, { recursive: true, force: true });
  });
  const config = createTestToolConfig(dir.path, { workspaceId });
  config.backgroundProcessManager = manager;
  config.trusted = true;
  if (options.bridge) {
    config.xumToolBridge = bridge.forTurn({
      workspaceId,
      messageId: "assistant-1",
      agentId: "exec",
    }).bash;
  }
  setHostEnv("XUM_SERVER_AUTH_TOKEN", HOST_TOKEN);
  setHostEnv("MUX_SERVER_AUTH_TOKEN", HOST_TOKEN);
  return { dir: dir.path, workspaceId, bridge, config };
}

/** The file's first complete line (a redirect creates the file before the command writes). */
async function waitForLine(file: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const text = await fs.readFile(file, "utf8").catch(() => "");
    if (text.includes("\n")) return text.split("\n")[0];
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const PROBE = [
  'echo "xum=$(command -v xum)"',
  'echo "api=${XUM_SERVER_AUTH_TOKEN-unset},${MUX_SERVER_AUTH_TOKEN-unset}"',
  "xum tool whoami",
].join("\n");

/** One foreground call in the config's bash variant, with the input that variant's bash takes. */
async function runBash(config: ToolConfiguration, script: string): Promise<BashToolResult> {
  const args =
    config.bashVariant === "bashOnly"
      ? bashInput({ command: script, description: "probe", async_after_ms: 30_000 })
      : { script, timeout_secs: 30, run_in_background: false, display_name: "probe" };
  return (await createBashTool(config).execute!(args, mockToolCallOptions)) as BashToolResult;
}

describe("bash with the xum tool bridge", () => {
  for (const variant of ["flat", "bashOnly"] as const) {
    it(`gives a ${variant} call its own token and the xum shim, and no instance API token`, async () => {
      const { workspaceId, config } = setup({ bridge: true });
      config.bashVariant = variant;
      // tool_env runs first and may rewrite PATH; the shim still comes first.
      await fs.mkdir(path.join(config.cwd, ".xum"));
      await fs.writeFile(path.join(config.cwd, ".xum", "tool_env"), "export PATH=/usr/bin:/bin\n");

      const result = await runBash(config, PROBE);

      expect(result.success).toBe(true);
      const [xum, api, whoami] = (result.success ? result.output : "").split("\n");
      expect(path.relative(config.cwd, xum.replace("xum=", ""))).toMatch(
        /^home\/runtime\/bin\/.+\/xum$/
      );
      expect(api).toBe("api=unset,unset");
      expect(JSON.parse(whoami)).toEqual({
        workspaceId,
        toolCallId: mockToolCallOptions.toolCallId,
        messageId: "assistant-1",
      });
    });

    it(`gives a ${variant} call the agent sandbox confines no token, and no instance API token`, async () => {
      const { config } = setup({ bridge: true });
      config.bashVariant = variant;
      // As on macOS with the sandbox on; exec here runs unsandboxed, so the probe can report.
      const policy: AgentSandboxPolicy = {
        writeRoots: [config.cwd],
        gitCommonDirs: [],
        denyWrite: [],
        denyRead: [],
        allowRead: [],
        network: "loopback",
        allowedHosts: [],
        allowLocalBinding: true,
      };
      config.runtime.agentSandboxPolicy = () => policy;
      const result = await runBash(
        config,
        'echo "url=${XUM_TOOL_URL-unset} token=${XUM_TOOL_TOKEN-unset} api=${XUM_SERVER_AUTH_TOKEN-unset}"'
      );
      expect(result.success ? result.output : result).toBe("url=unset token=unset api=unset");
    });
  }

  // A Xum started from a bridged bash call gets that call's bridge in its env; its own bash must
  // not inherit it, whether it hands out a bridge or not.
  it("leaves bash as it was without the bridge, minus an outer Xum's bridge", async () => {
    const { config } = setup({ bridge: false });
    setHostEnv("XUM_TOOL_URL", "http://127.0.0.1:1/workspaces/outer");
    setHostEnv("XUM_TOOL_TOKEN", "outer-token");
    const result = (await createBashTool(config).execute!(
      {
        script: 'echo "api=${XUM_SERVER_AUTH_TOKEN-unset} url=${XUM_TOOL_URL-unset}"',
        timeout_secs: 30,
        run_in_background: false,
        display_name: "probe",
      },
      mockToolCallOptions
    )) as BashToolResult;
    expect(result.success ? result.output : result).toBe(`api=${HOST_TOKEN} url=unset`);
  });

  for (const start of ["run_in_background", "moved to the background"] as const) {
    it(`a background process keeps the bridge until Terminate revokes its call (${start})`, async () => {
      const { dir, workspaceId, bridge, config } = setup({ bridge: true });
      if (start === "moved to the background") config.hasQueuedMessages = () => true;
      const script = [
        `cd ${dir}`,
        'echo "${XUM_SERVER_AUTH_TOKEN-unset}" > api',
        "xum tool whoami > first",
        "while [ ! -f go ]; do sleep 0.05; done",
        "xum tool whoami > second 2>&1; echo $? > code",
      ].join("\n");

      const result = (await createBashTool(config).execute!(
        {
          script,
          timeout_secs: 30,
          run_in_background: start === "run_in_background",
          display_name: "bridge-bg",
        },
        mockToolCallOptions
      )) as BashToolResult;
      expect(result.success && "backgroundProcessId" in result).toBe(true);
      const processId =
        result.success && "backgroundProcessId" in result ? result.backgroundProcessId : "";

      const first = JSON.parse(await waitForLine(path.join(dir, "first"))) as {
        workspaceId: string;
      };
      expect(first.workspaceId).toBe(workspaceId);
      expect(await waitForLine(path.join(dir, "api"))).toBe("unset");

      bridge.revokeProcess(workspaceId, processId);
      await fs.writeFile(path.join(dir, "go"), "");
      expect(await waitForLine(path.join(dir, "code"))).toBe("1");
    });
  }
});
