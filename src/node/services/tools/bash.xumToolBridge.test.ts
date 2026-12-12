import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { randomUUID } from "crypto";
import { tool, type Tool } from "ai";
import { z } from "zod";
import type { BashToolResult } from "@/common/types/tools";
import { bashInput } from "@/common/utils/tools/bashInput";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { bashResultRequestsNewContext } from "@/common/utils/tools/bridgeCalls";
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

function setup(options: { bridge: boolean; tools?: Record<string, Tool> }) {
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
    const turn = bridge.forTurn({ workspaceId, messageId: "assistant-1", agentId: "exec" });
    if (options.tools) turn.publishTools(options.tools);
    config.xumToolBridge = turn.bash;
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

describe("a bash-only result and the xum tool calls it made", () => {
  const png = { type: "media", data: "iVBORw0KGgo=", mediaType: "image/png", filename: "a.png" };
  const shot = { type: "media", data: "iVBORw0KGgoAAAA=", mediaType: "image/png" };
  const tools: Record<string, Tool> = {
    // As attach_file answers: a content container with the prepared media, or a failure.
    attach_file: tool({
      inputSchema: z.object({ path: z.string() }),
      execute: ({ path: file }) =>
        file === "a.png"
          ? { type: "content", value: [{ type: "text", text: "[Attachment prepared]" }, png] }
          : { success: false, error: `no such file: ${file}` },
    }),
    new_context: tool({
      inputSchema: z.object({}),
      execute: () => ({ success: true, status: "scheduled", message: "A new window starts." }),
    }),
    // As an MCP tool whose result carries an image answers (mcpResultTransform).
    viz_snapshot: tool({
      inputSchema: z.object({}),
      execute: () => ({ type: "content", value: [{ type: "text", text: "a snapshot" }, shot] }),
    }),
  };
  const bashOnly = (script: string) => ({
    script,
    display_name: "bridged",
    run_in_background: false,
    async_after_ms: 30_000,
  });

  it("carries the media of its successful attach_file calls and its new_context request", async () => {
    const { config } = setup({ bridge: true, tools });
    const script = [
      `xum tool attach_file --json '{"path":"a.png"}' > /dev/null`,
      `xum tool attach_file --json '{"path":"gone.png"}' > /dev/null 2>&1`,
      "xum tool new_context > /dev/null",
      "echo done",
    ].join("\n");

    const result = (await createBashTool(config).execute!(
      bashOnly(script),
      mockToolCallOptions
    )) as BashToolResult & { attachments?: unknown };

    expect(result.success ? result.output : result).toBe("done");
    expect(result.attachments).toEqual([png]);
    expect(bashResultRequestsNewContext(result)).toBe(true);
  });

  // Flat mode shows the model an MCP tool's image as soon as the call returns; bash-only sends it
  // with the result of the bash call that made the call, without a second attach_file call.
  it("carries the media of every call that ended in the foreground, except a --no-attach call's", async () => {
    const { dir, config } = setup({ bridge: true, tools });
    const script = [
      `cd ${dir}`,
      "xum tool viz_snapshot > attached.txt",
      "xum tool viz_snapshot --no-attach > kept.txt",
      `xum tool attach_file --json '{"path":"a.png"}' > /dev/null`,
    ].join("\n");

    const result = (await createBashTool(config).execute!(
      bashOnly(script),
      mockToolCallOptions
    )) as BashToolResult & { attachments?: unknown };

    expect(result.success).toBe(true);
    expect(result.attachments).toEqual([shot, png]);
    const printed = async (file: string) => fs.readFile(path.join(dir, file), "utf8");
    expect(await printed("attached.txt")).toContain("attached to this bash call's result");
    expect(await printed("kept.txt")).toMatch(/^a snapshot\n\[image\/png saved to \S+\]\n$/);
  });

  // The call's result went to the model when its shell exited, so the image of a call that a
  // process left running (`&`) makes later stays in the file the CLI saves. The line naming it
  // goes to the process's log, which the exit wake tells the model to read.
  it("a call from a process the script left running keeps its media in the file it saves", async () => {
    const { dir, config } = setup({ bridge: true, tools });
    const script = [
      `cd ${dir}`,
      "(while [ ! -f go ]; do sleep 0.05; done; xum tool viz_snapshot; echo $? > late-code) &",
    ].join("\n");

    const result = (await createBashTool(config).execute!(
      bashOnly(script),
      mockToolCallOptions
    )) as BashToolResult & { attachments?: unknown; log_path?: string };

    expect(result.success && "backgroundProcessId" in result).toBe(true);
    expect(result.attachments).toBeUndefined();
    await fs.writeFile(path.join(dir, "go"), "");
    expect(await waitForLine(path.join(dir, "late-code"))).toBe("0");
    expect(await fs.readFile(result.log_path ?? "", "utf8")).toMatch(
      /^a snapshot\n\[image\/png saved to \S+\]\n$/m
    );
  });

  it("a call moved to the background keeps what ended before the move; a later attach_file fails", async () => {
    const { dir, config } = setup({ bridge: true, tools });
    const attached = path.join(dir, "attached");
    config.hasQueuedMessages = () => existsSync(attached);
    const script = [
      `cd ${dir}`,
      `xum tool attach_file --json '{"path":"a.png"}' > /dev/null && touch attached`,
      "while [ ! -f go ]; do sleep 0.05; done",
      `xum tool attach_file --json '{"path":"a.png"}' > /dev/null 2>&1; echo $? > code`,
      // A later call's image stays in the file it saves, whose path it prints as before.
      "xum tool viz_snapshot > late.txt; echo $? > late-code",
    ].join("\n");

    const result = (await createBashTool(config).execute!(
      bashOnly(script),
      mockToolCallOptions
    )) as BashToolResult & { attachments?: unknown };

    expect(result.success && "backgroundProcessId" in result).toBe(true);
    expect(result.attachments).toEqual([png]);
    await fs.writeFile(path.join(dir, "go"), "");
    expect(await waitForLine(path.join(dir, "code"))).toBe("1");
    expect(await waitForLine(path.join(dir, "late-code"))).toBe("0");
    expect(await fs.readFile(path.join(dir, "late.txt"), "utf8")).toMatch(
      /^a snapshot\n\[image\/png saved to \S+\]\n$/
    );
  });
});
