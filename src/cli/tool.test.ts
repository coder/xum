import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import { sanitizeMCPToolsForOpenAI } from "@/common/utils/tools/schemaSanitizer";
import { createMCPClient, type MCPClientHandle } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";
import { DisposableTempDir } from "@/node/services/tempDir";
import { applyToolPolicyAndGrants } from "@/node/services/toolAssembly";
import { createFileEditInsertTool } from "@/node/services/tools/file_edit_insert";
import { createFileEditReplaceStringTool } from "@/node/services/tools/file_edit_replace_string";
import { createFileReadTool } from "@/node/services/tools/file_read";
import { createBashTool } from "@/node/services/tools/bash";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { createTodoReadTool, createTodoWriteTool } from "@/node/services/tools/todo";
import { main } from "./tool";
import { bridgedCallOf } from "@/node/services/xumToolBridge/bridgedCall";
import type { XumCliLaunch } from "@/node/services/xumToolBridge/shim";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};
const MCP_FIXTURE = path.join(REPO_ROOT, "tests/fixtures/mcp/bridge-tools-server.ts");

const executed: Record<string, unknown[]> = {};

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

const spawnish = tool({
  description: "Starts a job and waits for it.",
  inputSchema: z.object({
    prompt: z.string().describe("What to do."),
    timeout_secs: z.number().nullish().describe("How long the job may run."),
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

/** Answers as the task tools do: a status, with failures among them. */
const retitle = tool({
  description: "Retitles a task.",
  inputSchema: z.object({ task_id: z.string() }),
  execute: ({ task_id }: { task_id: string }) =>
    task_id === "missing" ? { status: "not_found", taskId: task_id } : { status: "retitled" },
});

/** Answers per target, as task_workspace_lifecycle and task_remove do. */
const ARCHIVE_STATUSES: Record<string, string> = {
  missing: "not_found",
  // Still running, so not archived or removed.
  running: "active",
  blocked: "requires_archive",
};
const archive = tool({
  description: "Archives tasks.",
  inputSchema: z.object({ task_ids: z.array(z.string()) }),
  execute: ({ task_ids }: { task_ids: string[] }) => ({
    results: task_ids.map((taskId) => ({ taskId, status: ARCHIVE_STATUSES[taskId] ?? "archived" })),
  }),
});

/** Answers as set_goal does: a top-level `active` status is a success, not a running target. */
const goal = tool({
  description: "Sets a goal.",
  inputSchema: z.object({}),
  execute: () => ({ success: true, status: "active" }),
});

/** Waits in line for a slot, telling its CLI each place, until the test lets it start. */
const queued = Promise.withResolvers<void>();
const waitsInLine = tool({
  description: "Waits in line, then starts.",
  inputSchema: z.object({}),
  execute: async (_input, options) => {
    const call = bridgedCallOf(options);
    call?.notice?.("2nd in line");
    call?.notice?.("1st in line");
    await queued.promise;
    return { success: true, started: true };
  },
});

const throwing = tool({
  description: "Always throws.",
  inputSchema: z.object({}),
  execute: (): Promise<{ success: boolean }> => Promise.reject(new Error("the disk is gone")),
});

let home: DisposableTempDir;
let work: DisposableTempDir;
let bridge: XumToolBridgeService;
let mcp: MCPClientHandle;
let env: NodeJS.ProcessEnv;
let todoWrite: Tool;

beforeAll(async () => {
  home = new DisposableTempDir("xum-tool-cli-home");
  work = new DisposableTempDir("xum-tool-cli-work");
  const config = createTestToolConfig(work.path, { workspaceId: "ws-cli" });
  todoWrite = createTodoWriteTool(config);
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
  // As `xum run` disables todo_write: the turn still advertises it, as a stub that refuses.
  const policy = [{ regex_match: "denied", action: "disable" as const }];
  const assembled = applyToolPolicyAndGrants({
    allTools: { denied: paged, paged },
    effectiveToolPolicy: policy,
    switchableAgentToolPolicies: [[]],
    callerToolPolicy: policy,
    activeAgentId: "exec",
  });
  const turnTools: Record<string, Tool> = {
    ...assembled,
    bash: createBashTool(config),
    file_read: createFileReadTool(config),
    file_edit_insert: createFileEditInsertTool(config),
    file_edit_replace_string: createFileEditReplaceStringTool(config),
    todo_write: todoWrite,
    todo_read: createTodoReadTool(config),
    paged,
    spawnish,
    failing,
    retitle,
    archive,
    goal,
    throwing,
    waits_in_line: waitsInLine,
    ...mcpTools,
  };
  bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: SOURCE_CLI });
  const turn = bridge.forTurn({ workspaceId: "ws-cli", messageId: "msg-1", agentId: "exec" });
  turn.publishTools(turnTools);
  const grant = await turn.bash.openCall("call-1");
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

/** The same CLI in this process, so its code counts toward coverage. */
async function xum(args: string[], stdin = "", cliEnv: NodeJS.ProcessEnv = env): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const code = await main(args, cliEnv, {
    stdout: { write: (text: string) => ((stdout += text), true) },
    stderr: { write: (text: string) => ((stderr += text), true) },
    stdin: [Buffer.from(stdin)],
  });
  return { code, stdout, stderr };
}

describe("xum tool", () => {
  test("list names the bridged tools by name with one-line summaries, and no bash or task handles", async () => {
    const run = await sh("xum tool list");
    expect(run.code).toBe(0);
    const names = run.stdout
      .split("\n")
      .map((line) => line.split(/\s+/)[0])
      .filter((name) => name !== "" && name !== "Run");
    expect(names).toEqual([
      "archive",
      "failing",
      "file_edit_insert",
      "file_edit_replace_string",
      "file_read",
      "fixture_explode",
      "fixture_labels",
      "fixture_match",
      "fixture_search",
      "fixture_snapshot",
      "goal",
      "paged",
      "retitle",
      "spawnish",
      "throwing",
      "todo_read",
      "todo_write",
      "waits_in_line",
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
    // A value that reads like --help is still the tool's input.
    expect((await xum(["fixture_search", "--query", "--help"])).stdout).toBe(
      'search got {"query":"--help"}\n'
    );
  });

  test("--json takes the object inline, from stdin or from a file, and flags override it", async () => {
    const inline = await xum([
      "fixture_search",
      "--json",
      '{"query":"a","limit":9}',
      "--limit",
      "3",
    ]);
    expect(inline.stdout).toBe('search got {"query":"a","limit":3}\n');

    const stdin = await xum(["fixture_search", "--json", "-"], '{"query":"from stdin"}');
    expect(stdin.stdout).toBe('search got {"query":"from stdin"}\n');

    const file = path.join(work.path, "input.json");
    await fs.writeFile(file, '{"labels":{"team":"core"}}');
    const fromFile = await xum(["fixture_labels", "--json", `@${file}`]);
    expect(fromFile).toMatchObject({ code: 0, stdout: 'labels got {"labels":{"team":"core"}}\n' });
  });

  test("an MCP input the server's schema rejects exits 2 with JSON Pointers and a --help hint", async () => {
    const run = await xum(["fixture_search", "--limit", "0", "--tags", "x"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("/query: is required");
    expect(run.stderr).toContain("/limit: must be >= 1");
    expect(run.stderr).toContain("xum tool fixture_search --help");

    const draft07 = await xum(["fixture_labels", "--labels", '{"team":7}']);
    expect(draft07.code).toBe(2);
    expect(draft07.stderr).toContain("/labels/team: must be string");
  });

  test("a schema with a server's regex gets no host check: the server checks its own input", async () => {
    // Backtracking: run on the backend's event loop, this input would stall it for minutes.
    const word = `${"a".repeat(40)}!`;
    const run = await xum(["fixture_match", "--json", JSON.stringify({ word })]);
    expect(run).toMatchObject({ code: 0, stdout: `match got {"word":"${word}"}\n` });
    // With only the regexes dropped, the schema's `not: {}` would reject every word.
    expect(await xum(["fixture_match", "--json", '{"word":"c"}'])).toMatchObject({ code: 0 });
  });

  test("a zod tool's own schema checks the input, and execute gets the parsed value", async () => {
    const bad = await xum(["paged", "--path", "/etc/shadow"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("/path: not that one");

    const run = await xum(["paged", "--json", '{"file":"notes.md"}', "--tags", "x"]);
    expect(run.code).toBe(0);
    expect(executed.paged?.at(-1)).toEqual({ path: "notes.md", limit: 25, tags: ["x"] });
    expect(JSON.parse(run.stdout)).toEqual({
      success: true,
      page: { path: "notes.md", limit: 25, tags: ["x"] },
    });
  });

  test("file commands read and edit the same workspace file through the CLI", async () => {
    const file = path.join(work.path, "sample.txt");
    await fs.writeFile(file, "first\n");
    const read = await xum(["file_read", "--path", file]);
    expect(read.stdout).toContain("first");
    const replace = await xum([
      "file_edit_replace_string",
      "--path",
      file,
      "--old_string",
      "first",
      "--new_string",
      "second",
    ]);
    expect(replace.code).toBe(0);
    const insert = await xum([
      "file_edit_insert",
      "--path",
      file,
      "--insert_before",
      "second",
      "--content",
      "first\n",
    ]);
    expect(insert.code).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe("first\nsecond\n");
  });

  test("todo_read reads the list a bridged todo_write wrote", async () => {
    const wrote = await xum([
      "todo_write",
      "--json",
      JSON.stringify({ todos: [{ content: "Read the code", status: "in_progress" }] }),
    ]);
    expect(wrote.code).toBe(0);
    const read = await xum(["todo_read", "--output", "json"]);
    expect(JSON.parse(read.stdout)).toMatchObject({
      todos: [{ content: "Read the code", status: "in_progress" }],
    });
  });

  test("a tool's fields are served as declared", async () => {
    const help = await xum(["spawnish", "--help"]);
    expect(help.stdout).toContain("--prompt <string> (required)");
    expect(help.stdout).toContain("--timeout_secs <number>");

    const ran = await xum(["spawnish", "--json", '{"prompt":"x","timeout_secs":5}']);
    expect(ran.code).toBe(0);
    expect(executed.spawnish).toEqual([{ prompt: "x", timeout_secs: 5 }]);
  });

  test("a failed call prints its error on stderr and exits 1", async () => {
    const failed = await xum(["failing"]);
    expect(failed).toMatchObject({ code: 1, stdout: "" });
    expect(failed.stderr).toContain("nothing to do");

    expect((await xum(["list"])).stdout).not.toContain("denied");
    const denied = await xum(["denied", "--path", "a.md"]);
    expect(denied).toMatchObject({ code: 1, stdout: "" });
    expect(denied.stderr).toContain("Tool 'denied' is disabled for this turn.");

    const thrown = await xum(["throwing"]);
    expect(thrown).toMatchObject({ code: 1, stdout: "", stderr: "the disk is gone\n" });

    const mcpError = await xum(["fixture_explode"]);
    expect(mcpError).toMatchObject({ code: 1, stdout: "" });
    expect(mcpError.stderr).toContain("explode: it blew up");

    const missing = await xum(["retitle", "--task-id", "missing"]);
    expect(missing).toMatchObject({ code: 1, stdout: "" });
    expect(missing.stderr).toContain("not_found");
    expect(await xum(["retitle", "--task-id", "t1"])).toMatchObject({ code: 0, stderr: "" });

    const partly = await xum(["archive", "--task-ids", "t1", "--task-ids", "missing"]);
    expect(partly).toMatchObject({ code: 1, stdout: "" });
    expect(partly.stderr).toContain("not_found");
    expect(await xum(["archive", "--task-ids", "t1"])).toMatchObject({ code: 0, stderr: "" });

    // A target the tool left in place (still running, or blocked on a step first) is not done.
    for (const notDone of ["running", "blocked"]) {
      const kept = await xum(["archive", "--task-ids", "t1", "--task-ids", notDone]);
      expect(kept).toMatchObject({ code: 1, stdout: "" });
      expect(kept.stderr).toContain(ARCHIVE_STATUSES[notDone]);
    }
    expect(await xum(["goal"])).toMatchObject({ code: 0, stderr: "" });
  });

  test("a call's notices print on stderr while it still runs, then its answer on stdout", async () => {
    const stderr: string[] = [];
    let stdout = "";
    const exit = main(["waits_in_line"], env, {
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => (stderr.push(text), true) },
      stdin: [],
    });
    for (let tries = 0; stderr.length < 2 && tries < 300; tries++) await Bun.sleep(10);
    const whileWaiting = { stderr: [...stderr], stdout };
    queued.resolve();

    expect(await exit).toBe(0);
    expect(whileWaiting).toEqual({
      stderr: ["xum tool waits_in_line: 2nd in line\n", "xum tool waits_in_line: 1st in line\n"],
      stdout: "",
    });
    expect(stdout).toContain("started");
    expect(stderr).toHaveLength(2);
  });

  test("media parts are saved to files and their paths printed; --output json prints what the model sees", async () => {
    const run = await xum(["fixture_snapshot"]);
    expect(run.code).toBe(0);
    const saved = /\[image\/png saved to (\S+)/.exec(run.stdout)?.[1];
    expect(run.stdout.startsWith("a snapshot\n")).toBe(true);
    expect(saved).toBeDefined();
    const bytes = await fs.readFile(saved ?? "");
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    // This call's bash call is still in the foreground, so the image also goes with its result.
    expect(run.stdout).toContain("attached to this bash call's result");
    const kept = await xum(["fixture_snapshot", "--no-attach"]);
    expect(kept.code).toBe(0);
    expect(kept.stdout).toMatch(/^a snapshot\n\[image\/png saved to \S+\]\n$/);

    // The model gets the content parts; structuredContent is for an MCP App's view.
    const json = await xum(["fixture_search", "--query", "q", "--output", "json"]);
    expect(JSON.parse(json.stdout)).toEqual([{ type: "text", text: 'search got {"query":"q"}' }]);
  });

  test("usage errors exit 2: an unknown tool, an unknown flag, a bad --json", async () => {
    const unknownTool = await xum(["bash", "--help"]);
    expect(unknownTool.code).toBe(2);
    expect(unknownTool.stderr).toContain("xum tool list");

    const unknownFlag = await xum(["fixture_search", "--query", "q", "--colour", "red"]);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain("unknown flag --colour");

    const badJson = await xum(["fixture_search", "--json", "{nope"]);
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain("--json is not JSON");

    expect((await xum([])).code).toBe(2);
    expect((await xum(["list", "extra"])).code).toBe(2);
  });

  test("a token serves only the tools of its own agent's turns", async () => {
    const run = async (grantEnv: Record<string, string> | undefined, args: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await main(
        args,
        { ...env, ...grantEnv },
        {
          stdout: { write: (text: string) => ((stdout += text), true) },
          stderr: { write: (text: string) => ((stderr += text), true) },
          stdin: [],
        }
      );
      return { code, stdout, stderr };
    };
    const explore = bridge.forTurn({
      workspaceId: "ws-agents",
      messageId: "m1",
      agentId: "explore",
    });
    explore.publishTools({ paged });
    const exploreCall = await explore.bash.openCall("explore-call");
    expect((await run(exploreCall?.env, ["list"])).stdout).toContain("paged");

    const exec = bridge.forTurn({ workspaceId: "ws-agents", messageId: "m2", agentId: "exec" });
    exec.publishTools({ paged, failing });
    const leftover = await run(exploreCall?.env, ["paged", "--path", "a.md"]);
    expect(leftover.code).toBe(1);
    expect(leftover.stderr).toContain("ran under the explore agent");
    expect(leftover.stderr).toContain("now runs exec");
    expect((await run(exploreCall?.env, ["list"])).code).toBe(1);

    const execCall = await exec.bash.openCall("exec-call");
    expect((await run(execCall?.env, ["list"])).stdout).toContain("failing");
  });

  test("a revoked token fails every command with exit 1", async () => {
    const turn = bridge.forTurn({ workspaceId: "ws-revoked", messageId: "msg-2", agentId: "exec" });
    turn.publishTools({ failing });
    const grant = await turn.bash.openCall("call-2");
    bridge.revokeWorkspace("ws-revoked");
    let stderr = "";
    const code = await main(
      ["list"],
      { ...env, ...grant?.env },
      {
        stdout: { write: () => true },
        stderr: { write: (text: string) => ((stderr += text), true) },
        stdin: [],
      }
    );
    expect(code).toBe(1);
    expect(stderr).toContain("revoked");
  });
});

describe("xum tool against a bridge stand-in", () => {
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

  function listen(server: http.Server): Promise<number> {
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  }

  function bridgeEnv(url: string): NodeJS.ProcessEnv {
    return { [XUM_TOOL_URL_ENV]: url, [XUM_TOOL_TOKEN_ENV]: "xumtool_test" };
  }

  async function bridgeAnswering(
    status: number,
    body: string
  ): Promise<{ env: NodeJS.ProcessEnv; received: Received[] }> {
    const received: Received[] = [];
    const server = http.createServer((req, res) => {
      received.push({
        method: req.method,
        path: req.url,
        authorization: req.headers.authorization,
      });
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

  test("posts the operation with the call's token and prints its result as JSON", async () => {
    const stand = await bridgeAnswering(200, JSON.stringify({ ok: true, result: { id: "ws-a" } }));
    const { code, stdout } = await xum(["whoami"], "", stand.env);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ id: "ws-a" });
    expect(stand.received).toEqual([
      { method: "POST", path: "/workspaces/ws-a/whoami", authorization: "Bearer xumtool_test" },
    ]);
  });

  test("exits 1 with the bridge's reason when it refuses the call", async () => {
    const reason = "the token was revoked";
    const stand = await bridgeAnswering(
      401,
      JSON.stringify({ ok: false, error: { message: reason } })
    );
    const { code, stdout, stderr } = await xum(["whoami"], "", stand.env);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(reason);
  });

  test("exits 1 with the HTTP status when the answer is not JSON", async () => {
    const stand = await bridgeAnswering(502, "Bad Gateway");
    const { code, stderr } = await xum(["list"], "", stand.env);
    expect(code).toBe(1);
    expect(stderr).toContain("502");
  });

  test("exits 1 when the bridge cannot be reached or is not configured", async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const unreachable = await xum(
      ["list"],
      "",
      bridgeEnv(`http://127.0.0.1:${port}/workspaces/ws`)
    );
    expect(unreachable.code).toBe(1);
    expect(unreachable.stdout).toBe("");

    const outsideBash = await xum(["list"], "", {});
    expect(outsideBash.code).toBe(1);
    expect(outsideBash.stdout).toBe("");
  });

  test("help exits 0 on stdout; a missing operation or extra arguments are usage errors", async () => {
    const help = await xum(["--help"], "", {});
    expect(help.code).toBe(0);
    expect(help.stdout).not.toBe("");
    for (const args of [[], ["whoami", "extra"], ["--verbose"]]) {
      const usage = await xum(args, "", {});
      expect({ args, code: usage.code, stdout: usage.stdout }).toEqual({
        args,
        code: 2,
        stdout: "",
      });
    }
  });
});
