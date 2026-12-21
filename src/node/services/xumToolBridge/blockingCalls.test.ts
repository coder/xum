import { serveTestTools } from "@/node/services/xumToolBridge/workspaceTool.testHarness";
/**
 * Blocking `xum tool` calls end to end (bash-only experiment): the real CLI through the shim, a
 * bridge with a side log, and a workflow_run stand-in that behave as the bridged tool
 * does (bridgedCall.ts): it records what they start, wait, and stop it when the call aborts. The
 * abort here is a revoked trace: Bun's node:http server reports no closed connection, so a CLI
 * process that dies is checked under Node (xumToolBridgeService.disconnect.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tool, type Tool } from "ai";
import { z } from "zod";
import type { BridgeCallRecord } from "@/common/types/stream";
import { DisposableTempDir } from "@/node/services/tempDir";
import { readBridgeCalls } from "./bridgeCallLog";
import { bridgedCallOf } from "./bridgedCall";
import type { XumCliLaunch } from "./shim";
import { XumToolBridgeService } from "./xumToolBridgeService";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const SOURCE_CLI: XumCliLaunch = {
  execPath: process.execPath,
  entry: path.join(REPO_ROOT, "src/cli/index.ts"),
  electron: false,
};
const WORKSPACE = "ws-blocking";

/** What the stand-ins did, by the prompt or script each call named. */
const stopped: string[] = [];
type Resolvers = ReturnType<typeof Promise.withResolvers<string>>;
const reports = new Map<string, Resolvers>();

function reportFor(name: string): Resolvers {
  let report = reports.get(name);
  if (report === undefined) {
    report = Promise.withResolvers<string>();
    reports.set(name, report);
  }
  return report;
}

/** Waits for `name`'s report, or until the call aborts, which "stops" what it started. */
async function blockOn(name: string, signal: AbortSignal | undefined): Promise<string> {
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => {
      stopped.push(name);
      reject(new Error("Interrupted"));
    };
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop);
  });
  return await Promise.race([reportFor(name).promise, aborted]);
}

const workflowRun = tool({
  description: "Runs a workflow and waits for it.",
  inputSchema: z.object({ script_path: z.string() }),
  execute: async ({ script_path }, options) => {
    await bridgedCallOf(options)?.started({ kind: "workflow_run", runId: `run-${script_path}` });
    if (script_path === "throws.js") {
      // As the real tool returns a run whose script threw: the error is in the run's events.
      return {
        status: "failed",
        runId: `run-${script_path}`,
        result: null,
        run: { events: [{ sequence: 1, type: "error", message: "boom: the script threw" }] },
      };
    }
    const result = await blockOn(script_path, options.abortSignal);
    return { status: "completed", runId: `run-${script_path}`, result };
  },
});

const remember = tool({
  description: "Remembers a title.",
  inputSchema: z.object({ title: z.string() }),
  execute: ({ title }) => ({
    success: true,
    title,
    ui_only: { notify: { notifiedVia: "browser" } },
  }),
});

let home: DisposableTempDir;
let bridge: XumToolBridgeService;
let endpoint: ReturnType<typeof serveTestTools>;
let env: NodeJS.ProcessEnv;
let sessionDir: string;
const live: BridgeCallRecord[] = [];
const liveListeners = new Set<() => void>();

beforeAll(async () => {
  home = new DisposableTempDir("xum-tool-blocking");
  const sessionsDir = path.join(home.path, "sessions");
  sessionDir = path.join(sessionsDir, WORKSPACE);
  await fs.mkdir(sessionDir, { recursive: true });
  bridge = new XumToolBridgeService({
    xumHome: home.path,
    sideLog: { sessionsDir },
    cliLaunch: SOURCE_CLI,
  });
  endpoint = serveTestTools(bridge, home.path);
  const turn = bridge.forTurn({
    workspaceId: WORKSPACE,
    messageId: "msg-1",
    agentId: "exec",
    emitBridgeCall: (record) => {
      live.push(record);
      for (const listener of [...liveListeners]) listener();
    },
  });
  const tools: Record<string, Tool> = { workflow_run: workflowRun, remember };
  turn.publishTools(tools);
  const grant = await turn.bash.openCall("bash-1");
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
  home[Symbol.dispose]();
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function sh(script: string, grantEnv?: Readonly<Record<string, string>>): { done: Promise<Run> } {
  const child = spawn("bash", ["-c", script], {
    cwd: home.path,
    env: { ...env, ...grantEnv },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const done = new Promise<Run>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { done };
}

async function callsOf(toolName: string): Promise<BridgeCallRecord[]> {
  return (await readBridgeCalls(sessionDir)).filter((call) => call.toolName === toolName);
}

/** Resolves once `count` calls of the tool have started their work (their live events say so). */
function waitForStarted(toolName: string, count: number): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      const started = new Set(
        live
          .filter((record) => record.toolName === toolName && record.work !== null)
          .map((record) => record.callId)
      );
      if (started.size < count) return;
      liveListeners.delete(check);
      resolve();
    };
    liveListeners.add(check);
    check();
  });
}

