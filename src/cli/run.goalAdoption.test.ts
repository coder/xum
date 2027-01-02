/**
 * End-to-end tests for `xum run` goal runs: plain-run goal adoption (#5356) and
 * the exit of a `--goal` run.
 *
 * Each test spawns the real CLI against a loopback OpenAI-compatible fixture
 * that plays a scripted model. A plain run (no `--goal`) whose model calls
 * `set_goal` must adopt that goal and drive it like `--goal`, with the same
 * exit codes; a run whose model never sets a goal must not change.
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

import { describe, expect, test } from "bun:test";
import { DisposableTempDir } from "@/node/services/tempDir";

const BUN_EXECUTABLE = process.execPath;
const INDEX_ENTRY = path.join(import.meta.dir, "index.ts");
const MOCK_PROVIDER = "local-mock";
const MOCK_MODEL = "mock-model";

// "silent-goal" is a `--goal` run whose model answers every turn with text alone.
type Scenario = "complete" | "no-goal" | "plan" | "turn-cap" | "silent-goal";

interface ChatMessage {
  role?: string;
  content?: unknown;
  tool_calls?: Array<{ function?: { name?: string } }>;
}

interface ChatRequest {
  messages?: ChatMessage[];
  tools?: Array<{ function?: { name?: string } }>;
}

interface RunResult {
  exitCode: number;
  events: Array<Record<string, unknown> & { type: string }>;
  stdout: string;
  stderr: string;
  /** Requests that carried the agent tool set (main-turn model calls). */
  agentRequests: number;
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1,
    model: MOCK_MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function writeSse(response: http.ServerResponse, chunks: Array<Record<string, unknown>>): void {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  for (const item of chunks) response.write(`data: ${JSON.stringify(item)}\n\n`);
  response.end("data: [DONE]\n\n");
}

function writeText(response: http.ServerResponse, text: string): void {
  writeSse(response, [chunk({ role: "assistant", content: text }), chunk({}, "stop")]);
}

