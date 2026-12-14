/**
 * `xum run --output-schema`: the schema the run's agent submits its result with (agent_report),
 * and the result read back from the run's history the way TaskService reads a sub-agent's.
 */
import * as fs from "fs/promises";
import * as path from "path";

import { Err, Ok, type Result } from "@/common/types/result";
import { getErrorMessage } from "@/common/utils/errors";
import {
  formatJsonSchemaValidationErrors,
  validateJsonSchemaSubsetSchema,
} from "@/common/utils/jsonSchemaSubset";
import { bridgeCallsByBashCall } from "@/common/utils/tools/bridgeCalls";
import { findLatestAgentReportInHistory } from "@/node/services/agentReportParts";
import type { HistoryService } from "@/node/services/historyService";
import {
  buildTaskCompletionRecoveryMessage,
  normalizeReportStructuredOutput,
  structuredOutputDiagnostic,
} from "@/node/services/taskStructuredOutput";
import { readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";

/**
 * The --output-schema value: inline JSON, or `@<path>` (relative to `cwd`) of a JSON file, or
 * undefined without the flag. The schema must be one agent_report takes, so it is checked as
 * the task tool checks output_schema.
 */
export async function readOutputSchemaOption(
  value: string | undefined,
  cwd: string
): Promise<Result<Record<string, unknown> | undefined, string>> {
  if (value === undefined) return Ok(undefined);
  let text = value;
  if (value.startsWith("@")) {
    const file = path.resolve(cwd, value.slice(1));
    try {
      text = await fs.readFile(file, "utf-8");
    } catch (error) {
      return Err(`cannot read ${file}: ${getErrorMessage(error)}`);
    }
  }
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch (error) {
    return Err(`not valid JSON: ${getErrorMessage(error)}`);
  }
  // The user wrote this schema: it is checked as a workflow schema, every error reported.
  const check = validateJsonSchemaSubsetSchema(schema, { requireObjectSchema: true });
  if (!check.success) {
    return Err(`not a supported JSON Schema: ${formatJsonSchemaValidationErrors(check.errors)}`);
  }
  return Ok(schema as Record<string, unknown>);
}

/**
 * The run's structured result: the input of its newest successful agent_report call, normalized
 * and checked against `schema`, or the validator's diagnostic when there is none or it fails.
 */
export async function readStructuredResult(params: {
  historyService: HistoryService;
  workspaceId: string;
  sessionDir: string;
  schema: Record<string, unknown>;
}): Promise<{ ok: true; result: unknown } | { ok: false; diagnostic: string }> {
  const history = await params.historyService.getHistoryFromLatestBoundary(params.workspaceId);
  if (!history.success) {
    return { ok: false, diagnostic: `the run's history could not be read: ${history.error}` };
  }
  // A bash-only turn calls agent_report through `xum tool`: the call is in the side log.
  const bridgedCalls = async () => {
    try {
      return bridgeCallsByBashCall(await readBridgeCalls(params.sessionDir));
    } catch {
      return new Map();
    }
  };
  const report = await findLatestAgentReportInHistory(history.data, bridgedCalls, {
    acceptSchemaShapedWorkflowReport: true,
  });
  const submitted = normalizeReportStructuredOutput(params.schema, {
    structuredOutput: report?.structuredOutput,
  });
  const diagnostic = structuredOutputDiagnostic(params.schema, submitted);
  return diagnostic == null
    ? { ok: true, result: submitted.structuredOutput }
    : { ok: false, diagnostic };
}

type StructuredResultRead = Awaited<ReturnType<typeof readStructuredResult>>;

/**
 * The run's structured result, or undefined when it asked for none or `stopped` (a budget or
 * goal stop, which keeps its exit code). A run whose turns ended without a valid result gets one
 * follow-up that asks for it with the validator's diagnostic, as a sub-agent's recovery prompt
 * does; still none fails the run.
 */
export async function collectStructuredResult(params: {
  schema: Record<string, unknown> | undefined;
  stopped: () => boolean;
  read: (schema: Record<string, unknown>) => Promise<StructuredResultRead>;
  askAgain: (prompt: string) => Promise<void>;
}): Promise<unknown> {
  const { schema } = params;
  if (schema === undefined || params.stopped()) return undefined;
  let read = await params.read(schema);
  if (!read.ok) {
    await params.askAgain(
      buildTaskCompletionRecoveryMessage("final_response", true, {
        reason: "error",
        structuredOutputDiagnostic: read.diagnostic,
      })
    );
    read = await params.read(schema);
  }
  if (read.ok) return read.result;
  // The follow-up can spend the rest of the budget: that stop keeps its exit code.
  if (params.stopped()) return undefined;
  throw new Error(
    `The agent submitted no valid structured result with agent_report, also after a follow-up: ${read.diagnostic}`
  );
}
