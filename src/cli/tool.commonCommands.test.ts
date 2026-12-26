import { shellQuote } from "@/common/utils/shell";
import { bridgedToolKey } from "@/node/services/xumToolBridge/bridgedTools";
import { serveTestTools } from "@/node/services/xumToolBridge/workspaceTool.testHarness";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Tool, ToolExecutionOptions } from "ai";
import { Config } from "@/node/config";
import { MemoryMetaService } from "@/node/services/memoryMeta";
import { MemoryService } from "@/node/services/memoryService";
import { buildSystemMessageFromSources, commonXumToolsOf } from "@/node/services/systemMessage";
import { DisposableTempDir } from "@/node/services/tempDir";
import { createAgentSkillReadTool } from "@/node/services/tools/agent_skill_read";
import { createMemoryTool, memoryScopeContextFromToolConfig } from "@/node/services/tools/memory";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTaskStopTool } from "@/node/services/tools/task_stop";
import type { TaskService } from "@/node/services/taskService";
import { createTaskListTool } from "@/node/services/tools/task_list";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { createPullRequestTool } from "@/node/services/tools/pull_request";
import { createSetBudgetTool } from "@/node/services/tools/set_budget";
import { createTodoWriteTool } from "@/node/services/tools/todo";
import { WorkBudget } from "@/node/services/workBudget";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { nodeClock } from "@/node/utils/hostClock";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { XumCliLaunch } from "@/node/services/xumToolBridge/shim";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};

/** The bash-only tools, as a bash-only turn builds them. */
const FACTORIES = {
  agent_skill_read: createAgentSkillReadTool,
  memory: createMemoryTool,
  job_list: createTaskListTool,
  todo_write: createTodoWriteTool,
  pull_request: createPullRequestTool,
  set_budget: createSetBudgetTool,
};

const commonTools = commonXumToolsOf(Object.keys(FACTORIES));

/** What an agent puts for each placeholder of a command. */
const SAMPLES: Readonly<Record<string, string>> = {
  skill: "sample-skill",
  scope: "workspace",
  name: "notes",
  summary: "Facts",
  text: "Notes",
  url: "https://github.com/coder/xum/pull/1",
};

let home: DisposableTempDir;
let work: DisposableTempDir;
let bridge: XumToolBridgeService;
let endpoint: ReturnType<typeof serveTestTools>;
let env: NodeJS.ProcessEnv;
let memoryService: MemoryService;
let config: ToolConfiguration;
let jobs: BackgroundProcessManager;
const called: string[] = [];

function recording(name: string, real: Tool): Tool {
  return {
    ...real,
    execute: (input: unknown, options: ToolExecutionOptions<unknown>) => {
      called.push(name);
      return real.execute!(input, options) as Promise<unknown>;
    },
  };
}

