import { jsonSchema, tool, type Tool } from "ai";
import type { JSONSchema7 } from "@ai-sdk/provider";

import {
  formatJsonSchemaValidationErrors,
  type JsonSchemaValidationError,
} from "@/common/utils/jsonSchemaSubset";
import { sanitizeWorkflowAgentReportSchemaForOpenAI } from "@/common/utils/tools/schemaSanitizer";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { jsonSchemaChecker } from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import {
  inThreadJsonSchemaChecker,
  runJsonSchemaCheckTask,
  uncheckedReason,
  type JsonSchemaCheckVerdict,
  type JsonSchemaChecker,
} from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";

type AgentReportResult =
  | { success: true; message: string }
  | { success: false; message: string; errors: JsonSchemaValidationError[] };

const INVALID_SCHEMA = "Invalid workflow agent output schema for agent_report.";
const FAILED_VALIDATION = "Structured output failed schema validation.";
// As many as the completion prompt shows (taskStructuredOutput.ts structuredOutputDiagnostic).
const SHOWN_ERRORS = 5;

/** The task's output schema: agent_report exists only for a task that has one. */
function outputSchemaOf(config: ToolConfiguration): Record<string, unknown> {
  const outputSchema = config.workflowAgentOutputSchema;
  if (outputSchema == null) {
    throw new Error("agent_report needs the task's structured-output schema.");
  }
  return outputSchema as Record<string, unknown>;
}

/** What the model reads of a refused report: its first errors, or why no check ran. */
function reportRefusal(verdict: Extract<JsonSchemaCheckVerdict, { success: false }>): string {
  return (
    uncheckedReason(verdict) ??
    `${FAILED_VALIDATION} ${formatJsonSchemaValidationErrors(verdict.errors, { maxErrors: SHOWN_ERRORS })}`
  );
}

/**
 * Submits the task's structured output. The reader takes it from the call in history when the
 * task's final report is taken (TaskService for a workflow step, `xum run` for its run), so the
 * call wakes no one. `checker` normalizes each report for the host check, then checks it.
 */
function agentReportTool(outputSchema: Record<string, unknown>, checker: JsonSchemaChecker): Tool {
  // Providers get an OpenAI-compatible schema; the host validates against the full one.
  const providerFacingSchema = sanitizeWorkflowAgentReportSchemaForOpenAI(
    outputSchema
  ) as JSONSchema7;
  return tool({
    description: TOOL_DEFINITIONS.agent_report.description,
    inputSchema: jsonSchema(providerFacingSchema, {
      validate: async (value) => {
        const { normalized, validation } = await checker.checkReport(outputSchema, value);
        // The model reads this message: it names the first errors, such as a check's time limit.
        return validation.success
          ? { success: true, value: normalized }
          : { success: false, error: new Error(reportRefusal(validation)) };
      },
    }),
    execute: async (args: unknown): Promise<AgentReportResult> => {
      const { validation } = await checker.checkReport(outputSchema, args);
      return validation.success
        ? { success: true, message: "Structured output recorded." }
        : {
            success: false,
            message: uncheckedReason(validation) ?? FAILED_VALIDATION,
            errors: validation.errors,
          };
    },
  });
}

/** agent_report with the host's checks on the calling thread, for a caller that builds it at once. */
export const createAgentReportTool: ToolFactory = (config: ToolConfiguration) => {
  const outputSchema = outputSchemaOf(config);
  const verdict = runJsonSchemaCheckTask({
    kind: "schema",
    schema: outputSchema,
    requireObjectSchema: true,
  }).validation;
  if (!verdict.success) throw new Error(INVALID_SCHEMA);
  return agentReportTool(outputSchema, inThreadJsonSchemaChecker);
};

/**
 * agent_report whose schema and reports config.jsonSchemaChecker checks, by default the process's
 * schema-check worker: a model wrote the schema (a workflow step's) and writes each report.
 */
export async function createCheckedAgentReportTool(config: ToolConfiguration): Promise<Tool> {
  const checker = config.jsonSchemaChecker ?? jsonSchemaChecker();
  const outputSchema = outputSchemaOf(config);
  const verdict = await checker.checkSchema(outputSchema, { requireObjectSchema: true });
  if (!verdict.success) {
    throw new Error(
      uncheckedReason(verdict) ??
        `${INVALID_SCHEMA} ${formatJsonSchemaValidationErrors(verdict.errors, { maxErrors: SHOWN_ERRORS })}`
    );
  }
  return agentReportTool(outputSchema, checker);
}
