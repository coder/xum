/* eslint-disable @typescript-eslint/require-await */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Worker } from "node:worker_threads";
import { log } from "@/node/services/log";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import {
  BoundedJsonSchemaChecker,
  checkTimedOutError,
  checkUnavailableError,
  startJsonSchemaCheckWorker,
} from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import * as shapes from "@/node/services/jsonSchemaCheck/jsonSchemaCheck.fixtures";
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
const COSTLY_RESULT = shapes.uniqueItemsShape(60_000);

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

async function runnerFor(
  dir: string,
  script: string,
  taskAdapter: WorkflowTaskAdapter,
  options: { checker?: BoundedJsonSchemaChecker; agentOutputSchemaRequired?: boolean } = {}
) {
  const store = new WorkflowRunStore({ sessionDir: dir, staleLeaseMs: 100 });
  await store.createRun({
    id: "wfr_schema_check",
    workspaceId: "workspace-1",
    workflow: definition,
    source: script,
    args: {},
    ...(options.agentOutputSchemaRequired != null
      ? { agentOutputSchemaRequired: options.agentOutputSchemaRequired }
      : {}),
    now: "2026-05-29T00:00:00.000Z",
  });
  const bounded = options.checker ?? new BoundedJsonSchemaChecker({ timeoutMs: LIMIT_MS });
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
  return agent("Costly result", { id: "costly-result", schema: ${JSON.stringify(COSTLY_RESULT.schema)} });
}
`;
    // A child result whose uniqueItems check compares every pair of its items: seconds of work.
    const runAgent = mock(async () => ({
      taskId: "task_1",
      reportMarkdown: "summary",
      structuredOutput: COSTLY_RESULT.value,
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

// Nothing checks in the worker's place, so a step whose schema or result it cannot check fails,
// and its error names the worker, not the schema; a legacy run does not drop the schema instead.
describe("WorkflowRunner when the schema-check worker cannot start", () => {
  const STEP = `export default function workflow({ agent }) {
  return agent("Answer", { id: "answer", schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } });
}
`;
  const START_FAILURE = "no thread is free";
  const answer = () => ({
    taskId: "task_1",
    reportMarkdown: "summary",
    structuredOutput: { a: "yes" },
  });

  test.each([
    { run: "a new run", agentOutputSchemaRequired: true },
    { run: "a legacy run", agentOutputSchemaRequired: false },
  ])("fails $run's step before spawning it, naming the worker", async (row) => {
    using tmp = new DisposableTempDir("workflow-runner-no-worker");
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    try {
      const runAgent = mock(async () => answer());
      const unstartable = new BoundedJsonSchemaChecker({
        startWorker: () => {
          throw new Error(START_FAILURE);
        },
      });
      const { runner } = await runnerFor(
        tmp.path,
        STEP,
        { runAgent },
        {
          checker: unstartable,
          agentOutputSchemaRequired: row.agentOutputSchemaRequired,
        }
      );

      const { settled } = await timed(() => runner.run("wfr_schema_check"));

      expect(settled).toHaveProperty("error");
      const message = String((settled as { error: unknown }).error);
      expect(message).toContain(checkUnavailableError("schema", START_FAILURE).message);
      expect(message).not.toContain("invalid outputSchema");
      expect(runAgent).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  test("fails the step without running its agent again when its result cannot be checked", async () => {
    using tmp = new DisposableTempDir("workflow-runner-no-worker-result");
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    try {
      // The step's schema is checked by a worker that then exits; no later one starts.
      let first: Worker | undefined;
      const checker = new BoundedJsonSchemaChecker({
        startWorker: () => {
          if (first != null) throw new Error(START_FAILURE);
          first = startJsonSchemaCheckWorker();
          return first;
        },
      });
      let stopped = false;
      const runAgent = mock(async () => {
        if (first == null) throw new Error("test precondition failed");
        if (!stopped) {
          stopped = true;
          const worker = first;
          const exited = new Promise((resolve) => worker.once("exit", resolve));
          await worker.terminate();
          await exited;
        }
        return answer();
      });
      const { runner } = await runnerFor(tmp.path, STEP, { runAgent }, { checker });

      const { settled } = await timed(() => runner.run("wfr_schema_check"));

      expect(settled).toHaveProperty("error");
      const message = String((settled as { error: unknown }).error);
      expect(message).toContain(checkUnavailableError("value", START_FAILURE).message);
      expect(message).not.toContain("failed schema validation");
      // A fault of the host, not of the child's output: another attempt would fail the same way.
      expect(runAgent).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  }, 30_000);
});
