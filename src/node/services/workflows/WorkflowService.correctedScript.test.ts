/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/require-await */
import { afterEach, describe, expect, test } from "bun:test";
import assert from "@/common/utils/assert";
import { DisposableTempDir } from "@/node/services/tempDir";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { WorkflowService, type WorkflowServiceOptions } from "./WorkflowService";
import type { WorkflowAgentResult, WorkflowTaskAdapter } from "./WorkflowRunner";
import type { ResolvedWorkflowScript } from "./workflowScriptResolver";

const RUN_ID = "wfr_corrected";
const WORKSPACE_ID = "workspace-1";
const TARGET = { workspaceId: WORKSPACE_ID, runId: RUN_ID, projectTrusted: true };

// The second stage throws for the first item that reaches it, while the other item's agent runs.
const BROKEN = `export default function workflow({ agent, pipeline }) {
  const owners = {};
  const found = pipeline(
    ["a", "b"],
    (item) => agent("Find " + item, { id: "find-" + item }),
    (report) => report + " for " + owners.missing.id
  );
  return { reportMarkdown: found.join("; ") };
}
`;
const CORRECTED = BROKEN.replace("owners.missing.id", '"nobody"');
const CORRECTED_RESULT = {
  reportMarkdown: "report from task_find-a for nobody; report from task_find-b for nobody",
};

function createScript(
  source: string,
  overrides: Partial<ResolvedWorkflowScript> = {}
): ResolvedWorkflowScript {
  return {
    requestedScriptPath: "./workflows/demo.js",
    canonicalScriptPath: "./workflows/demo.js",
    source,
    sourceHash: `sha256:${source.length}`,
    sourceKind: "workspace-file",
    resolvedPath: "/workspace/workflows/demo.js",
    ...overrides,
  };
}

// A runner that still waits for a child keeps its lease timer, and with it the test process, alive:
// whatever a failed or timed-out test left running is released here.
const releaseChildren: Array<() => void> = [];
afterEach(() => {
  for (const release of releaseChildren.splice(0)) release();
});

/** Child tasks that outlive a runner: each stays live until the test finishes or stops it. */
function createChildren() {
  const reports = new Map<string, ReturnType<typeof Promise.withResolvers<WorkflowAgentResult>>>();
  const reported = new Set<string>();
  let released = false;
  const finish = (taskId: string) => {
    const report = reports.get(taskId);
    assert(report != null, `finished an unknown child ${taskId}`);
    reported.add(taskId);
    report.resolve({ taskId, reportMarkdown: `report from ${taskId}` });
  };
  releaseChildren.push(() => {
    released = true;
    for (const taskId of reports.keys()) finish(taskId);
  });
  const reservations: string[] = [];
  const waits: string[] = [];
  let stops = 0;
  let changed = Promise.withResolvers<void>();
  const notify = () => {
    changed.resolve();
    changed = Promise.withResolvers<void>();
  };
  const adapter: WorkflowTaskAdapter = {
    async runAgent() {
      throw new Error("pipeline must reserve through createAgentTasks");
    },
    async createAgentTasks(specs, lifecycle) {
      const created: Array<{ taskId: string; status: "running" }> = [];
      for (const [index, spec] of specs.entries()) {
        const taskId = `task_${spec.id}`;
        reservations.push(taskId);
        reports.set(taskId, Promise.withResolvers<WorkflowAgentResult>());
        if (released) finish(taskId);
        await lifecycle?.onTaskCreated?.(index, taskId);
        created.push({ taskId, status: "running" });
      }
      notify();
      return created;
    },
    async waitForAgentTask(taskId) {
      const report = reports.get(taskId);
      assert(report != null, `waited for an unknown child ${taskId}`);
      waits.push(taskId);
      notify();
      return await report.promise;
    },
    async readSettledAgentResult(taskId) {
      const report = reports.get(taskId);
      assert(report != null, `read an unknown child ${taskId}`);
      return reported.has(taskId)
        ? { kind: "reported", report: await report.promise }
        : { kind: "live", executionId: `exec_${taskId}` };
    },
    async interruptRun() {
      stops += 1;
    },
  };
  return {
    adapter,
    reservations,
    waits,
    stops: () => stops,
    finish,
    /** Waits for `condition`; fails with the run's own outcome if `run` ends first. */
    async until(condition: () => boolean, run: Promise<unknown>) {
      const endedFirst = run.then(() => {
        throw new Error("the run ended before the awaited child activity");
      });
      while (!condition()) {
        await Promise.race([changed.promise, endedFirst]);
      }
    },
  };
}

