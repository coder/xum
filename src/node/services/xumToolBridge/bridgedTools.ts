import type { Tool, ToolExecutionOptions } from "ai";
import Ajv, { type ErrorObject, type Options, type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import type {
  BridgedToolCallAnswer,
  BridgedToolDescription,
  BridgedToolInputIssue,
  BridgedToolOutputFormat,
  BridgedToolOutputPart,
  ToolInputJsonSchema,
} from "@/common/types/xumToolBridge";
import { getErrorMessage } from "@/common/utils/errors";
import { isPlainObject } from "@/common/utils/isPlainObject";
import {
  extractToolJsonSchema,
  toolInputValidationSchema,
} from "@/common/utils/tools/extractToolJsonSchema";
import { isToolInputIssueArray } from "@/common/utils/tools/formatToolInputIssues";
import { unsanitizedTool } from "@/common/utils/tools/schemaSanitizer";
import { isToolContentResult } from "@/common/utils/tools/toolContentResult";
import { getMCPServerInputSchema } from "@/node/services/mcpClient";
import { isMCPErrorContentOutput } from "@/node/services/mcpResultTransform";
import { isRefusedForTurn } from "@/node/services/toolAssembly";
import { compactToolInputSchema } from "@/node/services/toolSchemaCompactionMiddleware";
import { modelFacingToolOutput } from "@/node/utils/messages/stripWorkflowRunRecordsFromModelMessages";
import { BRIDGED_OPEN_WORK_MAX } from "./bridgedOpenWork";

const NOT_BRIDGED: ReadonlySet<string> = new Set([
  // bash runs `xum tool`, and files are read and edited with the shell.
  "bash",
  "file_read",
  "file_edit_replace_string",
  "file_edit_insert",
  // Handles to background work: a bridged call blocks, and the shell runs background work.
  "task_await",
  "task_stop",
  "bash_output",
  "bash_background_list",
  "bash_background_terminate",
  "workflow_resume",
  // Flat-mode features: programmatic tool calling, plan mode, and tool search (the bridge serves
  // every tool, and activating one would change the turn's tool set).
  "code_execution",
  "propose_plan",
  "tool_catalog_search",
  // Each real mouse or keyboard action must be its own visible step the user can stop, and the
  // tool refuses a second action planned in the same model response; it stays a model tool.
  "computer",
  // The desktop tools stay out with it: the desktop agent that adds them runs flat, so each of
  // its actions is its own step.
  "desktop_screenshot",
  "desktop_move_mouse",
  "desktop_click",
  "desktop_double_click",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type",
  "desktop_key_press",
]);

/** Fields that background a call or wait on background work: a bridged call blocks instead. */
const HANDLE_FIELDS: readonly string[] = ["run_in_background", "min_completed", "timeout_secs"];

/**
 * Description text that names a handle field or a handle tool goes too: models call what the text
 * describes, so a dropped field's sentence fails the call (9% of calls in a live prototype).
 */
const HANDLE_TEXT = new RegExp(
  `\\b(?:${[...HANDLE_FIELDS, "task_await", "task_stop", "bash_output", "workflow_resume"].join("|")})\\b`
);

const MAX_INPUT_ISSUES = 10;

export type BridgedTool = Tool & { execute: NonNullable<Tool["execute"]> };

function hasExecute(tool: Tool): tool is BridgedTool {
  return typeof tool.execute === "function";
}

export function bridgedTool(
  tools: Readonly<Record<string, Tool>>,
  name: string
): BridgedTool | undefined {
  if (!Object.hasOwn(tools, name) || NOT_BRIDGED.has(name)) return undefined;
  const tool = tools[name];
  // Provider tools run at the provider or take provider-defined input: they stay model tools.
  return tool.type !== "provider" && hasExecute(tool) ? tool : undefined;
}

/**
 * The tools `list` shows, by name: the turn's map order appends late extras (for example
 * `xum run`'s set_exit_code) out of place. A tool the turn advertises only so the tools block
 * stays the same across agent switches refuses every call: a call by name still gets that refusal.
 */
export function bridgedToolNames(tools: Readonly<Record<string, Tool>>): string[] {
  return Object.keys(tools)
    .filter((name) => {
      const tool = bridgedTool(tools, name);
      return tool !== undefined && !isRefusedForTurn(tool);
    })
    .sort();
}

/**
 * The input schema an MCP server declared for the tool; undefined for every other tool. OpenAI
 * requests carry a sanitized copy that drops constraints, so read the original.
 */
function mcpServerInputSchema(tool: Tool): Record<string, unknown> | undefined {
  return getMCPServerInputSchema(unsanitizedTool(tool) as Tool);
}

function isMcpTool(tool: Tool): boolean {
  return mcpServerInputSchema(tool) !== undefined;
}

export function bridgedToolDescription(tool: Tool): string {
  const description = typeof tool.description === "string" ? tool.description : "";
  return isMcpTool(tool) ? description : withoutHandleText(description);
}

/** How a blocking call answers through the CLI, which its flat description does not say. */
const BLOCKING_NOTES: Partial<Record<string, string>> = {
  task: `Through \`xum tool\` it blocks until every report: it prints \`task_id: <id>\` and the report for each task, and exits 1 when a task fails. Killing the command stops its tasks. Bridged calls in one workspace keep at most ${BRIDGED_OPEN_WORK_MAX} children and workflow runs open at once: a call past that exits 1 before it starts anything, so wait for reports first.`,
  task_send_message:
    "Through `xum tool`, a message to your own descendant blocks until that child's next report and prints it as `task_id: <id>` and the report; to anyone else it prints the delivery at once. Messages sent while the child runs one turn all join that turn, and each prints that turn's final reply. Killing the command stops the child.",
  workflow_run: `Through \`xum tool\` it blocks until the run ends: it prints \`run_id\`, \`status\` and the result, and exits 1 unless the run completed. Killing the command interrupts the run. An open run counts as one of the ${BRIDGED_OPEN_WORK_MAX} children and workflow runs that bridged calls in one workspace keep open at most.`,
};

export async function describeBridgedTool(
  name: string,
  tool: Tool
): Promise<BridgedToolDescription> {
  const note = BLOCKING_NOTES[name];
  const description =
    note !== undefined
      ? `${bridgedToolDescription(tool)}\n\n${note}`
      : bridgedToolDescription(tool);
  const declared = mcpServerInputSchema(tool);
  if (declared !== undefined) return { name, description, inputSchema: declared };
  // As the model reads a built-in tool's schema: without the keywords zod adds.
  const inputSchema = compactToolInputSchema(
    { name, inputSchema: asSchemaObject(await extractToolJsonSchema(tool)), strict: tool.strict },
    { anthropicWire: true }
  );
  return { name, description, inputSchema: withoutHandles(inputSchema as ToolInputJsonSchema) };
}

function asSchemaObject(schema: unknown): ToolInputJsonSchema {
  return isPlainObject(schema) ? schema : {};
}

/** A bracketed or parenthesized aside, such as a sub-agent's "[meant to run in the background]". */
const ASIDE = /\s*(?:\[[^\]\n]*\]|\([^)\n]*\))/g;

