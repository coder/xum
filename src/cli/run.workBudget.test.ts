/**
 * End-to-end tests for `xum run --budget` with the work-budget experiment: the run's agent sees
 * the budget the run is held to.
 *
 * Each test spawns the real CLI against a loopback Chat Completions fixture that plays a scripted
 * model. The fixture answers as a priced model: --budget refuses a model without prices.
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

import { describe, expect, test } from "bun:test";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import { getTotalCost } from "@/common/utils/tokens/usageAggregator";
import { DisposableTempDir } from "@/node/services/tempDir";

const INDEX_ENTRY = path.join(import.meta.dir, "index.ts");
const MODEL = "gpt-5.2";
const LIMIT_USD = 5;
const FIRST_STEP = { prompt_tokens: 1_000, completion_tokens: 100_000 };

interface ChatRequest {
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
}

function writeSse(
  response: http.ServerResponse,
  delta: Record<string, unknown>,
  finishReason: string,
  usage: typeof FIRST_STEP
): void {
  const chunk = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: MODEL };
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  for (const item of [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
    {
      ...chunk,
      choices: [],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
    },
  ]) {
    response.write(`data: ${JSON.stringify(item)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

function writeText(response: http.ServerResponse, content: string): void {
  const usage = { prompt_tokens: 10, completion_tokens: 1 };
  writeSse(response, { role: "assistant", content }, "stop", usage);
}

const NEW_BUDGET = { name: "set_budget", args: { usd: 100 } };
const DO_NOTHING = {
  name: "bash",
  args: { script: "true", timeout_secs: 10, run_in_background: false, display_name: "Do nothing" },
};

/**
 * Runs an agent that tries to set its own budget, or calls bash when it cannot, and then ends.
 * Returns the tool result it was sent.
 */
async function toolResultOfRun(flags: string[]): Promise<string> {
  using tmp = new DisposableTempDir("run-work-budget");
  const repo = path.join(tmp.path, "repo");
  const xumRoot = path.join(tmp.path, "xum-root");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(xumRoot, { recursive: true });

  const toolResults: string[] = [];
  const handlerErrors: unknown[] = [];
  const fixture = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (data: Buffer) => chunks.push(data));
    request.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
        // Side requests (titles, status proposals) do not carry the agent tool set.
        const toolNames = (body.tools ?? []).map((tool) => tool.function?.name);
        const isAgent = toolNames.includes("bash");
        const last = body.messages?.at(-1);
        if (!isAgent || last?.role === "tool") {
          if (isAgent) toolResults.push(JSON.stringify(last?.content));
          writeText(response, "Done.");
          return;
        }
        const { name, args } = toolNames.includes("set_budget") ? NEW_BUDGET : DO_NOTHING;
        writeSse(
          response,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call-${name}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
          FIRST_STEP
        );
      } catch (error) {
        handlerErrors.push(error);
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    });
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/v1`;
    await fs.writeFile(
      path.join(xumRoot, "providers.jsonc"),
      JSON.stringify({ openai: { apiKey: "test-key", baseUrl, wireFormat: "chatCompletions" } }),
      "utf-8"
    );
    const run =
      await Bun.$`${process.execPath} ${INDEX_ENTRY} run --standalone --dir ${repo} --model ${`openai:${MODEL}`} --budget ${LIMIT_USD} ${flags} ${"Do nothing."}`
        .env({
          ...process.env,
          // The fixture is the only model: no provider key reaches the CLI.
          ANTHROPIC_API_KEY: undefined,
          OPENAI_API_KEY: undefined,
          OPENAI_BASE_URL: undefined,
          XUM_ROOT: xumRoot,
          MUX_ROOT: xumRoot,
          NO_COLOR: "1",
        })
        .nothrow()
        .quiet();
    expect(handlerErrors).toEqual([]);
    expect({ exitCode: run.exitCode, stderr: run.stderr.toString() }).toMatchObject({
      exitCode: 0,
    });
    expect(toolResults).toHaveLength(1);
    return toolResults[0];
  } finally {
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

describe("xum run --budget", () => {
  test("with the work-budget experiment, the agent sees that budget and cannot replace it", async () => {
    const firstStepUsd = getTotalCost(
      createDisplayUsage(
        {
          inputTokens: FIRST_STEP.prompt_tokens,
          outputTokens: FIRST_STEP.completion_tokens,
          totalTokens: undefined,
        },
        `openai:${MODEL}`
      )
    );
    if (!firstStepUsd) throw new Error(`expected ${MODEL} to have prices`);

    const result = await toolResultOfRun(["-e", "work-budget"]);
    expect(result).toContain("budget_enforced");
    // A budget that started with or after the first request would not count that request.
    const left = (LIMIT_USD - firstStepUsd).toFixed(2);
    expect(result).toContain(`$${left} of $${LIMIT_USD.toFixed(2)}`);
  }, 60_000);

  test("without the experiment, the agent is told nothing", async () => {
    expect(await toolResultOfRun([])).not.toContain("Budget:");
  }, 60_000);
});
