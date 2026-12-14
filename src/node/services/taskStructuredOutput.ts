/**
 * A task's structured output: the schema its creator asked for, the check of what the task
 * submitted with agent_report, and the prompt that asks a task for its completion. TaskService
 * applies them to sub-agents and `xum run --output-schema` to its run.
 */
import type { ErrorEvent } from "@/common/types/stream";
import {
  formatJsonSchemaValidationErrors,
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
  type JsonSchemaSourceOptions,
  type JsonSchemaValidationError,
} from "@/common/utils/jsonSchemaSubset";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import { TASK_RECOVERY_DIAGNOSTIC_MAX_CHARS } from "@/constants/agentMessaging";

/** The fields of a workspace row (config entry or metadata) that hold a task's schema. */
interface TaskOutputSchemaSource {
  workflowTask?: { outputSchema?: unknown } | null;
  taskOutputSchema?: unknown;
}

/**
 * The schema of the structured result a task owes, or undefined for a task that reports prose.
 * A workflow step's is its spec's (a legacy run may hold one strict validation now rejects; the
 * callers' legacy checks decide that case). Any other task's is its creator's task
 * output_schema, validated at spawn: one this build rejects (a hand edit, or a newer build's
 * wider subset) reads as none, so the task still finishes instead of failing every turn.
 */
export function resolveTaskOutputSchema(workspace: TaskOutputSchemaSource): unknown {
  if (workspace.workflowTask != null) return workspace.workflowTask.outputSchema;
  const schema = workspace.taskOutputSchema;
  return schema !== undefined &&
    validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true, taskOutputSchema: true })
      .success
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
 * fails: a task with a schema owes it. `stepId` names a workflow step in the diagnostic;
 * `taskOutputSchema` marks a task output schema (see JsonSchemaSourceOptions).
 */
export function structuredOutputDiagnostic(
  schema: unknown,
  reportArgs: { structuredOutput?: unknown },
  options: { stepId?: string } & JsonSchemaSourceOptions = {}
): string | null {
  const errors: readonly JsonSchemaValidationError[] =
    reportArgs.structuredOutput === undefined
      ? [{ path: "$.structuredOutput", message: "Required property is missing" }]
      : schemaErrors(
          schema,
          normalizeWorkflowAgentReportPayloadForHostSchema(schema, reportArgs.structuredOutput),
          options
        );
  if (errors.length === 0) return null;
  const stepLabel = options.stepId ? ` for workflow step ${options.stepId}` : "";
  const errorSummary = formatJsonSchemaValidationErrors(errors, { maxErrors: 5 });
  return `agent_report structuredOutput failed schema validation${stepLabel}: ${errorSummary}`;
}

function schemaErrors(
  schema: unknown,
  value: unknown,
  options: JsonSchemaSourceOptions
): readonly JsonSchemaValidationError[] {
  const validation = validateJsonSchemaSubset(schema, value, options);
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

type CompletionKind = "final_response" | "propose_plan";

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
 */
export function checkReportStructuredOutput<T extends { structuredOutput?: unknown }>(
  workspace:
    | (TaskOutputSchemaSource & {
        workflowTask?: { outputSchema?: unknown; stepId?: string } | null;
      })
    | undefined,
  rawReportArgs: T,
  allowLegacyInvalidOutputSchema: boolean
): { reportArgs: T; validationMessage: string | null } {
  const schema = workspace != null ? resolveTaskOutputSchema(workspace) : undefined;
  const reportArgs = normalizeReportStructuredOutput(schema, rawReportArgs);
  const validationMessage =
    schema === undefined || allowLegacyInvalidOutputSchema
      ? null
      : structuredOutputDiagnostic(schema, reportArgs, {
          stepId: workspace?.workflowTask?.stepId,
          taskOutputSchema: workspace?.workflowTask == null,
        });
  return { reportArgs, validationMessage };
}
