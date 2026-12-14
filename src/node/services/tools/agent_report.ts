import { jsonSchema, tool } from "ai";
import type { JSONSchema7 } from "@ai-sdk/provider";

import {
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
  type JsonSchemaValidationError,
} from "@/common/utils/jsonSchemaSubset";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import { sanitizeWorkflowAgentReportSchemaForOpenAI } from "@/common/utils/tools/schemaSanitizer";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";

type AgentReportResult =
  | { success: true; message: string }
  | { success: false; message: string; errors: JsonSchemaValidationError[] };

/** The task's output schema: agent_report exists only for a task that has a valid one. */
function requireOutputSchema(outputSchema: unknown): Record<string, unknown> {
  if (outputSchema == null) {
    throw new Error("agent_report needs the task's structured-output schema.");
  }
  if (!validateJsonSchemaSubsetSchema(outputSchema, { requireObjectSchema: true }).success) {
    throw new Error("Invalid task output schema for agent_report.");
  }
  return outputSchema as Record<string, unknown>;
}

/** The validation failure of `value` against the output schema, or null when it conforms. */
function validationFailure(
  outputSchema: Record<string, unknown>,
  value: unknown
): Extract<AgentReportResult, { success: false }> | null {
  const validation = validateJsonSchemaSubset(
    outputSchema,
    normalizeWorkflowAgentReportPayloadForHostSchema(outputSchema, value)
  );
  return validation.success
    ? null
    : {
        success: false,
        message: "Structured output failed schema validation.",
        errors: validation.errors,
      };
}

export const createAgentReportTool: ToolFactory = (config: ToolConfiguration) =>
  agentReportToolFor(config.workflowAgentOutputSchema);

/**
 * Submits the task's structured output, shaped by `schema`. The reader takes it from the call
 * in history when the task's final report is taken (TaskService for a sub-agent, `xum run` for
 * its run), so the call wakes no one.
 */
export function agentReportToolFor(schema: unknown) {
  const outputSchema = requireOutputSchema(schema);
  // Providers get an OpenAI-compatible schema; the host validates against the full one.
  const providerFacingSchema = sanitizeWorkflowAgentReportSchemaForOpenAI(
    outputSchema
  ) as JSONSchema7;
  return tool({
    description: TOOL_DEFINITIONS.agent_report.description,
    inputSchema: jsonSchema(providerFacingSchema, {
      validate: (value) => {
        const normalizedValue = normalizeWorkflowAgentReportPayloadForHostSchema(
          outputSchema,
          value
        );
        const failure = validationFailure(outputSchema, normalizedValue);
        return failure
          ? { success: false, error: new Error(failure.message) }
          : { success: true, value: normalizedValue };
      },
    }),
    execute: (args: unknown): Promise<AgentReportResult> =>
      Promise.resolve(
        validationFailure(outputSchema, args) ?? {
          success: true,
          message: "Structured output recorded.",
        }
      ),
  });
}
