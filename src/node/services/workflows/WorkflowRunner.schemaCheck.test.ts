/* eslint-disable @typescript-eslint/require-await */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import {
  BoundedJsonSchemaChecker,
  checkTimedOutError,
} from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import type { JsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { WorkflowRunner, type WorkflowTaskAdapter } from "./WorkflowRunner";

// A workflow_run script is model-written, so its step schemas and its children's results are
// checked in the schema-check worker: a costly one is refused at the limit, and nothing waits on
// it longer (Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14, Option A).
const LIMIT_MS = 300;
const MARGIN_MS = 2_000;
// Longest the host's event loop may go without running a 10 ms interval while a check runs.
const LOOP_GAP_MS = 250;
// WorkflowRunner's attempts per agent step.
const WORKFLOW_AGENT_ATTEMPTS = 3;

const definition = {
  name: "schema-check",
  description: "A workflow whose step schemas are costly to check",
  scope: "built-in" as const,
  executable: true,
};

const checkers: BoundedJsonSchemaChecker[] = [];
afterEach(async () => {
  await Promise.all(checkers.splice(0).map((created) => created.dispose()));
});

async function runnerFor(dir: string, script: string, taskAdapter: WorkflowTaskAdapter) {
  const store = new WorkflowRunStore({ sessionDir: dir, staleLeaseMs: 100 });
  await store.createRun({
    id: "wfr_schema_check",
    workspaceId: "workspace-1",
    workflow: definition,
    source: script,
    args: {},
    now: "2026-05-29T00:00:00.000Z",
  });
  const bounded = new BoundedJsonSchemaChecker({ timeoutMs: LIMIT_MS });
  checkers.push(bounded);
  const watched = watchedChecker(bounded);
  const runner = new WorkflowRunner({
    runStore: store,
    runtimeFactory: new QuickJSRuntimeFactory(),
    taskAdapter,
    runnerId: "runner-a",
    clock: { nowIso: () => "2026-05-29T00:00:01.000Z", nowMs: () => 1_000 },
    jsonSchemaChecker: watched.checker,
  });
  return { runner, watched };
}

/**
 * The checker, and the longest the event loop went without a 10 ms tick while one of its checks
 * ran: the script's own runtime starts on the host, so the run as a whole is no measure.
 */
function watchedChecker(inner: JsonSchemaChecker) {
  let gapMs = 0;
  let checks = 0;
  async function watch<T>(check: () => Promise<T>): Promise<T> {
    checks++;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      gapMs = Math.max(gapMs, now - last);
      last = now;
    }, 10);
    try {
      return await check();
    } finally {
      clearInterval(ticker);
    }
  }
  const checker: JsonSchemaChecker = {
    checkSchema: (schema, options) => watch(() => inner.checkSchema(schema, options)),
    checkValue: (schema, value) => watch(() => inner.checkValue(schema, value)),
    checkReport: (schema, value) => watch(() => inner.checkReport(schema, value)),
  };
  return { checker, gapMs: () => gapMs, checks: () => checks };
}

/** How `run` settled, and how long it took. */
async function timed(run: () => Promise<unknown>) {
  const started = performance.now();
  const settled = await run().then(
    (value: unknown) => ({ value }),
    (error: unknown) => ({ error })
  );
  return { settled, elapsedMs: performance.now() - started };
}

describe("WorkflowRunner schema checks run in the schema-check worker", () => {
  test("refuses a step whose schema check runs out, before spawning, while the host runs", async () => {
    using tmp = new DisposableTempDir("workflow-runner-costly-schema");
    // A tuple items list of 16,000 schemas: compiling it takes the in-thread check about a second.
    const script = `export default function workflow({ agent }) {
  const items = [];
  for (let i = 0; i < 16000; i++) items.push({ type: "string" });
  return agent("Costly schema", { id: "costly-schema", schema: { type: "object", properties: { t: { type: "array", items } } } });
}
`;
    const runAgent = mock(async () => ({
      taskId: "task_1",
      reportMarkdown: "summary",
      structuredOutput: {},
    }));
    const { runner, watched } = await runnerFor(tmp.path, script, { runAgent });

    const { settled, elapsedMs } = await timed(() => runner.run("wfr_schema_check"));

    expect(settled).toHaveProperty("error");
    const message = String((settled as { error: unknown }).error);
    expect(message).toContain("Workflow agent step costly-schema has invalid outputSchema");
    expect(message).toContain(checkTimedOutError("schema", LIMIT_MS).message);
    expect(runAgent).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(watched.checks()).toBeGreaterThan(0);
    expect(watched.gapMs()).toBeLessThan(LOOP_GAP_MS);
  }, 30_000);

  test("fails the step when its result check runs out, while the host runs", async () => {
    using tmp = new DisposableTempDir("workflow-runner-costly-result");
    const script = `export default function workflow({ agent }) {
  return agent("Costly result", { id: "costly-result", schema: { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } }, required: ["a"] } });
}
`;
    // A child result that backtracks the pattern's nested quantifier for many seconds.
    const runAgent = mock(async () => ({
      taskId: "task_1",
      reportMarkdown: "summary",
      structuredOutput: { a: `${"a".repeat(36)}!` },
    }));
    const { runner, watched } = await runnerFor(tmp.path, script, { runAgent });

    const { settled, elapsedMs } = await timed(() => runner.run("wfr_schema_check"));

    expect(settled).toHaveProperty("error");
    const message = String((settled as { error: unknown }).error);
    expect(message).toContain("agent costly-result structured output failed schema validation");
    expect(message).toContain(checkTimedOutError("value", LIMIT_MS).message);
    // Each attempt's check fails closed at the limit, and the runner retries the step as it
    // retries any output that fails its schema.
    expect(runAgent).toHaveBeenCalledTimes(WORKFLOW_AGENT_ATTEMPTS);
    expect(elapsedMs).toBeLessThan(WORKFLOW_AGENT_ATTEMPTS * LIMIT_MS + MARGIN_MS);
    expect(watched.checks()).toBeGreaterThan(0);
    expect(watched.gapMs()).toBeLessThan(LOOP_GAP_MS);
  }, 30_000);
});
