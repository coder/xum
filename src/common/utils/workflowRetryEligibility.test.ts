import { describe, expect, test } from "bun:test";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import {
  WORKFLOW_CHECKPOINT_RETRY_ERROR_MESSAGE,
  describeFailedWorkflowRunRecovery,
} from "./workflowRetryEligibility";

const AT = "2026-01-01T00:00:00.000Z";
type Events = WorkflowRunRecord["events"];
type Steps = WorkflowRunRecord["steps"];

function failedRun(
  input: { error?: string; events?: Events; steps?: Steps } = {}
): WorkflowRunRecord {
  const events: Events = [
    ...(input.events ?? []),
    { sequence: 90, type: "error", at: AT, message: input.error ?? "TypeError: x is undefined" },
    { sequence: 91, type: "status", at: AT, status: "failed" },
  ];
  return {
    id: "wfr_demo",
    workspaceId: "workspace-1",
    workflow: { name: "demo", description: "Demo workflow", scope: "built-in", executable: true },
    source: "export default function workflow() { return null; }\n",
    sourceHash: "sha256:demo",
    args: {},
    status: "failed",
    createdAt: AT,
    updatedAt: AT,
    events,
    steps: input.steps ?? [],
  };
}

const RUNNING_AGENT = {
  events: [
    { sequence: 1, type: "task", at: AT, stepId: "find-b", taskId: "task_b", status: "started" },
  ] satisfies Events,
  steps: [
    { stepId: "find-b", inputHash: "sha256:b", status: "started", taskId: "task_b", startedAt: AT },
  ] satisfies Steps,
};

describe("describeFailedWorkflowRunRecovery", () => {
  test("a script error is answered with a corrected script, not a rerun of the same one", () => {
    const recovery = describeFailedWorkflowRunRecovery(failedRun());

    expect(recovery).toContain("script_source");
    expect(recovery).not.toContain("retry_from_checkpoint");
  });

  test("a failure the script did not cause may also rerun the script unchanged", () => {
    const recovery = describeFailedWorkflowRunRecovery(
      failedRun({ error: WORKFLOW_CHECKPOINT_RETRY_ERROR_MESSAGE })
    );

    expect(recovery).toContain("script_source");
    expect(recovery).toContain("retry_from_checkpoint");
  });

  test("task_stop is offered only while an agent of the run is still running", () => {
    expect(describeFailedWorkflowRunRecovery(failedRun(RUNNING_AGENT))).toContain("task_stop");
    expect(describeFailedWorkflowRunRecovery(failedRun())).not.toContain("task_stop");
  });

  test("a run with an unfinished patch step can only start again, and its agents can be stopped", () => {
    const unfinishedPatch: Events = [
      {
        sequence: 2,
        type: "patch",
        at: AT,
        stepId: "apply",
        sourceTaskId: "task_a",
        status: "started",
      },
    ];
    const recovery = describeFailedWorkflowRunRecovery(
      failedRun({
        events: [...RUNNING_AGENT.events, ...unfinishedPatch],
        steps: RUNNING_AGENT.steps,
      })
    );

    expect(recovery).toContain("workflow_run");
    expect(recovery).not.toContain("script_source");
    expect(recovery).toContain("task_stop");
  });
});
