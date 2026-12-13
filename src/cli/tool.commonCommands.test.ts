import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Tool, ToolExecutionOptions } from "ai";
import { Config } from "@/node/config";
import { MemoryMetaService } from "@/node/services/memoryMeta";
import { MemoryService } from "@/node/services/memoryService";
import {
  buildSystemMessageFromSources,
  COMMON_XUM_TOOLS,
  type CommonXumTool,
} from "@/node/services/systemMessage";
import { DisposableTempDir } from "@/node/services/tempDir";
import { createAgentSkillReadTool } from "@/node/services/tools/agent_skill_read";
import { createMemoryTool, memoryScopeContextFromToolConfig } from "@/node/services/tools/memory";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskListTool } from "@/node/services/tools/task_list";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { createTodoWriteTool } from "@/node/services/tools/todo";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import type { XumCliLaunch } from "@/node/services/xumToolBridge/shim";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};

/** The bash-only tools, as a bash-only turn builds them. */
const FACTORIES: Record<CommonXumTool, ToolFactory> = {
  agent_skill_read: createAgentSkillReadTool,
  memory: createMemoryTool,
  task: createTaskTool,
  task_list: createTaskListTool,
  task_send_message: createTaskSendMessageTool,
  todo_write: createTodoWriteTool,
};

/**
 * These need a TaskService, which this test has none of, so their execute only takes the input
 * the CLI and the bridge passed on, and answers as a task that completed. Their own execute
 * needs no field the schema leaves optional.
 */
const RECORDED_ONLY: ReadonlySet<CommonXumTool> = new Set([
  "task",
  "task_list",
  "task_send_message",
]);

/** What an agent puts for each placeholder of a command. */
const SAMPLES: Readonly<Record<string, string>> = {
  skill: "sample-skill",
  scope: "workspace",
  name: "notes",
  summary: "Facts",
  text: "Notes",
  id: "explore",
  role: "Reader",
};

let home: DisposableTempDir;
let work: DisposableTempDir;
let bridge: XumToolBridgeService;
let env: NodeJS.ProcessEnv;
let memoryService: MemoryService;
let config: ToolConfiguration;
const called: string[] = [];

function recording(name: CommonXumTool, real: Tool): Tool {
  return {
    ...real,
    execute: (input: unknown, options: ToolExecutionOptions<unknown>) => {
      called.push(name);
      return RECORDED_ONLY.has(name)
        ? Promise.resolve({ status: "completed", taskId: "task-1", reportMarkdown: "Done." })
        : (real.execute!(input, options) as Promise<unknown>);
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
    memoryService,
    memoryAccess: {
      global: "readwrite",
      project: "readwrite",
      workspace: "readwrite",
      session: "readwrite",
    },
  };
  const tools = Object.fromEntries(
    COMMON_XUM_TOOLS.map((name) => [name, recording(name, FACTORIES[name](config))])
  );
  bridge = new XumToolBridgeService({ xumHome: home.path, cliLaunch: SOURCE_CLI });
  const turn = bridge.forTurn({ workspaceId: "ws-common", messageId: "msg-1", agentId: "exec" });
  turn.publishTools(tools);
  const grant = await turn.bash.openCall("call-1");
  if (grant === null) throw new Error("expected a bridge grant");
  env = {
    ...process.env,
    ...grant.env,
    PATH: `${grant.pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
  };
});

afterAll(async () => {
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
      { toolMode: "bashOnly", commonXumTools: COMMON_XUM_TOOLS }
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
    expect([...new Set(called)].sort()).toEqual([...COMMON_XUM_TOOLS].sort());
    // The note the memory example writes shows in the memory index with a description.
    const index = await memoryService.listIndexEntries(memoryScopeContextFromToolConfig(config));
    expect(index.map((entry) => entry.description)).toEqual([SAMPLES.summary]);
  });
});
