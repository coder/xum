/**
 * `xum tool` as a model uses it: the shim on PATH runs this checkout's CLI against a bash call's
 * bridge, which serves the turn's real tools (Xum tools and an MCP stdio server).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { sanitizeMCPToolsForOpenAI } from "@/common/utils/tools/schemaSanitizer";
import { createMCPClient, type MCPClientHandle } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";
import { DisposableTempDir } from "@/node/services/tempDir";
import { createBashTool } from "@/node/services/tools/bash";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { createTodoReadTool, createTodoWriteTool } from "@/node/services/tools/todo";
import type { XumCliLaunch } from "./shim";
import { XumToolBridgeService } from "./xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};
const MCP_FIXTURE = path.join(REPO_ROOT, "tests/fixtures/mcp/bridge-tools-server.ts");

/** Calls that reached execute, by tool. */
const executed: Record<string, unknown[]> = {};

/** A zod tool whose schema has a default, an alias (preprocess) and a refinement. */
const paged = tool({
  description: "Reads a page.",
  inputSchema: z.preprocess(
    (value: unknown) => {
      if (typeof value !== "object" || value === null || !("file" in value)) return value;
      const { file, ...rest } = value as Record<string, unknown>;
      return { ...rest, path: file };
    },
    z
      .object({
        path: z.string(),
        limit: z.number().default(25),
        tags: z.array(z.string()).nullish(),
      })
      .refine((value) => value.path !== "/etc/shadow", { message: "not that one", path: ["path"] })
  ),
  execute: (input: unknown) => {
    (executed.paged ??= []).push(input);
    return { success: true, page: input };
  },
});

/** A tool with handle fields, as a flat tool that returns an ID to await might have. */
const spawnish = tool({
  description:
    "Starts a job and waits for it. With run_in_background=true it returns an ID at once; await it with task_await.\nThe job runs in the workspace.",
  inputSchema: z.object({
    prompt: z.string().describe("What to do."),
    run_in_background: z.boolean().nullish().describe("Return at once."),
    timeout_secs: z.number().nullish(),
  }),
  execute: (input: unknown) => {
    (executed.spawnish ??= []).push(input);
    return { success: true };
  },
});

const failing = tool({
  description: "Always fails.",
  inputSchema: z.object({}),
  execute: () => ({ success: false, error: "nothing to do" }),
});

let home: DisposableTempDir;
let work: DisposableTempDir;
let bridge: XumToolBridgeService;
let mcp: MCPClientHandle;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  home = new DisposableTempDir("xum-tool-cli-home");
  work = new DisposableTempDir("xum-tool-cli-work");
  const config = createTestToolConfig(work.path, { workspaceId: "ws-cli" });
  mcp = await createMCPClient({
    transport: new StdioClientTransport({
      command: process.execPath,
      args: [MCP_FIXTURE],
      stderr: "pipe",
    }),
  });
  // As getToolsForModel builds them for an OpenAI model: result transform, then the sanitized copy.
  const mcpTools = sanitizeMCPToolsForOpenAI(
    Object.fromEntries(
      Object.entries(wrapMCPTools(await mcp.tools())).map(([name, mcpTool]) => [
        `fixture_${name}`,
        mcpTool,
      ])
    )
  );
  const turnTools: Record<string, Tool> = {
    bash: createBashTool(config),
    todo_write: createTodoWriteTool(config),
    todo_read: createTodoReadTool(config),
    paged,
    spawnish,
    failing,
    ...mcpTools,
  };
  bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: SOURCE_CLI });
  const grant = await bridge
    .forTurn({ workspaceId: "ws-cli", messageId: "msg-1", turnTools: () => turnTools })
    .openCall("call-1");
  if (grant === null) throw new Error("expected a bridge grant");
  env = {
    ...process.env,
    ...grant.env,
    XUM_SCRATCH_DIR: work.path,
    PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
  };
});

