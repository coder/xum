/* eslint-disable @typescript-eslint/require-await */
import { describe, expect, test } from "bun:test";
import { getErrorMessage } from "@/common/utils/errors";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { WorkflowRunner } from "./WorkflowRunner";

const RUN_ID = "wfr_script_errors";

/** Runs a script whose agents all report `report <id>`, and records which agents were started. */
async function runScript(source: string) {
  using tmp = new DisposableTempDir("workflow-runner-script-errors");
  const store = new WorkflowRunStore({ sessionDir: tmp.path, staleLeaseMs: 100 });
  await store.createRun({
    id: RUN_ID,
    workspaceId: "workspace-1",
    workflow: { name: "script", description: "Script", scope: "built-in", executable: true },
    source,
    args: {},
    now: "2026-05-29T00:00:00.000Z",
  });
  const started: string[] = [];
  const report = (id: string) => ({
    taskId: `task_${id}`,
    reportMarkdown: `report ${id}`,
    structuredOutput: {},
  });
  const runner = new WorkflowRunner({
    runStore: store,
    runtimeFactory: new QuickJSRuntimeFactory(),
    runnerId: "runner-a",
    taskAdapter: {
      async runAgent(spec) {
        started.push(spec.id);
        return report(spec.id);
      },
      async createAgentTasks(specs, lifecycle) {
        for (const [index, spec] of specs.entries()) {
          started.push(spec.id);
          await lifecycle?.onTaskCreated?.(index, `task_${spec.id}`);
        }
        return specs.map((spec) => ({ taskId: `task_${spec.id}`, status: "starting" as const }));
      },
      async waitForAgentTask(taskId) {
        return report(taskId.replace("task_", ""));
      },
    },
  });
  const outcome = await runner.run(RUN_ID).then(
    (result) => ({ reportMarkdown: result.reportMarkdown, error: undefined }),
    (error: unknown) => ({ reportMarkdown: undefined, error: getErrorMessage(error) })
  );
  return { ...outcome, started };
}

describe("WorkflowRunner script errors", () => {
  // An agent() call inside pipeline()/parallel() only schedules the agent, so a stage or thunk
  // that keeps the call for itself would read a placeholder. That used to surface as a TypeError
  // in a later stage, after the children had already run.
  test.each([
    {
      name: "a pipeline stage wraps its agent call",
      body: `return pipeline(["auth", "db"], (lane) => ({ lane, found: agent("Review " + lane, { id: "review-" + lane }) }));`,
      named: ["review-auth"],
    },
    {
      name: "a pipeline stage starts two agents",
      body: `return pipeline(["auth"], (lane) => { agent("A", { id: "a-" + lane }); return agent("B", { id: "b-" + lane }); });`,
      named: ["a-auth", "b-auth"],
    },
    {
      name: "a later item's first pipeline stage wraps its agent call",
      body: `return pipeline(["auth", "db"], (lane) => {
    const review = agent("Review " + lane, { id: "review-" + lane });
    return lane === "db" ? [review] : review;
  });`,
      named: ["review-db"],
    },
    {
      name: "a parallel thunk wraps its agent call",
      body: `return parallel(["auth", "db"].map((lane) => () => ({ lane, found: agent("Review " + lane, { id: "review-" + lane }) })));`,
      named: ["review-auth"],
    },
    {
      name: "a parallel thunk starts two agents",
      body: `return parallel([() => agent("Ok", { id: "ok" }), () => { agent("A", { id: "a" }); return agent("B", { id: "b" }); }]);`,
      named: ["a", "b"],
    },
  ])("fails before any agent starts when $name", async ({ body, named }) => {
    const { error, started } = await runScript(
      `export default function workflow({ agent, parallel, pipeline }) {\n  ${body}\n}\n`
    );

    expect(started).toEqual([]);
    for (const agentId of named) {
      expect(error).toContain(`"${agentId}"`);
    }
  });

  test("a pipeline stage receives the original item as its third argument", async () => {
    const { reportMarkdown } =
      await runScript(`export default function workflow({ agent, pipeline }) {
  const results = pipeline(
    ["auth", "db"],
    (lane) => agent("Review " + lane, { id: "review-" + lane }),
    (review, index, lane) => lane + "#" + index + "=" + review,
    (joined, index, lane) => joined + "!" + lane
  );
  return { reportMarkdown: results.join("|") };
}
`);

    expect(reportMarkdown).toBe("auth#0=report review-auth!auth|db#1=report review-db!db");
  });

  test.each([
    {
      name: "a pipeline inside a parallel thunk",
      body: `parallel(
    ["auth", "db"].map((lane) => () =>
      pipeline(
        [lane],
        (item) => agent("Review " + item, { id: "review-" + item }),
        (review, index, item) => item + "=" + review
      )[0]
    )
  )`,
      expected: "auth=report review-auth|db=report review-db",
    },
    {
      name: "a parallel inside a pipeline stage",
      body: `pipeline(
    ["auth", "db"],
    (lane) => agent("Review " + lane, { id: "review-" + lane }),
    (review, index, lane) =>
      parallel([() => agent("Verify " + lane, { id: "verify-" + lane })]).map(
        (verdict) => review + "+" + verdict
      )[0]
  )`,
      expected: "report review-auth+report verify-auth|report review-db+report verify-db",
    },
  ])("$name runs its own agents", async ({ body, expected }) => {
    const { reportMarkdown } = await runScript(
      `export default function workflow({ agent, parallel, pipeline }) {
  const results = ${body};
  return { reportMarkdown: results.join("|") };
}
`
    );

    expect(reportMarkdown).toBe(expected);
  });

  test("a script error names the script line that raised it", async () => {
    const { error } = await runScript(`export default function workflow({ agent }) {
  const review = agent("Review", { id: "review" });
  const findings = review.findings;
  return { reportMarkdown: findings.join(",") };
}
`);

    expect(error).toBe(
      "TypeError: cannot read property 'join' of undefined (workflow script line 4)"
    );
  });

  test("a script error names the author's line when an export statement spans lines", async () => {
    const { error } = await runScript(`export
const separator = ",";
export default
function workflow({ agent }) {
  const review = agent("Review", { id: "review" });
  return { reportMarkdown: review.findings.join(separator) };
}
`);

    expect(error).toBe(
      "TypeError: cannot read property 'join' of undefined (workflow script line 6)"
    );
  });

  // QuickJS records no line for a function written on one line, so the error falls back to the
  // nearest caller in the script: here the end of the pipeline() call that owns the stage.
  test("a script error inside a one-line function names the nearest script line", async () => {
    const { error } = await runScript(`export default function workflow({ agent, pipeline }) {
  const results = pipeline(
    ["auth"],
    (lane) => agent("Review " + lane, { id: "review-" + lane }),
    (review) => review.findings.length
  );
  return { reportMarkdown: String(results) };
}
`);

    expect(error).toBe(
      "TypeError: cannot read property 'length' of undefined (workflow script near line 6)"
    );
  });
});