/**
 * Drops what describes a handle: an aside that names one, then a list item that still does (its
 * later sentences lean on the first, as "true returns at once"), else each sentence that does.
 */
function withoutHandleText(text: string): string {
  return text
    .split("\n")
    .flatMap((line) => {
      if (!HANDLE_TEXT.test(line)) return [line];
      const trimmed = line.replace(ASIDE, (aside) => (HANDLE_TEXT.test(aside) ? "" : aside));
      if (!HANDLE_TEXT.test(trimmed)) return [trimmed];
      if (/^\s*[-*] /.test(trimmed)) return [];
      const kept = trimmed.split(/(?<=[.!?])\s+/).filter((sentence) => !HANDLE_TEXT.test(sentence));
      return kept.length > 0 ? [kept.join(" ")] : [];
    })
    .join("\n");
}

function withoutHandles(schema: ToolInputJsonSchema): ToolInputJsonSchema {
  const properties = isPlainObject(schema.properties)
    ? Object.fromEntries(
        Object.entries(schema.properties).filter(([key]) => !HANDLE_FIELDS.includes(key))
      )
    : schema.properties;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key) => typeof key !== "string" || !HANDLE_FIELDS.includes(key))
    : schema.required;
  return withoutHandleDescriptions({
    ...schema,
    ...(properties !== undefined ? { properties } : {}),
    ...(required !== undefined ? { required } : {}),
  }) as ToolInputJsonSchema;
}

function withoutHandleDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutHandleDescriptions);
  if (!isPlainObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === "description" && typeof value === "string"
        ? withoutHandleText(value)
        : withoutHandleDescriptions(value),
    ])
  );
}

export type ParsedToolInput =
  | { ok: true; value: unknown }
  | { ok: false; issues: BridgedToolInputIssue[] };

/**
 * The input check the model's own call gets, run once: the turn's tool schema for Xum tools (its
 * parsed value goes to execute, so defaults, aliases and refinements apply as in flat mode), and
 * the server's declared schema for MCP tools.
 */
export async function parseBridgedInput(tool: Tool, input: unknown): Promise<ParsedToolInput> {
  const declared = mcpServerInputSchema(tool);
  const checked =
    declared !== undefined
      ? checkMcpInput(declared, input)
      : (checkHandleFields(input) ?? (await checkSdkInput(tool, input)));
  if (!Array.isArray(checked)) return { ok: true, value: checked.value };
  return { ok: false, issues: checked.slice(0, MAX_INPUT_ISSUES) };
}

type CheckResult = BridgedToolInputIssue[] | { value: unknown };

function checkHandleFields(input: unknown): BridgedToolInputIssue[] | undefined {
  if (!isPlainObject(input)) return undefined;
  const fields = HANDLE_FIELDS.filter((field) => Object.hasOwn(input, field));
  return fields.length > 0
    ? fields.map((field) => ({
        pointer: `/${field}`,
        message:
          "xum tool calls block until they end; run background work with the shell (&, wait)",
      }))
    : undefined;
}

async function checkSdkInput(tool: Tool, input: unknown): Promise<CheckResult> {
  const schema = toolInputValidationSchema(tool);
  const validate = schema?.validate;
  if (typeof validate !== "function") return { value: input };
  try {
    const result = (await (validate as (value: unknown) => unknown).call(schema, input)) as {
      success?: unknown;
      value?: unknown;
      error?: unknown;
    };
    return result.success === true ? { value: result.value } : sdkIssues(result.error);
  } catch (error) {
    // A validator that throws rejects the value, as in the AI SDK's own validation.
    return [{ pointer: "", message: getErrorMessage(error) }];
  }
}

/** Zod issues (directly, or behind the SDK's TypeValidationError), else the error's message. */
function sdkIssues(error: unknown): BridgedToolInputIssue[] {
  const record = isPlainObject(error) || error instanceof Error ? (error as object) : {};
  const cause: unknown = (record as { cause?: unknown }).cause;
  const issues: unknown =
    (record as { issues?: unknown }).issues ??
    (isPlainObject(cause) || cause instanceof Error
      ? (cause as { issues?: unknown }).issues
      : undefined);
  if (isToolInputIssueArray(issues)) {
    return issues.map((issue) => ({
      pointer: jsonPointer(issue.path.map(String)),
      message: issue.message,
    }));
  }
  return [{ pointer: "", message: getErrorMessage(error) }];
}

