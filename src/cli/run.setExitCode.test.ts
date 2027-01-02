/**
 * End-to-end tests for `xum run`'s set_exit_code tool: the exit code the agent sets is the
 * process's exit code.
 *
 * Each test spawns the real CLI against a loopback OpenAI-compatible fixture that plays a
 * scripted model. The live smoke test (tests/run) depended on Haiku choosing to call the tool,
 * and it sometimes answered without the call: the run exited 0 and the test failed in CI.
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

interface ChatRequest {
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
}

interface RunResult {
  exitCode: number;
  /** The tool names of each main-turn model request. */
  agentToolNames: string[][];
  /** The contents of the tool results the model was sent, as JSON. */
  toolResults: string[];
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
          id: `call-${name}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    }),
    chunk({}, "tool_calls"),
  ]);
}

/**
 * Runs `xum run` with a model that calls set_exit_code with `exitCode` in its first turn and
 * then ends with text, or (exitCode undefined) ends with text at once.
 */
async function runXum(exitCode: number | undefined): Promise<RunResult> {
  using tmp = new DisposableTempDir(`run-set-exit-code-${exitCode ?? "none"}`);
  const repo = path.join(tmp.path, "repo");
  const xumRoot = path.join(tmp.path, "xum-root");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(xumRoot, { recursive: true });

  const agentToolNames: string[][] = [];
  const toolResults: string[] = [];
  const handlerErrors: unknown[] = [];
  const fixture = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (data: Buffer) => chunks.push(data));
    request.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
        const toolNames = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
        // Side requests (titles, status proposals) do not carry the agent tool set.
        if (!toolNames.includes("bash")) {
          writeText(response, "ok");
          return;
        }
        agentToolNames.push(toolNames);
        const messages = body.messages ?? [];
        if (messages.at(-1)?.role === "tool") {
          toolResults.push(JSON.stringify(messages.at(-1)?.content ?? ""));
          writeText(response, "Done.");
          return;
        }
        if (exitCode === undefined) {
          writeText(response, "Nothing to report.");
          return;
        }
        writeToolCall(response, "set_exit_code", { exit_code: exitCode });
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
      await Bun.$`${BUN_EXECUTABLE} ${INDEX_ENTRY} run --standalone --dir ${repo} --model ${`${MOCK_PROVIDER}:${MOCK_MODEL}`} --hide-costs ${"Set the exit code."}`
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
    return { exitCode: run.exitCode, agentToolNames, toolResults };
  } finally {
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

describe("xum run set_exit_code", () => {
  test("the exit code the agent sets with set_exit_code is the process's exit code", async () => {
    const result = await runXum(150);
    expect(result.agentToolNames[0]).toContain("set_exit_code");
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toContain("150");
    expect(result.exitCode).toBe(150);
  }, 60_000);

  test("a run whose agent never calls set_exit_code exits 0", async () => {
    const result = await runXum(undefined);
    expect(result.agentToolNames[0]).toContain("set_exit_code");
    expect(result.exitCode).toBe(0);
  }, 60_000);
});
