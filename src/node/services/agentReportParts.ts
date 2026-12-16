/**
 * How TaskService reads a sub-agent's report from its transcript: the newest agent_report call of
 * a message decides, and a bash-only child's calls come from the side log (bridge-calls.jsonl).
 */
import { STRUCTURED_WORKFLOW_REPORT_PLACEHOLDER_MARKDOWN } from "@/common/constants/workflowReports";
import { isDynamicToolPart } from "@/common/types/toolParts";
import {
  partsWithBridgedCalls,
  type BridgedCallsByBashCall,
} from "@/common/utils/tools/bridgeCalls";
import {
  AgentReportInlineToolArgsSchema,
  AgentReportSubmittedReportSchema,
} from "@/common/utils/tools/toolDefinitions";

export function isSuccessfulToolResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "success" in value &&
    (value as { success?: unknown }).success === true
  );
}

/**
 * The plan path of the newest successful propose_plan call in a stream's parts, or null. The path
 * is the model's to write: the plan is read from the workspace's own plan file instead (see
 * TaskService.readProposedPlanSummary).
 */
export function findProposePlanSuccessInParts(
  parts: readonly unknown[]
): { planPath: string } | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    const planPath = successfulProposePlanPath(parts[i]);
    if (planPath != null) return { planPath };
  }
  return null;
}

/** The non-empty planPath of a successful propose_plan part, or null for any other part. */
function successfulProposePlanPath(part: unknown): string | null {
  if (
    !isDynamicToolPart(part) ||
    part.toolName !== "propose_plan" ||
    part.state !== "output-available" ||
    !isSuccessfulToolResult(part.output)
  ) {
    return null;
  }
  const planPath = (part.output as { planPath?: unknown }).planPath;
  return typeof planPath === "string" && planPath.trim().length > 0 ? planPath.trim() : null;
}

/**
 * A stream's final assistant response: the text after its last tool part, trimmed, or null when
 * that text is empty. A sub-agent's or a delegated turn's work ends only with one.
 */
export function findFinalAssistantResponseInParts(
  parts: readonly unknown[]
): { reportMarkdown: string } | null {
  const lastToolIndex = parts.findLastIndex((part) => isDynamicToolPart(part));
  let reportMarkdown = "";
  for (let index = lastToolIndex + 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || typeof part !== "object") continue;
    const maybeText = part as { type?: unknown; text?: unknown };
    if (maybeText.type !== "text" || typeof maybeText.text !== "string") continue;
    reportMarkdown += maybeText.text;
  }

  const trimmedReport = reportMarkdown.trim();
  if (trimmedReport.length === 0) {
    return null;
  }

  return { reportMarkdown: trimmedReport };
}

/**
 * A message's parts for its agent_report calls. A bash-only child calls agent_report through
 * `xum tool`: the call has no part, only a side-log record under its bash call, so a message's
 * bash parts carry their bridged calls. A flat message has none in the side log, so its parts
 * stay as they are; no mode check is needed, and none can skip a bash-only child's report.
 */
export async function reportPartsOf(
  message: { messageId: string; parts: readonly unknown[] },
  bridgedCalls: () => Promise<BridgedCallsByBashCall>
): Promise<readonly unknown[]> {
  return partsWithBridgedCalls(message.messageId, message.parts, await bridgedCalls());
}

export function findLatestAgentReportOutcomeInParts(
  parts: readonly unknown[],
  options: { acceptSchemaShapedWorkflowReport?: boolean } = {}
):
  | {
      kind: "success";
      report: { reportMarkdown: string; title?: string; structuredOutput?: unknown };
    }
  | { kind: "failure" }
  | null {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (!isDynamicToolPart(part) || part.toolName !== "agent_report") {
      continue;
    }
    if (part.state !== "output-available") {
      continue;
    }
    if (!isSuccessfulToolResult(part.output)) {
      return { kind: "failure" };
    }
    const report = findAgentReportArgsInParts([part], options);
    return report == null ? { kind: "failure" } : { kind: "success", report };
  }
  return null;
}

export function findAgentReportArgsInParts(
  parts: readonly unknown[],
  options: { acceptSchemaShapedWorkflowReport?: boolean } = {}
): { reportMarkdown: string; title?: string; structuredOutput?: unknown } | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!isDynamicToolPart(part)) continue;
    if (part.toolName !== "agent_report") continue;
    if (part.state !== "output-available") continue;
    if (!isSuccessfulToolResult(part.output)) continue;
    const outputReport = AgentReportSubmittedReportSchema.safeParse(
      typeof part.output === "object" && part.output !== null && "report" in part.output
        ? (part.output as { report?: unknown }).report
        : undefined
    );
    if (outputReport.success) {
      return outputReport.data;
    }

    if (
      options.acceptSchemaShapedWorkflowReport === true &&
      part.input != null &&
      typeof part.input === "object" &&
      !Array.isArray(part.input)
    ) {
      return {
        reportMarkdown: STRUCTURED_WORKFLOW_REPORT_PLACEHOLDER_MARKDOWN,
        structuredOutput: part.input,
      };
    }

    const parsedInlineArgs = AgentReportInlineToolArgsSchema.safeParse(part.input);
    if (parsedInlineArgs.success) {
      // Normalize null → undefined at the schema boundary so downstream
      // code that expects `title?: string` doesn't need to handle null.
      return {
        reportMarkdown: parsedInlineArgs.data.reportMarkdown,
        title: parsedInlineArgs.data.title ?? undefined,
      };
    }
  }
  return null;
}

/**
 * The newest agent_report in a history, read newest message first: a message's newest call
 * decides, and a newer failed call hides every older success, so a recovery must produce a
 * fresh successful call rather than reuse stale output.
 */
export async function findLatestAgentReportInHistory(
  messages: ReadonlyArray<{ id: string; role: string; parts: readonly unknown[] }>,
  bridgedCalls: () => Promise<BridgedCallsByBashCall>,
  options: { acceptSchemaShapedWorkflowReport?: boolean } = {}
): Promise<{ reportMarkdown: string; title?: string; structuredOutput?: unknown } | null> {
  // One search reads the bridge-call log once: each read parses the whole log, and a long
  // bash-only history without a report would read it again for every assistant message.
  let bridgedRead: Promise<BridgedCallsByBashCall> | undefined;
  const bridgedOnce = () => (bridgedRead ??= bridgedCalls());
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const parts = await reportPartsOf({ messageId: message.id, parts: message.parts }, bridgedOnce);
    const outcome = findLatestAgentReportOutcomeInParts(parts, options);
    if (outcome?.kind === "failure") return null;
    if (outcome?.kind === "success") return outcome.report;
  }
  return null;
}