function jsonPointer(tokens: readonly string[]): string {
  return tokens.map((token) => `/${token.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

const AJV_OPTIONS: Options = {
  strict: false,
  allErrors: true,
  validateFormats: false,
  logger: false,
};
let ajvDrafts: Array<Ajv | Ajv2020> | undefined;
const mcpValidators = new WeakMap<object, ValidateFunction | null>();

/**
 * Whether the schema holds a regex the server wrote (`pattern`, `patternProperties`). Ajv would run
 * it on the backend's event loop, where one backtracking pattern stalls every workspace. Removing
 * only the regex is no fix: under `not`, `oneOf` or `if` that makes the check stricter.
 */
function hasRegexKeyword(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasRegexKeyword);
  if (!isPlainObject(node)) return false;
  return Object.entries(node).some(
    ([key, value]) =>
      (key === "pattern" && typeof value === "string") ||
      (key === "patternProperties" && isPlainObject(value)) ||
      hasRegexKeyword(value)
  );
}

/** Ajv for JSON Schema 2020-12 (the MCP default), then draft-07; null: no host check. */
function mcpValidator(schema: Record<string, unknown>): ValidateFunction | null {
  const cached = mcpValidators.get(schema);
  if (cached !== undefined) return cached;
  ajvDrafts ??= [new Ajv2020(AJV_OPTIONS), new Ajv(AJV_OPTIONS)];
  let validate: ValidateFunction | null = null;
  for (const ajv of hasRegexKeyword(schema) ? [] : ajvDrafts) {
    try {
      validate = ajv.compile(schema);
      // The compiled function stays; the instance must not keep every schema a relist replaced.
      ajv.removeSchema(schema);
      break;
    } catch {
      // Not this draft's schema (its $schema, or a keyword it rejects): try the next one.
    }
  }
  mcpValidators.set(schema, validate);
  return validate;
}

function checkMcpInput(schema: Record<string, unknown>, input: unknown): CheckResult {
  const validate = mcpValidator(schema);
  if (validate === null || validate(input)) return { value: input };
  return (validate.errors ?? []).map(ajvIssue);
}

function ajvIssue(error: ErrorObject): BridgedToolInputIssue {
  const params = error.params as Record<string, unknown>;
  if (error.keyword === "required" && typeof params.missingProperty === "string") {
    return {
      pointer: error.instancePath + jsonPointer([params.missingProperty]),
      message: "is required",
    };
  }
  if (error.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
    return {
      pointer: error.instancePath + jsonPointer([params.additionalProperty]),
      message: "is not a field of this tool",
    };
  }
  return { pointer: error.instancePath, message: error.message ?? error.keyword };
}

/** What a bridged call answers the CLI, and the tool's own result for the side log. */
export interface BridgedToolOutcome {
  answer: BridgedToolCallAnswer;
  /** What execute returned, or `{ error }` when it threw. */
  output: unknown;
}

/**
 * Runs the turn's tool (hooks and all) with the checked input. Each call has its own call ID:
 * tools key their side effects by it (questions, sub-agent progress, notifications). `context`
 * tells the tool that the bridge runs it (bridgedCall.ts).
 */
export async function callBridgedTool(request: {
  name: string;
  tool: BridgedTool;
  input: unknown;
  format: BridgedToolOutputFormat;
  signal: AbortSignal;
  toolCallId: string;
  context: Record<string, unknown>;
}): Promise<BridgedToolOutcome> {
  const { name, tool, input, format, toolCallId } = request;
  const options: ToolExecutionOptions<Record<string, unknown>> = {
    toolCallId,
    messages: [],
    abortSignal: request.signal,
    context: request.context,
  };
  let output: unknown;
  try {
    output = await tool.execute(input, options);
  } catch (error) {
    const message = getErrorMessage(error);
    const answer: BridgedToolCallAnswer =
      format === "json"
        ? { format, isError: true, value: { error: message } }
        : { format, isError: true, parts: [{ type: "text", text: message }] };
    return { answer, output: { error: message } };
  }
  const blocking = BLOCKING_ANSWERS[name]?.(output);
  const isError = blocking?.isError ?? isErrorResult(output);
  if (format === "text" && blocking !== undefined) {
    return { answer: { format, isError, parts: [{ type: "text", text: blocking.text }] }, output };
  }
  // JSON too is what the model would see: an MCP App's structuredContent is for its view only.
  const modelOutput = await modelOutputOf(tool, toolCallId, input, output);
  const facing = modelFacingToolOutput(name, modelOutput) as SdkModelOutput;
  const answer = format === "json" ? jsonAnswer(facing, isError) : outputParts(facing, isError);
  return { answer, output };
}

function isFailedOutput(output: SdkModelOutput): boolean {
  return output.type !== "text" && output.type !== "json" && output.type !== "content";
}

function jsonAnswer(output: SdkModelOutput, isError: boolean): BridgedToolCallAnswer {
  const value = output.type === "execution-denied" ? { denied: outputText(output) } : output.value;
  return { format: "json", isError: isError || isFailedOutput(output), value };
}

/** A report as a shell reads it: its task ID on the first line, then the report itself. */
function reportBlock(taskId: string, reportMarkdown: string): string {
  return `task_id: ${taskId}\n${reportMarkdown}`;
}

function completedReports(output: Record<string, unknown>): string | undefined {
  if (typeof output.taskId === "string" && typeof output.reportMarkdown === "string") {
    return reportBlock(output.taskId, output.reportMarkdown);
  }
  if (!Array.isArray(output.reports)) return undefined;
  return output.reports
    .filter(isPlainObject)
    .map((report) => reportBlock(String(report.taskId), String(report.reportMarkdown)))
    .join("\n\n");
}

/**
 * The text answers of the calls that wait on a child task or a workflow run: the reports or the
 * run's result, and a failure (exit 1) for anything that did not complete.
 */
const BLOCKING_ANSWERS: Partial<
  Record<string, (output: unknown) => { text: string; isError: boolean } | undefined>
> = {
  task: (output) => {
    if (!isPlainObject(output)) return undefined;
    const reports = output.status === "completed" ? completedReports(output) : undefined;
    return reports !== undefined
      ? { text: reports, isError: false }
      : { text: JSON.stringify(output), isError: true };
  },
  // A send that does not wait answers with its delivery status, as any tool result.
  task_send_message: (output) => {
    const reports =
      isPlainObject(output) && output.status === "reported" ? completedReports(output) : undefined;
    return reports !== undefined ? { text: reports, isError: false } : undefined;
  },
  workflow_run: (output) => {
    if (!isPlainObject(output)) return undefined;
    const completed = output.status === "completed";
    const result =
      typeof output.result === "string" ? output.result : JSON.stringify(output.result ?? null);
    const body = completed ? result : (runError(output) ?? result);
    return {
      text: `run_id: ${String(output.runId)}\nstatus: ${String(output.status)}\n${body}`,
      isError: !completed,
    };
  },
};

/** Why a run that did not complete ended: its last error event, else the tool's note. */
function runError(output: Record<string, unknown>): string | undefined {
  const events = isPlainObject(output.run) ? output.run.events : undefined;
  const lastError = Array.isArray(events)
    ? events.findLast(
        (event): event is { message: string } =>
          isPlainObject(event) && event.type === "error" && typeof event.message === "string"
      )
    : undefined;
  if (lastError !== undefined) return lastError.message;
  return typeof output.note === "string" ? output.note : undefined;
}

type SdkModelOutput =
  | { type: "text" | "error-text"; value: string }
  | { type: "json" | "error-json"; value: unknown }
  | { type: "execution-denied"; reason?: string }
  | { type: "content"; value: unknown[] };

/** convertToModelMessages' conversion, except that a content result keeps its parts. */
async function modelOutputOf(
  tool: Tool,
  toolCallId: string,
  input: unknown,
  output: unknown
): Promise<SdkModelOutput> {
  if (tool.toModelOutput !== undefined) {
    return (await tool.toModelOutput({ toolCallId, input, output })) as SdkModelOutput;
  }
  if (isToolContentResult(output)) return { type: "content", value: output.value };
  return typeof output === "string"
    ? { type: "text", value: output }
    : { type: "json", value: output ?? null };
}

function isErrorResult(output: unknown): boolean {
  return (
    isPlainObject(output) &&
    (isFailureFlag(output) ||
      isFailureStatus(output) ||
      isHookBlock(output) ||
      isMCPErrorContentOutput(output))
  );
}

/**
 * The task tools' failure statuses: at the top (task_send_message, task_retitle) or per target in
 * `results` (task_workspace_lifecycle, task_remove), where one failed target fails the call as a
 * shell command with one bad argument does.
 */
const FAILURE_STATUSES: ReadonlySet<unknown> = new Set([
  "error",
  "failed",
  "not_found",
  "invalid_scope",
  "not_active",
  "refused",
  "rate_limited",
]);

/**
 * Per-target statuses where the tool left the target as it was: still running (`active`), or
 * blocked until another step runs first. Rows only: a top-level `active` (set_goal) is a success.
 */
const NOT_DONE_TARGET_STATUSES: ReadonlySet<unknown> = new Set([
  "active",
  "requires_archive",
  "requires_confirmation",
]);

function isFailureStatus(output: Record<string, unknown>): boolean {
  const rows: unknown[] = Array.isArray(output.results) ? output.results : [];
  return (
    FAILURE_STATUSES.has(output.status) ||
    rows.some(
      (row) =>
        isPlainObject(row) &&
        (FAILURE_STATUSES.has(row.status) || NOT_DONE_TARGET_STATUSES.has(row.status))
    )
  );
}

/** Xum's `{ success: false }` or MCP's `{ isError: true }`. */
function isFailureFlag(output: Record<string, unknown>): boolean {
  return output.success === false || output.isError === true;
}

/** A hook that blocks the call answers `{ error }`, with no `success` or `status` of its own. */
function isHookBlock(output: Record<string, unknown>): boolean {
  return typeof output.error === "string" && !("success" in output) && !("status" in output);
}

function outputParts(output: SdkModelOutput, isError: boolean): BridgedToolCallAnswer {
  if (output.type === "content") {
    return { format: "text", isError, parts: output.value.map(contentPart) };
  }
  return {
    format: "text",
    isError: isError || isFailedOutput(output),
    parts: [{ type: "text", text: outputText(output) }],
  };
}

function outputText(output: Exclude<SdkModelOutput, { type: "content" }>): string {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "json":
    case "error-json":
      return JSON.stringify(output.value) ?? "null";
    case "execution-denied":
      return output.reason ?? "The call was denied.";
  }
}

/** Base64 data of a media part: Xum's `media` part, or the SDK's file part `{ type: "data" }`. */
function base64Of(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  return isPlainObject(data) && data.type === "data" && typeof data.data === "string"
    ? data.data
    : undefined;
}

function urlOf(part: Record<string, unknown>): unknown {
  return isPlainObject(part.data) && typeof part.data.url === "string" ? part.data.url : part.url;
}

function contentPart(part: unknown): BridgedToolOutputPart {
  if (!isPlainObject(part)) return { type: "text", text: JSON.stringify(part) ?? "null" };
  if (part.type === "text" && typeof part.text === "string") {
    return { type: "text", text: part.text };
  }
  const base64 = base64Of(part.data);
  if (typeof part.mediaType === "string" && base64 !== undefined) {
    return { type: "media", mediaType: part.mediaType, data: base64, attached: false };
  }
  const url = urlOf(part);
  return typeof url === "string"
    ? { type: "url", url }
    : { type: "text", text: JSON.stringify(part) };
}
