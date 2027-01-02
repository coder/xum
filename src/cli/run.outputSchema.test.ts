/**
 * End-to-end tests for `xum run --output-schema`: the run's agent gets agent_report with that
 * schema, and the run prints the validated result it submitted.
 *
 * Each test spawns the real CLI against a loopback OpenAI-compatible fixture that plays a
 * scripted model, so agent_report's real validation runs on the scripted call.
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

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
const RESULT = { answer: "forty-two" };
const FINAL_TEXT = "Final words from the fixture.";
// A sub-agent the run's agent spawns ("delegate"): it reports in prose.
const CHILD_BRIEF = "Child brief from the fixture.";
const CHILD_REPORT = "Child report: the first line is # demo.";

/**
 * "report": the first turn submits the result. "late": only the follow-up turn the run sends
 * after a turn without one does. "silent": no turn ever submits it. "delegate": the first turn
 * spawns a sub-agent, which reports CHILD_REPORT; then the run's agent submits RESULT.
 */
type Script = "report" | "late" | "silent" | "delegate";

interface ChatMessage {
  role?: string;
  content?: unknown;
}

interface ChatRequest {
  messages?: ChatMessage[];
  tools?: Array<{ function?: { name?: string; parameters?: unknown } }>;
}

interface AgentRequest {
  toolNames: string[];
  agentReportParameters: unknown;
  taskParameters: unknown;
  system: string;
  lastUserText: string;
  /** The newest tool result the request carries, as JSON. */
  lastToolText: string;
}