function writeToolCall(response: http.ServerResponse, name: string, args: unknown): void {
  writeSse(response, [
    chunk({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: `call-${name}-${Date.now()}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    }),
    chunk({}, "tool_calls"),
  ]);
}

async function runScenario(scenario: Scenario): Promise<RunResult> {
  using tmp = new DisposableTempDir(`run-goal-adoption-${scenario}`);
  const repo = path.join(tmp.path, "repo");
  const xumRoot = path.join(tmp.path, "xum-root");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(xumRoot, { recursive: true });

  let agentRequests = 0;
  const handlerErrors: unknown[] = [];
  const fixture = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (data: Buffer) => chunks.push(data));
    request.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
        const toolNames = new Set((body.tools ?? []).map((tool) => tool.function?.name));
        const messages = body.messages ?? [];
        const last = messages.at(-1);
        const planApproved = messages.some(
          (message) =>
            message.role === "user" && JSON.stringify(message.content).includes("Plan approved")
        );
        if (scenario === "plan" && toolNames.has("propose_plan") && !planApproved) {
          // Plan agent turn: write the plan file named in the prompt, then propose it.
          agentRequests += 1;
          const lastCall = messages.flatMap((message) => message.tool_calls ?? []).at(-1)
            ?.function?.name;
          if (lastCall === undefined) {
            const planPath = /[^\s"'`]*\/plans\/[^\s"'`]*\.md/.exec(JSON.stringify(body))?.[0];
            expect(planPath).toBeDefined();
            writeToolCall(response, "file_edit_insert", { path: planPath, content: "# Plan\n" });
          } else if (lastCall === "file_edit_insert") {
            writeToolCall(response, "propose_plan", {});
          } else {
            writeText(response, "Plan proposed.");
          }
          return;
        }
        // Side requests (titles, status proposals) do not carry the agent tool set.
        if (!toolNames.has("set_goal")) {
          writeText(response, "ok");
          return;
        }
        agentRequests += 1;
        if (scenario === "silent-goal") {
          writeText(response, "The fixture goal is done.");
          return;
        }
        if (last?.role === "tool") {
          writeText(response, "Done with this step.");
          return;
        }
        const goalWasSet = messages.some((message) =>
          message.tool_calls?.some((call) => call.function?.name === "set_goal")
        );
        if (!goalWasSet) {
          if (scenario === "no-goal") {
            writeText(response, "Answered without a goal.");
            return;
          }
          writeToolCall(response, "set_goal", {
            objective: "Finish the scripted fixture goal",
            turnCap: scenario === "turn-cap" ? 1 : 5,
          });
          return;
        }
        // An automatic goal turn (continuation or budget wrap-up).
        if (scenario === "complete" || scenario === "plan") {
          writeToolCall(response, "complete_goal", { summary: "Fixture goal verified." });
          return;
        }
        // A tool call keeps the turn from counting as a silent (auto-completing) continuation.
        writeToolCall(response, "get_goal", {});
      } catch (error) {
        handlerErrors.push(error);
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    });
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    await fs.writeFile(
      path.join(xumRoot, "providers.jsonc"),
      JSON.stringify({
        [MOCK_PROVIDER]: {
          providerType: "openai-compatible",
          baseUrl: `${origin}/v1`,
          // Model-created goals need a priced model; borrow a catalog model's pricing.
          models: [{ id: MOCK_MODEL, mappedToModel: "anthropic:claude-haiku-4-5" }],
        },
      }),
      "utf-8"
    );
    const goalArgs =
      scenario === "silent-goal"
        ? ["--goal", "Finish the scripted fixture goal", "--goal-turns", "3"]
        : [];
    const run =
      await Bun.$`${BUN_EXECUTABLE} ${INDEX_ENTRY} run --standalone --dir ${repo} --model ${`${MOCK_PROVIDER}:${MOCK_MODEL}`} --mode ${scenario === "plan" ? "plan" : "exec"} --json ${goalArgs} ${`Scenario ${scenario}`}`
        .env({
          ...process.env,
          // The fixture is the only model: no provider key reaches the CLI.
          ANTHROPIC_API_KEY: undefined,
          OPENAI_API_KEY: undefined,
          XUM_ROOT: xumRoot,
          MUX_ROOT: xumRoot,
          NO_COLOR: "1",
        })
        .nothrow()
        .quiet();
    expect(handlerErrors).toEqual([]);
    const stdout = run.stdout.toString();
    const events = stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown> & { type: string });
    return {
      exitCode: run.exitCode,
      events,
      stdout,
      stderr: run.stderr.toString(),
      agentRequests,
    };
  } finally {
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

function eventTypes(result: RunResult): string[] {
  return result.events.map((event) => event.type).filter((type) => type.startsWith("goal-"));
}

function runComplete(result: RunResult) {
  return result.events.find((event) => event.type === "run-complete");
}

describe("plain xum run adopts a model-created goal", () => {
  test("drives the goal to completion and exits 0", async () => {
    const result = await runScenario("complete");
    expect(result.stderr).not.toContain("Error");
    expect(eventTypes(result)).toEqual(["goal-adopted", "goal-continuing", "goal-completed"]);
    expect(runComplete(result)).toMatchObject({ goal: { status: "complete" } });
    expect(result.exitCode).toBe(0);
  }, 90_000);

  test("a run whose model never sets a goal is unchanged", async () => {
    const result = await runScenario("no-goal");
    expect(eventTypes(result)).toEqual([]);
    expect(runComplete(result)).toMatchObject({ goal: null });
    expect(result.agentRequests).toBe(1);
    expect(result.exitCode).toBe(0);
  }, 90_000);

  // The plan agent cannot call set_goal, so the auto-approved exec turn is the
  // first turn that can create a goal; adoption must also run after it.
  test("adopts a goal created by the auto-approved plan execution turn", async () => {
    const result = await runScenario("plan");
    expect(eventTypes(result)).toEqual(["goal-adopted", "goal-continuing", "goal-completed"]);
    expect(runComplete(result)).toMatchObject({ goal: { status: "complete" } });
    expect(result.exitCode).toBe(0);
  }, 90_000);

  test("ends at the goal turn cap with the --goal exit code", async () => {
    const result = await runScenario("turn-cap");
    const types = eventTypes(result);
    expect(types[0]).toBe("goal-adopted");
    expect(types.at(-1)).toBe("goal-incomplete");
    expect(result.events.find((event) => event.type === "goal-incomplete")).toMatchObject({
      status: "budget_limited",
      stopReason: "goal turn cap reached",
    });
    expect(result.exitCode).toBe(3);
  }, 90_000);
});

describe("xum run --goal", () => {
  // A goal turn that ends with text alone completes the goal during the session's
  // stream-end handling, after the stream-end event. The run must read the goal
  // after that handling, see it complete, and exit; it used to see it still active,
  // request a continuation the completed goal refuses, and wait out the 5-minute
  // stream-start timeout.
  test("exits 0 when a text-only turn completes the goal", async () => {
    const result = await runScenario("silent-goal");
    expect(eventTypes(result)).toEqual(["goal-started", "goal-completed"]);
    expect(runComplete(result)).toMatchObject({ goal: { status: "complete" } });
    expect(result.agentRequests).toBe(1);
    expect(result.exitCode).toBe(0);
  }, 60_000);
});