function createService(
  sessionDir: string,
  adapter: WorkflowTaskAdapter,
  options: Partial<WorkflowServiceOptions> = {}
) {
  const runStore = new WorkflowRunStore({ sessionDir });
  const service = new WorkflowService({
    archiveAdmission: { getWorkflowArchiveRefusal: () => null },
    runStore,
    runtimeFactory: new QuickJSRuntimeFactory(),
    taskAdapter: adapter,
    generateRunId: () => RUN_ID,
    runnerId: "runner",
    ...options,
  });
  return { runStore, service };
}

/** Runs BROKEN until its script error: find-a finished, find-b is still running. */
async function failOnScriptError(
  service: WorkflowService,
  children: ReturnType<typeof createChildren>,
  script = createScript(BROKEN)
) {
  const started = service.startWorkflow({
    script,
    workspaceId: WORKSPACE_ID,
    projectTrusted: true,
    args: {},
  });
  await children.until(() => children.waits.length === 2, started);
  children.finish("task_find-a");
  await expect(started).rejects.toThrow("cannot read property 'id' of undefined");
}

describe("WorkflowService: a failed run continues from a corrected script", () => {
  test("a script error stops no agent, and the corrected script waits for the one still running", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-live");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, children.adapter);

    await failOnScriptError(service, children);
    const failed = await runStore.getRun(RUN_ID);
    expect(failed.status).toBe("failed");
    expect(failed.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["find-a", "completed"],
      ["find-b", "started"],
    ]);
    expect(children.stops()).toBe(0);

    const resumed = service.retryRunFromCheckpoint({ ...TARGET, script: createScript(CORRECTED) });
    await children.until(() => children.waits.length === 3, resumed);
    expect(children.waits[2]).toBe("task_find-b");
    children.finish("task_find-b");

    await expect(resumed).resolves.toMatchObject({ status: "completed", result: CORRECTED_RESULT });
    expect(children.reservations).toEqual(["task_find-a", "task_find-b"]);
    expect(children.stops()).toBe(0);
    const run = await runStore.getRun(RUN_ID);
    expect(run.status).toBe("completed");
    expect(run.source).toBe(CORRECTED);
    expect(run.workflow.sourceHash).toBe(createScript(CORRECTED).sourceHash);
  });

  test("the corrected script adopts the report of an agent that finished while the run was failed", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-adopt");
    const children = createChildren();
    const { service } = createService(tmp.path, children.adapter);
    await failOnScriptError(service, children);
    children.finish("task_find-b");

    await expect(
      service.retryRunFromCheckpoint({ ...TARGET, script: createScript(CORRECTED) })
    ).resolves.toMatchObject({ status: "completed", result: CORRECTED_RESULT });
    expect(children.waits).toEqual(["task_find-a", "task_find-b"]);
    expect(children.reservations).toEqual(["task_find-a", "task_find-b"]);
  });

  test("the same script is still refused, and the agents keep running", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-same");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, children.adapter);
    await failOnScriptError(service, children);

    await expect(service.retryRunFromCheckpoint(TARGET)).rejects.toThrow(
      "cannot be retried from checkpoint"
    );
    expect(children.stops()).toBe(0);
    expect((await runStore.getRun(RUN_ID)).status).toBe("failed");
  });

  test("a background resume continues from the corrected script too", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-background");
    const children = createChildren();
    const terminal = Promise.withResolvers<void>();
    const { runStore, service } = createService(tmp.path, children.adapter, {
      onBackgroundRunTerminal: () => terminal.resolve(),
    });
    await failOnScriptError(service, children);
    children.finish("task_find-b");

    await expect(
      service.retryRunFromCheckpointInBackground({ ...TARGET, script: createScript(CORRECTED) })
    ).resolves.toMatchObject({ status: "running" });
    await terminal.promise;

    const run = await runStore.getRun(RUN_ID);
    expect(run.status).toBe("completed");
    expect(run.source).toBe(CORRECTED);
    expect(run.events.findLast((event) => event.type === "result")).toMatchObject({
      result: CORRECTED_RESULT,
    });
  });

  test.each([[false], [true]])(
    "an interrupted run continues from a corrected script (background: %p)",
    async (background) => {
      using tmp = new DisposableTempDir("workflow-corrected-script-interrupted");
      const children = createChildren();
      const terminal = Promise.withResolvers<void>();
      const { runStore, service } = createService(tmp.path, children.adapter, {
        onBackgroundRunTerminal: () => terminal.resolve(),
      });
      // Stopped before its runner started: an interrupted run with nothing done yet.
      await expect(
        service.startWorkflow({
          script: createScript(BROKEN),
          workspaceId: WORKSPACE_ID,
          projectTrusted: true,
          args: {},
          abortSignal: AbortSignal.abort(),
        })
      ).rejects.toThrow("interrupted");

      const input = { ...TARGET, script: createScript(CORRECTED) };
      const resumed = background
        ? service.resumeRunInBackground(input).then(() => terminal.promise)
        : service.resumeRun(input);
      await children.until(() => children.waits.length === 2, resumed);
      children.finish("task_find-a");
      children.finish("task_find-b");
      await resumed;

      const run = await runStore.getRun(RUN_ID);
      expect(run.status).toBe("completed");
      expect(run.source).toBe(CORRECTED);
    }
  );

  test("agents the corrected script starts carry its workflow name", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-name");
    const children = createChildren();
    const names: Array<string | undefined> = [];
    const { service } = createService(tmp.path, children.adapter, {
      taskAdapterFactory: (_runId, workflowName) => {
        names.push(workflowName);
        return children.adapter;
      },
    });
    await failOnScriptError(service, children);
    children.finish("task_find-b");
    const renamed = `export const meta = { name: "Renamed", description: "Corrected" };\n${CORRECTED}`;

    await service.retryRunFromCheckpoint({ ...TARGET, script: createScript(renamed) });

    expect(names).toEqual(["demo", "renamed"]);
  });

  describe("admission of the corrected script", () => {
    const SKILL = {
      sourceKind: "skill",
      scope: "global",
      requestedScriptPath: "skill://demo/workflow.js",
      canonicalScriptPath: "skill://demo/workflow.js",
    } as const;

    async function expectRefused(
      service: WorkflowService,
      runStore: WorkflowRunStore,
      input: Parameters<WorkflowService["retryRunFromCheckpoint"]>[0],
      message: string
    ) {
      const stored = await runStore.getRun(RUN_ID);
      await expect(service.retryRunFromCheckpoint(input)).rejects.toThrow(message);
      await expect(service.retryRunFromCheckpointInBackground(input)).rejects.toThrow(message);
      expect(await runStore.getRun(RUN_ID)).toMatchObject({
        status: "failed",
        source: stored.source,
        workflow: stored.workflow,
      });
    }

    test("a project script needs project trust, even when the stored script did not", async () => {
      using tmp = new DisposableTempDir("workflow-corrected-script-trust");
      const children = createChildren();
      const { runStore, service } = createService(tmp.path, children.adapter, {
        assertStoredPluginWorkflowReviewed: async () => undefined,
      });
      await failOnScriptError(service, children, createScript(BROKEN, SKILL));

      await expectRefused(
        service,
        runStore,
        { ...TARGET, projectTrusted: false, script: createScript(CORRECTED) },
        "Project trust is required"
      );
    });

    test("a skill script must pass the consent gate with its own source", async () => {
      using tmp = new DisposableTempDir("workflow-corrected-script-consent");
      const children = createChildren();
      const { runStore, service } = createService(tmp.path, children.adapter, {
        assertStoredPluginWorkflowReviewed: async (stored) => {
          if (stored.source === CORRECTED) throw new Error("skill workflow is not reviewed");
        },
      });
      await failOnScriptError(service, children);

      await expectRefused(
        service,
        runStore,
        { ...TARGET, script: createScript(CORRECTED, SKILL) },
        "skill workflow is not reviewed"
      );
    });

    test.each([
      [
        "accept the args the run was started with",
        'argsSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] }',
        "topic",
      ],
      ["declare valid phases", "phases: []", "meta.phases must declare at least one phase"],
    ])("the script must %s", async (_rule, declaration, message) => {
      using tmp = new DisposableTempDir("workflow-corrected-script-meta");
      const children = createChildren();
      const { runStore, service } = createService(tmp.path, children.adapter);
      await failOnScriptError(service, children);
      const declared = `export const meta = { name: "Declared", description: "Refused", ${declaration} };
${CORRECTED}`;

      await expectRefused(
        service,
        runStore,
        { ...TARGET, script: createScript(declared) },
        message
      );
    });

    test("the script receives the run's args as its own schema normalises them", async () => {
      using tmp = new DisposableTempDir("workflow-corrected-script-defaults");
      const children = createChildren();
      const { runStore, service } = createService(tmp.path, children.adapter);
      await failOnScriptError(service, children);
      const withDefault = `export const meta = {
  name: "Topic default",
  description: "Declares an arg the run never had, with a default",
  argsSchema: { type: "object", properties: { topic: { type: "string", default: "nobody" } }, required: ["topic"] }
};
${CORRECTED.replace("({ agent, pipeline })", "({ agent, args, pipeline })").replace('"nobody"', "args.topic")}`;

      const resumed = service.retryRunFromCheckpoint({
        ...TARGET,
        script: createScript(withDefault),
      });
      await children.until(() => children.waits.length === 3, resumed);
      children.finish("task_find-b");

      await expect(resumed).resolves.toMatchObject({
        status: "completed",
        result: CORRECTED_RESULT,
      });
      expect((await runStore.getRun(RUN_ID)).args).toEqual({ topic: "nobody" });
    });
  });
});

