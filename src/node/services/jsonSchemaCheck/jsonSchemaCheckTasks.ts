/**
 * What the schema-check worker runs for one request: the host's own synchronous checks
 * (jsonSchemaSubset.ts, workflowReportPayload.ts), unchanged, with a refusal's errors cut to a
 * bounded prefix. Pure, so its tests run in-thread.
 */
import {
  validateJsonSchemaSubset,
  validateJsonSchemaSubsetSchema,
  type JsonSchemaSubsetValidationResult,
} from "@/common/utils/jsonSchemaSubset";
import { normalizeWorkflowAgentReportPayloadForHostSchema } from "@/common/utils/tools/workflowReportPayload";
import { getErrorMessage } from "@/common/utils/errors";
import { JSON_SCHEMA_CHECK_MAX_ERRORS } from "@/common/constants/jsonSchema";

/**
 * - schema: whether a schema is in the supported subset (validateJsonSchemaSubsetSchema).
 * - value: whether a value conforms to a schema, as given (validateJsonSchemaSubset).
 * - report: a structured report's value, normalized for the host check first, then checked.
 */
export type JsonSchemaCheckTask =
  | { kind: "schema"; schema: unknown; requireObjectSchema: boolean }
  | { kind: "value"; schema: unknown; value: unknown }
  | { kind: "report"; schema: unknown; value: unknown };

/** A check's verdict; a report check also returns the normalized value it checked. */
export interface JsonSchemaCheckOutcome {
  validation: JsonSchemaSubsetValidationResult;
  normalized?: unknown;
}

/** A report check's verdict and the value it checked: normalized, or as given when it stopped. */
export interface JsonSchemaReportCheck {
  normalized: unknown;
  validation: JsonSchemaSubsetValidationResult;
}

/** The three checks, as the host calls them: BoundedJsonSchemaChecker, or the in-thread one. */
export interface JsonSchemaChecker {
  checkSchema(
    schema: unknown,
    options: { requireObjectSchema: boolean }
  ): Promise<JsonSchemaSubsetValidationResult>;
  checkValue(schema: unknown, value: unknown): Promise<JsonSchemaSubsetValidationResult>;
  checkReport(schema: unknown, value: unknown): Promise<JsonSchemaReportCheck>;
}

export interface JsonSchemaCheckRequest {
  id: number;
  task: JsonSchemaCheckTask;
}

/** The worker's messages: one `ready` when it can take requests, then one reply per request. */
export type JsonSchemaCheckWorkerMessage =
  | { ready: true }
  | { id: number; outcome: JsonSchemaCheckOutcome };

export function runJsonSchemaCheckTask(task: JsonSchemaCheckTask): JsonSchemaCheckOutcome {
  try {
    switch (task.kind) {
      case "schema":
        return {
          validation: capErrors(
            validateJsonSchemaSubsetSchema(task.schema, {
              requireObjectSchema: task.requireObjectSchema,
            })
          ),
        };
      case "value":
        return { validation: capErrors(validateJsonSchemaSubset(task.schema, task.value)) };
      case "report": {
        const normalized = normalizeWorkflowAgentReportPayloadForHostSchema(
          task.schema,
          task.value
        );
        return {
          normalized,
          validation: capErrors(validateJsonSchemaSubset(task.schema, normalized)),
        };
      }
    }
  } catch (error) {
    // The checks return a result for any JSON value; a structured clone can still carry what JSON
    // cannot (a cycle, a BigInt), which a check may throw on. That is a refusal too.
    return {
      validation: {
        success: false,
        errors: [{ path: "$", message: `The check failed: ${getErrorMessage(error)}` }],
      },
    };
  }
}

function capErrors(result: JsonSchemaSubsetValidationResult): JsonSchemaSubsetValidationResult {
  return result.success || result.errors.length <= JSON_SCHEMA_CHECK_MAX_ERRORS
    ? result
    : { success: false, errors: result.errors.slice(0, JSON_SCHEMA_CHECK_MAX_ERRORS) };
}

/**
 * The checks on the calling thread, with no time limit: for a schema the user wrote, or a caller
 * that cannot start the worker. A model-written schema goes to BoundedJsonSchemaChecker.
 */
export const inThreadJsonSchemaChecker: JsonSchemaChecker = {
  checkSchema: (schema, options) =>
    Promise.resolve(
      runJsonSchemaCheckTask({
        kind: "schema",
        schema,
        requireObjectSchema: options.requireObjectSchema,
      }).validation
    ),
  checkValue: (schema, value) =>
    Promise.resolve(runJsonSchemaCheckTask({ kind: "value", schema, value }).validation),
  checkReport: (schema, value) =>
    Promise.resolve(
      reportCheckOf(value, runJsonSchemaCheckTask({ kind: "report", schema, value }))
    ),
};

/** A report check's outcome as callers read it: a check that stopped normalized nothing. */
export function reportCheckOf(
  value: unknown,
  outcome: JsonSchemaCheckOutcome
): JsonSchemaReportCheck {
  return {
    normalized: "normalized" in outcome ? outcome.normalized : value,
    validation: outcome.validation,
  };
}
