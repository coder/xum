import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Worker } from "node:worker_threads";
import { safeValidateTypes } from "@ai-sdk/provider-utils";
import type { Tool } from "ai";

import { log } from "@/node/services/log";
import {
  BoundedJsonSchemaChecker,
  checkTimedOutError,
  checkUnavailableError,
  startJsonSchemaCheckWorker,
} from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import * as shapes from "@/node/services/jsonSchemaCheck/jsonSchemaCheck.fixtures";
import { createCheckedAgentReportTool } from "./agent_report";
import { TestTempDir, createTestToolConfig } from "./testHelpers";

// A child's agent_report is model-written, and so is a workflow step's schema: getToolsForModel
// builds the tool with the schema-check worker, which refuses a costly check at its limit
// (Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14, Option A).
const LIMIT_MS = 300;
const MARGIN_MS = 2_000;
const LOOP_GAP_MS = 250;

const checkers: BoundedJsonSchemaChecker[] = [];
function checker(options: ConstructorParameters<typeof BoundedJsonSchemaChecker>[0] = {}) {
  const created = new BoundedJsonSchemaChecker({ timeoutMs: LIMIT_MS, ...options });
  checkers.push(created);
  return created;
}
afterEach(async () => {
  await Promise.all(checkers.splice(0).map((created) => created.dispose()));
});

/** `run`'s result, how long it took, and the longest the event loop went without a tick. */
async function whileLoopRuns<T>(run: () => Promise<T>) {
  let last = performance.now();
  let gapMs = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
  }, 10);
  const started = performance.now();
  try {
    return { result: await run(), elapsedMs: performance.now() - started, gapMs };
  } finally {
    clearInterval(ticker);
  }
}

async function reportTool(
  dir: string,
  outputSchema: unknown,
  jsonSchemaChecker = checker()
): Promise<Tool> {
  return createCheckedAgentReportTool({
    ...createTestToolConfig(dir, { workspaceId: "task-workspace" }),
    workflowAgentOutputSchema: outputSchema,
    jsonSchemaChecker,
  });
}

const callOptions = { toolCallId: "call-1", messages: [], context: undefined };

describe("agent_report checked in the schema-check worker", () => {
  test("takes a conforming report as the host check normalizes it", async () => {
    using tmp = new TestTempDir("agent-report-checked-accepts");
    const tool = await reportTool(tmp.path, {
      type: "object",
      properties: { answer: { type: "string" }, note: { type: "string" } },
      required: ["answer"],
    });
    // The strict-mode null of an optional property is the model's omission.
    const validated = await safeValidateTypes({
      value: { answer: "yes", note: null },
      schema: tool.inputSchema as never,
    });
    expect(validated).toMatchObject({ success: true, value: { answer: "yes" } });
    expect(await tool.execute!({ answer: "yes" }, callOptions)).toEqual({
      success: true,
      message: "Structured output recorded.",
    });
  });

  test("refuses a report whose check runs out, telling the model why, while the host runs", async () => {
    using tmp = new TestTempDir("agent-report-checked-costly-value");
    const costly = shapes.uniqueItemsShape(60_000);
    const tool = await reportTool(tmp.path, costly.schema);
    const timedOut = checkTimedOutError("report", LIMIT_MS);

    const validated = await whileLoopRuns(() =>
      safeValidateTypes({ value: costly.value, schema: tool.inputSchema as never })
    );
    expect(validated.result.success).toBe(false);
    // The SDK shows the model the validation error's message.
    expect(validated.result.success ? "" : validated.result.error.message).toContain(
      timedOut.message
    );
    expect(validated.elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(validated.gapMs).toBeLessThan(LOOP_GAP_MS);

    const executed = await whileLoopRuns(
      async (): Promise<unknown> => await tool.execute!(costly.value, callOptions)
    );
    expect(executed.result).toEqual({
      success: false,
      message: "Structured output failed schema validation.",
      errors: [timedOut],
    });
    expect(executed.elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(executed.gapMs).toBeLessThan(LOOP_GAP_MS);
  }, 30_000);

  test("refuses to build for a schema whose check runs out, while the host runs", async () => {
    using tmp = new TestTempDir("agent-report-checked-costly-schema");
    const { result, elapsedMs, gapMs } = await whileLoopRuns(() =>
      reportTool(tmp.path, shapes.tupleShape(16_000).schema).then(
        () => "built",
        (error: unknown) => String(error)
      )
    );
    expect(result).toContain("Invalid workflow agent output schema for agent_report.");
    expect(result).toContain(checkTimedOutError("schema", LIMIT_MS).message);
    expect(elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(gapMs).toBeLessThan(LOOP_GAP_MS);
  }, 30_000);
});

// A check that could not run says so, and not that the schema or the report is invalid: the
// model cannot fix it by changing either.
describe("agent_report when the schema-check worker cannot start", () => {
  const SCHEMA = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  };
  const START_FAILURE = "no thread is free";

  test("refuses to build, naming the worker", async () => {
    using tmp = new TestTempDir("agent-report-no-worker-schema");
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    try {
      const unstartable = checker({
        startWorker: () => {
          throw new Error(START_FAILURE);
        },
      });
      const built = await reportTool(tmp.path, SCHEMA, unstartable).then(
        () => "built",
        (error: unknown) => String(error)
      );
      expect(built).toContain(checkUnavailableError("schema", START_FAILURE).message);
      expect(built).not.toContain("Invalid workflow agent output schema");
    } finally {
      logged.mockRestore();
    }
  });

  test("refuses a report, naming the worker", async () => {
    using tmp = new TestTempDir("agent-report-no-worker-report");
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    try {
      // The tool's schema is checked by a worker that then exits; no later one starts.
      let first: Worker | undefined;
      const tool = await reportTool(
        tmp.path,
        SCHEMA,
        checker({
          startWorker: () => {
            if (first != null) throw new Error(START_FAILURE);
            first = startJsonSchemaCheckWorker();
            return first;
          },
        })
      );
      if (first == null) throw new Error("test precondition failed");
      const worker = first;
      const exited = new Promise((resolve) => worker.once("exit", resolve));
      await worker.terminate();
      await exited;
      const unavailable = checkUnavailableError("report", START_FAILURE);

      const validated = await safeValidateTypes({
        value: { answer: "yes" },
        schema: tool.inputSchema as never,
      });
      const shown = validated.success ? "" : validated.error.message;
      expect(shown).toContain(unavailable.message);
      expect(shown).not.toContain("failed schema validation");
      expect(await tool.execute!({ answer: "yes" }, callOptions)).toEqual({
        success: false,
        message: unavailable.message,
        errors: [unavailable],
      });
    } finally {
      logged.mockRestore();
    }
  });
});
