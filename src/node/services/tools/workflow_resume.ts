import { tool } from "ai";
import type { z } from "zod";
import { bridgedCallOf } from "@/node/services/xumToolBridge/bridgedCall";
import { nodeClock } from "@/node/utils/hostClock";

import { getErrorMessage } from "@/common/utils/errors";
import { capWorkflowResultForModel } from "@/common/utils/workflowRunMessages";
import type {
  ToolConfiguration,
  ToolFactory,
  WorkflowResumeServiceInput,
} from "@/common/utils/tools/tools";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import {
  describeFailedWorkflowRunRecovery,
  getWorkflowCheckpointRetryEligibility,
} from "@/common/utils/workflowRetryEligibility";
import { WorkflowRunRecordSchema } from "@/common/orpc/schemas";
import {
  BashOnlyWorkflowResumeToolArgsSchema,
  WorkflowResumeToolResultSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import { isWorkflowRunAlreadyActiveError } from "@/node/services/workflows/WorkflowRunner";
import { isWorkflowRunTaskId } from "./taskId";
import { resolveToolWorkflowScript } from "./workflowScriptInput";
import {
  emitWorkflowRunAttachedEvent,
  foregroundWorkflowOptions,
  markWorkflowDelivered,
  parseToolResult,
  recordBackgroundWorkflowRunReference,
  requireWorkspaceId,
} from "./toolUtils";

type WorkflowResumeMode = "resume" | "retry_from_checkpoint";

type WorkflowResumeService = Required<
  Pick<
    NonNullable<ToolConfiguration["workflowService"]>,
    | "getRun"
    | "resumeRun"
    | "resumeRunInBackground"
    | "retryRunFromCheckpoint"
    | "retryRunFromCheckpointInBackground"
  >
>;

function requireWorkflowResumeService(config: ToolConfiguration): WorkflowResumeService {
  const workflowService = config.workflowService;
  if (!workflowService) {
    throw new Error("workflow_resume requires workflowService");
  }
  if (
    workflowService.getRun == null ||
    workflowService.resumeRun == null ||
    workflowService.resumeRunInBackground == null ||
    workflowService.retryRunFromCheckpoint == null ||
    workflowService.retryRunFromCheckpointInBackground == null
  ) {
    throw new Error("workflow_resume requires workflow run lifecycle support");
  }
  return {
    getRun: workflowService.getRun.bind(workflowService),
    resumeRun: workflowService.resumeRun.bind(workflowService),
    resumeRunInBackground: workflowService.resumeRunInBackground.bind(workflowService),
    retryRunFromCheckpoint: workflowService.retryRunFromCheckpoint.bind(workflowService),
    retryRunFromCheckpointInBackground:
      workflowService.retryRunFromCheckpointInBackground.bind(workflowService),
  };
}

async function getWorkflowRunForWorkspace(
  service: WorkflowResumeService,
  workspaceId: string,
  runId: string
): Promise<WorkflowRunRecord | null> {
  const run = await service.getRun({ workspaceId, runId });
  if (run == null) {
    return null;
  }
  // safeParse keeps the failure actionable: an unreadable record should produce a concise
  // tool error instead of leaking a verbose zod stack (self-healing doctrine).
  const parsed = WorkflowRunRecordSchema.safeParse(run);
  if (!parsed.success) {
    throw new Error(`Workflow run record is unreadable: ${runId}`);
  }
  return parsed.data;
}

function getLatestWorkflowResult(run: WorkflowRunRecord): unknown {
  return run.events.findLast((event) => event.type === "result")?.result ?? null;
}

/**
 * Resuming an interrupted/crashed run only replays durable state (never re-executes completed
 * steps), so it is the safe default. Checkpoint retry of a *failed* run re-executes whatever
 * followed the last durable event, so it must be requested explicitly — see the user rationale
 * captured in this tool's description.
 */
function assertRunStatusAllowsMode(
  run: WorkflowRunRecord,
  mode: WorkflowResumeMode,
  correctedScript: boolean
): void {
  if (mode === "retry_from_checkpoint") {
    if (run.status !== "failed") {
      throw new Error(
        `retry_from_checkpoint requires a failed workflow run; ${run.id} is ${run.status}. ` +
          "Use mode 'resume' (or omit mode) for interrupted or crash-orphaned runs."
      );
    }
    const eligibility = getWorkflowCheckpointRetryEligibility(run, { correctedScript });
    if (!eligibility.canRetry) {
      const recovery = describeFailedWorkflowRunRecovery(run);
      // When no script can continue the run, the recovery text gives that reason itself.
      throw new Error(
        getWorkflowCheckpointRetryEligibility(run, { correctedScript: true }).canRetry
          ? `${eligibility.reason ?? "Workflow run cannot be retried from checkpoint"}. ${recovery}`
          : recovery
      );
    }
    return;
  }

  if (run.status === "failed") {
    throw new Error(
      `Workflow run failed: ${run.id}. Resume without a script only continues interrupted or crash-orphaned runs. ` +
        describeFailedWorkflowRunRecovery(run)
    );
  }
}

/**
 * The error of a resumed run that failed again, with what is left of the run, as workflow_run
 * says it for a first failure. A dispatch refused before its runner started appended no event
 * and keeps its own error.
 */
async function describeResumeFailure(
  service: WorkflowResumeService,
  input: WorkflowResumeServiceInput,
  eventsBefore: number,
  onFailure: ((run: WorkflowRunRecord) => Promise<void>) | undefined,
  error: unknown
): Promise<unknown> {
  const run = await getWorkflowRunForWorkspace(service, input.workspaceId, input.runId).catch(
    () => null
  );
  if (run?.status !== "failed" || run.events.length === eventsBefore) {
    return error;
  }
  await onFailure?.(run);
  return new Error(`${getErrorMessage(error)}. ${describeFailedWorkflowRunRecovery(run)}`, {
    cause: error,
  });
}

async function dispatchWorkflowResume(
  service: WorkflowResumeService,
  mode: WorkflowResumeMode,
  input: WorkflowResumeServiceInput,
  options: {
    background: boolean;
    foreground: ReturnType<typeof foregroundWorkflowOptions>;
    eventsBefore: number;
    onFailure?: (run: WorkflowRunRecord) => Promise<void>;
  }
): Promise<{ runId: string; status: string; result: unknown }> {
  const foregroundInput = { ...input, ...options.foreground };
  try {
    if (mode === "retry_from_checkpoint") {
      return options.background
        ? await service.retryRunFromCheckpointInBackground(input)
        : await service.retryRunFromCheckpoint(foregroundInput);
    }
    return options.background
      ? await service.resumeRunInBackground(input)
      : await service.resumeRun(foregroundInput);
  } catch (error: unknown) {
    if (isWorkflowRunAlreadyActiveError(error, input.runId)) {
      // Keep the lease diagnostics (owner, freshness) the runner put in the message.
      throw new Error(
        `${getErrorMessage(error)}. It does not need resuming — await it with task_await.`
      );
    }
    throw await describeResumeFailure(
      service,
      input,
      options.eventsBefore,
      options.onFailure,
      error
    );
  }
}

type WorkflowResumeToolArgs = z.output<typeof BashOnlyWorkflowResumeToolArgsSchema> & {
  run_in_background?: boolean | null;
};

function workflowResumeInputSchema(config: ToolConfiguration) {
  return config.bashVariant === "bashOnly"
    ? BashOnlyWorkflowResumeToolArgsSchema
    : TOOL_DEFINITIONS.workflow_resume.schema;
}

export const createWorkflowResumeTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.workflow_resume.description,
    inputSchema: workflowResumeInputSchema(config),
    execute: async (args: WorkflowResumeToolArgs, options): Promise<unknown> => {
      const bridged = bridgedCallOf(options);
      const workspaceId = requireWorkspaceId(config, "workflow_resume");
      const workflowService = requireWorkflowResumeService(config);

      const runId = args.run_id.trim();
      if (!isWorkflowRunTaskId(runId)) {
        throw new Error(
          `workflow_resume requires a workflow run ID (wfr_...); got: ${args.run_id}. ` +
            "Discover run IDs with task_list or from a prior workflow_run result."
        );
      }

      const run = await getWorkflowRunForWorkspace(workflowService, workspaceId, runId);
      if (run == null) {
        throw new Error(`Workflow run not found in this workspace: ${runId}`);
      }

      const hasScript = args.script_path != null || args.script_source != null;
      // A corrected script is itself the explicit request to continue a failed run.
      const mode: WorkflowResumeMode =
        hasScript && run.status === "failed" ? "retry_from_checkpoint" : (args.mode ?? "resume");
      // Wall clock: the sidecar stores it as createdAtMs beside WorkflowService times (#7282).
      const invocationStartedAtMs = nodeClock.nowMs();

      // Idempotent success: the work is already done, so hand back the durable result instead
      // of failing the agent's recovery loop (e.g. resuming after a crash that actually finished).
      if (run.status === "completed" && mode === "resume") {
        await markWorkflowDelivered(config, workspaceId, run);
        return parseToolResult(
          WorkflowResumeToolResultSchema,
          {
            status: "completed",
            runId,
            result: capWorkflowResultForModel(runId, getLatestWorkflowResult(run)),
            mode,
            note: "Workflow run had already completed; returning its existing result without re-running.",
            run,
          },
          "workflow_resume"
        );
      }

      assertRunStatusAllowsMode(run, mode, hasScript);
      const script = hasScript ? await resolveToolWorkflowScript(config, args) : undefined;

      await bridged?.started({ kind: "workflow_run", runId });
      await emitWorkflowRunAttachedEvent({
        bashCall: bridged?.bashCall,
        config,
        workspaceId,
        toolCallId: options.toolCallId,
        runId: run.id,
        run,
      });

      const dispatched = await dispatchWorkflowResume(
        workflowService,
        mode,
        {
          workspaceId,
          runId,
          projectTrusted: config.trusted === true,
          ...(script != null ? { script } : {}),
        },
        {
          background: args.run_in_background === true,
          foreground: foregroundWorkflowOptions(options.abortSignal, bridged),
          eventsBefore: run.events.length,
          onFailure: bridged
            ? (failed) => markWorkflowDelivered(config, workspaceId, failed)
            : undefined,
        }
      );

      // Background-style resumes outlive this turn; persist provenance so the run is
      // rediscoverable (task_await/task_list) and its terminal result re-engages the agent.
      // Deliberately AFTER the dispatch, unlike workflow_run's onRunCreated record: the
      // resumed run sits in an old terminal state until the dispatch durably restarts it, and
      // a pre-dispatch reference would let a crash in that window make startup recovery
      // deliver the stale failure/interruption as a current wake. Recording late fails safe
      // instead (a crash loses this resume's wake); with the process alive, delivery always
      // waits for the owner to go idle, by which point this record is durable.
      const isBackgroundDispatch =
        args.run_in_background === true || dispatched.status === "backgrounded";
      if (isBackgroundDispatch) {
        await recordBackgroundWorkflowRunReference(config, runId, invocationStartedAtMs);
      }

      const refreshedRun = await getWorkflowRunForWorkspace(workflowService, workspaceId, runId);
      // Background dispatch resolves at lease acquisition, which can race the runner's
      // `running` status append. A snapshot still showing the pre-dispatch status is stale:
      // embedding it would freeze the UI card (and mislead the agent) on a status the run has
      // already left, with no poller applying after the tool result lands. Omit it; the
      // result's `status` field plus run polling converge on the live state.
      const refreshedRunIsStale =
        isBackgroundDispatch && refreshedRun != null && refreshedRun.status === run.status;

      // Foreground only: a background dispatch can still observe the stale pre-dispatch
      // terminal status, and settling it would absorb the retried run's future terminal wake.
      // The settled marker binds to the run's terminal generation (updatedAt), so it needs a
      // refreshed record that reflects the dispatched terminal status; when the refresh failed
      // or lags, skip the marker and the wake settles as consumed from the tool result in
      // history on the next scan (worst case one redundant wake for a kernel-nested resume).
      if (
        !isBackgroundDispatch &&
        refreshedRun != null &&
        refreshedRun.status === dispatched.status
      ) {
        await markWorkflowDelivered(config, workspaceId, refreshedRun);
      }

      return parseToolResult(
        WorkflowResumeToolResultSchema,
        {
          status: dispatched.status,
          runId: dispatched.runId,
          result: capWorkflowResultForModel(dispatched.runId, dispatched.result),
          mode,
          ...(refreshedRun != null && !refreshedRunIsStale ? { run: refreshedRun } : {}),
        },
        "workflow_resume"
      );
    },
  });
};