describe("blocking xum tool calls", () => {
  test("a failed workflow_run prints the run's error and exits 1", async () => {
    const { code, stdout, stderr } = await sh("xum tool workflow_run --script-path throws.js").done;

    expect(code).toBe(1);
    expect(`${stdout}${stderr}`).toContain("boom: the script threw");
    expect(`${stdout}${stderr}`).not.toContain("null");
  });

  test("workflow_run blocks until the result and prints it under its run ID", async () => {
    const run = sh("xum tool workflow_run --script-path one");
    await waitForStarted("workflow_run", 2);
    reportFor("one").resolve("the report of one");

    expect(await run.done).toEqual({
      code: 0,
      stdout: "run_id: run-one\nstatus: completed\nthe report of one\n",
      stderr: "",
    });
    const call = (await callsOf("workflow_run")).find((item) => item.result?.ok);
    expect(call).toMatchObject({
      messageId: "msg-1",
      parentToolCallId: "bash-1",
      input: { script_path: "one" },
      work: { kind: "workflow_run", runId: "run-one" },
      result: { ok: true, output: { status: "completed", result: "the report of one" } },
    });
    // Live: the start, the workflow, the end.
    const shown = live.filter((record) => record.callId === call?.callId);
    expect(shown.map((record) => [record.work !== null, record.result !== null])).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ]);
  });

  test("two calls in one script run in parallel, and wait collects both", async () => {
    const run = sh(
      "xum tool workflow_run --script-path a > a.out & xum tool workflow_run --script-path b > b.out & wait; cat a.out b.out"
    );
    await waitForStarted("workflow_run", 4);
    reportFor("b").resolve("report b");
    reportFor("a").resolve("report a");

    const { code, stdout } = await run.done;
    expect(code).toBe(0);
    expect(stdout).toBe(
      "run_id: run-a\nstatus: completed\nreport a\nrun_id: run-b\nstatus: completed\nreport b\n"
    );
  });

  test("a call that does not block gets one row, with its ui_only part apart", async () => {
    const { code } = await sh("xum tool remember --title hi").done;

    expect(code).toBe(0);
    const [call] = await callsOf("remember");
    expect(call).toMatchObject({
      processId: null,
      work: null,
      result: {
        ok: true,
        output: { success: true, title: "hi" },
        ui_only: { notify: { notifiedVia: "browser" } },
      },
    });
  });

  test("Terminate of the bash call's process stops the workflow it started", async () => {
    // A second bash call that runs as a background process: the banner's Terminate revokes it.
    const turn = bridge.forTurn({
      workspaceId: WORKSPACE,
      messageId: "msg-2",
      agentId: "exec",
      emitBridgeCall: (record) => {
        live.push(record);
        for (const listener of [...liveListeners]) listener();
      },
    });
    turn.publishTools({ workflow_run: workflowRun });
    const grant = await turn.bash.openCall("bash-2");
    if (grant === null) throw new Error("expected a bridge grant");
    grant.bindProcess("bg-2");
    const run = sh("xum tool workflow_run --script-path terminated", grant.env);
    await waitForStarted("workflow_run", 5);

    bridge.revokeProcess(WORKSPACE, "bg-2");

    expect((await run.done).code).toBe(1);
    expect(stopped).toEqual(["terminated"]);
    const call = (await callsOf("workflow_run")).find((record) => record.messageId === "msg-2");
    expect(call).toMatchObject({ processId: "bg-2", result: { ok: false } });
  });
});