describe("WorkflowService: a run that completes stops the agents it no longer waits for", () => {
  test("an agent the corrected script no longer asks for is stopped when the run completes", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-dropped");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, children.adapter);
    await failOnScriptError(service, children);
    const withoutB = CORRECTED.replace('["a", "b"]', '["a"]');

    await expect(
      service.retryRunFromCheckpoint({ ...TARGET, script: createScript(withoutB) })
    ).resolves.toMatchObject({
      status: "completed",
      result: { reportMarkdown: "report from task_find-a for nobody" },
    });

    expect(children.stops()).toBe(1);
    const run = await runStore.getRun(RUN_ID);
    expect(run.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["find-a", "completed"],
      ["find-b", "failed"],
    ]);
    expect(run.steps[1]?.error).toContain("find-b");
  });

  test("the run still completes when the agent left running cannot be stopped", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-stop-fails");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, {
      ...children.adapter,
      async interruptRun() {
        throw new Error("stop failed");
      },
    });
    await failOnScriptError(service, children);
    const withoutB = CORRECTED.replace('["a", "b"]', '["a"]');

    await expect(
      service.retryRunFromCheckpoint({ ...TARGET, script: createScript(withoutB) })
    ).resolves.toMatchObject({ status: "completed" });

    // Not recorded as stopped: it may still be running.
    const run = await runStore.getRun(RUN_ID);
    expect(run.steps.find((step) => step.stepId === "find-b")?.status).toBe("started");
  });

  test("a patch step that never finished is not an agent to stop", async () => {
    using tmp = new DisposableTempDir("workflow-corrected-script-patch-step");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, children.adapter);
    const started = service.startWorkflow({
      script: createScript(BROKEN),
      workspaceId: WORKSPACE_ID,
      projectTrusted: true,
      args: {},
    });
    await children.until(() => children.waits.length === 2, started);
    // A patch step carries the task id of the agent whose patch it applies.
    await runStore.recordStepStarted(RUN_ID, {
      stepId: "apply-find-a",
      inputHash: "sha256:apply-find-a",
      taskId: "task_find-a",
      startedAt: "2026-05-29T00:00:00.000Z",
    });
    children.finish("task_find-a");
    await expect(started).rejects.toThrow("cannot read property 'id' of undefined");
    children.finish("task_find-b");

    await service.retryRunFromCheckpoint({ ...TARGET, script: createScript(CORRECTED) });

    expect(children.stops()).toBe(0);
    const run = await runStore.getRun(RUN_ID);
    expect(run.steps.find((step) => step.stepId === "apply-find-a")?.status).toBe("started");
  });

  test("a script that catches a stage error and returns leaves no agent running", async () => {
    using tmp = new DisposableTempDir("workflow-caught-stage-error");
    const children = createChildren();
    const { runStore, service } = createService(tmp.path, children.adapter);
    const catching = `export default function workflow({ agent, pipeline }) {
  try {
    pipeline(
      ["a", "b"],
      (item) => agent("Find " + item, { id: "find-" + item }),
      () => {
        throw new Error("stage failed");
      }
    );
  } catch (error) {
    return { reportMarkdown: "gave up: " + error.message };
  }
}
`;

    const started = service.startWorkflow({
      script: createScript(catching),
      workspaceId: WORKSPACE_ID,
      projectTrusted: true,
      args: {},
    });
    await children.until(() => children.waits.length === 2, started);
    children.finish("task_find-a");

    await expect(started).resolves.toMatchObject({ status: "completed" });
    expect(children.stops()).toBe(1);
    const run = await runStore.getRun(RUN_ID);
    expect(run.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["find-a", "completed"],
      ["find-b", "failed"],
    ]);
  });
});
