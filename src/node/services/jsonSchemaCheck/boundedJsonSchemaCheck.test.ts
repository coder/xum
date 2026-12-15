import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

import { JSON_SCHEMA_CHECK_MAX_ERRORS } from "@/common/constants/jsonSchema";
import {
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
} from "@/common/utils/jsonSchemaSubset";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import { log } from "@/node/services/log";
import { DisposableTempDir } from "@/node/services/tempDir";
import { DisposableProcess } from "@/node/utils/disposableExec";
import {
  BoundedJsonSchemaChecker,
  checkStoppedError,
  checkTimedOutError,
  checkUnavailableError,
  startJsonSchemaCheckWorker,
} from "./boundedJsonSchemaCheck";
import * as shapes from "./jsonSchemaCheck.fixtures";
import { subsetRejectsSchema } from "./jsonSchemaCheckTasks";

// A short limit keeps the tests fast; every costly shape below runs far longer than it.
const LIMIT_MS = 300;
// Worker teardown and scheduling on a loaded machine, on top of the limit.
const MARGIN_MS = 2_000;
// Longest the host's event loop may go without running a 10 ms interval while a check runs.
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
    const result = await run();
    return { result, elapsedMs: performance.now() - started, gapMs };
  } finally {
    clearInterval(ticker);
  }
}

const REF_SCHEMA = { type: "object", properties: { a: { $ref: "#/x" } } };

const ANSWER_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" }, note: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

