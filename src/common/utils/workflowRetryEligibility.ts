import type { EvaluationAdmission } from "@/common/types/evaluation";
import { WORKFLOW_EVALUATION_STEP_ERROR_NAME } from "@/common/types/evaluation";
import {
  listStartedAgentSteps,
  type WorkflowRunEvent,
  type WorkflowRunRecord,
} from "@/common/types/workflow";
import { EVALUATION_MAX_ATTEMPTS } from "@/constants/evaluation";

export const WORKFLOW_CHECKPOINT_RETRY_ERROR_MESSAGE = "Execution interrupted";
export const WORKFLOW_EVALUATION_ATTEMPTS_EXHAUSTED_RETRY_REASON =
  "Workflow run cannot be retried from checkpoint: the failed evaluation step has no attempts left";

export interface WorkflowCheckpointRetryEligibility {
  canRetry: boolean;
  reason: string | null;
}

type WorkflowPatchEvent = Extract<WorkflowRunEvent, { type: "patch" }>;

/**
 * `correctedScript`: the retry continues from a script the caller supplies. Rerunning the stored
 * script only helps when the failure was not the script's doing, hence the rules on the latest
 * error; a corrected script may answer any failure, so only the patch rule still applies to it.
 */
export function getWorkflowCheckpointRetryEligibility(
  run: WorkflowRunRecord | null | undefined,
  options: { correctedScript?: boolean } = {}
): WorkflowCheckpointRetryEligibility {
  if (run == null) {
    return { canRetry: false, reason: "Workflow run is not available" };
  }
  if (run.status !== "failed") {
    return { canRetry: false, reason: `Workflow run is not failed: ${run.id}` };
  }
  const sameScriptReason = options.correctedScript === true ? null : getSameScriptRetryRefusal(run);
  if (sameScriptReason != null) {
    return { canRetry: false, reason: sameScriptReason };
  }
  const unsafePatchReason = getUnsafePatchRetryReason(run);
  if (unsafePatchReason != null) {
    return { canRetry: false, reason: unsafePatchReason };
  }
  return { canRetry: true, reason: null };
}

function getSameScriptRetryRefusal(run: WorkflowRunRecord): string | null {
  const latestError = run.events.findLast((event) => event.type === "error");
  const failedEvaluation = findFailedEvaluationAdmission(run, latestError?.message);
  if (
    latestError?.message !== WORKFLOW_CHECKPOINT_RETRY_ERROR_MESSAGE &&
    failedEvaluation === undefined
  ) {
    return "Workflow run cannot be retried from checkpoint";
  }
  // The admission's attempt is the last billable attempt admitted; once it
  // reaches the cap the runner would only record `attempts-exhausted` (which
  // keeps that admission), so offering another retry would loop forever.
  if (failedEvaluation !== undefined && failedEvaluation.attempt >= EVALUATION_MAX_ATTEMPTS) {
    return WORKFLOW_EVALUATION_ATTEMPTS_EXHAUSTED_RETRY_REASON;
  }
  return null;
}

/**
 * What is left of a failed run and how to go on, for the message that reports the failure. The
 * model otherwise sees only the error and starts the whole run again, while the agents of the
 * failed run keep working for nobody.
 */
export function describeFailedWorkflowRunRecovery(run: WorkflowRunRecord): string {
  const running = listStartedAgentSteps(run).length;
  const correctedScript = getWorkflowCheckpointRetryEligibility(run, { correctedScript: true });
  if (!correctedScript.canRetry) {
    return (
      `${correctedScript.reason ?? "The run cannot continue"}. Start a fresh run with workflow_run.` +
      (running === 0
        ? ""
        : ` The failed run still has running agents (${running}): task_stop with the run ID stops them.`)
    );
  }
  const finished = run.steps.filter((step) => step.status === "completed").length;
  const sameScript = canRetryWorkflowFromCheckpoint(run)
    ? " If the script is not at fault, mode 'retry_from_checkpoint' reruns it unchanged."
    : "";
  return (
    `The run keeps its finished steps (${finished}) and its running agents (${running}). ` +
    "To continue, fix the script and call workflow_resume with the run ID and script_source (or script_path): " +
    "finished steps are not run again and running agents are waited for." +
    sameScript +
    (running === 0 ? "" : " To give up instead, task_stop with the run ID stops those agents.")
  );
}

export function canRetryWorkflowFromCheckpoint(run: WorkflowRunRecord | null | undefined): boolean {
  return getWorkflowCheckpointRetryEligibility(run).canRetry;
}

/**
 * A run that failed because an `evaluate()` step failed (provider error,
 * deadline, revoked key, …) is retryable: the runner re-attempts that step with
 * its persisted admission (same model selection, attempt + 1, capped) and
 * replays every completed step. The failed record carries the exact error the
 * runner raised; the run's latest error is that text, optionally prefixed by
 * the error name when the sandbox rethrew it. Only those two exact forms
 * count: an author-thrown error that merely embeds the message does not.
 *
 * Known limitations (accepted in #4363, not bugs to patch here):
 * - A first attempt that fails before admission writes no step record, so it is not
 *   checkpoint-retryable; nothing was admitted or billed, and a fresh run is the remedy.
 *   Changing that needs a persisted, runner-decided failure classification.
 * - Only this run's own steps are inspected: a child run's failed `evaluate()` does not make
 *   the parent's nested-workflow step retryable from checkpoint.
 */
function findFailedEvaluationAdmission(
  run: WorkflowRunRecord,
  latestErrorMessage: string | undefined
): EvaluationAdmission | undefined {
  if (latestErrorMessage === undefined) {
    return undefined;
  }
  for (const step of run.steps) {
    if (
      step.status === "failed" &&
      step.evaluation != null &&
      step.error !== undefined &&
      (latestErrorMessage === step.error ||
        latestErrorMessage === `${WORKFLOW_EVALUATION_STEP_ERROR_NAME}: ${step.error}`)
    ) {
      return step.evaluation;
    }
  }
  return undefined;
}

function getUnsafePatchRetryReason(run: WorkflowRunRecord): string | null {
  const latestPatchEventsByStep = new Map<string, WorkflowPatchEvent>();
  for (const event of run.events) {
    if (event.type === "patch") {
      latestPatchEventsByStep.set(getPatchEventKey(event), event);
    }
  }

  for (const event of latestPatchEventsByStep.values()) {
    if (event.status === "started" || event.status === "failed") {
      return "Workflow run cannot be retried from checkpoint with unfinished patch steps";
    }
    if (!hasCompletedPatchStep(run, event)) {
      return "Workflow run cannot be retried from checkpoint with incomplete patch step records";
    }
  }
  return null;
}

function hasCompletedPatchStep(run: WorkflowRunRecord, event: WorkflowPatchEvent): boolean {
  return run.steps.some(
    (step) =>
      step.stepId === event.stepId &&
      step.taskId === event.sourceTaskId &&
      step.status === "completed" &&
      step.result?.structuredOutput != null
  );
}

function getPatchEventKey(event: WorkflowPatchEvent): string {
  return `${event.stepId}\0${event.sourceTaskId}`;
}
