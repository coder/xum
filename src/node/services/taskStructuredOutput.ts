/**
 * A task's structured output: the schema of the result it owes, the check of what it submitted
 * with agent_report, and the prompt that asks a task for its completion. TaskService applies them
 * to workflow steps and `xum run --output-schema` to its run.
 */
import type { ErrorEvent } from "@/common/types/stream";
import {
  formatJsonSchemaValidationErrors,
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
  type JsonSchemaValidationError,
} from "@/common/utils/jsonSchemaSubset";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import { TASK_RECOVERY_DIAGNOSTIC_MAX_CHARS } from "@/constants/agentMessaging";
import {
  uncheckedReason,
  type JsonSchemaCheckVerdict,
  type JsonSchemaChecker,
} from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";

/** The fields of a workspace row (config entry or metadata) that decide the schema it owes. */
interface TaskOutputSchemaSource {
  workflowTask?: { outputSchema?: unknown } | null;
  taskOutputSchema?: unknown;
  parentWorkspaceId?: string | null;
}

/**
 * The schema of the structured result a workspace owes, or undefined for one that reports prose.
 * A workflow step's is its spec's (a legacy run may hold one strict validation now rejects; the
 * callers' legacy checks decide that case). The only other one is `xum run --output-schema`'s,
 * on its run's root row: a sub-agent's row may still carry the field, which an earlier build's
 * task output_schema wrote, and owes nothing for it, so no model-written schema reaches the
 * host's validator (Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14, Option C). A
 * run's schema this build rejects (a hand edit, or a newer build's wider subset) reads as none,
 * so the run still finishes instead of failing every turn.
 */
export function resolveTaskOutputSchema(workspace: TaskOutputSchemaSource): unknown {
  if (workspace.workflowTask != null) return workspace.workflowTask.outputSchema;
  const schema = workspace.taskOutputSchema;
  return workspace.parentWorkspaceId == null &&
    schema !== undefined &&
    validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true }).success
    ? schema
    : undefined;
}

/** The report with its structured output normalized for the host-side check of `schema`. */
export function normalizeReportStructuredOutput<T extends { structuredOutput?: unknown }>(
  schema: unknown,
  reportArgs: T
): T {
  if (schema === undefined || reportArgs.structuredOutput === undefined) return reportArgs;
  return {
    ...reportArgs,
    structuredOutput: normalizeWorkflowAgentReportPayloadForHostSchema(
      schema,
      reportArgs.structuredOutput
    ),
  };
}

/**
 * Why a report's structured output fails `schema`, or null when it conforms. A missing one
 * fails: a task with a schema owes it. `stepId` names a workflow step in the diagnostic.
 */
export function structuredOutputDiagnostic(
  schema: unknown,
  reportArgs: { structuredOutput?: unknown },
  options: { stepId?: string } = {}
): string | null {
  return diagnosticOf(
    reportArgs.structuredOutput === undefined
      ? [MISSING_STRUCTURED_OUTPUT]
      : schemaErrors(
          schema,
          normalizeWorkflowAgentReportPayloadForHostSchema(schema, reportArgs.structuredOutput)
        ),
    options.stepId
  );
}

const MISSING_STRUCTURED_OUTPUT: JsonSchemaValidationError = {
  path: "$.structuredOutput",
  message: "Required property is missing",
};

/** The diagnostic of a structured output's errors, or null when it has none. */
function diagnosticOf(
  errors: readonly JsonSchemaValidationError[],
  stepId: string | undefined
): string | null {
  if (errors.length === 0) return null;
  const stepLabel = stepId ? ` for workflow step ${stepId}` : "";
  const errorSummary = formatJsonSchemaValidationErrors(errors, { maxErrors: 5 });
  return `agent_report structuredOutput failed schema validation${stepLabel}: ${errorSummary}`;
}

/** Why a report check refused: the schema's errors, or why no check ran. */
function refusalOf(verdict: JsonSchemaCheckVerdict, stepId: string | undefined): string | null {
  if (verdict.success) return null;
  const reason = uncheckedReason(verdict);
  if (reason == null) return diagnosticOf(verdict.errors, stepId);
  return `agent_report structuredOutput${stepId ? ` for workflow step ${stepId}` : ""} was not checked: ${reason}`;
}

function schemaErrors(schema: unknown, value: unknown): readonly JsonSchemaValidationError[] {
  const validation = validateJsonSchemaSubset(schema, value);
  return validation.success ? [] : validation.errors;
}

export function getTaskCompletionInstruction(params: {
  completionKind: "final_response" | "propose_plan";
  requiresStructuredOutput?: boolean;
}): string {
  if (params.completionKind === "propose_plan") {
    return "Call propose_plan exactly once now. Base it only on the planning work already completed in this workspace.";
  }

  const structuredInstruction = params.requiresStructuredOutput
    ? "First call agent_report with the final structured output this task requires. Then "
    : "";
  return `${structuredInstruction}respond with your final assistant message now. Base it only on the work already completed in this workspace.`;
}