beforeAll(async () => {
  home = new DisposableTempDir("xum-tool-common-home");
  work = new DisposableTempDir("xum-tool-common-work");
  const skillDir = path.join(work.path, ".mux", "skills", SAMPLES.skill);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: ${SAMPLES.skill}\ndescription: A sample.\n---\nBody\n`
  );
  memoryService = new MemoryService(new Config(home.path), new MemoryMetaService(home.path));
  jobs = new BackgroundProcessManager(home.path);
  config = {
    ...createTestToolConfig(work.path, {
      workspaceId: "ws-common",
      xumScope: {
        type: "project",
        xumHome: home.path,
        projectRoot: work.path,
        projectStorageAuthority: "host-local",
      },
    }),
    bashVariant: "bashOnly",
    backgroundProcessManager: jobs,
    // Job commands must not need to walk a task tree.
    taskService: {} as unknown as TaskService,
    memoryService,
    workspacePullRequestService: {
      getPullRequests: () => [],
      updatePullRequests: (_workspaceId, _action, url) =>
        Promise.resolve({ success: true, data: [url] }),
    },
    workBudget: {
      budget: new WorkBudget({
        workspaceId: "ws-common",
        workspaceSessionDir: work.path,
        files: nodeSessionFiles,
        usage: {
          getSessionUsage: () => Promise.resolve(undefined),
          getOpenSubagentUsage: () => Promise.resolve({ children: {} }),
        },
        clock: nodeClock,
      }),
      enforced: false,
      startedByUser: true,
      modelPriced: true,
      outputUsdPerToken: null,
    },
    memoryAccess: {
      global: "readwrite",
      project: "readwrite",
      workspace: "readwrite",
      session: "readwrite",
    },
  };
  const tools = Object.fromEntries(
    Object.entries(FACTORIES).map(([name, factory]) => [
      bridgedToolKey(name),
      recording(name, factory(config)),
    ])
  );
  bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: SOURCE_CLI });
  endpoint = serveTestTools(bridge, home.path);
  const turn = bridge.forTurn({ workspaceId: "ws-common", messageId: "msg-1", agentId: "exec" });
  turn.publishTools({
    ...tools,
    task_await: createTaskAwaitTool(config),
    task_stop: createTaskStopTool(config),
  });
  const grant = await turn.bash.openCall("call-1");
  if (grant === null) throw new Error("expected a bridge grant");
  env = {
    ...process.env,
    ...grant.env,
    PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
  };
});

afterAll(async () => {
  endpoint.close();
  await bridge.stop();
  work[Symbol.dispose]();
  home[Symbol.dispose]();
});

function sh(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { env, cwd: work.path, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

describe("the bash-only prompt's common xum tool commands", () => {
  // The prompt tells agents these commands run as written, so they skip --help: a flag a tool
  // does not take, or a field its call needs, would cost a failed call instead.
  test("each runs as written against the tool a bash-only turn builds", async () => {
    const { systemMessage } = buildSystemMessageFromSources(
      {
        id: "ws-common",
        name: "ws-common",
        projectName: "project",
        projectPath: work.path,
        runtimeConfig: { type: "local" },
      },
      { global: [], context: [] },
      work.path,
      undefined,
      undefined,
      { toolMode: "bashOnly", commonXumTools: commonTools }
    );
    const commands = [...systemMessage.matchAll(/`(xum tool [a-z_]+[^`]*)`/g)]
      .map((match) => match[1])
      .filter((command) => command !== "xum tool list");
    for (const command of commands) {
      const filled = command.replace(/<([a-z]+)>/g, (_, placeholder: string) => {
        const sample = SAMPLES[placeholder];
        if (sample === undefined) throw new Error(`no sample for <${placeholder}> in ${command}`);
        return sample;
      });
      const before = called.length;
      const run = await sh(filled);
      expect({ command, code: run.code, stderr: run.stderr }).toEqual({
        command,
        code: 0,
        stderr: "",
      });
      expect(called.slice(before)).toEqual([command.split(" ")[2]]);
    }
    // Every common tool's command ran.
    expect([...new Set(called)].sort()).toEqual([...commonTools].sort());
    // The note the memory example writes shows in the memory index with a description.
    const index = await memoryService.listIndexEntries(memoryScopeContextFromToolConfig(config));
    expect(index.map((entry) => entry.description)).toEqual([SAMPLES.summary]);
  });
});

test("the CLI lists, reads and stops a local job without exposing flat task commands", async () => {
  const job = await jobs.spawn(config.runtime, "ws-common", "echo ready; exec sleep 60", {
    cwd: work.path,
    displayName: "worker",
  });
  if (!job.success) throw new Error(job.error);
  const id = job.processId;
  const jobId = `bash:${id}`;
  const read = async (command: string) => {
    const result = await sh(`xum tool ${command} --output json`);
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as unknown;
  };
  try {
    expect(await read("job_list")).toMatchObject({ jobs: [{ jobId, status: "running" }] });
    expect(await read(`job_await --job_ids ${shellQuote(jobId)} --timeout_secs 5`)).toMatchObject({
      results: [{ jobId, status: "running", output: "ready" }],
    });
    expect((await sh(`xum tool task_stop --task_ids ${shellQuote(jobId)}`)).code).not.toBe(0);
    expect(await read(`job_stop --job_ids ${shellQuote(jobId)}`)).toMatchObject({
      results: [{ jobId, status: "stopped", stoppedJobIds: [jobId] }],
    });
    expect(await read("job_list")).toEqual({ jobs: [] });
  } finally {
    await jobs.terminate(id, { monitorDisposition: "discard" });
  }
}, 20000);