describe("BoundedJsonSchemaChecker", () => {
  // The worker runs the host's own checks, so its verdicts are the in-thread ones.
  test.each([
    { kind: "an accepted schema", schema: ANSWER_SCHEMA },
    { kind: "a scalar root", schema: { type: "string" } },
    { kind: "a $ref", schema: REF_SCHEMA },
  ])("checks $kind as the in-thread schema check does", async (row) => {
    const verdict = await checker().checkSchema(row.schema, { requireObjectSchema: true });
    expect(verdict).toEqual(
      validateJsonSchemaSubsetSchema(row.schema, { requireObjectSchema: true })
    );
  });

  test.each([
    { kind: "a conforming value", value: { answer: "yes" } },
    { kind: "a value with three errors", value: { answer: 1, note: 2, extra: true } },
  ])("checks $kind as the in-thread value check does", async (row) => {
    const verdict = await checker().checkValue(ANSWER_SCHEMA, row.value);
    expect(verdict).toEqual(validateJsonSchemaSubset(ANSWER_SCHEMA, row.value));
  });

  test("checks a report as the host check does: normalized first, then validated", async () => {
    // An optional property's null is the model's omission, which the host check drops.
    const value = { answer: "yes", note: null };
    const outcome = await checker().checkReport(ANSWER_SCHEMA, value);
    const normalized = normalizeWorkflowAgentReportPayloadForHostSchema(ANSWER_SCHEMA, value);
    expect(outcome).toEqual({
      normalized,
      validation: validateJsonSchemaSubset(ANSWER_SCHEMA, normalized),
    });
    expect(outcome.validation.success).toBe(true);
  });

  // At these sizes each shape costs an in-thread check seconds or hundreds of MiB. In the worker
  // it is refused at the limit, and the host never stops running.
  test.each([
    { shape: "uniqueItems", check: "value", make: () => shapes.uniqueItemsShape(60_000) },
    { shape: "a tuple items list", check: "schema", make: () => shapes.tupleShape(16_000) },
    {
      shape: "error amplification",
      check: "value",
      make: () => shapes.errorAmplificationShape(6_000),
    },
    { shape: "object enums", check: "value", make: () => shapes.objectEnumShape(120_000) },
  ] as const)(
    "refuses $shape at the limit while the host keeps running",
    async (row) => {
      const costly = row.make();
      const bounded = checker();
      // Warm the worker, so the measured check is the costly one.
      await bounded.checkSchema(ANSWER_SCHEMA, { requireObjectSchema: true });
      const { result, elapsedMs, gapMs } = await whileLoopRuns(() =>
        row.check === "schema"
          ? bounded.checkSchema(costly.schema, { requireObjectSchema: true })
          : bounded.checkValue(costly.schema, costly.value)
      );
      expect(result).toEqual({
        success: false,
        errors: [checkTimedOutError(row.check, LIMIT_MS)],
      });
      expect(elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
      expect(gapMs).toBeLessThan(LOOP_GAP_MS);
    },
    30_000
  );

  test("a check after one that ran out gets its verdict from a fresh worker", async () => {
    const bounded = checker();
    const costly = shapes.uniqueItemsShape(60_000);
    expect((await bounded.checkValue(costly.schema, costly.value)).success).toBe(false);
    expect(await bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })).toEqual({ success: true });
  }, 30_000);

  test("checks waiting behind one that runs out are not charged for its time", async () => {
    const bounded = checker();
    const costly = shapes.uniqueItemsShape(60_000);
    const [slow, fast] = await Promise.all([
      bounded.checkValue(costly.schema, costly.value),
      bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" }),
    ]);
    expect(slow.success).toBe(false);
    expect(fast).toEqual({ success: true });
  }, 30_000);

  // The compile cache lives in the worker: Ajv frees a validator only with its instance, so the
  // host starts a fresh worker once one has checked the most distinct schemas it may.
  test("starts a fresh worker after its most distinct schemas; a repeat does not count", async () => {
    let starts = 0;
    const bounded = checker({
      maxSchemasPerWorker: 3,
      startWorker: () => {
        starts++;
        return startJsonSchemaCheckWorker();
      },
    });
    const schema = (salt: number) => shapes.distinctSchemaShape(salt).schema;
    for (const salt of [0, 1, 2, 0, 3, 4, 5, 6]) {
      expect(await bounded.checkValue(schema(salt), {})).toEqual({ success: true });
    }
    // 0, 1, 2 (and 0 again) on the first; 3, 4, 5 on the second; 6 on the third.
    expect(starts).toBe(3);
  }, 30_000);

  test("returns at most the error cap, the in-thread list's prefix", async () => {
    const amplified = shapes.errorAmplificationShape(60);
    const inThread = validateJsonSchemaSubset(amplified.schema, amplified.value);
    assert(!inThread.success && inThread.errors.length > JSON_SCHEMA_CHECK_MAX_ERRORS);
    const verdict = await checker({ timeoutMs: 20_000 }).checkValue(
      amplified.schema,
      amplified.value
    );
    expect(verdict).toEqual({
      success: false,
      errors: inThread.errors.slice(0, JSON_SCHEMA_CHECK_MAX_ERRORS),
    });
  }, 30_000);

  describe("a worker that fails", () => {
    async function workerScript(dir: string, name: string, source: string): Promise<string> {
      const file = path.join(dir, `${name}.cjs`);
      await fs.writeFile(file, source, "utf-8");
      return file;
    }

    test("one that never answers fails the check closed at the limit", async () => {
      using tmp = new DisposableTempDir("json-schema-check-silent");
      const silent = await workerScript(
        tmp.path,
        "silent",
        [
          "const { parentPort } = require('node:worker_threads');",
          // The listener keeps the thread alive: it takes each request and never answers.
          "parentPort.on('message', () => {});",
          "parentPort.postMessage({ ready: true });",
        ].join("\n")
      );
      const bounded = checker({ startWorker: () => new Worker(silent) });
      const { result, elapsedMs } = await whileLoopRuns(() =>
        bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })
      );
      expect(result).toEqual({ success: false, errors: [checkTimedOutError("value", LIMIT_MS)] });
      expect(elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
    });

    test("one that exits fails the check closed, and the next check starts a working one", async () => {
      using tmp = new DisposableTempDir("json-schema-check-exiting");
      const exiting = await workerScript(
        tmp.path,
        "exiting",
        [
          "const { parentPort } = require('node:worker_threads');",
          "parentPort.on('message', () => process.exit(3));",
          "parentPort.postMessage({ ready: true });",
        ].join("\n")
      );
      let starts = 0;
      const bounded = checker({
        timeoutMs: 20_000,
        startWorker: () => (++starts === 1 ? new Worker(exiting) : startJsonSchemaCheckWorker()),
      });
      const { result, elapsedMs } = await whileLoopRuns(() =>
        bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })
      );
      // Refused when the worker goes, not at the (long) limit.
      expect(result).toEqual({ success: false, errors: [checkStoppedError("value")] });
      expect(elapsedMs).toBeLessThan(MARGIN_MS);
      expect(await bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })).toEqual({ success: true });
    });
  });

  // Every schema task and workflow step needs this worker, and nothing checks in its place: a
  // start failure says so in the log and in each refused check, at once, with its cause.
  describe("a worker that cannot start", () => {
    const MISSING_SCRIPT = "jsonSchemaCheckWorker.js";
    test.each([
      { failure: "its script is missing", cause: MISSING_SCRIPT },
      {
        failure: "its script throws while it loads",
        script: "throw new Error('the bundle is broken');",
        cause: "the bundle is broken",
      },
      { failure: "it exits before it is ready", script: "process.exit(2);", cause: "code 2" },
      { failure: "creating it throws", throws: "no thread is free", cause: "no thread is free" },
      {
        failure: "it never says it is ready",
        script: "setInterval(() => {}, 1000);",
        cause: `${LIMIT_MS} ms`,
      },
    ])("when $failure, every waiting check fails at once and names the cause", async (row) => {
      using tmp = new DisposableTempDir("json-schema-check-no-start");
      const script = path.join(tmp.path, row.script == null ? MISSING_SCRIPT : "worker.cjs");
      if (row.script != null) await fs.writeFile(script, row.script, "utf-8");
      const logged = spyOn(log, "error").mockImplementation(() => undefined);
      try {
        const bounded = checker({
          startTimeoutMs: LIMIT_MS,
          startWorker: () => {
            if (row.throws != null) throw new Error(row.throws);
            return new Worker(script);
          },
        });
        const { result, elapsedMs } = await whileLoopRuns(() =>
          Promise.all([
            bounded.checkSchema(ANSWER_SCHEMA, { requireObjectSchema: true }),
            bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" }),
          ])
        );
        // Each failed start logs its cause (a start that throws fails each check on its own).
        const reasons = logged.mock.calls.map((call) => {
          const [message, details] = call as [string, { reason: string }];
          expect(message).toContain("could not start");
          expect(details.reason).toContain(row.cause);
          return details.reason;
        });
        assert(reasons.length > 0);
        // The model reads the cause the log names, not a time limit or a smaller-schema hint.
        expect(result).toEqual([
          {
            success: false,
            unchecked: true,
            errors: [checkUnavailableError("schema", reasons[0])],
          },
          { success: false, unchecked: true, errors: [checkUnavailableError("value", reasons[0])] },
        ]);
        expect(checkUnavailableError("value", reasons[0]).message).toContain(
          "the schema-check worker could not start"
        );
        expect(elapsedMs).toBeLessThan(LIMIT_MS + MARGIN_MS);
      } finally {
        logged.mockRestore();
      }
    });

    // A check that never ran is no verdict on the schema: a legacy run skips its report check
    // only for a schema the subset rejects, and a worker that could not start rejected nothing.
    test.each([
      { schema: "an accepted schema", make: () => ANSWER_SCHEMA, starts: true, rejects: false },
      { schema: "a $ref", make: () => REF_SCHEMA, starts: true, rejects: true },
      {
        schema: "a schema whose check runs out",
        make: () => shapes.tupleShape(16_000).schema,
        starts: true,
        rejects: true,
      },
      {
        schema: "a schema no worker checked",
        make: () => REF_SCHEMA,
        starts: false,
        rejects: false,
      },
    ])(
      "subsetRejectsSchema says $schema is rejected: $rejects",
      async (row) => {
        const logged = spyOn(log, "error").mockImplementation(() => undefined);
        try {
          const bounded = checker({
            startWorker: () => {
              if (!row.starts) throw new Error("no thread is free");
              return startJsonSchemaCheckWorker();
            },
          });
          expect(await subsetRejectsSchema(bounded, row.make())).toBe(row.rejects);
        } finally {
          logged.mockRestore();
        }
      },
      30_000
    );

    test("a check after a failed start starts the worker again", async () => {
      const logged = spyOn(log, "error").mockImplementation(() => undefined);
      try {
        let starts = 0;
        const bounded = checker({
          startWorker: () => {
            if (++starts === 1) throw new Error("no thread is free");
            return startJsonSchemaCheckWorker();
          },
        });
        expect((await bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })).success).toBe(false);
        expect(await bounded.checkValue(ANSWER_SCHEMA, { answer: "yes" })).toEqual({
          success: true,
        });
      } finally {
        logged.mockRestore();
      }
    });
  });
});