afterAll(async () => {
  await bridge.stop();
  await mcp.close();
  work[Symbol.dispose]();
  home[Symbol.dispose]();
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function sh(script: string, stdin?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { env, cwd: work.path, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });
}

describe("xum tool", () => {
  test("list names the bridged tools with one-line summaries, and no bash or task handles", async () => {
    const run = await sh("xum tool list");
    expect(run.code).toBe(0);
    const names = run.stdout
      .split("\n")
      .map((line) => line.split(/\s+/)[0])
      .filter((name) => name !== "" && name !== "Run");
    expect(names).toEqual([
      "todo_write",
      "todo_read",
      "paged",
      "spawnish",
      "failing",
      "fixture_search",
      "fixture_labels",
      "fixture_explode",
      "fixture_snapshot",
    ]);
    expect(run.stdout).toContain("Search the fixture notes.");
    expect(run.stdout).not.toContain("Answers with the arguments");
  });

  test("--help shows the server's schema as flags, then --json and the exit codes", async () => {
    const run = await sh("xum tool fixture_search --help");
    expect(run.code).toBe(0);
    const flags = run.stdout.indexOf("--query <string> (required)");
    expect(flags).toBeGreaterThan(-1);
    expect(run.stdout).toContain("--limit <integer>  Most results. Limits: minimum 1.");
    expect(run.stdout).toMatch(/--tags <string>.*Repeat the flag/);
    expect(run.stdout).toContain("--exact, --no-exact");
    expect(run.stdout).toMatch(/--filter <JSON> .*"author"/);
    expect(run.stdout.indexOf("\n  --json <object|-|@file>")).toBeGreaterThan(flags);
  });

  test("MCP input from flags reaches the server, and stdout is the text the model sees", async () => {
    const run = await sh(
      `xum tool fixture_search --query "red fox" --tags a --tags b --limit 2 --no-exact --filter '{"author":"ann"}'`
    );
    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(run.stdout).toBe(
      'search got {"query":"red fox","tags":["a","b"],"limit":2,"exact":false,"filter":{"author":"ann"}}\n'
    );
  });

  test("--json takes the object inline, from stdin or from a file, and flags override it", async () => {
    const inline = await sh(`xum tool fixture_search --json '{"query":"a","limit":9}' --limit 3`);
    expect(inline.stdout).toBe('search got {"query":"a","limit":3}\n');

    const stdin = await sh("xum tool fixture_search --json -", '{"query":"from stdin"}');
    expect(stdin.stdout).toBe('search got {"query":"from stdin"}\n');

    await fs.writeFile(path.join(work.path, "input.json"), '{"labels":{"team":"core"}}');
    const file = await sh("xum tool fixture_labels --json @input.json");
    expect(file).toMatchObject({ code: 0, stdout: 'labels got {"labels":{"team":"core"}}\n' });
  });

  test("an MCP input the server's schema rejects exits 2 with JSON Pointers and a --help hint", async () => {
    const run = await sh("xum tool fixture_search --limit 0 --tags x");
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("/query: is required");
    expect(run.stderr).toContain("/limit: must be >= 1");
    expect(run.stderr).toContain("xum tool fixture_search --help");

    // A draft-07 schema is checked too, by the draft-07 validator.
    const draft07 = await sh(`xum tool fixture_labels --labels '{"team":7}'`);
    expect(draft07.code).toBe(2);
    expect(draft07.stderr).toContain("/labels/team: must be string");
  });

  test("a zod tool's own schema checks the input, and execute gets the parsed value", async () => {
    const bad = await sh(`xum tool paged --path /etc/shadow`);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("/path: not that one");

    const run = await sh(`xum tool paged --json '{"file":"notes.md"}' --tags x`);
    expect(run.code).toBe(0);
    // The alias became `path` and the default filled `limit`, as in a flat-mode call.
    expect(executed.paged?.at(-1)).toEqual({ path: "notes.md", limit: 25, tags: ["x"] });
    expect(JSON.parse(run.stdout)).toEqual({
      success: true,
      page: { path: "notes.md", limit: 25, tags: ["x"] },
    });
  });

  test("todo_write through the bridge writes the todo list that todo_read returns", async () => {
    const bad = await sh(`xum tool todo_write --todos '[{"content":"a","status":"later"}]'`);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("/todos/0/status");

    const write = await sh(
      `xum tool todo_write --todos '[{"content":"Read the code","status":"in_progress"}]'`
    );
    expect(write).toMatchObject({ code: 0, stdout: '{"success":true,"count":1}\n' });
    const read = await sh("xum tool todo_read --output json");
    expect(JSON.parse(read.stdout)).toMatchObject({
      todos: [{ content: "Read the code", status: "in_progress" }],
    });
  });

  test("handle fields are not served: --help drops them and their text, and --json refuses them", async () => {
    const help = await sh("xum tool spawnish --help");
    expect(help.stdout).toContain("Starts a job and waits for it.");
    expect(help.stdout).toContain("The job runs in the workspace.");
    expect(help.stdout).toContain("--prompt <string> (required)");
    expect(help.stdout).not.toMatch(/run_in_background|timeout_secs|task_await/);

    const refused = await sh(`xum tool spawnish --json '{"prompt":"x","run_in_background":true}'`);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("/run_in_background");
    expect(executed.spawnish).toBeUndefined();
  });

  test("a failed call prints its error on stderr and exits 1", async () => {
    const xum = await sh("xum tool failing");
    expect(xum).toMatchObject({ code: 1, stdout: "" });
    expect(xum.stderr).toContain("nothing to do");

    const mcpError = await sh("xum tool fixture_explode");
    expect(mcpError).toMatchObject({ code: 1, stdout: "" });
    expect(mcpError.stderr).toContain("explode: it blew up");
  });

  test("media parts are saved to files and their paths printed; --output json prints the whole result", async () => {
    const run = await sh("xum tool fixture_snapshot");
    expect(run.code).toBe(0);
    const saved = /\[image\/png saved to (.+)\]/.exec(run.stdout)?.[1];
    expect(run.stdout.startsWith("a snapshot\n")).toBe(true);
    expect(saved).toBeDefined();
    const bytes = await fs.readFile(saved ?? "");
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");

    const json = await sh("xum tool fixture_search --query q --output json");
    expect(JSON.parse(json.stdout)).toMatchObject({
      structuredContent: { received: { query: "q" } },
    });
  });

  test("usage errors exit 2: an unknown tool, an unknown flag, a bad --json", async () => {
    const unknownTool = await sh("xum tool bash --help");
    expect(unknownTool.code).toBe(2);
    expect(unknownTool.stderr).toContain("xum tool list");

    const unknownFlag = await sh("xum tool fixture_search --query q --colour red");
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain("unknown flag --colour");

    const badJson = await sh("xum tool fixture_search --json '{nope'");
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain("--json is not JSON");
  });
});