interface RunResult {
  exitCode: number;
  events: Array<Record<string, unknown> & { type: string }>;
  stdout: string;
  stderr: string;
  /** Requests that carried the agent tool set (main-turn model calls). */
  agentRequests: AgentRequest[];
  /** The "delegate" sub-agent's requests, kept out of agentRequests. */
  childRequests: AgentRequest[];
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

async function runXum(script: Script, flags: (dir: string) => string[]): Promise<RunResult> {
  using tmp = new DisposableTempDir(`run-output-schema-${script}`);
  const repo = path.join(tmp.path, "repo");
  const xumRoot = path.join(tmp.path, "xum-root");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(xumRoot, { recursive: true });
  // For a test that passes the schema as `@<file>`.
  await fs.writeFile(path.join(tmp.path, "s.json"), JSON.stringify(SCHEMA), "utf-8");
  if (script === "delegate") {
    // A sub-agent needs a trusted git project to get a workspace.
    await Bun.$`git init -q && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`
      .cwd(repo)
      .quiet();
    await fs.writeFile(
      path.join(xumRoot, "config.json"),
      JSON.stringify({ projects: [[repo, { workspaces: [], trusted: true }]] }),
      "utf-8"
    );
  }

  const agentRequests: AgentRequest[] = [];
  const childRequests: AgentRequest[] = [];
  const handlerErrors: unknown[] = [];
  const fixture = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (data: Buffer) => chunks.push(data));
    request.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
        const tools = body.tools ?? [];
        const toolNames = tools.map((tool) => tool.function?.name ?? "");
        // Side requests (titles, status proposals) do not carry the agent tool set.
        if (!toolNames.includes("bash")) {
          writeText(response, "ok");
          return;
        }
        const messages = body.messages ?? [];
        const lastUser = messages.filter((message) => message.role === "user").at(-1);
        const agentRequest: AgentRequest = {
          toolNames,
          agentReportParameters: tools.find((tool) => tool.function?.name === "agent_report")
            ?.function?.parameters,
          taskParameters: tools.find((tool) => tool.function?.name === "task")?.function
            ?.parameters,
          system: JSON.stringify(messages.filter((message) => message.role === "system")),
          lastUserText: JSON.stringify(lastUser?.content ?? ""),
          lastToolText: JSON.stringify(
            messages.filter((message) => message.role === "tool").at(-1)?.content ?? ""
          ),
        };
        if (script === "delegate") {
          // Only a sub-agent's prompt names its creator.
          if (agentRequest.system.includes("<creator>")) {
            childRequests.push(agentRequest);
            writeText(response, CHILD_REPORT);
            return;
          }
          agentRequests.push(agentRequest);
          if (agentRequests.length === 1) {
            writeToolCall(response, "task", {
              agentId: "explore",
              title: "Child",
              prompt: CHILD_BRIEF,
            });
          } else if (agentRequests.length === 2) {
            writeToolCall(response, "agent_report", RESULT);
          } else {
            writeText(response, FINAL_TEXT);
          }
          return;
        }
        agentRequests.push(agentRequest);
        if (messages.at(-1)?.role === "tool") {
          writeText(response, FINAL_TEXT);
          return;
        }
        const submits = script === "report" || (script === "late" && agentRequests.length > 1);
        if (submits) {
          writeToolCall(response, "agent_report", RESULT);
          return;
        }
        writeText(response, "Prose without a structured result.");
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
          models: [{ id: MOCK_MODEL, mappedToModel: "anthropic:claude-haiku-4-5" }],
        },
      }),
      "utf-8"
    );
    const run =
      await Bun.$`${BUN_EXECUTABLE} ${INDEX_ENTRY} run --standalone --dir ${repo} --model ${`${MOCK_PROVIDER}:${MOCK_MODEL}`} --hide-costs ${flags(tmp.path)} ${"Answer the question."}`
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
      childRequests,
    };
  } finally {
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

const schemaFlag = () => ["--output-schema", JSON.stringify(SCHEMA)];

function runComplete(result: RunResult) {
  return result.events.find((event) => event.type === "run-complete");
}

describe("xum run --output-schema", () => {
  test("gives the agent agent_report with the schema and tells it to call it", async () => {
    const result = await runXum("report", () => ["--json", ...schemaFlag()]);
    const [first] = result.agentRequests;
    expect(first?.agentReportParameters).toMatchObject({
      properties: { answer: { type: "string" } },
      required: ["answer"],
    });
    expect(first?.system).toMatch(/<structured-result>.*agent_report.*<\/structured-result>/);
    expect(result.exitCode).toBe(0);
  }, 60_000);

  test("--json adds the result to run-complete", async () => {
    const result = await runXum("report", () => ["--json", ...schemaFlag()]);
    expect(runComplete(result)).toMatchObject({ result: RESULT });
    expect(result.exitCode).toBe(0);
  }, 60_000);

  test("--quiet prints only the result, read from an @file schema", async () => {
    const result = await runXum("report", (dir) => [
      "--quiet",
      "--output-schema",
      `@${dir}/s.json`,
    ]);
    expect(result.stdout.trim()).toBe(JSON.stringify(RESULT));
    expect(result.exitCode).toBe(0);
  }, 60_000);

  test("default output prints the final text, then the result on its own line", async () => {
    const result = await runXum("report", () => schemaFlag());
    const lines = result.stdout.split("\n").map((line) => line.trim());
    const textAt = lines.findIndex((line) => line.includes(FINAL_TEXT));
    const resultAt = lines.indexOf(JSON.stringify(RESULT));
    expect(textAt).toBeGreaterThanOrEqual(0);
    expect(resultAt).toBeGreaterThan(textAt);
    expect(result.exitCode).toBe(0);
  }, 60_000);

  test("asks once more when a turn ends without a result, and takes the late one", async () => {
    const result = await runXum("late", () => ["--json", ...schemaFlag()]);
    expect(result.agentRequests).toHaveLength(3);
    // The follow-up names the tool and carries the validator's diagnostic.
    expect(result.agentRequests[1]?.lastUserText).toContain("agent_report");
    expect(result.agentRequests[1]?.lastUserText).toContain("$.structuredOutput");
    expect(runComplete(result)).toMatchObject({ result: RESULT });
    expect(result.exitCode).toBe(0);
  }, 60_000);

  test("exits 1 when no turn submits a result, after one follow-up", async () => {
    const result = await runXum("silent", () => ["--json", ...schemaFlag()]);
    expect(result.agentRequests).toHaveLength(2);
    expect(result.events.some((event) => event.type === "run-fatal")).toBe(true);
    expect(result.exitCode).toBe(1);
  }, 60_000);

  test.each([
    { kind: "a scalar root", value: JSON.stringify({ type: "string" }) },
    { kind: "invalid JSON", value: "{not json" },
    { kind: "a missing file", value: "@/nonexistent/schema.json" },
  ])(
    "exits 1 before any model call for $kind",
    async (row) => {
      const result = await runXum("report", () => ["--json", "--output-schema", row.value]);
      expect(result.agentRequests).toEqual([]);
      expect(result.stderr).toContain("--output-schema");
      expect(result.exitCode).toBe(1);
    },
    60_000
  );

  // Only the user asks for a result: the task tool takes no output_schema (Decision by Thomas
  // Kosiewski (GitHub ThomasK33), 2026-12-14, Option C), and the run's schema stays on the run.
  test("a sub-agent of the run owes no result, and task offers no output_schema", async () => {
    const result = await runXum("delegate", () => ["--json", ...schemaFlag()]);
    expect(result.agentRequests[0]?.taskParameters).toHaveProperty("properties.prompt");
    expect(result.agentRequests[0]?.taskParameters).not.toHaveProperty("properties.output_schema");
    const [child] = result.childRequests;
    expect(child?.toolNames).not.toContain("agent_report");
    // The run's agent receives the child's prose report, then submits its own result.
    expect(result.agentRequests[1]?.lastToolText).toContain(CHILD_REPORT);
    expect(runComplete(result)).toMatchObject({ result: RESULT });
    expect(result.exitCode).toBe(0);
  }, 120_000);

  test("without --output-schema the agent has no agent_report and the run has no result", async () => {
    const result = await runXum("silent", () => ["--json"]);
    expect(result.agentRequests).toHaveLength(1);
    expect(result.agentRequests[0]?.toolNames).not.toContain("agent_report");
    expect(runComplete(result)).not.toHaveProperty("result");
    expect(result.exitCode).toBe(0);
  }, 60_000);
});