function assert(condition: boolean): asserts condition {
  if (!condition) throw new Error("test precondition failed");
}

// The desktop and server backends run on Node, and two of its behaviors only a Node process
// shows: a nested-quantifier pattern backtracks without bound (under Bun, JavaScriptCore's regex
// engine gave up early on CI runners and reported a mismatch), and a worker's referenced message
// port keeps the process running (Bun ignores it).
describe("BoundedJsonSchemaChecker under Node", () => {
  // Long enough for Node to start, bundle-load and answer one check on a loaded machine.
  const NODE_EXIT_LIMIT_MS = 10_000;

  test("refuses a backtracking pattern at the limit, and exits once its checks are done", async () => {
    using tmp = new DisposableTempDir("json-schema-check-node");
    await fs.symlink(path.resolve("node_modules"), path.join(tmp.path, "node_modules"), "junction");
    const bundle = (entry: string, outfile: string) =>
      build({
        entryPoints: [path.resolve("src/node/services/jsonSchemaCheck", entry)],
        bundle: true,
        platform: "node",
        target: "node20",
        format: "cjs",
        packages: "external",
        outfile: path.join(tmp.path, outfile),
        logLevel: "silent",
      });
    await bundle("jsonSchemaCheck.nodeFixture.ts", "fixture.cjs");
    await bundle("jsonSchemaCheckWorker.ts", "worker.cjs");

    using child = new DisposableProcess(
      spawn(
        "node",
        [path.join(tmp.path, "fixture.cjs"), path.join(tmp.path, "worker.cjs"), String(LIMIT_MS)],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      )
    );
    let stdout = "";
    let stderr = "";
    child.underlying.stdout?.on("data", (data) => (stdout += String(data)));
    child.underlying.stderr?.on("data", (data) => (stderr += String(data)));
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      once(child.underlying, "exit").then(([code]) => ({ exitCode: code as number | null })),
      new Promise<"still running">((resolve) => {
        deadline = setTimeout(() => resolve("still running"), NODE_EXIT_LIMIT_MS);
      }),
    ]);
    clearTimeout(deadline);

    // The costly check is refused at the limit; the next one gets its verdict from a fresh worker.
    const verdicts = [
      { success: false, errors: [checkTimedOutError("value", LIMIT_MS)] },
      { success: true },
    ];
    expect({ ended, stdout, stderr }).toEqual({
      ended: { exitCode: 0 },
      stdout: `${JSON.stringify(verdicts)}\n`,
      stderr: "",
    });
  }, 30_000);
});