function truncateSingleLine(text: string, maxChars: number): string {
  const singleLine = text.split(/[\r\n\u2028\u2029]/u, 1)[0].trim();
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars - 1)}…`;
}

const COMPLETION_LABEL: Record<CompletionKind, string> = {
  final_response: "final assistant response",
  propose_plan: "propose_plan",
};

/** The title of a plan-like agent's report, whose text is its plan file. */
export const PROPOSED_PLAN_REPORT_TITLE = "Proposed plan";

/** What a task, or a delegated turn, owes to end its work: a final response, or a plan. */
export type CompletionKind = "final_response" | "propose_plan";

/**
 * Maximum completion recovery prompts for a child task (since it last completed successfully), or
 * for one delegated workspace turn, before the work fails instead of being prompted again. Unlike
 * TaskService's in-memory parent auto-resume counter, this budget is persisted (a task's on its
 * workspace config entry, taskRecoveryAttempts; a turn's on its handle record, recoveryAttempts)
 * so crash/restart recovery loops stay bounded across app restarts. Covers terminal-but-
 * unclassified outcomes such as repeated empty_output errors, repeated length-truncated turns, and
 * models that never call their completion tool.
 */
export const MAX_TASK_RECOVERY_ATTEMPTS = 5;

/** The terminal failure message of work that used up its recovery budget. */
export function recoveryLimitErrorMessage(
  completionKind: CompletionKind,
  error: Pick<ErrorEvent, "error" | "errorType"> | undefined
): string {
  const lastError = error ? ` Last error (${error.errorType ?? "unknown"}): ${error.error}` : "";
  return `Task interrupted after ${MAX_TASK_RECOVERY_ATTEMPTS} recovery attempts without a successful ${COMPLETION_LABEL[completionKind]}.${lastError} The task model may be unable to complete this request; try a different model or a simpler prompt.`;
}

/** What the recovery turn must not do besides completing. */
function noExtraWorkInstruction(
  completionKind: CompletionKind,
  requiresStructuredOutput: boolean
): string {
  if (completionKind === "propose_plan") return "Do not continue planning or call other tools.";
  return requiresStructuredOutput
    ? "Do not continue investigating or call tools other than agent_report."
    : "Do not continue investigating or call other tools.";
}

/** The failed attempt's error type and, bounded to one line, the schema validator's finding. */
function failureDetail(options: {
  error?: Pick<ErrorEvent, "error" | "errorType">;
  structuredOutputDiagnostic?: string;
}): string {
  const errorType = options.error?.errorType ? ` (last error: ${options.error.errorType})` : "";
  // Only the schema validator's own diagnostic is echoed to the model; arbitrary provider error
  // text never enters the prompt.
  const diagnostic =
    options.structuredOutputDiagnostic != null
      ? ` ${truncateSingleLine(options.structuredOutputDiagnostic, TASK_RECOVERY_DIAGNOSTIC_MAX_CHARS)}`
      : "";
  return `${errorType}.${diagnostic}`;
}

/** The prompt that asks a task, whose turn ended without its completion, for that completion. */
export function buildTaskCompletionRecoveryMessage(
  completionKind: CompletionKind,
  requiresStructuredOutput: boolean,
  options?: {
    reason?: "startup" | "stream_end" | "error";
    error?: Pick<ErrorEvent, "error" | "errorType">;
    structuredOutputDiagnostic?: string;
  }
): string {
  const completionLabel = COMPLETION_LABEL[completionKind];
  const instructions = `${noExtraWorkInstruction(completionKind, requiresStructuredOutput)} ${getTaskCompletionInstruction({ completionKind, requiresStructuredOutput })}`;
  switch (options?.reason) {
    case "startup":
      return `This task is awaiting its ${completionLabel}. ${instructions}`;
    case "error":
      return `The previous ${completionLabel} attempt failed${failureDetail(options)} ${instructions}`;
    default:
      return `Your stream ended without a ${completionLabel}. ${instructions}`;
  }
}

/**
 * A final report checked against the schema of the task it finalizes (`workspace`, the task's
 * row before the report): the report with its structured output normalized for that check, and
 * why it fails, or null when it conforms, the task owes none, or a legacy run may skip it.
 * `checker` runs the check: a workflow step's schema and every report are model-written, so
 * TaskService passes the schema-check worker.
 */
export async function checkReportStructuredOutput<T extends { structuredOutput?: unknown }>(
  workspace:
    | (TaskOutputSchemaSource & {
        workflowTask?: { outputSchema?: unknown; stepId?: string } | null;
      })
    | undefined,
  rawReportArgs: T,
  allowLegacyInvalidOutputSchema: boolean,
  checker: JsonSchemaChecker
): Promise<{ reportArgs: T; validationMessage: string | null }> {
  const schema = workspace != null ? resolveTaskOutputSchema(workspace) : undefined;
  if (schema === undefined) return { reportArgs: rawReportArgs, validationMessage: null };
  const stepId = workspace?.workflowTask?.stepId;
  if (rawReportArgs.structuredOutput === undefined) {
    return {
      reportArgs: rawReportArgs,
      validationMessage: allowLegacyInvalidOutputSchema
        ? null
        : diagnosticOf([MISSING_STRUCTURED_OUTPUT], stepId),
    };
  }
  const { normalized, validation } = await checker.checkReport(
    schema,
    rawReportArgs.structuredOutput
  );
  return {
    reportArgs: { ...rawReportArgs, structuredOutput: normalized },
    validationMessage: allowLegacyInvalidOutputSchema ? null : refusalOf(validation, stepId),
  };
}
